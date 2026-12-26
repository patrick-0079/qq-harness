import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { afterEach, expect, test, vi } from 'vitest';
import { createApplication } from '../apps/server/src/app.js';
import { createTraceAttachments } from '../plugins/run-inspector/src/attachments.js';
import { createRunDetailCleanup, createRunDetailWriter } from '../plugins/run-inspector/src/index.js';
import { hydrateTraceAttachments } from '../plugins/run-inspector/export.js';
import { traceService } from '@qq-harness/domain';
import { isTraceAttachment, type RunDetail } from '@qq-harness/contracts';
import { compactRunDetails } from '../tools/compact-run-details.js';

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
function temporary() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-trace-attachments-'));
  cleanups.push(() => {
    const real = fs.realpathSync(root);
    if (path.dirname(real) !== fs.realpathSync(os.tmpdir()) || !path.basename(real).startsWith('harness-trace-attachments-')) throw Error('Temporary directory boundary');
    fs.rmSync(real, { recursive: true, force: true });
  });
  return root;
}
const image = 'data:image/png;base64,' + Buffer.alloc(24000, 1).toString('base64');
function record(id = 'fixture', expiresAt = Date.now() + 60000): RunDetail {
  return { version: 1, id, chatKey: 'group:1', startedAt: Date.now(), status: 'completed', expiresAt, events: [] };
}
test('媒体去重只存一次，UTF8长文本与原始内容完整回读，导出去重读取', async () => {
  const root = temporary(), store = createTraceAttachments(root); cleanups.push(() => store.stop());
  const first = store.capture('fixture', image), second = store.capture('fixture', image);
  expect(first).toEqual(second); expect(isTraceAttachment(first)).toBe(true);
  if (!isTraceAttachment(first)) throw Error('Fixture reference');
  const original = '无需转换 fixture-secret\n中文'.repeat(20000), text = store.capture('fixture', original);
  await store.flush('fixture');
  expect(fs.readdirSync(path.join(root, 'attachments', 'fixture'))).toHaveLength(2);
  expect(fs.readFileSync(store.file('fixture', first.digest).path, 'utf8')).toBe(image);
  if (!isTraceAttachment(text)) throw Error('Fixture text');
  expect(text.bytes).toBe(Buffer.byteLength(original));
  const read = vi.fn(async (url: string) => fs.readFileSync(store.file('fixture', url.split('/').at(-1)!).path, 'utf8'));
  expect(await hydrateTraceAttachments({ first, second, text }, read)).toEqual({ first: image, second: image, text: original });
  expect(read).toHaveBeenCalledTimes(2);
  expect(isTraceAttachment({ ...first, url: 'https://example.com/private' })).toBe(false);
  expect(() => store.file('../outside', first.digest)).toThrow();
});

test('附件接口有管理鉴权、运行归属、Range与过期检查，原始模型输入不被修改', async () => {
  const dataDir = temporary(), token = 'fixture-admin-token';
  const app = await createApplication({ dataDir, token, v2Managers: false, extensionHotReload: false });
  cleanups.push(app.stop);
  const trace = app.runtime.use(traceService), input = { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: image } }] }] };
  trace.start('fixture', 'group:1');
  for (let i=0;i<5;i++) trace.record('fixture', 'context', 'fixture', input);
  trace.end('fixture', 'completed');
  expect(input.messages[0]!.content[0]!.image_url.url).toBe(image);
  const detail = trace.get('fixture')!;
  expect(JSON.stringify(detail).length).toBeLessThan(8000);
  const ref = (detail.events[0]!.data as typeof input).messages[0]!.content[0]!.image_url.url as unknown;
  if (!isTraceAttachment(ref)) throw Error('Fixture reference');
  expect((await app.app.request('http://127.0.0.1'+ref.url)).status).toBe(401);
  const request = (url: string, headers = {}) => app.app.request('http://127.0.0.1'+url, { headers: { authorization: 'Bearer '+token, ...headers } });
  const response = await request(ref.url);
  expect(response.status).toBe(200); expect(response.headers.get('content-type')).toContain('text/plain');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff'); expect(await response.text()).toBe(image);
  const part = await request(ref.url, { Range: 'bytes=0-11' });
  expect(part.status).toBe(206); expect(await part.text()).toBe(image.slice(0,12));
  expect((await request(ref.url, { Range: 'bytes=9999999-' })).status).toBe(416);
  trace.start('other', 'group:1'); trace.end('other', 'completed');
  expect((await request(ref.url.replace('/fixture/', '/other/'))).status).toBe(404);
  expect((await request(ref.url, { Origin: 'https://example.com' })).status).toBe(403);
  await app.stop();
  detail.expiresAt = Date.now()-1;
  fs.writeFileSync(path.join(dataDir,'run-details','fixture.json.gz'),gzipSync(JSON.stringify(detail)));
  const next=await createApplication({dataDir,token,v2Managers:false,extensionHotReload:false}); cleanups.push(next.stop);
  expect((await next.app.request('http://127.0.0.1'+ref.url,{headers:{authorization:'Bearer '+token}})).status).toBe(404);
});

