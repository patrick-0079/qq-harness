import { z } from 'zod';

export const imageModelSchema = z.enum([
  'star3',
  'kontext-pro',
  'kontext-max',
  'img1-turbo',
  'img1-normal',
  'img1-masterpiece',
  'libdream',
  'libedit',
  'libedit-v2',
  'seedream-4',
  'seedream-4.5',
  'qwen-image',
  'gpt-image-2.5-sunburst',
  'gpt-image-2.6-sunburst',
  'gpt-image-2.6-flare',
  'gpt-image-2.5-sunburst-2026-09-08',
  'gpt-image-2.5-flare',
  'gpt-image-2.5-flare-2026-09-08',
  'gpt-image-2',
  'gpt-image-2-2026-04-21',
  'gpt-image-1.5',
  'gpt-image-1-mini',
  'chatgpt-image-latest',
]);
export type ImageModel = z.infer<typeof imageModelSchema>;
export const imageModelSource = 'https://resonate.feishu.cn/wiki/UAMVw67NcifQHukf8fpccgS5n6d';
export interface ImageModelInfo {
  id: ImageModel;
  name: string;
  text: boolean;
  image: boolean;
  points?: number;
  price: string;
  checkpoint?: string;
  provider?: 'liblib' | 'openai';
  qualities?: string[];
  outputFormats?: string[];
  complexities?: string[];
  markup?: boolean;
  source?: string;
  pricingSource?: string;
}
