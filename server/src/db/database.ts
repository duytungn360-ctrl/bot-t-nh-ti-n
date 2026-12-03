import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

export class AppDatabase {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      const dir = path.dirname(dbPath);
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA foreign_keys = ON;");
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
    }
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS owner_bank_accounts (
        id TEXT PRIMARY KEY,
        bank_name TEXT NOT NULL,
        account_name TEXT NOT NULL,
        account_number TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS admin_users (
        zalo_user_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'staff',
        note TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS groups (
        id TEXT PRIMARY KEY,
        zalo_group_id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 0,
        kc_rate REAL NOT NULL DEFAULT 0,
        auto_approve_threshold REAL NOT NULL DEFAULT 0.85,
        creator_zalo_id TEXT,
        note TEXT,
        bcms_ctv_id TEXT,
        bcms_ctv_name TEXT,
        bcms_sync_mode TEXT NOT NULL DEFAULT 'off',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS group_members (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        zalo_user_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        avatar_url TEXT,
        is_group_admin INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE(group_id, zalo_user_id),
        FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS transfer_bills (
        id TEXT PRIMARY KEY,
        short_code TEXT NOT NULL,
        group_id TEXT NOT NULL,
        direction TEXT NOT NULL DEFAULT 'incoming',
        sender_zalo_id TEXT,
        sender_name TEXT,
        amount INTEGER NOT NULL,
        bank_name TEXT,
        sender_name_raw TEXT,
        receiver_name_raw TEXT,
        receiver_account_raw TEXT,
        receiver_bank_raw TEXT,
        matched_owner_bank_id TEXT,
        bank_match_note TEXT,
        transaction_code TEXT,
        transfer_time TEXT,
        memo TEXT,
        image_path TEXT,
        image_hash TEXT,
        confidence REAL NOT NULL DEFAULT 0,
        ai_reasoning TEXT,
        ai_raw_json TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        duplicate_of_bill_id TEXT,
        source_message_id TEXT,
        created_at TEXT NOT NULL,
        reviewed_at TEXT,
        FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE,
        FOREIGN KEY (matched_owner_bank_id) REFERENCES owner_bank_accounts(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS ledger_entries (
        id TEXT PRIMARY KEY,
        short_code TEXT NOT NULL,
        group_id TEXT NOT NULL,
        entry_type TEXT NOT NULL,
        kc_amount INTEGER NOT NULL DEFAULT 0,
        rate_used REAL,
        vnd_delta INTEGER NOT NULL,
        anchor_balance INTEGER,
        balance_after INTEGER NOT NULL,
        note TEXT,
        created_by_zalo_id TEXT,
        created_by_name TEXT,
        bill_id TEXT,
        source_message_id TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE,
        FOREIGN KEY (bill_id) REFERENCES transfer_bills(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_ledger_group ON ledger_entries(group_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_ledger_bill ON ledger_entries(bill_id);
      CREATE INDEX IF NOT EXISTS idx_bills_group ON transfer_bills(group_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bills_txcode ON transfer_bills(group_id, transaction_code);
      CREATE INDEX IF NOT EXISTS idx_bills_hash ON transfer_bills(group_id, image_hash);

      CREATE TABLE IF NOT EXISTS bot_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        level TEXT NOT NULL,
        group_id TEXT,
        event TEXT NOT NULL,
        message TEXT NOT NULL,
        meta_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_logs_created ON bot_logs(id DESC);

      CREATE TABLE IF NOT EXISTS bcms_ctvs (
        bcms_user_id TEXT PRIMARY KEY,
        bcms_name TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bcms_tasks (
        id TEXT PRIMARY KEY,
        short_code TEXT NOT NULL,
        group_id TEXT NOT NULL,
        bcms_ctv_id TEXT NOT NULL,
        bcms_ctv_name TEXT NOT NULL,
        action TEXT NOT NULL,
        execution_mode TEXT NOT NULL DEFAULT 'approve_pending',
        kc_amount INTEGER NOT NULL,
        rate_used REAL NOT NULL,
        note TEXT,
        requested_by_zalo_id TEXT NOT NULL,
        requested_by_name TEXT NOT NULL,
        already_recorded_in_ledger INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        bcms_tx_id TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        completed_at TEXT,
        FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_bcms_tasks_status ON bcms_tasks(status, created_at DESC);

      CREATE TABLE IF NOT EXISTS bcms_synced_txs (
        bcms_tx_id TEXT PRIMARY KEY,
        group_id TEXT,
        action TEXT NOT NULL,
        bcms_ctv_name TEXT,
        kc_amount INTEGER NOT NULL,
        ledger_entry_id TEXT,
        task_id TEXT,
        synced_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS group_bcms_ctvs (
        bcms_user_id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        bcms_name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_group_bcms_ctvs_group ON group_bcms_ctvs(group_id);

      CREATE TABLE IF NOT EXISTS bcms_pending_alerts (
        bcms_request_id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        bcms_ctv_id TEXT NOT NULL,
        bcms_ctv_name TEXT NOT NULL,
        kc_amount INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'notified',
        task_id TEXT,
        notified_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_bcms_pending_alerts_group ON bcms_pending_alerts(group_id, status, notified_at DESC);

      CREATE TABLE IF NOT EXISTS zalo_outbox (
        id TEXT PRIMARY KEY,
        zalo_group_id TEXT NOT NULL,
        text TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_zalo_outbox_status ON zalo_outbox(status, created_at ASC);

      CREATE TABLE IF NOT EXISTS bigo_withdraw_orders (
        id TEXT PRIMARY KEY,
        short_code TEXT NOT NULL,
        group_id TEXT NOT NULL,
        sender_zalo_id TEXT,
        sender_name TEXT NOT NULL,
        bigo_id TEXT NOT NULL,
        beans_amount INTEGER NOT NULL DEFAULT 0,
        usd_amount REAL NOT NULL,
        reseller_name TEXT,
        order_time TEXT,
        bank_name TEXT,
        bank_account TEXT,
        account_holder TEXT,
        image_path TEXT,
        image_hash TEXT,
        confidence REAL NOT NULL DEFAULT 0,
        ai_reasoning TEXT,
        ai_raw_json TEXT,
        rate_used REAL,
        vnd_amount INTEGER NOT NULL DEFAULT 0,
        portal_status TEXT,
        portal_nickname TEXT,
        portal_verified INTEGER NOT NULL DEFAULT 0,
        portal_order_key TEXT UNIQUE,
        status TEXT NOT NULL DEFAULT 'verifying',
        reject_reason TEXT,
        ledger_entry_id TEXT,
        reviewed_by TEXT,
        source_message_id TEXT,
        created_at TEXT NOT NULL,
        verified_at TEXT,
        FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_bigo_withdraw_group ON bigo_withdraw_orders(group_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bigo_withdraw_hash ON bigo_withdraw_orders(image_hash);
      CREATE INDEX IF NOT EXISTS idx_bigo_withdraw_status ON bigo_withdraw_orders(status, created_at DESC);

      CREATE TABLE IF NOT EXISTS bean_rate_broadcast_jobs (
        id TEXT PRIMARY KEY,
        raw_message TEXT NOT NULL,
        tiers_json TEXT NOT NULL,
        requested_by_zalo_id TEXT NOT NULL,
        requested_by_name TEXT NOT NULL,
        notify_thread_id TEXT,
        total_groups INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'running',
        created_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_bean_broadcast_jobs_status ON bean_rate_broadcast_jobs(status, created_at DESC);

      CREATE TABLE IF NOT EXISTS bean_rate_broadcast_items (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        zalo_group_id TEXT NOT NULL,
        group_name TEXT NOT NULL,
        message_text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        sent_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(job_id, group_id),
        FOREIGN KEY (job_id) REFERENCES bean_rate_broadcast_jobs(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_bean_broadcast_items_job ON bean_rate_broadcast_items(job_id, status, created_at ASC);

      CREATE TABLE IF NOT EXISTS bigo_unconfirmed_reminders (
        portal_order_key TEXT PRIMARY KEY,
        bigo_order_id TEXT,
        group_id TEXT,
        zalo_group_id TEXT,
        group_name TEXT,
        bigo_id TEXT NOT NULL,
        portal_nickname TEXT,
        beans_amount INTEGER NOT NULL DEFAULT 0,
        usd_amount REAL NOT NULL DEFAULT 0,
        order_time TEXT,
        avatar_url TEXT,
        portal_status TEXT NOT NULL DEFAULT 'Hóa đơn chưa được xác nhận',
        status TEXT NOT NULL DEFAULT 'tracking',
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        reminder_count INTEGER NOT NULL DEFAULT 0,
        last_reminded_at TEXT,
        daily_window_start TEXT,
        daily_reminder_count INTEGER NOT NULL DEFAULT 0,
        force_remind_requested_at TEXT,
        last_image_path TEXT,
        completed_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bigo_unconf_status ON bigo_unconfirmed_reminders(status, last_seen_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bigo_unconf_group ON bigo_unconfirmed_reminders(group_id, status);

      CREATE TABLE IF NOT EXISTS bigo_unconfirmed_queue (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        zalo_group_id TEXT NOT NULL,
        group_name TEXT NOT NULL,
        portal_order_keys_json TEXT NOT NULL,
        message_text TEXT NOT NULL,
        attachment_path TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_bigo_unconf_queue_status ON bigo_unconfirmed_queue(status, created_at ASC);

      CREATE TABLE IF NOT EXISTS bigo_official_review_claims (
        portal_order_key TEXT PRIMARY KEY,
        bigo_id TEXT NOT NULL,
        usd_amount REAL NOT NULL DEFAULT 0,
        order_time TEXT,
        status TEXT NOT NULL DEFAULT 'claimed',
        claimed_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bigo_claims_time ON bigo_official_review_claims(claimed_at DESC);

      CREATE TABLE IF NOT EXISTS zalo_processed_messages (
        msg_id TEXT PRIMARY KEY,
        zalo_group_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_zalo_proc_created ON zalo_processed_messages(created_at ASC);

      CREATE TABLE IF NOT EXISTS pending_photo_jobs (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        zalo_group_id TEXT NOT NULL,
        sender_zalo_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        msg_id TEXT,
        cli_msg_id TEXT,
        caption TEXT,
        quote_json TEXT,
        urls_json TEXT NOT NULL,
        local_file_path TEXT,
        original_ext TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pending_photo_due ON pending_photo_jobs(status, next_retry_at ASC);
    `);

    // Safe forward migration for existing DB files
    const cols = this.db
      .prepare("PRAGMA table_info(ledger_entries)")
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "anchor_balance")) {
      this.db.exec("ALTER TABLE ledger_entries ADD COLUMN anchor_balance INTEGER;");
      this.db.exec(
        "UPDATE ledger_entries SET anchor_balance = balance_after WHERE entry_type = 'balance_set' AND anchor_balance IS NULL;"
      );
    }

    const adminCols = this.db
      .prepare("PRAGMA table_info(admin_users)")
      .all() as Array<{ name: string }>;
    if (!adminCols.some((c) => c.name === "role")) {
      this.db.exec("ALTER TABLE admin_users ADD COLUMN role TEXT NOT NULL DEFAULT 'staff';");
      this.db.exec(
        "UPDATE admin_users SET role = 'owner' WHERE zalo_user_id = 'demo-admin-tung';"
      );
    }

    const billCols = this.db
      .prepare("PRAGMA table_info(transfer_bills)")
      .all() as Array<{ name: string }>;
    if (!billCols.some((c) => c.name === "direction")) {
      this.db.exec("ALTER TABLE transfer_bills ADD COLUMN direction TEXT NOT NULL DEFAULT 'incoming';");
    }

    const groupCols = this.db
      .prepare("PRAGMA table_info(groups)")
      .all() as Array<{ name: string }>;
    if (!groupCols.some((c) => c.name === "bcms_ctv_id")) {
      this.db.exec("ALTER TABLE groups ADD COLUMN bcms_ctv_id TEXT;");
    }
    if (!groupCols.some((c) => c.name === "bcms_ctv_name")) {
      this.db.exec("ALTER TABLE groups ADD COLUMN bcms_ctv_name TEXT;");
    }
    if (!groupCols.some((c) => c.name === "bcms_sync_mode")) {
      this.db.exec("ALTER TABLE groups ADD COLUMN bcms_sync_mode TEXT NOT NULL DEFAULT 'off';");
    }
    if (!groupCols.some((c) => c.name === "bean_rate")) {
      this.db.exec("ALTER TABLE groups ADD COLUMN bean_rate REAL NOT NULL DEFAULT 0;");
    }
    if (!groupCols.some((c) => c.name === "bean_rate_tiers_json")) {
      this.db.exec("ALTER TABLE groups ADD COLUMN bean_rate_tiers_json TEXT;");
    }
    if (!groupCols.some((c) => c.name === "thu_rate")) {
      this.db.exec("ALTER TABLE groups ADD COLUMN thu_rate REAL NOT NULL DEFAULT 0;");
    }
    if (!groupCols.some((c) => c.name === "po_rate")) {
      this.db.exec("ALTER TABLE groups ADD COLUMN po_rate REAL NOT NULL DEFAULT 0;");
    }
    if (!groupCols.some((c) => c.name === "tik_rate")) {
      this.db.exec("ALTER TABLE groups ADD COLUMN tik_rate REAL NOT NULL DEFAULT 0;");
    }
    if (!groupCols.some((c) => c.name === "tik_mode")) {
      this.db.exec("ALTER TABLE groups ADD COLUMN tik_mode TEXT NOT NULL DEFAULT 'debit';");
    }
    if (!groupCols.some((c) => c.name === "thu_mode")) {
      this.db.exec("ALTER TABLE groups ADD COLUMN thu_mode TEXT NOT NULL DEFAULT 'credit';");
      // Smart default: "Thụ ĐLKC CƯỜNG VIUU" is Kiểu 2 (debit = ADM sells thụ to customer)
      const allGroupRows = this.db
        .prepare("SELECT id, name FROM groups")
        .all() as Array<{ id: string; name: string }>;
      const setDebitStmt = this.db.prepare("UPDATE groups SET thu_mode = 'debit' WHERE id = ?");
      for (const row of allGroupRows) {
        const norm = String(row.name || "")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/[đĐ]/g, "d")
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        if (norm.includes("thu") && norm.includes("cuong viuu")) {
          setDebitStmt.run(row.id);
        }
      }
    }
    if (!groupCols.some((c) => c.name === "payout_bank_code")) {
      this.db.exec("ALTER TABLE groups ADD COLUMN payout_bank_code TEXT;");
    }
    if (!groupCols.some((c) => c.name === "payout_bank_name")) {
      this.db.exec("ALTER TABLE groups ADD COLUMN payout_bank_name TEXT;");
    }
    if (!groupCols.some((c) => c.name === "payout_account_number")) {
      this.db.exec("ALTER TABLE groups ADD COLUMN payout_account_number TEXT;");
    }
    if (!groupCols.some((c) => c.name === "payout_account_name")) {
      this.db.exec("ALTER TABLE groups ADD COLUMN payout_account_name TEXT;");
    }
    if (!groupCols.some((c) => c.name === "payout_updated_at")) {
      this.db.exec("ALTER TABLE groups ADD COLUMN payout_updated_at TEXT;");
    }

    const outboxCols = this.db
      .prepare("PRAGMA table_info(zalo_outbox)")
      .all() as Array<{ name: string }>;
    if (!outboxCols.some((c) => c.name === "attachment_path")) {
      this.db.exec("ALTER TABLE zalo_outbox ADD COLUMN attachment_path TEXT;");
    }

    const taskCols = this.db
      .prepare("PRAGMA table_info(bcms_tasks)")
      .all() as Array<{ name: string }>;
    if (!taskCols.some((c) => c.name === "execution_mode")) {
      this.db.exec(
        "ALTER TABLE bcms_tasks ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'approve_pending';"
      );
    }
    if (!taskCols.some((c) => c.name === "claimed_bcms_tx_id")) {
      this.db.exec("ALTER TABLE bcms_tasks ADD COLUMN claimed_bcms_tx_id TEXT;");
    }

    const ctvCols = this.db
      .prepare("PRAGMA table_info(bcms_ctvs)")
      .all() as Array<{ name: string }>;
    if (!ctvCols.some((c) => c.name === "current_balance")) {
      this.db.exec("ALTER TABLE bcms_ctvs ADD COLUMN current_balance INTEGER;");
    }
    if (!ctvCols.some((c) => c.name === "credit_limit")) {
      this.db.exec("ALTER TABLE bcms_ctvs ADD COLUMN credit_limit INTEGER;");
    }
    if (!ctvCols.some((c) => c.name === "available_credit")) {
      this.db.exec("ALTER TABLE bcms_ctvs ADD COLUMN available_credit INTEGER;");
    }
    if (!ctvCols.some((c) => c.name === "balance_updated_at")) {
      this.db.exec("ALTER TABLE bcms_ctvs ADD COLUMN balance_updated_at TEXT;");
    }

    // Backfill legacy single group->CTV mappings into the multi-CTV table (idempotent)
    this.db.exec(`
      INSERT OR IGNORE INTO group_bcms_ctvs (bcms_user_id, group_id, bcms_name, created_at)
      SELECT bcms_ctv_id, id, COALESCE(bcms_ctv_name, bcms_ctv_id), updated_at
      FROM groups
      WHERE bcms_ctv_id IS NOT NULL AND TRIM(bcms_ctv_id) != '';
    `);

    // One-time migration: automatically enable ALL existing "Thụ" groups (excluding "Thu hồi...")
    // so VPS immediately turns on every Thụ group on boot while allowing manual per-group override later.
    if (this.getSetting("migration_auto_enable_thu_groups_v1") !== "1") {
      const existingGroups = this.db
        .prepare("SELECT id, name, is_active, thu_mode FROM groups")
        .all() as Array<{ id: string; name: string; is_active: number; thu_mode: string | null }>;
      const now = new Date().toISOString();
      const enableThuStmt = this.db.prepare(
        "UPDATE groups SET is_active = 1, thu_mode = ?, updated_at = ? WHERE id = ?"
      );
      for (const row of existingGroups) {
        const lower = String(row.name || "")
          .normalize("NFC")
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        if (!lower) continue;
        if (/^thu\s+h[ồo]i(?=$|[\s\-_.:/|(+])/.test(lower)) continue;
        if (!/^th[ụu](?=$|[\s\-_.:/|(+])/.test(lower)) continue;

        const normNoAccent = lower
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/[đĐ]/g, "d");
        const isDebitDefault = normNoAccent.includes("thu") && /cuong\s+viu+/.test(normNoAccent);
        const nextMode = row.thu_mode === "debit" || isDebitDefault ? "debit" : "credit";
        if (Number(row.is_active) !== 1 || row.thu_mode !== nextMode) {
          enableThuStmt.run(nextMode, now, row.id);
        }
      }
      this.setSetting("migration_auto_enable_thu_groups_v1", "1");
    }

    // One-time cleanup migration: remove any fixed payout STK accidentally saved on non-Thụ / non-🫘
    // groups (e.g. normal "Ctv ..." groups that once had thu_rate > 0) OR matching Owner bank accounts / names!
    if (this.getSetting("migration_clean_non_thu_bean_payout_stk_v1") !== "1") {
      const ownerAccRows = this.db
        .prepare("SELECT account_number FROM owner_bank_accounts")
        .all() as Array<{ account_number: string }>;
      const ownerDigits = new Set(
        ownerAccRows.map((r) => String(r.account_number || "").replace(/\D/g, "")).filter(Boolean)
      );

      const ownerAdminRows = this.db
        .prepare("SELECT display_name FROM admin_users WHERE role = 'owner'")
        .all() as Array<{ display_name: string }>;
      const normHolder = (s: string | null | undefined) =>
        String(s || "")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/Đ/g, "D")
          .replace(/đ/g, "d")
          .replace(/[^a-zA-Z\s]/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .toUpperCase();
      const ownerNames = new Set<string>(["NGUYEN DUY TUNG", "LE DIEM NHI"]);
      for (const a of ownerAdminRows) {
        const n = normHolder(a.display_name);
        if (n.length >= 6) ownerNames.add(n);
      }

      const groupsWithStk = this.db
        .prepare(
          `SELECT id, name, thu_mode, payout_account_number, payout_account_name
           FROM groups
           WHERE payout_account_number IS NOT NULL AND TRIM(payout_account_number) != ''`
        )
        .all() as Array<{
        id: string;
        name: string;
        thu_mode: string | null;
        payout_account_number: string;
        payout_account_name: string | null;
      }>;

      const clearStkStmt = this.db.prepare(
        `UPDATE groups
         SET payout_bank_code = NULL,
             payout_bank_name = NULL,
             payout_account_number = NULL,
             payout_account_name = NULL,
             payout_updated_at = NULL
         WHERE id = ?`
      );

      for (const row of groupsWithStk) {
        const name = String(row.name || "");
        const lower = name.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
        const isBean = name.includes("🫘");
        const isThu =
          Boolean(lower) &&
          !/^thu\s+h[ồo]i(?=$|[\s\-_.:/|(+])/.test(lower) &&
          /^th[ụu](?=$|[\s\-_.:/|(+])/.test(lower);
        const normNoAccent = lower
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/[đĐ]/g, "d");
        const isCuongViu = normNoAccent.includes("thu") && /cuong\s+viu+/.test(normNoAccent);
        const allowedFixedQrGroup =
          isBean || (isThu && row.thu_mode !== "debit" && !isCuongViu);

        const digits = String(row.payout_account_number || "").replace(/\D/g, "");
        const holder = normHolder(row.payout_account_name);
        const isOwnerStk =
          (digits && ownerDigits.has(digits)) || (holder.length >= 6 && ownerNames.has(holder));

        if (!allowedFixedQrGroup || isOwnerStk) {
          clearStkStmt.run(row.id);
        }
      }
      this.setSetting("migration_clean_non_thu_bean_payout_stk_v1", "1");
    }

    // One-time migration: automatically enable existing "✅ Nạp Tik ..." supplier/import groups
    // and set them to tik_mode = 'credit' (supplier sells Tik coins to ADM -> +Dư, ADM transfer -> -Dư).
    if (this.getSetting("migration_auto_enable_tik_groups_v1") !== "1") {
      const existingGroups = this.db
        .prepare("SELECT id, name, is_active, tik_mode FROM groups")
        .all() as Array<{ id: string; name: string; is_active: number; tik_mode: string | null }>;
      const now = new Date().toISOString();
      const enableTikStmt = this.db.prepare(
        "UPDATE groups SET is_active = 1, tik_mode = 'credit', updated_at = ? WHERE id = ?"
      );
      for (const row of existingGroups) {
        const norm = String(row.name || "")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/[đĐ]/g, "d")
          .replace(/^[^\p{L}\p{N}]+/u, "")
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        if (/^nap\s+tik(?=$|[\s\-_.:/|(\d])/.test(norm)) {
          if (Number(row.is_active) !== 1 || row.tik_mode !== "credit") {
            enableTikStmt.run(now, row.id);
          }
        }
      }
      this.setSetting("migration_auto_enable_tik_groups_v1", "1");
    }

    // Safe forward migration for rolling 24h daily reminder quota (max 3x/day every 2h)
    const unconfCols = this.db
      .prepare("PRAGMA table_info(bigo_unconfirmed_reminders)")
      .all() as Array<{ name: string }>;
    if (!unconfCols.some((c) => c.name === "daily_window_start")) {
      this.db.exec("ALTER TABLE bigo_unconfirmed_reminders ADD COLUMN daily_window_start TEXT;");
    }
    if (!unconfCols.some((c) => c.name === "daily_reminder_count")) {
      this.db.exec(
        "ALTER TABLE bigo_unconfirmed_reminders ADD COLUMN daily_reminder_count INTEGER NOT NULL DEFAULT 0;"
      );
      this.db.exec(
        `UPDATE bigo_unconfirmed_reminders
         SET daily_window_start = COALESCE(last_reminded_at, updated_at),
             daily_reminder_count = CASE WHEN reminder_count > 3 THEN 3 ELSE reminder_count END
         WHERE reminder_count > 0 AND daily_window_start IS NULL;`
      );
      this.db.exec(
        "UPDATE bigo_unconfirmed_reminders SET status = 'tracking' WHERE status = 'maxed_out';"
      );
    }
  }

  public getSetting(key: string): string | null {
    const stmt = this.db.prepare("SELECT value FROM settings WHERE key = ?");
    const row = stmt.get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  public setSetting(key: string, value: string): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
    stmt.run(key, value, now);
  }

  public close(): void {
    this.db.close();
  }
}
