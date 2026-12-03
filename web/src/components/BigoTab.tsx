"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  Clock,
  Coins,
  ExternalLink,
  KeyRound,
  QrCode,
  RefreshCw,
  Save,
  Send,
  ShieldCheck,
  Square,
  XCircle,
} from "lucide-react";
import { api, formatDateTime, formatNumber, formatVnd } from "@/lib/api";
import type { BeanRateTier, BigoDashboardData, Group, VietBankOption } from "@/lib/types";

interface BigoTabProps {
  selectedGroup: Group | null;
  onRefreshAll: () => Promise<void>;
  onNotify: (msg: string, type?: "success" | "error") => void;
}

const DEFAULT_TABLE_TEMPLATE = `🌸Em gửi bảng rút đậu ạ 🌸
Dưới 100 đô 25
100 -> 500 đô 25.95
500 -> 1k đô 26.05
1k -> 2k đô 26.15
Trên 2k 26.25`;

function formatShortRate(rateVnd: number): string {
  const short = rateVnd / 1000;
  return Number.isInteger(short) ? String(short) : String(Number(short.toFixed(3)));
}

function formatShortUsd(usd: number): string {
  if (usd >= 1000 && usd % 1000 === 0) return `${usd / 1000}k`;
  return String(usd);
}

function formatTiersToTextarea(
  tiers: BeanRateTier[] | undefined,
  latestBroadcastRaw?: string | null,
  latestBroadcastTiers?: BeanRateTier[] | null
): string {
  if (!tiers || tiers.length === 0) return DEFAULT_TABLE_TEMPLATE;
  if (
    latestBroadcastRaw &&
    latestBroadcastTiers &&
    latestBroadcastTiers.length === tiers.length &&
    latestBroadcastTiers.every(
      (t, i) =>
        t.minUsd === tiers[i].minUsd &&
        t.maxUsd === tiers[i].maxUsd &&
        t.rateVnd === tiers[i].rateVnd
    )
  ) {
    return latestBroadcastRaw;
  }
  const lines = ["🌸Em gửi bảng rút đậu ạ 🌸"];
  for (const t of tiers) {
    const r = formatShortRate(t.rateVnd);
    if (t.minUsd === 0 && t.maxUsd !== null) {
      lines.push(`Dưới ${formatShortUsd(t.maxUsd)} đô ${r}`);
    } else if (t.maxUsd === null) {
      lines.push(`Trên ${formatShortUsd(t.minUsd)} ${r}`);
    } else {
      lines.push(`${formatShortUsd(t.minUsd)} -> ${formatShortUsd(t.maxUsd)} đô ${r}`);
    }
  }
  return lines.join("\n");
}

const BIGO_PORTAL_URL =
  "https://www.bigo.tv/static-fed/reseller/index.html?source=quickly_pay#/withdrawOrderList";

