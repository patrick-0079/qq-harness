import { service } from '@qq-harness/plugin-sdk';
import type { GenerateImageInput, ImageGenerationStatus } from '@qq-harness/contracts';
import type { ToolContext } from './index.js';

export interface ImageGenerationService {
  status(chatKey?: string): ImageGenerationStatus;
  refresh?(chatKey?: string): Promise<ImageGenerationStatus>;
  generate(context: ToolContext, input: GenerateImageInput): Promise<unknown>;
  result(context: ToolContext, taskId: string, send: boolean): Promise<unknown>;
}
export const imageGenerationService = service<ImageGenerationService>('harness.image-generation');
