/**
 * Formats integer numbers with comma thousands separator matching the user's exact style:
 *   250000 -> "250,000"
 *   -117000000 -> "-117,000,000"
 */
export function formatNumber(n: number): string {
  const rounded = Math.round(n);
  const sign = rounded < 0 ? "-" : "";
  const abs = Math.abs(rounded);
  return sign + abs.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Formats integer numbers with dot thousands separator (e.g. 23000000 -> "23.000.000").
 */
export function formatDotNumber(n: number): string {
  const rounded = Math.round(n);
  const sign = rounded < 0 ? "-" : "";
  const abs = Math.abs(rounded);
  return sign + abs.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

/**
 * Formats VND currency with space + đ, matching:
 *   -117000000 -> "-117,000,000 đ"
 *   50000000 -> "50,000,000 đ"
 */
export function formatVnd(amount: number): string {
  return `${formatNumber(amount)} đ`;
}

/**
 * Formats signed VND delta:
 *   +50000000 -> "+50,000,000 đ"
 *   -117000000 -> "-117,000,000 đ"
 */
export function formatSignedVnd(delta: number): string {
  const rounded = Math.round(delta);
  if (rounded > 0) return `+${formatNumber(rounded)} đ`;
  return `${formatNumber(rounded)} đ`;
}

/**
 * Formats rate cleanly (integer or trimmed decimal):
 *   468 -> "468"
 *   468.5 -> "468.5"
 */
export function formatRate(rate: number): string {
  if (Number.isInteger(rate)) return String(rate);
  return Number(rate.toFixed(3)).toString();
}

/**
 * Formats the second status line matching the screenshot:
 *   balance < 0  -> "Còn nợ: -190,613,030 đ"
 *   balance == 0 -> "Còn nợ: 0 đ (Đã hết nợ)"
 *   balance > 0  -> "Còn dư: +5,000,000 đ"
 */
export function formatBalanceLine(balance: number): string {
  const rounded = Math.round(balance);
  if (rounded < 0) return `Còn nợ: ${formatVnd(rounded)}`;
  if (rounded === 0) return "Còn nợ: 0 đ (Đã hết nợ)";
  return `Còn dư: +${formatVnd(rounded)}`;
}
