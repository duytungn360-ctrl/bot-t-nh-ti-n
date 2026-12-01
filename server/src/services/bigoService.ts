import crypto from "node:crypto";
import type { AppDatabase } from "../db/database.js";
import type {
  BeanBroadcastItemStatus,
  BeanBroadcastJobStatus,
  BeanRateBroadcastItem,
  BeanRateBroadcastJob,
  BeanRateTier,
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

function isPortalStatusCancelled(portalStatus: string | null | undefined): boolean {
  const norm = String(portalStatus || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/Đ/g, "D")
    .replace(/đ/g, "d")
    .toLowerCase();
  return (
    norm.includes("da huy") ||
    norm.includes("khong nhan don") ||
    norm.includes("tu choi") ||
    norm.includes("cancel") ||
    norm.includes("reject") ||
    norm.includes("fail")
  );
}

export class BigoService {
  private lastBigoExtensionSeenMs = 0;
  private bigoOpenPaths: string[] = [];
  private bigoLoggedOut = false;
  private lastBigoAlertMessage: string | null = null;
  private readonly pendingVerifyWaiters = new Set<() => void>();

  constructor(
    private readonly database: AppDatabase,
    private readonly ledger: LedgerService,
    private readonly config: ConfigService
  ) {}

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

    // ONLY block duplicates that were ALREADY PAID ('approved') or are CURRENTLY IN-FLIGHT ('verifying')!
    // Unverified/blurry 'pending' orders were NEVER credited, so allowing a customer to resend a clearer
    // photo guarantees they are NEVER falsely blocked with "đã được tính tiền trước đó"!
    if (params.imageHash) {
      const byHash = this.db
        .prepare(
          "SELECT * FROM bigo_withdraw_orders WHERE image_hash = ? AND status IN ('approved', 'verifying') ORDER BY created_at DESC LIMIT 1"
        )
        .get(params.imageHash) as Record<string, unknown> | undefined;
      if (byHash) return this.mapRow(byHash, groupMap);
    }

    if (params.bigoId && params.usdAmount && params.usdAmount > 0) {
      const key = buildBigoPortalOrderKey({
        bigoId: params.bigoId,
        usdAmount: params.usdAmount,
        orderTime: params.orderTime,
        beansAmount: params.beansAmount,
      });
      const byKey = this.db
        .prepare(
          "SELECT * FROM bigo_withdraw_orders WHERE portal_order_key = ? AND status IN ('approved', 'verifying') LIMIT 1"
        )
        .get(key) as Record<string, unknown> | undefined;
      if (byKey) return this.mapRow(byKey, groupMap);

      if (params.orderTime?.trim()) {
        const byFields = this.db
          .prepare(
            `SELECT * FROM bigo_withdraw_orders
             WHERE LOWER(bigo_id) = LOWER(?) AND ABS(usd_amount - ?) < 0.01
               AND order_time = ? AND status IN ('approved', 'verifying')
             LIMIT 1`
          )
          .get(params.bigoId.trim(), params.usdAmount, params.orderTime.trim()) as
          | Record<string, unknown>
          | undefined;
        if (byFields) return this.mapRow(byFields, groupMap);
      }
    }

    return null;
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
    }
  ): {
    order: BigoWithdrawOrder;
    entry: LedgerEntry | null;
    zaloReplyText: string | null;
  } {
    const order = this.getOrderByIdOrCode(orderId);
    if (!order) {
      throw new Error("Không tìm thấy đơn rút đậu Bigo.");
    }
    if (order.status === "approved" || order.status === "rejected") {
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

    // Case 1: Not found on bigo.tv OR portal shows Cancelled / Rejected -> hold in PENDING (never auto-credit!)
    if (!result.verified || isPortalStatusCancelled(result.portalStatus)) {
      const isCancelled = Boolean(result.portalStatus && isPortalStatusCancelled(result.portalStatus));
      const reason = isCancelled
        ? `Đơn trên hệ thống đang ở trạng thái "${result.portalStatus}" — không cộng tiền!`
        : result.reason?.trim() || "Đơn không được ghi nhận ở hệ thống.";

      this.db
        .prepare(
          `UPDATE bigo_withdraw_orders
           SET status = 'pending', portal_verified = 0, portal_status = ?, portal_nickname = ?,
               reject_reason = ?, verified_at = ?
           WHERE id = ?`
        )
        .run(
          result.portalStatus ?? null,
          result.portalNickname ?? null,
          reason,
          now,
          order.id
        );

      this.ledger.addLog(
        "warn",
        "bigo.withdraw_unverified",
        `Đơn rút đậu #${order.shortCode} (${order.bigoId} - $${formatUsdAmount(order.usdAmount)}) chưa khớp web Bigo: ${reason}`,
        group.id
      );

      const isBlurryConfidence =
        !isCancelled && order.confidence > 0 && order.confidence < 0.8;
      const zaloReplyText = isCancelled
        ? `Đơn không được ghi nhận ở hệ thống (${result.portalStatus}) (#${order.shortCode}).`
        : isBlurryConfidence
          ? `⚠️ Ảnh bill rút đậu hơi mờ (đọc ra: ${order.bigoId} / $${formatUsdAmount(order.usdAmount)}) nên chưa đối chiếu được trên hệ thống (#${order.shortCode}). Anh/chị gửi lại ảnh rõ nét hơn giúp em nhé!`
          : `Đơn không được ghi nhận ở hệ thống (#${order.shortCode}).`;

      return {
        order: this.getOrderByIdOrCode(order.id)!,
        entry: null,
        zaloReplyText,
      };
    }

    // Case 2: Verified on bigo.tv! Enforce strict cross-group UNIQUE portalOrderKey anti-duplicate check!
    const verifiedBigoId = (result.bigoId?.trim() || order.bigoId).trim();
    const verifiedUsd =
      typeof result.usdAmount === "number" && result.usdAmount > 0
        ? Number(result.usdAmount.toFixed(2))
        : order.usdAmount;
    const verifiedBeans =
      typeof result.beansAmount === "number" && result.beansAmount > 0
        ? Math.round(result.beansAmount)
        : order.beansAmount;
    const verifiedOrderTime = result.orderTime?.trim() || order.orderTime;

    const portalOrderKey = buildBigoPortalOrderKey({
      bigoId: verifiedBigoId,
      usdAmount: verifiedUsd,
      orderTime: verifiedOrderTime,
      beansAmount: verifiedBeans,
    });

    const dupExisting = this.db
      .prepare(
        "SELECT short_code, usd_amount FROM bigo_withdraw_orders WHERE portal_order_key = ? AND id != ? LIMIT 1"
      )
      .get(portalOrderKey, order.id) as { short_code: string; usd_amount: number } | undefined;

    if (dupExisting) {
      const dupReason = `Trùng đơn rút đậu #${dupExisting.short_code} (${verifiedBigoId} - $${formatUsdAmount(dupExisting.usd_amount)}) đã đối chiếu & cộng tiền trước đó!`;
      this.db
        .prepare(
          `UPDATE bigo_withdraw_orders
           SET status = 'pending', portal_verified = 0, portal_status = ?, reject_reason = ?, verified_at = ?
           WHERE id = ?`
        )
        .run(result.portalStatus ?? null, dupReason, now, order.id);

      this.ledger.addLog("warn", "bigo.withdraw_duplicate", dupReason, group.id);
      return {
        order: this.getOrderByIdOrCode(order.id)!,
        entry: null,
        zaloReplyText: `⚠️ Đơn rút đậu này đã được tính tiền trước đó (#${dupExisting.short_code}).`,
      };
    }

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
        .run(result.portalStatus ?? null, result.portalNickname ?? null, now, order.id);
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
          result.portalStatus ?? null,
          result.portalNickname ?? null,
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
      `Đã đối chiếu web Bigo đơn #${order.shortCode}: ${verifiedBigoId} ($${formatUsdAmount(verifiedUsd)} x ${formatNumber(rateUsed)} = +${formatNumber(vndAmount)} đ) [${result.portalStatus || "OK"}]`,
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
    const group = this.ledger.getGroupById(order.groupId);
    if (!group) throw new Error("Không tìm thấy nhóm Zalo.");

    const rateInfo = this.resolveEffectiveBeanRate(group, order.usdAmount);
    if (!rateInfo) {
      throw new Error("Nhóm chưa có rate đậu hợp lệ.");
    }
    const rateUsed = rateInfo.rateVnd;
    const vndAmount = Math.round(order.usdAmount * rateUsed);
    const portalOrderKey = buildBigoPortalOrderKey({
      bigoId: order.bigoId,
      usdAmount: order.usdAmount,
      orderTime: order.orderTime,
      beansAmount: order.beansAmount,
    });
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
}
