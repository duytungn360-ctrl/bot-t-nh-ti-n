// Strictly locked to local loopback backend only — never sends data to any external server.
const BACKEND_ORIGIN = "http://127.0.0.1:4000";
const ALARM_NAME = "zalokc_bcms_poll";

async function getConfig() {
  const data = await chrome.storage.local.get([
    "bridgeToken",
    "autoApprovePending",
    "autoFillTasks",
    "realtimeHistorySync",
  ]);
  return {
    bridgeToken: typeof data.bridgeToken === "string" ? data.bridgeToken.trim() : "",
    autoApprovePending: data.autoApprovePending !== false,
    autoFillTasks: data.autoFillTasks !== false,
    realtimeHistorySync: data.realtimeHistorySync !== false,
  };
}

async function callLocalApi(path, method = "GET", body = null, tokenOverride = null) {
  if (!path.startsWith("/api/bcms/") && !path.startsWith("/api/bigo/")) {
    throw new Error("Blocked: chỉ cho phép gọi endpoint /api/bcms/* hoặc /api/bigo/* trên 127.0.0.1.");
  }

  const cfg = await getConfig();
  const token = tokenOverride !== null ? tokenOverride : cfg.bridgeToken;
  if (!token) {
    throw new Error("Chưa nhập Bridge Secret Token trong popup Extension.");
  }

  const headers = {
    "X-Bridge-Token": token,
  };
  if (body !== null) {
    headers["Content-Type"] = "application/json";
  }

  const isLongPoll = path.includes("/tasks/wait");
  const timeoutMs = isLongPoll ? 35_000 : 15_000;
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), timeoutMs);

  let res;
  try {
    res = await fetch(`${BACKEND_ORIGIN}${path}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(abortTimer);
  }

  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(payload?.error || `HTTP ${res.status}`);
  }
  return payload;
}

let activeBalanceSnapshotTabId = null;

async function findBcmsTabs() {
  const tabs = await chrome.tabs.query({ url: "https://bcms.live/*" });
  return tabs.filter((t) => t.id !== activeBalanceSnapshotTabId);
}

function waitForTabComplete(tabId, timeoutMs = 12_000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpd);
      resolve(ok);
    };
    const onUpd = (id, changeInfo) => {
      if (id === tabId && changeInfo.status === "complete") {
        finish(true);
      }
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpd);
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError) return;
      if (tab && tab.status === "complete") finish(true);
    });
  });
}

/**
 * Opens a temporary silent background tab on https://bcms.live/user, reads ALL CTVs' live KC balances
 * cleanly from the rendered DOM table (zero auth-token/cookie access!), posts to ZaloKC, and closes the tab!
 */
async function runLiveCtvBalanceSnapshot(balReqId) {
  let tempTabId = null;
  try {
    const created = await chrome.tabs.create({
      url: "https://bcms.live/user",
      active: false,
    });
    tempTabId = created?.id ?? null;
    if (!tempTabId) return;

    activeBalanceSnapshotTabId = tempTabId;
    await keepTabAwake(tempTabId);

    await waitForTabComplete(tempTabId, 12_000);
    await new Promise((r) => setTimeout(r, 500));

    const sendFetch = () =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ ok: false, error: "timeout" }), 22_000);
        chrome.tabs.sendMessage(
          tempTabId,
          { type: "FETCH_CTV_BALANCES", requestId: balReqId, fullPaginate: true },
          (resp) => {
            clearTimeout(timer);
            if (chrome.runtime.lastError) {
              resolve({ ok: false, error: chrome.runtime.lastError.message });
              return;
            }
            resolve(resp || { ok: false });
          }
        );
      });

    let result = await sendFetch();
    if (!result.ok) {
      await ensureContentScriptOnTab(tempTabId, "content.js");
      await new Promise((r) => setTimeout(r, 400));
      result = await sendFetch();
    }
  } catch {
    // non-fatal; server gracefully handles timeout if bcms.live is logged out
  } finally {
    if (tempTabId) {
      try {
        await chrome.tabs.remove(tempTabId);
      } catch {
        // tab may already be closed
      }
      if (activeBalanceSnapshotTabId === tempTabId) {
        activeBalanceSnapshotTabId = null;
      }
    }
  }
}

async function findBigoTabs() {
  return chrome.tabs.query({ url: "https://www.bigo.tv/static-fed/reseller/*" });
}

async function ensureContentScriptOnTab(tabId, file = "content.js") {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: [file],
    });
  } catch {
    // Already injected or tab still loading
  }
}

async function keepTabAwake(tabId) {
  try {
    await chrome.tabs.update(tabId, { autoDiscardable: false });
  } catch {
    // ignore if tab closed or unsupported
  }
}

async function ensureAllBcmsTabsInjected() {
  const [bcmsTabs, bigoTabs] = await Promise.all([findBcmsTabs(), findBigoTabs()]);
  for (const tab of bcmsTabs) {
    if (tab.id) {
      await keepTabAwake(tab.id);
      recordBcmsWorkingTabUrl(tab.id, tab.url || "");
      await ensureContentScriptOnTab(tab.id, "content.js");
      await ensureContentScriptOnTab(tab.id, "bcms_login.js");
    }
  }
  for (const tab of bigoTabs) {
    if (tab.id) {
      await keepTabAwake(tab.id);
      await ensureContentScriptOnTab(tab.id, "bigo_content.js");
    }
  }
  return bcmsTabs;
}

const dispatchedTaskIds = new Set();
const dispatchedTaskTabMap = new Map(); // taskId -> tabId (for instant un-submitted recovery on tab reload/close)
const dispatchedBigoOrderIds = new Set();
const dispatchedBalanceReqIds = new Set();
const bigoReloadCounts = new Map(); // orderId -> count
const bigoPendingUnconfReload = new Map(); // tabId -> { expiresAtMs, forced }
const lastBigoUnconfReloadAtMs = new Map(); // tabId -> timestampMs (strict anti-loop cooldown)
const bigoFollowUpLocks = new Map(); // portalOrderKey -> attemptedAtMs (60-min anti-loop lock across F5 reloads!)
const lastBigoFollowUpReloadAtMs = new Map(); // tabId -> timestampMs (2.5-min anti-loop cooldown)
let lastBigoLoginAttemptMs = 0;
const bcmsTabLastPath = new Map(); // tabId -> clean last non-/login path (e.g. "/fund/history", "/fund/request-pending")
let bcmsLoginInFlightTabId = null;
let bcmsLoginStartedAtMs = 0;
let lastBcmsLoginAttemptMs = 0;
let lastBcmsLoginSucceededMs = 0;
let bcmsLoginFailCount = 0;
let bcmsLoginPausedUntilMs = 0;
const submittedTaskLocks = new Map(); // taskId -> timestampMs (permanent single-submit lock!)
let longPollActive = false;
let lastLongPollTickMs = 0;

function extractCleanBcmsPathFromLoginQuery(urlStr) {
  try {
    const u = new URL(urlStr);
    const navRaw = u.searchParams.get("nav");
    if (!navRaw) return null;
    // bcms.live occasionally joins multiple params with "," (e.g. "/fund/history,msg=SessionTerminated")
    const cleaned = decodeURIComponent(navRaw).split(",msg=")[0].trim();
    if (cleaned.startsWith("/") && !cleaned.toLowerCase().startsWith("/login")) {
      return cleaned;
    }
  } catch {
    // ignore malformed URL
  }
  return null;
}

function persistBcmsTabPaths() {
  try {
    if (!chrome.storage?.session) return;
    const obj = {};
    for (const [k, v] of bcmsTabLastPath.entries()) {
      obj[String(k)] = v;
    }
    void chrome.storage.session.set({ zalokc_bcms_tab_paths: obj });
  } catch {
    // ignore storage.session errors
  }
}

function recordBcmsWorkingTabUrl(tabId, urlStr) {
  if (!tabId || tabId === activeBalanceSnapshotTabId || !urlStr) return;
  try {
    const u = new URL(urlStr);
    if (u.origin !== "https://bcms.live") return;
    const lowerPath = u.pathname.toLowerCase();
    if (lowerPath.startsWith("/login")) {
      if (!bcmsTabLastPath.has(tabId)) {
        const fromNav = extractCleanBcmsPathFromLoginQuery(urlStr);
        if (fromNav) {
          bcmsTabLastPath.set(tabId, fromNav);
          persistBcmsTabPaths();
        }
      }
      return;
    }
    // Strip bcms.live's malformed ",msg=SessionTerminated" suffix if any
    const cleanPath = (u.pathname + (u.search || "")).split(",msg=")[0].trim() || "/";
    // Don't overwrite a remembered specific working tab ("/fund/history", "/fund/request-pending")
    // with "/" during the 5s window right after auto-relogin redirects the leader tab to "/"!
    if (
      cleanPath === "/" &&
      Date.now() - lastBcmsLoginSucceededMs < 5000 &&
      bcmsTabLastPath.has(tabId) &&
      bcmsTabLastPath.get(tabId) !== "/"
    ) {
      return;
    }
    if (bcmsTabLastPath.get(tabId) !== cleanPath) {
      bcmsTabLastPath.set(tabId, cleanPath);
      persistBcmsTabPaths();
    }
  } catch {
    // ignore
  }
}

async function restoreBcmsTabsAfterRelogin(leaderTabId) {
  await new Promise((r) => setTimeout(r, 450));
  const tabs = await findBcmsTabs();
  for (const tab of tabs) {
    if (!tab.id || !tab.url) continue;
    let parsed;
    try {
      parsed = new URL(tab.url);
    } catch {
      continue;
    }
    const isLogin = parsed.pathname.toLowerCase().startsWith("/login");
    const isCorruptedMsgUrl = tab.url.includes(",msg=SessionTerminated");
    const savedPath =
      bcmsTabLastPath.get(tab.id) ||
      (isLogin ? extractCleanBcmsPathFromLoginQuery(tab.url) : null);

    // 1. Sibling tabs still sitting on /login -> restore directly to their remembered route (or "/")!
    if (isLogin) {
      const targetUrl = `https://bcms.live${savedPath || "/"}`;
      try {
        await chrome.tabs.update(tab.id, { url: targetUrl });
      } catch {
        // tab may have closed
      }
      continue;
    }

    // 2. Leader tab (or any tab) landed on "/" or a corrupted ",msg=SessionTerminated" URL,
    //    while its remembered working route was a specific page (e.g. /fund/request-pending or /fund/history)
    if (
      (isCorruptedMsgUrl || (tab.id === leaderTabId && parsed.pathname === "/")) &&
      savedPath &&
      savedPath !== "/"
    ) {
      const targetUrl = `https://bcms.live${savedPath}`;
      if (tab.url !== targetUrl) {
        try {
          await chrome.tabs.update(tab.id, { url: targetUrl });
        } catch {
          // tab may have closed
        }
      }
    }
  }

  // Clear un-submitted task dispatch locks so any Zalo task waiting during relogin runs immediately!
  for (const [taskId] of Array.from(dispatchedTaskTabMap.entries())) {
    if (!submittedTaskLocks.has(taskId)) {
      dispatchedTaskIds.delete(taskId);
      dispatchedTaskTabMap.delete(taskId);
    }
  }
}

