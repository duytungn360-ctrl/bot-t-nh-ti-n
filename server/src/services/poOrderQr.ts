import {
  parseCustomerBankAccountMessage,
  resolveVietBank,
  type ParsedCustomerBankAccount,
} from "./vietqr.js";

export const NAPAS_247_MAX_PER_TX = 499_999_999;
export const PO_PAYOUT_MIN_VND = 100_000;
export const PO_PAYOUT_MAX_VND = 50_000_000_000;

export interface ParsedPoPayoutOrder {
  bank: ParsedCustomerBankAccount;
  amountVnd: number;
}

export interface QuotedMessageRef {
  msgId?: string | null;
  cliMsgId?: string | null;
  text?: string | null;
  senderZaloId?: string | null;
  photoUrl?: string | null;
}

function stripDiacritics(input: string): string {
  return input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/Đ/g, "D")
    .replace(/đ/g, "d");
}

/**
 * Splits a VND payout amount into Napas 247-safe chunks (each <= 499,999,999 VND)
 * whose exact sum equals `totalVnd`.
 * - <= 499,999,999 -> [totalVnd]
 * - 500,000,000 -> [250,000,000, 250,000,000]
 * - 600,000,000 -> [300,000,000, 300,000,000]
 * - 1,000,000,000 -> [333,000,000, 333,000,000, 334,000,000]
 */
export function splitVndForNapas247(totalVnd: number): number[] {
  const total = Math.round(totalVnd);
  if (!Number.isFinite(total) || total <= 0) return [];
  if (total <= NAPAS_247_MAX_PER_TX) return [total];

  const parts = Math.ceil(total / 499_000_000);
  const baseChunk = Math.floor(total / parts / 1_000_000) * 1_000_000;
  if (baseChunk > 0 && baseChunk <= NAPAS_247_MAX_PER_TX) {
    const chunks: number[] = [];
    let remaining = total;
    for (let i = 0; i < parts - 1; i++) {
      chunks.push(baseChunk);
      remaining -= baseChunk;
    }
    chunks.push(remaining);
    if (chunks.every((c) => c > 0 && c <= NAPAS_247_MAX_PER_TX)) {
      return chunks;
    }
  }

  // Greedy 499M fallback (always guarantees exact sum & Napas limit compliance)
  const fallback: number[] = [];
  let rem = total;
  while (rem > 0) {
    const take = Math.min(rem, 499_000_000);
    fallback.push(take);
    rem -= take;
  }
  return fallback;
}

interface MoneySpanMatch {
  start: number;
  end: number;
  amountVnd: number;
  raw: string;
  confidence: "explicit" | "grouped" | "bare";
}

