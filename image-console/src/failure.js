import { diagnosticLabels } from './diagnostics.js';
/** Stable coarse categories; raw provider messages are never used to classify content. */
export function taskFailureCategory(task) {
  if (task.status !== 'failed') return undefined;
  const code = String(task.errorCode ?? task.integration?.legacyFailure?.code ?? '').toUpperCase();
  if (['NSFW', 'NSFW_DETECTED', 'NSFW_CONTENT', 'NSFW_CONTENT_DETECTED'].includes(code)) return 'nsfw';
  if (['MODERATION_BLOCKED', 'CONTENT_POLICY_VIOLATION', 'SAFETY_VIOLATION', 'IMAGE_CONTENT_POLICY_VIOLATION'].includes(code)) return 'content_review';
  if (code === 'AUDIT_NOT_APPROVED') return Array.isArray(task.output?.images) && task.output.images.some(image => image?.auditStatus != null && image.auditStatus !== 3) ? 'content_review' : 'no_image';
  const reason = task.requestFailure?.reason;
  if (['service_stopped', 'cancelled'].includes(reason)) return 'interrupted';
  if (['dns_error', 'tls_error', 'connection_error'].includes(reason)) return 'network';
  if (['request_timeout', 'task_timeout'].includes(reason) || ['TASK_TIMEOUT', 'HTTP_408', 'PROVIDER_STATUS_7'].includes(code) || task.providerStatus === 7) return 'timeout';
  if (['INSUFFICIENT_QUOTA', 'INSUFFICIENT_BALANCE', 'POINTS_NOT_ENOUGH'].includes(code)) return 'quota';
  if (['HTTP_429', 'RATE_LIMIT_EXCEEDED', 'TOO_MANY_REQUESTS'].includes(code)) return 'rate_limit';
  if (['HTTP_401', 'INVALID_API_KEY', 'MISSING_CREDENTIALS', 'AUTHENTICATION_ERROR'].includes(code)) return 'auth';
  if (code === 'UNSUPPORTED_COUNTRY_REGION_TERRITORY') return 'region';
  if (['HTTP_400', 'INVALID_REQUEST', 'INVALID_REQUEST_ERROR', 'INVALID_VALUE', 'REFERENCE_REQUIRED'].includes(code)) return 'invalid_request';
  if (reason === 'invalid_response' || code === 'PROVIDER_EXECUTION_ERROR' || task.providerStatus === 6 || code === 'PROVIDER_STATUS_6') return 'provider_error';
  return 'unknown';
}
/** Derived at read time so older failures gain explanations without rewriting history. */
export function taskFailureReason(task) {
  if (!["failed", "unknown"].includes(task.status)) return undefined;
  const detail = task.requestFailure;
  const transportCode = detail?.causes?.find((cause) => cause.code)?.code;
  const transportReason = detail && (detail.reason !== "task_timeout" || task.errorCode !== "TASK_TIMEOUT")
    ? `${diagnosticLabels[detail.reason] ?? "请求异常"}${transportCode ? `（${transportCode}）` : ""}`
    : undefined;
  if (task.status === "unknown") {
    if (task.input?.provider === "openai") {
      return [
        transportReason || task.lastError,
        "OpenAI 是否接单及费用待确认，请核对后再提交。",
      ].filter(Boolean).join(" · ");
    }
    return [transportReason, task.lastError].filter(Boolean).join(" · ") || undefined;
  }
  if (task.errorCode === "unsupported_country_region_territory")
    return "OpenAI 拒绝请求：当前访问地区不受支持";
  if (task.errorCode === "moderation_blocked")
    return "OpenAI 内容审核未通过（moderation_blocked）";
  const param = task.providerError?.param;
  const gifHint = task.errorCode === "invalid_value" &&
    task.input?.body?.output_format === "gif" &&
    (!param || ["size", "frame_count", "frame_duration_ms"].includes(param))
    ? "GIF 的每帧尺寸与帧数共用像素预算。可将尺寸设为自动，或减小尺寸和帧数后重新提交。"
    : undefined;
  return [
    transportReason,
    task.lastError || "供应商未提供具体失败原因",
    param && `相关参数：${param}`,
    gifHint,
  ].filter(Boolean).join(" · ");
}
