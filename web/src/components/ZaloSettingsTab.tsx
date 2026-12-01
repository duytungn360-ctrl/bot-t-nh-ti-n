"use client";

import { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  LogOut,
  QrCode,
  RefreshCw,
  Save,
  ShieldAlert,
  Terminal,
  Wifi,
  WifiOff,
} from "lucide-react";
import { api, formatDateTime } from "@/lib/api";
import type { AppSettings, BotLog, ZaloBotStatus } from "@/lib/types";

interface ZaloSettingsTabProps {
  zaloStatus: ZaloBotStatus;
  settings: AppSettings;
  logs: BotLog[];
  onRefreshAll: () => Promise<void>;
  onNotify: (msg: string, type?: "success" | "error") => void;
}

export function ZaloSettingsTab({
  zaloStatus,
  settings,
  logs,
  onRefreshAll,
  onNotify,
}: ZaloSettingsTabProps) {
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Settings Form State
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [geminiModel, setGeminiModel] = useState(settings.geminiModel);
  const [autoApprove, setAutoApprove] = useState(
    Math.round(settings.autoApproveConfidence * 100)
  );
  const [minDelay, setMinDelay] = useState(settings.botMinDelayMs);
  const [maxDelay, setMaxDelay] = useState(settings.botMaxDelayMs);

  async function runZaloAction(name: string, fn: () => Promise<unknown>, successMsg: string) {
    setBusyAction(name);
    try {
      await fn();
      await onRefreshAll();
      onNotify(successMsg);
    } catch (err) {
      await onRefreshAll();
      onNotify(err instanceof Error ? err.message : "Thao tác Zalo thất bại.", "error");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSaveSettings(e: React.FormEvent) {
    e.preventDefault();
    setBusyAction("save_settings");
    try {
      await api.updateSettings({
        ...(apiKeyInput.trim() ? { geminiApiKey: apiKeyInput.trim() } : {}),
        geminiModel: geminiModel.trim() || "gemini-2.5-flash",
        autoApproveConfidence: autoApprove / 100,
        botMinDelayMs: Number(minDelay),
        botMaxDelayMs: Number(maxDelay),
      });
      setApiKeyInput("");
      await onRefreshAll();
      onNotify("Đã lưu cài đặt AI & Bot an toàn!");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi lưu cài đặt.", "error");
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div className="space-y-6">
      {/* Safety Warning Banner */}
      <div className="flex items-start gap-3 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-900">
        <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
        <div className="space-y-1">
          <p className="text-sm font-semibold">
            Lưu ý an toàn khi chạy Bot nhóm Zalo (`zca-js`)
          </p>
          <p>
            • Thư viện <code className="rounded bg-amber-100 px-1">zca-js</code> sử dụng giao thức
            Zalo Web không chính thức. Khuyến nghị dùng <strong>tài khoản Zalo phụ</strong> chuyên
            làm thủ quỹ bot thay vì nick chính.
          </p>
          <p>
            • Mặc định mọi nhóm Zalo đồng bộ về đều ở trạng thái <strong>TẮT</strong> để tránh
            bot phản hồi nhầm nhóm công việc/gia đình. Chỉ bật bot ở đúng nhóm cần tính tiền.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left: Zalo Connection Card */}
        <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-6">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              {zaloStatus.state === "connected" ? (
                <Wifi className="h-5 w-5 text-emerald-600" />
              ) : (
                <WifiOff className="h-5 w-5 text-slate-400" />
              )}
              <h3 className="text-base font-semibold text-slate-900">
                Kết nối Tài khoản Zalo Bot
              </h3>
            </div>
            <span
              className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                zaloStatus.state === "connected"
                  ? "bg-emerald-50 text-emerald-700"
                  : zaloStatus.state === "waiting_qr" || zaloStatus.state === "qr_scanned"
                    ? "bg-blue-50 text-blue-700"
                    : zaloStatus.state === "error"
                      ? "bg-rose-50 text-rose-700"
                      : "bg-slate-100 text-slate-600"
              }`}
            >
              {zaloStatus.state === "connected"
                ? "Đang hoạt động"
                : zaloStatus.state === "waiting_qr"
                  ? "Chờ quét QR"
                  : zaloStatus.state === "qr_scanned"
                    ? "Đã quét — xác nhận trên ĐT"
                    : zaloStatus.state === "error"
                      ? "Lỗi kết nối"
                      : "Chưa kết nối"}
            </span>
          </div>

          {zaloStatus.lastError && (
            <div className="mt-3 flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              {zaloStatus.lastError}
            </div>
          )}

          {/* Connected Info */}
          {zaloStatus.state === "connected" && (
            <div className="mt-4 rounded-xl border border-emerald-200 bg-emerald-50/70 p-4">
              <div className="flex items-center gap-2 text-sm font-semibold text-emerald-900">
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                Đã kết nối: {zaloStatus.ownName || "Tài khoản Zalo"}
              </div>
              <p className="mt-1 font-mono text-xs text-emerald-800">
                Zalo UID: {zaloStatus.ownId}
              </p>
              {zaloStatus.connectedAt && (
                <p className="mt-0.5 text-xs text-emerald-700">
                  Kết nối lúc: {formatDateTime(zaloStatus.connectedAt)}
                </p>
              )}
            </div>
          )}

          {/* QR Code Viewer */}
          {(zaloStatus.state === "waiting_qr" || zaloStatus.state === "qr_scanned") && (
            <div className="mt-4 flex flex-col items-center rounded-2xl border border-blue-200 bg-blue-50/40 p-5 text-center">
              {zaloStatus.qrImageBase64 ? (
                <>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={zaloStatus.qrImageBase64}
                    alt="Zalo Login QR"
                    className="h-56 w-56 rounded-xl border border-white bg-white p-2 shadow-sm"
                  />
                  <p className="mt-3 text-xs font-semibold text-slate-800">
                    {zaloStatus.state === "qr_scanned"
                      ? `Đã quét (${zaloStatus.ownName ?? "Zalo"}) — Hãy bấm "Đăng nhập" trên điện thoại!`
                      : "Mở ứng dụng Zalo trên điện thoại → Quét mã QR này"}
                  </p>
                </>
              ) : (
                <p className="py-10 text-xs text-slate-600">Đang tải mã QR từ Zalo...</p>
              )}
            </div>
          )}

          {/* Control Buttons */}
          <div className="mt-4 flex flex-wrap gap-2.5">
            {zaloStatus.state !== "connected" ? (
              <>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    runZaloAction(
                      "qr",
                      () => api.startZaloQR(),
                      "Đã tạo mã QR! Hãy mở Zalo điện thoại để quét."
                    )
                  }
                  className="inline-flex items-center gap-2 rounded-xl bg-[#0068FF] px-4 py-2.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  <QrCode className="h-4 w-4" />
                  Đăng nhập bằng mã QR
                </button>

                {zaloStatus.hasSavedSession && (
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() =>
                      runZaloAction(
                        "session",
                        () => api.loginZaloSession(),
                        "Đã kết nối lại Zalo từ phiên đã lưu!"
                      )
                    }
                    className="inline-flex items-center gap-2 rounded-xl border border-blue-200 bg-blue-50 px-4 py-2.5 text-xs font-semibold text-[#0068FF] hover:bg-blue-100 disabled:opacity-50"
                  >
                    <RefreshCw className="h-4 w-4" />
                    Kết nối lại phiên đã lưu
                  </button>
                )}

                {(zaloStatus.state === "waiting_qr" || zaloStatus.state === "qr_scanned") && (
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() =>
                      runZaloAction(
                        "cancel_qr",
                        () => api.disconnectZalo(false),
                        "Đã hủy phiên quét QR."
                      )
                    }
                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
                  >
                    Hủy quét QR
                  </button>
                )}
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    runZaloAction(
                      "sync",
                      async () => {
                        const res = await api.syncZaloGroups();
                        return res;
                      },
                      "Đã đồng bộ danh sách nhóm Zalo mới nhất!"
                    )
                  }
                  className="inline-flex items-center gap-2 rounded-xl bg-[#0068FF] px-4 py-2.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  <RefreshCw className="h-4 w-4" />
                  Đồng bộ nhóm Zalo
                </button>

                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    runZaloAction(
                      "disconnect",
                      () => api.disconnectZalo(false),
                      "Đã tạm ngắt kết nối Zalo Bot (vẫn giữ phiên lưu)."
                    )
                  }
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  <LogOut className="h-4 w-4" />
                  Ngắt kết nối
                </button>

                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => {
                    if (!confirm("Xóa phiên đăng nhập Zalo đã lưu? Lần sau sẽ cần quét lại QR."))
                      return;
                    void runZaloAction(
                      "logout",
                      () => api.disconnectZalo(true),
                      "Đã đăng xuất và xóa phiên Zalo đã lưu."
                    );
                  }}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-700 hover:bg-rose-100"
                >
                  Xóa phiên lưu
                </button>
              </>
            )}
          </div>
        </div>

        {/* Right: Gemini AI & Bot Settings */}
        <form
          onSubmit={handleSaveSettings}
          className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-6"
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <KeyRound className="h-5 w-5 text-indigo-600" />
              <h3 className="text-base font-semibold text-slate-900">
                Cài đặt Gemini AI &amp; Chống spam
              </h3>
            </div>
            <span
              className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                settings.geminiApiKeyConfigured
                  ? "bg-emerald-50 text-emerald-700"
                  : "bg-amber-50 text-amber-700"
              }`}
            >
              {settings.geminiApiKeyConfigured
                ? `Key: ${settings.geminiApiKeyMasked}`
                : "Chưa có API Key"}
            </span>
          </div>

          <div className="mt-4 space-y-3.5">
            <div>
              <label className="block text-xs font-medium text-slate-700">
                Google Gemini API Key{" "}
                <a
                  href="https://aistudio.google.com/apikey"
                  target="_blank"
                  rel="noreferrer"
                  className="text-[#0068FF] hover:underline"
                >
                  (Lấy miễn phí tại Google AI Studio ↗)
                </a>
              </label>
              <input
                type="password"
                value={apiKeyInput}
                onChange={(e) => setApiKeyInput(e.target.value)}
                placeholder={
                  settings.geminiApiKeyConfigured
                    ? "Để trống nếu giữ nguyên API key hiện tại..."
                    : "Dán AIza... vào đây"
                }
                className="mt-1 w-full rounded-xl border border-slate-200 px-3 py-2 font-mono text-sm outline-none focus:border-[#0068FF]"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-slate-700">
                  Model Gemini Vision
                </label>
                <select
                  value={geminiModel}
                  onChange={(e) => setGeminiModel(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm outline-none focus:border-[#0068FF]"
                >
                  <option value="gemini-2.5-flash">gemini-2.5-flash (Khuyên dùng — nhanh &amp; chuẩn)</option>
                  <option value="gemini-2.5-pro">gemini-2.5-pro (Độ chính xác cao nhất)</option>
                  <option value="gemini-2.0-flash">gemini-2.0-flash</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700">
                  Ngưỡng tự động gạch nợ: <strong>{autoApprove}%</strong>
                </label>
                <input
                  type="range"
                  min={55}
                  max={99}
                  value={autoApprove}
                  onChange={(e) => setAutoApprove(Number(e.target.value))}
                  className="mt-2.5 w-full accent-[#0068FF]"
                />
                <p className="text-[11px] text-slate-400">
                  Bill có độ tự tin thấp hơn ngưỡng này sẽ chuyển sang Chờ duyệt.
                </p>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700">
                  Độ trễ reply tối thiểu (ms)
                </label>
                <input
                  type="number"
                  min={0}
                  max={30000}
                  step={100}
                  value={minDelay}
                  onChange={(e) => setMinDelay(Number(e.target.value))}
                  className="mt-1 w-full rounded-xl border border-slate-200 px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700">
                  Độ trễ reply tối đa (ms)
                </label>
                <input
                  type="number"
                  min={0}
                  max={60000}
                  step={100}
                  value={maxDelay}
                  onChange={(e) => setMaxDelay(Number(e.target.value))}
                  className="mt-1 w-full rounded-xl border border-slate-200 px-3 py-2 text-sm"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={busyAction === "save_settings"}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              <Save className="h-4 w-4" />
              Lưu cài đặt
            </button>
          </div>
        </form>
      </div>

      {/* Live Bot Activity Logs */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Terminal className="h-4 w-4 text-slate-600" />
            <h3 className="text-base font-semibold text-slate-900">
              Nhật ký hoạt động Bot &amp; AI ({logs.length})
            </h3>
          </div>
          <button
            type="button"
            onClick={() => void onRefreshAll()}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Làm mới
          </button>
        </div>

        <div className="mt-3 max-h-72 overflow-y-auto rounded-xl bg-slate-950 p-3 font-mono text-xs text-slate-200">
          {logs.length === 0 ? (
            <p className="text-slate-500">Chưa có nhật ký nào.</p>
          ) : (
            <div className="space-y-1.5">
              {logs.map((log) => (
                <div key={log.id} className="flex items-start gap-2 leading-relaxed">
                  <span className="shrink-0 text-slate-500">
                    {new Date(log.createdAt).toLocaleTimeString("vi-VN")}
                  </span>
                  <span
                    className={`shrink-0 rounded px-1 text-[10px] font-bold uppercase ${
                      log.level === "error"
                        ? "bg-rose-500/20 text-rose-300"
                        : log.level === "warn"
                          ? "bg-amber-500/20 text-amber-300"
                          : "bg-sky-500/20 text-sky-300"
                    }`}
                  >
                    {log.event}
                  </span>
                  <span className="text-slate-200">{log.message}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