function parseUnitMoneyToken(raw: string): number | null {
  const ascii = stripDiacritics(raw)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  if (!ascii) return null;

  // Compound billion + million (+ optional thousand): "1ty200tr", "1 tỷ 200tr 500k", "1ty50tr"
  const bilMil = ascii.match(
    /^(\d+)\s*(?:ty|ti)\s*(\d{1,3})\s*(?:tr|trieu|m)(?:\s*(\d{1,3})\s*(?:k|nghin|ngan|ng))?$/i
  );
  if (bilMil) {
    const val =
      Number(bilMil[1]) * 1_000_000_000 +
      Number(bilMil[2]) * 1_000_000 +
      (bilMil[3] ? Number(bilMil[3]) * 1_000 : 0);
    return val >= PO_PAYOUT_MIN_VND && val <= PO_PAYOUT_MAX_VND ? val : null;
  }

  // Compact billion: "1ty2", "1 ty 25", "1ty05"
  const compactBil = ascii.match(/^(\d+)\s*(?:ty|ti)\s*(\d{1,3})$/i);
  if (compactBil) {
    const whole = Number(compactBil[1]);
    const fracStr = compactBil[2];
    const val = Math.round((whole + Number(fracStr) / Math.pow(10, fracStr.length)) * 1_000_000_000);
    return val >= PO_PAYOUT_MIN_VND && val <= PO_PAYOUT_MAX_VND ? val : null;
  }

  // Billion: "1ty", "1.2 tỷ", "1,5 ty"
  const bil = ascii.match(/^(\d+(?:[.,]\d+)?)\s*(?:ty|ti)$/i);
  if (bil) {
    const num = Number(bil[1].replace(",", "."));
    const val = Math.round(num * 1_000_000_000);
    return Number.isFinite(val) && val >= PO_PAYOUT_MIN_VND && val <= PO_PAYOUT_MAX_VND ? val : null;
  }

  // Compound million + thousand WITH explicit unit:
  // "48tr450k" -> 48,450,000, "48tr50k" -> 48,050,000, "48tr5k" -> 48,005,000,
  // "48tr450k5" -> 48,450,500, "48 triệu 450 nghìn" -> 48,450,000
  const milThouUnit = ascii.match(
    /^(\d+)\s*(?:tr|trieu|m)\s*(\d{1,3})\s*(?:k|nghin|ngan|ng)(\d{1,2})?$/i
  );
  if (milThouUnit) {
    const whole = Number(milThouUnit[1]) * 1_000_000;
    const thou = Number(milThouUnit[2]) * 1_000;
    const subK = milThouUnit[3]
      ? Math.round((Number(milThouUnit[3]) / Math.pow(10, milThouUnit[3].length)) * 1_000)
      : 0;
    const val = whole + thou + subK;
    return val >= PO_PAYOUT_MIN_VND && val <= PO_PAYOUT_MAX_VND ? val : null;
  }

  // Compound million + grouped/full VND tail: "48tr 450.000", "48tr450,000đ", "48tr450000"
  const milFullTail = ascii.match(
    /^(\d+)\s*(?:tr|trieu|m)\s*(\d{1,3}[.,]\d{3}|\d{4,6})\s*(?:vnd|d)?$/i
  );
  if (milFullTail) {
    const tailVal = Number(milFullTail[2].replace(/[.,]/g, ""));
    if (tailVal > 0 && tailVal < 1_000_000) {
      const val = Number(milFullTail[1]) * 1_000_000 + tailVal;
      return val >= PO_PAYOUT_MIN_VND && val <= PO_PAYOUT_MAX_VND ? val : null;
    }
  }

  // Compact million: "15tr045", "15tr5", "15 tr 5", "1m5"
  const compactMil = ascii.match(/^(\d+)\s*(?:tr|trieu|m)\s*(\d{1,3})$/i);
  if (compactMil) {
    const whole = Number(compactMil[1]);
    const fracStr = compactMil[2];
    const val = Math.round((whole + Number(fracStr) / Math.pow(10, fracStr.length)) * 1_000_000);
    return val >= PO_PAYOUT_MIN_VND && val <= PO_PAYOUT_MAX_VND ? val : null;
  }

  // Million: "300tr", "300 tr", "15.5tr", "15,5 triệu", "300m"
  const mil = ascii.match(/^(\d+(?:[.,]\d+)?)\s*(?:tr|trieu|m)$/i);
  if (mil) {
    const num = Number(mil[1].replace(",", "."));
    const val = Math.round(num * 1_000_000);
    return Number.isFinite(val) && val >= PO_PAYOUT_MIN_VND && val <= PO_PAYOUT_MAX_VND ? val : null;
  }

  // Compact thousand: "500k5"
  const compactK = ascii.match(/^(\d+)k(\d{1,2})$/i);
  if (compactK) {
    const whole = Number(compactK[1]);
    const fracStr = compactK[2];
    const val = Math.round((whole + Number(fracStr) / Math.pow(10, fracStr.length)) * 1_000);
    return val >= PO_PAYOUT_MIN_VND && val <= PO_PAYOUT_MAX_VND ? val : null;
  }

  // Thousand: "500k", "15,045k", "1500k", "1.500k", "780 nghìn"
  const thou = ascii.match(/^(\d{1,3}(?:[.,]\d{3})+|\d+(?:[.,]\d+)?)\s*(?:k|nghin|ngan)$/i);
  if (thou) {
    const rawNum = thou[1];
    const num = /^\d{1,3}(?:[.,]\d{3})+$/.test(rawNum)
      ? Number(rawNum.replace(/[.,]/g, ""))
      : Number(rawNum.replace(",", "."));
    const val = Math.round(num * 1_000);
    return Number.isFinite(val) && val >= PO_PAYOUT_MIN_VND && val <= PO_PAYOUT_MAX_VND ? val : null;
  }

  // VND-suffixed integer/grouped: "15,045,000đ", "15.045.000 vnd", "15045000đ", "15045000 d"
  const vndSuff = ascii.match(/^(\d{1,3}(?:[.,]\d{3})+|\d{6,11})\s*(?:vnd|d)$/i);
  if (vndSuff) {
    const cleanDigits = vndSuff[1].replace(/[.,]/g, "");
    if (cleanDigits.startsWith("0")) return null;
    const val = Number(cleanDigits);
    return Number.isFinite(val) && val >= PO_PAYOUT_MIN_VND && val <= PO_PAYOUT_MAX_VND ? val : null;
  }

  return null;
}

/**
 * Finds explicit VND money spans inside free text (unit-suffixed or thousands-grouped like `15,045,000` / `300tr`).
 * Strictly ignores leading-zero phone numbers/STKs (`0917.737.282`, `0988998636`), dates, USD, and KC.
 */
