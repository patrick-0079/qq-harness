const codes = new Set(['ECONNRESET','ECONNREFUSED','ETIMEDOUT','ENOTFOUND','EAI_AGAIN','EPIPE','UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','ABORT_ERR','ERR_TLS_CERT_ALTNAME_INVALID','CERT_HAS_EXPIRED','DEPTH_ZERO_SELF_SIGNED_CERT','UNABLE_TO_VERIFY_LEAF_SIGNATURE','ERR_SSL_WRONG_VERSION_NUMBER']);
const names = new Set(['Error','TypeError','SyntaxError','AbortError','TimeoutError','AggregateError']);
/** Allowlisted metadata only: never retain exception messages, URLs, headers or bodies. */
export function requestDiagnostics(error, { signal, timeoutSignal, phase = 'connect' } = {}) {
  const causes = [], seen = new Set();
  const visit = (e, depth = 0) => {
    if (!e || seen.has(e) || depth > 3 || causes.length >= 5) return;
    seen.add(e); causes.push({ name: names.has(e.name) ? e.name : 'Error', ...(codes.has(e.code) ? { code: e.code } : {}) });
    visit(e.cause, depth + 1);
    if (Array.isArray(e.errors)) for (const inner of e.errors.slice(0, 3)) visit(inner, depth + 1);
  };
  visit(error);
  const code = causes.map(c => c.code).find(Boolean);
  const reason = signal?.aborted ? signal.reason?.code === 'SERVICE_STOPPING' ? 'service_stopped' : signal.reason?.code === 'TASK_TIMEOUT' ? 'task_timeout' : 'cancelled'
    : timeoutSignal?.aborted ? 'request_timeout' : ['ENOTFOUND','EAI_AGAIN'].includes(code) ? 'dns_error'
    : code?.includes('TLS') || code?.includes('CERT') || code?.includes('SSL') ? 'tls_error'
    : code ? 'connection_error' : error?.name === 'SyntaxError' ? 'invalid_response' : 'unconfirmed';
  return { reason, phase, causes, processId: process.pid };
}
export const diagnosticLabels = { service_stopped: '本地服务停止，已中断请求', task_timeout: '本地任务执行超时', cancelled: '本地取消请求', request_timeout: '供应商请求等待超时', dns_error: 'DNS解析失败', tls_error: 'TLS连接失败', connection_error: '网络连接异常', invalid_response: '供应商响应格式无效', unconfirmed: '请求结果未确认' };
