const path = require('node:path');
const root = __dirname;
const fs = require('node:fs');
const launchFile = path.join(root, 'var/production/launch.json');
const memoryMiB = fs.existsSync(launchFile)
  ? (JSON.parse(fs.readFileSync(launchFile, 'utf8').replace(/^\uFEFF/, '')).pm2MaxMemoryMiB ?? 1024) : 1024;
if (!Number.isInteger(memoryMiB) || memoryMiB < 0 || memoryMiB > 32768)
  throw new Error('pm2MaxMemoryMiB 必须为 0–32768 的整数');

module.exports = {
  apps: [
    {
      name: 'qq-harness',
      cwd: root,
      script: path.join(root, 'scripts/start-live.mjs'),
      interpreter: process.execPath,
      exec_mode: 'fork',
      instances: 1,
      autostart: true,
      autorestart: true,
      min_uptime: '10s',
      max_restarts: 10,
      restart_delay: 3000,
      // PM2 7 compares even a zero threshold. An unreachable numeric cap also replaces
      // an existing saved cap when the user selects off and restarts from this config.
      max_memory_restart: memoryMiB === 0 ? Number.MAX_SAFE_INTEGER : `${memoryMiB}M`,
      wait_ready: true,
      listen_timeout: 30000,
      shutdown_with_message: true,
      kill_timeout: 30000,
      windowsHide: true,
      vizion: false,
      out_file: path.join(root, 'var/logs/pm2-out.log'),
      error_file: path.join(root, 'var/logs/pm2-error.log'),
      merge_logs: true,
      time: true,
      // 令牌仅在应用内部从 launch.json 加载，不写入 PM2 配置和 dump。
      env: { NODE_ENV: 'production', HARNESS_PM2: '1' },
    },
  ],
};
