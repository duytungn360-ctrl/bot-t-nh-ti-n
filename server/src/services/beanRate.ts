import type { BeanRateTier } from "../types.js";
import { formatNumber, formatVnd } from "./format.js";

export const DEFAULT_BEAN_RATE_TIERS: BeanRateTier[] = [
  {
    minUsd: 0,
    maxUsd: 100,
    minInclusive: false,
    maxInclusive: false,
    rateVnd: 25_000,
    label: "Dưới 100 đô",
  },
  {
    minUsd: 100,
    maxUsd: 500,
    minInclusive: true,
    maxInclusive: false,
    rateVnd: 25_950,
    label: "100 -> 500 đô",
  },
  {
    minUsd: 500,
    maxUsd: 1_000,
    minInclusive: true,
    maxInclusive: false,
    rateVnd: 26_050,
    label: "500 -> 1k đô",
  },
  {
    minUsd: 1_000,
    maxUsd: 2_000,
    minInclusive: true,
    maxInclusive: false,
    rateVnd: 26_150,
    label: "1k -> 2k đô",
  },
  {
    minUsd: 2_000,
    maxUsd: null,
    minInclusive: true,
    maxInclusive: false,
    rateVnd: 26_250,
    label: "Trên 2k đô",
  },
];

function stripDiacritics(input: string): string {
  return input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D");
}

/**
 * Normalizes a USD->VND bean rate:
 *   "25" -> 25000
 *   "25.95" / "25,95" -> 25950
 *   "25000" / "25,000" / "25.000" / "25k" -> 25000
 */
export function parseBeanRateToken(rawToken: string): number | null {
  const cleaned = rawToken
    .trim()
    .toLowerCase()
    .replace(/(vnd|vnđ|đ|d)$/i, "")
    .trim();
  if (!cleaned) return null;

  // Compact k shorthand: "25k", "25.95k", "25k95"
  const compactK = cleaned.match(/^(\d+)k(\d+)$/i);
  if (compactK) {
    const whole = Number(compactK[1]);
    const fracStr = compactK[2];
    const val = Math.round((whole + Number(fracStr) / Math.pow(10, fracStr.length)) * 1000);
    return val >= 10_000 && val <= 100_000 ? val : null;
  }

  const withK = cleaned.match(/^(\d+(?:[.,]\d+)?)k$/i);
  if (withK) {
    const num = Number(withK[1].replace(",", "."));
    const val = Math.round(num * 1000);
    return Number.isFinite(val) && val >= 10_000 && val <= 100_000 ? val : null;
  }

  // Thousands-separated VND integer: "25,000" or "25.950"
  if (/^\d{2}[.,]\d{3}$/.test(cleaned)) {
    const val = Number(cleaned.replace(/[.,]/g, ""));
    return val >= 10_000 && val <= 100_000 ? val : null;
  }

  // Plain number: either short thousands ("25", "25.95", "26,25") OR full VND ("25000", "25950")
  if (/^\d+(?:[.,]\d+)?$/.test(cleaned)) {
    const num = Number(cleaned.replace(",", "."));
    if (!Number.isFinite(num) || num <= 0) return null;
    const vnd = num < 1000 ? Math.round(num * 1000) : Math.round(num);
    return vnd >= 10_000 && vnd <= 100_000 ? vnd : null;
  }

  return null;
}

function parseUsdThreshold(rawToken: string): number | null {
  const cleaned = rawToken
    .trim()
    .toLowerCase()
    .replace(/^\$/, "")
    .replace(/(usd|do|đô|\$)$/i, "")
    .trim();
  if (!cleaned) return null;

  const withK = cleaned.match(/^(\d+(?:[.,]\d+)?)k$/i);
  if (withK) {
    const num = Number(withK[1].replace(",", "."));
    return Number.isFinite(num) && num > 0 ? Math.round(num * 1000) : null;
  }

  if (/^\d{1,3}(?:[.,]\d{3})+$/.test(cleaned)) {
    const num = Number(cleaned.replace(/[.,]/g, ""));
    return Number.isFinite(num) && num > 0 ? num : null;
  }

  if (/^\d+(?:[.,]\d+)?$/.test(cleaned)) {
    const num = Number(cleaned.replace(",", "."));
    return Number.isFinite(num) && num > 0 ? num : null;
  }

  return null;
}

