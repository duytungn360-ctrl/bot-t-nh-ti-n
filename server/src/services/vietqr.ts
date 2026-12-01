import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import jsQRImport from "jsqr";
import QRCode from "qrcode";
import sharp from "sharp";

type JsQrFn = (
  data: Uint8ClampedArray,
  width: number,
  height: number,
  providedOptions?: {
    inversionAttempts?: "dontInvert" | "onlyInvert" | "attemptBoth" | "invertFirst";
  }
) => { data: string } | null;

const jsQR: JsQrFn | null =
  typeof jsQRImport === "function"
    ? (jsQRImport as unknown as JsQrFn)
    : typeof (jsQRImport as unknown as { default?: unknown })?.default === "function"
      ? (jsQRImport as unknown as { default: JsQrFn }).default
      : null;

export interface VietBankInfo {
  /** Short canonical code accepted by img.vietqr.io (e.g. "MB", "VCB", "TCB") */
  code: string;
  /** Official 6-digit NAPAS BIN (e.g. "970422") */
  bin: string;
  /** Human-readable display name */
  displayName: string;
  /** Normalized lowercase aliases (without Vietnamese diacritics) */
  aliases: string[];
}

export const VIET_BANKS: VietBankInfo[] = [
  {
    code: "MB",
    bin: "970422",
    displayName: "MB Bank",
    aliases: ["mbbank", "mb bank", "mb", "mbb", "ngan hang quan doi", "quan doi"],
  },
  {
    code: "VCB",
    bin: "970436",
    displayName: "Vietcombank",
    aliases: ["vietcombank", "vietcom bank", "vietcom", "vcb", "ngoai thuong"],
  },
  {
    code: "TCB",
    bin: "970407",
    displayName: "Techcombank",
    aliases: ["techcombank", "techcom bank", "techcom", "tcb", "tech bank", "tech", "ky thuong"],
  },
  {
    code: "BIDV",
    bin: "970418",
    displayName: "BIDV",
    aliases: ["bidv", "dau tu va phat trien"],
  },
  {
    code: "ICB",
    bin: "970415",
    displayName: "VietinBank",
    aliases: ["vietinbank", "vietin bank", "vietin", "viettinbank", "viettin bank", "viettin", "vtb", "icb", "ctg", "cong thuong"],
  },
  {
    code: "VBA",
    bin: "970405",
    displayName: "Agribank",
    aliases: ["agribank", "agri bank", "agri", "vba", "nong nghiep"],
  },
  {
    code: "ACB",
    bin: "970416",
    displayName: "ACB",
    aliases: ["acb", "acb bank", "a chau"],
  },
  {
    code: "VPB",
    bin: "970432",
    displayName: "VPBank",
    aliases: ["vpbank", "vp bank", "vpb", "vp", "viet nam thinh vuong"],
  },
  {
    code: "TPB",
    bin: "970423",
    displayName: "TPBank",
    aliases: ["tpbank", "tp bank", "tpb", "tp", "tien phong"],
  },
  {
    code: "STB",
    bin: "970403",
    displayName: "Sacombank",
    aliases: ["sacombank", "sacom bank", "sacom", "stb"],
  },
  {
    code: "HDB",
    bin: "970437",
    displayName: "HDBank",
    aliases: ["hdbank", "hd bank", "hdb"],
  },
  {
    code: "VIB",
    bin: "970441",
    displayName: "VIB",
    aliases: ["vib", "vib bank"],
  },
  {
    code: "SHB",
    bin: "970443",
    displayName: "SHB",
    aliases: ["shb", "shb bank", "sai gon ha noi"],
  },
  {
    code: "MSB",
    bin: "970426",
    displayName: "MSB",
    aliases: ["msb", "msb bank", "maritime bank", "maritime", "hang hai"],
  },
  {
    code: "OCB",
    bin: "970448",
    displayName: "OCB",
    aliases: ["ocb", "ocb bank", "phuong dong"],
  },
  {
    code: "EIB",
    bin: "970431",
    displayName: "Eximbank",
    aliases: ["eximbank", "exim bank", "exim", "eib"],
  },
  {
    code: "LPB",
    bin: "970449",
    displayName: "LPBank",
    aliases: ["lpbank", "lp bank", "lpb", "lp", "lienvietpostbank", "lienviet", "lien viet", "loc phat"],
  },
  {
    code: "SEAB",
    bin: "970440",
    displayName: "SeABank",
    aliases: ["seabank", "sea bank", "seab", "dong nam a"],
  },
  {
    code: "NAB",
    bin: "970428",
    displayName: "Nam A Bank",
    aliases: ["namabank", "nam a bank", "nam a", "nab"],
  },
  {
    code: "BAB",
    bin: "970409",
    displayName: "Bac A Bank",
    aliases: ["bacabank", "bac a bank", "bac a", "bab"],
  },
  {
    code: "NCB",
    bin: "970419",
    displayName: "NCB",
    aliases: ["ncb", "ncb bank", "quoc dan"],
  },
  {
    code: "SCB",
    bin: "970429",
    displayName: "SCB",
    aliases: ["scb", "scb bank"],
  },
  {
    code: "PVCB",
    bin: "970412",
    displayName: "PVcomBank",
    aliases: ["pvcombank", "pvcom bank", "pvcom", "pvcb"],
  },
  {
    code: "ABB",
    bin: "970425",
    displayName: "ABBank",
    aliases: ["abbank", "ab bank", "abb", "an binh"],
  },
  {
    code: "KLB",
    bin: "970452",
    displayName: "KienlongBank",
    aliases: ["kienlongbank", "kienlong bank", "kienlong", "kien long", "klb"],
  },
  {
    code: "VAB",
    bin: "970427",
    displayName: "VietABank",
    aliases: ["vietabank", "viet a bank", "viet a", "vab"],
  },
  {
    code: "BVB",
    bin: "970438",
    displayName: "BaoVietBank",
    aliases: ["baovietbank", "baoviet bank", "bao viet bank", "baoviet", "bao viet", "bvb"],
  },
  {
    code: "VCCB",
    bin: "970454",
    displayName: "BVBank (Bản Việt)",
    aliases: ["bvbank", "bv bank", "ban viet", "vietcapital", "viet capital", "vccb"],
  },
  {
    code: "SGB",
    bin: "970400",
    displayName: "SaigonBank",
    aliases: ["saigonbank", "saigon bank", "sai gon bank", "sgb"],
  },
  {
    code: "PGB",
    bin: "970430",
    displayName: "PGBank",
    aliases: ["pgbank", "pg bank", "pgb"],
  },
  {
    code: "VIETBANK",
    bin: "970433",
    displayName: "VietBank",
    aliases: ["vietbank", "viet bank"],
  },
  {
    code: "CAKE",
    bin: "546034",
    displayName: "CAKE by VPBank",
    aliases: ["cake bank", "cake by vpbank", "cake"],
  },
  {
    code: "UBANK",
    bin: "546035",
    displayName: "Ubank by VPBank",
    aliases: ["ubank", "u bank"],
  },
  {
    code: "TIMO",
    bin: "963388",
    displayName: "Timo",
    aliases: ["timo bank", "timo"],
  },
  {
    code: "SHBVN",
    bin: "970424",
    displayName: "Shinhan Bank",
    aliases: ["shinhan bank", "shinhanbank", "shinhan", "shbvn"],
  },
  {
    code: "WVN",
    bin: "970457",
    displayName: "Woori Bank",
    aliases: ["woori bank", "wooribank", "woori", "wvn"],
  },
  {
    code: "HSBC",
    bin: "458761",
    displayName: "HSBC",
    aliases: ["hsbc"],
  },
  {
    code: "UOB",
    bin: "970458",
    displayName: "UOB",
    aliases: ["uob"],
  },
  {
    code: "CIMB",
    bin: "422589",
    displayName: "CIMB",
    aliases: ["cimb"],
  },
  {
    code: "PBVN",
    bin: "970439",
    displayName: "Public Bank",
    aliases: ["public bank", "publicbank", "pbvn"],
  },
  {
    code: "VRB",
    bin: "970421",
    displayName: "VRB",
    aliases: ["vrb", "viet nga"],
  },
  {
    code: "COOPBANK",
    bin: "970446",
    displayName: "Co-opBank",
    aliases: ["coopbank", "co-opbank", "coop bank", "co op bank"],
  },
  {
    code: "VIKKI",
    bin: "970406",
    displayName: "Vikki (Đông Á)",
    aliases: ["vikki", "vikki bank", "dongabank", "dong a bank", "dong a", "donga", "dab"],
  },
  {
    code: "OCEANBANK",
    bin: "970414",
    displayName: "MBV (OceanBank)",
    aliases: ["oceanbank", "ocean bank", "mbv", "dai duong"],
  },
  {
    code: "GPB",
    bin: "970408",
    displayName: "GPBank",
    aliases: ["gpbank", "gp bank", "gpb"],
  },
  {
    code: "CBB",
    bin: "970444",
    displayName: "VCBNeo (CBBank)",
    aliases: ["cbbank", "cb bank", "cbb", "vcbneo"],
  },
  {
    code: "KBANK",
    bin: "668888",
    displayName: "KBank",
    aliases: ["kbank", "k bank", "kasikorn"],
  },
  {
    code: "VTLMONEY",
    bin: "971005",
    displayName: "Viettel Money",
    aliases: ["viettel money", "viettelmoney", "viettelpay", "viettel pay"],
  },
  {
    code: "VNPTMONEY",
    bin: "971011",
    displayName: "VNPT Money",
    aliases: ["vnpt money", "vnptmoney"],
  },
];

