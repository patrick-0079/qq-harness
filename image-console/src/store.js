import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
  closeSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { activeStatuses } from "./task-state.js";
import { TaskQueries } from "./task-queries.js";
export { activeStatuses, terminalStatuses } from "./task-state.js";

// Keep the scheduler's partial index and its query on the same predicate.
// Completed tasks may contain large media payloads and need no further polling.
const backgroundWork = `
  status IN ('succeeded', 'failed', 'cancelled')
  AND NOT coalesce(json_extract(data, '$.archived'), 0)
  AND (
    (status = 'succeeded' AND json_extract(data, '$.archiveStatus') = 'pending')
    OR (json_extract(data, '$.callback') IS NOT NULL
      AND coalesce(json_extract(data, '$.callback.status'), '') NOT IN ('delivered', 'failed', 'sending')
      AND coalesce(json_extract(data, '$.archiveStatus'), '') NOT IN ('pending', 'saving'))
  )`;

function processOwnsLock(pid, lockTime) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
  }

  let startedAt;
  try {
    if (pid === process.pid) {
      startedAt = Date.now() - process.uptime() * 1000;
    } else if (process.platform === "win32") {
      const startTime = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
        ],
        { encoding: "utf8", windowsHide: true, timeout: 5000, stdio: ["ignore", "pipe", "pipe"] },
      );
      startedAt = Date.parse(startTime.trim());
    }
  } catch {
    // An inaccessible process may still own the lock.
    return true;
  }
  return !Number.isFinite(startedAt) || startedAt <= lockTime + 1000;
}

function readLock(path) {
  try {
    return { contents: readFileSync(path, "utf8"), modified: statSync(path).mtimeMs };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

function reapLock(dir, path, staleLock) {
  // A separate SQLite file supplies a crash-released mutex just for stale-lock
  // cleanup. Without it, two reapers can unlink a lock acquired between checks.
  const recovery = new DatabaseSync(join(dir, ".console-lock-recovery.sqlite"));
  try {
    recovery.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE;");
    const current = readLock(path);
    if (current?.contents === staleLock.contents && current.modified === staleLock.modified) {
      try {
        unlinkSync(path);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  } finally {
    recovery.close();
  }
}

export function lockDirectory(dir) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "console.lock");
  const token = randomUUID();
  const content = JSON.stringify({ pid: process.pid, token });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try {
        writeFileSync(fd, content);
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          if (JSON.parse(readFileSync(path, "utf8")).token === token)
            unlinkSync(path);
        } catch {}
      };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const previous = readLock(path);
    if (!previous) continue;
    let owner;
    try {
      owner = JSON.parse(previous.contents);
    } catch {
      // Malformed contents cannot establish that another instance is gone.
    }
    if (
      !Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || owner.pid > 2147483647 ||
      typeof owner.token !== "string" || !owner.token
    ) {
      throw Error(
        "数据目录锁文件无效，请确认没有运行实例后移除 console.lock",
      );
    }
    if (processOwnsLock(owner.pid, previous.modified))
      throw Error(
        "此数据目录已有运行实例，请关闭原实例或使用其他 LIBLIB_DATA_DIR",
      );
    reapLock(dir, path, previous);
  }
  throw Error("无法获得数据目录锁");
}

