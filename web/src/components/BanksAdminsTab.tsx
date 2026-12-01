"use client";

import { useState } from "react";
import {
  Building2,
  Crown,
  Loader2,
  Plus,
  Power,
  RefreshCw,
  Search,
  Shield,
  Trash2,
  UserCheck,
} from "lucide-react";
import { api } from "@/lib/api";
import type {
  AdminRole,
  AdminUser,
  AppSettings,
  GroupMember,
  OwnerBankAccount,
  ZaloFriendItem,
} from "@/lib/types";

interface BanksAdminsTabProps {
  selectedGroupId: string | null;
  selectedGroupName: string | null;
  ownerBanks: OwnerBankAccount[];
  admins: AdminUser[];
  groupMembers: GroupMember[];
  settings: AppSettings;
  onRefreshAll: () => Promise<void>;
  onNotify: (msg: string, type?: "success" | "error") => void;
}

export function BanksAdminsTab({
  selectedGroupId,
  selectedGroupName,
  ownerBanks,
  admins,
  groupMembers,
  settings,
  onRefreshAll,
  onNotify,
}: BanksAdminsTabProps) {
  // Add Owner Bank form
  const [bankName, setBankName] = useState("");
  const [accountName, setAccountName] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [addingBank, setAddingBank] = useState(false);

  // Add Admin form
  const [adminUid, setAdminUid] = useState("");
  const [adminName, setAdminName] = useState("");
  const [adminRole, setAdminRole] = useState<AdminRole>("owner");
  const [adminNote, setAdminNote] = useState("");
  const [addingAdmin, setAddingAdmin] = useState(false);

  // Zalo Friend Quick Lookup
  const [friendQuery, setFriendQuery] = useState("");
  const [searchingFriends, setSearchingFriends] = useState(false);
  const [friendResults, setFriendResults] = useState<ZaloFriendItem[]>([]);
  const [syncingMembers, setSyncingMembers] = useState(false);

  async function handleAddBank(e: React.FormEvent) {
    e.preventDefault();
    if (!bankName.trim() || !accountName.trim() || !accountNumber.trim()) return;
    setAddingBank(true);
    try {
      await api.createOwnerBank({
        bankName: bankName.trim(),
        accountName: accountName.trim().toUpperCase(),
        accountNumber: accountNumber.trim(),
        isActive: true,
      });
      setBankName("");
      setAccountName("");
      setAccountNumber("");
      await onRefreshAll();
      onNotify("Đã thêm tài khoản ngân hàng nhận tiền!");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi thêm STK.", "error");
    } finally {
      setAddingBank(false);
    }
  }

  async function handleToggleBank(bank: OwnerBankAccount) {
    try {
      await api.updateOwnerBank(bank.id, { isActive: !bank.isActive });
      await onRefreshAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi cập nhật STK.", "error");
    }
  }

  async function handleDeleteBank(bank: OwnerBankAccount) {
    if (!confirm(`Xóa STK ${bank.bankName} - ${bank.accountNumber}?`)) return;
    try {
      await api.deleteOwnerBank(bank.id);
      await onRefreshAll();
      onNotify("Đã xóa tài khoản ngân hàng.");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi xóa STK.", "error");
    }
  }

  async function handleAddAdmin(e: React.FormEvent) {
    e.preventDefault();
    if (!adminUid.trim() || !adminName.trim()) return;
    setAddingAdmin(true);
    try {
      await api.upsertAdmin({
        zaloUserId: adminUid.trim(),
        displayName: adminName.trim(),
        role: adminRole,
        note: adminNote.trim() || null,
      });
      setAdminUid("");
      setAdminName("");
      setAdminNote("");
      await onRefreshAll();
      onNotify(
        adminRole === "owner"
          ? "Đã cấp quyền Chủ chốt (Set Rate / Set Dư / Set Nợ)!"
          : "Đã thêm Nhân viên (Add KC / Duyệt bill)!"
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi thêm quyền.", "error");
    } finally {
      setAddingAdmin(false);
    }
  }

  async function handleSetRole(
    zaloUserId: string,
    displayName: string,
    role: AdminRole,
    note?: string
  ) {
    try {
      await api.upsertAdmin({
        zaloUserId,
        displayName,
        role,
        note:
          note ??
          (role === "owner"
            ? "Chủ chốt — Toàn quyền (Set Rate / Dư / Nợ)"
            : "Nhân viên — Add KC / Duyệt bill"),
      });
      await onRefreshAll();
      onNotify(
        role === "owner"
          ? `Đã đặt ${displayName} làm Chủ chốt (Set Rate / Dư / Nợ).`
          : `Đã đặt ${displayName} làm Nhân viên (Add KC / Duyệt bill).`
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi cấp quyền.", "error");
    }
  }

  async function handleRemoveAdmin(admin: AdminUser) {
    if (!confirm(`Gỡ quyền của ${admin.displayName} (${admin.zaloUserId})?`)) return;
    try {
      await api.deleteAdmin(admin.zaloUserId);
      await onRefreshAll();
      onNotify(`Đã gỡ quyền của ${admin.displayName}.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi gỡ quyền.", "error");
    }
  }

  async function handleSearchFriends(e: React.FormEvent) {
    e.preventDefault();
    setSearchingFriends(true);
    try {
      const results = await api.searchZaloFriends(friendQuery);
      setFriendResults(results);
      if (results.length === 0) {
        onNotify("Không tìm thấy bạn bè Zalo nào khớp từ khóa.", "error");
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi tìm bạn bè Zalo.", "error");
    } finally {
      setSearchingFriends(false);
    }
  }

  async function handleSyncGroupMembers() {
    if (!selectedGroupId) return;
    setSyncingMembers(true);
    try {
      const res = await api.syncGroupMembers(selectedGroupId);
      await onRefreshAll();
      onNotify(`Đã tải ${res.count} thành viên từ nhóm Zalo!`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi tải thành viên nhóm.", "error");
    } finally {
      setSyncingMembers(false);
    }
  }

  async function toggleRule(
    key: "requireBankAccountMatch" | "autoTrustGroupCreator" | "allowCtvCheckDebt",
    val: boolean
  ) {
    try {
      await api.updateSettings({ [key]: val });
      await onRefreshAll();
      onNotify("Đã lưu quy tắc bảo mật.");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lỗi cập nhật quy tắc.", "error");
    }
  }

  return (
    <div className="space-y-6">
      {/* Security Rules Toggles */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <label className="flex cursor-pointer items-start justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
          <div>
            <p className="text-xs font-bold text-slate-900">
              Bắt buộc khớp STK nhận khi tự duyệt Bill
            </p>
            <p className="mt-1 text-[11px] text-slate-500">
              Bill CK chỉ tự trừ nợ khi chuyển đúng vào 1 trong các STK nhận tiền bên dưới.
            </p>
          </div>
          <input
            type="checkbox"
            checked={settings.requireBankAccountMatch}
            onChange={(e) => void toggleRule("requireBankAccountMatch", e.target.checked)}
            className="mt-0.5 h-4 w-4 accent-[#0068FF]"
          />
        </label>

        <label className="flex cursor-pointer items-start justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
          <div>
            <p className="text-xs font-bold text-slate-900">
              Tự nhận Trưởng / Phó nhóm làm Nhân viên
            </p>
            <p className="mt-1 text-[11px] text-slate-500">
              Trưởng/Phó nhóm được gõ add kc, ck, duyet — nhưng vẫn KHÔNG được set rate / set dư /
              set nợ trừ khi là Chủ chốt.
            </p>
          </div>
          <input
            type="checkbox"
            checked={settings.autoTrustGroupCreator}
            onChange={(e) => void toggleRule("autoTrustGroupCreator", e.target.checked)}
            className="mt-0.5 h-4 w-4 accent-[#0068FF]"
          />
        </label>

        <label className="flex cursor-pointer items-start justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
          <div>
            <p className="text-xs font-bold text-slate-900">
              Cho phép CTV tự gõ &quot;no&quot; / &quot;lich su&quot;
            </p>
            <p className="mt-1 text-[11px] text-slate-500">
              CTV chỉ xem được công nợ, không dùng được bất kỳ lệnh thay đổi tiền/rate nào.
            </p>
          </div>
          <input
            type="checkbox"
            checked={settings.allowCtvCheckDebt}
            onChange={(e) => void toggleRule("allowCtvCheckDebt", e.target.checked)}
            className="mt-0.5 h-4 w-4 accent-[#0068FF]"
          />
        </label>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left: Owner Receiving Bank Accounts */}
        <div className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-5">
          <div className="flex items-center gap-2">
            <Building2 className="h-5 w-5 text-[#0068FF]" />
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                STK nhận tiền của anh ({ownerBanks.length})
              </h3>
              <p className="text-xs text-slate-500">
                AI đối chiếu đúng người nhận trên bill CK với danh sách STK này
              </p>
            </div>
          </div>

          <form
            onSubmit={handleAddBank}
            className="grid grid-cols-1 gap-2.5 rounded-xl bg-slate-50 p-3.5 sm:grid-cols-2"
          >
            <input
              type="text"
              value={bankName}
              onChange={(e) => setBankName(e.target.value)}
              placeholder="Ngân hàng (VD: Vietcombank, MB)"
              className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs outline-none focus:border-[#0068FF]"
              required
            />
            <input
              type="text"
              value={accountNumber}
              onChange={(e) => setAccountNumber(e.target.value)}
              placeholder="Số tài khoản"
              className="rounded-xl border border-slate-200 bg-white px-3 py-2 font-mono text-xs outline-none focus:border-[#0068FF]"
              required
            />
            <input
              type="text"
              value={accountName}
              onChange={(e) => setAccountName(e.target.value.toUpperCase())}
              placeholder="Tên chủ TK không dấu (VD: NGUYEN DUY TUNG)"
              className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs uppercase outline-none focus:border-[#0068FF] sm:col-span-2"
              required
            />
            <button
              type="submit"
              disabled={addingBank}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#0068FF] px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50 sm:col-span-2"
            >
              <Plus className="h-4 w-4" />
              Thêm tài khoản nhận tiền
            </button>
          </form>

          <div className="space-y-2.5">
            {ownerBanks.length === 0 ? (
              <p className="py-6 text-center text-xs text-slate-400">
                Chưa có STK nhận tiền nào. Hãy thêm ít nhất 1 STK để AI tự duyệt bill CK.
              </p>
            ) : (
              ownerBanks.map((bank) => (
                <div
                  key={bank.id}
                  className={`flex items-center justify-between gap-3 rounded-xl border p-3.5 ${
                    bank.isActive
                      ? "border-emerald-200 bg-emerald-50/40"
                      : "border-slate-200 bg-slate-50 opacity-70"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-bold text-slate-900">{bank.bankName}</span>
                      <span className="font-mono text-sm font-semibold text-[#0068FF]">
                        {bank.accountNumber}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs font-medium text-slate-600">{bank.accountName}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleToggleBank(bank)}
                      title={bank.isActive ? "Đang bật đối soát" : "Đang tắt"}
                      className={`rounded-lg p-1.5 ${
                        bank.isActive
                          ? "bg-emerald-100 text-emerald-700"
                          : "bg-slate-200 text-slate-500"
                      }`}
                    >
                      <Power className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteBank(bank)}
                      className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Right: 2-Tier RBAC (Chủ chốt vs Nhân viên) + Zalo Friend Search */}
        <div className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-7">
          <div className="flex items-center gap-2">
            <Shield className="h-5 w-5 text-indigo-600" />
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                Phân quyền 2 cấp: Chủ chốt &amp; Nhân viên ({admins.length})
              </h3>
              <p className="text-xs text-slate-500">
                <strong className="text-amber-700">👑 Chủ chốt</strong>: Toàn quyền (là người duy
                nhất được <strong>set rate, @Bot Dư, @Bot nợ</strong>).{" "}
                <strong className="text-indigo-700">🛡️ Nhân viên</strong>: Add KC, CK, Duyệt bill.
              </p>
            </div>
          </div>

          {/* Search Zalo Friends 1-click */}
          <div className="rounded-xl border border-blue-200 bg-blue-50/40 p-3.5">
            <p className="text-xs font-bold text-blue-900">
              Tìm nhanh từ danh bạ bạn bè Zalo (chọn 1-click không cần dò UID)
            </p>
            <form onSubmit={handleSearchFriends} className="mt-2 flex gap-2">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={friendQuery}
                  onChange={(e) => setFriendQuery(e.target.value)}
                  placeholder='Nhập tên Zalo (VD: "Diễm Nhi", "Duy Tùng")...'
                  className="w-full rounded-xl border border-blue-200 bg-white py-1.5 pr-3 pl-8 text-xs outline-none focus:border-[#0068FF]"
                />
              </div>
              <button
                type="submit"
                disabled={searchingFriends}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[#0068FF] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {searchingFriends ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Search className="h-3.5 w-3.5" />
                )}
                Tìm Zalo
              </button>
            </form>

            {friendResults.length > 0 && (
              <div className="mt-2.5 max-h-48 space-y-1.5 overflow-y-auto">
                {friendResults.map((f) => (
                  <div
                    key={f.userId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-blue-100 bg-white px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <span className="font-bold text-slate-900">{f.displayName}</span>
                      {f.zaloName && f.zaloName !== f.displayName && (
                        <span className="ml-1.5 text-slate-500">({f.zaloName})</span>
                      )}
                      <span className="ml-2 font-mono text-[10px] text-slate-400">
                        UID: {f.userId}
                      </span>
                    </div>
                    <div className="flex shrink-0 gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleSetRole(f.userId, f.displayName, "owner")}
                        className="inline-flex items-center gap-1 rounded-lg bg-amber-500 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-amber-600"
                      >
                        <Crown className="h-3 w-3" />
                        + Chủ chốt
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleSetRole(f.userId, f.displayName, "staff")}
                        className="inline-flex items-center gap-1 rounded-lg bg-indigo-50 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100"
                      >
                        <UserCheck className="h-3 w-3" />
                        + Nhân viên
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Current Admins List */}
          <div className="space-y-2">
            {admins.map((a) => {
              const isOwner = a.role === "owner";
              return (
                <div
                  key={a.zaloUserId}
                  className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 ${
                    isOwner
                      ? "border-amber-200 bg-amber-50/60"
                      : "border-indigo-100 bg-indigo-50/40"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      {isOwner ? (
                        <Crown className="h-4 w-4 shrink-0 text-amber-500" />
                      ) : (
                        <Shield className="h-4 w-4 shrink-0 text-indigo-500" />
                      )}
                      <span className="text-xs font-bold text-slate-900">{a.displayName}</span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                          isOwner
                            ? "bg-amber-200/80 text-amber-900"
                            : "bg-indigo-100 text-indigo-800"
                        }`}
                      >
                        {isOwner ? "Chủ chốt (Rate / Dư / Nợ)" : "Nhân viên (Add KC)"}
                      </span>
                      <span className="rounded bg-white px-1.5 py-0.5 font-mono text-[10px] text-slate-500">
                        {a.zaloUserId}
                      </span>
                    </div>
                    {a.note && <p className="mt-0.5 pl-6 text-[11px] text-slate-500">{a.note}</p>}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        void handleSetRole(
                          a.zaloUserId,
                          a.displayName,
                          isOwner ? "staff" : "owner"
                        )
                      }
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      {isOwner ? "Hạ xuống Nhân viên" : "Nâng lên Chủ chốt"}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRemoveAdmin(a)}
                      className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Manual UID Form */}
          <form
            onSubmit={handleAddAdmin}
            className="grid grid-cols-1 gap-2 rounded-xl bg-slate-50 p-3.5 sm:grid-cols-3"
          >
            <input
              type="text"
              value={adminUid}
              onChange={(e) => setAdminUid(e.target.value)}
              placeholder="Zalo UID thủ công"
              className="rounded-xl border border-slate-200 bg-white px-3 py-2 font-mono text-xs outline-none focus:border-[#0068FF]"
              required
            />
            <input
              type="text"
              value={adminName}
              onChange={(e) => setAdminName(e.target.value)}
              placeholder="Tên hiển thị"
              className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs outline-none focus:border-[#0068FF]"
              required
            />
            <select
              value={adminRole}
              onChange={(e) => setAdminRole(e.target.value as AdminRole)}
              className="rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-xs font-semibold text-slate-800"
            >
              <option value="owner">👑 Chủ chốt (Set Rate/Dư/Nợ)</option>
              <option value="staff">🛡️ Nhân viên (Add KC)</option>
            </select>
            <input
              type="text"
              value={adminNote}
              onChange={(e) => setAdminNote(e.target.value)}
              placeholder="Ghi chú (không bắt buộc)"
              className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs outline-none focus:border-[#0068FF] sm:col-span-2"
            />
            <button
              type="submit"
              disabled={addingAdmin}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-slate-900 px-3 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              <Plus className="h-4 w-4" />
              Thêm quyền
            </button>
          </form>

          {/* Group Members section with Sync Members button */}
          {selectedGroupId && (
            <div className="border-t border-slate-100 pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-semibold text-slate-700">
                  Thành viên nhóm &quot;{selectedGroupName}&quot; ({groupMembers.length}):
                </p>
                <button
                  type="button"
                  disabled={syncingMembers}
                  onClick={() => void handleSyncGroupMembers()}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${syncingMembers ? "animate-spin" : ""}`} />
                  Tải thành viên từ Zalo
                </button>
              </div>

              {groupMembers.length > 0 && (
                <div className="mt-2 max-h-52 space-y-1.5 overflow-y-auto">
                  {groupMembers.map((m) => (
                    <div
                      key={m.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-100 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <span className="font-medium text-slate-800">{m.displayName}</span>
                        <span className="ml-2 font-mono text-[10px] text-slate-400">
                          {m.zaloUserId}
                        </span>
                      </div>
                      <div className="flex shrink-0 gap-1.5">
                        {m.systemRole === "owner" ? (
                          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800">
                            👑 Chủ chốt
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() =>
                              void handleSetRole(m.zaloUserId, m.displayName, "owner")
                            }
                            className="rounded-lg bg-amber-100 px-2 py-1 text-[11px] font-semibold text-amber-900 hover:bg-amber-200"
                          >
                            + Chủ chốt
                          </button>
                        )}
                        {m.systemRole !== "owner" && m.systemRole !== "staff" && (
                          <button
                            type="button"
                            onClick={() =>
                              void handleSetRole(m.zaloUserId, m.displayName, "staff")
                            }
                            className="rounded-lg bg-slate-100 px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-indigo-100 hover:text-indigo-700"
                          >
                            + Nhân viên
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
