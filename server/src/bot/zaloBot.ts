import crypto from "node:crypto";
import EventEmitter from "node:events";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import {
  GroupEventType,
  LoginQRCallbackEventType,
  ThreadType,
  Zalo,
  type API,
  type Credentials,
  type GroupEvent,
  type GroupMessage,
  type Message,
  type TAttachmentContent,
  type UserMessage,
} from "zca-js";
import { formatBeanRateTiersLines, parseBeanRateTiersMessage } from "../services/beanRate.js";
import type { BcmsService } from "../services/bcmsService.js";
import { isBeanEmojiGroup, type BigoService } from "../services/bigoService.js";
import type { ConfigService } from "../services/configService.js";
import { AsyncSemaphore } from "../services/geminiBillParser.js";
import { isDefaultDebitThuGroupName, isThuGroupName, shouldAutoEnableGroup, type LedgerService } from "../services/ledger.js";
import { shouldEnableCustomerPayoutQr, type MessageProcessor } from "../services/messageProcessor.js";
import {
  decodeVietQrFromImageBuffer,
  extractBoardItemCandidateTexts,
  extractBoardItemImageUrls,
  parseCustomerBankAccountFromPinnedText,
} from "../services/vietqr.js";
import type { Group, ParsedBillAI, ZaloBotStatus, ZaloConnectionState } from "../types.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toDataUrlPng(raw: string): string {
  if (raw.startsWith("data:image/")) return raw;
  return `data:image/png;base64,${raw}`;
}

function normalizeVietnameseSimple(input: string): string {
  return input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/Đ/g, "D")
    .replace(/đ/g, "d")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function parseScanHistoryStkCommand(
  rawText: string
): "bean" | "thu" | "all" | null {
  const norm = normalizeVietnameseSimple(rawText);
  if (!norm || norm.length > 80) return null;
  if (
    /^(?:quet|luu|dong bo)\s+(?:lich\s+su|tong\s+hop|tin\s+nhan|chat)\s+(?:stk\s+)?(?:tat\s+ca|all|ca\s+2|het)$/.test(
      norm
    ) ||
    /^(?:quet|luu)\s+stk\s+(?:tat\s+ca|all)$/.test(norm)
  ) {
    return "all";
  }
  if (
    /^(?:quet|luu|dong bo)\s+(?:lich\s+su|tong\s+hop|tin\s+nhan|chat)\s+(?:stk\s+)?(?:nhom\s+)?thu$/.test(
      norm
    ) ||
    /^(?:quet|luu)\s+stk\s+(?:nhom\s+)?thu$/.test(norm)
  ) {
    return "thu";
  }
  if (
    /^(?:quet|luu|dong bo)\s+(?:lich\s+su|tong\s+hop|tin\s+nhan|chat)(?:\s+stk)?(?:\s+(?:nhom\s+)?(?:dau|rut\s+dau|🫘))?$/.test(
      norm
    ) ||
    /^(?:quet|luu)\s+stk(?:\s+(?:nhom\s+)?(?:dau|rut\s+dau|🫘))?$/.test(norm)
  ) {
    return "bean";
  }
  return null;
}

export function sortHistoryMessagesNewestFirst<
  T extends { data?: { ts?: string | number; msgId?: string | number } },
>(messages: T[]): T[] {
  return [...messages].sort((a, b) => {
    const tsDiff = Number(b?.data?.ts || 0) - Number(a?.data?.ts || 0);
    if (tsDiff !== 0) return tsDiff;
    return Number(b?.data?.msgId || 0) - Number(a?.data?.msgId || 0);
  });
}

const NON_IMAGE_FILE_EXT_RE =
  /\.(?:mp4|mov|avi|mkv|webm|mp3|wav|m4a|aac|ogg|pdf|doc|docx|xls|xlsx|ppt|pptx|zip|rar|7z|apk|exe|txt|csv)(\?|$)/i;
const IMAGE_FILE_EXT_RE = /\.(?:jpg|jpeg|png|webp|gif|bmp|heic|heif|avif)(\?|$)/i;

/**
 * Validates actual image magic bytes so Zalo HD / Original-File photos served with
 * `content-type: application/octet-stream` are NEVER dropped!
 */
export function detectImageFormatFromBytes(
  buf: Buffer,
  contentTypeHint = ""
): { valid: boolean; ext: string } {
  if (!buf || buf.length < 12) return { valid: false, ext: ".jpg" };
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { valid: true, ext: ".jpg" };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { valid: true, ext: ".png" };
  }
  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { valid: true, ext: ".webp" };
  }
  // GIF: GIF8
  if (buf.subarray(0, 4).toString("ascii") === "GIF8") {
    return { valid: true, ext: ".gif" };
  }
  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return { valid: true, ext: ".bmp" };
  }
  // HEIC / HEIF / AVIF ISO BMFF container: ....ftyp(heic|heix|mif1|msf1|avif)
  if (buf.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buf.subarray(8, 12).toString("ascii").toLowerCase();
    if (["heic", "heix", "hevc", "hevx", "mif1", "msf1", "avif"].includes(brand)) {
      return { valid: true, ext: brand === "avif" ? ".avif" : ".heic" };
    }
  }
  const ct = contentTypeHint.toLowerCase();
  if (ct.startsWith("image/")) {
    const ext = ct.includes("png") ? ".png" : ct.includes("webp") ? ".webp" : ".jpg";
    return { valid: true, ext };
  }
  return { valid: false, ext: ".jpg" };
}

function extractSinglePhotoUrlsFromObj(
  attach: Record<string, unknown>,
  msgType: string
): string[] {
  const titleStr = typeof attach.title === "string" ? attach.title.trim() : "";
  if (titleStr && NON_IMAGE_FILE_EXT_RE.test(titleStr)) {
    return [];
  }

  const rawCandidates: string[] = [];
  const pushUrl = (v: unknown) => {
    if (typeof v === "string") {
      const clean = v.trim();
      if (/^https?:\/\//i.test(clean) && !NON_IMAGE_FILE_EXT_RE.test(clean)) {
        rawCandidates.push(clean);
      }
    }
  };

  pushUrl(attach.href);
  pushUrl(attach.hd);
  pushUrl(attach.hdUrl);
  pushUrl(attach.normal);
  pushUrl(attach.normalUrl);
  pushUrl(attach.oriUrl);
  pushUrl(attach.rawUrl);
  pushUrl(attach.url);

  let parsedParams: Record<string, unknown> | null = null;
  if (typeof attach.params === "string" && attach.params.trim().startsWith("{")) {
    try {
      const p = JSON.parse(attach.params);
      if (p && typeof p === "object" && !Array.isArray(p)) {
        parsedParams = p as Record<string, unknown>;
      }
    } catch {
      // ignore non-JSON params
    }
  } else if (attach.params && typeof attach.params === "object" && !Array.isArray(attach.params)) {
    parsedParams = attach.params as Record<string, unknown>;
  }

  if (parsedParams) {
    pushUrl(parsedParams.hd);
    pushUrl(parsedParams.hdUrl);
    pushUrl(parsedParams.oriUrl);
    pushUrl(parsedParams.rawUrl);
    pushUrl(parsedParams.normal);
    pushUrl(parsedParams.normalUrl);
    pushUrl(parsedParams.href);
    pushUrl(parsedParams.url);
    pushUrl(parsedParams.thumb);
    pushUrl(parsedParams.thumbUrl);
  }

  // Always keep thumb last as reliable fallback if full-res href fails/403s
  pushUrl(attach.thumb);
  pushUrl(attach.thumbUrl);

  const unique = Array.from(new Set(rawCandidates));
  if (unique.length === 0) return [];

  const isExplicitPhotoType =
    msgType.includes("photo") ||
    msgType.includes("image") ||
    IMAGE_FILE_EXT_RE.test(titleStr);

  if (isExplicitPhotoType) {
    return unique;
  }

  // For generic/file/forwarded attachments, accept URLs that clearly point to an image file or Zalo photo CDN
  return unique.filter(
    (u) =>
      IMAGE_FILE_EXT_RE.test(u) ||
      (u.includes("zdn.vn") && !u.includes("/video/") && !u.includes("/voice/")) ||
      (u.includes("zalo") && (u.includes("photo") || u.includes("image") || u.includes("jpg") || u.includes("png")))
  );
}

/**
 * Extracts ALL distinct photo items from a Zalo attachment payload (returns `string[][]`, where each
 * inner array is the ordered fallback URL list for 1 photo).
 * Supports BOTH:
 *  - Standard single-photo attachments (with `href -> hd -> normal -> oriUrl -> thumb` fallbacks), AND
 *  - Multi-photo album containers (`content` as array, or `params.photos / items / medias / list / attachments`).
 */
export function extractPhotoItemsFromAttachment(
  content: unknown,
  msgTypeRaw = ""
): string[][] {
  if (!content || typeof content !== "object") return [];
  const msgType = String(msgTypeRaw || "").toLowerCase();
  // Explicitly skip videos, voices, stickers, GIF stickers, and audio clips
  if (
    msgType.includes("video") ||
    msgType.includes("voice") ||
    msgType.includes("audio") ||
    msgType.includes("sticker") ||
    msgType.includes("gif")
  ) {
    return [];
  }

  const results: string[][] = [];
  const seenPrimary = new Set<string>();
  const addItem = (urls: string[]) => {
    if (urls.length === 0) return;
    const primary = urls[0];
    if (seenPrimary.has(primary)) return;
    seenPrimary.add(primary);
    results.push(urls);
  };

  if (Array.isArray(content)) {
    for (const el of content) {
      if (typeof el === "string" && /^https?:\/\//i.test(el.trim()) && !NON_IMAGE_FILE_EXT_RE.test(el.trim())) {
        addItem([el.trim()]);
      } else if (el && typeof el === "object") {
        for (const sub of extractPhotoItemsFromAttachment(el, msgTypeRaw)) {
          addItem(sub);
        }
      }
    }
    return results;
  }

  const attach = content as Partial<TAttachmentContent> & Record<string, unknown>;
  const titleStr = typeof attach.title === "string" ? attach.title.trim() : "";
  if (titleStr && NON_IMAGE_FILE_EXT_RE.test(titleStr)) {
    return [];
  }

  // Check for multi-photo container arrays inside `attach` or parsed JSON `attach.params`
  const containerArrays: unknown[][] = [];
  const collectNestedArrays = (obj: Record<string, unknown>) => {
    for (const key of ["photos", "items", "medias", "mediaList", "list", "attachments"]) {
      const val = obj[key];
      if (Array.isArray(val) && val.length > 0) {
        containerArrays.push(val);
      }
    }
  };
  collectNestedArrays(attach);
  if (typeof attach.params === "string" && attach.params.trim().startsWith("{")) {
    try {
      const p = JSON.parse(attach.params);
      if (p && typeof p === "object" && !Array.isArray(p)) {
        collectNestedArrays(p as Record<string, unknown>);
      }
    } catch {
      // ignore non-JSON params
    }
  } else if (attach.params && typeof attach.params === "object" && !Array.isArray(attach.params)) {
    collectNestedArrays(attach.params as Record<string, unknown>);
  }

  for (const arr of containerArrays) {
    for (const item of arr) {
      if (typeof item === "string") {
        const clean = item.trim();
        if (/^https?:\/\//i.test(clean) && !NON_IMAGE_FILE_EXT_RE.test(clean)) {
          addItem([clean]);
        }
      } else if (item && typeof item === "object" && !Array.isArray(item)) {
        const urls = extractSinglePhotoUrlsFromObj(item as Record<string, unknown>, msgType || "chat.photo");
        addItem(urls);
      }
    }
  }

  if (results.length > 0) {
    return results;
  }

  const single = extractSinglePhotoUrlsFromObj(attach, msgType);
  if (single.length > 0) {
    return [single];
  }
  return [];
}

/**
 * Extracts ALL ordered candidate photo URLs for the primary photo of a Zalo attachment object
 * (href, hd, normal, oriUrl, parsed JSON `params`, and `thumb` fallback).
 */
export function extractPhotoUrlsFromAttachment(
  content: unknown,
  msgTypeRaw = ""
): string[] {
  return extractPhotoItemsFromAttachment(content, msgTypeRaw)[0] ?? [];
}

function normalizeValidZaloId(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  const clean = String(raw).trim();
  if (!clean || clean === "0" || clean === "null" || clean === "undefined") return "";
  return clean;
}

/**
 * Computes a collision-free dedup key for an incoming Zalo message, specifically guarding against
 * multi-photo albums (5-7+ photos sent at once) where `msgId` can occasionally be `"0"` (truthy in JS!)
 * or where multiple photos share a timestamp/cliMsgId.
 */
export function resolveZaloMessageDedupKey(msg: {
  threadId?: string;
  data?: {
    msgId?: string | number;
    realMsgId?: string | number;
    cliMsgId?: string | number;
    ts?: string | number;
    content?: unknown;
    msgType?: string;
  };
}): string {
  const data = msg?.data;
  if (!data) return "";

  const serverId = normalizeValidZaloId(data.msgId) || normalizeValidZaloId(data.realMsgId);
  if (serverId) return serverId;

  const cliId = normalizeValidZaloId(data.cliMsgId);
  const content = data.content;
  let photoDisambiguator = "";

  if (content && typeof content === "object" && !Array.isArray(content)) {
    const obj = content as Record<string, unknown>;
    let parsedParams: Record<string, unknown> | null = null;
    if (typeof obj.params === "string" && obj.params.trim().startsWith("{")) {
      try {
        const p = JSON.parse(obj.params);
        if (p && typeof p === "object" && !Array.isArray(p)) {
          parsedParams = p as Record<string, unknown>;
        }
      } catch {
        // ignore
      }
    } else if (obj.params && typeof obj.params === "object" && !Array.isArray(obj.params)) {
      parsedParams = obj.params as Record<string, unknown>;
    }

    const photoId = normalizeValidZaloId(obj.photoId ?? parsedParams?.photoId);
    const idInGroup =
      obj.idInGroup !== undefined && obj.idInGroup !== null
        ? String(obj.idInGroup).trim()
        : parsedParams?.idInGroup !== undefined && parsedParams?.idInGroup !== null
          ? String(parsedParams.idInGroup).trim()
          : "";
    const groupLayoutId = normalizeValidZaloId(obj.groupLayoutId ?? parsedParams?.groupLayoutId);
    const firstUrl = extractPhotoUrlsFromAttachment(content, data.msgType)[0] ?? "";
    const urlHash = firstUrl
      ? crypto.createHash("sha1").update(firstUrl).digest("hex").slice(0, 10)
      : "";

    const parts = [
      photoId ? `p:${photoId}` : "",
      groupLayoutId ? `gl:${groupLayoutId}` : "",
      idInGroup !== "" ? `idx:${idInGroup}` : "",
      urlHash ? `u:${urlHash}` : "",
    ].filter(Boolean);
    if (parts.length > 0) {
      photoDisambiguator = parts.join("|");
    }
  }

  if (cliId) {
    return photoDisambiguator ? `${cliId}::${photoDisambiguator}` : cliId;
  }

  const ts = normalizeValidZaloId(data.ts);
  if (photoDisambiguator) {
    return `${msg.threadId || "g"}::${ts || "0"}::${photoDisambiguator}`;
  }
  return "";
}

/**
 * Crash-safe watermark tracker for incoming Zalo group messages:
 * ensures `zalo_last_group_action_id` ONLY advances once a message AND every earlier in-flight
 * message has either finished processing OR been durably persisted in `pending_photo_jobs`!
 */
export class InFlightCursorTracker {
  private nextSeq = 1;
  private readonly entries: Array<{
    seq: number;
    actionId: string | null;
    tsMs: number;
    done: boolean;
  }> = [];

  public begin(actionId: string | null, tsMs: number): number {
    const seq = this.nextSeq++;
    this.entries.push({ seq, actionId, tsMs, done: false });
    // Safety cap against theoretical leaks (never expected in normal operation)
    if (this.entries.length > 2000) {
      this.entries.splice(0, this.entries.length - 1000);
    }
    return seq;
  }

  public complete(seq: number): { actionId: string | null; tsMs: number } | null {
    const target = this.entries.find((e) => e.seq === seq);
    if (target) {
      target.done = true;
    }
    let highest: { actionId: string | null; tsMs: number } | null = null;
    while (this.entries.length > 0 && this.entries[0].done) {
      const popped = this.entries.shift()!;
      if (popped.actionId || popped.tsMs > 0) {
        highest = { actionId: popped.actionId, tsMs: popped.tsMs };
      }
    }
    return highest;
  }

  public pendingCount(): number {
    return this.entries.length;
  }
}

export function extractPhotoUrlFromHistoryMessage(msg: {
  data?: { content?: unknown; msgType?: string };
}): string | null {
  const urls = extractPhotoUrlsFromAttachment(msg?.data?.content, msg?.data?.msgType);
  return urls[0] ?? null;
}

