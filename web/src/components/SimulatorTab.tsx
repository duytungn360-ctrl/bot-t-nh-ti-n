"use client";

import { useRef, useState } from "react";
import {
  Bot,
  Crown,
  ImagePlus,
  Loader2,
  ScanLine,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Upload,
} from "lucide-react";
import { api, formatVnd } from "@/lib/api";
import type { BankMatchResult, GroupMember, ParsedBillAI } from "@/lib/types";

interface SimulatorTabProps {
  groupId: string;
  groupName: string;
  isGroupActive: boolean;
  members: GroupMember[];
  geminiConfigured: boolean;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, type?: "success" | "error") => void;
  onGoToSettings: () => void;
}

interface SimMessage {
  id: string;
  role: "member" | "bot" | "system";
  senderName: string;
  text: string;
  imagePreview?: string;
  time: string;
}

const QUICK_COMMANDS = [
  "@Hồ Ly add kc 250k",
  "add kc 50k",
  "add kc 300k 462",
  "rate kc 469",
  "@Hồ Ly Dư 23000000",
  "@Hồ Ly nợ 50000000",
  "tru kc 10k",
  "ck 50tr",
  "no",
  "undo",
];

export function SimulatorTab({
  groupId,
  groupName,
  isGroupActive,
  members,
  geminiConfigured,
  onRefresh,
  onNotify,
  onGoToSettings,
}: SimulatorTabProps) {
  const defaultRoles =
    members.length > 0
      ? members.map((m) => ({
          uid: m.zaloUserId,
          name: m.displayName,
          roleLabel:
            m.systemRole === "owner"
              ? "Chủ chốt"
              : m.systemRole === "staff" || m.isGroupAdmin
                ? "Nhân viên"
                : "CTV",
          isOwner: m.systemRole === "owner",
        }))
      : [
          { uid: "demo-admin-tung", name: "Nguyễn Duy Tùng", roleLabel: "Chủ chốt", isOwner: true },
          { uid: "demo-owner-nhi", name: "Lê Diễm Nhi", roleLabel: "Chủ chốt", isOwner: true },
          { uid: "demo-staff-sp", name: "Nhân viên SP", roleLabel: "Nhân viên", isOwner: false },
          { uid: "demo-ctv-guest", name: "CTV Thường", roleLabel: "CTV", isOwner: false },
        ];

  const [selectedUid, setSelectedUid] = useState(defaultRoles[0]?.uid ?? "demo-admin-tung");
  const [textInput, setTextInput] = useState("");
  const [sending, setSending] = useState(false);
  const [messages, setMessages] = useState<SimMessage[]>([
    {
      id: "welcome",
      role: "system",
      senderName: "Hệ thống",
      text: `Phòng giả lập nhóm CTV "${groupName}". Thử chọn vai Admin để gõ "@Hồ Ly add kc 250k", "rate kc 469" hoặc đổi sang vai CTV để kiểm tra chặn phân quyền & gửi ảnh bill CK!`,
      time: new Date().toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" }),
    },
  ]);
  const chatFileRef = useRef<HTMLInputElement>(null);

  // Standalone OCR Inspector
  const [scanFile, setScanFile] = useState<File | null>(null);
  const [scanPreview, setScanPreview] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<{
    parsed: ParsedBillAI;
    bankMatch: BankMatchResult | null;
  } | null>(null);

  const activeRole =
    defaultRoles.find((r) => r.uid === selectedUid) ?? defaultRoles[0];

  function nowTime() {
    return new Date().toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
  }

  async function sendCommand(customText?: string) {
    const text = (customText ?? textInput).trim();
    if (!text || !activeRole) return;

    setMessages((prev) => [
      ...prev,
      {
        id: `m-${Date.now()}`,
        role: "member",
        senderName: `${activeRole.name} (${activeRole.roleLabel})`,
        text,
        time: nowTime(),
      },
    ]);
    if (!customText) setTextInput("");
    setSending(true);

    try {
      const res = await api.simulateMessage({
        groupId,
        senderZaloId: activeRole.uid,
        senderName: activeRole.name,
        text,
      });

      if (res.replyText) {
        setMessages((prev) => [
          ...prev,
          {
            id: `b-${Date.now()}`,
            role: "bot",
            senderName: "Hồ Ly (Bot)",
            text: res.replyText!,
            time: nowTime(),
          },
        ]);
      } else {
        setMessages((prev) => [
          ...prev,
          {
            id: `s-${Date.now()}`,
            role: "system",
            senderName: "Hệ thống",
            text: res.unauthorized
              ? `🔒 Đã chặn lệnh từ "${activeRole.name}" vì không có quyền Admin!`
              : isGroupActive
                ? "(Bot im lặng bỏ qua tin nhắn thường)"
                : '(Bot đang TẮT ở nhóm này — Admin gõ "bat bot" để kích hoạt)',
            time: nowTime(),
          },
        ]);
      }
      await onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi giả lập tin nhắn.", "error");
    } finally {
      setSending(false);
    }
  }

  async function handleChatBillUpload(file: File) {
    if (!activeRole) return;
    const previewUrl = URL.createObjectURL(file);

    setMessages((prev) => [
      ...prev,
      {
        id: `img-${Date.now()}`,
        role: "member",
        senderName: activeRole.name,
        text: `Đã gửi ảnh bill: ${file.name}`,
        imagePreview: previewUrl,
        time: nowTime(),
      },
    ]);

    setSending(true);
    try {
      const res = await api.simulateUploadBill(
        groupId,
        activeRole.uid,
        activeRole.name,
        file
      );
      if (res.replyText) {
        setMessages((prev) => [
          ...prev,
          {
            id: `b-img-${Date.now()}`,
            role: "bot",
            senderName: "Hồ Ly (Bot)",
            text: res.replyText!,
            time: nowTime(),
          },
        ]);
      } else {
        setMessages((prev) => [
          ...prev,
          {
            id: `s-img-${Date.now()}`,
            role: "system",
            senderName: "Hệ thống",
            text: res.parsedAI
              ? `(AI nhận định đây không phải bill CK — im lặng bỏ qua. ${res.parsedAI.reasoning})`
              : "(Bot đang tắt hoặc bỏ qua ảnh)",
            time: nowTime(),
          },
        ]);
      }
      await onRefresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Lỗi AI đọc ảnh bill.";
      setMessages((prev) => [
        ...prev,
        {
          id: `err-${Date.now()}`,
          role: "system",
          senderName: "Lỗi AI",
          text: msg,
          time: nowTime(),
        },
      ]);
      onNotify(msg, "error");
    } finally {
      setSending(false);
      if (chatFileRef.current) chatFileRef.current.value = "";
    }
  }

  async function handleStandaloneScan() {
    if (!scanFile) return;
    setScanning(true);
    setScanResult(null);
    try {
      const res = await api.scanBillStandalone(scanFile);
      setScanResult(res);
      onNotify("Gemini AI đã đọc xong ảnh bill & đối chiếu STK nhận!");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi gọi Gemini AI.", "error");
    } finally {
      setScanning(false);
    }
  }

  return (
    <div className="space-y-5">
      {!geminiConfigured && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          <div>
            <p className="font-semibold">Chưa cấu hình GEMINI_API_KEY</p>
            <p className="text-xs text-amber-800">
              Anh có thể test mọi lệnh KC (<code>add kc 50k</code>, <code>rate kc 469</code>...)
              ngay bây giờ. Để test AI đọc ảnh bill chuyển khoản, hãy nhập Gemini API Key miễn phí
              trong phần Cài đặt.
            </p>
          </div>
          <button
            type="button"
            onClick={onGoToSettings}
            className="rounded-xl bg-amber-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-amber-700"
          >
            Nhập API Key ngay →
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        {/* Left: Zalo Group Simulator */}
        <div className="flex h-[650px] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs xl:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/80 px-4 py-3">
            <div className="flex items-center gap-2">
              <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-[#0068FF] text-white">
                <Bot className="h-4 w-4" />
              </div>
              <div>
                <p className="text-sm font-semibold text-slate-900">
                  Giả lập Nhóm CTV — {groupName}
                </p>
                <p className="text-[11px] text-slate-500">
                  Test phân quyền Admin/CTV, lệnh KC &amp; AI đọc ảnh bill CK
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <span className="text-xs text-slate-500">Vai gửi:</span>
              <select
                value={activeRole?.uid ?? ""}
                onChange={(e) => setSelectedUid(e.target.value)}
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-800"
              >
                {defaultRoles.map((r) => (
                  <option key={r.uid} value={r.uid}>
                    {r.isOwner ? "👑 " : r.roleLabel === "Nhân viên" ? "🛡️ " : "👤 "}
                    {r.name} ({r.roleLabel})
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Chat Feed */}
          <div className="flex-1 space-y-3 overflow-y-auto bg-[#EEF3F9] p-4">
            {messages.map((m) => {
              if (m.role === "system") {
                return (
                  <div key={m.id} className="flex justify-center">
                    <div className="max-w-lg rounded-xl bg-white/85 px-3.5 py-2 text-center text-xs text-slate-600 shadow-2xs">
                      {m.text}
                    </div>
                  </div>
                );
              }
              const isMember = m.role === "member";
              return (
                <div
                  key={m.id}
                  className={`flex flex-col ${isMember ? "items-end" : "items-start"}`}
                >
                  <span className="mb-1 inline-flex items-center gap-1 px-1 text-[11px] font-medium text-slate-500">
                    {isMember && activeRole?.isOwner && (
                      <Crown className="h-3 w-3 text-amber-500" />
                    )}
                    {m.senderName} • {m.time}
                  </span>
                  <div
                    className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed shadow-xs whitespace-pre-wrap ${
                      isMember
                        ? "rounded-tr-sm bg-[#0068FF] text-white"
                        : "rounded-tl-sm border border-slate-200 bg-white font-medium text-slate-900"
                    }`}
                  >
                    {m.imagePreview && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={m.imagePreview}
                        alt="Ảnh bill gửi lên"
                        className="mb-2 max-h-52 rounded-lg object-contain"
                      />
                    )}
                    {m.text}
                  </div>
                </div>
              );
            })}
            {sending && (
              <div className="flex items-center gap-2 text-xs text-slate-500">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#0068FF]" />
                Bot &amp; Gemini AI đang xử lý...
              </div>
            )}
          </div>

          {/* Quick Command Chips */}
          <div className="flex flex-wrap gap-1.5 border-t border-slate-100 bg-white px-3 py-2">
            {QUICK_COMMANDS.map((cmd) => (
              <button
                key={cmd}
                type="button"
                disabled={sending}
                onClick={() => void sendCommand(cmd)}
                className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-[11px] font-medium text-slate-700 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700"
              >
                {cmd}
              </button>
            ))}
          </div>

          {/* Input */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void sendCommand();
            }}
            className="flex items-center gap-2 border-t border-slate-200 bg-white p-3"
          >
            <input
              ref={chatFileRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleChatBillUpload(file);
              }}
            />
            <button
              type="button"
              disabled={sending}
              onClick={() => chatFileRef.current?.click()}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-semibold text-[#0068FF] hover:bg-blue-100 disabled:opacity-50"
            >
              <ImagePlus className="h-4 w-4" />
              Gửi ảnh bill
            </button>

            <input
              type="text"
              value={textInput}
              onChange={(e) => setTextInput(e.target.value)}
              placeholder='VD: @Hồ Ly add kc 250k  hoặc  rate kc 469'
              className="min-w-0 flex-1 rounded-xl border border-slate-200 px-3 py-2 text-sm outline-none focus:border-[#0068FF]"
            />

            <button
              type="submit"
              disabled={sending || !textInput.trim()}
              className="inline-flex shrink-0 items-center justify-center rounded-xl bg-[#0068FF] p-2.5 text-white hover:bg-blue-700 disabled:opacity-50"
            >
              <Send className="h-4 w-4" />
            </button>
          </form>
        </div>

        {/* Right: Standalone Gemini Bill OCR + Owner Bank Verification */}
        <div className="flex flex-col rounded-2xl border border-slate-200 bg-white p-5 shadow-xs xl:col-span-5">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-indigo-600" />
            <h3 className="text-base font-semibold text-slate-900">
              Test nhanh AI Đọc Bill &amp; Khớp STK Nhận
            </h3>
          </div>
          <p className="mt-1 text-xs text-slate-500">
            Tải ảnh bill chuyển khoản thật (không ghi vào sổ) để kiểm tra AI bóc tách số tiền, mã
            GD và kiểm tra khớp với STK nhận của anh.
          </p>

          <label className="mt-4 flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed border-slate-200 bg-slate-50/70 p-6 text-center transition hover:border-[#0068FF] hover:bg-blue-50/40">
            <Upload className="h-7 w-7 text-slate-400" />
            <span className="mt-2 text-xs font-semibold text-slate-700">
              {scanFile ? scanFile.name : "Chọn ảnh bill chuyển khoản"}
            </span>
            <span className="mt-0.5 text-[11px] text-slate-400">PNG, JPG, WebP (≤ 12MB)</span>
            <input
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0] ?? null;
                setScanFile(file);
                setScanResult(null);
                setScanPreview(file ? URL.createObjectURL(file) : null);
              }}
            />
          </label>

          {scanPreview && (
            <div className="mt-3 flex items-center gap-3 rounded-xl border border-slate-200 p-2.5">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={scanPreview}
                alt="Preview"
                className="h-20 w-16 rounded-lg object-cover"
              />
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-medium text-slate-800">{scanFile?.name}</p>
                <button
                  type="button"
                  disabled={scanning}
                  onClick={handleStandaloneScan}
                  className="mt-2 inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {scanning ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <ScanLine className="h-3.5 w-3.5" />
                  )}
                  {scanning ? "Gemini đang đọc ảnh..." : "Phân tích & Đối chiếu STK"}
                </button>
              </div>
            </div>
          )}

          {scanResult && (
            <div className="mt-4 space-y-2.5 rounded-xl border border-indigo-100 bg-indigo-50/40 p-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span
                  className={`rounded-full px-2.5 py-0.5 font-semibold ${
                    scanResult.parsed.isTransferBill
                      ? "bg-emerald-100 text-emerald-800"
                      : "bg-slate-200 text-slate-700"
                  }`}
                >
                  {scanResult.parsed.isTransferBill
                    ? "✅ Là bill chuyển khoản"
                    : "🚫 Không phải bill CK"}
                </span>
                <span className="font-semibold text-indigo-700">
                  Tin cậy: {Math.round(scanResult.parsed.confidence * 100)}%
                </span>
              </div>

              {scanResult.bankMatch && (
                <div
                  className={`flex items-start gap-2 rounded-lg border p-2.5 text-xs font-medium ${
                    scanResult.bankMatch.matched
                      ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                      : "border-amber-200 bg-amber-50 text-amber-900"
                  }`}
                >
                  {scanResult.bankMatch.matched ? (
                    <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                  ) : (
                    <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                  )}
                  <span>{scanResult.bankMatch.reason}</span>
                </div>
              )}

              {scanResult.parsed.isTransferBill && (
                <div className="grid grid-cols-2 gap-2 rounded-lg bg-white p-3">
                  <div>
                    <p className="text-[10px] text-slate-400">Số tiền</p>
                    <p className="text-sm font-bold text-emerald-700">
                      {scanResult.parsed.amount ? formatVnd(scanResult.parsed.amount) : "—"}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] text-slate-400">Trạng thái GD</p>
                    <p className="font-semibold text-slate-800">
                      {scanResult.parsed.transferStatus}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] text-slate-400">Ngân hàng / Ví</p>
                    <p className="font-medium text-slate-800">
                      {scanResult.parsed.bankName || "—"}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] text-slate-400">Mã giao dịch</p>
                    <p className="font-mono font-medium text-slate-800">
                      {scanResult.parsed.transactionCode || "—"}
                    </p>
                  </div>
                  <div className="col-span-2">
                    <p className="text-[10px] text-slate-400">Người nhận / STK</p>
                    <p className="font-medium text-slate-800">
                      {scanResult.parsed.receiverName || "—"}
                      {scanResult.parsed.receiverAccount
                        ? ` — ${scanResult.parsed.receiverAccount}`
                        : ""}
                    </p>
                  </div>
                  <div className="col-span-2">
                    <p className="text-[10px] text-slate-400">Nội dung CK</p>
                    <p className="font-medium text-slate-800">
                      {scanResult.parsed.memo || "—"}
                    </p>
                  </div>
                </div>
              )}

              <p className="text-slate-600">
                <strong>AI giải thích:</strong> {scanResult.parsed.reasoning}
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
