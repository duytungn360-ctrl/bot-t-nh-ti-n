import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  BigoWithdrawOrder,
  BillDirection,
  Group,
  LedgerEntry,
  ParsedBillAI,
  TransferBill,
} from "../types.js";
import { matchOwnerBankAccount, matchOwnerSenderAccount } from "./bankMatcher.js";
import {
  formatBeanRateTiersLines,
  formatBeanWithdrawBalanceLine,
  formatUsdAmount,
} from "./beanRate.js";
import type { BcmsService } from "./bcmsService.js";
import {
  BIGO_CONFIRM_DUPLICATE_REPLY,
  isBeanEmojiGroup,
  isPortalStatusCompleted,
  type BigoService,
} from "./bigoService.js";
import {
  isBotMentioned,
  parseCtvCommand,
  parseDapThuMessage,
  parseNapTikMessage,
  type MentionSpan,
} from "./commandParser.js";
import type { ConfigService } from "./configService.js";
import {
  formatBalanceLine,
  formatDotNumber,
  formatNumber,
  formatRate,
  formatSignedVnd,
  formatVnd,
} from "./format.js";
import type { GeminiBillParser } from "./geminiBillParser.js";
import {
  isDefaultDebitThuGroupName,
  isPoGroup,
  isThuGroupName,
  type LedgerService,
} from "./ledger.js";
import {
  looksLikeFreeformPoOrderText,
  parsePoSingleMessageOrders,
  parsePoStandaloneAmountMessage,
  PoOrderQrBuffer,
  splitVndForNapas247,
  type ParsedPoPayoutOrder,
  type QuotedMessageRef,
} from "./poOrderQr.js";
import {
  decodeVietQrFromImageBuffer,
  generateVietQrPngFile,
  parseCustomerBankAccountMessage,
  resolveVietBank,
  type ParsedCustomerBankAccount,
} from "./vietqr.js";

/**
 * Formats USD amount for PO lines without thousands commas or trailing .00:
 *   54674 -> "54674"
 *   6415.50 -> "6415.5"
 */
function formatPoUsd(usd: number): string {
  const clean = Number(usd.toFixed(2));
  return String(clean);
}

/**
 * Formats compact Zalo reply for bank transfer bill screenshots:
 *  - Incoming:
 *      Nhận tiền: 2.000.000
 *      Dư: 5.000.000   (or "Dư: 0" / "Còn nợ: -140.613.030")
 *  - Outgoing (ADM):
 *      Đã chuyển: - 2.000.000
 *      Dư: 0
 * Deliberately omits bank name, transaction code, and internal #Bxxxx code.
 */
function formatBankBillBalanceLine(balance: number): string {
  const rounded = Math.round(balance);
  if (rounded > 0) return `Dư: ${formatDotNumber(rounded)}`;
  if (rounded === 0) return "Dư: 0";
  return `Còn nợ: ${formatDotNumber(rounded)}`;
}

function formatBankBillReply(
  direction: BillDirection,
  amount: number,
  balanceAfter: number
): string {
  const header =
    direction === "outgoing"
      ? `Đã chuyển: - ${formatDotNumber(amount)}`
      : `Nhận tiền: ${formatDotNumber(amount)}`;
  return [header, formatBankBillBalanceLine(balanceAfter)].join("\n");
}

/**
 * Customer payout VietQR (auto-capture customer STK, `stk`, `qr`, QR under settlements & `@Bot Dư/nợ`)
 * is enabled for:
 *  - All 🫘 bean withdrawal groups, AND
 *  - Kiểu 1 `Thụ` groups (`thuMode === "credit"` with `thuRate > 0` or group name starting with "Thụ"):
 *    customer sells thụ to ADM -> ADM pays customer via VietQR!
 * Disabled for Kiểu 2 (`thuMode === "debit"`, e.g. "Thụ ĐLKC CƯỜNG VIUU"): ADM sells thụ to customer!
 */
export function shouldEnableCustomerPayoutQr(
  group: Pick<Group, "name" | "thuRate" | "thuMode" | "poRate">
): boolean {
  // PO groups ("CTV Tùng Nhi Ck", "Ctv Test", or any group with poRate > 0) pay out PER-ORDER
  // (every order goes to a different recipient STK) — NEVER save a fixed customer payout STK!
  if (isPoGroup(group)) return false;
  // 1. All 🫘 bean withdrawal groups
  if (isBeanEmojiGroup(group.name)) return true;
  // 2. STRICTLY ONLY groups whose name starts with "Thụ" / "THỤ" / "THU" (and NOT Kiểu 2 debit like "Thụ ĐLKC CƯỜNG VIUU")!
  //    NEVER allow normal "CTV ..." groups to enable fixed customer payout STK/QR even if `thuRate > 0`!
  if (group.thuMode === "debit" || isDefaultDebitThuGroupName(group.name)) return false;
  if (group.thuMode === "credit" && isThuGroupName(group.name)) {
    return true;
  }
  return false;
}

export interface IncomingTextContext {
  group: Group;
  senderZaloId: string;
  senderName: string;
  text: string;
  mentions?: MentionSpan[];
  botOwnZaloId?: string | null;
  sourceMessageId?: string | null;
  sourceCliMsgId?: string | null;
  quotedMessage?: QuotedMessageRef | null;
  quotedImageBuffer?: Buffer | null;
  silentPendingIfOnline?: boolean;
  skipRemoteQr?: boolean;
}

export interface IncomingImageContext {
  group: Group;
  senderZaloId: string;
  senderName: string;
  imageBuffer: Buffer;
  originalExt?: string;
  botOwnZaloId?: string | null;
  sourceMessageId?: string | null;
  sourceCliMsgId?: string | null;
  caption?: string | null;
  quotedMessage?: QuotedMessageRef | null;
  preParsed?: ParsedBillAI;
  allowAiQrFallback?: boolean;
  silentPendingIfOnline?: boolean;
  skipRemoteQr?: boolean;
}

export interface ReplyAttachmentItem {
  replyText: string;
  attachmentPath?: string | null;
  attachmentUrl?: string | null;
}

export interface ProcessResult {
  replyText: string | null;
  attachmentPath?: string | null;
  attachmentUrl?: string | null;
  extraReplies?: ReplyAttachmentItem[];
  entry?: LedgerEntry | null;
  bill?: TransferBill | null;
  bigoOrder?: BigoWithdrawOrder | null;
  parsedAI?: ParsedBillAI | null;
  ignored?: boolean;
  unauthorized?: boolean;
}

export class MessageProcessor {
  private readonly poOrderQrBuffer = new PoOrderQrBuffer();

  constructor(
    private readonly ledger: LedgerService,
    private readonly config: ConfigService,
    private readonly billParser: GeminiBillParser,
    private readonly uploadsDir: string,
    private readonly bcms?: BcmsService,
    private readonly bigo?: BigoService
  ) {
    fs.mkdirSync(this.uploadsDir, { recursive: true });
  }

  /**
   * Generates a VietQR PNG image for a "🫘" group's saved payout bank account & exact VND amount.
   * Uses `config.getVietQrDefaultNote()` (empty by default so banking apps keep their default memo).
   */
  public async generateGroupPayoutQr(
    group: Group,
    amountVnd: number,
    options?: { addInfoOverride?: string | null; skipRemote?: boolean; allowManualPreview?: boolean }
  ): Promise<{ filePath: string; relativeUrl: string; source: "vietqr_api" | "offline_emvco" } | null> {
    if (!options?.allowManualPreview && !shouldEnableCustomerPayoutQr(group)) return null;
    if (!group.payoutBankCode || !group.payoutAccountNumber) return null;
    if (
      this.ledger.isOwnerBankOrOwnerName(group.payoutAccountNumber, group.payoutAccountName)
    ) {
      this.ledger.addLog(
        "warn",
        "vietqr.blocked_owner_account",
        `Chặn tạo mã VietQR trả tiền nhóm "${group.name}" vì STK (${group.payoutAccountNumber} — ${group.payoutAccountName || "?"}) trùng tài khoản Chủ chốt!`,
        group.id
      );
      return null;
    }
    const cleanAmount = Math.round(Number(amountVnd));
    if (!Number.isFinite(cleanAmount) || cleanAmount <= 0) return null;

    const addInfo =
      options?.addInfoOverride !== undefined
        ? options.addInfoOverride
        : this.config.getVietQrDefaultNote();

    try {
      const qr = await generateVietQrPngFile({
        uploadsDir: this.uploadsDir,
        bankCodeOrBin: group.payoutBankCode,
        bankName: group.payoutBankName,
        accountNumber: group.payoutAccountNumber,
        accountName: group.payoutAccountName,
        amountVnd: cleanAmount,
        addInfo: addInfo || null,
        skipRemote: options?.skipRemote,
      });
      this.ledger.addLog(
        "info",
        "vietqr.generated",
        `Tạo mã VietQR (${qr.source}) cho "${group.name}": ${group.payoutBankName || group.payoutBankCode} ${group.payoutAccountNumber} — ${formatVnd(cleanAmount)}`,
        group.id
      );
      return { filePath: qr.filePath, relativeUrl: qr.relativeUrl, source: qr.source };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.ledger.addLog(
        "warn",
        "vietqr.error",
        `Lỗi tạo mã VietQR cho "${group.name}": ${msg}`,
        group.id
      );
      return null;
    }
  }

  public async extractBankAccountFromQrImage(
    imageBuffer: Buffer,
    options?: { allowAiFallback?: boolean }
  ): Promise<ParsedCustomerBankAccount | null> {
    // 1. Fast, 100% mathematically exact offline NAPAS 247 VietQR decode (~15ms, zero API cost!)
    const decodedLocal = await decodeVietQrFromImageBuffer(imageBuffer);
    if (decodedLocal) return decodedLocal;

    // 2. Optional Gemini Vision fallback for low-res Zalo `thumb` previews or non-QR bank info screenshots
    if (!options?.allowAiFallback) return null;
    try {
      const aiRes = await this.billParser.extractBankAccountFromQrImage(imageBuffer);
      if (
        !aiRes.isBankAccountCard ||
        aiRes.confidence < 0.75 ||
        !aiRes.bankName ||
        !aiRes.accountNumber
      ) {
        return null;
      }
      const bank = resolveVietBank(aiRes.bankName);
      const cleanAcc = aiRes.accountNumber.replace(/\D/g, "");
      if (!bank || cleanAcc.length < 6 || cleanAcc.length > 19) {
        return null;
      }
      return {
        bankCode: bank.code,
        bankBin: bank.bin,
        bankName: bank.displayName,
        accountNumber: cleanAcc,
        accountName: aiRes.accountName
          ? aiRes.accountName
              .normalize("NFD")
              .replace(/[\u0300-\u036f]/g, "")
              .replace(/Đ/g, "D")
              .replace(/đ/g, "d")
              .toUpperCase()
              .trim()
          : null,
      };
    } catch {
      return null;
    }
  }

