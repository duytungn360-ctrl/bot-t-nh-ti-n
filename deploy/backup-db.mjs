import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "..");

const sourceDbPath = path.join(projectRoot, "data", "zalo-kc-ledger.db");
const backupsDir = path.join(projectRoot, "data", "backups");

function timestampTag() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

if (!fs.existsSync(sourceDbPath)) {
  console.error(`[Backup] Khong tim thay database: ${sourceDbPath}`);
  process.exit(1);
}

const customOut = process.argv[2]?.trim();
const outPath = customOut
  ? path.resolve(projectRoot, customOut)
  : path.join(backupsDir, `zalo-kc-${timestampTag()}.db`);

fs.mkdirSync(path.dirname(outPath), { recursive: true });
if (fs.existsSync(outPath)) {
  fs.unlinkSync(outPath);
}

// Use SQLite VACUUM INTO for a 100% transactionally consistent single-file snapshot (flushes WAL safely!)
const escapedOut = outPath.replace(/'/g, "''");
const src = new DatabaseSync(sourceDbPath, { readOnly: false });
try {
  src.exec("PRAGMA busy_timeout = 10000;");
  src.exec(`VACUUM INTO '${escapedOut}';`);
} finally {
  src.close();
}

// Verify integrity & key counts on the freshly created backup file
const verify = new DatabaseSync(outPath, { readOnly: true });
try {
  const check = verify.prepare("PRAGMA integrity_check;").get();
  const status = Object.values(check || {})[0];
  if (status !== "ok") {
    throw new Error(`SQLite integrity_check failed: ${String(status)}`);
  }
  const groupsCount = Number(verify.prepare("SELECT COUNT(*) AS c FROM groups").get()?.c ?? 0);
  const activeGroupsCount = Number(
    verify.prepare("SELECT COUNT(*) AS c FROM groups WHERE is_active = 1").get()?.c ?? 0
  );
  const entriesCount = Number(
    verify.prepare("SELECT COUNT(*) AS c FROM ledger_entries").get()?.c ?? 0
  );
  const sizeKb = Math.round(fs.statSync(outPath).size / 1024);
  console.log(
    `[Backup] OK -> ${outPath} (${sizeKb} KB | ${groupsCount} nhom, ${activeGroupsCount} dang bat, ${entriesCount} dong so)`
  );
} finally {
  verify.close();
}

// Auto-prune default backups directory to keep the 30 newest snapshots
if (!customOut && fs.existsSync(backupsDir)) {
  const files = fs
    .readdirSync(backupsDir)
    .filter((f) => f.startsWith("zalo-kc-") && f.endsWith(".db"))
    .map((f) => {
      const full = path.join(backupsDir, f);
      return { f, full, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);

  for (const old of files.slice(30)) {
    try {
      fs.unlinkSync(old.full);
    } catch {
      // ignore
    }
  }
}
