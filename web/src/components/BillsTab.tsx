"use client";

import { useState } from "react";
import {
  AlertTriangle,
  Building2,
  Check,
  Clock,
  ExternalLink,
  Image as ImageIcon,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { api, formatDateTime, formatVnd } from "@/lib/api";
import type { BillDirection, BillStatus, TransferBill } from "@/lib/types";

interface BillsTabProps {
  bills: TransferBill[];
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, type?: "success" | "error") => void;
}

export function BillsTab({ bills, onRefresh, onNotify }: BillsTabProps) {
  const [filter, setFilter] = useState<"all" | BillStatus>("all");
  const [editing, setEditing] = useState<
    Record<string, { amount: string; memo: string; direction: BillDirection }>
  >({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

  const filteredBills =
    filter === "all" ? bills : bills.filter((b) => b.status === filter);

  function getDraft(bill: TransferBill) {
    return (
      editing[bill.id] ?? {
        amount: String(bill.amount),
        memo: bill.memo ?? "",
        direction: bill.direction,
      }
    );
  }

  function updateDraft(
    bill: TransferBill,
    field: "amount" | "memo" | "direction",
    value: string
  ) {
    const cur = getDraft(bill);
    setEditing((prev) => ({
      ...prev,
      [bill.id]: { ...cur, [field]: value },
    }));
  }

  async function handleReview(bill: TransferBill, status: BillStatus) {
    const draft = getDraft(bill);
    const amountNum = Number(draft.amount.replace(/[^\d]/g, ""));
    setBusyId(bill.id);
    try {
      await api.reviewBill(bill.id, {
        status,
        direction: draft.direction,
        amount: Number.isFinite(amountNum) ? amountNum : bill.amount,
        memo: draft.memo.trim() || null,
      });
      await onRefresh();
      onNotify(
        status === "approved"
          ? draft.direction === "outgoing"
            ? `Đã duyệt bill Admin CK #${bill.shortCode} (-${formatVnd(amountNum || bill.amount)})!`
            : `Đã duyệt bill CTV CK #${bill.shortCode} (+${formatVnd(amountNum || bill.amount)})!`
          : `Đã từ chối bill #${bill.shortCode}.`
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi xử lý bill.", "error");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(bill: TransferBill) {
    if (!confirm(`Xóa vĩnh viễn bill #${bill.shortCode}? (Nếu đã duyệt sẽ hoàn lại công nợ)`))
      return;
    setBusyId(bill.id);
    try {
      await api.deleteBill(bill.id);
      await onRefresh();
      onNotify(`Đã xóa bill #${bill.shortCode}.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi xóa bill.", "error");
    } finally {
      setBusyId(null);
    }
  }

  const counts = {
    all: bills.length,
    pending: bills.filter((b) => b.status === "pending").length,
    approved: bills.filter((b) => b.status === "approved").length,
    rejected: bills.filter((b) => b.status === "rejected").length,
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          {(
            [
              ["all", `Tất cả (${counts.all})`],
              ["pending", `Chờ duyệt (${counts.pending})`],
              ["approved", `Đã trừ nợ (${counts.approved})`],
              ["rejected", `Từ chối (${counts.rejected})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilter(key)}
              className={`rounded-xl px-3.5 py-1.5 text-xs font-semibold transition ${
                filter === key
                  ? "bg-[#0068FF] text-white shadow-xs"
                  : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <p className="text-xs text-slate-500">
          Bot tự kiểm tra khớp STK nhận của anh + chống trùng mã GD xuyên mọi nhóm CTV
        </p>
      </div>

      {filteredBills.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 bg-white py-14 text-center">
          <ImageIcon className="h-10 w-10 text-slate-300" />
          <p className="mt-3 text-sm font-semibold text-slate-700">
            Chưa có ảnh bill chuyển khoản nào trong nhóm này
          </p>
          <p className="mt-1 max-w-md text-xs text-slate-500">
            Khi CTV gửi ảnh bill CK vào nhóm Zalo (hoặc anh test tải ảnh ở tab{" "}
            <strong>Test AI &amp; Giả lập</strong>), kết quả AI đọc và đối chiếu STK nhận sẽ hiện ở
            đây.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {filteredBills.map((bill) => {
            const draft = getDraft(bill);
            const isBusy = busyId === bill.id;
            const statusStyles =
              bill.status === "approved"
                ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                : bill.status === "pending"
                  ? "bg-amber-50 text-amber-700 border-amber-200"
                  : "bg-rose-50 text-rose-700 border-rose-200";
            const statusLabel =
              bill.status === "approved"
                ? "Đã cộng trừ nợ"
                : bill.status === "pending"
                  ? "Chờ Admin duyệt"
                  : "Đã từ chối";

            return (
              <div
                key={bill.id}
                className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs"
              >
                {bill.duplicateOfBillId && (
                  <div className="flex items-center gap-2 border-b border-rose-200 bg-rose-50 px-4 py-2 text-xs font-semibold text-rose-800">
                    <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600" />
                    CẢNH BÁO TRÙNG LẶP: Mã giao dịch này đã từng tồn tại trên hệ thống!
                  </div>
                )}

                <div className="grid grid-cols-1 gap-5 p-5 md:grid-cols-12">
                  {/* Image */}
                  <div className="md:col-span-3">
                    {bill.imageUrl ? (
                      <button
                        type="button"
                        onClick={() => setLightboxUrl(bill.imageUrl)}
                        className="group relative block h-56 w-full overflow-hidden rounded-xl border border-slate-200 bg-slate-100"
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={bill.imageUrl}
                          alt={`Bill #${bill.shortCode}`}
                          className="h-full w-full object-cover transition group-hover:scale-105"
                        />
                        <span className="absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-lg bg-slate-900/75 px-2 py-1 text-[11px] font-medium text-white">
                          <ExternalLink className="h-3 w-3" />
                          Phóng to
                        </span>
                      </button>
                    ) : (
                      <div className="flex h-44 w-full items-center justify-center rounded-xl border border-dashed border-slate-200 bg-slate-50 text-xs text-slate-400">
                        Không có ảnh
                      </div>
                    )}
                  </div>

                  {/* Metadata & Actions */}
                  <div className="flex flex-col justify-between gap-4 md:col-span-9">
                    <div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded-lg bg-slate-100 px-2 py-0.5 font-mono text-xs font-bold text-slate-800">
                            #{bill.shortCode}
                          </span>
                          <span
                            className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${
                              draft.direction === "outgoing"
                                ? "bg-orange-100 text-orange-800"
                                : "bg-emerald-100 text-emerald-800"
                            }`}
                          >
                            {draft.direction === "outgoing"
                              ? "↗️ Admin CK (-)"
                              : "↙️ CTV CK (+)"}
                          </span>
                          <span
                            className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${statusStyles}`}
                          >
                            {bill.status === "approved" && <Check className="h-3 w-3" />}
                            {bill.status === "pending" && <Clock className="h-3 w-3" />}
                            {bill.status === "rejected" && <X className="h-3 w-3" />}
                            {statusLabel}
                          </span>
                          <span className="inline-flex items-center gap-1 rounded-full bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-700">
                            <Sparkles className="h-3 w-3" />
                            AI {Math.round(bill.confidence * 100)}%
                          </span>
                          {bill.bankName && (
                            <span className="rounded-full bg-blue-50 px-2.5 py-0.5 text-xs font-medium text-blue-700">
                              {bill.bankName}
                            </span>
                          )}
                        </div>
                        <span className="text-xs text-slate-400">
                          Gửi bởi <strong>{bill.senderName || "CTV"}</strong> •{" "}
                          {formatDateTime(bill.createdAt)}
                        </span>
                      </div>

                      {/* Owner Bank Verification Badge */}
                      <div
                        className={`mt-3 flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-medium ${
                          bill.matchedOwnerBankId
                            ? "border-emerald-200 bg-emerald-50/70 text-emerald-800"
                            : "border-amber-200 bg-amber-50/70 text-amber-900"
                        }`}
                      >
                        {bill.matchedOwnerBankId ? (
                          <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-600" />
                        ) : (
                          <Building2 className="h-4 w-4 shrink-0 text-amber-600" />
                        )}
                        <span>
                          {bill.matchedOwnerBankLabel
                            ? `Khớp STK nhận của bạn: ${bill.matchedOwnerBankLabel}`
                            : bill.bankMatchNote || "Chưa khớp STK nhận nào đã cài đặt"}
                        </span>
                      </div>

                      {/* OCR Fields */}
                      <div className="mt-3 grid grid-cols-1 gap-2 rounded-xl bg-slate-50 p-3 text-xs sm:grid-cols-2 lg:grid-cols-3">
                        <div>
                          <span className="text-slate-400">Mã giao dịch:</span>{" "}
                          <span className="font-mono font-semibold text-slate-800">
                            {bill.transactionCode || "—"}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-400">Thời gian trên bill:</span>{" "}
                          <span className="font-medium text-slate-800">
                            {bill.transferTime || "—"}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-400">Người nhận (OCR):</span>{" "}
                          <span className="font-medium text-slate-800">
                            {bill.receiverNameRaw || "—"}
                            {bill.receiverAccountRaw ? ` (${bill.receiverAccountRaw})` : ""}
                          </span>
                        </div>
                        {bill.aiReasoning && (
                          <div className="sm:col-span-2 lg:col-span-3 text-slate-600">
                            <span className="font-medium text-indigo-600">AI phân tích:</span>{" "}
                            {bill.aiReasoning}
                          </div>
                        )}
                      </div>

                      {/* Editable Direction, Amount & Memo */}
                      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
                        <div>
                          <label className="block text-[11px] font-medium text-slate-500">
                            Chiều chuyển khoản
                          </label>
                          <select
                            value={draft.direction}
                            onChange={(e) => updateDraft(bill, "direction", e.target.value)}
                            className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-xs font-semibold text-slate-800"
                          >
                            <option value="incoming">↙️ CTV chuyển cho Admin (+)</option>
                            <option value="outgoing">↗️ Admin chuyển cho CTV (-)</option>
                          </select>
                        </div>
                        <div>
                          <label className="block text-[11px] font-medium text-slate-500">
                            Số tiền —{" "}
                            {draft.direction === "outgoing" ? "-" : "+"}
                            {formatVnd(Number(draft.amount) || 0)}
                          </label>
                          <input
                            type="text"
                            inputMode="numeric"
                            value={draft.amount}
                            onChange={(e) => updateDraft(bill, "amount", e.target.value)}
                            className={`mt-1 w-full rounded-xl border border-slate-200 px-3 py-2 font-mono text-sm font-bold ${
                              draft.direction === "outgoing"
                                ? "text-orange-700"
                                : "text-emerald-700"
                            }`}
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] font-medium text-slate-500">
                            Nội dung CK / Ghi chú sổ
                          </label>
                          <input
                            type="text"
                            value={draft.memo}
                            onChange={(e) => updateDraft(bill, "memo", e.target.value)}
                            className="mt-1 w-full rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-800"
                          />
                        </div>
                      </div>
                    </div>

                    {/* Buttons */}
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3">
                      <button
                        type="button"
                        onClick={() => handleDelete(bill)}
                        disabled={isBusy}
                        className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-500 hover:bg-rose-50 hover:text-rose-600"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        Xóa
                      </button>

                      <div className="flex flex-wrap items-center gap-2">
                        {bill.status !== "rejected" && (
                          <button
                            type="button"
                            onClick={() => handleReview(bill, "rejected")}
                            disabled={isBusy}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                          >
                            <X className="h-3.5 w-3.5" />
                            Từ chối
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleReview(bill, "approved")}
                          disabled={isBusy}
                          className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                        >
                          <Check className="h-3.5 w-3.5" />
                          {bill.status === "approved"
                            ? "Lưu chỉnh sửa"
                            : "Duyệt & Cộng trừ nợ"}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {lightboxUrl && (
        <div
          onClick={() => setLightboxUrl(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative max-h-[90vh] max-w-2xl overflow-hidden rounded-2xl bg-white p-2 shadow-2xl"
          >
            <button
              type="button"
              onClick={() => setLightboxUrl(null)}
              className="absolute top-3 right-3 rounded-full bg-slate-900/75 p-1.5 text-white hover:bg-slate-900"
            >
              <X className="h-5 w-5" />
            </button>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={lightboxUrl}
              alt="Ảnh bill phóng to"
              className="max-h-[85vh] w-auto rounded-xl object-contain"
            />
          </div>
        </div>
      )}
    </div>
  );
}
