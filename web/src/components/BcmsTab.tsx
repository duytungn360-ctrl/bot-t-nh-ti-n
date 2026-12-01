"use client";

import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Link2,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { api, formatDateTime, formatNumber } from "@/lib/api";
import type {
  BcmsDashboardData,
  BcmsLiveBalanceReport,
  BcmsMappedCtv,
  BcmsSyncMode,
  Group,
  GroupListItem,
} from "@/lib/types";

interface BcmsTabProps {
  selectedGroup: Group | null;
  allGroups: GroupListItem[];
  onRefreshAll: () => Promise<void>;
  onNotify: (msg: string, type?: "success" | "error") => void;
}

const MODE_LABELS: Record<BcmsSyncMode, { label: string; short: string; desc: string }> = {
  two_way_realtime: {
    label: "⭐ Đồng bộ 2 chiều Realtime (Điện thoại + Zalo — Khuyên dùng)",
    short: "2 chiều Realtime",
    desc: "Anh duyệt trên điện thoại ➔ tab /fund/history nghe thụ động (0 lần Refresh) ➔ tự báo công nợ về nhóm Zalo kèm \"✅ Đã xác nhận trên BCMS\". Nhắn add kc ở Zalo cũng tự duyệt & chống tính đúp 100%!",
  },
  approve_pending: {
    label: "Chỉ 1 chiều từ Zalo (Kiểm tra & Duyệt đơn chờ trên bcms.live)",
    short: "1 chiều Zalo",
    desc: "Chủ chốt nhắn add kc ở Zalo ➔ Extension kiểm tra Yêu cầu cần xử lý trước (có đơn thì duyệt & ghi BCMS, không có đơn vẫn tính sổ Zalo). Duyệt tay trực tiếp trên bcms.live sẽ không tự báo về Zalo.",
  },
  bridge_confirm: {
    label: "Tạo lệnh Chuyển mới — An toàn 2 bước",
    short: "Tạo lệnh mới",
    desc: "Chủ chốt gõ add kc ➔ Extension mở modal Chuyển & điền sẵn ID + số KC trên bcms.live ➔ anh tự bấm Tiếp tục ➔ bấm Đã xong để ghi công nợ.",
  },
  ledger_and_queue: {
    label: "Ghi sổ ngay + Điền sẵn bcms.live",
    short: "Ghi sổ + Điền sẵn",
    desc: "Zalo ghi công nợ ngay lập tức, đồng thời mở điền sẵn form trên bcms.live.",
  },
  off: {
    label: "Tắt đồng bộ riêng nhóm này",
    short: "Mặc định / Tắt",
    desc: "Không tự báo khi duyệt trên bcms.live (nếu bật nút toàn cục ở trên thì nhắn add kc ở Zalo vẫn kiểm tra đơn chờ).",
  },
};

