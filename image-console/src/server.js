import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import {
  dataDir,
  defaults,
  AppError,
  validateSettings,
  validateRuntime,
  parseStartup,
  startupHelp,
} from "./config.js";
import { Store, lockDirectory } from "./store.js";
import { TaskManager } from "./manager.js";
import { presets, submitPaths, statusPaths } from "./presets.js";
import { mediaTypes } from "./assets.js";
import { GenerationService, imageModels } from "./generation.js";
import { randomUUID } from "node:crypto";
import { BalanceService } from "./balance.js";

const publicDir = fileURLToPath(new URL("../public/", import.meta.url));
const clientDir = fileURLToPath(new URL("../dist/client/", import.meta.url));
const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};
const staticFiles = {
  "/": ["index.html", ".html"],
  "/settings": ["settings.html", ".html"],
  "/generate": ["generate.html", ".html"],
  "/generate.js": ["generate.js", ".js"],
  "/generate.css": ["generate.css", ".css"],
  "/balance": ["balance.html", ".html"],
  "/balance.js": ["balance.js", ".js"],
  "/balance.css": ["balance.css", ".css"],
  "/navigation.js": ["navigation.js", ".js"],
  "/app.js": ["app.js", ".js"],
  "/settings.js": ["settings.js", ".js"],
  "/style.css": ["style.css", ".css"],
};

async function readJson(req, limit = 1024 * 1024) {
  if (
    !req.headers["content-type"]?.toLowerCase().startsWith("application/json")
  )
    throw new AppError("请使用 application/json", 415);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new AppError("请求超过大小上限", 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new AppError("JSON 格式不正确");
  }
}

