import { expect, test } from 'vitest';
import { imageFailureNotice } from '../plugins/image-generation/src/failure-notice.js';

test.each([
  ['network', '网络错误'],
  ['timeout', '等待超时'],
  ['nsfw', 'NSFW 内容限制'],
  ['content_review', '内容审核未通过'],
  ['rate_limit', '请求过于频繁'],
  ['quota', '额度或余额不足'],
  ['auth', '接入认证失败'],
  ['region', '访问地区受限'],
  ['invalid_request', '请求参数有误'],
  ['interrupted', '服务中断'],
  ['no_image', '未返回可用图片'],
  ['provider_error', '供应商生成失败'],
  ['unknown', '原因未确认'],
])('failure category %s sends only its fixed brief phrase', (category, label) => {
  expect(imageFailureNotice({ category })).toBe(`生图失败了 QAQ（${label}）`);
});

test('untrusted fields cannot leak into QQ and network evidence takes precedence over the timeout wrapper', () => {
  const malicious = 'https://example.invalid/?Signature=secret prompt content sk-secret task-id';
  expect(imageFailureNotice({ category: malicious, code: malicious })).toBe('生图失败了 QAQ（原因未确认）');
  expect(imageFailureNotice({ category: 'constructor' })).toBe('生图失败了 QAQ（原因未确认）');
  expect(imageFailureNotice({ category: 'network', code: 'TASK_TIMEOUT' })).toBe(
    '生图失败了 QAQ（网络错误）',
  );
  expect(imageFailureNotice({ code: 'TASK_TIMEOUT' })).toBe('生图失败了 QAQ（等待超时）');
  expect(imageFailureNotice()).toBe('生图失败了 QAQ（原因未确认）');
});
