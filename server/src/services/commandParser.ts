import type { BeanRateTier, ThuMode, TikMode } from "../types.js";
import { parseBeanRateTiersMessage, parseBeanRateToken } from "./beanRate.js";

export type ParsedCtvCommand =
  | { type: "help" }
  | { type: "enable" }
  | { type: "disable" }
  | { type: "set_rate"; rate: number }
  | { type: "set_thu_rate"; rate: number }
  | { type: "set_thu_mode"; mode: ThuMode }
  | { type: "set_tik_rate"; rate: number; applyGlobal: boolean }
  | { type: "set_tik_mode"; mode: TikMode }
  | { type: "set_po_rate"; rate: number }
  | { type: "set_bean_rate"; rate: number }
  | { type: "set_bean_rate_tiers"; tiers: BeanRateTier[]; applyGlobal: boolean }
  | { type: "add_po"; usdAmount: number; rateOverride: number | null; note: string }
  | { type: "sub_po"; usdAmount: number; rateOverride: number | null; note: string }
  | { type: "add_kc"; kcAmount: number; rateOverride: number | null; note: string }
  | { type: "sub_kc"; kcAmount: number; rateOverride: number | null; note: string }
  | {
      type: "internal_transfer";
      ctvQuery: string;
      kcAmount: number;
      rateOverride: number | null;
    }
  | { type: "manual_credit"; amount: number; note: string }
  | { type: "manual_debit"; amount: number; note: string }
  | {
      type: "set_balance";
      mode: "credit" | "debt";
      targetBalance: number;
      absoluteAmount: number;
      note: string;
    }
  | { type: "check_debt" }
  | { type: "history"; limit: number }
  | { type: "daily_report" }
  | { type: "undo" }
  | { type: "approve_bcms_order"; requestId: string | null; rateOverride: number | null }
  | { type: "approve_bill"; code: string }
  | { type: "cancel_code"; code: string }
  | { type: "check_bigo_unconfirmed" }
  | { type: "toggle_bigo_unconfirmed_reminder"; enabled: boolean }
  | { type: "toggle_bigo_auto_followup"; enabled: boolean }
  | { type: "toggle_bigo_auto_confirm_unpaid"; enabled: boolean };

export interface MentionSpan {
  pos: number;
  len: number;
  uid?: string;
}

function stripDiacritics(input: string): string {
  return input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D");
}

/**
 * Parses Vietnamese shorthand numbers (for both KC quantity and VND money):
 *  - "50k" -> 50000
 *  - "250k" -> 250000
 *  - "12.5k" / "12,5k" / "12k5" -> 12500
 *  - "1.5tr" / "1,5m" / "1tr5" / "1m5" -> 1500000
 *  - "50,000" / "50.000" / "23.450.000đ" -> 50000 / 23450000
 *  - "73613030" -> 73613030
 *  - "0" -> 0 (when allowZero = true)
 */
export function parseVietnameseNumber(token: string, allowZero = false): number | null {
  const cleaned = token
    .trim()
    .toLowerCase()
    .replace(/^(vnd|vnđ)/i, "")
    .replace(/(vnd|vnđ|đ|d|kc)$/i, "")
    .trim();

  if (!cleaned) return null;

  if (allowZero && /^0+$/.test(cleaned)) {
    return 0;
  }

  // Compound million + thousand: "48tr450k" -> 48450000, "48tr50k" -> 48050000, "48tr450k5" -> 48450500
  const compoundMilK = cleaned.match(/^(\d+)(?:tr|trieu|triệu|m)(\d{1,3})k(\d{1,2})?$/i);
  if (compoundMilK) {
    const whole = Number(compoundMilK[1]) * 1_000_000;
    const thou = Number(compoundMilK[2]) * 1_000;
    const subK = compoundMilK[3]
      ? Math.round((Number(compoundMilK[3]) / Math.pow(10, compoundMilK[3].length)) * 1_000)
      : 0;
    const val = whole + thou + subK;
    return val > 0 ? val : null;
  }

  // Shorthand million: "1tr2", "1tr25", "1m5"
  const compactMillion = cleaned.match(/^(\d+)(?:tr|trieu|triệu|m)(\d+)$/i);
  if (compactMillion) {
    const whole = Number(compactMillion[1]);
    const fracStr = compactMillion[2];
    const frac = Number(fracStr) / Math.pow(10, fracStr.length);
    const val = Math.round((whole + frac) * 1_000_000);
    return val > 0 ? val : null;
  }

  // Million: "50tr", "1.5tr", "2,5m"
  const million = cleaned.match(/^(\d+(?:[.,]\d+)?)(?:tr|trieu|triệu|m)$/i);
  if (million) {
    const num = Number(million[1].replace(",", "."));
    if (!Number.isFinite(num) || num <= 0) return null;
    return Math.round(num * 1_000_000);
  }

  // Compact thousand: "50k5" -> 50500
  const compactThousand = cleaned.match(/^(\d+)k(\d+)$/i);
  if (compactThousand) {
    const whole = Number(compactThousand[1]);
    const fracStr = compactThousand[2];
    const frac = Number(fracStr) / Math.pow(10, fracStr.length);
    const val = Math.round((whole + frac) * 1_000);
    return val > 0 ? val : null;
  }

  // Thousand: "50k", "250k", "12.5k"
  const thousand = cleaned.match(/^(\d+(?:[.,]\d+)?)k$/i);
  if (thousand) {
    const num = Number(thousand[1].replace(",", "."));
    if (!Number.isFinite(num) || num <= 0) return null;
    return Math.round(num * 1_000);
  }

  // Thousands-separated integer: "50.000", "23,450,000", "190.613.030"
  if (/^\d{1,3}(?:[.,]\d{3})+$/.test(cleaned)) {
    const num = Number(cleaned.replace(/[.,]/g, ""));
    return Number.isFinite(num) && num > 0 ? num : null;
  }

  // Plain integer: "50000", "73613030"
  if (/^\d+$/.test(cleaned)) {
    const num = Number(cleaned);
    return Number.isFinite(num) && num > 0 ? num : null;
  }

  return null;
}

/**
 * Parses KC unit rate (e.g. "469", "468.5", "468,5").
 */
export function parseKcRate(token: string): number | null {
  const cleaned = token
    .trim()
    .toLowerCase()
    .replace(/(vnd|vnđ|đ|d)$/i, "")
    .trim()
    .replace(",", ".");
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num <= 0 || num > 1_000_000) return null;
  return Number(num.toFixed(3));
}

/**
 * Parses a USD quantity for PO import commands (e.g. "6415", "54,674", "54,674.00", "54.674", "6415.5", "$3,391.00", "6415usd").
 */
