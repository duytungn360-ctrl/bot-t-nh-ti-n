import type {
  AdminRole,
  AdminUser,
  AppSettings,
  BankMatchResult,
  BcmsDashboardData,
  BcmsLiveBalanceReport,
  BcmsMappedCtv,
  BcmsSyncMode,
  BeanRateTier,
  BigoDashboardData,
  BotLog,
  Group,
  GroupListItem,
  GroupMember,
  GroupSummary,
  LedgerEntry,
  OwnerBankAccount,
  ParsedBillAI,
  TransferBill,
  VietBankOption,
  ZaloBotStatus,
  ZaloFriendItem,
} from "./types";

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      typeof data?.error === "string" ? data.error : `Lỗi máy chủ (${res.status})`
    );
  }
  return data as T;
}

export function formatNumber(n: number): string {
  const rounded = Math.round(n);
  const sign = rounded < 0 ? "-" : "";
  return sign + Math.abs(rounded).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function formatVnd(amount: number): string {
  return `${formatNumber(amount)} đ`;
}

export function formatSignedVnd(delta: number): string {
  const rounded = Math.round(delta);
  return rounded > 0 ? `+${formatNumber(rounded)} đ` : `${formatNumber(rounded)} đ`;
}

export function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("vi-VN", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export const api = {
  // Settings
  getSettings: () => request<AppSettings>("/api/settings"),
  updateSettings: (body: {
    geminiApiKey?: string;
    geminiModel?: string;
    autoApproveConfidence?: number;
    botMinDelayMs?: number;
    botMaxDelayMs?: number;
    requireBankAccountMatch?: boolean;
    autoTrustGroupCreator?: boolean;
    allowCtvCheckDebt?: boolean;
    bcmsMaxKcPerTask?: number;
    bcmsMaxKcPerHour?: number;
    bcmsGlobalApprovePending?: boolean;
    vietqrDefaultNote?: string;
    debtReportGroupId?: string | null;
  }) =>
    request<AppSettings>("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),

  // Owner Receiving Bank Accounts
  listOwnerBanks: () => request<OwnerBankAccount[]>("/api/owner-banks"),
  createOwnerBank: (body: {
    bankName: string;
    accountName: string;
    accountNumber: string;
    isActive?: boolean;
  }) =>
    request<OwnerBankAccount>("/api/owner-banks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  updateOwnerBank: (
    id: string,
    body: {
      bankName?: string;
      accountName?: string;
      accountNumber?: string;
      isActive?: boolean;
    }
  ) =>
    request<OwnerBankAccount>(`/api/owner-banks/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  deleteOwnerBank: (id: string) =>
    request<{ deleted: boolean }>(`/api/owner-banks/${id}`, { method: "DELETE" }),

  // Admins
  listAdmins: () => request<AdminUser[]>("/api/admins"),
  upsertAdmin: (body: {
    zaloUserId: string;
    displayName: string;
    role?: AdminRole;
    note?: string | null;
  }) =>
    request<AdminUser>("/api/admins", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  deleteAdmin: (zaloUserId: string) =>
    request<{ deleted: boolean }>(`/api/admins/${encodeURIComponent(zaloUserId)}`, {
      method: "DELETE",
    }),

  // Zalo Bot
  getZaloStatus: () => request<ZaloBotStatus>("/api/zalo/status"),
  startZaloQR: () => request<ZaloBotStatus>("/api/zalo/login-qr", { method: "POST" }),
  loginZaloSession: () =>
    request<ZaloBotStatus>("/api/zalo/login-session", { method: "POST" }),
  disconnectZalo: (clearSession = false) =>
    request<ZaloBotStatus>("/api/zalo/disconnect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clearSession }),
    }),
  syncZaloGroups: () =>
    request<{ syncedCount: number; groups: GroupListItem[] }>("/api/zalo/sync-groups", {
      method: "POST",
    }),
  searchZaloFriends: (q: string) =>
    request<ZaloFriendItem[]>(`/api/zalo/friends?q=${encodeURIComponent(q)}`),
  syncGroupMembers: (groupId: string) =>
    request<{ count: number; members: GroupMember[] }>(
      `/api/groups/${groupId}/sync-members`,
      { method: "POST" }
    ),

  // Groups
  listGroups: () => request<GroupListItem[]>("/api/groups"),
  enableAllThuGroups: () =>
    request<{
      totalThuGroups: number;
      newlyEnabled: number;
      alreadyEnabled: number;
      debitCount: number;
      creditCount: number;
    }>("/api/groups/enable-all-thu", { method: "POST" }),
  createGroup: (body: { name: string; kcRate?: number; isActive?: boolean }) =>
    request<Group>("/api/groups", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  updateGroup: (
    groupId: string,
    body: {
      name?: string;
      isActive?: boolean;
      kcRate?: number;
      thuRate?: number;
      thuMode?: "credit" | "debit";
      poRate?: number;
      tikRate?: number;
      tikMode?: "debit" | "credit";
      beanRate?: number;
      beanRateTiers?: BeanRateTier[] | null;
      autoApproveThreshold?: number;
      note?: string | null;
      bcmsCtvId?: string | null;
      bcmsCtvName?: string | null;
      bcmsCtvs?: BcmsMappedCtv[];
      bcmsSyncMode?: BcmsSyncMode;
      payoutBankCode?: string | null;
      payoutBankName?: string | null;
      payoutAccountNumber?: string | null;
      payoutAccountName?: string | null;
    }
  ) =>
    request<Group>(`/api/groups/${groupId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  deleteGroup: (groupId: string) =>
    request<{ deleted: boolean }>(`/api/groups/${groupId}`, { method: "DELETE" }),
  getGroupSummary: (groupId: string) =>
    request<GroupSummary>(`/api/groups/${groupId}/summary`),

  // Ledger Entries
  listEntries: (groupId: string) =>
    request<LedgerEntry[]>(`/api/groups/${groupId}/entries?limit=200`),
  createEntry: (
    groupId: string,
    body: {
      entryType: "add_kc" | "sub_kc" | "manual_credit" | "manual_debit" | "balance_set";
      kcAmount?: number;
      rateUsed?: number;
      amountVnd?: number;
      note?: string | null;
      viaBcmsApprovePending?: boolean;
    }
  ) =>
    request<LedgerEntry | { queuedBcmsTask: { shortCode: string }; extensionOnline: boolean }>(
      `/api/groups/${groupId}/entries`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }
    ),
  undoLatestEntry: (groupId: string) =>
    request<{ undone: LedgerEntry; currentBalance: number }>(
      `/api/groups/${groupId}/entries/undo`,
      { method: "POST" }
    ),
  deleteEntry: (groupId: string, entryId: string) =>
    request<{ deleted: boolean }>(`/api/groups/${groupId}/entries/${entryId}`, {
      method: "DELETE",
    }),

  // Transfer Bills
  listBills: (groupId: string) => request<TransferBill[]>(`/api/groups/${groupId}/bills`),
  reviewBill: (
    billId: string,
    body: {
      status?: "pending" | "approved" | "rejected";
      direction?: "incoming" | "outgoing";
      amount?: number;
      memo?: string | null;
    }
  ) =>
    request<TransferBill>(`/api/bills/${billId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  deleteBill: (billId: string) =>
    request<{ deleted: boolean }>(`/api/bills/${billId}`, { method: "DELETE" }),

  // AI & Simulator
  scanBillStandalone: (file: File) => {
    const fd = new FormData();
    fd.append("image", file);
    return request<{ parsed: ParsedBillAI; bankMatch: BankMatchResult | null }>(
      "/api/ai/scan-bill",
      { method: "POST", body: fd }
    );
  },
  simulateMessage: (body: {
    groupId: string;
    senderZaloId: string;
    senderName: string;
    text: string;
  }) =>
    request<{
      replyText: string | null;
      ignored: boolean;
      unauthorized: boolean;
      summary: GroupSummary;
    }>("/api/simulator/message", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  simulateUploadBill: (
    groupId: string,
    senderZaloId: string,
    senderName: string,
    file: File
  ) => {
    const fd = new FormData();
    fd.append("groupId", groupId);
    fd.append("senderZaloId", senderZaloId);
    fd.append("senderName", senderName);
    fd.append("image", file);
    return request<{
      replyText: string | null;
      ignored: boolean;
      bill: TransferBill | null;
      parsedAI: ParsedBillAI | null;
      summary: GroupSummary;
    }>("/api/simulator/upload-bill", {
      method: "POST",
      body: fd,
    });
  },

  // BCMS.live Bridge
  getBcmsDashboard: () => request<BcmsDashboardData>("/api/bcms/dashboard"),
  getBcmsBalanceReport: (q?: string) =>
    request<{ report: BcmsLiveBalanceReport; extensionOnline: boolean }>(
      q ? `/api/bcms/balance-report?q=${encodeURIComponent(q)}` : "/api/bcms/balance-report"
    ),
  refreshBcmsBalanceReport: (q?: string) =>
    request<{
      fresh: boolean;
      updatedCount: number;
      extensionOnline: boolean;
      report: BcmsLiveBalanceReport;
    }>("/api/bcms/balance-report/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ q: q || undefined }),
    }),
  getBcmsToken: () => request<{ token: string }>("/api/bcms/token"),
  rotateBcmsToken: () => request<{ token: string }>("/api/bcms/token/rotate", { method: "POST" }),
  saveBcmsCredentials: (body: {
    username?: string;
    password?: string;
    autoRelogin?: boolean;
    clear?: boolean;
  }) =>
    request<{ hasCredentials: boolean; usernameMasked: string | null; autoRelogin: boolean }>(
      "/api/bcms/credentials",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }
    ),
  completeBcmsTaskManual: (taskId: string, bcmsTxId?: string) =>
    request(`/api/bcms/tasks/${taskId}/complete-manual`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bcmsTxId: bcmsTxId || null }),
    }),
  cancelBcmsTaskManual: (taskId: string) =>
    request(`/api/bcms/tasks/${taskId}/cancel-manual`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "Hủy từ Web Dashboard" }),
    }),

  // Bigo Bean Withdrawal (Rút đậu Bigo)
  getBigoDashboard: (groupId?: string) =>
    request<BigoDashboardData>(
      groupId ? `/api/bigo/dashboard?groupId=${encodeURIComponent(groupId)}` : "/api/bigo/dashboard"
    ),
  saveBigoCredentials: (body: {
    phone?: string;
    password?: string;
    autoRelogin?: boolean;
    clear?: boolean;
  }) =>
    request<{ hasCredentials: boolean; phoneMasked: string | null; autoRelogin: boolean }>(
      "/api/bigo/credentials",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }
    ),
  saveBigoDefaultTiers: (body: { rawText?: string; tiers?: BeanRateTier[] }) =>
    request<{ defaultBeanRateTiers: BeanRateTier[] }>("/api/bigo/default-tiers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  reviewBigoOrder: (orderId: string, status: "approved" | "rejected") =>
    request(`/api/bigo/orders/${orderId}/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    }),
  updateBigoUnconfirmedConfig: (body: {
    enabled?: boolean;
    autoFollowUpOfficialReview?: boolean;
    autoConfirmUnpaidOrder?: boolean;
    autoFollowUpSince?: string;
    firstDelayMinutes?: number;
    repeatIntervalMinutes?: number;
    maxReminders?: number;
    quietStartHour?: number;
    quietEndHour?: number;
    quietEndMinute?: number;
    messageText?: string;
    excludedGroupIds?: string[];
  }) =>
    request<{ config: import("./types").BigoUnconfirmedReminderConfig }>("/api/bigo/unconfirmed/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  scanBigoUnconfirmedNow: () =>
    request<{ ok: boolean }>("/api/bigo/unconfirmed/scan-now", { method: "POST" }),
  remindBigoUnconfirmedNow: (portalOrderKey: string) =>
    request("/api/bigo/unconfirmed/remind-now", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ portalOrderKey }),
    }),
  dismissBigoUnconfirmed: (portalOrderKey: string) =>
    request("/api/bigo/unconfirmed/dismiss", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ portalOrderKey }),
    }),
  startBigoRateBroadcast: (rawText: string, syncGroupsFirst = true) =>
    request<{ updatedGroupsCount: number }>("/api/bigo/broadcast-rate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rawText, syncGroupsFirst }),
    }),
  cancelBigoRateBroadcast: (jobId: string) =>
    request(`/api/bigo/broadcast/${jobId}/cancel`, { method: "POST" }),
  retryBigoRateBroadcast: (jobId: string) =>
    request(`/api/bigo/broadcast/${jobId}/retry`, { method: "POST" }),
  syncPinnedBigoStks: (overwriteExisting = false) =>
    request<{
      scanned: number;
      saved: number;
      savedFromText?: number;
      savedFromQr?: number;
      skippedAlreadyHasStk: number;
      skippedNoPinStk: number;
      failed: number;
      alreadyRunning?: boolean;
    }>("/api/bigo/sync-pinned-stks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ overwriteExisting }),
    }),
  syncHistoryBigoStks: (scope: "bean" | "thu" | "all" = "bean", maxPagesPerGroup = 3) =>
    request<{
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
    }>("/api/bigo/sync-history-stks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope, maxPagesPerGroup }),
    }),

  // VietQR
  listVietBanks: () => request<VietBankOption[]>("/api/vietqr/banks"),
  previewGroupVietQr: (groupId: string, amountVnd: number, addInfo?: string | null) =>
    request<{
      qrUrl: string;
      source: string;
      bankName: string;
      accountNumber: string;
      accountName: string | null;
      amountVnd: number;
    }>(`/api/groups/${groupId}/vietqr-preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amountVnd, addInfo }),
    }),

  // Logs
  listLogs: (limit = 60) => request<BotLog[]>(`/api/logs?limit=${limit}`),
};
