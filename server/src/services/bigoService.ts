import crypto from "node:crypto";
import path from "node:path";
import type { AppDatabase } from "../db/database.js";
import type {
  BeanBroadcastItemStatus,
  BeanBroadcastJobStatus,
  BeanRateBroadcastItem,
  BeanRateBroadcastJob,
  BeanRateTier,
  BigoUnconfirmedQueueItem,
  BigoUnconfirmedReminder,
  BigoUnconfirmedReminderConfig,
  BigoUnconfirmedReminderStatus,
  BigoWithdrawOrder,
  BigoWithdrawStatus,
  Group,
  LedgerEntry,
  ParsedBillAI,
} from "../types.js";
import {
  formatBeanWithdrawBalanceLine,
  formatUsdAmount,
  resolveBeanRateForUsd,
} from "./beanRate.js";
import {
  composeAndSaveBigoReminderPng,
  cropBigoCardFromScreenshot,
  renderBigoUnconfirmedCardPng,
  type BigoCardCropRect,
} from "./bigoCardImage.js";
import type { ConfigService } from "./configService.js";
import { formatNumber, formatSignedVnd } from "./format.js";
import type { LedgerService } from "./ledger.js";

export function isBeanEmojiGroup(groupName: string | null | undefined): boolean {
  return String(groupName || "").includes("🫘");
}

function orderShortCode(): string {
  return `D${crypto.randomInt(1000, 9999)}`;
}

export function buildBigoPortalOrderKey(params: {
  bigoId: string;
  usdAmount: number;
  orderTime?: string | null;
  beansAmount?: number | null;
}): string {
  const cleanId = params.bigoId.trim().toLowerCase().replace(/\s+/g, "");
  const cleanUsd = Number(params.usdAmount).toFixed(2);
  const cleanTime = (params.orderTime || "").trim().replace(/\s+/g, " ");
  if (cleanTime) {
    return `${cleanId}|${cleanUsd}|${cleanTime}`;
  }
  return `${cleanId}|${cleanUsd}|beans:${Math.round(params.beansAmount ?? 0)}`;
}

export const BIGO_CONFIRM_DUPLICATE_REPLY = "Cảm ơn đã xác nhận đơn!";

export interface BigoPortalCandidateCard {
  bigoId?: string | null;
  beansAmount?: number | null;
  usdAmount?: number | null;
  orderTime?: string | null;
  portalStatus?: string | null;
  portalNickname?: string | null;
}

function normalizeStatusText(portalStatus: string | null | undefined): string {
  return String(portalStatus || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/Đ/g, "D")
    .replace(/đ/g, "d")
    .toLowerCase();
}

function isPortalStatusCancelled(portalStatus: string | null | undefined): boolean {
  const norm = normalizeStatusText(portalStatus);
  return (
    norm.includes("da huy") ||
    norm.includes("tu choi") ||
    norm.includes("cancel") ||
    norm.includes("reject") ||
    norm.includes("fail")
  );
}

export function isPortalStatusCompleted(portalStatus: string | null | undefined): boolean {
  const norm = normalizeStatusText(portalStatus);
  if (!norm || isPortalStatusCancelled(norm)) return false;
  return (
    norm.includes("hoan thanh") ||
    norm.includes("hoan tat") ||
    norm.includes("da xac nhan") ||
    norm.includes("da thanh toan") ||
    norm.includes("da chuyen") ||
    norm.includes("thanh cong") ||
    norm.includes("completed") ||
    norm.includes("confirmed") ||
    norm.includes("paid") ||
    norm.includes("success") ||
    norm.includes("done")
  );
}