export function parseCheckMissingStkCommand(
  rawText: string
): "thu" | "bean" | "all" | null {
  const norm = normalizeVietnameseSimple(rawText);
  if (!norm || norm.length > 80) return null;
  if (
    /^(?:(?:kiem\s*tra|kt|check|xem|danh\s*sach|ds)\s+)?(?:cac\s+)?(?:nhom\s+)?thu\s+(?:chua\s+co|thieu|khong\s+co)\s+stk/.test(
      norm
    ) ||
    /^(?:kiem\s*tra|kt|check|xem)\s+stk\s+(?:nhom\s+)?thu$/.test(norm) ||
    /^(?:stk\s+thu|thieu\s+stk\s+thu)$/.test(norm)
  ) {
    return "thu";
  }
  if (
    /^(?:(?:kiem\s*tra|kt|check|xem|danh\s*sach|ds)\s+)?(?:cac\s+)?(?:nhom\s+)?(?:dau|rut\s+dau|🫘)\s+(?:chua\s+co|thieu|khong\s+co)\s+stk/.test(
      norm
    ) ||
    /^(?:kiem\s*tra|kt|check|xem)\s+stk\s+(?:nhom\s+)?(?:dau|rut\s+dau|🫘)$/.test(norm) ||
    /^(?:stk\s+(?:dau|🫘)|thieu\s+stk\s+(?:dau|🫘))$/.test(norm)
  ) {
    return "bean";
  }
  if (
    /^(?:kiem\s*tra|kt|check|xem)\s+stk(?:\s+khach)?$/.test(norm) ||
    /^(?:cac\s+)?nhom\s+(?:chua\s+co|thieu)\s+stk$/.test(norm) ||
    /^thieu\s+stk$/.test(norm)
  ) {
    return "all";
  }
  return null;
}

