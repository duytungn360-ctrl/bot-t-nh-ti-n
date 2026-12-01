const tokenEl = document.getElementById("token");
const autoApproveEl = document.getElementById("autoApprovePending");
const realtimeHistoryEl = document.getElementById("realtimeHistorySync");
const autoFillEl = document.getElementById("autoFill");
const statusEl = document.getElementById("status");
const btnSave = document.getElementById("btnSave");
const btnBcms = document.getElementById("btnBcms");
const btnOpen = document.getElementById("btnOpen");

function showStatus(msg, ok) {
  statusEl.textContent = msg;
  statusEl.className = ok ? "ok" : "err";
}

chrome.storage.local.get(
  ["bridgeToken", "autoApprovePending", "autoFillTasks", "realtimeHistorySync"],
  (data) => {
    if (typeof data.bridgeToken === "string") tokenEl.value = data.bridgeToken;
    autoApproveEl.checked = data.autoApprovePending !== false;
    realtimeHistoryEl.checked = data.realtimeHistorySync !== false;
    autoFillEl.checked = data.autoFillTasks !== false;
  }
);

btnSave.addEventListener("click", async () => {
  const token = tokenEl.value.trim();
  if (!token) {
    showStatus("Vui lòng dán Bridge Secret Token từ Dashboard.", false);
    return;
  }

  await chrome.storage.local.set({
    bridgeToken: token,
    autoApprovePending: autoApproveEl.checked,
    realtimeHistorySync: realtimeHistoryEl.checked,
    autoFillTasks: autoFillEl.checked,
  });

  chrome.runtime.sendMessage(
    { type: "BRIDGE_API", path: "/api/bcms/ping", method: "GET", token },
    (res) => {
      if (res && res.ok) {
        const d = res.data;
        chrome.runtime.sendMessage({ type: "CHECK_AND_ATTACH_BCMS" }, (attachRes) => {
          const count = attachRes?.bcmsTabsCount || 0;
          if (count > 0) {
            showStatus(
              `✅ Kết nối thành công! Đã gắn vào ${count} tab bcms.live | Zalo: ${d.zaloState} | ${d.pendingTasksCount} lệnh chờ.`,
              true
            );
          } else {
            showStatus(
              `⚠️ Token đúng, nhưng chưa thấy tab bcms.live mở trên Chrome này! Bấm "Mở 2 tab BCMS" rồi đăng nhập.`,
              false
            );
          }
        });
      } else {
        showStatus(`❌ Không kết nối được: ${res?.error || "Sai Token hoặc server chưa chạy"}`, false);
      }
    }
  );
});

btnBcms.addEventListener("click", async () => {
  const existing = await chrome.tabs.query({ url: "https://bcms.live/*" });
  const hasPending = existing.some((t) => (t.url || "").includes("/fund/request-pending"));
  const hasHistory = existing.some((t) => (t.url || "").includes("/fund/history"));
  if (!hasHistory) {
    chrome.tabs.create({ url: "https://bcms.live/fund/history", active: false });
  }
  if (!hasPending) {
    chrome.tabs.create({ url: "https://bcms.live/fund/request-pending", active: true });
  } else if (hasHistory) {
    const pendingTab = existing.find((t) => (t.url || "").includes("/fund/request-pending"));
    if (pendingTab?.id) chrome.tabs.update(pendingTab.id, { active: true });
  }
});

btnOpen.addEventListener("click", () => {
  chrome.tabs.create({ url: "http://localhost:3000" });
});