function parseOrderTimeParts(raw: string | null | undefined): { exact: string; minute: string } | null {
  const clean = String(raw || "").trim();
  if (!clean) return null;
  const m = clean.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?/);
  if (!m) return null;
  const yyyy = m[1];
  const mm = m[2].padStart(2, "0");
  const dd = m[3].padStart(2, "0");
  const hh = m[4].padStart(2, "0");
  const mi = m[5].padStart(2, "0");
  const ss = m[6] ? m[6].padStart(2, "0") : null;
  const minute = `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
  return { exact: ss ? `${minute}:${ss}` : minute, minute };
}

function isOrderTimeMatching(
  a: string | null | undefined,
  b: string | null | undefined,
  mode: "exact" | "minute"
): boolean {
  const pa = parseOrderTimeParts(a);
  const pb = parseOrderTimeParts(b);
  if (!pa || !pb) {
    if (mode === "exact") {
      const sa = String(a || "").trim();
      const sb = String(b || "").trim();
      return Boolean(sa && sb && sa === sb);
    }
    return false;
  }
  if (mode === "exact") {
    return pa.exact === pb.exact && pa.exact.length >= 19;
  }
  return pa.minute === pb.minute;
}

export function isPortalStatusUnconfirmed(portalStatus: string | null | undefined): boolean {
  const norm = normalizeStatusText(portalStatus);
  if (!norm || isPortalStatusCancelled(norm)) return false;
  return (
    norm.includes("hoa don chua duoc xac nhan") ||
    norm.includes("chua duoc xac nhan") ||
    norm.includes("bill not confirmed") ||
    norm.includes("invoice not confirmed") ||
    norm.includes("unconfirmed")
  );
}

function isWithinQuietHours(nowDate: Date, cfg: BigoUnconfirmedReminderConfig): boolean {
  const curMin = nowDate.getHours() * 60 + nowDate.getMinutes();
  const startMin = cfg.quietStartHour * 60;
  const endMin = cfg.quietEndHour * 60 + cfg.quietEndMinute;
  if (startMin <= endMin) {
    return curMin >= startMin && curMin <= endMin;
  }
  return curMin >= startMin || curMin <= endMin;
}

function parsePortalOrderTimeMs(raw: string | null | undefined): number | null {
  const p = parseOrderTimeParts(raw);
  if (!p) return null;
  const isoLike = p.exact.length >= 19 ? p.exact.replace(" ", "T") : `${p.minute.replace(" ", "T")}:00`;
  const ms = new Date(isoLike).getTime();
  return Number.isFinite(ms) ? ms : null;
}

export class BigoService {
  private lastBigoExtensionSeenMs = 0;
  private bigoOpenPaths: string[] = [];
  private bigoLoggedOut = false;
  private lastBigoAlertMessage: string | null = null;
  private lastUnconfirmedSyncAtMs = 0;
  private manualUnconfirmedScanRequestedAtMs = 0;
  private lastAutoFollowUpAtMs = 0;
  private lastAutoPayConfirmAtMs = 0;
  private readonly pendingVerifyWaiters = new Set<() => void>();
  private readonly unconfirmedQueueWaiters = new Set<() => void>();

  constructor(
    private readonly database: AppDatabase,
    private readonly ledger: LedgerService,
    private readonly config: ConfigService
  ) {
    this.clearHistoricalGuessedUnconfirmedMappings();
    this.pruneUnactionableForceReminders();
  }

  /**
   * Safety hygiene: unlink any legacy tracking rows that were mapped only by old historical Bigo ID guessing
   * (bigo_order_id IS NULL) so an idol switching CTVs can NEVER receive a reminder in an old CTV's group!
   */
  private clearHistoricalGuessedUnconfirmedMappings(): void {
    try {
      const res = this.db
        .prepare(
          `UPDATE bigo_unconfirmed_reminders
           SET group_id = NULL, zalo_group_id = NULL, group_name = NULL, force_remind_requested_at = NULL
           WHERE status IN ('tracking', 'maxed_out')
             AND (bigo_order_id IS NULL OR TRIM(bigo_order_id) = '')
             AND (group_id IS NOT NULL OR zalo_group_id IS NOT NULL)`
        )
        .run();
      if (Number(res.changes ?? 0) > 0) {
        this.prunePendingQueueForClosedOrders();
      }
    } catch {
      // ignore if table hasn't been migrated in minimal test harnesses
    }
  }

  private pruneUnactionableForceReminders(nowMs = Date.now()): void {
    try {
      const staleCutoffIso = new Date(nowMs - 15 * 60_000).toISOString();
      this.db
        .prepare(
          `UPDATE bigo_unconfirmed_reminders
           SET force_remind_requested_at = NULL
           WHERE force_remind_requested_at IS NOT NULL
             AND (
               status != 'tracking'
               OR group_id IS NULL
               OR TRIM(group_id) = ''
               OR zalo_group_id IS NULL
               OR TRIM(zalo_group_id) = ''
               OR force_remind_requested_at < ?
             )`
        )
        .run(staleCutoffIso);
    } catch {
      // ignore if table hasn't been migrated in minimal test harnesses
    }
  }

  private get db() {
    return this.database.db;
  }

  public recordBigoExtensionHeartbeat(meta?: {
    bigoPaths?: string[];
    bigoLoggedOut?: boolean;
  }): void {
    this.lastBigoExtensionSeenMs = Date.now();
    if (Array.isArray(meta?.bigoPaths)) {
      this.bigoOpenPaths = meta.bigoPaths;
      this.bigoLoggedOut = meta.bigoPaths.some((p) => p.toLowerCase().includes("#/login"));
    }
    if (typeof meta?.bigoLoggedOut === "boolean") {
      this.bigoLoggedOut = meta.bigoLoggedOut;
    }
  }

  public recordBigoReloginAlert(message: string | null): void {
    this.lastBigoAlertMessage = message;
    if (message) {
      this.ledger.addLog("warn", "bigo.relogin_alert", message);
    }
  }

  public isBigoPortalTabOnline(): boolean {
    return (
      this.lastBigoExtensionSeenMs > 0 &&
      Date.now() - this.lastBigoExtensionSeenMs < 45_000 &&
      this.bigoOpenPaths.length > 0
    );
  }

  public getDiagnostics(): {
    online: boolean;
    lastSeenAt: string | null;
    openPaths: string[];
    hasWithdrawTab: boolean;
    loggedOut: boolean;
    lastAlertMessage: string | null;
  } {
    const fresh = this.lastBigoExtensionSeenMs > 0 && Date.now() - this.lastBigoExtensionSeenMs < 45_000;
    const paths = fresh ? this.bigoOpenPaths : [];
    return {
      online: fresh && paths.length > 0,
      lastSeenAt: this.lastBigoExtensionSeenMs > 0 ? new Date(this.lastBigoExtensionSeenMs).toISOString() : null,
      openPaths: paths,
      hasWithdrawTab: paths.some(
        (p) => p.includes("reseller") && !p.toLowerCase().includes("#/login")
      ),
      loggedOut: fresh && this.bigoLoggedOut,
      lastAlertMessage: this.lastBigoAlertMessage,
    };
  }

  private notifyWaiters(): void {
    if (this.pendingVerifyWaiters.size === 0) return;
    const waiters = Array.from(this.pendingVerifyWaiters);
    this.pendingVerifyWaiters.clear();
    for (const wake of waiters) wake();
  }

  public onNewOrder(listener: () => void): () => void {
    this.pendingVerifyWaiters.add(listener);
    return () => this.pendingVerifyWaiters.delete(listener);
  }

  private mapRow(row: Record<string, unknown>, groupMap?: Map<string, Group>): BigoWithdrawOrder {
    const gId = String(row.group_id);
    const group = groupMap?.get(gId);
    const imagePath = row.image_path ? String(row.image_path) : null;
    return {
      id: String(row.id),
      shortCode: String(row.short_code),
      groupId: gId,
      groupName: group?.name,
      zaloGroupId: group?.zaloGroupId,
      senderZaloId: row.sender_zalo_id ? String(row.sender_zalo_id) : null,
      senderName: String(row.sender_name),
      bigoId: String(row.bigo_id),
      beansAmount: Number(row.beans_amount ?? 0),
      usdAmount: Number(row.usd_amount ?? 0),
      resellerName: row.reseller_name ? String(row.reseller_name) : null,
      orderTime: row.order_time ? String(row.order_time) : null,
      bankName: row.bank_name ? String(row.bank_name) : null,
      bankAccount: row.bank_account ? String(row.bank_account) : null,
      accountHolder: row.account_holder ? String(row.account_holder) : null,
      imagePath,
      imageUrl: imagePath ? `/uploads/${imagePath}` : null,
      imageHash: row.image_hash ? String(row.image_hash) : null,
      confidence: Number(row.confidence ?? 0),
      aiReasoning: row.ai_reasoning ? String(row.ai_reasoning) : null,
      rateUsed: row.rate_used !== null && row.rate_used !== undefined ? Number(row.rate_used) : null,
      vndAmount: Number(row.vnd_amount ?? 0),
      portalStatus: row.portal_status ? String(row.portal_status) : null,
      portalNickname: row.portal_nickname ? String(row.portal_nickname) : null,
      portalVerified: Number(row.portal_verified ?? 0) === 1,
      portalOrderKey: row.portal_order_key ? String(row.portal_order_key) : null,
      status: String(row.status) as BigoWithdrawStatus,
      rejectReason: row.reject_reason ? String(row.reject_reason) : null,
      ledgerEntryId: row.ledger_entry_id ? String(row.ledger_entry_id) : null,
      reviewedBy: row.reviewed_by ? String(row.reviewed_by) : null,
      sourceMessageId: row.source_message_id ? String(row.source_message_id) : null,
      createdAt: String(row.created_at),
      verifiedAt: row.verified_at ? String(row.verified_at) : null,
    };
  }

  public getOrderByIdOrCode(idOrCode: string, groupId?: string): BigoWithdrawOrder | null {
    const clean = idOrCode.trim();
    const upper = clean.toUpperCase();
    const row = (
      groupId
        ? this.db
            .prepare(
              "SELECT * FROM bigo_withdraw_orders WHERE group_id = ? AND (id = ? OR UPPER(short_code) = ?) LIMIT 1"
            )
            .get(groupId, clean, upper)
        : this.db
            .prepare(
              "SELECT * FROM bigo_withdraw_orders WHERE id = ? OR UPPER(short_code) = ? LIMIT 1"
            )
            .get(clean, upper)
    ) as Record<string, unknown> | undefined;
    if (!row) return null;
    const g = this.ledger.getGroupById(String(row.group_id));
    const map = new Map<string, Group>();
    if (g) map.set(g.id, g);
    return this.mapRow(row, map);
  }

  public listOrders(options?: {
    groupId?: string;
    status?: BigoWithdrawStatus[];
    limit?: number;
    orderAsc?: boolean;
  }): BigoWithdrawOrder[] {
    const limit = Math.min(200, Math.max(1, options?.limit ?? 50));
    const groupMap = new Map(this.ledger.listGroups().map((g) => [g.id, g]));

    const clauses: string[] = [];
    const args: Array<string | number> = [];

    if (options?.groupId) {
      clauses.push("group_id = ?");
      args.push(options.groupId);
    }
    if (options?.status && options.status.length > 0) {
      clauses.push(`status IN (${options.status.map(() => "?").join(",")})`);
      args.push(...options.status);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const orderDir = options?.orderAsc ? "ASC" : "DESC";
    args.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM bigo_withdraw_orders ${where} ORDER BY created_at ${orderDir} LIMIT ?`)
      .all(...args) as Record<string, unknown>[];
    return rows.map((r) => this.mapRow(r, groupMap));
  }

  public findDuplicateOrder(params: {
    imageHash?: string | null;
    bigoId?: string | null;
    usdAmount?: number | null;
    orderTime?: string | null;
    beansAmount?: number | null;
  }): BigoWithdrawOrder | null {
    const groupMap = new Map(this.ledger.listGroups().map((g) => [g.id, g]));

    // ONLY block duplicates that were ALREADY PAID ('approved'), CURRENTLY IN-FLIGHT ('verifying'),
    // or ALREADY RECORDED AS A DUPLICATE CONFIRMATION BILL ('duplicate' for exact imageHash)!
    // Unverified/blurry 'pending' orders were NEVER credited, so allowing a customer to resend a clearer
    // photo guarantees they are NEVER falsely blocked with "đã được tính tiền trước đó"!
    if (params.imageHash) {
      const byHash = this.db
        .prepare(
          `SELECT * FROM bigo_withdraw_orders
           WHERE image_hash = ? AND status IN ('approved', 'verifying', 'duplicate')
           ORDER BY CASE status WHEN 'approved' THEN 0 WHEN 'verifying' THEN 1 ELSE 2 END, created_at DESC
           LIMIT 1`
        )
        .get(params.imageHash) as Record<string, unknown> | undefined;
      if (byHash) return this.mapRow(byHash, groupMap);
    }

    // Only short-circuit pre-Extension by (bigoId + usdAmount + orderTime) when an explicit orderTime is present.
    // Receipts WITHOUT orderTime MUST pass through Chrome Extension set-difference verification so a brand-new
    // order with the same USD is never falsely blocked AND a 2nd confirmation bill is cleanly caught!
    const cleanTime = params.orderTime?.trim() || "";
    if (params.bigoId && params.usdAmount && params.usdAmount > 0 && cleanTime) {
      const key = buildBigoPortalOrderKey({
        bigoId: params.bigoId,
        usdAmount: params.usdAmount,
        orderTime: cleanTime,
        beansAmount: params.beansAmount,
      });
      const byKey = this.db
        .prepare(
          "SELECT * FROM bigo_withdraw_orders WHERE portal_order_key = ? AND status IN ('approved', 'verifying') LIMIT 1"
        )
        .get(key) as Record<string, unknown> | undefined;
      if (byKey) return this.mapRow(byKey, groupMap);

      const byFields = this.db
        .prepare(
          `SELECT * FROM bigo_withdraw_orders
           WHERE LOWER(bigo_id) = LOWER(?) AND ABS(usd_amount - ?) < 0.01
             AND order_time = ? AND status IN ('approved', 'verifying')
           LIMIT 1`
        )
        .get(params.bigoId.trim(), params.usdAmount, cleanTime) as
        | Record<string, unknown>
        | undefined;
      if (byFields) return this.mapRow(byFields, groupMap);

      const parsedTarget = parseOrderTimeParts(cleanTime);
      if (parsedTarget && parsedTarget.exact !== cleanTime) {
        const byNormKey = this.db
          .prepare(
            "SELECT * FROM bigo_withdraw_orders WHERE portal_order_key = ? AND status IN ('approved', 'verifying') LIMIT 1"
          )
          .get(
            buildBigoPortalOrderKey({
              bigoId: params.bigoId,
              usdAmount: params.usdAmount,
              orderTime: parsedTarget.exact,
              beansAmount: params.beansAmount,
            })
          ) as Record<string, unknown> | undefined;
        if (byNormKey) return this.mapRow(byNormKey, groupMap);
      }
    }

    return null;
  }

  public recordDuplicateOrder(params: {
    group: Group;
    senderZaloId: string;
    senderName: string;
    parsedAI: ParsedBillAI;
    imagePath: string | null;
    imageHash: string;
    sourceMessageId?: string | null;
    duplicateOfShortCode: string;
    portalStatus?: string | null;
    portalNickname?: string | null;
    portalVerified?: boolean;
    isConfirmationBill: boolean;
  }): {
    order: BigoWithdrawOrder;
    zaloReplyText: string;
  } {
    const id = crypto.randomUUID();
    const shortCode = orderShortCode();
    const now = new Date().toISOString();
    const bigoId = (params.parsedAI.bigoId || "").trim();
    const usdAmount = Number(params.parsedAI.usdAmount ?? 0);
    const beansAmount = Math.round(Number(params.parsedAI.beansAmount ?? 0));
    const reason = params.isConfirmationBill
      ? `Bill xác nhận trùng đơn đã tính tiền #${params.duplicateOfShortCode}`
      : `Trùng đơn rút đậu #${params.duplicateOfShortCode} đã tính tiền trước đó`;

    this.db
      .prepare(
        `INSERT INTO bigo_withdraw_orders (
          id, short_code, group_id, sender_zalo_id, sender_name,
          bigo_id, beans_amount, usd_amount, reseller_name, order_time,
          bank_name, bank_account, account_holder,
          image_path, image_hash, confidence, ai_reasoning, ai_raw_json,
          rate_used, vnd_amount, portal_status, portal_nickname, portal_verified,
          status, reject_reason, reviewed_by, source_message_id, created_at, verified_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, 'duplicate', ?, 'Auto-Duplicate', ?, ?, ?)`
      )
      .run(
        id,
        shortCode,
        params.group.id,
        params.senderZaloId,
        params.senderName,
        bigoId,
        beansAmount,
        usdAmount,
        params.parsedAI.bigoResellerName ?? null,
        params.parsedAI.transferTime ?? null,
        params.parsedAI.bankName ?? null,
        params.parsedAI.receiverAccount ?? null,
        params.parsedAI.receiverName ?? null,
        params.imagePath,
        params.imageHash,
        params.parsedAI.confidence,
        params.parsedAI.reasoning,
        JSON.stringify(params.parsedAI),
        params.portalStatus ?? null,
        params.portalNickname ?? null,
        params.portalVerified ? 1 : 0,
        reason,
        params.sourceMessageId ?? null,
        now,
        now
      );

    this.ledger.addLog(
      "info",
      params.isConfirmationBill ? "bigo.withdraw_confirm_duplicate" : "bigo.withdraw_duplicate",
      `${reason} (${bigoId} - $${formatUsdAmount(usdAmount)} | #${shortCode})`,
      params.group.id
    );

    if (params.isConfirmationBill) {
      this.markUnconfirmedCompletedByMatch({
        bigoId,
        usdAmount,
        orderTime: params.parsedAI.transferTime,
      });
    }

    return {
      order: this.getOrderByIdOrCode(id)!,
      zaloReplyText: params.isConfirmationBill
        ? BIGO_CONFIRM_DUPLICATE_REPLY
        : `⚠️ Đơn rút đậu này đã được tính tiền trước đó (#${params.duplicateOfShortCode}).`,
    };
  }

  private getOrderAiBigoStatus(orderId: string): ParsedBillAI["bigoOrderStatus"] {
    const row = this.db
      .prepare("SELECT ai_raw_json FROM bigo_withdraw_orders WHERE id = ? LIMIT 1")
      .get(orderId) as { ai_raw_json: string | null } | undefined;
    if (!row?.ai_raw_json) return null;
    try {
      const parsed = JSON.parse(row.ai_raw_json) as Partial<ParsedBillAI>;
      return parsed.bigoOrderStatus ?? null;
    } catch {
      return null;
    }
  }

  private findRecentApprovedOrders(params: {
    bigoId: string;
    usdAmount: number;
    excludeOrderId: string;
    groupId?: string;
    withinDays: number;
  }): Array<{
    id: string;
    short_code: string;
    group_id: string;
    bigo_id: string;
    usd_amount: number;
    order_time: string | null;
    portal_order_key: string | null;
    portal_status: string | null;
    image_hash: string | null;
    created_at: string;
  }> {
    const cutoffIso = new Date(Date.now() - params.withinDays * 24 * 60 * 60_000).toISOString();
    if (params.groupId) {
      return this.db
        .prepare(
          `SELECT id, short_code, group_id, bigo_id, usd_amount, order_time, portal_order_key, portal_status, image_hash, created_at
           FROM bigo_withdraw_orders
           WHERE status = 'approved'
             AND group_id = ?
             AND LOWER(bigo_id) = LOWER(?)
             AND ABS(usd_amount - ?) < 0.01
             AND id != ?
             AND created_at >= ?
           ORDER BY created_at DESC
           LIMIT 10`
        )
        .all(params.groupId, params.bigoId.trim(), params.usdAmount, params.excludeOrderId, cutoffIso) as Array<{
        id: string;
        short_code: string;
        group_id: string;
        bigo_id: string;
        usd_amount: number;
        order_time: string | null;
        portal_order_key: string | null;
        portal_status: string | null;
        image_hash: string | null;
        created_at: string;
      }>;
    }
    return this.db
      .prepare(
        `SELECT id, short_code, group_id, bigo_id, usd_amount, order_time, portal_order_key, portal_status, image_hash, created_at
         FROM bigo_withdraw_orders
         WHERE status = 'approved'
           AND LOWER(bigo_id) = LOWER(?)
           AND ABS(usd_amount - ?) < 0.01
           AND id != ?
           AND created_at >= ?
         ORDER BY created_at DESC
         LIMIT 10`
      )
      .all(params.bigoId.trim(), params.usdAmount, params.excludeOrderId, cutoffIso) as Array<{
      id: string;
      short_code: string;
      group_id: string;
      bigo_id: string;
      usd_amount: number;
      order_time: string | null;
      portal_order_key: string | null;
      portal_status: string | null;
      image_hash: string | null;
      created_at: string;
    }>;
  }

  public formatApprovedReplyText(params: {
    bigoId: string;
    usdAmount: number;
    rateUsed: number;
    vndAmount: number;
    balanceAfter: number;
  }): string {
    return [
      `Rút đậu: ${params.bigoId}`,
      `$${formatUsdAmount(params.usdAmount)} x rate ${formatNumber(params.rateUsed)} = ${formatSignedVnd(params.vndAmount)}`,
      formatBeanWithdrawBalanceLine(params.balanceAfter),
    ].join("\n");
  }

  /**
   * Resolves the authoritative bean withdrawal rate for a group & USD amount.
   * CRITICAL GUARANTEE: EVERY group with "🫘" in its name ALWAYS uses the single unified global
   * bean rate table (config.getDefaultBeanRateTiers()) so NO "🫘" group can EVER drift or have a wrong rate!
   */
  public resolveEffectiveBeanRate(group: Group, usdAmount: number) {
    const unifiedTiers = this.config.getDefaultBeanRateTiers();
    if (isBeanEmojiGroup(group.name)) {
      return resolveBeanRateForUsd(usdAmount, {
        groupBeanRate: 0,
        groupBeanRateTiers: unifiedTiers,
        defaultTiers: unifiedTiers,
      });
    }
    return resolveBeanRateForUsd(usdAmount, {
      groupBeanRate: group.beanRate,
      groupBeanRateTiers: group.beanRateTiers,
      defaultTiers: unifiedTiers,
    });
  }

  public createOrderFromBill(params: {
    group: Group;
    senderZaloId: string;
    senderName: string;
    parsedAI: ParsedBillAI;
    imagePath: string | null;
    imageHash: string;
    sourceMessageId?: string | null;
  }): BigoWithdrawOrder {
    const id = crypto.randomUUID();
    const shortCode = orderShortCode();
    const now = new Date().toISOString();
    const bigoId = (params.parsedAI.bigoId || "").trim();
    const usdAmount = Number(params.parsedAI.usdAmount ?? 0);
    const beansAmount = Math.round(Number(params.parsedAI.beansAmount ?? 0));

    const rateInfo = this.resolveEffectiveBeanRate(params.group, usdAmount);
    const rateUsed = rateInfo?.rateVnd ?? null;
    const vndAmount = rateUsed ? Math.round(usdAmount * rateUsed) : 0;

    this.db
      .prepare(
        `INSERT INTO bigo_withdraw_orders (
          id, short_code, group_id, sender_zalo_id, sender_name,
          bigo_id, beans_amount, usd_amount, reseller_name, order_time,
          bank_name, bank_account, account_holder,
          image_path, image_hash, confidence, ai_reasoning, ai_raw_json,
          rate_used, vnd_amount, status, source_message_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'verifying', ?, ?)`
      )
      .run(
        id,
        shortCode,
        params.group.id,
        params.senderZaloId,
        params.senderName,
        bigoId,
        beansAmount,
        usdAmount,
        params.parsedAI.bigoResellerName ?? null,
        params.parsedAI.transferTime ?? null,
        params.parsedAI.bankName ?? null,
        params.parsedAI.receiverAccount ?? null,
        params.parsedAI.receiverName ?? null,
        params.imagePath,
        params.imageHash,
        params.parsedAI.confidence,
        params.parsedAI.reasoning,
        JSON.stringify(params.parsedAI),
        rateUsed,
        vndAmount,
        params.sourceMessageId ?? null,
        now
      );

    this.ledger.addLog(
      "info",
      "bigo.withdraw_queued",
      `Nhận bill rút đậu #${shortCode}: Bigo ID ${bigoId} ($${formatUsdAmount(usdAmount)} / ${formatNumber(beansAmount)} đậu) — đang đối chiếu trên web bigo.tv...`,
      params.group.id
    );

    this.notifyWaiters();
    return this.getOrderByIdOrCode(id)!;
  }

  /**
   * Called by Chrome Extension after reading https://www.bigo.tv/static-fed/reseller/index.html#/withdrawOrderList
   */
  public submitVerificationResult(
    orderId: string,
    result: {
      verified: boolean;
      bigoId?: string | null;
      beansAmount?: number | null;
      usdAmount?: number | null;
      orderTime?: string | null;
      portalStatus?: string | null;
      portalNickname?: string | null;
      reason?: string | null;
      matchedCards?: BigoPortalCandidateCard[];
      pageLoadedAtMs?: number | null;
    }
  ): {
    order: BigoWithdrawOrder;
    entry: LedgerEntry | null;
    zaloReplyText: string | null;
    needsReload?: boolean;
  } {
    const order = this.getOrderByIdOrCode(orderId);
    if (!order) {
      throw new Error("Không tìm thấy đơn rút đậu Bigo.");
    }
    if (order.status === "approved" || order.status === "rejected" || order.status === "duplicate") {
      return { order, entry: null, zaloReplyText: null };
    }
    // Idempotent guard: avoid duplicate "Đơn không được ghi nhận" notifications if an Extension retry re-posts verified=false
    if (order.status === "pending" && !result.verified) {
      return { order, entry: null, zaloReplyText: null };
    }

    const group = this.ledger.getGroupById(order.groupId);
    if (!group) {
      throw new Error("Không tìm thấy nhóm Zalo của đơn rút đậu.");
    }

    const now = new Date().toISOString();
    const aiOrderStatus = this.getOrderAiBigoStatus(order.id);

    const markDuplicate = (params: {
      originalShortCode: string;
      isConfirmationBill: boolean;
      portalVerified: boolean;
      portalStatus?: string | null;
      portalNickname?: string | null;
      extraNote?: string;
    }) => {
      const baseReason = params.isConfirmationBill
        ? `Bill xác nhận trùng đơn đã tính tiền #${params.originalShortCode}`
        : `Trùng đơn rút đậu #${params.originalShortCode} đã đối chiếu & cộng tiền trước đó`;
      const reason = params.extraNote ? `${baseReason} (${params.extraNote})` : baseReason;

      this.db
        .prepare(
          `UPDATE bigo_withdraw_orders
           SET status = 'duplicate', vnd_amount = 0, portal_verified = ?, portal_status = ?, portal_nickname = ?,
               reject_reason = ?, reviewed_by = 'Auto-Duplicate', verified_at = ?
           WHERE id = ?`
        )
        .run(
          params.portalVerified ? 1 : 0,
          params.portalStatus ?? null,
          params.portalNickname ?? null,
          reason,
          now,
          order.id
        );

      this.ledger.addLog(
        "info",
        params.isConfirmationBill ? "bigo.withdraw_confirm_duplicate" : "bigo.withdraw_duplicate",
        `${reason} (${order.bigoId} - $${formatUsdAmount(order.usdAmount)} | #${order.shortCode})`,
        group.id
      );

      if (params.isConfirmationBill) {
        this.markUnconfirmedCompletedByMatch({
          bigoId: order.bigoId,
          usdAmount: order.usdAmount,
          orderTime: order.orderTime,
        });
      }

      return {
        order: this.getOrderByIdOrCode(order.id)!,
        entry: null,
        zaloReplyText: params.isConfirmationBill
          ? BIGO_CONFIRM_DUPLICATE_REPLY
          : `⚠️ Đơn rút đậu này đã được tính tiền trước đó (#${params.originalShortCode}).`,
      };
    };

    const markUnverifiedPending = (params: {
      isCancelled: boolean;
      portalStatus?: string | null;
      portalNickname?: string | null;
      reason: string;
    }) => {
      this.db
        .prepare(
          `UPDATE bigo_withdraw_orders
           SET status = 'pending', portal_verified = 0, portal_status = ?, portal_nickname = ?,
               reject_reason = ?, verified_at = ?
           WHERE id = ?`
        )
        .run(
          params.portalStatus ?? null,
          params.portalNickname ?? null,
          params.reason,
          now,
          order.id
        );

      this.ledger.addLog(
        "warn",
        "bigo.withdraw_unverified",
        `Đơn rút đậu #${order.shortCode} (${order.bigoId} - $${formatUsdAmount(order.usdAmount)}) chưa khớp web Bigo: ${params.reason}`,
        group.id
      );

      const isBlurryConfidence =
        !params.isCancelled && order.confidence > 0 && order.confidence < 0.8;
      const zaloReplyText = params.isCancelled
        ? `Đơn không được ghi nhận ở hệ thống (${params.portalStatus}) (#${order.shortCode}).`
        : isBlurryConfidence
          ? `⚠️ Ảnh bill rút đậu hơi mờ (đọc ra: ${order.bigoId} / $${formatUsdAmount(order.usdAmount)}) nên chưa đối chiếu được trên hệ thống (#${order.shortCode}). Anh/chị gửi lại ảnh rõ nét hơn giúp em nhé!`
          : `Đơn không được ghi nhận ở hệ thống (#${order.shortCode}).`;

      return {
        order: this.getOrderByIdOrCode(order.id)!,
        entry: null,
        zaloReplyText,
      };
    };

    // Branch A: Not found on bigo.tv!
    if (!result.verified) {
      // Case 5: Check if this is a confirmation bill for an older ALREADY-PAID order in this group (<= 14 days)
      // that rolled off the bigo.tv date filter or scroll window!
      const oldPaidOrders = this.findRecentApprovedOrders({
        bigoId: order.bigoId,
        usdAmount: order.usdAmount,
        excludeOrderId: order.id,
        groupId: group.id,
        withinDays: 14,
      });
      if (oldPaidOrders.length > 0) {
        const matchedOldByTime = order.orderTime
          ? oldPaidOrders.find(
              (o) =>
                isOrderTimeMatching(order.orderTime, o.order_time, "exact") ||
                isOrderTimeMatching(order.orderTime, o.order_time, "minute")
            )
          : undefined;
        const matchedOld =
          matchedOldByTime ?? (aiOrderStatus === "completed" ? oldPaidOrders[0] : undefined);
        if (matchedOld) {
          const isConfirmationBill =
            aiOrderStatus === "completed" ||
            (aiOrderStatus !== "under_review" &&
              Boolean(order.imageHash && matchedOld.image_hash && order.imageHash !== matchedOld.image_hash));
          return markDuplicate({
            originalShortCode: matchedOld.short_code,
            isConfirmationBill,
            portalVerified: false,
            extraNote: "đơn cũ đã trôi khỏi danh sách Bigo",
          });
        }
      }

      return markUnverifiedPending({
        isCancelled: false,
        portalStatus: result.portalStatus,
        portalNickname: result.portalNickname,
        reason: result.reason?.trim() || "Đơn không được ghi nhận ở hệ thống.",
      });
    }

    // Branch B: Verified on bigo.tv! Build full candidate set (Cases 1–4 set-difference logic).
    const rawCards: BigoPortalCandidateCard[] =
      Array.isArray(result.matchedCards) && result.matchedCards.length > 0
        ? result.matchedCards
        : [
            {
              bigoId: result.bigoId,
              beansAmount: result.beansAmount,
              usdAmount: result.usdAmount,
              orderTime: result.orderTime,
              portalStatus: result.portalStatus,
              portalNickname: result.portalNickname,
            },
          ];

    interface EvaluatedCandidate {
      bigoId: string;
      usdAmount: number;
      beansAmount: number;
      orderTime: string | null;
      portalStatus: string | null;
      portalNickname: string | null;
      cancelled: boolean;
      portalOrderKey: string;
      existingPaid: {
        short_code: string;
        usd_amount: number;
        order_time: string | null;
        image_hash: string | null;
      } | null;
    }

    const seenKeys = new Set<string>();
    const candidates: EvaluatedCandidate[] = [];
    let skippedUsdMismatchCount = 0;
    let firstMismatchPortalUsd: number | null = null;
    for (const raw of rawCards) {
      const cBigoId = (raw.bigoId?.trim() || order.bigoId).trim();
      const hasPortalUsd = typeof raw.usdAmount === "number" && Number.isFinite(raw.usdAmount) && raw.usdAmount > 0;
      if (!hasPortalUsd) {
        skippedUsdMismatchCount++;
        continue;
      }
      const cUsd = Number(raw.usdAmount!.toFixed(2));
      // Strict 2nd-layer server guard: NEVER credit unless portal USD matches bill USD to the exact cent (< $0.01)!
      if (Math.abs(cUsd - order.usdAmount) >= 0.01) {
        skippedUsdMismatchCount++;
        if (firstMismatchPortalUsd === null) firstMismatchPortalUsd = cUsd;
        continue;
      }
      const cBeans =
        typeof raw.beansAmount === "number" && raw.beansAmount > 0
          ? Math.round(raw.beansAmount)
          : order.beansAmount;
      const cOrderTime = raw.orderTime?.trim() || null;
      const cPortalStatus = raw.portalStatus ?? null;
      const cPortalNickname = raw.portalNickname ?? null;
      const cKey = buildBigoPortalOrderKey({
        bigoId: cBigoId,
        usdAmount: cUsd,
        orderTime: cOrderTime || order.orderTime,
        beansAmount: cBeans,
      });
      if (seenKeys.has(cKey)) continue;
      seenKeys.add(cKey);

      const existingPaid =
        (this.db
          .prepare(
            "SELECT short_code, usd_amount, order_time, image_hash FROM bigo_withdraw_orders WHERE portal_order_key = ? AND id != ? LIMIT 1"
          )
          .get(cKey, order.id) as
          | {
              short_code: string;
              usd_amount: number;
              order_time: string | null;
              image_hash: string | null;
            }
          | undefined) ?? null;

      candidates.push({
        bigoId: cBigoId,
        usdAmount: cUsd,
        beansAmount: cBeans,
        orderTime: cOrderTime,
        portalStatus: cPortalStatus,
        portalNickname: cPortalNickname,
        cancelled: isPortalStatusCancelled(cPortalStatus),
        portalOrderKey: cKey,
        existingPaid,
      });
    }

    if (candidates.length === 0) {
      const mismatchMsg =
        firstMismatchPortalUsd !== null
          ? `Số USD trên web Bigo ($${formatUsdAmount(firstMismatchPortalUsd)}) không khớp với bill ($${formatUsdAmount(order.usdAmount)}) — không cộng tiền!`
          : skippedUsdMismatchCount > 0
            ? `Thiếu số USD đối chiếu hợp lệ trên web Bigo (bill $${formatUsdAmount(order.usdAmount)}) — không cộng tiền!`
            : "Đơn không được ghi nhận ở hệ thống.";
      return markUnverifiedPending({
        isCancelled: false,
        portalStatus: result.portalStatus,
        portalNickname: result.portalNickname,
        reason: mismatchMsg,
      });
    }

    let selectedCandidate: EvaluatedCandidate | null = null;

    // Subcase A: Receipt has an explicit orderTime matching a specific portal card (exact second first, else unique minute)
    if (order.orderTime?.trim()) {
      const exactHit = candidates.find((c) => isOrderTimeMatching(order.orderTime, c.orderTime, "exact"));
      const minuteHits = exactHit
        ? []
        : candidates.filter((c) => isOrderTimeMatching(order.orderTime, c.orderTime, "minute"));
      const timeMatched = exactHit ?? (minuteHits.length === 1 ? minuteHits[0] : null);

      if (timeMatched) {
        if (timeMatched.cancelled) {
          return markUnverifiedPending({
            isCancelled: true,
            portalStatus: timeMatched.portalStatus,
            portalNickname: timeMatched.portalNickname,
            reason: `Đơn trên hệ thống đang ở trạng thái "${timeMatched.portalStatus}" — không cộng tiền!`,
          });
        }
        if (timeMatched.existingPaid) {
          const isConfirmationBill =
            aiOrderStatus === "completed" ||
            (aiOrderStatus !== "under_review" && isPortalStatusCompleted(timeMatched.portalStatus));
          return markDuplicate({
            originalShortCode: timeMatched.existingPaid.short_code,
            isConfirmationBill,
            portalVerified: true,
            portalStatus: timeMatched.portalStatus,
            portalNickname: timeMatched.portalNickname,
          });
        }
        // Case 3 (or Case 1 with timestamp): Exact unpaid card matched!
        selectedCandidate = timeMatched;
      }
    }

    // Subcase B: No explicit creation-time match (e.g., confirmation screenshot lacks creation timestamp or shows completion time)
    if (!selectedCandidate) {
      const validCandidates = candidates.filter((c) => !c.cancelled);
      if (validCandidates.length === 0) {
        const firstCancelled = candidates[0];
        return markUnverifiedPending({
          isCancelled: true,
          portalStatus: firstCancelled?.portalStatus ?? result.portalStatus,
          portalNickname: firstCancelled?.portalNickname ?? result.portalNickname,
          reason: `Đơn trên hệ thống đang ở trạng thái "${firstCancelled?.portalStatus || result.portalStatus}" — không cộng tiền!`,
        });
      }

      const paidCandidates = validCandidates.filter((c) => Boolean(c.existingPaid));
      const unpaidCandidates = validCandidates.filter((c) => !c.existingPaid);

      // Case 2: EVERY matching valid card on bigo.tv is ALREADY PAID in DB!
      if (unpaidCandidates.length === 0) {
        // CONTINUOUS WITHDRAWAL SAFETY GUARD:
        // If an idol withdraws the SAME amount twice back-to-back while bigo.tv still shows a stale DOM
        // loaded BEFORE this new bill arrived, the stale DOM only contains Card #1 (already paid!).
        // Request ONE fresh reload before EVER declaring duplicate on a non-confirmation bill!
        const orderCreatedMs = Date.parse(order.createdAt);
        const isStaleDom =
          typeof result.pageLoadedAtMs === "number" &&
          Number.isFinite(result.pageLoadedAtMs) &&
          Number.isFinite(orderCreatedMs) &&
          result.pageLoadedAtMs < orderCreatedMs + 1500;
        const paidCard = paidCandidates[0];
        const explicitTimeMatchedPaid = Boolean(
          order.orderTime?.trim() &&
            paidCandidates.some(
              (c) =>
                isOrderTimeMatching(order.orderTime, c.orderTime, "exact") ||
                isOrderTimeMatching(order.orderTime, c.orderTime, "minute")
            )
        );
        if (isStaleDom && aiOrderStatus !== "completed" && !explicitTimeMatchedPaid) {
          return {
            order,
            entry: null,
            zaloReplyText: null,
            needsReload: true,
          };
        }
        const isConfirmationBill =
          aiOrderStatus === "completed" ||
          (aiOrderStatus !== "under_review" && isPortalStatusCompleted(paidCard.portalStatus));
        return markDuplicate({
          originalShortCode: paidCard.existingPaid!.short_code,
          isConfirmationBill,
          portalVerified: true,
          portalStatus: paidCard.portalStatus,
          portalNickname: paidCard.portalNickname,
        });
      }

      // Guard against infinite-scroll pagination blindspot: also check SQLite for recent (72h) already-paid
      // orders for the same (bigoId, usdAmount) in this group that may have scrolled off page 1 of bigo.tv!
      const seenPaidKeys = new Set(paidCandidates.map((c) => c.portalOrderKey));
      const extraRecentPaid = this.findRecentApprovedOrders({
        bigoId: unpaidCandidates[0].bigoId,
        usdAmount: unpaidCandidates[0].usdAmount,
        excludeOrderId: order.id,
        groupId: group.id,
        withinDays: 3,
      }).filter((r) => !r.portal_order_key || !seenPaidKeys.has(r.portal_order_key));

      // Case 4 (AMBIGUOUS): BOTH already-paid order(s) AND unpaid card(s) exist for the same ID + USD,
      // AND this screenshot lacks a matching creation timestamp! Hold in 'pending' for ADM confirmation.
      if (paidCandidates.length + extraRecentPaid.length > 0) {
        const refPaid = paidCandidates[0]
          ? {
              shortCode: paidCandidates[0].existingPaid!.short_code,
              orderTime: paidCandidates[0].orderTime || paidCandidates[0].existingPaid!.order_time,
            }
          : {
              shortCode: extraRecentPaid[0].short_code,
              orderTime: extraRecentPaid[0].order_time,
            };
        const refUnpaid = unpaidCandidates[0];
        const paidTimeSuffix = refPaid.orderTime ? ` lúc ${refPaid.orderTime}` : "";
        const unpaidTimeSuffix = refUnpaid.orderTime ? `lúc ${refUnpaid.orderTime}` : "mới trên Bigo";
        const ambigReason = `Nghi trùng bill xác nhận: có cả đơn đã tính (#${refPaid.shortCode}${paidTimeSuffix}) và đơn chưa tính (${unpaidTimeSuffix}) cùng $${formatUsdAmount(refUnpaid.usdAmount)}, nhưng ảnh không khớp giờ đặt đơn.`;

        this.db
          .prepare(
            `UPDATE bigo_withdraw_orders
             SET status = 'pending', portal_verified = 0, portal_status = ?, portal_nickname = ?,
                 reject_reason = ?, verified_at = ?
             WHERE id = ?`
          )
          .run(
            refUnpaid.portalStatus ?? null,
            refUnpaid.portalNickname ?? null,
            ambigReason,
            now,
            order.id
          );

        this.ledger.addLog(
          "warn",
          "bigo.withdraw_ambiguous_duplicate",
          `Đơn #${order.shortCode} (${refUnpaid.bigoId} - $${formatUsdAmount(refUnpaid.usdAmount)}): ${ambigReason}`,
          group.id
        );

        return {
          order: this.getOrderByIdOrCode(order.id)!,
          entry: null,
          zaloReplyText:
            `⚠️ Phát hiện trên web Bigo có cả đơn đã tính (#${refPaid.shortCode}${paidTimeSuffix}) và đơn chưa tính (${unpaidTimeSuffix}) cùng $${formatUsdAmount(refUnpaid.usdAmount)} của ${refUnpaid.bigoId}, nhưng ảnh này không rõ giờ đặt đơn (#${order.shortCode}).\n` +
            `👉 Nếu là đơn mới ADM gõ "duyet ${order.shortCode}", nếu là ảnh xác nhận lại đơn cũ thì gõ "huy ${order.shortCode}".`,
        };
      }

      // Case 1: Unambiguous brand-new unpaid card (including idols who confirmed FIRST and sent for the 1st time!)
      selectedCandidate = unpaidCandidates[0];
    }

    const verifiedBigoId = selectedCandidate.bigoId;
    const verifiedUsd = selectedCandidate.usdAmount;
    const verifiedBeans = selectedCandidate.beansAmount;
    const verifiedOrderTime = selectedCandidate.orderTime || order.orderTime;
    const verifiedPortalStatus = selectedCandidate.portalStatus;
    const verifiedPortalNickname = selectedCandidate.portalNickname;
    const portalOrderKey = selectedCandidate.portalOrderKey;

    // Resolve authoritative bean rate right at settlement time!
    const rateInfo = this.resolveEffectiveBeanRate(group, verifiedUsd);
    if (!rateInfo || rateInfo.rateVnd <= 0) {
      this.db
        .prepare(
          `UPDATE bigo_withdraw_orders
           SET status = 'pending', portal_verified = 1, portal_status = ?, portal_nickname = ?,
               reject_reason = 'Chưa có bảng rate đậu hợp lệ', verified_at = ?
           WHERE id = ?`
        )
        .run(verifiedPortalStatus ?? null, verifiedPortalNickname ?? null, now, order.id);
      return {
        order: this.getOrderByIdOrCode(order.id)!,
        entry: null,
        zaloReplyText: `⚠️ Đã thấy đơn rút đậu ${verifiedBigoId} ($${formatUsdAmount(verifiedUsd)}) trên Bigo nhưng nhóm chưa có rate đậu! Hãy cài "@Bot rate đậu 25000" rồi gõ "duyet ${order.shortCode}".`,
      };
    }

    const rateUsed = rateInfo.rateVnd;
    const vndAmount = Math.round(verifiedUsd * rateUsed);

    let createdEntry: LedgerEntry;
    this.db.exec("BEGIN");
    try {
      createdEntry = this.ledger.addEntry({
        groupId: group.id,
        entryType: "bean_withdraw",
        kcAmount: 0,
        rateUsed,
        vndDelta: vndAmount,
        note: `Rút đậu ${verifiedBigoId} ($${formatUsdAmount(verifiedUsd)} x ${formatNumber(rateUsed)}) | #${order.shortCode}`,
        createdByZaloId: order.senderZaloId,
        createdByName: `${order.senderName} (Bigo)`,
        sourceMessageId: order.sourceMessageId,
      });

      this.db
        .prepare(
          `UPDATE bigo_withdraw_orders
           SET bigo_id = ?, beans_amount = ?, usd_amount = ?, order_time = ?,
               rate_used = ?, vnd_amount = ?,
               portal_status = ?, portal_nickname = ?, portal_verified = 1, portal_order_key = ?,
               status = 'approved', reject_reason = NULL, ledger_entry_id = ?, reviewed_by = 'Bigo Auto-Verify', verified_at = ?
           WHERE id = ?`
        )
        .run(
          verifiedBigoId,
          verifiedBeans,
          verifiedUsd,
          verifiedOrderTime ?? null,
          rateUsed,
          vndAmount,
          verifiedPortalStatus ?? null,
          verifiedPortalNickname ?? null,
          portalOrderKey,
          createdEntry.id,
          now,
          order.id
        );

      // Auto-supersede any older unverified blurry 'pending' copies of this exact order in the same group
      // so Dashboard stays clean and Admin never accidentally approves a superseded blurry copy twice!
      this.db
        .prepare(
          `UPDATE bigo_withdraw_orders
           SET status = 'rejected',
               reject_reason = ?,
               reviewed_by = 'Auto-Replaced',
               verified_at = ?
           WHERE id != ? AND group_id = ? AND status = 'pending'
             AND ABS(usd_amount - ?) < 0.01
             AND (LOWER(bigo_id) = LOWER(?) OR (? IS NOT NULL AND order_time = ?))`
        )
        .run(
          `Đã tự thay thế bằng ảnh rõ nét đã duyệt #${order.shortCode}`,
          now,
          order.id,
          group.id,
          verifiedUsd,
          verifiedBigoId,
          verifiedOrderTime ?? null,
          verifiedOrderTime ?? null
        );

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    this.ledger.addLog(
      "info",
      "bigo.withdraw_verified",
      `Đã đối chiếu web Bigo đơn #${order.shortCode}: ${verifiedBigoId} ($${formatUsdAmount(verifiedUsd)} x ${formatNumber(rateUsed)} = +${formatNumber(vndAmount)} đ) [${verifiedPortalStatus || "OK"}]`,
      group.id
    );

    const zaloReplyText = this.formatApprovedReplyText({
      bigoId: verifiedBigoId,
      usdAmount: verifiedUsd,
      rateUsed,
      vndAmount,
      balanceAfter: createdEntry.balanceAfter,
    });

    return {
      order: this.getOrderByIdOrCode(order.id)!,
      entry: createdEntry,
      zaloReplyText,
    };
  }

  public reviewOrderManual(
    idOrCode: string,
    params: {
      groupId?: string;
      status: "approved" | "rejected";
      reviewerName: string;
    }
  ): {
    order: BigoWithdrawOrder;
    entry: LedgerEntry | null;
    zaloReplyText: string | null;
  } | null {
    const order = this.getOrderByIdOrCode(idOrCode, params.groupId);
    if (!order) return null;

    if (params.status === "rejected") {
      if (order.status === "approved") {
        throw new Error(`Đơn rút đậu #${order.shortCode} đã duyệt rồi, hãy dùng lệnh xóa dòng sổ để hoàn tác.`);
      }
      if (order.status === "duplicate") {
        throw new Error(`Đơn rút đậu #${order.shortCode} đã được đánh dấu trùng trước đó (không cộng tiền).`);
      }
      this.db
        .prepare(
          "UPDATE bigo_withdraw_orders SET status = 'rejected', reviewed_by = ?, verified_at = ? WHERE id = ?"
        )
        .run(params.reviewerName, new Date().toISOString(), order.id);
      this.ledger.addLog(
        "warn",
        "bigo.withdraw_rejected",
        `${params.reviewerName} từ chối đơn rút đậu #${order.shortCode} (${order.bigoId} - $${formatUsdAmount(order.usdAmount)})`,
        order.groupId
      );
      return {
        order: this.getOrderByIdOrCode(order.id)!,
        entry: null,
        zaloReplyText: `❌ Đã hủy bill rút đậu #${order.shortCode} (${order.bigoId} — $${formatUsdAmount(order.usdAmount)})`,
      };
    }

    // Manual approval
    if (order.status === "approved") {
      throw new Error(`Đơn rút đậu #${order.shortCode} đã được duyệt trước đó.`);
    }
    if (order.status === "duplicate") {
      throw new Error(`Đơn rút đậu #${order.shortCode} là bill xác nhận trùng đơn đã tính tiền — không thể duyệt lại.`);
    }
    const group = this.ledger.getGroupById(order.groupId);
    if (!group) throw new Error("Không tìm thấy nhóm Zalo.");

    const rateInfo = this.resolveEffectiveBeanRate(group, order.usdAmount);
    if (!rateInfo) {
      throw new Error("Nhóm chưa có rate đậu hợp lệ.");
    }
    const rateUsed = rateInfo.rateVnd;
    const vndAmount = Math.round(order.usdAmount * rateUsed);
    let portalOrderKey = buildBigoPortalOrderKey({
      bigoId: order.bigoId,
      usdAmount: order.usdAmount,
      orderTime: order.orderTime,
      beansAmount: order.beansAmount,
    });
    const colliding = this.db
      .prepare("SELECT short_code FROM bigo_withdraw_orders WHERE portal_order_key = ? AND id != ? LIMIT 1")
      .get(portalOrderKey, order.id) as { short_code: string } | undefined;
    if (colliding) {
      if (order.orderTime?.trim()) {
        throw new Error(
          `Đơn rút đậu #${order.shortCode} trùng thời gian đặt đơn với đơn đã duyệt #${colliding.short_code}.`
        );
      }
      // Safe unique key when ADM manually approves a timestamp-less pending order (e.g. resolving Case 4)
      portalOrderKey = `${portalOrderKey}|manual:${order.shortCode}`;
    }
    const now = new Date().toISOString();

    let createdEntry: LedgerEntry;
    this.db.exec("BEGIN");
    try {
      createdEntry = this.ledger.addEntry({
        groupId: group.id,
        entryType: "bean_withdraw",
        kcAmount: 0,
        rateUsed,
        vndDelta: vndAmount,
        note: `Rút đậu ${order.bigoId} ($${formatUsdAmount(order.usdAmount)} x ${formatNumber(rateUsed)}) | #${order.shortCode} (${params.reviewerName})`,
        createdByZaloId: order.senderZaloId,
        createdByName: params.reviewerName,
        sourceMessageId: order.sourceMessageId,
      });

      this.db
        .prepare(
          `UPDATE bigo_withdraw_orders
           SET rate_used = ?, vnd_amount = ?, status = 'approved',
               portal_order_key = COALESCE(portal_order_key, ?),
               ledger_entry_id = ?, reviewed_by = ?, verified_at = ?
           WHERE id = ?`
        )
        .run(rateUsed, vndAmount, portalOrderKey, createdEntry.id, params.reviewerName, now, order.id);

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    this.ledger.addLog(
      "info",
      "bigo.withdraw_manual_approved",
      `${params.reviewerName} duyệt thủ công đơn rút đậu #${order.shortCode} (${order.bigoId}: $${formatUsdAmount(order.usdAmount)} x ${formatNumber(rateUsed)} = +${formatNumber(vndAmount)} đ)`,
      group.id
    );

    const zaloReplyText = this.formatApprovedReplyText({
      bigoId: order.bigoId,
      usdAmount: order.usdAmount,
      rateUsed,
      vndAmount,
      balanceAfter: createdEntry.balanceAfter,
    });

    return {
      order: this.getOrderByIdOrCode(order.id)!,
      entry: createdEntry,
      zaloReplyText,
    };
  }

  // ==================== UNIFIED "🫘" BEAN RATE SYNC & ANTI-SPAM BROADCAST QUEUE ====================

  public countBeanEmojiGroups(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM groups WHERE name LIKE '%🫘%'")
      .get() as { cnt: number };
    return Number(row?.cnt ?? 0);
  }

  private mapBroadcastJob(row: Record<string, unknown>): BeanRateBroadcastJob {
    const jobId = String(row.id);
    const counts = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent_cnt,
           SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_cnt,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_cnt
         FROM bean_rate_broadcast_items WHERE job_id = ?`
      )
      .get(jobId) as { sent_cnt: number | null; pending_cnt: number | null; failed_cnt: number | null };

    const failedRows = this.db
      .prepare(
        "SELECT group_name, last_error FROM bean_rate_broadcast_items WHERE job_id = ? AND status = 'failed' ORDER BY created_at ASC LIMIT 25"
      )
      .all(jobId) as Array<{ group_name: string; last_error: string | null }>;

    let tiers: BeanRateTier[] = [];
    try {
      tiers = JSON.parse(String(row.tiers_json || "[]")) as BeanRateTier[];
    } catch {
      tiers = [];
    }

    return {
      id: jobId,
      rawMessage: String(row.raw_message),
      tiers,
      requestedByZaloId: String(row.requested_by_zalo_id),
      requestedByName: String(row.requested_by_name),
      notifyThreadId: row.notify_thread_id ? String(row.notify_thread_id) : null,
      totalGroups: Number(row.total_groups ?? 0),
      sentCount: Number(counts?.sent_cnt ?? 0),
      pendingCount: Number(counts?.pending_cnt ?? 0),
      failedCount: Number(counts?.failed_cnt ?? 0),
      status: String(row.status) as BeanBroadcastJobStatus,
      createdAt: String(row.created_at),
      completedAt: row.completed_at ? String(row.completed_at) : null,
      failedItems: failedRows.map((r) => ({
        groupName: String(r.group_name),
        lastError: r.last_error ? String(r.last_error) : null,
      })),
    };
  }

  private mapBroadcastItem(row: Record<string, unknown>): BeanRateBroadcastItem {
    return {
      id: String(row.id),
      jobId: String(row.job_id),
      groupId: String(row.group_id),
      zaloGroupId: String(row.zalo_group_id),
      groupName: String(row.group_name),
      messageText: String(row.message_text),
      status: String(row.status) as BeanBroadcastItemStatus,
      attempts: Number(row.attempts ?? 0),
      lastError: row.last_error ? String(row.last_error) : null,
      sentAt: row.sent_at ? String(row.sent_at) : null,
      createdAt: String(row.created_at),
    };
  }

  public getBroadcastJobById(jobId: string): BeanRateBroadcastJob | null {
    const row = this.db
      .prepare("SELECT * FROM bean_rate_broadcast_jobs WHERE id = ?")
      .get(jobId) as Record<string, unknown> | undefined;
    return row ? this.mapBroadcastJob(row) : null;
  }

  public getLatestBroadcastJob(): BeanRateBroadcastJob | null {
    const row = this.db
      .prepare("SELECT * FROM bean_rate_broadcast_jobs ORDER BY created_at DESC LIMIT 1")
      .get() as Record<string, unknown> | undefined;
    return row ? this.mapBroadcastJob(row) : null;
  }

  /**
   * Atomically updates the single unified bean rate table for ALL "🫘" groups (zero missed groups,
   * zero per-group drift!) and creates a durable SQLite staggered broadcast job (10-30s per group).
   */
  public startBeanRateBroadcast(params: {
    rawMessage: string;
    tiers: BeanRateTier[];
    requestedByZaloId: string;
    requestedByName: string;
    notifyThreadId?: string | null;
    skipOwnerCheck?: boolean;
  }): { job: BeanRateBroadcastJob; updatedGroupsCount: number } {
    if (!params.skipOwnerCheck && !this.ledger.isOwner(params.requestedByZaloId)) {
      throw new Error("Chỉ ADM Chủ chốt (Nguyễn Duy Tùng, Lê Diễm Nhi) mới có quyền cập nhật rate rút đậu.");
    }

    // Strip any accidental copy-pasted broadcast header line ("Đã cập nhập/nhật rate cho ...") so it never doubles!
    const cleanRaw = params.rawMessage
      .trim()
      .replace(/^(?:✅\s*)?đã\s+cập\s+nh[ậa][pt]\s+rate\s+cho\s+[^\r\n]+(?:\r?\n)+/i, "")
      .trim();
    if (!cleanRaw || !Array.isArray(params.tiers) || params.tiers.length === 0) {
      throw new Error("Bảng rate rút đậu không hợp lệ.");
    }

    const beanGroups = this.db
      .prepare(
        "SELECT id, zalo_group_id, name FROM groups WHERE name LIKE '%🫘%' ORDER BY name ASC"
      )
      .all() as Array<{ id: string; zalo_group_id: string; name: string }>;

    const jobId = crypto.randomUUID();
    const now = new Date().toISOString();
    const tiersJson = JSON.stringify(params.tiers);

    this.db.exec("BEGIN");
    try {
      // 1. Update global unified bean rate table (Single Source of Truth for ALL "🫘" groups!)
      this.config.setDefaultBeanRateTiers(params.tiers);

      // 2. Atomically unify EVERY existing "🫘" group in DB (clear any stale flat bean_rate so ZERO drift!)
      this.db
        .prepare(
          "UPDATE groups SET bean_rate = 0, bean_rate_tiers_json = ?, updated_at = ? WHERE name LIKE '%🫘%'"
        )
        .run(tiersJson, now);

      // 3. Supersede any older still-running broadcast so outdated rates are NEVER sent after a new one!
      this.db
        .prepare(
          "UPDATE bean_rate_broadcast_items SET status = 'cancelled' WHERE status = 'pending' AND job_id IN (SELECT id FROM bean_rate_broadcast_jobs WHERE status = 'running')"
        )
        .run();
      this.db
        .prepare(
          "UPDATE bean_rate_broadcast_jobs SET status = 'cancelled', completed_at = ? WHERE status = 'running'"
        )
        .run(now);

      // 4. Insert durable broadcast job + 1 item per "🫘" group (exact requested format!)
      const initialJobStatus: BeanBroadcastJobStatus =
        beanGroups.length > 0 ? "running" : "completed";
      this.db
        .prepare(
          `INSERT INTO bean_rate_broadcast_jobs (
            id, raw_message, tiers_json, requested_by_zalo_id, requested_by_name,
            notify_thread_id, total_groups, status, created_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          jobId,
          cleanRaw,
          tiersJson,
          params.requestedByZaloId,
          params.requestedByName,
          params.notifyThreadId ?? null,
          beanGroups.length,
          initialJobStatus,
          now,
          beanGroups.length === 0 ? now : null
        );

      const insItem = this.db.prepare(
        `INSERT INTO bean_rate_broadcast_items (
          id, job_id, group_id, zalo_group_id, group_name, message_text,
          status, attempts, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?)`
      );
      for (const g of beanGroups) {
        const messageText = `Đã cập nhập rate cho "${g.name}"\n${cleanRaw}`;
        insItem.run(crypto.randomUUID(), jobId, g.id, g.zalo_group_id, g.name, messageText, now);
      }

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    this.ledger.addLog(
      "info",
      "bigo.rate_broadcast_started",
      `${params.requestedByName} cập nhật đồng bộ bảng rate rút đậu (${params.tiers.length} bậc) cho toàn bộ ${beanGroups.length} nhóm 🫘 — bắt đầu gửi lần lượt (10–30s/nhóm).`
    );

    return {
      job: this.getBroadcastJobById(jobId)!,
      updatedGroupsCount: beanGroups.length,
    };
  }

  public getNextPendingBroadcastItem(): {
    job: BeanRateBroadcastJob;
    item: BeanRateBroadcastItem;
  } | null {
    const activeJobRow = this.db
      .prepare(
        "SELECT * FROM bean_rate_broadcast_jobs WHERE status = 'running' ORDER BY created_at DESC LIMIT 1"
      )
      .get() as Record<string, unknown> | undefined;
    if (!activeJobRow) return null;

    const jobId = String(activeJobRow.id);
    const itemRow = this.db
      .prepare(
        `SELECT * FROM bean_rate_broadcast_items
         WHERE job_id = ? AND status = 'pending'
         ORDER BY attempts ASC, created_at ASC, rowid ASC
         LIMIT 1`
      )
      .get(jobId) as Record<string, unknown> | undefined;

    if (!itemRow) {
      // No pending items left -> finalize job cleanly
      this.db
        .prepare(
          "UPDATE bean_rate_broadcast_jobs SET status = 'completed', completed_at = ? WHERE id = ? AND status = 'running'"
        )
        .run(new Date().toISOString(), jobId);
      return null;
    }

    return {
      job: this.mapBroadcastJob(activeJobRow),
      item: this.mapBroadcastItem(itemRow),
    };
  }

  public markBroadcastItemSent(itemId: string): {
    jobCompleted: boolean;
    job: BeanRateBroadcastJob | null;
  } {
    const row = this.db
      .prepare("SELECT job_id FROM bean_rate_broadcast_items WHERE id = ?")
      .get(itemId) as { job_id: string } | undefined;
    if (!row) return { jobCompleted: false, job: null };

    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE bean_rate_broadcast_items SET status = 'sent', attempts = attempts + 1, last_error = NULL, sent_at = ? WHERE id = ?"
      )
      .run(now, itemId);

    const remaining = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM bean_rate_broadcast_items WHERE job_id = ? AND status = 'pending'"
      )
      .get(row.job_id) as { cnt: number };

    let jobCompleted = false;
    if (Number(remaining?.cnt ?? 0) === 0) {
      this.db
        .prepare(
          "UPDATE bean_rate_broadcast_jobs SET status = 'completed', completed_at = ? WHERE id = ? AND status = 'running'"
        )
        .run(now, row.job_id);
      jobCompleted = true;
    }

    return { jobCompleted, job: this.getBroadcastJobById(row.job_id) };
  }

  public markBroadcastItemFailed(
    itemId: string,
    errorMsg: string
  ): { permanentFail: boolean; jobCompleted: boolean; job: BeanRateBroadcastJob | null } {
    const row = this.db
      .prepare("SELECT job_id, attempts FROM bean_rate_broadcast_items WHERE id = ?")
      .get(itemId) as { job_id: string; attempts: number } | undefined;
    if (!row) return { permanentFail: false, jobCompleted: false, job: null };

    const nextAttempts = Number(row.attempts ?? 0) + 1;
    const permanentFail = nextAttempts >= 3;
    const nextStatus: BeanBroadcastItemStatus = permanentFail ? "failed" : "pending";
    const now = new Date().toISOString();

    this.db
      .prepare(
        "UPDATE bean_rate_broadcast_items SET status = ?, attempts = ?, last_error = ? WHERE id = ?"
      )
      .run(nextStatus, nextAttempts, errorMsg.slice(0, 300), itemId);

    const remaining = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM bean_rate_broadcast_items WHERE job_id = ? AND status = 'pending'"
      )
      .get(row.job_id) as { cnt: number };

    let jobCompleted = false;
    if (Number(remaining?.cnt ?? 0) === 0) {
      this.db
        .prepare(
          "UPDATE bean_rate_broadcast_jobs SET status = 'completed', completed_at = ? WHERE id = ? AND status = 'running'"
        )
        .run(now, row.job_id);
      jobCompleted = true;
    }

    return { permanentFail, jobCompleted, job: this.getBroadcastJobById(row.job_id) };
  }

  public cancelBroadcastJob(jobId: string): BeanRateBroadcastJob | null {
    const existing = this.getBroadcastJobById(jobId);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          "UPDATE bean_rate_broadcast_items SET status = 'cancelled' WHERE job_id = ? AND status = 'pending'"
        )
        .run(jobId);
      this.db
        .prepare(
          "UPDATE bean_rate_broadcast_jobs SET status = 'cancelled', completed_at = ? WHERE id = ?"
        )
        .run(now, jobId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    this.ledger.addLog("warn", "bigo.rate_broadcast_cancelled", `Đã dừng đợt gửi bảng rate rút đậu #${jobId.slice(0, 8)}.`);
    return this.getBroadcastJobById(jobId);
  }

  public retryFailedBroadcastItems(jobId: string): BeanRateBroadcastJob | null {
    const existing = this.getBroadcastJobById(jobId);
    if (!existing) return null;
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          "UPDATE bean_rate_broadcast_items SET status = 'pending', attempts = 0, last_error = NULL WHERE job_id = ? AND status = 'failed'"
        )
        .run(jobId);
      this.db
        .prepare(
          "UPDATE bean_rate_broadcast_jobs SET status = 'running', completed_at = NULL WHERE id = ?"
        )
        .run(jobId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.getBroadcastJobById(jobId);
  }

  // ==================== UNCONFIRMED ORDER REMINDER ("Hóa đơn chưa được xác nhận") ====================

  public onUnconfirmedQueueReady(listener: () => void): () => void {
    this.unconfirmedQueueWaiters.add(listener);
    return () => this.unconfirmedQueueWaiters.delete(listener);
  }

  private notifyUnconfirmedQueueWaiters(): void {
    for (const wake of Array.from(this.unconfirmedQueueWaiters)) {
      try {
        wake();
      } catch {
        // ignore
      }
    }
  }

  public requestManualUnconfirmedScan(): void {
    this.manualUnconfirmedScanRequestedAtMs = Date.now();
  }

  public recordAutoFollowUpResult(params: {
    actionType?: "official_review" | "confirm_payment" | "confirm_unaccepted";
    bigoId: string;
    usdAmount: number;
    beansAmount?: number | null;
    orderTime?: string | null;
    portalOrderKey?: string | null;
    portalNickname?: string | null;
    succeeded: boolean;
    alreadyClaimed?: boolean;
    detail?: string | null;
  }): void {
    const actionType =
      params.actionType === "confirm_payment"
        ? "confirm_payment"
        : params.actionType === "confirm_unaccepted"
          ? "confirm_unaccepted"
          : "official_review";
    const cleanId = String(params.bigoId || "").trim();
    const usd = Number(params.usdAmount || 0);
    const timePart = params.orderTime?.trim() ? ` • ${params.orderTime.trim()}` : "";
    const nickPart = params.portalNickname?.trim() ? ` (${params.portalNickname.trim()})` : "";
    const baseKey =
      params.portalOrderKey?.trim() ||
      buildBigoPortalOrderKey({
        bigoId: cleanId,
        usdAmount: usd,
        orderTime: params.orderTime,
        beansAmount: params.beansAmount,
      });
    // Namespace claim keys by stage ("<key>", "pay::<key>", "unacc::<key>") so state transitions
    // across Bigo order stages NEVER block subsequent stage actions!
    const dbKey =
      actionType === "confirm_payment"
        ? baseKey && !baseKey.startsWith("pay::")
          ? `pay::${baseKey}`
          : baseKey
        : actionType === "confirm_unaccepted"
          ? baseKey && !baseKey.startsWith("unacc::")
            ? `unacc::${baseKey}`
            : baseKey
          : baseKey;
    const nowIso = new Date().toISOString();

    if (actionType === "confirm_payment" || actionType === "confirm_unaccepted") {
      const isUnaccepted = actionType === "confirm_unaccepted";
      if (params.succeeded) {
        this.lastAutoPayConfirmAtMs = Date.now();
        if (dbKey) {
          this.db
            .prepare(
              `INSERT INTO bigo_official_review_claims (
                portal_order_key, bigo_id, usd_amount, order_time, status, claimed_at
              ) VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(portal_order_key) DO UPDATE SET status = excluded.status, claimed_at = excluded.claimed_at`
            )
            .run(
              dbKey,
              cleanId,
              usd,
              params.orderTime?.trim() || null,
              isUnaccepted ? "unaccepted_confirmed" : "payment_confirmed",
              nowIso
            );
        }
        this.ledger.addLog(
          "info",
          isUnaccepted ? "bigo.auto_confirm_unaccepted_done" : "bigo.auto_confirm_payment_done",
          isUnaccepted
            ? `Đã tự bấm "Xác nhận → Tôi đã đọc và đồng ý → Xác nhận" cho đơn Không nhận đơn đặt: ${cleanId}${nickPart} — $${formatUsdAmount(usd)}${timePart}`
            : `Đã tự bấm "Xác nhận thanh toán → Tôi đã đọc và đồng ý → Xác nhận" cho đơn Chưa thanh toán: ${cleanId}${nickPart} — $${formatUsdAmount(usd)}${timePart}`
        );
      } else {
        this.ledger.addLog(
          "warn",
          isUnaccepted ? "bigo.auto_confirm_unaccepted_failed" : "bigo.auto_confirm_payment_failed",
          isUnaccepted
            ? `Chưa bấm được xác nhận cho đơn Không nhận đơn đặt ${cleanId}${nickPart} ($${formatUsdAmount(usd)}${timePart}): ${params.detail?.trim() || "chưa rõ nguyên nhân"}`
            : `Chưa bấm được "Xác nhận thanh toán" cho ${cleanId}${nickPart} ($${formatUsdAmount(usd)}${timePart}): ${params.detail?.trim() || "chưa rõ nguyên nhân"}`
        );
      }
      return;
    }

    if (params.alreadyClaimed) {
      if (dbKey) {
        this.db
          .prepare(
            `INSERT INTO bigo_official_review_claims (
              portal_order_key, bigo_id, usd_amount, order_time, status, claimed_at
            ) VALUES (?, ?, ?, ?, 'already_claimed', ?)
            ON CONFLICT(portal_order_key) DO UPDATE SET status = 'already_claimed', claimed_at = excluded.claimed_at`
          )
          .run(dbKey, cleanId, usd, params.orderTime?.trim() || null, nowIso);
      }
      this.ledger.addLog(
        "info",
        "bigo.auto_followup_already_claimed",
        `Đơn Chờ đánh giá chính thức đã được nhận trước đó ("Đã nhận đơn đặt"): ${cleanId}${nickPart} — $${formatUsdAmount(usd)}${timePart} (bỏ qua vĩnh viễn)`
      );
      return;
    }

    if (params.succeeded) {
      this.lastAutoFollowUpAtMs = Date.now();
      if (dbKey) {
        this.db
          .prepare(
            `INSERT INTO bigo_official_review_claims (
              portal_order_key, bigo_id, usd_amount, order_time, status, claimed_at
            ) VALUES (?, ?, ?, ?, 'claimed', ?)
            ON CONFLICT(portal_order_key) DO UPDATE SET status = 'claimed', claimed_at = excluded.claimed_at`
          )
          .run(dbKey, cleanId, usd, params.orderTime?.trim() || null, nowIso);
      }
      this.ledger.addLog(
        "info",
        "bigo.auto_followup_done",
        `Đã tự bấm "Từ mình theo dõi → Xác nhận" cho đơn Chờ đánh giá chính thức: ${cleanId}${nickPart} — $${formatUsdAmount(usd)}${timePart}`
      );
    } else {
      this.ledger.addLog(
        "warn",
        "bigo.auto_followup_failed",
        `Chưa bấm được "Từ mình theo dõi → Xác nhận" cho ${cleanId}${nickPart} ($${formatUsdAmount(usd)}${timePart}): ${params.detail?.trim() || "chưa rõ nguyên nhân"}`
      );
    }
  }

  public listClaimedFollowUpKeys(days = 45): string[] {
    const cutoffIso = new Date(Date.now() - days * 24 * 60 * 60_000).toISOString();
    const rows = this.db
      .prepare(
        `SELECT portal_order_key FROM bigo_official_review_claims
         WHERE claimed_at >= ?
         ORDER BY claimed_at DESC
         LIMIT 500`
      )
      .all(cutoffIso) as Array<{ portal_order_key: string }>;
    return rows.map((r) => r.portal_order_key);
  }

  public getUnconfirmedScanHint(nowDate = new Date()): {
    reminderEnabled: boolean;
    autoFollowUpOfficialReview: boolean;
    autoConfirmUnpaidOrder: boolean;
    autoFollowUpSince: string;
    claimedFollowUpKeys: string[];
    withinQuietHours: boolean;
    hasForceRequests: boolean;
    hasPrevMonthForceRequests: boolean;
    manualScanRequested: boolean;
    hasPrevMonthPending: boolean;
    lastSyncAt: string | null;
    lastAutoFollowUpAt: string | null;
    lastAutoPayConfirmAt: string | null;
    pendingQueueCount: number;
  } {
    this.pruneUnactionableForceReminders(nowDate.getTime());
    const cfg = this.config.getBigoUnconfirmedReminderConfig();
    const curMonthPrefix = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, "0")}`;
    const activeForceRows = this.db
      .prepare(
        `SELECT r.order_time
         FROM bigo_unconfirmed_reminders r
         INNER JOIN groups g ON g.id = r.group_id AND g.is_active = 1
         WHERE r.status = 'tracking'
           AND r.force_remind_requested_at IS NOT NULL
           AND r.bigo_order_id IS NOT NULL
           AND TRIM(r.bigo_order_id) != ''
           AND r.group_id IS NOT NULL
           AND TRIM(r.group_id) != ''
           AND r.zalo_group_id IS NOT NULL
           AND TRIM(r.zalo_group_id) != ''
           AND NOT EXISTS (
             SELECT 1 FROM bigo_unconfirmed_queue q
             WHERE q.status = 'pending' AND q.group_id = r.group_id
           )`
      )
      .all() as Array<{ order_time: string | null }>;
    const hasForceRequests = activeForceRows.length > 0;
    const hasPrevMonthForceRequests = activeForceRows.some((row) => {
      const normalized = String(row.order_time || "")
        .trim()
        .replace(/[./]/g, "-")
        .slice(0, 7);
      return /^\d{4}-\d{2}$/.test(normalized) && normalized < curMonthPrefix;
    });
    const queueRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM bigo_unconfirmed_queue WHERE status = 'pending'")
      .get() as { cnt: number };
    const prevPendingRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM bigo_unconfirmed_reminders
         WHERE status IN ('tracking', 'maxed_out')
           AND order_time IS NOT NULL
           AND TRIM(order_time) != ''
           AND SUBSTR(REPLACE(REPLACE(TRIM(order_time), '.', '-'), '/', '-'), 1, 7) < ?`
      )
      .get(curMonthPrefix) as { cnt: number };
    const manualScanRequested =
      this.manualUnconfirmedScanRequestedAtMs > 0 &&
      this.manualUnconfirmedScanRequestedAtMs > this.lastUnconfirmedSyncAtMs;
    return {
      reminderEnabled: cfg.enabled,
      autoFollowUpOfficialReview: cfg.autoFollowUpOfficialReview,
      autoConfirmUnpaidOrder: cfg.autoConfirmUnpaidOrder,
      autoFollowUpSince: cfg.autoFollowUpSince,
      claimedFollowUpKeys: this.listClaimedFollowUpKeys(45),
      withinQuietHours: isWithinQuietHours(nowDate, cfg),
      hasForceRequests,
      hasPrevMonthForceRequests,
      manualScanRequested,
      hasPrevMonthPending: nowDate.getDate() <= 15 || Number(prevPendingRow?.cnt ?? 0) > 0,
      lastSyncAt:
        this.lastUnconfirmedSyncAtMs > 0
          ? new Date(this.lastUnconfirmedSyncAtMs).toISOString()
          : null,
      lastAutoFollowUpAt:
        this.lastAutoFollowUpAtMs > 0
          ? new Date(this.lastAutoFollowUpAtMs).toISOString()
          : null,
      lastAutoPayConfirmAt:
        this.lastAutoPayConfirmAtMs > 0
          ? new Date(this.lastAutoPayConfirmAtMs).toISOString()
          : null,
      pendingQueueCount: Number(queueRow?.cnt ?? 0),
    };
  }

  private mapUnconfirmedRow(row: Record<string, unknown>): BigoUnconfirmedReminder {
    const rawImgPath = row.last_image_path ? String(row.last_image_path) : null;
    const imgBase = rawImgPath ? path.basename(rawImgPath) : null;
    return {
      portalOrderKey: String(row.portal_order_key),
      bigoOrderId: row.bigo_order_id ? String(row.bigo_order_id) : null,
      groupId: row.group_id ? String(row.group_id) : null,
      zaloGroupId: row.zalo_group_id ? String(row.zalo_group_id) : null,
      groupName: row.group_name ? String(row.group_name) : null,
      bigoId: String(row.bigo_id),
      portalNickname: row.portal_nickname ? String(row.portal_nickname) : null,
      beansAmount: Number(row.beans_amount ?? 0),
      usdAmount: Number(row.usd_amount ?? 0),
      orderTime: row.order_time ? String(row.order_time) : null,
      avatarUrl: row.avatar_url ? String(row.avatar_url) : null,
      portalStatus: String(row.portal_status ?? "Hóa đơn chưa được xác nhận"),
      status: String(row.status) as BigoUnconfirmedReminderStatus,
      firstSeenAt: String(row.first_seen_at),
      lastSeenAt: String(row.last_seen_at),
      reminderCount: Number(row.reminder_count ?? 0),
      lastRemindedAt: row.last_reminded_at ? String(row.last_reminded_at) : null,
      forceRemindRequestedAt: row.force_remind_requested_at
        ? String(row.force_remind_requested_at)
        : null,
      lastImageUrl: imgBase ? `/uploads/bigo-reminders/${imgBase}` : null,
      completedAt: row.completed_at ? String(row.completed_at) : null,
      updatedAt: String(row.updated_at),
    };
  }

  public listUnconfirmedReminders(options?: {
    status?: BigoUnconfirmedReminderStatus[];
    limit?: number;
  }): BigoUnconfirmedReminder[] {
    const limit = Math.min(200, Math.max(1, options?.limit ?? 80));
    const statuses = options?.status && options.status.length > 0 ? options.status : null;
    const where = statuses ? `WHERE status IN (${statuses.map(() => "?").join(",")})` : "";
    const args: Array<string | number> = statuses ? [...statuses, limit] : [limit];
    const rows = this.db
      .prepare(
        `SELECT * FROM bigo_unconfirmed_reminders ${where}
         ORDER BY CASE status WHEN 'tracking' THEN 0 WHEN 'maxed_out' THEN 1 WHEN 'dismissed' THEN 2 ELSE 3 END,
                  last_seen_at DESC
         LIMIT ?`
      )
      .all(...args) as Record<string, unknown>[];
    return rows.map((r) => this.mapUnconfirmedRow(r));
  }

  public dismissUnconfirmedReminder(portalOrderKey: string): BigoUnconfirmedReminder | null {
    const key = portalOrderKey.trim();
    const existing = this.db
      .prepare("SELECT * FROM bigo_unconfirmed_reminders WHERE portal_order_key = ? LIMIT 1")
      .get(key) as Record<string, unknown> | undefined;
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE bigo_unconfirmed_reminders
         SET status = 'dismissed', force_remind_requested_at = NULL, updated_at = ?
         WHERE portal_order_key = ?`
      )
      .run(now, key);
    this.prunePendingQueueForClosedOrders();
    const updated = this.db
      .prepare("SELECT * FROM bigo_unconfirmed_reminders WHERE portal_order_key = ? LIMIT 1")
      .get(key) as Record<string, unknown>;
    return this.mapUnconfirmedRow(updated);
  }

  public requestImmediateReminder(portalOrderKey: string): BigoUnconfirmedReminder | null {
    const key = portalOrderKey.trim();
    const existing = this.db
      .prepare("SELECT * FROM bigo_unconfirmed_reminders WHERE portal_order_key = ? LIMIT 1")
      .get(key) as Record<string, unknown> | undefined;
    if (!existing) return null;
    if (!existing.bigo_order_id || !existing.group_id || !existing.zalo_group_id) {
      throw new Error("Đơn này chưa khớp với bill rút đậu nào đã gửi trong nhóm Zalo nên không thể tự nhắc.");
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE bigo_unconfirmed_reminders
         SET status = 'tracking', force_remind_requested_at = ?, updated_at = ?
         WHERE portal_order_key = ?`
      )
      .run(now, now, key);
    const updated = this.db
      .prepare("SELECT * FROM bigo_unconfirmed_reminders WHERE portal_order_key = ? LIMIT 1")
      .get(key) as Record<string, unknown>;
    return this.mapUnconfirmedRow(updated);
  }

  public markUnconfirmedCompletedByMatch(params: {
    bigoId: string;
    usdAmount: number;
    orderTime?: string | null;
  }): number {
    const rows = this.db
      .prepare(
        `SELECT portal_order_key, order_time FROM bigo_unconfirmed_reminders
         WHERE status IN ('tracking', 'maxed_out')
           AND LOWER(bigo_id) = LOWER(?)
           AND ABS(usd_amount - ?) < 0.01`
      )
      .all(params.bigoId.trim(), params.usdAmount) as Array<{
      portal_order_key: string;
      order_time: string | null;
    }>;
    if (rows.length === 0) return 0;

    const matched = params.orderTime?.trim()
      ? rows.filter(
          (r) =>
            isOrderTimeMatching(params.orderTime, r.order_time, "exact") ||
            isOrderTimeMatching(params.orderTime, r.order_time, "minute")
        )
      : rows.length === 1
        ? rows
        : [];
    if (matched.length === 0) return 0;

    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `UPDATE bigo_unconfirmed_reminders
       SET status = 'completed', force_remind_requested_at = NULL, completed_at = ?, updated_at = ?
       WHERE portal_order_key = ?`
    );
    for (const m of matched) {
      stmt.run(now, now, m.portal_order_key);
    }
    this.prunePendingQueueForClosedOrders();
    return matched.length;
  }

  private prunePendingQueueForClosedOrders(): void {
    const pendingRows = this.db
      .prepare("SELECT id, group_id, portal_order_keys_json FROM bigo_unconfirmed_queue WHERE status = 'pending'")
      .all() as Array<{ id: string; group_id: string; portal_order_keys_json: string }>;
    if (pendingRows.length === 0) return;

    const checkStmt = this.db.prepare(
      "SELECT status, group_id, bigo_order_id FROM bigo_unconfirmed_reminders WHERE portal_order_key = ? LIMIT 1"
    );
    const cancelStmt = this.db.prepare(
      "UPDATE bigo_unconfirmed_queue SET status = 'cancelled', last_error = 'Đơn đã hoàn tất hoặc chưa khớp đúng bill của nhóm' WHERE id = ?"
    );
    for (const row of pendingRows) {
      let keys: string[] = [];
      try {
        keys = JSON.parse(row.portal_order_keys_json) as string[];
      } catch {
        keys = [];
      }
      const anyStillValidForGroup = keys.some((k) => {
        const r = checkStmt.get(k) as
          | { status: string; group_id: string | null; bigo_order_id: string | null }
          | undefined;
        return Boolean(
          r &&
            r.status === "tracking" &&
            r.bigo_order_id &&
            r.group_id &&
            r.group_id === row.group_id
        );
      });
      if (!anyStillValidForGroup) {
        cancelStmt.run(row.id);
      }
    }
  }

  /**
   * STRICT PER-ORDER GROUP MATCHING (Zero Cross-CTV Leak):
   * Idols frequently switch CTVs between months or even on the same day.
   * Therefore NEVER guess a Zalo group from historical Bigo ID alone — ONLY bind an unconfirmed
   * portal card to the EXACT group where THAT SPECIFIC withdrawal order's bill was sent & approved!
   */
  private findApprovedWithdrawMatchForCard(card: {
    bigoId: string;
    usdAmount: number;
    beansAmount: number;
    orderTime?: string | null;
    portalOrderKey: string;
  }): { id: string; group_id: string; verified_at: string | null } | null {
    // Tier 1: Exact portal_order_key match (100% deterministic — exact order verified in that exact group!)
    const byKey = this.db
      .prepare(
        "SELECT id, group_id, verified_at FROM bigo_withdraw_orders WHERE portal_order_key = ? AND status = 'approved' LIMIT 1"
      )
      .get(card.portalOrderKey) as
      | { id: string; group_id: string; verified_at: string | null }
      | undefined;
    if (byKey) return byKey;

    const cleanBigoId = card.bigoId.trim();
    const candidates = this.db
      .prepare(
        `SELECT id, group_id, order_time, portal_order_key, verified_at, created_at FROM bigo_withdraw_orders
         WHERE status = 'approved'
           AND LOWER(bigo_id) = LOWER(?)
           AND ABS(usd_amount - ?) < 0.01
         ORDER BY created_at DESC
         LIMIT 20`
      )
      .all(cleanBigoId, card.usdAmount) as Array<{
      id: string;
      group_id: string;
      order_time: string | null;
      portal_order_key: string | null;
      verified_at: string | null;
      created_at: string;
    }>;

    // A synthetic key ("|beans:" or "|manual:") comes from manual approval of a cropped timestamp-less bill.
    // Any real timestamp-bound portal_order_key that differs from card.portalOrderKey belongs to a DIFFERENT order!
    const isSyntheticPortalKey = (key: string | null | undefined): boolean =>
      !key || key.includes("|beans:") || key.includes("|manual:");

    const unboundCandidates = candidates.filter(
      (c) => isSyntheticPortalKey(c.portal_order_key) || c.portal_order_key === card.portalOrderKey
    );

    // Tier 2: Exact second or exact minute order_time match for THIS specific withdrawal order
    if (card.orderTime?.trim()) {
      const byMinute = unboundCandidates.find(
        (c) =>
          isOrderTimeMatching(card.orderTime, c.order_time, "exact") ||
          isOrderTimeMatching(card.orderTime, c.order_time, "minute")
      );
      if (byMinute) {
        return { id: byMinute.id, group_id: byMinute.group_id, verified_at: byMinute.verified_at };
      }
    }

    // Tier 3: ONLY for manually-approved cropped bills that had NO order_time (and only a synthetic/null portal key)!
    // Must not already be linked to another portal card, must be within ±72h, and must belong to ONE unique group.
    const croppedManualCandidates = unboundCandidates.filter(
      (c) => isSyntheticPortalKey(c.portal_order_key) && (!c.order_time || !c.order_time.trim())
    );
    if (croppedManualCandidates.length > 0) {
      const claimedRows = this.db
        .prepare(
          `SELECT bigo_order_id FROM bigo_unconfirmed_reminders
           WHERE bigo_order_id IS NOT NULL
             AND portal_order_key != ?`
        )
        .all(card.portalOrderKey) as Array<{ bigo_order_id: string }>;
      const alreadyClaimedOrderIds = new Set(claimedRows.map((r) => r.bigo_order_id));

      const cardMs = parsePortalOrderTimeMs(card.orderTime);
      const nearMatches = croppedManualCandidates.filter((c) => {
        if (alreadyClaimedOrderIds.has(c.id)) return false;
        if (cardMs === null) return true;
        const refMs = Date.parse(c.verified_at || c.created_at);
        return Number.isFinite(refMs) && Math.abs(cardMs - refMs) <= 72 * 60 * 60_000;
      });
      const uniqueGroups = Array.from(new Set(nearMatches.map((c) => c.group_id)));
      if (uniqueGroups.length === 1 && nearMatches[0]) {
        return {
          id: nearMatches[0].id,
          group_id: nearMatches[0].group_id,
          verified_at: nearMatches[0].verified_at,
        };
      }
    }

    // NEVER fall back to historical group by Bigo ID alone — avoids sending reminders to an old CTV group
    // when an idol switches to a different CTV!
    return null;
  }

  /**
   * Phase 1 (Lightweight Metadata Sync from bigo.tv):
   * Records all currently visible "Hóa đơn chưa được xác nhận" cards, marks completed ones DONE,
   * and returns ONLY the exact `dueKeys` that actually need a cropped screenshot & reminder RIGHT NOW!
   */
  public syncUnconfirmedSnapshot(params: {
    unconfirmed: Array<{
      bigoId: string;
      beansAmount?: number | null;
      usdAmount: number;
      orderTime?: string | null;
      portalStatus?: string | null;
      portalNickname?: string | null;
      avatarUrl?: string | null;
    }>;
    completedKeys?: string[];
    fullScan?: boolean;
    newestScannedTime?: string | null;
    oldestScannedTime?: string | null;
    now?: Date;
  }): {
    trackedCount: number;
    completedCount: number;
    dueKeys: string[];
    withinQuietHours: boolean;
    reminderEnabled: boolean;
  } {
    const nowDate = params.now ?? new Date();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    this.lastUnconfirmedSyncAtMs = nowMs;

    const cfg = this.config.getBigoUnconfirmedReminderConfig();
    const excludedSet = new Set(cfg.excludedGroupIds);
    const seenUnconfirmedKeys = new Set<string>();
    const groupMap = new Map(this.ledger.listGroups().map((g) => [g.id, g]));

    for (const raw of params.unconfirmed) {
      const bigoId = String(raw.bigoId || "").trim();
      const usdAmount = Number(raw.usdAmount || 0);
      const beansAmount = Math.max(0, Math.round(Number(raw.beansAmount || 0)));
      const orderTime = raw.orderTime?.trim() || null;
      if (!bigoId || !Number.isFinite(usdAmount) || usdAmount <= 0) continue;

      const portalOrderKey = buildBigoPortalOrderKey({
        bigoId,
        usdAmount,
        orderTime,
        beansAmount,
      });
      seenUnconfirmedKeys.add(portalOrderKey);

      const matchedOrder = this.findApprovedWithdrawMatchForCard({
        bigoId,
        usdAmount,
        beansAmount,
        orderTime,
        portalOrderKey,
      });
      const matchedGroup = matchedOrder ? groupMap.get(matchedOrder.group_id) ?? null : null;

      const existing = this.db
        .prepare("SELECT * FROM bigo_unconfirmed_reminders WHERE portal_order_key = ? LIMIT 1")
        .get(portalOrderKey) as Record<string, unknown> | undefined;

      if (existing) {
        // Strict per-order ownership: ONLY keep an existing group link if it is backed by a REAL bigo_order_id!
        // Never retain a stale legacy historical-guess group link when bigo_order_id is missing.
        const existingVerifiedOrderId = existing.bigo_order_id ? String(existing.bigo_order_id).trim() : null;
        const nextOrderId = matchedOrder?.id ?? existingVerifiedOrderId;
        const nextGroupId = matchedGroup?.id ?? (existingVerifiedOrderId && existing.group_id ? String(existing.group_id) : null);
        const nextZaloGroupId =
          matchedGroup?.zaloGroupId ??
          (existingVerifiedOrderId && existing.zalo_group_id ? String(existing.zalo_group_id) : null);
        const nextGroupName =
          matchedGroup?.name ??
          (existingVerifiedOrderId && existing.group_name ? String(existing.group_name) : null);
        this.db
          .prepare(
            `UPDATE bigo_unconfirmed_reminders
             SET bigo_order_id = ?, group_id = ?, zalo_group_id = ?, group_name = ?,
                 portal_nickname = COALESCE(?, portal_nickname),
                 beans_amount = CASE WHEN ? > 0 THEN ? ELSE beans_amount END,
                 avatar_url = COALESCE(?, avatar_url),
                 portal_status = ?, last_seen_at = ?, updated_at = ?
             WHERE portal_order_key = ?`
          )
          .run(
            nextOrderId,
            nextGroupId,
            nextZaloGroupId,
            nextGroupName,
            raw.portalNickname?.trim() || null,
            beansAmount,
            beansAmount,
            raw.avatarUrl?.trim() || null,
            raw.portalStatus?.trim() || "Hóa đơn chưa được xác nhận",
            nowIso,
            nowIso,
            portalOrderKey
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO bigo_unconfirmed_reminders (
              portal_order_key, bigo_order_id, group_id, zalo_group_id, group_name,
              bigo_id, portal_nickname, beans_amount, usd_amount, order_time, avatar_url,
              portal_status, status, first_seen_at, last_seen_at, reminder_count, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'tracking', ?, ?, 0, ?)`
          )
          .run(
            portalOrderKey,
            matchedOrder?.id ?? null,
            matchedGroup?.id ?? null,
            matchedGroup?.zaloGroupId ?? null,
            matchedGroup?.name ?? null,
            bigoId,
            raw.portalNickname?.trim() || null,
            beansAmount,
            Number(usdAmount.toFixed(2)),
            orderTime,
            raw.avatarUrl?.trim() || null,
            raw.portalStatus?.trim() || "Hóa đơn chưa được xác nhận",
            nowIso,
            nowIso,
            nowIso
          );
      }
    }

    let completedCount = 0;
    const markCompletedStmt = this.db.prepare(
      `UPDATE bigo_unconfirmed_reminders
       SET status = 'completed', force_remind_requested_at = NULL, completed_at = ?, updated_at = ?
       WHERE portal_order_key = ? AND status IN ('tracking', 'maxed_out')`
    );

    // 1. Explicitly observed as "Đơn hàng đã hoàn tất" on bigo.tv
    if (Array.isArray(params.completedKeys)) {
      for (const ck of params.completedKeys) {
        if (!ck || seenUnconfirmedKeys.has(ck)) continue;
        const res = markCompletedStmt.run(nowIso, nowIso, ck);
        completedCount += Number(res.changes ?? 0);
      }
    }

    // 2. On a completed (non-aborted) scan, any previously tracked order whose order_time falls
    //    STRICTLY INSIDE the scanned month/time window [oldestScannedTime .. newestScannedTime]
    //    and is no longer "Hóa đơn chưa được xác nhận" is DONE!
    //    (Using BOTH lower & upper bounds guarantees scanning November NEVER falsely closes December orders
    //     and scanning December NEVER falsely closes November orders!)
    if (params.fullScan) {
      const oldestMs = parsePortalOrderTimeMs(params.oldestScannedTime);
      const newestMs = parsePortalOrderTimeMs(params.newestScannedTime);
      const activeTracked = this.db
        .prepare(
          "SELECT portal_order_key, order_time FROM bigo_unconfirmed_reminders WHERE status IN ('tracking', 'maxed_out')"
        )
        .all() as Array<{ portal_order_key: string; order_time: string | null }>;

      for (const row of activeTracked) {
        if (seenUnconfirmedKeys.has(row.portal_order_key)) continue;
        const rowMs = parsePortalOrderTimeMs(row.order_time);
        if (rowMs === null) continue;
        if (oldestMs !== null && rowMs < oldestMs) continue;
        if (newestMs !== null && rowMs > newestMs) continue;
        if (oldestMs === null && newestMs === null) continue;
        const res = markCompletedStmt.run(nowIso, nowIso, row.portal_order_key);
        completedCount += Number(res.changes ?? 0);
      }
    }

    if (completedCount > 0) {
      this.prunePendingQueueForClosedOrders();
    }

    // Determine which orders currently in `seenUnconfirmedKeys` are ACTUALLY DUE for reminder right now!
    const pendingQueueRows = this.db
      .prepare("SELECT group_id, portal_order_keys_json FROM bigo_unconfirmed_queue WHERE status = 'pending'")
      .all() as Array<{ group_id: string; portal_order_keys_json: string }>;
    const alreadyQueuedKeys = new Set<string>();
    const alreadyQueuedGroups = new Set<string>();
    for (const q of pendingQueueRows) {
      alreadyQueuedGroups.add(q.group_id);
      try {
        for (const k of JSON.parse(q.portal_order_keys_json) as string[]) {
          alreadyQueuedKeys.add(k);
        }
      } catch {
        // ignore
      }
    }

    const withinQuiet = isWithinQuietHours(nowDate, cfg);
    const trackingRows = this.db
      .prepare("SELECT * FROM bigo_unconfirmed_reminders WHERE status = 'tracking'")
      .all() as Record<string, unknown>[];

    const dueKeys: string[] = [];
    for (const row of trackingRows) {
      const key = String(row.portal_order_key);
      if (!seenUnconfirmedKeys.has(key)) continue;
      if (alreadyQueuedKeys.has(key)) continue;

      const bigoOrderId = row.bigo_order_id ? String(row.bigo_order_id).trim() : null;
      const groupId = row.group_id ? String(row.group_id) : null;
      const zaloGroupId = row.zalo_group_id ? String(row.zalo_group_id) : null;
      if (!bigoOrderId || !groupId || !zaloGroupId) continue;
      if (alreadyQueuedGroups.has(groupId)) continue;

      const group = groupMap.get(groupId);
      if (!group || !group.isActive) continue;

      const isForced = Boolean(row.force_remind_requested_at);
      if (!isForced) {
        if (!cfg.enabled) continue;
        if (excludedSet.has(group.id)) continue;

        const ONE_DAY_MS = 24 * 60 * 60_000;
        const reminderCount = Number(row.reminder_count ?? 0);
        const dailyWindowStartMs = row.daily_window_start
          ? new Date(String(row.daily_window_start)).getTime()
          : NaN;
        const inActiveDailyWindow =
          Number.isFinite(dailyWindowStartMs) && nowMs - dailyWindowStartMs < ONE_DAY_MS;
        const effectiveDailyCount = inActiveDailyWindow
          ? Number(row.daily_reminder_count ?? 0)
          : 0;

        // Tối đa 3 lần / 1 ngày (chu kỳ 24h tính từ lần thông báo đầu tiên trong ngày!)
        if (effectiveDailyCount >= cfg.maxReminders) continue;

        if (reminderCount === 0) {
          // Lần 1: gửi NGAY LẬP TỨC 24/7 (firstDelayMinutes = 0, không né giờ!)
          if (cfg.firstDelayMinutes > 0) {
            const firstSeenMs = new Date(String(row.first_seen_at)).getTime();
            if (!Number.isFinite(firstSeenMs) || nowMs - firstSeenMs < cfg.firstDelayMinutes * 60_000) {
              continue;
            }
          }
        } else {
          // Lần 2, Lần 3 trong ngày (và lặp lại chu kỳ mới sau 24h nếu vẫn chưa xác nhận):
          // cứ 2 tiếng (repeatIntervalMinutes = 120p) 1 lần kể từ lần báo trước, 24/7 không né giờ!
          const lastRemMs = row.last_reminded_at ? new Date(String(row.last_reminded_at)).getTime() : 0;
          if (!Number.isFinite(lastRemMs) || nowMs - lastRemMs < cfg.repeatIntervalMinutes * 60_000) {
            continue;
          }
        }
      }

      dueKeys.push(key);
    }

    return {
      trackedCount: trackingRows.length,
      completedCount,
      dueKeys,
      withinQuietHours: withinQuiet,
      reminderEnabled: cfg.enabled,
    };
  }

  /**
   * Phase 2 (Crop/Render Card PNGs & Enqueue Staggered Low-Priority Zalo Reminders):
   * Groups due cards by Zalo group, crops real screenshot (with crisp sharp fallback if black/unavailable),
   * stitches multiple cards for the same group vertically into ONE image, and queues for gentle 25-45s delivery!
   */
  public async dispatchCapturedUnconfirmedReminders(params: {
    uploadsDir: string;
    allowMultiplePendingPerGroup?: boolean;
    captures: Array<{
      portalOrderKey: string;
      screenshotBase64?: string | null;
      cropRect?: BigoCardCropRect | null;
      avatarBase64?: string | null;
    }>;
  }): Promise<{
    queuedGroupsCount: number;
    queuedOrdersCount: number;
    items: BigoUnconfirmedQueueItem[];
  }> {
    const cfg = this.config.getBigoUnconfirmedReminderConfig();
    const pendingRows = this.db
      .prepare("SELECT group_id, portal_order_keys_json FROM bigo_unconfirmed_queue WHERE status = 'pending'")
      .all() as Array<{ group_id: string; portal_order_keys_json: string }>;
    const alreadyPendingKeys = new Set<string>();
    const alreadyPendingGroups = new Set<string>();
    for (const q of pendingRows) {
      alreadyPendingGroups.add(q.group_id);
      try {
        for (const k of JSON.parse(q.portal_order_keys_json) as string[]) {
          alreadyPendingKeys.add(k);
        }
      } catch {
        // ignore
      }
    }

    const byGroup = new Map<
      string,
      {
        groupId: string;
        zaloGroupId: string;
        groupName: string;
        entries: Array<{
          reminder: BigoUnconfirmedReminder;
          capture: {
            screenshotBase64?: string | null;
            cropRect?: BigoCardCropRect | null;
            avatarBase64?: string | null;
          };
        }>;
      }
    >();

    for (const cap of params.captures) {
      const key = String(cap.portalOrderKey || "").trim();
      if (!key || alreadyPendingKeys.has(key)) continue;
      const row = this.db
        .prepare("SELECT * FROM bigo_unconfirmed_reminders WHERE portal_order_key = ? LIMIT 1")
        .get(key) as Record<string, unknown> | undefined;
      if (!row || String(row.status) !== "tracking") continue;
      const reminder = this.mapUnconfirmedRow(row);
      if (!reminder.bigoOrderId || !reminder.groupId || !reminder.zaloGroupId) continue;

      const bucket = byGroup.get(reminder.groupId) ?? {
        groupId: reminder.groupId,
        zaloGroupId: reminder.zaloGroupId,
        groupName: reminder.groupName || reminder.groupId,
        entries: [],
      };
      bucket.entries.push({ reminder, capture: cap });
      byGroup.set(reminder.groupId, bucket);
    }

    const createdItems: BigoUnconfirmedQueueItem[] = [];
    let queuedOrdersCount = 0;
    const now = new Date().toISOString();

    for (const bucket of byGroup.values()) {
      // Skip if this group already has a pending reminder item waiting in queue (unless immediate per-order dispatch)
      if (!params.allowMultiplePendingPerGroup && alreadyPendingGroups.has(bucket.groupId)) {
        continue;
      }

      const cardBuffers: Buffer[] = [];
      const orderKeys: string[] = [];
      for (const { reminder, capture } of bucket.entries) {
        let cardPng = await cropBigoCardFromScreenshot({
          screenshotBase64: capture.screenshotBase64,
          cropRect: capture.cropRect,
        });
        if (!cardPng) {
          cardPng = await renderBigoUnconfirmedCardPng({
            bigoId: reminder.bigoId,
            nickname: reminder.portalNickname,
            beansAmount: reminder.beansAmount,
            usdAmount: reminder.usdAmount,
            orderTime: reminder.orderTime,
            portalStatus: reminder.portalStatus,
            avatarBase64: capture.avatarBase64,
            avatarUrl: reminder.avatarUrl,
          });
        }
        cardBuffers.push(cardPng);
        orderKeys.push(reminder.portalOrderKey);
      }

      if (cardBuffers.length === 0) continue;
      const composed = await composeAndSaveBigoReminderPng(cardBuffers, params.uploadsDir);
      const id = crypto.randomUUID();

      this.db.exec("BEGIN");
      try {
        this.db
          .prepare(
            `INSERT INTO bigo_unconfirmed_queue (
              id, group_id, zalo_group_id, group_name, portal_order_keys_json,
              message_text, attachment_path, status, attempts, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)`
          )
          .run(
            id,
            bucket.groupId,
            bucket.zaloGroupId,
            bucket.groupName,
            JSON.stringify(orderKeys),
            cfg.messageText,
            composed.filePath,
            now
          );

        const clearForceStmt = this.db.prepare(
          `UPDATE bigo_unconfirmed_reminders
           SET force_remind_requested_at = NULL, last_image_path = ?, updated_at = ?
           WHERE portal_order_key = ?`
        );
        for (const k of orderKeys) {
          clearForceStmt.run(composed.filePath, now, k);
        }
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }

      queuedOrdersCount += orderKeys.length;
      createdItems.push({
        id,
        groupId: bucket.groupId,
        zaloGroupId: bucket.zaloGroupId,
        groupName: bucket.groupName,
        portalOrderKeys: orderKeys,
        messageText: cfg.messageText,
        attachmentPath: composed.filePath,
        status: "pending",
        attempts: 0,
        lastError: null,
        createdAt: now,
        sentAt: null,
      });
    }

    if (createdItems.length > 0) {
      this.notifyUnconfirmedQueueWaiters();
    }

    return {
      queuedGroupsCount: createdItems.length,
      queuedOrdersCount,
      items: createdItems,
    };
  }

  /**
   * Immediately notifies the idol's Zalo group right after Extension confirms payment
   * ("Chưa thanh toán" / "Không nhận đơn đặt" -> "Đồng ý" -> "Xác nhận"):
   *  - 24/7 (NO quiet-hours restriction, NO 2-hour delay)!
   *  - Crops real screenshot if supplied, else renders crisp 2x card PNG with real avatar!
   *  - If the Zalo bill hasn't arrived yet, records `force_remind_requested_at` so it fires immediately
   *    once the bill is approved!
   */
  public async enqueueImmediateUnconfirmedAfterPaymentConfirm(params: {
    uploadsDir: string;
    bigoId: string;
    usdAmount: number;
    beansAmount?: number | null;
    orderTime?: string | null;
    portalOrderKey?: string | null;
    portalNickname?: string | null;
    avatarUrl?: string | null;
    screenshotBase64?: string | null;
    cropRect?: BigoCardCropRect | null;
    now?: Date;
  }): Promise<{
    queued: boolean;
    reason?: string;
    portalOrderKey: string;
    queuedGroupsCount: number;
    queuedOrdersCount: number;
  }> {
    const nowIso = (params.now ?? new Date()).toISOString();
    const bigoId = String(params.bigoId || "").trim();
    const usdAmount = Number(params.usdAmount || 0);
    const beansAmount = Math.max(0, Math.round(Number(params.beansAmount || 0)));
    const orderTime = params.orderTime?.trim() || null;
    const portalOrderKey =
      params.portalOrderKey?.trim() ||
      buildBigoPortalOrderKey({ bigoId, usdAmount, orderTime, beansAmount });

    if (!bigoId || !Number.isFinite(usdAmount) || usdAmount <= 0 || !portalOrderKey) {
      return { queued: false, reason: "invalid_order", portalOrderKey, queuedGroupsCount: 0, queuedOrdersCount: 0 };
    }

    const cfg = this.config.getBigoUnconfirmedReminderConfig();
    if (!cfg.enabled && !cfg.autoConfirmUnpaidOrder) {
      return { queued: false, reason: "disabled", portalOrderKey, queuedGroupsCount: 0, queuedOrdersCount: 0 };
    }

    const matchedOrder = this.findApprovedWithdrawMatchForCard({
      bigoId,
      usdAmount,
      beansAmount,
      orderTime,
      portalOrderKey,
    });
    const matchedGroup = matchedOrder ? this.ledger.getGroupById(matchedOrder.group_id) : null;

    const existing = this.db
      .prepare("SELECT * FROM bigo_unconfirmed_reminders WHERE portal_order_key = ? LIMIT 1")
      .get(portalOrderKey) as Record<string, unknown> | undefined;

    if (existing) {
      const st = String(existing.status || "");
      const remCount = Number(existing.reminder_count ?? 0);
      if (st === "completed" || st === "dismissed") {
        return { queued: false, reason: "already_closed", portalOrderKey, queuedGroupsCount: 0, queuedOrdersCount: 0 };
      }
      if (remCount >= 1) {
        return { queued: false, reason: "already_reminded", portalOrderKey, queuedGroupsCount: 0, queuedOrdersCount: 0 };
      }
      const existingVerifiedOrderId = existing.bigo_order_id ? String(existing.bigo_order_id).trim() : null;
      const nextOrderId = matchedOrder?.id ?? existingVerifiedOrderId;
      const nextGroupId =
        matchedGroup?.id ?? (existingVerifiedOrderId && existing.group_id ? String(existing.group_id) : null);
      const nextZaloGroupId =
        matchedGroup?.zaloGroupId ??
        (existingVerifiedOrderId && existing.zalo_group_id ? String(existing.zalo_group_id) : null);
      const nextGroupName =
        matchedGroup?.name ??
        (existingVerifiedOrderId && existing.group_name ? String(existing.group_name) : null);
      const canForceNow = Boolean(nextOrderId && nextGroupId && nextZaloGroupId);
      this.db
        .prepare(
          `UPDATE bigo_unconfirmed_reminders
           SET bigo_order_id = ?, group_id = ?, zalo_group_id = ?, group_name = ?,
               portal_nickname = COALESCE(?, portal_nickname),
               beans_amount = CASE WHEN ? > 0 THEN ? ELSE beans_amount END,
               avatar_url = COALESCE(?, avatar_url),
               portal_status = 'Hóa đơn chưa được xác nhận',
               status = 'tracking',
               force_remind_requested_at = ?,
               last_seen_at = ?,
               updated_at = ?
           WHERE portal_order_key = ?`
        )
        .run(
          nextOrderId,
          nextGroupId,
          nextZaloGroupId,
          nextGroupName,
          params.portalNickname?.trim() || null,
          beansAmount,
          beansAmount,
          params.avatarUrl?.trim() || null,
          canForceNow ? nowIso : null,
          nowIso,
          nowIso,
          portalOrderKey
        );
    } else {
      const canForceNow = Boolean(matchedGroup?.id && matchedGroup?.zaloGroupId);
      this.db
        .prepare(
          `INSERT INTO bigo_unconfirmed_reminders (
            portal_order_key, bigo_order_id, group_id, zalo_group_id, group_name,
            bigo_id, portal_nickname, beans_amount, usd_amount, order_time, avatar_url,
            portal_status, status, first_seen_at, last_seen_at, reminder_count,
            force_remind_requested_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Hóa đơn chưa được xác nhận', 'tracking', ?, ?, 0, ?, ?)`
        )
        .run(
          portalOrderKey,
          matchedOrder?.id ?? null,
          matchedGroup?.id ?? null,
          matchedGroup?.zaloGroupId ?? null,
          matchedGroup?.name ?? null,
          bigoId,
          params.portalNickname?.trim() || null,
          beansAmount,
          Number(usdAmount.toFixed(2)),
          orderTime,
          params.avatarUrl?.trim() || null,
          nowIso,
          nowIso,
          canForceNow ? nowIso : null,
          nowIso
        );
    }

    const updatedRow = this.db
      .prepare("SELECT * FROM bigo_unconfirmed_reminders WHERE portal_order_key = ? LIMIT 1")
      .get(portalOrderKey) as Record<string, unknown> | undefined;
    const finalGroupId = updatedRow?.group_id ? String(updatedRow.group_id) : null;
    if (!finalGroupId) {
      // Never leave force_remind_requested_at set on unmapped rows — otherwise hasForceRequests stays true forever!
      this.db
        .prepare("UPDATE bigo_unconfirmed_reminders SET force_remind_requested_at = NULL WHERE portal_order_key = ?")
        .run(portalOrderKey);
      this.ledger.addLog(
        "warn",
        "bigo.immediate_remind_skipped",
        `Chưa gửi thông báo xác nhận ngay cho ${bigoId} ($${formatUsdAmount(usdAmount)}): chưa khớp được nhóm Zalo nào trong sổ rút đậu (sẽ tự gửi ngay khi idol gửi bill vào Zalo!).`
      );
      return { queued: false, reason: "awaiting_zalo_bill", portalOrderKey, queuedGroupsCount: 0, queuedOrdersCount: 0 };
    }

    const group = this.ledger.getGroupById(finalGroupId);
    const excludedSet = new Set(cfg.excludedGroupIds);
    if (!group || !group.isActive || excludedSet.has(group.id)) {
      // Clear force flag so inactive/excluded groups aren't re-triggered
      this.db
        .prepare("UPDATE bigo_unconfirmed_reminders SET force_remind_requested_at = NULL WHERE portal_order_key = ?")
        .run(portalOrderKey);
      this.ledger.addLog(
        "warn",
        "bigo.immediate_remind_skipped",
        `Chưa gửi thông báo xác nhận ngay cho ${bigoId} ($${formatUsdAmount(usdAmount)}): nhóm "${group?.name || finalGroupId}" đang tắt bot hoặc bị loại trừ nhắc.`,
        group?.id
      );
      return { queued: false, reason: "group_ineligible", portalOrderKey, queuedGroupsCount: 0, queuedOrdersCount: 0 };
    }

    const disp = await this.dispatchCapturedUnconfirmedReminders({
      uploadsDir: params.uploadsDir,
      allowMultiplePendingPerGroup: true,
      captures: [
        {
          portalOrderKey,
          screenshotBase64: params.screenshotBase64 ?? null,
          cropRect: params.cropRect ?? null,
        },
      ],
    });
    if (disp.queuedGroupsCount === 0) {
      // Ensure force flag never stays stuck if dispatch skipped/deduped this order
      this.db
        .prepare("UPDATE bigo_unconfirmed_reminders SET force_remind_requested_at = NULL WHERE portal_order_key = ?")
        .run(portalOrderKey);
    }
    return {
      queued: disp.queuedGroupsCount > 0,
      portalOrderKey,
      queuedGroupsCount: disp.queuedGroupsCount,
      queuedOrdersCount: disp.queuedOrdersCount,
    };
  }

  /**
   * Handles the reverse-order race: if Extension already confirmed payment (or spotted an unconfirmed order)
   * on Bigo BEFORE the idol sent their withdrawal bill to Zalo, immediately dispatch the 24/7 confirmation
   * reminder as soon as that bill gets approved in Zalo!
   */
  public async triggerDeferredImmediateUnconfirmedForApprovedOrder(
    order: BigoWithdrawOrder,
    uploadsDir: string
  ): Promise<{ queued: boolean; queuedGroupsCount: number }> {
    if (order.status !== "approved") {
      return { queued: false, queuedGroupsCount: 0 };
    }
    let row = order.portalOrderKey
      ? (this.db
          .prepare(
            `SELECT * FROM bigo_unconfirmed_reminders
             WHERE portal_order_key = ?
               AND status = 'tracking'
               AND reminder_count = 0
               AND group_id IS NULL
             LIMIT 1`
          )
          .get(order.portalOrderKey) as Record<string, unknown> | undefined)
      : undefined;

    if (!row) {
      const unmappedCandidates = this.db
        .prepare(
          `SELECT * FROM bigo_unconfirmed_reminders
           WHERE status = 'tracking'
             AND reminder_count = 0
             AND group_id IS NULL
             AND LOWER(bigo_id) = LOWER(?)
             AND ABS(usd_amount - ?) < 0.01
           ORDER BY last_seen_at DESC
           LIMIT 10`
        )
        .all(order.bigoId.trim(), order.usdAmount) as Record<string, unknown>[];

      if (order.orderTime?.trim()) {
        // Strict per-order match: when the approved bill has an explicit order_time, ONLY match the
        // unmapped Bigo card with that exact second/minute timestamp (never cross-match a different order!).
        row = unmappedCandidates.find(
          (r) =>
            isOrderTimeMatching(order.orderTime, r.order_time ? String(r.order_time) : null, "exact") ||
            isOrderTimeMatching(order.orderTime, r.order_time ? String(r.order_time) : null, "minute")
        );
      } else if (unmappedCandidates.length > 0) {
        // Cropped manually-approved bill with no timestamp: ONLY match if unique within ±72h!
        const orderRefMs = Date.parse(order.verifiedAt || order.createdAt);
        const near = unmappedCandidates.filter((r) => {
          const cardMs = parsePortalOrderTimeMs(r.order_time ? String(r.order_time) : null);
          if (cardMs === null || !Number.isFinite(orderRefMs)) return true;
          return Math.abs(cardMs - orderRefMs) <= 72 * 60 * 60_000;
        });
        if (near.length === 1) {
          row = near[0];
        }
      }
    }
    if (!row) return { queued: false, queuedGroupsCount: 0 };

    const res = await this.enqueueImmediateUnconfirmedAfterPaymentConfirm({
      uploadsDir,
      bigoId: String(row.bigo_id || order.bigoId),
      usdAmount: Number(row.usd_amount ?? order.usdAmount),
      beansAmount: Number(row.beans_amount ?? order.beansAmount),
      orderTime: row.order_time ? String(row.order_time) : order.orderTime,
      portalOrderKey: String(row.portal_order_key),
      portalNickname: order.portalNickname ?? (row.portal_nickname ? String(row.portal_nickname) : null),
      avatarUrl: row.avatar_url ? String(row.avatar_url) : null,
    });
    return { queued: res.queued, queuedGroupsCount: res.queuedGroupsCount };
  }

  public getNextPendingUnconfirmedQueueItem(): BigoUnconfirmedQueueItem | null {
    this.prunePendingQueueForClosedOrders();
    const row = this.db
      .prepare(
        "SELECT * FROM bigo_unconfirmed_queue WHERE status = 'pending' ORDER BY created_at ASC LIMIT 1"
      )
      .get() as Record<string, unknown> | undefined;
    if (!row) return null;
    let keys: string[] = [];
    try {
      keys = JSON.parse(String(row.portal_order_keys_json || "[]")) as string[];
    } catch {
      keys = [];
    }
    return {
      id: String(row.id),
      groupId: String(row.group_id),
      zaloGroupId: String(row.zalo_group_id),
      groupName: String(row.group_name),
      portalOrderKeys: keys,
      messageText: String(row.message_text),
      attachmentPath: row.attachment_path ? String(row.attachment_path) : null,
      status: String(row.status) as BigoUnconfirmedQueueItem["status"],
      attempts: Number(row.attempts ?? 0),
      lastError: row.last_error ? String(row.last_error) : null,
      createdAt: String(row.created_at),
      sentAt: row.sent_at ? String(row.sent_at) : null,
    };
  }

  public markUnconfirmedQueueItemSent(itemId: string, nowDate = new Date()): void {
    const row = this.db
      .prepare("SELECT * FROM bigo_unconfirmed_queue WHERE id = ? LIMIT 1")
      .get(itemId) as Record<string, unknown> | undefined;
    if (!row) return;
    const nowMs = nowDate.getTime();
    const now = nowDate.toISOString();
    const ONE_DAY_MS = 24 * 60 * 60_000;
    let keys: string[] = [];
    try {
      keys = JSON.parse(String(row.portal_order_keys_json || "[]")) as string[];
    } catch {
      keys = [];
    }

    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          "UPDATE bigo_unconfirmed_queue SET status = 'sent', attempts = attempts + 1, last_error = NULL, sent_at = ? WHERE id = ?"
        )
        .run(now, itemId);

      const getCurRem = this.db.prepare(
        "SELECT daily_window_start, daily_reminder_count FROM bigo_unconfirmed_reminders WHERE portal_order_key = ? LIMIT 1"
      );
      const updateRem = this.db.prepare(
        `UPDATE bigo_unconfirmed_reminders
         SET reminder_count = reminder_count + 1,
             last_reminded_at = ?,
             daily_window_start = ?,
             daily_reminder_count = ?,
             last_image_path = COALESCE(?, last_image_path),
             status = 'tracking',
             updated_at = ?
         WHERE portal_order_key = ? AND status IN ('tracking', 'maxed_out')`
      );
      const imgPath = row.attachment_path ? String(row.attachment_path) : null;
      for (const k of keys) {
        const cur = getCurRem.get(k) as
          | { daily_window_start: string | null; daily_reminder_count: number | null }
          | undefined;
        const winStartMs = cur?.daily_window_start ? Date.parse(cur.daily_window_start) : NaN;
        const inSameDayWindow = Number.isFinite(winStartMs) && nowMs - winStartMs < ONE_DAY_MS;
        const nextWindowStart = inSameDayWindow ? String(cur!.daily_window_start) : now;
        const nextDailyCount = inSameDayWindow ? Number(cur?.daily_reminder_count ?? 0) + 1 : 1;
        updateRem.run(now, nextWindowStart, nextDailyCount, imgPath, now, k);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    this.ledger.addLog(
      "info",
      "bigo.unconfirmed_reminded",
      `Đã gửi ảnh nhắc xác nhận ${keys.length} đơn rút đậu vào nhóm "${String(row.group_name)}"`,
      String(row.group_id)
    );
  }

  public markUnconfirmedQueueItemFailed(itemId: string, errorMessage: string): { permanentFail: boolean } {
    const row = this.db
      .prepare("SELECT attempts, group_id, group_name FROM bigo_unconfirmed_queue WHERE id = ? LIMIT 1")
      .get(itemId) as { attempts: number; group_id: string; group_name: string } | undefined;
    if (!row) return { permanentFail: true };

    const nextAttempts = Number(row.attempts ?? 0) + 1;
    const permanentFail = nextAttempts >= 2;
    this.db
      .prepare("UPDATE bigo_unconfirmed_queue SET attempts = ?, status = ?, last_error = ? WHERE id = ?")
      .run(nextAttempts, permanentFail ? "failed" : "pending", errorMessage.slice(0, 300), itemId);

    if (permanentFail) {
      this.ledger.addLog(
        "warn",
        "bigo.unconfirmed_remind_failed",
        `Không gửi được ảnh nhắc xác nhận vào nhóm "${row.group_name}": ${errorMessage}`,
        row.group_id
      );
    }
    return { permanentFail };
  }

  public formatUnconfirmedSummaryForAdmin(): string {
    const cfg = this.config.getBigoUnconfirmedReminderConfig();
    const active = this.listUnconfirmedReminders({ status: ["tracking", "maxed_out"], limit: 40 });
    const statusHeader = cfg.enabled ? "🟢 Đang BẬT tự động nhắc" : "⏸️ Đang TẮT tự động nhắc";
    if (active.length === 0) {
      return `✅ Hiện không có đơn Bigo nào đang treo "Hóa đơn chưa được xác nhận".\n${statusHeader} (24/7, lặp ${cfg.repeatIntervalMinutes}p, tối đa ${cfg.maxReminders} lần/ngày).`;
    }

    const lines = [
      `🔔 ĐƠN BIGO CHƯA ĐƯỢC XÁC NHẬN (${active.length} đơn)`,
      `${statusHeader} • 24/7 • cách ${cfg.repeatIntervalMinutes}p • tối đa ${cfg.maxReminders} lần/ngày`,
      "━━━━━━━━━━━━━━━━━━━━",
    ];
    for (let i = 0; i < Math.min(25, active.length); i++) {
      const r = active[i];
      const grp = r.groupName ? `[${r.groupName}]` : "[Chưa khớp nhóm trong sổ]";
      const remLabel = `đã nhắc ${r.reminderCount} lần`;
      lines.push(
        `${i + 1}. ${r.bigoId}${r.portalNickname ? ` (${r.portalNickname})` : ""} — $${formatUsdAmount(r.usdAmount)} • ${r.orderTime || "?"} • ${grp} (${remLabel})`
      );
    }
    if (active.length > 25) {
      lines.push(`... và ${active.length - 25} đơn khác (xem đầy đủ trên Web Dashboard → Bigo).`);
    }
    return lines.join("\n");
  }
}
