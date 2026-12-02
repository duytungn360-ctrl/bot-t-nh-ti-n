import crypto from "node:crypto";
import type { AppDatabase } from "../db/database.js";
import type {
  BcmsCtvAccount,
  BcmsCtvBalanceItem,
  BcmsGroupBalanceReportRow,
  BcmsLiveBalanceReport,
  BcmsMappedCtv,
  BcmsPendingAlert,
  BcmsPendingAlertStatus,
  BcmsTask,
  BcmsTaskAction,
  BcmsTaskExecutionMode,
  BcmsTaskStatus,
  GlobalDebtReport,
  GlobalDebtReportRow,
  Group,
  LedgerEntry,
} from "../types.js";
import { normalizeVietnamese } from "./bankMatcher.js";
import type { ConfigService } from "./configService.js";
import {
  formatBalanceLine,
  formatNumber,
  formatRate,
  formatSignedVnd,
} from "./format.js";
import { isThuGroupName, isTikImportGroupName, type LedgerService } from "./ledger.js";

function taskCode(): string {
  return `M${crypto.randomInt(1000, 9999)}`;
}

function formatBcmsCtvLabel(bcmsCtvName: string): string {
  const clean = String(bcmsCtvName || "").trim();
  if (!clean) return "CTV";
  return /^ctv(?:$|\s|[-_.:/|(])/i.test(clean) ? clean : `CTV ${clean}`;
}

export function formatInternalTransferReply(kcAmount: number, bcmsCtvName: string): string {
  return `Đã chuyển ${formatNumber(kcAmount)} kc cho ${formatBcmsCtvLabel(bcmsCtvName)}`;
}

export function formatBcmsAddHeader(kcAmount: number, bcmsCtvName: string): string {
  return `Đã add ${formatNumber(kcAmount)} kc cho ${formatBcmsCtvLabel(bcmsCtvName)}`;
}

export class BcmsService {
  private lastExtensionHeartbeatMs = 0;
  private extensionVersion: string | null = null;
  private extensionOpenPaths: string[] = [];
  private lastReloginAlert: string | null = null;
  private lastReloginAt: string | null = null;
  private readonly loggedUnmappedTxIds = new Set<string>();
  private readonly loggedUnmappedPendingIds = new Set<string>();
  private readonly pendingTaskWaiters = new Set<() => void>();
  private balanceSnapshotRequestId: string | null = null;
  private balanceSnapshotRequestedAtMs = 0;
  private lastBalanceSnapshotCount = 0;
  private lastBalanceSnapshotAt: string | null = null;
  private readonly balanceSnapshotWaiters = new Set<() => void>();

  constructor(
    private readonly database: AppDatabase,
    private readonly ledger: LedgerService,
    private readonly config: ConfigService
  ) {}

  public recordExtensionHeartbeat(meta?: { version?: string | null; openPaths?: string[] }): void {
    this.lastExtensionHeartbeatMs = Date.now();
    if (meta?.version) {
      this.extensionVersion = meta.version;
    }
    if (Array.isArray(meta?.openPaths)) {
      this.extensionOpenPaths = meta.openPaths;
    }
  }

  public isExtensionOnline(): boolean {
    return this.lastExtensionHeartbeatMs > 0 && Date.now() - this.lastExtensionHeartbeatMs < 45_000;
  }

  public getLastExtensionSeenAt(): string | null {
    return this.lastExtensionHeartbeatMs > 0
      ? new Date(this.lastExtensionHeartbeatMs).toISOString()
      : null;
  }

  public recordReloginAlert(message: string | null, succeeded = false): void {
    if (succeeded) {
      this.lastReloginAlert = null;
      this.lastReloginAt = new Date().toISOString();
      this.ledger.addLog(
        "info",
        "bcms.auto_relogin_ok",
        "Đã tự động đăng nhập lại bcms.live thành công!"
      );
      return;
    }
    this.lastReloginAlert = message;
    if (message) {
      this.ledger.addLog("warn", "bcms.relogin_alert", message);
    }
  }

  public getExtensionDiagnostics(): {
    version: string | null;
    openPaths: string[];
    hasHistoryTab: boolean;
    hasPendingTab: boolean;
    loggedOut: boolean;
    lastReloginAlert: string | null;
    lastReloginAt: string | null;
  } {
    const online = this.isExtensionOnline();
    const paths = online ? this.extensionOpenPaths : [];
    const loggedOut =
      online && paths.length > 0 && paths.some((p) => p.toLowerCase().startsWith("/login"));
    return {
      version: online ? this.extensionVersion : null,
      openPaths: paths,
      hasHistoryTab: paths.some((p) => p.includes("/fund/history")),
      hasPendingTab: paths.some((p) => p.includes("/fund/request-pending")),
      loggedOut,
      lastReloginAlert: this.lastReloginAlert,
      lastReloginAt: this.lastReloginAt,
    };
  }

  private notifyTaskWaiters(): void {
    if (this.pendingTaskWaiters.size === 0) return;
    const waiters = Array.from(this.pendingTaskWaiters);
    this.pendingTaskWaiters.clear();
    for (const wake of waiters) {
      wake();
    }
  }

  public wakeWaiters(): void {
    this.notifyTaskWaiters();
  }

  /**
   * Long-poll helper: resolves immediately if any non-excluded pending task exists (or extraPending predicate is true),
   * or the exact millisecond a new task is enqueued (falling back cleanly at timeoutMs).
   */
  public waitForPendingTasks(
    timeoutMs: number,
    signal?: AbortSignal,
    excludeIds?: Set<string>,
    hasExtraPending?: () => boolean
  ): Promise<BcmsTask[]> {
    this.recordExtensionHeartbeat();
    const hasFreshPending = (list: BcmsTask[]) =>
      list.some((t) => t.status === "pending" && (!excludeIds || !excludeIds.has(t.id)));

    const existing = this.listTasks({ status: ["pending", "filled"], limit: 50, orderAsc: true });
    if (hasFreshPending(existing) || Boolean(hasExtraPending?.())) {
      return Promise.resolve(existing);
    }

    const clamped = Math.min(25_000, Math.max(1_000, timeoutMs));
    return new Promise<BcmsTask[]>((resolve) => {
      let settled = false;

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingTaskWaiters.delete(wake);
        signal?.removeEventListener("abort", onAbort);
        this.recordExtensionHeartbeat();
        resolve(this.listTasks({ status: ["pending", "filled"], limit: 50, orderAsc: true }));
      };

      const wake = () => finish();
      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingTaskWaiters.delete(wake);
        resolve([]);
      };

      const timer = setTimeout(finish, clamped);
      this.pendingTaskWaiters.add(wake);
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  private get db() {
    return this.database.db;
  }

  // ==================== BCMS CTV DIRECTORY ====================

  public listCtvs(query?: string): BcmsCtvAccount[] {
    const rows = this.db
      .prepare(
        "SELECT bcms_user_id, bcms_name, current_balance, credit_limit, available_credit, balance_updated_at, updated_at FROM bcms_ctvs ORDER BY bcms_name ASC"
      )
      .all() as Array<{
      bcms_user_id: string;
      bcms_name: string;
      current_balance: number | null;
      credit_limit: number | null;
      available_credit: number | null;
      balance_updated_at: string | null;
      updated_at: string;
    }>;

    const all: BcmsCtvAccount[] = rows.map((r) => ({
      bcmsUserId: String(r.bcms_user_id),
      bcmsName: String(r.bcms_name),
      currentBalance:
        r.current_balance !== null && r.current_balance !== undefined
          ? Math.round(Number(r.current_balance))
          : null,
      creditLimit:
        r.credit_limit !== null && r.credit_limit !== undefined
          ? Math.round(Number(r.credit_limit))
          : null,
      availableCredit:
        r.available_credit !== null && r.available_credit !== undefined
          ? Math.round(Number(r.available_credit))
          : null,
      balanceUpdatedAt: r.balance_updated_at ? String(r.balance_updated_at) : null,
      updatedAt: String(r.updated_at),
    }));

    if (!query || !query.trim()) return all;
    const q = normalizeVietnamese(query);
    return all.filter(
      (c) => normalizeVietnamese(c.bcmsName).includes(q) || c.bcmsUserId.includes(query.trim())
    );
  }

  public getPendingBalanceSnapshotRequestId(): string | null {
    if (!this.balanceSnapshotRequestId) return null;
    // Expire unfulfilled snapshot request after 25s
    if (Date.now() - this.balanceSnapshotRequestedAtMs > 25_000) {
      this.balanceSnapshotRequestId = null;
      return null;
    }
    return this.balanceSnapshotRequestId;
  }

  /**
   * Requests a LIVE KC balance snapshot of all BCMS CTVs from the Chrome Extension (~300ms when online).
   */
  public requestLiveCtvBalances(timeoutMs = 12_000): Promise<{
    fresh: boolean;
    updatedCount: number;
    capturedAt: string | null;
  }> {
    if (!this.isExtensionOnline()) {
      return Promise.resolve({
        fresh: false,
        updatedCount: 0,
        capturedAt: this.lastBalanceSnapshotAt,
      });
    }

    const reqId = crypto.randomUUID();
    this.balanceSnapshotRequestId = reqId;
    this.balanceSnapshotRequestedAtMs = Date.now();
    this.notifyTaskWaiters();

    return new Promise((resolve) => {
      let done = false;
      const finish = (fresh: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.balanceSnapshotWaiters.delete(onArrived);
        if (!fresh && this.balanceSnapshotRequestId === reqId) {
          this.balanceSnapshotRequestId = null;
        }
        resolve({
          fresh,
          updatedCount: fresh ? this.lastBalanceSnapshotCount : 0,
          capturedAt: this.lastBalanceSnapshotAt,
        });
      };
      const onArrived = () => finish(true);
      const timer = setTimeout(() => finish(false), Math.min(30_000, Math.max(2_000, timeoutMs)));
      this.balanceSnapshotWaiters.add(onArrived);
    });
  }

  public updateCtvBalances(
    items: Array<{
      bcmsUserId: string;
      bcmsName: string;
      currentBalance: number;
      creditLimit?: number | null;
      availableCredit?: number | null;
    }>
  ): { updated: number; capturedAt: string } {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO bcms_ctvs (
        bcms_user_id, bcms_name, current_balance, credit_limit, available_credit, balance_updated_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(bcms_user_id) DO UPDATE SET
        bcms_name = excluded.bcms_name,
        current_balance = excluded.current_balance,
        credit_limit = excluded.credit_limit,
        available_credit = excluded.available_credit,
        balance_updated_at = excluded.balance_updated_at,
        updated_at = excluded.updated_at
    `);
    const updateMappedStmt = this.db.prepare(
      "UPDATE group_bcms_ctvs SET bcms_name = ? WHERE bcms_user_id = ?"
    );
    const updateLegacyGroupStmt = this.db.prepare(
      "UPDATE groups SET bcms_ctv_name = ? WHERE bcms_ctv_id = ?"
    );

    let count = 0;
    this.db.exec("BEGIN");
    try {
      for (const item of items) {
        const uid = String(item.bcmsUserId || "").trim();
        const name = String(item.bcmsName || "").trim();
        const bal = Math.round(Number(item.currentBalance));
        if (!uid || !name || !Number.isFinite(bal)) continue;
        const creditLimit =
          item.creditLimit !== undefined && item.creditLimit !== null && Number.isFinite(Number(item.creditLimit))
            ? Math.round(Number(item.creditLimit))
            : null;
        const availCredit =
          item.availableCredit !== undefined &&
          item.availableCredit !== null &&
          Number.isFinite(Number(item.availableCredit))
            ? Math.round(Number(item.availableCredit))
            : null;
        stmt.run(uid, name, bal, creditLimit, availCredit, now, now);
        updateMappedStmt.run(name, uid);
        updateLegacyGroupStmt.run(name, uid);
        count++;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    this.balanceSnapshotRequestId = null;
    this.lastBalanceSnapshotCount = count;
    this.lastBalanceSnapshotAt = now;

    if (this.balanceSnapshotWaiters.size > 0) {
      const waiters = Array.from(this.balanceSnapshotWaiters);
      this.balanceSnapshotWaiters.clear();
      for (const wake of waiters) wake();
    }

    this.ledger.addLog(
      "info",
      "bcms.balances_synced",
      `Đã cập nhật số dư KC thực tế cho ${count} tài khoản CTV từ bcms.live.`
    );
    return { updated: count, capturedAt: now };
  }

  /**
   * Builds the live KC balance report grouped by each linked Zalo group, breaking down
   * every linked BCMS CTV account (e.g. CTV LÉP 478 -> Khoai2525 + Ctv Lép 68) at snapshot time!
   */
  public buildLiveKcBalanceReport(options?: {
    groupQuery?: string | null;
    groupId?: string | null;
  }): BcmsLiveBalanceReport {
    const ctvById = new Map(this.listCtvs().map((c) => [c.bcmsUserId, c]));
    const allGroups = this.ledger.listGroups();

    let linkedGroups = allGroups.filter((g) => g.bcmsCtvs.length > 0);
    if (options?.groupId) {
      linkedGroups = linkedGroups.filter((g) => g.id === options.groupId);
    } else if (options?.groupQuery && options.groupQuery.trim()) {
      const qNorm = normalizeVietnamese(options.groupQuery);
      linkedGroups = linkedGroups.filter(
        (g) =>
          normalizeVietnamese(g.name).includes(qNorm) ||
          g.bcmsCtvs.some((c) => normalizeVietnamese(c.bcmsName).includes(qNorm))
      );
    }

    let latestTimestamp: string | null = this.lastBalanceSnapshotAt;
    const rows: BcmsGroupBalanceReportRow[] = [];
    let grandTotalKc = 0;
    let totalCtvs = 0;
    let totalDebtVnd = 0;
    let totalCreditVnd = 0;

    for (const g of linkedGroups) {
      const ctvItems: BcmsCtvBalanceItem[] = g.bcmsCtvs.map((mapped) => {
        const dir = ctvById.get(mapped.bcmsUserId);
        const bal = dir?.currentBalance ?? null;
        if (dir?.balanceUpdatedAt && (!latestTimestamp || dir.balanceUpdatedAt > latestTimestamp)) {
          latestTimestamp = dir.balanceUpdatedAt;
        }
        return {
          bcmsUserId: mapped.bcmsUserId,
          bcmsName: dir?.bcmsName || mapped.bcmsName,
          currentBalance: bal,
          creditLimit: dir?.creditLimit ?? null,
          availableCredit: dir?.availableCredit ?? null,
          balanceUpdatedAt: dir?.balanceUpdatedAt ?? null,
        };
      });

      const groupTotalKc = ctvItems.reduce((sum, item) => sum + (item.currentBalance ?? 0), 0);
      grandTotalKc += groupTotalKc;
      totalCtvs += ctvItems.length;
      if (g.currentBalance < 0) totalDebtVnd += g.currentBalance;
      else if (g.currentBalance > 0) totalCreditVnd += g.currentBalance;

      rows.push({
        groupId: g.id,
        zaloGroupId: g.zaloGroupId,
        groupName: g.name,
        zaloBalanceVnd: g.currentBalance,
        totalKcBalance: groupTotalKc,
        ctvs: ctvItems,
      });
    }

    // Sort groups by highest total KC first, then alphabetically
    rows.sort((a, b) => {
      if (b.totalKcBalance !== a.totalKcBalance) return b.totalKcBalance - a.totalKcBalance;
      return a.groupName.localeCompare(b.groupName, "vi");
    });

    const timeLabel = latestTimestamp
      ? new Date(latestTimestamp).toLocaleString("vi-VN", {
          hour: "2-digit",
          minute: "2-digit",
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
        })
      : new Date().toLocaleString("vi-VN", {
          hour: "2-digit",
          minute: "2-digit",
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
        });

    const zaloMessages: string[] = [];
    if (rows.length === 0) {
      const msg = options?.groupQuery?.trim()
        ? `📭 Không tìm thấy nhóm Zalo đã liên kết BCMS nào khớp "${options.groupQuery.trim()}".`
        : "📭 Chưa có nhóm Zalo nào liên kết tài khoản CTV BCMS để báo cáo số dư KC.";
      zaloMessages.push(msg);
    } else {
      const header = `📊 BÁO CÁO SỐ DƯ KC HIỆN TẠI (${timeLabel})\n━━━━━━━━━━━━━━━━━━━━`;
      const footerLines = [
        "━━━━━━━━━━━━━━━━━━━━",
        `💎 TỔNG SỐ DƯ KC: ${formatNumber(grandTotalKc)} KC (${rows.length} nhóm / ${totalCtvs} nick BCMS)`,
      ];
      if (totalDebtVnd < 0 || totalCreditVnd > 0) {
        footerLines.push(
          `📉 Tổng nợ: ${formatNumber(totalDebtVnd)} đ | 📈 Tổng dư: +${formatNumber(totalCreditVnd)} đ`
        );
      }
      const footer = footerLines.join("\n");

      const blocks = rows.map((r, idx) => {
        const vndTag =
          r.zaloBalanceVnd < 0
            ? `Nợ ${formatNumber(r.zaloBalanceVnd)} đ`
            : r.zaloBalanceVnd > 0
              ? `Dư +${formatNumber(r.zaloBalanceVnd)} đ`
              : "0 đ";
        const lines = [
          `${idx + 1}. ${r.groupName} — Tổng: ${formatNumber(r.totalKcBalance)} KC | ${vndTag}`,
          ...r.ctvs.map((c) =>
            c.currentBalance !== null
              ? `   • ${c.bcmsName}: ${formatNumber(c.currentBalance)} KC`
              : `   • ${c.bcmsName}: (chưa đọc được số dư)`
          ),
        ];
        return lines.join("\n");
      });

      // Split cleanly into Zalo-safe chunks (<= 2,400 chars per message) so zero CTVs are ever truncated!
      const MAX_CHUNK = 2400;
      let current = header;
      for (const block of blocks) {
        if (current.length + block.length + 2 > MAX_CHUNK && current !== header) {
          zaloMessages.push(current);
          current = block;
        } else {
          current += (current === header ? "\n" : "\n\n") + block;
        }
      }
      if (current.length + footer.length + 1 > MAX_CHUNK) {
        zaloMessages.push(current);
        zaloMessages.push(footer);
      } else {
        zaloMessages.push(`${current}\n${footer}`);
      }
    }

    return {
      capturedAt: latestTimestamp,
      totalGroups: rows.length,
      totalCtvs,
      grandTotalKc,
      totalDebtVnd,
      totalCreditVnd,
      rows,
      zaloMessages,
    };
  }

  /**
   * Builds the full global debt report across ALL real Zalo "CTV..." and "🫘..." groups,
   * ordered strictly from MOST DEBT -> LEAST DEBT -> LEAST CREDIT -> MOST CREDIT,
   * embedding live per-CTV BCMS KC balances underneath every linked CTV group!
   */
  public buildGlobalDebtAndKcReport(options?: {
    includeZero?: boolean;
    bcmsFresh?: boolean;
    includeNonNumericGroupIds?: boolean;
  }): GlobalDebtReport {
    const includeZero = Boolean(options?.includeZero);
    const bcmsFresh = options?.bcmsFresh ?? true;
    const includeNonNumeric = Boolean(options?.includeNonNumericGroupIds);

    const ctvById = new Map(this.listCtvs().map((c) => [c.bcmsUserId, c]));
    const allGroups = this.ledger.listGroups();

    let latestTimestamp: string | null = this.lastBalanceSnapshotAt;
    const allCtvRows: GlobalDebtReportRow[] = [];
    const allBeanRows: GlobalDebtReportRow[] = [];
    const allThuRows: GlobalDebtReportRow[] = [];
    const allTikRows: GlobalDebtReportRow[] = [];

    for (const g of allGroups) {
      // Automatically exclude synthetic demo/local seed groups (e.g. demo-ctv-001) on production
      if (!includeNonNumeric && !/^\d+$/.test(String(g.zaloGroupId || "").trim())) {
        continue;
      }
      const trimmedName = g.name.trim();
      const isBean = trimmedName.startsWith("🫘");
      const isCtv = !isBean && /^ctv(?=$|[\s\-_.:/|(])/i.test(trimmedName);
      const isThu =
        !isBean &&
        !isCtv &&
        (g.isActive || g.currentBalance !== 0) &&
        (isThuGroupName(trimmedName) || g.thuRate > 0);
      const isTik =
        !isBean &&
        !isCtv &&
        !isThu &&
        (g.isActive || g.currentBalance !== 0) &&
        (isTikImportGroupName(trimmedName) || g.tikRate > 0);
      if (!isBean && !isCtv && !isThu && !isTik) continue;

      const ctvItems: BcmsCtvBalanceItem[] = (g.bcmsCtvs ?? []).map((mapped) => {
        const dir = ctvById.get(mapped.bcmsUserId);
        const bal = dir?.currentBalance ?? null;
        if (dir?.balanceUpdatedAt && (!latestTimestamp || dir.balanceUpdatedAt > latestTimestamp)) {
          latestTimestamp = dir.balanceUpdatedAt;
        }
        return {
          bcmsUserId: mapped.bcmsUserId,
          bcmsName: dir?.bcmsName || mapped.bcmsName,
          currentBalance: bal,
          creditLimit: dir?.creditLimit ?? null,
          availableCredit: dir?.availableCredit ?? null,
          balanceUpdatedAt: dir?.balanceUpdatedAt ?? null,
        };
      });
      ctvItems.sort((a, b) => {
        const diff = (b.currentBalance ?? -1) - (a.currentBalance ?? -1);
        if (diff !== 0) return diff;
        return a.bcmsName.localeCompare(b.bcmsName, "vi");
      });
      const totalKcBalance = ctvItems.reduce((sum, item) => sum + (item.currentBalance ?? 0), 0);

      const row: GlobalDebtReportRow = {
        groupId: g.id,
        zaloGroupId: g.zaloGroupId,
        groupName: g.name,
        category: isBean ? "bean" : isThu ? "thu" : isTik ? "tik" : "ctv",
        balanceVnd: g.currentBalance,
        totalKcBalance,
        ctvs: ctvItems,
      };
      if (isBean) allBeanRows.push(row);
      else if (isThu) allThuRows.push(row);
      else if (isTik) allTikRows.push(row);
      else allCtvRows.push(row);
    }

    // Strict ordering: MOST DEBT (most negative) -> LEAST DEBT -> 0 -> LEAST CREDIT -> MOST CREDIT
    const sortDebtToCredit = (a: GlobalDebtReportRow, b: GlobalDebtReportRow) => {
      if (a.balanceVnd !== b.balanceVnd) return a.balanceVnd - b.balanceVnd;
      return a.groupName.localeCompare(b.groupName, "vi");
    };
    allCtvRows.sort(sortDebtToCredit);
    allBeanRows.sort(sortDebtToCredit);
    allThuRows.sort(sortDebtToCredit);
    allTikRows.sort(sortDebtToCredit);

    const shouldKeep = (r: GlobalDebtReportRow) =>
      includeZero || r.balanceVnd !== 0 || (r.ctvs.length > 0 && r.totalKcBalance !== 0);

    const ctvRows = allCtvRows.filter(shouldKeep);
    const beanRows = allBeanRows.filter(shouldKeep);
    const thuRows = allThuRows.filter(shouldKeep);
    const tikRows = allTikRows.filter(shouldKeep);
    const hiddenZeroCtvCount = allCtvRows.length - ctvRows.length;
    const hiddenZeroBeanCount = allBeanRows.length - beanRows.length;

    const allIncluded = [...ctvRows, ...beanRows, ...thuRows, ...tikRows];
    let totalDebtVnd = 0;
    let totalCreditVnd = 0;
    let grandTotalKc = 0;
    let linkedBcmsGroupsCount = 0;

    for (const r of allIncluded) {
      if (r.balanceVnd < 0) totalDebtVnd += r.balanceVnd;
      else if (r.balanceVnd > 0) totalCreditVnd += r.balanceVnd;
      if (r.ctvs.length > 0) {
        linkedBcmsGroupsCount++;
        grandTotalKc += r.totalKcBalance;
      }
    }
    const netBalanceVnd = totalDebtVnd + totalCreditVnd;
    const generatedAt = new Date().toISOString();

    const timeLabel = new Date(generatedAt).toLocaleString("vi-VN", {
      hour: "2-digit",
      minute: "2-digit",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });

    const formatRowBlock = (r: GlobalDebtReportRow): string => {
      const moneyStr =
        r.balanceVnd < 0
          ? `Nợ -${formatNumber(Math.abs(r.balanceVnd))} đ`
          : r.balanceVnd > 0
            ? `Dư ${formatNumber(r.balanceVnd)} đ`
            : "0 đ";
      const lines = [`• ${r.groupName} — ${moneyStr}`];
      if (r.ctvs.length > 0) {
        for (const c of r.ctvs) {
          lines.push(
            c.currentBalance !== null
              ? `  ↳ 💎 ${c.bcmsName}: ${formatNumber(c.currentBalance)} KC`
              : `  ↳ 💎 ${c.bcmsName}: (chưa đọc được KC)`
          );
        }
        if (r.ctvs.length >= 2) {
          lines.push(`  ↳ Tổng KC nhóm: ${formatNumber(r.totalKcBalance)} KC`);
        }
      }
      return lines.join("\n");
    };

    const headerLines = [
      `📊 BÁO CÁO CÔNG NỢ & KC BCMS`,
      `🕒 ${timeLabel}${bcmsFresh ? " (KC lấy trực tiếp từ BCMS)" : ""}`,
    ];
    if (!bcmsFresh) {
      headerLines.push(
        "⚠️ Chưa kéo được số KC mới nhất từ bcms.live (kiểm tra tab bcms.live & Extension v2.8.0)."
      );
    }
    const header = headerLines.join("\n");

    const sections: Array<{ title: string; blocks: string[] }> = [];
    if (ctvRows.length > 0) {
      sections.push({
        title: `━━ CTV (${ctvRows.length} nhóm) ━━`,
        blocks: ctvRows.map(formatRowBlock),
      });
    }
    if (beanRows.length > 0) {
      sections.push({
        title: `━━ Nhóm đậu 🫘 (${beanRows.length} nhóm) ━━`,
        blocks: beanRows.map(formatRowBlock),
      });
    }
    if (thuRows.length > 0) {
      sections.push({
        title: `━━ Nhóm Thụ (${thuRows.length} nhóm) ━━`,
        blocks: thuRows.map(formatRowBlock),
      });
    }
    if (tikRows.length > 0) {
      sections.push({
        title: `━━ Nhóm Nạp Tik (${tikRows.length} nhóm) ━━`,
        blocks: tikRows.map(formatRowBlock),
      });
    }

    const netSign = netBalanceVnd > 0 ? "+" : netBalanceVnd < 0 ? "-" : "";
    const footerLines = [
      `━━ TỔNG HỢP ━━`,
      `🔴 Tổng nợ: ${totalDebtVnd < 0 ? `-${formatNumber(Math.abs(totalDebtVnd))}` : "0"} đ`,
      `🟢 Tổng dư: ${formatNumber(totalCreditVnd)} đ`,
      `⚖️ Chênh lệch: ${netSign}${formatNumber(Math.abs(netBalanceVnd))} đ`,
    ];
    if (linkedBcmsGroupsCount > 0) {
      footerLines.push(
        `💎 Tổng KC (${linkedBcmsGroupsCount} nhóm đã liên kết): ${formatNumber(grandTotalKc)} KC`
      );
    }
    if (!includeZero && (hiddenZeroCtvCount > 0 || hiddenZeroBeanCount > 0)) {
      footerLines.push(
        `ℹ️ Đã ẩn ${hiddenZeroCtvCount} nhóm CTV & ${hiddenZeroBeanCount} nhóm 🫘 đang 0 đ (gõ "báo cáo nợ tất cả" để xem hết).`
      );
    }
    const footer = footerLines.join("\n");

    // Clean Zalo chunking (<= 2,200 chars per message, never splitting inside a single group block!)
    const MAX_CHUNK = 2200;
    const zaloMessages: string[] = [];
    let current = header;

    const pushChunk = (piece: string, separator = "\n") => {
      if (current.length + separator.length + piece.length > MAX_CHUNK && current !== header) {
        zaloMessages.push(current);
        current = piece;
      } else {
        current = current ? `${current}${separator}${piece}` : piece;
      }
    };

    if (sections.length === 0) {
      pushChunk("📭 Hiện chưa có nhóm CTV hoặc 🫘 nào phát sinh công nợ.", "\n\n");
    } else {
      for (const sec of sections) {
        pushChunk(sec.title, "\n\n");
        for (const blk of sec.blocks) {
          pushChunk(blk, "\n");
        }
      }
    }

    if (current.length + footer.length + 2 > MAX_CHUNK) {
      zaloMessages.push(current);
      zaloMessages.push(footer);
    } else {
      zaloMessages.push(`${current}\n\n${footer}`);
    }

    return {
      generatedAt,
      bcmsFresh,
      bcmsCapturedAt: latestTimestamp,
      includeZero,
      ctvRows,
      beanRows,
      thuRows,
      tikRows,
      hiddenZeroCtvCount,
      hiddenZeroBeanCount,
      totalDebtVnd,
      totalCreditVnd,
      netBalanceVnd,
      grandTotalKc,
      linkedBcmsGroupsCount,
      zaloMessages,
    };
  }

  public upsertCtvList(items: Array<{ bcmsUserId: string; bcmsName: string }>): number {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO bcms_ctvs (bcms_user_id, bcms_name, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(bcms_user_id) DO UPDATE SET
        bcms_name = excluded.bcms_name,
        updated_at = excluded.updated_at
    `);

    const updateMappedStmt = this.db.prepare(
      "UPDATE group_bcms_ctvs SET bcms_name = ? WHERE bcms_user_id = ?"
    );
    const updateLegacyGroupStmt = this.db.prepare(
      "UPDATE groups SET bcms_ctv_name = ? WHERE bcms_ctv_id = ?"
    );

    let count = 0;
    this.db.exec("BEGIN");
    try {
      for (const item of items) {
        const uid = item.bcmsUserId.trim();
        const name = item.bcmsName.trim();
        if (!uid || !name) continue;
        stmt.run(uid, name, now);
        updateMappedStmt.run(name, uid);
        updateLegacyGroupStmt.run(name, uid);
        count++;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    this.ledger.addLog("info", "bcms.ctvs_synced", `Đã đồng bộ ${count} tài khoản CTV từ bcms.live.`);
    return count;
  }

  // ==================== TASK QUEUE (ZALO -> BCMS.LIVE) ====================

  public expireStaleTasks(): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE bcms_tasks
         SET status = 'expired', error_message = 'Hết hạn sau 5 phút chưa xác nhận trên bcms.live'
         WHERE status IN ('pending', 'filled') AND expires_at < ?`
      )
      .run(now);
  }

  private mapTaskRow(
    row: Record<string, unknown>,
    groupMap: Map<string, Group>
  ): BcmsTask {
    const gId = String(row.group_id);
    const group = groupMap.get(gId);
    return {
      id: String(row.id),
      shortCode: String(row.short_code),
      groupId: gId,
      groupName: group?.name,
      zaloGroupId: group?.zaloGroupId,
      bcmsCtvId: String(row.bcms_ctv_id),
      bcmsCtvName: String(row.bcms_ctv_name),
      bcmsMappedCtvNames: (group?.bcmsCtvs ?? []).map((c) => c.bcmsName),
      action: String(row.action) === "sub_kc" ? "sub_kc" : "add_kc",
      executionMode:
        String(row.execution_mode) === "create_transfer" ? "create_transfer" : "approve_pending",
      kcAmount: Number(row.kc_amount),
      rateUsed: Number(row.rate_used),
      note: row.note ? String(row.note) : null,
      requestedByZaloId: String(row.requested_by_zalo_id),
      requestedByName: String(row.requested_by_name),
      alreadyRecordedInLedger: Number(row.already_recorded_in_ledger) === 1,
      status: String(row.status) as BcmsTaskStatus,
      claimedBcmsTxId: row.claimed_bcms_tx_id ? String(row.claimed_bcms_tx_id) : null,
      bcmsTxId: row.bcms_tx_id ? String(row.bcms_tx_id) : null,
      errorMessage: row.error_message ? String(row.error_message) : null,
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
      completedAt: row.completed_at ? String(row.completed_at) : null,
    };
  }

  public listTasks(options?: {
    status?: BcmsTaskStatus[];
    limit?: number;
    orderAsc?: boolean;
  }): BcmsTask[] {
    this.expireStaleTasks();
    const limit = Math.min(200, Math.max(1, options?.limit ?? 50));
    const groups = new Map(this.ledger.listGroups().map((g) => [g.id, g]));
    const orderDir = options?.orderAsc ? "ASC" : "DESC";

    let rows: Record<string, unknown>[];
    if (options?.status && options.status.length > 0) {
      const placeholders = options.status.map(() => "?").join(",");
      rows = this.db
        .prepare(
          `SELECT * FROM bcms_tasks WHERE status IN (${placeholders}) ORDER BY created_at ${orderDir} LIMIT ?`
        )
        .all(...options.status, limit) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare(`SELECT * FROM bcms_tasks ORDER BY created_at ${orderDir} LIMIT ?`)
        .all(limit) as Record<string, unknown>[];
    }
    return rows.map((r) => this.mapTaskRow(r, groups));
  }

  public getTaskById(taskId: string): BcmsTask | null {
    this.expireStaleTasks();
    const row = this.db
      .prepare("SELECT * FROM bcms_tasks WHERE id = ?")
      .get(taskId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const group = this.ledger.getGroupById(String(row.group_id));
    const map = new Map<string, Group>();
    if (group) map.set(group.id, group);
    return this.mapTaskRow(row, map);
  }

  public getHourlyKcVolume(): number {
    const oneHourAgo = new Date(Date.now() - 60 * 60_000).toISOString();
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(kc_amount), 0) AS total
         FROM bcms_tasks
         WHERE created_at >= ? AND status IN ('pending', 'filled', 'completed')`
      )
      .get(oneHourAgo) as { total: number };
    return Math.round(Number(row?.total ?? 0));
  }

  /**
   * Enqueues a verified BCMS task with strict Owner-only RBAC, Whitelist CTV check, and Safety Caps.
   */
  public enqueueTask(params: {
    group: Group;
    action: BcmsTaskAction;
    executionMode?: BcmsTaskExecutionMode;
    kcAmount: number;
    rateUsed: number;
    note?: string | null;
    requestedByZaloId: string;
    requestedByName: string;
    alreadyRecordedInLedger: boolean;
    targetBcmsRequestId?: string | null;
    targetBcmsCtvId?: string | null;
    targetBcmsCtvName?: string | null;
  }): BcmsTask {
    this.expireStaleTasks();

    // Security Gate 1: Owner-only strictly enforced inside service layer too!
    if (!this.ledger.isOwner(params.requestedByZaloId)) {
      throw new Error("Chỉ Chủ chốt (Nguyễn Duy Tùng, Lê Diễm Nhi) mới được đẩy lệnh sang bcms.live.");
    }

    const executionMode: BcmsTaskExecutionMode =
      params.executionMode ??
      (params.action === "add_kc" &&
      (params.group.bcmsSyncMode === "approve_pending" ||
        params.group.bcmsSyncMode === "two_way_realtime")
        ? "approve_pending"
        : "create_transfer");

    // Security Gate 2: Creating a brand-new transfer/revoke requires a mapped CTV ID + Name.
    // Approving a pending request matches strictly within mapped CTVs of this group.
    const resolvedTargetId = params.targetBcmsCtvId?.trim() || params.group.bcmsCtvId || "";
    const resolvedTargetName = params.targetBcmsCtvName?.trim() || params.group.bcmsCtvName || "";
    if (executionMode === "create_transfer" && (!resolvedTargetId || !resolvedTargetName)) {
      throw new Error(
        `Nhóm "${params.group.name}" chưa gắn tài khoản CTV trên bcms.live. Hãy cấu hình ở tab Kết nối bcms.live.`
      );
    }

    // Security Gate 3: Safety Caps (per-task & rolling 1-hour limit)
    const maxPerTask = this.config.getBcmsMaxKcPerTask();
    if (params.kcAmount > maxPerTask) {
      throw new Error(
        `Vượt hạn mức an toàn 1 lệnh (${formatNumber(params.kcAmount)} KC > ${formatNumber(maxPerTask)} KC). Hãy thao tác trực tiếp trên bcms.live hoặc tăng hạn mức trong Dashboard.`
      );
    }

    const hourlyUsed = this.getHourlyKcVolume();
    const maxPerHour = this.config.getBcmsMaxKcPerHour();
    if (hourlyUsed + params.kcAmount > maxPerHour) {
      throw new Error(
        `Vượt hạn mức an toàn 1 giờ (${formatNumber(hourlyUsed + params.kcAmount)} KC > ${formatNumber(maxPerHour)} KC).`
      );
    }

    const targetCtvId = params.targetBcmsCtvId?.trim() || params.group.bcmsCtvId || "*";
    const targetCtvName =
      params.targetBcmsCtvName?.trim() || params.group.bcmsCtvName || "(Khớp theo số KC)";
    const targetReqId = params.targetBcmsRequestId?.trim() || null;
    const roundedKc = Math.round(params.kcAmount);
    const cleanNote = params.note?.trim() || null;

    // Security Gate 4: Anti-Double-Submit & Anti-Lag Duplicate Protection!
    // 4a. HARD BLOCK if an identical task is ALREADY in-flight (pending / filled) — prevents double-click/lag double-submit!
    if (targetReqId) {
      const existingReqTask = this.db
        .prepare(
          `SELECT short_code FROM bcms_tasks
           WHERE claimed_bcms_tx_id = ? AND status IN ('pending', 'filled')
           LIMIT 1`
        )
        .get(targetReqId) as { short_code: string } | undefined;
      if (existingReqTask) {
        throw new Error(
          `CHẶN TRÙNG LỆNH: Đơn BCMS #${targetReqId} đang được xử lý ở lệnh #${existingReqTask.short_code} — KHÔNG duyệt lần 2!`
        );
      }
    }

    const activeDup = this.db
      .prepare(
        `SELECT short_code FROM bcms_tasks
         WHERE group_id = ? AND action = ? AND execution_mode = ?
           AND bcms_ctv_id = ? AND kc_amount = ?
           AND status IN ('pending', 'filled')
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(params.group.id, params.action, executionMode, targetCtvId, roundedKc) as
      | { short_code: string }
      | undefined;
    if (activeDup) {
      throw new Error(
        `CHẶN TRÙNG LỆNH (đang xử lý #${activeDup.short_code}): Hệ thống đang thực hiện lệnh ${formatNumber(roundedKc)} KC cho "${targetCtvName}" — KHÔNG gửi lần 2 để chống lag duyệt/chuyển đúp!`
      );
    }

    // 4b. 20-SECOND ANTI-LAG COOLDOWN after a BCMS-confirmed transfer/approval with identical (group, CTV, KC, note):
    //     Protects against Zalo lag causing ADM (or both Tùng & Nhi) to send the same command twice!
    const cooldownMs = 20_000;
    const cooldownSinceIso = new Date(Date.now() - cooldownMs).toISOString();
    const recentDup = this.db
      .prepare(
        `SELECT short_code, completed_at FROM bcms_tasks
         WHERE group_id = ? AND action = ? AND execution_mode = ?
           AND bcms_ctv_id = ? AND kc_amount = ?
           AND COALESCE(note, '') = COALESCE(?, '')
           AND status = 'completed'
           AND (execution_mode = 'create_transfer' OR bcms_tx_id IS NOT NULL)
           AND completed_at >= ?
         ORDER BY completed_at DESC LIMIT 1`
      )
      .get(
        params.group.id,
        params.action,
        executionMode,
        targetCtvId,
        roundedKc,
        cleanNote,
        cooldownSinceIso
      ) as { short_code: string; completed_at: string } | undefined;
    if (recentDup) {
      const elapsedSec = Math.max(
        0,
        Math.floor((Date.now() - new Date(recentDup.completed_at).getTime()) / 1000)
      );
      const remainSec = Math.max(1, 20 - elapsedSec);
      throw new Error(
        `CHẶN CHỐNG CHUYỂN/DUYỆT ĐÚP: Lệnh #${recentDup.short_code} (${formatNumber(roundedKc)} KC — ${targetCtvName}) vừa hoàn tất trên BCMS cách đây ${elapsedSec}s. Đợi ${remainSec}s nữa nếu anh thật sự muốn làm thêm đơn giống hệt!`
      );
    }

    const id = crypto.randomUUID();
    const code = taskCode();
    const now = new Date();
    const nowIso = now.toISOString();
    // 10-minute lifetime so even a large burst of 20+ queued transfers never expires waiting tasks
    const expiresAt = new Date(now.getTime() + 10 * 60_000).toISOString();

    this.db
      .prepare(
        `INSERT INTO bcms_tasks (
          id, short_code, group_id, bcms_ctv_id, bcms_ctv_name, action, execution_mode,
          kc_amount, rate_used, note, requested_by_zalo_id, requested_by_name,
          already_recorded_in_ledger, status, claimed_bcms_tx_id, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
      )
      .run(
        id,
        code,
        params.group.id,
        targetCtvId,
        targetCtvName,
        params.action,
        executionMode,
        roundedKc,
        params.rateUsed,
        cleanNote,
        params.requestedByZaloId,
        params.requestedByName,
        params.alreadyRecordedInLedger ? 1 : 0,
        targetReqId,
        nowIso,
        expiresAt
      );

    if (targetReqId) {
      this.db
        .prepare(
          "UPDATE bcms_pending_alerts SET status = 'approving', task_id = ?, updated_at = ? WHERE bcms_request_id = ?"
        )
        .run(id, nowIso, targetReqId);
    }

    const modeDesc =
      executionMode === "approve_pending"
        ? "Duyệt yêu cầu chờ duyệt"
        : params.action === "add_kc"
          ? "Chuyển KC"
          : "Thu hồi KC";

    this.ledger.addLog(
      "info",
      "bcms.task_queued",
      `Đẩy lệnh #${code} (${modeDesc} ${formatNumber(params.kcAmount)} KC — ${targetCtvName}) sang Chrome Extension.`,
      params.group.id
    );

    // Wake up any long-polling Chrome Extension connection immediately (~0ms push latency!)
    this.notifyTaskWaiters();

    return this.getTaskById(id)!;
  }

  public markTaskFilled(taskId: string): BcmsTask | null {
    const task = this.getTaskById(taskId);
    if (!task) return null;
    if (task.status !== "pending") return task;
    this.db
      .prepare("UPDATE bcms_tasks SET status = 'filled' WHERE id = ?")
      .run(taskId);
    return this.getTaskById(taskId);
  }

  public cancelTask(taskId: string, reason?: string): BcmsTask | null {
    const task = this.getTaskById(taskId);
    if (!task) return null;
    if (task.status === "completed") {
      throw new Error("Lệnh này đã hoàn tất trên bcms.live, không thể hủy hàng đợi.");
    }
    this.db
      .prepare("UPDATE bcms_tasks SET status = 'cancelled', error_message = ? WHERE id = ?")
      .run(reason || "Đã hủy thủ công", taskId);
    this.ledger.addLog("warn", "bcms.task_cancelled", `Đã hủy lệnh #${task.shortCode}: ${reason || "Thủ công"}`, task.groupId);
    return this.getTaskById(taskId);
  }

  public failTask(
    taskId: string,
    reason: string
  ): { task: BcmsTask; zaloReplyText: string } {
    const task = this.getTaskById(taskId);
    if (!task) {
      throw new Error("Không tìm thấy lệnh BCMS.");
    }
    if (task.status === "completed") {
      throw new Error("Lệnh đã hoàn tất, không thể đánh dấu thất bại.");
    }
    const cleanReason = reason.trim() || "Không khớp yêu cầu chờ duyệt trên bcms.live";
    this.db
      .prepare("UPDATE bcms_tasks SET status = 'failed', error_message = ? WHERE id = ?")
      .run(cleanReason, taskId);
    if (task.claimedBcmsTxId) {
      this.db
        .prepare(
          "UPDATE bcms_pending_alerts SET status = 'gone', updated_at = ? WHERE bcms_request_id = ? AND status = 'approving'"
        )
        .run(new Date().toISOString(), task.claimedBcmsTxId);
    }

    this.ledger.addLog(
      "warn",
      "bcms.task_failed",
      `Lệnh #${task.shortCode} (${formatNumber(task.kcAmount)} KC — ${task.bcmsCtvName}) không duyệt: ${cleanReason}`,
      task.groupId
    );

    const zaloReplyText = `⚠️ Chưa xử lý được đơn #${task.shortCode} (${formatNumber(task.kcAmount)} KC) trên BCMS:\n${cleanReason}`;
    return {
      task: this.getTaskById(taskId)!,
      zaloReplyText,
    };
  }

  public completeTask(
    taskId: string,
    params?: {
      bcmsTxId?: string | null;
      bcmsCtvNameActual?: string | null;
      bcmsApproved?: boolean;
      balanceBefore?: number | null;
      balanceAfter?: number | null;
    }
  ): { task: BcmsTask; entry: LedgerEntry | null; zaloReplyText: string | null } {
    const task = this.getTaskById(taskId);
    if (!task) {
      throw new Error("Không tìm thấy lệnh BCMS.");
    }
    if (task.status === "completed") {
      return { task, entry: null, zaloReplyText: null };
    }
    if (task.status === "cancelled" || task.status === "expired") {
      throw new Error(`Lệnh #${task.shortCode} đã ${task.status}, không thể hoàn tất.`);
    }

    const txId = params?.bcmsTxId?.trim() || null;
    const isBcmsConfirmed =
      typeof params?.bcmsApproved === "boolean" ? params.bcmsApproved : Boolean(txId);
    const actualCtvName = isBcmsConfirmed
      ? params?.bcmsCtvNameActual?.trim() || task.bcmsCtvName
      : "(Không có đơn trên BCMS)";

    if (isBcmsConfirmed && txId) {
      const existingTx = this.db
        .prepare("SELECT bcms_tx_id FROM bcms_synced_txs WHERE bcms_tx_id = ?")
        .get(txId);
      if (existingTx) {
        this.db
          .prepare("UPDATE bcms_tasks SET status = 'completed', bcms_tx_id = ?, completed_at = ? WHERE id = ?")
          .run(txId, new Date().toISOString(), task.id);
        return { task: this.getTaskById(task.id)!, entry: null, zaloReplyText: null };
      }
    }

    const now = new Date().toISOString();
    let createdEntry: LedgerEntry | null = null;
    let zaloReplyText: string | null = null;

    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          "UPDATE bcms_tasks SET status = 'completed', bcms_ctv_name = ?, bcms_tx_id = ?, completed_at = ? WHERE id = ?"
        )
        .run(actualCtvName, isBcmsConfirmed ? txId : null, now, task.id);

      const isZeroCostInternalTransfer =
        task.executionMode === "create_transfer" &&
        task.action === "add_kc" &&
        (!task.rateUsed || task.rateUsed <= 0);

      if (isZeroCostInternalTransfer) {
        // Internal transfer WITHOUT explicit rate ("@Bot chuyển <ctv> <kc>"): NEVER bills VND!
        zaloReplyText = formatInternalTransferReply(task.kcAmount, actualCtvName);
      } else if (!task.alreadyRecordedInLedger) {
        const totalVnd = Math.round(task.kcAmount * task.rateUsed);
        const isAdd = task.action === "add_kc";
        const isBilledInternalTransfer = task.executionMode === "create_transfer" && isAdd;
        const vndDelta = isAdd ? -totalVnd : totalVnd;
        const baseNote =
          task.note ||
          (isBilledInternalTransfer
            ? `Chuyển nội bộ ${formatNumber(task.kcAmount)} KC`
            : `${isAdd ? "ADD KC" : "TRỪ KC"} ${formatNumber(task.kcAmount)}`);
        const noteParts = isBcmsConfirmed
          ? [
              baseNote,
              txId ? `BCMS #${txId}` : `BCMS ${task.shortCode}`,
              actualCtvName && actualCtvName !== "(Khớp theo số KC)" ? actualCtvName : null,
            ].filter(Boolean)
          : [baseNote];

        createdEntry = this.ledger.addEntry({
          groupId: task.groupId,
          entryType: isAdd ? "add_kc" : "sub_kc",
          kcAmount: isAdd ? task.kcAmount : -task.kcAmount,
          rateUsed: task.rateUsed,
          vndDelta,
          note: noteParts.join(" | "),
          createdByZaloId: task.requestedByZaloId,
          createdByName: isBcmsConfirmed
            ? `${task.requestedByName} (BCMS)`
            : task.requestedByName,
        });

        const label = isAdd ? "ADD KC" : "TRỪ KC";
        const noteSuffix = task.note ? ` (${task.note})` : "";
        const hasRealCtvName =
          isBcmsConfirmed &&
          Boolean(actualCtvName) &&
          actualCtvName !== "(Khớp theo số KC)" &&
          actualCtvName !== "(Không có đơn trên BCMS)";
        const replyLines: string[] = [];
        if (isAdd && hasRealCtvName) {
          replyLines.push(
            isBilledInternalTransfer
              ? formatInternalTransferReply(task.kcAmount, actualCtvName)
              : formatBcmsAddHeader(task.kcAmount, actualCtvName)
          );
        }
        replyLines.push(
          `${label}: ${formatNumber(task.kcAmount)} | rate ${formatRate(task.rateUsed)} | ${formatSignedVnd(vndDelta)}${noteSuffix}`,
          formatBalanceLine(createdEntry.balanceAfter)
        );
        if (isBcmsConfirmed) {
          replyLines.push("✅ Đã xác nhận trên BCMS");
        }
        zaloReplyText = replyLines.join("\n");
      }

      if (isBcmsConfirmed && txId) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO bcms_synced_txs (bcms_tx_id, group_id, action, bcms_ctv_name, kc_amount, ledger_entry_id, task_id, synced_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            txId,
            task.groupId,
            task.action,
            actualCtvName,
            task.kcAmount,
            createdEntry?.id ?? null,
            task.id,
            now
          );
        this.db
          .prepare(
            "UPDATE bcms_pending_alerts SET status = 'approved', task_id = ?, updated_at = ? WHERE bcms_request_id = ?"
          )
          .run(task.id, now, txId);
      }

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    const balBefore =
      typeof params?.balanceBefore === "number" && Number.isFinite(params.balanceBefore)
        ? Math.round(params.balanceBefore)
        : null;
    const balAfter =
      typeof params?.balanceAfter === "number" && Number.isFinite(params.balanceAfter)
        ? Math.round(params.balanceAfter)
        : null;
    const balSuffix =
      balBefore !== null && balAfter !== null
        ? ` | 💎 Ví BCMS: ${formatNumber(balBefore)} ➔ ${formatNumber(balAfter)} (${balAfter - balBefore >= 0 ? "+" : ""}${formatNumber(balAfter - balBefore)} KC)`
        : "";

    this.ledger.addLog(
      "info",
      "bcms.task_completed",
      isBcmsConfirmed
        ? `Hoàn tất lệnh #${task.shortCode} (${actualCtvName}) — Đã xác nhận trên BCMS${txId ? ` (TX #${txId})` : ""}${balSuffix}`
        : `Hoàn tất lệnh #${task.shortCode} (${formatNumber(task.kcAmount)} KC) — Không có đơn trên BCMS, đã tính sổ Zalo`,
      task.groupId
    );

    return {
      task: this.getTaskById(task.id)!,
      entry: createdEntry,
      zaloReplyText,
    };
  }

  public claimTaskTxId(taskId: string, bcmsTxId: string): BcmsTask | null {
    const cleanTxId = bcmsTxId.trim();
    if (!cleanTxId) return this.getTaskById(taskId);
    this.db
      .prepare(
        "UPDATE bcms_tasks SET claimed_bcms_tx_id = ? WHERE id = ? AND status IN ('pending', 'filled')"
      )
      .run(cleanTxId, taskId);
    return this.getTaskById(taskId);
  }

  // ==================== 2-WAY REALTIME SYNC (BCMS /fund/history -> ZALO) ====================

  private matchesMappedCtvName(mappedName: string, eventName: string): boolean {
    const a = normalizeVietnamese(mappedName);
    const b = normalizeVietnamese(eventName);
    if (!a || !b) return false;
    if (a === b) return true;
    // Fallback for legacy synced names that accidentally glued 1-2 avatar initials in front (e.g. "CLCTV Lan Anh")
    const strippedA = normalizeVietnamese(mappedName.replace(/^[A-Za-z0-9]{1,2}(?=[A-ZĐ])/, ""));
    return Boolean(strippedA) && strippedA === b;
  }

  /**
   * Processes a realtime approved transaction from /fund/history (e.g. approved on phone).
   * - Enforces UNIQUE bcms_tx_id deduplication.
   * - Links cleanly to any open/claimed Zalo task (zero double billing, preserves per-order custom rate).
   * - Syncs standalone BCMS approvals ONLY for active groups configured as "two_way_realtime"
   *   and mapped (1-to-many) to that BCMS CTV account!
   */
  public ingestHistoryEvent(event: {
    bcmsTxId: string;
    bcmsCtvId?: string | null;
    bcmsCtvName: string;
    action: BcmsTaskAction;
    kcAmount: number;
    actorName?: string | null;
    isInternalTransfer?: boolean;
  }): {
    status: "duplicate" | "unmapped" | "no_rate" | "synced" | "linked_task";
    group?: Group;
    entry?: LedgerEntry | null;
    zaloReplyText?: string | null;
  } {
    const txId = event.bcmsTxId.trim();
    if (!txId || event.kcAmount <= 0) {
      return { status: "unmapped" };
    }

    // 1. Strict deduplication by UNIQUE bcms_tx_id
    const already = this.db
      .prepare("SELECT bcms_tx_id FROM bcms_synced_txs WHERE bcms_tx_id = ?")
      .get(txId);
    if (already) {
      return { status: "duplicate" };
    }

    // 2. Race-free linking: check if an open Zalo task ALREADY claimed this exact bcmsTxId!
    this.expireStaleTasks();
    const openTasks = this.listTasks({ status: ["pending", "filled"], limit: 30 });
    const claimedTask = openTasks.find((t) => t.claimedBcmsTxId === txId);
    if (claimedTask) {
      const completed = this.completeTask(claimedTask.id, {
        bcmsTxId: txId,
        bcmsCtvNameActual: event.bcmsCtvName,
        bcmsApproved: true,
      });
      const group = this.ledger.getGroupById(claimedTask.groupId) ?? undefined;
      return {
        status: "linked_task",
        group,
        entry: completed.entry,
        zaloReplyText: completed.zaloReplyText,
      };
    }

    // 3. Match active Zalo group configured for 2-way realtime sync across ALL its 1-to-many BCMS CTVs
    const twoWayGroups = this.ledger
      .listGroups()
      .filter((g) => g.isActive && g.bcmsSyncMode === "two_way_realtime" && g.bcmsCtvs.length > 0);

    let matchedGroup: Group | undefined;
    if (event.bcmsCtvId?.trim()) {
      const targetId = event.bcmsCtvId.trim();
      matchedGroup = twoWayGroups.find((g) =>
        g.bcmsCtvs.some((c) => c.bcmsUserId === targetId)
      );
    }
    if (!matchedGroup && event.bcmsCtvName.trim()) {
      matchedGroup = twoWayGroups.find((g) =>
        g.bcmsCtvs.some((c) => this.matchesMappedCtvName(c.bcmsName, event.bcmsCtvName))
      );
    }

    if (!matchedGroup) {
      if (!this.loggedUnmappedTxIds.has(txId)) {
        this.loggedUnmappedTxIds.add(txId);
        if (this.loggedUnmappedTxIds.size > 500) this.loggedUnmappedTxIds.clear();
        this.ledger.addLog(
          "info",
          "bcms.event_unmapped",
          `Nhận GD BCMS #${txId} (${event.bcmsCtvName} — ${formatNumber(event.kcAmount)} KC) nhưng nick này chưa gắn vào nhóm Zalo nào đang bật 2 chiều.`
        );
      }
      return { status: "unmapped" };
    }

    // 4. Secondary task-link check by (groupId, action, kcAmount) in case task wasn't claimed yet
    const matchingTask = openTasks.find(
      (t) =>
        t.groupId === matchedGroup!.id &&
        t.action === event.action &&
        t.kcAmount === Math.round(event.kcAmount)
    );
    if (matchingTask) {
      const completed = this.completeTask(matchingTask.id, {
        bcmsTxId: txId,
        bcmsCtvNameActual: event.bcmsCtvName,
        bcmsApproved: true,
      });
      return {
        status: "linked_task",
        group: matchedGroup,
        entry: completed.entry,
        zaloReplyText: completed.zaloReplyText,
      };
    }

    // 4b. Anti-double-billing & history cross-check for freshly completed internal transfers ("@Bot chuyển ...")
    //     whose 7-digit bcms_tx_id wasn't known when the modal closed 1-10s earlier!
    //     Strictly matches CTV name too so 2 different CTVs in the same group never collide!
    const ninetySecondsAgo = new Date(Date.now() - 90_000).toISOString();
    const recentCompletedCandidates = this.db
      .prepare(
        `SELECT id, short_code, bcms_ctv_name FROM bcms_tasks
         WHERE group_id = ? AND action = ? AND execution_mode = 'create_transfer'
           AND kc_amount = ? AND status = 'completed' AND bcms_tx_id IS NULL
           AND completed_at >= ?
         ORDER BY completed_at DESC LIMIT 5`
      )
      .all(matchedGroup.id, event.action, Math.round(event.kcAmount), ninetySecondsAgo) as Array<{
      id: string;
      short_code: string;
      bcms_ctv_name: string;
    }>;

    const recentCompletedTransfer = recentCompletedCandidates.find((row) =>
      this.matchesMappedCtvName(row.bcms_ctv_name, event.bcmsCtvName)
    );

    if (recentCompletedTransfer) {
      const nowIso = new Date().toISOString();
      this.db
        .prepare("UPDATE bcms_tasks SET bcms_tx_id = ? WHERE id = ?")
        .run(txId, recentCompletedTransfer.id);
      this.db
        .prepare(
          `INSERT OR IGNORE INTO bcms_synced_txs (bcms_tx_id, group_id, action, bcms_ctv_name, kc_amount, ledger_entry_id, task_id, synced_at)
           VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`
        )
        .run(
          txId,
          matchedGroup.id,
          event.action,
          event.bcmsCtvName,
          Math.round(event.kcAmount),
          recentCompletedTransfer.id,
          nowIso
        );
      this.ledger.addLog(
        "info",
        "bcms.transfer_reconciled",
        `🔗 Đối soát lịch sử BCMS #${txId} khớp 100% lệnh chuyển nội bộ #${recentCompletedTransfer.short_code} (${event.bcmsCtvName} — ${formatNumber(event.kcAmount)} KC).`,
        matchedGroup.id
      );
      return { status: "duplicate", group: matchedGroup, entry: null, zaloReplyText: null };
    }

    // 5a. Standalone INTERNAL TRANSFER ("Chuyển nội bộ") performed directly on bcms.live:
    //     NEVER bills VND / NEVER changes group balance — reports exact format to mapped Zalo group!
    if (event.isInternalTransfer && event.action === "add_kc") {
      const kc = Math.round(event.kcAmount);
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT OR IGNORE INTO bcms_synced_txs (bcms_tx_id, group_id, action, bcms_ctv_name, kc_amount, ledger_entry_id, task_id, synced_at)
           VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)`
        )
        .run(txId, matchedGroup.id, event.action, event.bcmsCtvName, kc, now);

      const zaloReplyText = formatInternalTransferReply(kc, event.bcmsCtvName);
      this.ledger.addLog(
        "info",
        "bcms.internal_transfer_synced",
        `Đồng bộ chuyển nội bộ từ BCMS #${txId} (${event.bcmsCtvName}): ${formatNumber(kc)} KC (không tính tiền) -> nhóm "${matchedGroup.name}"`,
        matchedGroup.id
      );

      return {
        status: "synced",
        group: matchedGroup,
        entry: null,
        zaloReplyText,
      };
    }

    // 5b. Standalone billed action performed directly on BCMS (Yêu cầu / Thu hồi) -> sync & bill to Zalo!
    if (!matchedGroup.kcRate || matchedGroup.kcRate <= 0) {
      this.ledger.addLog(
        "warn",
        "bcms.sync_no_rate",
        `Giao dịch BCMS #${txId} cho ${event.bcmsCtvName} (${formatNumber(event.kcAmount)} KC) chưa thể ghi sổ vì nhóm "${matchedGroup.name}" chưa cài rate KC.`,
        matchedGroup.id
      );
      return { status: "no_rate", group: matchedGroup };
    }

    const kc = Math.round(event.kcAmount);
    const totalVnd = Math.round(kc * matchedGroup.kcRate);
    const isAdd = event.action === "add_kc";
    const vndDelta = isAdd ? -totalVnd : totalVnd;
    const now = new Date().toISOString();

    let createdEntry: LedgerEntry;
    this.db.exec("BEGIN");
    try {
      createdEntry = this.ledger.addEntry({
        groupId: matchedGroup.id,
        entryType: isAdd ? "add_kc" : "sub_kc",
        kcAmount: isAdd ? kc : -kc,
        rateUsed: matchedGroup.kcRate,
        vndDelta,
        note: `Đồng bộ BCMS #${txId} | ${event.bcmsCtvName}`,
        createdByName: event.actorName ? `${event.actorName} (BCMS)` : "BCMS Realtime",
      });

      this.db
        .prepare(
          `INSERT OR IGNORE INTO bcms_synced_txs (bcms_tx_id, group_id, action, bcms_ctv_name, kc_amount, ledger_entry_id, task_id, synced_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`
        )
        .run(txId, matchedGroup.id, event.action, event.bcmsCtvName, kc, createdEntry.id, now);
      this.db
        .prepare(
          "UPDATE bcms_pending_alerts SET status = 'approved', updated_at = ? WHERE bcms_request_id = ?"
        )
        .run(now, txId);

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    this.ledger.addLog(
      "info",
      "bcms.synced_to_zalo",
      `Đồng bộ realtime từ BCMS #${txId} (${event.bcmsCtvName}): ${isAdd ? "ADD KC" : "TRỪ KC"} ${formatNumber(kc)} (${formatSignedVnd(vndDelta)}) -> nhóm "${matchedGroup.name}"`,
      matchedGroup.id
    );

    const label = isAdd ? "ADD KC" : "TRỪ KC";
    const replyLines: string[] = [];
    if (isAdd && event.bcmsCtvName.trim()) {
      replyLines.push(formatBcmsAddHeader(kc, event.bcmsCtvName));
    }
    replyLines.push(
      `${label}: ${formatNumber(kc)} | rate ${formatRate(matchedGroup.kcRate)} | ${formatSignedVnd(vndDelta)}`,
      formatBalanceLine(createdEntry.balanceAfter),
      "✅ Đã xác nhận trên BCMS"
    );
    const zaloReplyText = replyLines.join("\n");

    return {
      status: "synced",
      group: matchedGroup,
      entry: createdEntry,
      zaloReplyText,
    };
  }

  // ==================== PENDING ORDER ALERTS (/fund/request-pending -> ZALO -> "OK add") ====================

  private mapPendingAlertRow(row: Record<string, unknown>): BcmsPendingAlert {
    return {
      bcmsRequestId: String(row.bcms_request_id),
      groupId: String(row.group_id),
      bcmsCtvId: String(row.bcms_ctv_id),
      bcmsCtvName: String(row.bcms_ctv_name),
      kcAmount: Number(row.kc_amount),
      status: String(row.status) as BcmsPendingAlertStatus,
      taskId: row.task_id ? String(row.task_id) : null,
      notifiedAt: String(row.notified_at),
      updatedAt: String(row.updated_at),
    };
  }

  /**
   * STRICT 1-GROUP-ONLY MATCHER:
   * Only returns a match when EXACTLY 1 active, explicitly mapped Zalo group owns this BCMS CTV!
   * Zero fuzzy matching — if 0 or >=2 groups match, returns null to NEVER mis-route across groups!
   */
  public findUniqueMappedGroupForBcmsCtv(
    bcmsCtvName: string,
    bcmsCtvId?: string | null
  ): { group: Group; ctv: BcmsMappedCtv } | null {
    const cleanName = bcmsCtvName.trim();
    const cleanId = bcmsCtvId?.trim() || "";
    if (!cleanName && !cleanId) return null;

    const candidates = this.ledger
      .listGroups()
      .filter((g) => g.isActive && g.bcmsSyncMode !== "off" && g.bcmsCtvs.length > 0);

    const matches: Array<{ group: Group; ctv: BcmsMappedCtv }> = [];
    for (const g of candidates) {
      const hit =
        (cleanId ? g.bcmsCtvs.find((c) => c.bcmsUserId === cleanId) : undefined) ||
        (cleanName
          ? g.bcmsCtvs.find((c) => this.matchesMappedCtvName(c.bcmsName, cleanName))
          : undefined);
      if (hit) {
        matches.push({ group: g, ctv: hit });
      }
    }

    // STRICT LOCK: must resolve to EXACTLY ONE unique Zalo group!
    if (matches.length !== 1) return null;
    return matches[0];
  }

  public syncPendingOrders(
    orders: Array<{
      bcmsRequestId: string;
      bcmsCtvName: string;
      bcmsCtvId?: string | null;
      kcAmount: number;
    }>,
    options?: { partial?: boolean }
  ): Array<{ group: Group; alert: BcmsPendingAlert; zaloAlertText: string }> {
    const now = new Date().toISOString();
    const activeIds = new Set(
      orders.map((o) => o.bcmsRequestId.trim()).filter(Boolean)
    );

    // 1. Mark previously notified alerts that are NO LONGER pending on bcms.live as 'gone'
    //    (skipped when partial=true, e.g. secondary snapshot from /fund/history!)
    if (!options?.partial) {
      const openAlerts = this.db
        .prepare("SELECT bcms_request_id FROM bcms_pending_alerts WHERE status = 'notified'")
        .all() as Array<{ bcms_request_id: string }>;
      for (const row of openAlerts) {
        if (!activeIds.has(String(row.bcms_request_id))) {
          this.db
            .prepare(
              "UPDATE bcms_pending_alerts SET status = 'gone', updated_at = ? WHERE bcms_request_id = ?"
            )
            .run(now, row.bcms_request_id);
        }
      }
    }

    // 2. For each pending order, alert its EXACT unique mapped Zalo group ONCE!
    const notifications: Array<{ group: Group; alert: BcmsPendingAlert; zaloAlertText: string }> = [];
    for (const order of orders) {
      const reqId = order.bcmsRequestId.trim();
      const kc = Math.round(Number(order.kcAmount));
      if (!reqId || !Number.isFinite(kc) || kc <= 0) continue;

      // Already alerted once? Never spam the group!
      const alreadyAlerted = this.db
        .prepare("SELECT bcms_request_id FROM bcms_pending_alerts WHERE bcms_request_id = ?")
        .get(reqId);
      if (alreadyAlerted) continue;

      // Already approved/synced?
      const alreadySynced = this.db
        .prepare("SELECT bcms_tx_id FROM bcms_synced_txs WHERE bcms_tx_id = ?")
        .get(reqId);
      if (alreadySynced) continue;

      // Already claimed by an in-flight Zalo add kc task?
      const alreadyClaimed = this.db
        .prepare(
          "SELECT id FROM bcms_tasks WHERE claimed_bcms_tx_id = ? AND status IN ('pending', 'filled')"
        )
        .get(reqId);
      if (alreadyClaimed) continue;

      // STRICT exact unique group match ONLY!
      const matched = this.findUniqueMappedGroupForBcmsCtv(order.bcmsCtvName, order.bcmsCtvId);
      if (!matched) {
        if (!this.loggedUnmappedPendingIds.has(reqId)) {
          this.loggedUnmappedPendingIds.add(reqId);
          if (this.loggedUnmappedPendingIds.size > 500) this.loggedUnmappedPendingIds.clear();
          this.ledger.addLog(
            "info",
            "bcms.pending_unmapped",
            `Phát hiện đơn order chờ duyệt #${reqId} (${order.bcmsCtvName} — ${formatNumber(kc)} KC) nhưng nick BCMS này chưa gắn vào nhóm Zalo nào đang bật (hoặc đang tắt BCMS).`
          );
        }
        continue;
      }

      this.db
        .prepare(
          `INSERT INTO bcms_pending_alerts (
            bcms_request_id, group_id, bcms_ctv_id, bcms_ctv_name, kc_amount,
            status, task_id, notified_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'notified', NULL, ?, ?)`
        )
        .run(reqId, matched.group.id, matched.ctv.bcmsUserId, order.bcmsCtvName.trim(), kc, now, now);

      const savedRow = this.db
        .prepare("SELECT * FROM bcms_pending_alerts WHERE bcms_request_id = ?")
        .get(reqId) as Record<string, unknown>;
      const alert = this.mapPendingAlertRow(savedRow);

      const zaloAlertText = [
        `🔔 CTV ${alert.bcmsCtvName} đã order ${formatNumber(alert.kcAmount)} KC (#${alert.bcmsRequestId}) — anh có muốn duyệt không?`,
        `👉 ADM nhắn "OK add" để duyệt và tính tiền luôn!`,
      ].join("\n");

      this.ledger.addLog(
        "info",
        "bcms.pending_order_alerted",
        `Báo đơn order mới #${alert.bcmsRequestId} (${alert.bcmsCtvName}: ${formatNumber(alert.kcAmount)} KC) vào nhóm "${matched.group.name}"`,
        matched.group.id
      );

      notifications.push({ group: matched.group, alert, zaloAlertText });
    }

    return notifications;
  }

  /**
   * Resolves a CTV shorthand query (e.g. "kc siêu tốc" or "#3") STRICTLY within the BCMS CTVs
   * already linked to THIS exact Zalo group (`group.bcmsCtvs`).
   * NEVER searches CTVs belonging to any other group!
   */
  public resolveGroupCtvByQuery(
    group: Group,
    ctvQuery: string
  ):
    | { status: "matched"; ctv: BcmsMappedCtv }
    | { status: "no_mapped_ctvs" }
    | { status: "not_found"; available: BcmsMappedCtv[] }
    | { status: "ambiguous"; candidates: BcmsMappedCtv[] } {
    const linked = group.bcmsCtvs ?? [];
    if (linked.length === 0) {
      return { status: "no_mapped_ctvs" };
    }

    const raw = ctvQuery.trim();
    if (!raw) {
      if (linked.length === 1) {
        return { status: "matched", ctv: linked[0] };
      }
      return { status: "ambiguous", candidates: linked };
    }

    const normalizedLinked = linked.map((c) => ({
      ctv: c,
      nameNorm: normalizeVietnamese(c.bcmsName),
    }));

    const tryResolveCandidate = (
      candidateRaw: string
    ):
      | { status: "matched"; ctv: BcmsMappedCtv }
      | { status: "ambiguous"; candidates: BcmsMappedCtv[] }
      | null => {
      const cleanedRaw = candidateRaw.trim();
      if (!cleanedRaw) return null;

      // 1. Exact numeric ID match ("3" or "#3")
      const idCandidate = cleanedRaw.replace(/^#/, "");
      if (/^\d+$/.test(idCandidate)) {
        const byId = linked.filter((c) => c.bcmsUserId === idCandidate);
        if (byId.length === 1) return { status: "matched", ctv: byId[0] };
      }

      const qNorm = normalizeVietnamese(cleanedRaw);
      if (!qNorm) return null;

      // 2. Exact normalized full-name match
      const exact = normalizedLinked.filter((x) => x.nameNorm === qNorm);
      if (exact.length === 1) return { status: "matched", ctv: exact[0].ctv };

      // 3. Contiguous phrase substring match (e.g. "kc sieu toc" inside "kc sieu toc ben em...")
      const substr = normalizedLinked.filter((x) => x.nameNorm.includes(qNorm));
      if (substr.length === 1) return { status: "matched", ctv: substr[0].ctv };
      if (substr.length > 1) {
        return { status: "ambiguous", candidates: substr.map((x) => x.ctv) };
      }

      // 4. All-words match (every word in query appears inside the mapped CTV name)
      const words = qNorm.split(" ").filter(Boolean);
      if (words.length > 0) {
        const allWords = normalizedLinked.filter((x) =>
          words.every((w) => x.nameNorm.includes(w))
        );
        if (allWords.length === 1) return { status: "matched", ctv: allWords[0].ctv };
        if (allWords.length > 1) {
          return { status: "ambiguous", candidates: allWords.map((x) => x.ctv) };
        }
      }
      return null;
    };

    const directHit = tryResolveCandidate(raw);
    if (directHit) return directHit;

    // 5. Fallback for "ctv(Lan Anh)", "ctv Lan Anh", "ctv(217)", "ctv #217" when BCMS nick doesn't include "ctv"
    const strippedCtv = raw
      .replace(/^ctv\s*\(([^)]+)\)$/i, "$1")
      .replace(/^ctv[\s:._-]+/i, "")
      .replace(/^\(([^)]+)\)$/, "$1")
      .trim();
    if (strippedCtv && strippedCtv.toLowerCase() !== raw.toLowerCase()) {
      const strippedHit = tryResolveCandidate(strippedCtv);
      if (strippedHit) return strippedHit;
    }

    return { status: "not_found", available: linked };
  }

  public listOpenPendingAlertsForGroup(groupId: string): BcmsPendingAlert[] {
    // Exclude anything already recorded in bcms_synced_txs so stale orders are NEVER re-approved!
    const rows = this.db
      .prepare(
        `SELECT a.* FROM bcms_pending_alerts a
         LEFT JOIN bcms_synced_txs s ON s.bcms_tx_id = a.bcms_request_id
         WHERE a.group_id = ? AND a.status = 'notified' AND s.bcms_tx_id IS NULL
         ORDER BY a.notified_at DESC`
      )
      .all(groupId) as Record<string, unknown>[];
    return rows.map((r) => this.mapPendingAlertRow(r));
  }
}