export function parsePoUsdAmount(token: string): number | null {
  const cleaned = stripDiacritics(token)
    .trim()
    .toLowerCase()
    .replace(/^(?:\$|usd)/i, "")
    .replace(/(?:\$|usd|do)$/i, "")
    .trim();
  if (!cleaned) return null;

  let normalized = cleaned;
  // US format with comma thousands and optional 1-2 decimal places: "54,674", "54,674.00", "1,234,567.5"
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(cleaned)) {
    normalized = cleaned.replace(/,/g, "");
  }
  // VN/EU format with dot thousands and optional 1-2 decimal places: "54.674", "54.674,50"
  else if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(cleaned)) {
    normalized = cleaned.replace(/\./g, "").replace(",", ".");
  }
  // Plain integer or decimal with dot or comma (1-2 decimal places): "6415", "6415.5", "6415,25"
  else if (/^\d+(?:[.,]\d{1,2})?$/.test(cleaned)) {
    normalized = cleaned.replace(",", ".");
  } else {
    return null;
  }

  const num = Number(normalized);
  if (!Number.isFinite(num) || num <= 0 || num > 100_000_000) return null;
  return Number(num.toFixed(2));
}

const KNOWN_COMMAND_START =
  /(?:^|\s)(\/?(?:add\s*kc|\+\s*kc|ban\s*kc|them\s*kc|tru\s*kc|-\s*kc|hoan\s*kc|sub\s*kc|add\s*po|\+\s*po|nhap\s*po|them\s*po|tru\s*po|-\s*po|sub\s*po|chuyen(?:\s+noi\s+bo)?|set\s*rate\s+(?:kc|dau|thu|po|tik|tick)|rate\s+(?:kc|dau|thu|po|tik|tick)|check\s+chua|kiem\s*tra\s+chua|hoa\s+don\s+chua|don\s+chua|bat\s+nhac|tat\s+nhac|ck|nhan(?:\s*tien)?|cong(?:\s*tien)?|tra(?:\s*tien)?|tru\s*tien|no\s*them|set\s*no|no\s*cu|set\s*du|check\s*no|cong\s*no|xem\s*no|so\s*du|lich\s*su|ls|chot\s*ngay|chot\s*so|bao\s*cao|undo|hoan\s*tac|duyet|ok|huy|xoa|bat(?:\s*bot)?|tat(?:\s*bot)?|help|lenh|huong\s*dan)(?:\s|$)|\/?(?:du|no)\s+[+-]?\d|\/?no$|[+-]\s*\d)/i;

/**
 * Checks whether the message explicitly @mentions the bot.
 * - On live Zalo messages where botOwnZaloId & mentions metadata exist, verifies the bot UID was tagged.
 * - On simulator/plain-text messages without mentions metadata, verifies a leading "@..." mention.
 */
export function isBotMentioned(
  rawText: string,
  mentions?: MentionSpan[],
  botOwnZaloId?: string | null
): boolean {
  if (botOwnZaloId && mentions && mentions.length > 0) {
    return mentions.some((m) => m.uid === botOwnZaloId);
  }
  return rawText.trim().startsWith("@");
}

/**
 * Strips leading @mentions such as "@Hồ Ly add kc 250k" using either exact Zalo mention offsets
 * or a smart text fallback when typed in simulator/plain text.
 */
export function stripLeadingMentions(rawText: string, mentions?: MentionSpan[]): string {
  let text = rawText.trim();

  // 1. If Zalo provided exact mention spans near the start of the message, remove them accurately
  if (mentions && mentions.length > 0) {
    const sorted = [...mentions].sort((a, b) => a.pos - b.pos);
    let cursor = 0;
    let stripped = "";
    for (const m of sorted) {
      if (m.pos < cursor) continue;
      // Only strip mentions that occur in the prefix (before actual command text)
      const between = rawText.slice(cursor, m.pos);
      if (stripped.trim().length === 0 && between.trim().length === 0) {
        cursor = m.pos + m.len;
      } else {
        stripped += rawText.slice(cursor, m.pos + m.len);
        cursor = m.pos + m.len;
      }
    }
    stripped += rawText.slice(cursor);
    text = stripped.trim();
  }

  // 2. Plain-text fallback for "@Hồ Ly add kc 250k" when mention metadata isn't present
  if (text.startsWith("@")) {
    if (/^@bot(?=\s|$)/i.test(text)) {
      text = text.replace(/^@bot\s*/i, "").trim();
    } else {
      const ascii = stripDiacritics(text);
      const match = ascii.slice(1).match(KNOWN_COMMAND_START);
      if (match && match.index !== undefined) {
        const startIndex = 1 + match.index + (match[0].startsWith(" ") ? 1 : 0);
        text = text.slice(startIndex).trim();
      } else {
        // Single-token fallback: strip "@word"
        text = text.replace(/^@\S+\s*/, "").trim();
      }
    }
  }

  // 3. Remove optional leading "/" or "!"
  if (text.startsWith("/") || text.startsWith("!")) {
    text = text.slice(1).trim();
  }

  return text;
}

function extractInlineRateAndNote(afterAmount: string): {
  rateOverride: number | null;
  note: string;
} {
  const trimmed = afterAmount.trim();
  if (!trimmed) return { rateOverride: null, note: "" };

  const normalized = trimmed.normalize("NFC").replace(/\s+/g, " ").trim();
  const ascii = stripDiacritics(normalized);

  // 1. Explicit keyword form anywhere after amount: "rate 462", "giá 462.5"
  const explicitMatch = ascii.match(/(?:^|\s)(?:rate|gia)\s+(\d+(?:[.,]\d+)?)(?:vnd|d)?(?=\s|$)/i);
  if (explicitMatch && explicitMatch.index !== undefined) {
    const rateVal = parseKcRate(explicitMatch[1]);
    if (rateVal !== null) {
      const before = normalized.slice(0, explicitMatch.index).trim();
      const after = normalized.slice(explicitMatch.index + explicitMatch[0].length).trim();
      const note = [before, after].filter(Boolean).join(" ").trim();
      return { rateOverride: rateVal, note };
    }
  }

  // 2. Direct positional rate immediately after KC amount:
  //    "add kc 300k 462", "add kc 300k 462.5", "add kc 300k 462 đơn gấp", "add kc 300k x462"
  // Guardrails: reject leading-zero integer codes/phones ("0912345678"), dates ("29/11"), and huge IDs (> 50,000).
  const directMatch = ascii.match(
    /^(?:(?:x|\*|@)\s*)?(\d+(?:[.,]\d+)?)(?:vnd|d)?(?=\s|$)(.*)$/i
  );
  if (directMatch) {
    const rawNum = directMatch[1];
    const isLeadingZeroInteger = /^0\d+$/.test(rawNum);
    if (!isLeadingZeroInteger) {
      const rateVal = parseKcRate(rawNum);
      if (rateVal !== null && rateVal <= 50_000) {
        const restLen = directMatch[2].length;
        const note = restLen > 0 ? normalized.slice(normalized.length - restLen).trim() : "";
        return { rateOverride: rateVal, note };
      }
    }
  }

  return { rateOverride: null, note: normalized };
}