export function createApplication({
  directory = dataDir,
  host = "127.0.0.1",
  port = 3328,
  initialSettings = defaults,
  startupSettings = {},
  credentials = {},
  managerOptions,
  generationOptions,
  balanceOptions,
  useLock = true,
  backend = "liblib",
} = {}) {
  validateSettings(initialSettings);
  validateRuntime({ directory, host, port });
  const unlock = useLock ? lockDirectory(directory) : () => {};
  let store;
  try {
    store = new Store(directory, initialSettings);
  } catch (error) {
    unlock();
    throw error;
  }
  let manager;
  try {
    manager = new TaskManager(store, {
      ...managerOptions,
      startupSettings,
      credentials,
      runtime: {
        host,
        port,
        directory,
        configFile: join(directory, "config.json"),
        pictureDirectory: join(directory, "picture"),
        videoDirectory: join(directory, "vide"),
      },
    });
  } catch (error) {
    store.close();
    unlock();
    throw error;
  }
  const integration = new GenerationService(manager, {
    ...generationOptions,
    backend,
  });
  const balances = new BalanceService(manager, balanceOptions);
  if (!store.getMeta("instanceId")) store.setMeta("instanceId", randomUUID());
  const streams = new Set();
  const subscribers = new Set();
  let pendingChange;
  const notify = () => {
    // Preserve the original event stream. React only needs one invalidation per burst.
    for (const res of streams) {
      if (!subscribers.has(res) && !res.write("event: change\ndata: {}\n\n")) res.end();
    }
    if (subscribers.size && !pendingChange) {
      pendingChange = setTimeout(() => {
        pendingChange = undefined;
        for (const res of subscribers) {
          if (!res.write("event: change\ndata: {}\n\n")) res.end();
        }
      }, 40);
    }
  };
  manager.on("change", notify);
  manager.on("scheduler-error", () =>
    console.error("队列调度异常，请检查本地磁盘状态后重启服务。"),
  );

  const server = http.createServer(async (req, res) => {
    const json = (data, status = 200) => {
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify(data));
    };
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https: blob: data:; media-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    try {
      // The console is local-only. Host checking also prevents DNS rebinding into its API.
      const host = req.headers.host || "";
      const port = server.address()?.port;
      if (
        ![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(
          host,
        )
      )
        throw new AppError("仅接受本机访问", 403);
      if (req.headers.origin && req.headers.origin !== `http://${host}`)
        throw new AppError("不接受跨站请求", 403);
      const url = new URL(req.url, `http://${host}`);
      const path = url.pathname;
      const media = path.match(
        /^\/files\/(picture|vide)\/([a-f0-9-]{36}-\d+(\.(?:png|jpe?g|webp|gif|avif|mp4|webm|mov)))$/,
      );
      if (["GET", "HEAD"].includes(req.method) && media) {
        const filePath = join(directory, media[1], media[2]);
        let info;
        try {
          info = await stat(filePath);
        } catch {
          throw new AppError("本地媒体文件不存在", 404);
        }
        let start = 0;
        let end = info.size - 1;
        let status = 200;
        if (req.headers.range) {
          const range = req.headers.range.match(/^bytes=(\d*)-(\d*)$/);
          if (!range || (!range[1] && !range[2])) {
            res.setHeader("Content-Range", `bytes */${info.size}`);
            throw new AppError("无效的媒体范围", 416);
          }
          start = range[1]
            ? Number(range[1])
            : Math.max(0, info.size - Number(range[2]));
          end = range[1] && range[2] ? Math.min(Number(range[2]), end) : end;
          if (start > end || start >= info.size) {
            res.setHeader("Content-Range", `bytes */${info.size}`);
            throw new AppError("媒体范围超出文件大小", 416);
          }
          status = 206;
          res.setHeader("Content-Range", `bytes ${start}-${end}/${info.size}`);
        }
        res.writeHead(status, {
          "Content-Type": mediaTypes[media[3]],
          "Content-Length": end - start + 1,
          "Accept-Ranges": "bytes",
          "Content-Disposition": `inline; filename="${media[2]}"`,
        });
        if (req.method === "HEAD") return res.end();
        const stream = createReadStream(filePath, { start, end });
        stream.on("error", () => res.destroy());
        res.on("close", () => stream.destroy());
        stream.pipe(res);
        return;
      }
      if (req.method === "GET" && path === "/api/health")
        return json({
          ok: true,
          app: "image-console",
          apiVersion: 3,
          directory,
          instanceId: store.getMeta("instanceId"),
          backend,
        });
      if (req.method === "GET" && path === "/api/models")
        return json({ models: imageModels });
      if (req.method === "GET" && path === "/api/balance")
        return json(await balances.snapshot());
      if (path.startsWith("/api/generation/")) {
        const clientId = url.searchParams.get("clientId"),
          instanceId = url.searchParams.get("instanceId"),
          scope = url.searchParams.get("scope") ?? undefined;
        if (req.method === "GET" && path === "/api/generation/settings")
          return json(integration.settings());
        if (req.method === "PATCH" && path === "/api/generation/settings")
          return json(integration.configure(await readJson(req)));
        if (req.method === "POST" && path === "/api/generation/status")
          return json(integration.status(await readJson(req)));
        if (req.method === "PATCH" && path === "/api/generation/constraints") {
          const body = await readJson(req);
          return json(
            integration.updateConstraints(
              body.clientId,
              body.instanceId,
              body.scope,
              body.limits,
            ),
          );
        }
        if (req.method === "POST" && path === "/api/generation/tasks")
          return json(
            integration.dto(
              await integration.create(await readJson(req, 58 * 1024 * 1024)),
            ),
            201,
          );
        if (req.method === "GET" && path === "/api/generation/request") {
          const task = store.findRequest(clientId, instanceId, url.searchParams.get("requestId"));
          if (!task || !integration.own(task, clientId, instanceId, scope))
            throw new AppError("任务不存在", 404);
          return json(integration.dto(task));
        }
        const match = path.match(
          /^\/api\/generation\/tasks\/([a-f0-9-]{36})(?:\/(cancel|archive))?$/,
        );
        if (match) {
          const task = integration.require(
            match[1],
            clientId,
            instanceId,
            scope,
          );
          if (req.method === "GET" && !match[2])
            return json(integration.dto(task));
          if (req.method === "POST" && match[2] === "cancel") {
            await readJson(req);
            manager.cancel(task.id);
            return json(integration.dto(manager.require(task.id)));
          }
          if (req.method === "POST" && match[2] === "archive") {
            await readJson(req);
            manager.retryArchive(task.id);
            return json(integration.dto(manager.require(task.id)));
          }
        }
      }
      if (req.method === "GET" && path === "/api/presets")
        return json({ presets, submitPaths, statusPaths });
      if (req.method === "GET" && path === "/api/unfinished")
        return json({ counts: store.unfinishedCounts() });
      if (req.method === "GET" && path === "/api/state") {
        const offset = Number(url.searchParams.get("offset") || 0);
        const limit = Number(url.searchParams.get("limit") || 30);
        if (
          !Number.isInteger(offset) ||
          offset < 0 ||
          !Number.isInteger(limit) ||
          limit < 1 ||
          limit > 100
        )
          throw new AppError("分页参数不正确");
        return json(
          manager.snapshot({
            q: url.searchParams.get("q") || "",
            tag: url.searchParams.get("tag") || "",
            status: url.searchParams.get("status") || "",
            offset,
            limit,
          }),
        );
      }
      if (req.method === "GET" && path === "/api/settings")
        return json(manager.publicSettings());
      if (req.method === "PATCH" && path === "/api/settings")
        return json(manager.configure(await readJson(req)));
      if (req.method === "POST" && path === "/api/tasks") {
        const body = await readJson(req);
        if (!body || typeof body !== "object")
          throw new AppError("请提供任务对象");
        return json(
          {
            tasks: manager
              .create(body.tasks || [body])
              .map((task) => ({ id: task.id, status: task.status })),
          },
          201,
        );
      }
      if (req.method === "GET" && path === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        const subscribed = url.searchParams.get("subscribe") === "changes";
        res.write(subscribed ? "event: hello\ndata: {}\n\n" : "event: change\ndata: {}\n\n");
        streams.add(res);
        if (subscribed) subscribers.add(res);
        const heartbeat = setInterval(
          () => res.write(subscribed ? "event: heartbeat\ndata: {}\n\n" : ": heartbeat\n\n"),
          20000,
        );
        res.on("close", () => {
          clearInterval(heartbeat);
          streams.delete(res);
          subscribers.delete(res);
        });
        return;
      }
      const taskRoute = path.match(
        /^\/api\/tasks\/([a-f0-9-]{36})(?:\/(cancel|retry|reconcile|export|archive|callback\/retry))?$/,
      );
      if (taskRoute) {
        const [, id, action] = taskRoute;
        if (req.method === "GET" && (!action || action === "export")) {
          if (action)
            res.setHeader(
              "Content-Disposition",
              `attachment; filename="liblib-task-${id}.json"`,
            );
          return json(manager.detail(id, !!action));
        }
        if (req.method === "POST") {
          const body = await readJson(req);
          if (action === "cancel") return json(manager.cancel(id));
          if (action === "retry") return json(manager.retry(id), 201);
          if (action === "reconcile") return json(manager.reconcile(id, body));
          if (action === "archive") return json(manager.retryArchive(id), 202);
          if (action === "callback/retry")
            return json(manager.retryCallback(id), 202);
        }
      }
      const shared = /^\/shared-[A-Z0-9]{8}\.js$/.test(path);
      if (req.method === "GET" && (shared || Object.hasOwn(staticFiles, path))) {
        const [file, extension] = shared ? [path.slice(1), ".js"] : staticFiles[path];
        const bytes = await readFile(join(extension === ".css" ? publicDir : clientDir, file)).catch(error => {
          if (error.code === "ENOENT") throw new AppError("前端资源不存在，请重新构建或刷新页面", 404);
          throw error;
        });
        if (shared) res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
        res.writeHead(200, { "Content-Type": mime[extension] });
        return res.end(bytes);
      }
      if (req.method === "GET" && path === "/favicon.ico") {
        res.writeHead(204);
        return res.end();
      }
      throw new AppError("接口或页面不存在", 404);
    } catch (error) {
      if (res.headersSent) return res.end();
      json(
        {
          error:
            error instanceof AppError
              ? error.message
              : "本地服务发生错误，请检查数据目录和请求参数",
        },
        error.status || 500,
      );
    }
  });
  let closed = false;
  return {
    server,
    store,
    manager,
    integration,
    balances,
    async listen(listenPort = port) {
      validateRuntime({ directory, host, port: listenPort });
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(listenPort, host);
      });
      manager.runtime.port = server.address().port;
      manager.start();
      return `http://${host.includes(":") ? `[${host}]` : host}:${server.address().port}`;
    },
    async close() {
      if (closed) return;
      closed = true;
      manager.off("change", notify);
      clearTimeout(pendingChange);
      for (const res of streams) res.end();
      await balances.close();
      await manager.stop();
      if (server.listening)
        await new Promise((resolve) => {
          server.close(resolve);
          server.closeIdleConnections();
        });
      store.close();
      unlock();
    },
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  let app;
  try {
    const config = parseStartup();
    if (config.help) {
      console.log(startupHelp);
      process.exit(0);
    }
    app = createApplication({
      ...config.runtime,
      startupSettings: config.settingsOverrides,
      credentials: config.credentials,
    });
    const url = await app.listen();
    console.log(
      `Image Console 已启动：${url}\n监听地址：${config.runtime.host}\n数据目录：${config.runtime.directory}\nLiblib API：${app.manager.publicSettings().hasAccessKey && app.manager.publicSettings().hasSecretKey ? "凭证已配置" : "请在运行设置或环境变量中配置密钥"}\n按 Ctrl+C 退出；重启会恢复队列与远端状态查询。`,
    );
    let exiting = false;
    const shutdown = async () => {
      if (exiting) return;
      exiting = true;
      await app.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    process.on("message", (message) => {
      if (message === "shutdown") void shutdown();
    });
    process.on("disconnect", shutdown);
  } catch (error) {
    console.error(
      `启动失败：${error.code === "EADDRINUSE" ? "端口已被占用，请使用 --port 指定其他端口" : error.message}`,
    );
    if (app) await app.close();
    process.exitCode = 1;
  }
}