export class Store {
  constructor(dir, initialSettings) {
    this.directory = dir;
    mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(join(dir, "liblib.sqlite"));
    this.db
      .exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, status TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status, created_at);
      CREATE INDEX IF NOT EXISTS tasks_background_v1 ON tasks(created_at) WHERE ${backgroundWork};
      CREATE UNIQUE INDEX IF NOT EXISTS tasks_client_request ON tasks(
        json_extract(data, '$.origin.clientId'), json_extract(data, '$.origin.instanceId'), json_extract(data, '$.origin.requestId'))
        WHERE json_extract(data, '$.origin.requestId') IS NOT NULL;
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
        time INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_task ON events(task_id, id);`);
    this.queries = new TaskQueries(this.db);
    // Preparing the upsert recompiles all expression indexes. Reuse it across
    // progress writes and batch imports on the same connection.
    this.upsertTask = this.db.prepare(
      `INSERT INTO tasks (id, status, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at,
       data=excluded.data`,
    );
    this.selectTask = this.db.prepare("SELECT data FROM tasks WHERE id = ?");
    if (!this.getMeta("settings")) this.setMeta("settings", initialSettings);
  }
  getMeta(key) {
    const row = this.db
      .prepare("SELECT value FROM metadata WHERE key = ?")
      .get(key);
    return row ? JSON.parse(row.value) : null;
  }
  setMeta(key, value) {
    this.db
      .prepare(
        "INSERT INTO metadata VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, JSON.stringify(value));
  }
  transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  getTask(id) {
    const row = this.selectTask.get(id);
    return row ? JSON.parse(row.data) : null;
  }
  saveTask(task) {
    this.upsertTask.run(task.id, task.status, task.createdAt, task.updatedAt, JSON.stringify(task));
  }
  findRequest(clientId, instanceId, requestId) {
    // Match the unique tasks_client_request index, including archived requests.
    const row = this.db.prepare(`SELECT data FROM tasks
      WHERE json_extract(data, '$.origin.clientId') = ?
        AND json_extract(data, '$.origin.instanceId') = ?
        AND json_extract(data, '$.origin.requestId') = ?`).get(clientId, instanceId, requestId);
    return row ? JSON.parse(row.data) : null;
  }
  unfinishedCounts() {
    const statuses = ["queued", ...activeStatuses];
    const rows = this.db.prepare(`SELECT status, count(*) AS total FROM tasks
      WHERE status IN (${statuses.map(() => "?").join(",")})
        AND NOT coalesce(json_extract(data, '$.archived'), 0)
      GROUP BY status`).all(...statuses);
    return Object.fromEntries(rows.map(({ status, total }) => [status, total]));
  }
  nextQueued() {
    const row = this.db.prepare(`SELECT data FROM tasks WHERE status = 'queued'
      AND NOT coalesce(json_extract(data, '$.archived'), 0)
      ORDER BY created_at, rowid LIMIT 1`).get();
    return row ? JSON.parse(row.data) : null;
  }
  backgroundTasks(now) {
    const rows = this.db.prepare(`SELECT data FROM tasks INDEXED BY tasks_background_v1
      WHERE ${backgroundWork}
      AND (json_extract(data, '$.archiveStatus') = 'pending'
        OR coalesce(json_extract(data, '$.callback.nextAttemptAt'), 0) <= ?)
      ORDER BY created_at, rowid`).all(now);
    return rows.map((row) => JSON.parse(row.data));
  }
  tasks(statuses, { includeArchived = false } = {}) {
    const rows = statuses
      ? this.db
          .prepare(
            `SELECT data FROM tasks WHERE status IN (${statuses.map(() => "?").join(",")}) ORDER BY created_at, rowid`,
          )
          .all(...statuses)
      : this.db
          .prepare(
            "SELECT data FROM tasks ORDER BY created_at DESC, rowid DESC",
          )
          .all();
    return rows
      .map((row) => JSON.parse(row.data))
      .filter((task) => includeArchived || !task.archived);
  }
  migrateLegacyTasks(now) {
    this.transaction(() => {
      const settings = this.getMeta("settings");
      if (Object.hasOwn(settings, "mode")) {
        delete settings.mode;
        this.setMeta("settings", settings);
      }
      for (const task of this.queries.legacyTasks()) {
        if (task.mode === "mock") {
          task.archived = true;
          task.legacySimulation = true;
          task.images = [];
          if (["queued", ...activeStatuses].includes(task.status)) {
            task.status = "cancelled";
            task.finishedAt = now;
          }
          task.updatedAt = now;
          this.event(task.id, now, "archived", {
            message: "旧版模拟记录已归档，不会调用真实 API",
          });
        }
        delete task.mode;
        this.saveTask(task);
      }
    });
  }
  event(taskId, time, kind, data = {}) {
    this.db
      .prepare(
        "INSERT INTO events(task_id, time, kind, data) VALUES (?, ?, ?, ?)",
      )
      .run(taskId, time, kind, JSON.stringify(data));
  }
  events(taskId, limit = 200) {
    const rows = limit
      ? this.db
          .prepare(
            "SELECT * FROM events WHERE task_id = ? ORDER BY id DESC LIMIT ?",
          )
          .all(taskId, limit)
          .reverse()
      : this.db
          .prepare("SELECT * FROM events WHERE task_id = ? ORDER BY id")
          .all(taskId);
    return rows.map((row) => ({
      id: row.id,
      time: row.time,
      kind: row.kind,
      ...JSON.parse(row.data),
    }));
  }
  close() {
    this.db.close();
  }
}
