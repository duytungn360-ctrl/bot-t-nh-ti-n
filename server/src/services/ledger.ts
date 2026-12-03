import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppDatabase } from "../db/database.js";
import { resolveVietBank } from "./vietqr.js";
import type {
  AdminRole,
  AdminUser,
  BcmsMappedCtv,
  BcmsSyncMode,
  BeanRateTier,
  BillDirection,
  BillStatus,
  BotLog,
  Group,
  GroupListItem,
  GroupMember,
  GroupStats,
  GroupSummary,
  LedgerEntry,
  LedgerEntryType,
  OwnerBankAccount,
  ThuMode,
  TikMode,
  TransferBill,
} from "../types.js";

function shortCode(prefix: string): string {
  return `${prefix}${crypto.randomInt(1000, 9999)}`;
}

/**
 * Default auto-enable rule: groups whose name starts with "CTV" (case-insensitive),
 * "🫘", "Thụ", or "✅ Nạp Tik ..." are enabled automatically by default!
 */
export function shouldAutoEnableGroup(groupName: string | null | undefined): boolean {
  const trimmed = String(groupName || "").trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("🫘")) return true;
  if (isThuGroupName(trimmed)) return true;
  if (isTikImportGroupName(trimmed)) return true;
  return /^ctv(?=$|[\s\-_.:/|(])/i.test(trimmed);
}

/**
 * Returns true for Tik coin supplier/import groups (e.g. "✅ Nạp Tik 277", "Nạp Tik 277").
 * These groups default to tikMode = "credit" (supplier sells Tik coins to ADM -> +Dư, ADM CK -> -Dư).
 */
