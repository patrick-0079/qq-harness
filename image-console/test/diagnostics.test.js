import test from 'node:test';
import assert from 'node:assert/strict';
import { requestDiagnostics } from '../src/diagnostics.js';
import { taskFailureReason } from '../src/failure.js';
test('diagnostics expose useful codes while refusing messages, URLs, arbitrary codes and names', () => {
  const error = new TypeError('sk-secret https://signed.invalid/?Signature=secret', { cause: Object.assign(new Error('credentials'), { code: 'ECONNRESET' }) });
  const result = requestDiagnostics(error);
  assert.equal(result.reason, 'connection_error'); assert.equal(result.causes[1].code, 'ECONNRESET');
  assert(!JSON.stringify(result).includes('secret')); assert(!JSON.stringify(result).includes('http'));
  assert(!JSON.stringify(requestDiagnostics({ name: 'my-secret', code: 'sk-secret' })).includes('secret'));
  assert.equal(requestDiagnostics(Object.assign(new Error(), { code: 'ENOTFOUND' })).reason, 'dns_error');
  assert.equal(requestDiagnostics(Object.assign(new Error(), { code: 'CERT_HAS_EXPIRED' })).reason, 'tls_error');
  assert.equal(requestDiagnostics(new SyntaxError()).reason, 'invalid_response');
});
test('service shutdown, task deadline and HTTP deadline remain distinguishable and visible in failure reasons', () => {
  for (const [code,reason] of [['SERVICE_STOPPING','service_stopped'], ['TASK_TIMEOUT','task_timeout']]) {
    const controller = new AbortController(); controller.abort({ code });
    assert.equal(requestDiagnostics(new Error(), { signal: controller.signal }).reason, reason);
  }
  const timer = new AbortController(); timer.abort();
  assert.equal(requestDiagnostics(new Error(), { timeoutSignal: timer.signal }).reason, 'request_timeout');
  assert.match(taskFailureReason({ status: 'failed', lastError: 'timeout', requestFailure: { reason: 'connection_error', causes: [{ code: 'ECONNRESET' }] } }), /ECONNRESET/);
});
