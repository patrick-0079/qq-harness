import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { liveProvider, signedUrl } from '../src/provider.js';
import { redact } from '../src/config.js';

const credentials = { accessKey: 'fixture-access', secretKey: 'fixture-secret', requestTimeoutMs: 1000 };
const task = { input: { submitPath: '/api/generate/webui/text2img/ultra', statusPath: '/api/generate/webui/status', body: { templateUuid: 'test', generateParams: { prompt: 'landscape' } } }, remoteId: 'uuid' };
const signal = new AbortController().signal;

test('OSS upload uses signed credential flow but never records upload policy or temporary keys',async()=>{
  const traces=[],calls=[];
  const provider=liveProvider({settings:()=>credentials,trace:value=>traces.push(value),fetchImpl:async(url,options)=>{
    calls.push({url:String(url),options});
    if(calls.length===1)return Response.json({code:0,data:{postUrl:'https://liblibai-airship-temp.oss-cn-beijing.aliyuncs.com',key:'fixture/ref.png',policy:'PRIVATE_POLICY',xOssDate:'20261102',xOssExpires:300,xOssSignature:'PRIVATE_UPLOAD_SIGNATURE',xOssCredential:'PRIVATE_UPLOAD_CREDENTIAL',xOssSignatureVersion:'OSS4-HMAC-SHA256'}});
    return new Response(null,{status:204});
  }});
  assert.equal(await provider.upload(Buffer.from('image-bytes'),signal),'https://liblibai-airship-temp.oss-cn-beijing.aliyuncs.com/fixture/ref.png');
  assert.match(calls[0].url,/\/api\/generate\/upload\/signature/);assert.equal(calls[1].options.redirect,'error');
  assert.ok(Buffer.from(calls[1].options.body).includes(Buffer.from('image-bytes')));
  assert.ok(!JSON.stringify(traces).includes('PRIVATE_'));
});

test('signature uses path, millisecond timestamp, nonce and URL-safe unpadded HMAC-SHA1', () => {
  const url = signedUrl('/api/generate/webui/status', credentials, 1725458584000, 'random1232');
  assert.equal(url.origin, 'https://openapi.liblibai.cloud');
  const expected = createHmac('sha1', Buffer.from('fixture-secret')).update('/api/generate/webui/status&1725458584000&random1232').digest('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  assert.equal(url.searchParams.get('Signature'), expected);
  assert.equal(url.searchParams.get('Timestamp'), '1725458584000');
  assert.equal(url.searchParams.get('SignatureNonce'), 'random1232');
  assert.equal(url.searchParams.get('AccessKey'), credentials.accessKey);
  assert.ok(!url.searchParams.get('Signature').includes('='));
});

test('submit and query send documented POST bodies and redact all credential echoes from traces', async () => {
  const traces = []; const requests = [];
  const provider = liveProvider({ settings: () => credentials, trace: trace => traces.push(trace), fetchImpl: async (url, options) => {
    requests.push({ url, options });
    return Response.json({ code: 0, data: requests.length === 1 ? { generateUuid: 'cloud-uuid', secretKey: 'fixture-secret' }
      : { generateStatus: 5, percentCompleted: 1, images: [], message: `echo fixture-access fixture-secret ${url}` } });
  } });
  assert.equal(await provider.submit(task, signal), 'cloud-uuid');
  assert.equal((await provider.query(task, signal)).generateStatus, 5);
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.redirect, 'error');
  assert.deepEqual(JSON.parse(requests[0].options.body), task.input.body);
  assert.deepEqual(JSON.parse(requests[1].options.body), { generateUuid: 'uuid' });
  const serialized = JSON.stringify(traces);
  assert.ok(!serialized.includes('fixture-secret')); assert.ok(!serialized.includes('fixture-access'));
  assert.ok(!serialized.includes(requests[0].url.searchParams.get('Signature')));
});

test('business rejections are definite, transport errors and missing UUID are uncertain', async () => {
  const make = fetchImpl => liveProvider({ settings: () => credentials, trace() {}, fetchImpl });
  await assert.rejects(make(async () => Response.json({ code: 100054, msg: '并发超限' })).submit(task, signal), e => e.definite && e.code === '100054');
  await assert.rejects(make(async () => { throw Error('offline'); }).submit(task, signal), e => !e.definite);
  await assert.rejects(make(async () => Response.json({ code: 0, data: {} })).submit(task, signal), e => !e.definite && e.code === 'MISSING_UUID');
  await assert.rejects(make(async () => new Response('unknown', { status: 502 })).submit(task, signal), e => !e.definite);
});

test('unknown statuses remain query errors and nested redaction retains generation UUIDs', async () => {
  const provider = liveProvider({ settings: () => credentials, trace() {}, fetchImpl: async () => Response.json({ code: 0, data: { generateStatus: 99 } }) });
  await assert.rejects(provider.query(task, signal), /未知任务状态/);
  assert.deepEqual(redact({ generateUuid: 'kept', nested: [{ AccessKey: 'secret', prompt: 'fixture-secret' }] }, credentials), {
    generateUuid: 'kept', nested: [{ AccessKey: '[REDACTED]', prompt: '[REDACTED]' }],
  });
  const imageUrl = 'https://cdn.example.com/output.png?Expires=123&Signature=image-download-signature';
  assert.equal(redact({ imageUrl }, credentials).imageUrl, imageUrl);
});
