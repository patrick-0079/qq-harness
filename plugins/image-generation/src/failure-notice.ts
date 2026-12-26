const labels = new Map([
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
]);
const legacyCodes = new Map([
  ['TASK_TIMEOUT', 'timeout'],
  ['PROVIDER_STATUS_7', 'timeout'],
  ['AUDIT_NOT_APPROVED', 'content_review'],
  ['MODERATION_BLOCKED', 'content_review'],
  ['CONTENT_POLICY_VIOLATION', 'content_review'],
  ['NSFW_DETECTED', 'nsfw'],
  ['HTTP_429', 'rate_limit'],
  ['HTTP_401', 'auth'],
  ['INSUFFICIENT_QUOTA', 'quota'],
]);
/** Fixed phrases only. Never echo an error message, task ID, URL or billing text into QQ. */
export function imageFailureReason(failure?: { category?: string; code?: string }) {
  const category = failure?.category ?? legacyCodes.get((failure?.code ?? '').toUpperCase());
  return labels.get(category ?? '') ?? '原因未确认';
}
export function imageFailureNotice(failure?: { category?: string; code?: string }) {
  return `生图失败了 QAQ（${imageFailureReason(failure)}）`;
}
