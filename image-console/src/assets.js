import { mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { fetchPublicMedia } from "./network.js";
import sharp from "sharp";

export const mediaTypes = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
};

export function outputAssets(output) {
  const assets = [];
  for (const [kind, list, property] of [
    ["image", output?.images, "imageUrl"],
    ["video", output?.videos, "videoUrl"],
  ]) {
    for (const [index, item] of (Array.isArray(list) ? list : []).entries()) {
      if (item.auditStatus === 3 && typeof item[property] === "string")
        assets.push({ kind, index, sourceUrl: item[property] });
    }
  }
  return assets;
}

export class AssetStorage {
  constructor(
    directory,
    { fetchImpl = fetchPublicMedia, timeoutMs = 120000 } = {},
  ) {
    this.directory = directory;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    mkdirSync(join(directory, "picture"), { recursive: true });
    mkdirSync(join(directory, "vide"), { recursive: true });
  }
  async exists(file) {
    try {
      return (
        (await stat(join(this.directory, file.relativePath))).size === file.size
      );
    } catch {
      return false;
    }
  }
  async saveBytes(taskId, bytes, signal, index = 0) {
    if (
      !/^[a-f0-9-]{36}$/.test(taskId) ||
      !Buffer.isBuffer(bytes) ||
      !bytes.length ||
      bytes.length > 50 * 1024 * 1024
    )
      throw Error("图片输出无效或体积超限");
    signal.throwIfAborted();
    const metadata = await sharp(bytes, {
      limitInputPixels: 40000000,
    }).metadata();
    const extension = { png: ".png", jpeg: ".jpg", webp: ".webp", gif: ".gif" }[
      metadata.format
    ];
    if (!extension) throw Error("输出图片格式不受支持");
    const animated = metadata.format === "gif";
    const frameHeight = metadata.pageHeight ?? metadata.height;
    if (animated && (!metadata.pages || metadata.pages < 2 || metadata.pages > 16 || !frameHeight || metadata.width * frameHeight * metadata.pages > 40000000))
      throw Error("GIF输出须为2–16帧且总像素不超过4000万");
    await sharp(bytes, { limitInputPixels: 40000000, animated }).stats();
    const filename = `${taskId}-${index + 1}${extension}`,
      relativePath = `picture/${filename}`,
      path = join(this.directory, relativePath);
    const temporary = `${path}.${randomUUID()}.part`;
    const file = await open(temporary, "wx", 0o600);
    let committed = false;
    try {
      await file.writeFile(bytes);
      await file.sync();
      await file.close();
      signal.throwIfAborted();
      await rename(temporary, path);
      committed = true;
      return {
        kind: "image",
        index,
        filename,
        relativePath,
        path,
        url: `/files/${relativePath}`,
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        contentType: mediaTypes[extension],
        ...(animated ? { frames: metadata.pages, width: metadata.width, height: frameHeight, durationMs: (metadata.delay ?? []).reduce((sum, delay) => sum + delay, 0), loop: metadata.loop } : {}),
        savedAt: Date.now(),
        sourceUrl: `openai:${taskId}`,
      };
    } finally {
      await file.close().catch(() => {});
      if (!committed) await unlink(temporary).catch(() => {});
    }
  }
  async save(taskId, asset, signal, network = {}) {
    if (!/^[a-f0-9-]{36}$/.test(taskId)) throw Error("任务编号无效");
    const source = new URL(asset.sourceUrl);
    if (source.protocol !== "https:" || source.username || source.password)
      throw Error("媒体地址必须使用 HTTPS");
    const response = await this.fetch(source.href, {
      ...network,
      signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw Error(`媒体下载 HTTP ${response.status}`);
    }
    const contentType = response.headers
      .get("content-type")
      ?.split(";")[0]
      .trim()
      .toLowerCase();
    let extension = Object.keys(mediaTypes).find(
      (ext) => mediaTypes[ext] === contentType,
    );
    if (
      !extension &&
      (!contentType || contentType === "application/octet-stream")
    ) {
      extension = source.pathname
        .match(/\.(png|jpe?g|webp|gif|avif|mp4|webm|mov)$/i)?.[0]
        .toLowerCase();
    }
    if (
      !extension ||
      !mediaTypes[extension].startsWith(
        asset.kind === "image" ? "image/" : "video/",
      )
    ) {
      await response.body.cancel();
      throw Error("返回的媒体类型不受支持");
    }
    const limit = asset.kind === "image" ? 50 * 1024 * 1024 : 512 * 1024 * 1024;
    if (Number(response.headers.get("content-length")) > limit) {
      await response.body.cancel();
      throw Error("媒体文件超过大小限制");
    }
    const folder = asset.kind === "image" ? "picture" : "vide";
    await mkdir(join(this.directory, folder), { recursive: true });
    const filename = `${taskId}-${asset.index + 1}${extension}`;
    const relativePath = `${folder}/${filename}`;
    const path = join(this.directory, relativePath);
    const temporary = `${path}.${randomUUID()}.part`;
    const file = await open(temporary, "wx", 0o600);
    let size = 0;
    const hash = createHash("sha256");
    let committed = false;
    try {
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > limit) throw Error("媒体文件超过大小限制");
        hash.update(chunk);
        let written = 0;
        while (written < chunk.length)
          written += (await file.write(chunk, written, chunk.length - written))
            .bytesWritten;
      }
      if (!size) throw Error("下载的媒体文件为空");
      await file.sync();
      await file.close();
      await rename(temporary, path);
      committed = true;
      return {
        ...asset,
        filename,
        relativePath,
        path,
        url: `/files/${relativePath}`,
        size,
        sha256: hash.digest("hex"),
        contentType: mediaTypes[extension],
        savedAt: Date.now(),
      };
    } finally {
      await file.close().catch(() => {});
      if (!committed) await unlink(temporary).catch(() => {});
    }
  }
}
