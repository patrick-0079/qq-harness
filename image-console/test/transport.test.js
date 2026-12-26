import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { ProviderTransport, normalizeProxy } from "../src/transport.js";
import { fetchPublicMedia } from "../src/network.js";
async function serve(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: "http://127.0.0.1:" + server.address().port };
}
test("providers have separate proxies, direct mode remains direct, and HTTPS uses CONNECT", async (t) => {
  const transport = new ProviderTransport(),
    calls = [];
  const direct = await serve((_req, res) => res.end("direct"));
  const a = await serve((req, res) => {
    calls.push(["openai", req.url]);
    res.end("openai proxy");
  });
  const b = await serve((req, res) => {
    calls.push(["liblib", req.url]);
    res.end("liblib proxy");
  });
  let tunnel;
  a.server.on("connect", (req, socket) => {
    tunnel = req.url;
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
  });
  t.after(async () => {
    await transport.close();
    await Promise.all(
      [direct, a, b].map(({ server }) => new Promise((r) => server.close(r))),
    );
  });
  const settings = { openaiProxy: a.url, liblibProxy: b.url };
  assert.equal(
    await (await transport.fetch("openai", direct.url, {}, settings)).text(),
    "openai proxy",
  );
  assert.equal(
    await (await transport.fetch("liblib", direct.url, {}, settings)).text(),
    "liblib proxy",
  );
  assert.equal(
    await (await transport.fetch("openai", direct.url, {}, {})).text(),
    "direct",
  );
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["openai", "liblib"],
  );
  await assert.rejects(
    transport.fetch(
      "openai",
      "https://fixture.invalid/path",
      { signal: AbortSignal.timeout(2000) },
      settings,
    ),
  );
  assert.equal(tunnel, "fixture.invalid:443");
  assert.equal(normalizeProxy("127.0.0.1:7897"), "http://127.0.0.1:7897");
  assert.throws(
    () => normalizeProxy("http://name:secret@127.0.0.1:7897"),
    /代理/,
  );
});
test("media proxy retains public-address validation and checks every redirect", async () => {
  let calls = 0;
  const options = {
    signal: new AbortController().signal,
    proxyUrl: "http://127.0.0.1:7897",
    transport: {
      pinnedMedia: async (url, address) => {
        calls++;
        assert.equal(address, "93.184.216.34");
        return new Response(null, {
          status: 302,
          headers: { location: "https://127.0.0.1/private" },
        });
      },
    },
  };
  await assert.rejects(
    fetchPublicMedia("https://127.0.0.1/private", options),
    /内网/,
  );
  assert.equal(calls, 0);
  await assert.rejects(
    fetchPublicMedia("https://93.184.216.34/image.png", options),
    /内网/,
  );
  assert.equal(calls, 1);
});