  private normalizeSimple(input: string): string {
    return input
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/Đ/g, "D")
      .replace(/đ/g, "d")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  }

  public needsQuotedPhotoDownload(group: Group, quote?: QuotedMessageRef | null): boolean {
    if (!group.isActive || !isPoGroup(group) || !quote?.photoUrl) return false;
    return this.poOrderQrBuffer.lookupQuotedPart(group.id, quote) === null;
  }

  private isOwnerBankAccountNumber(
    accountNumber: string,
    accountName?: string | null
  ): boolean {
    return this.ledger.isOwnerBankOrOwnerName(accountNumber, accountName);
  }

  private async buildPoOrderQrProcessResult(
    group: Group,
    orders: ParsedPoPayoutOrder[],
    options?: { skipRemote?: boolean }
  ): Promise<ProcessResult> {
    const validOrders = orders.filter(
      (o) =>
        o.amountVnd > 0 &&
        o.bank.bankCode &&
        o.bank.accountNumber &&
        !this.isOwnerBankAccountNumber(o.bank.accountNumber, o.bank.accountName)
    );
    if (validOrders.length === 0) {
      return { replyText: null, ignored: true };
    }

    const addInfo = this.config.getVietQrDefaultNote() || null;
    const items: ReplyAttachmentItem[] = [];

    for (const order of validOrders) {
      const chunks = splitVndForNapas247(order.amountVnd);
      const holder = order.bank.accountName ? ` (${order.bank.accountName})` : "";
      for (let i = 0; i < chunks.length; i++) {
        const chunkVnd = chunks[i];
        try {
          const qr = await generateVietQrPngFile({
            uploadsDir: this.uploadsDir,
            bankCodeOrBin: order.bank.bankCode,
            bankName: order.bank.bankName,
            accountNumber: order.bank.accountNumber,
            accountName: order.bank.accountName,
            amountVnd: chunkVnd,
            addInfo,
            skipRemote: options?.skipRemote,
          });
          const header =
            chunks.length > 1
              ? `💳 ${formatVnd(chunkVnd)} (QR ${i + 1}/${chunks.length} • Tổng ${formatVnd(order.amountVnd)})`
              : `💳 ${formatVnd(chunkVnd)}`;
          items.push({
            replyText: `${header}\n🏦 ${order.bank.bankName} — ${order.bank.accountNumber}${holder}`,
            attachmentPath: qr.filePath,
            attachmentUrl: qr.relativeUrl,
          });
          this.ledger.addLog(
            "info",
            "po.order_qr_generated",
            `Tạo VietQR bắn đơn (${qr.source}) tại "${group.name}": ${order.bank.bankName} ${order.bank.accountNumber} — ${formatVnd(chunkVnd)}${chunks.length > 1 ? ` (${i + 1}/${chunks.length})` : ""}`,
            group.id
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.ledger.addLog(
            "warn",
            "po.order_qr_error",
            `Lỗi tạo VietQR bắn đơn tại "${group.name}": ${msg}`,
            group.id
          );
        }
      }
    }

    if (items.length === 0) {
      return { replyText: null, ignored: true };
    }

    const [first, ...rest] = items;
    return {
      replyText: first.replyText,
      attachmentPath: first.attachmentPath ?? null,
      attachmentUrl: first.attachmentUrl ?? null,
      ...(rest.length > 0 ? { extraReplies: rest } : {}),
    };
  }

  private async handlePoGroupTextOrderQr(
    ctx: IncomingTextContext,
    options?: { allowAiFallback?: boolean }
  ): Promise<ProcessResult | null> {
    if (!ctx.group.isActive || !isPoGroup(ctx.group)) return null;
    if (ctx.botOwnZaloId && ctx.senderZaloId === ctx.botOwnZaloId) return null;

    const msgIds = [ctx.sourceMessageId, ctx.sourceCliMsgId];

    // Case 1: Single message containing BOTH STK + VND amount (1 or multiple orders)
    let singleOrders = parsePoSingleMessageOrders(ctx.text);
    if (
      singleOrders.length === 0 &&
      options?.allowAiFallback !== false &&
      looksLikeFreeformPoOrderText(ctx.text)
    ) {
      try {
        const aiOrders = await this.billParser.extractPoPayoutOrdersFromText(ctx.text);
        const mapped: ParsedPoPayoutOrder[] = [];
        for (const item of aiOrders) {
          const bank = resolveVietBank(item.bankName);
          if (!bank) continue;
          const cleanName = item.accountName
            ? item.accountName
                .normalize("NFD")
                .replace(/[\u0300-\u036f]/g, "")
                .replace(/Đ/g, "D")
                .replace(/đ/g, "d")
                .toUpperCase()
                .trim()
            : null;
          mapped.push({
            bank: {
              bankCode: bank.code,
              bankBin: bank.bin,
              bankName: bank.displayName,
              accountNumber: item.accountNumber,
              accountName: cleanName,
            },
            amountVnd: item.amountVnd,
          });
        }
        singleOrders = mapped;
      } catch {
        // non-fatal AI fallback failure
      }
    }

    if (singleOrders.length > 0) {
      this.poOrderQrBuffer.clearSenderPending(ctx.group.id, ctx.senderZaloId);
      return this.buildPoOrderQrProcessResult(ctx.group, singleOrders, {
        skipRemote: ctx.skipRemoteQr,
      });
    }

    // Case 2/3 Half A: Standalone bank STK text (pairs with pending/quoted amount, else buffers silently)
    const bankOnly = parseCustomerBankAccountMessage(ctx.text);
    if (bankOnly) {
      if (this.isOwnerBankAccountNumber(bankOnly.accountNumber)) return null;
      const paired = this.poOrderQrBuffer.feedBank({
        groupId: ctx.group.id,
        senderZaloId: ctx.senderZaloId,
        senderName: ctx.senderName,
        bank: bankOnly,
        msgIds,
        quote: ctx.quotedMessage,
      });
      if (paired) {
        return this.buildPoOrderQrProcessResult(ctx.group, [paired], {
          skipRemote: ctx.skipRemoteQr,
        });
      }
      this.ledger.addLog(
        "info",
        "po.order_buffered_bank",
        `[Chờ ghép tiền] ${ctx.senderName} gửi STK ${bankOnly.bankName} — ${bankOnly.accountNumber}`,
        ctx.group.id
      );
      return { replyText: null, ignored: true };
    }

    // Case 2/3 Half B: Standalone VND amount text (pairs with pending/quoted STK or QR photo, else buffers silently)
    const standaloneAmount = parsePoStandaloneAmountMessage(ctx.text);
    if (standaloneAmount !== null) {
      let quotedBankOverride: ParsedCustomerBankAccount | null = null;
      if (ctx.quotedImageBuffer) {
        const decodedQuoted = await this.extractBankAccountFromQrImage(ctx.quotedImageBuffer, {
          allowAiFallback: true,
        });
        if (decodedQuoted && !this.isOwnerBankAccountNumber(decodedQuoted.accountNumber)) {
          quotedBankOverride = decodedQuoted;
        }
      }
      const paired = this.poOrderQrBuffer.feedAmount({
        groupId: ctx.group.id,
        senderZaloId: ctx.senderZaloId,
        senderName: ctx.senderName,
        amountVnd: standaloneAmount,
        msgIds,
        quote: ctx.quotedMessage,
        quotedBankOverride,
      });
      if (paired) {
        return this.buildPoOrderQrProcessResult(ctx.group, [paired], {
          skipRemote: ctx.skipRemoteQr,
        });
      }
      this.ledger.addLog(
        "info",
        "po.order_buffered_amount",
        `[Chờ ghép STK/QR] ${ctx.senderName} gửi số tiền ${formatVnd(standaloneAmount)}`,
        ctx.group.id
      );
      return { replyText: null, ignored: true };
    }

    return null;
  }

  private async handleBeanGroupBankMessages(
    ctx: IncomingTextContext,
    isAdmin: boolean
  ): Promise<ProcessResult | null> {
    if (!ctx.group.isActive || !shouldEnableCustomerPayoutQr(ctx.group)) return null;
    const norm = this.normalizeSimple(ctx.text);

    // 1. Check saved STK: "stk" / "xem stk"
    if (norm === "stk" || norm === "xem stk" || norm === "check stk") {
      if (!ctx.group.payoutAccountNumber || !ctx.group.payoutBankCode) {
        return {
          replyText:
            "📭 Nhóm chưa lưu STK nhận tiền. Khách hoặc ADM nhắn VD: 0917737282 MB bank để bot tự lưu nhé!",
        };
      }
      const holderSuffix = ctx.group.payoutAccountName
        ? `\n• Chủ TK: ${ctx.group.payoutAccountName}`
        : "";
      return {
        replyText: `🏦 STK nhận tiền của nhóm:\n• Ngân hàng: ${ctx.group.payoutBankName || ctx.group.payoutBankCode}\n• Số TK: ${ctx.group.payoutAccountNumber}${holderSuffix}`,
      };
    }

    // 2. On-demand VietQR generation by Admin/Owner: "qr" (uses current positive balance) or "qr 575000" / "qr 575k"
    const qrMatch = norm.match(/^qr(?:\s+([0-9.,]+)\s*(k|tr|trieu|d|vnd)?)?$/);
    if (qrMatch) {
      if (!isAdmin) return null;
      if (!ctx.group.payoutAccountNumber || !ctx.group.payoutBankCode) {
        return {
          replyText:
            "⚠️ Nhóm chưa có STK nhận tiền để tạo QR! Nhắn VD: 0917737282 MB bank để lưu trước nhé.",
        };
      }
      let targetAmount = 0;
      if (qrMatch[1]) {
        const rawNum = Number(qrMatch[1].replace(/[.,](?=\d{3}\b)/g, "").replace(/,/g, "."));
        const unit = qrMatch[2] || "";
        if (Number.isFinite(rawNum) && rawNum > 0) {
          targetAmount =
            unit === "tr" || unit === "trieu"
              ? Math.round(rawNum * 1_000_000)
              : unit === "k"
                ? Math.round(rawNum * 1_000)
                : Math.round(rawNum);
        }
      } else {
        targetAmount = Math.max(0, this.ledger.getCurrentBalance(ctx.group.id));
      }

      if (targetAmount <= 0) {
        return {
          replyText:
            "ℹ️ Số dư nhóm đang ≤ 0 đ. ADM gõ qr <số tiền> (VD: qr 575000) nếu muốn tạo QR số tiền tùy chọn.",
        };
      }
      const qr = await this.generateGroupPayoutQr(ctx.group, targetAmount);
      if (!qr) {
        return { replyText: "⚠️ Không tạo được ảnh mã QR, vui lòng thử lại." };
      }
      const holder = ctx.group.payoutAccountName ? ` (${ctx.group.payoutAccountName})` : "";
      return {
        replyText: `💳 Mã VietQR thanh toán: ${formatVnd(targetAmount)}\n🏦 ${ctx.group.payoutBankName || ctx.group.payoutBankCode} — ${ctx.group.payoutAccountNumber}${holder}`,
        attachmentPath: qr.filePath,
        attachmentUrl: qr.relativeUrl,
      };
    }

    // 3. Auto-capture customer payout bank account from ADM OR customer chat (e.g. "0917737282 MB bank")
    const parsed = parseCustomerBankAccountMessage(ctx.text);
    if (!parsed) return null;

    // Never accidentally save one of the Owner's own receiving bank accounts as a customer's payout STK!
    if (this.ledger.isOwnerBankOrOwnerName(parsed.accountNumber, parsed.accountName)) {
      return null;
    }

    const hadPrev = Boolean(ctx.group.payoutAccountNumber && ctx.group.payoutBankCode);
    const sameAsPrev =
      ctx.group.payoutBankCode === parsed.bankCode &&
      ctx.group.payoutAccountNumber === parsed.accountNumber &&
      (!parsed.accountName || ctx.group.payoutAccountName === parsed.accountName);

    const updated = this.ledger.updateGroup(ctx.group.id, {
      payoutBankCode: parsed.bankCode,
      payoutBankName: parsed.bankName,
      payoutAccountNumber: parsed.accountNumber,
      payoutAccountName: parsed.accountName ?? (sameAsPrev ? ctx.group.payoutAccountName : null),
    });

    if (!updated) return null;

    this.ledger.addLog(
      "info",
      "group.payout_bank_saved",
      `${ctx.senderName} lưu STK nhận tiền nhóm "${ctx.group.name}": ${parsed.bankName} — ${parsed.accountNumber}${parsed.accountName ? ` (${parsed.accountName})` : ""}`,
      ctx.group.id
    );

    const holderLine = updated.payoutAccountName ? `\nChủ TK: ${updated.payoutAccountName}` : "";
    const prefix = sameAsPrev
      ? "✅ STK nhận tiền hiện tại"
      : hadPrev
        ? "🔄 Đã cập nhật STK nhận tiền"
        : "✅ Đã lưu STK nhận tiền";

    return {
      replyText: `${prefix}: ${parsed.bankName} — ${parsed.accountNumber}${holderLine}`,
    };
  }

  public async handleTextMessage(ctx: IncomingTextContext): Promise<ProcessResult> {
    const isOwner = this.ledger.isOwner(ctx.senderZaloId);
    const isAdmin =
      isOwner ||
      this.ledger.isAdmin({
        zaloUserId: ctx.senderZaloId,
        group: ctx.group,
        autoTrustCreator: this.config.getAutoTrustGroupCreator(),
        botOwnZaloId: ctx.botOwnZaloId,
      });

    const cmd = parseCtvCommand(ctx.text, ctx.mentions, ctx.botOwnZaloId);
    if (!cmd) {
      // Special PO groups ("CTV Tùng Nhi Ck", "Ctv Test", or poRate > 0): per-order VietQR payout generator (Cases 1, 2, 3)
      // Runs BEFORE fixed-STK handling so PO groups NEVER save a fixed customer STK!
      const poQrHandled = await this.handlePoGroupTextOrderQr(ctx);
      if (poQrHandled) return poQrHandled;

      const bankHandled = await this.handleBeanGroupBankMessages(ctx, isAdmin);
      if (bankHandled) return bankHandled;

      // "Nạp xu Tik" strict 2-line calculation (`Tik\n10k` or `Tik\n10345` without "k"):
      //  - Runs BEFORE Đập thụ so `Tik\n10k` is NEVER hijacked by Đập thụ in 🫘/Thụ groups!
      //  - tikMode === "debit" (default for CTV & 🫘 groups): ADM nạp xu Tik cho khách -> CHỈ ADM nhắn mới tính âm (- tiền, khách nợ thêm)!
      //  - tikMode === "credit" (default for "✅ Nạp Tik ..." groups): Anh nhập xu Tik từ đầu mối -> khách (hoặc ADM) nhắn tính dương (+ Dư), ADM CK trừ vào Dư!
      if (ctx.group.isActive) {
        const napTik = parseNapTikMessage(ctx.text);
        if (napTik) {
          const effectiveRate = ctx.group.tikRate;
          if (effectiveRate <= 0) {
            return { replyText: null, ignored: true };
          }
          const isCreditMode = ctx.group.tikMode === "credit";
          if (!isCreditMode && !isAdmin) {
            // Security: in CTV & 🫘 groups, customer ordering "Tik\n10k" MUST NOT bill; only ADM after topping up!
            return { replyText: null, ignored: true };
          }

          const absVnd = Math.round(napTik.tikAmount * effectiveRate);
          const vndDelta = isCreditMode ? absVnd : -absVnd;
          const entry = this.ledger.addEntry({
            groupId: ctx.group.id,
            entryType: isCreditMode ? "manual_credit" : "manual_debit",
            kcAmount: 0,
            rateUsed: effectiveRate,
            vndDelta,
            note: `Nạp Tik ${formatDotNumber(napTik.tikAmount)}*${formatRate(effectiveRate)}`,
            createdByZaloId: ctx.senderZaloId,
            createdByName: ctx.senderName,
            sourceMessageId: ctx.sourceMessageId ?? null,
          });
          this.ledger.addLog(
            "info",
            "ledger.nap_tik",
            `${ctx.senderName} nạp Tik (${isCreditMode ? "Nhập xu +" : "Nạp cho khách -"}): ${formatDotNumber(napTik.tikAmount)}*${formatRate(effectiveRate)} = ${formatSignedVnd(vndDelta)}`,
            ctx.group.id
          );

          const roundedBal = Math.round(entry.balanceAfter);
          const balanceLine =
            roundedBal < 0
              ? `Còn Nợ: ${formatDotNumber(roundedBal)} VNĐ`
              : roundedBal > 0
                ? `Dư: ${formatDotNumber(roundedBal)} VNĐ`
                : "Còn Nợ: 0 VNĐ (Đã hết nợ)";

          return {
            replyText: [
              `Nạp Tik ${formatDotNumber(napTik.tikAmount)}*${formatRate(effectiveRate)}=${formatDotNumber(absVnd)} VNĐ`,
              balanceLine,
            ].join("\n"),
            entry,
          };
        }
      }

      // "Đập thụ" calculation in Thụ groups, 🫘 groups, or any group with `thuRate > 0`:
      //  - Standard 2-line `abc\n10k` uses group's configured `thuRate`.
      //  - Inline-rate shorthand `abc 10k 320` or `abc\n10k 320` (STRICTLY ADM-only for security!)
      //    works even when `thuRate === 0` (no need to set group rate first!).
      //  - Kiểu 1 (thuMode === "credit"): Khách bán thụ cho ADM -> + tiền (+ total-balance VietQR if STK saved!)
      //  - Kiểu 2 (thuMode === "debit", VD "Thụ ĐLKC CƯỜNG VIUU"): ADM bán thụ cho Khách -> CHỈ ADM nhắn mới tính - tiền!
      const isThuEligibleGroup =
        ctx.group.thuRate > 0 ||
        isThuGroupName(ctx.group.name) ||
        isBeanEmojiGroup(ctx.group.name) ||
        ctx.group.thuMode === "debit";
      if (ctx.group.isActive && isThuEligibleGroup && !parseCustomerBankAccountMessage(ctx.text)) {
        const dapThu = parseDapThuMessage(ctx.text);
        if (dapThu) {
          const hasInlineRate = typeof dapThu.rateOverride === "number" && dapThu.rateOverride > 0;
          const isDebitMode = ctx.group.thuMode === "debit";
          if ((isDebitMode || hasInlineRate) && !isAdmin) {
            // Security: non-admin customers can NEVER override/invent an inline rate or trigger Kiểu 2 debit!
            return { replyText: null, ignored: true };
          }

          const effectiveRate = hasInlineRate ? dapThu.rateOverride! : ctx.group.thuRate;
          if (effectiveRate <= 0) {
            // Group hasn't set thuRate yet and message didn't provide an inline rate -> ignore cleanly
            return { replyText: null, ignored: true };
          }

          const absVnd = Math.round(dapThu.thuAmount * effectiveRate);
          const vndDelta = isDebitMode ? -absVnd : absVnd;
          const entry = this.ledger.addEntry({
            groupId: ctx.group.id,
            entryType: isDebitMode ? "manual_debit" : "manual_credit",
            kcAmount: 0,
            rateUsed: effectiveRate,
            vndDelta,
            note: `Đập thụ: ${dapThu.label} ${formatNumber(dapThu.thuAmount)} (${formatNumber(dapThu.thuAmount)} * ${formatRate(effectiveRate)})`,
            createdByZaloId: ctx.senderZaloId,
            createdByName: ctx.senderName,
            sourceMessageId: ctx.sourceMessageId ?? null,
          });
          this.ledger.addLog(
            "info",
            "ledger.dap_thu",
            `${ctx.senderName} đập thụ (${isDebitMode ? "Kiểu 2 ADM bán -" : "Kiểu 1 Khách đập +"}${hasInlineRate ? " • rate tay" : ""}) "${dapThu.label}": ${formatNumber(dapThu.thuAmount)} * ${formatRate(effectiveRate)} = ${formatSignedVnd(vndDelta)}`,
            ctx.group.id
          );

          let attachmentPath: string | null = null;
          let attachmentUrl: string | null = null;
          // Kiểu 1 (credit): attach VietQR for TOTAL positive group balance so ADM can pay customer in 1 scan!
          if (!isDebitMode && entry.balanceAfter > 0 && shouldEnableCustomerPayoutQr(ctx.group)) {
            const latestGroup = this.ledger.getGroupById(ctx.group.id) ?? ctx.group;
            const qr = await this.generateGroupPayoutQr(latestGroup, entry.balanceAfter);
            if (qr) {
              attachmentPath = qr.filePath;
              attachmentUrl = qr.relativeUrl;
            }
          }

          const amountLine = isDebitMode
            ? `${formatNumber(dapThu.thuAmount)} * ${formatRate(effectiveRate)} = -${formatVnd(absVnd)}`
            : `${formatNumber(dapThu.thuAmount)} * ${formatRate(effectiveRate)} = ${formatVnd(absVnd)}`;

          return {
            replyText: [
              "Đập thụ:",
              `${dapThu.label} ${formatNumber(dapThu.thuAmount)}`,
              amountLine,
              formatBeanWithdrawBalanceLine(entry.balanceAfter),
            ].join("\n"),
            attachmentPath,
            attachmentUrl,
            entry,
          };
        }
      }

      return { replyText: null, ignored: true };
    }

    // /bat or "bat bot" is allowed even while group is inactive, but ONLY for Admin/Owner
    if (cmd.type === "enable") {
      if (!isAdmin) return { replyText: null, ignored: true, unauthorized: true };
      this.ledger.updateGroup(ctx.group.id, { isActive: true });
      this.ledger.addLog("info", "bot.enable", `Admin ${ctx.senderName} bật bot tại "${ctx.group.name}"`, ctx.group.id);
      const rateInfo =
        ctx.group.kcRate > 0
          ? `Rate KC hiện tại: ${formatRate(ctx.group.kcRate)}`
          : `Chưa cài rate KC — Chủ chốt gõ "@Bot rate kc 469" để cài giá.`;
      return {
        replyText: `✅ Đã BẬT bot sổ công nợ KC cho nhóm "${ctx.group.name}".\n${rateInfo}`,
      };
    }

    if (!ctx.group.isActive) {
      return { replyText: null, ignored: true };
    }

    // Special PO group ("CTV Tùng Nhi Ck" or any group with poRate > 0):
    // ANY member in the group can run "@Bot rate po 26350" (rate > 0) and "@Bot add po 6415"!
    const isPoOpenCommand =
      isPoGroup(ctx.group) &&
      ((cmd.type === "set_po_rate" && cmd.rate > 0) || cmd.type === "add_po");

    // Tier 1: Owner-only commands (set rate kc, rate thụ, chế độ thụ, rate đậu, bảng rút đậu, @Bot Dư, @Bot nợ, OK add, @Bot chuyển, and set_po_rate/add_po OUTSIDE PO groups or turning rate po off) — STRICTLY restricted to Owner UIDs!
    const isOwnerOnlyCommand =
      cmd.type === "set_rate" ||
      cmd.type === "set_thu_rate" ||
      cmd.type === "set_thu_mode" ||
      cmd.type === "set_tik_rate" ||
      cmd.type === "set_tik_mode" ||
      cmd.type === "check_bigo_unconfirmed" ||
      cmd.type === "toggle_bigo_unconfirmed_reminder" ||
      cmd.type === "toggle_bigo_auto_followup" ||
      cmd.type === "toggle_bigo_auto_confirm_unpaid" ||
      (cmd.type === "set_po_rate" && !isPoOpenCommand) ||
      (cmd.type === "add_po" && !isPoOpenCommand) ||
      cmd.type === "set_bean_rate" ||
      cmd.type === "set_bean_rate_tiers" ||
      cmd.type === "set_balance" ||
      cmd.type === "approve_bcms_order" ||
      cmd.type === "internal_transfer";
    if (isOwnerOnlyCommand) {
      if (!isOwner) {
        const ownerNames = Array.from(
          new Set(this.ledger.listOwners().map((o) => o.displayName))
        ).join(", ");
        this.ledger.addLog(
          "warn",
          "auth.owner_only_denied",
          `Chặn lệnh "${ctx.text}" từ ${ctx.senderName} (UID ${ctx.senderZaloId} không phải Chủ chốt)`,
          ctx.group.id
        );
        // Reply clearly if sender is staff/admin or explicitly tagged @Bot; stay quiet on untagged non-admin chatter
        const shouldWarn = isAdmin || ctx.text.trim().startsWith("@");
        return {
          replyText: shouldWarn
            ? cmd.type === "approve_bcms_order" || cmd.type === "internal_transfer"
              ? `⛔ Chỉ ADM (${ownerNames || "Chủ chốt"}) mới có quyền duyệt đơn / chuyển nội bộ BCMS.`
              : `⛔ Chỉ ${ownerNames || "Chủ chốt"} mới có quyền set rate, set dư, set nợ.`
            : null,
          ignored: !shouldWarn,
          unauthorized: true,
        };
      }
    }

    // Special PO group ("CTV Tùng Nhi Ck"): if someone writes "ck 300tr 0988998636 lp bank"
    // (contains BOTH amount AND bank STK), treat it as a per-order payout QR request instead of manual_credit!
    if (
      ctx.group.isActive &&
      isPoGroup(ctx.group) &&
      cmd.type === "manual_credit" &&
      !isBotMentioned(ctx.text, ctx.mentions, ctx.botOwnZaloId) &&
      parsePoSingleMessageOrders(ctx.text).length > 0
    ) {
      const poQrHandled = await this.handlePoGroupTextOrderQr(ctx, { allowAiFallback: false });
      if (poQrHandled) return poQrHandled;
    }

    // Tier 2 vs Tier 3: read-only commands vs open PO commands vs general admin/staff commands
    const isReadOnlyCommand =
      cmd.type === "check_debt" || cmd.type === "history" || cmd.type === "daily_report";
    if (isReadOnlyCommand) {
      if (!isAdmin && !this.config.getAllowCtvCheckDebt()) {
        return { replyText: null, ignored: true, unauthorized: true };
      }
    } else if (!isOwnerOnlyCommand && !isPoOpenCommand && !isAdmin) {
      // In PO groups, non-admin customers typing "ck 300tr" mean payout request ("chuyển khoản 300tr"), not manual_credit!
      if (
        isPoGroup(ctx.group) &&
        cmd.type === "manual_credit" &&
        !isBotMentioned(ctx.text, ctx.mentions, ctx.botOwnZaloId)
      ) {
        const poQrHandled = await this.handlePoGroupTextOrderQr(ctx);
        if (poQrHandled) return poQrHandled;
      }
      this.ledger.addLog(
        "warn",
        "auth.denied",
        `Bỏ qua lệnh "${ctx.text}" từ ${ctx.senderName} (UID ${ctx.senderZaloId} không phải Admin)`,
        ctx.group.id
      );
      return { replyText: null, ignored: true, unauthorized: true };
    }

    switch (cmd.type) {
      case "disable": {
        this.ledger.updateGroup(ctx.group.id, { isActive: false });
        this.ledger.addLog("info", "bot.disable", `Admin ${ctx.senderName} tắt bot tại "${ctx.group.name}"`, ctx.group.id);
        return {
          replyText: `⏸️ Đã TẮT bot cho nhóm "${ctx.group.name}". Gõ "bat bot" để bật lại.`,
        };
      }

      case "help": {
        return {
          replyText: [
            "🤖 LỆNH SỔ CÔNG NỢ CTV KIM CƯƠNG",
            "━━━━━━━━━━━━━━━━━━━━",
            "• @Bot rate kc 469 — Đặt giá KC riêng cho nhóm (bắt buộc @Bot + rate kc)",
            "• @Bot rate tik 283.5 (hoặc @Bot rate tik chung 283.5) — Đặt rate nạp xu Tik (gõ 2 dòng: Tik ↵ 10k)",
            "• @Bot rate đậu 25000 (hoặc dán bảng giá rút đậu theo bậc đô) — Đặt rate rút đậu Bigo",
            "• add kc 50k (hoặc add kc 300k 462 để tính rate riêng cho đơn đó) — Bán KC, ghi âm nợ",
            "• @Bot chuyển <tên CTV> 200k — Chuyển nội bộ BCMS (KHÔNG tính tiền)",
            "• @Bot chuyển <tên CTV> 200k 462 — Chuyển nội bộ BCMS + TÍNH TIỀN theo rate 462",
            "• OK add (hoặc OK add 465 để tính theo rate 465 riêng đơn đó) — Duyệt & tính tiền đơn order CTV từ bcms.live",
            "• tru kc 50k — Trừ/hoàn 50,000 KC (giảm nợ)",
            "• ck 50tr (hoặc +50tr) — Cộng tiền khách CK thủ công",
            "• tru tien 5tr (hoặc -5tr) — Ghi nợ thêm tiền mặt",
            "• @Bot Dư 23000000 / @Bot nợ 50000000 — Set mốc số dư/nợ gốc (bắt buộc @Bot)",
            "• no / lich su / chot ngay — Xem công nợ & chốt sổ",
            "• duyet B1234 / duyet D1234 / xoa K1234 / undo — Duyệt bill / Xóa / Hoàn tác",
            "• 📸 CTV gửi ảnh bill CK hoặc bill rút đậu Bigo -> AI tự đọc, đối chiếu web & cộng sổ!",
          ].join("\n"),
        };
      }

      case "set_rate": {
        this.ledger.updateGroup(ctx.group.id, { kcRate: cmd.rate });
        this.ledger.addLog(
          "info",
          "rate.updated",
          `${ctx.senderName} đổi rate KC nhóm "${ctx.group.name}" thành ${formatRate(cmd.rate)}`,
          ctx.group.id
        );
        return {
          replyText: `✅ Đã đặt rate KC: ${formatRate(cmd.rate)} đ/KC`,
        };
      }

      case "set_thu_rate": {
        this.ledger.updateGroup(ctx.group.id, { thuRate: cmd.rate });
        this.ledger.addLog(
          "info",
          "thu_rate.updated",
          `${ctx.senderName} đặt Rate thụ nhóm "${ctx.group.name}" thành ${formatRate(cmd.rate)}`,
          ctx.group.id
        );
        return {
          replyText:
            cmd.rate > 0
              ? `Đã set Rate thụ ${formatRate(cmd.rate)}`
              : "Đã tắt Rate thụ cho nhóm này.",
        };
      }

      case "set_thu_mode": {
        this.ledger.updateGroup(ctx.group.id, { thuMode: cmd.mode });
        this.ledger.addLog(
          "info",
          "thu_mode.updated",
          `${ctx.senderName} đổi chế độ Đập thụ nhóm "${ctx.group.name}" sang ${cmd.mode === "debit" ? "Kiểu 2 (ADM bán thụ -)" : "Kiểu 1 (Khách bán thụ + & QR)"}`,
          ctx.group.id
        );
        return {
          replyText:
            cmd.mode === "debit"
              ? "✅ Đã đặt chế độ Đập thụ Kiểu 2 (ADM bán thụ cho Khách — chỉ ADM nhắn 2 dòng mới tính âm - tiền)."
              : "✅ Đã đặt chế độ Đập thụ Kiểu 1 (Khách đập thụ cho ADM — tính + tiền & tự tạo mã VietQR thanh toán theo tổng Dư).",
        };
      }

      case "set_po_rate": {
        this.ledger.updateGroup(ctx.group.id, { poRate: cmd.rate });
        this.ledger.addLog(
          "info",
          "po_rate.updated",
          `${ctx.senderName} đặt rate Po nhóm "${ctx.group.name}" thành ${formatRate(cmd.rate)}`,
          ctx.group.id
        );
        return {
          replyText:
            cmd.rate > 0
              ? `rate Po đã sét: ${formatRate(cmd.rate)}`
              : "Đã tắt rate Po cho nhóm này.",
        };
      }

      case "set_tik_rate": {
        if (cmd.applyGlobal) {
          const res = this.ledger.setGlobalCtvBeanTikRate(cmd.rate);
          this.ledger.addLog(
            "info",
            "tik_rate.updated_global",
            `${ctx.senderName} đặt rate Tik chung ${formatRate(cmd.rate)} cho ${res.updatedCount} nhóm CTV & 🫘`,
            ctx.group.id
          );
          return {
            replyText:
              cmd.rate > 0
                ? `✅ Đã đặt rate Tik chung ${formatRate(cmd.rate)} cho ${res.updatedCount} nhóm CTV & 🫘 (không ảnh hưởng nhóm nhập Tik).`
                : `Đã tắt rate Tik chung cho ${res.updatedCount} nhóm CTV & 🫘.`,
          };
        }
        this.ledger.updateGroup(ctx.group.id, { tikRate: cmd.rate });
        this.ledger.addLog(
          "info",
          "tik_rate.updated",
          `${ctx.senderName} đặt rate Tik nhóm "${ctx.group.name}" thành ${formatRate(cmd.rate)} (${ctx.group.tikMode})`,
          ctx.group.id
        );
        const modeHint =
          ctx.group.tikMode === "credit"
            ? " (nhóm nhập xu: khách gõ Tik ↵ 10k cộng Dư +, ADM CK trừ Dư)"
            : " (nạp cho khách: ADM gõ Tik ↵ 10k tính nợ -)";
        return {
          replyText:
            cmd.rate > 0
              ? `✅ Đã đặt rate Tik: ${formatRate(cmd.rate)}${modeHint}`
              : "Đã tắt rate Tik cho nhóm này.",
        };
      }

      case "set_tik_mode": {
        this.ledger.updateGroup(ctx.group.id, { tikMode: cmd.mode });
        this.ledger.addLog(
          "info",
          "tik_mode.updated",
          `${ctx.senderName} đổi chế độ Nạp Tik nhóm "${ctx.group.name}" sang ${cmd.mode === "credit" ? "Nhập xu (+)" : "Nạp cho khách (-)"}`,
          ctx.group.id
        );
        return {
          replyText:
            cmd.mode === "credit"
              ? "✅ Đã đặt chế độ Nạp Tik: Nhập xu đầu mối (+) — khách nhắn Tik ↵ 10k cộng Dư, ADM chuyển khoản trừ Dư."
              : "✅ Đã đặt chế độ Nạp Tik: Nạp cho khách (-) — chỉ ADM nhắn Tik ↵ 10k mới tính âm nợ thêm.",
        };
      }

      case "check_bigo_unconfirmed": {
        if (!this.bigo) {
          return { replyText: "⚠️ Tính năng Bigo chưa được kích hoạt." };
        }
        this.bigo.requestManualUnconfirmedScan();
        return {
          replyText: this.bigo.formatUnconfirmedSummaryForAdmin(),
        };
      }

      case "toggle_bigo_unconfirmed_reminder": {
        const updated = this.config.updateBigoUnconfirmedReminderConfig({
          enabled: cmd.enabled,
        });
        this.ledger.addLog(
          "info",
          "bigo.unconfirmed_config_updated",
          `${ctx.senderName} ${updated.enabled ? "BẬT" : "TẮT"} tự động nhắc đơn Bigo chưa xác nhận.`,
          ctx.group.id
        );
        return {
          replyText: updated.enabled
            ? `✅ Đã BẬT tự động nhắc đơn "Hóa đơn chưa được xác nhận" (lần 1 sau ${updated.firstDelayMinutes}p, lặp ${updated.repeatIntervalMinutes}p, tối đa ${updated.maxReminders} lần, khung ${String(updated.quietStartHour).padStart(2, "0")}:00–${String(updated.quietEndHour).padStart(2, "0")}:${String(updated.quietEndMinute).padStart(2, "0")}).`
            : `⏸️ Đã TẮT tự động nhắc đơn "Hóa đơn chưa được xác nhận".`,
        };
      }

      case "toggle_bigo_auto_followup": {
        const updated = this.config.updateBigoUnconfirmedReminderConfig({
          autoFollowUpOfficialReview: cmd.enabled,
        });
        this.ledger.addLog(
          "info",
          "bigo.unconfirmed_config_updated",
          `${ctx.senderName} ${updated.autoFollowUpOfficialReview ? "BẬT" : "TẮT"} tự bấm "Từ mình theo dõi → Xác nhận" cho đơn Chờ đánh giá chính thức.`,
          ctx.group.id
        );
        return {
          replyText: updated.autoFollowUpOfficialReview
            ? `✅ Đã BẬT tự động bấm "Từ mình theo dõi → Xác nhận" cho mọi đơn "Chờ đánh giá chính thức" trên bigo.tv (chỉ chạy lúc rảnh bill rút đậu).`
            : `⏸️ Đã TẮT tự động bấm "Từ mình theo dõi → Xác nhận" trên bigo.tv.`,
        };
      }

      case "toggle_bigo_auto_confirm_unpaid": {
        const updated = this.config.updateBigoUnconfirmedReminderConfig({
          autoConfirmUnpaidOrder: cmd.enabled,
        });
        this.ledger.addLog(
          "info",
          "bigo.unconfirmed_config_updated",
          `${ctx.senderName} ${updated.autoConfirmUnpaidOrder ? "BẬT" : "TẮT"} tự bấm "Xác nhận thanh toán → Tôi đã đọc và đồng ý → Xác nhận" cho đơn Chưa thanh toán.`,
          ctx.group.id
        );
        return {
          replyText: updated.autoConfirmUnpaidOrder
            ? `✅ Đã BẬT tự động bấm "Xác nhận → Tôi đã đọc và đồng ý → Xác nhận" cho đơn "Chưa thanh toán" & "Không nhận đơn đặt" trên bigo.tv (chỉ chạy lúc rảnh bill rút đậu).`
            : `⏸️ Đã TẮT tự động xác nhận cho đơn "Chưa thanh toán" & "Không nhận đơn đặt" trên bigo.tv.`,
        };
      }

      case "add_po": {
        const rate = cmd.rateOverride ?? ctx.group.poRate;
        if (!rate || rate <= 0) {
          return {
            replyText: `⚠️ Nhóm chưa cài rate Po! Hãy nhắn "@Bot rate po 26350" trước khi add po nhé.`,
          };
        }
        const vndAmount = Math.round(cmd.usdAmount * rate);
        const usdDisplay = formatPoUsd(cmd.usdAmount);
        const noteText = cmd.note
          ? `Po: ${usdDisplay}*${formatRate(rate)} (${cmd.note})`
          : `Po: ${usdDisplay}*${formatRate(rate)}`;
        const entry = this.ledger.addEntry({
          groupId: ctx.group.id,
          entryType: "manual_credit",
          kcAmount: 0,
          rateUsed: rate,
          vndDelta: vndAmount,
          note: noteText,
          createdByZaloId: ctx.senderZaloId,
          createdByName: ctx.senderName,
          sourceMessageId: ctx.sourceMessageId ?? null,
        });
        this.ledger.addLog(
          "info",
          "po.added",
          `${ctx.senderName} nhập Po ${usdDisplay}*${formatRate(rate)} = +${formatVnd(vndAmount)} (Dư: ${formatVnd(entry.balanceAfter)})`,
          ctx.group.id
        );
        return {
          replyText: [
            `Po: ${usdDisplay}*${formatRate(rate)}: +${formatVnd(vndAmount)}`,
            formatBeanWithdrawBalanceLine(entry.balanceAfter),
          ].join("\n"),
          entry,
        };
      }

      case "sub_po": {
        const rate = cmd.rateOverride ?? ctx.group.poRate;
        if (!rate || rate <= 0) {
          return {
            replyText: `⚠️ Nhóm chưa cài rate Po! Hãy nhắn "@Bot rate po 26350" trước khi trừ po nhé.`,
          };
        }
        const vndAmount = Math.round(cmd.usdAmount * rate);
        const usdDisplay = formatPoUsd(cmd.usdAmount);
        const noteText = cmd.note
          ? `Trừ Po: ${usdDisplay}*${formatRate(rate)} (${cmd.note})`
          : `Trừ Po: ${usdDisplay}*${formatRate(rate)}`;
        const entry = this.ledger.addEntry({
          groupId: ctx.group.id,
          entryType: "manual_debit",
          kcAmount: 0,
          rateUsed: rate,
          vndDelta: -vndAmount,
          note: noteText,
          createdByZaloId: ctx.senderZaloId,
          createdByName: ctx.senderName,
          sourceMessageId: ctx.sourceMessageId ?? null,
        });
        this.ledger.addLog(
          "info",
          "po.subtracted",
          `${ctx.senderName} trừ Po ${usdDisplay}*${formatRate(rate)} = -${formatVnd(vndAmount)} (Dư: ${formatVnd(entry.balanceAfter)})`,
          ctx.group.id
        );
        return {
          replyText: [
            `Trừ Po: ${usdDisplay}*${formatRate(rate)}: -${formatVnd(vndAmount)}`,
            formatBeanWithdrawBalanceLine(entry.balanceAfter),
          ].join("\n"),
          entry,
        };
      }

      case "set_bean_rate": {
        if (isBeanEmojiGroup(ctx.group.name)) {
          return {
            replyText:
              "⚠️ Tất cả nhóm có 🫘 dùng chung 1 bảng rate rút đậu đồng bộ (không set riêng từng nhóm để tránh lệch giá).\n👉 Anh nhắn bảng rút đậu vào chat riêng với Bot để cập nhật và gửi đồng bộ toàn bộ nhóm 🫘 nhé!",
          };
        }
        this.ledger.updateGroup(ctx.group.id, { beanRate: cmd.rate, beanRateTiers: null });
        this.ledger.addLog(
          "info",
          "bean_rate.updated",
          `${ctx.senderName} đặt rate rút đậu cố định nhóm "${ctx.group.name}": ${formatNumber(cmd.rate)} đ/đô`,
          ctx.group.id
        );
        return {
          replyText: `✅ Đã đặt rate rút đậu: ${formatNumber(cmd.rate)} đ/đô`,
        };
      }

      case "set_bean_rate_tiers": {
        if (cmd.applyGlobal) {
          this.config.setDefaultBeanRateTiers(cmd.tiers);
          this.ledger.addLog(
            "info",
            "bean_rate.global_tiers_updated",
            `${ctx.senderName} cập nhật bảng rate rút đậu mặc định (${cmd.tiers.length} bậc)`,
            ctx.group.id
          );
          return {
            replyText: [
              `✅ Đã cập nhật bảng rate rút đậu MẶC ĐỊNH (${cmd.tiers.length} bậc):`,
              ...formatBeanRateTiersLines(cmd.tiers),
            ].join("\n"),
          };
        }

        if (isBeanEmojiGroup(ctx.group.name)) {
          return {
            replyText:
              "⚠️ Tất cả nhóm có 🫘 dùng chung 1 bảng rate rút đậu đồng bộ (không set riêng lẻ).\n👉 Anh nhắn bảng rút đậu vào chat riêng với Bot để cập nhật đồng bộ & gửi thông báo tới toàn bộ nhóm 🫘 nhé!",
          };
        }

        this.ledger.updateGroup(ctx.group.id, { beanRate: 0, beanRateTiers: cmd.tiers });
        this.ledger.addLog(
          "info",
          "bean_rate.tiers_updated",
          `${ctx.senderName} cập nhật bảng rate rút đậu nhóm "${ctx.group.name}" (${cmd.tiers.length} bậc)`,
          ctx.group.id
        );
        return {
          replyText: [
            `✅ Đã cập nhật bảng rate rút đậu cho nhóm:`,
            ...formatBeanRateTiersLines(cmd.tiers),
          ].join("\n"),
        };
      }

      case "add_kc": {
        const rate = cmd.rateOverride ?? ctx.group.kcRate;
        if (!rate || rate <= 0) {
          return {
            replyText: `⚠️ Nhóm chưa cài rate KC! Hãy nhắn "@Bot rate kc 469" trước khi add kc nhé.`,
          };
        }

        // Determine effective BCMS sync mode (explicit group setting OR global default approve_pending)
        const effectiveBcmsMode =
          ctx.group.bcmsSyncMode !== "off"
            ? ctx.group.bcmsSyncMode
            : this.config.getBcmsGlobalApprovePending()
              ? "approve_pending"
              : "off";

        // Mode: approve_pending / two_way_realtime — STRICTLY ONLY for groups that already have mapped BCMS CTVs!
        // Prevents a Zalo group from EVER approving an order belonging to an unconnected CTV/group.
        const hasMappedBcmsCtvs = (ctx.group.bcmsCtvs?.length ?? 0) > 0;
        if (
          this.bcms &&
          hasMappedBcmsCtvs &&
          (effectiveBcmsMode === "approve_pending" || effectiveBcmsMode === "two_way_realtime")
        ) {
          if (!isOwner) {
            const ownerNames = Array.from(
              new Set(this.ledger.listOwners().map((o) => o.displayName))
            ).join(", ");
            return {
              replyText: `⛔ Nhóm đang bật tự duyệt yêu cầu bcms.live — chỉ ${ownerNames || "Chủ chốt"} mới được duyệt ADD KC.`,
              unauthorized: true,
            };
          }
          try {
            const task = this.bcms.enqueueTask({
              group: ctx.group,
              action: "add_kc",
              executionMode: "approve_pending",
              kcAmount: cmd.kcAmount,
              rateUsed: rate,
              note: cmd.note || null,
              requestedByZaloId: ctx.senderZaloId,
              requestedByName: ctx.senderName,
              alreadyRecordedInLedger: false,
            });
            const extensionOnline = this.bcms.isExtensionOnline();
            if (ctx.silentPendingIfOnline && extensionOnline) {
              // Fast path on live Zalo: skip intermediate "⏳" message so approval reply fires immediately with 0 queue lag
              return { replyText: null };
            }
            const rateHint =
              cmd.rateOverride !== null ? ` (rate riêng ${formatRate(rate)})` : "";
            const offlineHint = !extensionOnline
              ? "\n⚠️ Chrome Extension trên bcms.live đang chưa kết nối — hãy mở tab https://bcms.live/fund/request-pending để tự duyệt!"
              : "";
            return {
              replyText:
                `⏳ Đang kiểm tra đơn chờ duyệt ${formatNumber(cmd.kcAmount)} KC${rateHint} trên bcms.live (#${task.shortCode})...` +
                offlineHint,
            };
          } catch (err) {
            return {
              replyText: `⚠️ Không thể kiểm tra duyệt trên bcms.live: ${err instanceof Error ? err.message : "Lỗi"}`,
            };
          }
        }

        // Mode: bridge_confirm — push to bcms.live Chuyển modal; record debt only after bcms.live confirms!
        if (
          this.bcms &&
          ctx.group.bcmsSyncMode === "bridge_confirm" &&
          ctx.group.bcmsCtvId &&
          ctx.group.bcmsCtvName
        ) {
          if (!isOwner) {
            const ownerNames = Array.from(
              new Set(this.ledger.listOwners().map((o) => o.displayName))
            ).join(", ");
            return {
              replyText: `⛔ Nhóm đang bật đồng bộ trực tiếp bcms.live — chỉ ${ownerNames || "Chủ chốt"} mới được đẩy lệnh ADD KC sang bcms.live.`,
              unauthorized: true,
            };
          }
          try {
            const task = this.bcms.enqueueTask({
              group: ctx.group,
              action: "add_kc",
              executionMode: "create_transfer",
              kcAmount: cmd.kcAmount,
              rateUsed: rate,
              note: cmd.note || null,
              requestedByZaloId: ctx.senderZaloId,
              requestedByName: ctx.senderName,
              alreadyRecordedInLedger: false,
            });
            return {
              replyText: `⏳ Đã đẩy lệnh #${task.shortCode} (Chuyển ${formatNumber(cmd.kcAmount)} KC ➔ ${ctx.group.bcmsCtvName} [BCMS #${ctx.group.bcmsCtvId}]) sang Chrome bcms.live.\n👉 Kiểm tra & bấm Tiếp tục trên bcms.live để hoàn tất và tự ghi công nợ!`,
            };
          } catch (err) {
            return {
              replyText: `⚠️ Không thể đẩy lệnh sang bcms.live: ${err instanceof Error ? err.message : "Lỗi"}`,
            };
          }
        }

        const totalVnd = Math.round(cmd.kcAmount * rate);
        const vndDelta = -totalVnd;

        const entry = this.ledger.addEntry({
          groupId: ctx.group.id,
          entryType: "add_kc",
          kcAmount: cmd.kcAmount,
          rateUsed: rate,
          vndDelta,
          note: cmd.note || `ADD KC ${formatNumber(cmd.kcAmount)}`,
          createdByZaloId: ctx.senderZaloId,
          createdByName: ctx.senderName,
          sourceMessageId: ctx.sourceMessageId ?? null,
        });

        // Mode: ledger_and_queue — recorded in ledger immediately AND pre-fill bcms.live for Owner!
        let bcmsHint = "";
        if (
          this.bcms &&
          isOwner &&
          ctx.group.bcmsSyncMode === "ledger_and_queue" &&
          ctx.group.bcmsCtvId &&
          ctx.group.bcmsCtvName
        ) {
          try {
            const task = this.bcms.enqueueTask({
              group: ctx.group,
              action: "add_kc",
              kcAmount: cmd.kcAmount,
              rateUsed: rate,
              note: cmd.note || null,
              requestedByZaloId: ctx.senderZaloId,
              requestedByName: ctx.senderName,
              alreadyRecordedInLedger: true,
            });
            bcmsHint = `\n🔗 Đã điền sẵn #${task.shortCode} cho ${ctx.group.bcmsCtvName} trên bcms.live`;
          } catch (err) {
            bcmsHint = `\n⚠️ Chưa đẩy được sang bcms.live: ${err instanceof Error ? err.message : "Lỗi"}`;
          }
        }

        this.ledger.addLog(
          "info",
          "kc.added",
          `${ctx.senderName} ADD KC ${formatNumber(cmd.kcAmount)} x ${formatRate(rate)} = ${formatSignedVnd(vndDelta)} (Dư nợ: ${formatVnd(entry.balanceAfter)})`,
          ctx.group.id
        );

        const noteSuffix = cmd.note ? ` (${cmd.note})` : "";
        return {
          replyText:
            [
              `ADD KC: ${formatNumber(cmd.kcAmount)} | rate ${formatRate(rate)} | ${formatSignedVnd(vndDelta)}${noteSuffix}`,
              formatBalanceLine(entry.balanceAfter),
            ].join("\n") + bcmsHint,
          entry,
        };
      }

      case "internal_transfer": {
        if (!this.bcms) {
          return { replyText: "⚠️ Kết nối bcms.live chưa được bật trên hệ thống." };
        }

        // STRICT GROUP-ONLY WHITELIST: ONLY search CTVs already linked to THIS exact Zalo group!
        const resolved = this.bcms.resolveGroupCtvByQuery(ctx.group, cmd.ctvQuery);
        if (resolved.status === "no_mapped_ctvs") {
          return {
            replyText: `⛔ Nhóm "${ctx.group.name}" chưa gắn tài khoản CTV BCMS nào. Không thể chuyển nội bộ — hãy gắn CTV ở Dashboard trước nhé!`,
          };
        }
        if (resolved.status === "not_found") {
          const list = resolved.available
            .map((c) => `• ${c.bcmsName} (#${c.bcmsUserId})`)
            .join("\n");
          return {
            replyText: [
              `⛔ Không tìm thấy CTV "${cmd.ctvQuery}" trong danh sách đã gắn của nhóm "${ctx.group.name}" (chặn để không chuyển nhầm sang nhóm khác!):`,
              list,
            ].join("\n"),
          };
        }
        if (resolved.status === "ambiguous") {
          const list = resolved.candidates
            .map((c) => `• ${c.bcmsName} (#${c.bcmsUserId})`)
            .join("\n");
          return {
            replyText: [
              `⚠️ Có ${resolved.candidates.length} CTV cùng khớp trong nhóm "${ctx.group.name}" — anh ghi rõ hơn tên hoặc #ID để không chuyển nhầm:`,
              list,
            ].join("\n"),
          };
        }

        const targetCtv = resolved.ctv;
        const explicitRate =
          cmd.rateOverride !== null && cmd.rateOverride > 0 ? cmd.rateOverride : 0;
        try {
          // Rule:
          //  - "@Bot chuyển <ctv> <kc> <rate>" (explicitRate > 0) -> internal transfer on BCMS AND bill VND!
          //  - "@Bot chuyển <ctv> <kc>" (explicitRate === 0)       -> internal transfer ONLY (zero billing)!
          const task = this.bcms.enqueueTask({
            group: ctx.group,
            action: "add_kc",
            executionMode: "create_transfer",
            kcAmount: cmd.kcAmount,
            rateUsed: explicitRate,
            note: null,
            requestedByZaloId: ctx.senderZaloId,
            requestedByName: ctx.senderName,
            alreadyRecordedInLedger: false,
            targetBcmsCtvId: targetCtv.bcmsUserId,
            targetBcmsCtvName: targetCtv.bcmsName,
          });

          const extensionOnline = this.bcms.isExtensionOnline();
          if (ctx.silentPendingIfOnline && extensionOnline) {
            return { replyText: null };
          }
          const offlineHint = !extensionOnline
            ? "\n⚠️ Chrome Extension trên bcms.live đang chưa kết nối — hãy mở tab https://bcms.live/fund!"
            : "";
          const modeLabel =
            explicitRate > 0 ? `rate ${formatRate(explicitRate)}` : "không tính tiền";
          return {
            replyText:
              `⏳ Đang chuyển nội bộ ${formatNumber(cmd.kcAmount)} KC (${modeLabel}) cho ${targetCtv.bcmsName} (#${targetCtv.bcmsUserId}) trên bcms.live (#${task.shortCode})...` +
              offlineHint,
          };
        } catch (err) {
          return {
            replyText: `⚠️ Không thể chuyển nội bộ: ${err instanceof Error ? err.message : "Lỗi"}`,
          };
        }
      }

      case "sub_kc": {
        const rate = cmd.rateOverride ?? ctx.group.kcRate;
        if (!rate || rate <= 0) {
          return {
            replyText: `⚠️ Nhóm chưa cài rate KC! Hãy nhắn "@Bot rate kc 469" trước khi trừ kc nhé.`,
          };
        }

        if (
          this.bcms &&
          ctx.group.bcmsSyncMode === "bridge_confirm" &&
          ctx.group.bcmsCtvId &&
          ctx.group.bcmsCtvName
        ) {
          if (!isOwner) {
            const ownerNames = Array.from(
              new Set(this.ledger.listOwners().map((o) => o.displayName))
            ).join(", ");
            return {
              replyText: `⛔ Nhóm đang bật đồng bộ trực tiếp bcms.live — chỉ ${ownerNames || "Chủ chốt"} mới được đẩy lệnh TRỪ KC sang bcms.live.`,
              unauthorized: true,
            };
          }
          try {
            const task = this.bcms.enqueueTask({
              group: ctx.group,
              action: "sub_kc",
              kcAmount: cmd.kcAmount,
              rateUsed: rate,
              note: cmd.note || null,
              requestedByZaloId: ctx.senderZaloId,
              requestedByName: ctx.senderName,
              alreadyRecordedInLedger: false,
            });
            return {
              replyText: `⏳ Đã đẩy lệnh #${task.shortCode} (Thu hồi ${formatNumber(cmd.kcAmount)} KC của ${ctx.group.bcmsCtvName} [BCMS #${ctx.group.bcmsCtvId}]) sang Chrome bcms.live.\n👉 Xác nhận trên bcms.live để hoàn tất & tự giảm công nợ!`,
            };
          } catch (err) {
            return {
              replyText: `⚠️ Không thể đẩy lệnh sang bcms.live: ${err instanceof Error ? err.message : "Lỗi"}`,
            };
          }
        }

        const totalVnd = Math.round(cmd.kcAmount * rate);
        const entry = this.ledger.addEntry({
          groupId: ctx.group.id,
          entryType: "sub_kc",
          kcAmount: -cmd.kcAmount,
          rateUsed: rate,
          vndDelta: totalVnd,
          note: cmd.note || `TRỪ KC ${formatNumber(cmd.kcAmount)}`,
          createdByZaloId: ctx.senderZaloId,
          createdByName: ctx.senderName,
          sourceMessageId: ctx.sourceMessageId ?? null,
        });

        let bcmsHint = "";
        if (
          this.bcms &&
          isOwner &&
          ctx.group.bcmsSyncMode === "ledger_and_queue" &&
          ctx.group.bcmsCtvId &&
          ctx.group.bcmsCtvName
        ) {
          try {
            const task = this.bcms.enqueueTask({
              group: ctx.group,
              action: "sub_kc",
              kcAmount: cmd.kcAmount,
              rateUsed: rate,
              note: cmd.note || null,
              requestedByZaloId: ctx.senderZaloId,
              requestedByName: ctx.senderName,
              alreadyRecordedInLedger: true,
            });
            bcmsHint = `\n🔗 Đã mở sẵn Thu hồi #${task.shortCode} cho ${ctx.group.bcmsCtvName} trên bcms.live`;
          } catch (err) {
            bcmsHint = `\n⚠️ Chưa đẩy được sang bcms.live: ${err instanceof Error ? err.message : "Lỗi"}`;
          }
        }

        this.ledger.addLog(
          "info",
          "kc.subtracted",
          `${ctx.senderName} TRỪ KC ${formatNumber(cmd.kcAmount)} x ${formatRate(rate)} = ${formatSignedVnd(totalVnd)}`,
          ctx.group.id
        );

        const noteSuffix = cmd.note ? ` (${cmd.note})` : "";
        return {
          replyText:
            [
              `TRỪ KC: ${formatNumber(cmd.kcAmount)} | rate ${formatRate(rate)} | ${formatSignedVnd(totalVnd)}${noteSuffix}`,
              formatBalanceLine(entry.balanceAfter),
            ].join("\n") + bcmsHint,
          entry,
        };
      }

      case "manual_credit": {
        const entry = this.ledger.addEntry({
          groupId: ctx.group.id,
          entryType: "manual_credit",
          kcAmount: 0,
          rateUsed: null,
          vndDelta: cmd.amount,
          note: cmd.note || "Nhận chuyển khoản (nhập tay)",
          createdByZaloId: ctx.senderZaloId,
          createdByName: ctx.senderName,
          sourceMessageId: ctx.sourceMessageId ?? null,
        });

        this.ledger.addLog(
          "info",
          "ledger.credit",
          `${ctx.senderName} cộng tiền ${formatSignedVnd(cmd.amount)} (Còn: ${formatVnd(entry.balanceAfter)})`,
          ctx.group.id
        );

        const noteSuffix = cmd.note ? ` | ${cmd.note}` : "";
        return {
          replyText: [
            `NHẬN TIỀN: ${formatSignedVnd(cmd.amount)}${noteSuffix}`,
            formatBalanceLine(entry.balanceAfter),
          ].join("\n"),
          entry,
        };
      }

      case "manual_debit": {
        const entry = this.ledger.addEntry({
          groupId: ctx.group.id,
          entryType: "manual_debit",
          kcAmount: 0,
          rateUsed: null,
          vndDelta: -cmd.amount,
          note: cmd.note || "Ghi nợ thêm (nhập tay)",
          createdByZaloId: ctx.senderZaloId,
          createdByName: ctx.senderName,
          sourceMessageId: ctx.sourceMessageId ?? null,
        });

        this.ledger.addLog(
          "info",
          "ledger.debit",
          `${ctx.senderName} ghi nợ ${formatSignedVnd(-cmd.amount)} (Còn: ${formatVnd(entry.balanceAfter)})`,
          ctx.group.id
        );

        const noteSuffix = cmd.note ? ` | ${cmd.note}` : "";
        return {
          replyText: [
            `GHI NỢ: ${formatSignedVnd(-cmd.amount)}${noteSuffix}`,
            formatBalanceLine(entry.balanceAfter),
          ].join("\n"),
          entry,
        };
      }

      case "set_balance": {
        const defaultNote =
          cmd.mode === "credit"
            ? `Set mốc số dư: ${formatDotNumber(cmd.absoluteAmount)} VNĐ`
            : `Set mốc nợ: ${formatDotNumber(cmd.absoluteAmount)}`;

        const entry = this.ledger.setTargetBalance({
          groupId: ctx.group.id,
          targetBalance: cmd.targetBalance,
          note: cmd.note || defaultNote,
          createdByZaloId: ctx.senderZaloId,
          createdByName: ctx.senderName,
        });

        this.ledger.addLog(
          "info",
          "ledger.set_balance",
          `${ctx.senderName} đặt mốc ${cmd.mode === "credit" ? "số dư" : "nợ"} nhóm thành ${formatVnd(entry.balanceAfter)}`,
          ctx.group.id
        );

        const replyText =
          cmd.mode === "credit"
            ? `Đã set số dư thành: ${formatDotNumber(cmd.absoluteAmount)} VNĐ`
            : `Đã set nợ ${formatDotNumber(cmd.absoluteAmount)}`;

        let attachmentPath: string | null = null;
        let attachmentUrl: string | null = null;
        if (shouldEnableCustomerPayoutQr(ctx.group) && cmd.absoluteAmount > 0) {
          const latestGroup = this.ledger.getGroupById(ctx.group.id) ?? ctx.group;
          const qr = await this.generateGroupPayoutQr(latestGroup, cmd.absoluteAmount);
          if (qr) {
            attachmentPath = qr.filePath;
            attachmentUrl = qr.relativeUrl;
          }
        }

        return {
          replyText,
          attachmentPath,
          attachmentUrl,
          entry,
        };
      }

      case "check_debt": {
        const stats = this.ledger.getGroupStats(ctx.group.id);
        const lines = [
          `📊 CÔNG NỢ — ${ctx.group.name}`,
          `Rate KC hiện tại: ${ctx.group.kcRate > 0 ? `${formatRate(ctx.group.kcRate)} đ/KC` : "Chưa cài"}`,
          ...(isPoGroup(ctx.group)
            ? [
                `Rate Po hiện tại: ${ctx.group.poRate > 0 ? `${formatRate(ctx.group.poRate)} đ/USD` : "Chưa cài"}`,
              ]
            : []),
          `Hôm nay: Bán ${formatNumber(stats.todayKcSold)} KC (${formatVnd(stats.todayKcValueVnd)}) | Đã CK: +${formatVnd(stats.todayCreditedVnd)}`,
          formatBalanceLine(stats.currentBalance),
        ];
        if (stats.pendingBillsCount > 0) {
          lines.push(`⏳ Có ${stats.pendingBillsCount} bill CK đang chờ Admin duyệt.`);
        }
        return { replyText: lines.join("\n") };
      }

      case "daily_report": {
        const stats = this.ledger.getGroupStats(ctx.group.id);
        const todayStr = new Date().toLocaleDateString("vi-VN");
        return {
          replyText: [
            `📋 CHỐT SỔ NGÀY ${todayStr} — ${ctx.group.name}`,
            `• Rate KC: ${ctx.group.kcRate > 0 ? formatRate(ctx.group.kcRate) : "Chưa cài"}`,
            `• Tổng KC hôm nay: ${formatNumber(stats.todayKcSold)} KC (-${formatVnd(stats.todayKcValueVnd)})`,
            `• Tổng tiền CK hôm nay: +${formatVnd(stats.todayCreditedVnd)}`,
            `━━━━━━━━━━━━━━━━━━━━`,
            formatBalanceLine(stats.currentBalance),
          ].join("\n"),
        };
      }

      case "history": {
        const entries = this.ledger.listEntries(ctx.group.id, cmd.limit);
        if (entries.length === 0) {
          return { replyText: "📭 Nhóm chưa có lịch sử giao dịch nào." };
        }
        const lines = [
          `📜 ${entries.length} GIAO DỊCH GẦN NHẤT`,
          ...entries.map((e) => {
            const time = new Date(e.createdAt).toLocaleTimeString("vi-VN", {
              hour: "2-digit",
              minute: "2-digit",
            });
            if (e.entryType === "add_kc") {
              return `• #${e.shortCode} [${time}] ADD KC ${formatNumber(e.kcAmount)} (r${e.rateUsed ?? 0}): ${formatSignedVnd(e.vndDelta)}`;
            }
            if (e.entryType === "sub_kc") {
              return `• #${e.shortCode} [${time}] TRỪ KC ${formatNumber(Math.abs(e.kcAmount))} (r${e.rateUsed ?? 0}): ${formatSignedVnd(e.vndDelta)}`;
            }
            return `• #${e.shortCode} [${time}] ${formatSignedVnd(e.vndDelta)}${e.note ? ` — ${e.note}` : ""}`;
          }),
          "━━━━━━━━━━━━━━━━━━━━",
          formatBalanceLine(this.ledger.getCurrentBalance(ctx.group.id)),
        ];
        return { replyText: lines.join("\n") };
      }

      case "undo": {
        const removed = this.ledger.undoLatestEntry(ctx.group.id);
        if (!removed) {
          return { replyText: "📭 Không có giao dịch nào để hoàn tác." };
        }
        const newBal = this.ledger.getCurrentBalance(ctx.group.id);
        this.ledger.addLog(
          "warn",
          "ledger.undo",
          `${ctx.senderName} hoàn tác giao dịch #${removed.shortCode} (${formatSignedVnd(removed.vndDelta)})`,
          ctx.group.id
        );
        return {
          replyText: [
            `↩️ Đã hoàn tác #${removed.shortCode} (${formatSignedVnd(removed.vndDelta)})`,
            formatBalanceLine(newBal),
          ].join("\n"),
        };
      }

      case "approve_bcms_order": {
        if (!isOwner) {
          const ownerNames = Array.from(
            new Set(this.ledger.listOwners().map((o) => o.displayName))
          ).join(", ");
          this.ledger.addLog(
            "warn",
            "auth.owner_only_denied",
            `Chặn lệnh "${ctx.text}" từ ${ctx.senderName} (UID ${ctx.senderZaloId} không phải Chủ chốt)`,
            ctx.group.id
          );
          return {
            replyText: `⛔ Chỉ ${ownerNames || "Chủ chốt"} mới được nhắn "OK add" duyệt đơn BCMS.`,
            unauthorized: true,
          };
        }

        if (!this.bcms) {
          return { replyText: "⚠️ Kết nối bcms.live chưa được bật trên hệ thống." };
        }

        const openAlerts = this.bcms.listOpenPendingAlertsForGroup(ctx.group.id);
        if (openAlerts.length === 0) {
          return {
            replyText: `📭 Hiện không có đơn order chờ duyệt nào của nhóm "${ctx.group.name}" trên BCMS.`,
          };
        }

        let effectiveRequestId = cmd.requestId;
        if (!effectiveRequestId && ctx.quotedMessage?.text) {
          const quoteIdMatch = ctx.quotedMessage.text.match(/#(\d{5,10})\b/);
          if (quoteIdMatch) {
            effectiveRequestId = quoteIdMatch[1];
          }
        }

        let targetAlert = openAlerts[0];
        if (effectiveRequestId) {
          const byId = openAlerts.find((a) => a.bcmsRequestId === effectiveRequestId);
          if (!byId) {
            return {
              replyText: `⚠️ Không tìm thấy đơn chờ #${effectiveRequestId} thuộc nhóm "${ctx.group.name}". (Đơn thuộc nhóm khác hoặc đã xử lý!)`,
            };
          }
          targetAlert = byId;
        } else if (openAlerts.length > 1) {
          const listText = openAlerts
            .slice(0, 5)
            .map(
              (a) =>
                `• #${a.bcmsRequestId} — CTV ${a.bcmsCtvName}: ${formatNumber(a.kcAmount)} KC`
            )
            .join("\n");
          const rateSample = cmd.rateOverride !== null ? ` ${formatRate(cmd.rateOverride)}` : "";
          return {
            replyText: [
              `⚠️ Nhóm đang có ${openAlerts.length} đơn order chờ duyệt cùng lúc:`,
              listText,
              `👉 ADM reply thẳng tin báo đơn hoặc nhắn "OK add <mã đơn>${rateSample}" (VD: OK add ${openAlerts[0].bcmsRequestId}${rateSample}) để duyệt chính xác nhé!`,
            ].join("\n"),
          };
        }

        // Strict cross-group verification: re-confirm this CTV STILL belongs to THIS exact Zalo group!
        const stillBelongsToGroup = ctx.group.bcmsCtvs.some(
          (c) => c.bcmsUserId === targetAlert.bcmsCtvId
        );
        if (!stillBelongsToGroup) {
          return {
            replyText: `⛔ Nick BCMS "${targetAlert.bcmsCtvName}" (#${targetAlert.bcmsCtvId}) không còn gắn với nhóm "${ctx.group.name}". Từ chối duyệt để chống nhầm nhóm!`,
          };
        }

        const rate = cmd.rateOverride ?? ctx.group.kcRate;
        if (!rate || rate <= 0) {
          return {
            replyText: `⚠️ Nhóm chưa cài rate KC! Hãy nhắn "@Bot rate kc 469" (hoặc "OK add 469") trước khi duyệt nhé.`,
          };
        }

        try {
          const task = this.bcms.enqueueTask({
            group: ctx.group,
            action: "add_kc",
            executionMode: "approve_pending",
            kcAmount: targetAlert.kcAmount,
            rateUsed: rate,
            note: null,
            requestedByZaloId: ctx.senderZaloId,
            requestedByName: ctx.senderName,
            alreadyRecordedInLedger: false,
            targetBcmsRequestId: targetAlert.bcmsRequestId,
            targetBcmsCtvId: targetAlert.bcmsCtvId,
            targetBcmsCtvName: targetAlert.bcmsCtvName,
          });

          const extensionOnline = this.bcms.isExtensionOnline();
          if (ctx.silentPendingIfOnline && extensionOnline) {
            return { replyText: null };
          }
          const rateHint =
            cmd.rateOverride !== null ? ` (rate riêng ${formatRate(rate)})` : "";
          const offlineHint = !extensionOnline
            ? "\n⚠️ Chrome Extension trên bcms.live đang chưa kết nối — hãy mở tab https://bcms.live/fund/request-pending!"
            : "";
          return {
            replyText:
              `⏳ Đang duyệt đơn #${targetAlert.bcmsRequestId} (${targetAlert.bcmsCtvName} — ${formatNumber(targetAlert.kcAmount)} KC${rateHint}) trên bcms.live (#${task.shortCode})...` +
              offlineHint,
          };
        } catch (err) {
          return {
            replyText: `⚠️ Không thể duyệt đơn #${targetAlert.bcmsRequestId}: ${err instanceof Error ? err.message : "Lỗi"}`,
          };
        }
      }

      case "approve_bill": {
        try {
          if (this.bigo) {
            const bigoReviewed = this.bigo.reviewOrderManual(cmd.code, {
              groupId: ctx.group.id,
              status: "approved",
              reviewerName: ctx.senderName,
            });
            if (bigoReviewed) {
              let attachmentPath: string | null = null;
              let attachmentUrl: string | null = null;
              if (
                bigoReviewed.order.status === "approved" &&
                isBeanEmojiGroup(ctx.group.name)
              ) {
                const latestGroup = this.ledger.getGroupById(ctx.group.id) ?? ctx.group;
                // QR amount = TOTAL positive group balance (tổng số Dư của nhóm 🫘), NOT just the single order!
                const totalPositiveBalance = bigoReviewed.entry
                  ? bigoReviewed.entry.balanceAfter
                  : this.ledger.getCurrentBalance(latestGroup.id);
                if (totalPositiveBalance > 0) {
                  const qr = await this.generateGroupPayoutQr(latestGroup, totalPositiveBalance);
                  if (qr) {
                    attachmentPath = qr.filePath;
                    attachmentUrl = qr.relativeUrl;
                  }
                }
              }
              return {
                replyText: bigoReviewed.zaloReplyText,
                attachmentPath,
                attachmentUrl,
                entry: bigoReviewed.entry,
                bigoOrder: bigoReviewed.order,
              };
            }
          }

          const approved = this.ledger.reviewTransferBill(cmd.code, {
            groupId: ctx.group.id,
            status: "approved",
            reviewerName: ctx.senderName,
          });
          if (!approved) {
            return { replyText: `❌ Không tìm thấy bill #${cmd.code} trong nhóm này.` };
          }
          const newBal = this.ledger.getCurrentBalance(ctx.group.id);
          const signedAmount =
            approved.direction === "outgoing"
              ? `-${formatVnd(approved.amount)}`
              : `+${formatVnd(approved.amount)}`;
          const label = approved.direction === "outgoing" ? "ADMIN CK" : "NHẬN CK";
          this.ledger.addLog(
            "info",
            "bill.approved",
            `${ctx.senderName} duyệt bill #${approved.shortCode} (${label} ${signedAmount})`,
            ctx.group.id
          );
          return {
            replyText: formatBankBillReply(approved.direction, approved.amount, newBal),
            bill: approved,
          };
        } catch (err) {
          return {
            replyText: `⚠️ Không thể duyệt #${cmd.code}: ${err instanceof Error ? err.message : "Lỗi"}`,
          };
        }
      }

      case "cancel_code": {
        const deletedEntry = this.ledger.deleteEntryByIdOrCode(ctx.group.id, cmd.code);
        if (deletedEntry) {
          const newBal = this.ledger.getCurrentBalance(ctx.group.id);
          this.ledger.addLog(
            "warn",
            "ledger.deleted",
            `${ctx.senderName} xóa dòng sổ #${deletedEntry.shortCode} (${formatSignedVnd(deletedEntry.vndDelta)})`,
            ctx.group.id
          );
          return {
            replyText: [
              `🗑️ Đã xóa giao dịch #${deletedEntry.shortCode} (${formatSignedVnd(deletedEntry.vndDelta)})`,
              formatBalanceLine(newBal),
            ].join("\n"),
          };
        }

        const rejectedBill = this.ledger.reviewTransferBill(cmd.code, {
          groupId: ctx.group.id,
          status: "rejected",
          reviewerName: ctx.senderName,
        });
        if (rejectedBill) {
          const newBal = this.ledger.getCurrentBalance(ctx.group.id);
          this.ledger.addLog(
            "warn",
            "bill.rejected",
            `${ctx.senderName} từ chối bill #${rejectedBill.shortCode}`,
            ctx.group.id
          );
          return {
            replyText: [
              `❌ Đã hủy bill #${rejectedBill.shortCode} (${formatVnd(rejectedBill.amount)})`,
              formatBalanceLine(newBal),
            ].join("\n"),
            bill: rejectedBill,
          };
        }

        if (this.bigo) {
          const rejectedBigo = this.bigo.reviewOrderManual(cmd.code, {
            groupId: ctx.group.id,
            status: "rejected",
            reviewerName: ctx.senderName,
          });
          if (rejectedBigo) {
            return {
              replyText: rejectedBigo.zaloReplyText,
              bigoOrder: rejectedBigo.order,
            };
          }
        }

        return { replyText: `Không tìm thấy mã #${cmd.code} trong nhóm này.` };
      }
    }
  }

  /**
   * Parallel-safe Stage 1 helper for multi-photo bursts (5-7+ photos sent at once):
   *  - Computes SHA-256 hash and skips Gemini OCR immediately if exact image is already in DB.
   *  - Otherwise runs Gemini Vision OCR (bounded by `ocrSemaphore`) WITHOUT mutating ledger state,
   *    so Stage 2 can commit all 5-7 photos in strict FIFO arrival order with zero race conditions!
   */
  public async preParseImageForGroup(
    group: Group,
    imageBuffer: Buffer
  ): Promise<{ imageHash: string; skippedDuplicate: boolean; parsedAI?: ParsedBillAI }> {
    const imageHash = crypto.createHash("sha256").update(imageBuffer).digest("hex");
    if (!group.isActive) {
      return { imageHash, skippedDuplicate: true };
    }
    if (this.ledger.findDuplicateBill(group.id, { imageHash })) {
      return { imageHash, skippedDuplicate: true };
    }
    if (this.bigo && this.bigo.findDuplicateOrder({ imageHash })) {
      return { imageHash, skippedDuplicate: true };
    }
    const ownerBanks = this.ledger.listOwnerBanks();
    const hintNames = Array.from(
      new Set([
        "Nguyễn Duy Tùng",
        "Lê Diễm Nhi",
        ...ownerBanks.filter((b) => b.isActive).map((b) => b.accountName),
      ])
    );
    const parsedAI = await this.billParser.parseTransferBillImage(imageBuffer, {
      groupName: group.name,
      memberNames: hintNames,
    });
    return { imageHash, skippedDuplicate: false, parsedAI };
  }

  public async handleImageMessage(ctx: IncomingImageContext): Promise<ProcessResult> {
    if (!ctx.group.isActive) {
      return { replyText: null, ignored: true };
    }

    const imageHash = crypto.createHash("sha256").update(ctx.imageBuffer).digest("hex");

    // 1. Duplicate exact image check BEFORE spending a Gemini API call (checks BOTH transfer bills & Bigo bean withdrawals!)
    const existingSameImage = this.ledger.findDuplicateBill(ctx.group.id, { imageHash });
    if (existingSameImage) {
      this.ledger.addLog(
        "warn",
        "bill.duplicate_image",
        `Ảnh bill trùng lặp với #${existingSameImage.shortCode} từ ${ctx.senderName}`,
        ctx.group.id
      );
      return {
        replyText: `⚠️ Ảnh bill này đã được cộng trước đó ở mã #${existingSameImage.shortCode} (${formatVnd(existingSameImage.amount)}). Bot bỏ qua để tránh cộng 2 lần!`,
        bill: existingSameImage,
      };
    }

    if (this.bigo) {
      const existingBigoImage = this.bigo.findDuplicateOrder({ imageHash });
      if (existingBigoImage) {
        this.ledger.addLog(
          "warn",
          "bigo.duplicate_image",
          `Ảnh rút đậu trùng lặp với #${existingBigoImage.shortCode} (${existingBigoImage.bigoId} - $${formatUsdAmount(existingBigoImage.usdAmount)}, status=${existingBigoImage.status})`,
          ctx.group.id
        );
        const dupReply =
          existingBigoImage.status === "verifying"
            ? `⏳ Đơn rút đậu này đang được đối chiếu trên web Bigo (#${existingBigoImage.shortCode}), anh/chị đợi vài giây nhé!`
            : existingBigoImage.status === "duplicate" &&
                existingBigoImage.rejectReason?.startsWith("Bill xác nhận")
              ? BIGO_CONFIRM_DUPLICATE_REPLY
              : `⚠️ Đơn rút đậu này đã được tính tiền trước đó (#${existingBigoImage.shortCode}).`;
        return {
          replyText: dupReply,
          bigoOrder: existingBigoImage,
        };
      }
    }

    // 2. Gemini AI Vision OCR
    const ownerBanks = this.ledger.listOwnerBanks();
    const hintNames = Array.from(
      new Set([
        "Nguyễn Duy Tùng",
        "Lê Diễm Nhi",
        ...ownerBanks.filter((b) => b.isActive).map((b) => b.accountName),
      ])
    );
    const parsedAI =
      ctx.preParsed ??
      (await this.billParser.parseTransferBillImage(ctx.imageBuffer, {
        groupName: ctx.group.name,
        memberNames: hintNames,
      }));

    // 2B. Handle Bigo Bean Withdrawal Receipt ("Rút đậu Bigo")!
    if (parsedAI.documentType === "bigo_bean_withdraw" && this.bigo) {
      const ext = (ctx.originalExt || ".jpg").replace(/[^a-zA-Z0-9.]/g, "") || ".jpg";
      const filename = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}${ext.startsWith(".") ? ext : `.${ext}`}`;
      fs.writeFileSync(path.join(this.uploadsDir, filename), ctx.imageBuffer);

      if (parsedAI.bigoOrderStatus === "rejected") {
        this.ledger.addLog(
          "warn",
          "bigo.withdraw_rejected_bill",
          `Ảnh bill rút đậu báo đã hủy/từ chối từ ${ctx.senderName}`,
          ctx.group.id
        );
        return {
          replyText: `⚠️ Bill rút đậu này báo ĐÃ HỦY / TỪ CHỐI nên bot không cộng tiền.`,
          parsedAI,
        };
      }

      const bigoId = parsedAI.bigoId?.trim() || "";
      const usdAmount = Number(parsedAI.usdAmount ?? 0);
      if (!bigoId || !Number.isFinite(usdAmount) || usdAmount <= 0) {
        return {
          replyText: `⚠️ Đã nhận ảnh bill rút đậu nhưng ảnh mờ, chưa đọc rõ Bigo ID hoặc số USD. Anh/chị gửi lại ảnh rõ nét giúp em nhé!`,
          parsedAI,
        };
      }

      // Cross-group duplicate protection by (bigoId + usdAmount + orderTime) for approved/verifying orders
      const dupOrder = this.bigo.findDuplicateOrder({
        bigoId,
        usdAmount,
        orderTime: parsedAI.transferTime,
        beansAmount: parsedAI.beansAmount,
      });
      if (dupOrder) {
        if (dupOrder.status === "verifying") {
          this.ledger.addLog(
            "warn",
            "bigo.duplicate_order",
            `Chặn trùng đơn rút đậu ${bigoId} ($${formatUsdAmount(usdAmount)}) trùng #${dupOrder.shortCode} (status=verifying)`,
            ctx.group.id
          );
          return {
            replyText: `⏳ Đơn rút đậu này đang được đối chiếu trên web Bigo (#${dupOrder.shortCode}), anh/chị đợi vài giây nhé!`,
            bigoOrder: dupOrder,
            parsedAI,
          };
        }

        const isConfirmationBill =
          parsedAI.bigoOrderStatus === "completed" ||
          (parsedAI.bigoOrderStatus !== "under_review" &&
            Boolean(dupOrder.portalStatus && isPortalStatusCompleted(dupOrder.portalStatus)));

        const recordedDup = this.bigo.recordDuplicateOrder({
          group: ctx.group,
          senderZaloId: ctx.senderZaloId,
          senderName: ctx.senderName,
          parsedAI,
          imagePath: filename,
          imageHash,
          sourceMessageId: ctx.sourceMessageId ?? null,
          duplicateOfShortCode: dupOrder.shortCode,
          portalStatus: dupOrder.portalStatus,
          portalNickname: dupOrder.portalNickname,
          portalVerified: dupOrder.portalVerified,
          isConfirmationBill,
        });
        return {
          replyText: recordedDup.zaloReplyText,
          bigoOrder: recordedDup.order,
          parsedAI,
        };
      }

      const order = this.bigo.createOrderFromBill({
        group: ctx.group,
        senderZaloId: ctx.senderZaloId,
        senderName: ctx.senderName,
        parsedAI,
        imagePath: filename,
        imageHash,
        sourceMessageId: ctx.sourceMessageId ?? null,
      });

      const bigoOnline = this.bigo.isBigoPortalTabOnline();
      if (ctx.silentPendingIfOnline && bigoOnline) {
        // Fast path on live Zalo: Chrome Extension verifies on bigo.tv and immediately sends exact "Rút đậu: BO8386..." reply!
        return { replyText: null, bigoOrder: order, parsedAI };
      }

      const offlineHint = !bigoOnline
        ? `\n⚠️ Chrome chưa mở tab https://www.bigo.tv/static-fed/reseller/index.html?source=quickly_pay#/withdrawOrderList — mở tab Bigo để tự đối chiếu hoặc ADM gõ "duyet ${order.shortCode}".`
        : "";
      return {
        replyText:
          `⏳ Đang đối chiếu đơn rút đậu ${order.bigoId} ($${formatUsdAmount(order.usdAmount)}) trên web Bigo (#${order.shortCode})...` +
          offlineHint,
        bigoOrder: order,
        parsedAI,
      };
    }

    // 2C. Handle PingPong / Payoneer USD Import Receipt ("po_usd_transfer") ONLY in PO groups (e.g. "CTV Tùng Nhi Ck")!
    if (parsedAI.documentType === "po_usd_transfer") {
      if (!isPoGroup(ctx.group)) {
        this.ledger.addLog(
          "info",
          "po.ignored_non_po_group",
          `Bỏ qua ảnh bill USD (${parsedAI.usdAmount ?? "?"} USD) vì nhóm "${ctx.group.name}" không phải nhóm nhập Po.`,
          ctx.group.id
        );
        return { replyText: null, parsedAI, ignored: true };
      }

      if (parsedAI.transferStatus === "failed") {
        this.ledger.addLog(
          "warn",
          "po.failed_transfer",
          `Ảnh bill Po USD báo giao dịch thất bại từ ${ctx.senderName}`,
          ctx.group.id
        );
        return {
          replyText: `⚠️ Bill Po này báo GIAO DỊCH THẤT BẠI nên bot không cộng tiền.`,
          parsedAI,
        };
      }

      const usdAmount = Number(parsedAI.usdAmount ?? 0);
      if (!Number.isFinite(usdAmount) || usdAmount <= 0 || parsedAI.confidence < 0.72) {
        return {
          replyText: `⚠️ Đã nhận ảnh bill Po nhưng ảnh mờ hoặc chưa rõ số USD. Anh/chị gửi ảnh rõ hơn hoặc gõ "@Bot add po <số đô>" nhé!`,
          parsedAI,
        };
      }

      const rate = ctx.group.poRate;
      const usdDisplay = formatPoUsd(usdAmount);
      if (!rate || rate <= 0) {
        return {
          replyText: `⚠️ Nhóm chưa cài rate Po! Hãy nhắn "@Bot rate po 26350" trước, rồi gửi lại ảnh hoặc gõ "@Bot add po ${usdDisplay}" nhé.`,
          parsedAI,
        };
      }

      const ext = (ctx.originalExt || ".jpg").replace(/[^a-zA-Z0-9.]/g, "") || ".jpg";
      const filename = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}${ext.startsWith(".") ? ext : `.${ext}`}`;
      fs.writeFileSync(path.join(this.uploadsDir, filename), ctx.imageBuffer);

      const vndAmount = Math.round(usdAmount * rate);
      // Never store a static recipient PingPong Client ID as transactionCode (would collide on next payment!)
      const rawTx = parsedAI.transactionCode?.trim() || null;
      const rawRecAcc = parsedAI.receiverAccount?.trim() || null;
      const safeTxCode = rawTx && rawTx !== rawRecAcc ? rawTx : null;

      const entryNote = parsedAI.receiverName
        ? `Po: ${usdDisplay}*${formatRate(rate)} (${parsedAI.receiverName})`
        : `Po: ${usdDisplay}*${formatRate(rate)}`;

      const { bill, entry } = this.ledger.createTransferBill({
        groupId: ctx.group.id,
        direction: "incoming",
        senderZaloId: ctx.senderZaloId,
        senderName: ctx.senderName,
        amount: vndAmount,
        bankName: parsedAI.bankName || "PingPong (PO)",
        senderNameRaw: parsedAI.senderName,
        receiverNameRaw: parsedAI.receiverName,
        receiverAccountRaw: parsedAI.receiverAccount,
        receiverBankRaw: parsedAI.receiverBank || parsedAI.bankName || "PingPong",
        bankMatchNote: `PO USD: ${usdDisplay} USD * ${formatRate(rate)}`,
        transactionCode: safeTxCode,
        transferTime: parsedAI.transferTime,
        memo: parsedAI.memo || `Po: ${usdDisplay}*${formatRate(rate)}`,
        imagePath: filename,
        imageHash,
        confidence: parsedAI.confidence,
        aiReasoning: parsedAI.reasoning,
        aiRawJson: JSON.stringify(parsedAI),
        status: "approved",
        sourceMessageId: ctx.sourceMessageId ?? null,
        rateUsedOverride: rate,
        entryNoteOverride: entryNote,
      });

      this.ledger.addLog(
        "info",
        "po.bill_auto_approved",
        `Bill Po #${bill.shortCode} (${ctx.senderName}): ${usdDisplay}*${formatRate(rate)} = +${formatVnd(vndAmount)}`,
        ctx.group.id
      );

      const currentBal = entry?.balanceAfter ?? this.ledger.getCurrentBalance(ctx.group.id);
      return {
        replyText: [
          `Po: ${usdDisplay}*${formatRate(rate)}: +${formatVnd(vndAmount)}`,
          formatBeanWithdrawBalanceLine(currentBal),
        ].join("\n"),
        bill,
        entry,
        parsedAI,
      };
    }

    const isNonBillOrUnpaidCard =
      !parsedAI.isTransferBill ||
      ((!parsedAI.amount || parsedAI.amount <= 0) &&
        parsedAI.transferStatus !== "success" &&
        parsedAI.transferStatus !== "failed");

    if (isNonBillOrUnpaidCard) {
      // Auto-capture customer VietQR image sent in 🫘 or Kiểu 1 Thụ group chat
      // (local offline NAPAS decode first, Gemini Vision fallback ONLY for blurry/screenshot QR cards;
      //  strictly disabled for Kiểu 2 "Thụ ĐLKC CƯỜNG VIUU"!).
      const isBotSelf = Boolean(ctx.botOwnZaloId && ctx.senderZaloId === ctx.botOwnZaloId);

      // Special PO group ("CTV Tùng Nhi Ck") Case 3: QR photo + Amount (in either order, caption, or quote) -> generate exact-amount VietQR!
      if (!isBotSelf && isPoGroup(ctx.group)) {
        const decodedQr = await this.extractBankAccountFromQrImage(ctx.imageBuffer, {
          allowAiFallback: ctx.allowAiQrFallback ?? !ctx.preParsed,
        });
        if (decodedQr && !this.isOwnerBankAccountNumber(decodedQr.accountNumber)) {
          const aiNameMatchesAcc =
            parsedAI.receiverName &&
            (!parsedAI.receiverAccount ||
              parsedAI.receiverAccount.replace(/\D/g, "") ===
                decodedQr.accountNumber.replace(/\D/g, ""))
              ? parsedAI.receiverName
                  .normalize("NFD")
                  .replace(/[\u0300-\u036f]/g, "")
                  .replace(/Đ/g, "D")
                  .replace(/đ/g, "d")
                  .toUpperCase()
                  .trim()
              : null;
          const enrichedBank: ParsedCustomerBankAccount = {
            ...decodedQr,
            accountName: decodedQr.accountName ?? aiNameMatchesAcc,
          };
          const captionAmountVnd = ctx.caption
            ? parsePoStandaloneAmountMessage(ctx.caption)
            : null;
          const paired = this.poOrderQrBuffer.feedBank({
            groupId: ctx.group.id,
            senderZaloId: ctx.senderZaloId,
            senderName: ctx.senderName,
            bank: enrichedBank,
            msgIds: [ctx.sourceMessageId, ctx.sourceCliMsgId],
            quote: ctx.quotedMessage,
            captionAmountVnd,
          });
          if (paired) {
            const qrResult = await this.buildPoOrderQrProcessResult(ctx.group, [paired], {
              skipRemote: ctx.skipRemoteQr,
            });
            return { ...qrResult, parsedAI };
          }
          this.ledger.addLog(
            "info",
            "po.order_buffered_qr",
            `[Chờ ghép tiền] ${ctx.senderName} gửi ảnh QR ${enrichedBank.bankName} — ${enrichedBank.accountNumber}${enrichedBank.accountName ? ` (${enrichedBank.accountName})` : ""}`,
            ctx.group.id
          );
          return { replyText: null, parsedAI, ignored: true };
        }
      }

      if (!isBotSelf && shouldEnableCustomerPayoutQr(ctx.group)) {
        const decodedQr = await this.extractBankAccountFromQrImage(ctx.imageBuffer, {
          allowAiFallback: ctx.allowAiQrFallback ?? !ctx.preParsed,
        });
        if (decodedQr) {
          const aiNameMatchesAcc =
            parsedAI.receiverName &&
            (!parsedAI.receiverAccount ||
              parsedAI.receiverAccount.replace(/\D/g, "") ===
                decodedQr.accountNumber.replace(/\D/g, ""))
              ? parsedAI.receiverName.trim().toUpperCase()
              : null;
          const resolvedCandidateName = decodedQr.accountName ?? aiNameMatchesAcc;
          const matchesOwnerAcc = this.ledger.isOwnerBankOrOwnerName(
            decodedQr.accountNumber,
            resolvedCandidateName
          );
          if (!matchesOwnerAcc) {
            const hadPrev = Boolean(ctx.group.payoutAccountNumber && ctx.group.payoutBankCode);
            const sameAsPrev =
              ctx.group.payoutBankCode === decodedQr.bankCode &&
              ctx.group.payoutAccountNumber === decodedQr.accountNumber;
            const resolvedAccountName =
              resolvedCandidateName ?? (sameAsPrev ? ctx.group.payoutAccountName : null);
            const updated = this.ledger.updateGroup(ctx.group.id, {
              payoutBankCode: decodedQr.bankCode,
              payoutBankName: decodedQr.bankName,
              payoutAccountNumber: decodedQr.accountNumber,
              payoutAccountName: resolvedAccountName,
            });
            if (updated) {
              const isSilentThuGroup = !isBeanEmojiGroup(ctx.group.name);
              this.ledger.addLog(
                "info",
                "group.payout_bank_saved_qr",
                `${isSilentThuGroup ? "[Âm thầm] " : ""}${ctx.senderName} gửi ảnh QR nhận tiền nhóm "${ctx.group.name}": ${decodedQr.bankName} — ${decodedQr.accountNumber}${resolvedAccountName ? ` (${resolvedAccountName})` : ""}`,
                ctx.group.id
              );
              // In Thụ Kiểu 1 groups, stay 100% SILENT when capturing QR so ADM can drop & pin QRs without chat spam!
              if (isSilentThuGroup) {
                return {
                  replyText: null,
                  parsedAI,
                };
              }
              const holderLine = updated.payoutAccountName
                ? `\nChủ TK: ${updated.payoutAccountName}`
                : "";
              const prefix = sameAsPrev
                ? "✅ STK nhận tiền hiện tại (từ ảnh QR)"
                : hadPrev
                  ? "🔄 Đã cập nhật STK nhận tiền từ ảnh QR"
                  : "✅ Đã tự đọc mã QR & lưu STK nhận tiền";
              return {
                replyText: `${prefix}: ${decodedQr.bankName} — ${decodedQr.accountNumber}${holderLine}`,
                parsedAI,
              };
            }
          }
        }
      }

      this.ledger.addLog(
        "info",
        "image.ignored",
        `Bỏ qua ảnh thường / thẻ QR từ ${ctx.senderName}: ${parsedAI.reasoning}`,
        ctx.group.id
      );
      return { replyText: null, parsedAI, ignored: true };
    }

    // Save receipt image locally for audit
    const ext = (ctx.originalExt || ".jpg").replace(/[^a-zA-Z0-9.]/g, "") || ".jpg";
    const filename = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}${ext.startsWith(".") ? ext : `.${ext}`}`;
    fs.writeFileSync(path.join(this.uploadsDir, filename), ctx.imageBuffer);

    if (parsedAI.transferStatus === "failed") {
      this.ledger.addLog(
        "warn",
        "bill.failed_transfer",
        `Ảnh bill giao dịch thất bại từ ${ctx.senderName}`,
        ctx.group.id
      );
      return {
        replyText: `⚠️ Bill chuyển khoản này báo GIAO DỊCH THẤT BẠI nên bot không trừ nợ.`,
        parsedAI,
      };
    }

    // 3. Check duplicate transaction code across ALL CTV groups (prevents reusing a bill in another group!)
    const dupTx = parsedAI.transactionCode
      ? this.ledger.findDuplicateBill(ctx.group.id, {
          transactionCode: parsedAI.transactionCode,
        })
      : null;

    if (dupTx) {
      const { bill: dupBill } = this.ledger.createTransferBill({
        groupId: ctx.group.id,
        senderZaloId: ctx.senderZaloId,
        senderName: ctx.senderName,
        amount: parsedAI.amount ?? 0,
        bankName: parsedAI.bankName,
        senderNameRaw: parsedAI.senderName,
        receiverNameRaw: parsedAI.receiverName,
        receiverAccountRaw: parsedAI.receiverAccount,
        receiverBankRaw: parsedAI.receiverBank,
        transactionCode: parsedAI.transactionCode,
        transferTime: parsedAI.transferTime,
        memo: parsedAI.memo,
        imagePath: filename,
        imageHash,
        confidence: parsedAI.confidence,
        aiReasoning: `TRÙNG MÃ GIAO DỊCH với #${dupTx.shortCode}. ${parsedAI.reasoning}`,
        aiRawJson: JSON.stringify(parsedAI),
        status: "pending",
        duplicateOfBillId: dupTx.id,
        sourceMessageId: ctx.sourceMessageId ?? null,
      });

      this.ledger.addLog(
        "warn",
        "bill.duplicate_txcode",
        `Cảnh báo trùng mã GD ${parsedAI.transactionCode} (#${dupBill.shortCode} trùng #${dupTx.shortCode})`,
        ctx.group.id
      );

      return {
        replyText: [
          `🚨 CẢNH BÁO TRÙNG MÃ GIAO DỊCH (#${dupBill.shortCode})`,
          `Mã GD ${parsedAI.transactionCode} đã tồn tại ở bill #${dupTx.shortCode} (${formatVnd(dupTx.amount)})!`,
          `Chờ Admin kiểm tra: gõ "duyet ${dupBill.shortCode}" hoặc "huy ${dupBill.shortCode}".`,
        ].join("\n"),
        bill: dupBill,
        parsedAI,
      };
    }

    // 4. Determine bill direction strictly by sender role:
    //    - ADM Chủ chốt (Nguyễn Duy Tùng, Lê Diễm Nhi) OR manual bill sent from Bot account (Hồ Ly) -> outgoing (-amount)
    //    - Anyone OUTSIDE ADM (CTV / customer — even if CTV created the Zalo group!) sends bill -> incoming (+amount: paying debt!)
    const senderIsOwner =
      this.ledger.isOwner(ctx.senderZaloId) ||
      Boolean(ctx.botOwnZaloId && ctx.senderZaloId === ctx.botOwnZaloId);

    const requireBankMatch = this.config.getRequireBankAccountMatch();
    const receiverMatch = matchOwnerBankAccount(parsedAI, ownerBanks);
    const senderBankMatch = matchOwnerSenderAccount(parsedAI, ownerBanks);

    let direction: BillDirection = "incoming";
    let bankMatchNote = receiverMatch.reason;
    let matchedOwnerBankId: string | null = receiverMatch.matchedAccount?.id ?? null;

    if (senderIsOwner) {
      direction = "outgoing";
      matchedOwnerBankId = senderBankMatch.matchedAccount?.id ?? null;
      bankMatchNote = `ADM (${ctx.senderName}) gửi bill chuyển khoản — tính âm (- tiền)`;
    }

    const amount = parsedAI.amount ?? 0;
    const isOutgoing = direction === "outgoing";
    const hasReceiptEvidence = Boolean(
      parsedAI.bankName ||
        parsedAI.transactionCode ||
        parsedAI.receiverAccount ||
        parsedAI.receiverName ||
        parsedAI.transferTime
    );
    const ownerConfidenceFloor = Math.min(ctx.group.autoApproveThreshold, 0.78);
    const outgoingStatusOk =
      parsedAI.transferStatus === "success" ||
      (parsedAI.transferStatus === "unknown" &&
        hasReceiptEvidence &&
        parsedAI.confidence >= 0.75);
    const canAutoApprove = isOutgoing
      ? outgoingStatusOk && amount > 0 && parsedAI.confidence >= ownerConfidenceFloor
      : parsedAI.transferStatus === "success" &&
        amount > 0 &&
        parsedAI.confidence >= ctx.group.autoApproveThreshold &&
        (!requireBankMatch || receiverMatch.matched);

    const { bill, entry } = this.ledger.createTransferBill({
      groupId: ctx.group.id,
      direction,
      senderZaloId: ctx.senderZaloId,
      senderName: ctx.senderName,
      amount,
      bankName: parsedAI.bankName,
      senderNameRaw: parsedAI.senderName,
      receiverNameRaw: parsedAI.receiverName,
      receiverAccountRaw: parsedAI.receiverAccount,
      receiverBankRaw: parsedAI.receiverBank,
      matchedOwnerBankId,
      bankMatchNote,
      transactionCode: parsedAI.transactionCode,
      transferTime: parsedAI.transferTime,
      memo: parsedAI.memo,
      imagePath: filename,
      imageHash,
      confidence: parsedAI.confidence,
      aiReasoning: parsedAI.reasoning,
      aiRawJson: JSON.stringify(parsedAI),
      status: canAutoApprove ? "approved" : "pending",
      sourceMessageId: ctx.sourceMessageId ?? null,
    });

    this.ledger.addLog(
      "info",
      canAutoApprove ? "bill.auto_approved" : "bill.pending_review",
      `Bill #${bill.shortCode} (${isOutgoing ? "ADMIN CK -" : "NHẬN CK +"}${formatVnd(bill.amount)}) — ${canAutoApprove ? "Tự động ghi sổ" : "Chờ Admin duyệt"} (${bankMatchNote})`,
      ctx.group.id
    );

    if (canAutoApprove) {
      // Silently learn customer's payout STK from outgoing ADMIN CK bill ONLY if group doesn't have STK yet!
      if (
        isOutgoing &&
        shouldEnableCustomerPayoutQr(ctx.group) &&
        !(ctx.group.payoutBankCode && ctx.group.payoutAccountNumber) &&
        parsedAI.receiverAccount &&
        !/[*xX•]/.test(parsedAI.receiverAccount)
      ) {
        const cleanAcc = parsedAI.receiverAccount.replace(/[\s.-]+/g, "");
        const bank = resolveVietBank(parsedAI.receiverBank || parsedAI.bankName || "");
        const isOwnerAcc = this.ledger.isOwnerBankOrOwnerName(cleanAcc, parsedAI.receiverName);
        if (bank && /^\d{6,19}$/.test(cleanAcc) && !isOwnerAcc) {
          const holder = parsedAI.receiverName
            ? parsedAI.receiverName
                .normalize("NFD")
                .replace(/[\u0300-\u036f]/g, "")
                .replace(/Đ/g, "D")
                .replace(/đ/g, "d")
                .replace(/[^a-zA-Z\s]/g, " ")
                .replace(/\s+/g, " ")
                .trim()
                .toUpperCase()
            : null;
          this.ledger.updateGroup(ctx.group.id, {
            payoutBankCode: bank.code,
            payoutBankName: bank.displayName,
            payoutAccountNumber: cleanAcc,
            payoutAccountName: holder && holder.length >= 4 && holder.length <= 45 ? holder : null,
          });
          this.ledger.addLog(
            "info",
            "group.payout_bank_saved_admin_bill",
            `[Âm thầm] Tự lưu STK khách từ bill ADMIN CK nhóm "${ctx.group.name}": ${bank.displayName} — ${cleanAcc}`,
            ctx.group.id
          );
        }
      }

      const currentBal = entry?.balanceAfter ?? this.ledger.getCurrentBalance(ctx.group.id);
      return {
        replyText: formatBankBillReply(direction, bill.amount, currentBal),
        bill,
        entry,
        parsedAI,
      };
    }

    // Never silently swallow an Owner ADM outgoing bill! Prompt cleanly with 1-line approval code.
    if (isOutgoing) {
      const amtLabel = amount > 0 ? ` — ${formatVnd(amount)}` : "";
      return {
        replyText: `⚠️ Bill ADM gửi hơi mờ hoặc chưa rõ trạng thái thành công (#${bill.shortCode}${amtLabel}). Anh gõ "duyet ${bill.shortCode}" để trừ sổ nhé!`,
        bill,
        parsedAI,
      };
    }

    // Pending review for non-ADM bills: kept silently in Dashboard only — NEVER spam "⏳ BILL CHỜ DUYỆT" into Zalo groups!
    return {
      replyText: null,
      bill,
      parsedAI,
    };
  }
}
