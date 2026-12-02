"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  BookOpen,
  Building2,
  Coins,
  FlaskConical,
  Gem,
  Link2,
  Plus,
  Power,
  ReceiptText,
  RefreshCw,
  Search,
  Settings,
  Trash2,
  Wifi,
  WifiOff,
} from "lucide-react";
import { api, formatVnd } from "@/lib/api";
import type {
  AdminUser,
  AppSettings,
  BotLog,
  GroupListItem,
  GroupSummary,
  LedgerEntry,
  OwnerBankAccount,
  TransferBill,
  ZaloBotStatus,
} from "@/lib/types";
import { BanksAdminsTab } from "./BanksAdminsTab";
import { BcmsTab } from "./BcmsTab";
import { BigoTab } from "./BigoTab";
import { BillsTab } from "./BillsTab";
import { LedgerTab } from "./LedgerTab";
import { SimulatorTab } from "./SimulatorTab";
import { ZaloSettingsTab } from "./ZaloSettingsTab";

type ActiveTab = "ledger" | "bills" | "banks_admins" | "bcms" | "bigo" | "simulator" | "settings";

export function DashboardClient() {
  const [activeTab, setActiveTab] = useState<ActiveTab>("ledger");
  const [groups, setGroups] = useState<GroupListItem[]>([]);
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);

  const [summary, setSummary] = useState<GroupSummary | null>(null);
  const [entries, setEntries] = useState<LedgerEntry[]>([]);
  const [bills, setBills] = useState<TransferBill[]>([]);
  const [ownerBanks, setOwnerBanks] = useState<OwnerBankAccount[]>([]);
  const [admins, setAdmins] = useState<AdminUser[]>([]);
  const [zaloStatus, setZaloStatus] = useState<ZaloBotStatus>({
    state: "disconnected",
    ownId: null,
    ownName: null,
    qrImageBase64: null,
    hasSavedSession: false,
    lastError: null,
    connectedAt: null,
  });
  const [settings, setSettings] = useState<AppSettings>({
    geminiApiKeyConfigured: false,
    geminiApiKeyMasked: null,
    geminiModel: "gemini-2.5-flash",
    autoApproveConfidence: 0.85,
    botMinDelayMs: 1200,
    botMaxDelayMs: 2800,
    requireBankAccountMatch: true,
    autoTrustGroupCreator: true,
    allowCtvCheckDebt: true,
  });
  const [logs, setLogs] = useState<BotLog[]>([]);

  const [loading, setLoading] = useState(true);
  const [groupSearch, setGroupSearch] = useState("");
  const [groupFilter, setGroupFilter] = useState<
    "active" | "all" | "thu_missing_stk" | "bean_missing_stk"
  >("all");
  const [showNewGroupForm, setShowNewGroupForm] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [newGroupRate, setNewGroupRate] = useState("469");
  const [toast, setToast] = useState<{ msg: string; type: "success" | "error" } | null>(
    null
  );

  const notify = useCallback((msg: string, type: "success" | "error" = "success") => {
    setToast({ msg, type });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  const loadGroupDetails = useCallback(async (groupId: string) => {
    const [s, e, b] = await Promise.all([
      api.getGroupSummary(groupId),
      api.listEntries(groupId),
      api.listBills(groupId),
    ]);
    setSummary(s);
    setEntries(e);
    setBills(b);
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [gList, zStatus, appSettings, bankList, adminList, logList] = await Promise.all([
        api.listGroups(),
        api.getZaloStatus(),
        api.getSettings(),
        api.listOwnerBanks(),
        api.listAdmins(),
        api.listLogs(60),
      ]);
      setGroups(gList);
      setZaloStatus(zStatus);
      setSettings(appSettings);
      setOwnerBanks(bankList);
      setAdmins(adminList);
      setLogs(logList);

      const targetId =
        selectedGroupId && gList.some((g) => g.id === selectedGroupId)
          ? selectedGroupId
          : gList[0]?.id ?? null;

      setSelectedGroupId(targetId);
      if (targetId) {
        await loadGroupDetails(targetId);
      } else {
        setSummary(null);
        setEntries([]);
        setBills([]);
      }
    } catch (err) {
      notify(
        err instanceof Error
          ? err.message
          : "Không kết nối được Backend Server (cổng 4000).",
        "error"
      );
    } finally {
      setLoading(false);
    }
  }, [loadGroupDetails, notify, selectedGroupId]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    const isFast = zaloStatus.state === "waiting_qr" || zaloStatus.state === "qr_scanned";
    const interval = setInterval(() => {
      void api
        .getZaloStatus()
        .then((next) => {
          setZaloStatus((prev) => {
            if (prev.state !== "connected" && next.state === "connected") {
              void refreshAll();
              notify("Đã kết nối Zalo Bot thành công!");
            }
            return next;
          });
        })
        .catch(() => undefined);
    }, isFast ? 2000 : 10000);
    return () => clearInterval(interval);
  }, [zaloStatus.state, refreshAll, notify]);

  const activeGroupsCount = useMemo(
    () => groups.filter((g) => g.isActive).length,
    [groups]
  );

  const isThuGroupClient = useCallback((name: string) => {
    const lower = name.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
    if (!lower || /^thu\s+h[ồo]i(?=$|[\s\-_.:/|(+])/.test(lower)) return false;
    return /^th[ụu](?=$|[\s\-_.:/|(+])/.test(lower);
  }, []);

  const isDebitCuongViuClient = useCallback((name: string) => {
    const norm = name
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[đĐ]/g, "d")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    return norm.includes("thu") && /cuong\s+viu+/.test(norm);
  }, []);

  const inactiveThuCount = useMemo(
    () => groups.filter((g) => !g.isActive && isThuGroupClient(g.name)).length,
    [groups, isThuGroupClient]
  );

  const thuMissingStkCount = useMemo(
    () =>
      groups.filter(
        (g) =>
          g.isActive &&
          !g.name.includes("🫘") &&
          g.thuMode !== "debit" &&
          !isDebitCuongViuClient(g.name) &&
          isThuGroupClient(g.name) &&
          !(g.payoutBankCode && g.payoutAccountNumber)
      ).length,
    [groups, isThuGroupClient, isDebitCuongViuClient]
  );

  const beanMissingStkCount = useMemo(
    () =>
      groups.filter(
        (g) =>
          g.isActive &&
          g.name.includes("🫘") &&
          !(g.payoutBankCode && g.payoutAccountNumber)
      ).length,
    [groups]
  );

  async function handleEnableAllThuGroups() {
    try {
      const res = await api.enableAllThuGroups();
      await refreshAll();
      notify(
        `Đã bật ${res.newlyEnabled} nhóm Thụ (tổng ${res.totalThuGroups} nhóm Thụ đang hoạt động).`
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : "Lỗi bật nhóm Thụ.", "error");
    }
  }

  const visibleGroups = useMemo(() => {
    const q = groupSearch
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .toLowerCase()
      .trim();

    return groups.filter((g) => {
      if (groupFilter === "active" && !g.isActive) return false;
      if (groupFilter === "thu_missing_stk") {
        const isThuK1 =
          g.isActive &&
          !g.name.includes("🫘") &&
          g.thuMode !== "debit" &&
          !isDebitCuongViuClient(g.name) &&
          isThuGroupClient(g.name);
        if (!isThuK1 || (g.payoutBankCode && g.payoutAccountNumber)) return false;
      }
      if (groupFilter === "bean_missing_stk") {
        if (!g.isActive || !g.name.includes("🫘") || (g.payoutBankCode && g.payoutAccountNumber)) {
          return false;
        }
      }
      if (!q) return true;
      const normName = g.name
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/đ/g, "d")
        .replace(/Đ/g, "D")
        .toLowerCase();
      return normName.includes(q) || g.zaloGroupId.includes(q);
    });
  }, [groups, groupFilter, groupSearch, isThuGroupClient, isDebitCuongViuClient]);

  async function handleDeleteGroup(group: GroupListItem) {
    if (!confirm(`Xóa nhóm "${group.name}" khỏi danh sách?`)) return;
    try {
      await api.deleteGroup(group.id);
      if (selectedGroupId === group.id) setSelectedGroupId(null);
      await refreshAll();
      notify(`Đã xóa nhóm "${group.name}".`);
    } catch (err) {
      notify(err instanceof Error ? err.message : "Lỗi xóa nhóm.", "error");
    }
  }

  async function handleSelectGroup(groupId: string) {
    setSelectedGroupId(groupId);
    try {
      await loadGroupDetails(groupId);
    } catch (err) {
      notify(err instanceof Error ? err.message : "Lỗi tải nhóm CTV.", "error");
    }
  }

  async function handleToggleGroupActive(group: GroupListItem) {
    try {
      await api.updateGroup(group.id, { isActive: !group.isActive });
      await refreshAll();
      notify(
        !group.isActive
          ? `Đã BẬT bot theo dõi nhóm "${group.name}".`
          : `Đã TẮT bot tại nhóm "${group.name}".`
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : "Lỗi đổi trạng thái nhóm.", "error");
    }
  }

  async function handleCreateGroup(e: React.FormEvent) {
    e.preventDefault();
    if (!newGroupName.trim()) return;
    const rateNum = Number(newGroupRate.replace(",", ".")) || 0;
    try {
      const created = await api.createGroup({
        name: newGroupName.trim(),
        kcRate: rateNum > 0 ? rateNum : 0,
        isActive: true,
      });
      setNewGroupName("");
      setShowNewGroupForm(false);
      setSelectedGroupId(created.id);
      await refreshAll();
      notify(`Đã tạo nhóm CTV "${created.name}" (Rate ${rateNum}).`);
    } catch (err) {
      notify(err instanceof Error ? err.message : "Lỗi tạo nhóm.", "error");
    }
  }

  const totalSystemBalance = groups.reduce((acc, g) => acc + g.currentBalance, 0);
  const totalPendingBills = groups.reduce((acc, g) => acc + g.pendingBillsCount, 0);

  const navItems: Array<{
    id: ActiveTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    badge?: number;
  }> = [
    { id: "ledger", label: "Sổ Công Nợ & KC", icon: BookOpen },
    {
      id: "bills",
      label: "Bill chuyển khoản AI",
      icon: ReceiptText,
      badge: summary?.stats.pendingBillsCount || undefined,
    },
    { id: "banks_admins", label: "STK Nhận & Admin", icon: Building2 },
    { id: "bcms", label: "Kết nối bcms.live", icon: Link2 },
    { id: "bigo", label: "Rút đậu Bigo", icon: Coins },
    { id: "simulator", label: "Test AI & Giả lập Zalo", icon: FlaskConical },
    { id: "settings", label: "Kết nối Zalo & Cài đặt", icon: Settings },
  ];

  return (
    <div className="flex min-h-screen flex-col lg:flex-row">
      {/* Sidebar */}
      <aside className="w-full shrink-0 border-b border-slate-200 bg-white lg:sticky lg:top-0 lg:h-screen lg:w-80 lg:border-r lg:border-b-0">
        <div className="flex h-full flex-col overflow-hidden p-4">
          {/* Brand */}
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-[#0068FF] text-white shadow-sm">
                <Gem className="h-5 w-5" />
              </div>
              <div>
                <h1 className="text-base font-bold tracking-tight text-slate-900">
                  ZaloKC Bot
                </h1>
                <p className="text-[11px] text-slate-500">
                  Sổ Công Nợ CTV &amp; AI Bill CK
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void refreshAll()}
              title="Làm mới dữ liệu"
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            >
              <RefreshCw className="h-4 w-4" />
            </button>
          </div>

          {/* Total Receivable across ALL CTV groups */}
          <div className="mt-4 rounded-2xl bg-slate-900 p-3.5 text-white">
            <div className="flex items-center justify-between text-[11px] text-slate-400">
              <span>Tổng công nợ tất cả nhóm CTV</span>
              {totalPendingBills > 0 && (
                <span className="rounded-full bg-amber-500 px-2 py-0.5 text-[10px] font-bold text-white">
                  {totalPendingBills} bill chờ
                </span>
              )}
            </div>
            <p
              className={`mt-1 font-mono text-xl font-extrabold ${
                totalSystemBalance < 0
                  ? "text-rose-400"
                  : totalSystemBalance > 0
                    ? "text-emerald-400"
                    : "text-white"
              }`}
            >
              {totalSystemBalance > 0
                ? `+${formatVnd(totalSystemBalance)}`
                : formatVnd(totalSystemBalance)}
            </p>
          </div>

          {/* Live Status Pills */}
          <div className="mt-3 grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setActiveTab("settings")}
              className={`flex items-center gap-1.5 rounded-xl border px-2.5 py-2 text-left text-[11px] font-semibold transition ${
                zaloStatus.state === "connected"
                  ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                  : "border-slate-200 bg-slate-50 text-slate-600 hover:border-blue-300"
              }`}
            >
              {zaloStatus.state === "connected" ? (
                <Wifi className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
              ) : (
                <WifiOff className="h-3.5 w-3.5 shrink-0 text-slate-400" />
              )}
              <span className="truncate">
                {zaloStatus.state === "connected" ? "Zalo Online" : "Zalo Offline"}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab("settings")}
              className={`flex items-center gap-1.5 rounded-xl border px-2.5 py-2 text-left text-[11px] font-semibold transition ${
                settings.geminiApiKeyConfigured
                  ? "border-indigo-200 bg-indigo-50 text-indigo-800"
                  : "border-amber-200 bg-amber-50 text-amber-800"
              }`}
            >
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  settings.geminiApiKeyConfigured ? "bg-indigo-600" : "bg-amber-500"
                }`}
              />
              <span className="truncate">
                {settings.geminiApiKeyConfigured ? "Gemini Sẵn sàng" : "Thiếu API Key"}
              </span>
            </button>
          </div>

          {/* CTV Groups List */}
          <div className="mt-4 flex items-center justify-between">
            <span className="text-[11px] font-bold tracking-wider text-slate-400 uppercase">
              Nhóm CTV ({visibleGroups.length}/{groups.length})
            </span>
            <button
              type="button"
              onClick={() => setShowNewGroupForm((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-xs font-semibold text-[#0068FF] hover:bg-blue-50"
            >
              <Plus className="h-3.5 w-3.5" />
              Thêm nhóm
            </button>
          </div>

          {/* Search & Active/All Filter */}
          <div className="mt-2 space-y-1.5">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={groupSearch}
                onChange={(e) => setGroupSearch(e.target.value)}
                placeholder="Tìm tên nhóm CTV..."
                className="w-full rounded-xl border border-slate-200 bg-slate-50 py-1.5 pr-3 pl-8 text-xs outline-none focus:border-[#0068FF] focus:bg-white"
              />
            </div>
            <div className="grid grid-cols-2 gap-1 rounded-xl bg-slate-100 p-0.5 text-[11px] font-semibold">
              <button
                type="button"
                onClick={() => setGroupFilter("active")}
                className={`rounded-lg py-1 transition ${
                  groupFilter === "active"
                    ? "bg-white text-[#0068FF] shadow-2xs"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                Đang bật ({activeGroupsCount})
              </button>
              <button
                type="button"
                onClick={() => setGroupFilter("all")}
                className={`rounded-lg py-1 transition ${
                  groupFilter === "all"
                    ? "bg-white text-slate-900 shadow-2xs"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                Tất cả ({groups.length})
              </button>
              <button
                type="button"
                onClick={() => setGroupFilter("thu_missing_stk")}
                className={`rounded-lg py-1 transition ${
                  groupFilter === "thu_missing_stk"
                    ? "bg-white text-violet-700 shadow-2xs"
                    : "text-violet-700/80 hover:text-violet-900"
                }`}
                title="Các nhóm Thụ Kiểu 1 đang bật nhưng chưa có STK khách"
              >
                Thụ thiếu STK ({thuMissingStkCount})
              </button>
              <button
                type="button"
                onClick={() => setGroupFilter("bean_missing_stk")}
                className={`rounded-lg py-1 transition ${
                  groupFilter === "bean_missing_stk"
                    ? "bg-white text-amber-700 shadow-2xs"
                    : "text-amber-700/80 hover:text-amber-900"
                }`}
                title="Các nhóm rút đậu 🫘 đang bật nhưng chưa có STK khách"
              >
                🫘 thiếu STK ({beanMissingStkCount})
              </button>
            </div>
            {inactiveThuCount > 0 && (
              <button
                type="button"
                onClick={() => void handleEnableAllThuGroups()}
                className="w-full rounded-xl border border-violet-200 bg-violet-50 px-2.5 py-1.5 text-[11px] font-bold text-violet-700 transition hover:bg-violet-100"
              >
                Bật tất cả nhóm Thụ (+{inactiveThuCount})
              </button>
            )}
          </div>

          {showNewGroupForm && (
            <form
              onSubmit={handleCreateGroup}
              className="mt-2 space-y-1.5 rounded-xl border border-slate-200 bg-slate-50 p-2.5"
            >
              <input
                type="text"
                value={newGroupName}
                onChange={(e) => setNewGroupName(e.target.value)}
                placeholder="Tên nhóm CTV..."
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-[#0068FF]"
                autoFocus
                required
              />
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={newGroupRate}
                  onChange={(e) => setNewGroupRate(e.target.value)}
                  placeholder="Rate KC (VD: 469)"
                  className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-[#0068FF]"
                />
                <button
                  type="submit"
                  className="rounded-lg bg-[#0068FF] px-3 py-1.5 text-xs font-semibold text-white"
                >
                  Tạo
                </button>
              </div>
            </form>
          )}

          <div className="mt-2 max-h-[45vh] flex-1 space-y-1.5 overflow-y-auto pr-0.5 lg:max-h-none">
            {visibleGroups.length === 0 ? (
              <p className="py-6 text-center text-xs text-slate-400">
                Không tìm thấy nhóm phù hợp.
              </p>
            ) : (
              visibleGroups.map((g) => {
                const selected = g.id === selectedGroupId;
                return (
                  <div
                    key={g.id}
                    onClick={() => void handleSelectGroup(g.id)}
                    className={`group flex cursor-pointer items-center justify-between gap-2 rounded-xl border p-2.5 transition ${
                      selected
                        ? "border-blue-200 bg-blue-50/80"
                        : "border-transparent hover:bg-slate-50"
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`h-2 w-2 shrink-0 rounded-full ${
                            g.isActive ? "bg-emerald-500" : "bg-slate-300"
                          }`}
                        />
                        <p
                          className={`truncate text-xs font-bold ${
                            selected ? "text-[#0068FF]" : "text-slate-800"
                          }`}
                        >
                          {g.name}
                        </p>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 pl-3.5 text-[11px]">
                        <span className="rounded bg-slate-200/70 px-1.5 py-0.2 font-mono font-semibold text-slate-700">
                          r{g.kcRate || "?"}
                        </span>
                        {(g.thuRate ?? 0) > 0 && (
                          <span
                            className={`rounded px-1.5 py-0.2 font-mono font-semibold ${
                              g.thuMode === "debit"
                                ? "bg-rose-100 text-rose-700"
                                : "bg-violet-100 text-violet-700"
                            }`}
                          >
                            thụ {g.thuRate} {g.thuMode === "debit" ? "(-)" : "(+)"}
                          </span>
                        )}
                        {(g.poRate ?? 0) > 0 && (
                          <span className="rounded bg-emerald-100 px-1.5 py-0.2 font-mono font-semibold text-emerald-800">
                            PO {g.poRate}
                          </span>
                        )}
                        {(g.tikRate ?? 0) > 0 && (
                          <span
                            className={`rounded px-1.5 py-0.2 font-mono font-semibold ${
                              g.tikMode === "credit"
                                ? "bg-teal-100 text-teal-800"
                                : "bg-fuchsia-100 text-fuchsia-800"
                            }`}
                          >
                            tik {g.tikRate} {g.tikMode === "credit" ? "(+)" : "(-)"}
                          </span>
                        )}
                        <span
                          className={`font-mono font-bold ${
                            g.currentBalance < 0
                              ? "text-rose-600"
                              : g.currentBalance > 0
                                ? "text-emerald-600"
                                : "text-slate-500"
                          }`}
                        >
                          {formatVnd(g.currentBalance)}
                        </span>
                        {g.pendingBillsCount > 0 && (
                          <span className="rounded bg-amber-100 px-1.5 font-semibold text-amber-800">
                            {g.pendingBillsCount} chờ
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {g.zaloGroupId.startsWith("demo-") && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDeleteGroup(g);
                          }}
                          title="Xóa nhóm Demo"
                          className="rounded-lg p-1.5 text-slate-300 opacity-0 transition group-hover:opacity-100 hover:bg-rose-50 hover:text-rose-600"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleToggleGroupActive(g);
                        }}
                        title={
                          g.isActive ? "Bot đang BẬT — nhấn để tắt" : "Bot đang TẮT — nhấn để bật"
                        }
                        className={`rounded-lg p-1.5 transition ${
                          g.isActive
                            ? "bg-emerald-100 text-emerald-700 hover:bg-emerald-200"
                            : "bg-slate-100 text-slate-400 hover:bg-slate-200 hover:text-slate-700"
                        }`}
                      >
                        <Power className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <main className="flex-1 overflow-x-hidden p-4 sm:p-6 lg:p-8">
        <div className="flex flex-col justify-between gap-4 border-b border-slate-200 pb-4 sm:flex-row sm:items-center">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-xl font-bold text-slate-900">
                {activeTab === "settings"
                  ? "Kết nối Zalo Bot & Cài đặt AI"
                  : activeTab === "banks_admins"
                    ? "Tài khoản nhận tiền & Phân quyền Admin"
                    : activeTab === "bcms"
                      ? "Kết nối bảo mật https://bcms.live/"
                      : activeTab === "bigo"
                        ? "Rút đậu Bigo (bigo.tv) & Bảng Rate Đậu"
                        : summary?.group.name ?? "Chưa chọn nhóm CTV"}
              </h2>
              {summary &&
                activeTab !== "settings" &&
                activeTab !== "banks_admins" &&
                activeTab !== "bcms" &&
                activeTab !== "bigo" && (
                <span
                  className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                    summary.group.isActive
                      ? "bg-emerald-50 text-emerald-700"
                      : "bg-slate-200 text-slate-600"
                  }`}
                >
                  {summary.group.isActive ? "Bot đang theo dõi" : "Bot đang tắt"}
                </span>
              )}
            </div>
            {summary && activeTab !== "settings" && activeTab !== "banks_admins" && (
              <p className="mt-0.5 font-mono text-xs text-slate-400">
                Zalo Group ID: {summary.group.zaloGroupId}
              </p>
            )}
          </div>

          <nav className="flex flex-wrap gap-1.5">
            {navItems.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold transition ${
                    isActive
                      ? "bg-[#0068FF] text-white shadow-xs"
                      : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 hover:text-slate-900"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {item.label}
                  {item.badge ? (
                    <span
                      className={`rounded-full px-1.5 py-0.2 text-[10px] font-bold ${
                        isActive ? "bg-white text-[#0068FF]" : "bg-amber-500 text-white"
                      }`}
                    >
                      {item.badge}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="mt-6">
          {loading ? (
            <div className="flex items-center justify-center py-20 text-sm text-slate-500">
              Đang tải dữ liệu...
            </div>
          ) : activeTab === "settings" ? (
            <ZaloSettingsTab
              zaloStatus={zaloStatus}
              settings={settings}
              logs={logs}
              onRefreshAll={refreshAll}
              onNotify={notify}
            />
          ) : activeTab === "banks_admins" ? (
            <BanksAdminsTab
              selectedGroupId={selectedGroupId}
              selectedGroupName={summary?.group.name ?? null}
              ownerBanks={ownerBanks}
              admins={admins}
              groupMembers={summary?.members ?? []}
              settings={settings}
              onRefreshAll={refreshAll}
              onNotify={notify}
            />
          ) : activeTab === "bcms" ? (
            <BcmsTab
              selectedGroup={summary?.group ?? null}
              allGroups={groups}
              onRefreshAll={refreshAll}
              onNotify={notify}
            />
          ) : activeTab === "bigo" ? (
            <BigoTab
              selectedGroup={summary?.group ?? null}
              onRefreshAll={refreshAll}
              onNotify={notify}
            />
          ) : !summary ? (
            <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-12 text-center text-sm text-slate-500">
              Hãy tạo nhóm CTV mới hoặc kết nối Zalo ở tab{" "}
              <strong>Kết nối Zalo &amp; Cài đặt</strong>.
            </div>
          ) : (
            <>
              {activeTab === "ledger" && (
                <LedgerTab
                  summary={summary}
                  entries={entries}
                  globalBcmsApprovePending={Boolean(settings.bcmsGlobalApprovePending)}
                  onRefresh={refreshAll}
                  onNotify={notify}
                  onGoToBills={() => setActiveTab("bills")}
                />
              )}
              {activeTab === "bills" && (
                <BillsTab bills={bills} onRefresh={refreshAll} onNotify={notify} />
              )}
              {activeTab === "simulator" && (
                <SimulatorTab
                  groupId={summary.group.id}
                  groupName={summary.group.name}
                  isGroupActive={summary.group.isActive}
                  members={summary.members}
                  geminiConfigured={settings.geminiApiKeyConfigured}
                  onRefresh={refreshAll}
                  onNotify={notify}
                  onGoToSettings={() => setActiveTab("settings")}
                />
              )}
            </>
          )}
        </div>
      </main>

      {toast && (
        <div className="fixed right-5 bottom-5 z-50 max-w-sm">
          <div
            className={`rounded-2xl px-4 py-3 text-xs font-semibold text-white shadow-lg ${
              toast.type === "error" ? "bg-rose-600" : "bg-slate-900"
            }`}
          >
            {toast.msg}
          </div>
        </div>
      )}
    </div>
  );
}
