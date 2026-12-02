export type LedgerEntryType =
  | "add_kc"
  | "sub_kc"
  | "manual_credit"
  | "manual_debit"
  | "bill_credit"
  | "bill_debit"
  | "bean_withdraw"
  | "balance_set";

export interface BeanRateTier {
  minUsd: number;
  maxUsd: number | null;
  minInclusive: boolean;
  maxInclusive: boolean;
  rateVnd: number;
  label?: string;
}

export type BigoWithdrawStatus = "verifying" | "pending" | "approved" | "rejected" | "duplicate";

export interface BigoWithdrawOrder {
  id: string;
  shortCode: string;
  groupId: string;
  groupName?: string;
  zaloGroupId?: string;
  senderZaloId: string | null;
  senderName: string;
  bigoId: string;
  beansAmount: number;
  usdAmount: number;
  resellerName: string | null;
  orderTime: string | null;
  bankName: string | null;
  bankAccount: string | null;
  accountHolder: string | null;
  imagePath: string | null;
  imageUrl: string | null;
  confidence: number;
  aiReasoning: string | null;
  rateUsed: number | null;
  vndAmount: number;
  portalStatus: string | null;
  portalNickname: string | null;
  portalVerified: boolean;
  status: BigoWithdrawStatus;
  rejectReason: string | null;
  reviewedBy: string | null;
  createdAt: string;
  verifiedAt: string | null;
}

export interface BeanRateBroadcastJob {
  id: string;
  rawMessage: string;
  tiers: BeanRateTier[];
  requestedByZaloId: string;
  requestedByName: string;
  notifyThreadId: string | null;
  totalGroups: number;
  sentCount: number;
  pendingCount: number;
  failedCount: number;
  status: "running" | "completed" | "cancelled";
  createdAt: string;
  completedAt: string | null;
  failedItems?: Array<{ groupName: string; lastError: string | null }>;
}

export type BigoUnconfirmedReminderStatus = "tracking" | "completed" | "dismissed" | "maxed_out";

