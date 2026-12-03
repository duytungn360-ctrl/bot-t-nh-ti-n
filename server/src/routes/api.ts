import crypto from "node:crypto";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";
import express from "express";
import multer from "multer";
import { z } from "zod";
import type { ZaloBotManager } from "../bot/zaloBot.js";
import { matchOwnerBankAccount } from "../services/bankMatcher.js";
import { parseBeanRateTiersMessage } from "../services/beanRate.js";
import type { BcmsService } from "../services/bcmsService.js";
import { isBeanEmojiGroup, type BigoService } from "../services/bigoService.js";
import type { ConfigService } from "../services/configService.js";
import type { GeminiBillParser } from "../services/geminiBillParser.js";
import type { LedgerService } from "../services/ledger.js";
import type { MessageProcessor } from "../services/messageProcessor.js";
import { VIET_BANKS } from "../services/vietqr.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024 },
});

function errorMessage(err: unknown): string {
  if (err instanceof z.ZodError) {
    return err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
  }
  return err instanceof Error ? err.message : "Đã xảy ra lỗi không xác định.";
}

export function createApiRouter(deps: {
  ledger: LedgerService;
  config: ConfigService;
  billParser: GeminiBillParser;
  processor: MessageProcessor;
  zaloBot: ZaloBotManager;
  bcms: BcmsService;
  bigo: BigoService;
  uploadsDir?: string;
}): express.Router {
  const { ledger, config, billParser, processor, zaloBot, bcms, bigo } = deps;
  const uploadsDir = deps.uploadsDir ?? path.resolve(process.cwd(), "data", "uploads");
  const router = express.Router();

  // Per-group settlement serializer so rapid burst Bigo verifications in the SAME group
  // always commit ledger -> generate total-balance VietQR -> enqueue Zalo reply in exact balance order!
  const groupSettlementQueue = new Map<string, Promise<void>>();
  async function runSerializedForGroup<T>(groupId: string, fn: () => Promise<T>): Promise<T> {
    const prev = groupSettlementQueue.get(groupId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prev.catch(() => undefined).then(() => gate);
    groupSettlementQueue.set(groupId, chain);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (groupSettlementQueue.get(groupId) === chain) {
        groupSettlementQueue.delete(groupId);
      }
    }
  }

  const beanRateTierSchema = z.object({
    minUsd: z.number().nonnegative(),
    maxUsd: z.number().positive().nullable(),
    minInclusive: z.boolean(),
    maxInclusive: z.boolean(),
    rateVnd: z.number().positive(),
    label: z.string().optional(),
  });

  function requireBridgeToken(req: Request, res: Response, next: NextFunction): void {
    const token = req.header("x-bridge-token");
    if (!config.verifyBcmsBridgeToken(token)) {
      res.status(401).json({ error: "Bridge Token không hợp lệ hoặc bị thiếu (X-Bridge-Token)." });
      return;
    }
    next();
  }

  // ==================== HEALTH & SETTINGS ====================

  router.get("/health", (_req, res) => {
    res.json({
      ok: true,
      time: new Date().toISOString(),
      uptimeSec: Math.round(process.uptime()),
      memoryRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      zalo: zaloBot.getHealthMetrics(),
      bcmsExtensionOnline: bcms.isExtensionOnline(),
      bigoExtensionOnline: bigo.isBigoPortalTabOnline(),
    });
  });

  router.get("/settings", (_req, res) => {
    res.json(config.getPublicSettings());
  });

  router.patch("/settings", (req, res) => {
    try {
      const schema = z.object({
        geminiApiKey: z.string().optional(),
        geminiModel: z.string().min(1).optional(),
        autoApproveConfidence: z.number().min(0.5).max(1).optional(),
        botMinDelayMs: z.number().min(0).max(30_000).optional(),
        botMaxDelayMs: z.number().min(0).max(60_000).optional(),
        requireBankAccountMatch: z.boolean().optional(),
        autoTrustGroupCreator: z.boolean().optional(),
        allowCtvCheckDebt: z.boolean().optional(),
        bcmsMaxKcPerTask: z.number().min(1000).max(100_000_000).optional(),
        bcmsMaxKcPerHour: z.number().min(1000).max(500_000_000).optional(),
        bcmsGlobalApprovePending: z.boolean().optional(),
        bcmsAutoRelogin: z.boolean().optional(),
        bigoAutoRelogin: z.boolean().optional(),
        bigoDefaultBeanRateTiers: z.array(beanRateTierSchema).min(1).max(30).optional(),
        vietqrDefaultNote: z.string().max(50).optional(),
        debtReportGroupId: z.string().nullable().optional(),
      });
      const body = schema.parse(req.body);
      res.json(config.updateSettings(body));
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  // ==================== OWNER BANK ACCOUNTS ====================

  router.get("/owner-banks", (_req, res) => {
    res.json(ledger.listOwnerBanks());
  });

  router.post("/owner-banks", (req, res) => {
    try {
      const schema = z.object({
        bankName: z.string().min(1, "Vui lòng nhập tên ngân hàng"),
        accountName: z.string().min(1, "Vui lòng nhập tên chủ tài khoản"),
        accountNumber: z.string().min(4, "Số tài khoản phải có ít nhất 4 ký tự"),
        isActive: z.boolean().optional(),
      });
      const body = schema.parse(req.body);
      res.status(201).json(ledger.createOwnerBank(body));
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.patch("/owner-banks/:id", (req, res) => {
    try {
      const schema = z.object({
        bankName: z.string().min(1).optional(),
        accountName: z.string().min(1).optional(),
        accountNumber: z.string().min(4).optional(),
        isActive: z.boolean().optional(),
      });
      const body = schema.parse(req.body);
      const updated = ledger.updateOwnerBank(req.params.id, body);
      if (!updated) {
        res.status(404).json({ error: "Không tìm thấy tài khoản ngân hàng." });
        return;
      }
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.delete("/owner-banks/:id", (req, res) => {
    const deleted = ledger.deleteOwnerBank(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: "Không tìm thấy tài khoản ngân hàng." });
      return;
    }
    res.json({ deleted: true });
  });

  // ==================== ADMIN USERS ====================

  router.get("/admins", (_req, res) => {
    res.json(ledger.listAdmins());
  });

  router.post("/admins", (req, res) => {
    try {
      const schema = z.object({
        zaloUserId: z.string().min(1, "Vui lòng nhập Zalo UID"),
        displayName: z.string().min(1, "Vui lòng nhập tên Admin"),
        role: z.enum(["owner", "staff"]).optional(),
        note: z.string().nullable().optional(),
      });
      const body = schema.parse(req.body);
      res.status(201).json(ledger.upsertAdmin(body));
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.delete("/admins/:zaloUserId", (req, res) => {
    const deleted = ledger.deleteAdmin(req.params.zaloUserId);
    if (!deleted) {
      res.status(404).json({ error: "Không tìm thấy Admin." });
      return;
    }
    res.json({ deleted: true });
  });

  // ==================== ZALO BOT CONTROL ====================

  router.get("/zalo/status", (_req, res) => {
    res.json(zaloBot.getStatus());
  });

  router.post("/zalo/login-qr", async (_req, res) => {
    try {
      res.json(await zaloBot.startQRLogin());
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  router.post("/zalo/login-session", async (_req, res) => {
    try {
      res.json(await zaloBot.loginFromSavedSession());
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/zalo/disconnect", async (req, res) => {
    try {
      const clearSession = Boolean(req.body?.clearSession);
      res.json(await zaloBot.disconnect(clearSession));
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  router.post("/zalo/sync-groups", async (_req, res) => {
    try {
      const syncedCount = await zaloBot.syncGroups();
      res.json({ syncedCount, groups: ledger.listGroups() });
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/zalo/reconcile-groups", async (_req, res) => {
    try {
      const result = await zaloBot.reconcileAccountGroups();
      res.json({ ...result, totalGroupsAfter: ledger.listGroups().length });
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.get("/zalo/friends", async (req, res) => {
    try {
      const q = typeof req.query.q === "string" ? req.query.q : "";
      const friends = await zaloBot.searchFriends(q);
      res.json(friends);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/groups/:groupId/sync-members", async (req, res) => {
    try {
      const count = await zaloBot.syncGroupMembers(req.params.groupId);
      res.json({ count, members: ledger.listMembers(req.params.groupId) });
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  // ==================== GROUPS ====================

  router.get("/groups", (_req, res) => {
    res.json(ledger.listGroups());
  });

  router.post("/groups/enable-all-thu", (_req, res) => {
    try {
      const result = ledger.enableAllThuGroups();
      if (zaloBot.getStatus().state === "connected") {
        void zaloBot.syncPinnedPayoutStks({ includeThuCredit: true }).catch(() => undefined);
      }
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/groups", (req, res) => {
    try {
      const schema = z.object({
        name: z.string().min(1, "Tên nhóm không được trống"),
        zaloGroupId: z.string().optional(),
        kcRate: z.number().nonnegative().optional(),
        isActive: z.boolean().optional(),
        autoApproveThreshold: z.number().min(0.5).max(1).optional(),
        note: z.string().nullable().optional(),
      });
      const body = schema.parse(req.body);
      const group = ledger.upsertGroup({
        zaloGroupId: body.zaloGroupId?.trim() || `local-${crypto.randomBytes(4).toString("hex")}`,
        name: body.name,
        kcRate: body.kcRate ?? 0,
        isActive: body.isActive ?? true,
        autoApproveThreshold: body.autoApproveThreshold ?? config.getAutoApproveConfidence(),
        note: body.note ?? null,
      });
      res.status(201).json(group);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.get("/groups/:groupId/summary", (req, res) => {
    const summary = ledger.getGroupSummary(req.params.groupId);
    if (!summary) {
      res.status(404).json({ error: "Không tìm thấy nhóm." });
      return;
    }
    res.json(summary);
  });

  router.patch("/groups/:groupId", (req, res) => {
    try {
      const schema = z.object({
        name: z.string().min(1).optional(),
        isActive: z.boolean().optional(),
        kcRate: z.number().nonnegative().optional(),
        thuRate: z.number().nonnegative().optional(),
        thuMode: z.enum(["credit", "debit"]).optional(),
        poRate: z.number().nonnegative().optional(),
        tikRate: z.number().nonnegative().optional(),
        tikMode: z.enum(["debit", "credit"]).optional(),
        beanRate: z.number().nonnegative().optional(),
        beanRateTiers: z.array(beanRateTierSchema).max(30).nullable().optional(),
        autoApproveThreshold: z.number().min(0.5).max(1).optional(),
        note: z.string().nullable().optional(),
        bcmsCtvId: z.string().nullable().optional(),
        bcmsCtvName: z.string().nullable().optional(),
        bcmsCtvs: z
          .array(
            z.object({
              bcmsUserId: z.string().min(1),
              bcmsName: z.string().min(1),
            })
          )
          .max(50)
          .optional(),
        bcmsSyncMode: z
          .enum([
            "off",
            "two_way_realtime",
            "approve_pending",
            "bridge_confirm",
            "ledger_and_queue",
          ])
          .optional(),
        payoutBankCode: z.string().nullable().optional(),
        payoutBankName: z.string().nullable().optional(),
        payoutAccountNumber: z.string().nullable().optional(),
        payoutAccountName: z.string().nullable().optional(),
      });
      const body = schema.parse(req.body);
      const updated = ledger.updateGroup(req.params.groupId, body);
      if (!updated) {
        res.status(404).json({ error: "Không tìm thấy nhóm." });
        return;
      }
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.delete("/groups/:groupId", (req, res) => {
    const deleted = ledger.deleteGroup(req.params.groupId);
    if (!deleted) {
      res.status(404).json({ error: "Không tìm thấy nhóm." });
      return;
    }
    res.json({ deleted: true });
  });

  // ==================== LEDGER ENTRIES ====================

  router.get("/groups/:groupId/entries", (req, res) => {
    const limitRaw = Number(req.query.limit ?? 150);
    const limit = Number.isFinite(limitRaw) ? Math.min(500, Math.max(1, limitRaw)) : 150;
    res.json(ledger.listEntries(req.params.groupId, limit));
  });

  router.post("/groups/:groupId/entries", (req, res) => {
    try {
      const group = ledger.getGroupById(req.params.groupId);
      if (!group) {
        res.status(404).json({ error: "Không tìm thấy nhóm." });
        return;
      }

      const schema = z.object({
        entryType: z.enum(["add_kc", "sub_kc", "manual_credit", "manual_debit", "balance_set"]),
        kcAmount: z.number().positive().optional(),
        rateUsed: z.number().positive().optional(),
        amountVnd: z.number().optional(),
        note: z.string().nullable().optional(),
        viaBcmsApprovePending: z.boolean().optional(),
      });
      const body = schema.parse(req.body);

      if (body.entryType === "add_kc" || body.entryType === "sub_kc") {
        const kc = Math.round(body.kcAmount ?? 0);
        if (kc <= 0) {
          res.status(400).json({ error: "Số lượng KC phải lớn hơn 0." });
          return;
        }
        const rate = body.rateUsed ?? group.kcRate;
        if (!rate || rate <= 0) {
          res.status(400).json({ error: "Nhóm chưa cài rate KC. Vui lòng nhập rate KC trước." });
          return;
        }

        // If Web Dashboard requested BCMS pending approval first -> enqueue task for Chrome Extension!
        if (body.entryType === "add_kc" && body.viaBcmsApprovePending) {
          const primaryOwner = ledger.listOwners()[0];
          if (!primaryOwner) {
            res.status(400).json({
              error: "Chưa có tài khoản Chủ chốt nào được cấu hình để đẩy lệnh sang bcms.live.",
            });
            return;
          }
          const task = bcms.enqueueTask({
            group,
            action: "add_kc",
            executionMode: "approve_pending",
            kcAmount: kc,
            rateUsed: rate,
            note: body.note ?? null,
            requestedByZaloId: primaryOwner.zaloUserId,
            requestedByName: `${primaryOwner.displayName} (Web)`,
            alreadyRecordedInLedger: false,
          });
          res.status(202).json({
            queuedBcmsTask: task,
            extensionOnline: bcms.isExtensionOnline(),
          });
          return;
        }

        const total = Math.round(kc * rate);
        const entry = ledger.addEntry({
          groupId: group.id,
          entryType: body.entryType,
          kcAmount: body.entryType === "add_kc" ? kc : -kc,
          rateUsed: rate,
          vndDelta: body.entryType === "add_kc" ? -total : total,
          note: body.note ?? null,
          createdByName: "Web Dashboard",
        });
        res.status(201).json(entry);
        return;
      }

      if (body.entryType === "balance_set") {
        if (body.amountVnd === undefined || !Number.isFinite(body.amountVnd)) {
          res.status(400).json({ error: "Vui lòng nhập số dư mục tiêu (số âm là khách đang nợ)." });
          return;
        }
        const entry = ledger.setTargetBalance({
          groupId: group.id,
          targetBalance: body.amountVnd,
          note: body.note ?? "Chốt lại số dư công nợ từ Web",
          createdByName: "Web Dashboard",
        });
        res.status(201).json(entry);
        return;
      }

      const amt = Math.round(Math.abs(body.amountVnd ?? 0));
      if (amt <= 0) {
        res.status(400).json({ error: "Số tiền phải lớn hơn 0." });
        return;
      }
      const entry = ledger.addEntry({
        groupId: group.id,
        entryType: body.entryType,
        kcAmount: 0,
        rateUsed: null,
        vndDelta: body.entryType === "manual_credit" ? amt : -amt,
        note: body.note ?? null,
        createdByName: "Web Dashboard",
      });
      res.status(201).json(entry);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/groups/:groupId/entries/undo", (req, res) => {
    const removed = ledger.undoLatestEntry(req.params.groupId);
    if (!removed) {
      res.status(404).json({ error: "Không có giao dịch nào để hoàn tác." });
      return;
    }
    res.json({ undone: removed, currentBalance: ledger.getCurrentBalance(req.params.groupId) });
  });

  router.delete("/groups/:groupId/entries/:entryId", (req, res) => {
    const deleted = ledger.deleteEntryByIdOrCode(req.params.groupId, req.params.entryId);
    if (!deleted) {
      res.status(404).json({ error: "Không tìm thấy dòng sổ." });
      return;
    }
    res.json({ deleted: true, entry: deleted });
  });

  // ==================== TRANSFER BILLS ====================

  router.get("/groups/:groupId/bills", (req, res) => {
    res.json(ledger.listBills(req.params.groupId, 200));
  });

  router.patch("/bills/:billId", (req, res) => {
    try {
      const schema = z.object({
        status: z.enum(["pending", "approved", "rejected"]).optional(),
        direction: z.enum(["incoming", "outgoing"]).optional(),
        amount: z.number().nonnegative().optional(),
        memo: z.string().nullable().optional(),
      });
      const body = schema.parse(req.body);
      const updated = ledger.reviewTransferBill(req.params.billId, {
        ...body,
        reviewerName: "Admin (Web Dashboard)",
      });
      if (!updated) {
        res.status(404).json({ error: "Không tìm thấy bill chuyển khoản." });
        return;
      }
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.delete("/bills/:billId", (req, res) => {
    const deleted = ledger.deleteBill(req.params.billId);
    if (!deleted) {
      res.status(404).json({ error: "Không tìm thấy bill chuyển khoản." });
      return;
    }
    res.json({ deleted: true });
  });

  // ==================== AI SCANNER & ZALO SIMULATOR ====================

  router.post("/ai/scan-bill", upload.single("image"), async (req: Request, res: Response) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: "Vui lòng chọn ảnh bill chuyển khoản (field 'image')." });
        return;
      }
      const ownerBanks = ledger.listOwnerBanks();
      const hintNames = Array.from(
        new Set([
          "Nguyễn Duy Tùng",
          "Lê Diễm Nhi",
          ...ownerBanks.filter((b) => b.isActive).map((b) => b.accountName),
        ])
      );
      const parsed = await billParser.parseTransferBillImage(req.file.buffer, {
        memberNames: hintNames,
      });
      const bankMatch = parsed.isTransferBill
        ? matchOwnerBankAccount(parsed, ownerBanks)
        : null;
      res.json({ parsed, bankMatch });
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/simulator/message", async (req, res) => {
    try {
      const schema = z.object({
        groupId: z.string().min(1),
        senderZaloId: z.string().min(1),
        senderName: z.string().min(1),
        text: z.string().min(1),
      });
      const body = schema.parse(req.body);
      const group = ledger.getGroupById(body.groupId);
      if (!group) {
        res.status(404).json({ error: "Không tìm thấy nhóm." });
        return;
      }

      const result = await processor.handleTextMessage({
        group,
        senderZaloId: body.senderZaloId,
        senderName: body.senderName,
        text: body.text,
      });

      res.json({
        replyText: result.replyText,
        attachmentUrl: result.attachmentUrl ?? null,
        extraReplies: result.extraReplies ?? [],
        ignored: Boolean(result.ignored),
        unauthorized: Boolean(result.unauthorized),
        summary: ledger.getGroupSummary(group.id),
      });
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post(
    "/simulator/upload-bill",
    upload.single("image"),
    async (req: Request, res: Response) => {
      try {
        if (!req.file) {
          res.status(400).json({ error: "Vui lòng chọn ảnh bill chuyển khoản." });
          return;
        }
        const groupId = String(req.body?.groupId || "");
        const senderZaloId = String(req.body?.senderZaloId || "sim-ctv");
        const senderName = String(req.body?.senderName || "CTV Giả Lập");
        const group = ledger.getGroupById(groupId);
        if (!group) {
          res.status(404).json({ error: "Không tìm thấy nhóm." });
          return;
        }

        const ext = path.extname(req.file.originalname) || ".jpg";
        const result = await processor.handleImageMessage({
          group,
          senderZaloId,
          senderName,
          imageBuffer: req.file.buffer,
          originalExt: ext,
        });

        res.json({
          replyText: result.replyText,
          attachmentUrl: result.attachmentUrl ?? null,
          extraReplies: result.extraReplies ?? [],
          ignored: Boolean(result.ignored),
          bill: result.bill ?? null,
          parsedAI: result.parsedAI ?? null,
          summary: ledger.getGroupSummary(group.id),
        });
      } catch (err) {
        res.status(400).json({ error: errorMessage(err) });
      }
    }
  );

  // ==================== BCMS.LIVE BRIDGE (SECURE) ====================

  // Dashboard endpoints (served via localhost UI)
  router.get("/bcms/dashboard", (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    const diag = bcms.getExtensionDiagnostics();
    const pub = config.getPublicSettings();
    res.json({
      ctvs: bcms.listCtvs(q),
      tasks: bcms.listTasks({ limit: 50 }),
      hourlyKcUsed: bcms.getHourlyKcVolume(),
      maxKcPerTask: config.getBcmsMaxKcPerTask(),
      maxKcPerHour: config.getBcmsMaxKcPerHour(),
      tokenMasked: pub.bcmsBridgeTokenMasked,
      globalApprovePending: config.getBcmsGlobalApprovePending(),
      extensionOnline: bcms.isExtensionOnline(),
      lastExtensionSeenAt: bcms.getLastExtensionSeenAt(),
      extensionVersion: diag.version,
      extensionOpenPaths: diag.openPaths,
      hasHistoryTab: diag.hasHistoryTab,
      hasPendingTab: diag.hasPendingTab,
      loggedOut: diag.loggedOut,
      lastReloginAlert: diag.lastReloginAlert,
      lastReloginAt: diag.lastReloginAt,
      hasCredentials: pub.hasBcmsCredentials,
      usernameMasked: pub.bcmsUsernameMasked,
      autoRelogin: pub.bcmsAutoRelogin,
    });
  });

  router.post("/bcms/credentials", (req, res) => {
    try {
      const schema = z.object({
        username: z.string().optional(),
        password: z.string().optional(),
        autoRelogin: z.boolean().optional(),
        clear: z.boolean().optional(),
      });
      const body = schema.parse(req.body);
      if (body.clear) {
        config.clearBcmsCredentials();
        bcms.recordReloginAlert(null);
      } else if (body.username !== undefined && body.password !== undefined) {
        config.setBcmsCredentials(body.username, body.password);
        bcms.recordReloginAlert(null);
      }
      if (body.autoRelogin !== undefined) {
        config.updateSettings({ bcmsAutoRelogin: body.autoRelogin });
      }
      const pub = config.getPublicSettings();
      res.json({
        hasCredentials: pub.hasBcmsCredentials,
        usernameMasked: pub.bcmsUsernameMasked,
        autoRelogin: pub.bcmsAutoRelogin,
      });
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.get("/bcms/token", (_req, res) => {
    res.json({ token: config.getBcmsBridgeToken() });
  });

  router.post("/bcms/token/rotate", (_req, res) => {
    const token = config.rotateBcmsBridgeToken();
    ledger.addLog("warn", "bcms.token_rotated", "Đã tạo lại Bridge Secret Token mới (token cũ bị vô hiệu hóa).");
    res.json({ token });
  });

  router.post("/bcms/tasks/:taskId/complete-manual", async (req, res) => {
    try {
      const bcmsTxId = typeof req.body?.bcmsTxId === "string" ? req.body.bcmsTxId : null;
      const result = bcms.completeTask(req.params.taskId, { bcmsTxId });
      if (result.zaloReplyText && result.task.zaloGroupId) {
        void zaloBot
          .enqueueGroupReply(result.task.zaloGroupId, result.zaloReplyText, { priority: true })
          .catch(() => undefined);
      }
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/bcms/tasks/:taskId/cancel-manual", (req, res) => {
    try {
      const reason = typeof req.body?.reason === "string" ? req.body.reason : "Hủy từ Web Dashboard";
      const cancelled = bcms.cancelTask(req.params.taskId, reason);
      if (!cancelled) {
        res.status(404).json({ error: "Không tìm thấy lệnh BCMS." });
        return;
      }
      res.json(cancelled);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  function parseExtensionMeta(req: Request): {
    version?: string | null;
    openPaths?: string[];
    bigoPaths?: string[];
  } {
    const version = typeof req.query.extVer === "string" ? req.query.extVer.slice(0, 20) : undefined;
    const pathsRaw = typeof req.query.paths === "string" ? req.query.paths : undefined;
    const openPaths =
      pathsRaw !== undefined
        ? pathsRaw
            .split(",")
            .map((p) => p.trim())
            .filter(Boolean)
            .slice(0, 15)
        : undefined;
    const bigoPathsRaw = typeof req.query.bigoPaths === "string" ? req.query.bigoPaths : undefined;
    const bigoPaths =
      bigoPathsRaw !== undefined
        ? bigoPathsRaw
            .split(",")
            .map((p) => p.trim())
            .filter(Boolean)
            .slice(0, 10)
        : undefined;
    return { version, openPaths, bigoPaths };
  }

  // Chrome Extension endpoints — STRICTLY protected by 256-bit X-Bridge-Token
  router.get("/bcms/ping", requireBridgeToken, (req, res) => {
    const meta = parseExtensionMeta(req);
    bcms.recordExtensionHeartbeat(meta);
    if (meta.bigoPaths !== undefined) {
      bigo.recordBigoExtensionHeartbeat({ bigoPaths: meta.bigoPaths });
    }
    res.json({
      ok: true,
      zaloState: zaloBot.getStatus().state,
      ctvCount: bcms.listCtvs().length,
      pendingTasksCount: bcms.listTasks({ status: ["pending", "filled"] }).length,
      verifyingBigoOrdersCount: bigo.listOrders({ status: ["verifying"] }).length,
    });
  });

  router.get("/bcms/balance-report", (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    const groupId = typeof req.query.groupId === "string" ? req.query.groupId : undefined;
    res.json({
      report: bcms.buildLiveKcBalanceReport({ groupQuery: q, groupId }),
      extensionOnline: bcms.isExtensionOnline(),
    });
  });

  router.post("/bcms/balance-report/refresh", async (req, res) => {
    try {
      const q = typeof req.body?.q === "string" ? req.body.q : undefined;
      const groupId = typeof req.body?.groupId === "string" ? req.body.groupId : undefined;
      const snap = await bcms.requestLiveCtvBalances(25_000);
      const report = bcms.buildLiveKcBalanceReport({ groupQuery: q, groupId });
      res.json({
        fresh: snap.fresh,
        updatedCount: snap.updatedCount,
        extensionOnline: bcms.isExtensionOnline(),
        report,
      });
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/bcms/ctvs", requireBridgeToken, (req, res) => {
    try {
      const schema = z.object({
        ctvs: z
          .array(
            z.object({
              bcmsUserId: z.string().min(1),
              bcmsName: z.string().min(1),
            })
          )
          .max(5000),
      });
      const body = schema.parse(req.body);
      const synced = bcms.upsertCtvList(body.ctvs);
      res.json({ synced });
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/bcms/ctv-balances", requireBridgeToken, (req, res) => {
    try {
      const schema = z.object({
        items: z
          .array(
            z.object({
              bcmsUserId: z.string().min(1),
              bcmsName: z.string().min(1),
              currentBalance: z.number(),
              creditLimit: z.number().nullable().optional(),
              availableCredit: z.number().nullable().optional(),
            })
          )
          .max(5000),
      });
      const body = schema.parse(req.body);
      const result = bcms.updateCtvBalances(body.items);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.get("/bcms/tasks/pending", requireBridgeToken, (req, res) => {
    bcms.recordExtensionHeartbeat(parseExtensionMeta(req));
    const tasks = bcms.listTasks({ status: ["pending", "filled"], limit: 50, orderAsc: true });
    res.json({ tasks });
  });

  // Instant push endpoint via HTTP Long-Polling (resolves in <10ms for BOTH BCMS tasks & Bigo withdrawal verification!)
  router.get("/bcms/tasks/wait", requireBridgeToken, async (req, res) => {
    const meta = parseExtensionMeta(req);
    bcms.recordExtensionHeartbeat(meta);
    if (meta.bigoPaths !== undefined) {
      bigo.recordBigoExtensionHeartbeat({ bigoPaths: meta.bigoPaths });
    }
    const rawTimeout = Number(req.query.timeout ?? 20_000);
    const timeoutMs = Number.isFinite(rawTimeout) ? rawTimeout : 20_000;
    const rawExclude = typeof req.query.exclude === "string" ? req.query.exclude : "";
    const excludeIds = rawExclude
      ? new Set(
          rawExclude
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        )
      : undefined;
    const rawBigoExclude = typeof req.query.bigoExclude === "string" ? req.query.bigoExclude : "";
    const bigoExcludeIds = rawBigoExclude
      ? new Set(
          rawBigoExclude
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        )
      : undefined;

    const ac = new AbortController();
    req.on("close", () => ac.abort());

    const unsubscribeBigo = bigo.onNewOrder(() => bcms.wakeWaiters());
    try {
      const hasFreshExtra = () =>
        Boolean(bcms.getPendingBalanceSnapshotRequestId()) ||
        bigo
          .listOrders({ status: ["verifying"], limit: 50, orderAsc: true })
          .some((o) => !bigoExcludeIds || !bigoExcludeIds.has(o.id));

      const tasks = await bcms.waitForPendingTasks(timeoutMs, ac.signal, excludeIds, hasFreshExtra);
      if (res.writableEnded || ac.signal.aborted) return;
      const bigoOrders = bigo.listOrders({ status: ["verifying"], limit: 50, orderAsc: true });
      const balanceSnapshotRequestId = bcms.getPendingBalanceSnapshotRequestId();
      res.json({ tasks, bigoOrders, balanceSnapshotRequestId });
    } finally {
      unsubscribeBigo();
    }
  });

  router.post("/bcms/tasks/:taskId/filled", requireBridgeToken, async (req, res) => {
    const updated = bcms.markTaskFilled(String(req.params.taskId));
    if (!updated) {
      res.status(404).json({ error: "Không tìm thấy lệnh BCMS." });
      return;
    }
    const notifyReason =
      typeof req.body?.notifyZaloReason === "string" ? req.body.notifyZaloReason.trim() : "";
    if (notifyReason && updated.zaloGroupId) {
      await zaloBot
        .enqueueGroupReply(
          updated.zaloGroupId,
          `⚠️ Lệnh #${updated.shortCode} (${updated.kcAmount.toLocaleString("en-US")} KC — ${updated.bcmsCtvName}):\n${notifyReason}`,
          { priority: true }
        )
        .catch(() => undefined);
    }
    res.json({ task: updated });
  });

  router.post("/bcms/tasks/:taskId/claim", requireBridgeToken, (req, res) => {
    const bcmsTxId = typeof req.body?.bcmsTxId === "string" ? req.body.bcmsTxId : "";
    const updated = bcms.claimTaskTxId(String(req.params.taskId), bcmsTxId);
    if (!updated) {
      res.status(404).json({ error: "Không tìm thấy lệnh BCMS." });
      return;
    }
    res.json({ task: updated });
  });

  router.post("/bcms/tasks/:taskId/complete", requireBridgeToken, async (req, res) => {
    try {
      const bcmsTxId = typeof req.body?.bcmsTxId === "string" ? req.body.bcmsTxId : null;
      const bcmsCtvNameActual =
        typeof req.body?.bcmsCtvNameActual === "string" ? req.body.bcmsCtvNameActual : null;
      const bcmsApproved =
        typeof req.body?.bcmsApproved === "boolean" ? req.body.bcmsApproved : undefined;
      const balanceBefore =
        typeof req.body?.balanceBefore === "number" && Number.isFinite(req.body.balanceBefore)
          ? req.body.balanceBefore
          : null;
      const balanceAfter =
        typeof req.body?.balanceAfter === "number" && Number.isFinite(req.body.balanceAfter)
          ? req.body.balanceAfter
          : null;
      const result = bcms.completeTask(String(req.params.taskId), {
        bcmsTxId,
        bcmsCtvNameActual,
        bcmsApproved,
        balanceBefore,
        balanceAfter,
      });
      if (result.zaloReplyText && result.task.zaloGroupId) {
        await zaloBot
          .enqueueGroupReply(result.task.zaloGroupId, result.zaloReplyText, { priority: true })
          .catch(() => undefined);
      }
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/bcms/tasks/:taskId/cancel", requireBridgeToken, (req, res) => {
    try {
      const reason = typeof req.body?.reason === "string" ? req.body.reason : "Hủy trên Extension";
      const cancelled = bcms.cancelTask(String(req.params.taskId), reason);
      if (!cancelled) {
        res.status(404).json({ error: "Không tìm thấy lệnh BCMS." });
        return;
      }
      res.json({ task: cancelled });
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/bcms/tasks/:taskId/fail", requireBridgeToken, async (req, res) => {
    try {
      const reason =
        typeof req.body?.reason === "string"
          ? req.body.reason
          : "Không khớp yêu cầu chờ duyệt trên bcms.live";
      const result = bcms.failTask(String(req.params.taskId), reason);
      if (result.zaloReplyText && result.task.zaloGroupId) {
        await zaloBot
          .enqueueGroupReply(result.task.zaloGroupId, result.zaloReplyText, { priority: true })
          .catch(() => undefined);
      }
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  // Pending orders watcher (/fund/request-pending -> alerts exact mapped Zalo group ONCE!)
  router.post("/bcms/pending-orders", requireBridgeToken, async (req, res) => {
    try {
      const schema = z.object({
        partial: z.boolean().optional(),
        orders: z
          .array(
            z.object({
              bcmsRequestId: z.string().min(1),
              bcmsCtvName: z.string().min(1),
              bcmsCtvId: z.string().nullable().optional(),
              kcAmount: z.number().positive(),
            })
          )
          .max(100),
      });
      const body = schema.parse(req.body);
      const alerts = bcms.syncPendingOrders(body.orders, { partial: body.partial });

      for (const item of alerts) {
        if (item.group.zaloGroupId) {
          await zaloBot
            .enqueueGroupReply(item.group.zaloGroupId, item.zaloAlertText, { priority: true })
            .catch(() => undefined);
        }
      }

      res.json({
        notifiedCount: alerts.length,
        notifiedIds: alerts.map((a) => a.alert.bcmsRequestId),
      });
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  // 2-way realtime history sync (ONLY active groups configured as "two_way_realtime" & mapped to CTV!)
  router.post("/bcms/events", requireBridgeToken, async (req, res) => {
    try {
      const schema = z.object({
        bcmsTxId: z.string().min(1),
        bcmsCtvId: z.string().nullable().optional(),
        bcmsCtvName: z.string().min(1),
        action: z.enum(["add_kc", "sub_kc"]),
        kcAmount: z.number().positive(),
        actorName: z.string().nullable().optional(),
        isInternalTransfer: z.boolean().optional(),
      });
      const body = schema.parse(req.body);
      const result = bcms.ingestHistoryEvent(body);

      if (result.zaloReplyText && result.group?.zaloGroupId) {
        await zaloBot
          .enqueueGroupReply(result.group.zaloGroupId, result.zaloReplyText, { priority: true })
          .catch(() => undefined);
      }

      res.json(result);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.get("/bcms/relogin-credentials", requireBridgeToken, (_req, res) => {
    const autoRelogin = config.getBcmsAutoRelogin();
    if (!autoRelogin) {
      res.json({ enabled: false });
      return;
    }
    const creds = config.getBcmsCredentials();
    if (!creds) {
      res.json({ enabled: false });
      return;
    }
    res.json({ enabled: true, username: creds.username, password: creds.password });
  });

  router.post("/bcms/relogin-alert", requireBridgeToken, (req, res) => {
    const message = typeof req.body?.message === "string" ? req.body.message.trim() : null;
    const succeeded = req.body?.succeeded === true;
    bcms.recordReloginAlert(message, succeeded);
    res.json({ ok: true });
  });

  // ==================== BIGO BEAN WITHDRAWAL (RÚT ĐẬU BIGO) ====================

  router.get("/bigo/dashboard", (req, res) => {
    const groupId = typeof req.query.groupId === "string" ? req.query.groupId : undefined;
    const pub = config.getPublicSettings();
    res.json({
      orders: bigo.listOrders({ groupId, limit: 80 }),
      diagnostics: bigo.getDiagnostics(),
      hasCredentials: pub.hasBigoCredentials,
      phoneMasked: pub.bigoPhoneMasked,
      autoRelogin: pub.bigoAutoRelogin,
      defaultBeanRateTiers: pub.bigoDefaultBeanRateTiers,
      beanGroupsCount: bigo.countBeanEmojiGroups(),
      latestBroadcast: bigo.getLatestBroadcastJob(),
      unconfirmedReminders: bigo.listUnconfirmedReminders({ limit: 80 }),
      unconfirmedReminderConfig: config.getBigoUnconfirmedReminderConfig(),
      unconfirmedScanHint: bigo.getUnconfirmedScanHint(),
    });
  });

  router.put("/bigo/unconfirmed/config", (req, res) => {
    try {
      const schema = z.object({
        enabled: z.boolean().optional(),
        autoFollowUpOfficialReview: z.boolean().optional(),
        autoConfirmUnpaidOrder: z.boolean().optional(),
        autoFollowUpSince: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?$/)
          .optional(),
        firstDelayMinutes: z.number().min(0).max(1440).optional(),
        repeatIntervalMinutes: z.number().min(30).max(4320).optional(),
        maxReminders: z.number().min(1).max(10).optional(),
        quietStartHour: z.number().int().min(0).max(23).optional(),
        quietEndHour: z.number().int().min(0).max(23).optional(),
        quietEndMinute: z.number().int().min(0).max(59).optional(),
        messageText: z.string().min(2).max(500).optional(),
        excludedGroupIds: z.array(z.string()).max(500).optional(),
      });
      const body = schema.parse(req.body);
      const updated = config.updateBigoUnconfirmedReminderConfig(body);
      ledger.addLog(
        "info",
        "bigo.unconfirmed_config_updated",
        `Cập nhật cấu hình tự động Bigo (Nhắc xác nhận: ${updated.enabled ? "BẬT" : "TẮT"}, Tự theo dõi: ${updated.autoFollowUpOfficialReview ? "BẬT" : "TẮT"}, Tự xác nhận thanh toán: ${updated.autoConfirmUnpaidOrder ? "BẬT" : "TẮT"}, lần 1 sau ${updated.firstDelayMinutes}p, lặp ${updated.repeatIntervalMinutes}p, tối đa ${updated.maxReminders} lần).`
      );
      res.json({ config: updated });
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/bigo/unconfirmed/scan-now", (_req, res) => {
    bigo.requestManualUnconfirmedScan();
    res.json({ ok: true, hint: bigo.getUnconfirmedScanHint() });
  });

  router.post("/bigo/unconfirmed/remind-now", (req, res) => {
    try {
      const key = String(req.body?.portalOrderKey || "").trim();
      if (!key) {
        res.status(400).json({ error: "Thiếu portalOrderKey." });
        return;
      }
      const updated = bigo.requestImmediateReminder(key);
      if (!updated) {
        res.status(404).json({ error: "Không tìm thấy đơn chưa xác nhận." });
        return;
      }
      res.json({ reminder: updated });
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/bigo/unconfirmed/dismiss", (req, res) => {
    try {
      const key = String(req.body?.portalOrderKey || "").trim();
      if (!key) {
        res.status(400).json({ error: "Thiếu portalOrderKey." });
        return;
      }
      const updated = bigo.dismissUnconfirmedReminder(key);
      if (!updated) {
        res.status(404).json({ error: "Không tìm thấy đơn chưa xác nhận." });
        return;
      }
      res.json({ reminder: updated });
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/bigo/broadcast-rate", async (req, res) => {
    try {
      const schema = z.object({
        rawText: z.string().min(5),
        syncGroupsFirst: z.boolean().optional(),
      });
      const body = schema.parse(req.body);
      const tiers = parseBeanRateTiersMessage(body.rawText);
      if (!tiers || tiers.length < 2) {
        res.status(400).json({
          error: "Không đọc được bảng giá rút đậu (cần ít nhất 2 dòng mức đô hợp lệ).",
        });
        return;
      }
      if (body.syncGroupsFirst && zaloBot.getStatus().state === "connected") {
        try {
          await zaloBot.syncGroups();
        } catch {
          // continue with existing synced groups
        }
      }
      const primaryOwner = ledger.listOwners()[0];
      const result = bigo.startBeanRateBroadcast({
        rawMessage: body.rawText.trim(),
        tiers,
        requestedByZaloId: primaryOwner?.zaloUserId || "dashboard-admin",
        requestedByName: primaryOwner?.displayName || "Admin (Web Dashboard)",
        notifyThreadId: primaryOwner?.zaloUserId || null,
        skipOwnerCheck: true,
      });
      zaloBot.triggerBeanRateBroadcastWorker();
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/bigo/broadcast/:jobId/cancel", (req, res) => {
    const job = bigo.cancelBroadcastJob(String(req.params.jobId));
    if (!job) {
      res.status(404).json({ error: "Không tìm thấy đợt gửi bảng rate." });
      return;
    }
    res.json({ job });
  });

  router.post("/bigo/broadcast/:jobId/retry", (req, res) => {
    const job = bigo.retryFailedBroadcastItems(String(req.params.jobId));
    if (!job) {
      res.status(404).json({ error: "Không tìm thấy đợt gửi bảng rate." });
      return;
    }
    zaloBot.triggerBeanRateBroadcastWorker();
    res.json({ job });
  });

  // 100% SILENT pinned-message STK scanner for 🫘 (and Kiểu 1 Thụ) groups missing a saved STK
  router.post("/bigo/sync-pinned-stks", async (req, res) => {
    try {
      const overwriteExisting = Boolean(req.body?.overwriteExisting);
      const result = await zaloBot.syncPinnedPayoutStks({ overwriteExisting });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  // 100% SILENT recent chat history STK/QR scanner (via Zalo Cloud getCloudMessage) for groups missing STK
  router.post("/bigo/sync-history-stks", async (req, res) => {
    try {
      const scopeRaw = String(req.body?.scope || "bean").trim().toLowerCase();
      const scope: "bean" | "thu" | "all" =
        scopeRaw === "thu" || scopeRaw === "all" ? scopeRaw : "bean";
      const maxPages = Number(req.body?.maxPagesPerGroup);
      const maxPagesPerGroup =
        Number.isFinite(maxPages) && maxPages >= 1 && maxPages <= 6 ? Math.floor(maxPages) : 3;
      const result = await zaloBot.syncHistoryPayoutStks({ scope, maxPagesPerGroup });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/bigo/credentials", (req, res) => {
    try {
      const schema = z.object({
        phone: z.string().optional(),
        password: z.string().optional(),
        autoRelogin: z.boolean().optional(),
        clear: z.boolean().optional(),
      });
      const body = schema.parse(req.body);
      if (body.clear) {
        config.clearBigoCredentials();
      } else if (body.phone !== undefined && body.password !== undefined && body.phone.trim() && body.password) {
        config.setBigoCredentials(body.phone, body.password);
      }
      if (body.autoRelogin !== undefined) {
        config.updateSettings({ bigoAutoRelogin: body.autoRelogin });
      }
      const pub = config.getPublicSettings();
      ledger.addLog("info", "bigo.credentials_updated", "Đã cập nhật cấu hình đăng nhập Bigo tự động (mã hóa cục bộ AES-256-GCM).");
      res.json({
        hasCredentials: pub.hasBigoCredentials,
        phoneMasked: pub.bigoPhoneMasked,
        autoRelogin: pub.bigoAutoRelogin,
      });
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/bigo/default-tiers", (req, res) => {
    try {
      const schema = z.object({
        tiers: z.array(beanRateTierSchema).min(1).max(30).optional(),
        rawText: z.string().optional(),
      });
      const body = schema.parse(req.body);
      let nextTiers = body.tiers;
      if (!nextTiers && body.rawText) {
        const parsed = parseBeanRateTiersMessage(body.rawText);
        if (!parsed) {
          res.status(400).json({ error: "Không đọc được bảng giá rút đậu (cần ít nhất 2 dòng mức đô)." });
          return;
        }
        nextTiers = parsed;
      }
      if (!nextTiers || nextTiers.length === 0) {
        res.status(400).json({ error: "Vui lòng gửi danh sách bậc giá hoặc nội dung bảng rút đậu." });
        return;
      }
      const saved = config.setDefaultBeanRateTiers(nextTiers);
      ledger.addLog("info", "bigo.default_tiers_updated", `Đã cập nhật bảng giá rút đậu mặc định (${saved.length} bậc).`);
      res.json({ defaultBeanRateTiers: saved });
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/bigo/orders/:orderId/review", async (req, res) => {
    try {
      const schema = z.object({
        status: z.enum(["approved", "rejected"]),
      });
      const body = schema.parse(req.body);
      const orderId = String(req.params.orderId);
      const existingOrder = bigo.getOrderByIdOrCode(orderId);
      if (!existingOrder) {
        res.status(404).json({ error: "Không tìm thấy đơn rút đậu." });
        return;
      }
      const payload = await runSerializedForGroup(existingOrder.groupId, async () => {
        const result = bigo.reviewOrderManual(orderId, {
          status: body.status,
          reviewerName: "Admin (Web Dashboard)",
        });
        if (!result) return null;
        let qrUrl: string | null = null;
        if (result.zaloReplyText && result.order.zaloGroupId) {
          let attachmentPath: string | null = null;
          if (result.order.status === "approved") {
            const group = ledger.getGroupById(result.order.groupId);
            if (group && isBeanEmojiGroup(group.name)) {
              // QR amount = TOTAL positive group balance (tổng số Dư của nhóm 🫘), NOT just the single order!
              const totalPositiveBalance = result.entry
                ? result.entry.balanceAfter
                : ledger.getCurrentBalance(group.id);
              if (totalPositiveBalance > 0) {
                const qr = await processor.generateGroupPayoutQr(group, totalPositiveBalance);
                if (qr) {
                  attachmentPath = qr.filePath;
                  qrUrl = qr.relativeUrl;
                }
              }
            }
          }
          await zaloBot
            .enqueueGroupReply(result.order.zaloGroupId, result.zaloReplyText, {
              priority: true,
              attachmentPath,
            })
            .catch(() => undefined);
        }
        if (result.order.status === "approved") {
          const deferred = await bigo
            .triggerDeferredImmediateUnconfirmedForApprovedOrder(result.order, uploadsDir)
            .catch(() => ({ queued: false, queuedGroupsCount: 0 }));
          if (deferred.queuedGroupsCount > 0) {
            zaloBot.triggerUnconfirmedReminderWorker();
          }
        }
        return { ...result, qrUrl };
      });
      if (!payload) {
        res.status(404).json({ error: "Không tìm thấy đơn rút đậu." });
        return;
      }
      res.json(payload);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  // Chrome Extension endpoints for Bigo Reseller Portal — STRICTLY protected by 256-bit X-Bridge-Token on 127.0.0.1!
  router.get("/bigo/orders/verifying", requireBridgeToken, (req, res) => {
    const meta = parseExtensionMeta(req);
    if (meta.bigoPaths !== undefined) {
      bigo.recordBigoExtensionHeartbeat({ bigoPaths: meta.bigoPaths });
    }
    res.json({
      orders: bigo.listOrders({ status: ["verifying"], limit: 50, orderAsc: true }),
      unconfirmedScanHint: bigo.getUnconfirmedScanHint(),
    });
  });

  router.post("/bigo/auto-followup/log", requireBridgeToken, async (req, res) => {
    try {
      const cropRectSchema = z
        .object({
          x: z.number(),
          y: z.number(),
          width: z.number(),
          height: z.number(),
          dpr: z.number().optional(),
        })
        .nullable()
        .optional();
      const schema = z.object({
        actionType: z.enum(["official_review", "confirm_payment", "confirm_unaccepted"]).optional(),
        bigoId: z.string().min(1),
        usdAmount: z.number().nonnegative(),
        beansAmount: z.number().nullable().optional(),
        orderTime: z.string().nullable().optional(),
        portalOrderKey: z.string().nullable().optional(),
        portalNickname: z.string().nullable().optional(),
        avatarUrl: z.string().nullable().optional(),
        screenshotBase64: z.string().nullable().optional(),
        cropRect: cropRectSchema,
        succeeded: z.boolean(),
        alreadyClaimed: z.boolean().optional(),
        detail: z.string().max(300).nullable().optional(),
      });
      const body = schema.parse(req.body);
      bigo.recordAutoFollowUpResult(body);

      let immediateReminder: { queued: boolean; reason?: string; queuedGroupsCount: number } | null =
        null;
      if (
        body.succeeded &&
        (body.actionType === "confirm_payment" || body.actionType === "confirm_unaccepted")
      ) {
        try {
          immediateReminder = await bigo.enqueueImmediateUnconfirmedAfterPaymentConfirm({
            uploadsDir,
            bigoId: body.bigoId,
            usdAmount: body.usdAmount,
            beansAmount: body.beansAmount,
            orderTime: body.orderTime,
            portalOrderKey: body.portalOrderKey,
            portalNickname: body.portalNickname,
            avatarUrl: body.avatarUrl,
            screenshotBase64: body.screenshotBase64,
            cropRect: body.cropRect,
          });
          if (immediateReminder.queuedGroupsCount > 0) {
            zaloBot.triggerUnconfirmedReminderWorker();
          }
        } catch (err) {
          ledger.addLog(
            "warn",
            "bigo.immediate_remind_error",
            `Lỗi tạo nhắc xác nhận ngay sau thanh toán cho ${body.bigoId}: ${errorMessage(err)}`
          );
        }
      }

      res.json({ ok: true, immediateReminder });
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/bigo/unconfirmed/sync", requireBridgeToken, (req, res) => {
    try {
      const cardSchema = z.object({
        bigoId: z.string().min(1),
        beansAmount: z.number().nullable().optional(),
        usdAmount: z.number().positive(),
        orderTime: z.string().nullable().optional(),
        portalStatus: z.string().nullable().optional(),
        portalNickname: z.string().nullable().optional(),
        avatarUrl: z.string().nullable().optional(),
      });
      const schema = z.object({
        unconfirmed: z.array(cardSchema).max(500),
        completedKeys: z.array(z.string()).max(1000).optional(),
        fullScan: z.boolean().optional(),
        newestScannedTime: z.string().nullable().optional(),
        oldestScannedTime: z.string().nullable().optional(),
      });
      const body = schema.parse(req.body);
      const result = bigo.syncUnconfirmedSnapshot(body);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/bigo/unconfirmed/dispatch", requireBridgeToken, async (req, res) => {
    try {
      const cropRectSchema = z
        .object({
          x: z.number(),
          y: z.number(),
          width: z.number(),
          height: z.number(),
          dpr: z.number().optional(),
        })
        .nullable()
        .optional();
      const captureSchema = z.object({
        portalOrderKey: z.string().min(1),
        screenshotBase64: z.string().nullable().optional(),
        cropRect: cropRectSchema,
        avatarBase64: z.string().nullable().optional(),
      });
      const schema = z.object({
        captures: z.array(captureSchema).min(1).max(30),
      });
      const body = schema.parse(req.body);
      const result = await bigo.dispatchCapturedUnconfirmedReminders({
        uploadsDir,
        captures: body.captures,
      });
      if (result.queuedGroupsCount > 0) {
        zaloBot.triggerUnconfirmedReminderWorker();
      }
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.post("/bigo/orders/:orderId/verify-result", requireBridgeToken, async (req, res) => {
    try {
      const candidateCardSchema = z.object({
        bigoId: z.string().nullable().optional(),
        beansAmount: z.number().nullable().optional(),
        usdAmount: z.number().nullable().optional(),
        orderTime: z.string().nullable().optional(),
        portalStatus: z.string().nullable().optional(),
        portalNickname: z.string().nullable().optional(),
      });
      const schema = z.object({
        verified: z.boolean(),
        bigoId: z.string().nullable().optional(),
        beansAmount: z.number().nullable().optional(),
        usdAmount: z.number().nullable().optional(),
        orderTime: z.string().nullable().optional(),
        portalStatus: z.string().nullable().optional(),
        portalNickname: z.string().nullable().optional(),
        reason: z.string().nullable().optional(),
        matchedCards: z.array(candidateCardSchema).max(30).optional(),
        pageLoadedAtMs: z.number().nullable().optional(),
      });
      const body = schema.parse(req.body);
      const orderId = String(req.params.orderId);
      const existingOrder = bigo.getOrderByIdOrCode(orderId);
      if (!existingOrder) {
        res.status(404).json({ error: "Không tìm thấy đơn rút đậu Bigo." });
        return;
      }
      const payload = await runSerializedForGroup(existingOrder.groupId, async () => {
        const result = bigo.submitVerificationResult(orderId, body);
        let qrUrl: string | null = null;
        if (result.zaloReplyText && result.order.zaloGroupId) {
          let attachmentPath: string | null = null;
          if (result.order.status === "approved") {
            const group = ledger.getGroupById(result.order.groupId);
            if (group && isBeanEmojiGroup(group.name)) {
              // QR amount = TOTAL positive group balance (tổng số Dư của nhóm 🫘), NOT just the single order!
              const totalPositiveBalance = result.entry
                ? result.entry.balanceAfter
                : ledger.getCurrentBalance(group.id);
              if (totalPositiveBalance > 0) {
                const qr = await processor.generateGroupPayoutQr(group, totalPositiveBalance);
                if (qr) {
                  attachmentPath = qr.filePath;
                  qrUrl = qr.relativeUrl;
                }
              }
            }
          }
          await zaloBot
            .enqueueGroupReply(result.order.zaloGroupId, result.zaloReplyText, {
              priority: true,
              attachmentPath,
            })
            .catch(() => undefined);
        }
        if (result.order.status === "approved") {
          const deferred = await bigo
            .triggerDeferredImmediateUnconfirmedForApprovedOrder(result.order, uploadsDir)
            .catch(() => ({ queued: false, queuedGroupsCount: 0 }));
          if (deferred.queuedGroupsCount > 0) {
            zaloBot.triggerUnconfirmedReminderWorker();
          }
        }
        return { ...result, qrUrl };
      });
      res.json(payload);
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  // ==================== VIETQR & GLOBAL DEBT REPORT ====================

  router.get("/vietqr/banks", (_req, res) => {
    res.json(
      VIET_BANKS.map((b) => ({
        code: b.code,
        bin: b.bin,
        displayName: b.displayName,
      }))
    );
  });

  router.post("/groups/:groupId/vietqr-preview", async (req, res) => {
    try {
      const group = ledger.getGroupById(String(req.params.groupId));
      if (!group) {
        res.status(404).json({ error: "Không tìm thấy nhóm." });
        return;
      }
      if (!group.payoutBankCode || !group.payoutAccountNumber) {
        res.status(400).json({ error: "Nhóm chưa lưu STK nhận tiền." });
        return;
      }
      const schema = z.object({
        amountVnd: z.number().positive(),
        addInfo: z.string().max(50).nullable().optional(),
      });
      const body = schema.parse(req.body);
      const qr = await processor.generateGroupPayoutQr(group, body.amountVnd, {
        addInfoOverride: body.addInfo !== undefined ? body.addInfo : undefined,
      });
      if (!qr) {
        res.status(500).json({ error: "Không tạo được ảnh mã VietQR." });
        return;
      }
      res.json({
        qrUrl: qr.relativeUrl,
        source: qr.source,
        bankName: group.payoutBankName || group.payoutBankCode,
        accountNumber: group.payoutAccountNumber,
        accountName: group.payoutAccountName,
        amountVnd: Math.round(body.amountVnd),
      });
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.get("/reports/debt", (req, res) => {
    const includeZero = req.query.includeZero === "1" || req.query.includeZero === "true";
    res.json({
      report: bcms.buildGlobalDebtAndKcReport({ includeZero, bcmsFresh: true }),
      extensionOnline: bcms.isExtensionOnline(),
    });
  });

  router.post("/reports/debt/refresh", async (req, res) => {
    try {
      const includeZero = Boolean(req.body?.includeZero);
      const snap = await bcms.requestLiveCtvBalances(25_000);
      const report = bcms.buildGlobalDebtAndKcReport({
        includeZero,
        bcmsFresh: snap.fresh,
      });
      res.json({
        fresh: snap.fresh,
        updatedCount: snap.updatedCount,
        extensionOnline: bcms.isExtensionOnline(),
        report,
      });
    } catch (err) {
      res.status(400).json({ error: errorMessage(err) });
    }
  });

  router.get("/bigo/relogin-credentials", requireBridgeToken, (_req, res) => {
    const autoRelogin = config.getBigoAutoRelogin();
    if (!autoRelogin) {
      res.json({ enabled: false });
      return;
    }
    const creds = config.getBigoCredentials();
    if (!creds) {
      res.json({ enabled: false });
      return;
    }
    res.json({ enabled: true, phone: creds.phone, password: creds.password });
  });

  router.post("/bigo/relogin-alert", requireBridgeToken, (req, res) => {
    const message = typeof req.body?.message === "string" ? req.body.message.trim() : null;
    bigo.recordBigoReloginAlert(message);
    res.json({ ok: true });
  });

  // ==================== LOGS ====================

  router.get("/logs", (req, res) => {
    const limitRaw = Number(req.query.limit ?? 60);
    const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, limitRaw)) : 60;
    const groupId = typeof req.query.groupId === "string" ? req.query.groupId : undefined;
    res.json(ledger.listLogs(limit, groupId));
  });

  return router;
}
