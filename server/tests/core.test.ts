import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildMissingPayoutStkReport,
  detectImageFormatFromBytes,
  extractPhotoItemsFromAttachment,
  extractPhotoUrlFromHistoryMessage,
  extractPhotoUrlsFromAttachment,
  InFlightCursorTracker,
  parseCheckMissingStkCommand,
  parseGlobalDebtReportCommand,
  parseScanHistoryStkCommand,
  resolveZaloMessageDedupKey,
  sortHistoryMessagesNewestFirst,
  ZaloBotManager,
} from "../src/bot/zaloBot.js";
import { AppDatabase } from "../src/db/database.js";
import { matchOwnerBankAccount } from "../src/services/bankMatcher.js";
import { parseBeanRateTiersMessage, resolveBeanRateForUsd } from "../src/services/beanRate.js";
import { BcmsService } from "../src/services/bcmsService.js";
import {
  composeAndSaveBigoReminderPng,
  cropBigoCardFromScreenshot,
  renderBigoUnconfirmedCardPng,
} from "../src/services/bigoCardImage.js";
import { BigoService } from "../src/services/bigoService.js";
import {
  parseCtvCommand,
  parseDapThuMessage,
  parseNapTikMessage,
  parseVietnameseNumber,
} from "../src/services/commandParser.js";
import { ConfigService } from "../src/services/configService.js";
import {
  AsyncSemaphore,
  executeWithRetry,
  GeminiBillParser,
  isRetryableGeminiError,
} from "../src/services/geminiBillParser.js";
import {
  isPoSpecialGroupName,
  isThuGroupName,
  isTikImportGroupName,
  LedgerService,
  shouldAutoEnableGroup,
} from "../src/services/ledger.js";
import { MessageProcessor } from "../src/services/messageProcessor.js";
import {
  parsePoSingleMessageOrders,
  parsePoStandaloneAmountMessage,
  PoOrderQrBuffer,
  splitVndForNapas247,
} from "../src/services/poOrderQr.js";
import {
  buildVietQrPayload,
  buildVietQrQuickLinkUrl,
  decodeVietQrFromImageBuffer,
  extractBoardItemCandidateTexts,
  extractBoardItemImageUrls,
  generateVietQrPngFile,
  parseCustomerBankAccountFromPinnedText,
  parseCustomerBankAccountMessage,
  parseVietQrPayload,
} from "../src/services/vietqr.js";
import type { ParsedBillAI } from "../src/types.js";

test("parseVietnameseNumber handles KC quantities and VND shorthand accurately", () => {
  assert.equal(parseVietnameseNumber("50k"), 50_000);
  assert.equal(parseVietnameseNumber("250k"), 250_000);
  assert.equal(parseVietnameseNumber("1.5m"), 1_500_000);
  assert.equal(parseVietnameseNumber("50tr"), 50_000_000);
  assert.equal(parseVietnameseNumber("1tr25"), 1_250_000);
  assert.equal(parseVietnameseNumber("73.613.030"), 73_613_030);
  assert.equal(parseVietnameseNumber("73,613,030đ"), 73_613_030);
  assert.equal(parseVietnameseNumber("50000"), 50_000);
  assert.equal(parseVietnameseNumber("0", true), 0);
  assert.equal(parseVietnameseNumber("0", false), null);
});

test("parseCtvCommand supports @Bot mentions, direct commands, and avoids false positives", () => {
  // Multi-word mention like "@Hồ Ly add kc 250k" without Zalo span metadata
  assert.deepEqual(parseCtvCommand("@Hồ Ly add kc 250k"), {
    type: "add_kc",
    kcAmount: 250_000,
    rateOverride: null,
    note: "",
  });

  // With Zalo mention span metadata
  assert.deepEqual(
    parseCtvCommand("@Hồ Ly add kc 250k", [{ pos: 0, len: 6, uid: "bot-1" }]),
    {
      type: "add_kc",
      kcAmount: 250_000,
      rateOverride: null,
      note: "",
    }
  );

  // Direct commands without @Bot
  assert.deepEqual(parseCtvCommand("add kc 50k"), {
    type: "add_kc",
    kcAmount: 50_000,
    rateOverride: null,
    note: "",
  });
  // Per-order inline rate override: "add kc 300k 462" (must NOT change group's saved rate)
  assert.deepEqual(parseCtvCommand("add kc 300k 462"), {
    type: "add_kc",
    kcAmount: 300_000,
    rateOverride: 462,
    note: "",
  });
  assert.deepEqual(parseCtvCommand("add kc 300k 462.5"), {
    type: "add_kc",
    kcAmount: 300_000,
    rateOverride: 462.5,
    note: "",
  });
  assert.deepEqual(parseCtvCommand("add kc 300k 462,5"), {
    type: "add_kc",
    kcAmount: 300_000,
    rateOverride: 462.5,
    note: "",
  });
  assert.deepEqual(parseCtvCommand("@Hồ Ly add kc 300k   462   đơn gấp"), {
    type: "add_kc",
    kcAmount: 300_000,
    rateOverride: 462,
    note: "đơn gấp",
  });
  assert.deepEqual(parseCtvCommand("add kc 300k x462"), {
    type: "add_kc",
    kcAmount: 300_000,
    rateOverride: 462,
    note: "",
  });
  assert.deepEqual(parseCtvCommand("tru kc 50k 462 hoàn đơn"), {
    type: "sub_kc",
    kcAmount: 50_000,
    rateOverride: 462,
    note: "hoàn đơn",
  });
  // Guardrails: notes with dates, trailing digits, phone numbers, or 7-digit IDs stay in note (NOT rateOverride)
  assert.deepEqual(parseCtvCommand("add kc 300k đơn 2"), {
    type: "add_kc",
    kcAmount: 300_000,
    rateOverride: null,
    note: "đơn 2",
  });
  assert.deepEqual(parseCtvCommand("add kc 300k 29/11"), {
    type: "add_kc",
    kcAmount: 300_000,
    rateOverride: null,
    note: "29/11",
  });
  assert.deepEqual(parseCtvCommand("add kc 300k 0912345678"), {
    type: "add_kc",
    kcAmount: 300_000,
    rateOverride: null,
    note: "0912345678",
  });
  assert.deepEqual(parseCtvCommand("add kc 300k 5354099"), {
    type: "add_kc",
    kcAmount: 300_000,
    rateOverride: null,
    note: "5354099",
  });
  // Set rate kc STRICTLY requires BOTH @Bot mention AND explicit "rate kc"!
  assert.deepEqual(parseCtvCommand("@Bot rate kc 469"), { type: "set_rate", rate: 469 });
  assert.deepEqual(parseCtvCommand("@Hồ Ly rate kc 468.5"), { type: "set_rate", rate: 468.5 });
  assert.deepEqual(parseCtvCommand("@Bot set rate kc 469"), { type: "set_rate", rate: 469 });
  assert.deepEqual(
    parseCtvCommand(
      "@Hồ Ly rate kc 469",
      [{ pos: 0, len: 6, uid: "uid-bot-holy" }],
      "uid-bot-holy"
    ),
    { type: "set_rate", rate: 469 }
  );
  // Missing @Bot OR missing "kc" OR mentioning someone else -> MUST be ignored!
  assert.equal(parseCtvCommand("rate kc 469"), null);
  assert.equal(parseCtvCommand("@Bot rate 469"), null);
  assert.equal(parseCtvCommand("@Bot set rate 469"), null);
  assert.equal(parseCtvCommand("rate 469"), null);
  assert.equal(
    parseCtvCommand(
      "@Khách rate kc 469",
      [{ pos: 0, len: 6, uid: "uid-other-person" }],
      "uid-bot-holy"
    ),
    null
  );
  assert.deepEqual(parseCtvCommand("tru kc 50k hủy đơn"), {
    type: "sub_kc",
    kcAmount: 50_000,
    rateOverride: null,
    note: "hủy đơn",
  });
  assert.deepEqual(parseCtvCommand("ck 50tr"), {
    type: "manual_credit",
    amount: 50_000_000,
    note: "",
  });
  assert.deepEqual(parseCtvCommand("+25tr"), {
    type: "manual_credit",
    amount: 25_000_000,
    note: "",
  });
  // Set dư / Set nợ MUST require @Bot mention!
  assert.deepEqual(parseCtvCommand("@Bot Dư 23000000"), {
    type: "set_balance",
    mode: "credit",
    targetBalance: 23_000_000,
    absoluteAmount: 23_000_000,
    note: "",
  });
  assert.deepEqual(parseCtvCommand("@Bot nợ 50000000"), {
    type: "set_balance",
    mode: "debt",
    targetBalance: -50_000_000,
    absoluteAmount: 50_000_000,
    note: "",
  });
  assert.deepEqual(parseCtvCommand("@Hồ Ly set nợ 73613030"), {
    type: "set_balance",
    mode: "debt",
    targetBalance: -73_613_030,
    absoluteAmount: 73_613_030,
    note: "",
  });
  // Without @Bot mention -> MUST be ignored!
  assert.equal(parseCtvCommand("Dư 23000000"), null);
  assert.equal(parseCtvCommand("nợ 50000000"), null);
  assert.equal(parseCtvCommand("set no 50000000"), null);
  assert.equal(parseCtvCommand("set du 23000000"), null);
  // Mentioning someone ELSE (not botOwnZaloId) -> MUST be ignored!
  assert.equal(
    parseCtvCommand(
      "@Khách nợ 50000000",
      [{ pos: 0, len: 6, uid: "uid-other-person" }],
      "uid-bot-holy"
    ),
    null
  );
  // Mentioning actual botOwnZaloId -> accepted!
  assert.deepEqual(
    parseCtvCommand(
      "@Hồ Ly nợ 50000000",
      [{ pos: 0, len: 6, uid: "uid-bot-holy" }],
      "uid-bot-holy"
    ),
    {
      type: "set_balance",
      mode: "debt",
      targetBalance: -50_000_000,
      absoluteAmount: 50_000_000,
      note: "",
    }
  );
  assert.deepEqual(parseCtvCommand("no"), { type: "check_debt" });
  assert.deepEqual(parseCtvCommand("chot ngay"), { type: "daily_report" });
  assert.deepEqual(parseCtvCommand("undo"), { type: "undo" });
  assert.deepEqual(parseCtvCommand("duyet B1234"), { type: "approve_bill", code: "B1234" });
  // OK add (approve pending BCMS order alerted in group)
  assert.deepEqual(parseCtvCommand("OK add"), {
    type: "approve_bcms_order",
    requestId: null,
    rateOverride: null,
  });
  assert.deepEqual(parseCtvCommand("@Hồ Ly ok add"), {
    type: "approve_bcms_order",
    requestId: null,
    rateOverride: null,
  });
  assert.deepEqual(parseCtvCommand("ok add 462"), {
    type: "approve_bcms_order",
    requestId: null,
    rateOverride: 462,
  });
  assert.deepEqual(parseCtvCommand("ok add 5355200"), {
    type: "approve_bcms_order",
    requestId: "5355200",
    rateOverride: null,
  });
  assert.deepEqual(parseCtvCommand("ok add #5355200 462.5"), {
    type: "approve_bcms_order",
    requestId: "5355200",
    rateOverride: 462.5,
  });
  // Internal BCMS transfer ("@Bot chuyển ...") — STRICTLY requires @Bot mention!
  assert.deepEqual(parseCtvCommand("@Bot chuyển kc siêu tốc 200k"), {
    type: "internal_transfer",
    ctvQuery: "kc siêu tốc",
    kcAmount: 200_000,
    rateOverride: null,
  });
  assert.deepEqual(parseCtvCommand("@Hồ Ly chuyển kc siêu tốc 200000"), {
    type: "internal_transfer",
    ctvQuery: "kc siêu tốc",
    kcAmount: 200_000,
    rateOverride: null,
  });
  assert.deepEqual(parseCtvCommand("@Hồ Ly chuyển kc siêu tốc 200000 kc"), {
    type: "internal_transfer",
    ctvQuery: "kc siêu tốc",
    kcAmount: 200_000,
    rateOverride: null,
  });
  assert.deepEqual(parseCtvCommand("@Bot chuyển kc siêu tốc 200k 462"), {
    type: "internal_transfer",
    ctvQuery: "kc siêu tốc",
    kcAmount: 200_000,
    rateOverride: 462,
  });
  assert.deepEqual(parseCtvCommand("@Bot chuyen ctv(Lan Anh) 200k 462"), {
    type: "internal_transfer",
    ctvQuery: "ctv(Lan Anh)",
    kcAmount: 200_000,
    rateOverride: 462,
  });
  assert.deepEqual(parseCtvCommand("@Bot chuyen ctv Lan Anh 200000 kc 462"), {
    type: "internal_transfer",
    ctvQuery: "ctv Lan Anh",
    kcAmount: 200_000,
    rateOverride: 462,
  });
  assert.deepEqual(parseCtvCommand("@Bot chuyen Lan Anh 200kx462.5"), {
    type: "internal_transfer",
    ctvQuery: "Lan Anh",
    kcAmount: 200_000,
    rateOverride: 462.5,
  });
  assert.deepEqual(parseCtvCommand("@Bot chuyen 200k 462"), {
    type: "internal_transfer",
    ctvQuery: "",
    kcAmount: 200_000,
    rateOverride: 462,
  });
  assert.deepEqual(parseCtvCommand("@Bot chuyển ctv lép 473 20000"), {
    type: "internal_transfer",
    ctvQuery: "ctv lép 473",
    kcAmount: 20_000,
    rateOverride: null,
  });
  // OK add with optional custom rate & order ID variations
  assert.deepEqual(parseCtvCommand("ok add 465"), {
    type: "approve_bcms_order",
    requestId: null,
    rateOverride: 465,
  });
  assert.deepEqual(parseCtvCommand("OK add 465.5"), {
    type: "approve_bcms_order",
    requestId: null,
    rateOverride: 465.5,
  });
  assert.deepEqual(parseCtvCommand("ok add r465"), {
    type: "approve_bcms_order",
    requestId: null,
    rateOverride: 465,
  });
  assert.deepEqual(parseCtvCommand("okadd 465"), {
    type: "approve_bcms_order",
    requestId: null,
    rateOverride: 465,
  });
  assert.deepEqual(parseCtvCommand("ok add #5355200 465"), {
    type: "approve_bcms_order",
    requestId: "5355200",
    rateOverride: 465,
  });
  assert.deepEqual(parseCtvCommand("ok add 465 #5355200"), {
    type: "approve_bcms_order",
    requestId: "5355200",
    rateOverride: 465,
  });
  assert.equal(parseCtvCommand("ok add giúp anh nhé"), null);
  assert.deepEqual(parseCtvCommand("@Bot chuyển ctv lép 68 5000"), {
    type: "internal_transfer",
    ctvQuery: "ctv lép 68",
    kcAmount: 5_000,
    rateOverride: null,
  });
  assert.deepEqual(parseCtvCommand("@Bot chuyển 200k"), {
    type: "internal_transfer",
    ctvQuery: "",
    kcAmount: 200_000,
    rateOverride: null,
  });
  // Without @Bot mention -> MUST be ignored!
  assert.equal(parseCtvCommand("chuyển kc siêu tốc 200k"), null);
  // Mentioning someone else -> MUST be ignored!
  assert.equal(
    parseCtvCommand(
      "@Khách chuyển kc siêu tốc 200k",
      [{ pos: 0, len: 6, uid: "uid-other" }],
      "uid-bot"
    ),
    null
  );

  // General @Bot quick balance adjustment with custom label/note across ALL groups
  assert.deepEqual(parseCtvCommand("@Bot abc 10000000"), {
    type: "manual_credit",
    amount: 10_000_000,
    note: "abc",
  });
  assert.deepEqual(parseCtvCommand("@Bot abc -10000000"), {
    type: "manual_debit",
    amount: 10_000_000,
    note: "abc",
  });
  assert.deepEqual(parseCtvCommand("@Bot abc - 10tr"), {
    type: "manual_debit",
    amount: 10_000_000,
    note: "abc",
  });
  assert.deepEqual(
    parseCtvCommand(
      "@Nguyễn Duy Tùng thưởng lễ 500k",
      [{ pos: 0, len: 16, uid: "uid-bot" }],
      "uid-bot"
    ),
    {
      type: "manual_credit",
      amount: 500_000,
      note: "thưởng lễ",
    }
  );
  assert.deepEqual(
    parseCtvCommand(
      "@Nguyễn Duy Tùng trừ phí -200k",
      [{ pos: 0, len: 16, uid: "uid-bot" }],
      "uid-bot"
    ),
    {
      type: "manual_debit",
      amount: 200_000,
      note: "trừ phí",
    }
  );
  // Guardrails: without @Bot, mentioning another user, reserved prefix "rate", leading-zero phone/STK, < 1000
  assert.equal(parseCtvCommand("abc 10000000"), null);
  assert.equal(parseCtvCommand("abc -10000000"), null);
  assert.equal(
    parseCtvCommand("@Khách abc 10000000", [{ pos: 0, len: 6, uid: "uid-other" }], "uid-bot"),
    null
  );
  assert.equal(parseCtvCommand("@Bot rate 25000"), null);
  assert.equal(parseCtvCommand("@Bot mb 0917737282"), null);
  assert.equal(parseCtvCommand("@Bot test 500"), null);

  // Must NOT trigger on casual chat or reactions
  assert.equal(parseCtvCommand("+1"), null);
  assert.equal(parseCtvCommand("-1"), null);
  assert.equal(parseCtvCommand("hôm nay nợ nhiều quá anh ơi"), null);
  assert.equal(parseCtvCommand("ok cảm ơn anh nhé"), null);
});

test("exact screenshot reproduction, Admin RBAC, STK bank match & cross-group anti-duplicate", async () => {
  const db = new AppDatabase(":memory:");
  const config = new ConfigService(db);
  const ledger = new LedgerService(db);
  const parser = new GeminiBillParser(config);
  const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-kc-test-"));

  try {
    const processor = new MessageProcessor(ledger, config, parser, tempUploads);

    // Owner receiving bank account
    ledger.createOwnerBank({
      bankName: "Vietcombank",
      accountName: "NGUYEN DUY TUNG",
      accountNumber: "1012345678",
    });

    // Register Owners (Nguyễn Duy Tùng & Lê Diễm Nhi) and Staff (Nhân viên SP)
    ledger.upsertAdmin({
      zaloUserId: "uid-admin-tung",
      displayName: "Nguyễn Duy Tùng",
      role: "owner",
    });
    ledger.upsertAdmin({
      zaloUserId: "uid-owner-nhi",
      displayName: "Lê Diễm Nhi",
      role: "owner",
    });
    ledger.upsertAdmin({
      zaloUserId: "uid-staff-sp",
      displayName: "Nhân viên SP",
      role: "staff",
    });

    // Group 1 (Rate 468 — matching screenshot)
    const g1 = ledger.upsertGroup({
      zaloGroupId: "z-ctv-1",
      name: "CTV Nhóm 1",
      isActive: true,
      kcRate: 468,
      creatorZaloId: "uid-admin-tung",
    });

    // Group 2 (Rate 469 — matching user's text example)
    const g2 = ledger.upsertGroup({
      zaloGroupId: "z-ctv-2",
      name: "CTV Nhóm 2",
      isActive: true,
      kcRate: 0,
      creatorZaloId: "uid-admin-tung",
    });

    // 1. Reproduce screenshot EXACTLY:
    // Prior debt -73,613,030 -> "@Hồ Ly add kc 250k" -> -117,000,000 -> Còn nợ: -190,613,030 đ
    const setPrior = await processor.handleTextMessage({
      group: g1,
      senderZaloId: "uid-admin-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Hồ Ly nợ 73613030",
    });
    assert.equal(setPrior.replyText, "Đã set nợ 73.613.030");

    const add250 = await processor.handleTextMessage({
      group: g1,
      senderZaloId: "uid-admin-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Hồ Ly add kc 250k",
    });
    assert.equal(
      add250.replyText,
      "ADD KC: 250,000 | rate 468 | -117,000,000 đ\nCòn nợ: -190,613,030 đ"
    );

    // 2. Reproduce text example on Group 2: "@Bot rate kc 469" then "add kc 50k" -> -23,450,000 đ
    const setRateRes = await processor.handleTextMessage({
      group: g2,
      senderZaloId: "uid-admin-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot rate kc 469",
    });
    assert.ok(setRateRes.replyText?.includes("469"));

    const g2Fresh = ledger.getGroupById(g2.id)!;
    const add50 = await processor.handleTextMessage({
      group: g2Fresh,
      senderZaloId: "uid-admin-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "add kc 50k",
    });
    assert.equal(
      add50.replyText,
      "ADD KC: 50,000 | rate 469 | -23,450,000 đ\nCòn nợ: -23,450,000 đ"
    );

    // 3. 2-Tier RBAC checks:
    // 3a. Non-admin CTV CANNOT run @Bot rate kc, add kc, ck, undo
    const denied = await processor.handleTextMessage({
      group: g1,
      senderZaloId: "uid-ctv-999",
      senderName: "CTV Khách",
      text: "@Bot rate kc 100",
    });
    assert.equal(denied.unauthorized, true);
    assert.ok(denied.replyText?.includes("Nguyễn Duy Tùng, Lê Diễm Nhi"));
    assert.equal(ledger.getGroupById(g1.id)!.kcRate, 468);

    // 3b. Staff (Nhân viên SP) CANNOT set rate, @Bot Dư, or @Bot nợ!
    const staffRateDenied = await processor.handleTextMessage({
      group: g1,
      senderZaloId: "uid-staff-sp",
      senderName: "Nhân viên SP",
      text: "@Bot rate kc 100",
    });
    assert.equal(staffRateDenied.unauthorized, true);
    assert.ok(staffRateDenied.replyText?.includes("Nguyễn Duy Tùng, Lê Diễm Nhi"));
    assert.equal(ledger.getGroupById(g1.id)!.kcRate, 468);

    const staffSetNoDenied = await processor.handleTextMessage({
      group: g1,
      senderZaloId: "uid-staff-sp",
      senderName: "Nhân viên SP",
      text: "@Bot nợ 1000000",
    });
    assert.equal(staffSetNoDenied.unauthorized, true);
    assert.ok(staffSetNoDenied.replyText?.includes("set rate, set dư, set nợ"));
    assert.equal(ledger.getCurrentBalance(g1.id), -190_613_030);

    // 3c. Owner Lê Diễm Nhi CAN set rate & set dư / set nợ!
    const nhiSetRate = await processor.handleTextMessage({
      group: g2Fresh,
      senderZaloId: "uid-owner-nhi",
      senderName: "Lê Diễm Nhi",
      text: "@Bot rate kc 470",
    });
    assert.ok(nhiSetRate.replyText?.includes("470"));
    assert.equal(ledger.getGroupById(g2Fresh.id)!.kcRate, 470);
    // Restore g2 rate to 469 for downstream assertions
    await processor.handleTextMessage({
      group: g2Fresh,
      senderZaloId: "uid-owner-nhi",
      senderName: "Lê Diễm Nhi",
      text: "@Bot rate kc 469",
    });

    // Non-admin CTV CAN check debt ("no") when allowCtvCheckDebt = true
    const ctvCheck = await processor.handleTextMessage({
      group: g1,
      senderZaloId: "uid-ctv-999",
      senderName: "CTV Khách",
      text: "no",
    });
    assert.ok(ctvCheck.replyText?.includes("-190,613,030 đ"));

    // 4. CTV sends valid transfer bill of 50,000,000 matching owner's VCB account -> AUTO-APPROVED!
    const validBillParsed: ParsedBillAI = {
      isTransferBill: true,
      transferStatus: "success",
      amount: 50_000_000,
      currency: "VND",
      bankName: "MB Bank",
      senderName: "MINH ANH",
      senderAccount: "0999888777",
      receiverName: "NGUYEN DUY TUNG",
      receiverAccount: "****5678",
      receiverBank: "Vietcombank",
      transactionCode: "FT26333111222",
      transferTime: "29/11/2026 14:30:00",
      memo: "CTV ck tien kc",
      confidence: 0.96,
      reasoning: "Chuyển khoản thành công 50,000,000 VND.",
    };

    const billOk = await processor.handleImageMessage({
      group: g1,
      senderZaloId: "uid-ctv-999",
      senderName: "CTV Khách",
      imageBuffer: Buffer.from("img-valid-50m"),
      preParsed: validBillParsed,
    });
    assert.equal(billOk.bill?.status, "approved");
    assert.ok(billOk.bill?.matchedOwnerBankId);
    assert.equal(billOk.replyText, "Nhận tiền: 50.000.000\nCòn nợ: -140.613.030");
    assert.ok(!billOk.replyText?.includes("Vietcombank"));
    assert.ok(!billOk.replyText?.includes("GD "));
    assert.ok(!billOk.replyText?.includes("#B"));

    // 5. Cross-group duplicate protection: sending SAME transaction code to Group 2 is caught!
    const crossGroupDup = await processor.handleImageMessage({
      group: g2Fresh,
      senderZaloId: "uid-ctv-other",
      senderName: "CTV Khác",
      imageBuffer: Buffer.from("img-reused-in-group-2"),
      preParsed: validBillParsed,
    });
    assert.equal(crossGroupDup.bill?.status, "pending");
    assert.ok(crossGroupDup.bill?.duplicateOfBillId);
    assert.ok(crossGroupDup.replyText?.includes("CẢNH BÁO TRÙNG MÃ GIAO DỊCH"));

    // 6. Wrong recipient bank account -> held in PENDING (does NOT reduce debt!)
    const wrongStkParsed: ParsedBillAI = {
      ...validBillParsed,
      amount: 20_000_000,
      receiverName: "NGUYEN VAN LA",
      receiverAccount: "999988887777",
      transactionCode: "FT26333999888",
    };
    const wrongStkRes = await processor.handleImageMessage({
      group: g1,
      senderZaloId: "uid-ctv-999",
      senderName: "CTV Khách",
      imageBuffer: Buffer.from("img-wrong-stk"),
      preParsed: wrongStkParsed,
    });
    assert.equal(wrongStkRes.bill?.status, "pending");
    assert.equal(wrongStkRes.bill?.matchedOwnerBankId, null);
    // Pending bills stay quiet in Zalo (no "BILL CHỜ DUYỆT" spam) while still tracked in Dashboard!
    assert.equal(wrongStkRes.replyText, null);
    assert.equal(ledger.getCurrentBalance(g1.id), -140_613_030);

    // 7. Admin approves pending bill via "duyet B..." -> balance updates immediately
    const approved = await processor.handleTextMessage({
      group: g1,
      senderZaloId: "uid-admin-tung",
      senderName: "Nguyễn Duy Tùng",
      text: `duyet ${wrongStkRes.bill!.shortCode}`,
    });
    assert.equal(approved.bill?.status, "approved");
    assert.equal(ledger.getCurrentBalance(g1.id), -120_613_030);

    // 8. Admin runs "tru kc 10k" and then "undo" -> reverts cleanly
    const subRes = await processor.handleTextMessage({
      group: g1,
      senderZaloId: "uid-admin-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "tru kc 10k",
    });
    assert.ok(subRes.replyText?.includes("TRỪ KC: 10,000 | rate 468 | +4,680,000 đ"));
    assert.equal(ledger.getCurrentBalance(g1.id), -115_933_030);

    await processor.handleTextMessage({
      group: g1,
      senderZaloId: "uid-admin-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "undo",
    });
    assert.equal(ledger.getCurrentBalance(g1.id), -120_613_030);

    // 9. Exact "@Bot Dư 23000000" and "@Bot nợ 50000000" anchor checkpoint tests
    const preEntryBeforeReset = add250.entry!;
    const setDu = await processor.handleTextMessage({
      group: g1,
      senderZaloId: "uid-admin-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot Dư 23000000",
    });
    assert.equal(setDu.replyText, "Đã set số dư thành: 23.000.000 VNĐ");
    assert.equal(ledger.getCurrentBalance(g1.id), 23_000_000);

    // Selling 50k KC @ 468 = -23,400,000 from +23,000,000 baseline -> -400,000 đ!
    const afterSetDu = await processor.handleTextMessage({
      group: g1,
      senderZaloId: "uid-admin-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "add kc 50k",
    });
    assert.equal(
      afterSetDu.replyText,
      "ADD KC: 50,000 | rate 468 | -23,400,000 đ\nCòn nợ: -400,000 đ"
    );

    // Deleting an OLD entry from BEFORE the set checkpoint must NOT shift the anchored balance!
    ledger.deleteEntryByIdOrCode(g1.id, preEntryBeforeReset.id);
    assert.equal(ledger.getCurrentBalance(g1.id), -400_000);

    // Now test "@Bot nợ 50000000"
    const setNo = await processor.handleTextMessage({
      group: g1,
      senderZaloId: "uid-admin-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot nợ 50000000",
    });
    assert.equal(setNo.replyText, "Đã set nợ 50.000.000");
    assert.equal(ledger.getCurrentBalance(g1.id), -50_000_000);

    // Subsequent add kc 50k @ 468 starts strictly from -50,000,000 -> -73,400,000 đ
    const afterSetNo = await processor.handleTextMessage({
      group: g1,
      senderZaloId: "uid-admin-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "add kc 50k",
    });
    assert.equal(
      afterSetNo.replyText,
      "ADD KC: 50,000 | rate 468 | -23,400,000 đ\nCòn nợ: -73,400,000 đ"
    );

    // 10. ADM (Tùng / Nhi) sends bill -> ALWAYS negative (-amount):
    //     Example: customer owes -10,000,000 + ADM transfers 20,000,000 => -30,000,000!
    await processor.handleTextMessage({
      group: g1,
      senderZaloId: "uid-admin-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot nợ 10000000",
    });
    assert.equal(ledger.getCurrentBalance(g1.id), -10_000_000);

    const adminOutParsed: ParsedBillAI = {
      isTransferBill: true,
      transferStatus: "success",
      amount: 20_000_000,
      currency: "VND",
      bankName: "Vietcombank",
      senderName: "NGUYEN DUY TUNG",
      senderAccount: "1012345678",
      receiverName: "TRAN MINH ANH",
      receiverAccount: "0912345678",
      receiverBank: "MB Bank",
      transactionCode: "FT26333777001",
      transferTime: "29/11/2026 15:00:00",
      memo: "Tung ck cho CTV",
      confidence: 0.96,
      reasoning: "Chuyển khoản thành công 20,000,000 VND.",
    };
    const adminOutRes = await processor.handleImageMessage({
      group: g1,
      senderZaloId: "uid-admin-tung",
      senderName: "Nguyễn Duy Tùng",
      imageBuffer: Buffer.from("img-admin-outgoing-20m"),
      preParsed: adminOutParsed,
    });
    assert.equal(adminOutRes.bill?.direction, "outgoing");
    assert.equal(adminOutRes.bill?.status, "approved");
    assert.equal(adminOutRes.replyText, "Đã chuyển: - 20.000.000\nCòn nợ: -30.000.000");
    assert.equal(ledger.getCurrentBalance(g1.id), -30_000_000);

    // Also verify ADM Lê Diễm Nhi sending bill -> ALWAYS negative (-amount) too!
    const nhiOutRes = await processor.handleImageMessage({
      group: g1,
      senderZaloId: "uid-owner-nhi",
      senderName: "Lê Diễm Nhi",
      imageBuffer: Buffer.from("img-nhi-outgoing-5m"),
      preParsed: {
        ...adminOutParsed,
        amount: 5_000_000,
        senderName: "LE DIEM NHI",
        senderAccount: "9988776655",
        transactionCode: "FT26333777002",
      },
    });
    assert.equal(nhiOutRes.bill?.direction, "outgoing");
    assert.equal(nhiOutRes.bill?.status, "approved");
    assert.equal(nhiOutRes.replyText, "Đã chuyển: - 5.000.000\nCòn nợ: -35.000.000");
    assert.equal(ledger.getCurrentBalance(g1.id), -35_000_000);

    // 11. Non-ADM sender (even if CTV created the Zalo group!) sends bill -> ALWAYS incoming (+amount, paying debt)!
    const ctvCreatedGroup = ledger.upsertGroup({
      zaloGroupId: "z-ctv-created",
      name: "Nhóm do CTV tạo",
      isActive: true,
      kcRate: 468,
      creatorZaloId: "uid-ctv-creator",
    });
    await processor.handleTextMessage({
      group: ctvCreatedGroup,
      senderZaloId: "uid-admin-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot nợ 30000000",
    });
    const ctvPayBill: ParsedBillAI = {
      isTransferBill: true,
      transferStatus: "success",
      amount: 20_000_000,
      currency: "VND",
      bankName: "MB Bank",
      senderName: "TRAN MINH ANH",
      senderAccount: "0912345678",
      receiverName: "NGUYEN DUY TUNG",
      receiverAccount: "****5678",
      receiverBank: "Vietcombank",
      transactionCode: "FT26333777003",
      transferTime: "29/11/2026 15:05:00",
      memo: "CTV tra no",
      confidence: 0.96,
      reasoning: "CTV chuyển khoản trả nợ.",
    };
    const ctvPayRes = await processor.handleImageMessage({
      group: ctvCreatedGroup,
      senderZaloId: "uid-ctv-creator",
      senderName: "CTV Tạo Nhóm",
      imageBuffer: Buffer.from("img-ctv-creator-pays-20m"),
      preParsed: ctvPayBill,
    });
    assert.equal(ctvPayRes.bill?.direction, "incoming");
    assert.equal(ctvPayRes.bill?.status, "approved");
    assert.equal(ctvPayRes.replyText, "Nhận tiền: 20.000.000\nCòn nợ: -10.000.000");
    assert.equal(ledger.getCurrentBalance(ctvCreatedGroup.id), -10_000_000);

    // 12. Flipping direction via reviewTransferBill cleanly flips the sign in ledger (-5M -> +5M = delta +10M)
    ledger.reviewTransferBill(nhiOutRes.bill!.id, {
      direction: "incoming",
      status: "approved",
    });
    assert.equal(ledger.getCurrentBalance(g1.id), -25_000_000);

    // 13. Per-order rate override ("add kc 300k 462") uses 462 ONLY for that order, keeping group rate 468 intact!
    assert.equal(ledger.getGroupById(g1.id)!.kcRate, 468);
    const addCustomRate = await processor.handleTextMessage({
      group: ledger.getGroupById(g1.id)!,
      senderZaloId: "uid-admin-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "add kc 300k 462",
    });
    assert.equal(
      addCustomRate.replyText,
      "ADD KC: 300,000 | rate 462 | -138,600,000 đ\nCòn nợ: -163,600,000 đ"
    );
    // Group's saved kcRate MUST still be 468!
    assert.equal(ledger.getGroupById(g1.id)!.kcRate, 468);
    // Next normal order uses saved rate 468 again!
    const addNormalAfterCustom = await processor.handleTextMessage({
      group: ledger.getGroupById(g1.id)!,
      senderZaloId: "uid-admin-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "add kc 10k",
    });
    assert.equal(
      addNormalAfterCustom.replyText,
      "ADD KC: 10,000 | rate 468 | -4,680,000 đ\nCòn nợ: -168,280,000 đ"
    );
  } finally {
    db.close();
    fs.rmSync(tempUploads, { recursive: true, force: true });
  }
});

test("matchOwnerBankAccount matches exact/masked account numbers and rejects wrong accounts", () => {
  const accounts = [
    {
      id: "b1",
      bankName: "Vietcombank",
      accountName: "NGUYEN DUY TUNG",
      accountNumber: "1012345678",
      isActive: true,
      createdAt: "",
    },
  ];

  const base: ParsedBillAI = {
    isTransferBill: true,
    transferStatus: "success",
    amount: 10_000_000,
    currency: "VND",
    bankName: "Techcombank",
    senderName: null,
    senderAccount: null,
    receiverName: "NGUYEN DUY TUNG",
    receiverAccount: "****5678",
    receiverBank: "VCB",
    transactionCode: "TX1",
    transferTime: null,
    memo: null,
    confidence: 0.95,
    reasoning: "",
  };

  const ok = matchOwnerBankAccount(base, accounts);
  assert.equal(ok.matched, true);
  assert.equal(ok.matchedAccount?.id, "b1");

  // ADM receiver name match: "Nguyễn Duy Tùng" or "Lê Diễm Nhi" (có dấu hoặc không dấu, BẤT KỲ STK nào, kể cả chưa khai báo!)
  assert.equal(
    matchOwnerBankAccount(
      { ...base, receiverAccount: "190399998888", receiverName: "Nguyễn Duy Tùng" },
      []
    ).matched,
    true
  );
  assert.equal(
    matchOwnerBankAccount(
      { ...base, receiverAccount: "190399998888", receiverName: "NGUYEN DUY TUNG" },
      accounts
    ).matched,
    true
  );
  assert.equal(
    matchOwnerBankAccount(
      { ...base, receiverAccount: "0988777666", receiverName: "Lê Diễm Nhi" },
      []
    ).matched,
    true
  );
  assert.equal(
    matchOwnerBankAccount(
      { ...base, receiverAccount: "0988777666", receiverName: "LE DIEM NHI" },
      accounts
    ).matched,
    true
  );

  const bad = matchOwnerBankAccount(
    { ...base, receiverAccount: "8888999900", receiverName: "TRAN VAN B" },
    accounts
  );
  assert.equal(bad.matched, false);
  assert.equal(
    matchOwnerBankAccount(
      { ...base, receiverAccount: "8888999900", receiverName: "TRAN VAN B" },
      []
    ).matched,
    false
  );
});

test("BCMS 4-layer security (token rotation, owner-only, safety caps) & strict 1-way Zalo -> bcms.live lock", async () => {
  const db = new AppDatabase(":memory:");
  const config = new ConfigService(db);
  const ledger = new LedgerService(db);
  const bcms = new BcmsService(db, ledger, config);
  const parser = new GeminiBillParser(config);
  const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-bcms-test-"));

  try {
    const processor = new MessageProcessor(ledger, config, parser, tempUploads, bcms);

    // 1. Bridge Secret Token verification & rotation
    const token1 = config.getBcmsBridgeToken();
    assert.equal(token1.length, 64);
    assert.equal(config.verifyBcmsBridgeToken(token1), true);
    assert.equal(config.verifyBcmsBridgeToken("wrong-token"), false);
    const token2 = config.rotateBcmsBridgeToken();
    assert.notEqual(token1, token2);
    assert.equal(config.verifyBcmsBridgeToken(token1), false);
    assert.equal(config.verifyBcmsBridgeToken(token2), true);

    // 2. Setup Owners, Staff, CTV directory, and mapped Zalo Group
    ledger.upsertAdmin({ zaloUserId: "u-tung", displayName: "Nguyễn Duy Tùng", role: "owner" });
    ledger.upsertAdmin({ zaloUserId: "u-nhi", displayName: "Lê Diễm Nhi", role: "owner" });
    ledger.upsertAdmin({ zaloUserId: "u-sp", displayName: "Nhân viên SP", role: "staff" });

    assert.equal(
      bcms.upsertCtvList([
        { bcmsUserId: "42", bcmsName: "Vy 476" },
        { bcmsUserId: "7", bcmsName: "Minh Anh" },
      ]),
      2
    );

    const g = ledger.upsertGroup({
      zaloGroupId: "z-vy-476",
      name: "Ctv VY 476",
      isActive: true,
      kcRate: 469,
    });
    const mappedGroup = ledger.updateGroup(g.id, {
      bcmsCtvId: "42",
      bcmsCtvName: "Vy 476",
      bcmsSyncMode: "bridge_confirm",
    })!;

    // 3. Staff CANNOT push BCMS task in bridge_confirm mode
    const staffBlocked = await processor.handleTextMessage({
      group: mappedGroup,
      senderZaloId: "u-sp",
      senderName: "Nhân viên SP",
      text: "add kc 50k",
    });
    assert.equal(staffBlocked.unauthorized, true);
    assert.equal(bcms.listTasks().length, 0);

    // 4. Safety cap blocks oversized single order (> 500,000 KC default)
    const capBlocked = await processor.handleTextMessage({
      group: mappedGroup,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "add kc 1m",
    });
    assert.ok(capBlocked.replyText?.includes("Vượt hạn mức an toàn"));
    assert.equal(bcms.listTasks().length, 0);

    // 5. Owner runs "add kc 50k" -> queued for confirmation on bcms.live, NOT yet charged in ledger!
    const queued = await processor.handleTextMessage({
      group: mappedGroup,
      senderZaloId: "u-nhi",
      senderName: "Lê Diễm Nhi",
      text: "add kc 50k",
    });
    assert.ok(queued.replyText?.includes("Đã đẩy lệnh"));
    assert.equal(ledger.getCurrentBalance(mappedGroup.id), 0);
    assert.equal(bcms.listTasks({ status: ["pending"] }).length, 1);

    // 6. Group in 1-way bridge_confirm (NOT two_way_realtime): direct standalone BCMS events MUST be ignored!
    const nonTwoWayIgnored = bcms.ingestHistoryEvent({
      bcmsTxId: "5353501",
      bcmsCtvName: "Vy 476",
      action: "add_kc",
      kcAmount: 50_000,
      actorName: "Nguyễn Duy Tùng",
    });
    assert.equal(nonTwoWayIgnored.status, "unmapped");
    assert.equal(ledger.getCurrentBalance(mappedGroup.id), 0);

    // 7. Standalone Thu hồi on non-two-way group -> ALSO ignored!
    const subIgnored = bcms.ingestHistoryEvent({
      bcmsTxId: "5353502",
      bcmsCtvName: "Vy 476",
      action: "sub_kc",
      kcAmount: 10_000,
      actorName: "Nguyễn Duy Tùng",
    });
    assert.equal(subIgnored.status, "unmapped");
    assert.equal(ledger.getCurrentBalance(mappedGroup.id), 0);

    // 8. Completing the Zalo-initiated task via completeTask records ledger ONCE and appends "✅ Đã xác nhận trên BCMS"!
    const queuedTask = bcms.listTasks({ status: ["pending"] })[0];
    const completedTask = bcms.completeTask(queuedTask.id, {
      bcmsTxId: "5353501",
      bcmsApproved: true,
    });
    assert.equal(
      completedTask.zaloReplyText,
      "Đã chuyển 50,000 kc cho CTV Vy 476\nADD KC: 50,000 | rate 469 | -23,450,000 đ\nCòn nợ: -23,450,000 đ\n✅ Đã xác nhận trên BCMS"
    );
    assert.equal(ledger.getCurrentBalance(mappedGroup.id), -23_450_000);
    // Re-calling completeTask on the same taskId -> no double charging!
    const dupComplete = bcms.completeTask(queuedTask.id, {
      bcmsTxId: "5353501",
      bcmsApproved: true,
    });
    assert.equal(dupComplete.entry, null);
    assert.equal(ledger.getCurrentBalance(mappedGroup.id), -23_450_000);

    // 9. Strict group-only CTV whitelist:
    // - Unconnected group (bcmsCtvs=[]) MUST NOT touch BCMS on "add kc" (records directly in Zalo ledger only!)
    // - Connected group checks BCMS first: 0 matches -> bills Zalo without BCMS line; 1 match -> approves & appends "✅ Đã xác nhận trên BCMS"!
    const unconnectedRaw = ledger.upsertGroup({
      zaloGroupId: "z-unconnected-ctv",
      name: "Nhóm Chưa Gắn BCMS",
      isActive: true,
      kcRate: 469,
    });
    const unconnectedRes = await processor.handleTextMessage({
      group: unconnectedRaw,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "add kc 10k",
    });
    assert.equal(
      unconnectedRes.replyText,
      "ADD KC: 10,000 | rate 469 | -4,690,000 đ\nCòn nợ: -4,690,000 đ"
    );
    assert.equal(bcms.listTasks({ status: ["pending"] }).length, 0);

    const approveGroupRaw = ledger.upsertGroup({
      zaloGroupId: "z-mapped-approve-ctv",
      name: "Nhóm CTV Đã Gắn BCMS",
      isActive: true,
      kcRate: 469,
    });
    const approveGroup = ledger.updateGroup(approveGroupRaw.id, {
      bcmsCtvs: [{ bcmsUserId: "7", bcmsName: "Minh Anh" }],
      bcmsSyncMode: "approve_pending",
    })!;
    const req20k = await processor.handleTextMessage({
      group: approveGroup,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "add kc 20k",
    });
    assert.ok(req20k.replyText?.includes("Đang kiểm tra đơn chờ duyệt 20,000 KC"));
    const noOrderTask = bcms.listTasks({ status: ["pending"] })[0];
    assert.equal(noOrderTask.executionMode, "approve_pending");
    assert.equal(noOrderTask.kcAmount, 20_000);
    // Not charged yet BEFORE Extension checks bcms.live!
    assert.equal(ledger.getCurrentBalance(approveGroup.id), 0);

    // Case A: Extension checked bcms.live and found NO pending order -> still bills WITHOUT BCMS confirmation line!
    const billedWithoutBcms = bcms.completeTask(noOrderTask.id, {
      bcmsApproved: false,
      bcmsTxId: null,
    });
    assert.equal(billedWithoutBcms.task.status, "completed");
    assert.equal(billedWithoutBcms.task.bcmsTxId, null);
    assert.equal(
      billedWithoutBcms.zaloReplyText,
      "ADD KC: 20,000 | rate 469 | -9,380,000 đ\nCòn nợ: -9,380,000 đ"
    );
    assert.equal(ledger.getCurrentBalance(approveGroup.id), -9_380_000);

    // Case B: Extension checked bcms.live and approved matching pending order #5354099 -> bills WITH "✅ Đã xác nhận trên BCMS"!
    await processor.handleTextMessage({
      group: approveGroup,
      senderZaloId: "u-nhi",
      senderName: "Lê Diễm Nhi",
      text: "add kc 20k",
    });
    const matchedTask = bcms.listTasks({ status: ["pending"] })[0];
    const approved = bcms.completeTask(matchedTask.id, {
      bcmsApproved: true,
      bcmsTxId: "5354099",
      bcmsCtvNameActual: "CTV Bất Kỳ Trên BCMS",
    });
    assert.equal(approved.task.status, "completed");
    assert.equal(approved.task.bcmsCtvName, "CTV Bất Kỳ Trên BCMS");
    assert.equal(
      approved.zaloReplyText,
      "Đã add 20,000 kc cho CTV Bất Kỳ Trên BCMS\nADD KC: 20,000 | rate 469 | -9,380,000 đ\nCòn nợ: -18,760,000 đ\n✅ Đã xác nhận trên BCMS"
    );
    assert.equal(ledger.getCurrentBalance(approveGroup.id), -18_760_000);

    // 10. BCMS approve_pending with per-order rate override ("add kc 300k 462") keeps group rate 469 intact!
    const req300kCustom = await processor.handleTextMessage({
      group: approveGroup,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "add kc 300k 462",
    });
    assert.ok(req300kCustom.replyText?.includes("300,000 KC (rate riêng 462)"));
    const customTask = bcms.listTasks({ status: ["pending"] })[0];
    assert.equal(customTask.kcAmount, 300_000);
    assert.equal(customTask.rateUsed, 462);
    const customApproved = bcms.completeTask(customTask.id, {
      bcmsApproved: true,
      bcmsTxId: "5354100",
      bcmsCtvNameActual: "CTV Test 300k",
    });
    assert.equal(
      customApproved.zaloReplyText,
      "Đã add 300,000 kc cho CTV Test 300k\nADD KC: 300,000 | rate 462 | -138,600,000 đ\nCòn nợ: -157,360,000 đ\n✅ Đã xác nhận trên BCMS"
    );
    assert.equal(ledger.getCurrentBalance(approveGroup.id), -157_360_000);
    assert.equal(ledger.getGroupById(approveGroup.id)!.kcRate, 469);

    // 11. Instant long-poll push & silentPendingIfOnline fast path
    bcms.recordExtensionHeartbeat();
    const waitStarted = Date.now();
    const waitPromise = bcms.waitForPendingTasks(5_000);
    const fastQueued = await processor.handleTextMessage({
      group: approveGroup,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "add kc 15k",
      silentPendingIfOnline: true,
    });
    // When Extension is online on live Zalo, skip noisy intermediate "⏳" message!
    assert.equal(fastQueued.replyText, null);
    const pushedTasks = await waitPromise;
    assert.ok(Date.now() - waitStarted < 500);
    assert.ok(pushedTasks.some((t) => t.kcAmount === 15_000 && t.status === "pending"));

    // 12. 1 Zalo Group <-> 3 BCMS CTVs (different names!) + 2-Way Realtime Phone Sync + Race-Free Claim!
    const teamGroupRaw = ledger.upsertGroup({
      zaloGroupId: "z-team-lan-anh",
      name: "Nhóm Zalo Team Lan Anh",
      isActive: true,
      kcRate: 468,
    });
    const teamGroup = ledger.updateGroup(teamGroupRaw.id, {
      bcmsSyncMode: "two_way_realtime",
      bcmsCtvs: [
        { bcmsUserId: "327", bcmsName: "CLCTV Lan Anh" }, // legacy avatar-prefixed name still matches!
        { bcmsUserId: "187", bcmsName: "Bae Bướng" },
        { bcmsUserId: "244", bcmsName: "Ctv Lép 68" },
      ],
    })!;
    assert.equal(teamGroup.bcmsCtvs.length, 3);

    // Guardrail: binding BCMS #187 to a SECOND Zalo group MUST fail to prevent cross-group billing!
    assert.throws(() => {
      ledger.updateGroup(approveGroup.id, {
        bcmsCtvs: [{ bcmsUserId: "187", bcmsName: "Bae Bướng" }],
      });
    }, /đang được gắn cho nhóm Zalo/);

    // Phone approval #1 on "CTV Lan Anh" (matches legacy "CLCTV Lan Anh"!) -> bills Team Lan Anh with "✅ Đã xác nhận trên BCMS"
    const phoneSync1 = bcms.ingestHistoryEvent({
      bcmsTxId: "5355001",
      bcmsCtvName: "CTV Lan Anh",
      action: "add_kc",
      kcAmount: 20_000,
      actorName: "Nguyễn Duy Tùng",
    });
    assert.equal(phoneSync1.status, "synced");
    assert.equal(phoneSync1.group?.id, teamGroup.id);
    assert.equal(
      phoneSync1.zaloReplyText,
      "Đã add 20,000 kc cho CTV Lan Anh\nADD KC: 20,000 | rate 468 | -9,360,000 đ\nCòn nợ: -9,360,000 đ\n✅ Đã xác nhận trên BCMS"
    );
    assert.equal(ledger.getCurrentBalance(teamGroup.id), -9_360_000);

    // Phone approval #2 on 2nd BCMS CTV ("Bae Bướng" — totally different name!) -> bills SAME Zalo group!
    const phoneSync2 = bcms.ingestHistoryEvent({
      bcmsTxId: "5355002",
      bcmsCtvName: "Bae Bướng",
      action: "add_kc",
      kcAmount: 10_000,
      actorName: "Nguyễn Duy Tùng",
    });
    assert.equal(phoneSync2.status, "synced");
    assert.equal(phoneSync2.group?.id, teamGroup.id);
    assert.equal(ledger.getCurrentBalance(teamGroup.id), -14_040_000);

    // Duplicate phone event #5355002 -> ignored, zero double-charging!
    const dupPhone = bcms.ingestHistoryEvent({
      bcmsTxId: "5355002",
      bcmsCtvName: "Bae Bướng",
      action: "add_kc",
      kcAmount: 10_000,
    });
    assert.equal(dupPhone.status, "duplicate");
    assert.equal(ledger.getCurrentBalance(teamGroup.id), -14_040_000);

    // Race-free Zalo custom rate ("add kc 300k 462"): Tab 2 claims TX #5355999, Tab 1 history observer fires FIRST!
    await processor.handleTextMessage({
      group: teamGroup,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "add kc 300k 462",
    });
    const teamTask = bcms.listTasks({ status: ["pending"] }).find((t) => t.groupId === teamGroup.id)!;
    assert.deepEqual([...teamTask.bcmsMappedCtvNames].sort(), [
      "Bae Bướng",
      "CLCTV Lan Anh",
      "Ctv Lép 68",
    ]);
    bcms.claimTaskTxId(teamTask.id, "5355999");

    // Tab 1's passive MutationObserver reports #5355999 BEFORE Tab 2's completeTask -> preserves custom rate 462!
    const linkedRace = bcms.ingestHistoryEvent({
      bcmsTxId: "5355999",
      bcmsCtvName: "Ctv Lép 68",
      action: "add_kc",
      kcAmount: 300_000,
    });
    assert.equal(linkedRace.status, "linked_task");
    assert.equal(
      linkedRace.zaloReplyText,
      "Đã add 300,000 kc cho Ctv Lép 68\nADD KC: 300,000 | rate 462 | -138,600,000 đ\nCòn nợ: -152,640,000 đ\n✅ Đã xác nhận trên BCMS"
    );
    // Tab 2's subsequent completeTask call -> clean no-op (zero double billing)!
    const tab2Late = bcms.completeTask(teamTask.id, {
      bcmsTxId: "5355999",
      bcmsCtvNameActual: "Ctv Lép 68",
      bcmsApproved: true,
    });
    assert.equal(tab2Late.entry, null);
    assert.equal(tab2Late.zaloReplyText, null);
    assert.equal(ledger.getCurrentBalance(teamGroup.id), -152_640_000);

    // 13. Pending order alert -> STRICT exact-group isolation -> ADM "OK add" approves exact order ID & bills!
    const alerts1 = bcms.syncPendingOrders([
      { bcmsRequestId: "5356001", bcmsCtvName: "Bae Bướng", kcAmount: 25_000 },
      { bcmsRequestId: "5356002", bcmsCtvName: "CTV Lạ Chưa Gắn", kcAmount: 50_000 },
    ]);
    assert.equal(alerts1.length, 1);
    assert.equal(alerts1[0].group.id, teamGroup.id);
    assert.ok(alerts1[0].zaloAlertText.includes("CTV Bae Bướng đã order 25,000 KC (#5356001)"));
    assert.ok(alerts1[0].zaloAlertText.includes('OK add'));

    // Re-scanning same pending orders -> 0 duplicate alerts!
    const alertsDup = bcms.syncPendingOrders([
      { bcmsRequestId: "5356001", bcmsCtvName: "Bae Bướng", kcAmount: 25_000 },
    ]);
    assert.equal(alertsDup.length, 0);

    // STRICT CROSS-GROUP ISOLATION: ADM typing "OK add" in ANOTHER group MUST NOT approve Team Lan Anh's order!
    const wrongGroupOkAdd = await processor.handleTextMessage({
      group: approveGroup,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "OK add",
    });
    assert.ok(wrongGroupOkAdd.replyText?.includes("không có đơn order chờ duyệt"));

    // RBAC: Staff typing "OK add" in Team Lan Anh MUST be rejected!
    const staffOkAdd = await processor.handleTextMessage({
      group: teamGroup,
      senderZaloId: "u-sp",
      senderName: "Nhân viên SP",
      text: "OK add",
    });
    assert.equal(staffOkAdd.unauthorized, true);

    // HAPPY PATH: ADM typing "OK add" in Team Lan Anh locks EXACT requestId #5356001 + CTV #187 + 25,000 KC!
    const okAddRes = await processor.handleTextMessage({
      group: teamGroup,
      senderZaloId: "u-nhi",
      senderName: "Lê Diễm Nhi",
      text: "OK add",
      silentPendingIfOnline: false,
    });
    assert.ok(okAddRes.replyText?.includes("#5356001"));
    const lockedTask = bcms
      .listTasks({ status: ["pending"] })
      .find((t) => t.claimedBcmsTxId === "5356001")!;
    assert.ok(lockedTask);
    assert.equal(lockedTask.groupId, teamGroup.id);
    assert.equal(lockedTask.bcmsCtvId, "187");
    assert.equal(lockedTask.bcmsCtvName, "Bae Bướng");
    assert.equal(lockedTask.kcAmount, 25_000);
    assert.equal(lockedTask.rateUsed, 468);

    const okAddCompleted = bcms.completeTask(lockedTask.id, {
      bcmsTxId: "5356001",
      bcmsCtvNameActual: "Bae Bướng",
      bcmsApproved: true,
    });
    assert.equal(
      okAddCompleted.zaloReplyText,
      "Đã add 25,000 kc cho CTV Bae Bướng\nADD KC: 25,000 | rate 468 | -11,700,000 đ\nCòn nợ: -164,340,000 đ\n✅ Đã xác nhận trên BCMS"
    );
    // Alert is now 'approved', so typing "OK add" again will NEVER double-approve!
    assert.equal(bcms.listOpenPendingAlertsForGroup(teamGroup.id).length, 0);

    // GONE ORDER GUARD: if pending order #5356010 disappears from BCMS before "OK add", alert auto-expires to 'gone'!
    const alertGone = bcms.syncPendingOrders([
      { bcmsRequestId: "5356010", bcmsCtvName: "Ctv Lép 68", kcAmount: 5_000 },
    ]);
    assert.equal(alertGone.length, 1);
    bcms.syncPendingOrders([]);
    assert.equal(bcms.listOpenPendingAlertsForGroup(teamGroup.id).length, 0);

    // 14. Internal transfer ("@Bot chuyển kc siêu tốc 200k") — STRICT group-only CTV whitelist + anti-double-billing!
    const testtGroupRaw = ledger.upsertGroup({
      zaloGroupId: "z-ctv-testttt",
      name: "CTV TESTTTT",
      isActive: true,
      kcRate: 300,
    });
    const testtGroup = ledger.updateGroup(testtGroupRaw.id, {
      bcmsSyncMode: "two_way_realtime",
      bcmsCtvs: [
        { bcmsUserId: "3", bcmsName: "KC SIÊU TỐC BÊN EM ĐƯỢC TẶNG GẤU NÈ ZALO 0917-737-282" },
        { bcmsUserId: "217", bcmsName: "HỒ LY CHÍNH" },
      ],
    })!;

    // 14a. Attempting to transfer to "bae bướng" (belongs to ANOTHER group!) inside CTV TESTTTT -> STRICTLY BLOCKED!
    const crossGroupTransfer = await processor.handleTextMessage({
      group: testtGroup,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot chuyển bae bướng 200k",
    });
    assert.ok(crossGroupTransfer.replyText?.includes('Không tìm thấy CTV "bae bướng"'));
    assert.equal(
      bcms.listTasks({ status: ["pending"] }).filter((t) => t.groupId === testtGroup.id).length,
      0
    );

    // 14b. Non-ADM (staff) running "@Bot chuyển kc siêu tốc 200k" -> STRICTLY BLOCKED!
    const staffTransfer = await processor.handleTextMessage({
      group: testtGroup,
      senderZaloId: "u-sp",
      senderName: "Nhân viên SP",
      text: "@Bot chuyển kc siêu tốc 200k",
    });
    assert.equal(staffTransfer.unauthorized, true);

    // 14c. ADM running "@Bot chuyển kc siêu tốc 200k" -> resolves EXACTLY to #3 KC SIÊU TỐC... & creates create_transfer task!
    const transferQueued = await processor.handleTextMessage({
      group: testtGroup,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot chuyển kc siêu tốc 200k",
      silentPendingIfOnline: false,
    });
    assert.ok(transferQueued.replyText?.includes("KC SIÊU TỐC BÊN EM ĐƯỢC TẶNG GẤU NÈ ZALO 0917-737-282"));
    assert.ok(transferQueued.replyText?.includes("#3"));

    const transferTask = bcms
      .listTasks({ status: ["pending"] })
      .find((t) => t.groupId === testtGroup.id && t.executionMode === "create_transfer")!;
    assert.ok(transferTask);
    assert.equal(transferTask.bcmsCtvId, "3");
    assert.equal(transferTask.bcmsCtvName, "KC SIÊU TỐC BÊN EM ĐƯỢC TẶNG GẤU NÈ ZALO 0917-737-282");
    assert.equal(transferTask.kcAmount, 200_000);
    assert.equal(transferTask.rateUsed, 0); // Internal transfer NEVER bills money!

    // 14c-2. ANTI-LAG IN-FLIGHT LOCK: sending duplicate "@Bot chuyển kc siêu tốc 200k" while pending -> BLOCKED!
    const dupInFlightTransfer = await processor.handleTextMessage({
      group: testtGroup,
      senderZaloId: "u-nhi",
      senderName: "Lê Diễm Nhi",
      text: "@Bot chuyển kc siêu tốc 200k",
      silentPendingIfOnline: false,
    });
    assert.ok(dupInFlightTransfer.replyText?.includes("CHẶN TRÙNG LỆNH"));
    assert.equal(
      bcms.listTasks({ status: ["pending"] }).filter((t) => t.groupId === testtGroup.id).length,
      1
    );

    // 14d. Extension completes internal transfer -> reports EXACT format & does NOT charge VND!
    const transferDone = bcms.completeTask(transferTask.id, {
      bcmsApproved: true,
      bcmsTxId: null,
      bcmsCtvNameActual: transferTask.bcmsCtvName,
      balanceBefore: 11_212_961,
      balanceAfter: 11_012_961,
    });
    assert.equal(
      transferDone.zaloReplyText,
      "Đã chuyển 200,000 kc cho CTV KC SIÊU TỐC BÊN EM ĐƯỢC TẶNG GẤU NÈ ZALO 0917-737-282"
    );
    assert.equal(transferDone.entry, null);
    assert.equal(ledger.getCurrentBalance(testtGroup.id), 0);

    // 14d-2. 20-SECOND ANTI-LAG COOLDOWN: sending identical "@Bot chuyển kc siêu tốc 200k" immediately after -> BLOCKED!
    const dupCooldownTransfer = await processor.handleTextMessage({
      group: testtGroup,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot chuyển kc siêu tốc 200k",
      silentPendingIfOnline: false,
    });
    assert.ok(dupCooldownTransfer.replyText?.includes("CHẶN CHỐNG CHUYỂN/DUYỆT ĐÚP"));

    // 14d-3. Transferring same 200k to a DIFFERENT CTV in the same group ("hồ ly chính") is NOT blocked!
    const otherCtvTransfer = await processor.handleTextMessage({
      group: testtGroup,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot chuyển hồ ly chính 200k",
      silentPendingIfOnline: false,
    });
    assert.ok(otherCtvTransfer.replyText?.includes("HỒ LY CHÍNH"));
    const otherCtvTask = bcms
      .listTasks({ status: ["pending"] })
      .find((t) => t.groupId === testtGroup.id && t.bcmsCtvId === "217")!;
    assert.ok(otherCtvTask);
    bcms.cancelTask(otherCtvTask.id, "Cleanup test");

    // 14e. Tab 1 (/fund/history) detects a manual INTERNAL TRANSFER from BCMS to HỒ LY CHÍNH -> exact zero-cost reply, balance stays 0!
    const manualInternalTransfer = bcms.ingestHistoryEvent({
      bcmsTxId: "5357775",
      bcmsCtvName: "HỒ LY CHÍNH",
      action: "add_kc",
      kcAmount: 150_000,
      isInternalTransfer: true,
    });
    assert.equal(manualInternalTransfer.status, "synced");
    assert.equal(manualInternalTransfer.entry, null);
    assert.equal(
      manualInternalTransfer.zaloReplyText,
      "Đã chuyển 150,000 kc cho CTV HỒ LY CHÍNH"
    );
    assert.equal(ledger.getCurrentBalance(testtGroup.id), 0);

    // 14e-2. Normal CTV order ("Yêu cầu", isInternalTransfer=false) for HỒ LY CHÍNH STILL bills -60,000,000 đ!
    const otherCtvHistory = bcms.ingestHistoryEvent({
      bcmsTxId: "5357776",
      bcmsCtvName: "HỒ LY CHÍNH",
      action: "add_kc",
      kcAmount: 200_000,
      isInternalTransfer: false,
    });
    assert.equal(otherCtvHistory.status, "synced");
    assert.equal(ledger.getCurrentBalance(testtGroup.id), -60_000_000);

    // 14f. Tab 1 (/fund/history) detects the real BCMS TX #5357777 for KC SIÊU TỐC -> reconciles & anti-double-reporting dedups cleanly!
    const lateHistoryEcho = bcms.ingestHistoryEvent({
      bcmsTxId: "5357777",
      bcmsCtvName: "KC SIÊU TỐC BÊN EM ĐƯỢC TẶNG GẤU NÈ ZALO 0917-737-282",
      action: "add_kc",
      kcAmount: 200_000,
      isInternalTransfer: true,
    });
    assert.equal(lateHistoryEcho.status, "duplicate");
    assert.equal(lateHistoryEcho.entry, null);
    assert.equal(ledger.getCurrentBalance(testtGroup.id), -60_000_000);
    assert.equal(bcms.getTaskById(transferTask.id)?.bcmsTxId, "5357777");

    // 14g. Internal transfer when BCMS CTV name ALREADY starts with "CTV" avoids doubling ("Ctv Test 68") AND works even when kcRate === 0!
    const zeroRateGroupRaw = ledger.upsertGroup({
      zaloGroupId: "z-zero-rate-int",
      name: "CTV Không Rate",
      isActive: true,
      kcRate: 0,
    });
    const zeroRateGroup = ledger.updateGroup(zeroRateGroupRaw.id, {
      bcmsSyncMode: "two_way_realtime",
      bcmsCtvs: [{ bcmsUserId: "9949", bcmsName: "Ctv Test 68" }],
    })!;
    const zeroRateInt = bcms.ingestHistoryEvent({
      bcmsTxId: "5357778",
      bcmsCtvName: "Ctv Test 68",
      action: "add_kc",
      kcAmount: 50_000,
      isInternalTransfer: true,
    });
    assert.equal(zeroRateInt.status, "synced");
    assert.equal(zeroRateInt.entry, null);
    assert.equal(zeroRateInt.zaloReplyText, "Đã chuyển 50,000 kc cho Ctv Test 68");
    assert.equal(ledger.getCurrentBalance(zeroRateGroup.id), 0);

    // 14h. "@Bot chuyen ctv(Hồ Ly Chính) 50k 462" (WITH explicit rate) -> transfers on BCMS AND bills 50,000 * 462 = -23,100,000 đ!
    const billedTransferCmd = await processor.handleTextMessage({
      group: testtGroup,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot chuyen ctv(Hồ Ly Chính) 50k 462",
      silentPendingIfOnline: false,
    });
    assert.ok(billedTransferCmd.replyText?.includes("HỒ LY CHÍNH"));
    assert.ok(billedTransferCmd.replyText?.includes("rate 462"));
    const billedTransferTask = bcms
      .listTasks({ status: ["pending"] })
      .find((t) => t.groupId === testtGroup.id && t.bcmsCtvId === "217" && t.kcAmount === 50_000)!;
    assert.ok(billedTransferTask);
    assert.equal(billedTransferTask.executionMode, "create_transfer");
    assert.equal(billedTransferTask.rateUsed, 462);

    const billedTransferDone = bcms.completeTask(billedTransferTask.id, {
      bcmsApproved: true,
      bcmsTxId: null,
      bcmsCtvNameActual: "HỒ LY CHÍNH",
    });
    assert.ok(billedTransferDone.entry);
    assert.equal(billedTransferDone.entry?.vndDelta, -23_100_000);
    assert.equal(
      billedTransferDone.zaloReplyText,
      "Đã chuyển 50,000 kc cho CTV HỒ LY CHÍNH\nADD KC: 50,000 | rate 462 | -23,100,000 đ\nCòn nợ: -83,100,000 đ\n✅ Đã xác nhận trên BCMS"
    );
    assert.equal(ledger.getCurrentBalance(testtGroup.id), -83_100_000);

    // Late /fund/history echo for that billed internal transfer MUST deduplicate cleanly (zero double-billing!)
    const billedTransferEcho = bcms.ingestHistoryEvent({
      bcmsTxId: "5357799",
      bcmsCtvName: "HỒ LY CHÍNH",
      action: "add_kc",
      kcAmount: 50_000,
      isInternalTransfer: true,
    });
    assert.equal(billedTransferEcho.status, "duplicate");
    assert.equal(billedTransferEcho.entry, null);
    assert.equal(ledger.getCurrentBalance(testtGroup.id), -83_100_000);

    // 14i. "@Bot chuyen ctv(Hồ Ly Chính) 30k" (WITHOUT rate) -> transfers ONLY, zero billing!
    const unbilledTransferCmd = await processor.handleTextMessage({
      group: testtGroup,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot chuyen ctv(Hồ Ly Chính) 30k",
      silentPendingIfOnline: false,
    });
    assert.ok(unbilledTransferCmd.replyText?.includes("không tính tiền"));
    const unbilledTransferTask = bcms
      .listTasks({ status: ["pending"] })
      .find((t) => t.groupId === testtGroup.id && t.bcmsCtvId === "217" && t.kcAmount === 30_000)!;
    assert.ok(unbilledTransferTask);
    assert.equal(unbilledTransferTask.rateUsed, 0);
    const unbilledDone = bcms.completeTask(unbilledTransferTask.id, {
      bcmsApproved: true,
      bcmsTxId: null,
      bcmsCtvNameActual: "HỒ LY CHÍNH",
    });
    assert.equal(unbilledDone.entry, null);
    assert.equal(unbilledDone.zaloReplyText, "Đã chuyển 30,000 kc cho CTV HỒ LY CHÍNH");
    assert.equal(ledger.getCurrentBalance(testtGroup.id), -83_100_000);

    // 14j. "ok add 465" (explicit custom rate) + Zalo quote-reply when 2 orders are pending!
    bcms.syncPendingOrders([
      { bcmsRequestId: "5358881", bcmsCtvName: "HỒ LY CHÍNH", kcAmount: 10_000 },
      { bcmsRequestId: "5358882", bcmsCtvName: "HỒ LY CHÍNH", kcAmount: 20_000 },
    ]);
    // Reply (quote) directly to #5358881 with "ok add 465" -> approves #5358881 at rate 465 (group default 300 untouched!)
    const okAddCustomRate = await processor.handleTextMessage({
      group: testtGroup,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "ok add 465",
      quotedMessage: {
        text: "🔔 CTV HỒ LY CHÍNH đã order 10,000 KC (#5358881) — anh có muốn duyệt không?",
      },
      silentPendingIfOnline: false,
    });
    assert.ok(okAddCustomRate.replyText?.includes("#5358881"));
    assert.ok(okAddCustomRate.replyText?.includes("rate riêng 465"));
    assert.equal(ledger.getGroupById(testtGroup.id)?.kcRate, 300); // group default rate stays 300!

    const customRateTask = bcms
      .listTasks({ status: ["pending"] })
      .find((t) => t.claimedBcmsTxId === "5358881")!;
    assert.ok(customRateTask);
    assert.equal(customRateTask.rateUsed, 465);
    const customRateDone = bcms.completeTask(customRateTask.id, {
      bcmsTxId: "5358881",
      bcmsApproved: true,
      bcmsCtvNameActual: "HỒ LY CHÍNH",
    });
    assert.equal(customRateDone.entry?.vndDelta, -4_650_000);
    assert.equal(
      customRateDone.zaloReplyText,
      "Đã add 10,000 kc cho CTV HỒ LY CHÍNH\nADD KC: 10,000 | rate 465 | -4,650,000 đ\nCòn nợ: -87,750,000 đ\n✅ Đã xác nhận trên BCMS"
    );
    assert.equal(ledger.getCurrentBalance(testtGroup.id), -87_750_000);

    // 15. Durable Zalo outbox guarantees 100% delivery via persistent retry queue
    const outboxId = ledger.enqueueOutboxMessage({
      zaloGroupId: "z-ctv-testttt",
      text: "ADD KC: 200,000 | rate 300 | -60,000,000 đ\nCòn nợ: -60,000,000 đ\n✅ Đã xác nhận trên BCMS",
      priority: true,
    });
    assert.equal(ledger.listPendingOutboxMessages().length, 1);
    assert.equal(ledger.markOutboxAttemptFailed(outboxId, "Temporary network blip"), 1);
    assert.equal(ledger.listPendingOutboxMessages().length, 1);
    ledger.markOutboxSent(outboxId);
    assert.equal(ledger.listPendingOutboxMessages().length, 0);

    // 16. Live BCMS KC balance snapshot & per-BCMS-CTV grouped report (e.g. CTV LÉP 478 -> Khoai2525 + Ctv Lép 68)
    const lepRaw = ledger.upsertGroup({
      zaloGroupId: "z-ctv-lep-478",
      name: "CTV LÉP 478",
      isActive: true,
      kcRate: 478,
    });
    ledger.setTargetBalance({ groupId: lepRaw.id, targetBalance: 69_778_910 });
    ledger.updateGroup(lepRaw.id, {
      bcmsSyncMode: "two_way_realtime",
      bcmsCtvs: [
        { bcmsUserId: "291", bcmsName: "Khoai2525" },
        { bcmsUserId: "2449", bcmsName: "Ctv Lép 68" },
      ],
    });

    bcms.recordExtensionHeartbeat();
    const snapPromise = bcms.requestLiveCtvBalances(3_000);
    assert.ok(bcms.getPendingBalanceSnapshotRequestId());
    bcms.updateCtvBalances([
      { bcmsUserId: "291", bcmsName: "Khoai2525", currentBalance: 200_000, creditLimit: 0, availableCredit: 0 },
      { bcmsUserId: "2449", bcmsName: "Ctv Lép 68", currentBalance: 150_000, creditLimit: 0, availableCredit: 0 },
    ]);
    const snap = await snapPromise;
    assert.equal(snap.fresh, true);
    assert.equal(snap.updatedCount, 2);

    const lepReport = bcms.buildLiveKcBalanceReport({ groupQuery: "lep 478" });
    assert.equal(lepReport.rows.length, 1);
    assert.equal(lepReport.rows[0].groupName, "CTV LÉP 478");
    assert.equal(lepReport.rows[0].totalKcBalance, 350_000);
    assert.equal(lepReport.rows[0].ctvs.length, 2);
    const fullMsg = lepReport.zaloMessages.join("\n");
    assert.ok(fullMsg.includes("CTV LÉP 478 — Tổng: 350,000 KC | Dư +69,778,910 đ"));
    assert.ok(fullMsg.includes("• Khoai2525: 200,000 KC"));
    assert.ok(fullMsg.includes("• Ctv Lép 68: 150,000 KC"));
  } finally {
    db.close();
    fs.rmSync(tempUploads, { recursive: true, force: true });
  }
});

test("Bigo Bean Withdrawal: flat & tiered rate table, portal verification, exact reply format, dedup & encrypted creds", async () => {
  const db = new AppDatabase(":memory:");
  const config = new ConfigService(db);
  const ledger = new LedgerService(db);
  const bcms = new BcmsService(db, ledger, config);
  const bigo = new BigoService(db, ledger, config);
  const parser = new GeminiBillParser(config);
  const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-bigo-test-"));

  try {
    const processor = new MessageProcessor(ledger, config, parser, tempUploads, bcms, bigo);

    ledger.upsertAdmin({ zaloUserId: "u-tung", displayName: "Nguyễn Duy Tùng", role: "owner" });
    ledger.upsertAdmin({ zaloUserId: "u-nhi", displayName: "Lê Diễm Nhi", role: "owner" });

    // 1. Parser checks for "@Bot rate đậu 25000" & multi-line tiered table
    assert.deepEqual(parseCtvCommand("@Bot rate đậu 25000"), { type: "set_bean_rate", rate: 25_000 });
    assert.deepEqual(parseCtvCommand("@Hồ Ly rate dau 25.95"), { type: "set_bean_rate", rate: 25_950 });
    assert.equal(parseCtvCommand("rate đậu 25000"), null); // requires @Bot!
    assert.equal(parseCtvCommand("@Bot rate 25000"), null); // requires "đậu"!

    const tableMsg = `🌸Em gửi bảng rút đậu ạ 🌸
Dưới 100 đô 25
 100 -> 500 đô 25.95
500 -> 1k đô 26.05
1k -> 2k đô 26.15
Trên 2k 26.25`;
    const parsedTiers = parseBeanRateTiersMessage(tableMsg);
    assert.ok(parsedTiers);
    assert.equal(parsedTiers.length, 5);
    assert.equal(resolveBeanRateForUsd(23, { groupBeanRateTiers: parsedTiers })?.rateVnd, 25_000);
    assert.equal(resolveBeanRateForUsd(99.99, { groupBeanRateTiers: parsedTiers })?.rateVnd, 25_000);
    assert.equal(resolveBeanRateForUsd(100, { groupBeanRateTiers: parsedTiers })?.rateVnd, 25_950);
    assert.equal(resolveBeanRateForUsd(500, { groupBeanRateTiers: parsedTiers })?.rateVnd, 26_050);
    assert.equal(resolveBeanRateForUsd(1_000, { groupBeanRateTiers: parsedTiers })?.rateVnd, 26_150);
    assert.equal(resolveBeanRateForUsd(2_000, { groupBeanRateTiers: parsedTiers })?.rateVnd, 26_250);
    assert.equal(resolveBeanRateForUsd(3_500, { groupBeanRateTiers: parsedTiers })?.rateVnd, 26_250);

    const g = ledger.upsertGroup({
      zaloGroupId: "z-bigo-1",
      name: "CTV Rút Đậu 1",
      isActive: true,
      kcRate: 468,
    });

    // Non-owner CTV pasting fake rate table -> strictly blocked!
    const fakeRate = await processor.handleTextMessage({
      group: g,
      senderZaloId: "u-ctv-fake",
      senderName: "CTV Lạ",
      text: tableMsg,
    });
    assert.equal(fakeRate.unauthorized, true);

    // ADM pastes exact tiered rate table -> saved for group!
    const setTiersRes = await processor.handleTextMessage({
      group: g,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: tableMsg,
    });
    assert.ok(setTiersRes.replyText?.includes("25,950"));
    const gFresh = ledger.getGroupById(g.id)!;
    assert.equal(gFresh.beanRateTiers?.length, 5);

    // 2. Customer sends Bigo withdrawal screenshot (exact BO8386 / $23 / 4830 beans example!)
    const bigoParsed23: ParsedBillAI = {
      documentType: "bigo_bean_withdraw",
      isTransferBill: false,
      transferStatus: "unknown",
      amount: null,
      currency: "USD",
      bankName: "TECHCOMBANK",
      senderName: null,
      senderAccount: null,
      receiverName: "LE THI THAO NHI",
      receiverAccount: "19033280702011",
      receiverBank: "TECHCOMBANK",
      transactionCode: null,
      transferTime: "2026-11-28 12:51:22",
      memo: null,
      bigoId: "BO8386",
      beansAmount: 4830,
      usdAmount: 23,
      bigoResellerName: "HỒ LY",
      bigoOrderStatus: "under_review",
      confidence: 0.98,
      reasoning: "Đơn rút đậu Bigo ID BO8386 $23.00.",
    };

    const imgRes = await processor.handleImageMessage({
      group: gFresh,
      senderZaloId: "u-ctv-bo",
      senderName: "BO",
      imageBuffer: Buffer.from("img-bigo-bo8386-23"),
      preParsed: bigoParsed23,
    });
    assert.ok(imgRes.bigoOrder);
    assert.equal(imgRes.bigoOrder.status, "verifying");
    // NOT credited yet before web bigo.tv verification!
    assert.equal(ledger.getCurrentBalance(gFresh.id), 0);

    // 2a. Extension verifies BO8386 on #/withdrawOrderList -> credits +575,000 đ & exact requested format!
    const verified = bigo.submitVerificationResult(imgRes.bigoOrder.id, {
      verified: true,
      bigoId: "BO8386",
      beansAmount: 4830,
      usdAmount: 23,
      orderTime: "2026-11-28 12:51:22",
      portalStatus: "Đơn hàng đã hoàn tất",
      portalNickname: "BO 🐮💠",
    });
    assert.equal(
      verified.zaloReplyText,
      "Rút đậu: BO8386\n$23 x rate 25,000 = +575,000 đ\nDư: 575,000 đ"
    );
    assert.equal(ledger.getCurrentBalance(gFresh.id), 575_000);

    // 2b. Re-sending same withdrawal with a DIFFERENT screenshot crop (different imageHash) -> BLOCKED by portalOrderKey!
    const dupRes = await processor.handleImageMessage({
      group: gFresh,
      senderZaloId: "u-ctv-bo",
      senderName: "BO",
      imageBuffer: Buffer.from("img-bigo-bo8386-23-recropped"),
      preParsed: bigoParsed23,
    });
    assert.equal(
      dupRes.replyText,
      `⚠️ Đơn rút đậu này đã được tính tiền trước đó (#${imgRes.bigoOrder.shortCode}).`
    );
    assert.equal(ledger.getCurrentBalance(gFresh.id), 575_000);

    // 3. $100 withdrawal uses 25,950 rate tier -> +2,595,000 đ (balance = 3,170,000 đ)!
    const img100 = await processor.handleImageMessage({
      group: gFresh,
      senderZaloId: "u-ctv-bo",
      senderName: "BO",
      imageBuffer: Buffer.from("img-bigo-100"),
      preParsed: {
        ...bigoParsed23,
        bigoId: "BO8386",
        beansAmount: 21_000,
        usdAmount: 100,
        transferTime: "2026-11-29 18:00:00",
      },
    });
    const verified100 = bigo.submitVerificationResult(img100.bigoOrder!.id, {
      verified: true,
      bigoId: "BO8386",
      beansAmount: 21_000,
      usdAmount: 100,
      orderTime: "2026-11-29 18:00:00",
      portalStatus: "Chưa thanh toán",
    });
    assert.equal(
      verified100.zaloReplyText,
      "Rút đậu: BO8386\n$100 x rate 25,950 = +2,595,000 đ\nDư: 3,170,000 đ"
    );
    assert.equal(ledger.getCurrentBalance(gFresh.id), 3_170_000);

    // 4. Cancelled order on Bigo portal ("Đã hủy") -> NEVER credited!
    const imgCancelled = await processor.handleImageMessage({
      group: gFresh,
      senderZaloId: "u-ctv-bo",
      senderName: "BO",
      imageBuffer: Buffer.from("img-bigo-cancelled"),
      preParsed: {
        ...bigoParsed23,
        bigoId: "FAKE99",
        beansAmount: 10_500,
        usdAmount: 50,
        transferTime: "2026-11-29 18:05:00",
      },
    });
    const cancelledRes = bigo.submitVerificationResult(imgCancelled.bigoOrder!.id, {
      verified: true,
      bigoId: "FAKE99",
      usdAmount: 50,
      portalStatus: "Đã hủy",
    });
    assert.equal(cancelledRes.order.status, "pending");
    assert.equal(cancelledRes.entry, null);
    assert.ok(cancelledRes.zaloReplyText?.includes("Đơn không được ghi nhận ở hệ thống"));
    assert.equal(ledger.getCurrentBalance(gFresh.id), 3_170_000);

    // 4b. Fake/missing receipt not found on bigo.tv -> reports "Đơn không được ghi nhận ở hệ thống", 0 VND credited!
    const imgFake = await processor.handleImageMessage({
      group: gFresh,
      senderZaloId: "u-ctv-bo",
      senderName: "BO",
      imageBuffer: Buffer.from("img-bigo-fake-photoshop"),
      preParsed: {
        ...bigoParsed23,
        bigoId: "SCAM888",
        beansAmount: 42_000,
        usdAmount: 200,
        transferTime: "2026-11-29 18:10:00",
      },
    });
    const fakeRes = bigo.submitVerificationResult(imgFake.bigoOrder!.id, {
      verified: false,
      reason: "Không tìm thấy đơn trên web bigo.tv",
    });
    assert.equal(fakeRes.order.status, "pending");
    assert.equal(fakeRes.entry, null);
    assert.equal(
      fakeRes.zaloReplyText,
      `Đơn không được ghi nhận ở hệ thống (#${imgFake.bigoOrder!.shortCode}).`
    );
    assert.equal(ledger.getCurrentBalance(gFresh.id), 3_170_000);

    // 5. Flat rate override "@Bot rate đậu 25000" replaces tiers cleanly!
    await processor.handleTextMessage({
      group: gFresh,
      senderZaloId: "u-nhi",
      senderName: "Lê Diễm Nhi",
      text: "@Bot rate đậu 25000",
    });
    const gFlat = ledger.getGroupById(gFresh.id)!;
    assert.equal(gFlat.beanRate, 25_000);
    assert.equal(gFlat.beanRateTiers, null);
    assert.equal(
      resolveBeanRateForUsd(500, {
        groupBeanRate: gFlat.beanRate,
        groupBeanRateTiers: gFlat.beanRateTiers,
      })?.rateVnd,
      25_000
    );

    // 6. Encrypted Bigo credentials round-trip (NEVER stored plaintext in DB!)
    config.setBigoCredentials("0911222333", "SecretPass!123");
    const rawEnc = db.getSetting("bigo_login_password_enc")!;
    assert.ok(rawEnc.startsWith("v1:"));
    assert.ok(!rawEnc.includes("SecretPass!123"));
    assert.deepEqual(config.getBigoCredentials(), { phone: "0911222333", password: "SecretPass!123" });
    assert.equal(config.getPublicSettings().hasBigoCredentials, true);
    assert.equal(config.getPublicSettings().bigoPhoneMasked, "091****333");

    // 7. Unified "🫘" Bean Rate Sync & Anti-Spam Staggered Broadcast Queue!
    const beanG1 = ledger.upsertGroup({
      zaloGroupId: "z-bean-1",
      name: "🫘Bling rút đậu_Hồ Ly",
      isActive: true,
    });
    // Simulate stale drift on beanG1 before broadcast
    ledger.updateGroup(beanG1.id, { beanRate: 20_000, beanRateTiers: null });

    const beanG2 = ledger.upsertGroup({
      zaloGroupId: "z-bean-2",
      name: "🫘LUCIE RÚT ĐẬU_DIỄM NHI",
      isActive: false, // Even inactive "🫘" groups MUST receive unified rate & broadcast!
    });

    // Guardrail: typing "@Bot rate đậu 20000" inside a "🫘" group MUST be refused to prevent per-group drift!
    const driftBlocked = await processor.handleTextMessage({
      group: beanG1,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot rate đậu 20000",
    });
    assert.ok(driftBlocked.replyText?.includes("dùng chung 1 bảng rate"));

    // Security: Non-owner CANNOT trigger unified broadcast!
    assert.throws(() => {
      bigo.startBeanRateBroadcast({
        rawMessage: tableMsg,
        tiers: parsedTiers,
        requestedByZaloId: "u-ctv-fake",
        requestedByName: "CTV Lạ",
      });
    }, /Chỉ ADM Chủ chốt/);

    // Owner triggers broadcast via DM -> atomically unifies ALL "🫘" groups & queues exact message per group!
    const started = bigo.startBeanRateBroadcast({
      rawMessage: tableMsg,
      tiers: parsedTiers,
      requestedByZaloId: "u-nhi",
      requestedByName: "Lê Diễm Nhi",
      notifyThreadId: "u-nhi",
    });
    assert.equal(started.updatedGroupsCount, 2);
    assert.equal(started.job.totalGroups, 2);
    assert.equal(started.job.pendingCount, 2);
    assert.equal(started.job.status, "running");

    // Both "🫘" groups now share IDENTICAL rate table (stale beanRate=20000 cleared!), while non-"🫘" group gFlat kept its 25000!
    const beanG1After = ledger.getGroupById(beanG1.id)!;
    const beanG2After = ledger.getGroupById(beanG2.id)!;
    assert.equal(beanG1After.beanRate, 0);
    assert.equal(beanG2After.beanRate, 0);
    assert.equal(bigo.resolveEffectiveBeanRate(beanG1After, 100)?.rateVnd, 25_950);
    assert.equal(bigo.resolveEffectiveBeanRate(beanG2After, 100)?.rateVnd, 25_950);
    assert.equal(bigo.resolveEffectiveBeanRate(ledger.getGroupById(gFlat.id)!, 500)?.rateVnd, 25_000);

    // Verify exact message format for item 1 & item 2 + completion!
    const step1 = bigo.getNextPendingBroadcastItem()!;
    assert.equal(step1.item.groupName, "🫘Bling rút đậu_Hồ Ly");
    assert.equal(step1.item.messageText, `Đã cập nhập rate cho "🫘Bling rút đậu_Hồ Ly"\n${tableMsg}`);
    const sent1 = bigo.markBroadcastItemSent(step1.item.id);
    assert.equal(sent1.jobCompleted, false);
    assert.equal(sent1.job?.sentCount, 1);

    const step2 = bigo.getNextPendingBroadcastItem()!;
    assert.equal(step2.item.groupName, "🫘LUCIE RÚT ĐẬU_DIỄM NHI");
    assert.equal(
      step2.item.messageText,
      `Đã cập nhập rate cho "🫘LUCIE RÚT ĐẬU_DIỄM NHI"\n${tableMsg}`
    );
    // Transient failure on attempt 1 -> stays pending for retry; then succeeds!
    const failOnce = bigo.markBroadcastItemFailed(step2.item.id, "Temporary Zalo timeout");
    assert.equal(failOnce.permanentFail, false);
    assert.equal(failOnce.jobCompleted, false);
    const retryStep2 = bigo.getNextPendingBroadcastItem()!;
    assert.equal(retryStep2.item.id, step2.item.id);
    const sent2 = bigo.markBroadcastItemSent(retryStep2.item.id);
    assert.equal(sent2.jobCompleted, true);
    assert.equal(sent2.job?.status, "completed");
    assert.equal(sent2.job?.sentCount, 2);
    assert.equal(sent2.job?.failedCount, 0);

    // 8. Default auto-enable rule: groups starting with "CTV" or "🫘" default to active=true!
    assert.equal(shouldAutoEnableGroup("CTV Huyền My 💎"), true);
    assert.equal(shouldAutoEnableGroup("Ctv Già làng 466"), true);
    assert.equal(shouldAutoEnableGroup("CTV - PHẠM HÀ"), true);
    assert.equal(shouldAutoEnableGroup("🫘Bling rút đậu_Hồ Ly"), true);
    assert.equal(shouldAutoEnableGroup("Nhóm gia đình"), false);
    assert.equal(shouldAutoEnableGroup("Shop ABC"), false);

    const autoCtv = ledger.upsertGroup({ zaloGroupId: "z-auto-ctv", name: "CTV Mới Tạo" });
    const autoBean = ledger.upsertGroup({ zaloGroupId: "z-auto-bean", name: "🫘Khách Mới" });
    const autoOther = ledger.upsertGroup({ zaloGroupId: "z-auto-other", name: "Nhóm Nội Bộ Khác" });
    assert.equal(autoCtv.isActive, true);
    assert.equal(autoBean.isActive, true);
    assert.equal(autoOther.isActive, false);
  } finally {
    db.close();
    fs.rmSync(tempUploads, { recursive: true, force: true });
  }
});

test("VietQR customer STK auto-capture in 🫘 groups, EMVCo payload/PNG, and payout QR attachment", async () => {
  // 1. Parser positive cases
  const p1 = parseCustomerBankAccountMessage("0917737282 MB bank");
  assert.deepEqual(p1, {
    bankCode: "MB",
    bankBin: "970422",
    bankName: "MB Bank",
    accountNumber: "0917737282",
    accountName: null,
  });

  const p2 = parseCustomerBankAccountMessage("MB 0917 737 282 Nguyen Van A");
  assert.equal(p2?.bankCode, "MB");
  assert.equal(p2?.accountNumber, "0917737282");
  assert.equal(p2?.accountName, "NGUYEN VAN A");

  const p3 = parseCustomerBankAccountMessage("STK: 19036868686868\nTechcombank\nTrần Thị B");
  assert.equal(p3?.bankCode, "TCB");
  assert.equal(p3?.bankBin, "970407");
  assert.equal(p3?.accountNumber, "19036868686868");
  assert.equal(p3?.accountName, "TRAN THI B");

  const p4 = parseCustomerBankAccountMessage("1029384756 vcb");
  assert.equal(p4?.bankCode, "VCB");
  assert.equal(p4?.accountNumber, "1029384756");

  // 2. Parser negative / anti-false-positive cases
  assert.equal(parseCustomerBankAccountMessage("0917737282"), null);
  assert.equal(parseCustomerBankAccountMessage("MB bank"), null);
  assert.equal(parseCustomerBankAccountMessage("@Bot rate đậu 25000"), null);
  assert.equal(parseCustomerBankAccountMessage("ck 5000000 mb bank"), null);
  assert.equal(parseCustomerBankAccountMessage("em gui 5000000 đ mb bank"), null);

  // 3. EMVCo / NAPAS 247 VietQR payload (empty default note omits Tag 62!)
  const payloadNoNote = buildVietQrPayload({
    bankBin: "970422",
    accountNumber: "0917737282",
    amountVnd: 575_000,
    addInfo: "",
  });
  assert.ok(payloadNoNote.startsWith("000201010212"));
  assert.ok(payloadNoNote.includes("A000000727"));
  assert.ok(payloadNoNote.includes("970422"));
  assert.ok(payloadNoNote.includes("0917737282"));
  assert.ok(payloadNoNote.includes("530370454065750005802VN6304"));
  assert.equal(payloadNoNote.includes("620"), false);

  const payloadWithNote = buildVietQrPayload({
    bankBin: "970422",
    accountNumber: "0917737282",
    amountVnd: 575_000,
    addInfo: "Thanh toan",
  });
  assert.ok(payloadWithNote.includes("62140810Thanh toan6304"));

  const quickUrlDefault = buildVietQrQuickLinkUrl({
    bankCodeOrBin: "MB",
    accountNumber: "0917737282",
    amountVnd: 575_000,
    addInfo: "",
  });
  assert.equal(quickUrlDefault, "https://img.vietqr.io/image/MB-0917737282-compact2.png?amount=575000");

  // 4. End-to-end DB + MessageProcessor + offline PNG generation in a "🫘" group
  const db = new AppDatabase(":memory:");
  const config = new ConfigService(db);
  const ledger = new LedgerService(db);
  const bcms = new BcmsService(db, ledger, config);
  const bigo = new BigoService(db, ledger, config);
  const parser = new GeminiBillParser(config);
  const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-vietqr-test-"));

  try {
    const processor = new MessageProcessor(ledger, config, parser, tempUploads, bcms, bigo);

    ledger.upsertAdmin({ zaloUserId: "u-tung", displayName: "Nguyễn Duy Tùng", role: "owner" });
    ledger.createOwnerBank({
      bankName: "Vietcombank",
      accountName: "NGUYEN DUY TUNG",
      accountNumber: "999988887777",
    });

    const beanGroup = ledger.upsertGroup({
      zaloGroupId: "888800001111",
      name: "🫘Ngân_rút đậu_Diễm Nhi",
      isActive: true,
    });
    const ctvGroup = ledger.upsertGroup({
      zaloGroupId: "888800002222",
      name: "CTV Huyền My 💎",
      isActive: true,
    });

    // Customer sends STK in "🫘" group -> saved & confirmed!
    const saveRes = await processor.handleTextMessage({
      group: beanGroup,
      senderZaloId: "u-customer-ngan",
      senderName: "Ngân",
      text: "0917737282 MB bank",
    });
    assert.equal(saveRes.replyText, "✅ Đã lưu STK nhận tiền: MB Bank — 0917737282");
    const updatedBean = ledger.getGroupById(beanGroup.id)!;
    assert.equal(updatedBean.payoutBankCode, "MB");
    assert.equal(updatedBean.payoutBankName, "MB Bank");
    assert.equal(updatedBean.payoutAccountNumber, "0917737282");

    // Sending Owner's own receiving bank account in "🫘" group MUST NOT overwrite customer's STK!
    const ownerAccRes = await processor.handleTextMessage({
      group: updatedBean,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "999988887777 VCB",
    });
    assert.equal(ownerAccRes.ignored, true);
    assert.equal(ledger.getGroupById(beanGroup.id)!.payoutAccountNumber, "0917737282");

    // Non-"🫘" CTV group does NOT auto-capture customer STK
    const ctvIgnore = await processor.handleTextMessage({
      group: ctvGroup,
      senderZaloId: "u-ctv",
      senderName: "Huyền My",
      text: "0917737282 MB bank",
    });
    assert.equal(ctvIgnore.ignored, true);
    assert.equal(ledger.getGroupById(ctvGroup.id)!.payoutAccountNumber, null);

    // Offline PNG fallback produces a valid PNG file on disk
    const qrFile = await generateVietQrPngFile({
      uploadsDir: tempUploads,
      bankCodeOrBin: "MB",
      bankName: "MB Bank",
      accountNumber: "0917737282",
      amountVnd: 575_000,
      addInfo: config.getVietQrDefaultNote(),
      skipRemote: true,
    });
    assert.equal(qrFile.source, "offline_emvco");
    assert.equal(fs.existsSync(qrFile.filePath), true);
    const pngBytes = fs.readFileSync(qrFile.filePath);
    assert.equal(pngBytes[0], 0x89);
    assert.equal(pngBytes[1], 0x50);
    assert.equal(pngBytes[2], 0x4e);
    assert.equal(pngBytes[3], 0x47);

    // Owner sets "@Bot Dư 500000" AND "@Bot nợ 300000" in "🫘" group -> BOTH generate VietQR to customer's STK!
    const setCreditRes = await processor.handleTextMessage({
      group: ledger.getGroupById(beanGroup.id)!,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot Dư 500000",
    });
    assert.equal(setCreditRes.replyText, "Đã set số dư thành: 500.000 VNĐ");
    assert.ok(setCreditRes.attachmentPath && fs.existsSync(setCreditRes.attachmentPath));

    const setDebtRes = await processor.handleTextMessage({
      group: ledger.getGroupById(beanGroup.id)!,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot nợ 300000",
    });
    assert.equal(setDebtRes.replyText, "Đã set nợ 300.000");
    assert.ok(setDebtRes.attachmentPath && fs.existsSync(setDebtRes.attachmentPath));

    // Setting balance to 0 -> NO QR attached!
    const setZeroRes = await processor.handleTextMessage({
      group: ledger.getGroupById(beanGroup.id)!,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot Dư 0",
    });
    assert.equal(setZeroRes.replyText, "Đã set số dư thành: 0 VNĐ");
    assert.equal(setZeroRes.attachmentPath, null);

    // Bean withdrawal QR uses TOTAL positive balance (prior 100,000 + $27*25,000 = 775,000), NOT single order!
    ledger.setTargetBalance({ groupId: beanGroup.id, targetBalance: 100_000 });
    const pendingBean = bigo.createOrderFromBill({
      group: ledger.getGroupById(beanGroup.id)!,
      senderZaloId: "u-customer-ngan",
      senderName: "Ngân",
      parsedAI: {
        documentType: "bigo_bean_withdraw",
        isTransferBill: false,
        transferStatus: "success",
        amount: null,
        currency: "USD",
        bankName: "MB BANK",
        senderName: null,
        senderAccount: null,
        receiverName: "HO THANH BINH",
        receiverAccount: "0943255559",
        receiverBank: "MB BANK",
        transactionCode: null,
        transferTime: "2026-11-26 23:21:17",
        memo: null,
        bigoId: "Honey9x",
        beansAmount: 5670,
        usdAmount: 27,
        bigoResellerName: "HỒ LY",
        bigoOrderStatus: "under_review",
        confidence: 0.98,
        reasoning: "Bigo withdraw receipt",
      },
      imagePath: null,
      imageHash: "hash-honey9x-total-qr-test",
    });
    const approveBean = await processor.handleTextMessage({
      group: ledger.getGroupById(beanGroup.id)!,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: `duyet ${pendingBean.shortCode}`,
    });
    assert.ok(approveBean.replyText?.includes("Dư: 775,000 đ"));
    assert.ok(approveBean.attachmentPath && fs.existsSync(approveBean.attachmentPath));
    const lastQrLog = ledger
      .listLogs(5, beanGroup.id)
      .find((l) => l.event === "vietqr.generated");
    assert.ok(lastQrLog?.message.includes("775,000 đ"));
  } finally {
    db.close();
    fs.rmSync(tempUploads, { recursive: true, force: true });
  }
});

test("global debt + live BCMS KC report orders debt-to-credit and embeds multi-CTV KC balances", () => {
  assert.deepEqual(parseGlobalDebtReportCommand("báo cáo nợ"), { includeZero: false });
  assert.deepEqual(parseGlobalDebtReportCommand("Bao Cao No"), { includeZero: false });
  assert.deepEqual(parseGlobalDebtReportCommand("báo cáo nợ tất cả"), { includeZero: true });
  assert.deepEqual(
    parseGlobalDebtReportCommand("@Bot báo cáo nợ", [{ pos: 0, len: 4, uid: "bot" }]),
    { includeZero: false }
  );
  assert.equal(parseGlobalDebtReportCommand("hôm nay báo cáo nợ cho anh"), null);

  const db = new AppDatabase(":memory:");
  const config = new ConfigService(db);
  const ledger = new LedgerService(db);
  const bcms = new BcmsService(db, ledger, config);

  try {
    // Synthetic demo group MUST be excluded automatically!
    const demoGroup = ledger.upsertGroup({
      zaloGroupId: "demo-ctv-001",
      name: "CTV Minh Anh (Demo)",
      isActive: true,
    });
    ledger.setTargetBalance({ groupId: demoGroup.id, targetBalance: -999_000_000 });

    const gHuyenMy = ledger.upsertGroup({
      zaloGroupId: "100001",
      name: "CTV Huyền My 💎",
      isActive: true,
    });
    ledger.setTargetBalance({ groupId: gHuyenMy.id, targetBalance: -144_151_330 });

    const gDoan = ledger.upsertGroup({
      zaloGroupId: "100002",
      name: "CTV Đoàn 480",
      isActive: true,
    });
    ledger.setTargetBalance({ groupId: gDoan.id, targetBalance: -54_613_906 });

    const gLep = ledger.upsertGroup({
      zaloGroupId: "100003",
      name: "CTV LÉP 478",
      isActive: true,
    });
    ledger.setTargetBalance({ groupId: gLep.id, targetBalance: 69_778_910 });

    const gZero = ledger.upsertGroup({
      zaloGroupId: "100004",
      name: "CTV Trống 0đ",
      isActive: true,
    });
    assert.equal(ledger.getCurrentBalance(gZero.id), 0);

    const gBeanDebt = ledger.upsertGroup({
      zaloGroupId: "200001",
      name: "🫘uyenhi63",
      isActive: true,
    });
    ledger.setTargetBalance({ groupId: gBeanDebt.id, targetBalance: -25 });

    const gBeanCredit = ledger.upsertGroup({
      zaloGroupId: "200002",
      name: "🫘Dun_Rút đậu_Diễm Nhi",
      isActive: true,
    });
    ledger.setTargetBalance({ groupId: gBeanCredit.id, targetBalance: 14_449_900 });

    // Link BCMS CTVs & seed live KC balances
    bcms.updateCtvBalances([
      { bcmsUserId: "291", bcmsName: "Khoai2525", currentBalance: 150_000 },
      { bcmsUserId: "244", bcmsName: "Ctv Lép 68", currentBalance: 85_000 },
      { bcmsUserId: "501", bcmsName: "Huyền My BCMS", currentBalance: 120_000 },
    ]);
    ledger.updateGroup(gLep.id, {
      bcmsCtvs: [
        { bcmsUserId: "291", bcmsName: "Khoai2525" },
        { bcmsUserId: "244", bcmsName: "Ctv Lép 68" },
      ],
    });
    ledger.updateGroup(gHuyenMy.id, {
      bcmsCtvs: [{ bcmsUserId: "501", bcmsName: "Huyền My BCMS" }],
    });

    const rep = bcms.buildGlobalDebtAndKcReport({ includeZero: false, bcmsFresh: true });
    // Demo group excluded; zero-balance unlinked group hidden!
    assert.deepEqual(
      rep.ctvRows.map((r) => r.groupName),
      ["CTV Huyền My 💎", "CTV Đoàn 480", "CTV LÉP 478"]
    );
    assert.deepEqual(
      rep.beanRows.map((r) => r.groupName),
      ["🫘uyenhi63", "🫘Dun_Rút đậu_Diễm Nhi"]
    );
    assert.equal(rep.hiddenZeroCtvCount, 1);
    assert.equal(rep.totalDebtVnd, -144_151_330 - 54_613_906 - 25);
    assert.equal(rep.totalCreditVnd, 69_778_910 + 14_449_900);
    assert.equal(rep.grandTotalKc, 355_000);
    assert.equal(rep.linkedBcmsGroupsCount, 2);

    const fullMsg = rep.zaloMessages.join("\n");
    assert.ok(fullMsg.includes("• CTV Huyền My 💎 — Nợ -144,151,330 đ\n  ↳ 💎 Huyền My BCMS: 120,000 KC"));
    assert.ok(fullMsg.includes("• CTV LÉP 478 — Dư 69,778,910 đ\n  ↳ 💎 Khoai2525: 150,000 KC\n  ↳ 💎 Ctv Lép 68: 85,000 KC\n  ↳ Tổng KC nhóm: 235,000 KC"));
    assert.ok(!fullMsg.includes("CTV Minh Anh (Demo)"));
    assert.ok(!fullMsg.includes("CTV Trống 0đ"));

    // includeZero: true includes zero-balance groups too!
    const repAll = bcms.buildGlobalDebtAndKcReport({ includeZero: true, bcmsFresh: true });
    assert.equal(repAll.ctvRows.length, 4);
    assert.ok(repAll.ctvRows.some((r) => r.groupName === "CTV Trống 0đ"));
  } finally {
    db.close();
  }
});

test("reconcileGroupsForLiveAccount merges x2 duplicate groups on Bot account switch without losing balances/BCMS/STK", () => {
  const db = new AppDatabase(":memory:");
  const config = new ConfigService(db);
  const ledger = new LedgerService(db);
  const bcms = new BcmsService(db, ledger, config);

  try {
    // Old personal Zalo account groups
    const oldTest = ledger.upsertGroup({
      zaloGroupId: "111111",
      name: "CTV TESTTTT",
      isActive: true,
      kcRate: 100,
    });
    ledger.setTargetBalance({ groupId: oldTest.id, targetBalance: -77_611_896 });
    bcms.upsertCtvList([
      { bcmsUserId: "217", bcmsName: "HỒ LY CHÍNH" },
      { bcmsUserId: "3", bcmsName: "KC SIÊU TỐC" },
    ]);
    ledger.updateGroup(oldTest.id, {
      bcmsCtvs: [
        { bcmsUserId: "217", bcmsName: "HỒ LY CHÍNH" },
        { bcmsUserId: "3", bcmsName: "KC SIÊU TỐC" },
      ],
      bcmsSyncMode: "two_way_realtime",
    });

    const oldHuyenMy = ledger.upsertGroup({
      zaloGroupId: "222222",
      name: "CTV Huyền My 💎",
      isActive: true,
      kcRate: 468,
    });
    ledger.setTargetBalance({ groupId: oldHuyenMy.id, targetBalance: -144_151_330 });

    const oldBean = ledger.upsertGroup({
      zaloGroupId: "333333",
      name: "🫘Ngân_rút đậu_Diễm Nhi",
      isActive: true,
    });
    ledger.setTargetBalance({ groupId: oldBean.id, targetBalance: 100 });
    ledger.updateGroup(oldBean.id, {
      payoutBankCode: "MB",
      payoutAccountNumber: "0917737282",
    });

    const oldNotJoinedYet = ledger.upsertGroup({
      zaloGroupId: "444444",
      name: "CTV Chưa Mời Bot",
      isActive: true,
      kcRate: 472,
    });
    ledger.setTargetBalance({ groupId: oldNotJoinedYet.id, targetBalance: -5_000_000 });

    ledger.upsertGroup({
      zaloGroupId: "555555",
      name: "Nhóm Cá Nhân Cũ 0đ",
      isActive: false,
    });

    const demo = ledger.upsertGroup({
      zaloGroupId: "demo-ctv-001",
      name: "CTV Minh Anh (Rate 468)",
      isActive: true,
    });
    ledger.setTargetBalance({ groupId: demo.id, targetBalance: -190_613_030 });

    // New Bot account ("Hồ Ly") syncs its own scoped zaloGroupIds for the 3 joined groups
    const newTest = ledger.upsertGroup({
      zaloGroupId: "911111",
      name: "CTV TESTTTT",
      isActive: true,
      kcRate: 500, // already set newer rate on VPS
    });
    const newHuyenMy = ledger.upsertGroup({
      zaloGroupId: "922222",
      name: "CTV Huyền My 💎",
      isActive: true,
    });
    const newBean = ledger.upsertGroup({
      zaloGroupId: "933333",
      name: "🫘Ngân_rút đậu_Diễm Nhi",
      isActive: true,
    });

    const rec = ledger.reconcileGroupsForLiveAccount(new Set(["911111", "922222", "933333"]));
    assert.equal(rec.liveCount, 3);
    assert.equal(rec.mergedCount, 3);
    assert.equal(rec.deletedEmptyOrphansCount, 1);
    assert.equal(rec.deletedDemoCount, 1);
    assert.equal(rec.preservedOrphansWithData.length, 1);
    assert.equal(rec.preservedOrphansWithData[0].name, "CTV Chưa Mời Bot");
    assert.equal(rec.preservedOrphansWithData[0].currentBalance, -5_000_000);

    // Verify zero duplicates & 100% preserved balances, rates, BCMS links, and STK!
    const testAfter = ledger.getGroupById(newTest.id)!;
    assert.equal(ledger.getCurrentBalance(testAfter.id), -77_611_896);
    assert.equal(testAfter.kcRate, 500);
    assert.equal(testAfter.bcmsCtvs.length, 2);
    assert.equal(testAfter.bcmsSyncMode, "two_way_realtime");

    const hmAfter = ledger.getGroupById(newHuyenMy.id)!;
    assert.equal(ledger.getCurrentBalance(hmAfter.id), -144_151_330);
    assert.equal(hmAfter.kcRate, 468);

    const beanAfter = ledger.getGroupById(newBean.id)!;
    assert.equal(ledger.getCurrentBalance(beanAfter.id), 100);
    assert.equal(beanAfter.payoutBankCode, "MB");
    assert.equal(beanAfter.payoutAccountNumber, "0917737282");

    // Preserved non-zero orphan deactivated safely until Bot joins it
    const preserved = ledger.getGroupById(oldNotJoinedYet.id)!;
    assert.equal(preserved.isActive, false);
    assert.equal(ledger.getCurrentBalance(preserved.id), -5_000_000);

    // Later: Bot joins "CTV Chưa Mời Bot" -> reconciles cleanly!
    const newJoined = ledger.upsertGroup({
      zaloGroupId: "944444",
      name: "CTV Chưa Mời Bot",
      isActive: true,
    });
    const rec2 = ledger.reconcileGroupsForLiveAccount(
      new Set(["911111", "922222", "933333", "944444"])
    );
    assert.equal(rec2.mergedCount, 1);
    assert.equal(rec2.preservedOrphansWithData.length, 0);
    assert.equal(ledger.getCurrentBalance(newJoined.id), -5_000_000);
    assert.equal(ledger.getGroupById(newJoined.id)!.kcRate, 472);
    assert.equal(ledger.listGroups().length, 4);
  } finally {
    db.close();
  }
});

test("@Bot Rate thụ & strictly 2-line Đập thụ calculation (credits customer payment to ADM)", async () => {
  // 1. Parser checks
  assert.deepEqual(parseCtvCommand("@bot Rate thụ 320"), { type: "set_thu_rate", rate: 320 });
  assert.deepEqual(parseCtvCommand("@Hồ Ly rate thu 320.5"), { type: "set_thu_rate", rate: 320.5 });
  assert.deepEqual(parseCtvCommand("@Bot rate thụ 0"), { type: "set_thu_rate", rate: 0 });
  assert.equal(parseCtvCommand("rate thụ 320"), null); // without @Bot -> rejected

  assert.deepEqual(parseDapThuMessage("Abc\n10k"), { label: "Abc", thuAmount: 10_000 });
  assert.deepEqual(parseDapThuMessage("ID: 755695921\n80k"), {
    label: "ID: 755695921",
    thuAmount: 80_000,
  });
  assert.deepEqual(parseDapThuMessage("Nick 123\n2.5k thụ"), { label: "Nick 123", thuAmount: 2_500 });
  assert.deepEqual(parseDapThuMessage("Nick 123\n12k5"), { label: "Nick 123", thuAmount: 12_500 });
  // STRICT 100% rule: MUST have "k" suffix -> bare numbers like "80000" or "10,000" MUST be rejected!
  assert.equal(parseDapThuMessage("ID: 755695921\n80000"), null);
  assert.equal(parseDapThuMessage("abc\r\n10,000"), null);
  assert.equal(parseDapThuMessage("abc\n1m"), null);
  // Strictly requires newline (single-line rejected) & rejects phone/STK/KC/3-line messages
  assert.equal(parseDapThuMessage("Abc 10k"), null);
  assert.equal(parseDapThuMessage("MB bank\n0917737282"), null);
  assert.equal(parseDapThuMessage("Abc\n10k kc"), null);
  assert.equal(parseDapThuMessage("Abc\n10k\nextra"), null);

  // 2. End-to-end MessageProcessor check matching anh's exact numbers!
  const db = new AppDatabase(":memory:");
  const config = new ConfigService(db);
  const ledger = new LedgerService(db);
  const parser = new GeminiBillParser(config);
  const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-thu-test-"));

  try {
    const processor = new MessageProcessor(ledger, config, parser, tempUploads);
    ledger.upsertAdmin({ zaloUserId: "u-tung", displayName: "Nguyễn Duy Tùng", role: "owner" });

    const g = ledger.upsertGroup({
      zaloGroupId: "777001",
      name: "CTV THỤ CRT",
      isActive: true,
    });
    ledger.setTargetBalance({ groupId: g.id, targetBalance: 48_286_818 });

    // Before setting Rate thụ -> 2-line "Abc\n10k" is strictly ignored!
    const beforeSet = await processor.handleTextMessage({
      group: ledger.getGroupById(g.id)!,
      senderZaloId: "u-customer",
      senderName: "Khách Thụ",
      text: "Abc\n10k",
    });
    assert.equal(beforeSet.ignored, true);

    // Non-owner CANNOT set Rate thụ
    const denied = await processor.handleTextMessage({
      group: ledger.getGroupById(g.id)!,
      senderZaloId: "u-customer",
      senderName: "Khách Thụ",
      text: "@bot Rate thụ 320",
    });
    assert.equal(denied.unauthorized, true);
    assert.equal(ledger.getGroupById(g.id)!.thuRate, 0);

    // Owner sets "@bot Rate thụ 320" -> exact reply "Đã set Rate thụ 320"
    const setRes = await processor.handleTextMessage({
      group: ledger.getGroupById(g.id)!,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@bot Rate thụ 320",
    });
    assert.equal(setRes.replyText, "Đã set Rate thụ 320");
    assert.equal(ledger.getGroupById(g.id)!.thuRate, 320);

    // Customer sends 2-line "Abc\n10k" -> credits +3,200,000 đ -> Dư: 51,486,818 đ!
    const thuRes = await processor.handleTextMessage({
      group: ledger.getGroupById(g.id)!,
      senderZaloId: "u-customer",
      senderName: "Khách Thụ",
      text: "Abc\n10k",
    });
    assert.equal(
      thuRes.replyText,
      "Đập thụ:\nAbc 10,000\n10,000 * 320 = 3,200,000 đ\nDư: 51,486,818 đ"
    );
    assert.equal(ledger.getCurrentBalance(g.id), 51_486_818);

    // Single-line "Abc 10k" STILL ignored even when thuRate = 320!
    const singleLine = await processor.handleTextMessage({
      group: ledger.getGroupById(g.id)!,
      senderZaloId: "u-customer",
      senderName: "Khách Thụ",
      text: "Abc 10k",
    });
    assert.equal(singleLine.ignored, true);
    assert.equal(ledger.getCurrentBalance(g.id), 51_486_818);

    // Turning off Rate thụ ("@Bot Rate thụ 0") stops Đập thụ cleanly
    const offRes = await processor.handleTextMessage({
      group: ledger.getGroupById(g.id)!,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot Rate thụ 0",
    });
    assert.equal(offRes.replyText, "Đã tắt Rate thụ cho nhóm này.");
    const afterOff = await processor.handleTextMessage({
      group: ledger.getGroupById(g.id)!,
      senderZaloId: "u-customer",
      senderName: "Khách Thụ",
      text: "Abc\n10k",
    });
    assert.equal(afterOff.ignored, true);
  } finally {
    db.close();
    fs.rmSync(tempUploads, { recursive: true, force: true });
  }
});

test("Burst reliability: AsyncSemaphore caps concurrency FIFO, executeWithRetry recovers 429/503, and Bigo/BCMS queues drain strictly FIFO up to 50 orders", async () => {
  // 1. AsyncSemaphore caps 12 simultaneous burst jobs to max 3 concurrent in FIFO start order (and releases slot on throw!)
  const sem = new AsyncSemaphore(3);
  let active = 0;
  let maxActive = 0;
  const startedOrder: number[] = [];

  const results = await Promise.allSettled(
    Array.from({ length: 12 }, (_, idx) =>
      sem.run(async () => {
        startedOrder.push(idx);
        active += 1;
        if (active > maxActive) maxActive = active;
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        if (idx === 4) throw new Error("Simulated single job failure");
        return idx * 10;
      })
    )
  );

  assert.equal(maxActive, 3);
  assert.equal(sem.getActiveCount(), 0);
  assert.equal(sem.getWaitingCount(), 0);
  assert.deepEqual(
    startedOrder,
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 11);
  assert.equal(results[4].status, "rejected");

  // 2. executeWithRetry recovers transient 429 / 503 errors & fails fast on invalid API key (401)
  assert.equal(isRetryableGeminiError(new Error("429 RESOURCE_EXHAUSTED")), true);
  assert.equal(isRetryableGeminiError(new Error("503 Service Unavailable")), true);
  assert.equal(isRetryableGeminiError(new Error("401 API_KEY_INVALID")), false);

  let attempts = 0;
  const recovered = await executeWithRetry(
    async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("429 RESOURCE_EXHAUSTED");
      if (attempts === 2) throw new Error("503 overloaded");
      return "OK_AFTER_RETRY";
    },
    { delaysMs: [0, 10, 10, 10], jitterMs: 0, timeoutMs: 2000 }
  );
  assert.equal(recovered, "OK_AFTER_RETRY");
  assert.equal(attempts, 3);

  let authAttempts = 0;
  await assert.rejects(
    executeWithRetry(
      async () => {
        authAttempts += 1;
        throw new Error("401 API_KEY_INVALID");
      },
      { delaysMs: [0, 10, 10], jitterMs: 0 }
    )
  );
  assert.equal(authAttempts, 1);

  // 3. Bigo verifying queue & BCMS pending queue preserve strict FIFO order across 25-order burst (no 15/20 cutoff!)
  const db = new AppDatabase(":memory:");
  try {
    const ledger = new LedgerService(db);
    const config = new ConfigService(db);
    const bigo = new BigoService(db, ledger, config);
    const bcms = new BcmsService(db, ledger, config);

    ledger.upsertAdmin({ zaloUserId: "u-tung", displayName: "Nguyễn Duy Tùng", role: "owner" });
    const beanGroup = ledger.upsertGroup({
      zaloGroupId: "888001",
      name: "🫘 Burst Test",
      isActive: true,
    });

    const createdIds: string[] = [];
    for (let i = 1; i <= 25; i++) {
      const order = bigo.createOrderFromBill({
        group: beanGroup,
        senderZaloId: `cust-${i}`,
        senderName: `Khách ${i}`,
        parsedAI: {
          documentType: "bigo_bean_withdraw",
          isTransferBill: false,
          transferStatus: "unknown",
          amount: null,
          currency: "USD",
          bankName: "MB Bank",
          senderName: null,
          senderAccount: null,
          receiverName: `KHACH ${i}`,
          receiverAccount: `0900000${String(i).padStart(3, "0")}`,
          receiverBank: "MB Bank",
          transactionCode: null,
          transferTime: `2026-11-29 23:00:${String(i).padStart(2, "0")}`,
          memo: null,
          bigoId: `BURST_${String(i).padStart(2, "0")}`,
          beansAmount: 2100 * i,
          usdAmount: 10 * i,
          bigoResellerName: "HỒ LY",
          bigoOrderStatus: "under_review",
          confidence: 0.98,
          reasoning: "Burst test bill",
        },
        imagePath: `burst-${i}.jpg`,
        imageHash: `hash-burst-${i}`,
      });
      // Give strictly increasing created_at timestamps so FIFO sorting is deterministic
      const ts = new Date(Date.now() + i * 1000).toISOString();
      db.db.prepare("UPDATE bigo_withdraw_orders SET created_at = ? WHERE id = ?").run(ts, order.id);
      createdIds.push(order.id);
    }

    const fifoQueue = bigo.listOrders({ status: ["verifying"], limit: 50, orderAsc: true });
    assert.equal(fifoQueue.length, 25);
    assert.deepEqual(
      fifoQueue.map((o) => o.id),
      createdIds
    );

    // 4. Idempotent guard on repeated verified=false callback (never spams duplicate "không được ghi nhận")
    const firstMiss = bigo.submitVerificationResult(createdIds[0], {
      verified: false,
      reason: "Không tìm thấy đơn trên Bigo",
    });
    assert.ok(firstMiss.zaloReplyText?.includes("Đơn không được ghi nhận"));
    const dupMiss = bigo.submitVerificationResult(createdIds[0], {
      verified: false,
      reason: "Retry duplicate callback",
    });
    assert.equal(dupMiss.zaloReplyText, null);

    // 5. BCMS pending queue also drains strictly FIFO up to 50 tasks
    const ctvGroup = ledger.upsertGroup({
      zaloGroupId: "888002",
      name: "CTV BURST",
      isActive: true,
      kcRate: 468,
    });
    bcms.upsertCtvList([{ bcmsUserId: "901", bcmsName: "CTV Burst 1" }]);
    const freshCtvGroup = ledger.updateGroup(ctvGroup.id, {
      bcmsCtvId: "901",
      bcmsCtvName: "CTV Burst 1",
      bcmsSyncMode: "approve_pending",
    })!;

    const taskIds: string[] = [];
    for (let k = 1; k <= 6; k++) {
      const t = bcms.enqueueTask({
        group: freshCtvGroup,
        action: "add_kc",
        executionMode: "create_transfer",
        kcAmount: k * 1000,
        rateUsed: 468,
        requestedByZaloId: "u-tung",
        requestedByName: "Nguyễn Duy Tùng",
        alreadyRecordedInLedger: false,
      });
      const ts = new Date(Date.now() + k * 1000).toISOString();
      db.db.prepare("UPDATE bcms_tasks SET created_at = ? WHERE id = ?").run(ts, t.id);
      taskIds.push(t.id);
    }
    const fifoTasks = bcms.listTasks({ status: ["pending", "filled"], limit: 50, orderAsc: true });
    assert.deepEqual(
      fifoTasks.map((t) => t.id),
      taskIds
    );
  } finally {
    db.close();
  }
});

test("Blurry bean receipt recovery: friendly prompt, resend allowed for unpaid pending, auto-supersedes blurry copy, blocks after paid + 24/7 DB maintenance", async () => {
  const db = new AppDatabase(":memory:");
  const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-blur-test-"));
  try {
    const ledger = new LedgerService(db);
    const config = new ConfigService(db);
    const bigo = new BigoService(db, ledger, config);
    const parser = new GeminiBillParser(config);
    const processor = new MessageProcessor(ledger, config, parser, tempUploads, undefined, bigo);

    const group = ledger.upsertGroup({
      zaloGroupId: "999111",
      name: "🫘 Test Ảnh Mờ",
      isActive: true,
    });

    // 1. Customer sends blurry receipt (confidence 0.68) -> misses on Bigo -> friendly blurry prompt!
    const blurryRes = await processor.handleImageMessage({
      group,
      senderZaloId: "cust-1",
      senderName: "Khách Mờ",
      imageBuffer: Buffer.from("blurry-image-bytes"),
      preParsed: {
        documentType: "bigo_bean_withdraw",
        isTransferBill: false,
        transferStatus: "unknown",
        amount: null,
        currency: "USD",
        bankName: "MB Bank",
        senderName: null,
        senderAccount: null,
        receiverName: "KHACH A",
        receiverAccount: "0912345678",
        receiverBank: "MB Bank",
        transactionCode: null,
        transferTime: "2026-11-29 23:10:00",
        memo: null,
        bigoId: "BO8386",
        beansAmount: 4838, // slightly misread due to blur
        usdAmount: 23,
        bigoResellerName: "HỒ LY",
        bigoOrderStatus: "under_review",
        confidence: 0.68,
        reasoning: "Ảnh hơi mờ phần số đậu",
      },
    });
    assert.ok(blurryRes.bigoOrder);
    const blurryOrderId = blurryRes.bigoOrder!.id;

    const missRes = bigo.submitVerificationResult(blurryOrderId, {
      verified: false,
      reason: "Không tìm thấy do số đậu mờ",
    });
    assert.equal(missRes.order.status, "pending");
    assert.ok(missRes.zaloReplyText?.includes("Ảnh bill rút đậu hơi mờ"));
    assert.ok(missRes.zaloReplyText?.includes("gửi lại ảnh rõ nét hơn"));

    // 2. Customer resends a CLEARER photo of the SAME order -> MUST NOT be falsely blocked as "đã được tính tiền"!
    const clearRes = await processor.handleImageMessage({
      group,
      senderZaloId: "cust-1",
      senderName: "Khách Mờ",
      imageBuffer: Buffer.from("clear-image-bytes"),
      preParsed: {
        documentType: "bigo_bean_withdraw",
        isTransferBill: false,
        transferStatus: "unknown",
        amount: null,
        currency: "USD",
        bankName: "MB Bank",
        senderName: null,
        senderAccount: null,
        receiverName: "KHACH A",
        receiverAccount: "0912345678",
        receiverBank: "MB Bank",
        transactionCode: null,
        transferTime: "2026-11-29 23:10:00",
        memo: null,
        bigoId: "BO8386",
        beansAmount: 4830,
        usdAmount: 23,
        bigoResellerName: "HỒ LY",
        bigoOrderStatus: "under_review",
        confidence: 0.97,
        reasoning: "Ảnh rõ nét",
      },
    });
    assert.ok(clearRes.bigoOrder);
    assert.notEqual(clearRes.bigoOrder!.id, blurryOrderId);
    assert.equal(clearRes.bigoOrder!.status, "verifying");

    // 3. Clear photo verifies on bigo.tv -> approved & old blurry pending copy is auto-superseded ('rejected')!
    const okRes = bigo.submitVerificationResult(clearRes.bigoOrder!.id, {
      verified: true,
      bigoId: "BO8386",
      beansAmount: 4830,
      usdAmount: 23,
      orderTime: "2026-11-29 23:10:00",
      portalStatus: "Đang chờ thanh toán",
      portalNickname: "Khách A",
    });
    assert.equal(okRes.order.status, "approved");
    assert.ok(ledger.getCurrentBalance(group.id) > 0);

    const oldBlurryAfter = bigo.getOrderByIdOrCode(blurryOrderId)!;
    assert.equal(oldBlurryAfter.status, "rejected");
    assert.equal(oldBlurryAfter.reviewedBy, "Auto-Replaced");

    // 4. Sending the SAME paid order a 3rd time IS strictly blocked!
    const thirdRes = await processor.handleImageMessage({
      group,
      senderZaloId: "cust-1",
      senderName: "Khách Mờ",
      imageBuffer: Buffer.from("third-duplicate-bytes"),
      preParsed: {
        documentType: "bigo_bean_withdraw",
        isTransferBill: false,
        transferStatus: "unknown",
        amount: null,
        currency: "USD",
        bankName: "MB Bank",
        senderName: null,
        senderAccount: null,
        receiverName: "KHACH A",
        receiverAccount: "0912345678",
        receiverBank: "MB Bank",
        transactionCode: null,
        transferTime: "2026-11-29 23:10:00",
        memo: null,
        bigoId: "BO8386",
        beansAmount: 4830,
        usdAmount: 23,
        bigoResellerName: "HỒ LY",
        bigoOrderStatus: "under_review",
        confidence: 0.97,
        reasoning: "Trùng đơn đã duyệt",
      },
    });
    assert.ok(thirdRes.replyText?.includes("đã được tính tiền trước đó"));

    // 5. 24/7 periodic maintenance prunes old sent outbox rows (>14d) cleanly while preserving recent ones
    const oldOutboxId = ledger.enqueueOutboxMessage({
      zaloGroupId: "999111",
      text: "Old sent message",
    });
    ledger.markOutboxSent(oldOutboxId);
    const oldIso = new Date(Date.now() - 20 * 24 * 60 * 60_000).toISOString();
    db.db.prepare("UPDATE zalo_outbox SET created_at = ? WHERE id = ?").run(oldIso, oldOutboxId);

    const recentOutboxId = ledger.enqueueOutboxMessage({
      zaloGroupId: "999111",
      text: "Recent sent message",
    });
    ledger.markOutboxSent(recentOutboxId);

    const maint = ledger.runPeriodicMaintenance();
    assert.equal(maint.prunedOutbox, 1);
    const remainingOutbox = db.db
      .prepare("SELECT id FROM zalo_outbox WHERE id = ?")
      .get(recentOutboxId);
    assert.ok(remainingOutbox);
  } finally {
    db.close();
    fs.rmSync(tempUploads, { recursive: true, force: true });
  }
});

test("Đập thụ per-group modes: Kiểu 1 (Khách bán thụ + & VietQR tổng Dư) vs Kiểu 2 (Thụ ĐLKC CƯỜNG VIUU ADM bán thụ -)", async () => {
  const db = new AppDatabase(":memory:");
  const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-thu-modes-"));
  try {
    const ledger = new LedgerService(db);
    const config = new ConfigService(db);
    const bcms = new BcmsService(db, ledger, config);
    const parser = new GeminiBillParser(config);
    const processor = new MessageProcessor(ledger, config, parser, tempUploads, bcms);

    ledger.upsertAdmin({ zaloUserId: "u-tung", displayName: "Nguyễn Duy Tùng", role: "owner" });
    ledger.createOwnerBank({
      bankName: "Vietcombank",
      accountName: "NGUYEN DUY TUNG",
      accountNumber: "0011001234567",
      isActive: true,
    });

    // 1. "Thụ ĐLKC CƯỜNG VIUU" auto-defaults to Kiểu 2 (debit = ADM sells thụ to customer)
    const cuongGroup = ledger.upsertGroup({
      zaloGroupId: "3786832668711025332",
      name: "Thụ ĐLKC CƯỜNG VIUU",
      isActive: true,
    });
    assert.equal(cuongGroup.thuMode, "debit");

    // Owner sets Rate thụ 320
    const setRateCuong = await processor.handleTextMessage({
      group: cuongGroup,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot Rate thụ 320",
    });
    assert.equal(setRateCuong.replyText, "Đã set Rate thụ 320");

    // In Kiểu 2, non-admin customer sending "Abc\n10k" is SILENTLY IGNORED (never prematurely deducts!)
    const custIgnored = await processor.handleTextMessage({
      group: ledger.getGroupById(cuongGroup.id)!,
      senderZaloId: "u-cuong",
      senderName: "Cường Viuu",
      text: "Abc\n10k",
    });
    assert.equal(custIgnored.ignored, true);
    assert.equal(ledger.getCurrentBalance(cuongGroup.id), 0);

    // In Kiểu 2, ADM sending "Abc\n10k" deducts -3,200,000 đ (NO payout QR!)
    const admDebit = await processor.handleTextMessage({
      group: ledger.getGroupById(cuongGroup.id)!,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "Abc\n10k",
    });
    assert.equal(
      admDebit.replyText,
      "Đập thụ:\nAbc 10,000\n10,000 * 320 = -3,200,000 đ\nCòn nợ: -3,200,000 đ"
    );
    assert.equal(admDebit.attachmentPath, null);
    assert.equal(ledger.getCurrentBalance(cuongGroup.id), -3_200_000);

    // Customer transfers 3,200,000 đ to ADM -> balance returns to 0 đ!
    const cuongPay = await processor.handleImageMessage({
      group: ledger.getGroupById(cuongGroup.id)!,
      senderZaloId: "u-cuong",
      senderName: "Cường Viuu",
      imageBuffer: Buffer.from("cuong-bill-3m2"),
      preParsed: {
        documentType: "transfer_bill",
        isTransferBill: true,
        transferStatus: "success",
        amount: 3_200_000,
        currency: "VND",
        bankName: "MB Bank",
        senderName: "CUONG VIUU",
        senderAccount: "0911111111",
        receiverName: "NGUYEN DUY TUNG",
        receiverAccount: "0011001234567",
        receiverBank: "Vietcombank",
        transactionCode: "FT_CUONG_3200",
        transferTime: "30/11/2026 00:10:00",
        memo: "tra tien thu",
        confidence: 0.98,
        reasoning: "Chuyển thành công",
      },
    });
    assert.equal(cuongPay.bill?.status, "approved");
    assert.equal(ledger.getCurrentBalance(cuongGroup.id), 0);

    // 2. Kiểu 1 group ("THỤ Thanh Hang") auto-defaults to "credit" (+ tiền & tự lưu STK + gửi VietQR tổng Dư!)
    const hangGroup = ledger.upsertGroup({
      zaloGroupId: "6761553500201241580",
      name: "THỤ Thanh Hang",
      isActive: true,
    });
    assert.equal(hangGroup.thuMode, "credit");

    // Customer saves payout STK right in group chat
    const stkSave = await processor.handleTextMessage({
      group: hangGroup,
      senderZaloId: "u-hang",
      senderName: "Thanh Hằng",
      text: "0917737282 MB bank NGUYEN THANH HANG",
    });
    assert.ok(stkSave.replyText?.includes("Đã lưu STK nhận tiền"));

    // Owner sets Rate thụ 320
    await processor.handleTextMessage({
      group: ledger.getGroupById(hangGroup.id)!,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot Rate thụ 320",
    });

    // Customer sends "Abc\n10k" -> credits +3,200,000 đ AND attaches VietQR PNG for total balance 3,200,000 đ!
    const hangThu1 = await processor.handleTextMessage({
      group: ledger.getGroupById(hangGroup.id)!,
      senderZaloId: "u-hang",
      senderName: "Thanh Hằng",
      text: "Abc\n10k",
    });
    assert.equal(
      hangThu1.replyText,
      "Đập thụ:\nAbc 10,000\n10,000 * 320 = 3,200,000 đ\nDư: 3,200,000 đ"
    );
    assert.ok(hangThu1.attachmentPath && fs.existsSync(hangThu1.attachmentPath));
    assert.equal(ledger.getCurrentBalance(hangGroup.id), 3_200_000);

    // 3. Global debt report includes active Thụ group with balance under "Nhóm Thụ"
    const debtReport = bcms.buildGlobalDebtAndKcReport({ includeZero: false });
    assert.equal(debtReport.thuRows?.length, 1);
    assert.equal(debtReport.thuRows?.[0].groupName, "THỤ Thanh Hang");
    assert.ok(debtReport.zaloMessages.join("\n").includes("Nhóm Thụ"));

    // 4. ADM pays 3,200,000 đ to Thanh Hằng -> outgoing -3,200,000 đ -> balance back to 0 đ!
    const admPayHang = await processor.handleImageMessage({
      group: ledger.getGroupById(hangGroup.id)!,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      imageBuffer: Buffer.from("adm-pay-hang-3m2"),
      preParsed: {
        documentType: "transfer_bill",
        isTransferBill: true,
        transferStatus: "success",
        amount: 3_200_000,
        currency: "VND",
        bankName: "Vietcombank",
        senderName: "NGUYEN DUY TUNG",
        senderAccount: "0011001234567",
        receiverName: "NGUYEN THANH HANG",
        receiverAccount: "0917737282",
        receiverBank: "MB Bank",
        transactionCode: "FT_ADM_PAY_HANG",
        transferTime: "30/11/2026 00:12:00",
        memo: "thanh toan thu",
        confidence: 0.98,
        reasoning: "ADM thanh toán cho khách",
      },
    });
    assert.equal(admPayHang.bill?.status, "approved");
    assert.equal(ledger.getCurrentBalance(hangGroup.id), 0);

    // 5. Owner can switch mode via Zalo command "@Bot thụ kiểu 2" / "@Bot thụ kiểu 1"; non-owner blocked
    const deniedMode = await processor.handleTextMessage({
      group: ledger.getGroupById(hangGroup.id)!,
      senderZaloId: "u-hang",
      senderName: "Thanh Hằng",
      text: "@Bot thụ kiểu 2",
    });
    assert.equal(deniedMode.unauthorized, true);
    assert.equal(ledger.getGroupById(hangGroup.id)!.thuMode, "credit");

    const okMode2 = await processor.handleTextMessage({
      group: ledger.getGroupById(hangGroup.id)!,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot thụ kiểu 2",
    });
    assert.ok(okMode2.replyText?.includes("Kiểu 2"));
    assert.equal(ledger.getGroupById(hangGroup.id)!.thuMode, "debit");

    // 6. BCMS partial pending-order sync (from /fund/history) alerts new mapped orders without clearing existing alerts
    const ctvG = ledger.upsertGroup({
      zaloGroupId: "555111222",
      name: "CTV Phạm Hà",
      isActive: true,
      kcRate: 468,
    });
    bcms.upsertCtvList([{ bcmsUserId: "86", bcmsName: "Phạm Hà86" }]);
    ledger.updateGroup(ctvG.id, {
      bcmsCtvs: [{ bcmsUserId: "86", bcmsName: "Phạm Hà86" }],
      bcmsSyncMode: "two_way_realtime",
    });

    const firstAlert = bcms.syncPendingOrders([
      { bcmsRequestId: "5357772", bcmsCtvName: "Phạm Hà86", kcAmount: 200_000 },
    ]);
    assert.equal(firstAlert.length, 1);
    assert.equal(firstAlert[0].group.id, ctvG.id);

    // A partial snapshot from /fund/history with a different/unmapped order must NOT mark #5357772 as 'gone'
    const partialAlerts = bcms.syncPendingOrders(
      [{ bcmsRequestId: "5357799", bcmsCtvName: "Chưa Gắn Nick", kcAmount: 5_000 }],
      { partial: true }
    );
    assert.equal(partialAlerts.length, 0);
    const stillNotified = db.db
      .prepare("SELECT status FROM bcms_pending_alerts WHERE bcms_request_id = ?")
      .get("5357772") as { status: string };
    assert.equal(stillNotified.status, "notified");
  } finally {
    db.close();
    fs.rmSync(tempUploads, { recursive: true, force: true });
  }
});

test("Silent pinned-message STK extractor parses Zalo PinnedMessage/Note board items cleanly & skips polls", () => {
  // 1. Standard Zalo PinnedMessage (boardType=2) with JSON params.title
  const pinItem = {
    boardType: 2,
    data: {
      id: "pin-1",
      params: {
        title: "0943255559\nMB BANK\nHO THANH BINH",
      },
      createTime: 1732800000000,
    },
  };
  const pinTexts = extractBoardItemCandidateTexts(pinItem);
  assert.equal(pinTexts.length, 1);
  const parsedPin = parseCustomerBankAccountFromPinnedText(pinTexts[0]);
  assert.ok(parsedPin);
  assert.equal(parsedPin?.bankCode, "MB");
  assert.equal(parsedPin?.accountNumber, "0943255559");
  assert.equal(parsedPin?.accountName, "HO THANH BINH");

  // 2. Longer multi-line Note (boardType=1) containing rules + STK lines (>260 chars total)
  const longNoteText = [
    "THÔNG BÁO QUY ĐỊNH RÚT ĐẬU TRONG NHÓM NÀY RẤT DÀI ĐỂ TEST WINDOW SLIDING PARSER",
    "Anh chị vui lòng gửi ảnh rõ nét đầy đủ thời gian đơn đặt, ID Bigo, số đậu và số đô để hệ thống đối chiếu tự động nhanh nhất trong vòng 5 giây không bị sót đơn ạ.",
    "Cảm ơn anh chị rất nhiều vì đã luôn đồng hành cùng đại lý Hồ Ly suốt thời gian qua nhé!",
    "STK nhận tiền cố định:",
    "19036868686868 Techcombank",
    "NGUYEN MINH ANH",
  ].join("\n");
  assert.ok(longNoteText.length > 260);
  const noteTexts = extractBoardItemCandidateTexts({
    boardType: 1,
    data: { params: JSON.stringify({ title: longNoteText }) },
  });
  const parsedLong = parseCustomerBankAccountFromPinnedText(noteTexts[0]);
  assert.ok(parsedLong);
  assert.equal(parsedLong?.bankCode, "TCB");
  assert.equal(parsedLong?.accountNumber, "19036868686868");
  assert.equal(parsedLong?.accountName, "NGUYEN MINH ANH");

  // 3. Polls (boardType=3) are strictly ignored
  assert.deepEqual(
    extractBoardItemCandidateTexts({ boardType: 3, data: { question: "0943255559 MB Bank" } }),
    []
  );
});

test("VietQR image auto-decoder: parses EMVCo payload, decodes real PNG offline via jsQR, extracts pinned QR URLs, and auto-saves chat QR in 🫘 group", async () => {
  const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-qr-decode-"));
  const db = new AppDatabase(":memory:");
  try {
    // 1. Round-trip EMVCo payload -> generate real offline VietQR PNG -> decode exact Bank + STK locally!
    const qrFile = await generateVietQrPngFile({
      uploadsDir: tempUploads,
      bankCodeOrBin: "MB",
      accountNumber: "0943255559",
      accountName: "HO THANH BINH",
      skipRemote: true,
    });
    const parsedFromPayload = parseVietQrPayload(qrFile.payload);
    assert.ok(parsedFromPayload);
    assert.equal(parsedFromPayload?.bankCode, "MB");
    assert.equal(parsedFromPayload?.bankBin, "970422");
    assert.equal(parsedFromPayload?.accountNumber, "0943255559");

    const pngBuf = fs.readFileSync(qrFile.filePath);
    const decodedFromPng = await decodeVietQrFromImageBuffer(pngBuf);
    assert.ok(decodedFromPng);
    assert.equal(decodedFromPng?.bankCode, "MB");
    assert.equal(decodedFromPng?.accountNumber, "0943255559");

    // 2. Extract pinned QR image URLs from Zalo getListBoard item (prefers hd/href over thumb)
    const pinImgItem = {
      boardType: 2,
      data: {
        params: {
          msg_type: 32,
          thumb: "https://f10-zpg-r.zdn.vn/thumb_qr.jpg",
          href: "https://f10-zpg-r.zdn.vn/full_qr.jpg",
        },
      },
    };
    assert.deepEqual(extractBoardItemImageUrls(pinImgItem), [
      "https://f10-zpg-r.zdn.vn/full_qr.jpg",
      "https://f10-zpg-r.zdn.vn/thumb_qr.jpg",
    ]);

    // 3. Customer sends VietQR photo directly in 🫘 group chat -> Gemini says "none" -> local jsQR auto-saves STK!
    const ledger = new LedgerService(db);
    const config = new ConfigService(db);
    const parser = new GeminiBillParser(config);
    const processor = new MessageProcessor(ledger, config, parser, tempUploads);
    const beanGroup = ledger.upsertGroup({
      zaloGroupId: "777999",
      name: "🫘 Test QR Auto",
      isActive: true,
    });

    const chatRes = await processor.handleImageMessage({
      group: beanGroup,
      senderZaloId: "cust-qr-1",
      senderName: "Khách QR",
      imageBuffer: pngBuf,
      preParsed: {
        documentType: "none",
        isTransferBill: false,
        transferStatus: "unknown",
        amount: null,
        currency: "VND",
        bankName: null,
        senderName: null,
        senderAccount: null,
        receiverName: null,
        receiverAccount: null,
        receiverBank: null,
        transactionCode: null,
        transferTime: null,
        memo: null,
        confidence: 0.9,
        reasoning: "Ảnh mã QR chưa chuyển tiền",
      },
    });
    assert.ok(chatRes.replyText?.includes("Đã tự đọc mã QR & lưu STK nhận tiền"));
    assert.ok(chatRes.replyText?.includes("0943255559"));
    const updatedGroup = ledger.getGroupById(beanGroup.id)!;
    assert.equal(updatedGroup.payoutBankCode, "MB");
    assert.equal(updatedGroup.payoutAccountNumber, "0943255559");

    // 4. Kiểu 1 Thụ group ("THỤ Anh Huy"): sending VietQR photo saves STK 100% SILENTLY (replyText === null)!
    const thuCreditGroup = ledger.upsertGroup({
      zaloGroupId: "778001",
      name: "THỤ Anh Huy",
      isActive: true,
    });
    const thuChatRes = await processor.handleImageMessage({
      group: thuCreditGroup,
      senderZaloId: "owner-tung",
      senderName: "Nguyễn Duy Tùng",
      imageBuffer: pngBuf,
      preParsed: {
        documentType: "none",
        isTransferBill: false,
        transferStatus: "unknown",
        amount: null,
        currency: "VND",
        bankName: null,
        senderName: null,
        senderAccount: null,
        receiverName: null,
        receiverAccount: null,
        receiverBank: null,
        transactionCode: null,
        transferTime: null,
        memo: null,
        confidence: 0.9,
        reasoning: "Ảnh mã QR",
      },
    });
    assert.equal(thuChatRes.replyText, null);
    const updatedThuCredit = ledger.getGroupById(thuCreditGroup.id)!;
    assert.equal(updatedThuCredit.payoutBankCode, "MB");
    assert.equal(updatedThuCredit.payoutAccountNumber, "0943255559");

    // 5. Kiểu 2 Thụ group ("Thụ ĐLKC CƯỜNG VIUU"): VietQR photo is 100% IGNORED (never saves payout STK)!
    const thuDebitGroup = ledger.upsertGroup({
      zaloGroupId: "778002",
      name: "Thụ ĐLKC CƯỜNG VIUU",
      isActive: true,
    });
    const debitChatRes = await processor.handleImageMessage({
      group: thuDebitGroup,
      senderZaloId: "owner-tung",
      senderName: "Nguyễn Duy Tùng",
      imageBuffer: pngBuf,
      preParsed: {
        documentType: "none",
        isTransferBill: false,
        transferStatus: "unknown",
        amount: null,
        currency: "VND",
        bankName: null,
        senderName: null,
        senderAccount: null,
        receiverName: null,
        receiverAccount: null,
        receiverBank: null,
        transactionCode: null,
        transferTime: null,
        memo: null,
        confidence: 0.9,
        reasoning: "Ảnh mã QR",
      },
    });
    assert.equal(debitChatRes.replyText, null);
    assert.equal(ledger.getGroupById(thuDebitGroup.id)!.payoutAccountNumber, null);

    // 6. Misclassified VietQR receiving card (e.g. ACB QR with isTransferBill=true, amount=null, status=unknown)
    //    MUST NOT create a pending bill or reply "BILL CHỜ DUYỆT" — silently saves STK + holder name instead!
    const acbQr = await generateVietQrPngFile({
      uploadsDir: tempUploads,
      bankCodeOrBin: "ACB",
      bankName: "ACB",
      accountNumber: "259362999",
      accountName: "HA KIM NHAN",
      amountVnd: 0,
      skipRemote: true,
    });
    const acbPngBuf = fs.readFileSync(acbQr.filePath);
    const thuRuby = ledger.upsertGroup({
      zaloGroupId: "778003",
      name: "THỤ Ruby",
      isActive: true,
    });
    const rubyRes = await processor.handleImageMessage({
      group: thuRuby,
      senderZaloId: "owner-nhi",
      senderName: "Diễm Nhiiii",
      imageBuffer: acbPngBuf,
      preParsed: {
        documentType: "transfer_bill",
        isTransferBill: true,
        transferStatus: "unknown",
        amount: null,
        currency: "VND",
        bankName: "ACB",
        senderName: null,
        senderAccount: null,
        receiverName: "HA KIM NHAN",
        receiverAccount: "259362999",
        receiverBank: "ACB",
        transactionCode: null,
        transferTime: null,
        memo: null,
        confidence: 0.7,
        reasoning: "Ảnh mã QR nhận tiền ACB",
      },
    });
    assert.equal(rubyRes.replyText, null);
    assert.equal(rubyRes.bill, undefined);
    assert.equal(ledger.listBills(thuRuby.id).length, 0);
    const savedRuby = ledger.getGroupById(thuRuby.id)!;
    assert.equal(savedRuby.payoutBankCode, "ACB");
    assert.equal(savedRuby.payoutAccountNumber, "259362999");
    assert.equal(savedRuby.payoutAccountName, "HA KIM NHAN");

    // 7. Unwrapped realtime GroupEvent pin topic payload extracts QR image URL cleanly
    const realtimeTopic = {
      id: "topic-99",
      type: 2,
      params: JSON.stringify({
        href: "https://f10-zpg-r.zdn.vn/pinned_thu_qr_hd.jpg",
        thumb: "https://f10-zpg-r.zdn.vn/pinned_thu_qr_thumb.jpg",
      }),
    };
    assert.deepEqual(extractBoardItemImageUrls(realtimeTopic), [
      "https://f10-zpg-r.zdn.vn/pinned_thu_qr_hd.jpg",
      "https://f10-zpg-r.zdn.vn/pinned_thu_qr_thumb.jpg",
    ]);
  } finally {
    db.close();
    fs.rmSync(tempUploads, { recursive: true, force: true });
  }
});

test("Auto-enable all Thụ groups: matches real Thụ groups, excludes Thu hồi/Thư/Thủ, and runs idempotent DB migration", () => {
  // 1. Name matching precision
  assert.equal(isThuGroupName("Thụ ĐLKC CƯỜNG VIUU"), true);
  assert.equal(isThuGroupName("THỤ Anh Huy"), true);
  assert.equal(isThuGroupName("thụ Ponies"), true);
  assert.equal(isThuGroupName("THU HIEU NGUYEN"), true);
  assert.equal(isThuGroupName("Thu Thụ Bé Trúc"), true);
  assert.equal(isThuGroupName("Thụ + Rút Đậu Bé Hanna"), true);
  assert.equal(isThuGroupName("Thụ"), true);

  assert.equal(isThuGroupName("Thu hồi kc Hồ Ly"), false);
  assert.equal(isThuGroupName("Thư ký văn phòng"), false);
  assert.equal(isThuGroupName("Thứ 4 đi bơi"), false);
  assert.equal(isThuGroupName("Thực phẩm 7/10"), false);

  assert.equal(shouldAutoEnableGroup("THỤ Anh Huy"), true);
  assert.equal(shouldAutoEnableGroup("Thụ ĐLKC CƯỜNG VIUU"), true);
  assert.equal(shouldAutoEnableGroup("Thu hồi kc Hồ Ly"), false);

  // 2. Bulk enableAllThuGroups() + idempotent startup migration
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalokc-thu-enable-"));
  const dbPath = path.join(tempDir, "test.db");
  const db = new AppDatabase(dbPath);
  try {
    const ledger = new LedgerService(db);
    const g1 = ledger.upsertGroup({ zaloGroupId: "t1", name: "THỤ Anh Huy", isActive: false });
    const g2 = ledger.upsertGroup({ zaloGroupId: "t2", name: "Thụ ĐLKC CƯỜNG VIUU", isActive: false });
    const g3 = ledger.upsertGroup({ zaloGroupId: "t3", name: "THU HIEU NGUYEN", isActive: false });
    const g4 = ledger.upsertGroup({ zaloGroupId: "t4", name: "Thu hồi kc Hồ Ly", isActive: false });
    const g5 = ledger.upsertGroup({ zaloGroupId: "t5", name: "Thư ký ABC", isActive: false });

    const res = ledger.enableAllThuGroups();
    assert.equal(res.totalThuGroups, 3);
    assert.equal(res.newlyEnabled, 3);
    assert.equal(res.creditCount, 2);
    assert.equal(res.debitCount, 1);

    assert.equal(ledger.getGroupById(g1.id)!.isActive, true);
    assert.equal(ledger.getGroupById(g1.id)!.thuMode, "credit");
    assert.equal(ledger.getGroupById(g2.id)!.isActive, true);
    assert.equal(ledger.getGroupById(g2.id)!.thuMode, "debit");
    assert.equal(ledger.getGroupById(g3.id)!.isActive, true);
    assert.equal(ledger.getGroupById(g4.id)!.isActive, false);
    assert.equal(ledger.getGroupById(g5.id)!.isActive, false);

    // Manually turn off g1, then simulate reopening DB -> one-time migration does NOT force g1 back on!
    ledger.updateGroup(g1.id, { isActive: false });
    db.close();

    const db2 = new AppDatabase(dbPath);
    try {
      const ledger2 = new LedgerService(db2);
      assert.equal(ledger2.getGroupById(g1.id)!.isActive, false);
      assert.equal(ledger2.getGroupById(g2.id)!.isActive, true);
      assert.equal(ledger2.getGroupById(g4.id)!.isActive, false);
    } finally {
      db2.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Đập thụ inline rate: 'abc 10k 320' & 'abc\\n10k 320' work without pre-setting thuRate (ADM-only)", async () => {
  // 1. Parser checks
  assert.deepEqual(parseDapThuMessage("abc 10k 320"), {
    label: "abc",
    thuAmount: 10_000,
    rateOverride: 320,
  });
  assert.deepEqual(parseDapThuMessage("abc\n10k 320"), {
    label: "abc",
    thuAmount: 10_000,
    rateOverride: 320,
  });
  assert.deepEqual(parseDapThuMessage("Be Nhi 10k x 320.5"), {
    label: "Be Nhi",
    thuAmount: 10_000,
    rateOverride: 320.5,
  });
  // Bare number without "k" is strictly rejected even with inline rate!
  assert.equal(parseDapThuMessage("Be Nhi 10,000 x 320.5"), null);
  assert.equal(parseDapThuMessage("ID: 755695921 80000 320"), null);
  assert.deepEqual(parseDapThuMessage("abc 10kx320"), {
    label: "abc",
    thuAmount: 10_000,
    rateOverride: 320,
  });
  assert.deepEqual(parseDapThuMessage("abc\n10k\n320"), {
    label: "abc",
    thuAmount: 10_000,
    rateOverride: 320,
  });
  assert.equal(parseDapThuMessage("abc 10k"), null); // 1-line without rate rejected

  // 2. End-to-end Kiểu 1 (thuRate = 0!) & Kiểu 2 (Thụ ĐLKC CƯỜNG VIUU, thuRate = 0!)
  const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), "zalokc-thu-inline-"));
  const db = new AppDatabase(":memory:");
  try {
    const ledger = new LedgerService(db);
    const config = new ConfigService(db);
    const parser = new GeminiBillParser(config);
    const processor = new MessageProcessor(ledger, config, parser, tempUploads);
    ledger.upsertAdmin({ zaloUserId: "adm-tung", displayName: "Nguyễn Duy Tùng", role: "owner" });

    // Kiểu 1 group with thuRate === 0 (never set rate!) + saved payout STK
    const thuKieu1 = ledger.upsertGroup({
      zaloGroupId: "thu-inline-1",
      name: "THỤ Anh Huy",
      isActive: true,
    });
    ledger.updateGroup(thuKieu1.id, {
      payoutBankCode: "MB",
      payoutBankName: "MB Bank",
      payoutAccountNumber: "0943255559",
      payoutAccountName: "NGUYEN ANH HUY",
    });

    // ADM types 1-line "abc 10k 320" -> +3,200,000 đ + VietQR!
    const r1 = await processor.handleTextMessage({
      group: ledger.getGroupById(thuKieu1.id)!,
      senderZaloId: "adm-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "abc 10k 320",
    });
    assert.equal(
      r1.replyText,
      "Đập thụ:\nabc 10,000\n10,000 * 320 = 3,200,000 đ\nDư: 3,200,000 đ"
    );
    assert.ok(r1.attachmentPath && fs.existsSync(r1.attachmentPath));
    assert.equal(ledger.getCurrentBalance(thuKieu1.id), 3_200_000);

    // ADM types 2-line "xyz\n5k 330" -> +1,650,000 đ -> Dư 4,850,000 đ!
    const r2 = await processor.handleTextMessage({
      group: ledger.getGroupById(thuKieu1.id)!,
      senderZaloId: "adm-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "xyz\n5k 330",
    });
    assert.equal(
      r2.replyText,
      "Đập thụ:\nxyz 5,000\n5,000 * 330 = 1,650,000 đ\nDư: 4,850,000 đ"
    );
    assert.equal(ledger.getCurrentBalance(thuKieu1.id), 4_850_000);

    // Security: non-admin customer CANNOT invent inline rate ("hack 10k 999")!
    const rCust = await processor.handleTextMessage({
      group: ledger.getGroupById(thuKieu1.id)!,
      senderZaloId: "cust-123",
      senderName: "Khách",
      text: "hack 10k 999",
    });
    assert.equal(rCust.replyText, null);
    assert.equal(ledger.getCurrentBalance(thuKieu1.id), 4_850_000);

    // Kiểu 2 group ("Thụ ĐLKC CƯỜNG VIUU") with thuRate === 0
    const thuKieu2 = ledger.upsertGroup({
      zaloGroupId: "thu-inline-2",
      name: "Thụ ĐLKC CƯỜNG VIUU",
      isActive: true,
    });
    const rDebit1 = await processor.handleTextMessage({
      group: ledger.getGroupById(thuKieu2.id)!,
      senderZaloId: "adm-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "abc 10k 320",
    });
    assert.equal(
      rDebit1.replyText,
      "Đập thụ:\nabc 10,000\n10,000 * 320 = -3,200,000 đ\nCòn nợ: -3,200,000 đ"
    );
    assert.equal(rDebit1.attachmentPath ?? null, null);

    const rDebit2 = await processor.handleTextMessage({
      group: ledger.getGroupById(thuKieu2.id)!,
      senderZaloId: "adm-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "abc\n10k 320",
    });
    assert.equal(
      rDebit2.replyText,
      "Đập thụ:\nabc 10,000\n10,000 * 320 = -3,200,000 đ\nCòn nợ: -6,400,000 đ"
    );
    assert.equal(ledger.getCurrentBalance(thuKieu2.id), -6_400_000);

    // 🫘 group ("🫘 Nhung Vicky Rút đậu") with thuRate === 0 ALSO supports Đập thụ (inline rate + VietQR!)
    const beanThuGroup = ledger.upsertGroup({
      zaloGroupId: "bean-thu-inline-1",
      name: "🫘 Nhung Vicky Rút đậu",
      isActive: true,
    });
    ledger.updateGroup(beanThuGroup.id, {
      payoutBankCode: "MB",
      payoutBankName: "MB Bank",
      payoutAccountNumber: "0943255559",
      payoutAccountName: "NHUNG VICKY",
    });
    const rBeanInline = await processor.handleTextMessage({
      group: ledger.getGroupById(beanThuGroup.id)!,
      senderZaloId: "adm-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "abc 10k 320",
      skipRemoteQr: true,
    });
    assert.equal(
      rBeanInline.replyText,
      "Đập thụ:\nabc 10,000\n10,000 * 320 = 3,200,000 đ\nDư: 3,200,000 đ"
    );
    assert.ok(rBeanInline.attachmentPath && fs.existsSync(rBeanInline.attachmentPath));
    assert.equal(ledger.getCurrentBalance(beanThuGroup.id), 3_200_000);

    // Non-admin customer in 🫘 group still CANNOT invent inline rate!
    const rBeanCustDenied = await processor.handleTextMessage({
      group: ledger.getGroupById(beanThuGroup.id)!,
      senderZaloId: "cust-nhung",
      senderName: "Nhung",
      text: "abc 10k 320",
      skipRemoteQr: true,
    });
    assert.equal(rBeanCustDenied.ignored, true);
    assert.equal(ledger.getCurrentBalance(beanThuGroup.id), 3_200_000);
  } finally {
    db.close();
    fs.rmSync(tempUploads, { recursive: true, force: true });
  }
});

test("Missing payout STK report command lists Kiểu 1 Thụ groups without STK and excludes Cường Viuu", () => {
  assert.equal(parseCheckMissingStkCommand("kiểm tra stk thụ"), "thu");
  assert.equal(parseCheckMissingStkCommand("nhóm thụ chưa có stk"), "thu");
  assert.equal(parseCheckMissingStkCommand("stk thụ"), "thu");
  assert.equal(parseCheckMissingStkCommand("kiểm tra stk đậu"), "bean");
  assert.equal(parseCheckMissingStkCommand("🫘 thiếu stk"), "bean");
  assert.equal(parseCheckMissingStkCommand("stk 🫘"), "bean");
  assert.equal(parseCheckMissingStkCommand("kiểm tra stk"), "all");
  assert.equal(parseCheckMissingStkCommand("hello"), null);

  const chunks = buildMissingPayoutStkReport(
    [
      { name: "THỤ Ruby", isActive: true, thuMode: "credit", payoutBankCode: "ACB", payoutAccountNumber: "259362999" },
      { name: "THỤ Anh Huy", isActive: true, thuMode: "credit", payoutBankCode: null, payoutAccountNumber: null },
      { name: "Thụ ĐLKC CƯỜNG VIUU", isActive: true, thuMode: "debit", payoutBankCode: null, payoutAccountNumber: null },
      { name: "Thu hồi kc Hồ Ly", isActive: true, thuMode: "credit", payoutBankCode: null, payoutAccountNumber: null },
      { name: "THỤ Dani", isActive: false, thuMode: "credit", payoutBankCode: null, payoutAccountNumber: null },
    ],
    "thu"
  );
  assert.equal(chunks.length, 1);
  const text = chunks[0];
  assert.ok(text.includes("Tổng nhóm đang bật: 2 | ✅ Đã có STK: 1 | ⚠️ Chưa có STK: 1"));
  assert.ok(text.includes("1. THỤ Anh Huy"));
  assert.ok(!text.includes("THỤ Ruby"));
  assert.ok(!text.includes("CƯỜNG VIUU"));
  assert.ok(!text.includes("Thu hồi"));
});

test("Silent chat history STK scanner (Cách 3): parses DM commands, sorts newest-first, extracts photo URLs & handles viettin typo", () => {
  assert.equal(parseScanHistoryStkCommand("quét lịch sử stk"), "bean");
  assert.equal(parseScanHistoryStkCommand("quét lịch sử stk đậu"), "bean");
  assert.equal(parseScanHistoryStkCommand("quét stk 🫘"), "bean");
  assert.equal(parseScanHistoryStkCommand("quét lịch sử stk thụ"), "thu");
  assert.equal(parseScanHistoryStkCommand("quét lịch sử stk tất cả"), "all");
  assert.equal(parseScanHistoryStkCommand("chào em"), null);

  // VietinBank common spelling typos ("viettin", "vtb") + dot-separated / trailing punctuation STK
  const viettin = parseCustomerBankAccountFromPinnedText("101868686868 viettin NGUYEN THI LAN");
  assert.ok(viettin);
  assert.equal(viettin.bankCode, "ICB");
  assert.equal(viettin.accountNumber, "101868686868");

  const vtb = parseCustomerBankAccountFromPinnedText("101899998888 vtb");
  assert.ok(vtb);
  assert.equal(vtb.bankCode, "ICB");

  const dotted = parseCustomerBankAccountFromPinnedText("0917.737.282 MB bank");
  assert.ok(dotted);
  assert.equal(dotted.bankCode, "MB");
  assert.equal(dotted.accountNumber, "0917737282");

  const trailingPeriod = parseCustomerBankAccountFromPinnedText("0917737282. MB bank");
  assert.ok(trailingPeriod);
  assert.equal(trailingPeriod.accountNumber, "0917737282");

  // Still rejects money amounts ("500.000 MB") and dates ("29.11.2026 MB")!
  assert.equal(parseCustomerBankAccountFromPinnedText("500.000 MB"), null);
  assert.equal(parseCustomerBankAccountFromPinnedText("29.11.2026 MB"), null);

  // DB history fallback: ADMIN CK outgoing bill & Bigo bean receipt "Cách thanh toán"
  const db = new AppDatabase(":memory:");
  try {
    const ledger = new LedgerService(db);
    const config = new ConfigService(db);
    const bigo = new BigoService(db, ledger, config);
    const gBean = ledger.upsertGroup({ zaloGroupId: "bean-db-1", name: "🫘 Khách Cũ", isActive: true });
    bigo.createOrderFromBill({
      group: gBean,
      senderZaloId: "cust-1",
      senderName: "Khách Cũ",
      imagePath: null,
      imageHash: "h-bigo-1",
      parsedAI: {
        documentType: "bigo_bean_withdraw",
        isTransferBill: false,
        transferStatus: "unknown",
        amount: null,
        currency: "USD",
        bankName: "Vietcombank",
        senderName: null,
        senderAccount: null,
        receiverName: "TRAN THI THAO",
        receiverAccount: "0111000155595",
        receiverBank: "Vietcombank",
        transactionCode: null,
        transferTime: "2026-11-25 11:37:01",
        memo: null,
        bigoId: "Co68",
        beansAmount: 21420,
        usdAmount: 102,
        bigoResellerName: "HỒ LY",
        bigoOrderStatus: "under_review",
        confidence: 0.95,
        reasoning: "Bill rút đậu",
      },
    });
    // MUST NEVER extract STK from Bigo bean withdrawal receipt ("Cách thanh toán")!
    assert.equal(
      ledger.findLatestPayoutStkFromDbHistory(gBean.id, new Set(["9999999999"])),
      null
    );

    // Masked outgoing bill is skipped too!
    ledger.createTransferBill({
      groupId: gBean.id,
      direction: "outgoing",
      senderZaloId: "adm",
      senderName: "ADM",
      amount: 1_000_000,
      bankName: "MB",
      receiverBankRaw: "ACB",
      receiverAccountRaw: "***2999",
      receiverNameRaw: "MASKED",
      imageHash: "h-mask",
      confidence: 0.95,
      status: "approved",
    });
    assert.equal(ledger.findLatestPayoutStkFromDbHistory(gBean.id, new Set()), null);

    ledger.createTransferBill({
      groupId: gBean.id,
      direction: "outgoing",
      senderZaloId: "adm",
      senderName: "ADM",
      amount: 2_000_000,
      bankName: "MB",
      receiverBankRaw: "ACB",
      receiverAccountRaw: "259362999",
      receiverNameRaw: "HA KIM NHAN",
      imageHash: "h-real",
      confidence: 0.95,
      status: "approved",
    });
    const fromAdminBill = ledger.findLatestPayoutStkFromDbHistory(gBean.id, new Set());
    assert.ok(fromAdminBill);
    assert.equal(fromAdminBill.source, "admin_bill");
    assert.equal(fromAdminBill.bankCode, "ACB");
    assert.equal(fromAdminBill.accountNumber, "259362999");
    assert.equal(fromAdminBill.accountName, "HA KIM NHAN");
  } finally {
    db.close();
  }

  // Newest-first sorting guarantees latest STK wins over older STK
  const sorted = sortHistoryMessagesNewestFirst([
    { data: { ts: "1700000001000", msgId: "1", content: "0911111111 MB" } },
    { data: { ts: "1700000009000", msgId: "3", content: "0922222222 ACB" } },
    { data: { ts: "1700000005000", msgId: "2", content: "hello" } },
  ]);
  assert.equal(sorted[0].data.msgId, "3");
  assert.equal(sorted[2].data.msgId, "1");

  // Photo URL extractor from CloudMessage attachment
  const photoUrl = extractPhotoUrlFromHistoryMessage({
    data: {
      msgType: "chat.photo",
      content: {
        href: "https://f10-zpg-r.zdn.vn/vietqr_card.jpg",
        thumb: "https://f10-zpg-r.zdn.vn/vietqr_thumb.jpg",
      },
    },
  });
  assert.equal(photoUrl, "https://f10-zpg-r.zdn.vn/vietqr_card.jpg");
});

test("Special PO USD import group (CTV Tùng Nhi Ck): open @Bot rate po / add po, PingPong screenshot OCR flow, exact format & non-PO group isolation", async () => {
  // 0. Special PO group name matcher includes both "CTV Tùng Nhi Ck" and "Ctv Test" (exact)
  assert.equal(isPoSpecialGroupName("CTV Tùng Nhi Ck"), true);
  assert.equal(isPoSpecialGroupName("Ctv Test"), true);
  assert.equal(isPoSpecialGroupName("CTV Test"), true);
  assert.equal(isPoSpecialGroupName("CTV TESTTTT"), false);
  assert.equal(isPoSpecialGroupName("CTV Bình Thường"), false);

  // 1. Parser checks
  assert.deepEqual(parseCtvCommand("@Bot rate po 26350"), { type: "set_po_rate", rate: 26_350 });
  assert.deepEqual(parseCtvCommand("@Hồ Ly rate Po 26,350"), { type: "set_po_rate", rate: 26_350 });
  assert.deepEqual(parseCtvCommand("@bot rate po 26.35"), { type: "set_po_rate", rate: 26_350 });
  assert.equal(parseCtvCommand("rate po 26350"), null); // strictly requires @Bot!

  assert.deepEqual(parseCtvCommand("@bot add po 6415"), {
    type: "add_po",
    usdAmount: 6415,
    rateOverride: null,
    note: "",
  });
  assert.deepEqual(parseCtvCommand("@Hồ Ly add po 54,674.00"), {
    type: "add_po",
    usdAmount: 54674,
    rateOverride: null,
    note: "",
  });
  assert.deepEqual(parseCtvCommand("@Bot add po 6415.5"), {
    type: "add_po",
    usdAmount: 6415.5,
    rateOverride: null,
    note: "",
  });
  assert.deepEqual(parseCtvCommand("@Bot add po 6415*26400"), {
    type: "add_po",
    usdAmount: 6415,
    rateOverride: 26_400,
    note: "",
  });
  assert.deepEqual(parseCtvCommand("@Bot add po 6415 26400 bill 2"), {
    type: "add_po",
    usdAmount: 6415,
    rateOverride: 26_400,
    note: "bill 2",
  });
  assert.equal(parseCtvCommand("add po 6415"), null); // strictly requires @Bot!
  assert.deepEqual(parseCtvCommand("@Bot tru po 100"), {
    type: "sub_po",
    usdAmount: 100,
    rateOverride: null,
    note: "",
  });

  const db = new AppDatabase(":memory:");
  const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-po-test-"));
  try {
    const config = new ConfigService(db);
    const ledger = new LedgerService(db);
    const parser = new GeminiBillParser(config);
    const processor = new MessageProcessor(ledger, config, parser, tempUploads);

    ledger.upsertAdmin({ zaloUserId: "u-tung", displayName: "Nguyễn Duy Tùng", role: "owner" });

    const gPo = ledger.upsertGroup({
      zaloGroupId: "4746445369296510183",
      name: "CTV Tùng Nhi Ck",
      isActive: true,
    });
    const gOther = ledger.upsertGroup({
      zaloGroupId: "9999999999999999999",
      name: "CTV Bình Thường",
      isActive: true,
    });

    // 2. Non-admin member in "CTV Tùng Nhi Ck" sets PO rate -> ALLOWED & EXACT reply!
    const rateRes = await processor.handleTextMessage({
      group: gPo,
      senderZaloId: "u-member-1",
      senderName: "Đối Tác Đô",
      text: "@Bot rate po 26350",
    });
    assert.equal(rateRes.unauthorized, undefined);
    assert.equal(rateRes.replyText, "rate Po đã sét: 26350");
    let freshPo = ledger.getGroupById(gPo.id)!;
    assert.equal(freshPo.poRate, 26_350);

    // 3. Non-admin member runs "@bot add po 6415" -> ALLOWED & EXACT 2-line format!
    const addPoRes = await processor.handleTextMessage({
      group: freshPo,
      senderZaloId: "u-member-2",
      senderName: "Nhân Viên Đô",
      text: "@bot add po 6415",
    });
    assert.equal(
      addPoRes.replyText,
      "Po: 6415*26350: +169,035,250 đ\nDư: 169,035,250 đ"
    );
    assert.equal(ledger.getCurrentBalance(freshPo.id), 169_035_250);

    // 4. Owner sets balance to 2,050,413,118 đ -> then PingPong 54,674.00 USD screenshot matches EXACT user spec!
    ledger.setTargetBalance({
      groupId: freshPo.id,
      targetBalance: 2_050_413_118,
      note: "Mốc test PO",
      createdByZaloId: "u-tung",
      createdByName: "Nguyễn Duy Tùng",
    });
    freshPo = ledger.getGroupById(gPo.id)!;

    const pingPong54674: ParsedBillAI = {
      documentType: "po_usd_transfer",
      isTransferBill: false,
      transferStatus: "success",
      amount: null,
      currency: "USD",
      bankName: "PingPong",
      senderName: null,
      senderAccount: null,
      receiverName: "LÊ THỊ NGỌC ÁNH",
      receiverAccount: "8522604270712533119",
      receiverBank: "PingPong",
      transactionCode: "8522604270712533119", // simulate AI echoing PingPong Client ID -> must be sanitized!
      transferTime: null,
      memo: null,
      bigoId: null,
      beansAmount: null,
      usdAmount: 54674,
      bigoResellerName: null,
      bigoOrderStatus: null,
      confidence: 0.98,
      reasoning: "Ảnh PingPong Payment submitted 54,674.00 USD.",
    };

    const img54674 = await processor.handleImageMessage({
      group: freshPo,
      senderZaloId: "u-member-1",
      senderName: "Đối Tác Đô",
      imageBuffer: Buffer.from("pingpong-img-54674"),
      preParsed: pingPong54674,
    });
    assert.equal(
      img54674.replyText,
      "Po: 54674*26350: +1,440,659,900 đ\nDư: 3,491,073,018 đ"
    );
    assert.equal(ledger.getCurrentBalance(freshPo.id), 3_491_073_018);
    assert.equal(img54674.bill?.transactionCode, null); // static PingPong Client ID sanitized!

    // 5. Resending the exact same screenshot -> blocked as duplicate!
    const dupImg = await processor.handleImageMessage({
      group: freshPo,
      senderZaloId: "u-member-1",
      senderName: "Đối Tác Đô",
      imageBuffer: Buffer.from("pingpong-img-54674"),
      preParsed: pingPong54674,
    });
    assert.ok(dupImg.replyText?.includes("Ảnh bill này đã được cộng trước đó"));
    assert.equal(ledger.getCurrentBalance(freshPo.id), 3_491_073_018);

    // 6. Second PingPong screenshot (3,391.00 USD) to same recipient Client ID -> succeeds!
    const img3391 = await processor.handleImageMessage({
      group: freshPo,
      senderZaloId: "u-member-1",
      senderName: "Đối Tác Đô",
      imageBuffer: Buffer.from("pingpong-img-3391"),
      preParsed: {
        ...pingPong54674,
        usdAmount: 3391,
      },
    });
    assert.equal(
      img3391.replyText,
      "Po: 3391*26350: +89,352,850 đ\nDư: 3,580,425,868 đ"
    );
    assert.equal(ledger.getCurrentBalance(freshPo.id), 3_580_425_868);

    // 7. Admin-only sub_po ("@Bot tru po 100") blocked for non-admin, allowed for Owner!
    const nonAdminSub = await processor.handleTextMessage({
      group: freshPo,
      senderZaloId: "u-member-1",
      senderName: "Đối Tác Đô",
      text: "@Bot tru po 100",
    });
    assert.equal(nonAdminSub.unauthorized, true);
    assert.equal(ledger.getCurrentBalance(freshPo.id), 3_580_425_868);

    const ownerSub = await processor.handleTextMessage({
      group: freshPo,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot tru po 100",
    });
    assert.equal(
      ownerSub.replyText,
      "Trừ Po: 100*26350: -2,635,000 đ\nDư: 3,577,790,868 đ"
    );

    // 8. Isolation: non-PO group strictly blocks non-admin rate po / add po and silently ignores PingPong images!
    const otherRate = await processor.handleTextMessage({
      group: gOther,
      senderZaloId: "u-stranger",
      senderName: "Khách Khác",
      text: "@Bot rate po 26350",
    });
    assert.equal(otherRate.unauthorized, true);

    const otherAdd = await processor.handleTextMessage({
      group: gOther,
      senderZaloId: "u-stranger",
      senderName: "Khách Khác",
      text: "@Bot add po 6415",
    });
    assert.equal(otherAdd.unauthorized, true);

    const otherImg = await processor.handleImageMessage({
      group: gOther,
      senderZaloId: "u-stranger",
      senderName: "Khách Khác",
      imageBuffer: Buffer.from("pingpong-other-group"),
      preParsed: pingPong54674,
    });
    assert.equal(otherImg.ignored, true);
    assert.equal(otherImg.replyText, null);
    assert.equal(ledger.getCurrentBalance(gOther.id), 0);
  } finally {
    db.close();
    fs.rmSync(tempUploads, { recursive: true, force: true });
  }
});

test("PO per-order VietQR generator (CTV Tùng Nhi Ck): Cases 1, 2, 3, multi-order, Napas 500M split, Zalo quotes & safety guards", async () => {
  // 1. Deterministic parser checks on exact user examples
  const ex1 = parsePoSingleMessageOrders(
    "1020038594 - Nguyễn Văn An - Vietcombank: 15,045,000đ (15045000)"
  );
  assert.equal(ex1.length, 1);
  assert.equal(ex1[0].bank.bankCode, "VCB");
  assert.equal(ex1[0].bank.accountNumber, "1020038594");
  assert.equal(ex1[0].bank.accountName, "NGUYEN VAN AN");
  assert.equal(ex1[0].amountVnd, 15_045_000);

  const ex2 = parsePoSingleMessageOrders("0988998636 lp bank \nMai Tien Thinh\n300tr");
  assert.equal(ex2.length, 1);
  assert.equal(ex2[0].bank.bankCode, "LPB");
  assert.equal(ex2[0].bank.bankName, "LPBank");
  assert.equal(ex2[0].bank.accountNumber, "0988998636");
  assert.equal(ex2[0].bank.accountName, "MAI TIEN THINH");
  assert.equal(ex2[0].amountVnd, 300_000_000);

  // Reversed: bare integer amount first, STK second
  const ex3 = parsePoSingleMessageOrders("15045000\n0988998636 lp bank\nMai Tien Thinh");
  assert.equal(ex3.length, 1);
  assert.equal(ex3[0].bank.bankCode, "LPB");
  assert.equal(ex3[0].bank.accountNumber, "0988998636");
  assert.equal(ex3[0].amountVnd, 15_045_000);

  // Multi-order message (2 stacked one-line orders)
  const multi = parsePoSingleMessageOrders(
    "1020038594 - Nguyễn Văn An - Vietcombank: 15,045,000đ (15045000)\n0988998636 - Mai Tien Thinh - LPBank: 300tr"
  );
  assert.equal(multi.length, 2);
  assert.equal(multi[0].amountVnd, 15_045_000);
  assert.equal(multi[1].amountVnd, 300_000_000);

  // Standalone amount parser & anti-false-positive guards (USD 6415/54674, rate 26350, STKs rejected!)
  assert.equal(parsePoStandaloneAmountMessage("300tr"), 300_000_000);
  assert.equal(parsePoStandaloneAmountMessage("15tr045"), 15_045_000);
  assert.equal(parsePoStandaloneAmountMessage("15,045,000đ (15045000)"), 15_045_000);
  assert.equal(parsePoStandaloneAmountMessage("15045000"), 15_045_000);
  assert.equal(parsePoStandaloneAmountMessage("bắn 1.2 tỷ"), 1_200_000_000);
  assert.equal(parsePoStandaloneAmountMessage("6415"), null);
  assert.equal(parsePoStandaloneAmountMessage("54674"), null);
  assert.equal(parsePoStandaloneAmountMessage("26350"), null);
  assert.equal(parsePoStandaloneAmountMessage("0988998636"), null);
  assert.equal(parsePoStandaloneAmountMessage("1020038594"), null);

  // Napas 247 >= 500M auto-split
  assert.deepEqual(splitVndForNapas247(300_000_000), [300_000_000]);
  assert.deepEqual(splitVndForNapas247(500_000_000), [250_000_000, 250_000_000]);
  assert.deepEqual(splitVndForNapas247(600_000_000), [300_000_000, 300_000_000]);
  const bil = splitVndForNapas247(1_000_000_000);
  assert.equal(
    bil.reduce((a, b) => a + b, 0),
    1_000_000_000
  );
  assert.ok(bil.every((c) => c > 0 && c <= 499_999_999));

  const db = new AppDatabase(":memory:");
  const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-po-order-qr-"));
  try {
    const config = new ConfigService(db);
    const ledger = new LedgerService(db);
    const parser = new GeminiBillParser(config);
    const processor = new MessageProcessor(ledger, config, parser, tempUploads);

    ledger.upsertAdmin({ zaloUserId: "u-tung", displayName: "Nguyễn Duy Tùng", role: "owner" });
    ledger.createOwnerBank({
      bankName: "Techcombank",
      accountName: "NGUYEN DUY TUNG",
      accountNumber: "19036868686868",
      isActive: true,
    });

    const gPo = ledger.upsertGroup({
      zaloGroupId: "4746445369296510183",
      name: "CTV Tùng Nhi Ck",
      isActive: true,
    });
    const gNormal = ledger.upsertGroup({
      zaloGroupId: "8888888888888888888",
      name: "CTV Khác",
      isActive: true,
    });

    // Case 1A: Single message STK + Amount (anh's exact Vietcombank example) -> generates exact VietQR, 0 ledger deduction!
    const r1 = await processor.handleTextMessage({
      group: gPo,
      senderZaloId: "u-client-1",
      senderName: "Khách PO",
      text: "1020038594 - Nguyễn Văn An - Vietcombank: 15,045,000đ (15045000)",
      skipRemoteQr: true,
    });
    assert.ok(r1.replyText?.includes("15,045,000 đ"));
    assert.ok(r1.replyText?.includes("Vietcombank — 1020038594 (NGUYEN VAN AN)"));
    assert.ok(r1.attachmentPath && fs.existsSync(r1.attachmentPath));
    const decodedR1 = await decodeVietQrFromImageBuffer(fs.readFileSync(r1.attachmentPath!));
    assert.equal(decodedR1?.bankCode, "VCB");
    assert.equal(decodedR1?.accountNumber, "1020038594");
    assert.equal(decodedR1?.embeddedAmountVnd, 15_045_000);
    assert.equal(ledger.getCurrentBalance(gPo.id), 0); // NEVER deducts ledger on QR creation!

    // Case 1A-2 (Exact screenshot regression): "48tr450k stk 6311127336 bidv nguyen phuong nam" (compound million+k!)
    const rBidvCompound = await processor.handleTextMessage({
      group: gPo,
      senderZaloId: "u-trang",
      senderName: "Trần Huyền Trang",
      text: "48tr450k stk 6311127336 bidv nguyen phuong nam",
      skipRemoteQr: true,
    });
    assert.ok(rBidvCompound.replyText?.includes("48,450,000 đ"));
    assert.ok(rBidvCompound.replyText?.includes("BIDV — 6311127336 (NGUYEN PHUONG NAM)"));
    assert.ok(rBidvCompound.attachmentPath && fs.existsSync(rBidvCompound.attachmentPath));
    const decodedBidv = await decodeVietQrFromImageBuffer(fs.readFileSync(rBidvCompound.attachmentPath!));
    assert.equal(decodedBidv?.bankCode, "BIDV");
    assert.equal(decodedBidv?.accountNumber, "6311127336");
    assert.equal(decodedBidv?.embeddedAmountVnd, 48_450_000);
    assert.equal(ledger.getCurrentBalance(gPo.id), 0);

    // Additional compound Vietnamese amounts & 6-digit STK safety guard!
    assert.equal(parsePoStandaloneAmountMessage("48tr450k"), 48_450_000);
    assert.equal(parsePoStandaloneAmountMessage("48tr50k"), 48_050_000);
    assert.equal(parsePoStandaloneAmountMessage("48tr5k"), 48_005_000);
    assert.equal(parsePoStandaloneAmountMessage("48 tr 450.000"), 48_450_000);
    assert.equal(parsePoStandaloneAmountMessage("1ty200tr500k"), 1_200_500_000);
    assert.equal(parseVietnameseNumber("48tr450k"), 48_450_000);
    const shortStkGuard = parsePoSingleMessageOrders("48tr 888999 mb nguyen van a");
    assert.equal(shortStkGuard.length, 1);
    assert.equal(shortStkGuard[0].bank.accountNumber, "888999");
    assert.equal(shortStkGuard[0].amountVnd, 48_000_000);

    // Case 1A-3 (Exact screenshot regression): "VP\n0967888967\nNGUYEN KHAC TAM\n\n45.824.000" (2-letter bank alias + blank line!)
    const rVpShort = await processor.handleTextMessage({
      group: gPo,
      senderZaloId: "u-trang",
      senderName: "Trần Huyền Trang",
      text: "VP\n0967888967\nNGUYEN KHAC TAM\n\n45.824.000",
      skipRemoteQr: true,
    });
    assert.ok(rVpShort.replyText?.includes("45,824,000 đ"));
    assert.ok(rVpShort.replyText?.includes("VPBank — 0967888967 (NGUYEN KHAC TAM)"));
    assert.ok(rVpShort.attachmentPath && fs.existsSync(rVpShort.attachmentPath));
    const decodedVp = await decodeVietQrFromImageBuffer(fs.readFileSync(rVpShort.attachmentPath!));
    assert.equal(decodedVp?.bankCode, "VPB");
    assert.equal(decodedVp?.accountNumber, "0967888967");
    assert.equal(decodedVp?.embeddedAmountVnd, 45_824_000);
    assert.equal(ledger.getCurrentBalance(gPo.id), 0);

    // Also verify TP & LP 2-letter aliases work cleanly
    const tpOrder = parsePoSingleMessageOrders("TP\n0912345678\nLE VAN B\n12tr");
    assert.equal(tpOrder.length, 1);
    assert.equal(tpOrder[0].bank.bankCode, "TPB");
    assert.equal(tpOrder[0].amountVnd, 12_000_000);
    const lpOrder = parsePoSingleMessageOrders("LP\n0988998636\nMAI TIEN THINH\n30tr");
    assert.equal(lpOrder.length, 1);
    assert.equal(lpOrder[0].bank.bankCode, "LPB");
    assert.equal(lpOrder[0].amountVnd, 30_000_000);

    // Case 1B: >= 500M auto-split (600tr -> 2 QRs of 300tr each)
    const rSplit = await processor.handleTextMessage({
      group: gPo,
      senderZaloId: "u-client-1",
      senderName: "Khách PO",
      text: "0988998636 lp bank\nMai Tien Thinh\n600tr",
      skipRemoteQr: true,
    });
    assert.ok(rSplit.replyText?.includes("300,000,000 đ (QR 1/2 • Tổng 600,000,000 đ)"));
    assert.equal(rSplit.extraReplies?.length, 1);
    assert.ok(
      rSplit.extraReplies?.[0].replyText.includes("300,000,000 đ (QR 2/2 • Tổng 600,000,000 đ)")
    );
    assert.ok(rSplit.extraReplies?.[0].attachmentPath && fs.existsSync(rSplit.extraReplies[0].attachmentPath!));

    // Case 2A: Split 2 messages — Amount first ("300tr"), then STK ("0988998636 lp bank\nMai Tien Thinh")
    const r2a1 = await processor.handleTextMessage({
      group: gPo,
      senderZaloId: "u-client-2",
      senderName: "Khách 2",
      text: "300tr",
      sourceMessageId: "msg-amt-2a",
      skipRemoteQr: true,
    });
    assert.equal(r2a1.replyText, null);
    const r2a2 = await processor.handleTextMessage({
      group: gPo,
      senderZaloId: "u-client-2",
      senderName: "Khách 2",
      text: "0988998636 lp bank\nMai Tien Thinh",
      sourceMessageId: "msg-stk-2a",
      skipRemoteQr: true,
    });
    assert.ok(r2a2.replyText?.includes("300,000,000 đ"));
    assert.ok(r2a2.replyText?.includes("LPBank — 0988998636 (MAI TIEN THINH)"));
    assert.ok(r2a2.attachmentPath && fs.existsSync(r2a2.attachmentPath));

    // Case 2B: Split 2 messages — STK first, then Amount (AND non-admin "ck 250tr" works too!)
    const r2b1 = await processor.handleTextMessage({
      group: gPo,
      senderZaloId: "u-client-3",
      senderName: "Khách 3",
      text: "1020038594 Vietcombank\nNguyen Van An",
      sourceMessageId: "msg-stk-2b",
      skipRemoteQr: true,
    });
    assert.equal(r2b1.replyText, null);
    const r2b2 = await processor.handleTextMessage({
      group: gPo,
      senderZaloId: "u-client-3",
      senderName: "Khách 3",
      text: "ck 250tr",
      skipRemoteQr: true,
    });
    assert.ok(r2b2.replyText?.includes("250,000,000 đ"));
    assert.ok(r2b2.replyText?.includes("Vietcombank — 1020038594"));
    assert.equal(ledger.getCurrentBalance(gPo.id), 0); // non-admin "ck 250tr" generated QR, did NOT credit ledger!

    // Case 2C: Cross-sender within 90s (User A posts STK, User B posts amount)
    const rCross1 = await processor.handleTextMessage({
      group: gPo,
      senderZaloId: "u-partner-a",
      senderName: "Partner A",
      text: "259362999 ACB HA KIM NHAN",
      sourceMessageId: "msg-cross-stk",
      skipRemoteQr: true,
    });
    assert.equal(rCross1.replyText, null);
    const rCross2 = await processor.handleTextMessage({
      group: gPo,
      senderZaloId: "u-partner-b",
      senderName: "Partner B",
      text: "50tr",
      skipRemoteQr: true,
    });
    assert.ok(rCross2.replyText?.includes("50,000,000 đ"));
    assert.ok(rCross2.replyText?.includes("ACB — 259362999 (HA KIM NHAN)"));

    // Case 2D: Zalo Quote Reply to older STK message
    const rQuote = await processor.handleTextMessage({
      group: gPo,
      senderZaloId: "u-client-3",
      senderName: "Khách 3",
      text: "88tr",
      quotedMessage: { msgId: "msg-stk-2b", text: "1020038594 Vietcombank\nNguyen Van An" },
      skipRemoteQr: true,
    });
    assert.ok(rQuote.replyText?.includes("88,000,000 đ"));
    assert.ok(rQuote.replyText?.includes("Vietcombank — 1020038594"));

    // Case 3: Real Static VietQR PNG + Amount (Amount -> QR, QR -> Amount, QR with caption, Quote reply to QR!)
    const staticQrFile = await generateVietQrPngFile({
      uploadsDir: tempUploads,
      bankCodeOrBin: "ACB",
      bankName: "ACB",
      accountNumber: "259362999",
      accountName: "HA KIM NHAN",
      skipRemote: true,
    });
    const staticQrBuf = fs.readFileSync(staticQrFile.filePath);
    const nonBillParsed: ParsedBillAI = {
      documentType: "none",
      isTransferBill: false,
      transferStatus: "unknown",
      amount: null,
      currency: "VND",
      bankName: "ACB",
      senderName: null,
      senderAccount: null,
      receiverName: "HA KIM NHAN",
      receiverAccount: "259362999",
      receiverBank: "ACB",
      transactionCode: null,
      transferTime: null,
      memo: null,
      bigoId: null,
      beansAmount: null,
      usdAmount: null,
      bigoResellerName: null,
      bigoOrderStatus: null,
      confidence: 0.95,
      reasoning: "Thẻ mã QR nhận tiền ACB.",
    };

    // Case 3A: Amount ("120tr") -> QR Photo -> emits 120M VietQR PNG!
    const r3a1 = await processor.handleTextMessage({
      group: gPo,
      senderZaloId: "u-qr-1",
      senderName: "Khách QR",
      text: "120tr",
      skipRemoteQr: true,
    });
    assert.equal(r3a1.replyText, null);
    const r3a2 = await processor.handleImageMessage({
      group: gPo,
      senderZaloId: "u-qr-1",
      senderName: "Khách QR",
      imageBuffer: staticQrBuf,
      sourceMessageId: "msg-qr-3a",
      preParsed: nonBillParsed,
      skipRemoteQr: true,
    });
    assert.ok(r3a2.replyText?.includes("120,000,000 đ"));
    assert.ok(r3a2.replyText?.includes("ACB — 259362999 (HA KIM NHAN)"));
    assert.ok(r3a2.attachmentPath && fs.existsSync(r3a2.attachmentPath));
    const decoded3a = await decodeVietQrFromImageBuffer(fs.readFileSync(r3a2.attachmentPath!));
    assert.equal(decoded3a?.bankCode, "ACB");
    assert.equal(decoded3a?.accountNumber, "259362999");
    assert.equal(decoded3a?.embeddedAmountVnd, 120_000_000);

    // Case 3B: QR Photo FIRST (silent buffer!) -> Amount ("45,500,000") -> emits 45.5M VietQR PNG!
    const r3b1 = await processor.handleImageMessage({
      group: gPo,
      senderZaloId: "u-qr-2",
      senderName: "Khách QR 2",
      imageBuffer: staticQrBuf,
      sourceMessageId: "msg-qr-3b",
      preParsed: nonBillParsed,
      skipRemoteQr: true,
    });
    assert.equal(r3b1.replyText, null);
    const r3b2 = await processor.handleTextMessage({
      group: gPo,
      senderZaloId: "u-qr-2",
      senderName: "Khách QR 2",
      text: "45,500,000",
      skipRemoteQr: true,
    });
    assert.ok(r3b2.replyText?.includes("45,500,000 đ"));
    assert.ok(r3b2.replyText?.includes("ACB — 259362999 (HA KIM NHAN)"));
    assert.ok(r3b2.attachmentPath && fs.existsSync(r3b2.attachmentPath));

    // Case 3C: QR Photo WITH caption ("75tr") -> immediate 75M VietQR PNG!
    const r3c = await processor.handleImageMessage({
      group: gPo,
      senderZaloId: "u-qr-3",
      senderName: "Khách QR 3",
      imageBuffer: staticQrBuf,
      caption: "75tr",
      preParsed: nonBillParsed,
      skipRemoteQr: true,
    });
    assert.ok(r3c.replyText?.includes("75,000,000 đ"));
    assert.ok(r3c.attachmentPath && fs.existsSync(r3c.attachmentPath));

    // Case 3D: Reply (quote) to earlier QR Photo ("msg-qr-3b") with "99tr" -> immediate 99M VietQR PNG!
    const r3d = await processor.handleTextMessage({
      group: gPo,
      senderZaloId: "u-qr-2",
      senderName: "Khách QR 2",
      text: "99tr",
      quotedMessage: { msgId: "msg-qr-3b" },
      skipRemoteQr: true,
    });
    assert.ok(r3d.replyText?.includes("99,000,000 đ"));
    assert.ok(r3d.replyText?.includes("ACB — 259362999"));

    // Safety guard 1: Owner bank account NEVER generates payout QR
    const rOwnerBank = await processor.handleTextMessage({
      group: gPo,
      senderZaloId: "u-client-1",
      senderName: "Khách PO",
      text: "19036868686868 Techcombank 50tr",
      skipRemoteQr: true,
    });
    assert.equal(rOwnerBank.replyText, null);

    // Safety guard 2: Non-PO group NEVER triggers PO per-order QR
    const rOtherGroup = await processor.handleTextMessage({
      group: gNormal,
      senderZaloId: "u-client-1",
      senderName: "Khách Khác",
      text: "0988998636 lp bank\nMai Tien Thinh\n300tr",
      skipRemoteQr: true,
    });
    assert.equal(rOtherGroup.replyText, null);
    assert.equal(rOtherGroup.ignored, true);

    // Safety guard 3: Owner ADM running "ck 50tr" (without STK) STILL works as normal manual credit!
    const rAdminCk = await processor.handleTextMessage({
      group: gPo,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "ck 50tr",
      skipRemoteQr: true,
    });
    assert.ok(rAdminCk.replyText?.includes("NHẬN TIỀN: +50,000,000 đ"));
    assert.equal(ledger.getCurrentBalance(gPo.id), 50_000_000);

    // Regression: Ctv Test WITH legacy thuRate > 0 MUST NOT hijack per-order payout into fixed-STK save!
    const gCtvTestRaw = ledger.upsertGroup({
      zaloGroupId: "1668190084682773023",
      name: "Ctv Test",
      isActive: true,
    });
    const gCtvTest = ledger.updateGroup(gCtvTestRaw.id, { thuRate: 320, thuMode: "credit" })!;
    const rExactScreenshot = await processor.handleTextMessage({
      group: gCtvTest,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "TCB - NGUYEN BA HIEP - 19050302 727013 : 780,000đ (780000)",
      skipRemoteQr: true,
    });
    assert.ok(!rExactScreenshot.replyText?.includes("STK nhận tiền"));
    assert.ok(rExactScreenshot.replyText?.includes("780,000 đ"));
    assert.ok(
      rExactScreenshot.replyText?.includes("Techcombank — 19050302727013 (NGUYEN BA HIEP)")
    );
    assert.ok(rExactScreenshot.attachmentPath && fs.existsSync(rExactScreenshot.attachmentPath));
    const decodedTcb = await decodeVietQrFromImageBuffer(
      fs.readFileSync(rExactScreenshot.attachmentPath!)
    );
    assert.equal(decodedTcb?.bankCode, "TCB");
    assert.equal(decodedTcb?.accountNumber, "19050302727013");
    assert.equal(decodedTcb?.embeddedAmountVnd, 780_000);
    assert.equal(ledger.getGroupById(gCtvTest.id)?.payoutAccountNumber, null);
  } finally {
    db.close();
    fs.rmSync(tempUploads, { recursive: true, force: true });
  }
});

test("24/7 disk housekeeping: prunes >30d approved receipt images, protects pending/fresh receipts, preserves DB & SHA-256 anti-dup, prunes >7d QRs & rotates backups", () => {
  const db = new AppDatabase(":memory:");
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-housekeeping-"));
  const uploadsDir = path.join(tempRoot, "uploads");
  const qrDir = path.join(uploadsDir, "qr");
  const backupsDir = path.join(tempRoot, "backups");
  fs.mkdirSync(qrDir, { recursive: true });
  fs.mkdirSync(backupsDir, { recursive: true });

  try {
    const ledger = new LedgerService(db);
    const g = ledger.upsertGroup({
      zaloGroupId: "z-housekeep-1",
      name: "CTV Housekeeping",
      isActive: true,
    });

    const nowMs = Date.now();
    const old35d = new Date(nowMs - 35 * 24 * 60 * 60_000);
    const fresh5d = new Date(nowMs - 5 * 24 * 60 * 60_000);
    const old10d = new Date(nowMs - 10 * 24 * 60 * 60_000);

    // 1. Approved bill with 35-day-old image -> file MUST be deleted, image_path -> null, BUT amount + imageHash + ledger stay intact!
    const oldApprovedPath = path.join(uploadsDir, "old-approved.jpg");
    fs.writeFileSync(oldApprovedPath, Buffer.alloc(4096, 1));
    fs.utimesSync(oldApprovedPath, old35d, old35d);
    const { bill: approvedBill } = ledger.createTransferBill({
      groupId: g.id,
      direction: "incoming",
      senderZaloId: "u1",
      senderName: "Khách",
      amount: 10_000_000,
      bankName: "VCB",
      imagePath: "old-approved.jpg",
      imageHash: "sha256-old-approved-unique",
      confidence: 0.99,
      status: "approved",
    });

    // 2. Pending bill with 35-day-old image -> MUST BE PROTECTED!
    const oldPendingPath = path.join(uploadsDir, "old-pending.jpg");
    fs.writeFileSync(oldPendingPath, Buffer.alloc(4096, 2));
    fs.utimesSync(oldPendingPath, old35d, old35d);
    ledger.createTransferBill({
      groupId: g.id,
      direction: "incoming",
      senderZaloId: "u1",
      senderName: "Khách",
      amount: 5_000_000,
      bankName: "VCB",
      imagePath: "old-pending.jpg",
      imageHash: "sha256-old-pending",
      confidence: 0.7,
      status: "pending",
    });

    // 3. Approved bill with 5-day-old fresh image -> MUST BE KEPT!
    const freshApprovedPath = path.join(uploadsDir, "fresh-approved.jpg");
    fs.writeFileSync(freshApprovedPath, Buffer.alloc(4096, 3));
    fs.utimesSync(freshApprovedPath, fresh5d, fresh5d);
    ledger.createTransferBill({
      groupId: g.id,
      direction: "incoming",
      senderZaloId: "u1",
      senderName: "Khách",
      amount: 2_000_000,
      bankName: "VCB",
      imagePath: "fresh-approved.jpg",
      imageHash: "sha256-fresh-approved",
      confidence: 0.99,
      status: "approved",
    });

    // 4. VietQR PNGs: 10-day-old deleted, 5-day-old kept
    const oldQrPath = path.join(qrDir, "vietqr-old.png");
    const freshQrPath = path.join(qrDir, "vietqr-fresh.png");
    fs.writeFileSync(oldQrPath, Buffer.alloc(2048, 4));
    fs.writeFileSync(freshQrPath, Buffer.alloc(2048, 5));
    fs.utimesSync(oldQrPath, old10d, old10d);
    fs.utimesSync(freshQrPath, fresh5d, fresh5d);

    // 5. 18 backup DB files -> newest 15 kept, oldest 3 pruned
    for (let i = 1; i <= 18; i++) {
      const p = path.join(backupsDir, `before-hotfix-${String(i).padStart(2, "0")}.db`);
      fs.writeFileSync(p, Buffer.alloc(1024, i));
      const ts = new Date(nowMs - (20 - i) * 60_000);
      fs.utimesSync(p, ts, ts);
    }

    const res = ledger.runPeriodicMaintenance({
      uploadsDir,
      backupsDir,
      receiptRetentionDays: 30,
      qrRetentionDays: 7,
      maxBackups: 15,
      nowMs,
    });

    assert.equal(res.prunedReceiptImages, 1);
    assert.equal(res.prunedQrImages, 1);
    assert.equal(res.prunedBackups, 3);
    assert.equal(res.freedBytes, 4096 + 2048 + 3 * 1024);

    // Disk assertions
    assert.equal(fs.existsSync(oldApprovedPath), false);
    assert.equal(fs.existsSync(oldPendingPath), true);
    assert.equal(fs.existsSync(freshApprovedPath), true);
    assert.equal(fs.existsSync(oldQrPath), false);
    assert.equal(fs.existsSync(freshQrPath), true);
    assert.equal(fs.readdirSync(backupsDir).filter((f) => f.endsWith(".db")).length, 15);
    assert.equal(fs.existsSync(path.join(backupsDir, "before-hotfix-01.db")), false);
    assert.equal(fs.existsSync(path.join(backupsDir, "before-hotfix-18.db")), true);

    // DB ledger + anti-duplicate SHA-256 MUST stay 100% preserved even after image file is freed!
    assert.equal(ledger.getCurrentBalance(g.id), 12_000_000);
    const dupHit = ledger.findDuplicateBill(g.id, { imageHash: "sha256-old-approved-unique" });
    assert.equal(dupHit?.id, approvedBill.id);
    assert.equal(dupHit?.imagePath, null);
  } finally {
    db.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("Strict QR scope (Ctv Minh Thư 490 regression): NEVER generate fixed payout QR on non-Thụ/non-🫘 CTV groups or for Owner accounts, and startup migration cleans legacy wrong STKs", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-ctv-no-qr-"));
  const dbPath = path.join(tempRoot, "test.db");
  const uploadsDir = path.join(tempRoot, "uploads");
  fs.mkdirSync(uploadsDir, { recursive: true });

  let db = new AppDatabase(dbPath);
  try {
    const ledger = new LedgerService(db);
    const config = new ConfigService(db);
    const parser = new GeminiBillParser(config);
    const processor = new MessageProcessor(ledger, config, parser, uploadsDir);

    ledger.upsertAdmin({ zaloUserId: "u-tung", displayName: "Nguyễn Duy Tùng", role: "owner" });

    // 1. Reproduce exact screenshot: "Ctv Minh Thư 490" with legacy thuRate > 0 AND Owner's MB STK saved!
    const ctvRaw = ledger.upsertGroup({
      zaloGroupId: "6042100575001266656",
      name: "Ctv Minh Thư 490",
      isActive: true,
    });
    const ctvWithLegacyThu = ledger.updateGroup(ctvRaw.id, {
      thuRate: 320,
      thuMode: "credit",
      payoutBankCode: "MB",
      payoutBankName: "MB Bank",
      payoutAccountNumber: "2720106899999",
      payoutAccountName: "NGUYEN DUY TUNG",
    })!;

    // MUST NEVER generate a QR on "@Hồ Ly dư 55999408" inside Ctv Minh Thư 490!
    const setDuRes = await processor.handleTextMessage({
      group: ctvWithLegacyThu,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Hồ Ly dư 55999408",
    });
    assert.equal(setDuRes.replyText, "Đã set số dư thành: 55.999.408 VNĐ");
    assert.equal(setDuRes.attachmentPath ?? null, null);
    assert.equal(ledger.getCurrentBalance(ctvRaw.id), 55_999_408);

    // 2. Even inside a genuine 🫘 group, NEVER save or generate payout QR for Owner's name ("NGUYEN DUY TUNG") even if owner_bank_accounts is empty!
    const beanGroup = ledger.upsertGroup({
      zaloGroupId: "7777777777777777777",
      name: "🫘 Khách Đậu Test",
      isActive: true,
    });
    const trySaveOwner = await processor.handleTextMessage({
      group: beanGroup,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "2720106899999 MB bank NGUYEN DUY TUNG",
    });
    assert.equal(trySaveOwner.replyText, null);
    assert.equal(ledger.getGroupById(beanGroup.id)?.payoutAccountNumber, null);

    // Force-insert Owner STK into beanGroup to prove generateGroupPayoutQr STILL blocks it!
    const beanWithOwnerStk = ledger.updateGroup(beanGroup.id, {
      payoutBankCode: "MB",
      payoutBankName: "MB Bank",
      payoutAccountNumber: "2720106899999",
      payoutAccountName: "NGUYEN DUY TUNG",
    })!;
    assert.equal(
      await processor.generateGroupPayoutQr(beanWithOwnerStk, 1_000_000, { skipRemote: true }),
      null
    );

    // Also add a legitimate Thụ Kiểu 1 group with real customer STK (MUST be preserved by migration!)
    const thuReal = ledger.upsertGroup({
      zaloGroupId: "5555555555555555555",
      name: "THỤ Ruby",
      isActive: true,
    });
    ledger.updateGroup(thuReal.id, {
      payoutBankCode: "ACB",
      payoutBankName: "ACB",
      payoutAccountNumber: "259362999",
      payoutAccountName: "HA KIM NHAN",
    });

    // 3. Re-run startup migration `migration_clean_non_thu_bean_payout_stk_v1` on reopened DB:
    //    clears Ctv Minh Thư 490 & clears Owner's NGUYEN DUY TUNG from beanGroup, while keeping THỤ Ruby intact!
    db.db.prepare("DELETE FROM settings WHERE key = 'migration_clean_non_thu_bean_payout_stk_v1'").run();
    db.close();

    db = new AppDatabase(dbPath);
    const ledger2 = new LedgerService(db);
    assert.equal(ledger2.getGroupById(ctvRaw.id)?.payoutAccountNumber, null);
    assert.equal(ledger2.getGroupById(beanGroup.id)?.payoutAccountNumber, null);
    assert.equal(ledger2.getGroupById(thuReal.id)?.payoutAccountNumber, "259362999");
  } finally {
    db.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("BCMS auto-relogin: AES-256-GCM encrypted credentials, masking, toggle, loggedOut diagnostics & relogin alerts", () => {
  const db = new AppDatabase(":memory:");
  try {
    const ledger = new LedgerService(db);
    const config = new ConfigService(db);
    const bcms = new BcmsService(db, ledger, config);

    // 1. Default state: auto-relogin enabled, no credentials stored yet
    assert.equal(config.getBcmsAutoRelogin(), true);
    assert.equal(config.getBcmsCredentials(), null);
    assert.equal(config.getPublicSettings().hasBcmsCredentials, false);
    assert.equal(config.getPublicSettings().bcmsUsernameMasked, null);

    // 2. Save credentials -> password MUST be stored encrypted (v1:...) in SQLite, NEVER plaintext!
    config.setBcmsCredentials("testadmin", "Sup3r$ecret#99");
    const rawEnc = db.getSetting("bcms_login_password_enc");
    assert.ok(rawEnc && rawEnc.startsWith("v1:"), "Password must be AES-256-GCM encrypted at rest");
    assert.equal(rawEnc?.includes("Sup3r$ecret#99"), false);

    // Decrypt round-trip & masked public summary
    assert.deepEqual(config.getBcmsCredentials(), {
      username: "testadmin",
      password: "Sup3r$ecret#99",
    });
    const pub = config.getPublicSettings();
    assert.equal(pub.hasBcmsCredentials, true);
    assert.equal(pub.bcmsUsernameMasked, "tes***min");
    assert.equal(pub.bcmsAutoRelogin, true);

    // Toggle auto-relogin off and back on
    config.updateSettings({ bcmsAutoRelogin: false });
    assert.equal(config.getBcmsAutoRelogin(), false);
    config.updateSettings({ bcmsAutoRelogin: true });
    assert.equal(config.getBcmsAutoRelogin(), true);

    // Clear credentials wipes username + ciphertext completely
    config.clearBcmsCredentials();
    assert.equal(config.getBcmsCredentials(), null);
    assert.equal(config.getPublicSettings().hasBcmsCredentials, false);

    // 3. Extension diagnostics detect loggedOut when tab is on /login & record relogin alerts/success
    bcms.recordExtensionHeartbeat({ version: "2.8.9", openPaths: ["/login"] });
    const diagOut = bcms.getExtensionDiagnostics();
    assert.equal(diagOut.loggedOut, true);
    assert.equal(diagOut.hasPendingTab, false);
    assert.equal(diagOut.hasHistoryTab, false);

    bcms.recordReloginAlert("Tự động đăng nhập lại bcms.live thất bại: Sai mật khẩu");
    assert.equal(
      bcms.getExtensionDiagnostics().lastReloginAlert,
      "Tự động đăng nhập lại bcms.live thất bại: Sai mật khẩu"
    );

    bcms.recordReloginAlert(null, true);
    bcms.recordExtensionHeartbeat({
      version: "2.8.9",
      openPaths: ["/fund/request-pending", "/fund/history"],
    });
    const diagOk = bcms.getExtensionDiagnostics();
    assert.equal(diagOk.loggedOut, false);
    assert.equal(diagOk.hasPendingTab, true);
    assert.equal(diagOk.hasHistoryTab, true);
    assert.equal(diagOk.lastReloginAlert, null);
    assert.ok(diagOk.lastReloginAt);
  } finally {
    db.close();
  }
});

test("Bigo 2nd confirmation bill protection: all 5 set-difference cases + polite thank-you reply + duplicate guards", async () => {
  const db = new AppDatabase(":memory:");
  const config = new ConfigService(db);
  const ledger = new LedgerService(db);
  const bcms = new BcmsService(db, ledger, config);
  const bigo = new BigoService(db, ledger, config);
  const parser = new GeminiBillParser(config);
  const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-bigo-confirm-dup-test-"));

  try {
    const processor = new MessageProcessor(ledger, config, parser, tempUploads, bcms, bigo);
    ledger.upsertAdmin({ zaloUserId: "u-tung", displayName: "Nguyễn Duy Tùng", role: "owner" });

    const g = ledger.upsertGroup({
      zaloGroupId: "z-bigo-confirm-1",
      name: "🫘Idol Test Rút Đậu",
      isActive: true,
    });
    config.setDefaultBeanRateTiers([
      { minUsd: 0, maxUsd: 100, minInclusive: true, maxInclusive: false, rateVnd: 25_000 },
      { minUsd: 100, maxUsd: null, minInclusive: true, maxInclusive: true, rateVnd: 26_000 },
    ]);

    const makeReceipt = (overrides: Partial<ParsedBillAI>): ParsedBillAI => ({
      documentType: "bigo_bean_withdraw",
      isTransferBill: false,
      transferStatus: "unknown",
      amount: null,
      currency: "USD",
      bankName: "MB BANK",
      senderName: null,
      senderAccount: null,
      receiverName: "IDOL TEST",
      receiverAccount: "0912345678",
      receiverBank: "MB BANK",
      transactionCode: null,
      transferTime: "2026-12-02 10:00:00",
      memo: null,
      bigoId: "IDOL88",
      beansAmount: 42_000,
      usdAmount: 200,
      bigoResellerName: "HỒ LY",
      bigoOrderStatus: "under_review",
      confidence: 0.98,
      reasoning: "Bigo bean withdrawal",
      ...overrides,
    });

    // CASE 1: Idol confirms FIRST on Bigo ("completed" / "Hoàn thành") and sends bill for the 1st time -> MUST AUTO-APPROVE & CREDIT!
    const firstConfirmedFirst = await processor.handleImageMessage({
      group: g,
      senderZaloId: "u-idol-1",
      senderName: "Idol A",
      imageBuffer: Buffer.from("img-case1-confirmed-first"),
      preParsed: makeReceipt({
        bigoId: "FIRST99",
        beansAmount: 21_000,
        usdAmount: 100,
        transferTime: "2026-12-02 09:00:00",
        bigoOrderStatus: "completed",
      }),
    });
    assert.equal(firstConfirmedFirst.bigoOrder?.status, "verifying");
    const case1Res = bigo.submitVerificationResult(firstConfirmedFirst.bigoOrder!.id, {
      verified: true,
      bigoId: "FIRST99",
      beansAmount: 21_000,
      usdAmount: 100,
      orderTime: "2026-12-02 09:00:00",
      portalStatus: "Hoàn thành",
      matchedCards: [
        {
          bigoId: "FIRST99",
          beansAmount: 21_000,
          usdAmount: 100,
          orderTime: "2026-12-02 09:00:00",
          portalStatus: "Hoàn thành",
        },
      ],
    });
    assert.equal(case1Res.order.status, "approved");
    assert.ok(case1Res.zaloReplyText?.includes("Rút đậu: FIRST99"));
    assert.equal(ledger.getCurrentBalance(g.id), 2_600_000);

    // Seed normal $200 order at 10:00:00 ("under_review" -> approved)
    const ord10 = await processor.handleImageMessage({
      group: g,
      senderZaloId: "u-idol-2",
      senderName: "Idol B",
      imageBuffer: Buffer.from("img-ord-10am-review"),
      preParsed: makeReceipt({
        bigoId: "IDOL88",
        beansAmount: 42_000,
        usdAmount: 200,
        transferTime: "2026-12-02 10:00:00",
        bigoOrderStatus: "under_review",
      }),
    });
    const ord10Verified = bigo.submitVerificationResult(ord10.bigoOrder!.id, {
      verified: true,
      bigoId: "IDOL88",
      beansAmount: 42_000,
      usdAmount: 200,
      orderTime: "2026-12-02 10:00:00",
      portalStatus: "Đang chờ xem xét",
    });
    assert.equal(ord10Verified.order.status, "approved");
    const balAfterOrd10 = ledger.getCurrentBalance(g.id);
    assert.equal(balAfterOrd10, 2_600_000 + 5_200_000);

    // CASE 2A (Pre-Extension fast path): Idol sends 2nd confirmation bill WITH same orderTime ("completed", different imageHash)
    // -> status="duplicate", 0 VND added, exact reply "Cảm ơn đã xác nhận đơn!"
    const case2a = await processor.handleImageMessage({
      group: g,
      senderZaloId: "u-idol-2",
      senderName: "Idol B",
      imageBuffer: Buffer.from("img-ord-10am-confirmed-screenshot"),
      preParsed: makeReceipt({
        bigoId: "IDOL88",
        beansAmount: 42_000,
        usdAmount: 200,
        transferTime: "2026-12-02 10:00:00",
        bigoOrderStatus: "completed",
      }),
    });
    assert.equal(case2a.replyText, "Cảm ơn đã xác nhận đơn!");
    assert.equal(case2a.bigoOrder?.status, "duplicate");
    assert.equal(case2a.bigoOrder?.vndAmount, 0);
    assert.equal(ledger.getCurrentBalance(g.id), balAfterOrd10);

    // Duplicate order CANNOT be manually approved!
    assert.throws(() => {
      bigo.reviewOrderManual(case2a.bigoOrder!.id, {
        status: "approved",
        reviewerName: "ADM",
      });
    }, /không thể duyệt lại/);

    // Forwarding the exact same 2nd confirmation photo again (identical imageHash) -> instant polite reply without crediting!
    const case2aRepeat = await processor.handleImageMessage({
      group: g,
      senderZaloId: "u-idol-2",
      senderName: "Idol B",
      imageBuffer: Buffer.from("img-ord-10am-confirmed-screenshot"),
      preParsed: makeReceipt({ bigoId: "SHOULD_NOT_BE_USED" }),
    });
    assert.equal(case2aRepeat.replyText, "Cảm ơn đã xác nhận đơn!");
    assert.equal(ledger.getCurrentBalance(g.id), balAfterOrd10);

    // CASE 2B (Extension set-difference): Idol sends 2nd confirmation bill WITHOUT orderTime (or with completion time 10:05:00)
    // and bigo.tv ONLY has the already-paid 10:00:00 card -> status="duplicate", 0 VND added, "Cảm ơn đã xác nhận đơn!"
    const case2bIn = await processor.handleImageMessage({
      group: g,
      senderZaloId: "u-idol-2",
      senderName: "Idol B",
      imageBuffer: Buffer.from("img-ord-10am-confirmed-no-time"),
      preParsed: makeReceipt({
        bigoId: "IDOL88",
        beansAmount: 42_000,
        usdAmount: 200,
        transferTime: null,
        bigoOrderStatus: "completed",
      }),
    });
    assert.equal(case2bIn.bigoOrder?.status, "verifying");
    const case2bRes = bigo.submitVerificationResult(case2bIn.bigoOrder!.id, {
      verified: true,
      bigoId: "IDOL88",
      beansAmount: 42_000,
      usdAmount: 200,
      orderTime: "2026-12-02 10:00:00",
      portalStatus: "Hoàn thành",
      matchedCards: [
        {
          bigoId: "IDOL88",
          beansAmount: 42_000,
          usdAmount: 200,
          orderTime: "2026-12-02 10:00:00",
          portalStatus: "Hoàn thành",
        },
      ],
    });
    assert.equal(case2bRes.order.status, "duplicate");
    assert.equal(case2bRes.entry, null);
    assert.equal(case2bRes.zaloReplyText, "Cảm ơn đã xác nhận đơn!");
    assert.equal(ledger.getCurrentBalance(g.id), balAfterOrd10);

    // CASE 2C: Re-sending an "under_review" screenshot (cropped differently, NOT a confirmation bill) -> keeps duplicate warning!
    const case2c = await processor.handleImageMessage({
      group: g,
      senderZaloId: "u-idol-2",
      senderName: "Idol B",
      imageBuffer: Buffer.from("img-ord-10am-review-recrop"),
      preParsed: makeReceipt({
        bigoId: "IDOL88",
        beansAmount: 42_000,
        usdAmount: 200,
        transferTime: "2026-12-02 10:00:00",
        bigoOrderStatus: "under_review",
      }),
    });
    assert.equal(
      case2c.replyText,
      `⚠️ Đơn rút đậu này đã được tính tiền trước đó (#${ord10.bigoOrder!.shortCode}).`
    );
    assert.equal(case2c.bigoOrder?.status, "duplicate");
    assert.equal(ledger.getCurrentBalance(g.id), balAfterOrd10);

    // CASE 3: Same day 2nd $200 order at 14:00:00 WITH orderTime matching unpaid card -> AUTO-APPROVES & CREDITS!
    const ord14 = await processor.handleImageMessage({
      group: g,
      senderZaloId: "u-idol-2",
      senderName: "Idol B",
      imageBuffer: Buffer.from("img-ord-14pm-new"),
      preParsed: makeReceipt({
        bigoId: "IDOL88",
        beansAmount: 42_000,
        usdAmount: 200,
        transferTime: "2026-12-02 14:00:00",
        bigoOrderStatus: "under_review",
      }),
    });
    const case3Res = bigo.submitVerificationResult(ord14.bigoOrder!.id, {
      verified: true,
      bigoId: "IDOL88",
      beansAmount: 42_000,
      usdAmount: 200,
      orderTime: "2026-12-02 14:00:00",
      portalStatus: "Đang chờ xem xét",
      matchedCards: [
        {
          bigoId: "IDOL88",
          beansAmount: 42_000,
          usdAmount: 200,
          orderTime: "2026-12-02 14:00:00",
          portalStatus: "Đang chờ xem xét",
        },
        {
          bigoId: "IDOL88",
          beansAmount: 42_000,
          usdAmount: 200,
          orderTime: "2026-12-02 10:00:00",
          portalStatus: "Hoàn thành",
        },
      ],
    });
    assert.equal(case3Res.order.status, "approved");
    assert.ok(case3Res.zaloReplyText?.includes("Rút đậu: IDOL88"));
    const balAfterOrd14 = ledger.getCurrentBalance(g.id);
    assert.equal(balAfterOrd14, balAfterOrd10 + 5_200_000);

    // CASE 4A (Ambiguous): 3rd $200 card exists at 15:00:00 (unpaid) alongside paid 14:00:00,
    // AND screenshot has NO orderTime -> MUST HOLD IN 'pending' for ADM (neither auto-credited nor dropped)!
    const case4aIn = await processor.handleImageMessage({
      group: g,
      senderZaloId: "u-idol-2",
      senderName: "Idol B",
      imageBuffer: Buffer.from("img-case4a-ambiguous-no-time"),
      preParsed: makeReceipt({
        bigoId: "IDOL88",
        beansAmount: 42_000,
        usdAmount: 200,
        transferTime: null,
        bigoOrderStatus: "completed",
      }),
    });
    const case4aRes = bigo.submitVerificationResult(case4aIn.bigoOrder!.id, {
      verified: true,
      bigoId: "IDOL88",
      beansAmount: 42_000,
      usdAmount: 200,
      orderTime: "2026-12-02 15:00:00",
      portalStatus: "Đang chờ xem xét",
      matchedCards: [
        {
          bigoId: "IDOL88",
          beansAmount: 42_000,
          usdAmount: 200,
          orderTime: "2026-12-02 15:00:00",
          portalStatus: "Đang chờ xem xét",
        },
        {
          bigoId: "IDOL88",
          beansAmount: 42_000,
          usdAmount: 200,
          orderTime: "2026-12-02 14:00:00",
          portalStatus: "Hoàn thành",
        },
      ],
    });
    assert.equal(case4aRes.order.status, "pending");
    assert.equal(case4aRes.entry, null);
    assert.ok(case4aRes.zaloReplyText?.includes(`duyet ${case4aIn.bigoOrder!.shortCode}`));
    assert.ok(case4aRes.zaloReplyText?.includes(`huy ${case4aIn.bigoOrder!.shortCode}`));
    assert.equal(ledger.getCurrentBalance(g.id), balAfterOrd14);

    // CASE 4B (Pagination blindspot guard): bigo.tv page 1 ONLY returned unpaid 16:00:00 (earlier paid orders
    // scrolled onto page 2!), and screenshot has NO orderTime -> SQLite 72h guard STILL holds in 'pending'!
    const case4bIn = await processor.handleImageMessage({
      group: g,
      senderZaloId: "u-idol-2",
      senderName: "Idol B",
      imageBuffer: Buffer.from("img-case4b-pagination-blindspot"),
      preParsed: makeReceipt({
        bigoId: "IDOL88",
        beansAmount: 42_000,
        usdAmount: 200,
        transferTime: null,
        bigoOrderStatus: "completed",
      }),
    });
    const case4bRes = bigo.submitVerificationResult(case4bIn.bigoOrder!.id, {
      verified: true,
      bigoId: "IDOL88",
      beansAmount: 42_000,
      usdAmount: 200,
      orderTime: "2026-12-02 16:00:00",
      portalStatus: "Đang chờ xem xét",
      matchedCards: [
        {
          bigoId: "IDOL88",
          beansAmount: 42_000,
          usdAmount: 200,
          orderTime: "2026-12-02 16:00:00",
          portalStatus: "Đang chờ xem xét",
        },
      ],
    });
    assert.equal(case4bRes.order.status, "pending");
    assert.equal(case4bRes.entry, null);
    assert.equal(ledger.getCurrentBalance(g.id), balAfterOrd14);

    // If ADM confirms it IS the new order via manual approve -> credits cleanly without UNIQUE collision!
    const manualOk = bigo.reviewOrderManual(case4bIn.bigoOrder!.id, {
      status: "approved",
      reviewerName: "Nguyễn Duy Tùng",
    });
    assert.equal(manualOk?.order.status, "approved");
    const balAfterManual = ledger.getCurrentBalance(g.id);
    assert.equal(balAfterManual, balAfterOrd14 + 5_200_000);

    // CASE 5: Old paid order rolled off bigo.tv date filter -> Extension posts verified: false,
    // idol sent a confirmation bill ("completed") -> status="duplicate", "Cảm ơn đã xác nhận đơn!" (NOT "không được ghi nhận"!)
    const oldOrd = await processor.handleImageMessage({
      group: g,
      senderZaloId: "u-idol-3",
      senderName: "Idol C",
      imageBuffer: Buffer.from("img-old-order-50"),
      preParsed: makeReceipt({
        bigoId: "OLD777",
        beansAmount: 10_500,
        usdAmount: 50,
        transferTime: "2026-11-25 11:00:00",
        bigoOrderStatus: "under_review",
      }),
    });
    bigo.submitVerificationResult(oldOrd.bigoOrder!.id, {
      verified: true,
      bigoId: "OLD777",
      beansAmount: 10_500,
      usdAmount: 50,
      orderTime: "2026-11-25 11:00:00",
      portalStatus: "Đang chờ xem xét",
    });
    const balAfterOld = ledger.getCurrentBalance(g.id);
    assert.equal(balAfterOld, balAfterManual + 1_250_000);

    // Idol sends confirmation screenshot without orderTime after the old order rolled off bigo.tv
    const case5In = await processor.handleImageMessage({
      group: g,
      senderZaloId: "u-idol-3",
      senderName: "Idol C",
      imageBuffer: Buffer.from("img-old-order-50-confirmed-late"),
      preParsed: makeReceipt({
        bigoId: "OLD777",
        beansAmount: 10_500,
        usdAmount: 50,
        transferTime: null,
        bigoOrderStatus: "completed",
      }),
    });
    const case5Res = bigo.submitVerificationResult(case5In.bigoOrder!.id, {
      verified: false,
      reason: "Không tìm thấy đơn trên web bigo.tv (ngoài bộ lọc ngày)",
    });
    assert.equal(case5Res.order.status, "duplicate");
    assert.equal(case5Res.entry, null);
    assert.equal(case5Res.zaloReplyText, "Cảm ơn đã xác nhận đơn!");
    assert.equal(ledger.getCurrentBalance(g.id), balAfterOld);
  } finally {
    db.close();
    fs.rmSync(tempUploads, { recursive: true, force: true });
  }
});

test("Nạp xu Tik: strict 2-line Tik\\n10k syntax, CTV/🫘 debit mode (-), ✅ Nạp Tik 277 credit mode (+) + ADM CK payback, anti-Đập-thụ collision", async () => {
  // 1. Strict parser checks (supports BOTH 'k' suffix AND plain exact xu integers like 10345!)
  assert.deepEqual(parseNapTikMessage("Tik\n10k"), { tikAmount: 10_000 });
  assert.deepEqual(parseNapTikMessage("tik\n2.5k"), { tikAmount: 2_500 });
  assert.deepEqual(parseNapTikMessage("TIK\n10k5"), { tikAmount: 10_500 });
  assert.deepEqual(parseNapTikMessage("Tick\n100K"), { tikAmount: 100_000 });
  assert.deepEqual(parseNapTikMessage("Tik\n10345"), { tikAmount: 10_345 });
  assert.deepEqual(parseNapTikMessage("Tik\n10.345"), { tikAmount: 10_345 });
  assert.deepEqual(parseNapTikMessage("Tik\n10,345"), { tikAmount: 10_345 });
  assert.deepEqual(parseNapTikMessage("Tik\n10345 xu"), { tikAmount: 10_345 });
  // Must have newline; rejects phone/STK numbers & wrong suffixes!
  assert.equal(parseNapTikMessage("Tik 10k"), null);
  assert.equal(parseNapTikMessage("Tik 10345"), null);
  assert.equal(parseNapTikMessage("Tik\n0917737282"), null);
  assert.equal(parseNapTikMessage("Tik\n10kc"), null);
  assert.equal(parseNapTikMessage("Mua Tik\n10k"), null);
  assert.equal(parseNapTikMessage("Tik\n10k 283.5"), null);
  // MUST NEVER collide with Đập thụ (and Đập thụ STILL requires mandatory 'k')!
  assert.equal(parseDapThuMessage("Tik\n10k"), null);
  assert.equal(parseDapThuMessage("tick\n10k"), null);
  assert.equal(parseDapThuMessage("ID: 755695921\n80000"), null);

  // Command parser checks
  assert.deepEqual(parseCtvCommand("@bot rate tik 283.5"), {
    type: "set_tik_rate",
    rate: 283.5,
    applyGlobal: false,
  });
  assert.deepEqual(parseCtvCommand("@Hồ Ly rate tik 277"), {
    type: "set_tik_rate",
    rate: 277,
    applyGlobal: false,
  });
  assert.deepEqual(parseCtvCommand("@Bot rate tik chung 283.5"), {
    type: "set_tik_rate",
    rate: 283.5,
    applyGlobal: true,
  });
  assert.deepEqual(parseCtvCommand("@Bot rate tik 0"), {
    type: "set_tik_rate",
    rate: 0,
    applyGlobal: false,
  });
  assert.equal(parseCtvCommand("rate tik 283.5"), null); // requires @Bot!

  // Group name auto-enable & mode detection
  assert.equal(isTikImportGroupName("✅ Nạp Tik 277"), true);
  assert.equal(isTikImportGroupName("Nạp Tik 277"), true);
  assert.equal(isTikImportGroupName("CTV Huyền My 💎"), false);
  assert.equal(shouldAutoEnableGroup("✅ Nạp Tik 277"), true);

  const db = new AppDatabase(":memory:");
  const config = new ConfigService(db);
  const ledger = new LedgerService(db);
  const bcms = new BcmsService(db, ledger, config);
  const bigo = new BigoService(db, ledger, config);
  const parser = new GeminiBillParser(config);
  const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-tik-test-"));

  try {
    const processor = new MessageProcessor(ledger, config, parser, tempUploads, bcms, bigo);
    ledger.upsertAdmin({ zaloUserId: "u-tung", displayName: "Nguyễn Duy Tùng", role: "owner" });
    ledger.upsertAdmin({ zaloUserId: "u-nhi", displayName: "Lê Diễm Nhi", role: "owner" });

    const ctvGroup = ledger.upsertGroup({
      zaloGroupId: "100001001",
      name: "CTV Huyền My 💎",
    });
    const beanGroup = ledger.upsertGroup({
      zaloGroupId: "100001002",
      name: "🫘Bling rút đậu_Hồ Ly",
    });
    const tikImportGroup = ledger.upsertGroup({
      zaloGroupId: "100001003",
      name: "✅ Nạp Tik 277",
    });

    assert.equal(ctvGroup.isActive, true);
    assert.equal(ctvGroup.tikMode, "debit");
    assert.equal(beanGroup.isActive, true);
    assert.equal(beanGroup.tikMode, "debit");
    assert.equal(tikImportGroup.isActive, true);
    assert.equal(tikImportGroup.tikMode, "credit");

    // Non-owner CANNOT set rate tik!
    const denied = await processor.handleTextMessage({
      group: ctvGroup,
      senderZaloId: "u-khach",
      senderName: "Khách",
      text: "@bot rate tik 283.5",
    });
    assert.equal(denied.unauthorized, true);

    // Part 2: Owner sets "@bot rate tik 277" in "✅ Nạp Tik 277"
    const set277 = await processor.handleTextMessage({
      group: tikImportGroup,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@bot rate tik 277",
    });
    assert.ok(set277.replyText?.includes("277"));
    assert.equal(ledger.getGroupById(tikImportGroup.id)?.tikRate, 277);

    // Part 1: Owner sets "@Bot rate tik chung 283.5" -> applies to CTV & 🫘 ONLY (NEVER overwrites ✅ Nạp Tik 277!)
    const setGlobal = await processor.handleTextMessage({
      group: ctvGroup,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot rate tik chung 283.5",
    });
    assert.ok(setGlobal.replyText?.includes("283.5"));
    assert.equal(ledger.getGroupById(ctvGroup.id)?.tikRate, 283.5);
    assert.equal(ledger.getGroupById(beanGroup.id)?.tikRate, 283.5);
    assert.equal(ledger.getGroupById(tikImportGroup.id)?.tikRate, 277);

    // Part 1A (CTV group): Customer ordering "Tik\n10k" is IGNORED (only ADM bills after topping up!)
    const custOrderCtv = await processor.handleTextMessage({
      group: ledger.getGroupById(ctvGroup.id)!,
      senderZaloId: "u-ctv-my",
      senderName: "Huyền My",
      text: "Tik\n10k",
    });
    assert.equal(custOrderCtv.ignored, true);
    assert.equal(ledger.getCurrentBalance(ctvGroup.id), 0);

    // ADM tops up and sends "Tik\n10k" -> customer owes -2,835,000 VNĐ!
    const admTikCtv = await processor.handleTextMessage({
      group: ledger.getGroupById(ctvGroup.id)!,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "Tik\n10k",
    });
    assert.equal(
      admTikCtv.replyText,
      "Nạp Tik 10.000*283.5=2.835.000 VNĐ\nCòn Nợ: -2.835.000 VNĐ"
    );
    assert.equal(ledger.getCurrentBalance(ctvGroup.id), -2_835_000);

    // Exact xu integer WITHOUT 'k' ("Tik\n10345") works identically! (10,345 * 283.5 = 2,932,807.5 -> 2,932,808)
    const admTikExact = await processor.handleTextMessage({
      group: ledger.getGroupById(ctvGroup.id)!,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "Tik\n10345",
    });
    assert.equal(
      admTikExact.replyText,
      "Nạp Tik 10.345*283.5=2.932.808 VNĐ\nCòn Nợ: -5.767.808 VNĐ"
    );
    assert.equal(ledger.getCurrentBalance(ctvGroup.id), -5_767_808);

    // Part 1B (🫘 group with BOTH thuRate=320 AND tikRate=283.5):
    // Seed +5,000,000 credit balance; ADM sends "Tik\n10k" -> deducts -2,835,000 (NOT Đập thụ +3,200,000!)
    ledger.updateGroup(beanGroup.id, { thuRate: 320 });
    ledger.setTargetBalance({ groupId: beanGroup.id, targetBalance: 5_000_000 });
    const admTikBean = await processor.handleTextMessage({
      group: ledger.getGroupById(beanGroup.id)!,
      senderZaloId: "u-nhi",
      senderName: "Lê Diễm Nhi",
      text: "Tik\n10k",
    });
    assert.equal(
      admTikBean.replyText,
      "Nạp Tik 10.000*283.5=2.835.000 VNĐ\nDư: 2.165.000 VNĐ"
    );
    assert.equal(admTikBean.attachmentPath, undefined);
    assert.equal(ledger.getCurrentBalance(beanGroup.id), 2_165_000);

    // Regular Đập thụ ("Bling\n10k") in the SAME 🫘 group still credits +3,200,000 normally!
    const thuInBean = await processor.handleTextMessage({
      group: ledger.getGroupById(beanGroup.id)!,
      senderZaloId: "u-idol",
      senderName: "Bling",
      text: "Bling\n10k",
    });
    assert.ok(thuInBean.replyText?.startsWith("Đập thụ:"));
    assert.equal(ledger.getCurrentBalance(beanGroup.id), 2_165_000 + 3_200_000);

    // Part 2 ("✅ Nạp Tik 277" — credit mode): Customer (supplier) writes "Tik\n10k" -> +2,770,000 Dư!
    const supplierTik = await processor.handleTextMessage({
      group: ledger.getGroupById(tikImportGroup.id)!,
      senderZaloId: "u-supplier-tik",
      senderName: "Đầu Mối Tik",
      text: "Tik\n10k",
    });
    assert.equal(
      supplierTik.replyText,
      "Nạp Tik 10.000*277=2.770.000 VNĐ\nDư: 2.770.000 VNĐ"
    );
    assert.equal(ledger.getCurrentBalance(tikImportGroup.id), 2_770_000);

    // Global debt report includes "✅ Nạp Tik 277" under "Nhóm Nạp Tik"
    const report = bcms.buildGlobalDebtAndKcReport({ includeZero: false });
    assert.equal(report.tikRows?.length, 1);
    assert.equal(report.tikRows?.[0].groupName, "✅ Nạp Tik 277");
    assert.equal(report.tikRows?.[0].balanceVnd, 2_770_000);
    assert.ok(report.zaloMessages.join("\n").includes("Nhóm Nạp Tik"));

    // ADM transfers 2,000,000 đ (outgoing bill) -> subtracts from positive balance (+2,770,000 -> +770,000)!
    const admPay1 = await processor.handleImageMessage({
      group: ledger.getGroupById(tikImportGroup.id)!,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      imageBuffer: Buffer.from("img-tik-pay-2m"),
      preParsed: {
        documentType: "transfer_bill",
        isTransferBill: true,
        transferStatus: "success",
        amount: 2_000_000,
        currency: "VND",
        bankName: "Techcombank",
        senderName: "NGUYEN DUY TUNG",
        senderAccount: "1900111222",
        receiverName: "DAU MOI TIK",
        receiverAccount: "0988777666",
        receiverBank: "MB Bank",
        transactionCode: "FT2612020001",
        transferTime: "2026-12-02 19:00:00",
        memo: "Tra tien xu tik",
        confidence: 0.99,
        reasoning: "ADM outgoing transfer",
      },
    });
    assert.equal(admPay1.replyText, "Đã chuyển: - 2.000.000\nDư: 770.000");
    assert.equal(ledger.getCurrentBalance(tikImportGroup.id), 770_000);

    // ADM transfers remaining 770,000 đ -> balance becomes 0!
    const admPay2 = await processor.handleImageMessage({
      group: ledger.getGroupById(tikImportGroup.id)!,
      senderZaloId: "u-nhi",
      senderName: "Lê Diễm Nhi",
      imageBuffer: Buffer.from("img-tik-pay-770k"),
      preParsed: {
        documentType: "transfer_bill",
        isTransferBill: true,
        transferStatus: "success",
        amount: 770_000,
        currency: "VND",
        bankName: "Techcombank",
        senderName: "LE DIEM NHI",
        senderAccount: "1900333444",
        receiverName: "DAU MOI TIK",
        receiverAccount: "0988777666",
        receiverBank: "MB Bank",
        transactionCode: "FT2612020002",
        transferTime: "2026-12-02 19:05:00",
        memo: "Thanh toan not xu tik",
        confidence: 0.99,
        reasoning: "ADM outgoing transfer",
      },
    });
    assert.equal(admPay2.replyText, "Đã chuyển: - 770.000\nDư: 0");
    assert.equal(ledger.getCurrentBalance(tikImportGroup.id), 0);
  } finally {
    db.close();
    fs.rmSync(tempUploads, { recursive: true, force: true });
  }
});

test("Bigo unconfirmed order auto-reminder: card crop + blank-frame fallback + multi-card stitch + quiet hours + grace/repeat/auto-stop", async () => {
  const db = new AppDatabase(":memory:");
  const config = new ConfigService(db);
  const ledger = new LedgerService(db);
  const bcms = new BcmsService(db, ledger, config);
  const bigo = new BigoService(db, ledger, config);
  const parser = new GeminiBillParser(config);
  const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-bigo-unconf-test-"));

  try {
    const processor = new MessageProcessor(ledger, config, parser, tempUploads, bcms, bigo);
    ledger.upsertAdmin({ zaloUserId: "u-tung", displayName: "Nguyễn Duy Tùng", role: "owner" });

    // 1. Default reminder config matches exact requested message & 24/7 3x/day every 2h (120m)
    const defCfg = config.getBigoUnconfirmedReminderConfig();
    assert.equal(defCfg.enabled, true);
    assert.equal(defCfg.firstDelayMinutes, 0);
    assert.equal(defCfg.repeatIntervalMinutes, 120);
    assert.equal(defCfg.maxReminders, 3);
    assert.equal(
      defCfg.messageText,
      "Đơn này về rồi bấm XÁC NHẬN ĐƠN giúp em nhé. Em cảm ơn ạ! 🙏"
    );

    // 2. Fallback card renderer + cropper blank-frame detection + vertical 2-card stitch!
    const fallbackCard1 = await renderBigoUnconfirmedCardPng({
      bigoId: "983842816",
      nickname: "Vy Hua",
      beansAmount: 5460,
      usdAmount: 26,
      orderTime: "2026-12-02 18:32:08",
      portalStatus: "Hóa đơn chưa được xác nhận",
    });
    assert.equal(fallbackCard1[0], 0x89);
    assert.equal(fallbackCard1[1], 0x50);

    // Cropping a real colorful card succeeds
    const croppedOk = await cropBigoCardFromScreenshot({
      screenshotBase64: `data:image/png;base64,${fallbackCard1.toString("base64")}`,
      cropRect: { x: 10, y: 10, width: 840, height: 260, dpr: 1 },
    });
    assert.ok(croppedOk && croppedOk.length > 500);

    // Cropping a solid-black minimized Chrome frame returns null (so fallback triggers!)
    const sharpMod = (await import("sharp")).default;
    const blackPng = await sharpMod({
      create: { width: 800, height: 600, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const croppedBlank = await cropBigoCardFromScreenshot({
      screenshotBase64: blackPng.toString("base64"),
      cropRect: { x: 20, y: 20, width: 400, height: 180, dpr: 1 },
    });
    assert.equal(croppedBlank, null);

    // Vertical stitch of 2 cards produces ONE taller PNG under uploads/bigo-reminders/
    const stacked = await composeAndSaveBigoReminderPng([fallbackCard1, fallbackCard1], tempUploads);
    assert.equal(fs.existsSync(stacked.filePath), true);
    assert.ok(stacked.relativeUrl.startsWith("/uploads/bigo-reminders/remind-"));
    const stackedMeta = await sharpMod(stacked.filePath).metadata();
    assert.ok((stackedMeta.height ?? 0) > 550);

    // 3. Seed approved withdrawal orders in a CTV group (2 idols) and a 🫘 group (1 idol)
    config.setDefaultBeanRateTiers([
      { minUsd: 0, maxUsd: null, minInclusive: true, maxInclusive: true, rateVnd: 25_000 },
    ]);
    const ctvGroup = ledger.upsertGroup({
      zaloGroupId: "900001",
      name: "CTV Huyền My 💎",
      isActive: true,
    });
    const beanGroup = ledger.upsertGroup({
      zaloGroupId: "900002",
      name: "🫘Vy_rút đậu",
      isActive: true,
    });

    const mkApproved = (group: typeof ctvGroup, bigoId: string, usd: number, orderTime: string, hash: string) => {
      const o = bigo.createOrderFromBill({
        group,
        senderZaloId: "u-idol",
        senderName: "Idol",
        parsedAI: {
          documentType: "bigo_bean_withdraw",
          isTransferBill: false,
          transferStatus: "unknown",
          amount: null,
          currency: "USD",
          bankName: null,
          senderName: null,
          senderAccount: null,
          receiverName: null,
          receiverAccount: null,
          receiverBank: null,
          transactionCode: null,
          transferTime: orderTime,
          memo: null,
          bigoId,
          beansAmount: Math.round(usd * 210),
          usdAmount: usd,
          bigoResellerName: "HỒ LY",
          bigoOrderStatus: "under_review",
          confidence: 0.98,
          reasoning: "Bigo withdraw",
        },
        imagePath: null,
        imageHash: hash,
      });
      bigo.submitVerificationResult(o.id, {
        verified: true,
        bigoId,
        beansAmount: Math.round(usd * 210),
        usdAmount: usd,
        orderTime,
        portalStatus: "Chưa thanh toán",
      });
      return o;
    };

    mkApproved(ctvGroup, "IDOL_CTV_1", 44, "2026-12-02 10:00:00", "h-ctv-1");
    mkApproved(ctvGroup, "IDOL_CTV_2", 64, "2026-12-02 10:05:00", "h-ctv-2");
    mkApproved(beanGroup, "983842816", 26, "2026-12-02 10:10:00", "h-bean-1");

    const portalCards = [
      {
        bigoId: "IDOL_CTV_1",
        beansAmount: 9240,
        usdAmount: 44,
        orderTime: "2026-12-02 10:00:00",
        portalStatus: "Hóa đơn chưa được xác nhận",
        portalNickname: "Hoa Mi",
      },
      {
        bigoId: "IDOL_CTV_2",
        beansAmount: 13440,
        usdAmount: 64,
        orderTime: "2026-12-02 10:05:00",
        portalStatus: "Hóa đơn chưa được xác nhận",
        portalNickname: "Bunny",
      },
      {
        bigoId: "983842816",
        beansAmount: 5460,
        usdAmount: 26,
        orderTime: "2026-12-02 10:10:00",
        portalStatus: "Hóa đơn chưa được xác nhận",
        portalNickname: "Vy Hua",
      },
      {
        // Unmatched order (never sent into Zalo) -> tracked for Dashboard, NEVER due for group reminder!
        bigoId: "UNKNOWN_999",
        beansAmount: 2100,
        usdAmount: 10,
        orderTime: "2026-12-02 10:15:00",
        portalStatus: "Hóa đơn chưa được xác nhận",
        portalNickname: "Stranger",
      },
    ];

    // Nighttime 02:30 AM (outside 09:00–22:30 quiet hours): Lần 1 (reminderCount=0) MUST be due IMMEDIATELY 24/7!
    // Only the 3 matched orders are due (UNKNOWN_999 excluded!)
    const tNightFirst = new Date(2026, 11, 3, 2, 30, 0);
    const sync1 = bigo.syncUnconfirmedSnapshot({
      unconfirmed: portalCards,
      fullScan: true,
      now: tNightFirst,
    });
    assert.equal(sync1.trackedCount, 4);
    assert.equal(sync1.withinQuietHours, false);
    assert.equal(sync1.dueKeys.length, 3);
    assert.equal(sync1.dueKeys.some((k) => k.includes("unknown_999")), false);

    // Phase 2 dispatch: groups 2 CTV cards into ONE stitched image + 1 🫘 card into ONE image!
    const dispatched = await bigo.dispatchCapturedUnconfirmedReminders({
      uploadsDir: tempUploads,
      captures: sync1.dueKeys.map((k) => ({
        portalOrderKey: k,
        screenshotBase64: null, // forces clean fallback card rendering
        cropRect: null,
      })),
    });
    assert.equal(dispatched.queuedGroupsCount, 2);
    assert.equal(dispatched.queuedOrdersCount, 3);

    // Deliver both queued items (Reminder #1/3 at T0 = 02:30 AM)
    const q1 = bigo.getNextPendingUnconfirmedQueueItem();
    assert.ok(q1);
    assert.equal(q1.messageText, "Đơn này về rồi bấm XÁC NHẬN ĐƠN giúp em nhé. Em cảm ơn ạ! 🙏");
    assert.ok(q1.attachmentPath && fs.existsSync(q1.attachmentPath));
    bigo.markUnconfirmedQueueItemSent(q1.id, tNightFirst);

    const q2 = bigo.getNextPendingUnconfirmedQueueItem();
    assert.ok(q2);
    bigo.markUnconfirmedQueueItemSent(q2.id, tNightFirst);
    assert.equal(bigo.getNextPendingUnconfirmedQueueItem(), null);

    // T0 + 1h (03:30 AM) -> inside 2h repeat interval -> dueKeys empty!
    const tPlus1h = new Date(tNightFirst.getTime() + 60 * 60_000);
    const syncTooSoon = bigo.syncUnconfirmedSnapshot({
      unconfirmed: portalCards,
      fullScan: true,
      now: tPlus1h,
    });
    assert.deepEqual(syncTooSoon.dueKeys, []);

    // T0 + 2h05m (04:35 AM) -> Reminder #2/3 fires 24/7 (NO quiet hours!)
    const tPlus2h = new Date(tNightFirst.getTime() + 125 * 60_000);
    const syncRep2 = bigo.syncUnconfirmedSnapshot({
      unconfirmed: portalCards,
      fullScan: true,
      now: tPlus2h,
    });
    assert.equal(syncRep2.dueKeys.length, 3);
    await bigo.dispatchCapturedUnconfirmedReminders({
      uploadsDir: tempUploads,
      captures: syncRep2.dueKeys.map((k) => ({ portalOrderKey: k })),
    });
    while (true) {
      const nxt = bigo.getNextPendingUnconfirmedQueueItem();
      if (!nxt) break;
      bigo.markUnconfirmedQueueItemSent(nxt.id, tPlus2h);
    }

    // T0 + 4h10m (06:40 AM) -> Reminder #3/3 fires!
    const tPlus4h = new Date(tNightFirst.getTime() + 250 * 60_000);
    const syncRep3 = bigo.syncUnconfirmedSnapshot({
      unconfirmed: portalCards,
      fullScan: true,
      now: tPlus4h,
    });
    assert.equal(syncRep3.dueKeys.length, 3);
    await bigo.dispatchCapturedUnconfirmedReminders({
      uploadsDir: tempUploads,
      captures: syncRep3.dueKeys.map((k) => ({ portalOrderKey: k })),
    });
    while (true) {
      const nxt = bigo.getNextPendingUnconfirmedQueueItem();
      if (!nxt) break;
      bigo.markUnconfirmedQueueItemSent(nxt.id, tPlus4h);
    }

    // T0 + 7h & T0 + 18h -> ALREADY SENT 3x TODAY -> strictly blocked for rest of 24h cycle!
    const tPlus7h = new Date(tNightFirst.getTime() + 7 * 60 * 60_000);
    assert.deepEqual(
      bigo.syncUnconfirmedSnapshot({ unconfirmed: portalCards, fullScan: true, now: tPlus7h }).dueKeys,
      []
    );
    const tPlus18h = new Date(tNightFirst.getTime() + 18 * 60 * 60_000);
    assert.deepEqual(
      bigo.syncUnconfirmedSnapshot({ unconfirmed: portalCards, fullScan: true, now: tPlus18h }).dueKeys,
      []
    );

    // T0 + 24h05m (Day 2!) -> new 24h day cycle starts -> Reminder #1/3 of Day 2 is DUE again!
    const tDay2 = new Date(tNightFirst.getTime() + (24 * 60 + 5) * 60_000);
    const syncDay2 = bigo.syncUnconfirmedSnapshot({
      unconfirmed: portalCards,
      fullScan: true,
      now: tDay2,
    });
    assert.equal(syncDay2.dueKeys.length, 3);

    // Synergy: Idol sends 2nd confirmation bill in 🫘 group -> IMMEDIATELY stops reminders for 983842816!
    const confirmBill = await processor.handleImageMessage({
      group: beanGroup,
      senderZaloId: "u-idol",
      senderName: "Vy",
      imageBuffer: Buffer.from("img-vy-confirm-2nd"),
      preParsed: {
        documentType: "bigo_bean_withdraw",
        isTransferBill: false,
        transferStatus: "unknown",
        amount: null,
        currency: "USD",
        bankName: null,
        senderName: null,
        senderAccount: null,
        receiverName: null,
        receiverAccount: null,
        receiverBank: null,
        transactionCode: null,
        transferTime: "2026-12-02 10:10:00",
        memo: null,
        bigoId: "983842816",
        beansAmount: 5460,
        usdAmount: 26,
        bigoResellerName: "HỒ LY",
        bigoOrderStatus: "completed",
        confidence: 0.99,
        reasoning: "Confirmation screenshot",
      },
    });
    assert.equal(confirmBill.replyText, "Cảm ơn đã xác nhận đơn!");
    const beanRemAfterConfirm = bigo
      .listUnconfirmedReminders()
      .find((r) => r.bigoId === "983842816");
    assert.equal(beanRemAfterConfirm?.status, "completed");

    // Portal confirms IDOL_CTV_1 ("Đơn hàng đã hoàn tất") -> transitions to completed immediately!
    const syncDone = bigo.syncUnconfirmedSnapshot({
      unconfirmed: [portalCards[1], portalCards[3]],
      completedKeys: ["idol_ctv_1|44.00|2026-12-02 10:00:00"],
      fullScan: true,
      newestScannedTime: "2026-12-02 10:15:00",
      oldestScannedTime: "2026-12-02 10:00:00",
    });
    assert.ok(syncDone.completedCount >= 1);
    assert.equal(
      bigo.listUnconfirmedReminders().find((r) => r.bigoId === "IDOL_CTV_1")?.status,
      "completed"
    );

    // Cross-month safety: track a Nov 30 unconfirmed order alongside Dec 2 IDOL_CTV_2!
    const novCard = {
      bigoId: "NOV_END_1",
      beansAmount: 4200,
      usdAmount: 20,
      orderTime: "2026-11-30 23:40:00",
      portalStatus: "Hóa đơn chưa được xác nhận",
      portalNickname: "Late Nov",
    };
    bigo.syncUnconfirmedSnapshot({
      unconfirmed: [novCard],
      fullScan: true,
      newestScannedTime: "2026-11-30 23:55:00",
      oldestScannedTime: "2026-11-25 00:00:00",
    });
    // Scanning November MUST NOT falsely close December's IDOL_CTV_2!
    assert.equal(
      bigo.listUnconfirmedReminders().find((r) => r.bigoId === "IDOL_CTV_2")?.status,
      "tracking"
    );
    // Even on Dec 18 (> day 15), getUnconfirmedScanHint still flags hasPrevMonthPending=true while Nov order is tracking!
    assert.equal(bigo.getUnconfirmedScanHint(new Date(2026, 11, 18, 12, 0, 0)).hasPrevMonthPending, true);
    // Scanning December MUST NOT falsely close Nov 30's NOV_END_1!
    bigo.syncUnconfirmedSnapshot({
      unconfirmed: [portalCards[1], portalCards[3]],
      fullScan: true,
      newestScannedTime: "2026-12-02 19:00:00",
      oldestScannedTime: "2026-12-01 00:00:00",
    });
    assert.equal(
      bigo.listUnconfirmedReminders().find((r) => r.bigoId === "NOV_END_1")?.status,
      "tracking"
    );
    // Scanning November again when NOV_END_1 is no longer unconfirmed closes NOV_END_1 cleanly (and leaves Dec untouched!)
    bigo.syncUnconfirmedSnapshot({
      unconfirmed: [],
      fullScan: true,
      newestScannedTime: "2026-11-30 23:55:00",
      oldestScannedTime: "2026-11-25 00:00:00",
    });
    assert.equal(
      bigo.listUnconfirmedReminders().find((r) => r.bigoId === "NOV_END_1")?.status,
      "completed"
    );
    assert.equal(
      bigo.listUnconfirmedReminders().find((r) => r.bigoId === "IDOL_CTV_2")?.status,
      "tracking"
    );
    assert.equal(bigo.getUnconfirmedScanHint(new Date(2026, 11, 18, 12, 0, 0)).hasPrevMonthPending, false);

    // Owner Zalo commands: check + toggle OFF/ON
    const checkCmd = await processor.handleTextMessage({
      group: ctvGroup,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot check chưa xác nhận",
    });
    assert.ok(checkCmd.replyText?.includes("IDOL_CTV_2"));
    const offCmd = await processor.handleTextMessage({
      group: ctvGroup,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot tắt nhắc xác nhận",
    });
    assert.ok(offCmd.replyText?.includes("TẮT"));
    assert.equal(config.getBigoUnconfirmedReminderConfig().enabled, false);
  } finally {
    db.close();
    fs.rmSync(tempUploads, { recursive: true, force: true });
  }
});

test("Bigo official-review auto-follow-up config, Owner toggle, and audit logging", async () => {
  const db = new AppDatabase(":memory:");
  const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), "zalokc-followup-"));
  try {
    const ledger = new LedgerService(db);
    const config = new ConfigService(db);
    const bigo = new BigoService(db, ledger, config);
    const ai = new GeminiBillParser(config);
    const processor = new MessageProcessor(ledger, config, ai, tempUploads, null, bigo);

    ledger.upsertAdmin({ zaloUserId: "u-tung", displayName: "Nguyễn Duy Tùng", role: "owner" });
    const group = ledger.upsertGroup({
      zaloGroupId: "z-followup-test",
      name: "CTV FollowUp Test",
      isActive: true,
      kcRate: 465,
    });

    // Default ON with cutoff watermark "2026-12-02 20:36:00"
    assert.equal(config.getBigoUnconfirmedReminderConfig().autoFollowUpOfficialReview, true);
    assert.equal(config.getBigoUnconfirmedReminderConfig().autoFollowUpSince, "2026-12-02 20:36:00");
    assert.equal(bigo.getUnconfirmedScanHint().autoFollowUpOfficialReview, true);
    assert.equal(bigo.getUnconfirmedScanHint().autoFollowUpSince, "2026-12-02 20:36:00");
    assert.deepEqual(bigo.getUnconfirmedScanHint().claimedFollowUpKeys, []);
    assert.equal(bigo.getUnconfirmedScanHint().lastAutoFollowUpAt, null);

    // Audit logging (success + alreadyClaimed "Đã nhận đơn đặt" + failure) & persistent SQLite claim dedup
    bigo.recordAutoFollowUpResult({
      bigoId: "NewIdol1",
      usdAmount: 139,
      beansAmount: 29190,
      orderTime: "2026-12-02 20:45:00",
      portalOrderKey: "newidol1|139.00|2026-12-02 20:45:00",
      portalNickname: "NewIdol1",
      succeeded: true,
    });
    assert.ok(bigo.getUnconfirmedScanHint().lastAutoFollowUpAt);
    assert.ok(
      bigo.getUnconfirmedScanHint().claimedFollowUpKeys.includes("newidol1|139.00|2026-12-02 20:45:00")
    );

    bigo.recordAutoFollowUpResult({
      bigoId: "ManualIdol2",
      usdAmount: 80,
      orderTime: "2026-12-02 20:50:00",
      portalOrderKey: "manualidol2|80.00|2026-12-02 20:50:00",
      succeeded: true,
      alreadyClaimed: true,
    });
    assert.ok(
      bigo
        .getUnconfirmedScanHint()
        .claimedFollowUpKeys.includes("manualidol2|80.00|2026-12-02 20:50:00")
    );

    bigo.recordAutoFollowUpResult({
      bigoId: "TestErr1",
      usdAmount: 50,
      orderTime: "2026-12-02 20:55:00",
      portalOrderKey: "testerr1|50.00|2026-12-02 20:55:00",
      succeeded: false,
      detail: "Không thấy hộp thoại Xác nhận",
    });
    assert.equal(
      bigo
        .getUnconfirmedScanHint()
        .claimedFollowUpKeys.includes("testerr1|50.00|2026-12-02 20:55:00"),
      false
    );

    const logs = ledger.listLogs(10);
    assert.ok(logs.some((l) => l.event === "bigo.auto_followup_done" && l.message.includes("NewIdol1")));
    assert.ok(
      logs.some(
        (l) => l.event === "bigo.auto_followup_already_claimed" && l.message.includes("ManualIdol2")
      )
    );
    assert.ok(
      logs.some((l) => l.event === "bigo.auto_followup_failed" && l.message.includes("TestErr1"))
    );

    // Updating cutoff timestamp cleanly persists
    config.updateBigoUnconfirmedReminderConfig({ autoFollowUpSince: "2026-12-03 00:00:00" });
    assert.equal(bigo.getUnconfirmedScanHint().autoFollowUpSince, "2026-12-03 00:00:00");

    // Non-owner CANNOT toggle auto-follow-up
    const denied = await processor.handleTextMessage({
      group,
      senderZaloId: "u-guest",
      senderName: "Khách",
      text: "@Bot tắt tự theo dõi",
    });
    assert.equal(denied.unauthorized, true);
    assert.equal(config.getBigoUnconfirmedReminderConfig().autoFollowUpOfficialReview, true);

    // Owner CAN toggle OFF and back ON cleanly
    const offRes = await processor.handleTextMessage({
      group,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot tắt tự theo dõi",
    });
    assert.ok(offRes.replyText?.includes("TẮT"));
    assert.equal(config.getBigoUnconfirmedReminderConfig().autoFollowUpOfficialReview, false);
    assert.equal(bigo.getUnconfirmedScanHint().autoFollowUpOfficialReview, false);

    const onRes = await processor.handleTextMessage({
      group,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot bật tự theo dõi",
    });
    assert.ok(onRes.replyText?.includes("BẬT"));
    assert.equal(config.getBigoUnconfirmedReminderConfig().autoFollowUpOfficialReview, true);
    assert.equal(bigo.getUnconfirmedScanHint().autoFollowUpOfficialReview, true);

    // Stage 2 ("Chưa thanh toán"): autoConfirmUnpaidOrder default ON, separate "pay::" SQLite namespace
    // so an order claimed in Stage 1 ("newidol1|139.00|...") is NEVER blocked when it becomes "Chưa thanh toán"!
    assert.equal(config.getBigoUnconfirmedReminderConfig().autoConfirmUnpaidOrder, true);
    assert.equal(bigo.getUnconfirmedScanHint().autoConfirmUnpaidOrder, true);
    assert.equal(bigo.getUnconfirmedScanHint().lastAutoPayConfirmAt, null);
    assert.equal(
      bigo
        .getUnconfirmedScanHint()
        .claimedFollowUpKeys.includes("pay::newidol1|139.00|2026-12-02 20:45:00"),
      false
    );

    bigo.recordAutoFollowUpResult({
      actionType: "confirm_payment",
      bigoId: "Kieubao1202",
      usdAmount: 104,
      beansAmount: 21840,
      orderTime: "2026-12-02 22:21:37",
      portalOrderKey: "kieubao1202|104.00|2026-12-02 22:21:37",
      portalNickname: "Miu Sữa",
      succeeded: true,
    });
    assert.ok(bigo.getUnconfirmedScanHint().lastAutoPayConfirmAt);
    assert.ok(
      bigo
        .getUnconfirmedScanHint()
        .claimedFollowUpKeys.includes("pay::kieubao1202|104.00|2026-12-02 22:21:37")
    );
    assert.ok(
      ledger
        .listLogs(10)
        .some((l) => l.event === "bigo.auto_confirm_payment_done" && l.message.includes("Kieubao1202"))
    );

    // Owner-only toggle for autoConfirmUnpaidOrder
    const deniedPay = await processor.handleTextMessage({
      group,
      senderZaloId: "u-guest",
      senderName: "Khách",
      text: "@Bot tắt xác nhận thanh toán",
    });
    assert.equal(deniedPay.unauthorized, true);
    assert.equal(config.getBigoUnconfirmedReminderConfig().autoConfirmUnpaidOrder, true);

    const offPay = await processor.handleTextMessage({
      group,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot tắt xác nhận thanh toán",
    });
    assert.ok(offPay.replyText?.includes("TẮT"));
    assert.equal(config.getBigoUnconfirmedReminderConfig().autoConfirmUnpaidOrder, false);

    const onPay = await processor.handleTextMessage({
      group,
      senderZaloId: "u-tung",
      senderName: "Nguyễn Duy Tùng",
      text: "@Bot bật xác nhận thanh toán",
    });
    assert.ok(onPay.replyText?.includes("BẬT"));
    assert.equal(config.getBigoUnconfirmedReminderConfig().autoConfirmUnpaidOrder, true);

    // Stage 2b ("Không nhận đơn đặt"):
    //  1) MUST NOT be treated as cancelled during withdrawal bill verification (auto-approves & credits!)
    const beanGrp = ledger.upsertGroup({
      zaloGroupId: "z-bean-unacc",
      name: "🫘 Test Unaccepted",
      isActive: true,
      kcRate: 0,
    });
    const unaccBill = bigo.createOrderFromBill({
      group: beanGrp,
      senderZaloId: "u-idol-unacc",
      senderName: "Idol Unacc",
      parsedAI: {
        documentType: "bigo_bean_withdraw",
        isTransferBill: false,
        transferStatus: "unknown",
        amount: null,
        currency: "USD",
        bankName: null,
        senderName: null,
        senderAccount: null,
        receiverName: null,
        receiverAccount: null,
        receiverBank: null,
        transactionCode: null,
        transferTime: "2026-12-02 23:30:00",
        memo: null,
        bigoId: "UNACC_IDOL_1",
        beansAmount: 21000,
        usdAmount: 100,
        bigoResellerName: "HỒ LY",
        bigoOrderStatus: "under_review",
        confidence: 0.98,
        reasoning: "Valid withdrawal bill",
      },
      imagePath: null,
      imageHash: "hash-unacc-1",
    });
    const verifiedUnacc = bigo.submitVerificationResult(unaccBill.id, {
      verified: true,
      bigoId: "UNACC_IDOL_1",
      beansAmount: 21000,
      usdAmount: 100,
      orderTime: "2026-12-02 23:30:00",
      portalStatus: "Không nhận đơn đặt",
      portalNickname: "Idol Unacc",
    });
    assert.equal(verifiedUnacc.order.status, "approved");
    assert.ok(verifiedUnacc.entry && verifiedUnacc.entry.vndDelta > 0);

    //  2) confirm_unaccepted stores separate "unacc::" SQLite claim key and audit log!
    bigo.recordAutoFollowUpResult({
      actionType: "confirm_unaccepted",
      bigoId: "UNACC_IDOL_1",
      usdAmount: 100,
      beansAmount: 21000,
      orderTime: "2026-12-02 23:30:00",
      portalOrderKey: "unacc_idol_1|100.00|2026-12-02 23:30:00",
      portalNickname: "Idol Unacc",
      succeeded: true,
    });
    assert.ok(
      bigo
        .getUnconfirmedScanHint()
        .claimedFollowUpKeys.includes("unacc::unacc_idol_1|100.00|2026-12-02 23:30:00")
    );
    assert.ok(
      ledger
        .listLogs(10)
        .some(
          (l) =>
            l.event === "bigo.auto_confirm_unaccepted_done" && l.message.includes("UNACC_IDOL_1")
        )
    );

    // Stage 3 (Instant 24/7 post-payment notification — NO quiet hours, NO 2h delay!):
    //  3a) At 02:30 AM (outside 09:00-22:30 quiet hours), confirming UNACC_IDOL_1 immediately queues a Zalo reminder PNG!
    const nightAt230am = new Date(2026, 11, 3, 2, 30, 0);
    const imm1 = await bigo.enqueueImmediateUnconfirmedAfterPaymentConfirm({
      uploadsDir: tempUploads,
      bigoId: "UNACC_IDOL_1",
      usdAmount: 100,
      beansAmount: 21000,
      orderTime: "2026-12-02 23:30:00",
      portalOrderKey: "unacc_idol_1|100.00|2026-12-02 23:30:00",
      portalNickname: "Idol Unacc",
      now: nightAt230am,
    });
    assert.equal(imm1.queued, true);
    assert.equal(imm1.queuedGroupsCount, 1);
    const queuedItem1 = bigo.getNextPendingUnconfirmedQueueItem();
    assert.ok(queuedItem1);
    assert.equal(queuedItem1?.zaloGroupId, "z-bean-unacc");
    assert.equal(
      queuedItem1?.messageText,
      "Đơn này về rồi bấm XÁC NHẬN ĐƠN giúp em nhé. Em cảm ơn ạ! 🙏"
    );
    assert.ok(queuedItem1?.attachmentPath && fs.existsSync(queuedItem1.attachmentPath));

    //  3b) Calling again for the SAME order is cleanly deduplicated (zero duplicate spam!)
    const immDup = await bigo.enqueueImmediateUnconfirmedAfterPaymentConfirm({
      uploadsDir: tempUploads,
      bigoId: "UNACC_IDOL_1",
      usdAmount: 100,
      beansAmount: 21000,
      orderTime: "2026-12-02 23:30:00",
      portalOrderKey: "unacc_idol_1|100.00|2026-12-02 23:30:00",
      now: nightAt230am,
    });
    assert.equal(immDup.queued, false);
    bigo.markUnconfirmedQueueItemSent(queuedItem1!.id);

    //  3c) Reverse-order race: payment confirmed BEFORE Zalo bill arrives -> triggers immediately once bill is approved!
    const immBeforeBill = await bigo.enqueueImmediateUnconfirmedAfterPaymentConfirm({
      uploadsDir: tempUploads,
      bigoId: "LATE_BILL_IDOL",
      usdAmount: 60,
      beansAmount: 12600,
      orderTime: "2026-12-03 02:35:00",
      portalOrderKey: "late_bill_idol|60.00|2026-12-03 02:35:00",
      portalNickname: "Late Idol",
      now: nightAt230am,
    });
    assert.equal(immBeforeBill.queued, false);
    assert.equal(immBeforeBill.reason, "awaiting_zalo_bill");

    const lateBill = bigo.createOrderFromBill({
      group: beanGrp,
      senderZaloId: "u-late",
      senderName: "Late Idol",
      parsedAI: {
        documentType: "bigo_bean_withdraw",
        isTransferBill: false,
        transferStatus: "unknown",
        amount: null,
        currency: "USD",
        bankName: null,
        senderName: null,
        senderAccount: null,
        receiverName: null,
        receiverAccount: null,
        receiverBank: null,
        transactionCode: null,
        transferTime: "2026-12-03 02:35:00",
        memo: null,
        bigoId: "LATE_BILL_IDOL",
        beansAmount: 12600,
        usdAmount: 60,
        bigoResellerName: "HỒ LY",
        bigoOrderStatus: "under_review",
        confidence: 0.98,
        reasoning: "Valid withdrawal bill",
      },
      imagePath: null,
      imageHash: "hash-late-bill-1",
    });
    const approvedLate = bigo.submitVerificationResult(lateBill.id, {
      verified: true,
      bigoId: "LATE_BILL_IDOL",
      beansAmount: 12600,
      usdAmount: 60,
      orderTime: "2026-12-03 02:35:00",
      portalStatus: "Hóa đơn chưa được xác nhận",
      portalNickname: "Late Idol",
    });
    assert.equal(approvedLate.order.status, "approved");

    const deferredTrigger = await bigo.triggerDeferredImmediateUnconfirmedForApprovedOrder(
      approvedLate.order,
      tempUploads
    );
    assert.equal(deferredTrigger.queued, true);
    const queuedLate = bigo.getNextPendingUnconfirmedQueueItem();
    assert.ok(queuedLate && queuedLate.portalOrderKeys.includes("late_bill_idol|60.00|2026-12-03 02:35:00"));
    bigo.markUnconfirmedQueueItemSent(queuedLate!.id);

    //  3d) Non-CTV/non-🫘 active group + manual-approval (missing order_time) + Tier 4 unique-group fallback!
    const customNameGroup = ledger.upsertGroup({
      zaloGroupId: "z-utmy-custom",
      name: "Út My Rút Đậu", // Neither "CTV" nor "🫘"
      isActive: true,
      kcRate: 0,
    });
    const utMyManualOrder = bigo.createOrderFromBill({
      group: customNameGroup,
      senderZaloId: "u-utmy",
      senderName: "Út My",
      parsedAI: {
        documentType: "bigo_bean_withdraw",
        isTransferBill: false,
        transferStatus: "unknown",
        amount: null,
        currency: "USD",
        bankName: null,
        senderName: null,
        senderAccount: null,
        receiverName: null,
        receiverAccount: null,
        receiverBank: null,
        transactionCode: null,
        transferTime: null, // Cropped screenshot without timestamp -> manually approved!
        memo: null,
        bigoId: "UtMy",
        beansAmount: 10500,
        usdAmount: 50,
        bigoResellerName: "HỒ LY",
        bigoOrderStatus: "under_review",
        confidence: 0.96,
        reasoning: "UtMy withdrawal bill",
      },
      imagePath: null,
      imageHash: "hash-utmy-50",
    });
    bigo.reviewOrderManual(utMyManualOrder.id, {
      status: "approved",
      reviewerName: "Nguyễn Duy Tùng",
    });

    // Portal card has exact orderTime "2026-12-03 08:09:15" -> Tier 3 matches customNameGroup & queues 24/7!
    const utMySync = bigo.syncUnconfirmedSnapshot({
      unconfirmed: [
        {
          bigoId: "UtMy",
          beansAmount: 10500,
          usdAmount: 50,
          orderTime: "2026-12-03 08:09:15",
          portalStatus: "Hóa đơn chưa được xác nhận",
          portalNickname: "Út My",
        },
      ],
      fullScan: true,
      now: new Date(2026, 11, 3, 2, 40, 0), // 02:40 AM!
    });
    assert.equal(utMySync.dueKeys.length, 1);
    assert.ok(utMySync.dueKeys[0].includes("utmy|50.00|2026-12-03 08:09:15"));

    // Tier 4 safety: if an idol withdrew in 2 DIFFERENT active groups, NEVER guess group (0% wrong-group risk!)
    const gA = ledger.upsertGroup({ zaloGroupId: "z-multi-a", name: "🫘 Multi A", isActive: true });
    const gB = ledger.upsertGroup({ zaloGroupId: "z-multi-b", name: "🫘 Multi B", isActive: true });
    for (const [grp, h, usd] of [
      [gA, "h-multi-1", 30],
      [gB, "h-multi-2", 40],
    ] as const) {
      const mo = bigo.createOrderFromBill({
        group: grp,
        senderZaloId: "u-multi",
        senderName: "Multi Idol",
        parsedAI: {
          documentType: "bigo_bean_withdraw",
          isTransferBill: false,
          transferStatus: "unknown",
          amount: null,
          currency: "USD",
          bankName: null,
          senderName: null,
          senderAccount: null,
          receiverName: null,
          receiverAccount: null,
          receiverBank: null,
          transactionCode: null,
          transferTime: "2026-12-01 10:00:00",
          memo: null,
          bigoId: "SHARED_IDOL_2G",
          beansAmount: usd * 210,
          usdAmount: usd,
          bigoResellerName: "HỒ LY",
          bigoOrderStatus: "under_review",
          confidence: 0.95,
          reasoning: "Multi group idol",
        },
        imagePath: null,
        imageHash: h,
      });
      bigo.reviewOrderManual(mo.id, { status: "approved", reviewerName: "Admin" });
    }
    const multiSync = bigo.syncUnconfirmedSnapshot({
      unconfirmed: [
        {
          bigoId: "SHARED_IDOL_2G",
          beansAmount: 21000,
          usdAmount: 100, // brand-new order not in ledger -> ambiguous between gA & gB -> MUST NOT match!
          orderTime: "2026-12-03 09:00:00",
          portalStatus: "Hóa đơn chưa được xác nhận",
        },
      ],
      fullScan: false,
      now: new Date(2026, 11, 3, 10, 0, 0),
    });
    assert.equal(multiSync.dueKeys.some((k) => k.includes("shared_idol_2g")), false);

    // One-time legacy 120 -> 0 & 360 -> 120 migration checks
    db.setSetting("bigo_rem_instant_first_v1", "");
    db.setSetting("bigo_rem_2h_3perday_v1", "");
    db.setSetting(
      "bigo_unconfirmed_reminder_config",
      JSON.stringify({ enabled: true, firstDelayMinutes: 120, repeatIntervalMinutes: 360 })
    );
    const migratedCfg = config.getBigoUnconfirmedReminderConfig();
    assert.equal(migratedCfg.firstDelayMinutes, 0);
    assert.equal(migratedCfg.repeatIntervalMinutes, 120);
    // Explicit custom settings after migration stay intact!
    config.updateBigoUnconfirmedReminderConfig({ firstDelayMinutes: 30, repeatIntervalMinutes: 180 });
    assert.equal(config.getBigoUnconfirmedReminderConfig().firstDelayMinutes, 30);
    assert.equal(config.getBigoUnconfirmedReminderConfig().repeatIntervalMinutes, 180);

    // Continuous / rapid-fire withdrawal stale-DOM guard:
    // Idol withdraws $50 TWICE back-to-back (09:00:10 & 09:01:20).
    // When Bill #2 arrives while bigo.tv still shows stale DOM (loaded BEFORE Bill #2!) with only Card #1,
    // backend MUST return needsReload=true (keeping status='verifying') instead of falsely marking duplicate!
    const rapidGroup = ledger.upsertGroup({
      zaloGroupId: "z-rapid-withdraw",
      name: "🫘 Rapid Idol",
      isActive: true,
    });
    const rapid1 = bigo.createOrderFromBill({
      group: rapidGroup,
      senderZaloId: "u-rapid",
      senderName: "Rapid",
      parsedAI: {
        documentType: "bigo_bean_withdraw",
        isTransferBill: false,
        transferStatus: "unknown",
        amount: null,
        currency: "USD",
        bankName: null,
        senderName: null,
        senderAccount: null,
        receiverName: null,
        receiverAccount: null,
        receiverBank: null,
        transactionCode: null,
        transferTime: "2026-12-03 09:00:10",
        memo: null,
        bigoId: "RAPID_IDOL",
        beansAmount: 10500,
        usdAmount: 50,
        bigoResellerName: "HỒ LY",
        bigoOrderStatus: "under_review",
        confidence: 0.99,
        reasoning: "1st rapid withdrawal",
      },
      imagePath: null,
      imageHash: "hash-rapid-1",
    });
    const ver1 = bigo.submitVerificationResult(rapid1.id, {
      verified: true,
      bigoId: "RAPID_IDOL",
      beansAmount: 10500,
      usdAmount: 50,
      orderTime: "2026-12-03 09:00:10",
      portalStatus: "Chưa thanh toán",
    });
    assert.equal(ver1.order.status, "approved");

    const rapid2 = bigo.createOrderFromBill({
      group: rapidGroup,
      senderZaloId: "u-rapid",
      senderName: "Rapid",
      parsedAI: {
        documentType: "bigo_bean_withdraw",
        isTransferBill: false,
        transferStatus: "unknown",
        amount: null,
        currency: "USD",
        bankName: null,
        senderName: null,
        senderAccount: null,
        receiverName: null,
        receiverAccount: null,
        receiverBank: null,
        transactionCode: null,
        transferTime: "2026-12-03 09:01:20",
        memo: null,
        bigoId: "RAPID_IDOL",
        beansAmount: 10500,
        usdAmount: 50,
        bigoResellerName: "HỒ LY",
        bigoOrderStatus: "under_review",
        confidence: 0.99,
        reasoning: "2nd rapid withdrawal",
      },
      imagePath: null,
      imageHash: "hash-rapid-2",
    });
    const stalePageLoadedAtMs = Date.parse(rapid2.createdAt) - 30_000;
    const staleCheck = bigo.submitVerificationResult(rapid2.id, {
      verified: true,
      bigoId: "RAPID_IDOL",
      beansAmount: 10500,
      usdAmount: 50,
      orderTime: "2026-12-03 09:00:10", // stale DOM only had Card #1!
      portalStatus: "Chưa thanh toán",
      pageLoadedAtMs: stalePageLoadedAtMs,
    });
    assert.equal(staleCheck.needsReload, true);
    assert.equal(staleCheck.order.status, "verifying"); // NOT falsely marked duplicate!

    // After fresh reload (pageLoadedAtMs > rapid2.createdAt), Bigo renders BOTH Card #1 & Card #2 -> credits Card #2!
    const freshVer2 = bigo.submitVerificationResult(rapid2.id, {
      verified: true,
      bigoId: "RAPID_IDOL",
      beansAmount: 10500,
      usdAmount: 50,
      orderTime: "2026-12-03 09:01:20",
      portalStatus: "Chưa thanh toán",
      matchedCards: [
        {
          bigoId: "RAPID_IDOL",
          beansAmount: 10500,
          usdAmount: 50,
          orderTime: "2026-12-03 09:01:20",
          portalStatus: "Chưa thanh toán",
        },
        {
          bigoId: "RAPID_IDOL",
          beansAmount: 10500,
          usdAmount: 50,
          orderTime: "2026-12-03 09:00:10",
          portalStatus: "Chưa thanh toán",
        },
      ],
      pageLoadedAtMs: Date.parse(rapid2.createdAt) + 5_000,
    });
    assert.equal(freshVer2.order.status, "approved");
    assert.ok(freshVer2.entry && freshVer2.entry.vndDelta > 0);
  } finally {
    db.close();
    fs.rmSync(tempUploads, { recursive: true, force: true });
  }
});

test("Zero-miss Zalo reliability: HD/file photo extraction, magic-byte validation, durable dedup & retry queue, and ADM outgoing zero-silent-drop", async () => {
  // 1. Multi-URL extraction priority (href -> hd -> normal -> params -> thumb) + HD/file images + strict non-image filtering
  const multiUrls = extractPhotoUrlsFromAttachment(
    {
      href: "https://f64-zpg-r.zdn.vn/original/bill.jpg",
      hd: "https://f64-zpg-r.zdn.vn/hd/bill.jpg",
      normal: "https://f64-zpg-r.zdn.vn/normal/bill.jpg",
      params: JSON.stringify({
        oriUrl: "https://f64-zpg-r.zdn.vn/ori/bill.jpg",
        thumb: "https://f64-zpg-r.zdn.vn/thumb/bill.jpg",
      }),
      thumb: "https://f64-zpg-r.zdn.vn/thumb/bill.jpg",
    },
    "chat.photo"
  );
  assert.deepEqual(multiUrls, [
    "https://f64-zpg-r.zdn.vn/original/bill.jpg",
    "https://f64-zpg-r.zdn.vn/hd/bill.jpg",
    "https://f64-zpg-r.zdn.vn/normal/bill.jpg",
    "https://f64-zpg-r.zdn.vn/ori/bill.jpg",
    "https://f64-zpg-r.zdn.vn/thumb/bill.jpg",
  ]);

  // Zalo Original-File / HD image sent as chat.file (.jpg / .heic) MUST be accepted!
  const fileImageUrls = extractPhotoUrlsFromAttachment(
    {
      title: "IMG_9981_BILL_HD.HEIC",
      href: "https://f-file.zdn.vn/dl/raw-binary-without-ext?id=123",
    },
    "chat.file"
  );
  assert.deepEqual(fileImageUrls, ["https://f-file.zdn.vn/dl/raw-binary-without-ext?id=123"]);

  // Non-image files & media types MUST be rejected cleanly!
  assert.deepEqual(
    extractPhotoUrlsFromAttachment(
      { title: "hop-dong.pdf", href: "https://f-file.zdn.vn/dl/hop-dong.pdf" },
      "chat.file"
    ),
    []
  );
  assert.deepEqual(
    extractPhotoUrlsFromAttachment(
      { title: "clip.mp4", href: "https://f-file.zdn.vn/dl/clip.mp4" },
      "chat.video.msg"
    ),
    []
  );
  assert.deepEqual(
    extractPhotoUrlsFromAttachment(
      { href: "https://zdn.vn/sticker.png" },
      "chat.sticker"
    ),
    []
  );

  // 2. Magic-byte image validation accepts JPEG / PNG / WebP / HEIC even when CDN returns application/octet-stream!
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const fakeWebp = Buffer.from("RIFF\x24\x00\x00\x00WEBPVP8 ", "latin1");
  const fakeHeic = Buffer.from("\x00\x00\x00\x18ftypheic\x00\x00\x00\x00", "latin1");
  const fakeHtmlError = Buffer.from("<html><body>403 Forbidden</body></html>", "utf8");

  assert.deepEqual(detectImageFormatFromBytes(fakeJpeg, "application/octet-stream"), {
    valid: true,
    ext: ".jpg",
  });
  assert.deepEqual(detectImageFormatFromBytes(fakePng, "application/octet-stream"), {
    valid: true,
    ext: ".png",
  });
  assert.deepEqual(detectImageFormatFromBytes(fakeWebp, ""), {
    valid: true,
    ext: ".webp",
  });
  assert.deepEqual(detectImageFormatFromBytes(fakeHeic, "application/octet-stream"), {
    valid: true,
    ext: ".heic",
  });
  assert.equal(detectImageFormatFromBytes(fakeHtmlError, "application/octet-stream").valid, false);

  // 3. SQLite persistent dedup, WebSocket catchup cursor, and durable pending_photo_jobs retry queue
  const db = new AppDatabase(":memory:");
  const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), "zalokc-zeromiss-"));
  try {
    const config = new ConfigService(db);
    const ledger = new LedgerService(db);
    const parser = new GeminiBillParser(config);
    const processor = new MessageProcessor(ledger, config, parser, tempUploads);

    // 3a. Persistent zalo_processed_messages dedup
    assert.equal(ledger.hasZaloMessageBeenProcessed("msg-9001"), false);
    ledger.markZaloMessageProcessed("msg-9001", "z-grp-1");
    assert.equal(ledger.hasZaloMessageBeenProcessed("msg-9001"), true);
    // Marking twice is idempotent (INSERT OR IGNORE)
    ledger.markZaloMessageProcessed("msg-9001", "z-grp-1");
    assert.equal(ledger.hasZaloMessageBeenProcessed("msg-9001"), true);

    // 3b. WebSocket group cursor only moves forward monotonically
    assert.deepEqual(ledger.getZaloLastGroupCursor(), { actionId: null, tsMs: 0 });
    ledger.saveZaloLastGroupCursor("act-100", 1_700_000_000_000);
    assert.deepEqual(ledger.getZaloLastGroupCursor(), {
      actionId: "act-100",
      tsMs: 1_700_000_000_000,
    });
    // Older message MUST NOT rewind cursor
    ledger.saveZaloLastGroupCursor("act-050", 1_699_000_000_000);
    assert.deepEqual(ledger.getZaloLastGroupCursor(), {
      actionId: "act-100",
      tsMs: 1_700_000_000_000,
    });
    ledger.saveZaloLastGroupCursor("act-200", 1_700_000_005_000);
    assert.deepEqual(ledger.getZaloLastGroupCursor(), {
      actionId: "act-200",
      tsMs: 1_700_000_005_000,
    });

    // 3c. Durable pending_photo_jobs lifecycle
    const grp = ledger.upsertGroup({
      zaloGroupId: "z-grp-adm-bill",
      name: "🫘 Idol Zero Miss",
      isActive: true,
      kcRate: 468,
    });
    const job1 = ledger.enqueuePendingPhotoJob({
      groupId: grp.id,
      zaloGroupId: grp.zaloGroupId,
      senderZaloId: "u-adm-tung",
      senderName: "Nguyễn Duy Tùng",
      msgId: "msg-photo-1",
      urls: ["https://f64-zpg-r.zdn.vn/bill1.jpg"],
      lastError: "Gemini 503 overloaded",
      delaySeconds: 10,
    });
    // Re-enqueuing same msgId while pending returns existing job id (no duplicate retry jobs!)
    const job1Dup = ledger.enqueuePendingPhotoJob({
      groupId: grp.id,
      zaloGroupId: grp.zaloGroupId,
      senderZaloId: "u-adm-tung",
      senderName: "Nguyễn Duy Tùng",
      msgId: "msg-photo-1",
      urls: ["https://f64-zpg-r.zdn.vn/bill1.jpg"],
      lastError: "Gemini 503 overloaded",
    });
    assert.equal(job1Dup, job1);

    // Not due immediately, due once clock advances past delaySeconds
    assert.equal(ledger.listDuePendingPhotoJobs(10, new Date().toISOString()).length, 0);
    const futureIso = new Date(Date.now() + 60_000).toISOString();
    const dueJobs = ledger.listDuePendingPhotoJobs(10, futureIso);
    assert.equal(dueJobs.length, 1);
    assert.equal(dueJobs[0].id, job1);
    assert.deepEqual(dueJobs[0].urls, ["https://f64-zpg-r.zdn.vn/bill1.jpg"]);

    // Update local cached file & retry escalation up to permanentFail after 6 attempts
    ledger.updatePendingPhotoJobLocalFile(job1, "retry-queue/retry-test.jpg", ".jpg");
    for (let attemptNum = 2; attemptNum <= 6; attemptNum++) {
      const r = ledger.markPendingPhotoJobRetry(job1, `Retry error #${attemptNum}`);
      assert.equal(r.attempts, attemptNum);
      assert.equal(r.permanentFail, false);
    }
    const finalRetry = ledger.markPendingPhotoJobRetry(job1, "Still down");
    assert.equal(finalRetry.attempts, 7);
    assert.equal(finalRetry.permanentFail, true);
    assert.equal(
      ledger.listDuePendingPhotoJobs(10, new Date(Date.now() + 999_999_999).toISOString()).length,
      0
    );

    // Separate job completes cleanly
    const job2 = ledger.enqueuePendingPhotoJob({
      groupId: grp.id,
      zaloGroupId: grp.zaloGroupId,
      senderZaloId: "u-idol",
      senderName: "Idol",
      msgId: "msg-photo-2",
      urls: ["https://f64-zpg-r.zdn.vn/bean2.jpg"],
      delaySeconds: 5,
    });
    ledger.markPendingPhotoJobCompleted(job2);
    assert.equal(
      ledger.listDuePendingPhotoJobs(10, new Date(Date.now() + 60_000).toISOString()).length,
      0
    );

    // 4. ADM Outgoing Bill Zero-Silent-Drop tests
    // Start group with +10,000,000 đ owed to Idol (Dư +10,000,000 đ)
    ledger.setTargetBalance({ groupId: grp.id, targetBalance: 10_000_000 });
    ledger.upsertAdmin({
      zaloUserId: "u-adm-tung",
      displayName: "Nguyễn Duy Tùng",
      role: "owner",
    });
    const BOT_OWN_UID = "u-bot-holy-999";

    // 4a. Manual bill sent directly from Bot's own Zalo account ("Hồ Ly") MUST be treated as Owner ADM outgoing (-3,000,000 đ)!
    const botSelfBill = await processor.handleImageMessage({
      group: grp,
      senderZaloId: BOT_OWN_UID,
      senderName: "Hồ Ly",
      botOwnZaloId: BOT_OWN_UID,
      imageBuffer: Buffer.from("bot-self-manual-bill-1"),
      originalExt: ".jpg",
      preParsed: {
        documentType: "transfer_bill",
        isTransferBill: true,
        transferStatus: "success",
        amount: 3_000_000,
        currency: "VND",
        bankName: "Techcombank",
        senderName: "NGUYEN DUY TUNG",
        senderAccount: null,
        receiverName: "TRAN THI IDOL",
        receiverAccount: "19038889990001",
        receiverBank: "Techcombank",
        transactionCode: "FT2612030001",
        transferTime: "2026-12-03 16:00:00",
        memo: "Tra tien dau",
        confidence: 0.96,
        reasoning: "Valid TCB transfer",
      },
    });
    assert.equal(botSelfBill.bill?.direction, "outgoing");
    assert.equal(botSelfBill.bill?.status, "approved");
    assert.equal(ledger.getCurrentBalance(grp.id), 7_000_000);
    assert.ok(botSelfBill.replyText?.includes("Đã chuyển: - 3.000.000"));

    // 4b. Cropped ADM bill (transferStatus="unknown" because top checkmark cropped, confidence=0.79, has bank/receiver evidence) -> auto-approves (-2,000,000 đ)!
    const croppedAdmBill = await processor.handleImageMessage({
      group: grp,
      senderZaloId: "u-adm-tung",
      senderName: "Nguyễn Duy Tùng",
      botOwnZaloId: BOT_OWN_UID,
      imageBuffer: Buffer.from("cropped-adm-bill-2"),
      originalExt: ".jpg",
      preParsed: {
        documentType: "transfer_bill",
        isTransferBill: true,
        transferStatus: "unknown",
        amount: 2_000_000,
        currency: "VND",
        bankName: "MB Bank",
        senderName: null,
        senderAccount: null,
        receiverName: "TRAN THI IDOL",
        receiverAccount: "19038889990001",
        receiverBank: "Techcombank",
        transactionCode: null,
        transferTime: "16:05 03/12/2026",
        memo: null,
        confidence: 0.79,
        reasoning: "Top header cropped, amount & receiver clear",
      },
    });
    assert.equal(croppedAdmBill.bill?.direction, "outgoing");
    assert.equal(croppedAdmBill.bill?.status, "approved");
    assert.equal(ledger.getCurrentBalance(grp.id), 5_000_000);
    assert.ok(croppedAdmBill.replyText?.includes("Đã chuyển: - 2.000.000"));

    // 4c. Very blurry ADM bill (confidence=0.65, transferStatus="pending") -> stays pending AND replies with 1-line `duyet Bxxxx` (ZERO silent drop!)
    const blurryAdmBill = await processor.handleImageMessage({
      group: grp,
      senderZaloId: "u-adm-tung",
      senderName: "Nguyễn Duy Tùng",
      botOwnZaloId: BOT_OWN_UID,
      imageBuffer: Buffer.from("blurry-adm-bill-3"),
      originalExt: ".jpg",
      preParsed: {
        documentType: "transfer_bill",
        isTransferBill: true,
        transferStatus: "pending",
        amount: 1_500_000,
        currency: "VND",
        bankName: "Vietcombank",
        senderName: null,
        senderAccount: null,
        receiverName: "TRAN THI IDOL",
        receiverAccount: null,
        receiverBank: null,
        transactionCode: null,
        transferTime: null,
        memo: null,
        confidence: 0.65,
        reasoning: "Blurry screenshot, status unclear",
      },
    });
    assert.equal(blurryAdmBill.bill?.direction, "outgoing");
    assert.equal(blurryAdmBill.bill?.status, "pending");
    assert.equal(ledger.getCurrentBalance(grp.id), 5_000_000);
    assert.ok(blurryAdmBill.replyText && blurryAdmBill.replyText.includes(`duyet ${blurryAdmBill.bill?.shortCode}`));

    // 4d. Non-ADM pending bill STILL stays silent (replyText === null) to preserve zero chat spam!
    const nonAdmPending = await processor.handleImageMessage({
      group: grp,
      senderZaloId: "u-idol-guest",
      senderName: "Khách",
      botOwnZaloId: BOT_OWN_UID,
      imageBuffer: Buffer.from("non-adm-blurry-4"),
      originalExt: ".jpg",
      preParsed: {
        documentType: "transfer_bill",
        isTransferBill: true,
        transferStatus: "pending",
        amount: 1_000_000,
        currency: "VND",
        bankName: "BIDV",
        senderName: "KHACH",
        senderAccount: null,
        receiverName: "RANDOM",
        receiverAccount: "99999999",
        receiverBank: "BIDV",
        transactionCode: null,
        transferTime: null,
        memo: null,
        confidence: 0.65,
        reasoning: "Unclear guest screenshot",
      },
    });
    assert.equal(nonAdmPending.bill?.direction, "incoming");
    assert.equal(nonAdmPending.bill?.status, "pending");
    assert.equal(nonAdmPending.replyText, null);
  } finally {
    db.close();
    fs.rmSync(tempUploads, { recursive: true, force: true });
  }
});

test("Multi-photo burst (5-7 photos at once): album dedup, multi-item extraction, crash-safe cursor, 2-stage parallel OCR + strict FIFO ledger & PO multi-QR queue", async () => {
  // 1. Album dedup when Zalo sends 7 photos with msgId="0" (truthy in JS!) & identical ts/cliMsgId
  const albumKeys = new Set<string>();
  for (let i = 0; i < 7; i++) {
    const key = resolveZaloMessageDedupKey({
      threadId: "z-grp-burst-7",
      data: {
        msgId: "0",
        cliMsgId: "1764758400000",
        ts: "1764758400000",
        msgType: "chat.photo",
        content: {
          href: `https://f64-zpg-r.zdn.vn/album/photo-${i + 1}.jpg`,
          params: JSON.stringify({
            groupLayoutId: "99887766",
            idInGroup: i,
            totalItemInGroup: 7,
            photoId: String(5000 + i),
          }),
        },
      },
    });
    assert.ok(key && key !== "0");
    albumKeys.add(key);
  }
  assert.equal(albumKeys.size, 7);

  // 2. Multi-photo container extraction (`params.photos` holding 7 photos in 1 payload!)
  const packedAlbum = extractPhotoItemsFromAttachment(
    {
      params: JSON.stringify({
        photos: Array.from({ length: 7 }, (_, i) => ({
          href: `https://f64-zpg-r.zdn.vn/packed/full-${i + 1}.jpg`,
          thumb: `https://f64-zpg-r.zdn.vn/packed/thumb-${i + 1}.jpg`,
        })),
      }),
    },
    "chat.photo"
  );
  assert.equal(packedAlbum.length, 7);
  assert.deepEqual(packedAlbum[0], [
    "https://f64-zpg-r.zdn.vn/packed/full-1.jpg",
    "https://f64-zpg-r.zdn.vn/packed/thumb-1.jpg",
  ]);
  assert.deepEqual(packedAlbum[6], [
    "https://f64-zpg-r.zdn.vn/packed/full-7.jpg",
    "https://f64-zpg-r.zdn.vn/packed/thumb-7.jpg",
  ]);

  // 3. Crash-safe watermark tracker (`InFlightCursorTracker`): NEVER jumps past unfinished earlier photos!
  const tracker = new InFlightCursorTracker();
  const seqs = Array.from({ length: 7 }, (_, i) =>
    tracker.begin(`act-${i + 1}`, 1_764_758_400_000 + i * 10)
  );
  // Photos #4, #2, #6 finish early while #1 and #3 are still running -> watermark MUST stay null!
  assert.equal(tracker.complete(seqs[3]), null);
  assert.equal(tracker.complete(seqs[1]), null);
  assert.equal(tracker.complete(seqs[5]), null);
  // Photo #1 finishes -> watermark advances safely to #2 (since #2 already finished, stopped before #3!)
  assert.deepEqual(tracker.complete(seqs[0]), {
    actionId: "act-2",
    tsMs: 1_764_758_400_010,
  });
  // Photo #3 finishes -> watermark jumps safely to #4!
  assert.deepEqual(tracker.complete(seqs[2]), {
    actionId: "act-4",
    tsMs: 1_764_758_400_030,
  });
  // Remaining #5 & #7 finish -> watermark reaches #7!
  assert.deepEqual(tracker.complete(seqs[4]), {
    actionId: "act-6",
    tsMs: 1_764_758_400_050,
  });
  assert.deepEqual(tracker.complete(seqs[6]), {
    actionId: "act-7",
    tsMs: 1_764_758_400_060,
  });
  assert.equal(tracker.pendingCount(), 0);

  // 4. End-to-end 7-photo simultaneous burst through ZaloBotManager 2-stage pipeline:
  //    - Parallel Stage 1 download + OCR (Photo #1 slow 85ms, Photos #2..#7 fast 15ms -> peakConcurrency >= 3!)
  //    - Strict Stage 2 FIFO commit order 1 -> 2 -> 3 -> 4 -> 5 -> 6 -> 7 (exact running balance!)
  //    - Plus partial failure test: 1 CDN fail + 1 OCR fail queued to SQLite without blocking other 5 photos!
  const db = new AppDatabase(":memory:");
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zalokc-burst7-"));
  const tempUploads = path.join(tempRoot, "uploads");
  fs.mkdirSync(tempUploads, { recursive: true });
  try {
    const config = new ConfigService(db);
    const ledger = new LedgerService(db);
    const parser = new GeminiBillParser(config);
    const processor = new MessageProcessor(ledger, config, parser, tempUploads);
    const sessionPath = path.join(tempRoot, "zalo-session.json");
    const bot = new ZaloBotManager(sessionPath, ledger, config, processor);

    ledger.createOwnerBank({
      bankName: "Techcombank",
      accountName: "NGUYEN DUY TUNG",
      accountNumber: "19036868686868",
    });
    const grp = ledger.upsertGroup({
      zaloGroupId: "z-burst-group-1",
      name: "CTV Burst 7 Anh",
      isActive: true,
      kcRate: 468,
    });

    const replies: string[] = [];
    let activePreParse = 0;
    let peakPreParse = 0;

    // Mock downloadImage, preParseImageForGroup, and enqueueGroupReply cleanly
    (bot as unknown as { downloadImage: (u: string | string[]) => Promise<{ buffer: Buffer; ext: string } | null> }).downloadImage =
      async (urlOrUrls) => {
        const first = Array.isArray(urlOrUrls) ? urlOrUrls[0] : urlOrUrls;
        if (first.includes("fail-cdn")) return null;
        await new Promise((r) => setTimeout(r, 8));
        return { buffer: Buffer.from(`img-bytes-${first}`), ext: ".jpg" };
      };

    (processor as unknown as {
      preParseImageForGroup: (
        g: typeof grp,
        buf: Buffer
      ) => Promise<{ imageHash: string; skippedDuplicate: boolean; parsedAI?: ParsedBillAI }>;
    }).preParseImageForGroup = async (_g, buf) => {
      const label = buf.toString("utf8");
      if (label.includes("fail-ocr")) {
        throw new Error("503 Gemini overloaded");
      }
      activePreParse += 1;
      peakPreParse = Math.max(peakPreParse, activePreParse);
      try {
        const idxMatch = label.match(/bill-(\d+)\.jpg/);
        const idx = idxMatch ? Number(idxMatch[1]) : 1;
        // Photo #1 deliberately takes longest (90ms) while #2..#7 finish fast (15ms)
        await new Promise((r) => setTimeout(r, idx === 1 ? 90 : 15));
        const amount = idx * 1_000_000;
        return {
          imageHash: `hash-${idx}`,
          skippedDuplicate: false,
          parsedAI: {
            documentType: "transfer_bill",
            isTransferBill: true,
            transferStatus: "success",
            amount,
            currency: "VND",
            bankName: "Techcombank",
            senderName: "KHACH BURST",
            senderAccount: null,
            receiverName: "NGUYEN DUY TUNG",
            receiverAccount: "19036868686868",
            receiverBank: "Techcombank",
            transactionCode: `FTBURST000${idx}`,
            transferTime: `2026-12-03 17:00:0${idx}`,
            memo: `Bill ${idx}`,
            confidence: 0.98,
            reasoning: `Valid bill #${idx}`,
          },
        };
      } finally {
        activePreParse -= 1;
      }
    };

    (bot as unknown as { enqueueGroupReply: (gid: string, text: string) => Promise<void> }).enqueueGroupReply =
      async (_gid, text) => {
        replies.push(text);
      };

    // Fire 7 simultaneous GroupMessage events (just like Zalo album burst!)
    const handleMsg = (bot as unknown as { handleIncomingMessage: (m: unknown) => Promise<void> })
      .handleIncomingMessage.bind(bot);

    const burstPromises = Array.from({ length: 7 }, (_, i) => {
      const idx = i + 1;
      return handleMsg({
        type: 1, // ThreadType.Group
        threadId: grp.zaloGroupId,
        isSelf: false,
        data: {
          msgId: `burst-msg-${idx}`,
          cliMsgId: `burst-cli-${idx}`,
          actionId: `act-burst-${idx}`,
          ts: String(1_764_758_500_000 + idx),
          uidFrom: "u-client-burst",
          dName: "Khách Burst",
          msgType: "chat.photo",
          content: {
            href: `https://f64-zpg-r.zdn.vn/burst/bill-${idx}.jpg`,
            thumb: `https://f64-zpg-r.zdn.vn/burst/thumb-${idx}.jpg`,
          },
        },
      });
    });

    await Promise.all(burstPromises);

    // Proof of parallel Stage-1 OCR AND strict Stage-2 FIFO ordering!
    assert.ok(peakPreParse >= 3, `Expected parallel OCR concurrency >= 3, got ${peakPreParse}`);
    assert.equal(replies.length, 7);
    assert.equal(ledger.getCurrentBalance(grp.id), 28_000_000); // 1M+2M+3M+4M+5M+6M+7M
    const expectedAmounts = [
      "1.000.000",
      "2.000.000",
      "3.000.000",
      "4.000.000",
      "5.000.000",
      "6.000.000",
      "7.000.000",
    ];
    const expectedRunningBalances = [
      "1.000.000",
      "3.000.000",
      "6.000.000",
      "10.000.000",
      "15.000.000",
      "21.000.000",
      "28.000.000",
    ];
    for (let i = 0; i < 7; i++) {
      assert.ok(
        replies[i].includes(`Nhận tiền: ${expectedAmounts[i]}`),
        `Reply #${i + 1} wrong amount: ${replies[i]}`
      );
      assert.ok(
        replies[i].includes(`Dư: ${expectedRunningBalances[i]}`),
        `Reply #${i + 1} wrong running balance: ${replies[i]}`
      );
    }
    assert.equal(ledger.getZaloLastGroupCursor().actionId, "act-burst-7");

    // Partial failure inside a burst: 1 CDN error + 1 OCR error BOTH queued to SQLite while valid #8 succeeds!
    const partialPromises = [
      handleMsg({
        type: 1,
        threadId: grp.zaloGroupId,
        isSelf: false,
        data: {
          msgId: "burst-fail-cdn",
          actionId: "act-burst-8",
          ts: "1764758500100",
          uidFrom: "u-client-burst",
          dName: "Khách Burst",
          msgType: "chat.photo",
          content: { href: "https://f64-zpg-r.zdn.vn/burst/fail-cdn.jpg" },
        },
      }),
      handleMsg({
        type: 1,
        threadId: grp.zaloGroupId,
        isSelf: false,
        data: {
          msgId: "burst-fail-ocr",
          actionId: "act-burst-9",
          ts: "1764758500101",
          uidFrom: "u-client-burst",
          dName: "Khách Burst",
          msgType: "chat.photo",
          content: { href: "https://f64-zpg-r.zdn.vn/burst/fail-ocr.jpg" },
        },
      }),
      handleMsg({
        type: 1,
        threadId: grp.zaloGroupId,
        isSelf: false,
        data: {
          msgId: "burst-ok-8",
          actionId: "act-burst-10",
          ts: "1764758500102",
          uidFrom: "u-client-burst",
          dName: "Khách Burst",
          msgType: "chat.photo",
          content: { href: "https://f64-zpg-r.zdn.vn/burst/bill-8.jpg" },
        },
      }),
    ];
    await Promise.all(partialPromises);
    assert.equal(ledger.getCurrentBalance(grp.id), 36_000_000); // +8M succeeded without being blocked!
    const queuedRetry = ledger.listDuePendingPhotoJobs(10, new Date(Date.now() + 60_000).toISOString());
    assert.equal(queuedRetry.length, 2);
    assert.ok(queuedRetry.some((j) => j.msgId === "burst-fail-cdn" && j.localFilePath === null));
    assert.ok(queuedRetry.some((j) => j.msgId === "burst-fail-ocr" && Boolean(j.localFilePath)));

    // 5. PO Multi-QR Queue: dropping 6 QR photos at once preserves ALL 6 in FIFO order (zero overwriting!)
    const poBuf = new PoOrderQrBuffer();
    for (let i = 1; i <= 6; i++) {
      const res = poBuf.feedBank({
        groupId: "g-po",
        senderZaloId: "u-po-sender",
        senderName: "Khách PO",
        bank: {
          bankCode: "ACB",
          bankName: "ACB",
          accountNumber: `25936200${i}`,
          accountName: `NGUYEN VAN ${i}`,
        },
        msgIds: [`qr-msg-${i}`],
      });
      assert.equal(res, null);
    }
    for (let i = 1; i <= 6; i++) {
      const paired = poBuf.feedAmount({
        groupId: "g-po",
        senderZaloId: "u-po-sender",
        senderName: "Khách PO",
        amountVnd: i * 10_000_000,
      });
      assert.ok(paired, `Expected QR #${i} to be preserved in FIFO queue`);
      assert.equal(paired?.bank.accountNumber, `25936200${i}`);
      assert.equal(paired?.amountVnd, i * 10_000_000);
    }
  } finally {
    db.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("PM2 restart catchup: requestOldMessages passes lastId=null to fetch newest missed bills and skips pre-restart history", async () => {
  const db = new AppDatabase(":memory:");
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zalokc-catchup-"));
  const tempUploads = path.join(tempRoot, "uploads");
  fs.mkdirSync(tempUploads, { recursive: true });
  try {
    const config = new ConfigService(db);
    const ledger = new LedgerService(db);
    const bigo = new BigoService(db, ledger, config);
    const parser = new GeminiBillParser(config);
    const processor = new MessageProcessor(ledger, config, parser, tempUploads, undefined, bigo);
    const sessionPath = path.join(tempRoot, "zalo-session.json");
    const bot = new ZaloBotManager(sessionPath, ledger, config, processor, bigo);

    const tomGroup = ledger.upsertGroup({
      zaloGroupId: "z-ctv-tom-478",
      name: "CTV TOM 478 -Tik 283",
      isActive: true,
      kcRate: 478,
    });

    // Simulate last saved cursor right before PM2 restarted (30 seconds ago)
    const now = Date.now();
    ledger.saveZaloLastGroupCursor("act-before-restart", now - 30_000);

    // Verify scheduleMissedMessagesCatchup calls requestOldMessages(ThreadType.Group, null) (NOT old actionId!)
    const requestedCalls: Array<{ type: number; lastId: string | null }> = [];
    const fakeApi = {
      listener: {
        requestOldMessages: (type: number, lastId: string | null) => {
          requestedCalls.push({ type, lastId });
        },
      },
    };
    (bot as unknown as { api: unknown }).api = fakeApi;
    (bot as unknown as { scheduleMissedMessagesCatchup: (api: unknown) => void }).scheduleMissedMessagesCatchup(
      fakeApi
    );
    await new Promise((r) => setTimeout(r, 750));
    assert.equal(requestedCalls.length, 1);
    assert.equal(requestedCalls[0].type, 1); // ThreadType.Group
    assert.equal(requestedCalls[0].lastId, null); // MUST be null to pull NEWEST missed messages!

    // Now simulate old_messages response containing:
    //  1) An ancient message from 3 minutes before restart -> MUST be skipped!
    //  2) The brand-new LiveHouseVN ($220) bean withdrawal sent DURING the restart -> MUST be recovered & queued!
    (bot as unknown as { downloadImage: (u: string | string[]) => Promise<{ buffer: Buffer; ext: string } | null> }).downloadImage =
      async (u) => {
        const url = Array.isArray(u) ? u[0] : u;
        return { buffer: Buffer.from(`img-${url}`), ext: ".jpg" };
      };
    (processor as unknown as {
      preParseImageForGroup: (
        g: typeof tomGroup,
        buf: Buffer
      ) => Promise<{ imageHash: string; skippedDuplicate: boolean; parsedAI?: ParsedBillAI }>;
    }).preParseImageForGroup = async (_g, buf) => ({
      imageHash: `hash-${buf.toString("utf8")}`,
      skippedDuplicate: false,
      parsedAI: {
        documentType: "bigo_bean_withdraw",
        isTransferBill: false,
        transferStatus: "unknown",
        amount: null,
        currency: "USD",
        bankName: "MB Bank",
        senderName: null,
        senderAccount: null,
        receiverName: "Dang Truong Vu",
        receiverAccount: "982982",
        receiverBank: "MB Bank",
        transactionCode: null,
        transferTime: "2026-12-04 21:46:21",
        memo: null,
        bigoId: "LiveHouseVN",
        beansAmount: 46200,
        usdAmount: 220,
        bigoResellerName: "HỒ LY",
        bigoOrderStatus: "under_review",
        confidence: 0.99,
        reasoning: "Valid Bigo bean withdraw receipt",
      },
    });
    (bot as unknown as { enqueueGroupReply: () => Promise<void> }).enqueueGroupReply = async () => {};

    await (bot as unknown as { handleCatchupOldGroupMessages: (msgs: unknown[]) => Promise<void> }).handleCatchupOldGroupMessages(
      [
        {
          type: 1,
          threadId: tomGroup.zaloGroupId,
          isSelf: false,
          data: {
            msgId: "old-pre-restart-msg",
            ts: String(now - 3 * 60_000),
            uidFrom: "u-tom",
            dName: "Dang Truong Vu Tomsalad",
            msgType: "chat.photo",
            content: { href: "https://f64-zpg-r.zdn.vn/old-before-restart.jpg" },
          },
        },
        {
          type: 1,
          threadId: tomGroup.zaloGroupId,
          isSelf: false,
          data: {
            msgId: "missed-during-restart-msg",
            actionId: "act-during-restart",
            ts: String(now - 10_000),
            uidFrom: "u-tom",
            dName: "Dang Truong Vu Tomsalad",
            msgType: "chat.photo",
            content: { href: "https://f64-zpg-r.zdn.vn/livehousevn-220.jpg" },
          },
        },
      ]
    );

    const verifying = bigo.listOrders({ groupId: tomGroup.id, status: ["verifying"] });
    assert.equal(verifying.length, 1);
    assert.equal(verifying[0].bigoId, "LiveHouseVN");
    assert.equal(verifying[0].usdAmount, 220);
    assert.equal(verifying[0].beansAmount, 46200);
    assert.equal(ledger.hasZaloMessageBeenProcessed("missed-during-restart-msg"), true);
    assert.equal(ledger.hasZaloMessageBeenProcessed("old-pre-restart-msg"), false);
  } finally {
    db.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("unmapped auto-confirmed orders never poison hasForceRequests and current-month force never triggers previous-month sweep", async () => {
  const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), "zalokc-force-hint-"));
  const db = new AppDatabase(":memory:");
  const config = new ConfigService(db);
  const ledger = new LedgerService(db);
  const bigo = new BigoService(db, ledger, config);

  try {
    const nowDate = new Date();
    const curYear = nowDate.getFullYear();
    const curMonth = nowDate.getMonth() + 1;
    const prevYear = curMonth === 1 ? curYear - 1 : curYear;
    const prevMonth = curMonth === 1 ? 12 : curMonth - 1;
    const curPrefix = `${curYear}-${String(curMonth).padStart(2, "0")}`;
    const prevPrefix = `${prevYear}-${String(prevMonth).padStart(2, "0")}`;
    const curOrderTime = `${curPrefix}-04 10:00:00`;
    const prevOrderTime = `${prevPrefix}-28 18:00:00`;

    const activeGroup = ledger.upsertGroup({
      zaloGroupId: "grp-force-test",
      name: "CTV Force Test",
      isActive: true,
    });

    // 1. Auto-confirming an order whose idol has NO Zalo group yet must NEVER poison hasForceRequests!
    const unmappedRes = await bigo.enqueueImmediateUnconfirmedAfterPaymentConfirm({
      uploadsDir: tempUploads,
      bigoId: "NoZaloIdol99",
      usdAmount: 50,
      beansAmount: 10500,
      orderTime: curOrderTime,
      portalOrderKey: `nozaloidol99|50.00|${curOrderTime}`,
    });
    assert.equal(unmappedRes.queued, false);
    assert.equal(unmappedRes.reason, "awaiting_zalo_bill");

    const hintAfterUnmapped = bigo.getUnconfirmedScanHint(nowDate);
    assert.equal(hintAfterUnmapped.hasForceRequests, false);
    assert.equal(hintAfterUnmapped.hasPrevMonthForceRequests, false);

    // 2. Legacy poisoned row (group_id IS NULL + force_remind_requested_at IS NOT NULL) auto-heals!
    db.db
      .prepare(
        `UPDATE bigo_unconfirmed_reminders SET force_remind_requested_at = ? WHERE portal_order_key = ?`
      )
      .run(nowDate.toISOString(), `nozaloidol99|50.00|${curOrderTime}`);
    const hintAfterHeal = bigo.getUnconfirmedScanHint(nowDate);
    assert.equal(hintAfterHeal.hasForceRequests, false);
    assert.equal(hintAfterHeal.hasPrevMonthForceRequests, false);

    // 3. Clicking "Nhắc ngay" on a CURRENT-month order sets hasForceRequests=true,
    //    but hasPrevMonthForceRequests=false and manualScanRequested=false (never flips to previous month!)
    const curKey = `curmonthidol|100.00|${curOrderTime}`;
    db.db
      .prepare(
        `INSERT INTO bigo_unconfirmed_reminders (
          portal_order_key, bigo_order_id, group_id, zalo_group_id, group_name, bigo_id,
          beans_amount, usd_amount, order_time, portal_status, status,
          first_seen_at, last_seen_at, reminder_count, updated_at
        ) VALUES (?, 'ord-cur-force-1', ?, ?, ?, 'CurMonthIdol', 21000, 100, ?, 'Hóa đơn chưa được xác nhận', 'tracking', ?, ?, 0, ?)`
      )
      .run(curKey, activeGroup.id, activeGroup.zaloGroupId, activeGroup.name, curOrderTime, nowDate.toISOString(), nowDate.toISOString(), nowDate.toISOString());

    bigo.requestImmediateReminder(curKey);
    const hintCurForce = bigo.getUnconfirmedScanHint(nowDate);
    assert.equal(hintCurForce.hasForceRequests, true);
    assert.equal(hintCurForce.hasPrevMonthForceRequests, false);
    assert.equal(hintCurForce.manualScanRequested, false);

    // 4. Clicking "Nhắc ngay" on a PREVIOUS-month order sets hasPrevMonthForceRequests=true!
    const prevKey = `prevmonthidol|75.00|${prevOrderTime}`;
    db.db
      .prepare(
        `INSERT INTO bigo_unconfirmed_reminders (
          portal_order_key, bigo_order_id, group_id, zalo_group_id, group_name, bigo_id,
          beans_amount, usd_amount, order_time, portal_status, status,
          first_seen_at, last_seen_at, reminder_count, updated_at
        ) VALUES (?, 'ord-prev-force-1', ?, ?, ?, 'PrevMonthIdol', 15750, 75, ?, 'Hóa đơn chưa được xác nhận', 'tracking', ?, ?, 0, ?)`
      )
      .run(prevKey, activeGroup.id, activeGroup.zaloGroupId, activeGroup.name, prevOrderTime, nowDate.toISOString(), nowDate.toISOString(), nowDate.toISOString());

    bigo.requestImmediateReminder(prevKey);
    const hintPrevForce = bigo.getUnconfirmedScanHint(nowDate);
    assert.equal(hintPrevForce.hasForceRequests, true);
    assert.equal(hintPrevForce.hasPrevMonthForceRequests, true);

    // 5. Force flags older than 15 minutes auto-expire so orphaned rows never loop forever!
    const twentyMinsLater = new Date(Date.now() + 20 * 60_000);
    const hintExpired = bigo.getUnconfirmedScanHint(twentyMinsLater);
    assert.equal(hintExpired.hasForceRequests, false);
    assert.equal(hintExpired.hasPrevMonthForceRequests, false);
  } finally {
    db.close();
    fs.rmSync(tempUploads, { recursive: true, force: true });
  }
});

test("Bigo portal verification strictly enforces exact USD match on server before crediting ledger", () => {
  const db = new AppDatabase(":memory:");
  const config = new ConfigService(db);
  const ledger = new LedgerService(db);
  const bigo = new BigoService(db, ledger, config);

  try {
    const group = ledger.upsertGroup({
      zaloGroupId: "grp-usd-guard",
      name: "CTV USD Guard",
      isActive: true,
    });
    ledger.updateGroup(group.id, { beanRate: 25000 });
    const groupWithRate = ledger.getGroupById(group.id)!;

    const mkOrder = (usd: number, suffix: string) =>
      bigo.createOrderFromBill({
        group: groupWithRate,
        senderZaloId: "u-ctv",
        senderName: "CTV",
        parsedAI: {
          documentType: "bigo_bean_withdraw",
          isTransferBill: false,
          transferStatus: "success",
          amount: null,
          currency: "USD",
          bankName: "MB Bank",
          senderName: null,
          senderAccount: null,
          receiverName: "Tester",
          receiverAccount: "123456",
          receiverBank: "MB Bank",
          transactionCode: null,
          transferTime: `2026-12-04 22:50:0${suffix}`,
          memo: null,
          bigoId: "StrictUsdIdol",
          beansAmount: Math.round(usd * 210),
          usdAmount: usd,
          bigoResellerName: "HỒ LY",
          bigoOrderStatus: "under_review",
          confidence: 0.99,
          reasoning: "Bigo receipt",
        },
        imagePath: null,
        imageHash: `hash-strict-usd-${suffix}`,
      });

    // 1. Portal USD differs ($210 vs bill $220) -> MUST refuse credit & stay pending!
    const mismatchOrder = mkOrder(220, "1");
    const mismatchRes = bigo.submitVerificationResult(mismatchOrder.id, {
      verified: true,
      bigoId: "StrictUsdIdol",
      usdAmount: 210,
      beansAmount: 44100,
      orderTime: "2026-12-04 22:50:01",
      portalStatus: "Chưa thanh toán",
    });
    assert.equal(mismatchRes.order.status, "pending");
    assert.equal(mismatchRes.entry, null);
    assert.equal(ledger.getCurrentBalance(group.id), 0);
    assert.ok(mismatchRes.order.rejectReason?.includes("không khớp với bill"));

    // 2. Portal USD matches exact cent ($220.00 == $220.00) -> credits exact VND!
    const exactOrder = mkOrder(220, "2");
    const exactRes = bigo.submitVerificationResult(exactOrder.id, {
      verified: true,
      bigoId: "StrictUsdIdol",
      usdAmount: 220,
      beansAmount: 46200,
      orderTime: "2026-12-04 22:50:02",
      portalStatus: "Chưa thanh toán",
    });
    assert.equal(exactRes.order.status, "approved");
    assert.ok(exactRes.entry);
    assert.equal(ledger.getCurrentBalance(group.id), 220 * 25000);
  } finally {
    db.close();
  }
});

test("Strict per-order group isolation: switching CTVs between months or same-day orders NEVER sends reminders to the wrong group", async () => {
  const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), "zalokc-cross-ctv-"));
  const db = new AppDatabase(":memory:");
  const config = new ConfigService(db);
  const ledger = new LedgerService(db);
  const bigo = new BigoService(db, ledger, config);

  try {
    const ctvA = ledger.upsertGroup({ zaloGroupId: "z-ctv-a", name: "CTV A 💎", isActive: true });
    const ctvB = ledger.upsertGroup({ zaloGroupId: "z-ctv-b", name: "CTV B 💎", isActive: true });
    ledger.updateGroup(ctvA.id, { beanRate: 25000 });
    ledger.updateGroup(ctvB.id, { beanRate: 25000 });
    const grpA = ledger.getGroupById(ctvA.id)!;
    const grpB = ledger.getGroupById(ctvB.id)!;

    const createAndVerify = (grp: typeof grpA, usd: number, orderTime: string, hash: string) => {
      const o = bigo.createOrderFromBill({
        group: grp,
        senderZaloId: "u-ctv",
        senderName: grp.name,
        parsedAI: {
          documentType: "bigo_bean_withdraw",
          isTransferBill: false,
          transferStatus: "success",
          amount: null,
          currency: "USD",
          bankName: "MB Bank",
          senderName: null,
          senderAccount: null,
          receiverName: "Idol",
          receiverAccount: "123456",
          receiverBank: "MB Bank",
          transactionCode: null,
          transferTime: orderTime,
          memo: null,
          bigoId: "SwitchIdol88",
          beansAmount: usd * 210,
          usdAmount: usd,
          bigoResellerName: "HỒ LY",
          bigoOrderStatus: "under_review",
          confidence: 0.99,
          reasoning: "Bigo bill",
        },
        imagePath: null,
        imageHash: hash,
      });
      return bigo.submitVerificationResult(o.id, {
        verified: true,
        bigoId: "SwitchIdol88",
        usdAmount: usd,
        beansAmount: usd * 210,
        orderTime,
        portalStatus: "Chưa thanh toán",
      }).order;
    };

    // 1. Month 1 (Nov): SwitchIdol88 withdrew $100 ONLY via CTV A (100% historical history belongs to CTV A!)
    createAndVerify(grpA, 100, "2026-11-20 14:00:00", "h-nov-a");

    // 2. Month 2 (Dec): SwitchIdol88 switches to CTV B and places a new $200 order on Bigo BEFORE bill is sent to CTV B.
    //    MUST NOT guess CTV A from historical Bigo ID!
    const immBeforeBill = await bigo.enqueueImmediateUnconfirmedAfterPaymentConfirm({
      uploadsDir: tempUploads,
      bigoId: "SwitchIdol88",
      usdAmount: 200,
      beansAmount: 42000,
      orderTime: "2026-12-05 10:00:00",
      portalOrderKey: "switchidol88|200.00|2026-12-05 10:00:00",
    });
    assert.equal(immBeforeBill.queued, false);
    assert.equal(immBeforeBill.reason, "awaiting_zalo_bill");

    const syncBeforeBill = bigo.syncUnconfirmedSnapshot({
      unconfirmed: [
        {
          bigoId: "SwitchIdol88",
          usdAmount: 200,
          beansAmount: 42000,
          orderTime: "2026-12-05 10:00:00",
          portalStatus: "Hóa đơn chưa được xác nhận",
        },
      ],
      fullScan: false,
      now: new Date("2026-12-05T10:05:00+07:00"),
    });
    assert.deepEqual(syncBeforeBill.dueKeys, []);

    // 3. Same-day same-USD cross-CTV isolation:
    //    $100 order at 10:30 sent in CTV A; brand-new $100 order at 15:00 on Bigo (belonging to CTV B, bill not sent yet).
    //    The 15:00 card MUST NOT hijack CTV A's 10:30 order!
    createAndVerify(grpA, 100, "2026-12-05 10:30:00", "h-dec-a-1030");
    const syncCrossSameDay = bigo.syncUnconfirmedSnapshot({
      unconfirmed: [
        {
          bigoId: "SwitchIdol88",
          usdAmount: 100,
          beansAmount: 21000,
          orderTime: "2026-12-05 15:00:00",
          portalStatus: "Hóa đơn chưa được xác nhận",
        },
      ],
      fullScan: false,
      now: new Date("2026-12-05T15:05:00+07:00"),
    });
    assert.deepEqual(syncCrossSameDay.dueKeys, []);

    // 4. Now CTV B sends & verifies the exact $200 bill (10:00:00) -> deferred reminder goes ONLY to CTV B!
    const decBOrder = createAndVerify(grpB, 200, "2026-12-05 10:00:00", "h-dec-b-200");
    const deferredB = await bigo.triggerDeferredImmediateUnconfirmedForApprovedOrder(decBOrder, tempUploads);
    assert.equal(deferredB.queued, true);
    const queuedItem = bigo.getNextPendingUnconfirmedQueueItem();
    assert.ok(queuedItem);
    assert.equal(queuedItem!.groupId, grpB.id);
    assert.equal(queuedItem!.zaloGroupId, grpB.zaloGroupId);

    // 5. Legacy Tier-4 guessed row (bigo_order_id IS NULL + group_id = CTV A) self-heals on BigoService startup!
    db.db
      .prepare(
        `INSERT INTO bigo_unconfirmed_reminders (
          portal_order_key, bigo_order_id, group_id, zalo_group_id, group_name,
          bigo_id, beans_amount, usd_amount, order_time, portal_status, status,
          first_seen_at, last_seen_at, reminder_count, updated_at
        ) VALUES ('switchidol88|333.00|2026-12-05 11:00:00', NULL, ?, ?, ?, 'SwitchIdol88', 69930, 333, '2026-12-05 11:00:00', 'Hóa đơn chưa được xác nhận', 'tracking', ?, ?, 0, ?)`
      )
      .run(grpA.id, grpA.zaloGroupId, grpA.name, new Date().toISOString(), new Date().toISOString(), new Date().toISOString());

    // Constructing a fresh BigoService (like VPS restart) auto-unlinks legacy guessed rows!
    const restartedBigo = new BigoService(db, ledger, config);
    const healedRow = db.db
      .prepare("SELECT group_id, zalo_group_id FROM bigo_unconfirmed_reminders WHERE portal_order_key = ?")
      .get("switchidol88|333.00|2026-12-05 11:00:00") as { group_id: string | null; zalo_group_id: string | null };
    assert.equal(healedRow.group_id, null);
    assert.equal(healedRow.zalo_group_id, null);
    assert.equal(restartedBigo.listUnconfirmedReminders({ status: ["tracking"] }).some((r) => r.portalOrderKey === "switchidol88|333.00|2026-12-05 11:00:00" && r.groupId !== null), false);
  } finally {
    db.close();
    fs.rmSync(tempUploads, { recursive: true, force: true });
  }
});