export interface BigoUnconfirmedReminder {
  portalOrderKey: string;
  bigoOrderId: string | null;
  groupId: string | null;
  zaloGroupId: string | null;
  groupName: string | null;
  bigoId: string;
  portalNickname: string | null;
  beansAmount: number;
  usdAmount: number;
  orderTime: string | null;
  avatarUrl: string | null;
  portalStatus: string;
  status: BigoUnconfirmedReminderStatus;
  firstSeenAt: string;
  lastSeenAt: string;
  reminderCount: number;
  lastRemindedAt: string | null;
  forceRemindRequestedAt: string | null;
  lastImageUrl: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export interface BigoUnconfirmedReminderConfig {
  enabled: boolean;
  autoFollowUpOfficialReview: boolean;
  autoConfirmUnpaidOrder?: boolean;
  autoFollowUpSince?: string;
  firstDelayMinutes: number;
  repeatIntervalMinutes: number;
  maxReminders: number;
  quietStartHour: number;
  quietEndHour: number;
  quietEndMinute: number;
  messageText: string;
  excludedGroupIds: string[];
}

export interface BigoDashboardData {
  orders: BigoWithdrawOrder[];
  diagnostics: {
    online: boolean;
    lastSeenAt: string | null;
    openPaths: string[];
    hasWithdrawTab: boolean;
    loggedOut: boolean;
    lastAlertMessage: string | null;
  };
  hasCredentials: boolean;
  phoneMasked: string | null;
  autoRelogin: boolean;
  defaultBeanRateTiers: BeanRateTier[];
  beanGroupsCount: number;
  latestBroadcast: BeanRateBroadcastJob | null;
  unconfirmedReminders?: BigoUnconfirmedReminder[];
  unconfirmedReminderConfig?: BigoUnconfirmedReminderConfig;
  unconfirmedScanHint?: {
    reminderEnabled: boolean;
    autoFollowUpOfficialReview?: boolean;
    autoConfirmUnpaidOrder?: boolean;
    autoFollowUpSince?: string;
    claimedFollowUpKeys?: string[];
    withinQuietHours: boolean;
    hasForceRequests: boolean;
    manualScanRequested: boolean;
    hasPrevMonthPending?: boolean;
    lastSyncAt: string | null;
    lastAutoFollowUpAt?: string | null;
    lastAutoPayConfirmAt?: string | null;
    pendingQueueCount: number;
  };
}

export type BillDirection = "incoming" | "outgoing";
export type BillStatus = "pending" | "approved" | "rejected";
export type TransferStatus = "success" | "pending" | "failed" | "unknown";

export interface OwnerBankAccount {
  id: string;
  bankName: string;
  accountName: string;
  accountNumber: string;
  isActive: boolean;
  createdAt: string;
}

export type AdminRole = "owner" | "staff";

export interface AdminUser {
  zaloUserId: string;
  displayName: string;
  role: AdminRole;
  note: string | null;
  createdAt: string;
}

export interface ZaloFriendItem {
  userId: string;
  displayName: string;
  zaloName: string;
  avatar: string;
}

export type BcmsSyncMode =
  | "off"
  | "two_way_realtime"
  | "approve_pending"
  | "bridge_confirm"
  | "ledger_and_queue";
export type BcmsTaskAction = "add_kc" | "sub_kc";
export type BcmsTaskExecutionMode = "approve_pending" | "create_transfer";
export type BcmsTaskStatus =
  | "pending"
  | "filled"
  | "completed"
  | "cancelled"
  | "expired"
  | "failed";

export interface BcmsCtvAccount {
  bcmsUserId: string;
  bcmsName: string;
  currentBalance?: number | null;
  creditLimit?: number | null;
  availableCredit?: number | null;
  balanceUpdatedAt?: string | null;
  updatedAt: string;
}

export interface BcmsGroupBalanceReportRow {
  groupId: string;
  zaloGroupId: string;
  groupName: string;
  zaloBalanceVnd: number;
  totalKcBalance: number;
  ctvs: Array<{
    bcmsUserId: string;
    bcmsName: string;
    currentBalance: number | null;
    creditLimit: number | null;
    availableCredit: number | null;
    balanceUpdatedAt: string | null;
  }>;
}

export interface BcmsLiveBalanceReport {
  capturedAt: string | null;
  totalGroups: number;
  totalCtvs: number;
  grandTotalKc: number;
  totalDebtVnd: number;
  totalCreditVnd: number;
  rows: BcmsGroupBalanceReportRow[];
  zaloMessages: string[];
}

export interface BcmsMappedCtv {
  bcmsUserId: string;
  bcmsName: string;
}

export interface BcmsTask {
  id: string;
  shortCode: string;
  groupId: string;
  groupName?: string;
  zaloGroupId?: string;
  bcmsCtvId: string;
  bcmsCtvName: string;
  bcmsMappedCtvNames: string[];
  action: BcmsTaskAction;
  executionMode: BcmsTaskExecutionMode;
  kcAmount: number;
  rateUsed: number;
  note: string | null;
  requestedByZaloId: string;
  requestedByName: string;
  alreadyRecordedInLedger: boolean;
  status: BcmsTaskStatus;
  claimedBcmsTxId: string | null;
  bcmsTxId: string | null;
  errorMessage: string | null;
  createdAt: string;
  expiresAt: string;
  completedAt: string | null;
}

export interface BcmsDashboardData {
  ctvs: BcmsCtvAccount[];
  tasks: BcmsTask[];
  hourlyKcUsed: number;
  maxKcPerTask: number;
  maxKcPerHour: number;
  tokenMasked: string;
  globalApprovePending: boolean;
  extensionOnline: boolean;
  lastExtensionSeenAt: string | null;
  extensionVersion?: string | null;
  extensionOpenPaths?: string[];
  hasHistoryTab?: boolean;
  hasPendingTab?: boolean;
  loggedOut?: boolean;
  lastReloginAlert?: string | null;
  lastReloginAt?: string | null;
  hasCredentials?: boolean;
  usernameMasked?: string | null;
  autoRelogin?: boolean;
}

export type ThuMode = "credit" | "debit";
export type TikMode = "debit" | "credit";

export interface Group {
  id: string;
  zaloGroupId: string;
  name: string;
  isActive: boolean;
  kcRate: number;
  thuRate?: number;
  thuMode?: ThuMode;
  poRate?: number;
  tikRate?: number;
  tikMode?: TikMode;
  beanRate?: number;
  beanRateTiers?: BeanRateTier[] | null;
  autoApproveThreshold: number;
  creatorZaloId: string | null;
  note: string | null;
  bcmsCtvId: string | null;
  bcmsCtvName: string | null;
  bcmsCtvs: BcmsMappedCtv[];
  bcmsSyncMode: BcmsSyncMode;
  payoutBankCode?: string | null;
  payoutBankName?: string | null;
  payoutAccountNumber?: string | null;
  payoutAccountName?: string | null;
  payoutUpdatedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface VietBankOption {
  code: string;
  bin: string;
  displayName: string;
}

export interface GroupListItem extends Group {
  memberCount: number;
  currentBalance: number;
  pendingBillsCount: number;
  todayKcSold: number;
}

export interface GroupMember {
  id: string;
  groupId: string;
  zaloUserId: string;
  displayName: string;
  avatarUrl: string | null;
  isGroupAdmin: boolean;
  isSystemAdmin?: boolean;
  systemRole?: AdminRole | null;
  createdAt: string;
}

export interface LedgerEntry {
  id: string;
  shortCode: string;
  groupId: string;
  entryType: LedgerEntryType;
  kcAmount: number;
  rateUsed: number | null;
  vndDelta: number;
  balanceAfter: number;
  note: string | null;
  createdByZaloId: string | null;
  createdByName: string | null;
  billId: string | null;
  sourceMessageId: string | null;
  createdAt: string;
}

export interface ParsedBillAI {
  isTransferBill: boolean;
  transferStatus: TransferStatus;
  amount: number | null;
  currency: string;
  bankName: string | null;
  senderName: string | null;
  senderAccount: string | null;
  receiverName: string | null;
  receiverAccount: string | null;
  receiverBank: string | null;
  transactionCode: string | null;
  transferTime: string | null;
  memo: string | null;
  confidence: number;
  reasoning: string;
}

export interface BankMatchResult {
  matched: boolean;
  matchedAccount: OwnerBankAccount | null;
  score: number;
  reason: string;
}

export interface TransferBill {
  id: string;
  shortCode: string;
  groupId: string;
  direction: BillDirection;
  senderZaloId: string | null;
  senderName: string | null;
  amount: number;
  bankName: string | null;
  senderNameRaw: string | null;
  receiverNameRaw: string | null;
  receiverAccountRaw: string | null;
  receiverBankRaw: string | null;
  matchedOwnerBankId: string | null;
  matchedOwnerBankLabel?: string | null;
  bankMatchNote: string | null;
  transactionCode: string | null;
  transferTime: string | null;
  memo: string | null;
  imagePath: string | null;
  imageUrl: string | null;
  imageHash: string | null;
  confidence: number;
  aiReasoning: string | null;
  aiRawJson: string | null;
  status: BillStatus;
  duplicateOfBillId: string | null;
  sourceMessageId: string | null;
  createdAt: string;
  reviewedAt: string | null;
}

export interface GroupStats {
  currentBalance: number;
  totalKcSold: number;
  totalKcValueVnd: number;
  totalCreditedVnd: number;
  todayKcSold: number;
  todayKcValueVnd: number;
  todayCreditedVnd: number;
  pendingBillsCount: number;
  entriesCount: number;
  billsCount: number;
}

export interface GroupSummary {
  group: Group;
  members: GroupMember[];
  stats: GroupStats;
}

export interface BotLog {
  id: number;
  level: "info" | "warn" | "error";
  groupId: string | null;
  event: string;
  message: string;
  metaJson: string | null;
  createdAt: string;
}

export interface ZaloBotStatus {
  state: "disconnected" | "waiting_qr" | "qr_scanned" | "connected" | "error";
  ownId: string | null;
  ownName: string | null;
  qrImageBase64: string | null;
  hasSavedSession: boolean;
  lastError: string | null;
  connectedAt: string | null;
}

export interface AppSettings {
  geminiApiKeyConfigured: boolean;
  geminiApiKeyMasked: string | null;
  geminiModel: string;
  autoApproveConfidence: number;
  botMinDelayMs: number;
  botMaxDelayMs: number;
  requireBankAccountMatch: boolean;
  autoTrustGroupCreator: boolean;
  allowCtvCheckDebt: boolean;
  bcmsMaxKcPerTask?: number;
  bcmsMaxKcPerHour?: number;
  bcmsBridgeTokenMasked?: string;
  bcmsGlobalApprovePending?: boolean;
  hasBcmsCredentials?: boolean;
  bcmsUsernameMasked?: string | null;
  bcmsAutoRelogin?: boolean;
  hasBigoCredentials?: boolean;
  bigoPhoneMasked?: string | null;
  bigoAutoRelogin?: boolean;
  bigoDefaultBeanRateTiers?: BeanRateTier[];
  vietqrDefaultNote?: string;
  debtReportGroupId?: string | null;
}