export function buildMissingPayoutStkReport(
  groups: Array<{
    name: string;
    isActive: boolean;
    thuMode?: "credit" | "debit";
    thuRate?: number;
    payoutBankCode?: string | null;
    payoutAccountNumber?: string | null;
  }>,
  scope: "thu" | "bean" | "all"
): string[] {
  const sortVi = <T extends { name: string }>(arr: T[]) =>
    [...arr].sort((a, b) => a.name.localeCompare(b.name, "vi"));

  const isThuCredit = (g: (typeof groups)[number]) =>
    g.isActive &&
    !isBeanEmojiGroup(g.name) &&
    g.thuMode !== "debit" &&
    !isDefaultDebitThuGroupName(g.name) &&
    isThuGroupName(g.name);

  const isBeanActive = (g: (typeof groups)[number]) =>
    g.isActive && isBeanEmojiGroup(g.name);

  const hasStk = (g: (typeof groups)[number]) =>
    Boolean(g.payoutBankCode && g.payoutAccountNumber);

  const sections: string[] = [];

  const appendSection = (title: string, list: typeof groups) => {
    const withStk = list.filter(hasStk);
    const missing = sortVi(list.filter((g) => !hasStk(g)));
    const header = [
      `━━ ${title} ━━`,
      `• Tổng nhóm đang bật: ${list.length} | ✅ Đã có STK: ${withStk.length} | ⚠️ Chưa có STK: ${missing.length}`,
    ];
    if (missing.length === 0) {
      header.push("🎉 Tất cả nhóm đã có STK nhận tiền!");
      sections.push(header.join("\n"));
      return;
    }
    const lines = [
      ...header,
      ...missing.map((g, idx) => `${idx + 1}. ${g.name}`),
    ];
    sections.push(lines.join("\n"));
  };

  if (scope === "thu" || scope === "all") {
    appendSection("NHÓM THỤ (Kiểu 1 — trừ Cường Viuu)", groups.filter(isThuCredit));
  }
  if (scope === "bean" || scope === "all") {
    appendSection("NHÓM RÚT ĐẬU (🫘)", groups.filter(isBeanActive));
  }

  const footer =
    '💡 Gõ "quét ghim stk" để bot quét lại ghim toàn bộ nhóm chưa có STK, hoặc vào nhóm ghim ảnh QR/STK là bot tự âm thầm lưu ngay.';
  const fullText = `${sections.join("\n\n")}\n\n${footer}`;

  const MAX_LEN = 3000;
  if (fullText.length <= MAX_LEN) return [fullText];
  const chunks: string[] = [];
  let buf = "";
  for (const line of fullText.split("\n")) {
    if (buf.length + line.length + 1 > MAX_LEN && buf.length > 0) {
      chunks.push(buf);
      buf = line;
    } else {
      buf = buf ? `${buf}\n${line}` : line;
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

export function parseGlobalDebtReportCommand(
  rawText: string,
  mentions?: Array<{ pos: number; len: number; uid: string }>
): { includeZero: boolean } | null {
  let text = rawText;
  if (mentions && mentions.length > 0) {
    // Strip leading @mention spans cleanly
    const sorted = [...mentions].sort((a, b) => b.pos - a.pos);
    for (const m of sorted) {
      if (m.pos >= 0 && m.len > 0 && m.pos + m.len <= text.length) {
        text = text.slice(0, m.pos) + " " + text.slice(m.pos + m.len);
      }
    }
  }
  const norm = normalizeVietnameseSimple(text).replace(/^[@/!.]+\s*/, "");
  if (!norm) return null;
  if (/^(?:bao cao no|bao cao cong no|bc no|tong hop no|tong hop cong no)$/.test(norm)) {
    return { includeZero: false };
  }
  if (
    /^(?:bao cao no|bao cao cong no|bc no|tong hop no|tong hop cong no)\s+(?:tat ca|all|full|het|0)$/.test(
      norm
    )
  ) {
    return { includeZero: true };
  }
  return null;
}

async function imageMetadataGetter(filePath: string) {
  const data = await fs.promises.readFile(filePath);
  const meta = await sharp(data).metadata();
  return {
    height: meta.height ?? 0,
    width: meta.width ?? 0,
    size: meta.size ?? data.length,
  };
}

export class ZaloBotManager extends EventEmitter {
  private api: API | null = null;
  private state: ZaloConnectionState = "disconnected";
  private ownId: string | null = null;
  private ownName: string | null = null;
  private qrImageBase64: string | null = null;
  private lastError: string | null = null;
  private connectedAt: string | null = null;
  private abortPendingQR: (() => unknown) | null = null;
  private loginInFlight = false;

  // Anti-loop caches for selfListen: true
  private readonly sentMsgIds = new Map<string, number>();
  private readonly sentTextHashes = new Map<string, number>();
  private readonly processedIncomingIds = new Map<string, number>();
  private readonly pendingBotImageUploads = new Map<string, number>();
  private readonly groupIncomingQueue = new Map<string, Promise<void>>();
  private readonly groupReplyQueue = new Map<string, Promise<void>>();
  private readonly lastSentAtByGroup = new Map<string, number>();
  private readonly inFlightOutboxIds = new Set<string>();
  private readonly inFlightPhotoRetryIds = new Set<string>();
  private readonly downloadSemaphore = new AsyncSemaphore(6);
  private readonly inFlightOcrByGroupHash = new Map<
    string,
    Promise<{ imageHash: string; skippedDuplicate: boolean; parsedAI?: ParsedBillAI }>
  >();
  private readonly cursorTracker = new InFlightCursorTracker();
  private outboxRetryTimer: ReturnType<typeof setInterval> | null = null;
  private photoRetryTimer: ReturnType<typeof setInterval> | null = null;
  private broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  private unconfirmedRemindTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private intentionalDisconnect = false;
  private consecutiveReconnectFailures = 0;
  private totalAutoReconnects = 0;
  private lastWsActivityMs = 0;
  private lastWsPingMs = 0;
  private wsClosedSinceMs = 0;
  private lastHttpKeepaliveMs = 0;
  private lastCatchupRequestedAtMs = 0;
  private catchupBaselineTsMs = 0;
  private catchupPagesFetched = 0;
  private broadcastStepRunning = false;
  private unconfirmedRemindStepRunning = false;
  private pinnedStkSyncInFlight = false;
  private historyStkSyncInFlight = false;
  private lastBroadcastSentAtMs = 0;
  private lastUnconfirmedRemindSentAtMs = 0;
  private friendsCache: {
    fetchedAt: number;
    items: Array<{ userId: string; displayName: string; zaloName: string; avatar: string }>;
  } | null = null;

  constructor(
    private readonly sessionFilePath: string,
    private readonly ledger: LedgerService,
    private readonly config: ConfigService,
    private readonly processor: MessageProcessor,
    private readonly bigo?: BigoService,
    private readonly bcms?: BcmsService
  ) {
    super();
    fs.mkdirSync(path.dirname(sessionFilePath), { recursive: true });
    this.bigo?.onUnconfirmedQueueReady(() => {
      this.triggerUnconfirmedReminderWorker();
    });
  }

  public hasSavedSession(): boolean {
    return fs.existsSync(this.sessionFilePath);
  }

  public getStatus(): ZaloBotStatus {
    return {
      state: this.state,
      ownId: this.ownId,
      ownName: this.ownName,
      qrImageBase64: this.qrImageBase64,
      hasSavedSession: this.hasSavedSession(),
      lastError: this.lastError,
      connectedAt: this.connectedAt,
    };
  }

  public getHealthMetrics(): {
    state: ZaloConnectionState;
    lastWsActivityAt: string | null;
    totalAutoReconnects: number;
    consecutiveReconnectFailures: number;
    wsReadyState: number | null;
    pendingOutboxCount: number;
  } {
    const rawWs = (this.api?.listener as unknown as { ws?: { readyState?: number } } | undefined)?.ws;
    return {
      state: this.state,
      lastWsActivityAt:
        this.lastWsActivityMs > 0 ? new Date(this.lastWsActivityMs).toISOString() : null,
      totalAutoReconnects: this.totalAutoReconnects,
      consecutiveReconnectFailures: this.consecutiveReconnectFailures,
      wsReadyState: typeof rawWs?.readyState === "number" ? rawWs.readyState : null,
      pendingOutboxCount: this.ledger.listPendingOutboxMessages(100).length,
    };
  }

  public startAutoConnectWithRetry(): void {
    this.intentionalDisconnect = false;
    if (!this.config.getZaloAutoConnect() || !this.hasSavedSession()) return;
    if (this.state === "connected" && this.api) return;
    void this.loginFromSavedSession().catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[ZaloKC] Tự kết nối Zalo lúc khởi động thất bại (sẽ tự thử lại):", msg);
      this.scheduleAutoReconnect("startup_retry");
    });
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearWatchdogTimer(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private scheduleAutoReconnect(reason: string, minDelayMs?: number): void {
    if (this.intentionalDisconnect) return;
    if (!this.config.getZaloAutoConnect() || !this.hasSavedSession()) return;
    if (this.reconnectTimer) return;

    const backoffSteps = [3_000, 6_000, 12_000, 25_000, 45_000, 60_000];
    const stepIdx = Math.min(this.consecutiveReconnectFailures, backoffSteps.length - 1);
    const delayMs = Math.max(minDelayMs ?? 0, backoffSteps[stepIdx]);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.triggerSelfHealReconnect(reason);
    }, delayMs);
  }

  private async triggerSelfHealReconnect(reason: string): Promise<void> {
    if (this.intentionalDisconnect) return;
    if (!this.config.getZaloAutoConnect() || !this.hasSavedSession()) return;
    if (this.loginInFlight) return;

    this.clearReconnectTimer();
    this.clearWatchdogTimer();

    if (this.api) {
      const staleApi = this.api;
      this.api = null;
      try {
        staleApi.listener.stop();
      } catch {
        // ignore stale socket stop error
      }
    }

    try {
      await this.loginFromSavedSession();
      this.totalAutoReconnects += 1;
      this.consecutiveReconnectFailures = 0;
      this.ledger.addLog(
        "info",
        "zalo.auto_reconnected",
        `Đã tự khôi phục kết nối Zalo 24/7 thành công (nguyên nhân: ${reason}, tổng số lần tự nối lại: ${this.totalAutoReconnects}).`
      );
    } catch (err) {
      this.consecutiveReconnectFailures += 1;
      const errMsg = err instanceof Error ? err.message : String(err);
      const isLikelyExpiredSession =
        /cookie|expired|hết hạn|invalid|login|qr|unauthorized/i.test(errMsg);
      const nextMinDelay = isLikelyExpiredSession ? 300_000 : undefined;
      if (this.consecutiveReconnectFailures <= 3 || this.consecutiveReconnectFailures % 5 === 0) {
        this.ledger.addLog(
          "warn",
          "zalo.auto_reconnect_retry",
          `Tự nối lại Zalo lần ${this.consecutiveReconnectFailures} chưa thành công (${errMsg}) — sẽ tự thử lại ${isLikelyExpiredSession ? "sau 5 phút (nếu phiên hết hạn, anh quét lại QR trên Dashboard nhé!)" : "tự động"}!`
        );
      }
      this.scheduleAutoReconnect(reason, nextMinDelay);
    }
  }

  private attachWsFrameProbe(api: API): void {
    const listenerAny = api.listener as unknown as {
      ws?: EventEmitter & { readyState?: number };
      retryCount?: Record<string, { count: number; max: number }>;
      rotateCount?: number;
    };
    // Reset zca-js internal retry counters on every successful open so 24/7 uptime NEVER exhausts retries!
    if (listenerAny.retryCount && typeof listenerAny.retryCount === "object") {
      for (const entry of Object.values(listenerAny.retryCount)) {
        if (entry && typeof entry === "object") {
          entry.count = 0;
        }
      }
    }
    listenerAny.rotateCount = 0;

    const ws = listenerAny.ws as (EventEmitter & { readyState?: number; __zaloKcProbed?: boolean }) | undefined;
    if (ws && typeof ws.on === "function" && !ws.__zaloKcProbed) {
      ws.__zaloKcProbed = true;
      const touch = () => {
        if (this.api === api) {
          this.lastWsActivityMs = Date.now();
          this.wsClosedSinceMs = 0;
        }
      };
      ws.on("message", touch);
      ws.on("pong", touch);
    }
  }

  private startWsWatchdog(api: API): void {
    this.clearWatchdogTimer();
    this.lastWsActivityMs = Date.now();
    this.lastWsPingMs = Date.now();
    this.wsClosedSinceMs = 0;
    this.lastHttpKeepaliveMs = Date.now();

    this.watchdogTimer = setInterval(() => {
      if (this.intentionalDisconnect || this.api !== api || this.loginInFlight) return;
      const now = Date.now();
      const rawWs = (
        api.listener as unknown as {
          ws?: { readyState?: number; ping?: () => void };
        } | undefined
      )?.ws;
      const readyState = typeof rawWs?.readyState === "number" ? rawWs.readyState : null;

      // 0. Active WebSocket ping every 30s to keep Windows VPS NAT alive & trigger immediate pong activity!
      if (readyState === 1 && typeof rawWs?.ping === "function" && now - this.lastWsPingMs >= 30_000) {
        this.lastWsPingMs = now;
        try {
          rawWs.ping();
        } catch {
          // ignore transient ping error; zombie/closed checks handle recovery below
        }
      }

      // 1. Detect half-open silent zombie WebSocket in 90s (down from 4 min -> fast self-heal + old_messages catchup!)
      if (this.lastWsActivityMs > 0 && now - this.lastWsActivityMs > 90_000) {
        this.ledger.addLog(
          "warn",
          "zalo.ws_zombie_detected",
          "Phát hiện Zalo WebSocket mất tín hiệu > 90 giây — tự động khởi động lại & đồng bộ tin bù để không miss tin/ảnh!"
        );
        void this.triggerSelfHealReconnect("zombie_socket_timeout");
        return;
      }

      // 2. Detect WebSocket stuck closed/missing > 30s without recovering
      if (readyState === null || readyState === 3) {
        if (this.wsClosedSinceMs === 0) {
          this.wsClosedSinceMs = now;
        } else if (now - this.wsClosedSinceMs > 30_000) {
          this.ledger.addLog(
            "warn",
            "zalo.ws_stuck_closed",
            "Zalo WebSocket mất kết nối quá 30s chưa tự phục hồi — tự đăng nhập lại từ phiên đã lưu!"
          );
          void this.triggerSelfHealReconnect("ws_stuck_closed");
          return;
        }
      } else if (readyState === 1) {
        this.wsClosedSinceMs = 0;
      }

      // 3. Lightweight 15-minute HTTP session keepalive (`keepAlive`) so Zalo session stays warm 24/7
      if (now - this.lastHttpKeepaliveMs > 15 * 60_000) {
        this.lastHttpKeepaliveMs = now;
        const keepAliveFn = (api as unknown as { keepAlive?: () => Promise<unknown> }).keepAlive;
        if (typeof keepAliveFn === "function") {
          void keepAliveFn.call(api).catch(() => {
            void api.fetchAccountInfo().catch(() => undefined);
          });
        } else {
          void api.fetchAccountInfo().catch(() => undefined);
        }
      }
    }, 20_000);
  }

  private emitStatus(): void {
    this.emit("status", this.getStatus());
  }

  private createZaloClient(): Zalo {
    return new Zalo({
      selfListen: true,
      checkUpdate: false,
      logging: false,
      imageMetadataGetter,
    });
  }

  public async startQRLogin(): Promise<ZaloBotStatus> {
    if (this.state === "connected" && this.api) {
      return this.getStatus();
    }
    if (this.loginInFlight) {
      return this.getStatus();
    }

    this.intentionalDisconnect = false;
    this.clearReconnectTimer();
    this.loginInFlight = true;
    this.lastError = null;
    this.qrImageBase64 = null;
    this.state = "waiting_qr";
    this.emitStatus();

    const zalo = this.createZaloClient();
    this.ledger.addLog("info", "zalo.qr_start", "Đang tạo mã QR đăng nhập Zalo...");

    void (async () => {
      try {
        const api = await zalo.loginQR({}, (event) => {
          switch (event.type) {
            case LoginQRCallbackEventType.QRCodeGenerated: {
              this.qrImageBase64 = toDataUrlPng(event.data.image);
              this.abortPendingQR = event.actions.abort;
              this.state = "waiting_qr";
              this.lastError = null;
              this.emitStatus();
              break;
            }
            case LoginQRCallbackEventType.QRCodeScanned: {
              this.state = "qr_scanned";
              this.ownName = event.data.display_name || null;
              this.ledger.addLog(
                "info",
                "zalo.qr_scanned",
                `Đã quét mã QR (${event.data.display_name || "Zalo"}), đang chờ xác nhận trên điện thoại...`
              );
              this.emitStatus();
              break;
            }
            case LoginQRCallbackEventType.QRCodeExpired: {
              this.ledger.addLog("warn", "zalo.qr_expired", "Mã QR hết hạn, đang tự tạo mã mới...");
              event.actions.retry();
              break;
            }
            case LoginQRCallbackEventType.QRCodeDeclined: {
              this.state = "disconnected";
              this.qrImageBase64 = null;
              this.lastError = "Đăng nhập bị từ chối trên điện thoại Zalo.";
              this.ledger.addLog("warn", "zalo.qr_declined", this.lastError);
              this.emitStatus();
              break;
            }
            case LoginQRCallbackEventType.GotLoginInfo: {
              this.saveCredentials({
                cookie: event.data.cookie,
                imei: event.data.imei,
                userAgent: event.data.userAgent,
              });
              break;
            }
          }
        });

        await this.attachApi(api);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.state = "error";
        this.qrImageBase64 = null;
        this.lastError = `Lỗi đăng nhập Zalo QR: ${message}`;
        this.ledger.addLog("error", "zalo.qr_error", this.lastError);
        this.emitStatus();
      } finally {
        this.loginInFlight = false;
        this.abortPendingQR = null;
      }
    })();

    for (let i = 0; i < 25; i++) {
      const current = this.getStatus();
      if (current.qrImageBase64 || current.state === "connected" || current.state === "error") {
        break;
      }
      await sleep(100);
    }

    return this.getStatus();
  }

  public async loginFromSavedSession(): Promise<ZaloBotStatus> {
    if (this.state === "connected" && this.api) {
      return this.getStatus();
    }
    if (!this.hasSavedSession()) {
      throw new Error("Chưa có phiên đăng nhập Zalo được lưu. Hãy đăng nhập bằng mã QR trước.");
    }
    if (this.loginInFlight) {
      return this.getStatus();
    }

    this.intentionalDisconnect = false;
    this.clearReconnectTimer();
    this.loginInFlight = true;
    this.lastError = null;

    try {
      const raw = fs.readFileSync(this.sessionFilePath, "utf-8");
      const credentials = JSON.parse(raw) as Credentials;
      const zalo = this.createZaloClient();
      const api = await zalo.login(credentials);
      await this.attachApi(api);
      return this.getStatus();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.state = "error";
      this.lastError = `Phiên Zalo đã hết hạn hoặc không hợp lệ (${message}). Hãy quét lại mã QR.`;
      this.ledger.addLog("error", "zalo.session_error", this.lastError);
      this.emitStatus();
      throw new Error(this.lastError);
    } finally {
      this.loginInFlight = false;
    }
  }

  public async disconnect(clearSavedSession = false): Promise<ZaloBotStatus> {
    this.intentionalDisconnect = true;
    this.clearReconnectTimer();
    this.clearWatchdogTimer();

    if (this.abortPendingQR) {
      try {
        this.abortPendingQR();
      } catch {
        // ignore
      }
      this.abortPendingQR = null;
    }

    if (this.outboxRetryTimer) {
      clearInterval(this.outboxRetryTimer);
      this.outboxRetryTimer = null;
    }
    if (this.photoRetryTimer) {
      clearInterval(this.photoRetryTimer);
      this.photoRetryTimer = null;
    }
    if (this.broadcastTimer) {
      clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }
    if (this.unconfirmedRemindTimer) {
      clearTimeout(this.unconfirmedRemindTimer);
      this.unconfirmedRemindTimer = null;
    }

    if (this.api) {
      try {
        this.api.listener.stop();
      } catch {
        // ignore
      }
      this.api = null;
    }

    if (clearSavedSession && fs.existsSync(this.sessionFilePath)) {
      fs.unlinkSync(this.sessionFilePath);
    }

    this.config.setZaloAutoConnect(false);
    this.state = "disconnected";
    this.ownId = null;
    this.ownName = null;
    this.qrImageBase64 = null;
    this.connectedAt = null;
    this.lastError = null;
    this.loginInFlight = false;

    this.ledger.addLog(
      "info",
      "zalo.disconnected",
      clearSavedSession
        ? "Đã ngắt kết nối Zalo và xóa phiên đăng nhập đã lưu."
        : "Đã ngắt kết nối Zalo Bot."
    );
    this.emitStatus();
    return this.getStatus();
  }

  private saveCredentials(creds: Credentials): void {
    fs.writeFileSync(this.sessionFilePath, JSON.stringify(creds, null, 2), "utf-8");
    this.ledger.addLog("info", "zalo.session_saved", "Đã lưu phiên đăng nhập Zalo thành công.");
  }

  private async attachApi(api: API): Promise<void> {
    this.clearReconnectTimer();
    this.clearWatchdogTimer();

    if (this.outboxRetryTimer) {
      clearInterval(this.outboxRetryTimer);
      this.outboxRetryTimer = null;
    }
    if (this.photoRetryTimer) {
      clearInterval(this.photoRetryTimer);
      this.photoRetryTimer = null;
    }
    if (this.broadcastTimer) {
      clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }
    if (this.unconfirmedRemindTimer) {
      clearTimeout(this.unconfirmedRemindTimer);
      this.unconfirmedRemindTimer = null;
    }

    if (this.api) {
      try {
        this.api.listener.stop();
      } catch {
        // ignore
      }
    }

    this.intentionalDisconnect = false;
    this.api = api;
    this.qrImageBase64 = null;
    this.lastError = null;
    this.ownId = api.getOwnId();
    this.connectedAt = new Date().toISOString();
    this.state = "connected";
    this.consecutiveReconnectFailures = 0;
    this.config.setZaloAutoConnect(true);

    try {
      const account = await api.fetchAccountInfo();
      this.ownName = account.profile?.displayName || account.profile?.zaloName || this.ownName;
    } catch {
      // non-critical
    }

    api.listener.on("connected", () => {
      if (this.api !== api) return;
      this.lastWsActivityMs = Date.now();
      this.wsClosedSinceMs = 0;
      this.consecutiveReconnectFailures = 0;
      this.attachWsFrameProbe(api);
      if (this.state !== "connected") {
        this.state = "connected";
        this.lastError = null;
        this.emitStatus();
      }
      void this.flushPendingOutbox();
    });

    api.listener.on("disconnected", (code, reason) => {
      if (this.api !== api || this.intentionalDisconnect) return;
      this.wsClosedSinceMs = Date.now();
      this.ledger.addLog(
        "warn",
        "zalo.ws_disconnected",
        `Zalo WebSocket tạm ngắt (code=${code}, reason=${reason || "network"}) — đang chờ tự nối lại...`
      );
    });

    api.listener.on("message", (msg: Message) => {
      if (this.api !== api) return;
      this.lastWsActivityMs = Date.now();
      void this.handleIncomingMessage(msg);
    });

    // Zero-miss catchup: whenever Zalo WebSocket establishes cipher_key (initial boot, PM2 restart,
    // VPS reboot, or auto-reconnect), pull ALL missed group messages since last saved actionId!
    api.listener.on("cipher_key", () => {
      if (this.api !== api) return;
      this.lastWsActivityMs = Date.now();
      this.scheduleMissedMessagesCatchup(api);
    });

    api.listener.on("old_messages", (msgs: Message[], type: ThreadType) => {
      if (this.api !== api || type !== ThreadType.Group || !Array.isArray(msgs) || msgs.length === 0) {
        return;
      }
      this.lastWsActivityMs = Date.now();
      void this.handleCatchupOldGroupMessages(msgs);
    });

    api.listener.on("group_event", (evt: GroupEvent) => {
      if (this.api !== api) return;
      this.lastWsActivityMs = Date.now();
      void this.handleGroupEvent(evt);
    });

    api.listener.on("closed", (code, reason) => {
      if (this.api !== api || this.intentionalDisconnect || code === 1000) return;

      if (code === 3000) {
        this.state = "error";
        this.lastError =
          "Tài khoản Bot Zalo bị đăng nhập đè ở nơi khác (code 3000). Không mở Zalo Web bằng nick Bot — hệ thống sẽ thử kết nối lại sau 60 giây.";
        this.ledger.addLog("error", "zalo.ws_duplicate_login", this.lastError);
        this.emitStatus();
        this.scheduleAutoReconnect("duplicate_3000", 60_000);
        return;
      }

      this.state = "disconnected";
      this.lastError = `Zalo WebSocket đóng (code=${code}, reason=${reason || "unknown"}) — đang tự kết nối lại...`;
      this.ledger.addLog(
        "warn",
        "zalo.ws_closed",
        `Kết nối listener Zalo đóng (code=${code}, reason=${reason || "unknown"}) — tự động kết nối lại để không miss tin!`
      );
      this.emitStatus();
      this.scheduleAutoReconnect(`closed_${code}`);
    });

    api.listener.on("error", (err) => {
      if (this.api !== api) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.ledger.addLog("error", "zalo.ws_error", `Lỗi Zalo listener: ${msg}`);
    });

    api.listener.start({ retryOnClose: true });
    this.attachWsFrameProbe(api);
    this.startWsWatchdog(api);

    this.ledger.addLog(
      "info",
      "zalo.connected",
      `Đã kết nối Zalo Bot (${this.ownName ?? this.ownId}). Đang đồng bộ các nhóm CTV...`
    );
    this.emitStatus();

    // Start durable outbox retry sweep (delivers any queued messages after transient reconnects!)
    if (!this.outboxRetryTimer) {
      this.outboxRetryTimer = setInterval(() => {
        void this.flushPendingOutbox();
      }, 5000);
    }
    void this.flushPendingOutbox();

    // Start durable photo/OCR retry worker (recovers any photo/bill/bean screenshot after transient CDN/Gemini errors!)
    if (!this.photoRetryTimer) {
      this.photoRetryTimer = setInterval(() => {
        void this.flushPendingPhotoJobs();
      }, 15_000);
    }
    void this.flushPendingPhotoJobs();

    // Auto-resume any in-progress bean rate broadcast job & unconfirmed reminder queue cleanly after reconnect/restart!
    this.triggerBeanRateBroadcastWorker();
    this.triggerUnconfirmedReminderWorker();

    void this.syncGroups().catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.ledger.addLog("warn", "zalo.sync_error", `Không thể đồng bộ nhóm tự động: ${msg}`);
    });
  }

  public async syncGroups(): Promise<number> {
    if (!this.api) {
      if (this.hasSavedSession()) {
        await this.loginFromSavedSession();
      } else {
        throw new Error("Zalo chưa được kết nối. Hãy đăng nhập bằng mã QR trước.");
      }
    }
    if (!this.api) {
      throw new Error("Zalo chưa được kết nối.");
    }

    const allGroups = await this.api.getAllGroups();
    const groupIds = Object.keys(allGroups.gridVerMap || {});
    let syncedCount = 0;

    const chunkSize = 20;
    for (let i = 0; i < groupIds.length; i += chunkSize) {
      const chunk = groupIds.slice(i, i + chunkSize);
      const infoRes = await this.api.getGroupInfo(chunk);
      const gridInfo = infoRes.gridInfoMap || {};

      for (const gid of Object.keys(gridInfo)) {
        const info = gridInfo[gid];
        if (!info) continue;

        const existing = this.ledger.getGroupByZaloId(gid);
        const adminSet = new Set<string>([
          ...(info.adminIds || []),
          ...(info.creatorId ? [info.creatorId] : []),
        ]);

        const resolvedName = info.name || `Nhóm ${gid}`;
        const autoEnableOnRename = Boolean(
          existing &&
            !existing.isActive &&
            !shouldAutoEnableGroup(existing.name) &&
            shouldAutoEnableGroup(resolvedName)
        );
        const group = this.ledger.upsertGroup({
          zaloGroupId: gid,
          name: resolvedName,
          isActive: existing
            ? existing.isActive || autoEnableOnRename
            : shouldAutoEnableGroup(resolvedName),
          creatorZaloId: info.creatorId || null,
        });

        const knownMemberIds = new Set<string>();
        for (const mem of info.currentMems || []) {
          knownMemberIds.add(mem.id);
          this.ledger.upsertMember({
            groupId: group.id,
            zaloUserId: mem.id,
            displayName: mem.dName || mem.zaloName || `User ${mem.id}`,
            avatarUrl: mem.avatar || null,
            isGroupAdmin: adminSet.has(mem.id),
          });
        }

        // Only fetch extra member profiles on brand-new active groups (or groups with < 2 cached members)
        // so syncing 300+ active CTV / 🫘 groups stays ultra-fast and never hits Zalo rate limits!
        if (group.isActive && (!existing || this.ledger.listMembers(group.id).length < 2)) {
          const extraIds = (info.memberIds || [])
            .filter((id) => !knownMemberIds.has(id))
            .slice(0, 60);
          if (extraIds.length > 0) {
            try {
              const profRes = await this.api.getGroupMembersInfo(extraIds);
              for (const prof of Object.values(profRes.profiles || {})) {
                this.ledger.upsertMember({
                  groupId: group.id,
                  zaloUserId: prof.id,
                  displayName: prof.displayName || prof.zaloName || `User ${prof.id}`,
                  avatarUrl: prof.avatar || null,
                  isGroupAdmin: adminSet.has(prof.id),
                });
              }
            } catch {
              // Skip profile fetch errors
            }
          }
        }

        syncedCount++;
      }

      if (i + chunkSize < groupIds.length) {
        await sleep(250);
      }
    }

    const liveGroupIdSet = new Set(groupIds);
    // Safety guard: only reconcile orphans when getAllGroups() returned a healthy full snapshot!
    if (liveGroupIdSet.size > 0 && syncedCount >= Math.floor(liveGroupIdSet.size * 0.8)) {
      const rec = this.ledger.reconcileGroupsForLiveAccount(liveGroupIdSet);
      if (rec.mergedCount > 0 || rec.deletedEmptyOrphansCount > 0 || rec.deletedDemoCount > 0) {
        this.ledger.addLog(
          "info",
          "zalo.reconciled",
          `Đã tự gộp ${rec.mergedCount} nhóm trùng (giữ nguyên toàn bộ số dư/rate/BCMS/STK) sang nick Bot "${this.ownName ?? this.ownId}" và dọn ${rec.deletedEmptyOrphansCount + rec.deletedDemoCount} nhóm cũ trống 0 đ.`
        );
      }
      if (rec.preservedOrphansWithData.length > 0) {
        const preview = rec.preservedOrphansWithData
          .slice(0, 8)
          .map((g) => `${g.name} (${g.currentBalance.toLocaleString("en-US")} đ)`)
          .join(", ");
        const extra =
          rec.preservedOrphansWithData.length > 8
            ? ` (+${rec.preservedOrphansWithData.length - 8} nhóm khác)`
            : "";
        this.ledger.addLog(
          "warn",
          "zalo.orphans_waiting_bot",
          `Còn ${rec.preservedOrphansWithData.length} nhóm có số dư/BCMS nhưng chưa thấy nick Bot "${this.ownName ?? this.ownId}" trong nhóm (đã giữ nguyên sổ): ${preview}${extra}. Mời nick Bot vào nhóm rồi bấm đồng bộ sẽ tự gộp!`
        );
      }
    }

    this.ledger.addLog("info", "zalo.synced", `Đã đồng bộ ${syncedCount} nhóm Zalo.`);
    this.emit("groups_updated");

    // Silently backfill customer payout STKs from pinned messages for 🫘 (and Kiểu 1 Thụ) groups
    // that do not yet have a saved STK (100% silent — sends ZERO messages to any group!).
    void this.syncPinnedPayoutStks().catch(() => undefined);

    return syncedCount;
  }

  private async extractPayoutStkFromBoardItems(
    rawItems: unknown[],
    ownerAccountSet: Set<string>
  ): Promise<{
    parsed: NonNullable<ReturnType<typeof parseCustomerBankAccountFromPinnedText>>;
    source: "text" | "qr";
  } | null> {
    for (const item of rawItems) {
      // 1. Try pinned text / note first (instant)
      const texts = extractBoardItemCandidateTexts(item);
      for (const text of texts) {
        const candidate = parseCustomerBankAccountFromPinnedText(text);
        if (!candidate) continue;
        if (
          ownerAccountSet.has(candidate.accountNumber.replace(/\D/g, "")) ||
          this.ledger.isOwnerBankOrOwnerName(candidate.accountNumber, candidate.accountName)
        ) {
          continue;
        }
        return { parsed: candidate, source: "text" };
      }

      // 2. If this pinned item is an image (e.g. pinned VietQR card!), decode QR locally -> Gemini fallback!
      const imgUrls = extractBoardItemImageUrls(item);
      for (const imgUrl of imgUrls) {
        const downloaded = await this.downloadImage(imgUrl);
        if (!downloaded) continue;
        const qrCandidate = await this.processor.extractBankAccountFromQrImage(
          downloaded.buffer,
          { allowAiFallback: true }
        );
        if (!qrCandidate) continue;
        if (
          ownerAccountSet.has(qrCandidate.accountNumber.replace(/\D/g, "")) ||
          this.ledger.isOwnerBankOrOwnerName(qrCandidate.accountNumber, qrCandidate.accountName)
        ) {
          continue;
        }
        return { parsed: qrCandidate, source: "qr" };
      }
    }
    return null;
  }

  private sortBoardItemsNewestPinFirst(items: unknown[]): unknown[] {
    return [...items].sort((a, b) => {
      const aObj = (a ?? {}) as { boardType?: number; data?: { editTime?: number; createTime?: number } };
      const bObj = (b ?? {}) as { boardType?: number; data?: { editTime?: number; createTime?: number } };
      const aIsPin = aObj.boardType === 2 ? 1 : 0;
      const bIsPin = bObj.boardType === 2 ? 1 : 0;
      if (bIsPin !== aIsPin) return bIsPin - aIsPin;
      const aTs = Math.max(Number(aObj.data?.editTime || 0), Number(aObj.data?.createTime || 0));
      const bTs = Math.max(Number(bObj.data?.editTime || 0), Number(bObj.data?.createTime || 0));
      return bTs - aTs;
    });
  }

  /**
   * 100% SILENT realtime pin capture: whenever ADM or customer pins a QR photo / STK text
   * in a 🫘 group or Kiểu 1 Thụ group (strictly EXCLUDING "Thụ ĐLKC CƯỜNG VIUU" / Kiểu 2 debit!),
   * immediately decodes & saves/updates the group's payout STK without sending ANY chat reply.
   */
  private async handleRealtimePinEvent(evt: GroupEvent): Promise<void> {
    const rawData = (evt.data ?? {}) as {
      groupId?: string;
      topic?: unknown;
      groupTopic?: unknown;
    };
    const gid = String(rawData.groupId || evt.threadId || "").trim();
    if (!gid) return;

    const group = this.ledger.getGroupByZaloId(gid);
    if (!group || !group.isActive) return;
    if (!shouldEnableCustomerPayoutQr(group)) return;
    if (group.thuMode === "debit" || isDefaultDebitThuGroupName(group.name)) return;

    const ownerAccountSet = new Set(
      this.ledger
        .listOwnerBanks()
        .map((b) => b.accountNumber.replace(/\D/g, ""))
        .filter(Boolean)
    );

    // 1. Try extracting directly from the realtime pin event payload first (0 extra API calls!)
    const eventTopics: unknown[] = [];
    if (rawData.topic && typeof rawData.topic === "object") {
      eventTopics.push({ boardType: 2, data: rawData.topic });
    }
    if (rawData.groupTopic && typeof rawData.groupTopic === "object") {
      eventTopics.push({ boardType: 2, data: rawData.groupTopic });
    }

    let hit = await this.extractPayoutStkFromBoardItems(eventTopics, ownerAccountSet);

    // 2. Fallback: fetch the group's latest pinned board list (handles events that only carry topicId/meta)
    if (!hit && this.api) {
      await sleep(350);
      try {
        const board = await this.api.getListBoard({ page: 1, count: 10 }, gid);
        const sortedItems = this.sortBoardItemsNewestPinFirst(
          Array.isArray(board?.items) ? board.items : []
        );
        hit = await this.extractPayoutStkFromBoardItems(sortedItems, ownerAccountSet);
      } catch {
        // non-fatal board lookup error
      }
    }

    if (!hit) return;

    const sameAsPrev =
      group.payoutBankCode === hit.parsed.bankCode &&
      group.payoutAccountNumber === hit.parsed.accountNumber;
    const nextAccountName =
      hit.parsed.accountName ?? (sameAsPrev ? group.payoutAccountName : null);

    this.ledger.updateGroup(group.id, {
      payoutBankCode: hit.parsed.bankCode,
      payoutBankName: hit.parsed.bankName,
      payoutAccountNumber: hit.parsed.accountNumber,
      payoutAccountName: nextAccountName,
    });

    this.ledger.addLog(
      "info",
      "zalo.pinned_stk_realtime",
      `[Âm thầm] Đã tự lưu STK từ tin ghim (${hit.source === "qr" ? "ảnh QR" : "chữ"}) trong nhóm "${group.name}": ${hit.parsed.bankName} — ${hit.parsed.accountNumber}${nextAccountName ? ` (${nextAccountName})` : ""}. Không nhắn gì vào nhóm!`,
      group.id
    );
    this.emit("groups_updated");
  }

  /**
   * 100% SILENT pinned-message STK scanner for 🫘 groups (and active Kiểu 1 Thụ groups):
   *  - Reads Zalo group board (`getListBoard`: PinnedMessage + Note) without sending ANY message!
   *  - ONLY fills groups that do NOT yet have a saved STK (`!overwriteExisting`), so any newer STK
   *    sent by ADM or customer in chat ALWAYS takes precedence and is NEVER overwritten!
   *  - Never saves Owner's own receiving bank accounts as customer payout STK.
   */
  public async syncPinnedPayoutStks(options?: {
    includeThuCredit?: boolean;
    overwriteExisting?: boolean;
  }): Promise<{
    scanned: number;
    saved: number;
    savedFromText: number;
    savedFromQr: number;
    skippedAlreadyHasStk: number;
    skippedNoPinStk: number;
    failed: number;
    alreadyRunning?: boolean;
  }> {
    if (!this.api) {
      throw new Error("Zalo chưa được kết nối.");
    }
    if (this.pinnedStkSyncInFlight) {
      return {
        scanned: 0,
        saved: 0,
        savedFromText: 0,
        savedFromQr: 0,
        skippedAlreadyHasStk: 0,
        skippedNoPinStk: 0,
        failed: 0,
        alreadyRunning: true,
      };
    }

    this.pinnedStkSyncInFlight = true;
    let scanned = 0;
    let saved = 0;
    let savedFromText = 0;
    let savedFromQr = 0;
    let skippedAlreadyHasStk = 0;
    let skippedNoPinStk = 0;
    let failed = 0;

    try {
      const includeThuCredit = options?.includeThuCredit !== false;
      const overwriteExisting = Boolean(options?.overwriteExisting);

      const ownerAccountSet = new Set(
        this.ledger
          .listOwnerBanks()
          .map((b) => b.accountNumber.replace(/\D/g, ""))
          .filter(Boolean)
      );

      const targets = this.ledger.listGroups().filter((g) => {
        if (!g.isActive) return false;
        if (!/^\d+$/.test(String(g.zaloGroupId || "").trim())) return false;
        if (isBeanEmojiGroup(g.name)) return true;
        if (
          includeThuCredit &&
          shouldEnableCustomerPayoutQr(g) &&
          g.thuMode === "credit" &&
          !isDefaultDebitThuGroupName(g.name) &&
          isThuGroupName(g.name)
        ) {
          return true;
        }
        return false;
      });

      for (const group of targets) {
        if (!this.api) break;
        if (!overwriteExisting && group.payoutAccountNumber && group.payoutBankCode) {
          skippedAlreadyHasStk++;
          continue;
        }

        scanned++;
        try {
          const board = await this.api.getListBoard({ page: 1, count: 20 }, group.zaloGroupId);
          const rawItems = this.sortBoardItemsNewestPinFirst(
            Array.isArray(board?.items) ? board.items : []
          );
          const hit = await this.extractPayoutStkFromBoardItems(rawItems, ownerAccountSet);

          if (hit) {
            this.ledger.updateGroup(group.id, {
              payoutBankCode: hit.parsed.bankCode,
              payoutBankName: hit.parsed.bankName,
              payoutAccountNumber: hit.parsed.accountNumber,
              payoutAccountName: hit.parsed.accountName ?? null,
            });
            saved++;
            if (hit.source === "qr") savedFromQr++;
            else savedFromText++;
          } else {
            skippedNoPinStk++;
          }
        } catch {
          failed++;
        }

        // Gentle pacing (350ms) so scanning 100-200 🫘/Thụ groups stays 100% safe against Zalo rate limits
        await sleep(350);
      }

      if (scanned > 0) {
        this.ledger.addLog(
          "info",
          "zalo.pinned_stk_synced",
          `Quét âm thầm tin ghim STK/QR: đã quét ${scanned} nhóm 🫘/Thụ ➔ lưu được ${saved} STK mới (${savedFromText} từ chữ, ${savedFromQr} từ ảnh QR; đã có sẵn ${skippedAlreadyHasStk}, chưa thấy STK ${skippedNoPinStk}${failed > 0 ? `, lỗi đọc ${failed}` : ""}). Không nhắn gì vào nhóm!`
        );
        if (saved > 0) {
          this.emit("groups_updated");
        }
      }

      return {
        scanned,
        saved,
        savedFromText,
        savedFromQr,
        skippedAlreadyHasStk,
        skippedNoPinStk,
        failed,
      };
    } finally {
      this.pinnedStkSyncInFlight = false;
    }
  }

  /**
   * 100% SILENT COMBINED 3-SOURCE STK/QR SCANNER for groups still missing a saved STK:
   *  1. Tin nhắn GHIM & Ghi chú trên nhóm Zalo (`api.getListBoard` — text + QR/Gemini fallback; works even when old chat is hidden!)
   *  2. Lịch sử chat gần nhất trên Zalo Cloud (`api.getCloudMessage` — up to 150 newest msgs, text + offline NAPAS VietQR)
   *  3. Bill ADMIN CK đã lưu trong DB (`transfer_bills` direction='outgoing')
   * NEVER reads STK from Bigo bean withdrawal receipts!
   * Strictly skips groups that already have a saved STK, skips Bot's own messages & Owner's own bank accounts,
   * and sends ZERO messages to any customer group!
   */
  public async syncHistoryPayoutStks(options?: {
    scope?: "bean" | "thu" | "all";
    maxPagesPerGroup?: number;
    maxPhotosPerGroup?: number;
  }): Promise<{
    scanned: number;
    saved: number;
    savedFromPin: number;
    savedFromChat: number;
    savedFromDbBill: number;
    savedFromText: number;
    savedFromQr: number;
    hiddenHistoryCount: number;
    skippedAlreadyHasStk: number;
    skippedNoHistoryStk: number;
    failed: number;
    alreadyRunning?: boolean;
  }> {
    if (!this.api) {
      throw new Error("Zalo chưa được kết nối.");
    }
    if (this.historyStkSyncInFlight) {
      return {
        scanned: 0,
        saved: 0,
        savedFromPin: 0,
        savedFromChat: 0,
        savedFromDbBill: 0,
        savedFromText: 0,
        savedFromQr: 0,
        hiddenHistoryCount: 0,
        skippedAlreadyHasStk: 0,
        skippedNoHistoryStk: 0,
        failed: 0,
        alreadyRunning: true,
      };
    }

    this.historyStkSyncInFlight = true;
    let scanned = 0;
    let saved = 0;
    let savedFromPin = 0;
    let savedFromChat = 0;
    let savedFromDbBill = 0;
    let savedFromText = 0;
    let savedFromQr = 0;
    let hiddenHistoryCount = 0;
    let skippedAlreadyHasStk = 0;
    let skippedNoHistoryStk = 0;
    let failed = 0;

    try {
      const scope = options?.scope ?? "bean";
      const maxPagesPerGroup = Math.min(6, Math.max(1, options?.maxPagesPerGroup ?? 3));
      const maxPhotosPerGroup = Math.min(25, Math.max(2, options?.maxPhotosPerGroup ?? 12));

      const ownerAccountSet = new Set(
        this.ledger
          .listOwnerBanks()
          .map((b) => b.accountNumber.replace(/\D/g, ""))
          .filter(Boolean)
      );

      const targets = this.ledger.listGroups().filter((g) => {
        if (!g.isActive) return false;
        if (!/^\d+$/.test(String(g.zaloGroupId || "").trim())) return false;
        const isBean = isBeanEmojiGroup(g.name);
        const isThuK1 =
          !isBean &&
          shouldEnableCustomerPayoutQr(g) &&
          g.thuMode === "credit" &&
          !isDefaultDebitThuGroupName(g.name) &&
          isThuGroupName(g.name);
        if (scope === "bean") return isBean;
        if (scope === "thu") return isThuK1;
        return isBean || isThuK1;
      });

      for (const group of targets) {
        if (!this.api) break;
        if (group.payoutAccountNumber && group.payoutBankCode) {
          skippedAlreadyHasStk++;
          continue;
        }

        scanned++;
        let found: {
          bankCode: string;
          bankName: string;
          accountNumber: string;
          accountName: string | null;
          origin: "pin" | "chat" | "db_bill";
          media: "text" | "qr";
        } | null = null;
        let groupErrored = false;

        try {
          // SOURCE 1: Pinned messages & Notes (`getListBoard`) — ALWAYS visible even if Zalo hides old chat!
          try {
            const board = await this.api.getListBoard({ page: 1, count: 20 }, group.zaloGroupId);
            const rawItems = this.sortBoardItemsNewestPinFirst(
              Array.isArray(board?.items) ? board.items : []
            );
            const pinHit = await this.extractPayoutStkFromBoardItems(rawItems, ownerAccountSet);
            if (pinHit) {
              found = {
                bankCode: pinHit.parsed.bankCode,
                bankName: pinHit.parsed.bankName,
                accountNumber: pinHit.parsed.accountNumber,
                accountName: pinHit.parsed.accountName ?? null,
                origin: "pin",
                media: pinHit.source,
              };
            }
          } catch {
            // non-fatal; continue to chat history & DB fallback
          }

          // SOURCE 2: Recent chat history (`getCloudMessage`, up to 150 newest messages)
          if (!found) {
            let photosChecked = 0;
            let cursorMsgId: string | undefined = undefined;
            let isOldFlag: boolean | number = false;
            let totalMsgsSeen = 0;
            let filteredByJoin = false;

            for (let pageIdx = 0; pageIdx < maxPagesPerGroup; pageIdx++) {
              if (!this.api || found) break;
              if (pageIdx > 0) await sleep(300);

              let pageRes;
              try {
                pageRes = await this.api.getCloudMessage(
                  group.zaloGroupId,
                  cursorMsgId,
                  cursorMsgId ? { isOld: isOldFlag } : undefined
                );
              } catch (pageErr) {
                const errCode = Number((pageErr as { code?: unknown })?.code);
                if (errCode === -69) break;
                if (pageIdx === 0) groupErrored = true;
                break;
              }

              const msgs = Array.isArray(pageRes?.groupMsgs) ? pageRes.groupMsgs : [];
              totalMsgsSeen += msgs.length;
              if (Number(pageRes?.isFilteredByTimeJoin) === 1) {
                filteredByJoin = true;
              }
              const sorted = sortHistoryMessagesNewestFirst(msgs);

              for (const msg of sorted) {
                const uidFrom = String(msg?.data?.uidFrom || "").trim();
                if (msg?.isSelf || (this.ownId && uidFrom === this.ownId)) {
                  continue;
                }

                if (typeof msg?.data?.content === "string" && msg.data.content.trim()) {
                  const candidate = parseCustomerBankAccountFromPinnedText(msg.data.content);
                  if (
                    candidate &&
                    !ownerAccountSet.has(candidate.accountNumber.replace(/\D/g, "")) &&
                    !this.ledger.isOwnerBankOrOwnerName(candidate.accountNumber, candidate.accountName)
                  ) {
                    found = {
                      bankCode: candidate.bankCode,
                      bankName: candidate.bankName,
                      accountNumber: candidate.accountNumber,
                      accountName: candidate.accountName ?? null,
                      origin: "chat",
                      media: "text",
                    };
                    break;
                  }
                  continue;
                }

                if (photosChecked < maxPhotosPerGroup) {
                  const photoUrl = extractPhotoUrlFromHistoryMessage(msg);
                  if (photoUrl) {
                    photosChecked++;
                    const downloaded = await this.downloadImage(photoUrl);
                    if (downloaded) {
                      const qrCandidate = await decodeVietQrFromImageBuffer(downloaded.buffer);
                      if (
                        qrCandidate &&
                        !ownerAccountSet.has(qrCandidate.accountNumber.replace(/\D/g, "")) &&
                        !this.ledger.isOwnerBankOrOwnerName(
                          qrCandidate.accountNumber,
                          qrCandidate.accountName
                        )
                      ) {
                        found = {
                          bankCode: qrCandidate.bankCode,
                          bankName: qrCandidate.bankName,
                          accountNumber: qrCandidate.accountNumber,
                          accountName: qrCandidate.accountName ?? null,
                          origin: "chat",
                          media: "qr",
                        };
                        break;
                      }
                    }
                  }
                }
              }

              if (found) break;
              if (Number(pageRes?.hasMore) !== 1) break;
              const nextCursor = String(pageRes?.lastMsgId || "").trim();
              if (!nextCursor || nextCursor === cursorMsgId) break;
              if (Number(pageRes?.isFiltered) === 1 && msgs.length === 0) break;
              cursorMsgId = nextCursor;
              isOldFlag = pageRes?.isOld ?? 0;
            }

            if (!found && (totalMsgsSeen === 0 || (filteredByJoin && totalMsgsSeen <= 3))) {
              hiddenHistoryCount++;
            }
          }

          // SOURCE 3 & 4: Past outgoing ADMIN CK bills & Bigo bean withdrawal receipts already in DB!
          if (!found) {
            const dbHit = this.ledger.findLatestPayoutStkFromDbHistory(group.id, ownerAccountSet);
            if (dbHit) {
              found = {
                bankCode: dbHit.bankCode,
                bankName: dbHit.bankName,
                accountNumber: dbHit.accountNumber,
                accountName: dbHit.accountName,
                origin: "db_bill",
                media: "text",
              };
            }
          }

          if (found) {
            this.ledger.updateGroup(group.id, {
              payoutBankCode: found.bankCode,
              payoutBankName: found.bankName,
              payoutAccountNumber: found.accountNumber,
              payoutAccountName: found.accountName,
            });
            saved++;
            if (found.origin === "pin") savedFromPin++;
            else if (found.origin === "chat") savedFromChat++;
            else savedFromDbBill++;
            if (found.media === "qr") savedFromQr++;
            else savedFromText++;
            // Emit live so Dashboard's missing-STK counter drops in real time while scanning!
            this.emit("groups_updated");
          } else if (groupErrored) {
            failed++;
          } else {
            skippedNoHistoryStk++;
          }
        } catch {
          failed++;
        }

        // Gentle pacing (550ms) between groups for 100% Zalo account safety
        await sleep(550);
      }

      if (scanned > 0) {
        const scopeLabel =
          scope === "bean" ? "🫘" : scope === "thu" ? "Thụ Kiểu 1" : "🫘 & Thụ Kiểu 1";
        this.ledger.addLog(
          "info",
          "zalo.history_stk_synced",
          `Quét tổng hợp STK (${scopeLabel}): đã quét ${scanned} nhóm thiếu STK ➔ lưu mới ${saved} STK (Ghim: ${savedFromPin}, Lịch sử chat: ${savedFromChat}, Bill cũ: ${savedFromDbBill}; QR: ${savedFromQr}, Chữ: ${savedFromText}). Chưa thấy: ${skippedNoHistoryStk} nhóm (trong đó ${hiddenHistoryCount} nhóm bị Zalo ẩn tin cũ do Bot mới vào). Không nhắn gì vào nhóm!`
        );
      }

      return {
        scanned,
        saved,
        savedFromPin,
        savedFromChat,
        savedFromDbBill,
        savedFromText,
        savedFromQr,
        hiddenHistoryCount,
        skippedAlreadyHasStk,
        skippedNoHistoryStk,
        failed,
      };
    } finally {
      this.historyStkSyncInFlight = false;
    }
  }

  public async reconcileAccountGroups() {
    if (!this.api) {
      if (this.hasSavedSession()) {
        await this.loginFromSavedSession();
      } else {
        throw new Error("Zalo chưa được kết nối.");
      }
    }
    if (!this.api) {
      throw new Error("Zalo chưa được kết nối.");
    }
    await this.syncGroups();
    const allGroups = await this.api.getAllGroups();
    const liveIds = new Set(Object.keys(allGroups.gridVerMap || {}));
    const result = this.ledger.reconcileGroupsForLiveAccount(liveIds);
    this.emit("groups_updated");
    return result;
  }

  public async searchFriends(
    query: string
  ): Promise<Array<{ userId: string; displayName: string; zaloName: string; avatar: string }>> {
    if (!this.api) {
      if (this.hasSavedSession()) {
        await this.loginFromSavedSession();
      } else {
        throw new Error("Zalo chưa được kết nối.");
      }
    }
    if (!this.api) throw new Error("Zalo chưa được kết nối.");

    const now = Date.now();
    if (!this.friendsCache || now - this.friendsCache.fetchedAt > 5 * 60_000) {
      const friends = await this.api.getAllFriends(2000, 1);
      this.friendsCache = {
        fetchedAt: now,
        items: (friends || []).map((u) => ({
          userId: String(u.userId),
          displayName: String(u.displayName || u.zaloName || u.userId),
          zaloName: String(u.zaloName || ""),
          avatar: String(u.avatar || ""),
        })),
      };
    }

    // Include own logged-in account at top so user can pick themselves easily too
    const pool = [...this.friendsCache.items];
    if (this.ownId && !pool.some((u) => u.userId === this.ownId)) {
      pool.unshift({
        userId: this.ownId,
        displayName: this.ownName || `Tài khoản hiện tại (${this.ownId})`,
        zaloName: this.ownName || "",
        avatar: "",
      });
    }

    const norm = (s: string) =>
      s
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/đ/g, "d")
        .replace(/Đ/g, "D")
        .toLowerCase()
        .trim();

    const q = norm(query);
    if (!q) return pool.slice(0, 30);

    return pool
      .filter(
        (u) =>
          norm(u.displayName).includes(q) ||
          norm(u.zaloName).includes(q) ||
          u.userId.includes(q)
      )
      .slice(0, 30);
  }

  public async syncGroupMembers(groupId: string): Promise<number> {
    const group = this.ledger.getGroupById(groupId);
    if (!group) throw new Error("Không tìm thấy nhóm.");
    if (group.zaloGroupId.startsWith("demo-") || group.zaloGroupId.startsWith("local-")) {
      return this.ledger.listMembers(group.id).length;
    }

    if (!this.api) {
      if (this.hasSavedSession()) {
        await this.loginFromSavedSession();
      } else {
        throw new Error("Zalo chưa được kết nối.");
      }
    }
    if (!this.api) throw new Error("Zalo chưa được kết nối.");

    const infoRes = await this.api.getGroupInfo(group.zaloGroupId);
    const info = infoRes.gridInfoMap?.[group.zaloGroupId];
    if (!info) throw new Error("Không lấy được thông tin nhóm từ Zalo.");

    const adminSet = new Set<string>([
      ...(info.adminIds || []),
      ...(info.creatorId ? [info.creatorId] : []),
    ]);

    const uidSet = new Set<string>();
    for (const id of info.memberIds || []) {
      if (id) uidSet.add(String(id));
    }
    for (const memVer of info.memVerList || []) {
      const uid = String(memVer).split("_")[0];
      if (uid) uidSet.add(uid);
    }
    for (const mem of info.currentMems || []) {
      if (mem.id) {
        uidSet.add(String(mem.id));
        this.ledger.upsertMember({
          groupId: group.id,
          zaloUserId: String(mem.id),
          displayName: mem.dName || mem.zaloName || `User ${mem.id}`,
          avatarUrl: mem.avatar || null,
          isGroupAdmin: adminSet.has(String(mem.id)),
        });
      }
    }

    const uids = Array.from(uidSet).slice(0, 100);
    if (uids.length > 0) {
      const profRes = await this.api.getGroupMembersInfo(uids);
      for (const prof of Object.values(profRes.profiles || {})) {
        this.ledger.upsertMember({
          groupId: group.id,
          zaloUserId: String(prof.id),
          displayName: prof.displayName || prof.zaloName || `User ${prof.id}`,
          avatarUrl: prof.avatar || null,
          isGroupAdmin: adminSet.has(String(prof.id)),
        });
      }
    }

    return this.ledger.listMembers(group.id).length;
  }

  private cleanupCaches(): void {
    const now = Date.now();
    for (const [k, exp] of this.sentMsgIds) {
      if (exp < now) this.sentMsgIds.delete(k);
    }
    for (const [k, exp] of this.sentTextHashes) {
      if (exp < now) this.sentTextHashes.delete(k);
    }
    for (const [k, exp] of this.processedIncomingIds) {
      if (exp < now) this.processedIncomingIds.delete(k);
    }
  }

  private async handleGroupEvent(evt: GroupEvent): Promise<void> {
    try {
      // Realtime silent QR / STK capture when someone pins a message or updates board in 🫘 or Kiểu 1 Thụ groups
      if (
        evt.type === GroupEventType.NEW_PIN_TOPIC ||
        evt.type === GroupEventType.UPDATE_PIN_TOPIC ||
        evt.type === GroupEventType.UPDATE_BOARD ||
        evt.type === GroupEventType.UPDATE_TOPIC
      ) {
        await this.handleRealtimePinEvent(evt);
        return;
      }

      if (
        evt.type !== GroupEventType.JOIN &&
        evt.type !== GroupEventType.UPDATE &&
        evt.type !== GroupEventType.UPDATE_SETTING
      ) {
        return;
      }
      const data = evt.data as { groupId?: string; groupName?: string; creatorId?: string };
      const gid = String(data?.groupId || evt.threadId || "").trim();
      if (!gid) return;

      let groupName = String(data?.groupName || "").trim();
      let creatorId = data?.creatorId ? String(data.creatorId) : null;
      if (!groupName && this.api) {
        try {
          const infoRes = await this.api.getGroupInfo(gid);
          const info = infoRes?.gridInfoMap?.[gid];
          if (info) {
            groupName = info.name || "";
            creatorId = info.creatorId || creatorId;
          }
        } catch {
          // ignore transient fetch failure
        }
      }
      if (!groupName) return;

      const existing = this.ledger.getGroupByZaloId(gid);
      const autoEnableOnRename = Boolean(
        existing &&
          !existing.isActive &&
          !shouldAutoEnableGroup(existing.name) &&
          shouldAutoEnableGroup(groupName)
      );
      const nextActive = existing
        ? existing.isActive || autoEnableOnRename
        : shouldAutoEnableGroup(groupName);

      const saved = this.ledger.upsertGroup({
        zaloGroupId: gid,
        name: groupName,
        isActive: nextActive,
        creatorZaloId: creatorId,
      });

      if ((!existing && saved.isActive) || autoEnableOnRename) {
        this.ledger.addLog(
          "info",
          "zalo.group_auto_enabled",
          `Tự động bật bot cho nhóm mới/đổi tên "${saved.name}" (khớp quy tắc CTV / 🫘 / Thụ).`,
          saved.id
        );
      }
      this.emit("groups_updated");
    } catch {
      // non-fatal background event
    }
  }

  private async sendDirectUserMessage(userId: string, text: string): Promise<boolean> {
    if (!this.api || !userId.trim()) return false;
    const fingerprint = `DM::${userId}::${text.trim()}`;
    this.sentTextHashes.set(fingerprint, Date.now() + 30_000);
    try {
      const res = await this.api.sendMessage(text, userId, ThreadType.User);
      if (res?.message?.msgId) {
        this.sentMsgIds.set(String(res.message.msgId), Date.now() + 60_000);
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.ledger.addLog("warn", "zalo.dm_send_error", `Lỗi gửi DM tới ${userId}: ${msg}`);
      return false;
    }
  }

  private async handleDirectMessage(userMsg: UserMessage): Promise<void> {
    if (!this.bigo) return;

    const msgId = String(userMsg.data.msgId || userMsg.data.cliMsgId || "");
    if (msgId) {
      if (this.sentMsgIds.has(msgId) || this.processedIncomingIds.has(msgId)) return;
      this.processedIncomingIds.set(msgId, Date.now() + 60_000);
    }

    const content = userMsg.data.content;
    if (typeof content !== "string" || !content.trim()) return;

    const threadId = String(userMsg.threadId || "").trim();
    if (userMsg.isSelf) {
      const dmKey = `DM::${threadId}::${content.trim()}`;
      if (this.sentTextHashes.has(dmKey)) return;
    }

    // STRICT OWNER-ONLY DM GUARD:
    // 1. Sender MUST be one of the Owner ADM UIDs (Nguyễn Duy Tùng / Lê Diễm Nhi).
    // 2. Private thread MUST be either "Cloud của tôi" (self-DM with Bot) OR DM between Owners & Bot
    //    (prevents forwarding a rate table to a single customer in DM from broadcasting to 177 groups!).
    const rawUidFrom = userMsg.data.uidFrom ? String(userMsg.data.uidFrom).trim() : "";
    const senderUid =
      rawUidFrom && rawUidFrom !== "0"
        ? rawUidFrom
        : userMsg.isSelf && this.ownId
          ? this.ownId
          : "";
    if (!senderUid || !this.ledger.isOwner(senderUid)) return;

    const isDmWithBotOrOwner = Boolean(
      threadId && ((this.ownId && threadId === this.ownId) || this.ledger.isOwner(threadId))
    );
    if (!isDmWithBotOrOwner) return;

    // 1. Owner DM live KC balance report command: "bao cao kc", "báo cáo kc", "bao cao kc lep", "bc kc", "so du kc"
    const normalizedDm = normalizeVietnameseSimple(content);

    // 1w. Silent recent chat history STK/QR scan command in Owner DM (Cách 3):
    //     "quét lịch sử stk", "quét stk đậu", "quét lịch sử 🫘", "quét lịch sử stk thụ", "quét lịch sử stk tất cả"
    const historyScanScope = parseScanHistoryStkCommand(content);
    if (historyScanScope) {
      const scopeLabel =
        historyScanScope === "bean"
          ? "🫘"
          : historyScanScope === "thu"
            ? "Thụ Kiểu 1"
            : "🫘 & Thụ Kiểu 1";
      await this.sendDirectUserMessage(
        threadId,
        `🔎 Đang quét tổng hợp âm thầm (Tin ghim + 150 tin gần nhất + Bill ADMIN CK cũ — không lấy từ bill rút đậu) cho các nhóm ${scopeLabel} chưa có STK...`
      );
      const res = await this.syncHistoryPayoutStks({ scope: historyScanScope });
      const summary = res.alreadyRunning
        ? "⏳ Đang có một lượt quét STK chạy ngầm rồi, anh đợi lát nhé!"
        : `✅ Hoàn tất quét tổng hợp STK (${scopeLabel}):\n• Đã quét: ${res.scanned} nhóm chưa có STK\n• Lưu thành công: ${res.saved} STK mới\n  - 📌 Từ tin ghim/QR ghim: ${res.savedFromPin}\n  - 💬 Từ lịch sử chat/QR chat: ${res.savedFromChat}\n  - 🧾 Từ bill ADMIN CK cũ: ${res.savedFromDbBill}\n• Đã có sẵn STK (giữ nguyên): ${res.skippedAlreadyHasStk} nhóm\n• Còn chưa có STK: ${res.skippedNoHistoryStk} nhóm${res.hiddenHistoryCount > 0 ? ` (trong đó ${res.hiddenHistoryCount} nhóm bị Zalo ẩn tin cũ do Bot mới vào)` : ""}${res.failed > 0 ? `\n• Lỗi đọc: ${res.failed} nhóm` : ""}\n💡 Gõ "${historyScanScope === "thu" ? "kiểm tra stk thụ" : "🫘 thiếu stk"}" để xem danh sách còn thiếu.`;
      await this.sendDirectUserMessage(threadId, summary);
      return;
    }

    // 1x. Owner DM command to check which Thụ / 🫘 groups are still missing customer STK:
    //     "kiểm tra stk thụ", "nhóm thụ chưa có stk", "stk thụ", "kiểm tra stk đậu", "kiểm tra stk"
    const stkCheckScope = parseCheckMissingStkCommand(content);
    if (stkCheckScope) {
      const messages = buildMissingPayoutStkReport(this.ledger.listGroups(), stkCheckScope);
      for (const chunk of messages) {
        await this.sendDirectUserMessage(threadId, chunk);
      }
      return;
    }

    // 1y. Owner DM command to enable all "Thụ" groups: "bật tất cả nhóm thụ" / "bat nhom thu"
    if (/^(?:bat|mo)\s+(?:tat\s+ca\s+)?(?:cac\s+)?nhom\s+thu$/.test(normalizedDm)) {
      const res = this.ledger.enableAllThuGroups();
      this.emit("groups_updated");
      void this.syncPinnedPayoutStks({ includeThuCredit: true }).catch(() => undefined);
      await this.sendDirectUserMessage(
        threadId,
        `✅ Đã bật tất cả các nhóm Thụ!\n• Tổng số nhóm Thụ: ${res.totalThuGroups} nhóm\n• Mới bật thêm: ${res.newlyEnabled} nhóm (đã bật sẵn: ${res.alreadyEnabled})\n• Kiểu 1 (Khách bán thụ +, có QR): ${res.creditCount} nhóm\n• Kiểu 2 (ADM bán thụ -, như Thụ ĐLKC CƯỜNG VIUU): ${res.debitCount} nhóm\n🔎 Đang âm thầm quét tin ghim STK/QR cho các nhóm Thụ Kiểu 1 chưa có STK.`
      );
      return;
    }

    // 1z. Silent pinned-STK scan command in Owner DM: "quét ghim stk" / "luu ghim stk"
    if (/^(?:quet|luu|dong bo)\s+(?:tin\s+)?ghim\s+stk$/.test(normalizedDm)) {
      await this.sendDirectUserMessage(
        threadId,
        "🔎 Đang âm thầm quét tin nhắn ghim STK/QR của các nhóm 🫘 & Thụ Kiểu 1 (chưa có STK) — hoàn toàn không nhắn gì vào nhóm..."
      );
      const res = await this.syncPinnedPayoutStks({ includeThuCredit: true });
      const summary = res.alreadyRunning
        ? "⏳ Đang có một lượt quét ghim STK đang chạy ngầm, anh đợi lát nhé!"
        : `✅ Hoàn tất quét âm thầm tin ghim STK/QR (không nhắn gì vào nhóm):\n• Đã quét: ${res.scanned} nhóm chưa có STK\n• Lưu thành công: ${res.saved} STK mới (${res.savedFromText} từ chữ, ${res.savedFromQr} từ ảnh QR)\n• Đã có sẵn STK (giữ nguyên): ${res.skippedAlreadyHasStk} nhóm\n• Chưa thấy STK/QR trong ghim: ${res.skippedNoPinStk} nhóm\n💡 Gõ "kiểm tra stk thụ" để xem danh sách nhóm Thụ còn thiếu STK.`;
      await this.sendDirectUserMessage(threadId, summary);
      return;
    }

    // 1a. Owner DM global debt + live BCMS KC report command: "báo cáo nợ" / "bao cao no [tat ca]"
    const debtCmd = parseGlobalDebtReportCommand(content);
    if (debtCmd && this.bcms) {
      const snap = await this.bcms.requestLiveCtvBalances(25_000);
      const report = this.bcms.buildGlobalDebtAndKcReport({
        includeZero: debtCmd.includeZero,
        bcmsFresh: snap.fresh,
      });
      for (const chunk of report.zaloMessages) {
        await this.sendDirectUserMessage(threadId, chunk);
      }
      return;
    }

    const kcReportMatch = normalizedDm.match(/^(?:bao cao kc|bc kc|xem kc|so du kc|check kc)(?:\s+(.+))?$/);
    if (kcReportMatch && this.bcms) {
      const groupQuery = kcReportMatch[1]?.trim() || null;
      const snap = await this.bcms.requestLiveCtvBalances(25_000);
      const report = this.bcms.buildLiveKcBalanceReport({ groupQuery });

      if (!snap.fresh) {
        const offlineNote =
          "⚠️ Không lấy được số dư KC mới nhất từ Chrome Extension bcms.live (tab bcms.live đang đóng hoặc chưa kết nối)." +
          (report.capturedAt ? " Dưới đây là số dư ở lần quét gần nhất:" : "");
        await this.sendDirectUserMessage(threadId, offlineNote);
      }

      for (const chunk of report.zaloMessages) {
        await this.sendDirectUserMessage(threadId, chunk);
      }
      return;
    }

    const tiers = parseBeanRateTiersMessage(content);
    if (!tiers || tiers.length < 2) return;

    const ownerRecord = this.ledger.listOwners().find((o) => o.zaloUserId === senderUid);
    const senderName =
      ownerRecord?.displayName ||
      (userMsg.data.dName ? String(userMsg.data.dName).trim() : "") ||
      this.ownName ||
      "ADM";

    // Refresh group list first so NO newly-created "🫘" group is ever missed!
    try {
      await this.syncGroups();
    } catch {
      // Fallback safely to existing synced groups in SQLite
    }

    const { job, updatedGroupsCount } = this.bigo.startBeanRateBroadcast({
      rawMessage: content.trim(),
      tiers,
      requestedByZaloId: senderUid,
      requestedByName: senderName,
      notifyThreadId: threadId,
    });

    const estMinutes = Math.max(1, Math.round((updatedGroupsCount * 20) / 60));
    const ackLines = [
      `✅ Đã cập nhật đồng bộ bảng rate rút đậu cho toàn bộ ${updatedGroupsCount} nhóm 🫘!`,
      ...formatBeanRateTiersLines(tiers),
      updatedGroupsCount > 0
        ? `⏳ Đang gửi thông báo lần lượt tới ${updatedGroupsCount} nhóm (mỗi nhóm cách 10–30 giây chống spam Zalo, dự kiến ~${estMinutes} phút). Xong em sẽ báo lại ngay!`
        : `ℹ️ Hiện chưa có nhóm Zalo nào có ký hiệu 🫘 trong tên.`,
    ];
    await this.sendDirectUserMessage(threadId, ackLines.join("\n"));

    if (job.status === "running") {
      this.triggerBeanRateBroadcastWorker();
    }
    this.emit("data_updated");
  }

  public triggerBeanRateBroadcastWorker(): void {
    if (!this.bigo || !this.api) return;
    if (this.broadcastTimer || this.broadcastStepRunning) return;

    const next = this.bigo.getNextPendingBroadcastItem();
    if (!next) return;

    // Anti-spam randomized spacing: 10–30 seconds between every group!
    // First group of a fresh batch starts after 1.5s; every subsequent group waits random 10,000–30,000ms!
    const elapsedSinceLast = Date.now() - this.lastBroadcastSentAtMs;
    const randomGapMs = 10_000 + crypto.randomInt(0, 20_001);
    const delayMs =
      this.lastBroadcastSentAtMs === 0
        ? 1_500
        : Math.max(1_000, randomGapMs - Math.max(0, elapsedSinceLast));

    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      void this.runSingleBroadcastStep();
    }, delayMs);
  }

  private async runSingleBroadcastStep(): Promise<void> {
    if (!this.bigo || !this.api || this.broadcastStepRunning) return;
    this.broadcastStepRunning = true;

    try {
      const next = this.bigo.getNextPendingBroadcastItem();
      if (!next) return;

      const { item } = next;
      const fingerprint = `${item.zaloGroupId}::${item.messageText.trim()}`;
      this.sentTextHashes.set(fingerprint, Date.now() + 30_000);

      let jobCompleted = false;
      let finalJob = next.job;

      try {
        const res = await this.api.sendMessage(
          item.messageText,
          item.zaloGroupId,
          ThreadType.Group
        );
        this.lastBroadcastSentAtMs = Date.now();
        this.lastSentAtByGroup.set(item.zaloGroupId, this.lastBroadcastSentAtMs);
        if (res?.message?.msgId) {
          this.sentMsgIds.set(String(res.message.msgId), Date.now() + 60_000);
        }
        const marked = this.bigo.markBroadcastItemSent(item.id);
        jobCompleted = marked.jobCompleted;
        if (marked.job) finalJob = marked.job;
      } catch (err) {
        this.lastBroadcastSentAtMs = Date.now();
        const errMsg = err instanceof Error ? err.message : String(err);
        const marked = this.bigo.markBroadcastItemFailed(item.id, errMsg);
        jobCompleted = marked.jobCompleted;
        if (marked.job) finalJob = marked.job;
        this.ledger.addLog(
          "warn",
          "bigo.rate_broadcast_item_error",
          `Gửi bảng rate tới "${item.groupName}" lỗi: ${errMsg}${marked.permanentFail ? " (hết 3 lần thử)" : " (sẽ thử lại)"}`,
          item.groupId
        );
      }

      if (jobCompleted && finalJob) {
        this.ledger.addLog(
          "info",
          "bigo.rate_broadcast_completed",
          `Hoàn tất gửi bảng rate rút đậu tới nhóm 🫘: thành công ${finalJob.sentCount}/${finalJob.totalGroups}, lỗi ${finalJob.failedCount}.`
        );
        if (finalJob.notifyThreadId) {
          const summaryLines = [
            `🎉 Đã hoàn tất gửi bảng rate rút đậu tới nhóm 🫘!`,
            `• Thành công: ${finalJob.sentCount}/${finalJob.totalGroups} nhóm`,
            `• Lỗi: ${finalJob.failedCount} nhóm`,
          ];
          if (finalJob.failedItems && finalJob.failedItems.length > 0) {
            summaryLines.push(
              `⚠️ Nhóm gửi lỗi: ${finalJob.failedItems.map((f) => f.groupName).join(", ")}`
            );
          }
          await this.sendDirectUserMessage(finalJob.notifyThreadId, summaryLines.join("\n"));
        }
      }
    } finally {
      this.broadcastStepRunning = false;
      this.emit("data_updated");
      // Schedule next pending group (if any remain) with random 10–30s delay!
      this.triggerBeanRateBroadcastWorker();
    }
  }

  /**
   * Staggered delivery worker for Bigo "Hóa đơn chưa được xác nhận" & post-payment reminders:
   *  - Yields immediately whenever high-priority withdrawal/KC replies are in-flight.
   *  - Crisp 4–7s anti-spam gap between different Zalo groups (8x faster than 25–45s while staying Zalo-safe!).
   *  - Sends the cropped card PNG image first (with self-echo protection!) + short text right underneath!
   */
  public triggerUnconfirmedReminderWorker(): void {
    if (!this.bigo || !this.api) return;
    if (this.unconfirmedRemindTimer || this.unconfirmedRemindStepRunning) return;

    const next = this.bigo.getNextPendingUnconfirmedQueueItem();
    if (!next) return;

    const elapsedSinceLast = Date.now() - this.lastUnconfirmedRemindSentAtMs;
    const randomGapMs = 4_000 + crypto.randomInt(0, 3_001);
    const delayMs =
      this.lastUnconfirmedRemindSentAtMs === 0
        ? 700
        : Math.max(700, randomGapMs - Math.max(0, elapsedSinceLast));

    this.unconfirmedRemindTimer = setTimeout(() => {
      this.unconfirmedRemindTimer = null;
      void this.runSingleUnconfirmedReminderStep();
    }, delayMs);
  }

  private async runSingleUnconfirmedReminderStep(): Promise<void> {
    if (!this.bigo || !this.api || this.unconfirmedRemindStepRunning) return;
    // Strict priority: if high-priority replies are currently sending, yield 1.5s without touching the queue!
    if (this.inFlightOutboxIds.size > 0 || this.broadcastStepRunning) {
      this.unconfirmedRemindTimer = setTimeout(() => {
        this.unconfirmedRemindTimer = null;
        void this.runSingleUnconfirmedReminderStep();
      }, 1_500);
      return;
    }

    this.unconfirmedRemindStepRunning = true;
    try {
      const item = this.bigo.getNextPendingUnconfirmedQueueItem();
      if (!item) return;

      const hasImage = Boolean(item.attachmentPath && fs.existsSync(item.attachmentPath));
      const fingerprint = `${item.zaloGroupId}::${item.messageText.trim()}`;
      this.sentTextHashes.set(fingerprint, Date.now() + 60_000);

      try {
        // 1. Send the cropped Bigo card image FIRST with self-echo guard so Bot never re-OCRs it!
        if (hasImage && item.attachmentPath) {
          const imgBuf = await fs.promises.readFile(item.attachmentPath);
          const meta = await sharp(imgBuf).metadata();
          const base = path.basename(item.attachmentPath).replace(/[^a-zA-Z0-9._-]/g, "");
          const safeName = (
            base.includes(".") ? base : `${base || "bigo-card"}.png`
          ) as `${string}.${string}`;

          const inFlightCount = this.pendingBotImageUploads.get(item.zaloGroupId) ?? 0;
          this.pendingBotImageUploads.set(item.zaloGroupId, inFlightCount + 1);
          try {
            const imgRes = await this.api.sendMessage(
              {
                msg: "",
                attachments: [
                  {
                    data: imgBuf,
                    filename: safeName,
                    metadata: {
                      totalSize: imgBuf.length,
                      width: meta.width ?? 880,
                      height: meta.height ?? 290,
                    },
                  },
                ],
              },
              item.zaloGroupId,
              ThreadType.Group
            );
            this.lastSentAtByGroup.set(item.zaloGroupId, Date.now());
            if (imgRes?.message?.msgId) {
              this.sentMsgIds.set(String(imgRes.message.msgId), Date.now() + 120_000);
            }
            if (Array.isArray(imgRes?.attachment)) {
              for (const att of imgRes.attachment) {
                if (att?.msgId) {
                  this.sentMsgIds.set(String(att.msgId), Date.now() + 120_000);
                }
              }
            }
          } finally {
            const cur = (this.pendingBotImageUploads.get(item.zaloGroupId) ?? 1) - 1;
            if (cur <= 0) this.pendingBotImageUploads.delete(item.zaloGroupId);
            else this.pendingBotImageUploads.set(item.zaloGroupId, cur);
          }
          await sleep(450);
        }

        // 2. Send the short polite reminder right underneath the cropped card image!
        const txtRes = await this.api.sendMessage(
          item.messageText,
          item.zaloGroupId,
          ThreadType.Group
        );
        this.lastUnconfirmedRemindSentAtMs = Date.now();
        this.lastSentAtByGroup.set(item.zaloGroupId, this.lastUnconfirmedRemindSentAtMs);
        if (txtRes?.message?.msgId) {
          this.sentMsgIds.set(String(txtRes.message.msgId), Date.now() + 120_000);
        }

        this.bigo.markUnconfirmedQueueItemSent(item.id);
      } catch (err) {
        this.lastUnconfirmedRemindSentAtMs = Date.now();
        const errMsg = err instanceof Error ? err.message : String(err);
        this.bigo.markUnconfirmedQueueItemFailed(item.id, errMsg);
      }
    } finally {
      this.unconfirmedRemindStepRunning = false;
      this.emit("data_updated");
      this.triggerUnconfirmedReminderWorker();
    }
  }

  private enqueueGroupIncoming(zaloGroupId: string, task: () => Promise<void>): Promise<void> {
    const previous = this.groupIncomingQueue.get(zaloGroupId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(task)
      .finally(() => {
        if (this.groupIncomingQueue.get(zaloGroupId) === next) {
          this.groupIncomingQueue.delete(zaloGroupId);
        }
      });
    this.groupIncomingQueue.set(zaloGroupId, next);
    return next;
  }

  private getRetryUploadsDir(): string {
    return path.join(path.dirname(this.sessionFilePath), "uploads", "retry-queue");
  }

  private saveRetryPhotoFile(buffer: Buffer, ext: string): string | null {
    try {
      const dir = this.getRetryUploadsDir();
      fs.mkdirSync(dir, { recursive: true });
      const cleanExt = (ext || ".jpg").replace(/[^a-zA-Z0-9.]/g, "") || ".jpg";
      const filePath = path.join(
        dir,
        `retry-${Date.now()}-${crypto.randomBytes(4).toString("hex")}${cleanExt.startsWith(".") ? cleanExt : `.${cleanExt}`}`
      );
      fs.writeFileSync(filePath, buffer);
      return filePath;
    } catch {
      return null;
    }
  }

  private scheduleMissedMessagesCatchup(api: API): void {
    const now = Date.now();
    if (now - this.lastCatchupRequestedAtMs < 5_000) return;
    const cursor = this.ledger.getZaloLastGroupCursor();
    // Only pull missed group messages if we had recent activity within the last 2 hours
    // (recovers 100% of PM2 update / reconnect / VPS-reboot gaps without replaying ancient history!).
    if (cursor.tsMs <= 0 || now - cursor.tsMs > 2 * 60 * 60_000) {
      return;
    }
    this.lastCatchupRequestedAtMs = now;
    // Strict lower bound: never replay anything older than 15 min OR older than (saved cursor - 15s grace).
    this.catchupBaselineTsMs = Math.max(now - 15 * 60_000, cursor.tsMs - 15_000);
    this.catchupPagesFetched = 0;
    setTimeout(() => {
      if (this.api !== api || this.intentionalDisconnect) return;
      try {
        // CRITICAL: Pass `null` (NOT old actionId!) to Zalo cmd 511 (`requestOldMessages`) so Zalo
        // returns the NEWEST missed group messages sent DURING the restart/outage (passing an old ID
        // paginates BACKWARDS before the restart and misses everything sent while offline!).
        api.listener.requestOldMessages(ThreadType.Group, null);
      } catch {
        // non-fatal; live listener still runs normally
      }
    }, 650);
  }

  private completeGroupCursor(seq: number): void {
    const safeWatermark = this.cursorTracker.complete(seq);
    if (safeWatermark) {
      this.ledger.saveZaloLastGroupCursor(safeWatermark.actionId, safeWatermark.tsMs);
    }
  }

  private async prefetchSinglePhotoItem(
    group: Group,
    urls: string[]
  ): Promise<
    | { status: "download_failed"; urls: string[] }
    | { status: "ocr_failed"; urls: string[]; downloaded: { buffer: Buffer; ext: string }; error: string }
    | {
        status: "ready";
        urls: string[];
        downloaded: { buffer: Buffer; ext: string };
        preParsed?: ParsedBillAI;
      }
  > {
    const downloaded = await this.downloadSemaphore.run(() => this.downloadImage(urls));
    if (!downloaded) {
      return { status: "download_failed", urls };
    }
    const imageHash = crypto.createHash("sha256").update(downloaded.buffer).digest("hex");
    const dedupKey = `${group.id}::${imageHash}`;
    try {
      let ocrPromise = this.inFlightOcrByGroupHash.get(dedupKey);
      if (!ocrPromise) {
        ocrPromise = this.processor.preParseImageForGroup(group, downloaded.buffer);
        this.inFlightOcrByGroupHash.set(dedupKey, ocrPromise);
        void ocrPromise
          .finally(() => {
            if (this.inFlightOcrByGroupHash.get(dedupKey) === ocrPromise) {
              this.inFlightOcrByGroupHash.delete(dedupKey);
            }
          })
          .catch(() => undefined);
      }
      const pre = await ocrPromise;
      return {
        status: "ready",
        urls,
        downloaded,
        preParsed: pre.skippedDuplicate ? undefined : pre.parsedAI,
      };
    } catch (ocrErr) {
      const ocrMsg = ocrErr instanceof Error ? ocrErr.message : String(ocrErr);
      return { status: "ocr_failed", urls, downloaded, error: ocrMsg };
    }
  }

  private async handleCatchupOldGroupMessages(msgs: Message[]): Promise<void> {
    const now = Date.now();
    const maxLookbackMs = 15 * 60_000; // Strict 15-minute safety guardrail against replaying old chats
    const effectiveSinceMs = Math.max(
      now - maxLookbackMs,
      this.catchupBaselineTsMs > 0 ? this.catchupBaselineTsMs : now - maxLookbackMs
    );
    this.catchupPagesFetched += 1;

    const groupMsgs = msgs
      .filter((m): m is GroupMessage => m.type === ThreadType.Group)
      .sort((a, b) => Number(a.data.ts || 0) - Number(b.data.ts || 0));

    let recovered = 0;
    const tasks: Array<Promise<void>> = [];
    for (const gm of groupMsgs) {
      const msgId = resolveZaloMessageDedupKey(gm);
      const tsMs = Number(gm.data.ts || 0);
      if (Number.isFinite(tsMs) && tsMs > 0 && tsMs < effectiveSinceMs) {
        continue;
      }
      if (
        msgId &&
        (this.sentMsgIds.has(msgId) ||
          this.processedIncomingIds.has(msgId) ||
          this.ledger.hasZaloMessageBeenProcessed(msgId))
      ) {
        continue;
      }
      recovered += 1;
      // Launch synchronously in sorted chronological order so Stage 1 downloads+OCRs in parallel
      // while Stage 2 commits strictly in exact FIFO order!
      tasks.push(this.handleIncomingMessage(gm));
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }

    if (recovered > 0) {
      this.ledger.addLog(
        "info",
        "zalo.catchup_recovered",
        `Đã tự động kéo bù & xử lý ${recovered} tin nhắn/ảnh bị lỡ trong lúc cập nhật/khởi động lại server!`
      );
    }

    // If the oldest message in this page is STILL newer than effectiveSinceMs (busy burst during outage),
    // pull up to 2 additional pages backwards using the oldest msgId so 100% of outage messages are recovered!
    if (groupMsgs.length >= 10 && this.catchupPagesFetched < 3 && this.api && !this.intentionalDisconnect) {
      const oldest = groupMsgs[0];
      const oldestTs = Number(oldest?.data?.ts || 0);
      const oldestMsgId = normalizeValidZaloId(oldest?.data?.msgId);
      if (oldestMsgId && Number.isFinite(oldestTs) && oldestTs > effectiveSinceMs) {
        const apiRef = this.api;
        setTimeout(() => {
          if (this.api !== apiRef || this.intentionalDisconnect) return;
          try {
            apiRef.listener.requestOldMessages(ThreadType.Group, oldestMsgId);
          } catch {
            // non-fatal
          }
        }, 350);
      }
    }
  }

  public async flushPendingPhotoJobs(): Promise<number> {
    const dueJobs = this.ledger.listDuePendingPhotoJobs(25);
    if (dueJobs.length === 0) return 0;

    let recoveredCount = 0;
    const jobTasks: Array<Promise<void>> = [];

    for (const job of dueJobs) {
      if (this.inFlightPhotoRetryIds.has(job.id)) continue;
      this.inFlightPhotoRetryIds.add(job.id);

      const groupSnapshot =
        this.ledger.getGroupById(job.groupId) ?? this.ledger.getGroupByZaloId(job.zaloGroupId);

      // Stage 1: Prefetch image & OCR in parallel across all due retry jobs (handles 5-7+ photo bursts fast!)
      const prefetchPromise = (async () => {
        if (!groupSnapshot || !groupSnapshot.isActive) {
          return { kind: "inactive" as const };
        }
        let imageBuffer: Buffer | null = null;
        let ext = job.originalExt || ".jpg";
        if (job.localFilePath && fs.existsSync(job.localFilePath)) {
          try {
            imageBuffer = await fs.promises.readFile(job.localFilePath);
          } catch {
            imageBuffer = null;
          }
        }
        if (!imageBuffer) {
          const downloaded = await this.downloadSemaphore.run(() => this.downloadImage(job.urls));
          if (!downloaded) {
            return { kind: "download_failed" as const };
          }
          imageBuffer = downloaded.buffer;
          ext = downloaded.ext;
          const savedPath = this.saveRetryPhotoFile(imageBuffer, ext);
          if (savedPath) {
            this.ledger.updatePendingPhotoJobLocalFile(job.id, savedPath, ext);
            job.localFilePath = savedPath;
          }
        }
        try {
          const pre = await this.processor.preParseImageForGroup(groupSnapshot, imageBuffer);
          return {
            kind: "ready" as const,
            imageBuffer,
            ext,
            preParsed: pre.skippedDuplicate ? undefined : pre.parsedAI,
          };
        } catch (ocrErr) {
          const ocrMsg = ocrErr instanceof Error ? ocrErr.message : String(ocrErr);
          return { kind: "ocr_failed" as const, error: ocrMsg };
        }
      })();

      // Stage 2: Commit each retry job strictly in per-group FIFO order!
      const task = this.enqueueGroupIncoming(job.zaloGroupId, async () => {
        const group =
          this.ledger.getGroupById(job.groupId) ?? this.ledger.getGroupByZaloId(job.zaloGroupId);
        const stage1 = await prefetchPromise;
        if (!group || !group.isActive || stage1.kind === "inactive") {
          this.ledger.markPendingPhotoJobCompleted(job.id);
          return;
        }
        if (stage1.kind === "download_failed") {
          const st = this.ledger.markPendingPhotoJobRetry(
            job.id,
            "Không tải được ảnh từ Zalo CDN khi thử lại"
          );
          if (st.permanentFail) {
            this.ledger.addLog(
              "error",
              "zalo.photo_retry_exhausted",
              `Hết 6 lần thử tải ảnh từ ${job.senderName} trong "${group.name}" — anh/chị gửi lại ảnh giúp em nhé!`,
              group.id
            );
          }
          return;
        }
        if (stage1.kind === "ocr_failed") {
          const st = this.ledger.markPendingPhotoJobRetry(job.id, stage1.error);
          if (st.permanentFail) {
            if (job.localFilePath && fs.existsSync(job.localFilePath)) {
              try {
                fs.unlinkSync(job.localFilePath);
              } catch {
                // ignore
              }
            }
            this.ledger.addLog(
              "error",
              "zalo.photo_retry_exhausted",
              `Lỗi Gemini AI sau 6 lần tự thử lại ảnh từ ${job.senderName} trong "${group.name}": ${stage1.error}`,
              group.id
            );
          }
          return;
        }

        let parsedQuote = null;
        if (job.quoteJson) {
          try {
            parsedQuote = JSON.parse(job.quoteJson);
          } catch {
            parsedQuote = null;
          }
        }

        try {
          const result = await this.processor.handleImageMessage({
            group,
            senderZaloId: job.senderZaloId,
            senderName: job.senderName,
            imageBuffer: stage1.imageBuffer,
            originalExt: stage1.ext,
            botOwnZaloId: this.ownId,
            sourceMessageId: job.msgId,
            sourceCliMsgId: job.cliMsgId,
            caption: job.caption,
            quotedMessage: parsedQuote,
            preParsed: stage1.preParsed,
            allowAiQrFallback: true,
            silentPendingIfOnline: true,
          });

          this.ledger.markPendingPhotoJobCompleted(job.id);
          if (job.localFilePath && fs.existsSync(job.localFilePath)) {
            try {
              fs.unlinkSync(job.localFilePath);
            } catch {
              // ignore temp cleanup error
            }
          }
          recoveredCount += 1;

          if (result.replyText) {
            await this.enqueueGroupReply(job.zaloGroupId, result.replyText, {
              priority: true,
              attachmentPath: result.attachmentPath ?? null,
            });
          }
          if (result.extraReplies && result.extraReplies.length > 0) {
            for (const extra of result.extraReplies) {
              if (extra.replyText) {
                await this.enqueueGroupReply(job.zaloGroupId, extra.replyText, {
                  priority: true,
                  attachmentPath: extra.attachmentPath ?? null,
                });
              }
            }
          }
          this.ledger.addLog(
            "info",
            "zalo.photo_retry_recovered",
            `Đã tự phục hồi & xử lý thành công ảnh từ ${job.senderName} trong "${group.name}" sau lần thử #${job.attempts}!`,
            group.id
          );
          this.emit("data_updated", { groupId: group.id });
        } catch (ocrErr) {
          const ocrMsg = ocrErr instanceof Error ? ocrErr.message : String(ocrErr);
          const st = this.ledger.markPendingPhotoJobRetry(job.id, ocrMsg);
          if (st.permanentFail) {
            if (job.localFilePath && fs.existsSync(job.localFilePath)) {
              try {
                fs.unlinkSync(job.localFilePath);
              } catch {
                // ignore
              }
            }
            this.ledger.addLog(
              "error",
              "zalo.photo_retry_exhausted",
              `Lỗi Gemini AI sau 6 lần tự thử lại ảnh từ ${job.senderName} trong "${group.name}": ${ocrMsg}`,
              group.id
            );
          }
        }
      }).finally(() => {
        this.inFlightPhotoRetryIds.delete(job.id);
      });

      jobTasks.push(task);
    }

    if (jobTasks.length > 0) {
      await Promise.all(jobTasks);
    }
    return recoveredCount;
  }

  private async handleIncomingMessage(message: Message): Promise<void> {
    let cursorSeq: number | null = null;
    try {
      this.cleanupCaches();
      if (message.type === ThreadType.User) {
        await this.handleDirectMessage(message as UserMessage);
        return;
      }
      if (message.type !== ThreadType.Group) return;

      const groupMsg = message as GroupMessage;
      const msgId = resolveZaloMessageDedupKey(groupMsg);
      const rawActionId = normalizeValidZaloId(groupMsg.data.actionId) || null;
      const rawTsMs = Number(groupMsg.data.ts || 0);
      const safeTsMs = Number.isFinite(rawTsMs) && rawTsMs > 0 ? rawTsMs : Date.now();

      if (msgId) {
        if (
          this.sentMsgIds.has(msgId) ||
          this.processedIncomingIds.has(msgId) ||
          this.ledger.hasZaloMessageBeenProcessed(msgId)
        ) {
          // Safe to advance cursor for already-known/echoed messages
          const seq = this.cursorTracker.begin(rawActionId, safeTsMs);
          this.completeGroupCursor(seq);
          return;
        }
        this.processedIncomingIds.set(msgId, Date.now() + 15 * 60_000);
      }

      const content = groupMsg.data.content;
      if (typeof content === "string" && groupMsg.isSelf) {
        const key = `${groupMsg.threadId}::${content.trim()}`;
        if (this.sentTextHashes.has(key)) {
          const seq = this.cursorTracker.begin(rawActionId, safeTsMs);
          this.completeGroupCursor(seq);
          return;
        }
      }

      const zaloGroupId = groupMsg.threadId;
      // Register crash-safe cursor watermark BEFORE queuing work: SQLite cursor will ONLY advance
      // after this message AND every earlier in-flight photo/message has finished or been persisted!
      cursorSeq = this.cursorTracker.begin(rawActionId, safeTsMs);

      // 2-Stage Pipelined Burst Architecture (for 5-7+ photos sent at once!):
      //  - Stage 1 starts IMMEDIATELY in parallel on arrival (downloadSemaphore=6 + ocrSemaphore=5)
      //    so signed Zalo CDN URLs are captured immediately and 7 photos finish OCR in ~6-8s instead of 45-90s!
      //  - Stage 2 is queued SYNCHRONOUSLY into `groupIncomingQueue` BEFORE awaiting Stage 1,
      //    guaranteeing 100% strict FIFO arrival order for ledger writes, balances, PO QR pairing, and replies!
      const preExtractedPhotoItems =
        typeof content !== "string"
          ? extractPhotoItemsFromAttachment(content, groupMsg.data.msgType)
          : [];
      const existingActiveGroup = this.ledger.getGroupByZaloId(zaloGroupId);
      const canParallelPrefetch = Boolean(
        preExtractedPhotoItems.length > 0 &&
          existingActiveGroup?.isActive &&
          (!groupMsg.isSelf || (this.pendingBotImageUploads.get(zaloGroupId) ?? 0) === 0)
      );

      const stage1PrefetchPromise =
        canParallelPrefetch && existingActiveGroup
          ? Promise.all(
              preExtractedPhotoItems.map((urls) =>
                this.prefetchSinglePhotoItem(existingActiveGroup, urls)
              )
            )
          : null;

      await this.enqueueGroupIncoming(zaloGroupId, async () => {
        if (msgId && (this.sentMsgIds.has(msgId) || this.ledger.hasZaloMessageBeenProcessed(msgId))) {
          return;
        }
        if (typeof content === "string" && groupMsg.isSelf) {
          const key = `${zaloGroupId}::${content.trim()}`;
          if (this.sentTextHashes.has(key)) {
            return;
          }
        }

        let group = this.ledger.getGroupByZaloId(zaloGroupId);
        if (!group) {
          let groupName = `Nhóm Zalo ${zaloGroupId.slice(-6)}`;
          let creatorId: string | null = null;
          try {
            const infoRes = await this.api?.getGroupInfo(zaloGroupId);
            const info = infoRes?.gridInfoMap?.[zaloGroupId];
            if (info) {
              groupName = info.name || groupName;
              creatorId = info.creatorId || null;
            }
          } catch {
            // fallback
          }
          group = this.ledger.upsertGroup({
            zaloGroupId,
            name: groupName,
            isActive: shouldAutoEnableGroup(groupName),
            creatorZaloId: creatorId,
          });
        }

        const rawUidFrom = groupMsg.data.uidFrom ? String(groupMsg.data.uidFrom).trim() : "";
        const senderUid =
          rawUidFrom && rawUidFrom !== "0"
            ? rawUidFrom
            : groupMsg.isSelf && this.ownId
              ? this.ownId
              : "unknown";
        const rawDName = groupMsg.data.dName ? String(groupMsg.data.dName).trim() : "";
        const senderName =
          rawDName ||
          (groupMsg.isSelf && this.ownName ? this.ownName : `User ${senderUid.slice(-4)}`);

        this.ledger.upsertMember({
          groupId: group.id,
          zaloUserId: senderUid,
          displayName: senderName,
        });

        // 1. Text commands ("add kc 50k", "@Hồ Ly add kc 250k", "rate kc 469", ...)
        if (typeof content === "string") {
          const mentions = (groupMsg.data.mentions || []).map((m) => ({
            pos: m.pos,
            len: m.len,
            uid: m.uid,
          }));

          // 1a. Designated "BÁO CÁO NỢ" group: STRICTLY Owner ADM only -> full CTV + 🫘 debt & live BCMS KC report!
          // Allowed even when group.isActive === false so the report group stays clean of bill/KC triggers.
          const debtCmd = parseGlobalDebtReportCommand(content, mentions);
          if (debtCmd && this.bcms && this.isDebtReportGroup(group)) {
            if (this.ledger.isOwner(senderUid)) {
              const snap = await this.bcms.requestLiveCtvBalances(25_000);
              const report = this.bcms.buildGlobalDebtAndKcReport({
                includeZero: debtCmd.includeZero,
                bcmsFresh: snap.fresh,
              });
              for (const chunk of report.zaloMessages) {
                await this.enqueueGroupReply(zaloGroupId, chunk, { priority: true });
              }
              this.ledger.addLog(
                "info",
                "report.debt_sent",
                `ADM ${senderName} yêu cầu báo cáo nợ tại "${group.name}" (${report.ctvRows.length} CTV, ${report.beanRows.length} nhóm 🫘, BCMS live: ${snap.fresh ? "OK" : "offline"}).`,
                group.id
              );
              this.emit("data_updated", { groupId: group.id });
            } else {
              this.ledger.addLog(
                "warn",
                "auth.debt_report_denied",
                `Chặn lệnh "báo cáo nợ" từ ${senderName} (UID ${senderUid} không phải ADM) tại "${group.name}".`,
                group.id
              );
            }
            if (msgId) this.ledger.markZaloMessageProcessed(msgId, zaloGroupId);
            return;
          }

          const cliMsgId = groupMsg.data.cliMsgId ? String(groupMsg.data.cliMsgId) : null;
          const quotedMessage = this.extractQuotedMessage(groupMsg);
          let quotedImageBuffer: Buffer | null = null;
          if (
            quotedMessage?.photoUrl &&
            this.processor.needsQuotedPhotoDownload(group, quotedMessage)
          ) {
            const downloadedQuote = await this.downloadImage(quotedMessage.photoUrl);
            if (downloadedQuote) {
              quotedImageBuffer = downloadedQuote.buffer;
            }
          }

          const result = await this.processor.handleTextMessage({
            group,
            senderZaloId: senderUid,
            senderName,
            text: content,
            mentions,
            botOwnZaloId: this.ownId,
            sourceMessageId: msgId || null,
            sourceCliMsgId: cliMsgId,
            quotedMessage,
            quotedImageBuffer,
            silentPendingIfOnline: true,
          });

          if (msgId) this.ledger.markZaloMessageProcessed(msgId, zaloGroupId);

          const sentAny = Boolean(result.replyText || (result.extraReplies && result.extraReplies.length > 0));
          if (result.replyText) {
            await this.enqueueGroupReply(zaloGroupId, result.replyText, {
              priority: true,
              attachmentPath: result.attachmentPath ?? null,
            });
          }
          if (result.extraReplies && result.extraReplies.length > 0) {
            for (const extra of result.extraReplies) {
              if (extra.replyText) {
                await this.enqueueGroupReply(zaloGroupId, extra.replyText, {
                  priority: true,
                  attachmentPath: extra.attachmentPath ?? null,
                });
              }
            }
          }
          if (sentAny) {
            this.emit("data_updated", { groupId: group.id });
          }
          return;
        }

        // 2. Photo attachments (bank transfer bills, Bigo withdrawals, PingPong PO bills & VietQR cards)
        if (!group.isActive) {
          if (msgId) this.ledger.markZaloMessageProcessed(msgId, zaloGroupId);
          return;
        }

        // Anti-self-loop guard for bot-sent VietQR / Bigo reminder photo replies (even if WS arrives before HTTP resolves!)
        if (groupMsg.isSelf && content && typeof content === "object") {
          if ((this.pendingBotImageUploads.get(zaloGroupId) ?? 0) > 0) {
            for (let waitStep = 0; waitStep < 12; waitStep++) {
              if (msgId && this.sentMsgIds.has(msgId)) return;
              if ((this.pendingBotImageUploads.get(zaloGroupId) ?? 0) <= 0) break;
              await sleep(100);
            }
            if (msgId && this.sentMsgIds.has(msgId)) return;
          }
          const attachObj = content as Partial<TAttachmentContent> & Record<string, unknown>;
          const desc =
            (typeof attachObj.description === "string" && attachObj.description.trim()) ||
            (typeof attachObj.title === "string" && attachObj.title.trim()) ||
            "";
          if (desc && this.sentTextHashes.has(`${zaloGroupId}::${desc}`)) {
            return;
          }
        }

        const photoItems =
          preExtractedPhotoItems.length > 0
            ? preExtractedPhotoItems
            : extractPhotoItemsFromAttachment(content, groupMsg.data.msgType);

        if (photoItems.length === 0) {
          // Fallback for native Zalo Bank Account e-cards / structured attachments in PO groups
          // (e.g., customer shares a Zalo "Số tài khoản" card without plain text)
          if (content && typeof content === "object") {
            const cardTexts = extractBoardItemCandidateTexts({ data: content });
            const joinedCardText = cardTexts.join("\n").trim();
            if (joinedCardText) {
              const cardCliMsgId = groupMsg.data.cliMsgId ? String(groupMsg.data.cliMsgId) : null;
              const cardQuote = this.extractQuotedMessage(groupMsg);
              const cardResult = await this.processor.handleTextMessage({
                group,
                senderZaloId: senderUid,
                senderName,
                text: joinedCardText,
                botOwnZaloId: this.ownId,
                sourceMessageId: msgId || null,
                sourceCliMsgId: cardCliMsgId,
                quotedMessage: cardQuote,
                silentPendingIfOnline: true,
              });
              if (cardResult.replyText) {
                await this.enqueueGroupReply(zaloGroupId, cardResult.replyText, {
                  priority: true,
                  attachmentPath: cardResult.attachmentPath ?? null,
                });
              }
              if (cardResult.extraReplies && cardResult.extraReplies.length > 0) {
                for (const extra of cardResult.extraReplies) {
                  if (extra.replyText) {
                    await this.enqueueGroupReply(zaloGroupId, extra.replyText, {
                      priority: true,
                      attachmentPath: extra.attachmentPath ?? null,
                    });
                  }
                }
              }
              if (cardResult.replyText || (cardResult.extraReplies && cardResult.extraReplies.length > 0)) {
                this.emit("data_updated", { groupId: group.id });
              }
            }
          }
          if (msgId) this.ledger.markZaloMessageProcessed(msgId, zaloGroupId);
          return;
        }

        const photoAttach =
          content && typeof content === "object"
            ? (content as Partial<TAttachmentContent> & Record<string, unknown>)
            : null;
        const photoCaption =
          (photoAttach && typeof photoAttach.description === "string" && photoAttach.description.trim()) ||
          (photoAttach && typeof photoAttach.title === "string" && photoAttach.title.trim()) ||
          null;
        const photoCliMsgId = groupMsg.data.cliMsgId ? String(groupMsg.data.cliMsgId) : null;
        const photoQuote = this.extractQuotedMessage(groupMsg);

        this.ledger.addLog(
          "info",
          "zalo.photo_received",
          photoItems.length > 1
            ? `Nhận chùm ${photoItems.length} ảnh từ ${senderName} trong "${group.name}", đang gửi Gemini AI kiểm tra...`
            : `Nhận ảnh mới từ ${senderName} trong "${group.name}", đang gửi Gemini AI kiểm tra...`,
          group.id
        );

        // Use already-completed parallel Stage 1 prefetch if available, else prefetch all items in parallel now!
        const preparedItems = stage1PrefetchPromise
          ? await stage1PrefetchPromise
          : await Promise.all(
              photoItems.map((urls) => this.prefetchSinglePhotoItem(group!, urls))
            );

        let anyDataUpdated = false;
        for (let idx = 0; idx < preparedItems.length; idx++) {
          const item = preparedItems[idx];
          const itemMsgId =
            preparedItems.length > 1 && msgId ? `${msgId}#${idx}` : msgId || null;

          if (item.status === "download_failed") {
            // NEVER silently drop! Persist into SQLite retry queue (retries over ~9 min automatically!)
            this.ledger.enqueuePendingPhotoJob({
              groupId: group.id,
              zaloGroupId,
              senderZaloId: senderUid,
              senderName,
              msgId: itemMsgId,
              cliMsgId: photoCliMsgId,
              caption: photoCaption,
              quoteJson: photoQuote ? JSON.stringify(photoQuote) : null,
              urls: item.urls,
              lastError: "Tạm lỗi tải ảnh từ Zalo CDN",
            });
            this.ledger.addLog(
              "warn",
              "zalo.photo_queued_retry",
              `Tạm chưa tải được ảnh từ Zalo CDN (${senderName} trong "${group.name}") — đã lưu hàng đợi tự thử lại để không mất bill/ảnh đậu!`,
              group.id
            );
            continue;
          }

          if (item.status === "ocr_failed") {
            const savedPath = this.saveRetryPhotoFile(item.downloaded.buffer, item.downloaded.ext);
            this.ledger.enqueuePendingPhotoJob({
              groupId: group.id,
              zaloGroupId,
              senderZaloId: senderUid,
              senderName,
              msgId: itemMsgId,
              cliMsgId: photoCliMsgId,
              caption: photoCaption,
              quoteJson: photoQuote ? JSON.stringify(photoQuote) : null,
              urls: item.urls,
              localFilePath: savedPath,
              originalExt: item.downloaded.ext,
              lastError: item.error,
            });
            this.ledger.addLog(
              "warn",
              "zalo.photo_queued_retry",
              `Gemini AI tạm bận khi đọc ảnh từ ${senderName} trong "${group.name}" (${item.error}) — đã lưu ảnh cục bộ để tự động đọc lại sau 15 giây!`,
              group.id
            );
            continue;
          }

          let result;
          try {
            result = await this.processor.handleImageMessage({
              group,
              senderZaloId: senderUid,
              senderName,
              imageBuffer: item.downloaded.buffer,
              originalExt: item.downloaded.ext,
              botOwnZaloId: this.ownId,
              sourceMessageId: itemMsgId,
              sourceCliMsgId: photoCliMsgId,
              caption: photoCaption,
              quotedMessage: photoQuote,
              preParsed: item.preParsed,
              allowAiQrFallback: true,
              silentPendingIfOnline: true,
            });
          } catch (ocrErr) {
            const ocrMsg = ocrErr instanceof Error ? ocrErr.message : String(ocrErr);
            const savedPath = this.saveRetryPhotoFile(item.downloaded.buffer, item.downloaded.ext);
            this.ledger.enqueuePendingPhotoJob({
              groupId: group.id,
              zaloGroupId,
              senderZaloId: senderUid,
              senderName,
              msgId: itemMsgId,
              cliMsgId: photoCliMsgId,
              caption: photoCaption,
              quoteJson: photoQuote ? JSON.stringify(photoQuote) : null,
              urls: item.urls,
              localFilePath: savedPath,
              originalExt: item.downloaded.ext,
              lastError: ocrMsg,
            });
            this.ledger.addLog(
              "warn",
              "zalo.photo_queued_retry",
              `Gemini AI tạm bận khi xử lý ảnh từ ${senderName} trong "${group.name}" (${ocrMsg}) — đã lưu ảnh cục bộ để tự động đọc lại sau 15 giây!`,
              group.id
            );
            continue;
          }

          anyDataUpdated = true;
          if (result.replyText) {
            await this.enqueueGroupReply(zaloGroupId, result.replyText, {
              priority: true,
              attachmentPath: result.attachmentPath ?? null,
            });
          }
          if (result.extraReplies && result.extraReplies.length > 0) {
            for (const extra of result.extraReplies) {
              if (extra.replyText) {
                await this.enqueueGroupReply(zaloGroupId, extra.replyText, {
                  priority: true,
                  attachmentPath: extra.attachmentPath ?? null,
                });
              }
            }
          }
        }

        if (msgId) this.ledger.markZaloMessageProcessed(msgId, zaloGroupId);
        if (anyDataUpdated) {
          this.emit("data_updated", { groupId: group.id });
        }
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.ledger.addLog("error", "zalo.message_error", `Lỗi xử lý tin nhắn Zalo: ${msg}`);
    } finally {
      if (cursorSeq !== null) {
        this.completeGroupCursor(cursorSeq);
      }
    }
  }

  private extractQuotedMessage(message: GroupMessage): {
    msgId: string | null;
    cliMsgId: string | null;
    text: string | null;
    senderZaloId: string | null;
    photoUrl: string | null;
  } | null {
    const q = message.data.quote;
    if (!q || typeof q !== "object") return null;

    let photoUrl: string | null = null;
    if (typeof q.attach === "string" && q.attach.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(q.attach) as Record<string, unknown>;
        const urls = extractPhotoUrlsFromAttachment(parsed, "chat.photo");
        photoUrl = urls[0] ?? null;
      } catch {
        // ignore non-JSON attach
      }
    }

    return {
      msgId: q.globalMsgId ? String(q.globalMsgId) : null,
      cliMsgId: q.cliMsgId ? String(q.cliMsgId) : null,
      text: typeof q.msg === "string" && q.msg.trim() ? q.msg.trim() : null,
      senderZaloId: q.ownerId ? String(q.ownerId) : null,
      photoUrl,
    };
  }

  private async downloadImage(
    urlOrUrls: string | string[]
  ): Promise<{ buffer: Buffer; ext: string } | null> {
    const urls = (Array.isArray(urlOrUrls) ? urlOrUrls : [urlOrUrls]).filter(
      (u) => typeof u === "string" && /^https?:\/\//i.test(u.trim())
    );
    if (urls.length === 0) return null;

    const retryDelays = [0, 700, 2000];
    for (const url of urls) {
      for (let attempt = 0; attempt < retryDelays.length; attempt++) {
        if (retryDelays[attempt] > 0) {
          await sleep(retryDelays[attempt]);
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 20_000);
        try {
          const res = await fetch(url, {
            signal: controller.signal,
            headers: { "User-Agent": "Mozilla/5.0" },
          });
          if (!res.ok) {
            if (res.status >= 500 || res.status === 429 || res.status === 408) {
              continue;
            }
            // Permanent error on this URL (e.g. 403/404 on href) -> break inner loop to try fallback URL (hd/normal/thumb)!
            break;
          }

          const contentType = res.headers.get("content-type") || "";
          const arr = await res.arrayBuffer();
          if (arr.byteLength === 0 || arr.byteLength > 20 * 1024 * 1024) {
            break;
          }
          const buf = Buffer.from(arr);
          // Validate via magic bytes so HD/original-file images served as application/octet-stream ALWAYS work!
          const fmt = detectImageFormatFromBytes(buf, contentType);
          if (!fmt.valid) {
            break;
          }

          return { buffer: buf, ext: fmt.ext };
        } catch {
          // Transient network / timeout error -> retry cleanly
        } finally {
          clearTimeout(timer);
        }
      }
    }
    return null;
  }

  private isDebtReportGroup(group: { id: string; zaloGroupId: string; name: string }): boolean {
    const configuredId = this.config.getDebtReportGroupId();
    if (configuredId) {
      return group.id === configuredId || group.zaloGroupId === configuredId;
    }
    return normalizeVietnameseSimple(group.name) === "bao cao no";
  }

  private async deliverOutboxItem(item: {
    id: string;
    zaloGroupId: string;
    text: string;
    attachmentPath?: string | null;
    priority: boolean;
  }): Promise<boolean> {
    if (this.inFlightOutboxIds.has(item.id)) return false;
    this.inFlightOutboxIds.add(item.id);
    try {
      const previous = this.groupReplyQueue.get(item.zaloGroupId) ?? Promise.resolve();
      let delivered = false;

      const next = previous
        .catch(() => undefined)
        .then(async () => {
          const retryDelays = [0, 500, 1400];
          for (let i = 0; i < retryDelays.length; i++) {
            if (retryDelays[i] > 0) {
              await sleep(retryDelays[i]);
            }
            if (!this.api) {
              this.ledger.markOutboxAttemptFailed(item.id, "Zalo chưa kết nối — chờ gửi lại tự động");
              return;
            }

            const hasAttachment = Boolean(
              item.attachmentPath && fs.existsSync(item.attachmentPath)
            );

            // Priority replies (financial KC/bill settlements) use fast 250ms spacing for text and gentle 550ms
            // spacing when uploading back-to-back VietQR PNGs in a 5-7 photo burst so Zalo never flood-throttles!
            const { minMs, maxMs } = this.config.getBotDelayRange();
            const targetGap = item.priority
              ? hasAttachment
                ? Math.max(550, Math.min(800, minMs))
                : Math.min(250, minMs)
              : minMs + Math.floor(Math.random() * Math.max(1, maxMs - minMs + 1));
            const lastSentAt = this.lastSentAtByGroup.get(item.zaloGroupId) ?? 0;
            const waitMs = Math.max(0, targetGap - (Date.now() - lastSentAt));
            if (waitMs > 0) {
              await sleep(waitMs);
            }

            const fingerprint = `${item.zaloGroupId}::${item.text.trim()}`;
            this.sentTextHashes.set(fingerprint, Date.now() + 60_000);

            try {
              // 1. Send the text settlement/confirmation message first so the QR image appears directly BELOW it!
              const textRes = await this.api.sendMessage(
                item.text,
                item.zaloGroupId,
                ThreadType.Group
              );
              this.lastSentAtByGroup.set(item.zaloGroupId, Date.now());
              if (textRes?.message?.msgId) {
                this.sentMsgIds.set(String(textRes.message.msgId), Date.now() + 120_000);
              }

              // 2. If there is a VietQR PNG attachment, send it immediately right underneath!
              if (hasAttachment && item.attachmentPath) {
                const imgBuf = await fs.promises.readFile(item.attachmentPath);
                const meta = await sharp(imgBuf).metadata();
                const base = path.basename(item.attachmentPath).replace(/[^a-zA-Z0-9._-]/g, "");
                const safeName = (
                  base.includes(".") ? base : `${base || "vietqr"}.png`
                ) as `${string}.${string}`;

                const inFlightCount = this.pendingBotImageUploads.get(item.zaloGroupId) ?? 0;
                this.pendingBotImageUploads.set(item.zaloGroupId, inFlightCount + 1);
                try {
                  const qrRes = await this.api.sendMessage(
                    {
                      msg: "",
                      attachments: [
                        {
                          data: imgBuf,
                          filename: safeName,
                          metadata: {
                            totalSize: imgBuf.length,
                            width: meta.width ?? 600,
                            height: meta.height ?? 720,
                          },
                        },
                      ],
                    },
                    item.zaloGroupId,
                    ThreadType.Group
                  );
                  this.lastSentAtByGroup.set(item.zaloGroupId, Date.now());
                  if (qrRes?.message?.msgId) {
                    this.sentMsgIds.set(String(qrRes.message.msgId), Date.now() + 120_000);
                  }
                  if (Array.isArray(qrRes?.attachment)) {
                    for (const att of qrRes.attachment) {
                      if (att?.msgId) {
                        this.sentMsgIds.set(String(att.msgId), Date.now() + 120_000);
                      }
                    }
                  }
                } catch (qrErr) {
                  const qrErrMsg = qrErr instanceof Error ? qrErr.message : String(qrErr);
                  this.ledger.addLog(
                    "warn",
                    "zalo.qr_attachment_error",
                    `Đã gửi tin chữ nhưng không gửi được ảnh VietQR kèm theo: ${qrErrMsg}`
                  );
                } finally {
                  const cur = (this.pendingBotImageUploads.get(item.zaloGroupId) ?? 1) - 1;
                  if (cur <= 0) this.pendingBotImageUploads.delete(item.zaloGroupId);
                  else this.pendingBotImageUploads.set(item.zaloGroupId, cur);
                }
              }

              this.ledger.markOutboxSent(item.id);
              delivered = true;
              return;
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              const attempts = this.ledger.markOutboxAttemptFailed(item.id, errMsg);
              if (i === retryDelays.length - 1) {
                this.ledger.addLog(
                  "warn",
                  "zalo.send_retry_queued",
                  `Gửi tin Zalo tạm lỗi (lần ${attempts}): ${errMsg} — đã lưu hàng đợi tự gửi lại!`
                );
              }
            }
          }
        });

      const nextWithCleanup = next.finally(() => {
        if (this.groupReplyQueue.get(item.zaloGroupId) === nextWithCleanup) {
          this.groupReplyQueue.delete(item.zaloGroupId);
        }
      });
      this.groupReplyQueue.set(item.zaloGroupId, nextWithCleanup);
      await nextWithCleanup;
      return delivered;
    } finally {
      this.inFlightOutboxIds.delete(item.id);
    }
  }

  public async flushPendingOutbox(): Promise<number> {
    if (!this.api) return 0;
    const pending = this.ledger.listPendingOutboxMessages(50);
    let sentCount = 0;
    for (const item of pending) {
      if (this.inFlightOutboxIds.has(item.id)) continue;
      const ok = await this.deliverOutboxItem(item);
      if (ok) sentCount++;
    }
    return sentCount;
  }

  public async enqueueGroupReply(
    zaloGroupId: string,
    text: string,
    options?: { priority?: boolean; attachmentPath?: string | null }
  ): Promise<void> {
    const priority = Boolean(options?.priority);
    const attachmentPath = options?.attachmentPath ?? null;
    const outboxId = this.ledger.enqueueOutboxMessage({
      zaloGroupId,
      text,
      priority,
      attachmentPath,
    });
    await this.deliverOutboxItem({
      id: outboxId,
      zaloGroupId,
      text,
      attachmentPath,
      priority,
    });
  }
}