function findExplicitMoneySpans(text: string): MoneySpanMatch[] {
  const spans: MoneySpanMatch[] = [];
  const used: Array<[number, number]> = [];
  const overlaps = (start: number, end: number) =>
    used.some(([s, e]) => start < e && end > s);

  const ascii = stripDiacritics(text);

  // 1. Unit-suffixed money spans (compound spans FIRST so "48tr450k" / "1ty200tr500k" match in full!):
  //    "1ty200tr500k", "48tr450k", "48 tr 450.000", "1ty2", "300tr", "15tr045", "500k", "780 nghìn", "15,045,000đ"
  //    Run directly with Unicode-aware regex on original `text` so indices ALWAYS align 1:1 with `text`!
  const unitRegex =
    /(?<![a-zA-Z0-9À-ỹĐđ$])(\d+[ \t]*(?:tỷ|ty|tỉ|ti)[ \t]*\d{1,3}[ \t]*(?:triệu|trieu|tr|m)(?:[ \t]*\d{1,3}[ \t]*(?:nghìn|nghin|ngàn|ngan|ng|k))?|\d+[ \t]*(?:triệu|trieu|tr|m)(?:[ \t]*\d{1,3}[ \t]*(?:nghìn|nghin|ngàn|ngan|ng|k)(?:\d{1,2})?|[ \t]*\d{1,3}[.,]\d{3}(?:[ \t]*(?:vnđ|vnd|đ|d\b))?|\d{4,6}(?:[ \t]*(?:vnđ|vnd|đ|d\b))?|[ \t]*\d{4,6}[ \t]*(?:vnđ|vnd|đ|d\b))|\d{1,3}(?:[.,]\d{3})+[ \t]*(?:vnđ|vnd|đ|d\b|k\b)|\d+(?:[.,]\d+)?[ \t]*(?:tỷ|ty|tỉ|ti|triệu|trieu|tr|m)(?:[ \t]*\d{1,3}(?![a-zA-Z0-9À-ỹĐđ]))?|\d+(?:[.,]\d+)?[ \t]*(?:nghìn|nghin|ngàn|ngan|k(?:\d{1,2})?)(?![a-zA-Z0-9À-ỹĐđ])|\d{6,11}[ \t]*(?:vnđ|vnd|đ|d\b))(?![a-zA-Z0-9À-ỹĐđ])/gi;

  let m: RegExpExecArray | null;
  while ((m = unitRegex.exec(text)) !== null) {
    const raw = m[1];
    const start = m.index;
    const end = start + raw.length;
    if (overlaps(start, end)) continue;
    // Reject if followed by "kc" or "usd" or "$"
    const after = text.slice(end, end + 6).toLowerCase();
    if (/^\s*(?:kc|usd|\$|đô|do\b)/i.test(after)) continue;
    // Guard against "10m" inside bank name or random word? "m" only allowed if value >= 1M and not preceded by letter (checked by lookbehind)
    const val = parseUnitMoneyToken(raw);
    if (val !== null) {
      spans.push({ start, end, amountVnd: val, raw, confidence: "explicit" });
      used.push([start, end]);
    }
  }

  // 2. Thousands-grouped VND numbers without unit: "15,045,000", "300.000.000", "500,000"
  const groupedRegex = /(?<![a-zA-Z0-9$.,])([1-9]\d{0,2}(?:[.,]\d{3})+)(?![a-zA-Z0-9.,])/g;
  while ((m = groupedRegex.exec(text)) !== null) {
    const raw = m[1];
    const start = m.index;
    const end = start + raw.length;
    if (overlaps(start, end)) continue;
    const after = text.slice(end, end + 8);
    if (/^\s*(?:kc\b|usd\b|\$|đô\b|do\b)/i.test(after)) continue;
    const before = text.slice(Math.max(0, start - 3), start);
    if (/\$\s*$/.test(before)) continue;
    // Reject mixed separators like "1.234,567"
    const hasComma = raw.includes(",");
    const hasDot = raw.includes(".");
    if (hasComma && hasDot) continue;
    const digits = raw.replace(/[.,]/g, "");
    const val = Number(digits);
    if (Number.isFinite(val) && val >= PO_PAYOUT_MIN_VND && val <= PO_PAYOUT_MAX_VND) {
      spans.push({ start, end, amountVnd: val, raw, confidence: "grouped" });
      used.push([start, end]);
    }
  }

  void ascii;
  spans.sort((a, b) => a.start - b.start);
  return spans;
}

/**
 * Strips a matched money span plus any immediately following parenthetical repeat of the same value
 * (e.g. "15,045,000đ (15045000)" -> strips BOTH so "(15045000)" is never mistaken for an STK!).
 */
function stripMoneyAndDuplicateParens(text: string, span: MoneySpanMatch): string {
  let cutEnd = span.end;
  const tail = text.slice(span.end);
  const parenRepeat = tail.match(/^\s*\(\s*([0-9.,\s]+)\s*(?:vnđ|vnd|đ|d)?\s*\)/i);
  if (parenRepeat) {
    const repeatDigits = parenRepeat[1].replace(/[.,\s]/g, "");
    if (repeatDigits && Number(repeatDigits) === span.amountVnd) {
      cutEnd = span.end + parenRepeat[0].length;
    }
  }
  return text.slice(0, span.start) + " " + text.slice(cutEnd);
}

