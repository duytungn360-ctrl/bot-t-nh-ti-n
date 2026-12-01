import type { OwnerBankAccount, ParsedBillAI } from "../types.js";

export function normalizeVietnamese(input: string): string {
  return input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function onlyDigits(input: string | null | undefined): string {
  if (!input) return "";
  return input.replace(/\D/g, "");
}

function tokenSimilarity(a: string, b: string): number {
  const na = normalizeVietnamese(a);
  const nb = normalizeVietnamese(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) return 0.9;

  const ta = new Set(na.split(" ").filter((t) => t.length >= 2));
  const tb = new Set(nb.split(" ").filter((t) => t.length >= 2));
  if (ta.size === 0 || tb.size === 0) return 0;

  let overlap = 0;
  for (const t of ta) {
    if (tb.has(t)) overlap++;
  }
  const union = new Set([...ta, ...tb]).size;
  return overlap / union;
}

export interface BankMatchResult {
  matched: boolean;
  matchedAccount: OwnerBankAccount | null;
  score: number;
  reason: string;
}

const TRUSTED_OWNER_RECEIVER_NAMES: Array<{ norm: string; label: string }> = [
  { norm: "nguyen duy tung", label: "Nguyễn Duy Tùng" },
  { norm: "le diem nhi", label: "Lê Diễm Nhi" },
];

/**
 * Matches trusted ADM owner receiver names ("Nguyễn Duy Tùng" or "Lê Diễm Nhi"),
 * with or without Vietnamese diacritics (case-insensitive, word-boundary safe).
 */
export function matchTrustedOwnerReceiverName(
  receiverName: string | null | undefined
): { norm: string; label: string } | null {
  const norm = normalizeVietnamese(receiverName ?? "");
  if (!norm) return null;
  const padded = ` ${norm} `;
  for (const candidate of TRUSTED_OWNER_RECEIVER_NAMES) {
    if (padded.includes(` ${candidate.norm} `)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Verifies whether the transfer receipt's recipient matches ADM owner receiving name
 * ("Nguyễn Duy Tùng" / "Lê Diễm Nhi", accented or unaccented) OR one of the owner's configured bank accounts.
 */
export function matchOwnerBankAccount(
  parsed: ParsedBillAI,
  ownerAccounts: OwnerBankAccount[]
): BankMatchResult {
  const activeAccounts = ownerAccounts.filter((a) => a.isActive);
  const billDigits = onlyDigits(parsed.receiverAccount);
  const billName = parsed.receiverName?.trim() || "";
  const billBank = parsed.receiverBank?.trim() || parsed.bankName?.trim() || "";

  let bestNameCandidate: { account: OwnerBankAccount; score: number } | null = null;

  for (const acc of activeAccounts) {
    const ownerDigits = onlyDigits(acc.accountNumber);

    // 1. Account number match (full exact match OR suffix match for masked receipts like ****5678)
    if (billDigits.length >= 4 && ownerDigits.length >= 4) {
      const numMatches =
        ownerDigits === billDigits ||
        ownerDigits.endsWith(billDigits) ||
        billDigits.endsWith(ownerDigits);

      if (numMatches) {
        // Also verify receiver name doesn't completely contradict if present
        const nameScore = billName ? tokenSimilarity(billName, acc.accountName) : 1;
        if (!billName || nameScore >= 0.45) {
          return {
            matched: true,
            matchedAccount: acc,
            score: 0.99,
            reason: `Khớp STK nhận ${acc.bankName} - ${acc.accountNumber} (${acc.accountName})`,
          };
        }
      }
    }

    // 2. Fallback: exact/near-exact account holder name + bank name match (for wallets/receipts that hide account digits)
    if (billName) {
      const nameScore = tokenSimilarity(billName, acc.accountName);
      const bankScore = billBank ? tokenSimilarity(billBank, acc.bankName) : 0;
      const combined = bankScore >= 0.5 ? Math.min(0.95, nameScore * 0.8 + 0.2) : nameScore * 0.85;
      if (nameScore >= 0.85 && (!bestNameCandidate || combined > bestNameCandidate.score)) {
        bestNameCandidate = { account: acc, score: combined };
      }
    }
  }

  // 2. Direct ADM receiver name match: "Nguyễn Duy Tùng" or "Lê Diễm Nhi" (with or without diacritics, ANY bank/STK!)
  const trustedOwner = matchTrustedOwnerReceiverName(billName);
  if (trustedOwner) {
    const linkedAccount =
      activeAccounts.find((a) =>
        ` ${normalizeVietnamese(a.accountName)} `.includes(` ${trustedOwner.norm} `)
      ) ?? null;
    return {
      matched: true,
      matchedAccount: linkedAccount,
      score: 0.98,
      reason: `Khớp tên người nhận ADM (${trustedOwner.label})`,
    };
  }

  if (activeAccounts.length === 0) {
    return {
      matched: false,
      matchedAccount: null,
      score: 0,
      reason: billName
        ? `Người nhận trên bill (${billName}) không phải Nguyễn Duy Tùng hoặc Lê Diễm Nhi.`
        : "Không đọc được tên người nhận (Nguyễn Duy Tùng / Lê Diễm Nhi) trên bill.",
    };
  }

  // Only accept non-ADM configured account name-only match if bill did NOT show a conflicting account number
  if (bestNameCandidate && billDigits.length < 4 && bestNameCandidate.score >= 0.8) {
    const acc = bestNameCandidate.account;
    return {
      matched: true,
      matchedAccount: acc,
      score: Number(bestNameCandidate.score.toFixed(2)),
      reason: `Khớp tên chủ TK nhận ${acc.accountName} (${acc.bankName})`,
    };
  }

  const billDesc = [parsed.receiverAccount, parsed.receiverName, parsed.receiverBank]
    .filter(Boolean)
    .join(" - ");

  return {
    matched: false,
    matchedAccount: null,
    score: 0,
    reason: billDesc
      ? `Người nhận trên bill (${billDesc}) KHÔNG khớp tên ADM (Nguyễn Duy Tùng / Lê Diễm Nhi) hay STK nhận đã cài đặt.`
      : "Không đọc được STK / tên người nhận trên bill để đối chiếu.",
  };
}

/**
 * Checks whether the bill's SENDER (source account/name) matches one of the owner's bank accounts.
 */
export function matchOwnerSenderAccount(
  parsed: ParsedBillAI,
  ownerAccounts: OwnerBankAccount[]
): BankMatchResult {
  const activeAccounts = ownerAccounts.filter((a) => a.isActive);
  if (activeAccounts.length === 0) {
    return { matched: false, matchedAccount: null, score: 0, reason: "" };
  }

  const senderDigits = onlyDigits(parsed.senderAccount);
  const senderName = parsed.senderName?.trim() || "";

  for (const acc of activeAccounts) {
    const ownerDigits = onlyDigits(acc.accountNumber);
    if (senderDigits.length >= 4 && ownerDigits.length >= 4) {
      if (
        ownerDigits === senderDigits ||
        ownerDigits.endsWith(senderDigits) ||
        senderDigits.endsWith(ownerDigits)
      ) {
        return {
          matched: true,
          matchedAccount: acc,
          score: 0.99,
          reason: `Tài khoản nguồn khớp STK chủ shop (${acc.bankName} - ${acc.accountNumber})`,
        };
      }
    }

    if (senderName && tokenSimilarity(senderName, acc.accountName) >= 0.9) {
      return {
        matched: true,
        matchedAccount: acc,
        score: 0.9,
        reason: `Tên người chuyển khớp chủ shop (${acc.accountName})`,
      };
    }
  }

  return { matched: false, matchedAccount: null, score: 0, reason: "" };
}
