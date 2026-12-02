"use client";

import { useEffect, useState } from "react";
import {
  CheckCircle2,
  Clock,
  Copy,
  Gem,
  QrCode,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Trash2,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import { api, formatDateTime, formatNumber, formatSignedVnd, formatVnd } from "@/lib/api";
import type { GroupSummary, LedgerEntry, ThuMode, TikMode, VietBankOption } from "@/lib/types";

interface LedgerTabProps {
  summary: GroupSummary;
  entries: LedgerEntry[];
  globalBcmsApprovePending?: boolean;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, type?: "success" | "error") => void;
  onGoToBills: () => void;
}

type QuickActionType =
  | "add_kc"
  | "sub_kc"
  | "manual_credit"
  | "manual_debit"
  | "balance_set";

function parseQuickNumber(raw: string): number {
  const s = raw.trim().toLowerCase().replace(/,/g, "");
  if (!s) return 0;
  const m = s.match(/^(\d+(?:\.\d+)?)m$/);
  if (m) return Math.round(Number(m[1]) * 1_000_000);
  const tr = s.match(/^(\d+(?:\.\d+)?)tr$/);
  if (tr) return Math.round(Number(tr[1]) * 1_000_000);
  const k = s.match(/^(\d+(?:\.\d+)?)k$/);
  if (k) return Math.round(Number(k[1]) * 1_000);
  const digits = Number(s.replace(/[^\d-]/g, ""));
  return Number.isFinite(digits) ? Math.round(digits) : 0;
}

