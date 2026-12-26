import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { lockDirectory } from "../src/store.js";

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "image-console-lock-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, file: join(directory, "console.lock") };
}

test("an active lock prevents another writer", (t) => {
  const { directory, file } = fixture(t);
  const release = lockDirectory(directory);
  const contents = readFileSync(file, "utf8");

  assert.throws(() => lockDirectory(directory), /此数据目录已有运行实例/);
  assert.equal(readFileSync(file, "utf8"), contents);
  release();
  assert.equal(existsSync(file), false);
});

test("a PID that started after a legacy lock was written cannot own it", (t) => {
  const { directory, file } = fixture(t);
  const previous = { pid: process.pid, token: "legacy" };
  writeFileSync(file, JSON.stringify(previous));
  const beforeStart = new Date(Date.now() - process.uptime() * 1000 - 60_000);
  utimesSync(file, beforeStart, beforeStart);

  const release = lockDirectory(directory);
  const current = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(current.pid, process.pid);
  assert.notEqual(current.token, previous.token);
  release();
});

test("Windows checks a reused PID's process start time without stopping it", {
  skip: process.platform !== "win32",
}, async (t) => {
  const { directory, file } = fixture(t);
  const other = spawn(process.execPath, ["-e", 'process.on("message", () => {})'], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
  });
  const exited = once(other, "exit");

  try {
    await once(other, "spawn");
    const previous = JSON.stringify({ pid: other.pid, token: "legacy" });
    writeFileSync(file, previous);
    assert.throws(() => lockDirectory(directory), /此数据目录已有运行实例/);
    assert.equal(readFileSync(file, "utf8"), previous);

    const beforeStart = new Date(Date.now() - 60_000);
    utimesSync(file, beforeStart, beforeStart);
    const release = lockDirectory(directory);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).pid, process.pid);
    assert.equal(other.exitCode, null);
    release();
  } finally {
    if (other.connected) other.disconnect();
    await exited;
  }
});

test("unknown ownership leaves the directory locked", (t) => {
  const { directory, file } = fixture(t);
  writeFileSync(file, "{}");

  assert.throws(() => lockDirectory(directory), /数据目录锁文件无效/);
  assert.equal(readFileSync(file, "utf8"), "{}");
});

test("concurrent recovery of a dead legacy owner admits only one writer", { timeout: 15000 }, async (t) => {
  const { directory, file } = fixture(t);
  const previous = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(previous.status, 0);
  writeFileSync(file, JSON.stringify({ pid: previous.pid, token: "legacy" }));

  const storeUrl = JSON.stringify(new URL("../src/store.js", import.meta.url).href);
  const source = `
    import { lockDirectory } from ${storeUrl};
    process.once('message', (directory) => {
      try {
        const release = lockDirectory(directory);
        process.once('disconnect', release);
        process.send({ acquired: true });
      } catch (error) {
        process.send({ acquired: false, message: error.message }, () => process.disconnect());
      }
    });
  `;
  const workers = [0, 1].map(() => spawn(process.execPath, ["--input-type=module", "-e", source], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
  }));
  const exits = workers.map((worker) => once(worker, "exit"));

  try {
    const outcomes = workers.map((worker) => once(worker, "message"));
    for (const worker of workers) worker.send(directory);
    const results = (await Promise.all(outcomes)).map(([result]) => result);
    const winners = results.filter((result) => result.acquired);
    assert.equal(winners.length, 1, JSON.stringify(results));
    assert.notEqual(JSON.parse(readFileSync(file, "utf8")).token, "legacy");
  } finally {
    for (const worker of workers) {
      if (worker.connected) worker.disconnect();
    }
    await Promise.all(exits);
  }
  assert.equal(existsSync(file), false);
});