/**
 * Parses a SINGLE chunk of text that contains BOTH a bank account (STK + Vietnamese bank)
 * AND a VND payout amount (in either order: STK+Amount or Amount+STK).
 * Examples:
 *  - "1020038594 - Nguyễn Văn An - Vietcombank: 15,045,000đ (15045000)"
 *  - "0988998636 lp bank\nMai Tien Thinh\n300tr"
 *  - "300tr\n0988998636 lp bank\nMai Tien Thinh"
 *  - "15045000\n0988998636 lp bank\nMai Tien Thinh"
 */
export function parseSinglePoOrderBlock(rawText: string): ParsedPoPayoutOrder | null {
  const text = rawText.trim();
  if (!text || text.length > 420) return null;
  if (text.startsWith("@") || text.startsWith("/")) return null;
  if (/https?:\/\//i.test(text)) return null;

  // Reject rate tables / bot commands / PO USD commands
  const asciiLower = stripDiacritics(text).toLowerCase();
  if (
    /^(?:add\s*(?:kc|po)|tru\s*(?:kc|po)|rate\s*(?:kc|dau|thu|po)|set\s*rate|duyet|xoa|huy|undo|chot\s*ngay|bao\s*cao)\b/.test(
      asciiLower
    )
  ) {
    return null;
  }

  // Pass 1: Explicit or thousands-grouped money spans
  const explicitSpans = findExplicitMoneySpans(text);
  if (explicitSpans.length === 1) {
    const span = explicitSpans[0];
    const withoutMoney = stripMoneyAndDuplicateParens(text, span);
    const bank = parseCustomerBankAccountMessage(withoutMoney);
    if (bank) {
      return { bank, amountVnd: span.amountVnd };
    }
  } else if (explicitSpans.length >= 2) {
    // Check if the 2 spans are simply duplicate representations of the exact SAME amount
    // e.g. "15,045,000đ (15,045,000)"
    const uniqueAmounts = new Set(explicitSpans.map((s) => s.amountVnd));
    if (uniqueAmounts.size === 1) {
      let stripped = text;
      for (let i = explicitSpans.length - 1; i >= 0; i--) {
        stripped = stripMoneyAndDuplicateParens(stripped, explicitSpans[i]);
      }
      const bank = parseCustomerBankAccountMessage(stripped);
      if (bank) {
        return { bank, amountVnd: explicitSpans[0].amountVnd };
      }
    }
  }

  // Pass 2: Bare integer amount (e.g. "15045000\n0988998636 lp bank\nMai Tien Thinh")
  // Requires at least 2 distinct digit runs so one is unambiguously the STK and the other is the amount!
  const bareRegex = /(?<![a-zA-Z0-9$.,])(\d{6,11})(?![a-zA-Z0-9.,])/g;
  const bareMatches: Array<{ start: number; end: number; raw: string; val: number }> = [];
  let bm: RegExpExecArray | null;
  while ((bm = bareRegex.exec(text)) !== null) {
    const raw = bm[1];
    bareMatches.push({
      start: bm.index,
      end: bm.index + raw.length,
      raw,
      val: Number(raw),
    });
  }

  if (bareMatches.length >= 2) {
    // Score bare candidates that look like clean VND amounts (not starting with 0, >= 100k, <= 50B, ends in 00/000)
    const amountCandidates = bareMatches
      .filter((c) => {
        if (c.raw.startsWith("0")) return false;
        if (c.val < PO_PAYOUT_MIN_VND || c.val > PO_PAYOUT_MAX_VND) return false;
        if (c.raw.length >= 10 && c.val % 1_000 !== 0) return false;
        if (c.val % 100 !== 0) return false;
        return true;
      })
      .sort((a, b) => {
        // Prefer multiples of 1000, and prefer numbers sitting on their own line or after ":"
        const score = (x: typeof a) => {
          let s = 0;
          if (x.val % 1_000 === 0) s += 3;
          if (x.val % 1_000_000 === 0) s += 2;
          const beforeLine = text.slice(0, x.start).split(/\r?\n/).pop() || "";
          const afterLine = text.slice(x.end).split(/\r?\n/)[0] || "";
          if (/^\s*$/.test(beforeLine) && /^\s*$/.test(afterLine)) s += 4;
          if (/(?:tien|tiền|ck|chuyen|chuyển|ban|bắn|st|:)\s*$/i.test(beforeLine)) s += 4;
          return s;
        };
        return score(b) - score(a);
      });

    for (const cand of amountCandidates) {
      const stripped = text.slice(0, cand.start) + " " + text.slice(cand.end);
      const bank = parseCustomerBankAccountMessage(stripped);
      if (bank && bank.accountNumber !== cand.raw) {
        return { bank, amountVnd: cand.val };
      }
    }
  }

  return null;
}

/**
 * Parses a message that may contain 1 OR MULTIPLE complete payout orders (each having STK + bank + amount).
 * Supports:
 *  - Single multi-line order ("0988998636 lp bank\nMai Tien Thinh\n300tr")
 *  - Single one-line order ("1020038594 - Nguyễn Văn An - Vietcombank: 15,045,000đ (15045000)")
 *  - Multiple orders separated by blank lines
 *  - Multiple one-line orders stacked line by line
 */
export function parsePoSingleMessageOrders(rawText: string): ParsedPoPayoutOrder[] {
  const text = rawText.trim();
  if (!text || text.length > 3500) return [];
  if (text.startsWith("@") || text.startsWith("/")) return [];

  // 1. Multiple blocks separated by blank lines
  const blankBlocks = text
    .split(/\r?\n\s*\r?\n+/)
    .map((b) => b.trim())
    .filter(Boolean);
  if (blankBlocks.length >= 2) {
    const parsedBlocks = blankBlocks.map((b) => parseSinglePoOrderBlock(b));
    if (parsedBlocks.every((p): p is ParsedPoPayoutOrder => p !== null)) {
      return parsedBlocks;
    }
  }

  // 2. Multiple one-line orders stacked line by line (e.g. copy-pasted list of 2-10 orders)
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length >= 2) {
    const perLine = lines.map((l) => parseSinglePoOrderBlock(l));
    if (perLine.every((p): p is ParsedPoPayoutOrder => p !== null)) {
      return perLine;
    }
  }

  // 3. Single complete order across the whole message
  const single = parseSinglePoOrderBlock(text);
  if (single) return [single];

  return [];
}

