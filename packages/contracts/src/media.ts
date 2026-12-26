export interface MessageMediaRef {
  id: string;
  kind: 'image' | 'video' | 'audio' | 'file';
  index: number;
  name?: string;
  assetId?: string;
}
export type ImageAssetKind = 'message' | 'avatar' | 'web' | 'studio' | 'video-frame' | 'upload';
export interface ImageAsset {
  id: string;
  kind: ImageAssetKind;
  mime: string;
  bytes: number;
  width: number;
  height: number;
  createdAt: number;
  label?: string;
  messageId?: string;
  imageIndex?: number;
  userId?: string;
}
export interface ImageAssetSource {
  kind: ImageAssetKind;
  key: string;
  label?: string;
  messageId?: string;
  localId?: number;
  imageIndex?: number;
  userId?: string;
  senderId?: string;
}
export interface ContentPart {
  type: string;
  text?: string;
  image_url?: { url: string; detail?: string };
  video_url?: { url: string };
}
export function textContent(content: string | ContentPart[] | null | undefined): string {
  return typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part.type === 'text' ? (part.text ?? '') : `[${part.type}]`)).join('\n')
      : '';
}