export function BigoTab({ selectedGroup, onRefreshAll, onNotify }: BigoTabProps) {
  const [data, setData] = useState<BigoDashboardData | null>(null);
  const [loading, setLoading] = useState(true);

  const [phoneInput, setPhoneInput] = useState("");
  const [passInput, setPassInput] = useState("");
  const [autoRelogin, setAutoRelogin] = useState(true);
  const [savingCreds, setSavingCreds] = useState(false);

  const [tiersText, setTiersText] = useState(DEFAULT_TABLE_TEMPLATE);
  const tiersDirtyRef = useRef(false);
  const lastSyncedTiersKeyRef = useRef<string>("");
  const [savingTiers, setSavingTiers] = useState(false);
  const [startingBroadcast, setStartingBroadcast] = useState(false);

  const [actingOrderId, setActingOrderId] = useState<string | null>(null);

  // Unconfirmed order auto-reminder & official-review / unpaid auto-confirm settings
  const [remEnabled, setRemEnabled] = useState(true);
  const [remAutoFollowUp, setRemAutoFollowUp] = useState(true);
  const [remAutoConfirmUnpaid, setRemAutoConfirmUnpaid] = useState(true);
  const [remAutoFollowUpSince, setRemAutoFollowUpSince] = useState("2026-12-02 20:36:00");
  const [remFirstDelay, setRemFirstDelay] = useState("0");
  const [remRepeatInterval, setRemRepeatInterval] = useState("120");
  const [remMaxCount, setRemMaxCount] = useState("3");
  const [remMessageText, setRemMessageText] = useState(
    "Đơn này về rồi bấm XÁC NHẬN ĐƠN giúp em nhé. Em cảm ơn ạ! 🙏"
  );
  const remDirtyRef = useRef(false);
  const lastSyncedRemKeyRef = useRef("");
  const [savingRemCfg, setSavingRemCfg] = useState(false);
  const [scanningUnconf, setScanningUnconf] = useState(false);
  const [actingUnconfKey, setActingUnconfKey] = useState<string | null>(null);

  // VietQR payout STK & default transfer note
  const [vietBanks, setVietBanks] = useState<VietBankOption[]>([]);
  const [vietqrDefaultNote, setVietqrDefaultNote] = useState("");
  const [savingQrNote, setSavingQrNote] = useState(false);
  const [payoutBankCode, setPayoutBankCode] = useState("");
  const [payoutAccountNumber, setPayoutAccountNumber] = useState("");
  const [payoutAccountName, setPayoutAccountName] = useState("");
  const [savingPayout, setSavingPayout] = useState(false);
  const [syncingPinnedStks, setSyncingPinnedStks] = useState(false);
  const [syncingHistoryStks, setSyncingHistoryStks] = useState(false);
  const [previewQrUrl, setPreviewQrUrl] = useState<string | null>(null);
  const [previewingQr, setPreviewingQr] = useState(false);

  const loadData = useCallback(async () => {
    try {
      const res = await api.getBigoDashboard();
      setData(res);
      setAutoRelogin(res.autoRelogin);
      const tiersKey = JSON.stringify(res.defaultBeanRateTiers ?? []);
      if (!tiersDirtyRef.current && tiersKey !== lastSyncedTiersKeyRef.current) {
        lastSyncedTiersKeyRef.current = tiersKey;
        setTiersText(
          formatTiersToTextarea(
            res.defaultBeanRateTiers,
            res.latestBroadcast?.rawMessage,
            res.latestBroadcast?.tiers
          )
        );
      }
      if (res.unconfirmedReminderConfig) {
        const remKey = JSON.stringify(res.unconfirmedReminderConfig);
        if (!remDirtyRef.current && remKey !== lastSyncedRemKeyRef.current) {
          lastSyncedRemKeyRef.current = remKey;
          setRemEnabled(res.unconfirmedReminderConfig.enabled);
          setRemAutoFollowUp(res.unconfirmedReminderConfig.autoFollowUpOfficialReview !== false);
          setRemAutoConfirmUnpaid(res.unconfirmedReminderConfig.autoConfirmUnpaidOrder !== false);
          if (res.unconfirmedReminderConfig.autoFollowUpSince) {
            setRemAutoFollowUpSince(res.unconfirmedReminderConfig.autoFollowUpSince);
          }
          setRemFirstDelay(String(res.unconfirmedReminderConfig.firstDelayMinutes));
          setRemRepeatInterval(String(res.unconfirmedReminderConfig.repeatIntervalMinutes));
          setRemMaxCount(String(res.unconfirmedReminderConfig.maxReminders));
          setRemMessageText(res.unconfirmedReminderConfig.messageText);
        }
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không tải được dữ liệu Bigo.", "error");
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadData();
    const t = setInterval(() => void loadData(), 5000);
    return () => clearInterval(t);
  }, [loadData]);

  useEffect(() => {
    void api.listVietBanks().then(setVietBanks).catch(() => undefined);
    void api
      .getSettings()
      .then((s) => setVietqrDefaultNote(s.vietqrDefaultNote ?? ""))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    setPayoutBankCode(selectedGroup?.payoutBankCode ?? "");
    setPayoutAccountNumber(selectedGroup?.payoutAccountNumber ?? "");
    setPayoutAccountName(selectedGroup?.payoutAccountName ?? "");
    setPreviewQrUrl(null);
  }, [
    selectedGroup?.id,
    selectedGroup?.payoutBankCode,
    selectedGroup?.payoutAccountNumber,
    selectedGroup?.payoutAccountName,
  ]);

  async function handleSaveVietQrNote(e: React.FormEvent) {
    e.preventDefault();
    setSavingQrNote(true);
    try {
      await api.updateSettings({ vietqrDefaultNote: vietqrDefaultNote.trim() });
      onNotify(
        vietqrDefaultNote.trim()
          ? `Đã lưu nội dung CK mặc định VietQR: "${vietqrDefaultNote.trim()}".`
          : "Đã đặt nội dung CK VietQR về mặc định của app ngân hàng (để trống)."
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi lưu nội dung CK VietQR.", "error");
    } finally {
      setSavingQrNote(false);
    }
  }

  async function handleSyncPinnedStks() {
    setSyncingPinnedStks(true);
    try {
      const res = await api.syncPinnedBigoStks(false);
      await onRefreshAll();
      if (res.alreadyRunning) {
        onNotify("Đang có một lượt quét âm thầm tin ghim STK chạy ngầm rồi ạ!");
      } else {
        onNotify(
          `✅ Đã quét âm thầm ${res.scanned} nhóm 🫘/Thụ: lưu được ${res.saved} STK mới (${res.savedFromText ?? 0} từ chữ, ${res.savedFromQr ?? 0} từ ảnh QR — không nhắn gì vào nhóm)!`
        );
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi quét tin nhắn ghim STK.", "error");
    } finally {
      setSyncingPinnedStks(false);
    }
  }

  async function handleSyncHistoryStks() {
    setSyncingHistoryStks(true);
    try {
      const res = await api.syncHistoryBigoStks("all", 3);
      await onRefreshAll();
      if (res.alreadyRunning) {
        onNotify("Đang có một lượt quét tổng hợp STK chạy ngầm rồi ạ!");
      } else {
        onNotify(
          `✅ Quét tổng hợp ${res.scanned} nhóm 🫘/Thụ: lưu mới ${res.saved} STK (Ghim: ${res.savedFromPin}, Chat: ${res.savedFromChat}, Bill cũ: ${res.savedFromDbBill}; ẩn lịch sử cũ: ${res.hiddenHistoryCount} nhóm)!`
        );
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi quét tổng hợp STK.", "error");
    } finally {
      setSyncingHistoryStks(false);
    }
  }

  async function handleSaveGroupPayout(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedGroup) return;
    setSavingPayout(true);
    try {
      await api.updateGroup(selectedGroup.id, {
        payoutBankCode: payoutBankCode.trim() || null,
        payoutAccountNumber: payoutAccountNumber.replace(/[\s-]+/g, "").trim() || null,
        payoutAccountName: payoutAccountName.trim() || null,
      });
      setPreviewQrUrl(null);
      await onRefreshAll();
      onNotify(`Đã lưu STK nhận tiền cho nhóm "${selectedGroup.name}"!`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi lưu STK nhận tiền.", "error");
    } finally {
      setSavingPayout(false);
    }
  }

  async function handlePreviewQr() {
    if (!selectedGroup) return;
    setPreviewingQr(true);
    try {
      const res = await api.previewGroupVietQr(selectedGroup.id, 575_000);
      setPreviewQrUrl(res.qrUrl);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không tạo được ảnh mã VietQR.", "error");
    } finally {
      setPreviewingQr(false);
    }
  }

  async function handleSaveCredentials(e: React.FormEvent) {
    e.preventDefault();
    setSavingCreds(true);
    try {
      await api.saveBigoCredentials({
        phone: phoneInput.trim() || undefined,
        password: passInput || undefined,
        autoRelogin,
      });
      setPhoneInput("");
      setPassInput("");
      await loadData();
      onNotify("Đã lưu cấu hình đăng nhập Bigo (mã hóa cục bộ AES-256-GCM)!");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi lưu tài khoản Bigo.", "error");
    } finally {
      setSavingCreds(false);
    }
  }

  async function handleToggleAutoRelogin(next: boolean) {
    setAutoRelogin(next);
    try {
      await api.saveBigoCredentials({ autoRelogin: next });
      await loadData();
      onNotify(next ? "Đã bật tự đăng nhập lại Bigo khi bị out." : "Đã tắt tự đăng nhập lại Bigo.");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi cập nhật.", "error");
    }
  }

  async function handleSaveTiers(e: React.FormEvent) {
    e.preventDefault();
    setSavingTiers(true);
    try {
      await api.saveBigoDefaultTiers({ rawText: tiersText });
      tiersDirtyRef.current = false;
      lastSyncedTiersKeyRef.current = "";
      await loadData();
      onNotify("Đã cập nhật bảng giá rút đậu chung (chưa gửi tin vào nhóm)!");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi đọc bảng giá rút đậu.", "error");
    } finally {
      setSavingTiers(false);
    }
  }

  async function handleStartBroadcast() {
    const cnt = data?.beanGroupsCount ?? 0;
    if (
      !window.confirm(
        `Cập nhật đồng bộ rate đậu mới và gửi thông báo lần lượt (10–30s/nhóm) tới toàn bộ ${cnt} nhóm có 🫘?`
      )
    ) {
      return;
    }
    setStartingBroadcast(true);
    try {
      const res = await api.startBigoRateBroadcast(tiersText, false);
      tiersDirtyRef.current = false;
      lastSyncedTiersKeyRef.current = "";
      await loadData();
      onNotify(
        `Đã đồng bộ rate cho ${res.updatedGroupsCount} nhóm 🫘 & bắt đầu gửi lần lượt (10–30s/nhóm)!`
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi bắt đầu gửi bảng rate.", "error");
    } finally {
      setStartingBroadcast(false);
    }
  }

  async function handleCancelBroadcast(jobId: string) {
    try {
      await api.cancelBigoRateBroadcast(jobId);
      await loadData();
      onNotify("Đã dừng đợt gửi bảng rate rút đậu.");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi dừng đợt gửi.", "error");
    }
  }

  async function handleRetryBroadcast(jobId: string) {
    try {
      await api.retryBigoRateBroadcast(jobId);
      await loadData();
      onNotify("Đang gửi lại các nhóm 🫘 bị lỗi (10–30s/nhóm)!");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi gửi lại.", "error");
    }
  }

  async function handleSaveUnconfirmedConfig(e: React.FormEvent) {
    e.preventDefault();
    const firstMin = Number(remFirstDelay);
    const repeatMin = Number(remRepeatInterval);
    const maxCnt = Number(remMaxCount);
    if (!Number.isFinite(firstMin) || firstMin < 0) {
      onNotify("Độ trễ nhắc lần 1 tối thiểu 0 phút (0 = gửi ngay lập tức 24/7).", "error");
      return;
    }
    if (!Number.isFinite(repeatMin) || repeatMin < 30) {
      onNotify("Khoảng cách nhắc lại tối thiểu 30 phút.", "error");
      return;
    }
    if (!Number.isFinite(maxCnt) || maxCnt < 1 || maxCnt > 10) {
      onNotify("Số lần nhắc tối đa từ 1 đến 10.", "error");
      return;
    }
    setSavingRemCfg(true);
    try {
      await api.updateBigoUnconfirmedConfig({
        enabled: remEnabled,
        autoFollowUpOfficialReview: remAutoFollowUp,
        autoConfirmUnpaidOrder: remAutoConfirmUnpaid,
        autoFollowUpSince: remAutoFollowUpSince.trim() || undefined,
        firstDelayMinutes: Math.round(firstMin),
        repeatIntervalMinutes: Math.round(repeatMin),
        maxReminders: Math.round(maxCnt),
        messageText: remMessageText.trim(),
      });
      remDirtyRef.current = false;
      lastSyncedRemKeyRef.current = "";
      await loadData();
      onNotify("Đã lưu cấu hình tự động nhắc đơn chưa xác nhận!");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi lưu cấu hình nhắc xác nhận.", "error");
    } finally {
      setSavingRemCfg(false);
    }
  }

  async function handleScanUnconfirmedNow() {
    setScanningUnconf(true);
    try {
      await api.scanBigoUnconfirmedNow();
      onNotify("Đã gửi yêu cầu quét đơn chưa xác nhận — Extension sẽ tự quét ngay khi rảnh bill rút đậu!");
      await loadData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không thể kích hoạt quét.", "error");
    } finally {
      setScanningUnconf(false);
    }
  }

  async function handleRemindUnconfirmedNow(portalOrderKey: string) {
    setActingUnconfKey(portalOrderKey);
    try {
      await api.remindBigoUnconfirmedNow(portalOrderKey);
      onNotify("Đã hẹn cắt ảnh & nhắc ngay đơn này khi tab Bigo rảnh!");
      await loadData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không thể nhắc đơn này.", "error");
    } finally {
      setActingUnconfKey(null);
    }
  }

  async function handleDismissUnconfirmed(portalOrderKey: string) {
    setActingUnconfKey(portalOrderKey);
    try {
      await api.dismissBigoUnconfirmed(portalOrderKey);
      onNotify("Đã bỏ qua đơn này — Bot sẽ không nhắc nữa.");
      await loadData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi bỏ qua đơn.", "error");
    } finally {
      setActingUnconfKey(null);
    }
  }

  async function handleReviewOrder(orderId: string, status: "approved" | "rejected") {
    setActingOrderId(orderId);
    try {
      await api.reviewBigoOrder(orderId, status);
      await Promise.all([loadData(), onRefreshAll()]);
      onNotify(
        status === "approved"
          ? "Đã duyệt đơn rút đậu & gửi báo công nợ về Zalo!"
          : "Đã hủy đơn rút đậu."
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi xử lý đơn rút đậu.", "error");
    } finally {
      setActingOrderId(null);
    }
  }

  if (loading && !data) {
    return (
      <div className="py-16 text-center text-sm text-slate-500">
        Đang tải dữ liệu rút đậu Bigo...
      </div>
    );
  }

  const diag = data?.diagnostics;

  return (
    <div className="space-y-6">
      {/* Live Portal Connection Banner */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <div
              className={`mt-0.5 flex h-10 w-10 items-center justify-center rounded-xl ${
                diag?.hasWithdrawTab
                  ? "bg-emerald-50 text-emerald-600"
                  : "bg-amber-50 text-amber-600"
              }`}
            >
              <Coins className="h-5 w-5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-base font-bold text-slate-900">
                  Đối chiếu Rút Đậu Bigo (bigo.tv)
                </h3>
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                    diag?.hasWithdrawTab
                      ? "bg-emerald-50 text-emerald-700"
                      : diag?.loggedOut
                        ? "bg-rose-50 text-rose-700"
                        : "bg-amber-50 text-amber-700"
                  }`}
                >
                  {diag?.hasWithdrawTab
                    ? "🟢 Tab Rút Đậu ONLINE"
                    : diag?.loggedOut
                      ? "🔐 Tab Bigo đang đăng nhập lại..."
                      : "⚠️ Chưa mở tab bigo.tv trên Chrome"}
                </span>
              </div>
              <p className="mt-1 text-xs text-slate-500">
                Khi khách gửi ảnh bill rút đậu vào Zalo, AI tự đọc Bigo ID + số USD ➔ Extension tự đối chiếu đơn trên{" "}
                <code>#/withdrawOrderList</code> ➔ khớp 100% mới cộng tiền &amp; nhắn Zalo.
              </p>
              {diag?.lastAlertMessage && (
                <p className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-800">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  {diag.lastAlertMessage}
                </p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <a
              href={BIGO_PORTAL_URL}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#0068FF] px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-600"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              Mở trang Rút đậu Bigo
            </a>
            <button
              type="button"
              onClick={() => void loadData()}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Làm mới
            </button>
          </div>
        </div>
      </div>

      {/* Config Row: Auto-Relogin & Bean Rate Tiers */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        {/* Auto-relogin credentials */}
        <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-slate-700" />
              <h4 className="text-sm font-bold text-slate-900">
                Tự đăng nhập lại Bigo khi bị out phiên
              </h4>
            </div>
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold text-slate-700">
              <input
                type="checkbox"
                checked={autoRelogin}
                onChange={(e) => void handleToggleAutoRelogin(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-[#0068FF]"
              />
              Tự đăng nhập lại
            </label>
          </div>

          <div className="mt-3 rounded-xl bg-slate-50 px-3 py-2 text-xs text-slate-600">
            <span className="font-semibold text-slate-800">Trạng thái: </span>
            {data?.hasCredentials ? (
              <span className="text-emerald-700">
                ✅ Đã lưu SĐT <strong>{data.phoneMasked}</strong> (mật khẩu mã hóa AES-256-GCM cục bộ trên máy).
              </span>
            ) : (
              <span className="text-amber-700">Chưa lưu tài khoản đăng nhập Bigo.</span>
            )}
          </div>

          <form onSubmit={handleSaveCredentials} className="mt-4 space-y-3">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-700">
                  Số điện thoại Bigo (VN +84)
                </label>
                <input
                  type="text"
                  value={phoneInput}
                  onChange={(e) => setPhoneInput(e.target.value)}
                  placeholder="VD: 0962456332"
                  className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs focus:border-[#0068FF] focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-700">
                  Mật khẩu Bigo
                </label>
                <input
                  type="password"
                  value={passInput}
                  onChange={(e) => setPassInput(e.target.value)}
                  placeholder="Nhập mật khẩu để cập nhật..."
                  className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs focus:border-[#0068FF] focus:outline-none"
                />
              </div>
            </div>
            <div className="flex items-center justify-between gap-2">
              <p className="text-[11px] text-slate-500">
                🔒 Lưu mã hóa cục bộ, chỉ truyền qua <code>127.0.0.1</code> có Bridge Token.
              </p>
              <button
                type="submit"
                disabled={savingCreds || (!phoneInput.trim() && !passInput)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                {savingCreds ? "Đang lưu..." : "Lưu tài khoản"}
              </button>
            </div>
          </form>
        </div>

        {/* Default Bean Rate Tiers */}
        <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-sm font-bold text-slate-900">
              Bảng rate rút đậu mặc định (VNĐ / $1)
            </h4>
            {selectedGroup && (
              <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600">
                Nhóm đang chọn:{" "}
                {selectedGroup.beanRateTiers && selectedGroup.beanRateTiers.length > 0
                  ? `${selectedGroup.beanRateTiers.length} bậc riêng`
                  : selectedGroup.beanRate && selectedGroup.beanRate > 0
                    ? `Cố định ${formatNumber(selectedGroup.beanRate)}`
                    : "Dùng bảng mặc định"}
              </span>
            )}
          </div>

          <div className="mt-3 flex flex-wrap gap-1.5">
            {(data?.defaultBeanRateTiers ?? []).map((t, idx) => (
              <span
                key={idx}
                className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1 text-[11px] font-semibold text-amber-900"
              >
                {t.label || `${t.minUsd} -> ${t.maxUsd ?? "∞"}`}:{" "}
                <strong>{formatNumber(t.rateVnd)}</strong>
              </span>
            ))}
          </div>

          <form onSubmit={handleSaveTiers} className="mt-3 space-y-2.5">
            <textarea
              rows={5}
              value={tiersText}
              onChange={(e) => {
                tiersDirtyRef.current = true;
                setTiersText(e.target.value);
              }}
              className="w-full rounded-xl border border-slate-200 p-2.5 font-mono text-xs focus:border-[#0068FF] focus:outline-none"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[11px] text-slate-500">
                ADM nhắn bảng này vào <strong>chat riêng với Bot</strong> để tự cập nhật &amp; gửi toàn bộ{" "}
                <strong>{data?.beanGroupsCount ?? 0} nhóm 🫘</strong> (cách 10–30s/nhóm).
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="submit"
                  disabled={savingTiers || startingBroadcast}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  <Save className="h-3.5 w-3.5" />
                  {savingTiers ? "Đang lưu..." : "Chỉ lưu bảng"}
                </button>
                <button
                  type="button"
                  onClick={() => void handleStartBroadcast()}
                  disabled={savingTiers || startingBroadcast || (data?.beanGroupsCount ?? 0) === 0}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#0068FF] px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-600 disabled:opacity-50"
                >
                  <Send className="h-3.5 w-3.5" />
                  {startingBroadcast
                    ? "Đang khởi tạo..."
                    : `Cập nhật & Gửi ${data?.beanGroupsCount ?? 0} nhóm 🫘`}
                </button>
              </div>
            </div>
          </form>

          {data?.latestBroadcast && (
            <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-semibold text-slate-800">
                  {data.latestBroadcast.status === "running"
                    ? `📡 Đang gửi bảng rate: ${data.latestBroadcast.sentCount}/${data.latestBroadcast.totalGroups} nhóm 🫘 (10–30s/nhóm)`
                    : data.latestBroadcast.status === "completed"
                      ? `✅ Đợt gửi gần nhất hoàn tất: ${data.latestBroadcast.sentCount}/${data.latestBroadcast.totalGroups} nhóm 🫘`
                      : `⏸️ Đợt gửi đã dừng: ${data.latestBroadcast.sentCount}/${data.latestBroadcast.totalGroups} nhóm 🫘`}
                </div>
                <div className="flex items-center gap-1.5">
                  {data.latestBroadcast.status === "running" && (
                    <button
                      type="button"
                      onClick={() => void handleCancelBroadcast(data.latestBroadcast!.id)}
                      className="inline-flex items-center gap-1 rounded-lg bg-rose-100 px-2.5 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-200"
                    >
                      <Square className="h-3 w-3" />
                      Dừng gửi
                    </button>
                  )}
                  {data.latestBroadcast.failedCount > 0 &&
                    data.latestBroadcast.status !== "running" && (
                      <button
                        type="button"
                        onClick={() => void handleRetryBroadcast(data.latestBroadcast!.id)}
                        className="inline-flex items-center gap-1 rounded-lg bg-amber-100 px-2.5 py-1 text-[11px] font-semibold text-amber-800 hover:bg-amber-200"
                      >
                        <RefreshCw className="h-3 w-3" />
                        Gửi lại {data.latestBroadcast.failedCount} nhóm lỗi
                      </button>
                    )}
                </div>
              </div>
              {data.latestBroadcast.totalGroups > 0 && (
                <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-200">
                  <div
                    className={`h-full transition-all ${
                      data.latestBroadcast.status === "running"
                        ? "bg-[#0068FF]"
                        : "bg-emerald-500"
                    }`}
                    style={{
                      width: `${Math.min(
                        100,
                        Math.round(
                          ((data.latestBroadcast.sentCount + data.latestBroadcast.failedCount) /
                            data.latestBroadcast.totalGroups) *
                            100
                        )
                      )}%`,
                    }}
                  />
                </div>
              )}
              <div className="mt-1.5 flex flex-wrap gap-3 text-[11px] text-slate-500">
                <span>Thành công: {data.latestBroadcast.sentCount}</span>
                <span>Chờ gửi: {data.latestBroadcast.pendingCount}</span>
                {data.latestBroadcast.failedCount > 0 && (
                  <span className="font-semibold text-rose-600">
                    Lỗi: {data.latestBroadcast.failedCount}
                  </span>
                )}
                <span>Bởi: {data.latestBroadcast.requestedByName}</span>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* VietQR Payout STK & Default Memo Card */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-center gap-2">
            <QrCode className="h-4 w-4 text-[#0068FF]" />
            <div>
              <h4 className="text-sm font-bold text-slate-900">
                Tự động lưu STK &amp; gửi mã VietQR cho nhóm 🫘
              </h4>
              <p className="text-xs text-slate-500">
                Bot tự âm thầm đọc STK từ <strong>tin nhắn ghim</strong> của các nhóm <code>🫘</code> chưa có STK (không nhắn gì vào nhóm). Khi ADM hoặc khách nhắn STK mới (VD: <code>0917737282 MB bank</code>), Bot tự cập nhật theo STK mới nhất và gửi mã VietQR theo <strong>tổng số Dư</strong>!
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={syncingPinnedStks}
              onClick={() => void handleSyncPinnedStks()}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-semibold text-[#0068FF] hover:bg-blue-100 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncingPinnedStks ? "animate-spin" : ""}`} />
              {syncingPinnedStks ? "Đang quét ghim..." : "Quét âm thầm STK từ tin ghim"}
            </button>
            <button
              type="button"
              disabled={syncingHistoryStks}
              onClick={() => void handleSyncHistoryStks()}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800 hover:bg-amber-100 disabled:opacity-50"
              title="Âm thầm quét kết hợp: Tin ghim + 150 tin gần nhất + Bill ADMIN CK cũ (không lấy từ bill rút đậu)"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncingHistoryStks ? "animate-spin" : ""}`} />
              {syncingHistoryStks ? "Đang quét tổng hợp..." : "Quét tổng hợp STK (Ghim + Chat + Bill CK)"}
            </button>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-5 xl:grid-cols-2">
          {/* Global default transfer memo */}
          <form
            onSubmit={handleSaveVietQrNote}
            className="rounded-xl border border-slate-100 bg-slate-50/70 p-4"
          >
            <label className="block text-xs font-bold text-slate-800">
              Nội dung chuyển khoản mặc định trên VietQR (áp dụng chung)
            </label>
            <p className="mt-0.5 text-[11px] text-slate-500">
              Để trống = dùng nội dung chuyển khoản mặc định sẵn của app ngân hàng khi anh quét QR.
            </p>
            <div className="mt-2.5 flex gap-2">
              <input
                type="text"
                maxLength={50}
                value={vietqrDefaultNote}
                onChange={(e) => setVietqrDefaultNote(e.target.value)}
                placeholder="(Để trống = mặc định của app ngân hàng)"
                className="flex-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 outline-none focus:border-[#0068FF]"
              />
              <button
                type="submit"
                disabled={savingQrNote}
                className="inline-flex items-center gap-1 rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                Lưu
              </button>
            </div>
          </form>

          {/* Selected group payout bank account */}
          <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-bold text-slate-800">
                STK nhận tiền của nhóm đang chọn:{" "}
                <span className="text-[#0068FF]">{selectedGroup?.name || "(Chưa chọn nhóm)"}</span>
              </span>
              {selectedGroup?.payoutAccountNumber && selectedGroup?.payoutBankCode && (
                <button
                  type="button"
                  disabled={previewingQr}
                  onClick={() => void handlePreviewQr()}
                  className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1 text-[11px] font-semibold text-[#0068FF] hover:bg-blue-100 disabled:opacity-50"
                >
                  <QrCode className="h-3 w-3" />
                  {previewingQr ? "Đang tạo..." : "Xem thử QR"}
                </button>
              )}
            </div>

            {selectedGroup ? (
              <form onSubmit={handleSaveGroupPayout} className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-3">
                <select
                  value={payoutBankCode}
                  onChange={(e) => setPayoutBankCode(e.target.value)}
                  className="rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-900 outline-none focus:border-[#0068FF]"
                >
                  <option value="">-- Chọn ngân hàng --</option>
                  {vietBanks.map((b) => (
                    <option key={b.code} value={b.code}>
                      {b.displayName} ({b.code})
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  value={payoutAccountNumber}
                  onChange={(e) => setPayoutAccountNumber(e.target.value)}
                  placeholder="Số tài khoản (VD: 0917737282)"
                  className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 outline-none focus:border-[#0068FF]"
                />
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={payoutAccountName}
                    onChange={(e) => setPayoutAccountName(e.target.value)}
                    placeholder="Tên chủ TK (tuỳ chọn)"
                    className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 outline-none focus:border-[#0068FF]"
                  />
                  <button
                    type="submit"
                    disabled={savingPayout}
                    className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-[#0068FF] px-3 py-2 text-xs font-semibold text-white hover:bg-blue-600 disabled:opacity-50"
                  >
                    <Save className="h-3.5 w-3.5" />
                    Lưu
                  </button>
                </div>
              </form>
            ) : (
              <p className="mt-2 text-xs text-slate-400">
                Chọn một nhóm 🫘 ở cột bên trái để xem/chỉnh STK nhận tiền.
              </p>
            )}

            {previewQrUrl && (
              <div className="mt-3 flex items-center gap-3 rounded-xl border border-slate-200 bg-white p-3">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={previewQrUrl}
                  alt="VietQR Preview"
                  className="h-36 w-auto rounded-lg border border-slate-100"
                />
                <div className="text-xs text-slate-600">
                  <div className="font-bold text-slate-900">Ảnh mã VietQR mẫu (575,000 đ)</div>
                  <p className="mt-1">
                    Ngân hàng: <strong>{selectedGroup?.payoutBankName || selectedGroup?.payoutBankCode}</strong>
                  </p>
                  <p>
                    STK: <strong>{selectedGroup?.payoutAccountNumber}</strong>
                  </p>
                  {selectedGroup?.payoutAccountName && (
                    <p>
                      Chủ TK: <strong>{selectedGroup.payoutAccountName}</strong>
                    </p>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Unconfirmed Order Auto-Reminder Panel ("Hóa đơn chưa được xác nhận") */}
      <div className="rounded-2xl border border-rose-200 bg-gradient-to-br from-rose-50/50 to-white p-5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-rose-600" />
            <div>
              <h4 className="text-sm font-bold text-slate-900">
                Tự động cắt ảnh &amp; nhắc đơn &ldquo;Hóa đơn chưa được xác nhận&rdquo;
              </h4>
              <p className="text-xs text-slate-500">
                Mỗi <strong>5 phút</strong> F5 &amp; quét cả tháng hiện tại + tháng trước khi rảnh bill rút đậu (nhường tức thì &lt;50ms nếu có bill rút mới). Báo <strong>24/7</strong>, tối đa <strong>3 lần/ngày</strong>, cách nhau <strong>2 tiếng/lần</strong> kể từ thông báo đầu tiên.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {(data?.unconfirmedScanHint?.pendingQueueCount ?? 0) > 0 && (
              <span className="rounded-full bg-amber-100 px-2.5 py-1 text-[11px] font-semibold text-amber-800">
                Đang gửi giãn cách: {data?.unconfirmedScanHint?.pendingQueueCount} nhóm
              </span>
            )}
            <button
              type="button"
              disabled={scanningUnconf}
              onClick={() => void handleScanUnconfirmedNow()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${scanningUnconf ? "animate-spin" : ""}`} />
              Quét khi rảnh
            </button>
          </div>
        </div>

        <form onSubmit={handleSaveUnconfirmedConfig} className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-12">
          <div className="flex flex-col gap-2 lg:col-span-12">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/70 px-3 py-2">
              <div className="flex flex-wrap items-center gap-3">
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold text-amber-950">
                  <input
                    type="checkbox"
                    checked={remAutoFollowUp}
                    onChange={(e) => {
                      remDirtyRef.current = true;
                      setRemAutoFollowUp(e.target.checked);
                    }}
                    className="h-4 w-4 rounded border-amber-300 text-amber-600 focus:ring-amber-500"
                  />
                  Tự bấm &ldquo;Từ mình theo dõi → Xác nhận&rdquo; với đơn &ldquo;Chờ đánh giá chính thức&rdquo;
                </label>
                <span className="rounded-md bg-white/80 px-2 py-0.5 text-[11px] font-medium text-amber-900">
                  Chỉ đơn mới từ: <b>{remAutoFollowUpSince}</b>
                </span>
                {data?.unconfirmedScanHint?.lastAutoFollowUpAt && (
                  <span className="text-[11px] text-amber-700">
                    Bấm gần nhất: {formatDateTime(data.unconfirmedScanHint.lastAutoFollowUpAt)}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => {
                  const nowVn = new Intl.DateTimeFormat("sv-SE", {
                    timeZone: "Asia/Ho_Chi_Minh",
                    year: "numeric",
                    month: "2-digit",
                    day: "2-digit",
                    hour: "2-digit",
                    minute: "2-digit",
                    second: "2-digit",
                    hour12: false,
                  }).format(new Date());
                  remDirtyRef.current = true;
                  setRemAutoFollowUpSince(nowVn);
                }}
                className="rounded-lg border border-amber-300 bg-white px-2 py-1 text-[11px] font-semibold text-amber-800 hover:bg-amber-100"
              >
                Đặt mốc từ bây giờ
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-3 rounded-xl border border-emerald-200 bg-emerald-50/70 px-3 py-2">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold text-emerald-950">
                <input
                  type="checkbox"
                  checked={remAutoConfirmUnpaid}
                  onChange={(e) => {
                    remDirtyRef.current = true;
                    setRemAutoConfirmUnpaid(e.target.checked);
                  }}
                  className="h-4 w-4 rounded border-emerald-300 text-emerald-600 focus:ring-emerald-500"
                />
                Tự bấm &ldquo;Xác nhận → Tôi đã đọc và đồng ý → Xác nhận&rdquo; với đơn &ldquo;Chưa thanh toán&rdquo; &amp; &ldquo;Không nhận đơn đặt&rdquo;
              </label>
              {data?.unconfirmedScanHint?.lastAutoPayConfirmAt && (
                <span className="text-[11px] text-emerald-700">
                  Xác nhận gần nhất: {formatDateTime(data.unconfirmedScanHint.lastAutoPayConfirmAt)}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold text-slate-800">
                <input
                  type="checkbox"
                  checked={remEnabled}
                  onChange={(e) => {
                    remDirtyRef.current = true;
                    setRemEnabled(e.target.checked);
                  }}
                  className="h-4 w-4 rounded border-slate-300 text-rose-600 focus:ring-rose-500"
                />
                Bật tự động nhắc vào nhóm CTV &amp; 🫘 (kèm ảnh cắt thẻ đơn)
              </label>
              {data?.unconfirmedScanHint?.lastSyncAt && (
                <span className="text-[11px] text-slate-400">
                  Quét gần nhất: {formatDateTime(data.unconfirmedScanHint.lastSyncAt)}
                </span>
              )}
            </div>
          </div>

          <div className="lg:col-span-6">
            <label className="text-[11px] font-semibold text-slate-600">
              Nội dung tin nhắn kèm ảnh cắt thẻ
            </label>
            <input
              type="text"
              value={remMessageText}
              onChange={(e) => {
                remDirtyRef.current = true;
                setRemMessageText(e.target.value);
              }}
              className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 outline-none focus:border-rose-500"
            />
          </div>

          <div className="grid grid-cols-3 gap-2 lg:col-span-4">
            <div>
              <label className="text-[11px] font-semibold text-slate-600">Lần 1 (phút, 0=ngay)</label>
              <input
                type="number"
                min={0}
                max={1440}
                value={remFirstDelay}
                onChange={(e) => {
                  remDirtyRef.current = true;
                  setRemFirstDelay(e.target.value);
                }}
                className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-xs font-bold text-slate-900 outline-none focus:border-rose-500"
              />
            </div>
            <div>
              <label className="text-[11px] font-semibold text-slate-600">Lặp lại (phút, 120=2h)</label>
              <input
                type="number"
                min={30}
                max={4320}
                value={remRepeatInterval}
                onChange={(e) => {
                  remDirtyRef.current = true;
                  setRemRepeatInterval(e.target.value);
                }}
                className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-xs font-bold text-slate-900 outline-none focus:border-rose-500"
              />
            </div>
            <div>
              <label className="text-[11px] font-semibold text-slate-600">Tối đa (lần/ngày)</label>
              <input
                type="number"
                min={1}
                max={10}
                value={remMaxCount}
                onChange={(e) => {
                  remDirtyRef.current = true;
                  setRemMaxCount(e.target.value);
                }}
                className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-xs font-bold text-slate-900 outline-none focus:border-rose-500"
              />
            </div>
          </div>

          <div className="flex items-end lg:col-span-2">
            <button
              type="submit"
              disabled={savingRemCfg}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-rose-600 px-3 py-2 text-xs font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              Lưu cấu hình
            </button>
          </div>
        </form>

        {(data?.unconfirmedReminders?.length ?? 0) > 0 ? (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[720px] border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-rose-100 text-[11px] font-semibold text-slate-500 uppercase">
                  <th className="py-2 pr-3">Bigo ID &amp; Đậu</th>
                  <th className="py-2 pr-3">Nhóm Zalo khớp</th>
                  <th className="py-2 pr-3">Trạng thái nhắc</th>
                  <th className="py-2 text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(data?.unconfirmedReminders ?? []).slice(0, 30).map((r) => (
                  <tr key={r.portalOrderKey} className="hover:bg-rose-50/30">
                    <td className="py-2.5 pr-3 align-top">
                      <div className="font-bold text-slate-900">
                        {r.bigoId}
                        {r.portalNickname ? (
                          <span className="ml-1.5 font-normal text-slate-500">
                            ({r.portalNickname})
                          </span>
                        ) : null}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        ${r.usdAmount} • {formatNumber(r.beansAmount)} đậu
                        {r.orderTime ? ` • ${r.orderTime}` : ""}
                      </div>
                    </td>
                    <td className="py-2.5 pr-3 align-top">
                      {r.groupName ? (
                        <span className="font-semibold text-slate-800">{r.groupName}</span>
                      ) : (
                        <span className="text-[11px] text-slate-400">
                          Chưa khớp đơn trong sổ (không gửi bừa)
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 pr-3 align-top">
                      {r.status === "completed" ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700">
                          <CheckCircle2 className="h-3 w-3" />
                          Đã xác nhận xong
                        </span>
                      ) : r.status === "dismissed" ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-500">
                          Đã bỏ qua
                        </span>
                      ) : r.status === "maxed_out" ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
                          Đã nhắc đủ {r.reminderCount}/{data?.unconfirmedReminderConfig?.maxReminders ?? 3} lần
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full bg-rose-50 px-2.5 py-0.5 text-[11px] font-semibold text-rose-700">
                          <Clock className="h-3 w-3" />
                          Đang theo dõi ({r.reminderCount}/{data?.unconfirmedReminderConfig?.maxReminders ?? 3} lần)
                        </span>
                      )}
                      {r.lastRemindedAt && (
                        <div className="mt-0.5 text-[10.5px] text-slate-400">
                          Nhắc gần nhất: {formatDateTime(r.lastRemindedAt)}
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 text-right align-top">
                      {(r.status === "tracking" || r.status === "maxed_out") && (
                        <div className="inline-flex items-center gap-1.5">
                          {r.groupId && (
                            <button
                              type="button"
                              disabled={actingUnconfKey === r.portalOrderKey}
                              onClick={() => void handleRemindUnconfirmedNow(r.portalOrderKey)}
                              className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
                            >
                              <Send className="h-3 w-3" />
                              Nhắc ngay
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={actingUnconfKey === r.portalOrderKey}
                            onClick={() => void handleDismissUnconfirmed(r.portalOrderKey)}
                            className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2.5 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-200 disabled:opacity-50"
                          >
                            Bỏ qua
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="mt-3 text-xs text-slate-400">
            Chưa ghi nhận đơn nào ở trạng thái &ldquo;Hóa đơn chưa được xác nhận&rdquo; (khi tab Bigo rảnh Extension sẽ tự đồng bộ).
          </p>
        )}
      </div>

      {/* Withdrawal Orders Table */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h4 className="text-sm font-bold text-slate-900">
              Lịch sử đối chiếu Bill Rút Đậu ({data?.orders.length ?? 0} đơn)
            </h4>
            <p className="text-xs text-slate-500">
              Chỉ tự cộng tiền khi đã xác nhận có đơn thật trên trang <code>#/withdrawOrderList</code> của Bigo.
            </p>
          </div>
        </div>

        {!data || data.orders.length === 0 ? (
          <p className="py-10 text-center text-xs text-slate-400">
            Chưa có bill rút đậu nào được gửi vào Zalo.
          </p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[780px] border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-[11px] font-semibold text-slate-500 uppercase">
                  <th className="py-2 pr-3">Mã / Nhóm</th>
                  <th className="py-2 pr-3">Bigo ID &amp; Đậu</th>
                  <th className="py-2 pr-3 text-right">USD × Rate = VNĐ</th>
                  <th className="py-2 pr-3">Đối chiếu web Bigo</th>
                  <th className="py-2 text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.orders.map((o) => (
                  <tr key={o.id} className="hover:bg-slate-50/70">
                    <td className="py-3 pr-3 align-top">
                      <div className="font-mono font-bold text-slate-900">#{o.shortCode}</div>
                      <div className="text-[11px] font-medium text-slate-700">
                        {o.groupName || o.groupId}
                      </div>
                      <div className="text-[10.5px] text-slate-400">
                        {formatDateTime(o.createdAt)} • {o.senderName}
                      </div>
                    </td>
                    <td className="py-3 pr-3 align-top">
                      <div className="font-bold text-slate-900">{o.bigoId}</div>
                      <div className="text-[11px] text-slate-500">
                        {o.beansAmount > 0 ? `${formatNumber(o.beansAmount)} đậu` : ""}
                        {o.orderTime ? ` • ${o.orderTime}` : ""}
                      </div>
                      {o.portalNickname && (
                        <div className="text-[11px] text-slate-500">Nick: {o.portalNickname}</div>
                      )}
                    </td>
                    <td className="py-3 pr-3 text-right align-top">
                      <div className="font-bold text-slate-900">
                        ${o.usdAmount} × {o.rateUsed ? formatNumber(o.rateUsed) : "—"}
                      </div>
                      {o.status === "duplicate" ? (
                        <div className="text-[11px] font-medium text-sky-600">0 đ (không cộng)</div>
                      ) : (
                        <div className="font-bold text-emerald-700">
                          {o.vndAmount > 0 ? `+${formatVnd(o.vndAmount)}` : "—"}
                        </div>
                      )}
                    </td>
                    <td className="py-3 pr-3 align-top">
                      {o.status === "approved" ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700">
                          <ShieldCheck className="h-3.5 w-3.5" />
                          {o.portalVerified
                            ? `Đã đối chiếu Bigo${o.portalStatus ? ` (${o.portalStatus})` : ""}`
                            : "ADM duyệt tay"}
                        </span>
                      ) : o.status === "verifying" ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2.5 py-0.5 text-[11px] font-semibold text-blue-700">
                          <Clock className="h-3.5 w-3.5" />
                          Đang đối chiếu bigo.tv...
                        </span>
                      ) : o.status === "pending" ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
                          <AlertTriangle className="h-3.5 w-3.5" />
                          Chờ ADM duyệt
                        </span>
                      ) : o.status === "duplicate" ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-sky-50 px-2.5 py-0.5 text-[11px] font-semibold text-sky-700">
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          Bill xác nhận (trùng)
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600">
                          <XCircle className="h-3.5 w-3.5" />
                          Đã hủy
                        </span>
                      )}
                      {o.rejectReason && (
                        <p
                          className={`mt-1 max-w-xs text-[11px] ${
                            o.status === "duplicate" ? "text-sky-700" : "text-amber-700"
                          }`}
                        >
                          {o.rejectReason}
                        </p>
                      )}
                    </td>
                    <td className="py-3 text-right align-top">
                      {(o.status === "pending" || o.status === "verifying") && (
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={actingOrderId === o.id}
                            onClick={() => void handleReviewOrder(o.id, "approved")}
                            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                          >
                            <CheckCircle2 className="h-3 w-3" />
                            Duyệt
                          </button>
                          <button
                            type="button"
                            disabled={actingOrderId === o.id}
                            onClick={() => void handleReviewOrder(o.id, "rejected")}
                            className="inline-flex items-center gap-1 rounded-lg bg-rose-50 px-2.5 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                          >
                            Hủy
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