// Keep any newly opened bcms.live or bigo.tv tab awake (immune to Chrome Memory Saver tab sleep!)
// Also recover queued un-submitted tasks immediately if a tab reloads or closes mid-burst!
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete") return;
  const url = tab?.url || "";
  if (url.startsWith("https://bcms.live/")) {
    void keepTabAwake(tabId);
    recordBcmsWorkingTabUrl(tabId, url);
    if (tabId !== activeBalanceSnapshotTabId) {
      for (const [taskId, assignedTabId] of Array.from(dispatchedTaskTabMap.entries())) {
        if (assignedTabId === tabId && !submittedTaskLocks.has(taskId)) {
          dispatchedTaskIds.delete(taskId);
          dispatchedTaskTabMap.delete(taskId);
        }
      }
      try {
        const pathname = new URL(url).pathname.toLowerCase();
        if (pathname.startsWith("/login")) {
          void (async () => {
            await ensureContentScriptOnTab(tabId, "bcms_login.js");
            try {
              await chrome.tabs.sendMessage(tabId, { type: "CHECK_BCMS_LOGIN" });
            } catch {
              // tab still initializing
            }
          })();
        } else {
          // Reaching any authenticated bcms.live page resets any previous relogin failure breaker!
          bcmsLoginFailCount = 0;
          bcmsLoginPausedUntilMs = 0;
        }
      } catch {
        // ignore URL parse errors
      }
    }
  } else if (url.startsWith("https://www.bigo.tv/static-fed/reseller/")) {
    void keepTabAwake(tabId);
    // Clear dispatched Bigo IDs after tab load so any remaining verifying orders resume immediately
    dispatchedBigoOrderIds.clear();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  bcmsTabLastPath.delete(tabId);
  bigoPendingUnconfReload.delete(tabId);
  lastBigoUnconfReloadAtMs.delete(tabId);
  if (bcmsLoginInFlightTabId === tabId) {
    bcmsLoginInFlightTabId = null;
  }
  for (const [taskId, assignedTabId] of Array.from(dispatchedTaskTabMap.entries())) {
    if (assignedTabId === tabId && !submittedTaskLocks.has(taskId)) {
      dispatchedTaskIds.delete(taskId);
      dispatchedTaskTabMap.delete(taskId);
    }
  }
});

