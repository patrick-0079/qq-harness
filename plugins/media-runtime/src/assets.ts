import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import type { StorageService, AccessService } from '@qq-harness/domain';
import type { ImageAsset, ImageAssetSource } from '@qq-harness/contracts';
import { chatKeySchema } from '@qq-harness/contracts';

interface StoredAsset extends ImageAsset {
  sha256: string;
  sourceKey: string;
  localId?: number;
  senderId?: string;
}
const namespace = 'image-assets-v1';
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const dto = ({ sha256, sourceKey, localId, senderId, ...value }: StoredAsset): ImageAsset => value;

/** Objects deduplicate on disk; references and permissions always belong to one chat. */
export class ImageAssetLibrary {
  constructor(private root: string, private storage: StorageService, private access: AccessService) {
    fs.mkdirSync(root, { recursive: true });
  }
  private records(chatKey: string): StoredAsset[] {
    chatKeySchema.parse(chatKey);
    const value = this.storage.state(namespace, chatKey);
    return Array.isArray(value) ? value.filter((v): v is StoredAsset => !!v && typeof v === 'object' && /^[a-f0-9]{64}$/.test(v.sha256) && /^[a-f0-9-]{36}$/.test(v.id)) : [];
  }
  list(chatKey: string, options: { kind?: ImageAsset['kind']; limit?: number } = {}) {
    this.access.assert(chatKey);
    return this.records(chatKey).filter(v => this.access.allowed(chatKey, v.senderId) && (!options.kind || v.kind === options.kind))
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, Math.min(100, Math.max(1, options.limit ?? 30))).map(dto);
  }
  messageAsset(chatKey: string, localId: number, index: number) {
    const value = this.records(chatKey).find(v => v.kind === 'message' && v.localId === localId && v.imageIndex === index);
    return value && this.access.allowed(chatKey, value.senderId) ? dto(value) : undefined;
  }
  async save(chatKey: string, image: { bytes: Uint8Array; mime: string }, source: ImageAssetSource, signal?: AbortSignal) {
    this.access.assert(chatKey, source.senderId);
    signal?.throwIfAborted();
    if (!image.bytes.length || image.bytes.length > 32 * 1024 * 1024) throw Error('图片资源大小必须在32MB以内');
    const metadata = await sharp(image.bytes, { limitInputPixels: 100000000 }).timeout({ seconds: 15 }).metadata();
    const mime = ({ png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' } as Record<string, string>)[metadata.format ?? ''];
    if (!mime || !metadata.width || !metadata.height) throw Error('图片资源格式不支持');
    signal?.throwIfAborted();
    this.access.assert(chatKey, source.senderId);
    const sha256 = hash(image.bytes), sourceKey = hash(source.kind + ':' + source.key);
    const records = this.records(chatKey);
    const existing = records.find(v => v.sha256 === sha256 && v.sourceKey === sourceKey);
    const file = path.join(this.root, sha256 + '.bin');
    if (!fs.existsSync(file)) {
      const temporary = file + '.' + randomUUID() + '.tmp';
      try { fs.writeFileSync(temporary, image.bytes); fs.renameSync(temporary, file); }
      finally { fs.rmSync(temporary, { force: true }); }
    }
    if (existing) return dto(existing);
    const value: StoredAsset = {
      id: randomUUID(), kind: source.kind, sha256, sourceKey, mime, bytes: image.bytes.length,
      width: metadata.autoOrient?.width ?? metadata.width, height: metadata.autoOrient?.height ?? metadata.height,
      createdAt: Date.now(), label: source.label?.replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 160),
      messageId: source.messageId, localId: source.localId, imageIndex: source.imageIndex, userId: source.userId, senderId: source.senderId,
    };
    this.storage.setState(namespace, chatKey, [...records, value]);
    return dto(value);
  }
  async image(chatKey: string, assetId: string, signal?: AbortSignal) {
    this.access.assert(chatKey);
    signal?.throwIfAborted();
    const asset = this.records(chatKey).find(v => v.id === assetId);
    if (!asset) throw Error('当前会话没有该图片资源，请先 list_image_assets 或 fetch_avatar 获取资源 ID');
    this.access.assert(chatKey, asset.senderId);
    let bytes: Buffer;
    try { bytes = fs.readFileSync(path.join(this.root, asset.sha256 + '.bin')); }
    catch { throw Error('图片资源原图不存在，请重新获取图片'); }
    if (bytes.length !== asset.bytes || hash(bytes) !== asset.sha256) throw Error('图片资源校验失败');
    signal?.throwIfAborted();
    return { bytes, mime: asset.mime, assetId: asset.id };
  }
}