function extractInlinePoRateAndNote(afterAmount: string): {
  rateOverride: number | null;
  note: string;
} {
  const trimmed = afterAmount.trim();
  if (!trimmed) return { rateOverride: null, note: "" };

  const normalized = trimmed.normalize("NFC").replace(/\s+/g, " ").trim();
  const ascii = stripDiacritics(normalized);

  // 1. Explicit keyword form: "rate 26350", "gia 26350", "* 26350", "x 26350"
  const explicitMatch = ascii.match(
    /(?:^|\s)(?:rate|gia|x|\*|×)\s*(\S+)(?=\s|$)/i
  );
  if (explicitMatch && explicitMatch.index !== undefined) {
    const rateVal = parseBeanRateToken(explicitMatch[1]);
    if (rateVal !== null) {
      const before = normalized.slice(0, explicitMatch.index).trim();
      const after = normalized.slice(explicitMatch.index + explicitMatch[0].length).trim();
      const note = [before, after].filter(Boolean).join(" ").trim();
      return { rateOverride: rateVal, note };
    }
  }

  // 2. Direct positional VND/USD rate immediately after USD amount (e.g. "add po 6415 26350")
  //    Require a full VND rate (>= 10,000, e.g. 26350 / 26,350 / 26.350) so small notes like "2" are NOT misread as rate!
  const directMatch = ascii.match(/^(\d{2}[.,]?\d{3}(?:vnd|d)?)(?=\s|$)(.*)$/i);
  if (directMatch) {
    const rateVal = parseBeanRateToken(directMatch[1]);
    if (rateVal !== null) {
      const restLen = directMatch[2].length;
      const note = restLen > 0 ? normalized.slice(normalized.length - restLen).trim() : "";
      return { rateOverride: rateVal, note };
    }
  }

  return { rateOverride: null, note: normalized };
}

/**
 * Parses natural Vietnamese CTV diamond commands (supports both "@Bot add kc 250k" and "add kc 250k").
 * Setting debt/credit baseline ("@Bot Dư 23000000" / "@Bot nợ 50000000") STRICTLY requires @Bot mention.
 * Returns null for ordinary conversation messages.
 */