test('附件写入失败时不提交引用归档，停止不挂起', async () => {
  const root=temporary(), store=createTraceAttachments(root), errors=vi.fn();
  const ref=store.capture('fixture',image);
  if(!isTraceAttachment(ref))throw Error('Fixture reference');
  fs.mkdirSync(path.join(root,'attachments','fixture',ref.digest+'.txt'));
  const writer=createRunDetailWriter(root,()=>{},errors, entry=>store.flush(entry.id));
  const entry=record(); entry.events.push({id:'event',sequence:1,at:Date.now(),kind:'context',title:'fixture',data:ref});
  writer.save(entry); await writer.stop(); await store.stop();
  expect(errors).toHaveBeenCalled(); expect(fs.existsSync(path.join(root,'fixture.json.gz'))).toBe(false);
  expect(fs.readdirSync(path.join(root,'attachments','fixture')).filter(name=>name.endsWith('.tmp'))).toEqual([]);
});

test('过期归档连同附件删除，活动与最近孤立附件保留', async () => {
  const root=temporary(), store=createTraceAttachments(root); cleanups.push(()=>store.stop());
  for(const id of ['expired','active','orphan','recent'])store.capture(id,image);
  for(const id of ['expired','active','orphan','recent'])await store.flush(id);
  for(const id of ['expired','active'])fs.writeFileSync(path.join(root,id+'.json.gz'),gzipSync(JSON.stringify(record(id,Date.now()-1))));
  fs.utimesSync(path.join(root,'attachments','orphan'),new Date(0),new Date(0));
  const cleanup=createRunDetailCleanup(root,id=>id==='active',()=>{}); cleanups.push(()=>cleanup.stop());
  await cleanup.run();
  expect(fs.existsSync(path.join(root,'attachments','expired'))).toBe(false);
  expect(fs.existsSync(path.join(root,'attachments','orphan'))).toBe(false);
  expect(fs.existsSync(path.join(root,'attachments','active'))).toBe(true);
  expect(fs.existsSync(path.join(root,'attachments','recent'))).toBe(true);
});

test('历史归档离线转换幂等，所有媒体可恢复，不修改原状态和过期时间', async () => {
  const dataDir=temporary(), root=path.join(dataDir,'run-details'); fs.mkdirSync(root);
  const original=record(); original.events.push({id:'event',sequence:1,at:Date.now(),kind:'context',title:'fixture',data:{image,copy:image}});
  fs.writeFileSync(path.join(root,'fixture.json.gz'),gzipSync(JSON.stringify(original)));
  const first=await compactRunDetails(dataDir,true); expect(first).toMatchObject({scanned:1,compacted:1,failed:0});
  expect((await compactRunDetails(dataDir,true)).compacted).toBe(0);
  const compact=JSON.parse(gunzipSync(fs.readFileSync(path.join(root,'fixture.json.gz'))).toString('utf8'));
  expect(compact.status).toBe(original.status); expect(compact.expiresAt).toBe(original.expiresAt);
  const restored=await hydrateTraceAttachments(compact,async url=>fs.readFileSync(path.join(root,'attachments','fixture',url.split('/').at(-1)!+'.txt'),'utf8'));
  expect(restored).toEqual(original);
});