function stripVietnamese(input: string): string {
  return input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/Đ/g, "D")
    .replace(/đ/g, "d");
}

function normalizeSearch(input: string): string {
  return stripVietnamese(input)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

interface AliasEntry {
  bank: VietBankInfo;
  alias: string;
  regex: RegExp;
}

const SORTED_BANK_ALIASES: AliasEntry[] = VIET_BANKS.flatMap((bank) =>
  bank.aliases.map((alias) => {
    const clean = normalizeSearch(alias);
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
    return {
      bank,
      alias: clean,
      regex: new RegExp(`(^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, "i"),
    };
  })
).sort((a, b) => b.alias.length - a.alias.length);

export function resolveVietBank(input: string | null | undefined): VietBankInfo | null {
  if (!input) return null;
  const raw = input.trim();
  if (!raw) return null;

  const upper = raw.toUpperCase();
  const byCodeOrBin = VIET_BANKS.find((b) => b.code === upper || b.bin === raw);
  if (byCodeOrBin) return byCodeOrBin;

  const norm = normalizeSearch(raw);
  if (!norm) return null;

  for (const entry of SORTED_BANK_ALIASES) {
    if (entry.alias === norm) return entry.bank;
  }
  for (const entry of SORTED_BANK_ALIASES) {
    if (entry.regex.test(norm)) return entry.bank;
  }
  return null;
}

export interface ParsedCustomerBankAccount {
  bankCode: string;
  bankBin: string;
  bankName: string;
  accountNumber: string;
  accountName: string | null;
  /** Optional EMVCo Tag 54 embedded VND amount when decoded from a dynamic VietQR image */
  embeddedAmountVnd?: number | null;
}

const NON_NAME_TOKENS = new Set([
  "stk",
  "so",
  "tk",
  "tai",
  "khoan",
  "nh",
  "ngan",
  "hang",
  "bank",
  "ctk",
  "chu",
  "ten",
  "nhan",
  "tien",
  "gui",
  "em",
  "anh",
  "chi",
  "ad",
  "adm",
  "admin",
  "nhe",
  "nha",
  "ak",
  "ok",
  "chuyen",
  "vao",
  "day",
  "nay",
  "cua",
  "khach",
  "rut",
  "dau",
  "moi",
  "doi",
  "lai",
  "cap",
  "nhat",
  "giup",
  "cho",
  "voi",
  "luu",
]);

function extractOptionalAccountName(remainderRaw: string): string | null {
  const cleaned = remainderRaw
    .replace(/[\r\n]+/g, " | ")
    .replace(/[.,:;()[\]{}\-–—/_+]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;

  // Split by line/pipe segments and prefer a clean person-name segment (2–6 alpha words)
  const segments = cleaned
    .split("|")
    .map((s) => s.trim())
    .filter(Boolean);

  const NAME_OVERLAP_TOKENS = new Set(["anh", "chi", "tien", "nhan", "tai", "luu"]);

  for (const seg of segments) {
    const words = seg.split(/\s+/).filter(Boolean);
    const hasNonFillerWord = words.some((w) => {
      if (w.toLowerCase() === "ạ") return false;
      const n = normalizeSearch(w);
      return Boolean(n && !NON_NAME_TOKENS.has(n) && /^[a-zA-ZÀ-ỹĐđ]+$/.test(w));
    });
    if (!hasNonFillerWord) continue;

    const filtered = words.filter((w, idx) => {
      if (w.toLowerCase() === "ạ") return false;
      const n = normalizeSearch(w);
      if (!n) return false;
      // Preserve common Vietnamese given/middle names ("Anh", "Chi", "Tien", "Nhan", "Tai", "Luu")
      // when capitalized inside a real multi-word person name (e.g. "Mai Tien Thinh", "HA KIM NHAN", "NGUYEN MINH ANH"),
      // while still stripping lowercase chat words ("nhan tien", "gui anh") and header-only phrases ("STK NHAN TIEN")!
      if (NAME_OVERLAP_TOKENS.has(n) && idx > 0 && /^[A-ZÀ-ỸĐ]/.test(w)) {
        return true;
      }
      return !NON_NAME_TOKENS.has(n);
    });
    if (filtered.length < 2 || filtered.length > 6) continue;
    // Must contain only letters (Vietnamese or ASCII), no digits or symbols
    const allLetters = filtered.every((w) => /^[a-zA-ZÀ-ỹĐđ]+$/.test(w));
    if (!allLetters) continue;
    const candidate = stripVietnamese(filtered.join(" ")).toUpperCase().trim();
    if (candidate.length >= 4 && candidate.length <= 45) {
      return candidate;
    }
  }

  return null;
}

/**
 * Parses a chat message in a "🫘" bean group containing a customer's bank account, e.g.:
 * - "0917737282 MB bank"
 * - "MB 0917737282"
 * - "0917 737 282 mbbank Nguyen Van A"
 * - "STK: 19036868686868\nTechcombank\nTRAN THI B"
 *
 * Strictly requires BOTH a recognized Vietnamese bank name/code AND a 6–19 digit account number,
 * and rejects commands, URLs, rate tables, and currency amounts ("5000000 đ", "ck 5tr").
 */
export function parseCustomerBankAccountMessage(
  rawText: string
): ParsedCustomerBankAccount | null {
  const text = rawText.trim();
  if (!text || text.length > 260) return null;
  if (text.startsWith("@") || text.startsWith("/")) return null;
  if (/https?:\/\//i.test(text)) return null;

  const normFull = normalizeSearch(text);
  if (!normFull) return null;

  // Reject ledger/bot commands & bean rate tables
  if (
    /^(?:add\s*kc|tru\s*kc|rate\s*kc|rate\s*dau|cong\s*tien|tru\s*tien|chot\s*ngay|bao\s*cao|tong\s*ket|lich\s*su|duyet|xoa|undo|bat\s*bot|tat\s*bot|ok\s*add)\b/.test(
      normFull
    )
  ) {
    return null;
  }
  if (/(?:duoi\s+\d+\s*do|tren\s+\d+\s*do|\d+\s*->\s*\d+|bang\s+rut\s+dau)/i.test(normFull)) {
    return null;
  }
  // Reject "ck 5000000 mb" style manual transfer commands (unless explicitly tagged "stk")
  if (/^(?:ck|\+|-)\s*\d/.test(text.toLowerCase()) && !/\bstk\b/i.test(normFull)) {
    return null;
  }

  // 1. Find recognized Vietnamese bank alias (longest match first)
  let matchedEntry: AliasEntry | null = null;
  for (const entry of SORTED_BANK_ALIASES) {
    if (entry.regex.test(normFull)) {
      matchedEntry = entry;
      break;
    }
  }
  if (!matchedEntry) return null;

  // 2. Find account number (6–19 digits; allows spaces, dashes, or phone-style dots like "0917.737.282")
  // Reject currency-suffixed numbers (e.g. "5000000 đ", "5000000 vnd", "500000k", "500000kc", "$100")
  const numberRegex = /(?<![a-zA-Z0-9$])\d(?:[\d\s.-]{4,22}\d)(?![a-zA-Z0-9])/g;
  const candidates: Array<{ digits: string; raw: string; index: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = numberRegex.exec(text)) !== null) {
    const rawSeg = match[0];
    const after = text.slice(match.index + rawSeg.length, match.index + rawSeg.length + 8);
    const before = text.slice(Math.max(0, match.index - 3), match.index);
    if (/^\s*(?:đ|d\b|vnd|vnđ|k\b|tr\b|trieu|triệu|do\b|đô|usd|kc\b|dau\b|đậu)/i.test(after)) {
      continue;
    }
    if (/\$\s*$/.test(before)) continue;
    // Reject dates like 29-11-2026, 2026-11-29, 29.11.2026, 2026.11.29
    if (/^\d{1,4}[.-]\d{1,2}[.-]\d{2,4}$/.test(rawSeg.trim())) continue;

    // If dot-separated (e.g. "0917.737.282" vs money "500.000" or "1.500.000"):
    // reject standard thousands-grouped VND amounts (like "500.000", "2.500.000") unless leading "0" or >= 9 digits!
    const hasDot = rawSeg.includes(".");
    const digits = rawSeg.replace(/[\s.-]+/g, "");
    if (hasDot && /^\d{1,3}(?:\.\d{3})+$/.test(rawSeg.trim()) && !digits.startsWith("0") && digits.length <= 8) {
      continue;
    }
    if (digits.length >= 6 && digits.length <= 19) {
      candidates.push({ digits, raw: rawSeg, index: match.index });
    }
  }

  if (candidates.length === 0) return null;
  // Prefer the longest valid account number (typically 9–16 digits)
  candidates.sort((a, b) => b.digits.length - a.digits.length);
  const chosen = candidates[0];

  // 3. Remove account number + matched bank phrase to check for optional account holder name
  let remainder = text.slice(0, chosen.index) + " | " + text.slice(chosen.index + chosen.raw.length);
  const bankPhrasePattern = new RegExp(
    `(?:^|[^a-zA-Z0-9À-ỹĐđ])(${matchedEntry.alias.replace(/\s+/g, "\\s+")})(?=$|[^a-zA-Z0-9À-ỹĐđ])`,
    "gi"
  );
  // Strip bank alias on diacritic-stripped copy aligned by whitespace tokens
  const strippedRemainder = stripVietnamese(remainder).replace(bankPhrasePattern, " | ");
  const accountName = extractOptionalAccountName(strippedRemainder);

  return {
    bankCode: matchedEntry.bank.code,
    bankBin: matchedEntry.bank.bin,
    bankName: matchedEntry.bank.displayName,
    accountNumber: chosen.digits,
    accountName,
  };
}

/**
 * Extracts customer bank STK from a Zalo pinned message or group note.
 * Handles both short standard pinned STKs ("0917737282 MB bank") and longer multi-line
 * pinned notes (slides over 1–3 line windows while keeping all anti-false-positive guards!).
 */
export function parseCustomerBankAccountFromPinnedText(
  rawText: string
): ParsedCustomerBankAccount | null {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return null;

  const direct = parseCustomerBankAccountMessage(trimmed);
  if (direct) return direct;

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length <= 1) return null;

  // Prefer tight 2-line windows anchored at lines containing the account digits (avoids grabbing
  // unrelated header lines like "STK nhận tiền cố định:" right above the account number!)
  const trySlice = (start: number, len: number): ParsedCustomerBankAccount | null => {
    if (start < 0 || start + len > lines.length) return null;
    const slice = lines.slice(start, start + len).join("\n");
    if (slice.length > 260) return null;
    return parseCustomerBankAccountMessage(slice);
  };

  let fallbackHit: ParsedCustomerBankAccount | null = null;
  for (let i = 0; i < lines.length; i++) {
    if (!/\d(?:[\d\s-]{4,22}\d)/.test(lines[i])) continue;
    // Try [digitsLine, nextLine] -> [digitsLine, nextLine, nextNextLine] -> [prevLine, digitsLine, nextLine] -> [digitsLine]
    const candidates = [
      trySlice(i, 2),
      trySlice(i, 3),
      trySlice(i - 1, 3),
      trySlice(i - 1, 2),
      trySlice(i, 1),
    ];
    for (const hit of candidates) {
      if (!hit) continue;
      if (hit.accountName) return hit;
      if (!fallbackHit) fallbackHit = hit;
    }
  }
  return fallbackHit;
}

/**
 * Extracts candidate plain-text strings from a Zalo `getListBoard` item
 * (BoardType.PinnedMessage = 2 or BoardType.Note = 1; skips Polls = 3).
 */
export function extractBoardItemCandidateTexts(item: unknown): string[] {
  if (!item || typeof item !== "object") return [];
  const rec = item as { boardType?: number; data?: Record<string, unknown> } & Record<string, unknown>;
  // Skip Poll (3)
  if (rec.boardType === 3) return [];
  // Support both getListBoard items ({ boardType, data }) and realtime GroupEvent topic objects directly
  const data =
    rec.data && typeof rec.data === "object"
      ? (rec.data as Record<string, unknown>)
      : rec;
  if (!data || typeof data !== "object") return [];

  let paramsObj: Record<string, unknown> | null = null;
  if (typeof data.params === "string") {
    try {
      const parsed = JSON.parse(data.params);
      if (parsed && typeof parsed === "object") paramsObj = parsed as Record<string, unknown>;
    } catch {
      paramsObj = { title: data.params };
    }
  } else if (data.params && typeof data.params === "object") {
    paramsObj = data.params as Record<string, unknown>;
  }

  const out: string[] = [];
  const pushStr = (val: unknown) => {
    if (typeof val === "string" && val.trim()) {
      out.push(val.trim());
    }
  };

  if (paramsObj) {
    pushStr(paramsObj.title);
    pushStr(paramsObj.content);
    pushStr(paramsObj.msg);
    pushStr(paramsObj.description);
    pushStr(paramsObj.text);
    if (typeof paramsObj.extra === "string") {
      try {
        const extraParsed = JSON.parse(paramsObj.extra);
        if (extraParsed && typeof extraParsed === "object") {
          const ep = extraParsed as Record<string, unknown>;
          pushStr(ep.title);
          pushStr(ep.content);
          pushStr(ep.msg);
          pushStr(ep.description);
        } else {
          pushStr(paramsObj.extra);
        }
      } catch {
        pushStr(paramsObj.extra);
      }
    }
  }

  pushStr(data.title);
  pushStr(data.content);
  pushStr(data.msg);

  return Array.from(new Set(out));
}

/**
 * Extracts image URLs from a Zalo `getListBoard` item (e.g. a pinned VietQR photo, msg_type=32),
 * ordering highest-resolution URLs (hd/oriUrl/href/normalUrl) before `thumb`.
 */
export function extractBoardItemImageUrls(item: unknown): string[] {
  if (!item || typeof item !== "object") return [];
  const rec = item as { boardType?: number; data?: Record<string, unknown> } & Record<string, unknown>;
  if (rec.boardType === 3) return [];
  // Support both getListBoard items ({ boardType, data }) and realtime GroupEvent topic objects directly
  const data =
    rec.data && typeof rec.data === "object"
      ? (rec.data as Record<string, unknown>)
      : rec;
  if (!data || typeof data !== "object") return [];

  let paramsObj: Record<string, unknown> | null = null;
  if (typeof data.params === "string") {
    try {
      const parsed = JSON.parse(data.params);
      if (parsed && typeof parsed === "object") paramsObj = parsed as Record<string, unknown>;
    } catch {
      paramsObj = null;
    }
  } else if (data.params && typeof data.params === "object") {
    paramsObj = data.params as Record<string, unknown>;
  }

  const urls: string[] = [];
  const pushUrl = (val: unknown) => {
    if (typeof val === "string") {
      const u = val.trim();
      if (/^https?:\/\//i.test(u)) {
        urls.push(u);
      }
    }
  };

  const inspectObj = (obj: Record<string, unknown>) => {
    // Prefer full-res image URLs first, then thumb fallback
    for (const key of [
      "hd",
      "oriUrl",
      "ori_url",
      "href",
      "normalUrl",
      "normal_url",
      "photoUrl",
      "photo_url",
      "imgUrl",
      "img_url",
      "picUrl",
      "pic_url",
      "url",
      "thumb",
      "thumbUrl",
      "thumb_url",
    ]) {
      pushUrl(obj[key]);
    }
    if (typeof obj.extra === "string" && obj.extra.trim().startsWith("{")) {
      try {
        const extraParsed = JSON.parse(obj.extra);
        if (extraParsed && typeof extraParsed === "object") {
          inspectObj(extraParsed as Record<string, unknown>);
        }
      } catch {
        // ignore non-JSON extra
      }
    } else if (obj.extra && typeof obj.extra === "object") {
      inspectObj(obj.extra as Record<string, unknown>);
    }
  };

  if (paramsObj) inspectObj(paramsObj);
  inspectObj(data);

  return Array.from(new Set(urls));
}

// ==================== EMVCo / NAPAS 247 VIETQR DECODER ====================

function parseEmvTlv(raw: string): Map<string, string> {
  const tags = new Map<string, string>();
  let pos = 0;
  while (pos + 4 <= raw.length) {
    const tag = raw.slice(pos, pos + 2);
    const lenStr = raw.slice(pos + 2, pos + 4);
    if (!/^\d{2}$/.test(lenStr)) break;
    const len = Number(lenStr);
    const valStart = pos + 4;
    const valEnd = valStart + len;
    if (valEnd > raw.length) break;
    tags.set(tag, raw.slice(valStart, valEnd));
    pos = valEnd;
  }
  return tags;
}

/**
 * Decodes an official EMVCo / NAPAS 247 VietQR string (Tag 38 -> GUID A000000727 -> Bank BIN + STK).
 * 100% mathematically exact (zero OCR digit typos!).
 */
export function parseVietQrPayload(payload: string): ParsedCustomerBankAccount | null {
  const raw = String(payload || "").trim();
  if (raw.length < 30 || !raw.startsWith("0002")) return null;

  const root = parseEmvTlv(raw);
  const consumerInfoRaw = root.get("38");
  if (!consumerInfoRaw) return null;

  const consumerInfo = parseEmvTlv(consumerInfoRaw);
  const guid = (consumerInfo.get("00") || "").toUpperCase();
  if (guid !== "A000000727") return null;

  const beneficiaryRaw = consumerInfo.get("01");
  if (!beneficiaryRaw) return null;

  const beneficiary = parseEmvTlv(beneficiaryRaw);
  const bankBin = (beneficiary.get("00") || "").replace(/\D/g, "");
  const accountNumber = (beneficiary.get("01") || "").replace(/\s+/g, "").trim();
  if (!/^\d{6}$/.test(bankBin) || accountNumber.length < 4 || accountNumber.length > 24) {
    return null;
  }

  const bank = resolveVietBank(bankBin);
  const rawName = (root.get("59") || "").trim();
  const cleanName =
    rawName &&
    rawName.length >= 3 &&
    !/^(?:qribftta|vietqr|napas|na|n\/a|unknown)$/i.test(rawName)
      ? stripVietnamese(rawName).toUpperCase().trim()
      : null;

  const rawAmountStr = (root.get("54") || "").trim();
  const parsedAmount =
    rawAmountStr && /^\d+(?:\.\d+)?$/.test(rawAmountStr)
      ? Math.round(Number(rawAmountStr))
      : 0;
  const embeddedAmountVnd =
    Number.isFinite(parsedAmount) && parsedAmount > 0 ? parsedAmount : null;

  return {
    bankCode: bank?.code ?? bankBin,
    bankBin: bank?.bin ?? bankBin,
    bankName: bank?.displayName ?? `Bank ${bankBin}`,
    accountNumber,
    accountName: cleanName,
    ...(embeddedAmountVnd !== null ? { embeddedAmountVnd } : {}),
  };
}

/**
 * Decodes a VietQR bank image locally using `sharp` + `jsQR` (100% offline, ~15-40ms, zero API cost).
 * Runs a standard pass plus a contrast-enhanced upscaled pass so even small Zalo `thumb` previews decode reliably!
 */
export async function decodeVietQrFromImageBuffer(
  imageBuffer: Buffer
): Promise<ParsedCustomerBankAccount | null> {
  if (!imageBuffer || imageBuffer.length < 100 || typeof jsQR !== "function") {
    return null;
  }

  const tryDecode = async (
    pipeline: sharp.Sharp
  ): Promise<ParsedCustomerBankAccount | null> => {
    try {
      const { data, info } = await pipeline
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      if (!info.width || !info.height) return null;
      const qr = jsQR(new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength), info.width, info.height, {
        inversionAttempts: "attemptBoth",
      });
      if (!qr?.data) return null;
      return parseVietQrPayload(qr.data);
    } catch {
      return null;
    }
  };

  // Pass 1: clean RGBA flattened onto white background (handles transparent PNG VietQRs!)
  const pass1 = await tryDecode(
    sharp(imageBuffer)
      .rotate()
      .flatten({ background: "#ffffff" })
      .resize({ width: 1100, height: 1100, fit: "inside", withoutEnlargement: true })
  );
  if (pass1) return pass1;

  // Pass 2: upscaled + contrast-normalized + sharpened (rescues small Zalo `thumb` previews!)
  const pass2 = await tryDecode(
    sharp(imageBuffer)
      .rotate()
      .flatten({ background: "#ffffff" })
      .resize({ width: 960, height: 960, fit: "inside" })
      .greyscale()
      .normalize()
      .sharpen()
  );
  return pass2;
}

// ==================== EMVCo / NAPAS 247 VIETQR PAYLOAD (OFFLINE FALLBACK) ====================

function tlv(id: string, value: string): string {
  const len = String(value.length).padStart(2, "0");
  return `${id}${len}${value}`;
}

function crc16CcittFalse(input: string): string {
  let crc = 0xffff;
  for (let i = 0; i < input.length; i++) {
    crc ^= input.charCodeAt(i) << 8;
    for (let bit = 0; bit < 8; bit++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

/**
 * Generates an official EMVCo / NAPAS 247 VietQR payload string.
 * When `addInfo` is empty/omitted, Tag 62 is omitted so banking apps keep their default transfer memo!
 */
export function buildVietQrPayload(params: {
  bankBin: string;
  accountNumber: string;
  amountVnd?: number | null;
  addInfo?: string | null;
}): string {
  const cleanBin = params.bankBin.replace(/\D/g, "");
  const cleanAcc = params.accountNumber.replace(/\s+/g, "");
  const amount =
    typeof params.amountVnd === "number" && Number.isFinite(params.amountVnd) && params.amountVnd > 0
      ? Math.round(params.amountVnd)
      : 0;
  const cleanInfo = params.addInfo
    ? stripVietnamese(params.addInfo)
        .replace(/[^a-zA-Z0-9\s\-_./]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 50)
    : "";

  const beneficiaryOrg = tlv("00", cleanBin) + tlv("01", cleanAcc);
  const consumerInfo =
    tlv("00", "A000000727") + tlv("01", beneficiaryOrg) + tlv("02", "QRIBFTTA");

  let payload = "";
  payload += tlv("00", "01"); // Payload Format Indicator
  payload += tlv("01", amount > 0 ? "12" : "11"); // 12 = Dynamic (with amount), 11 = Static
  payload += tlv("38", consumerInfo); // NAPAS 247 VietQR
  payload += tlv("53", "704"); // VND
  if (amount > 0) {
    payload += tlv("54", String(amount));
  }
  payload += tlv("58", "VN");
  if (cleanInfo) {
    payload += tlv("62", tlv("08", cleanInfo));
  }
  payload += "6304";
  payload += crc16CcittFalse(payload);
  return payload;
}

export function buildVietQrQuickLinkUrl(params: {
  bankCodeOrBin: string;
  accountNumber: string;
  amountVnd?: number | null;
  addInfo?: string | null;
  accountName?: string | null;
  template?: "compact2" | "compact" | "qr_only" | "print";
}): string {
  const bank = resolveVietBank(params.bankCodeOrBin);
  const bankSlug = bank?.code || params.bankCodeOrBin.trim();
  const cleanAcc = params.accountNumber.replace(/\s+/g, "");
  const template = params.template ?? "compact2";

  const query = new URLSearchParams();
  if (
    typeof params.amountVnd === "number" &&
    Number.isFinite(params.amountVnd) &&
    params.amountVnd > 0
  ) {
    query.set("amount", String(Math.round(params.amountVnd)));
  }
  const cleanInfo = params.addInfo?.trim();
  if (cleanInfo) {
    query.set("addInfo", stripVietnamese(cleanInfo).slice(0, 50));
  }
  const cleanName = params.accountName?.trim();
  if (cleanName) {
    query.set("accountName", stripVietnamese(cleanName).toUpperCase().slice(0, 45));
  }

  const qs = query.toString();
  return `https://img.vietqr.io/image/${encodeURIComponent(bankSlug)}-${encodeURIComponent(cleanAcc)}-${template}.png${qs ? `?${qs}` : ""}`;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function renderOfflineVietQrCardPng(params: {
  bankName: string;
  bankBin: string;
  accountNumber: string;
  accountName?: string | null;
  amountVnd?: number | null;
  addInfo?: string | null;
}): Promise<{ buffer: Buffer; payload: string }> {
  const payload = buildVietQrPayload({
    bankBin: params.bankBin,
    accountNumber: params.accountNumber,
    amountVnd: params.amountVnd,
    addInfo: params.addInfo,
  });

  const qrSize = 440;
  const qrBuffer = await QRCode.toBuffer(payload, {
    type: "png",
    width: qrSize,
    margin: 2,
    errorCorrectionLevel: "M",
    color: { dark: "#0f172a", light: "#ffffff" },
  });

  const width = 560;
  const height = 680;
  const amountLine =
    params.amountVnd && params.amountVnd > 0
      ? `${Math.round(params.amountVnd).toLocaleString("en-US")} VND`
      : "Nhập số tiền trên app ngân hàng";
  const holderLine = params.accountName?.trim()
    ? stripVietnamese(params.accountName.trim()).toUpperCase()
    : "";

  const svgOverlay = Buffer.from(`
    <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <rect width="${width}" height="${height}" rx="20" fill="#ffffff"/>
      <rect x="0" y="0" width="${width}" height="74" rx="20" fill="#0f172a"/>
      <rect x="0" y="54" width="${width}" height="20" fill="#0f172a"/>
      <text x="${width / 2}" y="46" text-anchor="middle" font-family="Arial, sans-serif" font-size="24" font-weight="700" fill="#ffffff">VietQR • ${escapeXml(params.bankName)}</text>
      <text x="${width / 2}" y="556" text-anchor="middle" font-family="Arial, sans-serif" font-size="26" font-weight="700" fill="#0f172a">${escapeXml(params.accountNumber)}</text>
      ${holderLine ? `<text x="${width / 2}" y="592" text-anchor="middle" font-family="Arial, sans-serif" font-size="19" font-weight="600" fill="#334155">${escapeXml(holderLine)}</text>` : ""}
      <text x="${width / 2}" y="${holderLine ? 634 : 604}" text-anchor="middle" font-family="Arial, sans-serif" font-size="28" font-weight="700" fill="#059669">${escapeXml(amountLine)}</text>
      <text x="${width / 2}" y="664" text-anchor="middle" font-family="Arial, sans-serif" font-size="13" fill="#64748b">NAPAS 247 • Quét bằng mọi ứng dụng ngân hàng</text>
    </svg>
  `);

  const cardPng = await sharp(svgOverlay)
    .composite([{ input: qrBuffer, top: 88, left: Math.round((width - qrSize) / 2) }])
    .png()
    .toBuffer();

  return { buffer: cardPng, payload };
}

function looksLikeSvgBuffer(buf: Buffer): boolean {
  const head = buf.subarray(0, 256).toString("utf-8").trimStart();
  return head.startsWith("<svg") || head.startsWith("<?xml");
}

function isValidPngBuffer(buf: Buffer): boolean {
  return (
    buf.length > 512 &&
    buf.length < 6 * 1024 * 1024 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  );
}

const QR_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
let lastQrCleanupMs = 0;

function scheduleOldQrCleanup(qrDir: string): void {
  const now = Date.now();
  if (now - lastQrCleanupMs < 60 * 60 * 1000) return; // At most once per hour
  lastQrCleanupMs = now;
  void (async () => {
    try {
      const entries = await fs.promises.readdir(qrDir);
      for (const name of entries) {
        if (!name.startsWith("vietqr-") || !name.endsWith(".png")) continue;
        const full = path.join(qrDir, name);
        const st = await fs.promises.stat(full).catch(() => null);
        if (st && now - st.mtimeMs > QR_RETENTION_MS) {
          await fs.promises.unlink(full).catch(() => undefined);
        }
      }
    } catch {
      // non-fatal background cleanup
    }
  })();
}

/**
 * Generates a VietQR PNG image saved to `uploadsDir/qr/...`.
 * Primary: img.vietqr.io formatted compact2 card (SVG/PNG rasterized cleanly to white-bg PNG via sharp).
 * Fallback: 100% offline EMVCo NAPAS 247 VietQR PNG card via `qrcode` + `sharp` (never fails!).
 */
export async function generateVietQrPngFile(params: {
  uploadsDir: string;
  bankCodeOrBin: string;
  bankName?: string | null;
  accountNumber: string;
  accountName?: string | null;
  amountVnd?: number | null;
  addInfo?: string | null;
  skipRemote?: boolean;
}): Promise<{
  filePath: string;
  relativeUrl: string;
  source: "vietqr_api" | "offline_emvco";
  payload: string;
}> {
  const bank = resolveVietBank(params.bankCodeOrBin);
  const bankCode = bank?.code || params.bankCodeOrBin.trim();
  const bankBin = bank?.bin || (/^\d{6}$/.test(bankCode) ? bankCode : "970422");
  const bankName = params.bankName?.trim() || bank?.displayName || bankCode;
  const cleanAcc = params.accountNumber.replace(/\s+/g, "");

  const qrDir = path.join(params.uploadsDir, "qr");
  fs.mkdirSync(qrDir, { recursive: true });
  scheduleOldQrCleanup(qrDir);

  const filename = `vietqr-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.png`;
  const filePath = path.join(qrDir, filename);
  const relativeUrl = `/uploads/qr/${filename}`;
  const payload = buildVietQrPayload({
    bankBin,
    accountNumber: cleanAcc,
    amountVnd: params.amountVnd,
    addInfo: params.addInfo,
  });

  if (!params.skipRemote) {
    const url = buildVietQrQuickLinkUrl({
      bankCodeOrBin: bankCode,
      accountNumber: cleanAcc,
      amountVnd: params.amountVnd,
      addInfo: params.addInfo,
      accountName: params.accountName,
      template: "compact2",
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7_000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (res.ok) {
        const arr = await res.arrayBuffer();
        const rawBuf = Buffer.from(arr);
        let finalPng: Buffer | null = null;
        if (isValidPngBuffer(rawBuf)) {
          finalPng = rawBuf;
        } else if (looksLikeSvgBuffer(rawBuf) || rawBuf.length > 512) {
          const converted = await sharp(rawBuf, { density: 150 })
            .flatten({ background: "#ffffff" })
            .png()
            .toBuffer();
          if (isValidPngBuffer(converted)) {
            finalPng = converted;
          }
        }
        if (finalPng) {
          await fs.promises.writeFile(filePath, finalPng);
          return { filePath, relativeUrl, source: "vietqr_api", payload };
        }
      }
    } catch {
      // fall through cleanly to offline EMVCo generator
    } finally {
      clearTimeout(timer);
    }
  }

  const offline = await renderOfflineVietQrCardPng({
    bankName,
    bankBin,
    accountNumber: cleanAcc,
    accountName: params.accountName,
    amountVnd: params.amountVnd,
    addInfo: params.addInfo,
  });
  await fs.promises.writeFile(filePath, offline.buffer);
  return { filePath, relativeUrl, source: "offline_emvco", payload: offline.payload };
}
