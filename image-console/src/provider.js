import { createHmac, randomUUID } from 'node:crypto';
import { redact } from './config.js';
import { requestDiagnostics } from './diagnostics.js';

const origin = 'https://openapi.liblibai.cloud';
export const providerStatusNames = { 1: '等待执行', 2: '执行中', 3: '已生图', 4: '审核中', 5: '任务成功', 6: '任务失败', 7: '任务超时' };

export class ProviderError extends Error {
  constructor(message, { definite = false, code = 'NETWORK_ERROR' } = {}) {
    super(message); this.definite = definite; this.code = code;
  }
}

export function signedUrl(path, credentials, timestamp = Date.now(), nonce = randomUUID()) {
  const signature = createHmac('sha1', credentials.secretKey).update(`${path}&${timestamp}&${nonce}`).digest('base64url');
  const url = new URL(path, origin);
  url.search = new URLSearchParams({ AccessKey: credentials.accessKey, Signature: signature,
    Timestamp: String(timestamp), SignatureNonce: nonce }).toString();
  return url;
}

export function liveProvider({ settings, trace, fetchImpl = fetch, clock = Date.now }) {
  async function request(path, body, signal, submitting) {
    const credentials = settings();
    if (!credentials.accessKey || !credentials.secretKey) throw new ProviderError('请配置 AccessKey 和 SecretKey', { definite: true, code: 'MISSING_CREDENTIALS' });
    const started = clock();
    const requestBody = redact(body, credentials);
    let response;
    const timeoutSignal = AbortSignal.timeout(credentials.requestTimeoutMs);
    try {
      response = await fetchImpl(signedUrl(path, credentials), { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        redirect: 'error', signal: AbortSignal.any([signal, timeoutSignal]) });
      // Bound traces even when the upstream returns an unexpectedly large response.
      const reader = response.body?.getReader();
      const chunks = []; let size = 0;
      if (reader) {
        try {
          while (true) {
            const part = await reader.read(); if (part.done) break;
            size += part.value.length;
            if (size > 4 * 1024 * 1024) throw Error('响应超过 4MB');
            chunks.push(part.value);
          }
        } finally { await reader.cancel().catch(() => {}); }
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      let payload;
      try { payload = JSON.parse(raw); } catch { payload = null; }
      trace({ path, request: requestBody, response: payload ? redact(payload, credentials) : { message: '非 JSON 响应' },
        httpStatus: response.status, durationMs: clock() - started });
      if (!response.ok) throw new ProviderError(`Liblib HTTP ${response.status}`, {
        definite: submitting && response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status), code: `HTTP_${response.status}` });
      if (!payload || typeof payload.code !== 'number') throw new ProviderError('Liblib 响应格式不正确，结果尚未确认', { code: 'INVALID_RESPONSE' });
      if (payload.code !== 0) throw new ProviderError(`Liblib 错误 ${payload.code}：${redact(String(payload.msg || payload.message || '请求未被接受'), credentials).slice(0, 500)}`,
        { definite: true, code: String(payload.code) });
      return path === '/api/generate/upload/signature' ? payload.data : redact(payload.data, credentials);
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      trace({ path, request: requestBody, durationMs: clock() - started,
        error: signal.aborted ? '本地服务停止，请求结果尚未确认' : '网络异常、超时或响应读取失败', httpStatus: response?.status,
        diagnostics: requestDiagnostics(error, { signal, timeoutSignal, phase: response ? 'response' : 'connect' }) });
      throw new ProviderError('网络异常或超时，请求结果尚未确认', { code: 'REQUEST_UNCONFIRMED' });
    }
  }
  return {
    async upload(bytes, signal) {
      const data = await request('/api/generate/upload/signature', { name: 'reference', extension: 'png' }, signal, false);
      let target;
      try { target = new URL(data.postUrl); } catch { throw new ProviderError('参考图上传凭证无效', { definite: true }); }
      if (target.protocol !== 'https:' || target.hostname !== 'liblibai-airship-temp.oss-cn-beijing.aliyuncs.com' || target.username || target.password)
        throw new ProviderError('参考图上传地址无效', { definite: true });
      const fields = { key: data.key, policy: data.policy, 'x-oss-date': data.xOssDate, 'x-oss-expires': String(data.xOssExpires),
        'x-oss-signature': data.xOssSignature, 'x-oss-credential': data.xOssCredential, 'x-oss-signature-version': data.xOssSignatureVersion };
      if (Object.values(fields).some(v => typeof v !== 'string' || !v || /[\r\n]/.test(v))) throw new ProviderError('参考图上传凭证无效', { definite: true });
      const boundary = 'liblib-' + randomUUID();
      const pieces = Object.entries(fields).map(([key, value]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`));
      pieces.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="reference.png"\r\nContent-Type: image/png\r\n\r\n`), bytes, Buffer.from(`\r\n--${boundary}--\r\n`));
      try {
        const r = await fetchImpl(target.href, { method: 'POST', body: Buffer.concat(pieces), headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }, redirect: 'error', signal: AbortSignal.any([signal,AbortSignal.timeout(settings().requestTimeoutMs)]) });
        await r.body?.cancel(); if (!r.ok) throw Error();
      } catch (error) { trace({ path: '/reference-upload', diagnostics: requestDiagnostics(error, { signal, phase: 'upload' }), error: '参考图上传失败，未提交生成' }); throw new ProviderError('参考图片上传失败，尚未提交生成任务', { definite: true }); }
      return `${target.origin}/${data.key}`;
    },
    async submit(task, signal) {
      const data = await request(task.input.submitPath, task.input.body, signal, true);
      if (typeof data?.generateUuid !== 'string' || !data.generateUuid || data.generateUuid.length > 160) {
        throw new ProviderError('响应缺少 generateUuid，请先核对云端任务', { code: 'MISSING_UUID' });
      }
      return data.generateUuid;
    },
    async query(task, signal) {
      const data = await request(task.input.statusPath, { generateUuid: task.remoteId }, signal, false);
      if (!data || !Number.isInteger(data.generateStatus) || !providerStatusNames[data.generateStatus]) {
        throw new ProviderError('Liblib 返回未知任务状态，将继续查询', { code: 'UNKNOWN_STATUS' });
      }
      return data;
    },
  };
}