// Hydrate single-submit locks & remembered bcms tab paths from Extension's own chrome.storage.session
// (NEVER touches bcms.live storage!)
const sessionLocksReady = (async () => {
  try {
    if (!chrome.storage?.session) return;
    const data = await chrome.storage.session.get([
      "zalokc_submitted_locks",
      "zalokc_bcms_tab_paths",
    ]);
    const saved = data?.zalokc_submitted_locks;
    if (saved && typeof saved === "object") {
      const now = Date.now();
      for (const [id, ts] of Object.entries(saved)) {
        if (typeof ts === "number" && now - ts < 15 * 60_000) {
          submittedTaskLocks.set(id, ts);
        }
      }
    }
    const savedPaths = data?.zalokc_bcms_tab_paths;
    if (savedPaths && typeof savedPaths === "object") {
      for (const [tabIdStr, p] of Object.entries(savedPaths)) {
        const tid = Number(tabIdStr);
        if (Number.isFinite(tid) && typeof p === "string" && p.startsWith("/")) {
          bcmsTabLastPath.set(tid, p);
        }
      }
    }
  } catch {
    // ignore storage.session unavailability
  }
})();

async function acquireSubmitLock(taskId) {
  await sessionLocksReady;
  const cleanId = String(taskId || "").trim();
  if (!cleanId) return { acquired: false, reason: "Missing taskId" };

  // Synchronous atomic check+set after hydration -> zero race condition even on double dispatch!
  if (submittedTaskLocks.has(cleanId)) {
    return { acquired: false, alreadyLockedAt: submittedTaskLocks.get(cleanId) };
  }

  const now = Date.now();
  submittedTaskLocks.set(cleanId, now);

  // Prune locks older than 15 minutes (tasks expire on server after 5 minutes)
  for (const [id, ts] of submittedTaskLocks.entries()) {
    if (now - ts > 15 * 60_000) {
      submittedTaskLocks.delete(id);
    }
  }

  try {
    if (chrome.storage?.session) {
      await chrome.storage.session.set({
        zalokc_submitted_locks: Object.fromEntries(submittedTaskLocks.entries()),
      });
    }
  } catch {
    // in-memory lock still protects current worker lifetime
  }

  return { acquired: true, lockedAt: now };
}

async function dispatchTaskToTab(tabId, task) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "RUN_BCMS_TASK", task });
    return true;
  } catch {
    // Content script wasn't attached yet -> inject once, then retry immediately
    await ensureContentScriptOnTab(tabId);
    try {
      await chrome.tabs.sendMessage(tabId, { type: "RUN_BCMS_TASK", task });
      return true;
    } catch {
      return false;
    }
  }
}

async function handlePendingTasksList(tasks, tabs) {
  // Clean up completed/gone task IDs from dispatchedTaskIds
  const activeIds = new Set(tasks.map((t) => t.id));
  for (const id of Array.from(dispatchedTaskIds)) {
    if (!activeIds.has(id)) {
      dispatchedTaskIds.delete(id);
      dispatchedTaskTabMap.delete(id);
    }
  }

  const freshPending = tasks.filter(
    (t) => t.status === "pending" && !dispatchedTaskIds.has(t.id) && !submittedTaskLocks.has(t.id)
  );
  if (freshPending.length === 0) return;

  const isLoginTab = (t) => {
    try {
      return new URL(t.url || "").pathname.toLowerCase().startsWith("/login");
    } catch {
      return false;
    }
  };
  const readyTabs = tabs.filter((t) => !isLoginTab(t));
  if (readyTabs.length === 0) {
    // All bcms.live tabs are on /login -> poke auto-relogin & keep tasks queued until logged back in!
    const firstLogin = tabs[0];
    if (firstLogin?.id) {
      try {
        await chrome.tabs.sendMessage(firstLogin.id, { type: "CHECK_BCMS_LOGIN" });
      } catch {
        await ensureContentScriptOnTab(firstLogin.id, "bcms_login.js");
        try {
          await chrome.tabs.sendMessage(firstLogin.id, { type: "CHECK_BCMS_LOGIN" });
        } catch {
          // ignore
        }
      }
    }
    return;
  }

  for (const task of freshPending) {
    const targetTab =
      task.executionMode === "create_transfer"
        ? readyTabs.find((t) => (t.url || "").includes("/fund/request-pending")) ||
          readyTabs.find((t) => (t.url || "").includes("/fund/history")) ||
          readyTabs.find((t) => (t.url || "").includes("/fund")) ||
          readyTabs[0]
        : readyTabs.find((t) => (t.url || "").includes("/fund/request-pending")) ||
          readyTabs.find(
            (t) => (t.url || "").includes("/fund") && !(t.url || "").includes("/fund/history")
          ) ||
          readyTabs.find((t) => (t.url || "").includes("/fund")) ||
          readyTabs[0];

    if (!targetTab?.id) continue;

    // Retain dispatched lock for full 10-minute task lifetime so a lagging task is NEVER re-dispatched twice
    // (automatically cleared earlier if targetTab reloads/closes AND task was never submitted!)
    dispatchedTaskIds.add(task.id);
    dispatchedTaskTabMap.set(task.id, targetTab.id);
    setTimeout(() => {
      dispatchedTaskIds.delete(task.id);
      dispatchedTaskTabMap.delete(task.id);
    }, 600_000);
    const delivered = await dispatchTaskToTab(targetTab.id, task);
    if (!delivered && !submittedTaskLocks.has(task.id)) {
      dispatchedTaskIds.delete(task.id);
      dispatchedTaskTabMap.delete(task.id);
    }
  }
}