/**
 * Parses a standalone VND payout amount message (Case 2 / Case 3 — amount sent in its own message), e.g.:
 *  - "300tr", "15tr045", "1.2ty", "500k"
 *  - "15,045,000", "15,045,000đ", "15,045,000đ (15045000)", "15045000"
 *  - "bắn 300tr", "chuyển 15,045,000 giúp em", "số tiền: 300tr"
 * Strictly rejects:
 *  - Amounts < 100,000 đ (prevents USD 6415 / 54674 or rate 26350 from EVER triggering!)
 *  - Leading-zero numbers (phone numbers / STKs like "0988998636")
 *  - 10+ digit non-round integers (account numbers like "1020038594")
 *  - Messages containing a bank name, URL, question mark, USD/PO/KC keywords, or long prose
 */
export function parsePoStandaloneAmountMessage(rawText: string): number | null {
  const text = rawText.trim();
  if (!text || text.length > 140) return null;
  if (text.startsWith("@") || text.startsWith("/")) return null;
  if (/https?:\/\//i.test(text) || text.includes("?")) return null;

  const ascii = stripDiacritics(text).replace(/\s+/g, " ").trim();
  const lower = ascii.toLowerCase();

  // Reject USD / PO / KC / rate / command chatter
  if (/(?:\busd\b|\$|\bpo\b|\bkc\b|\brate\b|\bdau\b|\bthu\b|add\s|tru\s|duyet\s|xoa\s|huy\s)/i.test(lower)) {
    return null;
  }

  // Reject if a Vietnamese bank name is present (then it belongs to STK / combined parser!)
  if (resolveVietBank(lower)) {
    return null;
  }

  // Limit word count so ordinary chat sentences ("hom nay em nhan 300tr roi a") don't accidentally match
  const words = lower.split(/\s+/).filter(Boolean);
  if (words.length > 9) return null;

  // 1. Explicit / thousands-grouped spans
  const explicitSpans = findExplicitMoneySpans(text);
  if (explicitSpans.length > 0) {
    const unique = new Set(explicitSpans.map((s) => s.amountVnd));
    if (unique.size !== 1) return null;
    const span = explicitSpans[0];
    let remainder = text;
    for (let i = explicitSpans.length - 1; i >= 0; i--) {
      remainder = stripMoneyAndDuplicateParens(remainder, explicitSpans[i]);
    }
    if (isAllowedAmountFiller(remainder)) {
      return span.amountVnd;
    }
    return null;
  }

  // 2. Bare integer VND amount (e.g. "15045000", "300000000", "bắn 15045000")
  const bareMatch = text.match(/(?<![a-zA-Z0-9$.,])([1-9]\d{5,10})(?![a-zA-Z0-9.,])/);
  if (bareMatch && bareMatch.index !== undefined) {
    const raw = bareMatch[1];
    const val = Number(raw);
    if (!Number.isFinite(val) || val < PO_PAYOUT_MIN_VND || val > PO_PAYOUT_MAX_VND) return null;
    const remainder = (
      text.slice(0, bareMatch.index) +
      " " +
      text.slice(bareMatch.index + raw.length)
    ).trim();
    const hasMoneyKeyword = /(?:tien|tiền|ck|chuyen|chuyển|ban|bắn|st|so\s*tien)/i.test(
      stripDiacritics(remainder)
    );
    // Guard against bare 10-digit bank account numbers like "1020038594"
    if (raw.length >= 10 && val % 1_000 !== 0 && !hasMoneyKeyword) return null;
    if (val % 100 !== 0 && !hasMoneyKeyword) return null;
    if (isAllowedAmountFiller(remainder)) {
      return val;
    }
  }

  return null;
}

const ALLOWED_AMOUNT_FILLER_WORDS = new Set([
  "ck",
  "chuyen",
  "khoan",
  "ban",
  "don",
  "tien",
  "so",
  "st",
  "anh",
  "chi",
  "em",
  "a",
  "oi",
  "giup",
  "gium",
  "ho",
  "cho",
  "voi",
  "nhe",
  "nha",
  "ak",
  "nay",
  "nhi",
  "tung",
  "di",
  "gui",
  "lam",
  "qr",
  "tao",
  "len",
  "them",
  "tiep",
  "vnd",
  "d",
]);

function isAllowedAmountFiller(remainder: string): boolean {
  const cleaned = stripDiacritics(remainder)
    .toLowerCase()
    .replace(/[:;,.\-–—_()[\]{}!/\\|+]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return true;
  // Must not contain stray unrelated numbers
  if (/\d/.test(cleaned)) return false;
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length > 6) return false;
  return words.every((w) => ALLOWED_AMOUNT_FILLER_WORDS.has(w));
}

/**
 * Checks whether a message looks like an unstructured single-message payout request
 * (contains BOTH a Vietnamese bank clue AND a VND money clue) worth sending to the lightweight AI fallback.
 */
export function looksLikeFreeformPoOrderText(rawText: string): boolean {
  const text = rawText.trim();
  if (!text || text.length < 12 || text.length > 600) return false;
  if (text.startsWith("@") || text.startsWith("/") || /https?:\/\//i.test(text)) return false;
  if (text.includes("?")) return false;
  const hasBank = Boolean(resolveVietBank(stripDiacritics(text).toLowerCase()));
  const hasMoney = findExplicitMoneySpans(text).length > 0;
  const hasDigits = /\d{6,19}/.test(text.replace(/[\s.-]+/g, ""));
  return hasBank && hasMoney && hasDigits;
}

// ==================== PENDING PAIR BUFFER (CASES 2 & 3 + ZALO QUOTE) ====================

export interface PendingPoSlot {
  kind: "amount" | "bank";
  senderZaloId: string;
  senderName: string;
  amountVnd?: number;
  bank?: ParsedCustomerBankAccount;
  sourceMsgId?: string | null;
  createdAtMs: number;
  expiresAtMs: number;
}

export type CachedPoPart =
  | { kind: "amount"; amountVnd: number; createdAtMs: number }
  | { kind: "bank"; bank: ParsedCustomerBankAccount; createdAtMs: number };

export class PoOrderQrBuffer {
  // Per-sender FIFO queue (up to 12 items) so dropping 5-7 VietQR photos at once NEVER overwrites earlier QRs!
  private readonly pendingBySender = new Map<string, PendingPoSlot[]>();
  private readonly msgCache = new Map<string, CachedPoPart>();

  private readonly senderTtlMs: number;
  private readonly crossSenderTtlMs: number;
  private readonly msgCacheTtlMs: number;
  private readonly maxQueuePerSender = 12;

  constructor(options?: {
    senderTtlMs?: number;
    crossSenderTtlMs?: number;
    msgCacheTtlMs?: number;
  }) {
    this.senderTtlMs = options?.senderTtlMs ?? 5 * 60_000; // 5 minutes
    this.crossSenderTtlMs = options?.crossSenderTtlMs ?? 90_000; // 90 seconds
    this.msgCacheTtlMs = options?.msgCacheTtlMs ?? 2 * 60 * 60_000; // 2 hours
  }

  private prune(nowMs: number): void {
    for (const [k, queue] of this.pendingBySender.entries()) {
      const alive = queue.filter((slot) => nowMs <= slot.expiresAtMs);
      if (alive.length === 0) {
        this.pendingBySender.delete(k);
      } else if (alive.length !== queue.length) {
        this.pendingBySender.set(k, alive);
      }
    }
    for (const [k, item] of this.msgCache.entries()) {
      if (nowMs - item.createdAtMs > this.msgCacheTtlMs) {
        this.msgCache.delete(k);
      }
    }
    // Cap memory in msgCache
    if (this.msgCache.size > 1000) {
      const oldest = Array.from(this.msgCache.entries())
        .sort((a, b) => a[1].createdAtMs - b[1].createdAtMs)
        .slice(0, this.msgCache.size - 600);
      for (const [k] of oldest) {
        this.msgCache.delete(k);
      }
    }
  }

  public rememberMessagePart(
    groupId: string,
    msgIds: Array<string | null | undefined>,
    part: { kind: "amount"; amountVnd: number } | { kind: "bank"; bank: ParsedCustomerBankAccount },
    nowMs = Date.now()
  ): void {
    this.prune(nowMs);
    for (const rawId of msgIds) {
      const id = rawId?.trim();
      if (!id) continue;
      this.msgCache.set(`${groupId}::${id}`, { ...part, createdAtMs: nowMs } as CachedPoPart);
    }
  }

  public lookupQuotedPart(
    groupId: string,
    quote?: QuotedMessageRef | null,
    nowMs = Date.now()
  ): CachedPoPart | null {
    if (!quote) return null;
    this.prune(nowMs);
    const ids = [quote.msgId, quote.cliMsgId].filter(
      (id): id is string => Boolean(id && id.trim())
    );
    for (const id of ids) {
      const hit = this.msgCache.get(`${groupId}::${id.trim()}`);
      if (hit) return hit;
    }
    // Fallback: parse `quote.text` directly (works even across server restarts!)
    if (quote.text) {
      const quotedBank = parseCustomerBankAccountMessage(quote.text);
      if (quotedBank) {
        return { kind: "bank", bank: quotedBank, createdAtMs: nowMs };
      }
      const quotedAmt = parsePoStandaloneAmountMessage(quote.text);
      if (quotedAmt !== null) {
        return { kind: "amount", amountVnd: quotedAmt, createdAtMs: nowMs };
      }
    }
    return null;
  }

  public clearSenderPending(groupId: string, senderZaloId: string): void {
    this.pendingBySender.delete(`${groupId}::${senderZaloId}`);
  }

  private removeQuotedSlotFromGroup(groupId: string, quote?: QuotedMessageRef | null): void {
    if (!quote) return;
    const ids = new Set(
      [quote.msgId, quote.cliMsgId]
        .filter((id): id is string => Boolean(id && id.trim()))
        .map((id) => id.trim())
    );
    if (ids.size === 0) return;
    const prefix = `${groupId}::`;
    for (const [k, queue] of this.pendingBySender.entries()) {
      if (!k.startsWith(prefix)) continue;
      const filtered = queue.filter((slot) => !slot.sourceMsgId || !ids.has(slot.sourceMsgId));
      if (filtered.length === 0) this.pendingBySender.delete(k);
      else if (filtered.length !== queue.length) this.pendingBySender.set(k, filtered);
    }
  }

  private pushSenderSlot(groupId: string, senderZaloId: string, slot: PendingPoSlot): void {
    const key = `${groupId}::${senderZaloId}`;
    const existing = this.pendingBySender.get(key) ?? [];
    // Keep same-kind FIFO queue (up to 12 items so 5-7 QR photos sent at once are ALL preserved!)
    const sameKind = existing.filter((s) => s.kind === slot.kind);
    sameKind.push(slot);
    if (sameKind.length > this.maxQueuePerSender) {
      sameKind.splice(0, sameKind.length - this.maxQueuePerSender);
    }
    this.pendingBySender.set(key, sameKind);
  }

  private takePendingOpposite(
    groupId: string,
    senderZaloId: string,
    wantedKind: "amount" | "bank",
    nowMs: number
  ): PendingPoSlot | null {
    // 1. Same sender first (FIFO within 5 min)
    const ownKey = `${groupId}::${senderZaloId}`;
    const ownQueue = this.pendingBySender.get(ownKey);
    if (ownQueue && ownQueue.length > 0) {
      const idx = ownQueue.findIndex(
        (slot) => slot.kind === wantedKind && nowMs <= slot.expiresAtMs
      );
      if (idx >= 0) {
        const [taken] = ownQueue.splice(idx, 1);
        if (ownQueue.length === 0) this.pendingBySender.delete(ownKey);
        return taken;
      }
    }

    // 2. Cross-sender fallback (within 90s ONLY if there is unambiguously 1 matching sender queue in this group!)
    const prefix = `${groupId}::`;
    const candidates: Array<{ key: string; idx: number; slot: PendingPoSlot }> = [];
    for (const [k, queue] of this.pendingBySender.entries()) {
      if (!k.startsWith(prefix)) continue;
      const idx = queue.findIndex(
        (slot) =>
          slot.kind === wantedKind &&
          nowMs - slot.createdAtMs <= this.crossSenderTtlMs &&
          nowMs <= slot.expiresAtMs
      );
      if (idx >= 0) {
        candidates.push({ key: k, idx, slot: queue[idx] });
      }
    }
    if (candidates.length === 1) {
      const c = candidates[0];
      const q = this.pendingBySender.get(c.key);
      if (q) {
        q.splice(c.idx, 1);
        if (q.length === 0) this.pendingBySender.delete(c.key);
      }
      return c.slot;
    }
    return null;
  }

  /**
   * Feeds a standalone VND amount into the pair buffer.
   * Returns a paired `{ bank, amountVnd }` if a matching STK/QR is available (via quote or pending FIFO queue),
   * otherwise stores `amountVnd` silently and returns `null`.
   */
  public feedAmount(params: {
    groupId: string;
    senderZaloId: string;
    senderName: string;
    amountVnd: number;
    msgIds?: Array<string | null | undefined>;
    quote?: QuotedMessageRef | null;
    quotedBankOverride?: ParsedCustomerBankAccount | null;
    nowMs?: number;
  }): ParsedPoPayoutOrder | null {
    const nowMs = params.nowMs ?? Date.now();
    this.prune(nowMs);
    this.rememberMessagePart(
      params.groupId,
      params.msgIds ?? [],
      { kind: "amount", amountVnd: params.amountVnd },
      nowMs
    );

    // 1. Explicit Zalo reply to a bank STK / QR photo
    if (params.quotedBankOverride) {
      this.removeQuotedSlotFromGroup(params.groupId, params.quote);
      return { bank: params.quotedBankOverride, amountVnd: params.amountVnd };
    }
    const quoted = this.lookupQuotedPart(params.groupId, params.quote, nowMs);
    if (quoted && quoted.kind === "bank") {
      this.removeQuotedSlotFromGroup(params.groupId, params.quote);
      return { bank: quoted.bank, amountVnd: params.amountVnd };
    }

    // 2. Match pending bank STK/QR in FIFO buffer
    const matchedBank = this.takePendingOpposite(
      params.groupId,
      params.senderZaloId,
      "bank",
      nowMs
    );
    if (matchedBank?.bank) {
      return { bank: matchedBank.bank, amountVnd: params.amountVnd };
    }

    // 3. Otherwise enqueue pending amount silently in FIFO queue
    this.pushSenderSlot(params.groupId, params.senderZaloId, {
      kind: "amount",
      senderZaloId: params.senderZaloId,
      senderName: params.senderName,
      amountVnd: params.amountVnd,
      sourceMsgId: params.msgIds?.find(Boolean) ?? null,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + this.senderTtlMs,
    });
    return null;
  }

  /**
   * Feeds a bank account (from STK text or decoded VietQR photo) into the pair buffer.
   * Returns a paired `{ bank, amountVnd }` if a matching amount is available (via caption, quote, or pending FIFO queue),
   * otherwise stores `bank` silently in FIFO queue (never overwriting earlier QRs!) and returns `null`.
   */
  public feedBank(params: {
    groupId: string;
    senderZaloId: string;
    senderName: string;
    bank: ParsedCustomerBankAccount;
    msgIds?: Array<string | null | undefined>;
    quote?: QuotedMessageRef | null;
    captionAmountVnd?: number | null;
    skipBufferingIfUnpaired?: boolean;
    nowMs?: number;
  }): ParsedPoPayoutOrder | null {
    const nowMs = params.nowMs ?? Date.now();
    this.prune(nowMs);
    this.rememberMessagePart(
      params.groupId,
      params.msgIds ?? [],
      { kind: "bank", bank: params.bank },
      nowMs
    );

    // 1. Inline photo caption amount (e.g. QR photo sent with caption "300tr")
    if (
      typeof params.captionAmountVnd === "number" &&
      params.captionAmountVnd >= PO_PAYOUT_MIN_VND
    ) {
      return { bank: params.bank, amountVnd: params.captionAmountVnd };
    }

    // 2. Explicit Zalo reply to an amount message
    const quoted = this.lookupQuotedPart(params.groupId, params.quote, nowMs);
    if (quoted && quoted.kind === "amount") {
      this.removeQuotedSlotFromGroup(params.groupId, params.quote);
      return { bank: params.bank, amountVnd: quoted.amountVnd };
    }

    // 3. Match pending amount in FIFO buffer
    const matchedAmt = this.takePendingOpposite(
      params.groupId,
      params.senderZaloId,
      "amount",
      nowMs
    );
    if (matchedAmt?.amountVnd) {
      return { bank: params.bank, amountVnd: matchedAmt.amountVnd };
    }

    // 4. Enqueue pending bank silently in FIFO queue (up to 12 QRs!) unless caller opted out
    if (!params.skipBufferingIfUnpaired) {
      this.pushSenderSlot(params.groupId, params.senderZaloId, {
        kind: "bank",
        senderZaloId: params.senderZaloId,
        senderName: params.senderName,
        bank: params.bank,
        sourceMsgId: params.msgIds?.find(Boolean) ?? null,
        createdAtMs: nowMs,
        expiresAtMs: nowMs + this.senderTtlMs,
      });
    }
    return null;
  }
}