export function isTikImportGroupName(groupName: string | null | undefined): boolean {
  const norm = String(groupName || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return /^nap\s+tik(?=$|[\s\-_.:/|(\d])/.test(norm);
}

/**
 * Returns true for CTV or 🫘 groups (default Tik sell/debit groups when ADM tops up Tik coins for customers).
 */
export function isCtvOrBeanGroupName(groupName: string | null | undefined): boolean {
  const trimmed = String(groupName || "").trim();
  if (!trimmed) return false;
  if (trimmed.includes("🫘")) return true;
  return /^ctv(?=$|[\s\-_.:/|(])/i.test(trimmed);
}

/**
 * Returns true for groups whose name starts with "Thụ" / "THỤ" / unaccented "THU"
 * (e.g. "Thụ ĐLKC CƯỜNG VIUU", "THỤ Anh Huy", "THU HIEU NGUYEN", "thụ Ponies", "Thu Thụ Bé Trúc").
 * Excludes non-Thụ words like "Thu hồi kc..." or "Thư/Thứ/Thủ/Thực...".
 */
export function isThuGroupName(groupName: string | null | undefined): boolean {
  const lower = String(groupName || "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!lower) return false;
  if (/^thu\s+h[ồo]i(?=$|[\s\-_.:/|(+])/.test(lower)) {
    return false;
  }
  return /^th[ụu](?=$|[\s\-_.:/|(+])/.test(lower);
}

/**
 * Smart default for Kiểu 2 (ADM sells thụ to customer -> debit "-"):
 * Only "Thụ ĐLKC CƯỜNG VIUU" defaults to "debit"; all other groups default to Kiểu 1 ("credit" + VietQR).
 */
export function isDefaultDebitThuGroupName(groupName: string | null | undefined): boolean {
  const norm = String(groupName || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return norm.includes("thu") && /cuong\s+viu+/.test(norm);
}

/**
 * Returns true for the special USD/PingPong (PO) import groups ("CTV Tùng Nhi Ck" and test group "Ctv Test").
 */
export function isPoSpecialGroupName(groupName: string | null | undefined): boolean {
  const norm = String(groupName || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return (
    norm === "ctv tung nhi ck" ||
    norm === "ctv test" ||
    (norm.includes("tung nhi") && /\bck\b/.test(norm))
  );
}

export function isPoGroup(group: Pick<Group, "name" | "poRate">): boolean {
  return isPoSpecialGroupName(group.name) || (group.poRate ?? 0) > 0;
}

export function normalizeBankHolderName(name: string | null | undefined): string {
  return String(name || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/Đ/g, "D")
    .replace(/đ/g, "d")
    .replace(/[^a-zA-Z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

function mapOwnerBank(row: Record<string, unknown>): OwnerBankAccount {
  return {
    id: String(row.id),
    bankName: String(row.bank_name),
    accountName: String(row.account_name),
    accountNumber: String(row.account_number),
    isActive: Number(row.is_active) === 1,
    createdAt: String(row.created_at),
  };
}

function mapAdmin(row: Record<string, unknown>): AdminUser {
  const roleRaw = String(row.role ?? "staff");
  return {
    zaloUserId: String(row.zalo_user_id),
    displayName: String(row.display_name),
    role: roleRaw === "owner" ? "owner" : "staff",
    note: row.note ? String(row.note) : null,
    createdAt: String(row.created_at),
  };
}

function mapGroup(
  row: Record<string, unknown>,
  bcmsCtvs: BcmsMappedCtv[] = []
): Group {
  const modeRaw = String(row.bcms_sync_mode ?? "off");
  const bcmsSyncMode: BcmsSyncMode =
    modeRaw === "two_way_realtime" ||
    modeRaw === "approve_pending" ||
    modeRaw === "bridge_confirm" ||
    modeRaw === "ledger_and_queue"
      ? modeRaw
      : "off";
  const primaryCtv = bcmsCtvs[0] ?? null;
  const legacyId = row.bcms_ctv_id ? String(row.bcms_ctv_id) : null;
  const legacyName = row.bcms_ctv_name ? String(row.bcms_ctv_name) : null;
  const effectiveCtvs =
    bcmsCtvs.length > 0
      ? bcmsCtvs
      : legacyId
        ? [{ bcmsUserId: legacyId, bcmsName: legacyName || legacyId }]
        : [];
  let beanRateTiers: BeanRateTier[] | null = null;
  if (typeof row.bean_rate_tiers_json === "string" && row.bean_rate_tiers_json.trim()) {
    try {
      const parsed = JSON.parse(row.bean_rate_tiers_json) as BeanRateTier[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        beanRateTiers = parsed;
      }
    } catch {
      beanRateTiers = null;
    }
  }
  return {
    id: String(row.id),
    zaloGroupId: String(row.zalo_group_id),
    name: String(row.name),
    isActive: Number(row.is_active) === 1,
    kcRate: Number(row.kc_rate ?? 0),
    thuRate: Number(row.thu_rate ?? 0),
    thuMode: String(row.thu_mode ?? "credit") === "debit" ? "debit" : "credit",
    poRate: Number(row.po_rate ?? 0),
    tikRate: Number(row.tik_rate ?? 0),
    tikMode: String(row.tik_mode ?? "debit") === "credit" ? "credit" : "debit",
    beanRate: Number(row.bean_rate ?? 0),
    beanRateTiers,
    autoApproveThreshold: Number(row.auto_approve_threshold ?? 0.85),
    creatorZaloId: row.creator_zalo_id ? String(row.creator_zalo_id) : null,
    note: row.note ? String(row.note) : null,
    bcmsCtvId: primaryCtv?.bcmsUserId ?? legacyId,
    bcmsCtvName: primaryCtv?.bcmsName ?? legacyName,
    bcmsCtvs: effectiveCtvs,
    bcmsSyncMode,
    payoutBankCode: row.payout_bank_code ? String(row.payout_bank_code) : null,
    payoutBankName: row.payout_bank_name ? String(row.payout_bank_name) : null,
    payoutAccountNumber: row.payout_account_number ? String(row.payout_account_number) : null,
    payoutAccountName: row.payout_account_name ? String(row.payout_account_name) : null,
    payoutUpdatedAt: row.payout_updated_at ? String(row.payout_updated_at) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapMember(
  row: Record<string, unknown>,
  adminRoleMap: Map<string, AdminRole>
): GroupMember {
  const uid = String(row.zalo_user_id);
  const systemRole = adminRoleMap.get(uid) ?? null;
  return {
    id: String(row.id),
    groupId: String(row.group_id),
    zaloUserId: uid,
    displayName: String(row.display_name),
    avatarUrl: row.avatar_url ? String(row.avatar_url) : null,
    isGroupAdmin: Number(row.is_group_admin) === 1,
    isSystemAdmin: systemRole !== null,
    systemRole,
    createdAt: String(row.created_at),
  };
}

function mapEntry(row: Record<string, unknown>): LedgerEntry {
  return {
    id: String(row.id),
    shortCode: String(row.short_code),
    groupId: String(row.group_id),
    entryType: String(row.entry_type) as LedgerEntryType,
    kcAmount: Number(row.kc_amount ?? 0),
    rateUsed: row.rate_used !== null && row.rate_used !== undefined ? Number(row.rate_used) : null,
    vndDelta: Number(row.vnd_delta),
    balanceAfter: Number(row.balance_after),
    note: row.note ? String(row.note) : null,
    createdByZaloId: row.created_by_zalo_id ? String(row.created_by_zalo_id) : null,
    createdByName: row.created_by_name ? String(row.created_by_name) : null,
    billId: row.bill_id ? String(row.bill_id) : null,
    sourceMessageId: row.source_message_id ? String(row.source_message_id) : null,
    createdAt: String(row.created_at),
  };
}

function todayDateKeyLocal(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function toLocalDateKey(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "";
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const d = String(dt.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export class LedgerService {
  constructor(private readonly database: AppDatabase) {}

  private get db() {
    return this.database.db;
  }

  // ==================== OWNER RECEIVING BANK ACCOUNTS ====================

  public listOwnerBanks(): OwnerBankAccount[] {
    const rows = this.db
      .prepare("SELECT * FROM owner_bank_accounts ORDER BY is_active DESC, created_at ASC")
      .all() as Record<string, unknown>[];
    return rows.map(mapOwnerBank);
  }

  /**
   * Returns true if the bank account belongs to the Owners (either its digits match any saved
   * `owner_bank_accounts` entry OR its account holder name matches an Owner ADM's full name such as
   * "NGUYEN DUY TUNG" / "LE DIEM NHI"). Prevents the bot from EVER saving an Owner's personal
   * receiving account as a customer payout STK or generating a payout QR pointing to the Owners!
   */
  public isOwnerBankOrOwnerName(
    accountNumber?: string | null,
    accountName?: string | null
  ): boolean {
    const cleanDigits = String(accountNumber || "").replace(/\D/g, "");
    if (cleanDigits) {
      const ownerBanks = this.listOwnerBanks();
      if (ownerBanks.some((b) => b.accountNumber.replace(/\D/g, "") === cleanDigits)) {
        return true;
      }
    }
    const cleanHolder = normalizeBankHolderName(accountName);
    if (cleanHolder.length >= 6) {
      const ownerNames = new Set<string>(["NGUYEN DUY TUNG", "LE DIEM NHI"]);
      for (const owner of this.listOwners()) {
        const n = normalizeBankHolderName(owner.displayName);
        if (n.length >= 6) ownerNames.add(n);
      }
      if (ownerNames.has(cleanHolder)) {
        return true;
      }
    }
    return false;
  }

  public createOwnerBank(params: {
    bankName: string;
    accountName: string;
    accountNumber: string;
    isActive?: boolean;
  }): OwnerBankAccount {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO owner_bank_accounts (id, bank_name, account_name, account_number, is_active, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        params.bankName.trim(),
        params.accountName.trim().toUpperCase(),
        params.accountNumber.trim(),
        params.isActive === false ? 0 : 1,
        now
      );
    const row = this.db
      .prepare("SELECT * FROM owner_bank_accounts WHERE id = ?")
      .get(id) as Record<string, unknown>;
    return mapOwnerBank(row);
  }

  public updateOwnerBank(
    id: string,
    patch: { bankName?: string; accountName?: string; accountNumber?: string; isActive?: boolean }
  ): OwnerBankAccount | null {
    const existing = this.db
      .prepare("SELECT * FROM owner_bank_accounts WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!existing) return null;
    const cur = mapOwnerBank(existing);
    this.db
      .prepare(
        `UPDATE owner_bank_accounts
         SET bank_name = ?, account_name = ?, account_number = ?, is_active = ?
         WHERE id = ?`
      )
      .run(
        patch.bankName !== undefined ? patch.bankName.trim() : cur.bankName,
        patch.accountName !== undefined ? patch.accountName.trim().toUpperCase() : cur.accountName,
        patch.accountNumber !== undefined ? patch.accountNumber.trim() : cur.accountNumber,
        patch.isActive !== undefined ? (patch.isActive ? 1 : 0) : cur.isActive ? 1 : 0,
        id
      );
    const updated = this.db
      .prepare("SELECT * FROM owner_bank_accounts WHERE id = ?")
      .get(id) as Record<string, unknown>;
    return mapOwnerBank(updated);
  }

  public deleteOwnerBank(id: string): boolean {
    const res = this.db.prepare("DELETE FROM owner_bank_accounts WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }

  // ==================== ADMIN USERS (OWNER vs STAFF) ====================

  public listAdmins(): AdminUser[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM admin_users ORDER BY CASE WHEN role = 'owner' THEN 0 ELSE 1 END, created_at ASC"
      )
      .all() as Record<string, unknown>[];
    return rows.map(mapAdmin);
  }

  public listOwners(): AdminUser[] {
    return this.listAdmins().filter((a) => a.role === "owner");
  }

  public upsertAdmin(params: {
    zaloUserId: string;
    displayName: string;
    role?: AdminRole;
    note?: string | null;
  }): AdminUser {
    const now = new Date().toISOString();
    const role: AdminRole = params.role === "owner" ? "owner" : "staff";
    this.db
      .prepare(
        `INSERT INTO admin_users (zalo_user_id, display_name, role, note, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(zalo_user_id) DO UPDATE SET
           display_name = excluded.display_name,
           role = excluded.role,
           note = COALESCE(excluded.note, admin_users.note)`
      )
      .run(params.zaloUserId.trim(), params.displayName.trim(), role, params.note ?? null, now);

    const row = this.db
      .prepare("SELECT * FROM admin_users WHERE zalo_user_id = ?")
      .get(params.zaloUserId.trim()) as Record<string, unknown>;
    return mapAdmin(row);
  }

  public deleteAdmin(zaloUserId: string): boolean {
    const res = this.db
      .prepare("DELETE FROM admin_users WHERE zalo_user_id = ?")
      .run(zaloUserId);
    return Number(res.changes) > 0;
  }

  /**
   * Checks whether a user has OWNER privileges (required for set rate, @Bot Dư, @Bot nợ).
   * Strictly checks admin_users where role = 'owner'.
   */
  public isOwner(zaloUserId: string): boolean {
    const uid = zaloUserId.trim();
    if (!uid) return false;
    const row = this.db
      .prepare("SELECT 1 FROM admin_users WHERE zalo_user_id = ? AND role = 'owner'")
      .get(uid);
    return Boolean(row);
  }

  /**
   * Checks whether a user has general Admin/Staff privileges (add kc, tru kc, ck, duyet, undo...).
   * Both 'owner' and 'staff' pass this check; group creator passes if autoTrustCreator is enabled.
   */
  public isAdmin(params: {
    zaloUserId: string;
    group: Group;
    autoTrustCreator: boolean;
    botOwnZaloId?: string | null;
  }): boolean {
    const uid = params.zaloUserId.trim();
    if (!uid) return false;
    if (params.botOwnZaloId && uid === params.botOwnZaloId) return true;

    const explicit = this.db
      .prepare("SELECT 1 FROM admin_users WHERE zalo_user_id = ?")
      .get(uid);
    if (explicit) return true;

    if (params.autoTrustCreator && params.group.creatorZaloId === uid) {
      return true;
    }

    const memberRow = this.db
      .prepare("SELECT is_group_admin FROM group_members WHERE group_id = ? AND zalo_user_id = ?")
      .get(params.group.id, uid) as { is_group_admin: number } | undefined;
    if (params.autoTrustCreator && memberRow && Number(memberRow.is_group_admin) === 1) {
      return true;
    }

    return false;
  }

  // ==================== GROUPS ====================

  private getGroupBcmsCtvsMap(): Map<string, BcmsMappedCtv[]> {
    const map = new Map<string, BcmsMappedCtv[]>();
    const rows = this.db
      .prepare(
        "SELECT group_id, bcms_user_id, bcms_name FROM group_bcms_ctvs ORDER BY created_at ASC, bcms_name ASC"
      )
      .all() as Array<{ group_id: string; bcms_user_id: string; bcms_name: string }>;
    for (const r of rows) {
      const list = map.get(r.group_id) ?? [];
      list.push({ bcmsUserId: String(r.bcms_user_id), bcmsName: String(r.bcms_name) });
      map.set(r.group_id, list);
    }
    return map;
  }

  private getGroupBcmsCtvs(groupId: string): BcmsMappedCtv[] {
    const rows = this.db
      .prepare(
        "SELECT bcms_user_id, bcms_name FROM group_bcms_ctvs WHERE group_id = ? ORDER BY created_at ASC, bcms_name ASC"
      )
      .all(groupId) as Array<{ bcms_user_id: string; bcms_name: string }>;
    return rows.map((r) => ({
      bcmsUserId: String(r.bcms_user_id),
      bcmsName: String(r.bcms_name),
    }));
  }

  public listGroups(): GroupListItem[] {
    const rows = this.db
      .prepare("SELECT * FROM groups ORDER BY is_active DESC, updated_at DESC")
      .all() as Record<string, unknown>[];

    const bcmsCtvsMap = this.getGroupBcmsCtvsMap();

    const memberCounts = new Map<string, number>();
    for (const r of this.db
      .prepare("SELECT group_id, COUNT(*) AS cnt FROM group_members GROUP BY group_id")
      .all() as Array<{ group_id: string; cnt: number }>) {
      memberCounts.set(r.group_id, Number(r.cnt));
    }

    const pendingBillCounts = new Map<string, number>();
    for (const r of this.db
      .prepare(
        "SELECT group_id, COUNT(*) AS cnt FROM transfer_bills WHERE status = 'pending' GROUP BY group_id"
      )
      .all() as Array<{ group_id: string; cnt: number }>) {
      pendingBillCounts.set(r.group_id, Number(r.cnt));
    }

    // Latest balance snapshot per group (only for groups that actually have ledger entries!)
    const latestBalanceMap = new Map<string, number>();
    for (const r of this.db
      .prepare(
        `SELECT le.group_id, le.balance_after
         FROM ledger_entries le
         INNER JOIN (
           SELECT group_id, MAX(rowid) AS max_rowid
           FROM ledger_entries
           GROUP BY group_id
         ) latest ON le.group_id = latest.group_id AND le.rowid = latest.max_rowid`
      )
      .all() as Array<{ group_id: string; balance_after: number }>) {
      latestBalanceMap.set(r.group_id, Math.round(Number(r.balance_after)));
    }

    return rows.map((row) => {
      const g = mapGroup(row, bcmsCtvsMap.get(String(row.id)) ?? []);
      return {
        ...g,
        memberCount: memberCounts.get(g.id) ?? 0,
        currentBalance: latestBalanceMap.get(g.id) ?? 0,
        pendingBillsCount: pendingBillCounts.get(g.id) ?? 0,
        todayKcSold: 0,
      };
    });
  }

  public getGroupById(groupId: string): Group | null {
    const row = this.db
      .prepare("SELECT * FROM groups WHERE id = ?")
      .get(groupId) as Record<string, unknown> | undefined;
    return row ? mapGroup(row, this.getGroupBcmsCtvs(String(row.id))) : null;
  }

  public getGroupByZaloId(zaloGroupId: string): Group | null {
    const row = this.db
      .prepare("SELECT * FROM groups WHERE zalo_group_id = ?")
      .get(zaloGroupId) as Record<string, unknown> | undefined;
    return row ? mapGroup(row, this.getGroupBcmsCtvs(String(row.id))) : null;
  }

  public upsertGroup(params: {
    zaloGroupId: string;
    name: string;
    isActive?: boolean;
    kcRate?: number;
    autoApproveThreshold?: number;
    creatorZaloId?: string | null;
    note?: string | null;
  }): Group {
    const existing = this.getGroupByZaloId(params.zaloGroupId);
    const now = new Date().toISOString();

    if (existing) {
      const nextName = params.name.trim() || existing.name;
      const becameTikImport =
        !isTikImportGroupName(existing.name) && isTikImportGroupName(nextName);
      this.db
        .prepare(
          `UPDATE groups
           SET name = ?, is_active = ?, kc_rate = ?, tik_mode = ?, auto_approve_threshold = ?,
               creator_zalo_id = COALESCE(?, creator_zalo_id),
               note = COALESCE(?, note),
               updated_at = ?
           WHERE id = ?`
        )
        .run(
          nextName,
          params.isActive !== undefined ? (params.isActive ? 1 : 0) : existing.isActive ? 1 : 0,
          params.kcRate !== undefined ? params.kcRate : existing.kcRate,
          becameTikImport ? "credit" : existing.tikMode,
          params.autoApproveThreshold !== undefined
            ? params.autoApproveThreshold
            : existing.autoApproveThreshold,
          params.creatorZaloId ?? null,
          params.note ?? null,
          now,
          existing.id
        );
      return this.getGroupById(existing.id)!;
    }

    const id = crypto.randomUUID();
    const trimmedName = params.name.trim() || `Nhóm CTV ${params.zaloGroupId}`;
    const defaultActive =
      params.isActive !== undefined ? Boolean(params.isActive) : shouldAutoEnableGroup(trimmedName);
    const defaultThuMode: ThuMode = isDefaultDebitThuGroupName(trimmedName) ? "debit" : "credit";
    const defaultTikMode: TikMode = isTikImportGroupName(trimmedName) ? "credit" : "debit";
    const savedDefaultTikRate = Number(this.database.getSetting("default_tik_rate") ?? 0);
    const initialTikRate =
      defaultTikMode === "debit" &&
      isCtvOrBeanGroupName(trimmedName) &&
      Number.isFinite(savedDefaultTikRate) &&
      savedDefaultTikRate > 0
        ? savedDefaultTikRate
        : 0;
    this.db
      .prepare(
        `INSERT INTO groups (id, zalo_group_id, name, is_active, kc_rate, thu_mode, tik_rate, tik_mode, auto_approve_threshold, creator_zalo_id, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        params.zaloGroupId,
        trimmedName,
        defaultActive ? 1 : 0,
        params.kcRate ?? 0,
        defaultThuMode,
        initialTikRate,
        defaultTikMode,
        params.autoApproveThreshold ?? 0.85,
        params.creatorZaloId ?? null,
        params.note ?? null,
        now,
        now
      );
    return this.getGroupById(id)!;
  }

  public updateGroup(
    groupId: string,
    patch: {
      name?: string;
      isActive?: boolean;
      kcRate?: number;
      thuRate?: number;
      thuMode?: ThuMode;
      poRate?: number;
      tikRate?: number;
      tikMode?: TikMode;
      beanRate?: number;
      beanRateTiers?: BeanRateTier[] | null;
      autoApproveThreshold?: number;
      note?: string | null;
      bcmsCtvId?: string | null;
      bcmsCtvName?: string | null;
      bcmsCtvs?: BcmsMappedCtv[];
      bcmsSyncMode?: BcmsSyncMode;
      payoutBankCode?: string | null;
      payoutBankName?: string | null;
      payoutAccountNumber?: string | null;
      payoutAccountName?: string | null;
    }
  ): Group | null {
    const existing = this.getGroupById(groupId);
    if (!existing) return null;

    // Normalize optional multi-CTV list (supports both new `bcmsCtvs[]` and legacy `bcmsCtvId/bcmsCtvName`)
    let nextCtvs: BcmsMappedCtv[] | null = null;
    if (patch.bcmsCtvs !== undefined) {
      const dedup = new Map<string, BcmsMappedCtv>();
      for (const item of patch.bcmsCtvs) {
        const uid = item.bcmsUserId.trim();
        const name = item.bcmsName.trim();
        if (uid && name) {
          dedup.set(uid, { bcmsUserId: uid, bcmsName: name });
        }
      }
      nextCtvs = Array.from(dedup.values());
    } else if (patch.bcmsCtvId !== undefined || patch.bcmsCtvName !== undefined) {
      const uid = (patch.bcmsCtvId ?? existing.bcmsCtvId ?? "").trim();
      const name = (patch.bcmsCtvName ?? existing.bcmsCtvName ?? "").trim();
      nextCtvs = uid ? [{ bcmsUserId: uid, bcmsName: name || uid }] : [];
    }

    // Strict 1-to-many guard: a single BCMS user ID can only belong to ONE Zalo group!
    if (nextCtvs && nextCtvs.length > 0) {
      for (const item of nextCtvs) {
        const conflict = this.db
          .prepare(
            `SELECT g.id, g.name FROM group_bcms_ctvs gbc
             INNER JOIN groups g ON g.id = gbc.group_id
             WHERE gbc.bcms_user_id = ? AND gbc.group_id != ?`
          )
          .get(item.bcmsUserId, groupId) as { id: string; name: string } | undefined;
        if (conflict) {
          throw new Error(
            `Tài khoản BCMS "${item.bcmsName}" (#${item.bcmsUserId}) đang được gắn cho nhóm Zalo "${conflict.name}". Hãy gỡ khỏi nhóm kia trước để tránh báo nhầm nhóm!`
          );
        }
      }
    }

    const now = new Date().toISOString();
    const primaryCtvId =
      nextCtvs !== null
        ? nextCtvs[0]?.bcmsUserId ?? null
        : patch.bcmsCtvId !== undefined
          ? patch.bcmsCtvId
          : existing.bcmsCtvId;
    const primaryCtvName =
      nextCtvs !== null
        ? nextCtvs[0]?.bcmsName ?? null
        : patch.bcmsCtvName !== undefined
          ? patch.bcmsCtvName
          : existing.bcmsCtvName;

    const nextBeanRate = patch.beanRate !== undefined ? patch.beanRate : existing.beanRate;
    const nextBeanTiersJson =
      patch.beanRateTiers !== undefined
        ? patch.beanRateTiers && patch.beanRateTiers.length > 0
          ? JSON.stringify(patch.beanRateTiers)
          : null
        : existing.beanRateTiers && existing.beanRateTiers.length > 0
          ? JSON.stringify(existing.beanRateTiers)
          : null;

    const payoutTouched =
      patch.payoutBankCode !== undefined ||
      patch.payoutBankName !== undefined ||
      patch.payoutAccountNumber !== undefined ||
      patch.payoutAccountName !== undefined;

    let nextPayoutBankCode = existing.payoutBankCode;
    let nextPayoutBankName = existing.payoutBankName;
    let nextPayoutAccountNumber = existing.payoutAccountNumber;
    let nextPayoutAccountName = existing.payoutAccountName;
    let nextPayoutUpdatedAt = existing.payoutUpdatedAt;

    if (payoutTouched) {
      const rawAcc =
        patch.payoutAccountNumber !== undefined
          ? (patch.payoutAccountNumber ?? "").replace(/[\s-]+/g, "").trim()
          : existing.payoutAccountNumber ?? "";
      const rawBankInput =
        patch.payoutBankCode !== undefined
          ? (patch.payoutBankCode ?? "").trim()
          : patch.payoutBankName !== undefined
            ? (patch.payoutBankName ?? "").trim()
            : existing.payoutBankCode ?? existing.payoutBankName ?? "";

      if (!rawAcc && !rawBankInput) {
        nextPayoutBankCode = null;
        nextPayoutBankName = null;
        nextPayoutAccountNumber = null;
        nextPayoutAccountName = null;
        nextPayoutUpdatedAt = null;
      } else {
        const resolved = resolveVietBank(rawBankInput || patch.payoutBankName);
        nextPayoutBankCode = resolved?.code ?? (rawBankInput.toUpperCase() || null);
        nextPayoutBankName =
          resolved?.displayName ??
          (patch.payoutBankName !== undefined
            ? (patch.payoutBankName ?? "").trim() || nextPayoutBankCode
            : existing.payoutBankName || nextPayoutBankCode);
        nextPayoutAccountNumber = rawAcc || null;
        nextPayoutAccountName =
          patch.payoutAccountName !== undefined
            ? (patch.payoutAccountName ?? "").trim().toUpperCase() || null
            : existing.payoutAccountName;
        nextPayoutUpdatedAt = now;
      }
    }

    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `UPDATE groups
           SET name = ?, is_active = ?, kc_rate = ?, thu_rate = ?, thu_mode = ?, po_rate = ?, tik_rate = ?, tik_mode = ?, bean_rate = ?, bean_rate_tiers_json = ?,
               auto_approve_threshold = ?, note = ?,
               bcms_ctv_id = ?, bcms_ctv_name = ?, bcms_sync_mode = ?,
               payout_bank_code = ?, payout_bank_name = ?, payout_account_number = ?, payout_account_name = ?, payout_updated_at = ?,
               updated_at = ?
           WHERE id = ?`
        )
        .run(
          patch.name !== undefined ? patch.name.trim() : existing.name,
          patch.isActive !== undefined ? (patch.isActive ? 1 : 0) : existing.isActive ? 1 : 0,
          patch.kcRate !== undefined ? patch.kcRate : existing.kcRate,
          patch.thuRate !== undefined ? patch.thuRate : existing.thuRate,
          patch.thuMode !== undefined ? patch.thuMode : existing.thuMode,
          patch.poRate !== undefined ? patch.poRate : existing.poRate,
          patch.tikRate !== undefined ? patch.tikRate : existing.tikRate,
          patch.tikMode !== undefined ? patch.tikMode : existing.tikMode,
          nextBeanRate,
          nextBeanTiersJson,
          patch.autoApproveThreshold !== undefined
            ? patch.autoApproveThreshold
            : existing.autoApproveThreshold,
          patch.note !== undefined ? patch.note : existing.note,
          primaryCtvId,
          primaryCtvName,
          patch.bcmsSyncMode !== undefined ? patch.bcmsSyncMode : existing.bcmsSyncMode,
          nextPayoutBankCode,
          nextPayoutBankName,
          nextPayoutAccountNumber,
          nextPayoutAccountName,
          nextPayoutUpdatedAt,
          now,
          groupId
        );

      if (nextCtvs !== null) {
        this.db.prepare("DELETE FROM group_bcms_ctvs WHERE group_id = ?").run(groupId);
        const ins = this.db.prepare(
          "INSERT INTO group_bcms_ctvs (bcms_user_id, group_id, bcms_name, created_at) VALUES (?, ?, ?, ?)"
        );
        for (const item of nextCtvs) {
          ins.run(item.bcmsUserId, groupId, item.bcmsName, now);
        }
      }

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return this.getGroupById(groupId);
  }

  public deleteGroup(groupId: string): boolean {
    const res = this.db.prepare("DELETE FROM groups WHERE id = ?").run(groupId);
    return Number(res.changes) > 0;
  }

  /**
   * Bulk-sets Tik coin sell rate (`tik_rate`) on ALL CTV & 🫘 groups (`tik_mode = 'debit'`),
   * and persists `default_tik_rate` for newly created CTV & 🫘 groups.
   * NEVER alters supplier/import groups (`tik_mode = 'credit'` such as "✅ Nạp Tik 277").
   */
  public setGlobalCtvBeanTikRate(rate: number): { updatedCount: number } {
    const cleanRate = Number.isFinite(rate) && rate > 0 ? rate : 0;
    this.database.setSetting("default_tik_rate", String(cleanRate));
    const rows = this.db
      .prepare("SELECT id, name, tik_mode FROM groups")
      .all() as Array<{ id: string; name: string; tik_mode: string | null }>;
    const now = new Date().toISOString();
    const stmt = this.db.prepare("UPDATE groups SET tik_rate = ?, updated_at = ? WHERE id = ?");
    let updatedCount = 0;
    this.db.exec("BEGIN");
    try {
      for (const row of rows) {
        if (row.tik_mode === "credit" || isTikImportGroupName(row.name)) continue;
        if (!isCtvOrBeanGroupName(row.name)) continue;
        stmt.run(cleanRate, now, row.id);
        updatedCount += 1;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return { updatedCount };
  }

  /**
   * Activates (is_active = 1) ALL groups starting with "Thụ" / "THỤ" / unaccented "THU"
   * (excluding "Thu hồi..."), while keeping "Thụ ĐLKC CƯỜNG VIUU" in Kiểu 2 (debit)
   * and all other Thụ groups in their configured mode (default Kiểu 1 credit + VietQR).
   */
  public enableAllThuGroups(): {
    totalThuGroups: number;
    newlyEnabled: number;
    alreadyEnabled: number;
    debitCount: number;
    creditCount: number;
  } {
    const rows = this.db
      .prepare("SELECT id, name, is_active, thu_mode FROM groups")
      .all() as Array<{ id: string; name: string; is_active: number; thu_mode: string | null }>;

    const now = new Date().toISOString();
    const enableStmt = this.db.prepare(
      "UPDATE groups SET is_active = 1, thu_mode = ?, updated_at = ? WHERE id = ?"
    );

    let totalThuGroups = 0;
    let newlyEnabled = 0;
    let alreadyEnabled = 0;
    let debitCount = 0;
    let creditCount = 0;

    this.db.exec("BEGIN");
    try {
      for (const row of rows) {
        if (!isThuGroupName(row.name)) continue;
        totalThuGroups += 1;
        const effectiveMode: ThuMode =
          row.thu_mode === "debit" || isDefaultDebitThuGroupName(row.name) ? "debit" : "credit";
        if (effectiveMode === "debit") {
          debitCount += 1;
        } else {
          creditCount += 1;
        }
        if (Number(row.is_active) === 1 && row.thu_mode === effectiveMode) {
          alreadyEnabled += 1;
          continue;
        }
        if (Number(row.is_active) !== 1) {
          newlyEnabled += 1;
        } else {
          alreadyEnabled += 1;
        }
        enableStmt.run(effectiveMode, now, row.id);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    if (newlyEnabled > 0) {
      this.addLog(
        "info",
        "thu.bulk_enabled",
        `Đã bật tự động ${newlyEnabled} nhóm Thụ mới (tổng ${totalThuGroups} nhóm Thụ đang hoạt động: ${creditCount} Kiểu 1 + ${debitCount} Kiểu 2).`
      );
    }

    return {
      totalThuGroups,
      newlyEnabled,
      alreadyEnabled,
      debitCount,
      creditCount,
    };
  }

  /**
   * Looks up a clean, unmasked customer payout STK from existing outgoing ADMIN CK bills
   * (`transfer_bills` where direction='outgoing' — i.e., actual bank accounts ADM paid money to).
   * NEVER reads from `bigo_withdraw_orders` ("Cách thanh toán" on Bigo withdrawal receipts).
   * Strictly skips masked account numbers (containing `*`/`x`), unrecognized banks, and Owner's own accounts.
   */
  public findLatestPayoutStkFromDbHistory(
    groupId: string,
    ownerAccountSet: Set<string>
  ): {
    bankCode: string;
    bankName: string;
    accountNumber: string;
    accountName: string | null;
    source: "admin_bill";
  } | null {
    const tryParseCandidate = (
      rawBank: unknown,
      rawAccount: unknown,
      rawHolder: unknown
    ) => {
      const accStr = String(rawAccount || "").trim();
      if (!accStr || /[*xX•]/.test(accStr)) return null; // skip masked STKs like ***1234
      const digits = accStr.replace(/[\s.-]+/g, "");
      if (!/^\d{6,19}$/.test(digits)) return null;
      if (ownerAccountSet.has(digits)) return null;
      const bank = resolveVietBank(String(rawBank || "").trim());
      if (!bank) return null;
      const holderClean = normalizeBankHolderName(String(rawHolder || ""));
      if (this.isOwnerBankOrOwnerName(digits, holderClean)) return null;
      return {
        bankCode: bank.code,
        bankName: bank.displayName,
        accountNumber: digits,
        accountName: holderClean.length >= 4 && holderClean.length <= 45 ? holderClean : null,
        source: "admin_bill" as const,
      };
    };

    // ONLY outgoing ADMIN CK bills (ADM paid money directly to this customer's bank account!)
    const outgoingRows = this.db
      .prepare(
        `SELECT receiver_bank_raw, bank_name, receiver_account_raw, receiver_name_raw
         FROM transfer_bills
         WHERE group_id = ? AND direction = 'outgoing'
           AND receiver_account_raw IS NOT NULL AND TRIM(receiver_account_raw) != ''
         ORDER BY created_at DESC LIMIT 15`
      )
      .all(groupId) as Array<{
      receiver_bank_raw: string | null;
      bank_name: string | null;
      receiver_account_raw: string | null;
      receiver_name_raw: string | null;
    }>;

    for (const row of outgoingRows) {
      const hit =
        tryParseCandidate(row.receiver_bank_raw, row.receiver_account_raw, row.receiver_name_raw) ||
        tryParseCandidate(row.bank_name, row.receiver_account_raw, row.receiver_name_raw);
      if (hit) return hit;
    }

    return null;
  }

  /**
   * Safely migrates and deduplicates groups when switching the Zalo Bot account
   * (e.g., from personal Zalo to dedicated Bot account "Hồ Ly", since Zalo scopes groupIds per account).
   * - Merges ledger entries, rates, bills, Bigo orders, BCMS CTV links, and payout STKs from
   *   matched old-account groups into the live account's groups (recomputing balances cleanly).
   * - Deletes synthetic demo groups & empty (0 đ, no BCMS/STK) orphan rows from the old account.
   * - Preserves (never deletes!) any orphan group that STILL has a non-zero balance / BCMS link / STK
   *   so zero debt is ever lost until the new Bot account is invited into that group!
   */
  public reconcileGroupsForLiveAccount(liveZaloGroupIds: Set<string>): {
    liveCount: number;
    mergedCount: number;
    deletedEmptyOrphansCount: number;
    deletedDemoCount: number;
    preservedOrphansWithData: Array<{
      id: string;
      zaloGroupId: string;
      name: string;
      currentBalance: number;
      bcmsCount: number;
    }>;
  } {
    if (liveZaloGroupIds.size === 0) {
      return {
        liveCount: 0,
        mergedCount: 0,
        deletedEmptyOrphansCount: 0,
        deletedDemoCount: 0,
        preservedOrphansWithData: [],
      };
    }

    const allGroups = this.listGroups();
    const liveGroups = allGroups.filter((g) => liveZaloGroupIds.has(g.zaloGroupId));
    const orphanGroups = allGroups.filter((g) => !liveZaloGroupIds.has(g.zaloGroupId));

    const normName = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
    const isSyntheticDemo = (g: GroupListItem) => !/^\d+$/.test(String(g.zaloGroupId || "").trim());
    const dataWeight = (g: GroupListItem) =>
      (g.currentBalance !== 0 ? 100 : 0) +
      (g.bcmsCtvs.length > 0 ? 50 : 0) +
      (g.payoutAccountNumber ? 30 : 0) +
      (g.kcRate > 0 ? 10 : 0) +
      (g.thuRate > 0 ? 10 : 0) +
      (g.beanRate > 0 || (g.beanRateTiers && g.beanRateTiers.length > 0) ? 5 : 0);

    const consumedOrphanIds = new Set<string>();
    let mergedCount = 0;
    let deletedEmptyOrphansCount = 0;
    let deletedDemoCount = 0;

    const mergeOrphanIntoLive = (orphan: GroupListItem, target: GroupListItem) => {
      const now = new Date().toISOString();
      const nextKcRate = target.kcRate > 0 ? target.kcRate : orphan.kcRate;
      const nextThuRate = target.thuRate > 0 ? target.thuRate : orphan.thuRate;
      const nextThuMode: ThuMode =
        target.thuMode === "debit" || orphan.thuMode === "debit" ? "debit" : "credit";
      const nextPoRate = target.poRate > 0 ? target.poRate : orphan.poRate;
      const nextTikRate = target.tikRate > 0 ? target.tikRate : orphan.tikRate;
      const nextTikMode: TikMode =
        target.tikMode === "credit" || orphan.tikMode === "credit" || isTikImportGroupName(target.name)
          ? "credit"
          : "debit";
      const nextBeanRate = target.beanRate > 0 ? target.beanRate : orphan.beanRate;
      const nextBeanTiers =
        target.beanRateTiers && target.beanRateTiers.length > 0
          ? target.beanRateTiers
          : orphan.beanRateTiers;
      const nextBcmsCtvId = target.bcmsCtvId || orphan.bcmsCtvId;
      const nextBcmsCtvName = target.bcmsCtvName || orphan.bcmsCtvName;
      const nextBcmsSyncMode =
        target.bcmsSyncMode !== "off" ? target.bcmsSyncMode : orphan.bcmsSyncMode;
      const nextPayoutBankCode = target.payoutBankCode || orphan.payoutBankCode;
      const nextPayoutBankName = target.payoutBankName || orphan.payoutBankName;
      const nextPayoutAccNum = target.payoutAccountNumber || orphan.payoutAccountNumber;
      const nextPayoutAccName = target.payoutAccountName || orphan.payoutAccountName;
      const nextPayoutUpdatedAt = target.payoutUpdatedAt || orphan.payoutUpdatedAt;
      const nextNote = target.note || orphan.note;
      const nextActive = target.isActive || orphan.isActive || shouldAutoEnableGroup(target.name);

      this.db.exec("BEGIN");
      try {
        this.db
          .prepare("UPDATE ledger_entries SET group_id = ? WHERE group_id = ?")
          .run(target.id, orphan.id);
        this.db
          .prepare("UPDATE transfer_bills SET group_id = ? WHERE group_id = ?")
          .run(target.id, orphan.id);
        this.db
          .prepare("UPDATE bigo_withdraw_orders SET group_id = ? WHERE group_id = ?")
          .run(target.id, orphan.id);
        this.db
          .prepare("UPDATE bcms_tasks SET group_id = ? WHERE group_id = ?")
          .run(target.id, orphan.id);
        this.db
          .prepare("UPDATE bcms_synced_txs SET group_id = ? WHERE group_id = ?")
          .run(target.id, orphan.id);
        this.db
          .prepare("UPDATE bcms_pending_alerts SET group_id = ? WHERE group_id = ?")
          .run(target.id, orphan.id);
        this.db
          .prepare("UPDATE group_bcms_ctvs SET group_id = ? WHERE group_id = ?")
          .run(target.id, orphan.id);
        this.db
          .prepare("UPDATE bot_logs SET group_id = ? WHERE group_id = ?")
          .run(target.id, orphan.id);
        this.db
          .prepare("DELETE FROM bean_rate_broadcast_items WHERE group_id = ?")
          .run(orphan.id);

        this.db
          .prepare(
            `UPDATE groups
             SET is_active = ?, kc_rate = ?, thu_rate = ?, thu_mode = ?, po_rate = ?, tik_rate = ?, tik_mode = ?, bean_rate = ?, bean_rate_tiers_json = ?,
                 note = ?, bcms_ctv_id = ?, bcms_ctv_name = ?, bcms_sync_mode = ?,
                 payout_bank_code = ?, payout_bank_name = ?, payout_account_number = ?,
                 payout_account_name = ?, payout_updated_at = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(
            nextActive ? 1 : 0,
            nextKcRate,
            nextThuRate,
            nextThuMode,
            nextPoRate,
            nextTikRate,
            nextTikMode,
            nextBeanRate,
            nextBeanTiers && nextBeanTiers.length > 0 ? JSON.stringify(nextBeanTiers) : null,
            nextNote,
            nextBcmsCtvId,
            nextBcmsCtvName,
            nextBcmsSyncMode,
            nextPayoutBankCode,
            nextPayoutBankName,
            nextPayoutAccNum,
            nextPayoutAccName,
            nextPayoutUpdatedAt,
            now,
            target.id
          );

        this.recomputeGroupBalances(target.id);

        // Update debt_report_group_id if it pointed at the old group row
        const reportSetting = this.database.getSetting("debt_report_group_id");
        if (reportSetting && (reportSetting === orphan.id || reportSetting === orphan.zaloGroupId)) {
          this.database.setSetting("debt_report_group_id", target.id);
        }

        this.db.prepare("DELETE FROM groups WHERE id = ?").run(orphan.id);
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }

      consumedOrphanIds.add(orphan.id);
      mergedCount++;
    };

    const realOrphans = orphanGroups.filter((g) => !isSyntheticDemo(g));

    // Pass 1: Exact trimmed name match (preferring the orphan carrying real data if duplicates exist)
    const matchedLiveIds = new Set<string>();
    for (const live of liveGroups) {
      const exactCandidates = realOrphans
        .filter((o) => !consumedOrphanIds.has(o.id) && o.name.trim() === live.name.trim())
        .sort((a, b) => dataWeight(b) - dataWeight(a));
      if (exactCandidates.length > 0) {
        mergeOrphanIntoLive(exactCandidates[0], live);
        matchedLiveIds.add(live.id);
      }
    }

    // Pass 2: Normalized whitespace/case-insensitive match (only when uniquely matched!)
    for (const live of liveGroups) {
      if (matchedLiveIds.has(live.id)) continue;
      const targetKey = normName(live.name);
      if (!targetKey) continue;
      const normCandidates = realOrphans.filter(
        (o) => !consumedOrphanIds.has(o.id) && normName(o.name) === targetKey
      );
      if (normCandidates.length === 1) {
        mergeOrphanIntoLive(normCandidates[0], live);
        matchedLiveIds.add(live.id);
      }
    }

    // Pass 3: Clean up synthetic demos & empty orphans; preserve any orphan carrying real balance/BCMS/STK!
    const preservedOrphansWithData: Array<{
      id: string;
      zaloGroupId: string;
      name: string;
      currentBalance: number;
      bcmsCount: number;
    }> = [];

    for (const orphan of orphanGroups) {
      if (consumedOrphanIds.has(orphan.id)) continue;

      if (isSyntheticDemo(orphan)) {
        this.deleteGroup(orphan.id);
        deletedDemoCount++;
        continue;
      }

      const hasImportantData =
        orphan.currentBalance !== 0 ||
        orphan.bcmsCtvs.length > 0 ||
        Boolean(orphan.payoutAccountNumber);

      if (!hasImportantData) {
        this.deleteGroup(orphan.id);
        deletedEmptyOrphansCount++;
      } else {
        // Deactivate dead old-account ID so bot won't try broadcasting to it, while preserving all debt safely!
        if (orphan.isActive) {
          this.updateGroup(orphan.id, { isActive: false });
        }
        preservedOrphansWithData.push({
          id: orphan.id,
          zaloGroupId: orphan.zaloGroupId,
          name: orphan.name,
          currentBalance: orphan.currentBalance,
          bcmsCount: orphan.bcmsCtvs.length,
        });
      }
    }

    return {
      liveCount: liveGroups.length,
      mergedCount,
      deletedEmptyOrphansCount,
      deletedDemoCount,
      preservedOrphansWithData,
    };
  }

  // ==================== MEMBERS ====================

  public listMembers(groupId: string): GroupMember[] {
    const adminRoleMap = new Map(this.listAdmins().map((a) => [a.zaloUserId, a.role]));
    const rows = this.db
      .prepare("SELECT * FROM group_members WHERE group_id = ? ORDER BY is_group_admin DESC, created_at ASC")
      .all(groupId) as Record<string, unknown>[];
    return rows.map((r) => mapMember(r, adminRoleMap));
  }

  public upsertMember(params: {
    groupId: string;
    zaloUserId: string;
    displayName: string;
    avatarUrl?: string | null;
    isGroupAdmin?: boolean;
  }): GroupMember {
    const existing = this.db
      .prepare("SELECT * FROM group_members WHERE group_id = ? AND zalo_user_id = ?")
      .get(params.groupId, params.zaloUserId) as Record<string, unknown> | undefined;

    const adminRoleMap = new Map(this.listAdmins().map((a) => [a.zaloUserId, a.role]));
    if (existing) {
      const nextName = params.displayName.trim() || String(existing.display_name);
      const nextAdmin =
        params.isGroupAdmin !== undefined
          ? params.isGroupAdmin
            ? 1
            : 0
          : Number(existing.is_group_admin);
      const nextAvatar =
        params.avatarUrl !== undefined ? params.avatarUrl : (existing.avatar_url ? String(existing.avatar_url) : null);

      this.db
        .prepare(
          "UPDATE group_members SET display_name = ?, avatar_url = ?, is_group_admin = ? WHERE id = ?"
        )
        .run(nextName, nextAvatar, nextAdmin, String(existing.id));

      const updated = this.db
        .prepare("SELECT * FROM group_members WHERE id = ?")
        .get(String(existing.id)) as Record<string, unknown>;
      return mapMember(updated, adminRoleMap);
    }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO group_members (id, group_id, zalo_user_id, display_name, avatar_url, is_group_admin, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        params.groupId,
        params.zaloUserId,
        params.displayName.trim() || `User ${params.zaloUserId}`,
        params.avatarUrl ?? null,
        params.isGroupAdmin ? 1 : 0,
        now
      );

    const row = this.db
      .prepare("SELECT * FROM group_members WHERE id = ?")
      .get(id) as Record<string, unknown>;
    return mapMember(row, adminRoleMap);
  }

  // ==================== LEDGER ENTRIES & LIVE BALANCE ====================

  public getCurrentBalance(groupId: string): number {
    // Anchor strictly from the latest balance_set checkpoint if one exists
    const latestAnchor = this.db
      .prepare(
        `SELECT rowid, anchor_balance, balance_after
         FROM ledger_entries
         WHERE group_id = ? AND entry_type = 'balance_set'
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(groupId) as
      | { rowid: number; anchor_balance: number | null; balance_after: number }
      | undefined;

    if (latestAnchor) {
      const base = Math.round(
        Number(
          latestAnchor.anchor_balance !== null && latestAnchor.anchor_balance !== undefined
            ? latestAnchor.anchor_balance
            : latestAnchor.balance_after
        )
      );
      const afterRow = this.db
        .prepare(
          `SELECT COALESCE(SUM(vnd_delta), 0) AS total
           FROM ledger_entries
           WHERE group_id = ? AND rowid > ?`
        )
        .get(groupId, latestAnchor.rowid) as { total: number };
      return base + Math.round(Number(afterRow?.total ?? 0));
    }

    const row = this.db
      .prepare("SELECT COALESCE(SUM(vnd_delta), 0) AS total FROM ledger_entries WHERE group_id = ?")
      .get(groupId) as { total: number };
    return Math.round(Number(row?.total ?? 0));
  }

  /**
   * Recomputes running balance_after snapshots chronologically.
   * Any 'balance_set' entry acts as an absolute anchor checkpoint so all subsequent
   * calculations strictly start from that set baseline.
   */
  public recomputeGroupBalances(groupId: string): number {
    const rows = this.db
      .prepare(
        "SELECT id, entry_type, vnd_delta, anchor_balance, balance_after FROM ledger_entries WHERE group_id = ? ORDER BY created_at ASC, rowid ASC"
      )
      .all(groupId) as Array<{
      id: string;
      entry_type: string;
      vnd_delta: number;
      anchor_balance: number | null;
      balance_after: number;
    }>;

    const updateStmt = this.db.prepare(
      "UPDATE ledger_entries SET vnd_delta = ?, balance_after = ? WHERE id = ?"
    );
    let running = 0;
    for (const r of rows) {
      if (r.entry_type === "balance_set") {
        const anchor = Math.round(
          Number(
            r.anchor_balance !== null && r.anchor_balance !== undefined
              ? r.anchor_balance
              : r.balance_after
          )
        );
        const delta = anchor - running;
        running = anchor;
        updateStmt.run(delta, running, r.id);
      } else {
        const delta = Math.round(Number(r.vnd_delta));
        running += delta;
        updateStmt.run(delta, running, r.id);
      }
    }
    return running;
  }

  public listEntries(groupId: string, limit = 150): LedgerEntry[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM ledger_entries WHERE group_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?"
      )
      .all(groupId, limit) as Record<string, unknown>[];
    return rows.map(mapEntry);
  }

  public addEntry(params: {
    groupId: string;
    entryType: LedgerEntryType;
    kcAmount?: number;
    rateUsed?: number | null;
    vndDelta: number;
    anchorBalance?: number | null;
    note?: string | null;
    createdByZaloId?: string | null;
    createdByName?: string | null;
    billId?: string | null;
    sourceMessageId?: string | null;
  }): LedgerEntry {
    const id = crypto.randomUUID();
    const prefix =
      params.entryType === "add_kc" || params.entryType === "sub_kc"
        ? "K"
        : params.entryType === "bill_credit" || params.entryType === "bill_debit"
          ? "B"
          : params.entryType === "bean_withdraw"
            ? "R"
            : "T";
    const code = shortCode(prefix);
    const now = new Date().toISOString();
    const current = this.getCurrentBalance(params.groupId);
    const anchor =
      params.entryType === "balance_set" &&
      params.anchorBalance !== undefined &&
      params.anchorBalance !== null
        ? Math.round(params.anchorBalance)
        : null;
    const delta = anchor !== null ? anchor - current : Math.round(params.vndDelta);
    const balanceAfter = anchor !== null ? anchor : current + delta;

    this.db
      .prepare(
        `INSERT INTO ledger_entries (
          id, short_code, group_id, entry_type, kc_amount, rate_used,
          vnd_delta, anchor_balance, balance_after, note, created_by_zalo_id, created_by_name,
          bill_id, source_message_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        code,
        params.groupId,
        params.entryType,
        Math.round(params.kcAmount ?? 0),
        params.rateUsed ?? null,
        delta,
        anchor,
        balanceAfter,
        params.note?.trim() || null,
        params.createdByZaloId ?? null,
        params.createdByName ?? null,
        params.billId ?? null,
        params.sourceMessageId ?? null,
        now
      );

    this.db.prepare("UPDATE groups SET updated_at = ? WHERE id = ?").run(now, params.groupId);

    const row = this.db
      .prepare("SELECT * FROM ledger_entries WHERE id = ?")
      .get(id) as Record<string, unknown>;
    return mapEntry(row);
  }

  public setTargetBalance(params: {
    groupId: string;
    targetBalance: number;
    note?: string | null;
    createdByZaloId?: string | null;
    createdByName?: string | null;
  }): LedgerEntry {
    const current = this.getCurrentBalance(params.groupId);
    const target = Math.round(params.targetBalance);
    const delta = target - current;
    return this.addEntry({
      groupId: params.groupId,
      entryType: "balance_set",
      kcAmount: 0,
      rateUsed: null,
      vndDelta: delta,
      anchorBalance: target,
      note: params.note || "Đặt mốc công nợ / số dư mới",
      createdByZaloId: params.createdByZaloId,
      createdByName: params.createdByName,
    });
  }

  public deleteEntryByIdOrCode(groupId: string, idOrCode: string): LedgerEntry | null {
    const norm = idOrCode.trim().toUpperCase();
    const entries = this.listEntries(groupId, 500);
    const target = entries.find(
      (e) => e.id === idOrCode || e.shortCode.toUpperCase() === norm
    );
    if (!target) return null;

    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM ledger_entries WHERE id = ?").run(target.id);
      // If entry came from an approved bill or bean withdrawal, revert its status so it isn't orphaned
      if (target.billId) {
        this.db
          .prepare("UPDATE transfer_bills SET status = 'rejected', reviewed_at = ? WHERE id = ?")
          .run(new Date().toISOString(), target.billId);
      }
      this.db
        .prepare(
          "UPDATE bigo_withdraw_orders SET status = 'rejected', portal_order_key = NULL, ledger_entry_id = NULL WHERE ledger_entry_id = ?"
        )
        .run(target.id);
      this.recomputeGroupBalances(groupId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return target;
  }

  public undoLatestEntry(groupId: string): LedgerEntry | null {
    const latest = this.listEntries(groupId, 1)[0];
    if (!latest) return null;
    return this.deleteEntryByIdOrCode(groupId, latest.id);
  }

  // ==================== TRANSFER BILLS ====================

  private mapBillRow(
    row: Record<string, unknown>,
    bankMap: Map<string, OwnerBankAccount>
  ): TransferBill {
    const imagePath = row.image_path ? String(row.image_path) : null;
    const matchedBankId = row.matched_owner_bank_id ? String(row.matched_owner_bank_id) : null;
    const matchedBank = matchedBankId ? bankMap.get(matchedBankId) : null;
    return {
      id: String(row.id),
      shortCode: String(row.short_code),
      groupId: String(row.group_id),
      direction: String(row.direction) === "outgoing" ? "outgoing" : "incoming",
      senderZaloId: row.sender_zalo_id ? String(row.sender_zalo_id) : null,
      senderName: row.sender_name ? String(row.sender_name) : null,
      amount: Number(row.amount),
      bankName: row.bank_name ? String(row.bank_name) : null,
      senderNameRaw: row.sender_name_raw ? String(row.sender_name_raw) : null,
      receiverNameRaw: row.receiver_name_raw ? String(row.receiver_name_raw) : null,
      receiverAccountRaw: row.receiver_account_raw ? String(row.receiver_account_raw) : null,
      receiverBankRaw: row.receiver_bank_raw ? String(row.receiver_bank_raw) : null,
      matchedOwnerBankId: matchedBankId,
      matchedOwnerBankLabel: matchedBank
        ? `${matchedBank.bankName} - ${matchedBank.accountNumber} (${matchedBank.accountName})`
        : null,
      bankMatchNote: row.bank_match_note ? String(row.bank_match_note) : null,
      transactionCode: row.transaction_code ? String(row.transaction_code) : null,
      transferTime: row.transfer_time ? String(row.transfer_time) : null,
      memo: row.memo ? String(row.memo) : null,
      imagePath,
      imageUrl: imagePath ? `/uploads/${imagePath}` : null,
      imageHash: row.image_hash ? String(row.image_hash) : null,
      confidence: Number(row.confidence ?? 0),
      aiReasoning: row.ai_reasoning ? String(row.ai_reasoning) : null,
      aiRawJson: row.ai_raw_json ? String(row.ai_raw_json) : null,
      status: String(row.status) as BillStatus,
      duplicateOfBillId: row.duplicate_of_bill_id ? String(row.duplicate_of_bill_id) : null,
      sourceMessageId: row.source_message_id ? String(row.source_message_id) : null,
      createdAt: String(row.created_at),
      reviewedAt: row.reviewed_at ? String(row.reviewed_at) : null,
    };
  }

  public listBills(groupId: string, limit = 150): TransferBill[] {
    const bankMap = new Map(this.listOwnerBanks().map((b) => [b.id, b]));
    const rows = this.db
      .prepare("SELECT * FROM transfer_bills WHERE group_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(groupId, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapBillRow(r, bankMap));
  }

  public getBillById(billId: string): TransferBill | null {
    const row = this.db
      .prepare("SELECT * FROM transfer_bills WHERE id = ?")
      .get(billId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const bankMap = new Map(this.listOwnerBanks().map((b) => [b.id, b]));
    return this.mapBillRow(row, bankMap);
  }

  public findDuplicateBill(
    groupId: string,
    params: { imageHash?: string | null; transactionCode?: string | null }
  ): TransferBill | null {
    if (params.imageHash) {
      const row = this.db
        .prepare(
          `SELECT id FROM transfer_bills
           WHERE group_id = ? AND image_hash = ? AND status != 'rejected'
           ORDER BY created_at ASC LIMIT 1`
        )
        .get(groupId, params.imageHash) as { id: string } | undefined;
      if (row) return this.getBillById(row.id);
    }

    if (params.transactionCode && params.transactionCode.trim().length >= 5) {
      // Check across ALL groups too? Wait: check current group first; actually checking across ALL groups prevents a CTV from reusing a bill across 2 groups!
      const code = params.transactionCode.trim();
      const row = this.db
        .prepare(
          `SELECT id FROM transfer_bills
           WHERE UPPER(transaction_code) = UPPER(?) AND status != 'rejected'
           ORDER BY created_at ASC LIMIT 1`
        )
        .get(code) as { id: string } | undefined;
      if (row) return this.getBillById(row.id);
    }

    return null;
  }

  public createTransferBill(params: {
    groupId: string;
    direction?: BillDirection;
    senderZaloId?: string | null;
    senderName?: string | null;
    amount: number;
    bankName?: string | null;
    senderNameRaw?: string | null;
    receiverNameRaw?: string | null;
    receiverAccountRaw?: string | null;
    receiverBankRaw?: string | null;
    matchedOwnerBankId?: string | null;
    bankMatchNote?: string | null;
    transactionCode?: string | null;
    transferTime?: string | null;
    memo?: string | null;
    imagePath?: string | null;
    imageHash?: string | null;
    confidence: number;
    aiReasoning?: string | null;
    aiRawJson?: string | null;
    status: BillStatus;
    duplicateOfBillId?: string | null;
    sourceMessageId?: string | null;
    entryNoteOverride?: string | null;
    rateUsedOverride?: number | null;
  }): { bill: TransferBill; entry: LedgerEntry | null } {
    const id = crypto.randomUUID();
    const code = shortCode("B");
    const now = new Date().toISOString();
    const reviewedAt = params.status === "pending" ? null : now;
    const roundedAmount = Math.round(params.amount);
    const direction: BillDirection = params.direction === "outgoing" ? "outgoing" : "incoming";

    let createdEntry: LedgerEntry | null = null;

    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `INSERT INTO transfer_bills (
            id, short_code, group_id, direction, sender_zalo_id, sender_name, amount,
            bank_name, sender_name_raw, receiver_name_raw, receiver_account_raw,
            receiver_bank_raw, matched_owner_bank_id, bank_match_note,
            transaction_code, transfer_time, memo, image_path, image_hash,
            confidence, ai_reasoning, ai_raw_json, status, duplicate_of_bill_id,
            source_message_id, created_at, reviewed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          code,
          params.groupId,
          direction,
          params.senderZaloId ?? null,
          params.senderName ?? null,
          roundedAmount,
          params.bankName ?? null,
          params.senderNameRaw ?? null,
          params.receiverNameRaw ?? null,
          params.receiverAccountRaw ?? null,
          params.receiverBankRaw ?? null,
          params.matchedOwnerBankId ?? null,
          params.bankMatchNote ?? null,
          params.transactionCode ?? null,
          params.transferTime ?? null,
          params.memo ?? null,
          params.imagePath ?? null,
          params.imageHash ?? null,
          params.confidence,
          params.aiReasoning ?? null,
          params.aiRawJson ?? null,
          params.status,
          params.duplicateOfBillId ?? null,
          params.sourceMessageId ?? null,
          now,
          reviewedAt
        );

      if (params.status === "approved" && roundedAmount > 0) {
        const isOutgoing = direction === "outgoing";
        const noteParts = [
          isOutgoing ? `Admin CK #${code}` : `Bill CK #${code}`,
          params.bankName,
          params.transactionCode ? `GD ${params.transactionCode}` : null,
          params.memo,
        ].filter(Boolean);

        createdEntry = this.addEntry({
          groupId: params.groupId,
          entryType: isOutgoing ? "bill_debit" : "bill_credit",
          kcAmount: 0,
          rateUsed: params.rateUsedOverride ?? null,
          vndDelta: isOutgoing ? -roundedAmount : roundedAmount,
          note: params.entryNoteOverride?.trim() || noteParts.join(" | "),
          createdByZaloId: params.senderZaloId ?? null,
          createdByName: params.senderName ?? (isOutgoing ? "Admin CK" : "AI Bill OCR"),
          billId: id,
          sourceMessageId: params.sourceMessageId ?? null,
        });
      }

      this.db.prepare("UPDATE groups SET updated_at = ? WHERE id = ?").run(now, params.groupId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return { bill: this.getBillById(id)!, entry: createdEntry };
  }

  public reviewTransferBill(
    billIdOrCode: string,
    patch: {
      groupId?: string;
      status?: BillStatus;
      direction?: BillDirection;
      amount?: number;
      memo?: string | null;
      reviewerName?: string | null;
    }
  ): TransferBill | null {
    let target = this.getBillById(billIdOrCode);
    if (!target && patch.groupId) {
      const norm = billIdOrCode.trim().toUpperCase();
      target =
        this.listBills(patch.groupId, 500).find((b) => b.shortCode.toUpperCase() === norm) ??
        null;
    }
    if (!target) return null;

    const nextStatus = patch.status ?? target.status;
    const nextDirection: BillDirection = patch.direction ?? target.direction;
    const nextAmount = patch.amount !== undefined ? Math.round(patch.amount) : target.amount;
    const nextMemo = patch.memo !== undefined ? patch.memo : target.memo;

    if (nextStatus === "approved" && nextAmount <= 0) {
      throw new Error("Số tiền bill phải lớn hơn 0 trước khi duyệt.");
    }

    const now = new Date().toISOString();
    const reviewedAt = nextStatus === "pending" ? null : now;

    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          "UPDATE transfer_bills SET status = ?, direction = ?, amount = ?, memo = ?, reviewed_at = ? WHERE id = ?"
        )
        .run(nextStatus, nextDirection, nextAmount, nextMemo, reviewedAt, target.id);

      const linkedEntry = this.db
        .prepare("SELECT id FROM ledger_entries WHERE bill_id = ?")
        .get(target.id) as { id: string } | undefined;

      if (nextStatus === "approved") {
        const isOutgoing = nextDirection === "outgoing";
        const entryType: LedgerEntryType = isOutgoing ? "bill_debit" : "bill_credit";
        const signedDelta = isOutgoing ? -nextAmount : nextAmount;
        const noteParts = [
          isOutgoing ? `Admin CK #${target.shortCode}` : `Bill CK #${target.shortCode}`,
          target.bankName,
          target.transactionCode ? `GD ${target.transactionCode}` : null,
          nextMemo,
        ].filter(Boolean);

        if (linkedEntry) {
          this.db
            .prepare("UPDATE ledger_entries SET entry_type = ?, vnd_delta = ?, note = ? WHERE id = ?")
            .run(entryType, signedDelta, noteParts.join(" | "), linkedEntry.id);
        } else {
          this.addEntry({
            groupId: target.groupId,
            entryType,
            kcAmount: 0,
            rateUsed: null,
            vndDelta: signedDelta,
            note: noteParts.join(" | "),
            createdByName: patch.reviewerName || target.senderName || "Admin duyệt bill",
            billId: target.id,
          });
        }
      } else if (linkedEntry) {
        this.db.prepare("DELETE FROM ledger_entries WHERE id = ?").run(linkedEntry.id);
      }

      this.recomputeGroupBalances(target.groupId);
      this.db.prepare("UPDATE groups SET updated_at = ? WHERE id = ?").run(now, target.groupId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return this.getBillById(target.id);
  }

  public deleteBill(billId: string): boolean {
    const target = this.getBillById(billId);
    if (!target) return false;

    this.db.exec("BEGIN");
    try {
      // FK ON DELETE CASCADE removes linked ledger_entry automatically
      this.db.prepare("DELETE FROM transfer_bills WHERE id = ?").run(billId);
      this.recomputeGroupBalances(target.groupId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return true;
  }

  // ==================== STATS & SUMMARY ====================

  public getGroupStats(groupId: string): GroupStats {
    const entries = this.listEntries(groupId, 10_000);
    const todayKey = todayDateKeyLocal();
    const currentBalance = this.getCurrentBalance(groupId);

    let totalKcSold = 0;
    let totalKcValueVnd = 0;
    let totalCreditedVnd = 0;
    let todayKcSold = 0;
    let todayKcValueVnd = 0;
    let todayCreditedVnd = 0;

    // Entries are sorted newest-first; stats after the latest balance_set checkpoint reflect the active cycle
    let reachedCheckpoint = false;
    for (const e of entries) {
      if (e.entryType === "balance_set") {
        reachedCheckpoint = true;
        continue;
      }
      if (reachedCheckpoint) continue;

      const isToday = toLocalDateKey(e.createdAt) === todayKey;
      if (e.entryType === "add_kc" || e.entryType === "sub_kc") {
        totalKcSold += e.kcAmount;
        totalKcValueVnd += -e.vndDelta;
        if (isToday) {
          todayKcSold += e.kcAmount;
          todayKcValueVnd += -e.vndDelta;
        }
      } else if (
        e.entryType === "bill_credit" ||
        e.entryType === "manual_credit" ||
        e.entryType === "bean_withdraw"
      ) {
        totalCreditedVnd += e.vndDelta;
        if (isToday) {
          todayCreditedVnd += e.vndDelta;
        }
      }
    }

    const billCounts = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_bills,
           SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_bills
         FROM transfer_bills WHERE group_id = ?`
      )
      .get(groupId) as { total_bills: number; pending_bills: number | null };

    return {
      currentBalance: Math.round(currentBalance),
      totalKcSold: Math.round(totalKcSold),
      totalKcValueVnd: Math.round(totalKcValueVnd),
      totalCreditedVnd: Math.round(totalCreditedVnd),
      todayKcSold: Math.round(todayKcSold),
      todayKcValueVnd: Math.round(todayKcValueVnd),
      todayCreditedVnd: Math.round(todayCreditedVnd),
      pendingBillsCount: Number(billCounts?.pending_bills ?? 0),
      entriesCount: entries.length,
      billsCount: Number(billCounts?.total_bills ?? 0),
    };
  }

  public getGroupSummary(groupId: string): GroupSummary | null {
    const group = this.getGroupById(groupId);
    if (!group) return null;
    return {
      group,
      members: this.listMembers(groupId),
      stats: this.getGroupStats(groupId),
    };
  }

  // ==================== LOGS ====================

  public addLog(
    level: "info" | "warn" | "error",
    event: string,
    message: string,
    groupId: string | null = null,
    meta?: unknown
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO bot_logs (level, group_id, event, message, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(level, groupId, event, message, meta ? JSON.stringify(meta) : null, now);
  }

  public listLogs(limit = 60, groupId?: string): BotLog[] {
    const rows = (
      groupId
        ? this.db
            .prepare("SELECT * FROM bot_logs WHERE group_id = ? ORDER BY id DESC LIMIT ?")
            .all(groupId, limit)
        : this.db.prepare("SELECT * FROM bot_logs ORDER BY id DESC LIMIT ?").all(limit)
    ) as Record<string, unknown>[];

    return rows.map((r) => ({
      id: Number(r.id),
      level: String(r.level) as "info" | "warn" | "error",
      groupId: r.group_id ? String(r.group_id) : null,
      event: String(r.event),
      message: String(r.message),
      metaJson: r.meta_json ? String(r.meta_json) : null,
      createdAt: String(r.created_at),
    }));
  }

  /**
   * Seeds realistic CTV demo groups matching the user's exact KC business workflow.
   */
  public ensureDemoDataIfEmpty(): void {
    if (this.listGroups().length > 0) return;

    // Seed sample owner bank account
    this.createOwnerBank({
      bankName: "Vietcombank",
      accountName: "NGUYEN DUY TUNG",
      accountNumber: "1012345678",
      isActive: true,
    });

    // Seed Demo Owners & Staff
    this.upsertAdmin({
      zaloUserId: "demo-admin-tung",
      displayName: "Nguyễn Duy Tùng",
      role: "owner",
      note: "Chủ chốt — Toàn quyền (Set Rate / Dư / Nợ)",
    });
    this.upsertAdmin({
      zaloUserId: "demo-owner-nhi",
      displayName: "Lê Diễm Nhi",
      role: "owner",
      note: "Chủ chốt — Toàn quyền (Set Rate / Dư / Nợ)",
    });
    this.upsertAdmin({
      zaloUserId: "demo-staff-sp",
      displayName: "Nhân viên SP",
      role: "staff",
      note: "Chỉ được Add KC / Duyệt bill (Không được Set Rate / Dư / Nợ)",
    });

    // Group 1: Matches the screenshot example!
    const g1 = this.upsertGroup({
      zaloGroupId: "demo-ctv-001",
      name: "CTV Minh Anh (Rate 468)",
      isActive: true,
      kcRate: 468,
      creatorZaloId: "demo-admin-tung",
      note: "Nhóm CTV Demo theo mẫu ảnh",
    });

    this.upsertMember({
      groupId: g1.id,
      zaloUserId: "demo-admin-tung",
      displayName: "Nguyễn Duy Tùng",
      isGroupAdmin: true,
    });
    this.upsertMember({
      groupId: g1.id,
      zaloUserId: "demo-owner-nhi",
      displayName: "Lê Diễm Nhi",
      isGroupAdmin: true,
    });
    this.upsertMember({
      groupId: g1.id,
      zaloUserId: "demo-staff-sp",
      displayName: "Nhân viên SP",
      isGroupAdmin: false,
    });
    this.upsertMember({
      groupId: g1.id,
      zaloUserId: "demo-ctv-minhanh",
      displayName: "CTV Minh Anh",
      isGroupAdmin: false,
    });

    // Starting debt -73,613,030 -> then ADD KC 250,000 * 468 = -117,000,000 -> total -190,613,030 đ!
    this.setTargetBalance({
      groupId: g1.id,
      targetBalance: -73_613_030,
      note: "Nợ cũ chuyển sang",
      createdByZaloId: "demo-admin-tung",
      createdByName: "Nguyễn Duy Tùng",
    });
    this.addEntry({
      groupId: g1.id,
      entryType: "add_kc",
      kcAmount: 250_000,
      rateUsed: 468,
      vndDelta: -(250_000 * 468),
      note: "ADD KC 250k",
      createdByZaloId: "demo-admin-tung",
      createdByName: "Nguyễn Duy Tùng",
    });

    // Group 2: Different rate 469
    const g2 = this.upsertGroup({
      zaloGroupId: "demo-ctv-002",
      name: "CTV Hoàng Nam (Rate 469)",
      isActive: true,
      kcRate: 469,
      creatorZaloId: "demo-admin-tung",
      note: "Nhóm CTV giá 469",
    });
    this.upsertMember({
      groupId: g2.id,
      zaloUserId: "demo-admin-tung",
      displayName: "Nguyễn Duy Tùng",
      isGroupAdmin: true,
    });
    this.upsertMember({
      groupId: g2.id,
      zaloUserId: "demo-ctv-nam",
      displayName: "Hoàng Nam",
      isGroupAdmin: false,
    });
    this.addEntry({
      groupId: g2.id,
      entryType: "add_kc",
      kcAmount: 50_000,
      rateUsed: 469,
      vndDelta: -(50_000 * 469),
      note: "ADD KC 50k",
      createdByZaloId: "demo-admin-tung",
      createdByName: "Nguyễn Duy Tùng",
    });

    this.addLog(
      "info",
      "system.seed",
      "Đã khởi tạo 2 nhóm CTV Demo (Rate 468 & Rate 469) và 1 STK nhận mẫu để bạn test ngay."
    );
  }

  // ==================== DURABLE ZALO OUTBOX (100% GUARANTEED DELIVERY) ====================

  public enqueueOutboxMessage(params: {
    zaloGroupId: string;
    text: string;
    priority?: boolean;
    attachmentPath?: string | null;
  }): string {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO zalo_outbox (id, zalo_group_id, text, attachment_path, priority, status, attempts, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', 0, ?)`
      )
      .run(
        id,
        params.zaloGroupId,
        params.text,
        params.attachmentPath?.trim() || null,
        params.priority ? 1 : 0,
        now
      );
    return id;
  }

  public listPendingOutboxMessages(limit = 30): Array<{
    id: string;
    zaloGroupId: string;
    text: string;
    attachmentPath: string | null;
    priority: boolean;
    attempts: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, zalo_group_id, text, attachment_path, priority, attempts
         FROM zalo_outbox
         WHERE status = 'pending' AND attempts < 12
         ORDER BY priority DESC, created_at ASC
         LIMIT ?`
      )
      .all(limit) as Array<{
      id: string;
      zalo_group_id: string;
      text: string;
      attachment_path: string | null;
      priority: number;
      attempts: number;
    }>;
    return rows.map((r) => ({
      id: String(r.id),
      zaloGroupId: String(r.zalo_group_id),
      text: String(r.text),
      attachmentPath: r.attachment_path ? String(r.attachment_path) : null,
      priority: Number(r.priority) === 1,
      attempts: Number(r.attempts),
    }));
  }

  public markOutboxSent(outboxId: string): void {
    this.db
      .prepare(
        "UPDATE zalo_outbox SET status = 'sent', sent_at = ?, last_error = NULL WHERE id = ?"
      )
      .run(new Date().toISOString(), outboxId);
  }

  public markOutboxAttemptFailed(outboxId: string, errorMsg: string): number {
    this.db
      .prepare(
        `UPDATE zalo_outbox
         SET attempts = attempts + 1,
             last_error = ?,
             status = CASE WHEN attempts + 1 >= 12 THEN 'failed' ELSE 'pending' END
         WHERE id = ?`
      )
      .run(errorMsg.slice(0, 500), outboxId);
    const row = this.db
      .prepare("SELECT attempts FROM zalo_outbox WHERE id = ?")
      .get(outboxId) as { attempts: number } | undefined;
    return Number(row?.attempts ?? 1);
  }

  /**
   * Safe 24/7 housekeeping:
   *  - Prunes ancient bot_logs (>30d, keeping latest 3,000) & sent/failed outbox rows (>14d).
   *  - Checkpoints SQLite WAL so DB size & latency stay rock-steady over years.
   *  - Optionally prunes old receipt image files in `uploadsDir` (>30d) while STRICTLY protecting
   *    pending bills/orders and keeping 100% of DB ledger rows, amounts, tx codes & SHA-256 `image_hash`!
   *  - Optionally prunes old VietQR PNGs in `uploadsDir/qr` (>7d) and rotates `backupsDir` (keeps newest 15).
   */
  public runPeriodicMaintenance(options?: {
    uploadsDir?: string;
    backupsDir?: string;
    receiptRetentionDays?: number;
    qrRetentionDays?: number;
    maxBackups?: number;
    nowMs?: number;
  }): {
    prunedLogs: number;
    prunedOutbox: number;
    prunedReceiptImages: number;
    prunedQrImages: number;
    prunedBackups: number;
    freedBytes: number;
  } {
    const nowMs = options?.nowMs ?? Date.now();
    const logsCutoff = new Date(nowMs - 30 * 24 * 60 * 60_000).toISOString();
    const outboxCutoff = new Date(nowMs - 14 * 24 * 60 * 60_000).toISOString();

    const logRes = this.db
      .prepare(
        `DELETE FROM bot_logs
         WHERE created_at < ?
           AND id NOT IN (SELECT id FROM bot_logs ORDER BY created_at DESC LIMIT 3000)`
      )
      .run(logsCutoff);

    const outboxRes = this.db
      .prepare(
        `DELETE FROM zalo_outbox
         WHERE status IN ('sent', 'failed') AND created_at < ?`
      )
      .run(outboxCutoff);

    const procMsgCutoff = new Date(nowMs - 7 * 24 * 60 * 60_000).toISOString();
    try {
      this.db
        .prepare("DELETE FROM zalo_processed_messages WHERE created_at < ?")
        .run(procMsgCutoff);
      this.db
        .prepare(
          "DELETE FROM pending_photo_jobs WHERE status IN ('completed', 'failed') AND updated_at < ?"
        )
        .run(procMsgCutoff);
    } catch {
      // non-fatal
    }

    let prunedReceiptImages = 0;
    let prunedQrImages = 0;
    let prunedBackups = 0;
    let freedBytes = 0;

    // 1. Prune old receipt image files (>30 days by default) without EVER losing DB records or SHA-256 anti-dup hashes!
    if (options?.uploadsDir && fs.existsSync(options.uploadsDir)) {
      const receiptDays = Math.max(1, options.receiptRetentionDays ?? 30);
      const receiptCutoffMs = nowMs - receiptDays * 24 * 60 * 60_000;

      const protectedFiles = new Set<string>();
      try {
        const pendingBills = this.db
          .prepare(
            "SELECT image_path FROM transfer_bills WHERE status = 'pending' AND image_path IS NOT NULL"
          )
          .all() as Array<{ image_path: string }>;
        for (const row of pendingBills) {
          if (row.image_path) protectedFiles.add(path.basename(row.image_path));
        }
      } catch {
        // non-fatal
      }
      try {
        const pendingBigo = this.db
          .prepare(
            "SELECT image_path FROM bigo_withdraw_orders WHERE status IN ('pending', 'verifying') AND image_path IS NOT NULL"
          )
          .all() as Array<{ image_path: string }>;
        for (const row of pendingBigo) {
          if (row.image_path) protectedFiles.add(path.basename(row.image_path));
        }
      } catch {
        // non-fatal
      }

      const deletedReceiptNames: string[] = [];
      try {
        const entries = fs.readdirSync(options.uploadsDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const name = entry.name;
          if (!/\.(?:jpg|jpeg|png|webp|gif|bmp|heic)$/i.test(name)) continue;
          if (protectedFiles.has(name)) continue;
          const fullPath = path.join(options.uploadsDir, name);
          try {
            const st = fs.statSync(fullPath);
            if (st.mtimeMs < receiptCutoffMs) {
              fs.unlinkSync(fullPath);
              prunedReceiptImages += 1;
              freedBytes += st.size;
              deletedReceiptNames.push(name);
            }
          } catch {
            // ignore transient file lock / race
          }
        }
      } catch {
        // ignore unreadable uploadsDir
      }

      if (deletedReceiptNames.length > 0) {
        const clearBillImg = this.db.prepare(
          "UPDATE transfer_bills SET image_path = NULL WHERE image_path = ? AND status != 'pending'"
        );
        const clearBigoImg = this.db.prepare(
          "UPDATE bigo_withdraw_orders SET image_path = NULL WHERE image_path = ? AND status NOT IN ('pending', 'verifying')"
        );
        for (const name of deletedReceiptNames) {
          try {
            clearBillImg.run(name);
          } catch {
            // ignore
          }
          try {
            clearBigoImg.run(name);
          } catch {
            // ignore
          }
        }
      }

      // 2. Prune old generated VietQR PNG cards & Bigo unconfirmed reminder cards (>7 days by default)
      const qrDays = Math.max(1, options.qrRetentionDays ?? 7);
      const qrCutoffMs = nowMs - qrDays * 24 * 60 * 60_000;
      const tempSubdirs: Array<{ dir: string; prefix: string }> = [
        { dir: path.join(options.uploadsDir, "qr"), prefix: "vietqr-" },
        { dir: path.join(options.uploadsDir, "bigo-reminders"), prefix: "remind-" },
        { dir: path.join(options.uploadsDir, "retry-queue"), prefix: "retry-" },
      ];
      for (const sub of tempSubdirs) {
        if (!fs.existsSync(sub.dir)) continue;
        try {
          const qrEntries = fs.readdirSync(sub.dir, { withFileTypes: true });
          for (const entry of qrEntries) {
            if (!entry.isFile()) continue;
            if (!entry.name.startsWith(sub.prefix)) continue;
            const fullPath = path.join(sub.dir, entry.name);
            try {
              const st = fs.statSync(fullPath);
              if (st.mtimeMs < qrCutoffMs) {
                fs.unlinkSync(fullPath);
                prunedQrImages += 1;
                freedBytes += st.size;
              }
            } catch {
              // ignore
            }
          }
        } catch {
          // ignore
        }
      }
    }

    // 3. Rotate DB backups in `data/backups/` keeping newest 15 `.db` files
    if (options?.backupsDir && fs.existsSync(options.backupsDir)) {
      const keepCount = Math.max(3, options.maxBackups ?? 15);
      try {
        const dbFiles = fs
          .readdirSync(options.backupsDir, { withFileTypes: true })
          .filter((e) => e.isFile() && e.name.endsWith(".db"))
          .map((e) => {
            const fullPath = path.join(options.backupsDir!, e.name);
            const st = fs.statSync(fullPath);
            return { name: e.name, fullPath, mtimeMs: st.mtimeMs, size: st.size };
          })
          .sort((a, b) => b.mtimeMs - a.mtimeMs);

        const toRemove = dbFiles.slice(keepCount);
        for (const file of toRemove) {
          try {
            fs.unlinkSync(file.fullPath);
            prunedBackups += 1;
            freedBytes += file.size;
            for (const suffix of ["-wal", "-shm"]) {
              const sidecar = `${file.fullPath}${suffix}`;
              if (fs.existsSync(sidecar)) {
                const sideSt = fs.statSync(sidecar);
                fs.unlinkSync(sidecar);
                freedBytes += sideSt.size;
              }
            }
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
    }

    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // safe no-op for :memory: databases or busy readers
    }

    return {
      prunedLogs: Number(logRes.changes ?? 0),
      prunedOutbox: Number(outboxRes.changes ?? 0),
      prunedReceiptImages,
      prunedQrImages,
      prunedBackups,
      freedBytes,
    };
  }

  // ==================== DURABLE ZALO MESSAGE DEDUP & PHOTO RETRY QUEUE ====================

  public hasZaloMessageBeenProcessed(msgId: string): boolean {
    const clean = msgId.trim();
    if (!clean) return false;
    const row = this.db
      .prepare("SELECT 1 FROM zalo_processed_messages WHERE msg_id = ? LIMIT 1")
      .get(clean);
    return Boolean(row);
  }

  public markZaloMessageProcessed(msgId: string, zaloGroupId?: string | null): void {
    const clean = msgId.trim();
    if (!clean) return;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO zalo_processed_messages (msg_id, zalo_group_id, created_at)
         VALUES (?, ?, ?)`
      )
      .run(clean, zaloGroupId ?? null, new Date().toISOString());
  }

  public getZaloLastGroupCursor(): { actionId: string | null; tsMs: number } {
    const actionId = this.database.getSetting("zalo_last_group_action_id")?.trim() || null;
    const rawTs = Number(this.database.getSetting("zalo_last_group_msg_ts") ?? "0");
    return {
      actionId,
      tsMs: Number.isFinite(rawTs) && rawTs > 0 ? rawTs : 0,
    };
  }

  public saveZaloLastGroupCursor(actionId: string | null, tsMs: number): void {
    const cur = this.getZaloLastGroupCursor();
    if (Number.isFinite(tsMs) && tsMs >= cur.tsMs) {
      this.database.setSetting("zalo_last_group_msg_ts", String(Math.floor(tsMs)));
      if (actionId && actionId.trim()) {
        this.database.setSetting("zalo_last_group_action_id", actionId.trim());
      }
    } else if (actionId && actionId.trim() && !cur.actionId) {
      this.database.setSetting("zalo_last_group_action_id", actionId.trim());
    }
  }

  public enqueuePendingPhotoJob(params: {
    groupId: string;
    zaloGroupId: string;
    senderZaloId: string;
    senderName: string;
    msgId?: string | null;
    cliMsgId?: string | null;
    caption?: string | null;
    quoteJson?: string | null;
    urls: string[];
    localFilePath?: string | null;
    originalExt?: string | null;
    lastError?: string | null;
    delaySeconds?: number;
  }): string {
    if (params.msgId?.trim()) {
      const existing = this.db
        .prepare("SELECT id FROM pending_photo_jobs WHERE msg_id = ? AND status = 'pending' LIMIT 1")
        .get(params.msgId.trim()) as { id: string } | undefined;
      if (existing) return existing.id;
    }
    const id = crypto.randomUUID();
    const now = new Date();
    const delayMs = Math.max(5, params.delaySeconds ?? 15) * 1000;
    const nextRetryAt = new Date(now.getTime() + delayMs).toISOString();
    this.db
      .prepare(
        `INSERT INTO pending_photo_jobs (
          id, group_id, zalo_group_id, sender_zalo_id, sender_name,
          msg_id, cli_msg_id, caption, quote_json, urls_json,
          local_file_path, original_ext, attempts, next_retry_at, status, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'pending', ?, ?, ?)`
      )
      .run(
        id,
        params.groupId,
        params.zaloGroupId,
        params.senderZaloId,
        params.senderName,
        params.msgId?.trim() || null,
        params.cliMsgId?.trim() || null,
        params.caption ?? null,
        params.quoteJson ?? null,
        JSON.stringify(params.urls),
        params.localFilePath ?? null,
        params.originalExt ?? null,
        nextRetryAt,
        params.lastError?.slice(0, 400) ?? null,
        now.toISOString(),
        now.toISOString()
      );
    return id;
  }

  public listDuePendingPhotoJobs(limit = 15, nowIso = new Date().toISOString()): Array<{
    id: string;
    groupId: string;
    zaloGroupId: string;
    senderZaloId: string;
    senderName: string;
    msgId: string | null;
    cliMsgId: string | null;
    caption: string | null;
    quoteJson: string | null;
    urls: string[];
    localFilePath: string | null;
    originalExt: string | null;
    attempts: number;
    lastError: string | null;
  }> {
    const rows = this.db
      .prepare(
        `SELECT * FROM pending_photo_jobs
         WHERE status = 'pending' AND next_retry_at <= ?
         ORDER BY created_at ASC
         LIMIT ?`
      )
      .all(nowIso, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => {
      let urls: string[] = [];
      try {
        const parsed = JSON.parse(String(r.urls_json || "[]"));
        if (Array.isArray(parsed)) urls = parsed.map((u) => String(u)).filter(Boolean);
      } catch {
        urls = [];
      }
      return {
        id: String(r.id),
        groupId: String(r.group_id),
        zaloGroupId: String(r.zalo_group_id),
        senderZaloId: String(r.sender_zalo_id),
        senderName: String(r.sender_name),
        msgId: r.msg_id ? String(r.msg_id) : null,
        cliMsgId: r.cli_msg_id ? String(r.cli_msg_id) : null,
        caption: r.caption ? String(r.caption) : null,
        quoteJson: r.quote_json ? String(r.quote_json) : null,
        urls,
        localFilePath: r.local_file_path ? String(r.local_file_path) : null,
        originalExt: r.original_ext ? String(r.original_ext) : null,
        attempts: Number(r.attempts ?? 1),
        lastError: r.last_error ? String(r.last_error) : null,
      };
    });
  }

  public updatePendingPhotoJobLocalFile(id: string, localFilePath: string, originalExt: string): void {
    this.db
      .prepare(
        "UPDATE pending_photo_jobs SET local_file_path = ?, original_ext = ?, updated_at = ? WHERE id = ?"
      )
      .run(localFilePath, originalExt, new Date().toISOString(), id);
  }

  public markPendingPhotoJobCompleted(id: string): void {
    this.db
      .prepare("UPDATE pending_photo_jobs SET status = 'completed', last_error = NULL, updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), id);
  }

  public markPendingPhotoJobRetry(
    id: string,
    errorMessage: string
  ): { permanentFail: boolean; attempts: number } {
    const row = this.db
      .prepare("SELECT attempts FROM pending_photo_jobs WHERE id = ? LIMIT 1")
      .get(id) as { attempts: number } | undefined;
    if (!row) return { permanentFail: true, attempts: 0 };
    const nextAttempts = Number(row.attempts ?? 1) + 1;
    const backoffSeconds = [15, 30, 60, 120, 300];
    const maxAttempts = 6;
    const permanentFail = nextAttempts > maxAttempts;
    const now = new Date();
    const delaySec = backoffSeconds[Math.min(nextAttempts - 2, backoffSeconds.length - 1)] ?? 300;
    const nextRetryAt = new Date(now.getTime() + delaySec * 1000).toISOString();

    this.db
      .prepare(
        `UPDATE pending_photo_jobs
         SET attempts = ?, status = ?, next_retry_at = ?, last_error = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        nextAttempts,
        permanentFail ? "failed" : "pending",
        nextRetryAt,
        errorMessage.slice(0, 400),
        now.toISOString(),
        id
      );
    return { permanentFail, attempts: nextAttempts };
  }
}