async function dispatchBigoOrderToTab(tabId, order) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "VERIFY_BIGO_WITHDRAW", order });
    return true;
  } catch {
    await ensureContentScriptOnTab(tabId, "bigo_content.js");
    try {
      await chrome.tabs.sendMessage(tabId, { type: "VERIFY_BIGO_WITHDRAW", order });
      return true;
    } catch {
      return false;
    }
  }
}

async function handleVerifyingBigoOrders(orders, bigoTabs) {
  const activeIds = new Set(orders.map((o) => o.id));
  for (const id of Array.from(dispatchedBigoOrderIds)) {
    if (!activeIds.has(id)) {
      dispatchedBigoOrderIds.delete(id);
    }
  }

  const fresh = orders.filter(
    (o) => o.status === "verifying" && !dispatchedBigoOrderIds.has(o.id)
  );
  if (fresh.length === 0 || bigoTabs.length === 0) return;

  const targetTab =
    bigoTabs.find((t) => (t.url || "").includes("withdrawOrderList")) || bigoTabs[0];
  if (!targetTab?.id) return;

  for (const order of fresh) {
    dispatchedBigoOrderIds.add(order.id);
    setTimeout(() => dispatchedBigoOrderIds.delete(order.id), 240_000);
    const delivered = await dispatchBigoOrderToTab(targetTab.id, order);
    if (!delivered) {
      dispatchedBigoOrderIds.delete(order.id);
    }
  }
}

function extractBigoPaths(tabs) {
  return tabs
    .map((t) => {
      try {
        const u = new URL(t.url || "");
        return `${u.pathname}${u.hash || ""}`;
      } catch {
        return "";
      }
    })
    .filter(Boolean);
}

const EXT_VERSION = chrome.runtime.getManifest().version || "2.2.0";

function extractTabPaths(tabs) {
  return tabs
    .map((t) => {
      try {
        return new URL(t.url || "").pathname;
      } catch {
        return "";
      }
    })
    .filter(Boolean);
}

/**
 * Instant push loop via HTTP Long-Polling (/api/bcms/tasks/wait):
 * Receives Zalo commands in ~10ms (zero 3s polling lag!) and reports open BCMS tabs to Dashboard.
 */