export function parseCtvCommand(
  rawText: string,
  mentions?: MentionSpan[],
  botOwnZaloId?: string | null
): ParsedCtvCommand | null {
  const hadSlash = rawText.trim().startsWith("/") || rawText.trim().startsWith("!");
  const botMentioned = isBotMentioned(rawText, mentions, botOwnZaloId);

  // 0. Multi-line tiered bean withdrawal rate table (e.g. "🌸Em gửi bảng rút đậu ạ 🌸\nDưới 100 đô 25\n100 -> 500 đô 25.95...")
  //    Must be checked BEFORE collapsing newlines into spaces!
  if (rawText.includes("\n")) {
    const parsedTiers = parseBeanRateTiersMessage(rawText);
    if (parsedTiers && parsedTiers.length >= 2) {
      const firstLineAscii = stripDiacritics(rawText.split(/\r?\n/)[0] || "").toLowerCase();
      const applyGlobal =
        botMentioned && /rate\s+dau\s+(?:chung|all|tat\s+ca)/i.test(firstLineAscii);
      return { type: "set_bean_rate_tiers", tiers: parsedTiers, applyGlobal };
    }
  }

  const rawCleaned = stripLeadingMentions(rawText, mentions);
  if (!rawCleaned) return null;

  const cleaned = rawCleaned.normalize("NFC").replace(/\s+/g, " ").trim();
  const ascii = stripDiacritics(cleaned);
  const lower = ascii.toLowerCase();

  // 1. Help
  if (/^(help|lenh|huong dan)$/.test(lower)) {
    return { type: "help" };
  }

  // 2. Enable / Disable bot in group
  if (/^(bat bot|on bot)$/.test(lower) || (hadSlash && /^(bat|on|start)$/.test(lower))) {
    return { type: "enable" };
  }
  if (/^(tat bot|off bot)$/.test(lower) || (hadSlash && /^(tat|off|stop)$/.test(lower))) {
    return { type: "disable" };
  }

  // 3. Set Rate KC — STRICTLY requires BOTH @Bot mention AND explicit "rate kc"!
  //    ("@Bot rate 469" without "kc" and "rate kc 469" without @Bot are ignored to keep room for future rate types.)
  const rateMatch = lower.match(/^(?:set\s+)?rate\s+kc\s+(\S+)$/);
  if (rateMatch) {
    if (!botMentioned) return null;
    const rate = parseKcRate(rateMatch[1]);
    if (rate !== null) return { type: "set_rate", rate };
  }

  // 3b. Set flat Bean Withdrawal Rate — STRICTLY requires BOTH @Bot mention AND explicit "rate đậu" / "rate dau"!
  //     Examples: "@Bot rate đậu 25000", "@Hồ Ly rate dau 25.95", "@Bot set rate đậu 25,000"
  const beanRateMatch = lower.match(/^(?:set\s+)?rate\s+dau\s+(\S+)$/);
  if (beanRateMatch) {
    if (!botMentioned) return null;
    const beanRate = parseBeanRateToken(beanRateMatch[1]);
    if (beanRate !== null) return { type: "set_bean_rate", rate: beanRate };
  }

  // 3c. Set Rate Thụ — STRICTLY requires BOTH @Bot mention AND explicit "rate thụ" / "rate thu"!
  //     Examples: "@Bot Rate thụ 320", "@Hồ Ly rate thu 320.5", "@Bot rate thụ 0" (turns off)
  const thuRateMatch = lower.match(/^(?:set\s+)?rate\s+thu\s+(\S+)$/);
  if (thuRateMatch) {
    if (!botMentioned) return null;
    const rawToken = thuRateMatch[1].trim();
    if (/^0+(?:[.,]0+)?$/.test(rawToken)) {
      return { type: "set_thu_rate", rate: 0 };
    }
    const thuRate = parseKcRate(rawToken);
    if (thuRate !== null) return { type: "set_thu_rate", rate: thuRate };
  }

  // 3d. Set Chế độ Đập thụ — STRICTLY requires @Bot mention!
  //     Kiểu 1 ("credit"): "@Bot thụ kiểu 1", "@Bot chế độ thụ khách" -> Khách đập thụ cho ADM (+ tiền & tự tạo QR)
  //     Kiểu 2 ("debit"):  "@Bot thụ kiểu 2", "@Bot chế độ thụ adm", "@Bot bán thụ" -> ADM bán thụ cho Khách (- tiền)
  if (botMentioned) {
    if (/^(?:(?:set|cai)\s+)?(?:che\s+do\s+)?thu\s+(?:kieu\s*1|khach|duong|cong|credit)$/.test(lower)) {
      return { type: "set_thu_mode", mode: "credit" };
    }
    if (
      /^(?:(?:set|cai)\s+)?(?:che\s+do\s+)?(?:thu\s+(?:kieu\s*2|adm|admin|am|tru|debit)|ban\s+thu)$/.test(
        lower
      )
    ) {
      return { type: "set_thu_mode", mode: "debit" };
    }
  }

  // 3e. Set Rate PO (USD import rate, e.g. "@Bot rate po 26350") — STRICTLY requires @Bot mention!
  const poRateMatch = lower.match(/^(?:set\s+)?rate\s+po\s+(\S+)$/);
  if (poRateMatch) {
    if (!botMentioned) return null;
    const rawToken = poRateMatch[1].trim();
    if (/^0+(?:[.,]0+)?$/.test(rawToken)) {
      return { type: "set_po_rate", rate: 0 };
    }
    const poRate = parseBeanRateToken(rawToken);
    if (poRate !== null) return { type: "set_po_rate", rate: poRate };
  }

  // 3e-2. Set Rate Tik ("@Bot rate tik 283.5", "@Bot rate tik 277", "@Bot rate tik chung 283.5", "@Bot rate tik 0")
  //       STRICTLY requires @Bot mention!
  const tikGlobalMatch = lower.match(
    /^(?:set\s+)?rate\s+tic?k\s+(?:chung|all|tat\s+ca)\s+(\S+)$/
  );
  if (tikGlobalMatch) {
    if (!botMentioned) return null;
    const rawToken = tikGlobalMatch[1].trim();
    if (/^0+(?:[.,]0+)?$/.test(rawToken)) {
      return { type: "set_tik_rate", rate: 0, applyGlobal: true };
    }
    const tikRate = parseKcRate(rawToken);
    if (tikRate !== null) return { type: "set_tik_rate", rate: tikRate, applyGlobal: true };
  }

  const tikRateMatch = lower.match(/^(?:set\s+)?rate\s+tic?k\s+(\S+)$/);
  if (tikRateMatch) {
    if (!botMentioned) return null;
    const rawToken = tikRateMatch[1].trim();
    if (/^0+(?:[.,]0+)?$/.test(rawToken)) {
      return { type: "set_tik_rate", rate: 0, applyGlobal: false };
    }
    const tikRate = parseKcRate(rawToken);
    if (tikRate !== null) return { type: "set_tik_rate", rate: tikRate, applyGlobal: false };
  }

  // 3e-3. Set Chế độ Nạp Tik — STRICTLY requires @Bot mention!
  //       - "credit" (nhập xu đầu mối, VD "✅ Nạp Tik 277"): Khách nhắn Tik\n10k -> + tiền (Dư), ADM CK -> - tiền
  //       - "debit"  (nạp xu cho khách, mặc định CTV & 🫘):  Chỉ ADM nhắn Tik\n10k -> - tiền (khách nợ thêm)
  if (botMentioned) {
    if (
      /^(?:(?:check|kiem\s*tra|xem|don)\s+)?(?:hoa\s+don\s+)?chua\s+(?:duoc\s+)?xac\s+nhan$/.test(
        lower
      )
    ) {
      return { type: "check_bigo_unconfirmed" };
    }
    if (/^(?:bat|on)\s+nhac\s+(?:xac\s+nhan|bigo)$/.test(lower)) {
      return { type: "toggle_bigo_unconfirmed_reminder", enabled: true };
    }
    if (/^(?:tat|off)\s+nhac\s+(?:xac\s+nhan|bigo)$/.test(lower)) {
      return { type: "toggle_bigo_unconfirmed_reminder", enabled: false };
    }
    if (/^(?:bat|on)\s+(?:tu\s+)?(?:minh\s+)?theo\s+doi$/.test(lower)) {
      return { type: "toggle_bigo_auto_followup", enabled: true };
    }
    if (/^(?:tat|off)\s+(?:tu\s+)?(?:minh\s+)?theo\s+doi$/.test(lower)) {
      return { type: "toggle_bigo_auto_followup", enabled: false };
    }
    if (/^(?:bat|on)\s+(?:tu\s+)?(?:xac\s+nhan\s+)?thanh\s+toan$/.test(lower)) {
      return { type: "toggle_bigo_auto_confirm_unpaid", enabled: true };
    }
    if (/^(?:tat|off)\s+(?:tu\s+)?(?:xac\s+nhan\s+)?thanh\s+toan$/.test(lower)) {
      return { type: "toggle_bigo_auto_confirm_unpaid", enabled: false };
    }
    if (
      /^(?:(?:set|cai)\s+)?(?:che\s+do\s+)?(?:tic?k\s+(?:nhap|kieu\s*1|khach|duong|cong|credit)|nhap\s+tic?k)$/.test(
        lower
      )
    ) {
      return { type: "set_tik_mode", mode: "credit" };
    }
    if (
      /^(?:(?:set|cai)\s+)?(?:che\s+do\s+)?(?:tic?k\s+(?:ban|kieu\s*2|adm|admin|am|tru|debit)|ban\s+tic?k)$/.test(
        lower
      )
    ) {
      return { type: "set_tik_mode", mode: "debit" };
    }
  }

  // 3f. Add PO USD ("@Bot add po 6415", "@bot add po 54,674.00", "@bot add po 6415 26350", "@bot add po 6415*26350")
  //     STRICTLY requires @Bot mention!
  const addPoMatch = ascii.match(/^(?:add\s*po|\+\s*po|nhap\s*po|them\s*po)\s+(\S+)(.*)$/i);
  if (addPoMatch) {
    if (!botMentioned) return null;
    const firstTok = addPoMatch[1];
    const restOriginal = cleaned.slice(cleaned.length - addPoMatch[2].length);
    // Support compact "6415*26350" or "6415x26350"
    const compactPo = firstTok.match(/^([^x*×]+)[x*×]([^x*×]+)$/i);
    if (compactPo) {
      const usdAmount = parsePoUsdAmount(compactPo[1]);
      const inlineRate = parseBeanRateToken(compactPo[2]);
      if (usdAmount !== null && inlineRate !== null) {
        return {
          type: "add_po",
          usdAmount,
          rateOverride: inlineRate,
          note: restOriginal.trim(),
        };
      }
    }
    const usdAmount = parsePoUsdAmount(firstTok);
    if (usdAmount !== null) {
      const { rateOverride, note } = extractInlinePoRateAndNote(restOriginal);
      return { type: "add_po", usdAmount, rateOverride, note };
    }
  }

  // 3g. Sub PO USD (Admin correction: "@Bot tru po 6415") — STRICTLY requires @Bot mention!
  const subPoMatch = ascii.match(/^(?:tru\s*po|-\s*po|sub\s*po)\s+(\S+)(.*)$/i);
  if (subPoMatch) {
    if (!botMentioned) return null;
    const firstTok = subPoMatch[1];
    const restOriginal = cleaned.slice(cleaned.length - subPoMatch[2].length);
    const compactPo = firstTok.match(/^([^x*×]+)[x*×]([^x*×]+)$/i);
    if (compactPo) {
      const usdAmount = parsePoUsdAmount(compactPo[1]);
      const inlineRate = parseBeanRateToken(compactPo[2]);
      if (usdAmount !== null && inlineRate !== null) {
        return {
          type: "sub_po",
          usdAmount,
          rateOverride: inlineRate,
          note: restOriginal.trim(),
        };
      }
    }
    const usdAmount = parsePoUsdAmount(firstTok);
    if (usdAmount !== null) {
      const { rateOverride, note } = extractInlinePoRateAndNote(restOriginal);
      return { type: "sub_po", usdAmount, rateOverride, note };
    }
  }

  // 4. Add KC (sell KC -> customer owes more): "add kc 50k", "+kc 250k", "ban kc 50k", "them kc 50k"
  const addKcMatch = ascii.match(/^(?:add\s*kc|\+\s*kc|ban\s*kc|them\s*kc)\s+(\S+)(.*)$/i);
  if (addKcMatch) {
    const kcAmount = parseVietnameseNumber(addKcMatch[1]);
    if (kcAmount !== null) {
      const restOriginal = cleaned.slice(cleaned.length - addKcMatch[2].length);
      const { rateOverride, note } = extractInlineRateAndNote(restOriginal);
      return { type: "add_kc", kcAmount, rateOverride, note };
    }
  }

  // 5. Sub / Refund KC (reduce debt): "tru kc 50k", "-kc 50k", "hoan kc 50k", "sub kc 50k"
  const subKcMatch = ascii.match(/^(?:tru\s*kc|-\s*kc|hoan\s*kc|sub\s*kc)\s+(\S+)(.*)$/i);
  if (subKcMatch) {
    const kcAmount = parseVietnameseNumber(subKcMatch[1]);
    if (kcAmount !== null) {
      const restOriginal = cleaned.slice(cleaned.length - subKcMatch[2].length);
      const { rateOverride, note } = extractInlineRateAndNote(restOriginal);
      return { type: "sub_kc", kcAmount, rateOverride, note };
    }
  }

  // 5b. Internal BCMS Transfer — STRICTLY requires @Bot mention!
  // Examples:
  //   WITHOUT rate (chỉ chuyển nội bộ, KHÔNG tính tiền):
  //     "@Bot chuyển kc siêu tốc 200k"
  //     "@Hồ Ly chuyển kc siêu tốc 200000"
  //     "@Bot chuyển 200k" (when group has only 1 linked BCMS CTV)
  //   WITH explicit rate (chuyển nội bộ + TÍNH TIỀN theo rate đó):
  //     "@Bot chuyển ctv(Lan Anh) 200k 462"
  //     "@Bot chuyển kc siêu tốc 200k 462"
  //     "@Bot chuyển kc siêu tốc 200000 kc 462"
  //     "@Bot chuyển kc siêu tốc 200k x 462" / "200kx462" / "200k rate 462" / "200k r462"
  const transferMatch = ascii.match(/^chuyen(?:\s+noi\s+bo)?\s+(.+)$/i);
  if (transferMatch) {
    if (!botMentioned) return null;
    const bodyOriginal = cleaned.slice(cleaned.length - transferMatch[1].length).trim();
    const tokens = bodyOriginal.split(/\s+/).filter(Boolean);
    // Strip optional trailing standalone "kc" (e.g. "@Bot chuyển kc siêu tốc 200000 kc")
    if (tokens.length >= 2 && stripDiacritics(tokens[tokens.length - 1]).toLowerCase() === "kc") {
      tokens.pop();
    }

    if (tokens.length >= 1) {
      const lastTok = tokens[tokens.length - 1];
      const prevTok = tokens.length >= 2 ? tokens[tokens.length - 2] : null;
      const lastAscii = stripDiacritics(lastTok).toLowerCase();

      // 5b-1. Compact tail "... <kcAmount>x<rate>" / "... <kcAmount>*<rate>" (e.g. "... 200kx462")
      const compactMul = lastAscii.match(/^([^\s*x×]+)[*x×](\d+(?:[.,]\d+)?)(?:vnd|d)?$/i);
      if (compactMul) {
        const kcVal = parseVietnameseNumber(compactMul[1]);
        const rateVal = parseKcRate(compactMul[2]);
        if (kcVal !== null && rateVal !== null && rateVal >= 50 && rateVal <= 10_000) {
          return {
            type: "internal_transfer",
            ctvQuery: tokens.slice(0, -1).join(" ").trim(),
            kcAmount: kcVal,
            rateOverride: rateVal,
          };
        }
      }

      const lastIsBareRateCandidate =
        /^\d+(?:[.,]\d+)?(?:vnd|d)?$/i.test(lastAscii) && !/^0\d+/.test(lastAscii);
      const lastIsPrefixedRate = /^r(?:ate)?(\d+(?:[.,]\d+)?)$/i.exec(lastAscii);

      // 5b-2. Explicit "... <kcAmount> (kc|rate|gia|x|*|×) <rateOverride>" (e.g. "... 200k kc 462", "... 200k x 462")
      if (
        tokens.length >= 3 &&
        /^(?:kc|rate|gia|x|\*|×)$/i.test(stripDiacritics(tokens[tokens.length - 2])) &&
        (lastIsBareRateCandidate || Boolean(lastIsPrefixedRate))
      ) {
        const rateRaw = lastIsPrefixedRate ? lastIsPrefixedRate[1] : lastTok;
        const rateVal = parseKcRate(rateRaw);
        const kcVal = parseVietnameseNumber(tokens[tokens.length - 3]);
        if (rateVal !== null && rateVal >= 50 && rateVal <= 10_000 && kcVal !== null) {
          return {
            type: "internal_transfer",
            ctvQuery: tokens.slice(0, -3).join(" ").trim(),
            kcAmount: kcVal,
            rateOverride: rateVal,
          };
        }
      }

      // 5b-3. Prefixed rate "... <kcAmount> r462" / "... <kcAmount> rate462"
      if (prevTok && lastIsPrefixedRate) {
        const rateVal = parseKcRate(lastIsPrefixedRate[1]);
        const prevAmount = parseVietnameseNumber(prevTok);
        if (rateVal !== null && rateVal >= 50 && rateVal <= 10_000 && prevAmount !== null) {
          return {
            type: "internal_transfer",
            ctvQuery: tokens.slice(0, -2).join(" ").trim(),
            kcAmount: prevAmount,
            rateOverride: rateVal,
          };
        }
      }

      // 5b-4. 2-trailing-number form: "... <kcAmount> <rateOverride>" (e.g. "... 200k 462" or "... 200000 462")
      if (prevTok && lastIsBareRateCandidate) {
        const rateVal = parseKcRate(lastTok);
        const prevAmount = parseVietnameseNumber(prevTok);
        const prevHasUnit = /[km]|tr|trieu|kc$/i.test(stripDiacritics(prevTok));
        if (
          rateVal !== null &&
          rateVal >= 50 &&
          rateVal <= 10_000 &&
          prevAmount !== null &&
          (prevHasUnit || prevAmount >= 1_000)
        ) {
          const queryTokens = tokens.slice(0, -2);
          return {
            type: "internal_transfer",
            ctvQuery: queryTokens.join(" ").trim(),
            kcAmount: prevAmount,
            rateOverride: rateVal,
          };
        }
      }

      // 5b-5. Standard 1-trailing-number form (NO rate -> zero billing!): "... <kcAmount>"
      const kcVal = parseVietnameseNumber(lastTok);
      if (kcVal !== null) {
        return {
          type: "internal_transfer",
          ctvQuery: tokens.slice(0, -1).join(" ").trim(),
          kcAmount: kcVal,
          rateOverride: null,
        };
      }
    }
  }

  // 6. Set opening debt / credit balance — STRICTLY requires @Bot mention!
  // Examples: "@Bot Dư 23000000", "@Bot set dư 23tr", "@Bot nợ 50000000", "@Bot set nợ 50tr"
  const setNoMatch = ascii.match(/^(?:(?:set\s+)?no|no\s+cu)\s+([+-]?\S+)(.*)$/i);
  if (setNoMatch) {
    if (!botMentioned) return null;
    const rawToken = setNoMatch[1];
    const unsignedToken = rawToken.replace(/^[+-]/, "");
    const amount = parseVietnameseNumber(unsignedToken, true);
    if (amount !== null) {
      const note = cleaned.slice(cleaned.length - setNoMatch[2].length).trim();
      return {
        type: "set_balance",
        mode: "debt",
        targetBalance: amount === 0 ? 0 : -amount,
        absoluteAmount: amount,
        note,
      };
    }
  }

  const setDuMatch = ascii.match(/^(?:(?:set\s+)?du)\s+([+-]?\S+)(.*)$/i);
  if (setDuMatch) {
    if (!botMentioned) return null;
    const rawToken = setDuMatch[1];
    const unsignedToken = rawToken.replace(/^[+-]/, "");
    const amount = parseVietnameseNumber(unsignedToken, true);
    if (amount !== null) {
      const note = cleaned.slice(cleaned.length - setDuMatch[2].length).trim();
      return {
        type: "set_balance",
        mode: "credit",
        targetBalance: amount,
        absoluteAmount: amount,
        note,
      };
    }
  }

  // 7. Manual Credit (customer paid VND): "ck 50tr", "nhan 50tr", "cong 50tr", "+50tr"
  const creditMatch = ascii.match(/^(?:ck|nhan(?:\s+tien)?|cong(?:\s+tien)?|tra(?:\s+tien)?)\s+(\S+)(.*)$/i);
  if (creditMatch) {
    const amount = parseVietnameseNumber(creditMatch[1]);
    if (amount !== null) {
      const note = cleaned.slice(cleaned.length - creditMatch[2].length).trim();
      return { type: "manual_credit", amount, note };
    }
  }

  const plusMoneyMatch = ascii.match(/^\+\s*(\S+)(.*)$/);
  if (plusMoneyMatch) {
    const token = plusMoneyMatch[1];
    const amount = parseVietnameseNumber(token);
    // Avoid false positives like "+1" reaction in chat: require >= 1000 VND
    if (amount !== null && amount >= 1_000) {
      const note = cleaned.slice(cleaned.length - plusMoneyMatch[2].length).trim();
      return { type: "manual_credit", amount, note };
    }
  }

  // 8. Manual Debit (extra VND owed): "tru tien 5tr", "no them 5tr", "-5tr"
  const debitMatch = ascii.match(/^(?:tru\s+tien|no\s+them)\s+(\S+)(.*)$/i);
  if (debitMatch) {
    const amount = parseVietnameseNumber(debitMatch[1]);
    if (amount !== null) {
      const note = cleaned.slice(cleaned.length - debitMatch[2].length).trim();
      return { type: "manual_debit", amount, note };
    }
  }

  const minusMoneyMatch = ascii.match(/^-\s*(\S+)(.*)$/);
  if (minusMoneyMatch) {
    const token = minusMoneyMatch[1];
    const amount = parseVietnameseNumber(token);
    if (amount !== null && amount >= 1_000) {
      const note = cleaned.slice(cleaned.length - minusMoneyMatch[2].length).trim();
      return { type: "manual_debit", amount, note };
    }
  }

  // 9. Check current debt
  if (/^(no|check no|cong no|xem no|so du)$/.test(lower)) {
    return { type: "check_debt" };
  }

  // 10. History
  const historyMatch = lower.match(/^(?:lich su|ls)(?:\s+(\d+))?$/);
  if (historyMatch) {
    const parsedLimit = historyMatch[1] ? Number.parseInt(historyMatch[1], 10) : 10;
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 25) : 10;
    return { type: "history", limit };
  }

  // 11. Daily report / Chốt sổ
  if (/^(chot ngay|chot so|bao cao)$/.test(lower)) {
    return { type: "daily_report" };
  }

  // 12. Undo latest ledger entry
  if (/^(undo|hoan tac)$/.test(lower)) {
    return { type: "undo" };
  }

  // 12b. Approve pending BCMS order alerted in this exact group:
  //      "ok add", "OK add", "okadd", "ok add kc",
  //      "ok add 465", "ok add 465.5", "ok add rate 465", "ok add r465", "ok add x465",
  //      "ok add 5355200", "ok add #5355200 465", "ok add 465 #5355200"
  const okAddMatch = lower.match(/^ok\s*add(?:\s+kc)?(?:\s+(.+))?$/i);
  if (okAddMatch) {
    const rest = (okAddMatch[1] || "").trim();
    if (!rest) {
      return { type: "approve_bcms_order", requestId: null, rateOverride: null };
    }
    const rawTokens = rest.split(/\s+/).filter(Boolean);
    let requestId: string | null = null;
    let rateOverride: number | null = null;
    let valid = true;

    for (const tok of rawTokens) {
      if (/^(?:rate|gia|x|\*|×)$/i.test(tok)) continue;

      const explicitId = tok.match(/^#(\d{5,10})$/);
      if (explicitId && !requestId) {
        requestId = explicitId[1];
        continue;
      }

      const prefixedRate = tok.match(/^(?:r|rate|x|\*|×)(\d+(?:[.,]\d+)?)$/i);
      if (prefixedRate && rateOverride === null) {
        const r = parseKcRate(prefixedRate[1]);
        if (r !== null && r <= 50_000) {
          rateOverride = r;
          continue;
        }
      }

      // Bare 6-10 digit integer without decimal -> BCMS order request ID (e.g. "5355200")
      if (/^\d{6,10}$/.test(tok) && !requestId) {
        requestId = tok;
        continue;
      }

      // Rate value (e.g. "465", "465.5", "465,5", "500")
      if (/^\d+(?:[.,]\d+)?(?:vnd|d)?$/i.test(tok) && !/^0\d+/.test(tok) && rateOverride === null) {
        const r = parseKcRate(tok);
        if (r !== null && r <= 50_000) {
          rateOverride = r;
          continue;
        }
      }

      valid = false;
      break;
    }

    if (valid && (requestId !== null || rateOverride !== null)) {
      return { type: "approve_bcms_order", requestId, rateOverride };
    }
  }

  // 13. Approve pending bill: "duyet B1234", "ok B1234"
  const approveMatch = ascii.match(/^(?:duyet|ok)\s+#?([a-z]\d{3,6})$/i);
  if (approveMatch) {
    return { type: "approve_bill", code: approveMatch[1].toUpperCase() };
  }

  // 14. Cancel / Delete entry or reject bill: "xoa K1234", "huy B1234"
  const cancelMatch = ascii.match(/^(?:xoa|huy)\s+#?([a-z]\d{3,6})$/i);
  if (cancelMatch) {
    return { type: "cancel_code", code: cancelMatch[1].toUpperCase() };
  }

  // 15. General @Bot quick balance adjustment with custom label/note across ALL groups:
  //     "@Bot abc 10000000"  -> +10,000,000 đ (manual_credit, note: "abc")
  //     "@Bot abc -10000000" -> -10,000,000 đ (manual_debit, note: "abc")
  //     "@Bot thưởng lễ 5tr" / "@Bot phí ship -50k" / "@Bot abc +10tr" / "@Bot abc - 10tr"
  // STRICT guardrails:
  //   - Requires explicit @Bot mention (`botMentioned === true`).
  //   - Never steals reserved command prefixes (e.g. "@Bot rate 469", "@Bot chuyển ...").
  //   - Rejects leading-zero numbers (phone numbers / bank STKs like "0917737282"), "kc" suffix, and amounts < 1,000 đ.
  if (botMentioned) {
    const labeledMoneyMatch = ascii.match(/^(.+?)\s+([+-])?\s*([^\s+-]+)$/);
    if (labeledMoneyMatch) {
      const labelAscii = labeledMoneyMatch[1].trim();
      const sign = labeledMoneyMatch[2] || "+";
      const rawAmountToken = labeledMoneyMatch[3].trim();
      const labelLower = labelAscii.toLowerCase();

      const isReservedPrefix =
        /^(?:(?:set\s+)?rate|gia|add\s*kc|tru\s*kc|ban\s*kc|them\s*kc|hoan\s*kc|sub\s*kc|add\s*po|tru\s*po|nhap\s*po|them\s*po|sub\s*po|chuyen|set\s+(?:no|du)|no\s+cu|duyet|xoa|huy|ok|ls|lich\s*su|stk|so\s*tk|qr)\b/.test(
          labelLower
        );
      const isLeadingZeroPhoneOrStk = /^0\d+$/.test(rawAmountToken);
      const hasKcSuffix = /kc$/i.test(rawAmountToken);
      const wordCount = labelAscii.split(/\s+/).filter(Boolean).length;

      if (
        !isReservedPrefix &&
        !isLeadingZeroPhoneOrStk &&
        !hasKcSuffix &&
        labelAscii.length >= 1 &&
        labelAscii.length <= 80 &&
        wordCount <= 12
      ) {
        const amount = parseVietnameseNumber(rawAmountToken);
        if (amount !== null && amount >= 1_000) {
          const tailLen = labeledMoneyMatch[0].length - labeledMoneyMatch[1].length;
          const noteOriginal = cleaned.slice(0, cleaned.length - tailLen).trim();
          if (sign === "-") {
            return { type: "manual_debit", amount, note: noteOriginal };
          }
          return { type: "manual_credit", amount, note: noteOriginal };
        }
      }
    }
  }

  return null;
}

function isValidDapThuLabel(label: string): boolean {
  if (!label || label.length > 60) return false;
  if (/^[@/!]/.test(label) || label.includes("?") || /https?:\/\//i.test(label)) return false;
  if (label.split(/\s+/).length > 6) return false;
  const labelAscii = stripDiacritics(label).toLowerCase();
  if (/^(?:tik|tick)$/i.test(labelAscii)) return false; // Reserved strictly for 2-line Nạp xu Tik ("Tik\n10k")
  if (
    /^(?:add\s*kc|tru\s*kc|rate\b|set\s*rate|chuyen\b|duyet\b|xoa\b|huy\b|bao\s*cao|stk\b|so\s*tk\b|ngan\s*hang\b|nh\b|cong\s*tien|tru\s*tien|ck\b|qr\b)/.test(
      labelAscii
    )
  ) {
    return false;
  }
  return true;
}

function parseDapThuQtyToken(rawToken: string): { qty: number; hasUnit: boolean } | null {
  const tok = stripDiacritics(rawToken).toLowerCase().trim();
  if (!tok || /\s/.test(tok)) return null;
  if (/^[+-]/.test(tok)) return null;
  if (/^0\d+/.test(tok)) return null; // reject phone numbers / STKs (while allowing "0.5k" / "0,5k")
  if (/(?:kc|vnd|d|tr|trieu|\$|do|usd)$/i.test(tok)) return null;
  // STRICT 100% rule: Đập thụ quantity MUST explicitly include "k" suffix
  // (e.g. "10k", "80k", "2.5k", "2,5k", "12k5"). Plain numbers like "80000" or "10,000"
  // are ALWAYS rejected so notes like "ID: 755695921\n80000" are never miscounted as Đập thụ!
  if (!/^(?:\d+(?:[.,]\d+)?k|\d+k\d+)$/i.test(tok)) return null;
  const qty = parseVietnameseNumber(tok);
  if (qty === null || qty <= 0 || qty > 100_000_000) return null;
  return { qty, hasUnit: true };
}

function parseDapThuInlineRateToken(rawToken: string): number | null {
  const tok = stripDiacritics(rawToken).toLowerCase().trim();
  if (!tok || /\s/.test(tok)) return null;
  if (/^0\d+/.test(tok)) return null;
  if (!/^\d+(?:[.,]\d{1,3})?$/.test(tok)) return null;
  const num = Number(tok.replace(",", "."));
  if (!Number.isFinite(num) || num < 50 || num > 10_000) return null;
  return num;
}

function parseQtyAndOptionalRateTokens(
  rawSegment: string,
  requireInlineRate: boolean
): { qty: number; hasUnit: boolean; rateOverride?: number } | null {
  const cleanSeg = rawSegment.normalize("NFC").replace(/\s+/g, " ").trim();
  if (!cleanSeg) return null;

  // Support compact multiplication like "10k*320" or "10kx320"
  const compactMul = cleanSeg.match(/^([^\s*x×]+)\s*[*x×]\s*([^\s*x×]+)$/i);
  if (compactMul) {
    const qtyInfo = parseDapThuQtyToken(compactMul[1]);
    const rate = parseDapThuInlineRateToken(compactMul[2]);
    if (qtyInfo && rate !== null) {
      return { qty: qtyInfo.qty, hasUnit: qtyInfo.hasUnit, rateOverride: rate };
    }
    return null;
  }

  const parts = cleanSeg.split(/\s+/).filter(Boolean);
  // Strip optional trailing "thu"/"thụ"
  if (parts.length >= 2 && stripDiacritics(parts[parts.length - 1]).toLowerCase() === "thu") {
    parts.pop();
  }

  // Case A: single quantity token (e.g. "10k" or "10,000")
  if (parts.length === 1) {
    if (requireInlineRate) return null;
    const qtyInfo = parseDapThuQtyToken(parts[0]);
    if (!qtyInfo) return null;
    return { qty: qtyInfo.qty, hasUnit: qtyInfo.hasUnit };
  }

  // Case B: "<qty> <rate>" (e.g. "10k 320" or "10,000 320.5")
  if (parts.length === 2) {
    const qtyInfo = parseDapThuQtyToken(parts[0]);
    const rate = parseDapThuInlineRateToken(parts[1]);
    if (qtyInfo && rate !== null) {
      return { qty: qtyInfo.qty, hasUnit: qtyInfo.hasUnit, rateOverride: rate };
    }
    return null;
  }

  // Case C: "<qty> x|*|rate|gia|thu <rate>" (e.g. "10k x 320", "10k rate 320")
  if (parts.length === 3) {
    const mid = stripDiacritics(parts[1]).toLowerCase();
    if (/^(?:x|\*|×|rate|gia|thu)$/.test(mid)) {
      const qtyInfo = parseDapThuQtyToken(parts[0]);
      const rate = parseDapThuInlineRateToken(parts[2]);
      if (qtyInfo && rate !== null) {
        return { qty: qtyInfo.qty, hasUnit: qtyInfo.hasUnit, rateOverride: rate };
      }
    }
  }

  return null;
}

/**
 * Parses a "Đập thụ" message in Thụ groups:
 *  - 2 lines without inline rate (uses group's configured thuRate):
 *      abc
 *      10k
 *  - 2 lines WITH inline rate (no need to set group rate first!):
 *      abc
 *      10k 320
 *  - 1 line WITH explicit inline rate (no need to set group rate first!):
 *      abc 10k 320
 *  - 3 lines WITH inline rate:
 *      abc
 *      10k
 *      320
 * Strictly rejects 1-line messages WITHOUT inline rate ("abc 10k"), commands, phone/STK numbers, and KC/VND suffixes.
 */
export function parseDapThuMessage(
  rawText: string
): { label: string; thuAmount: number; rateOverride?: number } | null {
  if (!rawText || !rawText.trim()) return null;

  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Form 1: 2 lines -> "<label>\n<qty>" OR "<label>\n<qty> <rate>"
  if (lines.length === 2) {
    const line1 = lines[0].normalize("NFC").replace(/\s+/g, " ").trim();
    if (!isValidDapThuLabel(line1)) return null;
    const parsedLine2 = parseQtyAndOptionalRateTokens(lines[1], false);
    if (!parsedLine2) return null;
    return parsedLine2.rateOverride !== undefined
      ? { label: line1, thuAmount: parsedLine2.qty, rateOverride: parsedLine2.rateOverride }
      : { label: line1, thuAmount: parsedLine2.qty };
  }

  // Form 2: 3 lines -> "<label>\n<qty>\n<rate>"
  if (lines.length === 3) {
    const line1 = lines[0].normalize("NFC").replace(/\s+/g, " ").trim();
    if (!isValidDapThuLabel(line1)) return null;
    const qtySeg = parseQtyAndOptionalRateTokens(lines[1], false);
    const rate = parseDapThuInlineRateToken(lines[2]);
    if (!qtySeg || qtySeg.rateOverride !== undefined || rate === null) return null;
    return { label: line1, thuAmount: qtySeg.qty, rateOverride: rate };
  }

  // Form 3: 1 line WITH explicit inline rate -> "<label> <qty> [x|*|rate] <rate>" (e.g. "abc 10k 320")
  if (lines.length === 1) {
    const clean = lines[0].normalize("NFC").replace(/\s+/g, " ").trim();
    const tokens = clean.split(/\s+/).filter(Boolean);
    if (tokens.length < 2) return null;

    // 3a. Compact tail "<label> <qty>*<rate>" / "<label> <qty>x<rate>" (e.g. "abc 10kx320")
    const lastTok = tokens[tokens.length - 1];
    const compactTail = parseQtyAndOptionalRateTokens(lastTok, true);
    if (compactTail && compactTail.rateOverride !== undefined && tokens.length >= 2) {
      const label = tokens.slice(0, -1).join(" ").trim();
      if (isValidDapThuLabel(label) && (compactTail.hasUnit || compactTail.qty >= 100)) {
        return { label, thuAmount: compactTail.qty, rateOverride: compactTail.rateOverride };
      }
    }

    // 3b. "<label> <qty> x|*|rate|gia <rate>" (4+ tokens)
    if (tokens.length >= 4) {
      const tail3 = tokens.slice(-3).join(" ");
      const parsed3 = parseQtyAndOptionalRateTokens(tail3, true);
      if (parsed3 && parsed3.rateOverride !== undefined && (parsed3.hasUnit || parsed3.qty >= 100)) {
        const label = tokens.slice(0, -3).join(" ").trim();
        if (isValidDapThuLabel(label)) {
          return { label, thuAmount: parsed3.qty, rateOverride: parsed3.rateOverride };
        }
      }
    }

    // 3c. "<label> <qty> <rate>" (3+ tokens, e.g. "abc 10k 320" or "Be Nhi 10000 320")
    if (tokens.length >= 3) {
      const tail2 = tokens.slice(-2).join(" ");
      const parsed2 = parseQtyAndOptionalRateTokens(tail2, true);
      if (parsed2 && parsed2.rateOverride !== undefined && (parsed2.hasUnit || parsed2.qty >= 100)) {
        const label = tokens.slice(0, -2).join(" ").trim();
        if (isValidDapThuLabel(label)) {
          return { label, thuAmount: parsed2.qty, rateOverride: parsed2.rateOverride };
        }
      }
    }
  }

  return null;
}

function parseNapTikQtyToken(rawToken: string): number | null {
  let tok = stripDiacritics(rawToken).toLowerCase().trim();
  if (!tok) return null;
  // Allow optional trailing "xu" (e.g. "10345 xu" / "10345xu")
  tok = tok.replace(/\s*xu$/i, "").trim();
  if (!tok || /\s/.test(tok)) return null;
  if (/^[+-]/.test(tok)) return null;
  if (/^0\d+/.test(tok)) return null; // reject phone numbers / STKs (while allowing "0.5k" / "0,5k")
  if (/(?:kc|vnd|d|tr|trieu|\$|do|usd)$/i.test(tok)) return null;

  // Accepts BOTH "k" shorthand ("10k", "2.5k", "2,5k", "10k5") AND plain/thousands-separated xu integers ("10345", "10.345", "10,345")
  const isValidShape =
    /^(?:\d+(?:[.,]\d+)?k|\d+k\d+)$/i.test(tok) ||
    /^\d{1,3}(?:[.,]\d{3})+$/.test(tok) ||
    /^\d+$/.test(tok);
  if (!isValidShape) return null;

  const qty = parseVietnameseNumber(tok);
  if (qty === null || qty <= 0 || qty > 100_000_000) return null;
  return qty;
}

/**
 * Strictly parses the 2-line Nạp xu Tik message:
 *   Tik        or   Tik
 *   10k             10345
 * Rules:
 *  - MUST have exactly 2 non-empty lines (1-line "Tik 10k" or "Tik 10345" is strictly rejected).
 *  - Line 1 MUST be "Tik" (or "Tick", case-insensitive).
 *  - Line 2 accepts BOTH "k" shorthand ("10k", "2.5k", "10k5") AND plain xu integers ("10345", "10.345", "10,345", "10345 xu").
 *    (Unlike Đập thụ, line 1 is strictly "Tik" so plain xu integers are 100% safe!)
 */
export function parseNapTikMessage(rawText: string): { tikAmount: number } | null {
  if (!rawText || !rawText.trim()) return null;

  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length !== 2) return null;

  const line1 = stripDiacritics(lines[0]).toLowerCase().trim();
  if (!/^(?:tik|tick)$/.test(line1)) return null;

  const tikAmount = parseNapTikQtyToken(lines[1]);
  if (tikAmount === null) return null;

  return { tikAmount };
}