/**
 * Parses a multi-line Vietnamese tiered bean withdrawal rate table, e.g.:
 *   🌸Em gửi bảng rút đậu ạ 🌸
 *   Dưới 100 đô 25
 *    100 -> 500 đô 25.95
 *   500 -> 1k đô 26.05
 *   1k -> 2k đô 26.15
 *   Trên 2k 26.25
 *
 * Boundary rule (per user spec: "100 đô là 25950"):
 *   - "Dưới X"   => 0 < usd < X
 *   - "A -> B"   => A <= usd < B
 *   - "Trên Z"   => usd >= Z
 */
export function parseBeanRateTiersMessage(rawText: string): BeanRateTier[] | null {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;

  const tiers: BeanRateTier[] = [];

  for (const originalLine of lines) {
    // Strip leading bullets / emojis while preserving arrows, numbers, $, <, >, Vietnamese text
    const ascii = stripDiacritics(originalLine)
      .replace(/[^\w\s.,$<>→\-–—~=:]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    if (!ascii) continue;

    // 1. "Dưới 100 đô 25" / "< 100$ 25000"
    const underMatch = ascii.match(
      /^(?:duoi|<=?)\s*(\$?\d+(?:[.,]\d+)?k?)\s*(?:do|\$|usd)?\s*[:=\-]?\s*(\d+(?:[.,]\d+)?k?(?:vnd|d)?)$/i
    );
    if (underMatch) {
      const maxUsd = parseUsdThreshold(underMatch[1]);
      const rateVnd = parseBeanRateToken(underMatch[2]);
      if (maxUsd !== null && rateVnd !== null) {
        tiers.push({
          minUsd: 0,
          maxUsd,
          minInclusive: false,
          maxInclusive: false,
          rateVnd,
          label: `Dưới ${formatUsdAmount(maxUsd)} đô`,
        });
        continue;
      }
    }

    // 2. "100 -> 500 đô 25.95" / "500 - 1k đô 26.05" / "1k đến 2k 26.15"
    const rangeMatch = ascii.match(
      /^(\$?\d+(?:[.,]\d+)?k?)\s*(?:do|\$|usd)?\s*(?:->|=>|→|–|—|-|~|den|toi)\s*(\$?\d+(?:[.,]\d+)?k?)\s*(?:do|\$|usd)?\s*[:=\-]?\s*(\d+(?:[.,]\d+)?k?(?:vnd|d)?)$/i
    );
    if (rangeMatch) {
      const minUsd = parseUsdThreshold(rangeMatch[1]);
      const maxUsd = parseUsdThreshold(rangeMatch[2]);
      const rateVnd = parseBeanRateToken(rangeMatch[3]);
      if (minUsd !== null && maxUsd !== null && maxUsd > minUsd && rateVnd !== null) {
        tiers.push({
          minUsd,
          maxUsd,
          minInclusive: true,
          maxInclusive: false,
          rateVnd,
          label: `${formatUsdAmount(minUsd)} -> ${formatUsdAmount(maxUsd)} đô`,
        });
        continue;
      }
    }

    // 3. "Trên 2k 26.25" / ">= 2000 đô 26250" / "Từ 2k đô trở lên 26.25"
    const overMatch = ascii.match(
      /^(?:tren|tu|>=?)\s*(\$?\d+(?:[.,]\d+)?k?)\s*(?:do|\$|usd)?(?:\s+tro\s+len)?\s*[:=\-]?\s*(\d+(?:[.,]\d+)?k?(?:vnd|d)?)$/i
    );
    if (overMatch) {
      const minUsd = parseUsdThreshold(overMatch[1]);
      const rateVnd = parseBeanRateToken(overMatch[2]);
      if (minUsd !== null && rateVnd !== null) {
        tiers.push({
          minUsd,
          maxUsd: null,
          minInclusive: true,
          maxInclusive: false,
          rateVnd,
          label: `Trên ${formatUsdAmount(minUsd)} đô`,
        });
        continue;
      }
    }
  }

  // Require at least 2 valid tier lines so single-line casual chat never triggers a rate table update
  if (tiers.length < 2) return null;

  // Sort ascending by minUsd, then maxUsd
  tiers.sort((a, b) => {
    if (a.minUsd !== b.minUsd) return a.minUsd - b.minUsd;
    return (a.maxUsd ?? Number.POSITIVE_INFINITY) - (b.maxUsd ?? Number.POSITIVE_INFINITY);
  });

  return tiers;
}

function matchesTier(usd: number, tier: BeanRateTier): boolean {
  const minOk = tier.minInclusive ? usd >= tier.minUsd : usd > tier.minUsd;
  if (!minOk) return false;
  if (tier.maxUsd === null) return true;
  return tier.maxInclusive ? usd <= tier.maxUsd : usd < tier.maxUsd;
}

export function resolveBeanRateForUsd(
  usdAmount: number,
  options: {
    groupBeanRate?: number | null;
    groupBeanRateTiers?: BeanRateTier[] | null;
    defaultTiers?: BeanRateTier[] | null;
  }
): {
  rateVnd: number;
  source: "group_tiers" | "group_flat" | "global_tiers";
  tierLabel?: string;
} | null {
  if (!Number.isFinite(usdAmount) || usdAmount <= 0) return null;

  // 1. Group-specific tiered table takes highest precedence
  if (Array.isArray(options.groupBeanRateTiers) && options.groupBeanRateTiers.length > 0) {
    const hit = options.groupBeanRateTiers.find((t) => matchesTier(usdAmount, t));
    if (hit) {
      return { rateVnd: hit.rateVnd, source: "group_tiers", tierLabel: hit.label };
    }
    // Boundary safety fallback: pick closest upper/lower tier if user left a gap
    const sorted = [...options.groupBeanRateTiers].sort((a, b) => a.minUsd - b.minUsd);
    const fallback = sorted.filter((t) => usdAmount >= t.minUsd).pop() ?? sorted[0];
    if (fallback) {
      return { rateVnd: fallback.rateVnd, source: "group_tiers", tierLabel: fallback.label };
    }
  }

  // 2. Group-specific flat bean rate ("@Bot rate đậu 25000")
  if (options.groupBeanRate && options.groupBeanRate > 0) {
    return { rateVnd: Math.round(options.groupBeanRate), source: "group_flat" };
  }

  // 3. Global default tiered table
  const defaults =
    Array.isArray(options.defaultTiers) && options.defaultTiers.length > 0
      ? options.defaultTiers
      : DEFAULT_BEAN_RATE_TIERS;
  const hitDefault = defaults.find((t) => matchesTier(usdAmount, t));
  if (hitDefault) {
    return { rateVnd: hitDefault.rateVnd, source: "global_tiers", tierLabel: hitDefault.label };
  }
  const sortedDef = [...defaults].sort((a, b) => a.minUsd - b.minUsd);
  const fallbackDef = sortedDef.filter((t) => usdAmount >= t.minUsd).pop() ?? sortedDef[0];
  return fallbackDef
    ? { rateVnd: fallbackDef.rateVnd, source: "global_tiers", tierLabel: fallbackDef.label }
    : null;
}

export function formatUsdAmount(usd: number): string {
  const clean = Number(usd.toFixed(2));
  if (Number.isInteger(clean)) {
    return formatNumber(clean);
  }
  const [intPart, fracPart] = clean.toString().split(".");
  return `${formatNumber(Number(intPart))}.${fracPart}`;
}

export function formatBeanRateTiersLines(tiers: BeanRateTier[]): string[] {
  return tiers.map((t) => {
    const range =
      t.label ||
      (t.minUsd === 0 && t.maxUsd !== null
        ? `Dưới ${formatUsdAmount(t.maxUsd)} đô`
        : t.maxUsd === null
          ? `Từ ${formatUsdAmount(t.minUsd)} đô trở lên`
          : `${formatUsdAmount(t.minUsd)} -> ${formatUsdAmount(t.maxUsd)} đô`);
    return `• ${range}: ${formatNumber(t.rateVnd)} đ/đô`;
  });
}

/**
 * Formats balance line specifically matching the user's bean withdrawal format:
 *   balance > 0  -> "Dư: 575,000 đ"
 *   balance == 0 -> "Còn nợ: 0 đ (Đã hết nợ)"
 *   balance < 0  -> "Còn nợ: -10,000,000 đ"
 */
export function formatBeanWithdrawBalanceLine(balance: number): string {
  const rounded = Math.round(balance);
  if (rounded > 0) return `Dư: ${formatVnd(rounded)}`;
  if (rounded === 0) return "Còn nợ: 0 đ (Đã hết nợ)";
  return `Còn nợ: ${formatVnd(rounded)}`;
}
