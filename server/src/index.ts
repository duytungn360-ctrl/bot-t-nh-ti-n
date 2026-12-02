import path from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import dotenv from "dotenv";
import express from "express";
import { ZaloBotManager } from "./bot/zaloBot.js";
import { AppDatabase } from "./db/database.js";
import { createApiRouter } from "./routes/api.js";
import { BcmsService } from "./services/bcmsService.js";
import { BigoService } from "./services/bigoService.js";
import { ConfigService } from "./services/configService.js";
import { GeminiBillParser } from "./services/geminiBillParser.js";
import { LedgerService } from "./services/ledger.js";
import { MessageProcessor } from "./services/messageProcessor.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "..", "..");

dotenv.config({ path: path.join(projectRoot, ".env") });
dotenv.config({ path: path.join(projectRoot, "server", ".env") });

const dataDir = path.join(projectRoot, "data");
const dbPath = path.join(dataDir, "zalo-kc-ledger.db");
const uploadsDir = path.join(dataDir, "uploads");
const backupsDir = path.join(dataDir, "backups");
const sessionFilePath = path.join(dataDir, "zalo-session.json");

const database = new AppDatabase(dbPath);
const config = new ConfigService(database);
const ledger = new LedgerService(database);
const bcms = new BcmsService(database, ledger, config);
const bigo = new BigoService(database, ledger, config);
const billParser = new GeminiBillParser(config);
const processor = new MessageProcessor(ledger, config, billParser, uploadsDir, bcms, bigo);
const zaloBot = new ZaloBotManager(sessionFilePath, ledger, config, processor, bigo, bcms);

ledger.ensureDemoDataIfEmpty();

const app = express();
app.use(
  cors({
    origin(origin, callback) {
      // Allow server-to-server / curl / Next.js proxy (no origin), localhost UI, bcms.live, bigo.tv, and Chrome Extensions
      if (
        !origin ||
        origin === "http://localhost:3000" ||
        origin === "http://127.0.0.1:3000" ||
        origin === "https://bcms.live" ||
        origin === "https://www.bigo.tv" ||
        origin.startsWith("chrome-extension://")
      ) {
        callback(null, true);
        return;
      }
      callback(new Error("Blocked by CORS policy"));
    },
    allowedHeaders: ["Content-Type", "X-Bridge-Token"],
  })
);
app.use(express.json({ limit: "12mb" }));
app.use("/uploads", express.static(uploadsDir));
app.use(
  "/api",
  createApiRouter({
    ledger,
    config,
    billParser,
    processor,
    zaloBot,
    bcms,
    bigo,
    uploadsDir,
  })
);

const port = Number(process.env.PORT || 4000);
// Strictly bind to loopback 127.0.0.1 for financial bridge security (not exposed to LAN/Wi-Fi)
const server = app.listen(port, "127.0.0.1", () => {
  console.log(`[ZaloKC] Backend server (127.0.0.1 only) chạy tại http://127.0.0.1:${port}`);
  console.log(`[ZaloKC] SQLite DB: ${dbPath}`);
  console.log(
    `[ZaloKC] Gemini API Key: ${config.getGeminiApiKey() ? "Đã cấu hình" : "Chưa cấu hình (nhập trong .env hoặc Web Dashboard)"}`
  );

  if (config.getZaloAutoConnect() && zaloBot.hasSavedSession()) {
    console.log("[ZaloKC] Đang tự động kết nối lại Zalo từ phiên đã lưu (có tự thử lại 24/7)...");
    zaloBot.startAutoConnectWithRetry();
  }
});

// Periodic 6-hour housekeeping (prunes ancient logs/outbox, deletes >30d approved bill images & >7d QR images,
// rotates data/backups keeping 15 newest, and checkpoints SQLite WAL for years of lag-free 24/7 operation)
function runHousekeeping() {
  try {
    const cleaned = ledger.runPeriodicMaintenance({
      uploadsDir,
      backupsDir,
      receiptRetentionDays: 30,
      qrRetentionDays: 7,
      maxBackups: 15,
    });
    const anythingCleaned =
      cleaned.prunedLogs > 0 ||
      cleaned.prunedOutbox > 0 ||
      cleaned.prunedReceiptImages > 0 ||
      cleaned.prunedQrImages > 0 ||
      cleaned.prunedBackups > 0;
    if (anythingCleaned) {
      const freedMb = (cleaned.freedBytes / (1024 * 1024)).toFixed(1);
      const parts: string[] = [];
      if (cleaned.prunedReceiptImages > 0) parts.push(`${cleaned.prunedReceiptImages} ảnh bill >30 ngày`);
      if (cleaned.prunedQrImages > 0) parts.push(`${cleaned.prunedQrImages} ảnh QR >7 ngày`);
      if (cleaned.prunedBackups > 0) parts.push(`${cleaned.prunedBackups} backup DB cũ`);
      if (cleaned.prunedLogs > 0) parts.push(`${cleaned.prunedLogs} log >30 ngày`);
      if (cleaned.prunedOutbox > 0) parts.push(`${cleaned.prunedOutbox} hàng đợi gửi >14 ngày`);
      ledger.addLog(
        "info",
        "system.maintenance",
        `Bảo trì 24/7: đã dọn ${parts.join(", ")}${cleaned.freedBytes > 0 ? ` (giải phóng ${freedMb} MB)` : ""}.`
      );
    }
  } catch (err) {
    console.error("[ZaloKC] Lỗi bảo trì định kỳ:", err);
  }
}

const startupMaintenanceTimer = setTimeout(runHousekeeping, 30_000);
startupMaintenanceTimer.unref?.();
const maintenanceTimer = setInterval(runHousekeeping, 6 * 60 * 60_000);
maintenanceTimer.unref?.();

// 24/7 Process Safety Guards: prevent transient zca-js WebSocket/network hiccups from crashing the server!
process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  console.error("[ZaloKC] UnhandledRejection (đã chặn crash):", msg);
  try {
    ledger.addLog("error", "system.unhandled_rejection", `Đã chặn lỗi bất đồng bộ: ${msg.slice(0, 300)}`);
  } catch {
    // ignore secondary DB error
  }
});

process.on("uncaughtException", (err) => {
  const msg = err instanceof Error ? err.message : String(err);
  const isBenignSocketError =
    /websocket is not open|readyState|econnreset|epipe|etimedout|econnaborted|socket hang up|fetch failed/i.test(
      msg
    );
  console.error("[ZaloKC] UncaughtException:", err);
  try {
    ledger.addLog(
      "error",
      "system.uncaught_exception",
      `${isBenignSocketError ? "Lỗi socket tạm thời (đã giữ server sống)" : "Lỗi nghiêm trọng (khởi động lại PM2)"}: ${msg.slice(0, 300)}`
    );
  } catch {
    // ignore
  }
  if (isBenignSocketError) {
    // Keep server alive — Zalo WebSocket watchdog will self-heal seamlessly!
    return;
  }
  // Fatal unexpected error -> flush SQLite cleanly and exit so PM2 immediately restarts cleanly!
  try {
    database.close();
  } catch {
    // ignore
  }
  process.exit(1);
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("\n[ZaloKC] Đang dừng server...");
  clearTimeout(startupMaintenanceTimer);
  clearInterval(maintenanceTimer);
  const forceExit = setTimeout(() => process.exit(0), 5_000);
  forceExit.unref?.();
  void zaloBot.disconnect(false).finally(() => {
    server.close(() => {
      try {
        database.close();
      } catch {
        // ignore
      }
      process.exit(0);
    });
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
