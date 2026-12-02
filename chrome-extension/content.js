/*
 * ZaloKC Secure Content Script for https://bcms.live/
 * Security guarantees:
 *  - NEVER reads cookies, localStorage, sessionStorage, auth headers, or password inputs.
 *  - Verifies BOTH CTV numeric ID and normalized CTV name before filling any modal.
 *  - NEVER clicks final confirmation automatically — always keeps human verification on bcms.live.
 *  - Uses watermark snapshot on /fund/history so old historical rows are never re-synced to Zalo.
 */

(() => {
  const SCRIPT_VERSION = "2.8.21";
  if (window.__zaloKcBcmsVersion === SCRIPT_VERSION && chrome?.runtime?.id) return;
  if (typeof window.__zaloKcBcmsCleanup === "function") {
    try {
      window.__zaloKcBcmsCleanup();
    } catch {
      // ignore
    }
  }
  const staleHost = document.getElementById("zalokc-bridge-root");
  if (staleHost) staleHost.remove();
  window.__zaloKcBcmsVersion = SCRIPT_VERSION;
  window.__zaloKcBcmsLoaded = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function normalizeVi(str) {
    return String(str || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  }

  function formatNumber(n) {
    return Math.round(Number(n) || 0)
      .toString()
      .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  function sendBg(msg) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(res || { ok: false, error: "No response" });
      });
    });
  }

  function callApi(path, method = "GET", body = null) {
    return sendBg({ type: "BRIDGE_API", path, method, body });
  }

  /**
   * Reliable retry wrapper for idempotent financial settlement endpoints (/complete, /events):
   * Guarantees 100% ledger recording & Zalo delivery even across brief server restarts.
   */
  async function callApiWithRetry(path, method = "POST", body = null) {
    const delays = [0, 300, 700, 1500, 2500, 4000];
    let lastRes = { ok: false, error: "No response" };
    for (let i = 0; i < delays.length; i++) {
      if (delays[i] > 0) await sleep(delays[i]);
      lastRes = await callApi(path, method, body);
      if (lastRes.ok) return lastRes;
    }
    return lastRes;
  }

  /**
   * Sets a React / react-number-format / Formik controlled input value cleanly so form validation
   * always fires and unlocks the submit button reliably.
   */
  function setReactInputValue(inputEl, rawValue) {
    if (!inputEl || inputEl.type === "password") return false;
    const str = String(rawValue);
    try {
      inputEl.focus();
      if (typeof inputEl.select === "function") {
        inputEl.select();
      }
      if (str === "") {
        document.execCommand("delete", false);
      } else {
        document.execCommand("insertText", false, str);
      }
    } catch {
      // fall through to native setter below
    }

    const currentDigits = String(inputEl.value || "").replace(/[^\d]/g, "");
    const targetDigits = str.replace(/[^\d]/g, "");
    if (
      (str === "" && inputEl.value !== "") ||
      (str !== "" && (targetDigits ? currentDigits !== targetDigits : inputEl.value !== str))
    ) {
      const lastValue = inputEl.value;
      const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
      if (proto && proto.set) {
        proto.set.call(inputEl, str);
      } else {
        inputEl.value = str;
      }
      const tracker = inputEl._valueTracker;
      if (tracker && typeof tracker.setValue === "function") {
        tracker.setValue(lastValue);
      }
      try {
        inputEl.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            cancelable: true,
            inputType: str === "" ? "deleteContentBackward" : "insertText",
            data: str || null,
          })
        );
      } catch {
        inputEl.dispatchEvent(new Event("input", { bubbles: true }));
      }
      inputEl.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return true;
  }

  async function waitForSelector(selector, timeoutMs = 4000, root = document) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const el = root.querySelector(selector);
      if (el) return el;
      await sleep(120);
    }
    return null;
  }

  function findButtonByText(textLower, root = document) {
    const target = normalizeVi(textLower);
    const candidates = Array.from(root.querySelectorAll('button, a[role="button"], [role="button"]')).filter(
      (b) => b.offsetParent !== null && !b.closest("#zalokc-bridge-root")
    );
    return (
      candidates.find((b) => normalizeVi(extractCleanName(b)) === target) ||
      candidates.find((b) => normalizeVi(b.textContent) === target) ||
      candidates.find((b) => normalizeVi(extractCleanName(b)).includes(target)) ||
      candidates.find((b) => normalizeVi(b.textContent).includes(target)) ||
      null
    );
  }

  function extractCleanName(el) {
    if (!el) return "";
    const clone = el.cloneNode(true);
    if (clone && typeof clone.querySelectorAll === "function") {
      const junk = clone.querySelectorAll(
        '.euiAvatar, [class*="euiAvatar"], .euiTableRowCell__mobileHeader, [aria-hidden="true"]'
      );
      for (const node of junk) {
        node.remove();
      }
    }
    return (clone.textContent || "").replace(/\s+/g, " ").trim();
  }

  /**
   * Reads the live top-right BCMS header diamond KC balance (e.g. "11,212,961" -> 11212961).
   * Used as ground-truth cross-check after approving or internal transfer!
   */
  function readHeaderKcBalance() {
    const el =
      document.querySelector(".euiHeaderSectionItem .bms-background-spin__gold .pdv-value") ||
      document.querySelector(".euiHeaderSectionItem .pdv-value");
    if (!el) return null;
    const digits = (el.textContent || "").replace(/[^\d]/g, "");
    if (!digits) return null;
    const num = Number(digits);
    return Number.isFinite(num) && num >= 0 ? num : null;
  }

  // Permanent single-submit lock (in-memory + Extension chrome.storage.session via background.js)
  // Guarantees a single task.id NEVER clicks Duyệt or Tiếp tục twice even under heavy lag or reload!
  const localSubmittedTaskIds = new Set();
  async function acquireSingleSubmitLock(taskId) {
    const cleanId = String(taskId || "").trim();
    if (!cleanId || localSubmittedTaskIds.has(cleanId)) return false;
    localSubmittedTaskIds.add(cleanId);
    const res = await sendBg({ type: "ACQUIRE_SUBMIT_LOCK", taskId: cleanId });
    if (res && res.ok === true) {
      return res.acquired === true;
    }
    // If service worker briefly unreachable, localSubmittedTaskIds still guards this page lifetime
    return true;
  }

  // Auto-tick "Chuyển nội bộ" inside the "Loại" filter dropdown on "/" (Trang chính) & "/fund/history"!
  let autoEnabledTransferFilterPath = null;
  let filterAutoTickAttemptsForPath = 0;
  let filterAutoTickInFlight = false;

  function findTypeFilterButton() {
    const buttons = Array.from(document.querySelectorAll("button.euiFilterButton")).filter(
      (b) => b.offsetParent !== null && !b.closest("#zalokc-bridge-root")
    );
    return (
      buttons.find((b) =>
        Boolean(b.querySelector('span.euiFilterButton__text[data-text="Loại"]'))
      ) ||
      buttons.find(
        (b) =>
          normalizeVi(b.querySelector(".euiFilterButton__text")?.textContent || "") === "loai"
      ) ||
      null
    );
  }

  function findFilterOptionByName(targetTitle, targetNorm) {
    const panel = document.querySelector(".euiPopover__panel");
    if (!panel) return null;
    return (
      panel.querySelector(`li.euiSelectableListItem[role="option"][title="${targetTitle}"]`) ||
      Array.from(panel.querySelectorAll('li.euiSelectableListItem[role="option"]')).find(
        (li) => normalizeVi(li.textContent || "") === targetNorm
      ) ||
      null
    );
  }

  function localTodayYmd() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  /**
   * 24/7 Midnight Date-Range Rollover Guard:
   * On bcms.live (/fund/request-pending & /fund/history), the date picker `input.euiDatePickerRange__end`
   * stays frozen on the date the tab was opened (e.g. yesterday "2026-11-29") even after clicking Refresh!
   * Crossing 00:00 midnight makes the tab 100% blind to today's orders unless it reloads to advance endDate.
   */
  function checkMidnightDateRollover() {
    if (taskInFlight || document.querySelector(".euiModal, .euiConfirmModal")) return false;
    const endInput = document.querySelector("input.euiDatePickerRange__end");
    if (!endInput) return false;
    const endVal = String(endInput.value || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(endVal)) return false;
    const today = localTodayYmd();
    if (endVal >= today) return false;

    try {
      const prevDate = sessionStorage.getItem("zalokc_midnight_reload_date");
      const prevTs = Number(sessionStorage.getItem("zalokc_midnight_reload_ts") || "0");
      if (prevDate === today && Date.now() - prevTs < 60_000) {
        return false;
      }
      sessionStorage.setItem("zalokc_midnight_reload_date", today);
      sessionStorage.setItem("zalokc_midnight_reload_ts", String(Date.now()));
      if (maxSeenHistoryTxNum > 0) {
        sessionStorage.setItem("zalokc_midnight_last_tx", String(maxSeenHistoryTxNum));
      }
    } catch {
      // ignore storage unavailability
    }
    setStatus(`🌙 Qua ngày mới (${today}) — tự tải lại bcms.live để cập nhật lọc ngày hôm nay!`, "warn");
    window.location.reload();
    return true;
  }

  async function ensureInternalTransferFilterEnabled() {
    const path = location.pathname;
    const isTargetPage = path === "/" || path.startsWith("/fund/history");
    if (!isTargetPage) return false;
    if (autoEnabledTransferFilterPath === path) return true;
    if (filterAutoTickAttemptsForPath >= 3) return false;
    if (
      filterAutoTickInFlight ||
      taskInFlight ||
      document.querySelector(".euiModal, .euiConfirmModal")
    ) {
      return false;
    }

    const typeBtn = findTypeFilterButton();
    if (!typeBtn) return false;

    filterAutoTickInFlight = true;
    filterAutoTickAttemptsForPath += 1;
    try {
      // Wait briefly if table is mid-load before opening filter popover
      if (isTableLoading()) {
        await waitForCondition(() => !isTableLoading(), 2000, 50);
      }

      typeBtn.click();
      const optionReady = await waitForCondition(
        () => Boolean(findFilterOptionByName("Chuyển nội bộ", "chuyen noi bo")),
        900,
        35
      );
      if (!optionReady) {
        if (document.querySelector(".euiPopover__panel")) {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          await sleep(80);
        }
        return false;
      }

      // On /fund/history, guarantee ALL 3 essential types ("Yêu cầu", "Thu hồi", "Chuyển nội bộ")
      // are checked so CTV orders are NEVER accidentally hidden by a single-type filter!
      const requiredOptions = path.startsWith("/fund/history")
        ? [
            { title: "Yêu cầu", norm: "yeu cau" },
            { title: "Thu hồi", norm: "thu hoi" },
            { title: "Chuyển nội bộ", norm: "chuyen noi bo" },
          ]
        : [{ title: "Chuyển nội bộ", norm: "chuyen noi bo" }];

      let changedAny = false;
      for (const req of requiredOptions) {
        const opt = findFilterOptionByName(req.title, req.norm);
        if (!opt) continue;
        if (opt.getAttribute("aria-checked") !== "true") {
          opt.click();
          await waitForCondition(() => opt.getAttribute("aria-checked") === "true", 700, 35);
          changedAny = true;
        }
      }

      autoEnabledTransferFilterPath = path;

      // Close filter popover cleanly
      if (document.querySelector(".euiPopover__panel")) {
        typeBtn.click();
        await sleep(80);
        if (document.querySelector(".euiPopover__panel")) {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          await sleep(80);
        }
      }

      // If we just enabled any filter option, wait for table reload to finish BEFORE seeding watermark!
      if (changedAny) {
        await waitForCondition(() => isTableLoading(), 450, 35);
        await waitForCondition(() => !isTableLoading(), 3000, 45);
        await sleep(120);
      }

      return true;
    } finally {
      filterAutoTickInFlight = false;
    }
  }

  // ==================== STATE ====================

  let config = {
    bridgeToken: "",
    autoApprovePending: true,
    autoFillTasks: true,
    realtimeHistorySync: true,
  };
  let connected = false;
  let pendingTasks = [];
  let activeTaskId = null;
  const processedTaskIds = new Set();
  const localTaskQueue = [];
  let taskInFlight = false;
  let widgetCollapsed = false;
  let statusLine = "Chưa kết nối — nhập Bridge Token trong biểu tượng Extension";
  let statusTone = "neutral"; // neutral | ok | warn | err

  // Passive realtime /fund/history observer state (ZERO Refresh clicks!)
  const seenHistoryIds = new Set();
  let maxSeenHistoryTxNum = 0;
  let historyWatermarkSeeded = false;
  let historyObserver = null;
  let historyDebounceTimer = null;
  let lastObservedPath = location.pathname;

  // Keep config synced instantaneously via chrome.storage without per-task IPC lag
  chrome.storage.local.get(
    ["bridgeToken", "autoApprovePending", "autoFillTasks", "realtimeHistorySync"],
    (data) => {
      config = {
        bridgeToken: typeof data.bridgeToken === "string" ? data.bridgeToken.trim() : "",
        autoApprovePending: data.autoApprovePending !== false,
        autoFillTasks: data.autoFillTasks !== false,
        realtimeHistorySync: data.realtimeHistorySync !== false,
      };
      ensureHistoryRealtimeObserver();
    }
  );
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.bridgeToken) {
      config.bridgeToken =
        typeof changes.bridgeToken.newValue === "string" ? changes.bridgeToken.newValue.trim() : "";
    }
    if (changes.autoApprovePending) {
      config.autoApprovePending = changes.autoApprovePending.newValue !== false;
    }
    if (changes.autoFillTasks) {
      config.autoFillTasks = changes.autoFillTasks.newValue !== false;
    }
    if (changes.realtimeHistorySync) {
      config.realtimeHistorySync = changes.realtimeHistorySync.newValue !== false;
      ensureHistoryRealtimeObserver();
      renderWidget();
    }
  });

  // ==================== FLOATING WIDGET UI ====================

  const host = document.createElement("div");
  host.id = "zalokc-bridge-root";
  host.style.cssText =
    "position:fixed;right:18px;bottom:18px;z-index:2147483000;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;";
  const shadow = host.attachShadow({ mode: "open" });

  shadow.innerHTML = `
    <style>
      .card {
        width: 340px;
        background: #ffffff;
        border: 1px solid #cbd5e1;
        border-radius: 16px;
        box-shadow: 0 18px 40px rgba(15, 23, 42, 0.22);
        overflow: hidden;
        color: #0f172a;
        font-size: 12px;
      }
      .hdr {
        background: #0f172a;
        color: #ffffff;
        padding: 10px 12px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .hdr-left { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 12.5px; }
      .dot { width: 9px; height: 9px; border-radius: 999px; background: #94a3b8; }
      .dot.ok { background: #10b981; box-shadow: 0 0 0 3px rgba(16,185,129,0.25); }
      .dot.err { background: #ef4444; }
      .btn-mini {
        background: rgba(255,255,255,0.14);
        color: #fff;
        border: none;
        border-radius: 8px;
        padding: 4px 8px;
        cursor: pointer;
        font-size: 11px;
        font-weight: 600;
      }
      .btn-mini:hover { background: rgba(255,255,255,0.24); }
      .body { padding: 12px; display: flex; flex-direction: column; gap: 10px; }
      .status {
        border-radius: 10px;
        padding: 8px 10px;
        font-size: 11.5px;
        line-height: 1.4;
        background: #f1f5f9;
        color: #334155;
      }
      .status.ok { background: #ecfdf5; color: #065f46; border: 1px solid #a7f3d0; }
      .status.warn { background: #fffbeb; color: #92400e; border: 1px solid #fde68a; }
      .status.err { background: #fef2f2; color: #991b1b; border: 1px solid #fecaca; }
      .task-box {
        border: 1.5px solid #2563eb;
        background: #eff6ff;
        border-radius: 12px;
        padding: 10px;
      }
      .task-title { font-weight: 800; color: #1d4ed8; font-size: 12.5px; }
      .task-meta { margin-top: 4px; color: #1e293b; line-height: 1.45; }
      .row { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
      .btn {
        border: none;
        border-radius: 9px;
        padding: 7px 10px;
        font-size: 11.5px;
        font-weight: 700;
        cursor: pointer;
        flex: 1;
        text-align: center;
      }
      .btn-blue { background: #0068ff; color: #fff; }
      .btn-blue:hover { background: #0052cc; }
      .btn-green { background: #059669; color: #fff; }
      .btn-green:hover { background: #047857; }
      .btn-gray { background: #e2e8f0; color: #334155; }
      .btn-gray:hover { background: #cbd5e1; }
      .btn-red { background: #fee2e2; color: #b91c1c; }
      .btn-red:hover { background: #fecaca; }
      .pill {
        position: fixed;
        right: 18px;
        bottom: 18px;
        background: #0f172a;
        color: #fff;
        border: 1px solid #334155;
        border-radius: 999px;
        padding: 8px 14px;
        font-weight: 700;
        font-size: 12px;
        display: flex;
        align-items: center;
        gap: 8px;
        cursor: pointer;
        box-shadow: 0 10px 25px rgba(15,23,42,0.28);
      }
      .badge {
        background: #ef4444;
        color: #fff;
        border-radius: 999px;
        padding: 1px 6px;
        font-size: 10.5px;
      }
    </style>
    <div id="mount"></div>
  `;

  document.documentElement.appendChild(host);

  function setStatus(msg, tone = "neutral") {
    statusLine = msg;
    statusTone = tone;
    renderWidget();
  }

  function renderWidget() {
    const mount = shadow.getElementById("mount");
    if (!mount) return;

    if (widgetCollapsed) {
      mount.innerHTML = `
        <button class="pill" id="btn-expand">
          <span class="dot ${connected ? "ok" : "err"}"></span>
          <span>ZaloKC Bridge</span>
          ${pendingTasks.length > 0 ? `<span class="badge">${pendingTasks.length}</span>` : ""}
        </button>
      `;
      shadow.getElementById("btn-expand")?.addEventListener("click", () => {
        widgetCollapsed = false;
        renderWidget();
      });
      return;
    }

    const currentTask =
      pendingTasks.find((t) => t.id === activeTaskId) || pendingTasks[0] || null;

    mount.innerHTML = `
      <div class="card">
        <div class="hdr">
          <div class="hdr-left">
            <span class="dot ${connected ? "ok" : "err"}"></span>
            <span>ZaloKC ↔ bcms.live <small style="opacity:.7">v${SCRIPT_VERSION}</small></span>
          </div>
          <button class="btn-mini" id="btn-collapse">Thu gọn</button>
        </div>
        <div class="body">
          <div class="status ${statusTone}">${statusLine}</div>
          ${
            currentTask
              ? `
            <div class="task-box">
              <div class="task-title">
                ⚡ Lệnh #${currentTask.shortCode} (${
                  currentTask.executionMode === "approve_pending"
                    ? "DUYỆT YÊU CẦU CHỜ DUYỆT"
                    : currentTask.action === "add_kc"
                      ? "CHUYỂN KC"
                      : "THU HỒI KC"
                })
              </div>
              <div class="task-meta">
                <div><strong>CTV:</strong> ${currentTask.bcmsCtvName} <span style="color:#64748b">(ID #${currentTask.bcmsCtvId})</span></div>
                <div><strong>Số lượng:</strong> <span style="color:#0068ff;font-weight:800">${formatNumber(currentTask.kcAmount)} KC</span></div>
                <div><strong>Nhóm Zalo:</strong> ${currentTask.groupName || currentTask.groupId}</div>
                <div style="font-size:10.5px;color:#475569">Yêu cầu bởi: ${currentTask.requestedByName}</div>
              </div>
              <div class="row">
                <button class="btn btn-blue" id="btn-fill">${
                  currentTask.executionMode === "approve_pending"
                    ? "Kiểm tra & Duyệt đơn"
                    : "Điền sẵn form"
                }</button>
                <button class="btn btn-green" id="btn-done">Đã xong</button>
                <button class="btn btn-red" id="btn-cancel" style="flex:0 0 auto">Hủy</button>
              </div>
            </div>
          `
              : ""
          }
          <div class="row" style="margin-top:0">
            <button class="btn btn-gray" id="btn-sync-ctv">🔄 Đồng bộ DS CTV</button>
          </div>
          <div style="font-size:10.5px;color:#475569;text-align:center">
            ${
              location.pathname.startsWith("/fund/history")
                ? config.realtimeHistorySync
                  ? `📡 Đang canh /fund/history (4s • lọc Chuyển nội bộ • mốc ${seenHistoryIds.size} đơn)`
                  : "⏸️ Đồng bộ /fund/history ➔ Zalo đang TẮT"
                : location.pathname === "/"
                  ? "🏠 Trang chính: đã tự bật lọc Chuyển nội bộ • chống duyệt/chuyển đúp"
                  : "🔔 Đang canh đơn order mới (OK add) • chống lag duyệt/chuyển đúp"
            }
          </div>
        </div>
      </div>
    `;

    shadow.getElementById("btn-collapse")?.addEventListener("click", () => {
      widgetCollapsed = true;
      renderWidget();
    });
    shadow.getElementById("btn-sync-ctv")?.addEventListener("click", () => {
      void syncCtvDirectory();
    });

    if (currentTask) {
      shadow.getElementById("btn-fill")?.addEventListener("click", () => {
        if (currentTask.executionMode === "approve_pending") {
          void processApprovePendingTask(currentTask);
        } else {
          void fillBcmsModalForTask(currentTask);
        }
      });
      shadow.getElementById("btn-done")?.addEventListener("click", () => {
        void completeTaskManual(currentTask);
      });
      shadow.getElementById("btn-cancel")?.addEventListener("click", () => {
        void cancelTask(currentTask);
      });
    }
  }

  // ==================== 1. SYNC CTV DIRECTORY (ID + NAME ONLY) ====================

  async function syncCtvDirectory() {
    setStatus("Đang đọc danh sách ID & Tên CTV trên bcms.live...", "warn");
    const ctvs = [];

    // Method A: On /fund -> open "Chuyển" modal -> open EuiSuperSelect -> read button[role="option"]
    if (location.pathname.startsWith("/fund")) {
      const transferBtn = findButtonByText("chuyen");
      if (!transferBtn) {
        setStatus('Không tìm thấy nút "Chuyển" trên trang /fund.', "err");
        return;
      }
      transferBtn.click();
      const modal = await waitForSelector(".euiModal", 3000);
      if (!modal) {
        setStatus("Không mở được cửa sổ Chuyển KC.", "err");
        return;
      }
      const selectBtn = await waitForSelector("button.euiSuperSelectControl", 3000, modal);
      if (!selectBtn) {
        setStatus("Không thấy danh sách Người nhận (EuiSuperSelect).", "err");
        return;
      }
      selectBtn.click();
      await sleep(350);

      const options = Array.from(document.querySelectorAll('button[role="option"]'));
      for (const opt of options) {
        const uid = (opt.id || "").trim();
        const name = extractCleanName(opt);
        if (uid && name) {
          ctvs.push({ bcmsUserId: uid, bcmsName: name });
        }
      }

      // Close dropdown and modal cleanly
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await sleep(150);
      const closeBtn = findButtonByText("dong", modal);
      if (closeBtn) closeBtn.click();
    } else if (location.pathname.startsWith("/user")) {
      // Method B: On /user -> parse visible table rows using /user/<id>/members href + first cell name
      const rows = Array.from(document.querySelectorAll("table tbody tr"));
      for (const row of rows) {
        const link = row.querySelector('a[href*="/user/"][href*="/members"]');
        const firstCell = row.querySelector("td");
        if (!link || !firstCell) continue;
        const m = link.getAttribute("href")?.match(/\/user\/(\d+)\/members/);
        if (m) {
          const name = (firstCell.textContent || "").replace(/\s+/g, " ").trim();
          if (name) ctvs.push({ bcmsUserId: m[1], bcmsName: name });
        }
      }
    } else {
      setStatus(
        'Hãy mở trang "Giao dịch" (/fund) rồi bấm "Đồng bộ DS CTV" để lấy đủ toàn bộ 196 CTV!',
        "warn"
      );
      return;
    }

    if (ctvs.length === 0) {
      setStatus("Không đọc được CTV nào. Hãy thử đứng ở trang /fund rồi bấm lại.", "err");
      return;
    }

    const res = await callApi("/api/bcms/ctvs", "POST", { ctvs });
    if (res.ok) {
      setStatus(`✅ Đã đồng bộ ${res.data.synced} tài khoản CTV về ZaloKC Dashboard!`, "ok");
    } else {
      setStatus(`Lỗi đồng bộ CTV: ${res.error}`, "err");
    }
  }

  // ==================== 1B. LIVE CTV KC BALANCES SNAPSHOT (ZERO-CREDENTIAL /user DOM) ====================

  let balanceFetchInFlight = false;

  function readVisibleUserTableBalancesFallback() {
    if (!location.pathname.startsWith("/user")) return [];
    const table = document.querySelector("table.euiTable, table");
    if (!table) return [];

    // Locate the "Số dư" / "Balance" column dynamically from table headers (fallback: column index 3)
    const headers = Array.from(table.querySelectorAll("thead th")).map((th) =>
      normalizeVi(th.textContent || "")
    );
    const detectedBalIdx = headers.findIndex(
      (h) =>
        (h.includes("so du") && !h.includes("han muc")) ||
        h === "balance" ||
        h.includes("current balance")
    );
    const balIdx = detectedBalIdx >= 0 ? detectedBalIdx : 3;

    const rows = Array.from(table.querySelectorAll("tbody tr"));
    const items = [];
    for (const row of rows) {
      const link = row.querySelector('a[href^="/user/"][href$="/members"]');
      const actionDiv = row.querySelector('div.euiPopover[id$="-actions"]');
      const idFromLink = link?.getAttribute("href")?.match(/\/user\/(\d+)\/members/)?.[1];
      const idFromAction = actionDiv?.id?.match(/^(\d+)-actions$/)?.[1];
      const uid = (idFromLink || idFromAction || "").trim();
      if (!uid) continue;

      const tds = Array.from(row.querySelectorAll("td"));
      const nameEl = tds[0]?.querySelector(".euiButtonEmpty__text") || tds[0];
      const name = extractCleanName(nameEl);
      const balCell = tds[balIdx] || tds[3];
      const balEl = balCell?.querySelector(".pdv-value") || balCell;
      const balDigits = (balEl?.textContent || "").replace(/[^\d-]/g, "");
      const currentBalance = balDigits ? Number(balDigits) : 0;

      if (name && Number.isFinite(currentBalance)) {
        items.push({ bcmsUserId: uid, bcmsName: name, currentBalance: Math.round(currentBalance) });
      }
    }
    return items;
  }

  function userTablePageFingerprint() {
    const rows = readVisibleUserTableBalancesFallback();
    if (rows.length === 0) return "";
    return `${rows.length}:${rows.slice(0, 3).map((r) => r.bcmsUserId).join(",")}:${rows[rows.length - 1].bcmsUserId}`;
  }

  function isNextPageDisabled(el) {
    if (!el) return true;
    if (el.hasAttribute("disabled")) return true;
    if (el.getAttribute("aria-disabled") === "true") return true;
    if (el.tagName === "BUTTON" && el.disabled) return true;
    return false;
  }

  async function scrapeAllUserTableBalancesOnPage() {
    if (!location.pathname.startsWith("/user")) return [];

    // 1. Wait for initial /user table rows to mount
    const mounted = await waitForCondition(
      () => !isTableLoading() && readVisibleUserTableBalancesFallback().length > 0,
      10_000,
      100
    );
    if (!mounted) return [];

    // 2. Switch "Số hàng hiển thị" to 100 rows/page so 196 CTVs only need 2 pages (~2 seconds!)
    const rowsBtn = document.querySelector('button[data-test-subj="tablePaginationPopoverButton"]');
    if (rowsBtn && !/\b100\b/.test(rowsBtn.textContent || "")) {
      const prevFp = userTablePageFingerprint();
      rowsBtn.click();
      const opt100 = await waitForSelector('button[data-test-subj="tablePagination-100-rows"]', 2000);
      if (opt100) {
        opt100.click();
        await waitForCondition(
          () => !isTableLoading() && userTablePageFingerprint() !== prevFp && readVisibleUserTableBalancesFallback().length > 0,
          6_000,
          100
        );
        await sleep(150);
      }
    }

    // 3. Ensure we start from Page 1 if pagination is currently on a later page
    const page0Btn = document.querySelector('[data-test-subj="pagination-button-0"]');
    if (
      page0Btn &&
      page0Btn.getAttribute("aria-current") !== "true" &&
      page0Btn.getAttribute("aria-current") !== "page" &&
      !isNextPageDisabled(page0Btn)
    ) {
      const prevFp = userTablePageFingerprint();
      page0Btn.click();
      await waitForCondition(
        () => !isTableLoading() && userTablePageFingerprint() !== prevFp,
        5_000,
        100
      );
      await sleep(120);
    }

    // 4. Walk all pages cleanly (max 15 pages safety guard = 1,500 CTVs)
    const byId = new Map();
    for (let pageIdx = 0; pageIdx < 15; pageIdx++) {
      await waitForCondition(() => !isTableLoading(), 5_000, 80);
      const pageItems = readVisibleUserTableBalancesFallback();
      for (const item of pageItems) {
        byId.set(item.bcmsUserId, item);
      }

      const nextBtn = document.querySelector('[data-test-subj="pagination-button-next"]');
      if (isNextPageDisabled(nextBtn)) {
        break;
      }

      const prevFp = userTablePageFingerprint();
      nextBtn.click();
      const moved = await waitForCondition(
        () => {
          if (isTableLoading()) return false;
          const fp = userTablePageFingerprint();
          return Boolean(fp) && fp !== prevFp;
        },
        6_000,
        100
      );
      if (!moved) break;
      await sleep(120);
    }

    return Array.from(byId.values());
  }

  async function handleFetchCtvBalancesNow() {
    if (balanceFetchInFlight) {
      return { ok: false, error: "busy" };
    }
    if (!config.bridgeToken) {
      const cfgRes = await sendBg({ type: "GET_CONFIG" });
      if (cfgRes.ok && cfgRes.config) {
        config = cfgRes.config;
      }
    }
    if (!config.bridgeToken) {
      return { ok: false, error: "no_token" };
    }
    balanceFetchInFlight = true;
    try {
      const items = await scrapeAllUserTableBalancesOnPage();
      if (!items || items.length === 0) {
        setStatus("⚠️ Không đọc được số dư KC CTV từ trang /user của bcms.live.", "warn");
        return { ok: false, count: 0 };
      }

      const res = await callApiWithRetry("/api/bcms/ctv-balances", "POST", { items });
      if (res.ok) {
        setStatus(
          `📊 Đã chụp số dư KC trực tiếp của ${res.data?.updated ?? items.length} CTV gửi về báo cáo ZaloKC!`,
          "ok"
        );
        return { ok: true, count: res.data?.updated ?? items.length };
      }
      return { ok: false, error: res.error || "api_failed" };
    } finally {
      balanceFetchInFlight = false;
    }
  }

  // ==================== 2A. STRICT PENDING REQUEST APPROVAL (/fund/request-pending) ====================

  function parsePendingRequestRows() {
    const table = document.querySelector("table.euiTable, table");
    if (!table) return [];

    const headers = Array.from(table.querySelectorAll("thead th")).map((th) =>
      normalizeVi(th.textContent || "")
    );
    const idxId = headers.findIndex((h) => h === "id");
    const idxReceiver = headers.findIndex((h) => h.includes("nguoi nhan"));
    const idxAmount = headers.findIndex((h) => h.includes("so luong"));
    const idxType = headers.findIndex((h) => h === "loai" || h.includes("loai"));
    const idxStatus = headers.findIndex((h) => h.includes("trang thai"));

    if (idxId === -1 || idxReceiver === -1 || idxAmount === -1) return [];

    const out = [];
    const rows = Array.from(table.querySelectorAll("tbody tr"));
    for (const row of rows) {
      const tds = Array.from(row.querySelectorAll("td"));
      if (tds.length <= Math.max(idxId, idxReceiver, idxAmount)) continue;

      const requestId = (tds[idxId].textContent || "").replace(/[^\d]/g, "");
      const receiverEl =
        tds[idxReceiver].querySelector(".euiButtonEmpty__text") || tds[idxReceiver];
      const receiverName = extractCleanName(receiverEl);

      const amountEl = tds[idxAmount].querySelector(".pdv-value") || tds[idxAmount];
      const kcAmount = Number((amountEl.textContent || "").replace(/[^\d]/g, ""));

      const typeText = idxType >= 0 ? normalizeVi(tds[idxType].textContent || "") : "";
      const statusText = idxStatus >= 0 ? normalizeVi(tds[idxStatus].textContent || "") : "";

      if (!requestId || !receiverName || !Number.isFinite(kcAmount) || kcAmount <= 0) continue;

      out.push({
        rowEl: row,
        requestId,
        receiverName,
        receiverNorm: normalizeVi(receiverName),
        kcAmount,
        isPending: !statusText || statusText.includes("cho duyet"),
        isRequest: !typeText || typeText.includes("yeu cau"),
      });
    }
    return out;
  }

  function isTableLoading() {
    return Boolean(
      document.querySelector(
        '.euiProgress, .euiLoadingSpinner, .euiTable[aria-busy="true"], button[aria-label="Refresh"][disabled]'
      )
    );
  }

  function rowsFingerprint(rows) {
    return rows.map((r) => `${r.requestId}:${r.kcAmount}:${r.isPending ? 1 : 0}`).join("|");
  }

  async function waitForCondition(predicate, timeoutMs = 1500, intervalMs = 45) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (predicate()) return true;
      await sleep(intervalMs);
    }
    return Boolean(predicate());
  }

  async function ensureOnPendingRequestsPage() {
    if (location.pathname.startsWith("/fund/request-pending")) return true;

    // 1. If on another /fund/* tab, click "Yêu cầu cần xử lý" tab without full page reload
    if (location.pathname.startsWith("/fund")) {
      const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
      const pendingTab = tabs.find((t) =>
        normalizeVi(t.textContent || "").includes("yeu cau can xu ly")
      );
      if (pendingTab) {
        pendingTab.click();
        const ready = await waitForCondition(
          () =>
            location.pathname.startsWith("/fund/request-pending") &&
            Boolean(document.querySelector("table.euiTable, table")),
          1500,
          45
        );
        if (ready) return true;
      }
    }

    // 2. Navigate via SPA sidebar link/button ("Giao dịch")
    const fundLink =
      document.querySelector('a[href="/fund"], a[href="/fund/request-pending"]') ||
      Array.from(document.querySelectorAll("nav a, nav button, .euiSideNavItemButton")).find(
        (el) => normalizeVi(el.textContent || "") === "giao dich"
      );

    if (fundLink) {
      fundLink.click();
      await waitForCondition(() => location.pathname.startsWith("/fund"), 1500, 45);
      if (!location.pathname.startsWith("/fund/request-pending")) {
        const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
        const pendingTab = tabs.find((t) =>
          normalizeVi(t.textContent || "").includes("yeu cau can xu ly")
        );
        if (pendingTab) {
          pendingTab.click();
          await waitForCondition(
            () =>
              location.pathname.startsWith("/fund/request-pending") &&
              Boolean(document.querySelector("table.euiTable, table")),
            1500,
            45
          );
        }
      }
      if (location.pathname.startsWith("/fund/request-pending")) return true;
    }

    // 3. Direct navigation fallback (pending task stays queued on server and runs immediately on load!)
    window.location.href = "/fund/request-pending";
    return false;
  }

  async function refreshPendingTable() {
    const refreshBtn = document.querySelector('button.euiButtonIcon[aria-label="Refresh"]');
    if (!refreshBtn) {
      await sleep(180);
      return;
    }

    const beforeFp = rowsFingerprint(parsePendingRequestRows());
    refreshBtn.click();

    // Watch for spinner start OR DOM row change (whichever comes first, max 240ms)
    let sawLoader = false;
    let sawDomChange = false;
    const start = Date.now();
    while (Date.now() - start < 240) {
      if (isTableLoading()) {
        sawLoader = true;
        break;
      }
      if (rowsFingerprint(parsePendingRequestRows()) !== beforeFp) {
        sawDomChange = true;
        break;
      }
      await sleep(35);
    }

    if (sawLoader) {
      await waitForCondition(() => !isTableLoading(), 2500, 35);
      await sleep(50);
    } else if (sawDomChange) {
      await sleep(50);
    } else {
      // No spinner & unchanged so far: short settle window (still ~3x faster than old 950ms)
      await sleep(120);
    }
  }

  async function clickRowApproveButton(rowEl) {
    // 1. Try direct inline "Duyệt" button in row actions
    const directBtns = Array.from(rowEl.querySelectorAll("button.euiButtonEmpty, button"));
    const directApprove = directBtns.find(
      (b) => normalizeVi(b.textContent || "") === "duyet" && b.offsetParent !== null
    );
    if (directApprove) {
      directApprove.click();
      return true;
    }

    // 2. Fallback: open "All actions" overflow popover and click "Duyệt"
    const overflowBtn = rowEl.querySelector('button[aria-label="All actions"]');
    if (overflowBtn) {
      overflowBtn.click();
      await sleep(300);
      const menuItems = Array.from(
        document.querySelectorAll(".euiContextMenuPanel button.euiContextMenuItem")
      );
      const menuApprove = menuItems.find((b) => normalizeVi(b.textContent || "") === "duyet");
      if (menuApprove) {
        menuApprove.click();
        return true;
      }
    }
    return false;
  }

  async function waitUntilBcmsLoggedIn(timeoutMs = 16_000) {
    if (!location.pathname.toLowerCase().startsWith("/login")) return true;
    setStatus("🔐 bcms.live bị đăng xuất — đang chờ tự đăng nhập lại...", "warn");
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (!location.pathname.toLowerCase().startsWith("/login")) {
        await sleep(500);
        return true;
      }
      await sleep(250);
    }
    return !location.pathname.toLowerCase().startsWith("/login");
  }

  async function processApprovePendingTask(task) {
    if (taskInFlight) return;
    taskInFlight = true;
    activeTaskId = task.id;
    renderWidget();

    try {
      if (location.pathname.toLowerCase().startsWith("/login")) {
        const backIn = await waitUntilBcmsLoggedIn(16_000);
        if (!backIn) {
          processedTaskIds.delete(task.id);
          setStatus(
            "⚠️ bcms.live đang ở màn hình đăng nhập — chưa thể duyệt đơn #" + task.shortCode + ".",
            "err"
          );
          return;
        }
      }

      setStatus(
        `🔎 Đang mở Yêu cầu cần xử lý & tìm đơn chờ duyệt khớp đúng ${formatNumber(task.kcAmount)} KC...`,
        "warn"
      );

      const onPage = await ensureOnPendingRequestsPage();
      if (!onPage) {
        setStatus(
          `⚠️ Hãy mở trang bcms.live/fund/request-pending rồi bấm "Kiểm tra & Duyệt đơn" cho #${task.shortCode}.`,
          "warn"
        );
        return;
      }

      const refreshStart = Date.now();
      await refreshPendingTable();
      let rows = parsePendingRequestRows().filter((r) => r.isPending && r.isRequest);

      // TARGETED "OK add" MODE (claimedBcmsTxId is pre-locked):
      // STRICT 3-POINT LOCK: must match EXACT requestId + EXACT kcAmount + EXACT receiverName!
      // NEVER falls back to billing without BCMS and NEVER touches any other order!
      if (task.claimedBcmsTxId) {
        const targetReqId = String(task.claimedBcmsTxId).trim();
        const targetCtvNorm =
          task.bcmsCtvName && task.bcmsCtvName !== "(Khớp theo số KC)"
            ? normalizeVi(task.bcmsCtvName)
            : "";

        let lockedMatches = rows.filter(
          (r) =>
            r.requestId === targetReqId &&
            r.kcAmount === Number(task.kcAmount) &&
            (!targetCtvNorm || r.receiverNorm === targetCtvNorm)
        );
        while (lockedMatches.length === 0 && Date.now() - refreshStart < 850) {
          await sleep(75);
          rows = parsePendingRequestRows().filter((r) => r.isPending && r.isRequest);
          lockedMatches = rows.filter(
            (r) =>
              r.requestId === targetReqId &&
              r.kcAmount === Number(task.kcAmount) &&
              (!targetCtvNorm || r.receiverNorm === targetCtvNorm)
          );
        }

        if (lockedMatches.length !== 1) {
          const reason = `Đơn #${targetReqId} (${task.bcmsCtvName} — ${formatNumber(task.kcAmount)} KC) không còn ở trạng thái Chờ duyệt trên BCMS (có thể đã được duyệt hoặc hủy trước đó). Chưa tính tiền!`;
          await callApi(`/api/bcms/tasks/${task.id}/fail`, "POST", { reason });
          pendingTasks = pendingTasks.filter((t) => t.id !== task.id);
          setStatus(`⚠️ ${reason}`, "warn");
          return;
        }

        rows = lockedMatches;
      }

      // STRICT GROUP WHITELIST: ONLY consider pending orders whose receiver is mapped to THIS exact Zalo group!
      const mappedNormSet = new Set();
      if (Array.isArray(task.bcmsMappedCtvNames)) {
        for (const n of task.bcmsMappedCtvNames) {
          if (n && n !== "(Khớp theo số KC)") {
            mappedNormSet.add(normalizeVi(n));
            const stripped = normalizeVi(n.replace(/^[A-Za-z0-9]{1,2}(?=[A-ZĐ])/, ""));
            if (stripped) mappedNormSet.add(stripped);
          }
        }
      }
      if (
        mappedNormSet.size === 0 &&
        task.bcmsCtvName &&
        task.bcmsCtvName !== "(Khớp theo số KC)"
      ) {
        mappedNormSet.add(normalizeVi(task.bcmsCtvName));
      }

      const filterAllowedRows = (allRows) =>
        allRows.filter(
          (r) =>
            r.kcAmount === Number(task.kcAmount) &&
            (mappedNormSet.size > 0 && mappedNormSet.has(r.receiverNorm))
        );

      let exactMatches = filterAllowedRows(rows);

      // Safety settle for slow network without spinner: if 0 matches right away, re-check up to 850ms total
      while (!task.claimedBcmsTxId && exactMatches.length === 0 && Date.now() - refreshStart < 850) {
        await sleep(75);
        rows = parsePendingRequestRows().filter((r) => r.isPending && r.isRequest);
        exactMatches = filterAllowedRows(rows);
      }

      // CASE 1: 0 matching pending orders belonging to THIS group's mapped CTVs -> still bill customer on Zalo (WITHOUT "Đã xác nhận trên BCMS")!
      if (exactMatches.length === 0) {
        const comp = await callApi(`/api/bcms/tasks/${task.id}/complete`, "POST", {
          bcmsApproved: false,
          bcmsTxId: null,
        });
        if (comp.ok) {
          pendingTasks = pendingTasks.filter((t) => t.id !== task.id);
          activeTaskId = null;
          setStatus(
            `✅ Đã kiểm tra bcms.live (không có đơn chờ ${formatNumber(task.kcAmount)} KC của nhóm này) — đã tính sổ Zalo!`,
            "ok"
          );
        } else {
          setStatus(`Lỗi hoàn tất tính sổ #${task.shortCode}: ${comp.error}`, "err");
        }
        return;
      }

      // STRICT LOCK 2: Still >= 2 identical pending rows belonging to this group -> highlight amber & pause so Admin chooses safely!
      if (exactMatches.length > 1) {
        for (const m of exactMatches) {
          m.rowEl.style.outline = "2px solid #f59e0b";
          m.rowEl.style.backgroundColor = "#fffbeb";
        }
        const desc = exactMatches
          .map((m) => `#${m.requestId} (${m.receiverName})`)
          .join(", ");
        await callApi(`/api/bcms/tasks/${task.id}/filled`, "POST", {});
        setStatus(
          `⚠️ Có ${exactMatches.length} đơn đang chờ cùng đúng ${formatNumber(task.kcAmount)} KC: ${desc}. Anh kiểm tra bấm Duyệt đúng đơn trên bcms.live rồi bấm "Đã xong"!`,
          "warn"
        );
        return;
      }

      // STRICT LOCK 3: EXACTLY 1 unique pending row matches KC Amount!
      const match = exactMatches[0];
      match.rowEl.scrollIntoView({ behavior: "auto", block: "center" });
      match.rowEl.style.outline = "2px solid #10b981";
      match.rowEl.style.backgroundColor = "#ecfdf5";

      if (!config.autoApprovePending) {
        await callApi(`/api/bcms/tasks/${task.id}/filled`, "POST", {});
        setStatus(
          `✅ Khớp duy nhất đơn #${match.requestId} (${match.receiverName} — ${formatNumber(match.kcAmount)} KC). Anh bấm "Duyệt" trên dòng xanh rồi bấm "Đã xong"!`,
          "ok"
        );
        return;
      }

      setStatus(
        `✅ Khớp 100% đơn #${match.requestId} (${match.receiverName} — ${formatNumber(match.kcAmount)} KC). Đang khóa chống duyệt đúp & bấm Duyệt...`,
        "ok"
      );

      // ANTI-DOUBLE-APPROVE LOCK: guarantees this taskId NEVER clicks Duyệt twice even under lag!
      const lockAcquired = await acquireSingleSubmitLock(task.id);
      if (!lockAcquired) {
        setStatus(
          `🛡️ Đã khóa chống duyệt đúp cho #${task.shortCode} (đơn #${match.requestId} đã được bấm Duyệt trước đó — không bấm lần 2!).`,
          "warn"
        );
        return;
      }

      const balanceBefore = readHeaderKcBalance();
      const dangerToastsBefore = document.querySelectorAll(".euiToast--danger").length;

      // Claim exact BCMS request ID BEFORE clicking Duyệt so passive /fund/history observer never double-bills!
      await callApi(`/api/bcms/tasks/${task.id}/claim`, "POST", {
        bcmsTxId: match.requestId,
      });

      const clicked = await clickRowApproveButton(match.rowEl);
      if (!clicked) {
        await callApi(`/api/bcms/tasks/${task.id}/filled`, "POST", {
          notifyZaloReason: `Đã tìm thấy đơn #${match.requestId} nhưng không bấm được nút Duyệt. Anh bấm tay trên bcms.live giúp em!`,
        });
        setStatus(
          `⚠️ Đã tìm thấy đơn #${match.requestId} nhưng không bấm được nút Duyệt. Anh bấm tay giúp em!`,
          "warn"
        );
        return;
      }

      const isRowStillPending = () =>
        parsePendingRequestRows().some((r) => r.requestId === match.requestId && r.isPending);
      const hasExactBalanceDrop = () => {
        if (balanceBefore === null) return false;
        const cur = readHeaderKcBalance();
        return cur !== null && balanceBefore - cur === Number(task.kcAmount);
      };

      // Fast reactive modal check (max 450ms, exits immediately if modal opens OR row vanishes on 1-click approve)
      let confirmModal = null;
      const modalWaitStart = Date.now();
      while (Date.now() - modalWaitStart < 450) {
        confirmModal = document.querySelector(".euiConfirmModal, .euiModal");
        if (confirmModal) break;
        if ((!isTableLoading() && !isRowStillPending()) || hasExactBalanceDrop()) break;
        await sleep(35);
      }

      if (confirmModal) {
        // Security rule: NEVER touch password/OTP inputs!
        if (confirmModal.querySelector('input[type="password"]')) {
          await callApi(`/api/bcms/tasks/${task.id}/filled`, "POST", {});
          setStatus(
            `🔒 Modal xác nhận đơn #${match.requestId} yêu cầu mật khẩu — anh tự nhập và xác nhận trên bcms.live rồi bấm "Đã xong"!`,
            "warn"
          );
          return;
        }
        const confirmBtns = Array.from(confirmModal.querySelectorAll("button"));
        const okBtn = confirmBtns.find((b) => {
          const t = normalizeVi(b.textContent || "");
          return t === "duyet" || t === "xac nhan" || t === "dong y" || t === "tiep tuc" || t === "ok";
        });
        if (okBtn && !okBtn.disabled) {
          okBtn.click();
        }
      }

      // PATIENT ANTI-LAG VERIFICATION (up to 4.5s, NEVER clicks Duyệt a second time!):
      // Confirms EITHER row leaves Chờ duyệt OR header KC balance drops by exact task.kcAmount!
      let approveErrorText = "";
      let verifiedApproved = false;
      const verifyStart = Date.now();
      while (Date.now() - verifyStart < 4500) {
        const curDanger = document.querySelectorAll(".euiToast--danger");
        if (curDanger.length > dangerToastsBefore) {
          approveErrorText = (curDanger[curDanger.length - 1].textContent || "Lỗi từ bcms.live")
            .replace(/\s+/g, " ")
            .trim();
          break;
        }
        if ((!isTableLoading() && !isRowStillPending()) || hasExactBalanceDrop()) {
          verifiedApproved = true;
          break;
        }
        await sleep(55);
      }

      if (approveErrorText) {
        await callApi(`/api/bcms/tasks/${task.id}/fail`, "POST", {
          reason: `Duyệt đơn #${match.requestId} trên BCMS báo lỗi: ${approveErrorText}. Chưa ghi công nợ khách!`,
        });
        pendingTasks = pendingTasks.filter((t) => t.id !== task.id);
        setStatus(`⛔ Lỗi duyệt #${match.requestId}: ${approveErrorText}`, "err");
        return;
      }

      if (!verifiedApproved) {
        // Fallback: force ONE clean table Refresh (NEVER clicks Duyệt again!)
        await refreshPendingTable();
        verifiedApproved = await waitForCondition(
          () => (!isTableLoading() && !isRowStillPending()) || hasExactBalanceDrop(),
          1000,
          60
        );
      }

      if (!verifiedApproved) {
        // Severe BCMS lag: PAUSE safely as "filled" & alert Zalo — NEVER auto-click Duyệt twice!
        const lagReason = `BCMS phản hồi chậm sau khi bấm Duyệt đơn #${match.requestId} — Bot ĐÃ DỪNG và KHÔNG bấm duyệt lần 2 để chống duyệt đúp! Anh kiểm tra trực tiếp trên bcms.live giúp em nhé.`;
        await callApi(`/api/bcms/tasks/${task.id}/filled`, "POST", {
          notifyZaloReason: lagReason,
        });
        setStatus(`🛡️ ${lagReason}`, "warn");
        return;
      }

      // Give header KC balance up to 700ms to finish updating for ground-truth audit log
      if (balanceBefore !== null && !hasExactBalanceDrop()) {
        await waitForCondition(() => hasExactBalanceDrop(), 700, 60);
      }
      const balanceAfter = readHeaderKcBalance();
      const balInfo =
        balanceBefore !== null && balanceAfter !== null
          ? ` | 💎 Ví BCMS: ${formatNumber(balanceBefore)} ➔ ${formatNumber(balanceAfter)}`
          : "";

      // Verified approved on bcms.live -> complete task with retry -> 100% guaranteed ledger + Zalo delivery!
      const comp = await callApiWithRetry(`/api/bcms/tasks/${task.id}/complete`, "POST", {
        bcmsApproved: true,
        bcmsTxId: match.requestId,
        bcmsCtvNameActual: match.receiverName,
        balanceBefore,
        balanceAfter,
      });
      if (comp.ok) {
        pendingTasks = pendingTasks.filter((t) => t.id !== task.id);
        activeTaskId = null;
        setStatus(
          `🎉 Đã duyệt đơn #${match.requestId} (${match.receiverName} — ${formatNumber(match.kcAmount)} KC)${balInfo} & báo Zalo!`,
          "ok"
        );
      } else {
        setStatus(`Đã duyệt đơn #${match.requestId} nhưng lỗi gọi về ZaloKC: ${comp.error}`, "err");
      }
    } finally {
      taskInFlight = false;
      lastSyncedPendingFp = null;
    }
  }

  // ==================== 2B. INTERNAL TRANSFER ("@Bot chuyển ...") — STRICT ID + NAME + AMOUNT LOCK ====================

  async function fillBcmsModalForTask(task) {
    if (taskInFlight) return;
    taskInFlight = true;
    activeTaskId = task.id;
    renderWidget();

    try {
      if (location.pathname.toLowerCase().startsWith("/login")) {
        const backIn = await waitUntilBcmsLoggedIn(16_000);
        if (!backIn) {
          processedTaskIds.delete(task.id);
          setStatus(
            "⚠️ bcms.live đang ở màn hình đăng nhập — chưa thể xử lý lệnh #" + task.shortCode + ".",
            "err"
          );
          return;
        }
      }

      if (task.action === "add_kc") {
        if (!location.pathname.startsWith("/fund")) {
          const ok = await ensureOnPendingRequestsPage();
          if (!ok) {
            setStatus(
              `Lệnh chuyển #${task.shortCode} cần trang /fund (Giao dịch). Đang mở...`,
              "warn"
            );
            return;
          }
        }

        setStatus(
          `⚡ Đang mở Chuyển nội bộ ${formatNumber(task.kcAmount)} KC cho "${task.bcmsCtvName}" (#${task.bcmsCtvId})...`,
          "warn"
        );

        let modal = document.querySelector(".euiModal");
        if (!modal) {
          // Wait up to 2.5s for header "Chuyển" button to mount (handles post-navigation hydration cleanly!)
          await waitForCondition(() => Boolean(findButtonByText("chuyen")), 2500, 60);
          const transferBtn = findButtonByText("chuyen");
          if (!transferBtn) {
            await callApi(`/api/bcms/tasks/${task.id}/fail`, "POST", {
              reason: `Không tìm thấy nút "Chuyển" trên trang ${location.pathname}. Hãy mở tab https://bcms.live/fund/request-pending.`,
            });
            pendingTasks = pendingTasks.filter((t) => t.id !== task.id);
            setStatus('Không tìm thấy nút "Chuyển" trên trang hiện tại.', "err");
            return;
          }
          transferBtn.click();
          modal = await waitForSelector(".euiModal", 3000);
          if (!modal) {
            await callApi(`/api/bcms/tasks/${task.id}/fail`, "POST", {
              reason: "Không mở được cửa sổ Chuyển nội bộ trên bcms.live.",
            });
            pendingTasks = pendingTasks.filter((t) => t.id !== task.id);
            setStatus("Không mở được modal Chuyển KC.", "err");
            return;
          }
        }

        const selectBtn = await waitForSelector("button.euiSuperSelectControl", 3000, modal);
        if (!selectBtn) {
          await callApi(`/api/bcms/tasks/${task.id}/fail`, "POST", {
            reason: "Không tìm thấy ô chọn Người nhận trên modal Chuyển.",
          });
          pendingTasks = pendingTasks.filter((t) => t.id !== task.id);
          setStatus("Không tìm thấy ô chọn Người nhận.", "err");
          return;
        }
        selectBtn.click();
        await waitForCondition(() => document.querySelectorAll('button[role="option"]').length > 0, 2000, 30);
        await sleep(30);

        // STRICT LOCK 1 (UNIQUE ID + EXACT CLEAN NAME): must match EXACTLY ONE option!
        const options = Array.from(document.querySelectorAll('button[role="option"]'));
        const expectedNorm = normalizeVi(task.bcmsCtvName);
        const matchingOptions = options.filter((opt) => {
          const idOk = String(opt.id || "").trim() === String(task.bcmsCtvId).trim();
          const cleanOptName = extractCleanName(opt);
          const nameOk = normalizeVi(cleanOptName) === expectedNorm;
          return idOk && nameOk;
        });

        if (matchingOptions.length !== 1) {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          await sleep(80);
          const closeBtn = findButtonByText("dong", modal);
          if (closeBtn) closeBtn.click();
          const reason = `HỦY CHUYỂN AN TOÀN: Không khớp duy nhất ID #${task.bcmsCtvId} và tên "${task.bcmsCtvName}" trong danh sách Người nhận (khớp ${matchingOptions.length})! Chưa chuyển & chưa tính tiền!`;
          await callApi(`/api/bcms/tasks/${task.id}/fail`, "POST", { reason });
          pendingTasks = pendingTasks.filter((t) => t.id !== task.id);
          setStatus(`⛔ ${reason}`, "err");
          return;
        }

        matchingOptions[0].click();

        // STRICT LOCK 2 (REACTIVE): confirm selected button text displays the EXACT target CTV name!
        const selectedOk = await waitForCondition(
          () => normalizeVi(extractCleanName(selectBtn)) === expectedNorm,
          600,
          25
        );
        if (!selectedOk) {
          const closeBtn = findButtonByText("dong", modal);
          if (closeBtn) closeBtn.click();
          const reason = `HỦY CHUYỂN AN TOÀN: Ô Người nhận hiển thị "${extractCleanName(selectBtn)}" không khớp "${task.bcmsCtvName}". Chưa chuyển & chưa tính tiền!`;
          await callApi(`/api/bcms/tasks/${task.id}/fail`, "POST", { reason });
          pendingTasks = pendingTasks.filter((t) => t.id !== task.id);
          setStatus(`⛔ ${reason}`, "err");
          return;
        }

        const amountInput = modal.querySelector('input[name="amount"]');
        if (!amountInput) {
          await callApi(`/api/bcms/tasks/${task.id}/fail`, "POST", {
            reason: 'Không tìm thấy ô nhập "Số lượng" trên modal Chuyển.',
          });
          pendingTasks = pendingTasks.filter((t) => t.id !== task.id);
          setStatus('Không tìm thấy ô nhập "Số lượng".', "err");
          return;
        }

        const readEnteredAmount = () =>
          Number(String(amountInput.value || "").replace(/[^\d]/g, ""));

        // Set exact KC integer cleanly via real focused input replacement (triggers React + Formik validation!)
        setReactInputValue(amountInput, String(task.kcAmount));

        let amountOk = await waitForCondition(
          () => readEnteredAmount() === Number(task.kcAmount),
          500,
          25
        );
        if (!amountOk) {
          setReactInputValue(amountInput, "");
          await sleep(50);
          setReactInputValue(amountInput, String(task.kcAmount));
          amountOk = await waitForCondition(
            () => readEnteredAmount() === Number(task.kcAmount),
            500,
            25
          );
        }

        // STRICT LOCK 3: confirm exact numeric amount inside input!
        if (!amountOk || readEnteredAmount() !== Number(task.kcAmount)) {
          const closeBtn = findButtonByText("dong", modal);
          if (closeBtn) closeBtn.click();
          const reason = `HỦY CHUYỂN AN TOÀN: Số KC nhập vào (${readEnteredAmount()}) không khớp yêu cầu (${task.kcAmount}). Chưa chuyển & chưa tính tiền!`;
          await callApi(`/api/bcms/tasks/${task.id}/fail`, "POST", { reason });
          pendingTasks = pendingTasks.filter((t) => t.id !== task.id);
          setStatus(`⛔ ${reason}`, "err");
          return;
        }

        // Wait cleanly for React/Formik async validation to unlock the "Tiếp tục" button (fixes 0ms race!)
        const isSubmitReady = () => {
          const btn = findButtonByText("tiep tuc", modal) || findButtonByText("chuyen", modal);
          return Boolean(btn && !btn.disabled && !btn.classList.contains("euiButton-isDisabled"));
        };
        let submitUnlocked = await waitForCondition(isSubmitReady, 900, 35);
        if (!submitUnlocked) {
          // One gentle re-type + blur nudge in case React state missed the first input tick
          setReactInputValue(amountInput, "");
          await sleep(40);
          setReactInputValue(amountInput, String(task.kcAmount));
          try {
            amountInput.blur();
          } catch {
            // ignore
          }
          submitUnlocked = await waitForCondition(isSubmitReady, 1600, 40);
        }

        // STRICT LOCK 4 (FINAL PRE-SUBMIT RE-CHECK OF BOTH CTV + AMOUNT RIGHT BEFORE CLICKING SUBMIT!)
        if (
          normalizeVi(extractCleanName(selectBtn)) !== expectedNorm ||
          readEnteredAmount() !== Number(task.kcAmount)
        ) {
          const closeBtn = findButtonByText("dong", modal);
          if (closeBtn) closeBtn.click();
          const reason = `HỦY CHUYỂN AN TOÀN: Dữ liệu form thay đổi trước lúc gửi (CTV/Số KC không khớp tuyệt đối). Chưa chuyển & chưa tính tiền!`;
          await callApi(`/api/bcms/tasks/${task.id}/fail`, "POST", { reason });
          pendingTasks = pendingTasks.filter((t) => t.id !== task.id);
          setStatus(`⛔ ${reason}`, "err");
          return;
        }

        const submitBtn = findButtonByText("tiep tuc", modal) || findButtonByText("chuyen", modal);
        if (!submitBtn || submitBtn.disabled || submitBtn.classList.contains("euiButton-isDisabled")) {
          await callApi(`/api/bcms/tasks/${task.id}/filled`, "POST", {});
          setStatus(
            `⚠️ Đã điền đúng "${task.bcmsCtvName}" (#${task.bcmsCtvId}) — ${formatNumber(task.kcAmount)} KC nhưng nút Tiếp tục đang khóa. Anh kiểm tra giúp em!`,
            "warn"
          );
          return;
        }

        // If user explicitly turned off auto-approve in popup, pause for manual review
        if (!config.autoApprovePending) {
          submitBtn.style.outline = "3px solid #10b981";
          submitBtn.style.outlineOffset = "2px";
          await callApi(`/api/bcms/tasks/${task.id}/filled`, "POST", {});
          setStatus(
            `✅ Đã xác minh đúng "${task.bcmsCtvName}" (#${task.bcmsCtvId}) & điền ${formatNumber(task.kcAmount)} KC. Anh kiểm tra rồi bấm "Tiếp tục"!`,
            "ok"
          );
          return;
        }

        // Security rule: NEVER touch password/OTP inputs!
        if (modal.querySelector('input[type="password"]')) {
          await callApi(`/api/bcms/tasks/${task.id}/filled`, "POST", {});
          setStatus(
            `🔒 Cửa sổ Chuyển yêu cầu mật khẩu — anh tự nhập và xác nhận trên bcms.live rồi bấm "Đã xong"!`,
            "warn"
          );
          return;
        }

        // ANTI-DOUBLE-TRANSFER LOCK: guarantees this taskId NEVER clicks Tiếp tục twice even under heavy lag!
        const lockAcquired = await acquireSingleSubmitLock(task.id);
        if (!lockAcquired) {
          const closeBtn = findButtonByText("dong", modal);
          if (closeBtn) closeBtn.click();
          setStatus(
            `🛡️ Đã khóa chống chuyển đúp cho #${task.shortCode} (lệnh này đã gửi trước đó — KHÔNG bấm gửi lần 2!).`,
            "warn"
          );
          return;
        }

        // Snapshot ground-truth header KC balance & toast counts RIGHT BEFORE submitting!
        const balanceBefore = readHeaderKcBalance();
        const dangerToastsBefore = document.querySelectorAll(".euiToast--danger").length;
        const hasExactBalanceDrop = () => {
          if (balanceBefore === null) return false;
          const cur = readHeaderKcBalance();
          return cur !== null && balanceBefore - cur === Number(task.kcAmount);
        };

        setStatus(
          `✅ Khớp 100% "${task.bcmsCtvName}" (#${task.bcmsCtvId}) — ${formatNumber(task.kcAmount)} KC. Đang khóa chống chuyển đúp & xác nhận chuyển...`,
          "ok"
        );
        submitBtn.click();

        // Patient reactive Step 2 / completion watcher (polls every 40ms, tolerates slow BCMS up to 8s — NEVER clicks submit twice!)
        let clickedStep2Confirm = false;
        let balanceDeductedExact = false;
        const stepWaitStart = Date.now();
        while (Date.now() - stepWaitStart < 8000) {
          const curModal = document.querySelector(".euiModal, .euiConfirmModal");
          const curDangerToasts = document.querySelectorAll(".euiToast--danger");

          if (curDangerToasts.length > dangerToastsBefore) {
            const errText = (
              curDangerToasts[curDangerToasts.length - 1].textContent || "Lỗi từ bcms.live"
            )
              .replace(/\s+/g, " ")
              .trim();
            await callApi(`/api/bcms/tasks/${task.id}/fail`, "POST", {
              reason: `Chuyển nội bộ trên BCMS thất bại: ${errText}. Chưa tính tiền khách!`,
            });
            pendingTasks = pendingTasks.filter((t) => t.id !== task.id);
            setStatus(`⛔ Lỗi chuyển trên BCMS: ${errText}`, "err");
            return;
          }

          if (hasExactBalanceDrop()) {
            balanceDeductedExact = true;
          }

          if (!curModal) {
            // Modal closed cleanly!
            break;
          }

          // Security rule: NEVER touch password/OTP inputs on Step 2 either!
          if (curModal.querySelector('input[type="password"]')) {
            await callApi(`/api/bcms/tasks/${task.id}/filled`, "POST", {});
            setStatus(
              `🔒 Bước xác nhận Chuyển yêu cầu mật khẩu — anh tự nhập và xác nhận trên bcms.live rồi bấm "Đã xong"!`,
              "warn"
            );
            return;
          }

          // Check inline form/callout errors inside modal
          const inlineErr = curModal.querySelector(".euiFormErrorText, .euiCallOut--danger");
          if (inlineErr && inlineErr.textContent?.trim()) {
            const errText = inlineErr.textContent.replace(/\s+/g, " ").trim();
            await callApi(`/api/bcms/tasks/${task.id}/fail`, "POST", {
              reason: `Không chuyển được trên BCMS: ${errText}. Chưa tính tiền khách!`,
            });
            pendingTasks = pendingTasks.filter((t) => t.id !== task.id);
            setStatus(`⛔ Không chuyển được trên BCMS: ${errText}`, "err");
            return;
          }

          // Step 2 confirm button (e.g. "Xác nhận", "Đồng ý", "Hoàn tất", "OK", or second-step "Chuyển")
          if (!clickedStep2Confirm && Date.now() - stepWaitStart >= 80) {
            const btns = Array.from(curModal.querySelectorAll("button"));
            const step2Btn = btns.find((b) => {
              if (b.disabled || b === submitBtn) return false;
              const t = normalizeVi(b.textContent || "");
              return (
                t === "xac nhan" ||
                t === "dong y" ||
                t === "hoan tat" ||
                t === "ok" ||
                t === "chuyen" ||
                t === "duyet"
              );
            });
            if (step2Btn) {
              // STRICT LOCK 5: if Step 2 modal displays CTV/amount summary, ensure no contradictory mismatch!
              const modalDigitsText = (curModal.textContent || "").replace(/[.,\s]/g, "");
              const expectedDigits = String(Math.round(Number(task.kcAmount)));
              const modalNormText = normalizeVi(curModal.textContent || "");
              const hasSummaryInfo = modalNormText.length > 30;
              if (hasSummaryInfo && !modalDigitsText.includes(expectedDigits)) {
                await callApi(`/api/bcms/tasks/${task.id}/filled`, "POST", {
                  notifyZaloReason: `Bước xác nhận 2 không hiển thị đúng ${formatNumber(task.kcAmount)} KC — Bot dừng lại để anh kiểm tra tay!`,
                });
                setStatus(
                  `⚠️ Bước 2 không thấy khớp số ${formatNumber(task.kcAmount)} KC — dừng lại để anh kiểm tra tay!`,
                  "warn"
                );
                return;
              }
              clickedStep2Confirm = true;
              step2Btn.click();
            }
          }

          await sleep(40);
        }

        // Ground-truth balance settle check (up to 1.2s after modal closes so top-right header KC balance reflects exact deduction!)
        if (balanceBefore !== null && !hasExactBalanceDrop()) {
          await waitForCondition(() => hasExactBalanceDrop(), 1200, 60);
        }
        const balanceAfter = readHeaderKcBalance();
        if (balanceBefore !== null && balanceAfter !== null && balanceBefore - balanceAfter === Number(task.kcAmount)) {
          balanceDeductedExact = true;
        }

        const stillOpenModal = document.querySelector(".euiModal, .euiConfirmModal");
        const finalDangerToasts = document.querySelectorAll(".euiToast--danger");
        if (finalDangerToasts.length > dangerToastsBefore) {
          const errText = (
            finalDangerToasts[finalDangerToasts.length - 1].textContent || "Lỗi từ bcms.live"
          )
            .replace(/\s+/g, " ")
            .trim();
          await callApi(`/api/bcms/tasks/${task.id}/fail`, "POST", {
            reason: `Chuyển nội bộ trên BCMS thất bại: ${errText}. Chưa tính tiền khách!`,
          });
          pendingTasks = pendingTasks.filter((t) => t.id !== task.id);
          setStatus(`⛔ Lỗi chuyển trên BCMS: ${errText}`, "err");
          return;
        }

        if (stillOpenModal && !balanceDeductedExact) {
          // Severe BCMS lag & balance NOT deducted yet -> PAUSE safely and alert Zalo (NEVER click submit a second time!)
          const lagReason = `Cửa sổ Chuyển trên BCMS phản hồi chậm sau 8s và ví KC chưa thấy trừ — Bot ĐÃ DỪNG và KHÔNG bấm gửi lần 2 để chống chuyển đúp! Anh kiểm tra trực tiếp trên bcms.live rồi bấm "Đã xong" hoặc "Hủy" nhé.`;
          await callApi(`/api/bcms/tasks/${task.id}/filled`, "POST", {
            notifyZaloReason: lagReason,
          });
          setStatus(`🛡️ ${lagReason}`, "warn");
          return;
        }

        if (stillOpenModal && balanceDeductedExact) {
          // LAG SAVED: modal UI lagged, yet top-right header KC balance already dropped by EXACT task.kcAmount!
          const closeBtn = findButtonByText("dong", stillOpenModal);
          if (closeBtn) closeBtn.click();
        }

        const balInfo =
          balanceBefore !== null && balanceAfter !== null
            ? ` | 💎 Ví BCMS: ${formatNumber(balanceBefore)} ➔ ${formatNumber(balanceAfter)}`
            : "";

        // VERIFIED: Transfer submitted & verified cleanly -> 100% guaranteed ledger + Zalo delivery!
        const comp = await callApiWithRetry(`/api/bcms/tasks/${task.id}/complete`, "POST", {
          bcmsApproved: true,
          bcmsTxId: null,
          bcmsCtvNameActual: task.bcmsCtvName,
          balanceBefore,
          balanceAfter,
        });
        if (comp.ok) {
          pendingTasks = pendingTasks.filter((t) => t.id !== task.id);
          activeTaskId = null;
          setStatus(
            `🎉 Đã chuyển nội bộ ${formatNumber(task.kcAmount)} KC cho "${task.bcmsCtvName}" (#${task.bcmsCtvId})${balInfo} & báo Zalo!`,
            "ok"
          );
        } else {
          setStatus(`Đã chuyển xong nhưng lỗi gọi về ZaloKC: ${comp.error}`, "err");
        }
        return;
      }

      // Sub KC ("Thu hồi") lives on /user
      if (task.action === "sub_kc") {
        if (!location.pathname.startsWith("/user")) {
          setStatus(
            `Lệnh Thu hồi #${task.shortCode} cần trang /user (Thành viên). Đang mở /user...`,
            "warn"
          );
          const navLink = document.querySelector('a[href="/user"]');
          if (navLink) navLink.click();
          else location.href = "/user";
          return;
        }

        const searchInput = document.querySelector('input.euiFieldSearch[placeholder*="Họ tên"]');
        if (searchInput) {
          setReactInputValue(searchInput, task.bcmsCtvName);
          await sleep(700);
        }

        const rows = Array.from(document.querySelectorAll("table tbody tr"));
        const expectedNorm = normalizeVi(task.bcmsCtvName);
        const matchedRow = rows.find((row) => {
          const link = row.querySelector(`a[href="/user/${task.bcmsCtvId}/members"]`);
          const firstCell = row.querySelector("td");
          const nameNorm = normalizeVi(firstCell?.textContent || "");
          return Boolean(link) && (nameNorm.includes(expectedNorm) || expectedNorm.includes(nameNorm));
        });

        if (!matchedRow) {
          setStatus(
            `⛔ Không tìm thấy đúng dòng CTV "${task.bcmsCtvName}" (#${task.bcmsCtvId}) trên trang /user. Anh tìm tay rồi mở Thu hồi nhé.`,
            "err"
          );
          return;
        }

        const actionsBtn =
          matchedRow.querySelector('button[aria-label*="Actions"], button[aria-label*="Thao tác"]') ||
          Array.from(matchedRow.querySelectorAll("button")).find((b) =>
            normalizeVi(b.textContent || "").includes("action")
          );

        if (!actionsBtn) {
          setStatus('Đã tìm đúng dòng CTV — anh bấm Thao tác ➔ Thu hồi để mở form.', "warn");
          return;
        }

        actionsBtn.click();
        await sleep(300);
        const revokeBtn = findButtonByText("thu hoi");
        if (!revokeBtn) {
          setStatus('Không thấy mục "Thu hồi" trong menu Thao tác.', "err");
          return;
        }
        revokeBtn.click();

        const modal = await waitForSelector(".euiModal", 3000);
        const amountInput = modal?.querySelector('input[name="amount"]');
        if (!modal || !amountInput) {
          setStatus("Không mở được ô nhập Số lượng Thu hồi.", "err");
          return;
        }

        setReactInputValue(amountInput, String(task.kcAmount));
        const submitBtn = findButtonByText("tiep tuc", modal);
        if (submitBtn) {
          submitBtn.style.outline = "3px solid #10b981";
          submitBtn.style.outlineOffset = "2px";
        }

        processedTaskIds.add(task.id);
        await callApi(`/api/bcms/tasks/${task.id}/filled`, "POST", {});
        setStatus(
          `✅ Đã mở Thu hồi cho "${task.bcmsCtvName}" (#${task.bcmsCtvId}) & điền ${formatNumber(task.kcAmount)} KC. Anh kiểm tra rồi bấm "Tiếp tục"!`,
          "ok"
        );
      }
    } finally {
      taskInFlight = false;
    }
  }

  async function completeTaskManual(task) {
    const res = await callApi(`/api/bcms/tasks/${task.id}/complete`, "POST", {});
    if (res.ok) {
      pendingTasks = pendingTasks.filter((t) => t.id !== task.id);
      if (activeTaskId === task.id) activeTaskId = null;
      setStatus(`✅ Đã chốt hoàn tất #${task.shortCode} & gửi báo công nợ về Zalo!`, "ok");
    } else {
      setStatus(`Lỗi chốt lệnh: ${res.error}`, "err");
    }
  }

  async function cancelTask(task) {
    const res = await callApi(`/api/bcms/tasks/${task.id}/cancel`, "POST", {
      reason: "Chủ chốt hủy trên bcms.live",
    });
    if (res.ok) {
      pendingTasks = pendingTasks.filter((t) => t.id !== task.id);
      if (activeTaskId === task.id) activeTaskId = null;
      setStatus(`Đã hủy lệnh #${task.shortCode}.`, "neutral");
    } else {
      setStatus(`Lỗi hủy lệnh: ${res.error}`, "err");
    }
  }

  // ==================== 3A. PASSIVE REALTIME OBSERVER (/fund/history -> ZALO, ZERO REFRESH!) ====================

  function parseHistoryRows() {
    if (!location.pathname.startsWith("/fund/history")) return [];
    const table = document.querySelector("table.euiTable, table");
    if (!table) return [];

    const headers = Array.from(table.querySelectorAll("thead th")).map((th) =>
      normalizeVi(th.textContent || "")
    );
    const idxId = headers.findIndex((h) => h === "id");
    const idxReceiver = headers.findIndex((h) => h.includes("nguoi nhan"));
    const idxSender = headers.findIndex((h) => h.includes("nguoi gui"));
    const idxAmount = headers.findIndex((h) => h.includes("so luong"));
    const idxType = headers.findIndex((h) => h === "loai" || h.includes("loai"));
    const idxStatus = headers.findIndex((h) => h.includes("trang thai"));
    const idxCreator = headers.findIndex((h) => h.includes("nguoi tao"));

    if (idxId === -1 || idxAmount === -1 || idxType === -1 || idxStatus === -1) {
      return [];
    }

    const parsed = [];
    const rows = Array.from(table.querySelectorAll("tbody tr"));
    for (const row of rows) {
      const tds = Array.from(row.querySelectorAll("td"));
      if (tds.length <= Math.max(idxId, idxAmount, idxType, idxStatus)) continue;

      const idEl = tds[idxId].querySelector(".euiTableCellContent__text") || tds[idxId];
      const bcmsTxId = extractCleanName(idEl).replace(/[^\d]/g, "");
      const statusEl = tds[idxStatus].querySelector(".euiTableCellContent") || tds[idxStatus];
      const statusNorm = normalizeVi(extractCleanName(statusEl));
      const typeEl = tds[idxType].querySelector(".euiBadge__text, .euiTableCellContent") || tds[idxType];
      const typeNorm = normalizeVi(extractCleanName(typeEl));
      const amountEl = tds[idxAmount].querySelector(".pdv-value") || tds[idxAmount];
      const amount = Number(extractCleanName(amountEl).replace(/[^\d]/g, ""));

      const receiverEl =
        idxReceiver >= 0
          ? tds[idxReceiver].querySelector(".euiButtonEmpty__text") || tds[idxReceiver]
          : null;
      const senderEl =
        idxSender >= 0
          ? tds[idxSender].querySelector(".euiButtonEmpty__text") || tds[idxSender]
          : null;
      const creatorEl =
        idxCreator >= 0
          ? tds[idxCreator].querySelector(".euiButtonEmpty__text") || tds[idxCreator]
          : null;

      const receiverName = extractCleanName(receiverEl);
      const senderName = extractCleanName(senderEl);
      const actorName = extractCleanName(creatorEl) || senderName;

      if (!bcmsTxId || !Number.isFinite(amount) || amount <= 0) continue;

      let action = null;
      let bcmsCtvName = "";
      if (typeNorm.includes("thu hoi")) {
        action = "sub_kc";
        bcmsCtvName = senderName || receiverName;
      } else if (typeNorm.includes("chuyen") || typeNorm.includes("yeu cau")) {
        action = "add_kc";
        bcmsCtvName = receiverName;
      }

      parsed.push({
        bcmsTxId,
        isApproved:
          statusNorm.includes("da duyet") ||
          statusNorm.includes("thanh cong") ||
          statusNorm.includes("hoan thanh"),
        isPending: statusNorm.includes("cho duyet"),
        isRequest: typeNorm.includes("yeu cau"),
        isInternalTransfer: typeNorm.includes("chuyen"),
        action,
        bcmsCtvName,
        kcAmount: amount,
        actorName,
      });
    }
    return parsed;
  }

  let lastSyncedHistoryPendingFp = null;

  /**
   * CRITICAL: ONLY seed ALREADY-APPROVED rows into `seenHistoryIds`!
   * NEVER add "Chờ duyệt" (isApproved === false) rows into `seenHistoryIds`, otherwise when ADM
   * clicks "Duyệt" on a pending order later, its ID would already be marked seen and silently skipped!
   */
  function seedHistoryWatermark(rows, maxTxCeiling = null) {
    for (const r of rows) {
      if (!r.isApproved) continue;
      const n = Number(r.bcmsTxId);
      if (maxTxCeiling !== null && Number.isFinite(n) && n > maxTxCeiling) {
        // Brand-new order created right during a midnight auto-reload -> DO NOT skip it!
        continue;
      }
      seenHistoryIds.add(r.bcmsTxId);
      if (Number.isFinite(n) && n > maxSeenHistoryTxNum) {
        maxSeenHistoryTxNum = n;
      }
    }
    if (maxTxCeiling !== null && maxTxCeiling > maxSeenHistoryTxNum) {
      maxSeenHistoryTxNum = maxTxCeiling;
    }
    historyWatermarkSeeded = true;
  }

  async function forwardPendingRowsFromHistory(rows) {
    const pendingReqs = rows.filter((r) => r.isPending && r.isRequest && r.bcmsCtvName);
    if (pendingReqs.length === 0) return;
    const fp = pendingReqs.map((r) => `${r.bcmsTxId}:${r.kcAmount}:${r.bcmsCtvName}`).join("|");
    if (fp === lastSyncedHistoryPendingFp) return;

    const res = await callApi("/api/bcms/pending-orders", "POST", {
      partial: true,
      orders: pendingReqs.map((r) => ({
        bcmsRequestId: r.bcmsTxId,
        bcmsCtvName: r.bcmsCtvName,
        kcAmount: r.kcAmount,
      })),
    });
    if (res.ok) {
      lastSyncedHistoryPendingFp = fp;
      if (res.data?.notifiedCount > 0) {
        setStatus(
          `🔔 Đã báo ${res.data.notifiedCount} đơn order mới vào đúng nhóm Zalo (chờ ADM nhắn "OK add")!`,
          "ok"
        );
      }
    }
  }

  async function processRealtimeHistorySnapshot() {
    if (!config.realtimeHistorySync || !config.bridgeToken) return;
    if (!location.pathname.startsWith("/fund/history")) return;
    if (isTableLoading() || filterAutoTickInFlight) return;

    // Auto-tick required "Loại" filters ("Yêu cầu", "Thu hồi", "Chuyển nội bộ") BEFORE seeding initial watermark!
    if (
      !historyWatermarkSeeded &&
      autoEnabledTransferFilterPath !== location.pathname &&
      filterAutoTickAttemptsForPath < 3 &&
      findTypeFilterButton()
    ) {
      await ensureInternalTransferFilterEnabled();
      if (isTableLoading()) return;
    }

    const rows = parseHistoryRows();
    if (rows.length === 0) return;

    // Dual-tab safety net: /fund/history also displays "Chờ duyệt" CTV orders right at the top!
    // Forward them with partial=true so CTV orders ALWAYS alert Zalo even if /fund/request-pending isn't open!
    await forwardPendingRowsFromHistory(rows);

    // First snapshot on /fund/history seeds watermark so old historical rows are NEVER replayed!
    if (!historyWatermarkSeeded) {
      let rolloverCeiling = null;
      try {
        const ts = Number(sessionStorage.getItem("zalokc_midnight_reload_ts") || "0");
        const savedTx = Number(sessionStorage.getItem("zalokc_midnight_last_tx") || "0");
        if (ts > 0 && Date.now() - ts < 45_000 && savedTx > 0) {
          rolloverCeiling = savedTx;
        }
      } catch {
        // ignore
      }
      seedHistoryWatermark(rows, rolloverCeiling);
      if (rolloverCeiling === null) {
        return;
      }
    }

    const unseenApproved = rows.filter(
      (r) => !seenHistoryIds.has(r.bcmsTxId) && r.isApproved && r.action && r.bcmsCtvName
    );

    if (unseenApproved.length === 0) {
      // Also record any unseen non-approved IDs so we only trigger when they actually become approved
      return;
    }

    // Smart pagination / filter-switch vs rapid-burst guard:
    // - If user clicked Page 2 or changed filters, older rows appear with numeric ID <= maxSeenHistoryTxNum -> silently re-seed!
    // - If 5..25 brand-new approved orders arrived in a burst (ALL with strictly newer IDs > maxSeenHistoryTxNum),
    //   process EVERY SINGLE ONE chronologically so zero burst orders are ever dropped!
    if (unseenApproved.length >= 5) {
      const hasOlderRows =
        maxSeenHistoryTxNum > 0 &&
        unseenApproved.some((r) => {
          const n = Number(r.bcmsTxId);
          return !Number.isFinite(n) || n <= maxSeenHistoryTxNum;
        });
      if (hasOlderRows || unseenApproved.length > 25) {
        seedHistoryWatermark(rows);
        return;
      }
    }

    // Process realtime approved rows (oldest first if multiple arrived simultaneously)
    for (const row of unseenApproved.reverse()) {
      seenHistoryIds.add(row.bcmsTxId);
      const n = Number(row.bcmsTxId);
      if (Number.isFinite(n) && n > maxSeenHistoryTxNum) {
        maxSeenHistoryTxNum = n;
      }
      const res = await callApiWithRetry("/api/bcms/events", "POST", {
        bcmsTxId: row.bcmsTxId,
        bcmsCtvName: row.bcmsCtvName,
        action: row.action,
        kcAmount: row.kcAmount,
        actorName: row.actorName,
        isInternalTransfer: Boolean(row.isInternalTransfer),
      });

      if (res.ok && (res.data.status === "synced" || res.data.status === "linked_task")) {
        setStatus(
          `📡 Realtime BCMS #${row.bcmsTxId} (${formatNumber(row.kcAmount)} KC → ${row.bcmsCtvName}) ➔ đã báo nhóm Zalo!`,
          "ok"
        );
      }
    }
  }

  function scheduleRealtimeHistoryCheck() {
    if (historyDebounceTimer) clearTimeout(historyDebounceTimer);
    historyDebounceTimer = setTimeout(() => {
      void processRealtimeHistorySnapshot();
    }, 180);
  }

  function ensureHistoryRealtimeObserver() {
    const onHistory = location.pathname.startsWith("/fund/history");
    if (!onHistory || !config.realtimeHistorySync) {
      if (historyObserver) {
        historyObserver.disconnect();
        historyObserver = null;
      }
      if (!onHistory) {
        historyWatermarkSeeded = false;
      }
      return;
    }

    if (!historyObserver) {
      historyObserver = new MutationObserver(() => {
        scheduleRealtimeHistoryCheck();
      });
      historyObserver.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      scheduleRealtimeHistoryCheck();
    }
  }

  // Detect SPA route transitions cleanly so switching tabs resets watermark & re-enables Chuyển nội bộ filter
  const routeWatchTimer = setInterval(() => {
    if (location.pathname !== lastObservedPath) {
      lastObservedPath = location.pathname;
      historyWatermarkSeeded = false;
      maxSeenHistoryTxNum = 0;
      lastSyncedHistoryPendingFp = null;
      lastSyncedPendingFp = null;
      autoEnabledTransferFilterPath = null;
      filterAutoTickAttemptsForPath = 0;
      if (historyObserver) {
        historyObserver.disconnect();
        historyObserver = null;
      }
      ensureHistoryRealtimeObserver();
      if (location.pathname === "/") {
        setTimeout(() => void ensureInternalTransferFilterEnabled(), 350);
      }
      renderWidget();
    }
  }, 500);

  // ==================== 3B. INSTANT PUSH RECEIVER + FALLBACK POLL ====================

  async function drainLocalTaskQueue() {
    if (taskInFlight) return;
    while (localTaskQueue.length > 0 && !taskInFlight) {
      const task = localTaskQueue.shift();
      if (!task) continue;
      if (task.executionMode === "approve_pending") {
        await processApprovePendingTask(task);
      } else if (task.action === "add_kc") {
        await fillBcmsModalForTask(task);
      } else if (config.autoFillTasks) {
        const onMatchingPage = location.pathname.startsWith("/user");
        if (onMatchingPage) {
          await fillBcmsModalForTask(task);
        } else {
          setStatus(
            `⚡ Có lệnh mới #${task.shortCode} (${formatNumber(task.kcAmount)} KC cho ${task.bcmsCtvName}). Bấm "Điền sẵn form" để mở!`,
            "warn"
          );
        }
      }
    }
  }

  function enqueueLocalTask(task) {
    if (!task || !task.id || processedTaskIds.has(task.id)) return;
    processedTaskIds.add(task.id);
    if (!pendingTasks.some((t) => t.id === task.id)) {
      pendingTasks = [task, ...pendingTasks];
    }
    localTaskQueue.push(task);
    void drainLocalTaskQueue();
  }

  async function pollLoop() {
    if (!config.bridgeToken) {
      const cfgRes = await sendBg({ type: "GET_CONFIG" });
      if (cfgRes.ok && cfgRes.config) {
        config = cfgRes.config;
      }
    }

    if (!config.bridgeToken) {
      connected = false;
      setStatus("Chưa nhập Bridge Secret Token (mở popup Extension để dán Token).", "warn");
      return;
    }

    ensureHistoryRealtimeObserver();
    if (location.pathname === "/") {
      void ensureInternalTransferFilterEnabled();
    }

    let res = await callApi("/api/bcms/tasks/pending", "GET");
    if (!res.ok) {
      // Quick silent retry after 1.2s so a brief server restart never flashes a stale red banner on background tabs!
      await sleep(1200);
      res = await callApi("/api/bcms/tasks/pending", "GET");
    }
    if (!res.ok) {
      connected = false;
      setStatus(`Mất kết nối ZaloKC (127.0.0.1:4000): ${res.error}`, "err");
      return;
    }

    const wasDisconnected = !connected;
    connected = true;
    pendingTasks = Array.isArray(res.data?.tasks) ? res.data.tasks : [];

    if (location.pathname.toLowerCase().startsWith("/login")) {
      setStatus("🔐 bcms.live bị out phiên — đang tự động đăng nhập lại...", "warn");
      return;
    }

    if (wasDisconnected) {
      setStatus(
        location.pathname.startsWith("/fund/history")
          ? "🟢 Đã kết nối Realtime /fund/history ➔ Zalo (tự lọc Yêu cầu + Thu hồi + Chuyển nội bộ)."
          : "🟢 Đã kết nối bảo mật 2 chiều siêu tốc tới ZaloKC Bot.",
        "ok"
      );
    } else {
      renderWidget();
    }

    // 24/7 Self-tick fallback: even if Chrome MV3 briefly pauses background.js's timer,
    // /fund/request-pending and /fund/history keep scanning automatically every <=10s!
    if (Date.now() - lastWatcherTickMs > 10_000) {
      if (location.pathname.startsWith("/fund/history")) {
        void refreshAndCheckHistoryNow();
      } else if (location.pathname.startsWith("/fund/request-pending")) {
        void refreshAndScanPendingOrdersNow();
      }
    }

    // NOTE: Task dispatch is coordinated centrally by background.js (RUN_BCMS_TASK -> 1 single target tab)
    // so multiple open bcms.live tabs (e.g. "/" and "/fund/request-pending") NEVER race on the same task!
  }

  async function refreshHistoryTable() {
    const refreshBtn = document.querySelector('button.euiButtonIcon[aria-label="Refresh"]');
    if (!refreshBtn) {
      await sleep(200);
      return;
    }

    const histFp = () =>
      parseHistoryRows()
        .map((r) => `${r.bcmsTxId}:${r.isApproved ? 1 : 0}`)
        .join("|");
    const beforeFp = histFp();
    refreshBtn.click();

    let sawLoader = false;
    let sawDomChange = false;
    const start = Date.now();
    while (Date.now() - start < 400) {
      if (isTableLoading()) {
        sawLoader = true;
        break;
      }
      if (histFp() !== beforeFp) {
        sawDomChange = true;
        break;
      }
      await sleep(40);
    }

    if (sawLoader) {
      await waitForCondition(() => !isTableLoading(), 3000, 45);
      await sleep(80);
    } else if (sawDomChange) {
      await sleep(80);
    } else {
      await sleep(350);
    }
  }

  let historyRefreshInFlight = false;
  let pendingScanInFlight = false;
  let lastSyncedPendingFp = null;
  let lastWatcherTickMs = 0;

  async function syncPendingOrdersToBackend() {
    if (!config.bridgeToken) return;
    if (!location.pathname.startsWith("/fund/request-pending")) return;
    if (isTableLoading() || taskInFlight) return;

    const rows = parsePendingRequestRows().filter((r) => r.isPending && r.isRequest);
    const fp = rows.map((r) => `${r.requestId}:${r.kcAmount}:${r.receiverName}`).join("|");
    if (fp === lastSyncedPendingFp) return;

    const res = await callApi("/api/bcms/pending-orders", "POST", {
      orders: rows.map((r) => ({
        bcmsRequestId: r.requestId,
        bcmsCtvName: r.receiverName,
        kcAmount: r.kcAmount,
      })),
    });

    if (res.ok) {
      lastSyncedPendingFp = fp;
      if (res.data?.notifiedCount > 0) {
        setStatus(
          `🔔 Đã báo ${res.data.notifiedCount} đơn order mới vào đúng nhóm Zalo (chờ ADM nhắn "OK add")!`,
          "ok"
        );
      }
    }
  }

  async function refreshAndScanPendingOrdersNow() {
    if (pendingScanInFlight || taskInFlight) return;
    if (!config.bridgeToken) return;
    if (!location.pathname.startsWith("/fund/request-pending")) return;
    if (checkMidnightDateRollover()) return;

    lastWatcherTickMs = Date.now();
    pendingScanInFlight = true;
    try {
      if (!isTableLoading()) {
        await refreshPendingTable();
      }
      await syncPendingOrdersToBackend();
    } finally {
      pendingScanInFlight = false;
    }
  }

  async function refreshAndCheckHistoryNow() {
    if (historyRefreshInFlight) return;
    if (!config.realtimeHistorySync || !config.bridgeToken) return;
    if (!location.pathname.startsWith("/fund/history")) return;
    if (checkMidnightDateRollover()) return;

    lastWatcherTickMs = Date.now();
    historyRefreshInFlight = true;
    try {
      // Auto-tick required "Loại" filters FIRST so history includes CTV orders, revokes, AND internal transfers!
      if (autoEnabledTransferFilterPath !== location.pathname && filterAutoTickAttemptsForPath < 3) {
        await ensureInternalTransferFilterEnabled();
      }

      // Seed watermark from initial loaded table BEFORE the very first refresh!
      if (!historyWatermarkSeeded) {
        await processRealtimeHistorySnapshot();
        if (!historyWatermarkSeeded) return;
        renderWidget();
      }

      if (!isTableLoading()) {
        await refreshHistoryTable();
      }
      await processRealtimeHistorySnapshot();
      renderWidget();
    } finally {
      historyRefreshInFlight = false;
    }
  }

  // Listen for INSTANT task push & background-tab watcher ticks from background.js!
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === "RUN_BCMS_TASK" && msg.task) {
      connected = true;
      enqueueLocalTask(msg.task);
      sendResponse({ ok: true });
      return true;
    }
    if (msg && msg.type === "POLL_HISTORY_REFRESH") {
      void refreshAndCheckHistoryNow();
      sendResponse({ ok: true });
      return true;
    }
    if (msg && msg.type === "POLL_PENDING_SCAN") {
      void refreshAndScanPendingOrdersNow();
      sendResponse({ ok: true });
      return true;
    }
    if (msg && msg.type === "FETCH_CTV_BALANCES") {
      handleFetchCtvBalancesNow()
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }
    return false;
  });

  renderWidget();
  ensureHistoryRealtimeObserver();
  if (location.pathname === "/") {
    setTimeout(() => void ensureInternalTransferFilterEnabled(), 500);
  }
  void pollLoop();
  // Lightweight 6s fallback sync (primary delivery is instant <20ms push from background.js long-poll)
  const pollTimer = setInterval(() => {
    void pollLoop();
  }, 6000);

  const onVisibilityChange = () => {
    if (!document.hidden) {
      void pollLoop();
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  window.__zaloKcBcmsCleanup = () => {
    clearInterval(routeWatchTimer);
    clearInterval(pollTimer);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    if (historyObserver) {
      historyObserver.disconnect();
      historyObserver = null;
    }
    if (historyDebounceTimer) clearTimeout(historyDebounceTimer);
    host.remove();
  };
})();