export function LedgerTab({
  summary,
  entries,
  globalBcmsApprovePending = false,
  onRefresh,
  onNotify,
  onGoToBills,
}: LedgerTabProps) {
  const [rateInput, setRateInput] = useState(String(summary.group.kcRate || ""));
  const [savingRate, setSavingRate] = useState(false);

  const [thuRateInput, setThuRateInput] = useState(
    (summary.group.thuRate ?? 0) > 0 ? String(summary.group.thuRate) : ""
  );
  const [thuMode, setThuMode] = useState<ThuMode>(summary.group.thuMode ?? "credit");
  const [savingThu, setSavingThu] = useState(false);

  const [poRateInput, setPoRateInput] = useState(
    (summary.group.poRate ?? 0) > 0 ? String(summary.group.poRate) : ""
  );
  const [savingPoRate, setSavingPoRate] = useState(false);

  const [tikRateInput, setTikRateInput] = useState(
    (summary.group.tikRate ?? 0) > 0 ? String(summary.group.tikRate) : ""
  );
  const [tikMode, setTikMode] = useState<TikMode>(summary.group.tikMode ?? "debit");
  const [savingTik, setSavingTik] = useState(false);

  const [vietBanks, setVietBanks] = useState<VietBankOption[]>([]);
  const [payoutBankCode, setPayoutBankCode] = useState(summary.group.payoutBankCode ?? "");
  const [payoutAccountNumber, setPayoutAccountNumber] = useState(
    summary.group.payoutAccountNumber ?? ""
  );
  const [payoutAccountName, setPayoutAccountName] = useState(
    summary.group.payoutAccountName ?? ""
  );
  const [savingPayout, setSavingPayout] = useState(false);
  const [previewQrUrl, setPreviewQrUrl] = useState<string | null>(null);
  const [previewingQr, setPreviewingQr] = useState(false);

  const [actionType, setActionType] = useState<QuickActionType>("add_kc");
  const [valueInput, setValueInput] = useState("");
  const [noteInput, setNoteInput] = useState("");
  const [viaBcmsApprove, setViaBcmsApprove] = useState(
    summary.group.bcmsSyncMode === "approve_pending" || globalBcmsApprovePending
  );
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    void api.listVietBanks().then(setVietBanks).catch(() => undefined);
  }, []);

  useEffect(() => {
    setRateInput(summary.group.kcRate > 0 ? String(summary.group.kcRate) : "");
    setThuRateInput((summary.group.thuRate ?? 0) > 0 ? String(summary.group.thuRate) : "");
    setThuMode(summary.group.thuMode ?? "credit");
    setPoRateInput((summary.group.poRate ?? 0) > 0 ? String(summary.group.poRate) : "");
    setTikRateInput((summary.group.tikRate ?? 0) > 0 ? String(summary.group.tikRate) : "");
    setTikMode(summary.group.tikMode ?? "debit");
    setPayoutBankCode(summary.group.payoutBankCode ?? "");
    setPayoutAccountNumber(summary.group.payoutAccountNumber ?? "");
    setPayoutAccountName(summary.group.payoutAccountName ?? "");
    setPreviewQrUrl(null);
    setViaBcmsApprove(
      summary.group.bcmsSyncMode === "approve_pending" || globalBcmsApprovePending
    );
  }, [
    summary.group.id,
    summary.group.kcRate,
    summary.group.thuRate,
    summary.group.thuMode,
    summary.group.poRate,
    summary.group.tikRate,
    summary.group.tikMode,
    summary.group.payoutBankCode,
    summary.group.payoutAccountNumber,
    summary.group.payoutAccountName,
    summary.group.bcmsSyncMode,
    globalBcmsApprovePending,
  ]);

  const parsedValue = parseQuickNumber(valueInput);
  const previewVnd =
    actionType === "add_kc"
      ? -Math.round(Math.abs(parsedValue) * summary.group.kcRate)
      : actionType === "sub_kc"
        ? Math.round(Math.abs(parsedValue) * summary.group.kcRate)
        : actionType === "manual_credit"
          ? Math.abs(parsedValue)
          : actionType === "manual_debit"
            ? -Math.abs(parsedValue)
            : -Math.abs(parsedValue);

  async function handleSaveRate(e: React.FormEvent) {
    e.preventDefault();
    const num = Number(rateInput.replace(",", "."));
    if (!Number.isFinite(num) || num <= 0) {
      onNotify("Rate KC phải là số lớn hơn 0 (VD: 468 hoặc 469).", "error");
      return;
    }
    setSavingRate(true);
    try {
      await api.updateGroup(summary.group.id, { kcRate: num });
      await onRefresh();
      onNotify(`Đã cập nhật rate KC nhóm thành ${num} đ/KC!`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi lưu rate KC.", "error");
    } finally {
      setSavingRate(false);
    }
  }

  async function handleSaveThuConfig(nextModeOverride?: ThuMode) {
    const cleaned = thuRateInput.trim().replace(",", ".");
    const num = cleaned === "" ? 0 : Number(cleaned);
    if (!Number.isFinite(num) || num < 0) {
      onNotify("Rate thụ phải >= 0 (VD: 320, nhập 0 để tắt).", "error");
      return;
    }
    const modeToSave = nextModeOverride ?? thuMode;
    setSavingThu(true);
    try {
      await api.updateGroup(summary.group.id, { thuRate: num, thuMode: modeToSave });
      setThuMode(modeToSave);
      await onRefresh();
      onNotify(
        `Đã lưu tùy chọn Đập thụ: ${num > 0 ? `Rate ${num}` : "Tắt rate thụ"} • ${
          modeToSave === "debit"
            ? "Kiểu 2 (ADM bán thụ cho Khách: - tiền)"
            : "Kiểu 1 (Khách đập thụ cho ADM: + tiền & QR)"
        }`
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi lưu cấu hình Đập thụ.", "error");
    } finally {
      setSavingThu(false);
    }
  }

  async function handleSaveTikConfig(nextModeOverride?: TikMode) {
    const cleaned = tikRateInput.trim().replace(",", ".");
    const num = cleaned === "" ? 0 : Number(cleaned);
    if (!Number.isFinite(num) || num < 0) {
      onNotify("Rate Tik phải >= 0 (VD: 283.5 hoặc 277, nhập 0 để tắt).", "error");
      return;
    }
    const modeToSave = nextModeOverride ?? tikMode;
    setSavingTik(true);
    try {
      await api.updateGroup(summary.group.id, { tikRate: num, tikMode: modeToSave });
      setTikMode(modeToSave);
      await onRefresh();
      onNotify(
        `Đã lưu Nạp xu Tik: ${num > 0 ? `Rate ${num}` : "Tắt rate Tik"} • ${
          modeToSave === "credit"
            ? "Nhập xu đầu mối (+ Dư, khách gõ Tik ↵ 10k)"
            : "Nạp cho khách (- Nợ, chỉ ADM gõ Tik ↵ 10k)"
        }`
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi lưu cấu hình Nạp Tik.", "error");
    } finally {
      setSavingTik(false);
    }
  }

  async function handleSavePoRate(e: React.FormEvent) {
    e.preventDefault();
    const cleaned = poRateInput.trim().replace(/[.,](?=\d{3}\b)/g, "").replace(",", ".");
    const num = cleaned === "" ? 0 : Number(cleaned);
    if (!Number.isFinite(num) || num < 0) {
      onNotify("Rate Po phải >= 0 (VD: 26350, nhập 0 để tắt).", "error");
      return;
    }
    setSavingPoRate(true);
    try {
      await api.updateGroup(summary.group.id, { poRate: Math.round(num) });
      await onRefresh();
      onNotify(
        num > 0
          ? `Đã lưu rate Po nhóm thành ${Math.round(num)} đ/USD!`
          : "Đã tắt rate Po cho nhóm này."
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi lưu rate Po.", "error");
    } finally {
      setSavingPoRate(false);
    }
  }

  async function handleSaveGroupPayout(e: React.FormEvent) {
    e.preventDefault();
    setSavingPayout(true);
    try {
      const bank = vietBanks.find((b) => b.code === payoutBankCode);
      await api.updateGroup(summary.group.id, {
        payoutBankCode: payoutBankCode || null,
        payoutBankName: bank?.displayName ?? (payoutBankCode || null),
        payoutAccountNumber: payoutAccountNumber.trim() || null,
        payoutAccountName: payoutAccountName.trim() || null,
      });
      await onRefresh();
      onNotify(
        payoutAccountNumber.trim()
          ? "Đã lưu STK nhận tiền & bật tự tạo mã VietQR cho nhóm!"
          : "Đã xóa STK nhận tiền của nhóm."
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi lưu STK nhận tiền.", "error");
    } finally {
      setSavingPayout(false);
    }
  }

  async function handlePreviewQr() {
    setPreviewingQr(true);
    try {
      const amount = Math.max(100_000, summary.stats.currentBalance > 0 ? summary.stats.currentBalance : 1_000_000);
      const res = await api.previewGroupVietQr(summary.group.id, amount);
      setPreviewQrUrl(res.qrUrl);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không tạo được ảnh mã QR.", "error");
    } finally {
      setPreviewingQr(false);
    }
  }

  async function handleSubmitEntry(e: React.FormEvent) {
    e.preventDefault();
    const rawNum = parseQuickNumber(valueInput);
    if (actionType !== "balance_set" && rawNum <= 0) {
      onNotify("Vui lòng nhập số lượng hoặc số tiền lớn hơn 0.", "error");
      return;
    }

    setSubmitting(true);
    try {
      if (actionType === "add_kc" || actionType === "sub_kc") {
        const res = await api.createEntry(summary.group.id, {
          entryType: actionType,
          kcAmount: Math.abs(rawNum),
          note: noteInput.trim() || null,
          viaBcmsApprovePending: actionType === "add_kc" && viaBcmsApprove,
        });
        if ("queuedBcmsTask" in res) {
          setValueInput("");
          setNoteInput("");
          onNotify(
            res.extensionOnline
              ? `⏳ Đã gửi lệnh #${res.queuedBcmsTask.shortCode} sang bcms.live kiểm tra khớp ${formatNumber(Math.abs(rawNum))} KC & tự duyệt!`
              : `⏳ Đã tạo lệnh #${res.queuedBcmsTask.shortCode} — hãy mở tab https://bcms.live/fund/request-pending đã cài Extension để tự duyệt!`
          );
          return;
        }
      } else if (actionType === "balance_set") {
        // Default positive input on "Set nợ" means negative debt; allow explicit "+" for positive credit
        const isExplicitPlus = valueInput.trim().startsWith("+");
        const target =
          rawNum === 0 ? 0 : isExplicitPlus ? Math.abs(rawNum) : -Math.abs(rawNum);
        await api.createEntry(summary.group.id, {
          entryType: "balance_set",
          amountVnd: target,
          note: noteInput.trim() || "Chốt nợ đầu kỳ từ Web",
        });
      } else {
        await api.createEntry(summary.group.id, {
          entryType: actionType,
          amountVnd: Math.abs(rawNum),
          note: noteInput.trim() || null,
        });
      }
      setValueInput("");
      setNoteInput("");
      await onRefresh();
      onNotify("Đã ghi sổ công nợ thành công!");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi ghi sổ.", "error");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleUndo() {
    if (!confirm("Hoàn tác giao dịch gần nhất của nhóm này?")) return;
    try {
      const res = await api.undoLatestEntry(summary.group.id);
      await onRefresh();
      onNotify(`Đã hoàn tác #${res.undone.shortCode}.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không thể hoàn tác.", "error");
    }
  }

  async function handleDeleteEntry(entry: LedgerEntry) {
    if (!confirm(`Xóa dòng sổ #${entry.shortCode} (${formatSignedVnd(entry.vndDelta)})?`)) return;
    try {
      await api.deleteEntry(summary.group.id, entry.id);
      await onRefresh();
      onNotify(`Đã xóa dòng #${entry.shortCode} và tính lại công nợ.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi xóa dòng sổ.", "error");
    }
  }

  function copyDebtReport() {
    const s = summary.stats;
    const balLine =
      s.currentBalance < 0
        ? `Còn nợ: ${formatVnd(s.currentBalance)}`
        : s.currentBalance === 0
          ? "Còn nợ: 0 đ (Đã hết nợ)"
          : `Còn dư: +${formatVnd(s.currentBalance)}`;

    const text = [
      `📊 CÔNG NỢ — ${summary.group.name}`,
      `Rate KC: ${summary.group.kcRate || "Chưa cài"}`,
      `Hôm nay: ${formatNumber(s.todayKcSold)} KC (-${formatVnd(s.todayKcValueVnd)}) | Đã CK: +${formatVnd(s.todayCreditedVnd)}`,
      balLine,
    ].join("\n");
    void navigator.clipboard.writeText(text);
    onNotify("Đã sao chép công nợ để dán vào nhóm Zalo!");
  }

  const bal = summary.stats.currentBalance;
  const isBeanGroup = summary.group.name.includes("🫘");
  const lowerNfcName = summary.group.name.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
  const isThuNamedGroup =
    Boolean(lowerNfcName) &&
    !/^thu\s+h[ồo]i(?=$|[\s\-_.:/|(+])/.test(lowerNfcName) &&
    /^th[ụu](?=$|[\s\-_.:/|(+])/.test(lowerNfcName);
  const normGroupName = summary.group.name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  const isPoSpecialGroup =
    normGroupName === "ctv tung nhi ck" ||
    normGroupName === "ctv test" ||
    (normGroupName.includes("tung nhi") && /\bck\b/.test(normGroupName)) ||
    (summary.group.poRate ?? 0) > 0;
  const showPayoutQrSection =
    !isPoSpecialGroup && (isBeanGroup || (thuMode === "credit" && isThuNamedGroup));

  return (
    <div className="space-y-6">
      {/* Top Hero Row: Current Balance + Group KC Rate */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold tracking-wide text-slate-500 uppercase">
              {bal < 0 ? "CTV Đang Nợ (Công nợ hiện tại)" : bal > 0 ? "CTV Đang Dư Tiền" : "Công nợ hiện tại"}
            </span>
            <button
              type="button"
              onClick={copyDebtReport}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              <Copy className="h-3.5 w-3.5" />
              Copy báo nợ
            </button>
          </div>
          <p
            className={`mt-2 text-3xl font-extrabold tracking-tight ${
              bal < 0 ? "text-rose-600" : bal > 0 ? "text-emerald-600" : "text-slate-800"
            }`}
          >
            {bal > 0 ? `+${formatVnd(bal)}` : formatVnd(bal)}
          </p>
          <p className="mt-1.5 text-xs text-slate-500">
            Tổng bán: <strong>{formatNumber(summary.stats.totalKcSold)} KC</strong> • Tổng đã CK:{" "}
            <strong className="text-emerald-700">
              +{formatVnd(summary.stats.totalCreditedVnd)}
            </strong>
          </p>
        </div>

        {/* Rate KC inline editor */}
        <form
          onSubmit={handleSaveRate}
          className="flex flex-col justify-between rounded-2xl border border-blue-200 bg-gradient-to-br from-blue-50/80 to-white p-5 shadow-xs lg:col-span-4"
        >
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-800 uppercase">
              <Gem className="h-4 w-4 text-[#0068FF]" />
              Rate KC riêng của nhóm
            </span>
            <span className="font-mono text-[11px] text-blue-600">Lệnh: rate kc 469</span>
          </div>
          <div className="mt-3 flex items-center gap-2">
            <input
              type="text"
              inputMode="decimal"
              value={rateInput}
              onChange={(e) => setRateInput(e.target.value)}
              placeholder="VD: 468 hoặc 469"
              className="min-w-0 flex-1 rounded-xl border border-blue-200 bg-white px-3.5 py-2 text-xl font-bold text-slate-900 outline-none focus:border-[#0068FF]"
            />
            <button
              type="submit"
              disabled={savingRate}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[#0068FF] px-4 py-2.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              <Save className="h-4 w-4" />
              Lưu rate
            </button>
          </div>
          <p className="mt-2 text-[11px] text-slate-500">
            VD: 50,000 KC × {summary.group.kcRate || 469} ={" "}
            <strong>{formatVnd(50_000 * (summary.group.kcRate || 469))}</strong>
          </p>
        </form>

        {/* Today KPIs + Pending Bills */}
        <div className="grid grid-cols-2 gap-3 lg:col-span-3">
          <div className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-xs">
            <div className="flex items-center justify-between text-[11px] text-slate-500">
              <span>KC hôm nay</span>
              <TrendingDown className="h-3.5 w-3.5 text-rose-500" />
            </div>
            <p className="mt-1.5 text-base font-bold text-slate-900">
              {formatNumber(summary.stats.todayKcSold)}
            </p>
            <p className="text-[11px] text-rose-600">
              -{formatVnd(summary.stats.todayKcValueVnd)}
            </p>
          </div>

          <div className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-xs">
            <div className="flex items-center justify-between text-[11px] text-slate-500">
              <span>CK hôm nay</span>
              <TrendingUp className="h-3.5 w-3.5 text-emerald-500" />
            </div>
            <p className="mt-1.5 text-base font-bold text-emerald-700">
              +{formatVnd(summary.stats.todayCreditedVnd)}
            </p>
            <button
              type="button"
              onClick={onGoToBills}
              className="mt-0.5 inline-flex items-center gap-1 text-[11px] font-medium text-amber-600 hover:underline"
            >
              {summary.stats.pendingBillsCount > 0 ? (
                <>
                  <Clock className="h-3 w-3" />
                  {summary.stats.pendingBillsCount} bill chờ duyệt →
                </>
              ) : (
                <>
                  <CheckCircle2 className="h-3 w-3 text-emerald-500" />
                  <span className="text-slate-400">0 bill tồn</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Special PO USD Import Card (shown for CTV Tùng Nhi Ck or any group with poRate > 0) */}
      {isPoSpecialGroup && (
        <form
          onSubmit={handleSavePoRate}
          className="rounded-2xl border border-emerald-200 bg-gradient-to-br from-emerald-50/70 to-white p-5 shadow-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-bold tracking-wide text-emerald-900 uppercase">
              💵 Nhóm Nhập Đô (PingPong / PO USD)
            </h3>
            <span className="font-mono text-[11px] text-emerald-700">
              Lệnh Zalo (mọi thành viên): @Bot rate po 26350 • @Bot add po 6415 • gửi ảnh bill PingPong
            </span>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <div className="flex min-w-[240px] flex-1 items-center gap-2">
              <input
                type="text"
                inputMode="numeric"
                value={poRateInput}
                onChange={(e) => setPoRateInput(e.target.value)}
                placeholder="Rate Po (VD: 26350)"
                className="min-w-0 flex-1 rounded-xl border border-emerald-200 bg-white px-3.5 py-2 text-base font-bold text-slate-900 outline-none focus:border-emerald-500"
              />
              <button
                type="submit"
                disabled={savingPoRate}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                Lưu rate Po
              </button>
            </div>
            <p className="text-[11px] text-slate-600">
              {(summary.group.poRate ?? 0) > 0 ? (
                <>
                  Đang bật: <code>Po: 1000*{summary.group.poRate}: +{formatVnd(1000 * (summary.group.poRate ?? 0))}</code>
                </>
              ) : (
                "Chưa cài rate Po — nhắn @Bot rate po 26350 trong nhóm hoặc lưu tại đây."
              )}
            </p>
          </div>
        </form>
      )}

      {/* Per-Group Đập thụ & VietQR Payout Options Card */}
      <div className="rounded-2xl border border-violet-200 bg-gradient-to-br from-violet-50/60 to-white p-5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="h-4 w-4 text-violet-600" />
            <h3 className="text-xs font-bold tracking-wide text-violet-900 uppercase">
              Tùy chọn Đập thụ riêng của nhóm
            </h3>
          </div>
          <span className="font-mono text-[11px] text-violet-600">
            Lệnh Zalo: @Bot Rate thụ 320 • @Bot thụ kiểu 1 / 2
          </span>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Rate thụ input */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleSaveThuConfig();
            }}
            className="flex flex-col justify-between gap-2 lg:col-span-4"
          >
            <label className="text-[11px] font-semibold text-slate-600">
              Rate thụ (đ / 1 thụ — nhập 0 để tắt)
            </label>
            <div className="flex items-center gap-2">
              <input
                type="text"
                inputMode="decimal"
                value={thuRateInput}
                onChange={(e) => setThuRateInput(e.target.value)}
                placeholder="VD: 320"
                className="min-w-0 flex-1 rounded-xl border border-violet-200 bg-white px-3 py-2 text-base font-bold text-slate-900 outline-none focus:border-violet-500"
              />
              <button
                type="submit"
                disabled={savingThu}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-violet-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-violet-700 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                Lưu
              </button>
            </div>
            <p className="text-[11px] text-slate-500">
              Cú pháp 2 dòng: <code className="rounded bg-slate-100 px-1">Abc ↵ 10k</code>{" "}
              {(summary.group.thuRate ?? 0) > 0
                ? `= ${thuMode === "debit" ? "-" : "+"}${formatVnd(10_000 * (summary.group.thuRate ?? 0))}`
                : "(đang tắt)"}
            </p>
          </form>

          {/* Kiểu 1 vs Kiểu 2 mode selector */}
          <div className="lg:col-span-8">
            <label className="text-[11px] font-semibold text-slate-600">
              Chế độ Đập thụ áp dụng cho nhóm này
            </label>
            <div className="mt-1.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                disabled={savingThu}
                onClick={() => void handleSaveThuConfig("credit")}
                className={`rounded-xl border p-3 text-left transition ${
                  thuMode === "credit"
                    ? "border-emerald-500 bg-emerald-50/80 ring-1 ring-emerald-500"
                    : "border-slate-200 bg-white hover:border-slate-300"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-emerald-900">
                    Kiểu 1: Khách đập thụ cho ADM (+)
                  </span>
                  {thuMode === "credit" && (
                    <span className="rounded-full bg-emerald-600 px-2 py-0.5 text-[10px] font-bold text-white">
                      Đang chọn
                    </span>
                  )}
                </div>
                <p className="mt-1 text-[11px] text-slate-600">
                  Khách bán thụ cho ADM ➔ cộng <strong>Dư (+)</strong> &amp; tự tạo mã{" "}
                  <strong>VietQR tổng Dư</strong> để ADM thanh toán.
                </p>
              </button>

              <button
                type="button"
                disabled={savingThu}
                onClick={() => void handleSaveThuConfig("debit")}
                className={`rounded-xl border p-3 text-left transition ${
                  thuMode === "debit"
                    ? "border-rose-500 bg-rose-50/80 ring-1 ring-rose-500"
                    : "border-slate-200 bg-white hover:border-slate-300"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-rose-900">
                    Kiểu 2: ADM bán thụ cho Khách (-)
                  </span>
                  {thuMode === "debit" && (
                    <span className="rounded-full bg-rose-600 px-2 py-0.5 text-[10px] font-bold text-white">
                      Đang chọn
                    </span>
                  )}
                </div>
                <p className="mt-1 text-[11px] text-slate-600">
                  Chỉ <strong>ADM</strong> nhắn 2 dòng mới tính <strong>âm (-)</strong>. Khách CK
                  vào STK ADM sẽ tự cộng Dư (+).
                </p>
              </button>
            </div>
          </div>
        </div>

        {/* Customer Payout STK & VietQR quick panel for Kiểu 1 Thụ & 🫘 groups */}
        {showPayoutQrSection && (
          <form
            onSubmit={handleSaveGroupPayout}
            className="mt-4 border-t border-violet-200/70 pt-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-800">
                <QrCode className="h-4 w-4 text-emerald-600" />
                STK nhận tiền của khách (tự gửi mã VietQR tổng Dư khi đập thụ / rút đậu)
              </span>
              <span className="text-[11px] text-slate-500">
                Hoặc khách nhắn thẳng trong Zalo VD: <code>0917737282 MB bank</code>
              </span>
            </div>
            <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-12">
              <select
                value={payoutBankCode}
                onChange={(e) => setPayoutBankCode(e.target.value)}
                className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800 outline-none focus:border-emerald-500 sm:col-span-3"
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
                placeholder="Số tài khoản khách..."
                className="rounded-xl border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 outline-none focus:border-emerald-500 sm:col-span-3"
              />
              <input
                type="text"
                value={payoutAccountName}
                onChange={(e) => setPayoutAccountName(e.target.value)}
                placeholder="Tên chủ TK (tuỳ chọn)"
                className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 outline-none focus:border-emerald-500 sm:col-span-3"
              />
              <div className="flex items-center gap-1.5 sm:col-span-3">
                <button
                  type="submit"
                  disabled={savingPayout}
                  className="inline-flex flex-1 items-center justify-center gap-1 rounded-xl bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  <Save className="h-3.5 w-3.5" />
                  Lưu STK
                </button>
                {summary.group.payoutAccountNumber && summary.group.payoutBankCode && (
                  <button
                    type="button"
                    disabled={previewingQr}
                    onClick={() => void handlePreviewQr()}
                    className="inline-flex items-center gap-1 rounded-xl border border-emerald-200 bg-emerald-50 px-2.5 py-2 text-xs font-semibold text-emerald-700 hover:bg-emerald-100 disabled:opacity-50"
                  >
                    <QrCode className="h-3.5 w-3.5" />
                    Thử QR
                  </button>
                )}
              </div>
            </div>
            {previewQrUrl && (
              <div className="mt-3 flex items-center gap-3 rounded-xl border border-emerald-200 bg-white p-3">
                <img
                  src={previewQrUrl}
                  alt="VietQR Preview"
                  className="h-32 w-auto rounded-lg border border-slate-200"
                />
                <div className="text-xs text-slate-600">
                  <p className="font-bold text-slate-900">
                    {summary.group.payoutBankName || summary.group.payoutBankCode} —{" "}
                    {summary.group.payoutAccountNumber}
                  </p>
                  {summary.group.payoutAccountName && <p>{summary.group.payoutAccountName}</p>}
                  <p className="mt-1 text-[11px] text-emerald-700">
                    Khi khách đập thụ ở Kiểu 1, bot sẽ tự gửi ảnh QR theo đúng tổng Dư ngay dưới tin chốt!
                  </p>
                </div>
              </div>
            )}
          </form>
        )}
      </div>

      {/* Per-Group Nạp xu Tik Card */}
      <div className="rounded-2xl border border-fuchsia-200 bg-gradient-to-br from-fuchsia-50/50 to-white p-5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="h-4 w-4 text-fuchsia-600" />
            <h3 className="text-xs font-bold tracking-wide text-fuchsia-950 uppercase">
              Nạp xu Tik (cú pháp 2 dòng: Tik ↵ 10k)
            </h3>
          </div>
          <span className="font-mono text-[11px] text-fuchsia-700">
            Lệnh Zalo: @Bot rate tik 283.5 • @Bot rate tik chung 283.5
          </span>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-4 lg:grid-cols-12">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleSaveTikConfig();
            }}
            className="flex flex-col justify-between gap-2 lg:col-span-4"
          >
            <label className="text-[11px] font-semibold text-slate-600">
              Rate Tik (đ / 1 xu — nhập 0 để tắt)
            </label>
            <div className="flex items-center gap-2">
              <input
                type="text"
                inputMode="decimal"
                value={tikRateInput}
                onChange={(e) => setTikRateInput(e.target.value)}
                placeholder="VD: 283.5 hoặc 277"
                className="min-w-0 flex-1 rounded-xl border border-fuchsia-200 bg-white px-3 py-2 text-base font-bold text-slate-900 outline-none focus:border-fuchsia-500"
              />
              <button
                type="submit"
                disabled={savingTik}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-fuchsia-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-fuchsia-700 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                Lưu
              </button>
            </div>
            <p className="text-[11px] text-slate-500">
              <code className="rounded bg-slate-100 px-1">Tik ↵ 10k</code>{" "}
              {(summary.group.tikRate ?? 0) > 0
                ? `= ${tikMode === "credit" ? "+" : "-"}${formatVnd(Math.round(10_000 * (summary.group.tikRate ?? 0)))}`
                : "(đang tắt)"}
            </p>
          </form>

          <div className="lg:col-span-8">
            <label className="text-[11px] font-semibold text-slate-600">
              Chế độ Nạp Tik áp dụng cho nhóm này
            </label>
            <div className="mt-1.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                disabled={savingTik}
                onClick={() => void handleSaveTikConfig("debit")}
                className={`rounded-xl border p-3 text-left transition ${
                  tikMode === "debit"
                    ? "border-fuchsia-500 bg-fuchsia-50/80 ring-1 ring-fuchsia-500"
                    : "border-slate-200 bg-white hover:border-slate-300"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-fuchsia-950">
                    Nạp cho khách (-) • Mặc định CTV &amp; 🫘
                  </span>
                  {tikMode === "debit" && (
                    <span className="rounded-full bg-fuchsia-600 px-2 py-0.5 text-[10px] font-bold text-white">
                      Đang chọn
                    </span>
                  )}
                </div>
                <p className="mt-1 text-[11px] text-slate-600">
                  Chỉ <strong>ADM</strong> nhắn <code>Tik ↵ 10k</code> mới tính{" "}
                  <strong>nợ thêm (-)</strong> vào số dư khách.
                </p>
              </button>

              <button
                type="button"
                disabled={savingTik}
                onClick={() => void handleSaveTikConfig("credit")}
                className={`rounded-xl border p-3 text-left transition ${
                  tikMode === "credit"
                    ? "border-teal-500 bg-teal-50/80 ring-1 ring-teal-500"
                    : "border-slate-200 bg-white hover:border-slate-300"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-teal-950">
                    Nhập xu đầu mối (+) • Nhóm ✅ Nạp Tik
                  </span>
                  {tikMode === "credit" && (
                    <span className="rounded-full bg-teal-600 px-2 py-0.5 text-[10px] font-bold text-white">
                      Đang chọn
                    </span>
                  )}
                </div>
                <p className="mt-1 text-[11px] text-slate-600">
                  Khách nhắn <code>Tik ↵ 10k</code> cộng <strong>Dư (+)</strong>. Khi{" "}
                  <strong>ADM chuyển khoản</strong> sẽ tự trừ vào số dư.
                </p>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Main Content: Quick Entry Form + Statement Table */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        {/* Quick Entry Form */}
        <form
          onSubmit={handleSubmitEntry}
          className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs xl:col-span-4"
        >
          <h3 className="text-base font-semibold text-slate-900">Ghi sổ nhanh từ Web</h3>
          <p className="mt-0.5 text-xs text-slate-500">
            Đồng bộ tức thì với số dư công nợ của Bot Zalo
          </p>

          <div className="mt-3 grid grid-cols-2 gap-1.5 text-xs font-semibold">
            {(
              [
                ["add_kc", "Add KC (Bán)", "bg-rose-600 text-white"],
                ["manual_credit", "Nhận CK (+)", "bg-emerald-600 text-white"],
                ["sub_kc", "Trừ/Hoàn KC", "bg-sky-600 text-white"],
                ["manual_debit", "Ghi nợ (-)", "bg-amber-600 text-white"],
              ] as const
            ).map(([key, label, activeCls]) => (
              <button
                key={key}
                type="button"
                onClick={() => setActionType(key)}
                className={`rounded-xl px-2.5 py-2 transition ${
                  actionType === key
                    ? activeCls
                    : "border border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
                }`}
              >
                {label}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setActionType("balance_set")}
              className={`col-span-2 rounded-xl px-2.5 py-1.5 transition ${
                actionType === "balance_set"
                  ? "bg-slate-900 text-white"
                  : "border border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
              }`}
            >
              Đặt mốc nợ / số dư gốc (@Bot nợ / @Bot Dư)
            </button>
          </div>

          <div className="mt-4 space-y-3">
            <div>
              <label className="block text-xs font-medium text-slate-700">
                {actionType === "add_kc" || actionType === "sub_kc"
                  ? "Số lượng KC (gõ được 50k, 250k, 1.5m...)"
                  : actionType === "balance_set"
                    ? "Số nợ mục tiêu VNĐ (VD: 73613030 hoặc +5tr nếu khách dư)"
                    : "Số tiền VNĐ (gõ được 50tr, 500k, 23450000...)"}
              </label>
              <input
                type="text"
                value={valueInput}
                onChange={(e) => setValueInput(e.target.value)}
                placeholder={
                  actionType === "add_kc" || actionType === "sub_kc"
                    ? "VD: 50k hoặc 250k"
                    : "VD: 50tr hoặc 23450000"
                }
                className="mt-1 w-full rounded-xl border border-slate-200 px-3 py-2 text-sm font-semibold outline-none focus:border-[#0068FF]"
                required
              />
            </div>

            {parsedValue > 0 && (
              <div className="rounded-xl bg-slate-50 px-3 py-2 text-xs">
                {actionType === "add_kc" || actionType === "sub_kc" ? (
                  <p className="text-slate-700">
                    {formatNumber(Math.abs(parsedValue))} KC ×{" "}
                    <strong>{summary.group.kcRate}</strong> ={" "}
                    <strong
                      className={actionType === "add_kc" ? "text-rose-600" : "text-emerald-600"}
                    >
                      {formatSignedVnd(previewVnd)}
                    </strong>
                  </p>
                ) : actionType === "balance_set" ? (
                  <p className="text-slate-700">
                    Đặt công nợ mới thành:{" "}
                    <strong>
                      {valueInput.trim().startsWith("+")
                        ? `+${formatVnd(Math.abs(parsedValue))}`
                        : formatVnd(-Math.abs(parsedValue))}
                    </strong>
                  </p>
                ) : (
                  <p className="text-slate-700">
                    Biến động công nợ:{" "}
                    <strong
                      className={
                        actionType === "manual_credit" ? "text-emerald-600" : "text-rose-600"
                      }
                    >
                      {formatSignedVnd(previewVnd)}
                    </strong>
                  </p>
                )}
              </div>
            )}

            <div>
              <label className="block text-xs font-medium text-slate-700">
                Ghi chú (không bắt buộc)
              </label>
              <input
                type="text"
                value={noteInput}
                onChange={(e) => setNoteInput(e.target.value)}
                placeholder="VD: Đơn sáng, khách CK VCB..."
                className="mt-1 w-full rounded-xl border border-slate-200 px-3 py-2 text-sm outline-none focus:border-[#0068FF]"
              />
            </div>

            {actionType === "add_kc" && (
              <label className="flex cursor-pointer items-start gap-2 rounded-xl border border-blue-100 bg-blue-50/60 p-2.5 text-xs text-blue-950">
                <input
                  type="checkbox"
                  checked={viaBcmsApprove}
                  onChange={(e) => setViaBcmsApprove(e.target.checked)}
                  className="mt-0.5 accent-[#0068FF]"
                />
                <span>
                  Vào <strong>bcms.live</strong> duyệt đơn chờ khớp số KC trước, khớp mới tính
                  tiền &amp; báo Zalo
                </span>
              </label>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full rounded-xl bg-[#0068FF] px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {submitting
                ? "Đang xử lý..."
                : actionType === "add_kc" && viaBcmsApprove
                  ? "Kiểm tra & Duyệt trên bcms.live"
                  : "Xác nhận ghi sổ"}
            </button>
          </div>
        </form>

        {/* Ledger Statement Table */}
        <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs xl:col-span-8">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                Sao kê công nợ chi tiết ({entries.length} dòng)
              </h3>
              <p className="text-xs text-slate-500">
                Mọi lệnh Add KC, Trừ KC và Bill chuyển khoản AI duyệt đều lưu vết tại đây
              </p>
            </div>
            {entries.length > 0 && (
              <button
                type="button"
                onClick={handleUndo}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Hoàn tác lệnh gần nhất
              </button>
            )}
          </div>

          {entries.length === 0 ? (
            <p className="py-12 text-center text-sm text-slate-400">
              Chưa có giao dịch nào trong nhóm. Gõ{" "}
              <code className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-700">
                add kc 50k
              </code>{" "}
              hoặc nhập ở form bên trái.
            </p>
          ) : (
            <div className="mt-4 overflow-x-auto">
              <table className="w-full min-w-[640px] border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-[11px] font-semibold text-slate-500 uppercase">
                    <th className="py-2 pr-3">Mã / Thời gian</th>
                    <th className="py-2 pr-3">Loại &amp; Chi tiết</th>
                    <th className="py-2 pr-3 text-right">Biến động VNĐ</th>
                    <th className="py-2 pr-3 text-right">Dư nợ sau GD</th>
                    <th className="py-2 text-right">Xóa</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {entries.map((entry) => {
                    const badgeMap: Record<
                      LedgerEntry["entryType"],
                      { label: string; cls: string }
                    > = {
                      add_kc: { label: "ADD KC", cls: "bg-rose-50 text-rose-700" },
                      sub_kc: { label: "TRỪ KC", cls: "bg-sky-50 text-sky-700" },
                      bill_credit: { label: "CTV CK AI (+)", cls: "bg-emerald-50 text-emerald-700" },
                      bill_debit: { label: "ADMIN CK AI (-)", cls: "bg-orange-50 text-orange-700" },
                      bean_withdraw: { label: "RÚT ĐẬU BIGO (+)", cls: "bg-amber-50 text-amber-700" },
                      manual_credit: { label: "NHẬN TIỀN", cls: "bg-emerald-50 text-emerald-700" },
                      manual_debit: { label: "GHI NỢ", cls: "bg-amber-50 text-amber-700" },
                      balance_set: { label: "CHỐT DƯ", cls: "bg-slate-100 text-slate-700" },
                    };
                    const badge = badgeMap[entry.entryType];
                    return (
                      <tr key={entry.id} className="hover:bg-slate-50/70">
                        <td className="py-3 pr-3 align-top">
                          <span className="font-mono font-bold text-slate-800">
                            #{entry.shortCode}
                          </span>
                          <p className="mt-0.5 text-[11px] text-slate-400">
                            {formatDateTime(entry.createdAt)}
                          </p>
                        </td>
                        <td className="py-3 pr-3 align-top">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`rounded-md px-1.5 py-0.5 text-[10px] font-bold ${badge.cls}`}
                            >
                              {badge.label}
                            </span>
                            {entry.kcAmount !== 0 && (
                              <span className="font-semibold text-slate-900">
                                {formatNumber(Math.abs(entry.kcAmount))} KC × rate{" "}
                                {entry.rateUsed ?? 0}
                              </span>
                            )}
                          </div>
                          {entry.note && (
                            <p className="mt-1 text-slate-600">{entry.note}</p>
                          )}
                          {entry.createdByName && (
                            <p className="mt-0.5 text-[11px] text-slate-400">
                              Bởi: {entry.createdByName}
                            </p>
                          )}
                        </td>
                        <td
                          className={`py-3 pr-3 text-right align-top font-mono text-sm font-bold ${
                            entry.vndDelta < 0 ? "text-rose-600" : "text-emerald-600"
                          }`}
                        >
                          {formatSignedVnd(entry.vndDelta)}
                        </td>
                        <td className="py-3 pr-3 text-right align-top font-mono font-semibold text-slate-800">
                          {entry.balanceAfter > 0
                            ? `+${formatVnd(entry.balanceAfter)}`
                            : formatVnd(entry.balanceAfter)}
                        </td>
                        <td className="py-3 text-right align-top">
                          <button
                            type="button"
                            onClick={() => handleDeleteEntry(entry)}
                            title="Xóa dòng này"
                            className="rounded-lg p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