export function BcmsTab({
  selectedGroup,
  allGroups,
  onRefreshAll,
  onNotify,
}: BcmsTabProps) {
  const [data, setData] = useState<BcmsDashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [balanceReport, setBalanceReport] = useState<BcmsLiveBalanceReport | null>(null);
  const [refreshingReport, setRefreshingReport] = useState(false);
  const [reportFilter, setReportFilter] = useState("");

  // Safety caps form
  const [maxPerTask, setMaxPerTask] = useState("500000");
  const [maxPerHour, setMaxPerHour] = useState("3000000");
  const [savingCaps, setSavingCaps] = useState(false);

  // Auto-relogin credentials form
  const [bcmsUsernameInput, setBcmsUsernameInput] = useState("");
  const [bcmsPasswordInput, setBcmsPasswordInput] = useState("");
  const [bcmsAutoRelogin, setBcmsAutoRelogin] = useState(true);
  const [savingCreds, setSavingCreds] = useState(false);

  // Mapping form for currently selected group (1 Zalo Group <-> Many BCMS CTVs!)
  const [ctvSearch, setCtvSearch] = useState("");
  const [selectedCtvs, setSelectedCtvs] = useState<BcmsMappedCtv[]>(
    selectedGroup?.bcmsCtvs ?? []
  );
  const [manualCtvId, setManualCtvId] = useState("");
  const [manualCtvName, setManualCtvName] = useState("");
  const [bcmsSyncMode, setBcmsSyncMode] = useState<BcmsSyncMode>(
    selectedGroup?.bcmsSyncMode ?? "off"
  );
  const [savingMapping, setSavingMapping] = useState(false);

  useEffect(() => {
    setSelectedCtvs(selectedGroup?.bcmsCtvs ?? []);
    setBcmsSyncMode(selectedGroup?.bcmsSyncMode ?? "off");
    setManualCtvId("");
    setManualCtvName("");
  }, [selectedGroup?.id, selectedGroup?.bcmsCtvs, selectedGroup?.bcmsSyncMode]);

  // Map of bcmsUserId -> other Zalo Group Name (prevents binding same BCMS CTV to 2 groups)
  const usedByOtherGroup = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of allGroups) {
      if (selectedGroup && g.id === selectedGroup.id) continue;
      for (const c of g.bcmsCtvs ?? []) {
        map.set(c.bcmsUserId, g.name);
      }
    }
    return map;
  }, [allGroups, selectedGroup]);

  async function loadBcms() {
    try {
      const [res, repRes] = await Promise.all([
        api.getBcmsDashboard(),
        api.getBcmsBalanceReport().catch(() => null),
      ]);
      setData(res);
      setMaxPerTask(String(res.maxKcPerTask));
      setMaxPerHour(String(res.maxKcPerHour));
      if (typeof res.autoRelogin === "boolean") {
        setBcmsAutoRelogin(res.autoRelogin);
      }
      if (repRes?.report) {
        setBalanceReport(repRes.report);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi tải dữ liệu BCMS.", "error");
    } finally {
      setLoading(false);
    }
  }

  async function handleRefreshLiveBalances() {
    setRefreshingReport(true);
    try {
      const res = await api.refreshBcmsBalanceReport(reportFilter.trim() || undefined);
      setBalanceReport(res.report);
      if (res.fresh) {
        onNotify(
          `Đã cập nhật số dư KC thực tế cho ${res.updatedCount} nick CTV từ bcms.live!`
        );
      } else {
        onNotify(
          "Extension bcms.live đang offline hoặc phản hồi chậm — đang hiện dữ liệu lần quét gần nhất.",
          "error"
        );
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi lấy báo cáo số dư KC.", "error");
    } finally {
      setRefreshingReport(false);
    }
  }

  function handleCopyBalanceReport() {
    if (!balanceReport || balanceReport.zaloMessages.length === 0) return;
    void navigator.clipboard.writeText(balanceReport.zaloMessages.join("\n\n"));
    onNotify("Đã copy nội dung báo cáo số dư KC theo mẫu Zalo!");
  }

  useEffect(() => {
    void loadBcms();
    const timer = setInterval(() => {
      void api
        .getBcmsDashboard()
        .then((res) => setData(res))
        .catch(() => undefined);
    }, 5000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const filteredCtvs = useMemo(() => {
    const list = data?.ctvs ?? [];
    const q = ctvSearch
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .toLowerCase()
      .trim();
    if (!q) return list.slice(0, 60);
    return list
      .filter((c) => {
        const norm = c.bcmsName
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/đ/g, "d")
          .toLowerCase();
        return norm.includes(q) || c.bcmsUserId.includes(q);
      })
      .slice(0, 60);
  }, [data?.ctvs, ctvSearch]);

  const mappedGroups = useMemo(
    () =>
      allGroups.filter(
        (g) => (g.bcmsCtvs && g.bcmsCtvs.length > 0) || g.bcmsCtvId || g.bcmsSyncMode !== "off"
      ),
    [allGroups]
  );

  async function handleCopyToken() {
    try {
      const res = await api.getBcmsToken();
      setRevealedToken(res.token);
      await navigator.clipboard.writeText(res.token);
      onNotify("Đã sao chép Bridge Secret Token! Hãy dán vào popup Chrome Extension.");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi lấy Token.", "error");
    }
  }

  async function handleRotateToken() {
    if (
      !confirm(
        "Tạo Bridge Secret Token mới? Token cũ sẽ bị vô hiệu hóa ngay lập tức và cần dán lại vào Chrome Extension."
      )
    ) {
      return;
    }
    try {
      const res = await api.rotateBcmsToken();
      setRevealedToken(res.token);
      await navigator.clipboard.writeText(res.token);
      await loadBcms();
      onNotify("Đã tạo Token mới và sao chép vào clipboard!");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi đổi Token.", "error");
    }
  }

  async function handleSaveCaps(e: React.FormEvent) {
    e.preventDefault();
    const t = Number(maxPerTask.replace(/[^\d]/g, ""));
    const h = Number(maxPerHour.replace(/[^\d]/g, ""));
    if (!t || !h) {
      onNotify("Vui lòng nhập hạn mức KC hợp lệ.", "error");
      return;
    }
    setSavingCaps(true);
    try {
      await api.updateSettings({ bcmsMaxKcPerTask: t, bcmsMaxKcPerHour: h });
      await loadBcms();
      onNotify("Đã lưu hạn mức an toàn bcms.live!");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi lưu hạn mức.", "error");
    } finally {
      setSavingCaps(false);
    }
  }

  function toggleCtvSelection(ctv: BcmsMappedCtv) {
    const exists = selectedCtvs.some((x) => x.bcmsUserId === ctv.bcmsUserId);
    if (exists) {
      setSelectedCtvs((prev) => prev.filter((x) => x.bcmsUserId !== ctv.bcmsUserId));
    } else {
      const conflictGroup = usedByOtherGroup.get(ctv.bcmsUserId);
      if (conflictGroup) {
        onNotify(
          `Nick BCMS "${ctv.bcmsName}" (#${ctv.bcmsUserId}) đang gắn ở nhóm "${conflictGroup}". Gỡ khỏi nhóm kia trước nhé!`,
          "error"
        );
        return;
      }
      setSelectedCtvs((prev) => [...prev, ctv]);
      if (bcmsSyncMode === "off") {
        setBcmsSyncMode("two_way_realtime");
      }
    }
  }

  function handleAddManualCtv() {
    const uid = manualCtvId.trim();
    const name = manualCtvName.trim();
    if (!uid || !name) {
      onNotify("Nhập cả ID số và Tên chính xác trên bcms.live để thêm.", "error");
      return;
    }
    toggleCtvSelection({ bcmsUserId: uid, bcmsName: name });
    setManualCtvId("");
    setManualCtvName("");
  }

  async function handleSaveMapping(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedGroup) return;
    const requiresCtvMapping =
      bcmsSyncMode === "two_way_realtime" ||
      bcmsSyncMode === "bridge_confirm" ||
      bcmsSyncMode === "ledger_and_queue";
    if (requiresCtvMapping && selectedCtvs.length === 0) {
      onNotify(
        "Chế độ 2 chiều Realtime cần chọn ít nhất 1 tài khoản CTV trên bcms.live để biết báo về nhóm Zalo nào!",
        "error"
      );
      return;
    }
    setSavingMapping(true);
    try {
      await api.updateGroup(selectedGroup.id, {
        bcmsCtvs: selectedCtvs,
        bcmsSyncMode,
      });
      await onRefreshAll();
      await loadBcms();
      onNotify(
        `Đã lưu liên kết nhóm "${selectedGroup.name}" ↔ ${selectedCtvs.length} nick BCMS (${MODE_LABELS[bcmsSyncMode].short})!`
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi lưu liên kết.", "error");
    } finally {
      setSavingMapping(false);
    }
  }

  async function handleCompleteManual(taskId: string) {
    try {
      await api.completeBcmsTaskManual(taskId);
      await onRefreshAll();
      await loadBcms();
      onNotify("Đã chốt hoàn tất lệnh BCMS & cập nhật công nợ Zalo!");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi chốt lệnh.", "error");
    }
  }

  async function handleCancelManual(taskId: string) {
    try {
      await api.cancelBcmsTaskManual(taskId);
      await loadBcms();
      onNotify("Đã hủy lệnh chờ trong hàng đợi.");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi hủy lệnh.", "error");
    }
  }

  async function handleToggleGlobalApprove(enabled: boolean) {
    try {
      await api.updateSettings({ bcmsGlobalApprovePending: enabled });
      await onRefreshAll();
      await loadBcms();
      onNotify(
        enabled
          ? 'Đã BẬT tự động duyệt đơn chờ trên bcms.live cho TẤT CẢ nhóm khi gõ "add kc"!'
          : "Đã tắt chế độ mặc định toàn cục (chỉ chạy ở nhóm cấu hình riêng)."
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi lưu cài đặt.", "error");
    }
  }

  async function handleSaveBcmsCredentials(e: React.FormEvent) {
    e.preventDefault();
    if (!bcmsUsernameInput.trim() || !bcmsPasswordInput) {
      onNotify("Nhập đầy đủ tên đăng nhập và mật khẩu bcms.live.", "error");
      return;
    }
    setSavingCreds(true);
    try {
      await api.saveBcmsCredentials({
        username: bcmsUsernameInput.trim(),
        password: bcmsPasswordInput,
        autoRelogin: bcmsAutoRelogin,
      });
      setBcmsPasswordInput("");
      await loadBcms();
      onNotify("Đã mã hóa & lưu tài khoản tự động đăng nhập lại bcms.live!");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi lưu tài khoản BCMS.", "error");
    } finally {
      setSavingCreds(false);
    }
  }

  async function handleToggleBcmsAutoRelogin(enabled: boolean) {
    setBcmsAutoRelogin(enabled);
    try {
      await api.saveBcmsCredentials({ autoRelogin: enabled });
      await loadBcms();
      onNotify(
        enabled
          ? "Đã BẬT tự động đăng nhập lại bcms.live khi bị out phiên!"
          : "Đã tắt tự động đăng nhập lại bcms.live."
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi cập nhật cài đặt.", "error");
    }
  }

  async function handleClearBcmsCredentials() {
    if (!window.confirm("Xóa tài khoản tự đăng nhập lại bcms.live khỏi máy?")) return;
    setSavingCreds(true);
    try {
      await api.saveBcmsCredentials({ clear: true });
      setBcmsUsernameInput("");
      setBcmsPasswordInput("");
      await loadBcms();
      onNotify("Đã xóa tài khoản đăng nhập bcms.live.");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi xóa tài khoản BCMS.", "error");
    } finally {
      setSavingCreds(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Live Extension Connection Status + Global One-Click Toggle */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div
          className={`flex items-center justify-between gap-3 rounded-2xl border p-4 shadow-xs lg:col-span-5 ${
            data?.extensionOnline
              ? "border-emerald-200 bg-emerald-50/70 text-emerald-950"
              : "border-amber-200 bg-amber-50/70 text-amber-950"
          }`}
        >
          <div className="flex items-center gap-3">
            <span
              className={`h-3 w-3 shrink-0 rounded-full ${
                data?.extensionOnline ? "bg-emerald-500 shadow-[0_0_0_4px_rgba(16,185,129,0.2)]" : "bg-amber-500"
              }`}
            />
            <div>
              <p className="text-sm font-bold">
                {data?.extensionOnline
                  ? `Chrome Extension bcms.live đang ONLINE${data.extensionVersion ? ` (v${data.extensionVersion})` : ""}`
                  : "Chrome Extension chưa kết nối"}
              </p>
              {data?.extensionOnline ? (
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span
                    className={`rounded-md px-1.5 py-0.5 font-semibold ${
                      data.hasPendingTab
                        ? "bg-emerald-100 text-emerald-800"
                        : "bg-amber-100 text-amber-800"
                    }`}
                  >
                    {data.hasPendingTab ? "✅ Tab Yêu cầu chờ" : "⚠️ Chưa mở /fund/request-pending"}
                  </span>
                  <span
                    className={`rounded-md px-1.5 py-0.5 font-semibold ${
                      data.hasHistoryTab
                        ? "bg-emerald-100 text-emerald-800"
                        : "bg-rose-100 text-rose-800"
                    }`}
                  >
                    {data.hasHistoryTab
                      ? "✅ Tab Lịch sử (Đang canh duyệt tay)"
                      : "⚠️ CHƯA MỞ tab /fund/history trên Chrome!"}
                  </span>
                  {data.loggedOut && (
                    <span className="rounded-md bg-rose-100 px-1.5 py-0.5 font-semibold text-rose-800">
                      🔐 Đang tự đăng nhập lại bcms.live...
                    </span>
                  )}
                </div>
              ) : (
                <p className="text-[11px] opacity-80">
                  Cài Extension bên dưới + mở tab https://bcms.live/fund/request-pending
                </p>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadBcms()}
            className="rounded-lg border border-black/10 bg-white/80 px-2.5 py-1 text-xs font-semibold hover:bg-white"
          >
            Kiểm tra
          </button>
        </div>

        <label className="flex cursor-pointer items-center justify-between gap-4 rounded-2xl border border-blue-200 bg-blue-50/60 p-4 shadow-xs lg:col-span-7">
          <div>
            <p className="text-sm font-bold text-blue-950">
              ⭐ Tự động vào bcms.live duyệt đơn khớp số KC cho TẤT CẢ nhóm CTV
            </p>
            <p className="mt-0.5 text-xs text-blue-900/80">
              Bật nút này là mọi nhóm Zalo khi Chủ chốt nhắn <code>add kc 20k</code> sẽ luôn kiểm
              tra <code>Yêu cầu cần xử lý</code> trên bcms.live trước: có đơn khớp sẽ duyệt &amp;
              ghi <strong>Đã xác nhận trên BCMS</strong>, không có đơn vẫn tính sổ Zalo bình thường!
            </p>
          </div>
          <input
            type="checkbox"
            checked={Boolean(data?.globalApprovePending)}
            onChange={(e) => void handleToggleGlobalApprove(e.target.checked)}
            className="h-5 w-5 shrink-0 accent-[#0068FF]"
          />
        </label>
      </div>

      {/* Security Guarantee Banner */}
      <div className="flex items-start gap-3 rounded-2xl border border-emerald-200 bg-emerald-50/70 p-4 text-xs text-emerald-950">
        <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600" />
        <div className="space-y-1">
          <p className="text-sm font-bold">
            Kết nối bảo mật 2 chiều Realtime (Điện thoại + Zalo ↔ https://bcms.live/ — Zero-Credential)
          </p>
          <p>
            • <strong>Nghe thụ động 0 lần Refresh:</strong> Mở tab <code>/fund/history</code> trên
            Chrome (máy tính hoặc VPS), khi anh bấm duyệt trên điện thoại, <code>bcms.live</code> tự
            cập nhật realtime → Extension bắt ngay (&lt; 1 giây) và báo về đúng nhóm Zalo đã gắn 1
            hoặc nhiều nick CTV (chống tính đúp 100% theo mã giao dịch 7 số).
          </p>
          <p>
            • Backend khóa cứng <code>127.0.0.1:4000</code>. Extension{" "}
            <strong>tuyệt đối không đọc mật khẩu, cookie hay token</strong>; chỉ nhóm anh bật{" "}
            <strong>2 chiều Realtime</strong> mới tự báo khi duyệt trên điện thoại.
          </p>
        </div>
      </div>

      {/* Row 1: Extension Setup + Token + Safety Caps */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Token & Install Instructions */}
        <div className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-7">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <KeyRound className="h-5 w-5 text-[#0068FF]" />
              <h3 className="text-base font-semibold text-slate-900">
                Bridge Secret Token &amp; Cài đặt Chrome Extension
              </h3>
            </div>
            <span className="rounded-full bg-blue-50 px-2.5 py-0.5 text-xs font-semibold text-blue-700">
              {data?.ctvs.length ?? 0} CTV đã đồng bộ
            </span>
          </div>

          <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5">
            <p className="text-[11px] font-semibold text-slate-500">
              Bridge Secret Token (256-bit — dùng dán vào popup Extension)
            </p>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 overflow-x-auto rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-800">
                {revealedToken || data?.tokenMasked || "Đang tải..."}
              </code>
              <button
                type="button"
                onClick={() =>
                  revealedToken ? setRevealedToken(null) : void handleCopyToken()
                }
                className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100"
              >
                {revealedToken ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                {revealedToken ? "Ẩn" : "Hiện"}
              </button>
              <button
                type="button"
                onClick={() => void handleCopyToken()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#0068FF] px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-700"
              >
                <Copy className="h-3.5 w-3.5" />
                Copy Token
              </button>
              <button
                type="button"
                onClick={() => void handleRotateToken()}
                className="inline-flex items-center gap-1 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-100"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Đổi Token
              </button>
            </div>
          </div>

          <div className="rounded-xl bg-slate-900 p-4 text-xs leading-relaxed text-slate-200">
            <p className="font-bold text-white">3 bước cài Chrome Extension (chỉ làm 1 lần):</p>
            <ol className="mt-1.5 list-decimal space-y-1 pl-4">
              <li>
                Mở Chrome → vào <code className="text-sky-300">chrome://extensions</code> → bật{" "}
                <strong>Developer mode (Chế độ nhà phát triển)</strong> góc phải trên.
              </li>
              <li>
                Bấm <strong>Load unpacked (Tải tiện ích đã giải nén)</strong> → chọn thư mục:
                <div className="mt-1 rounded bg-slate-800 px-2 py-1 font-mono text-[11px] text-emerald-300 select-all">
                  C:\Users\Tungn\.gemini\antigravity\scratch\zalo-bill-splitter\chrome-extension
                </div>
              </li>
              <li>
                Bấm biểu tượng Extension trên thanh Chrome → dán <strong>Bridge Secret Token</strong>{" "}
                vào → mở <code className="text-sky-300">https://bcms.live/fund</code> → bấm nút{" "}
                <strong>🔄 Đồng bộ DS CTV</strong> ở hộp góc phải dưới để kéo đủ 196 CTV về đây!
              </li>
            </ol>
          </div>
        </div>

        {/* Safety Caps */}
        <form
          onSubmit={handleSaveCaps}
          className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-5"
        >
          <div className="space-y-3.5">
            <h3 className="text-base font-semibold text-slate-900">
              Hạn mức an toàn lệnh Zalo ➔ bcms.live
            </h3>
            <p className="text-xs text-slate-500">
              Lệnh vượt ngưỡng sẽ bị chặn tự động để bảo vệ tài khoản KC thật của anh.
            </p>

            <div className="rounded-xl bg-slate-50 p-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-slate-500">Đã đẩy trong 1 giờ qua:</span>
                <strong className="font-mono text-slate-900">
                  {formatNumber(data?.hourlyKcUsed ?? 0)} /{" "}
                  {formatNumber(data?.maxKcPerHour ?? 3_000_000)} KC
                </strong>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700">
                KC tối đa mỗi lệnh (VD: 500,000)
              </label>
              <input
                type="text"
                inputMode="numeric"
                value={maxPerTask}
                onChange={(e) => setMaxPerTask(e.target.value)}
                className="mt-1 w-full rounded-xl border border-slate-200 px-3 py-2 font-mono text-sm font-semibold"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700">
                Tổng KC tối đa trong 1 giờ (VD: 3,000,000)
              </label>
              <input
                type="text"
                inputMode="numeric"
                value={maxPerHour}
                onChange={(e) => setMaxPerHour(e.target.value)}
                className="mt-1 w-full rounded-xl border border-slate-200 px-3 py-2 font-mono text-sm font-semibold"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={savingCaps}
            className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
          >
            <Save className="h-4 w-4" />
            Lưu hạn mức an toàn
          </button>
        </form>
      </div>

      {/* Row 1.5: Safe Auto-Relogin when bcms.live session expires */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-[#0068FF]" />
            <h3 className="text-sm font-bold text-slate-900">
              Tự động đăng nhập lại bcms.live khi bị out phiên (24/7)
            </h3>
          </div>
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold text-slate-700">
            <input
              type="checkbox"
              checked={bcmsAutoRelogin}
              onChange={(e) => void handleToggleBcmsAutoRelogin(e.target.checked)}
              className="h-4 w-4 rounded border-slate-300 accent-[#0068FF]"
            />
            Tự động đăng nhập lại
          </label>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-slate-50 px-3.5 py-2.5 text-xs text-slate-600">
          <div>
            <span className="font-semibold text-slate-800">Trạng thái: </span>
            {data?.hasCredentials ? (
              <span className="text-emerald-700">
                ✅ Đã lưu tài khoản <strong>{data.usernameMasked}</strong> (mật khẩu mã hóa
                AES-256-GCM cục bộ trên máy). Khi out sẽ tự login &amp; khôi phục đủ tab{" "}
                <code>/fund/request-pending</code> + <code>/fund/history</code>.
              </span>
            ) : (
              <span className="text-amber-700">
                Chưa lưu tài khoản đăng nhập bcms.live — nhập bên dưới để bật tự đăng nhập lại.
              </span>
            )}
          </div>
          {data?.lastReloginAt && (
            <span className="shrink-0 rounded-md bg-emerald-100 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
              Tự đăng nhập gần nhất: {formatDateTime(data.lastReloginAt)}
            </span>
          )}
        </div>

        {data?.lastReloginAlert && (
          <div className="mt-2.5 flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2 text-xs font-medium text-amber-900">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
            <span>{data.lastReloginAlert}</span>
          </div>
        )}

        <form onSubmit={handleSaveBcmsCredentials} className="mt-3.5 grid grid-cols-1 gap-3 sm:grid-cols-12">
          <div className="sm:col-span-4">
            <label className="mb-1 block text-xs font-semibold text-slate-700">
              Tên đăng nhập bcms.live
            </label>
            <input
              type="text"
              value={bcmsUsernameInput}
              onChange={(e) => setBcmsUsernameInput(e.target.value)}
              placeholder="VD: holyadmin"
              autoComplete="off"
              className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs font-medium focus:border-[#0068FF] focus:outline-none"
            />
          </div>
          <div className="sm:col-span-4">
            <label className="mb-1 block text-xs font-semibold text-slate-700">
              Mật khẩu bcms.live
            </label>
            <input
              type="password"
              value={bcmsPasswordInput}
              onChange={(e) => setBcmsPasswordInput(e.target.value)}
              placeholder="Nhập mật khẩu để mã hóa lưu cục bộ"
              autoComplete="new-password"
              className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs font-medium focus:border-[#0068FF] focus:outline-none"
            />
          </div>
          <div className="flex items-end gap-2 sm:col-span-4">
            <button
              type="submit"
              disabled={savingCreds}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-[#0068FF] px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              {savingCreds ? "Đang lưu..." : "Lưu tài khoản"}
            </button>
            {data?.hasCredentials && (
              <button
                type="button"
                onClick={() => void handleClearBcmsCredentials()}
                disabled={savingCreds}
                title="Xóa tài khoản đã lưu"
                className="inline-flex items-center justify-center gap-1 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Xóa
              </button>
            )}
          </div>
        </form>
      </div>

      {/* Row 2: Map Selected Zalo Group <-> BCMS CTV */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <form
          onSubmit={handleSaveMapping}
          className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-6"
        >
          <div className="flex items-center gap-2">
            <Link2 className="h-5 w-5 text-[#0068FF]" />
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                Gắn nhóm Zalo ↔ Nhiều nick CTV trên bcms.live
              </h3>
              <p className="text-xs text-slate-500">
                Nhóm đang chọn:{" "}
                <strong className="text-slate-900">
                  {selectedGroup ? selectedGroup.name : "(Chưa chọn nhóm ở sidebar)"}
                </strong>{" "}
                — có thể chọn <strong>1, 2, 3 hoặc nhiều nick BCMS</strong> (khác tên Zalo vẫn khớp
                chuẩn 100%).
              </p>
            </div>
          </div>

          {selectedGroup && (
            <>
              {/* Selected BCMS CTV Chips */}
              <div className="rounded-xl border border-blue-100 bg-blue-50/40 p-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-blue-950">
                    Các nick BCMS đã gắn cho nhóm này ({selectedCtvs.length})
                  </span>
                  {selectedCtvs.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setSelectedCtvs([])}
                      className="text-[11px] font-medium text-rose-600 hover:underline"
                    >
                      Xóa tất cả
                    </button>
                  )}
                </div>
                {selectedCtvs.length === 0 ? (
                  <p className="mt-1.5 text-[11px] text-slate-500">
                    Chưa chọn nick BCMS nào. Tích chọn 1 hoặc nhiều nick ở danh sách bên dưới!
                  </p>
                ) : (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {selectedCtvs.map((ctv) => (
                      <span
                        key={ctv.bcmsUserId}
                        className="inline-flex items-center gap-1.5 rounded-full bg-[#0068FF] px-2.5 py-1 text-xs font-semibold text-white"
                      >
                        <span>{ctv.bcmsName}</span>
                        <span className="font-mono text-[10px] text-blue-100">
                          #{ctv.bcmsUserId}
                        </span>
                        <button
                          type="button"
                          onClick={() => toggleCtvSelection(ctv)}
                          className="rounded-full p-0.5 hover:bg-blue-700"
                          title="Gỡ nick này"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* Searchable Multi-Select BCMS CTV Picker */}
              <div>
                <label className="block text-xs font-medium text-slate-700">
                  Tìm &amp; tích chọn các nick CTV trên bcms.live ({data?.ctvs.length ?? 0} tài khoản)
                </label>
                <div className="relative mt-1">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    value={ctvSearch}
                    onChange={(e) => setCtvSearch(e.target.value)}
                    placeholder="Gõ tên CTV hoặc ID số trên bcms.live (hỗ trợ không dấu)..."
                    className="w-full rounded-xl border border-slate-200 py-2 pr-3 pl-8 text-xs outline-none focus:border-[#0068FF]"
                  />
                </div>
                {filteredCtvs.length > 0 && (
                  <div className="mt-2 max-h-48 space-y-1 overflow-y-auto rounded-xl border border-slate-100 bg-slate-50 p-1.5">
                    {filteredCtvs.map((ctv) => {
                      const active = selectedCtvs.some((x) => x.bcmsUserId === ctv.bcmsUserId);
                      const conflictGroup = usedByOtherGroup.get(ctv.bcmsUserId);
                      return (
                        <button
                          key={ctv.bcmsUserId}
                          type="button"
                          disabled={Boolean(conflictGroup)}
                          onClick={() =>
                            toggleCtvSelection({
                              bcmsUserId: ctv.bcmsUserId,
                              bcmsName: ctv.bcmsName,
                            })
                          }
                          className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                            active
                              ? "bg-[#0068FF] font-semibold text-white"
                              : conflictGroup
                                ? "cursor-not-allowed bg-slate-100 text-slate-400"
                                : "bg-white text-slate-800 hover:bg-blue-50"
                          }`}
                        >
                          <span className="truncate">
                            {active ? "✓ " : ""}
                            {ctv.bcmsName}
                          </span>
                          <span className="flex shrink-0 items-center gap-1.5">
                            {conflictGroup && (
                              <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">
                                Đã gắn: {conflictGroup}
                              </span>
                            )}
                            <span
                              className={`font-mono text-[10px] ${
                                active ? "text-blue-100" : "text-slate-400"
                              }`}
                            >
                              #{ctv.bcmsUserId}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Optional manual add row */}
              <div className="grid grid-cols-12 items-end gap-2">
                <div className="col-span-3">
                  <label className="block text-[11px] font-medium text-slate-500">
                    Thêm tay ID
                  </label>
                  <input
                    type="text"
                    value={manualCtvId}
                    onChange={(e) => setManualCtvId(e.target.value)}
                    placeholder="VD: 327"
                    className="mt-1 w-full rounded-xl border border-slate-200 px-2.5 py-1.5 font-mono text-xs"
                  />
                </div>
                <div className="col-span-6">
                  <label className="block text-[11px] font-medium text-slate-500">
                    Tên chính xác trên bcms.live
                  </label>
                  <input
                    type="text"
                    value={manualCtvName}
                    onChange={(e) => setManualCtvName(e.target.value)}
                    placeholder="VD: CTV Lan Anh"
                    className="mt-1 w-full rounded-xl border border-slate-200 px-2.5 py-1.5 text-xs"
                  />
                </div>
                <button
                  type="button"
                  onClick={handleAddManualCtv}
                  className="col-span-3 inline-flex items-center justify-center gap-1 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Thêm
                </button>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700">
                  Chế độ đồng bộ cho nhóm này
                </label>
                <div className="mt-1.5 space-y-1.5">
                  {(Object.keys(MODE_LABELS) as BcmsSyncMode[]).map((m) => (
                    <label
                      key={m}
                      className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-2.5 text-xs transition ${
                        bcmsSyncMode === m
                          ? "border-blue-300 bg-blue-50/70"
                          : "border-slate-200 hover:bg-slate-50"
                      }`}
                    >
                      <input
                        type="radio"
                        name="bcmsMode"
                        checked={bcmsSyncMode === m}
                        onChange={() => setBcmsSyncMode(m)}
                        className="mt-0.5 accent-[#0068FF]"
                      />
                      <div>
                        <p className="font-bold text-slate-900">{MODE_LABELS[m].label}</p>
                        <p className="text-[11px] text-slate-500">{MODE_LABELS[m].desc}</p>
                      </div>
                    </label>
                  ))}
                </div>
              </div>

              <button
                type="submit"
                disabled={savingMapping}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#0068FF] px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              >
                <Save className="h-4 w-4" />
                Lưu liên kết nhóm ↔ bcms.live
              </button>
            </>
          )}
        </form>

        {/* Right: Mapped Groups + Task Queue */}
        <div className="space-y-5 lg:col-span-6">
          {/* Mapped groups */}
          <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
            <h3 className="text-base font-semibold text-slate-900">
              Nhóm Zalo đã liên kết bcms.live ({mappedGroups.length})
            </h3>
            {mappedGroups.length === 0 ? (
              <p className="mt-3 text-xs text-slate-400">
                Chưa có nhóm Zalo nào gắn với tài khoản bcms.live. Hãy chọn 1 nhóm CTV ở sidebar rồi
                gắn ở khung bên trái.
              </p>
            ) : (
              <div className="mt-3 max-h-72 space-y-2 overflow-y-auto">
                {mappedGroups.map((g) => (
                  <div
                    key={g.id}
                    className="rounded-xl border border-slate-100 bg-slate-50 px-3.5 py-2.5 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <p className="font-bold text-slate-900">
                        {g.name}{" "}
                        <span className="font-normal text-slate-500">• Rate {g.kcRate}</span>
                      </p>
                      <span
                        className={`shrink-0 rounded-full px-2.5 py-0.5 text-[10px] font-bold ${
                          g.bcmsSyncMode === "two_way_realtime"
                            ? "bg-emerald-100 text-emerald-800"
                            : "bg-blue-100 text-blue-800"
                        }`}
                      >
                        {MODE_LABELS[g.bcmsSyncMode].short}
                      </span>
                    </div>
                    {g.bcmsCtvs && g.bcmsCtvs.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {g.bcmsCtvs.map((c) => (
                          <span
                            key={c.bcmsUserId}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700"
                          >
                            {c.bcmsName}
                            <span className="font-mono text-[10px] text-slate-400">
                              #{c.bcmsUserId}
                            </span>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Pending / Recent BCMS Tasks */}
          <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900">
                Hàng đợi lệnh Zalo ➔ bcms.live ({data?.tasks.length ?? 0})
              </h3>
              <button
                type="button"
                onClick={() => void loadBcms()}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Làm mới
              </button>
            </div>

            {loading ? (
              <p className="mt-4 text-xs text-slate-400">Đang tải...</p>
            ) : !data || data.tasks.length === 0 ? (
              <p className="mt-4 text-xs text-slate-400">
                Chưa có lệnh nào được đẩy từ Zalo sang bcms.live.
              </p>
            ) : (
              <div className="mt-3 max-h-80 space-y-2 overflow-y-auto">
                {data.tasks.map((t) => {
                  const isOpen = t.status === "pending" || t.status === "filled";
                  return (
                    <div
                      key={t.id}
                      className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono font-bold text-slate-800">#{t.shortCode}</span>
                          <span
                            className={`rounded-md px-1.5 py-0.5 text-[10px] font-bold ${
                              t.executionMode === "approve_pending"
                                ? "bg-indigo-100 text-indigo-800"
                                : t.action === "add_kc"
                                  ? "bg-blue-100 text-blue-800"
                                  : "bg-amber-100 text-amber-800"
                            }`}
                          >
                            {t.executionMode === "approve_pending"
                              ? "DUYỆT YÊU CẦU"
                              : t.action === "add_kc"
                                ? "CHUYỂN KC"
                                : "THU HỒI KC"}
                          </span>
                          <span className="font-bold text-slate-900">
                            {formatNumber(t.kcAmount)} KC
                          </span>
                        </div>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                            t.status === "completed"
                              ? t.bcmsTxId
                                ? "bg-emerald-100 text-emerald-800"
                                : "bg-blue-100 text-blue-800"
                              : isOpen
                                ? "bg-amber-100 text-amber-800"
                                : "bg-slate-200 text-slate-600"
                          }`}
                        >
                          {t.status === "completed"
                            ? t.bcmsTxId
                              ? "Đã duyệt BCMS"
                              : "Tính sổ Zalo"
                            : t.status}
                        </span>
                      </div>
                      <p className="mt-1 text-slate-600">
                        CTV: <strong>{t.bcmsCtvName}</strong> (#{t.bcmsCtvId}) • Nhóm:{" "}
                        {t.groupName} • {formatDateTime(t.createdAt)}
                      </p>
                      {t.bcmsTxId ? (
                        <p className="mt-0.5 font-mono text-[11px] text-emerald-700">
                          ✅ Đã xác nhận trên BCMS (TX #{t.bcmsTxId})
                        </p>
                      ) : t.status === "completed" ? (
                        <p className="mt-0.5 text-[11px] text-slate-500">
                          Không có đơn chờ trên BCMS — đã tính sổ Zalo
                        </p>
                      ) : null}
                      {t.errorMessage && (
                        <p className="mt-0.5 text-[11px] font-medium text-rose-600">
                          {t.errorMessage}
                        </p>
                      )}
                      {isOpen && (
                        <div className="mt-2 flex gap-2">
                          <button
                            type="button"
                            onClick={() => void handleCompleteManual(t.id)}
                            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            Xác nhận đã xong
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleCancelManual(t.id)}
                            className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-100"
                          >
                            <XCircle className="h-3.5 w-3.5" />
                            Hủy lệnh
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Row 3: Live BCMS CTV KC Balance Report grouped by Zalo Group -> per BCMS CTV */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-slate-900">
              📊 Báo cáo số dư KC thực tế trên bcms.live (tách từng nick BCMS)
            </h3>
            <p className="text-xs text-slate-500">
              Lấy trực tiếp số KC hiện tại trong ví từng nick CTV đã gắn với mỗi nhóm Zalo. Trên Zalo, ADM nhắn riêng cho Bot{" "}
              <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-slate-700">
                bao cao kc
              </code>{" "}
              (hoặc{" "}
              <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-slate-700">
                bao cao kc lep
              </code>
              ) để nhận ngay!
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={reportFilter}
              onChange={(e) => setReportFilter(e.target.value)}
              placeholder="Lọc theo tên nhóm/CTV..."
              className="rounded-xl border border-slate-200 px-3 py-1.5 text-xs focus:border-[#0068FF] focus:outline-none"
            />
            <button
              type="button"
              disabled={refreshingReport}
              onClick={() => void handleRefreshLiveBalances()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#0068FF] px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-600 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshingReport ? "animate-spin" : ""}`} />
              {refreshingReport ? "Đang chụp số dư BCMS..." : "Lấy báo cáo số dư KC ngay"}
            </button>
            {balanceReport && balanceReport.rows.length > 0 && (
              <button
                type="button"
                onClick={handleCopyBalanceReport}
                className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                <Copy className="h-3.5 w-3.5" />
                Copy mẫu Zalo
              </button>
            )}
          </div>
        </div>

        {balanceReport && (
          <div className="mt-4">
            <div className="mb-3 flex flex-wrap items-center gap-3 text-xs">
              <span className="rounded-lg bg-blue-50 px-2.5 py-1 font-bold text-blue-800">
                💎 Tổng số dư KC: {formatNumber(balanceReport.grandTotalKc)} KC ({balanceReport.totalGroups} nhóm / {balanceReport.totalCtvs} nick BCMS)
              </span>
              {balanceReport.capturedAt && (
                <span className="text-[11px] text-slate-500">
                  Cập nhật lúc: {formatDateTime(balanceReport.capturedAt)}
                </span>
              )}
            </div>

            {balanceReport.rows.length === 0 ? (
              <p className="py-8 text-center text-xs text-slate-400">
                Chưa có nhóm Zalo nào gắn nick CTV BCMS (hoặc không khớp bộ lọc). Hãy gắn CTV ở mục trên rồi bấm &quot;Lấy báo cáo số dư KC ngay&quot;!
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                {balanceReport.rows.map((row, idx) => (
                  <div
                    key={row.groupId}
                    className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 text-xs"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="font-bold text-slate-900">
                        {idx + 1}. {row.groupName}
                      </div>
                      <span className="shrink-0 rounded-full bg-blue-100 px-2 py-0.5 font-mono text-[11px] font-bold text-blue-800">
                        {formatNumber(row.totalKcBalance)} KC
                      </span>
                    </div>
                    <div className="mt-1 text-[11px] text-slate-500">
                      Công nợ Zalo:{" "}
                      <span
                        className={`font-semibold ${
                          row.zaloBalanceVnd < 0
                            ? "text-rose-600"
                            : row.zaloBalanceVnd > 0
                              ? "text-emerald-700"
                              : "text-slate-600"
                        }`}
                      >
                        {row.zaloBalanceVnd < 0
                          ? `Nợ ${formatNumber(row.zaloBalanceVnd)} đ`
                          : row.zaloBalanceVnd > 0
                            ? `Dư +${formatNumber(row.zaloBalanceVnd)} đ`
                            : "0 đ"}
                      </span>
                    </div>
                    <ul className="mt-2 space-y-1 border-t border-slate-200 pt-2">
                      {row.ctvs.map((c) => (
                        <li
                          key={c.bcmsUserId}
                          className="flex items-center justify-between gap-2 text-[11.5px]"
                        >
                          <span className="truncate text-slate-700">
                            • {c.bcmsName}{" "}
                            <span className="font-mono text-[10px] text-slate-400">
                              #{c.bcmsUserId}
                            </span>
                          </span>
                          <span className="shrink-0 font-mono font-bold text-slate-900">
                            {c.currentBalance !== null
                              ? `${formatNumber(c.currentBalance)} KC`
                              : "—"}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