async function ensureLongPollRunning() {
  if (longPollActive && Date.now() - lastLongPollTickMs < 60_000) return;
  longPollActive = true;
  lastLongPollTickMs = Date.now();

  try {
    while (longPollActive) {
      lastLongPollTickMs = Date.now();
      const cfg = await getConfig();
      if (!cfg.bridgeToken) {
        await new Promise((r) => setTimeout(r, 2500));
        continue;
      }

      const [tabs, bigoTabs] = await Promise.all([findBcmsTabs(), findBigoTabs()]);
      if (tabs.length === 0 && bigoTabs.length === 0) {
        await new Promise((r) => setTimeout(r, 2500));
        continue;
      }

      const excludeParam =
        dispatchedTaskIds.size > 0
          ? `&exclude=${encodeURIComponent(Array.from(dispatchedTaskIds).join(","))}`
          : "";
      const bigoExcludeParam =
        dispatchedBigoOrderIds.size > 0
          ? `&bigoExclude=${encodeURIComponent(Array.from(dispatchedBigoOrderIds).join(","))}`
          : "";
      const pathsParam = `&extVer=${encodeURIComponent(EXT_VERSION)}&paths=${encodeURIComponent(
        extractTabPaths(tabs).join(",")
      )}&bigoPaths=${encodeURIComponent(extractBigoPaths(bigoTabs).join(","))}`;

      try {
        const data = await callLocalApi(
          `/api/bcms/tasks/wait?timeout=20000${excludeParam}${bigoExcludeParam}${pathsParam}`,
          "GET"
        );
        const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
        if (tasks.length > 0) {
          const freshTabs = await findBcmsTabs();
          if (freshTabs.length > 0) {
            await handlePendingTasksList(tasks, freshTabs);
          }
        }
        const bigoOrders = Array.isArray(data?.bigoOrders) ? data.bigoOrders : [];
        if (bigoOrders.length > 0) {
          const freshBigoTabs = await findBigoTabs();
          if (freshBigoTabs.length > 0) {
            await handleVerifyingBigoOrders(bigoOrders, freshBigoTabs);
          }
        }
        const balReqId =
          typeof data?.balanceSnapshotRequestId === "string" ? data.balanceSnapshotRequestId : "";
        if (balReqId && !dispatchedBalanceReqIds.has(balReqId)) {
          const freshBcmsTabs = await findBcmsTabs();
          if (freshBcmsTabs.length > 0 && !activeBalanceSnapshotTabId) {
            dispatchedBalanceReqIds.add(balReqId);
            setTimeout(() => dispatchedBalanceReqIds.delete(balReqId), 30_000);
            void runLiveCtvBalanceSnapshot(balReqId);
          }
        }
      } catch {
        // Backend restarting or unreachable — brief backoff then reconnect cleanly
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  } finally {
    longPollActive = false;
  }
}

function setupPolling() {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  void ensureLongPollRunning();
}

chrome.runtime.onInstalled.addListener(() => {
  setupPolling();
  void ensureAllBcmsTabsInjected();
});

chrome.runtime.onStartup.addListener(() => {
  setupPolling();
  void ensureAllBcmsTabsInjected();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    // 24/7 Service Worker Watchdog: revive stalled long-poll & keep all BCMS/Bigo tabs awake!
    if (longPollActive && Date.now() - lastLongPollTickMs > 60_000) {
      longPollActive = false;
    }
    void ensureLongPollRunning();
    void tickBcmsWatchers();
    void (async () => {
      try {
        const [bcmsTabs, bigoTabs] = await Promise.all([findBcmsTabs(), findBigoTabs()]);
        for (const t of [...bcmsTabs, ...bigoTabs]) {
          if (t.id) await keepTabAwake(t.id);
        }
      } catch {
        // ignore transient tab query errors
      }
    })();
  }
});

// Start long-poll immediately whenever the MV3 service worker wakes up
void ensureLongPollRunning();

// Gently trigger /fund/history refresh, /fund/request-pending scan & /login auto-relogin every 4s (works in background tabs!)
async function tickBcmsWatchers() {
  try {
    const cfg = await getConfig();
    if (!cfg.bridgeToken) return;
    const tabs = await findBcmsTabs();

    for (const tab of tabs) {
      if (tab.id && tab.url) {
        recordBcmsWorkingTabUrl(tab.id, tab.url);
      }
    }

    const loginTab = tabs.find((t) => {
      try {
        return new URL(t.url || "").pathname.toLowerCase().startsWith("/login");
      } catch {
        return false;
      }
    });
    if (loginTab?.id) {
      try {
        await chrome.tabs.sendMessage(loginTab.id, { type: "CHECK_BCMS_LOGIN" });
      } catch {
        await ensureContentScriptOnTab(loginTab.id, "bcms_login.js");
        try {
          await chrome.tabs.sendMessage(loginTab.id, { type: "CHECK_BCMS_LOGIN" });
        } catch {
          // tab still loading
        }
      }
    }

    if (cfg.realtimeHistorySync) {
      const historyTab = tabs.find((t) => (t.url || "").includes("/fund/history"));
      if (historyTab?.id) {
        try {
          await chrome.tabs.sendMessage(historyTab.id, { type: "POLL_HISTORY_REFRESH" });
        } catch {
          await ensureContentScriptOnTab(historyTab.id);
          try {
            await chrome.tabs.sendMessage(historyTab.id, { type: "POLL_HISTORY_REFRESH" });
          } catch {
            // tab still loading
          }
        }
      }
    }

    const pendingTab = tabs.find((t) => (t.url || "").includes("/fund/request-pending"));
    if (pendingTab?.id) {
      try {
        await chrome.tabs.sendMessage(pendingTab.id, { type: "POLL_PENDING_SCAN" });
      } catch {
        await ensureContentScriptOnTab(pendingTab.id);
        try {
          await chrome.tabs.sendMessage(pendingTab.id, { type: "POLL_PENDING_SCAN" });
        } catch {
          // tab still loading
        }
      }
    }
  } catch {
    // ignore transient tab query errors
  }
}

setInterval(() => {
  void tickBcmsWatchers();
}, 4000);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;

  if (message.type === "ACTIVATE_BIGO_TAB_TEMP") {
    const targetTabId = sender?.tab?.id;
    const windowId = sender?.tab?.windowId;
    if (!targetTabId || typeof windowId !== "number") {
      sendResponse({ ok: false, previousTabId: null });
      return false;
    }
    chrome.tabs
      .query({ active: true, windowId })
      .then(async (activeTabs) => {
        const prevTab = activeTabs.find((t) => t.id && t.id !== targetTabId);
        if (!prevTab?.id) {
          sendResponse({ ok: true, activated: false, previousTabId: null });
          return;
        }
        await chrome.tabs.update(targetTabId, { active: true });
        sendResponse({ ok: true, activated: true, previousTabId: prevTab.id });
      })
      .catch((err) => sendResponse({ ok: false, previousTabId: null, error: err?.message || String(err) }));
    return true;
  }

  if (message.type === "RESTORE_PREVIOUS_TAB") {
    const prevTabId = Number(message.tabId || 0);
    if (prevTabId > 0 && prevTabId !== sender?.tab?.id) {
      chrome.tabs
        .update(prevTabId, { active: true })
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "CAPTURE_VISIBLE_BIGO_TAB") {
    const tab = sender?.tab;
    const url = String(tab?.url || "");
    if (!tab?.id || !url.startsWith("https://www.bigo.tv/static-fed/reseller/")) {
      sendResponse({ ok: false, error: "Chỉ hỗ trợ chụp trên tab bigo.tv/static-fed/reseller" });
      return false;
    }
    chrome.tabs
      .captureVisibleTab(tab.windowId, { format: "png" })
      .then((dataUrl) => sendResponse({ ok: true, dataUrl }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message.type === "MARK_BIGO_UNCONF_RELOAD") {
    const tabId = sender?.tab?.id;
    const forced = Boolean(message.forced);
    const includePrevMonth = Boolean(message.includePrevMonth);
    const now = Date.now();
    if (!tabId) {
      sendResponse({ ok: false, allowed: false });
      return false;
    }
    const lastMs = lastBigoUnconfReloadAtMs.get(tabId) || 0;
    const cooldownMs = forced ? 30_000 : 4 * 60_000;
    if (now - lastMs < cooldownMs) {
      sendResponse({ ok: true, allowed: false });
      return false;
    }
    lastBigoUnconfReloadAtMs.set(tabId, now);
    bigoPendingUnconfReload.set(tabId, { expiresAtMs: now + 90_000, forced, includePrevMonth });
    // Clear dispatched IDs right before reload so any withdrawal bill arriving mid-reload resumes immediately!
    dispatchedBigoOrderIds.clear();
    sendResponse({ ok: true, allowed: true });
    return false;
  }

  if (message.type === "CONSUME_BIGO_UNCONF_RELOAD") {
    const tabId = sender?.tab?.id;
    const entry = tabId ? bigoPendingUnconfReload.get(tabId) : null;
    if (tabId) bigoPendingUnconfReload.delete(tabId);
    if (entry && Date.now() < entry.expiresAtMs) {
      sendResponse({
        ok: true,
        pending: true,
        forced: Boolean(entry.forced),
        includePrevMonth: Boolean(entry.includePrevMonth),
      });
    } else {
      sendResponse({ ok: true, pending: false, forced: false, includePrevMonth: false });
    }
    return false;
  }

  if (message.type === "ACQUIRE_BIGO_FOLLOWUP_LOCK") {
    const key = String(message.portalOrderKey || "").trim();
    const now = Date.now();
    // "Chưa thanh toán" (pay::) & "Không nhận đơn đặt" (unacc::) flip status off the list as soon as Bigo accepts;
    // use a short 45s anti-double-click guard so a transient error NEVER locks an unpaid order for 60 minutes!
    const isUnpaidOrUnacceptedKey = key.startsWith("pay::") || key.startsWith("unacc::");
    const cooldownMs = isUnpaidOrUnacceptedKey ? 45_000 : 60 * 60_000;
    if (!key) {
      sendResponse({ ok: false, allowed: false });
      return false;
    }
    for (const [k, ts] of bigoFollowUpLocks.entries()) {
      const kCooldown = k.startsWith("pay::") || k.startsWith("unacc::") ? 45_000 : 60 * 60_000;
      if (now - ts >= kCooldown) bigoFollowUpLocks.delete(k);
    }
    const prev = bigoFollowUpLocks.get(key) || 0;
    if (now - prev < cooldownMs) {
      sendResponse({ ok: true, allowed: false });
      return false;
    }
    bigoFollowUpLocks.set(key, now);
    sendResponse({ ok: true, allowed: true });
    return false;
  }

  if (message.type === "RELEASE_BIGO_FOLLOWUP_LOCK") {
    const key = String(message.portalOrderKey || "").trim();
    if (key) bigoFollowUpLocks.delete(key);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "MARK_BIGO_FOLLOWUP_RELOAD") {
    const tabId = sender?.tab?.id;
    const now = Date.now();
    if (!tabId) {
      sendResponse({ ok: false, allowed: false });
      return false;
    }
    const lastMs = lastBigoFollowUpReloadAtMs.get(tabId) || 0;
    if (now - lastMs < 150_000) {
      sendResponse({ ok: true, allowed: false });
      return false;
    }
    lastBigoFollowUpReloadAtMs.set(tabId, now);
    dispatchedBigoOrderIds.clear();
    sendResponse({ ok: true, allowed: true });
    return false;
  }

  if (message.type === "BRIDGE_API") {
    callLocalApi(message.path, message.method || "GET", message.body ?? null, message.token ?? null)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message.type === "GET_CONFIG") {
    getConfig()
      .then((cfg) => sendResponse({ ok: true, config: cfg }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message.type === "ACQUIRE_SUBMIT_LOCK") {
    acquireSubmitLock(message.taskId)
      .then((res) => sendResponse({ ok: true, ...res }))
      .catch((err) => sendResponse({ ok: false, acquired: false, error: err?.message || String(err) }));
    return true;
  }

  if (message.type === "CONSUME_BIGO_RELOAD_TOKEN") {
    const id = String(message.orderId || "").trim();
    const maxReloads = Math.min(4, Math.max(1, Number(message.maxReloads || 1)));
    const used = bigoReloadCounts.get(id) || 0;
    if (!id || used >= maxReloads) {
      sendResponse({ ok: true, allowed: false, used });
    } else {
      bigoReloadCounts.set(id, used + 1);
      setTimeout(() => bigoReloadCounts.delete(id), 15 * 60_000);
      // Clear ALL dispatched IDs right before reload so every remaining burst order resumes immediately after reload!
      dispatchedBigoOrderIds.clear();
      sendResponse({ ok: true, allowed: true, used: used + 1 });
    }
    return false;
  }

  if (message.type === "CONSUME_BIGO_RELOAD_BATCH") {
    const items = Array.isArray(message.items) ? message.items : [];
    const eligibleIds = [];
    let maxUsed = 0;
    for (const item of items) {
      const id = String(item?.orderId || "").trim();
      const maxReloads = Math.min(4, Math.max(1, Number(item?.maxReloads || 1)));
      if (!id) continue;
      const used = bigoReloadCounts.get(id) || 0;
      if (used < maxReloads) {
        const nextUsed = used + 1;
        bigoReloadCounts.set(id, nextUsed);
        setTimeout(() => bigoReloadCounts.delete(id), 15 * 60_000);
        eligibleIds.push(id);
        if (nextUsed > maxUsed) maxUsed = nextUsed;
      }
    }
    if (eligibleIds.length > 0) {
      // Clear ALL dispatched IDs right before single shared reload so every remaining burst order resumes immediately!
      dispatchedBigoOrderIds.clear();
      sendResponse({ ok: true, allowed: true, eligibleIds, maxUsed });
    } else {
      sendResponse({ ok: true, allowed: false, eligibleIds: [], maxUsed: 0 });
    }
    return false;
  }

  if (message.type === "ACQUIRE_BIGO_LOGIN_COOLDOWN") {
    const now = Date.now();
    if (now - lastBigoLoginAttemptMs < 60_000) {
      sendResponse({ ok: true, allowed: false, waitMs: 60_000 - (now - lastBigoLoginAttemptMs) });
    } else {
      lastBigoLoginAttemptMs = now;
      sendResponse({ ok: true, allowed: true });
    }
    return false;
  }

  if (message.type === "ACQUIRE_BCMS_LOGIN_LOCK") {
    const tabId = sender?.tab?.id ?? null;
    const now = Date.now();
    if (tabId && tabId === activeBalanceSnapshotTabId) {
      sendResponse({ ok: true, allowed: false, reason: "snapshot_tab" });
      return false;
    }
    if (now < bcmsLoginPausedUntilMs) {
      sendResponse({
        ok: true,
        allowed: false,
        reason: "circuit_breaker_paused",
        waitMs: bcmsLoginPausedUntilMs - now,
      });
      return false;
    }
    if (bcmsLoginInFlightTabId !== null && now - bcmsLoginStartedAtMs < 25_000) {
      sendResponse({ ok: true, allowed: false, reason: "in_flight" });
      return false;
    }
    if (now - lastBcmsLoginAttemptMs < 45_000) {
      sendResponse({
        ok: true,
        allowed: false,
        reason: "cooldown",
        waitMs: 45_000 - (now - lastBcmsLoginAttemptMs),
      });
      return false;
    }
    bcmsLoginInFlightTabId = tabId;
    bcmsLoginStartedAtMs = now;
    lastBcmsLoginAttemptMs = now;
    sendResponse({ ok: true, allowed: true });
    return false;
  }

  if (message.type === "RELEASE_BCMS_LOGIN_LOCK") {
    if (bcmsLoginInFlightTabId === (sender?.tab?.id ?? null)) {
      bcmsLoginInFlightTabId = null;
    }
    lastBcmsLoginAttemptMs = 0;
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "BCMS_LOGIN_SUCCEEDED") {
    bcmsLoginInFlightTabId = null;
    bcmsLoginFailCount = 0;
    bcmsLoginPausedUntilMs = 0;
    lastBcmsLoginSucceededMs = Date.now();
    lastBcmsLoginAttemptMs = Date.now();
    void restoreBcmsTabsAfterRelogin(sender?.tab?.id ?? null);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "BCMS_LOGIN_FAILED") {
    bcmsLoginInFlightTabId = null;
    bcmsLoginFailCount += 1;
    if (message.hardBlock || bcmsLoginFailCount >= 3) {
      bcmsLoginPausedUntilMs = Date.now() + 15 * 60_000;
    }
    sendResponse({ ok: true, failCount: bcmsLoginFailCount });
    return false;
  }

  if (message.type === "FILL_BCMS_LOGIN_MAIN_WORLD") {
    const tabId = sender?.tab?.id;
    const tabUrl = sender?.tab?.url || "";
    const username = typeof message.username === "string" ? message.username : "";
    const password = typeof message.password === "string" ? message.password : "";
    if (!tabId || !tabUrl.startsWith("https://bcms.live/login") || !username || !password) {
      sendResponse({ ok: false, error: "Blocked: chỉ chạy trên trang https://bcms.live/login" });
      return false;
    }
    chrome.scripting
      .executeScript({
        target: { tabId },
        world: "MAIN",
        args: [username, password],
        func: (userVal, passVal) => {
          const setOne = (el, val) => {
            if (!el) return false;
            try {
              el.focus();
            } catch {
              // ignore
            }
            const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
            const setNative = (v) => {
              if (proto && proto.set) {
                proto.set.call(el, v);
              } else {
                el.value = v;
              }
            };

            // Force React's MAIN-world _valueTracker to detect a real change even under Chrome Autofill!
            const tracker = el._valueTracker;
            setNative("");
            if (tracker && typeof tracker.setValue === "function") {
              tracker.setValue("__zalokc_reset__");
            }
            setNative(val);
            if (tracker && typeof tracker.setValue === "function") {
              tracker.setValue("");
            }

            try {
              el.dispatchEvent(
                new InputEvent("input", {
                  bubbles: true,
                  cancelable: true,
                  inputType: "insertText",
                  data: val,
                })
              );
            } catch {
              el.dispatchEvent(new Event("input", { bubbles: true }));
            }
            el.dispatchEvent(new Event("change", { bubbles: true }));

            // Directly invoke React Fiber's onChange prop so FieldText's 300ms debounced
            // setValue(name, e.target.value, { shouldDirty: true, shouldTouch: true, shouldValidate: true })
            // ALWAYS commits even when Chrome Password Manager pre-filled the same string!
            const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
            if (propsKey && el[propsKey] && typeof el[propsKey].onChange === "function") {
              try {
                el[propsKey].onChange({ target: el, currentTarget: el, type: "change" });
              } catch {
                // ignore
              }
            }
            return true;
          };

          const uEl =
            document.querySelector('form input[name="username"]') ||
            document.querySelector('input[name="username"]');
          const pEl =
            document.querySelector('form input[name="password"]') ||
            document.querySelector('input[name="password"][type="password"]');
          const okU = setOne(uEl, userVal);
          const okP = setOne(pEl, passVal);

          // After FieldText's 300ms debounce commits, fire real blur + onBlur -> trigger(name)
          setTimeout(() => {
            try {
              if (uEl) {
                const uk = Object.keys(uEl).find((k) => k.startsWith("__reactProps$"));
                if (uk && typeof uEl[uk]?.onBlur === "function") uEl[uk].onBlur({ target: uEl });
              }
              if (pEl) {
                pEl.blur();
                const pk = Object.keys(pEl).find((k) => k.startsWith("__reactProps$"));
                if (pk && typeof pEl[pk]?.onBlur === "function") pEl[pk].onBlur({ target: pEl });
              }
            } catch {
              // ignore
            }
          }, 450);

          return {
            ok: okU && okP,
            uValOk: uEl?.value === userVal,
            pValOk: pEl?.value === passVal,
          };
        },
      })
      .then((results) => sendResponse(results?.[0]?.result || { ok: false }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message.type === "SET_BIGO_DATE_WHEEL_MAIN_WORLD") {
    const tabId = sender?.tab?.id;
    const tabUrl = sender?.tab?.url || "";
    const wheelIndex = Number(message.wheelIndex);
    const targetText = String(message.targetText ?? "").trim();
    if (
      !tabId ||
      !tabUrl.startsWith("https://www.bigo.tv/static-fed/reseller/") ||
      !Number.isInteger(wheelIndex) ||
      wheelIndex < 0 ||
      wheelIndex > 2 ||
      !targetText
    ) {
      sendResponse({ ok: false, error: "Invalid Bigo date wheel request" });
      return false;
    }
    chrome.scripting
      .executeScript({
        target: { tabId },
        world: "MAIN",
        args: [wheelIndex, targetText],
        func: (wIdx, wantedText) => {
          const isVisible = (el) => {
            if (!el) return false;
            try {
              const cs = window.getComputedStyle(el);
              if (cs.display === "none" || cs.visibility === "hidden") return false;
              return el.getBoundingClientRect().height >= 40;
            } catch {
              return false;
            }
          };

          const modal =
            [
              document.querySelector("header.select-date .date-picker .picker"),
              ...Array.from(document.querySelectorAll(".picker-panel")),
            ].find((el) => isVisible(el) && el.querySelectorAll(".wheel-wrapper > .wheel").length >= 3) ||
            null;
          if (!modal) return { ok: false, reason: "no_modal" };

          const wheels = Array.from(modal.querySelectorAll(".wheel-wrapper > .wheel"));
          const wheelEl = wheels[wIdx];
          if (!wheelEl) return { ok: false, reason: "no_wheel" };

          const items = Array.from(wheelEl.querySelectorAll("ul.wheel-scroll > li.wheel-item"));
          if (items.length === 0) return { ok: false, reason: "no_items" };

          const targetIdx =
            wantedText === "__LAST__"
              ? items.length - 1
              : items.findIndex((li) => (li.textContent || "").trim() === wantedText);
          if (targetIdx < 0) {
            return {
              ok: false,
              reason: "item_not_found",
              sample: items.slice(0, 5).map((li) => (li.textContent || "").trim()),
            };
          }

          // Strategy 1: Direct BetterScroll instance via Vue 2 component (`vm.wheels[wIdx].wheelTo(targetIdx)`)
          const findBetterScroll = () => {
            const seeds = [
              modal,
              modal.parentElement,
              document.querySelector("header.select-date .date-picker"),
              wheelEl,
              wheelEl.parentElement,
            ].filter(Boolean);
            const visited = new Set();
            const queue = [];
            for (const el of seeds) {
              if (el.__vue__ && !visited.has(el.__vue__)) {
                visited.add(el.__vue__);
                queue.push(el.__vue__);
              }
            }
            let hops = 0;
            while (queue.length > 0 && hops < 40) {
              hops++;
              const vm = queue.shift();
              if (!vm || typeof vm !== "object") continue;
              if (Array.isArray(vm.wheels) && vm.wheels[wIdx] && typeof vm.wheels[wIdx].wheelTo === "function") {
                return { vm, bs: vm.wheels[wIdx] };
              }
              if (
                vm.picker &&
                Array.isArray(vm.picker.wheels) &&
                vm.picker.wheels[wIdx] &&
                typeof vm.picker.wheels[wIdx].wheelTo === "function"
              ) {
                return { vm: vm.picker, bs: vm.picker.wheels[wIdx] };
              }
              if (vm.$parent && !visited.has(vm.$parent)) {
                visited.add(vm.$parent);
                queue.push(vm.$parent);
              }
              if (Array.isArray(vm.$children)) {
                for (const ch of vm.$children) {
                  if (ch && !visited.has(ch)) {
                    visited.add(ch);
                    queue.push(ch);
                  }
                }
              }
            }
            return null;
          };

          const found = findBetterScroll();
          if (found?.bs) {
            try {
              const { vm, bs } = found;
              const prevIdx =
                typeof bs.getSelectedIndex === "function" ? bs.getSelectedIndex() : -1;
              if (prevIdx !== targetIdx) {
                bs.wheelTo(targetIdx);
                // Ensure Vue's `scrollEnd` listener fires immediately so dependent Day wheel rebuilds!
                if (typeof bs.trigger === "function") {
                  bs.trigger("scrollEnd");
                }
              }
              if (Array.isArray(vm.pickerSelectedIndex)) {
                vm.pickerSelectedIndex[wIdx] = targetIdx;
              }
              return {
                ok: true,
                method: "bscroll_wheelTo",
                targetIdx,
                selectedIdx:
                  typeof bs.getSelectedIndex === "function" ? bs.getSelectedIndex() : targetIdx,
                totalItems: items.length,
              };
            } catch {
              // Fall through cleanly to Strategy 2 mouse/pointer tap!
            }
          }

          // Strategy 2: Native Pointer + Mouse event sequence on target li.wheel-item
          const hit = items[targetIdx];
          const rect = hit.getBoundingClientRect();
          const cx = Math.round(rect.left + rect.width / 2);
          const cy = Math.round(rect.top + rect.height / 2);
          const evInit = {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: cx,
            clientY: cy,
            button: 0,
            buttons: 1,
          };
          try {
            if (typeof PointerEvent === "function") {
              hit.dispatchEvent(new PointerEvent("pointerdown", { ...evInit, pointerId: 1, pointerType: "mouse", isPrimary: true }));
            }
            hit.dispatchEvent(new MouseEvent("mousedown", evInit));
            if (typeof PointerEvent === "function") {
              hit.dispatchEvent(new PointerEvent("pointerup", { ...evInit, buttons: 0, pointerId: 1, pointerType: "mouse", isPrimary: true }));
            }
            hit.dispatchEvent(new MouseEvent("mouseup", { ...evInit, buttons: 0 }));
            hit.dispatchEvent(new MouseEvent("click", { ...evInit, buttons: 0 }));
          } catch {
            hit.click();
          }
          return {
            ok: true,
            method: "main_mouse_tap",
            targetIdx,
            totalItems: items.length,
          };
        },
      })
      .then((results) => sendResponse(results?.[0]?.result || { ok: false }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message.type === "CHECK_AND_ATTACH_BCMS") {
    ensureAllBcmsTabsInjected()
      .then((tabs) => {
        void ensureLongPollRunning();
        sendResponse({
          ok: true,
          bcmsTabsCount: tabs.length,
          urls: tabs.map((t) => t.url || ""),
        });
      })
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  return false;
});
