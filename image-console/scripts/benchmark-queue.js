import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaults } from "../src/config.js";
import { TaskManager } from "../src/manager.js";
import { Store } from "../src/store.js";

// Exercise the 200 ms scheduler in isolation. Never open the configured directory.
const directory = mkdtempSync(join(tmpdir(), "image-console-benchmark-"));
let store, manager;
try {
  store = new Store(directory, defaults);
  manager = new TaskManager(store, {
    env: {},
    providerFactory() { throw new Error("基准测试不允许提交生成任务"); },
  });
  let inserted = 0;
  for (const history of [0, 1000, 5000]) {
    store.transaction(() => {
      while (inserted < history) {
        const id = ++inserted;
        store.saveTask({
          id: String(id),
          createdAt: id,
          updatedAt: id,
          status: "succeeded",
          archiveStatus: "complete",
          title: "x".repeat(2048),
        });
      }
    });
    const samples = [];
    for (let i = 0; i < 24; i++) {
      const start = performance.now();
      manager.tick();
      if (i >= 3) samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    console.log(`已完成 ${history} 条，调度中位耗时 ${samples[10].toFixed(3)} ms，P95 ${samples[19].toFixed(3)} ms`);
  }
} finally {
  await manager?.stop();
  store?.close();
  rmSync(directory, { recursive: true, force: true });
}
