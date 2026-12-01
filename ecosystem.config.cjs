const path = require("node:path");

module.exports = {
  apps: [
    {
      name: "zalokc-server",
      cwd: __dirname,
      script: "./server/dist/index.js",
      exec_mode: "fork",
      instances: 1,
      autorestart: true,
      watch: false,
      max_restarts: 50,
      restart_delay: 3000,
      max_memory_restart: "1G",
      time: true,
      out_file: "./logs/server-out.log",
      error_file: "./logs/server-err.log",
      merge_logs: true,
      env: {
        NODE_ENV: "production",
        PORT: "4000",
      },
    },
    {
      name: "zalokc-web",
      cwd: path.join(__dirname, "web"),
      script: "./node_modules/next/dist/bin/next",
      args: "start -p 3000 -H 127.0.0.1",
      exec_mode: "fork",
      instances: 1,
      autorestart: true,
      watch: false,
      max_restarts: 50,
      restart_delay: 3000,
      max_memory_restart: "1G",
      time: true,
      out_file: path.join(__dirname, "logs", "web-out.log"),
      error_file: path.join(__dirname, "logs", "web-err.log"),
      merge_logs: true,
      env: {
        NODE_ENV: "production",
        BACKEND_URL: "http://127.0.0.1:4000",
      },
    },
  ],
};
