/*
 * ZaloKC Secure Content Script for https://www.bigo.tv/static-fed/reseller/*
 *  - Priority 1 (100% Preemptive): Cross-verifies customer bean withdrawal receipts on #/withdrawOrderList
 *    (Bigo ID + exact USD/Beans + Order Time) — NEVER clicks financial payout/approve buttons!
 *  - Priority 2 (Idle-only): Automatically claims "Chờ đánh giá chính thức" orders via
 *    "Từ mình theo dõi" -> "Xác nhận", yielding in <50ms if any withdrawal bill arrives.
 *  - Priority 3 (Idle-only): Scans "Hóa đơn chưa được xác nhận" cards & captures cropped reminders.
 *  - Communicates ONLY with local 127.0.0.1:4000 via background.js with 256-bit X-Bridge-Token.
 */

(() => {
  const SCRIPT_VERSION = "2.8.36";
  const pageLoadedAtMs = Date.now();
  if (window.__zaloKcBigoVersion === SCRIPT_VERSION && chrome?.runtime?.id) return;
  if (typeof window.__zaloKcBigoCleanup === "function") {
    try {
      window.__zaloKcBigoCleanup();
    } catch {
      // ignore
    }
  }
  const stale = document.getElementById("zalokc-bigo-root");
  if (stale) stale.remove();
  window.__zaloKcBigoVersion = SCRIPT_VERSION;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

  function normalizeId(str) {
    return String(str || "")
      .replace(/^bigo\s*id\s*/i, "")
      .replace(/\s+/g, "")
      .trim()
      .toLowerCase();
  }

  function parseUsd(raw) {
    const cleaned = String(raw || "")
      .replace(/[\$＄,\s]/g, "")
      .replace(/[^\d.]/g, "");
    const n = Number(cleaned);
    return Number.isFinite(n) && n > 0 ? Number(n.toFixed(2)) : 0;
  }

  async function waitForCondition(predicate, timeoutMs = 4000, intervalMs = 80) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (predicate()) return true;
      await sleep(intervalMs);
    }
    return Boolean(predicate());
  }

  // ==================== COMPACT FLOATING WIDGET ====================

  let connected = false;
  let collapsed = true;
  let statusText = "Đang kết nối ZaloKC Bot (Rút đậu Bigo)...";
  let statusTone = "neutral";
  let verifyInFlight = false;
  let lastVerifyActivityMs = 0;
  let unconfirmedSweepInFlight = false;
  let unconfirmedSweepAbort = false;
  let lastUnconfirmedSweepAtMs = 0;
  let officialReviewInFlight = false;
  let officialReviewAbort = false;
  let detailRouteIdleSinceMs = 0;
  let portalFiltersDirty = false;
  let activeRechargeFilter = "all";
  let activeConfirmFilter = "all";
  let lastQuickFilterCheckAtMs = 0;
  const UNCONFIRMED_SWEEP_INTERVAL_MS = 150_000; // 2.5 minutes full-system sweep of current month
  const PREV_MONTH_SWEEP_INTERVAL_MS = 6 * 60 * 60_000; // 6 hours between previous-month background sweeps (persisted across F5)
  const PREV_MONTH_SWEEP_STORAGE_KEY = "zalokc_bigo_last_prev_month_sweep_v1";
  let lastPrevMonthSweepMem = { ts: 0, monthKey: "" };
  const IDLE_AFTER_BILL_MS = 15_000; // 15s idle after last withdrawal bill before full sweep
  const STALE_BEFORE_UNCONF_SWEEP_MS = 90_000; // 90s before clean F5 on full sweep
  const IDLE_BEFORE_FOLLOWUP_MS = 3_000; // 3s idle before immediate Tầng 2 confirmations
  const QUICK_FILTER_CHECK_INTERVAL_MS = 20_000; // Every 20s zero-F5 live Bigo filter check for Chưa thanh toán / Không nhận đơn đặt!
  const IDLE_BEFORE_QUICK_FILTER_MS = 5_000; // 5s idle after withdrawal bill before 20s live filter check
  const FOLLOWUP_COOLDOWN_MS = 60 * 60_000;
  const UNPAID_CONFIRM_COOLDOWN_MS = 45_000; // 45s anti-double-click guard for Chưa thanh toán / Không nhận đơn đặt (status flips immediately when confirmed!)
  const RETRY_SHORT_COOLDOWN_MS = 25_000; // Fast 25s retry if a confirm hiccups or Bigo hasn't flipped status yet
  const UNPAID_CONFIRM_MAX_AGE_MS = 45 * 24 * 60 * 60_000;
  const DEFAULT_AUTO_FOLLOWUP_SINCE = "2026-12-02 20:36:00";
  let serverAutoFollowUpSinceStr = DEFAULT_AUTO_FOLLOWUP_SINCE;
  let serverClaimedFollowUpKeys = new Set(); // permanently claimed keys from SQLite (survives F5 & VPS reboots!)
  const locallyAttemptedFollowUpKeys = new Map(); // portalOrderKey -> attemptedAtMs
  const verifiedPortalKeysOnThisPage = new Set(); // guards rapid consecutive same-amount withdrawals on stale DOM!
  const orderQueue = [];
  const handledOrderIds = new Map(); // orderId -> addedAtMs (auto-recovers if stuck >3m!)

  const host = document.createElement("div");
  host.id = "zalokc-bigo-root";
  host.style.cssText =
    "position:fixed;right:16px;bottom:16px;z-index:2147483000;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;";
  const shadow = host.attachShadow({ mode: "open" });

  shadow.innerHTML = `
    <style>
      .pill {
        background: #0f172a; color: #fff; border: 1px solid #334155; border-radius: 999px;
        padding: 8px 14px; font-weight: 700; font-size: 12px; display: flex; align-items: center;
        gap: 8px; cursor: pointer; box-shadow: 0 10px 25px rgba(15,23,42,0.28);
      }
      .card {
        width: 320px; background: #fff; border: 1px solid #cbd5e1; border-radius: 14px;
        box-shadow: 0 16px 36px rgba(15,23,42,0.22); overflow: hidden; color: #0f172a; font-size: 12px;
      }
      .hdr {
        background: #0f172a; color: #fff; padding: 9px 12px; display: flex;
        align-items: center; justify-content: space-between; gap: 8px; font-weight: 700;
      }
      .hdr-left { display: flex; align-items: center; gap: 8px; }
      .dot { width: 9px; height: 9px; border-radius: 999px; background: #94a3b8; }
      .dot.ok { background: #10b981; box-shadow: 0 0 0 3px rgba(16,185,129,0.25); }
      .dot.err { background: #ef4444; }
      .btn-mini {
        background: rgba(255,255,255,0.16); color: #fff; border: none; border-radius: 7px;
        padding: 3px 8px; cursor: pointer; font-size: 11px; font-weight: 600;
      }
      .body { padding: 10px 12px; }
      .status {
        border-radius: 9px; padding: 8px 10px; font-size: 11.5px; line-height: 1.4;
        background: #f1f5f9; color: #334155;
      }
      .status.ok { background: #ecfdf5; color: #065f46; border: 1px solid #a7f3d0; }
      .status.warn { background: #fffbeb; color: #92400e; border: 1px solid #fde68a; }
      .status.err { background: #fef2f2; color: #991b1b; border: 1px solid #fecaca; }
    </style>
    <div id="mount"></div>
  `;
  document.documentElement.appendChild(host);

  function setStatus(msg, tone = "neutral") {
    statusText = msg;
    statusTone = tone;
    render();
  }

  function render() {
    const mount = shadow.getElementById("mount");
    if (!mount) return;
    if (collapsed) {
      mount.innerHTML = `
        <button class="pill" id="btn-open">
          <span class="dot ${connected ? "ok" : "err"}"></span>
          <span>ZaloKC ↔ Bigo v${SCRIPT_VERSION}</span>
        </button>
      `;
      shadow.getElementById("btn-open")?.addEventListener("click", () => {
        collapsed = false;
        render();
      });
      return;
    }

    mount.innerHTML = `
      <div class="card">
        <div class="hdr">
          <div class="hdr-left">
            <span class="dot ${connected ? "ok" : "err"}"></span>
            <span>ZaloKC ↔ bigo.tv <small style="opacity:.7">v${SCRIPT_VERSION}</small></span>
          </div>
          <button class="btn-mini" id="btn-close">Thu gọn</button>
        </div>
        <div class="body">
          <div class="status ${statusTone}">${statusText}</div>
          <div style="font-size:10.5px;color:#64748b;margin-top:8px;text-align:center">
            🔎 Ưu tiên 100% đối chiếu rút đậu • Tự theo dõi đơn chờ duyệt &amp; nhắc xác nhận lúc rảnh
          </div>
        </div>
      </div>
    `;
    shadow.getElementById("btn-close")?.addEventListener("click", () => {
      collapsed = true;
      render();
    });
  }

  // ==================== READ-ONLY CARD PARSER (#/withdrawOrderList) ====================

  function buildPortalOrderKey(card) {
    const cleanId = String(card.bigoId || "").trim().toLowerCase().replace(/\s+/g, "");
    const cleanUsd = Number(card.usdAmount || 0).toFixed(2);
    const cleanTime = String(card.orderTime || "").trim().replace(/\s+/g, " ");
    if (cleanTime) return `${cleanId}|${cleanUsd}|${cleanTime}`;
    return `${cleanId}|${cleanUsd}|beans:${Math.round(Number(card.beansAmount || 0))}`;
  }

  function normalizeStatusText(raw) {
    return String(raw || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/Đ/g, "D")
      .replace(/đ/g, "d")
      .toLowerCase();
  }

  function isOnWithdrawOrderListRoute() {
    const h = String(location.hash || "").toLowerCase();
    return h.includes("withdraworderlist") && !h.includes("withdraworderlistdetail");
  }

  function isOnWithdrawOrderDetailRoute() {
    return String(location.hash || "").toLowerCase().includes("withdraworderlistdetail");
  }

  function isLocallyFollowUpCoolingDown(portalOrderKey, cooldownMs = FOLLOWUP_COOLDOWN_MS) {
    if (!portalOrderKey) return true;
    const ts = locallyAttemptedFollowUpKeys.get(portalOrderKey);
    if (!ts) return false;
    if (Date.now() - ts >= cooldownMs) {
      locallyAttemptedFollowUpKeys.delete(portalOrderKey);
      return false;
    }
    return true;
  }

  function setLocalShortRetryCooldown(key, retryAfterMs = RETRY_SHORT_COOLDOWN_MS, baseCooldownMs = UNPAID_CONFIRM_COOLDOWN_MS) {
    locallyAttemptedFollowUpKeys.set(key, Date.now() - Math.max(0, baseCooldownMs - retryAfterMs));
  }

  function isPortalStatusOfficialReviewText(raw) {
    const norm = normalizeStatusText(raw);
    return (
      norm.includes("cho danh gia chinh thuc") ||
      norm.includes("official review") ||
      norm.includes("awaiting official review")
    );
  }

  function isPortalStatusUnpaidText(raw) {
    const norm = normalizeStatusText(raw);
    return (
      norm.includes("chua thanh toan") ||
      norm.includes("don dat chua nap") ||
      norm.includes("unpaid") ||
      norm.includes("not paid")
    );
  }

  function isPortalStatusUnacceptedText(raw) {
    const norm = normalizeStatusText(raw);
    return (
      norm.includes("khong nhan don dat") ||
      norm.includes("khong nhan don") ||
      norm.includes("chua nhan don dat") ||
      norm.includes("unaccepted") ||
      norm.includes("not accepted")
    );
  }

  function isPortalStatusUnconfirmedText(raw) {
    const norm = normalizeStatusText(raw);
    return (
      norm.includes("hoa don chua duoc xac nhan") ||
      norm.includes("chua duoc xac nhan") ||
      norm.includes("bill not confirmed") ||
      norm.includes("invoice not confirmed") ||
      norm.includes("unconfirmed")
    );
  }

  function isPortalStatusCompletedText(raw) {
    const norm = normalizeStatusText(raw);
    if (!norm || norm.includes("huy") || norm.includes("khong nhan") || norm.includes("tu choi")) {
      return false;
    }
    return (
      norm.includes("hoan thanh") ||
      norm.includes("hoan tat") ||
      norm.includes("da xac nhan") ||
      norm.includes("completed") ||
      norm.includes("confirmed")
    );
  }

  function parseWithdrawCards() {
    const items = Array.from(
      document.querySelectorAll("section#reseller_router_view ul.order-list > li, ul.order-list > li")
    );
    const out = [];
    for (const li of items) {
      const idEl = li.querySelector(".details.line-2 p.id");
      const amountEl = li.querySelector(".details.line-2 p.amount");
      const beansEl = li.querySelector(".details.line-1 p.bean");
      const nameEl = li.querySelector(".details.line-1 .name-row p.name");
      const timeEl = li.querySelector(".footer-box span.time");
      const statusEl = li.querySelector(".footer-box a.action-btn");
      const imgEl = li.querySelector("img");

      const rawIdText = (idEl?.textContent || "").trim();
      const bigoId = rawIdText.replace(/^bigo\s*id\s*/i, "").trim();
      const usdAmount = parseUsd(amountEl?.textContent || "");
      const beansAmount = Number(String(beansEl?.textContent || "").replace(/[^\d]/g, "")) || 0;
      const nickname = (nameEl?.textContent || "").replace(/\s+/g, " ").trim();
      const orderTime = (timeEl?.textContent || "").replace(/\s+/g, " ").trim();
      const portalStatus = (statusEl?.textContent || "").replace(/\s+/g, " ").trim();
      const avatarUrl = (imgEl?.currentSrc || imgEl?.src || "").trim();

      if (!bigoId || usdAmount <= 0) continue;
      const card = {
        cardEl: li,
        bigoId,
        bigoIdNorm: normalizeId(bigoId),
        usdAmount,
        beansAmount,
        nickname,
        orderTime,
        portalStatus,
        avatarUrl,
      };
      card.portalOrderKey = buildPortalOrderKey(card);
      out.push(card);
    }
    return out;
  }

  function ocrConfusableSkeleton(str) {
    return normalizeId(str)
      .replace(/0/g, "o")
      .replace(/[il1]/g, "l")
      .replace(/5/g, "s")
      .replace(/8/g, "b")
      .replace(/2/g, "z");
  }

  function collapseRepeatedChars(str) {
    return String(str || "").replace(/(.)\1+/g, "$1");
  }

  function boundedLevenshtein(a, b, maxDist = 2) {
    const m = a.length;
    const n = b.length;
    if (Math.abs(m - n) > maxDist) return maxDist + 1;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      const curr = [i];
      let rowMin = i;
      for (let j = 1; j <= n; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        const val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
        curr.push(val);
        if (val < rowMin) rowMin = val;
      }
      if (rowMin > maxDist) return maxDist + 1;
      prev = curr;
    }
    return prev[n];
  }

  function pickBestTimeMatch(matches, targetTime) {
    if (matches.length === 0) return null;
    if (matches.length === 1) return matches[0];
    if (targetTime) {
      const exactTime = matches.find((m) => m.orderTime === targetTime);
      if (exactTime) return exactTime;
      const prefix = targetTime.slice(0, 16);
      const nearTime = matches.find((m) => m.orderTime.startsWith(prefix));
      if (nearTime) return nearTime;
    }
    return matches[0];
  }

  function findAllMatchingCards(cards, order) {
    const targetIdNorm = normalizeId(order.bigoId);
    const targetUsd = Number(order.usdAmount);
    const targetBeans = Number(order.beansAmount || 0);
    const targetTime = String(order.orderTime || "").trim();

    // Tier 1: Strict exact match (Bigo ID + exact USD + exact beans if present)
    const exactMatches = cards.filter((c) => {
      if (c.bigoIdNorm !== targetIdNorm) return false;
      if (Math.abs(c.usdAmount - targetUsd) >= 0.01) return false;
      if (targetBeans > 0 && c.beansAmount > 0 && c.beansAmount !== targetBeans) return false;
      return true;
    });
    if (exactMatches.length > 0) {
      return {
        hit: pickBestTimeMatch(exactMatches, targetTime),
        matches: exactMatches,
      };
    }

    // Tier 2: Blurry beans digit typo recovery ONLY (exact Bigo ID + exact USD + exact orderTime OR standard 210 beans/USD)
    const expectedBeans = Math.round(targetUsd * 210);
    const beansTypoMatches = cards.filter((c) => {
      if (c.bigoIdNorm !== targetIdNorm) return false;
      if (Math.abs(c.usdAmount - targetUsd) >= 0.01) return false;
      if (targetTime && c.orderTime === targetTime) return true;
      return c.beansAmount === expectedBeans;
    });
    if (beansTypoMatches.length === 1) {
      return {
        hit: beansTypoMatches[0],
        matches: beansTypoMatches,
      };
    }
    if (beansTypoMatches.length > 1 && targetTime) {
      const exactTimeHit = beansTypoMatches.find((m) => m.orderTime === targetTime);
      if (exactTimeHit) {
        return {
          hit: exactTimeHit,
          matches: beansTypoMatches,
        };
      }
    }

    // Tier 3: Ultra-safe blurry 1-char confusable Bigo ID recovery (0<->O, 1<->l<->I, 5<->S, 8<->B, 2<->Z)
    // Requires ALL 4 strict invariants: exact USD + exact orderTime to the second + identical confusable skeleton + UNIQUE single card!
    if (targetTime.length >= 19 && targetIdNorm.length >= 3) {
      const targetSkel = ocrConfusableSkeleton(targetIdNorm);
      const fuzzyMatches = cards.filter((c) => {
        if (Math.abs(c.usdAmount - targetUsd) >= 0.01) return false;
        if (c.orderTime !== targetTime) return false;
        if (c.bigoIdNorm.length !== targetIdNorm.length) return false;
        return ocrConfusableSkeleton(c.bigoIdNorm) === targetSkel;
      });
      if (fuzzyMatches.length === 1) {
        return {
          hit: fuzzyMatches[0],
          matches: fuzzyMatches,
        };
      }
    }

    // Tier 4A: Repeated-character OCR miscount & minor OCR typo recovery (e.g. "Miu999999999" read as 8 or 10 nines,
    // or "rn"<->"m", missing "_"/"."). Requires ALL 5 ironclad invariants:
    //  1) exact USD (< $0.01)  2) exact orderTime to the second  3) exact beans (when present)
    //  4) identical collapsed repeat skeleton OR confusable edit-distance <= 2  5) UNIQUE single card!
    if (targetTime.length >= 19 && targetIdNorm.length >= 3) {
      const targetSkel = ocrConfusableSkeleton(targetIdNorm);
      const targetCollapsed = collapseRepeatedChars(targetSkel);
      const repeatOrTypoMatches = cards.filter((c) => {
        if (Math.abs(c.usdAmount - targetUsd) >= 0.01) return false;
        if (c.orderTime !== targetTime) return false;
        if (targetBeans > 0 && c.beansAmount > 0 && c.beansAmount !== targetBeans) return false;
        const cardSkel = ocrConfusableSkeleton(c.bigoIdNorm);
        if (collapseRepeatedChars(cardSkel) === targetCollapsed) return true;
        if (Math.min(cardSkel.length, targetSkel.length) >= 4 && boundedLevenshtein(cardSkel, targetSkel, 2) <= 2) {
          return true;
        }
        return false;
      });
      if (repeatOrTypoMatches.length === 1) {
        return {
          hit: repeatOrTypoMatches[0],
          matches: repeatOrTypoMatches,
        };
      }
    }

    // Tier 4B: Repeated-character OCR count off-by-1..2 on cropped bills (no orderTime)
    // Requires: exact USD + exact beans + identical collapsed skeleton + length diff <= 2 + UNIQUE single card!
    if (!targetTime && targetBeans > 0 && targetIdNorm.length >= 5) {
      const targetCollapsed = collapseRepeatedChars(ocrConfusableSkeleton(targetIdNorm));
      const croppedRepeatMatches = cards.filter((c) => {
        if (Math.abs(c.usdAmount - targetUsd) >= 0.01) return false;
        if (c.beansAmount !== targetBeans) return false;
        if (Math.abs(c.bigoIdNorm.length - targetIdNorm.length) > 2) return false;
        return collapseRepeatedChars(ocrConfusableSkeleton(c.bigoIdNorm)) === targetCollapsed;
      });
      if (croppedRepeatMatches.length === 1) {
        return {
          hit: croppedRepeatMatches[0],
          matches: croppedRepeatMatches,
        };
      }
    }

    return { hit: null, matches: [] };
  }

  function parsePortalDateMs(rawTime) {
    const clean = String(rawTime || "").trim();
    if (!clean) return null;
    // Matches "2026-11-28 12:51:22" or "2026/11/28 12:51:22"
    const m = clean.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?/);
    if (!m) return null;
    const ms = new Date(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      Number(m[4]),
      Number(m[5]),
      Number(m[6] || 0)
    ).getTime();
    return Number.isFinite(ms) ? ms : null;
  }

  function isBigoListLoading() {
    const bodyText = (document.querySelector("section#reseller_router_view")?.textContent || "").toLowerCase();
    return Boolean(
      document.querySelector(".van-loading, .mint-spinner, .loading-more, [class*='loading']") &&
        (bodyText.includes("đang tải") || bodyText.includes("loading"))
    );
  }

  function parsePortalFilterDateMs(rawDate, endOfDay = false) {
    const m = String(rawDate || "")
      .trim()
      .match(/^(\d{4})[./-](\d{1,2})[./-](\d{1,2})$/);
    if (!m) return null;
    const ms = new Date(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      endOfDay ? 23 : 0,
      endOfDay ? 59 : 0,
      endOfDay ? 59 : 0
    ).getTime();
    return Number.isFinite(ms) ? ms : null;
  }

  function readPortalDateRange() {
    const spans = Array.from(document.querySelectorAll("header.select-date .date-picker span.date"));
    if (spans.length >= 2) {
      const startText = (spans[0].textContent || "").trim();
      const endText = (spans[1].textContent || "").trim();
      if (startText && endText) {
        return {
          text: `${startText} ~ ${endText}`,
          startText,
          endText,
          startMs: parsePortalFilterDateMs(startText, false),
          endMs: parsePortalFilterDateMs(endText, true),
        };
      }
    }
    const raw = (document.querySelector("header.select-date .date-picker")?.textContent || "")
      .replace(/\s+/g, " ")
      .trim();
    return { text: raw, startText: "", endText: "", startMs: null, endMs: null };
  }

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function getCalendarMonthRange(year, month) {
    const lastDay = new Date(year, month, 0).getDate();
    return {
      year,
      month,
      startDay: 1,
      endDay: lastDay,
      startText: `${year}.${pad2(month)}.01`,
      endText: `${year}.${pad2(month)}.${pad2(lastDay)}`,
    };
  }

  function getCurrentCalendarMonth(nowDate = new Date()) {
    return getCalendarMonthRange(nowDate.getFullYear(), nowDate.getMonth() + 1);
  }

  function getPreviousCalendarMonth(nowDate = new Date()) {
    const y = nowDate.getFullYear();
    const m = nowDate.getMonth() + 1;
    return m === 1 ? getCalendarMonthRange(y - 1, 12) : getCalendarMonthRange(y, m - 1);
  }

  function extractOrderYearMonth(rawOrderTime) {
    const m = String(rawOrderTime || "")
      .trim()
      .match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
    if (!m) return null;
    const year = Number(m[1]);
    const month = Number(m[2]);
    if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) return null;
    return { year, month };
  }

  function isPortalOnMonth(year, month) {
    const range = readPortalDateRange();
    const target = getCalendarMonthRange(year, month);
    return range.startText === target.startText && range.endText === target.endText;
  }

  let lastMonthRestoreReloadMs = 0;

  /**
   * Guaranteed restore back to the FULL current calendar month (e.g. `2026.12.01 ~ 2026.12.31`).
   * Tries smooth wheel switch first; if Bigo ever gets stuck on a previous/partial month,
   * falls back cleanly to reloading `#/withdrawOrderList` (which 100% resets to full current month!).
   */
  async function restorePortalToCurrentMonth(shouldAbort = () => false, { allowReloadFallback = true } = {}) {
    const curMonth = getCurrentCalendarMonth();
    if (isPortalOnMonth(curMonth.year, curMonth.month)) return true;
    if (shouldAbort()) return false;

    const ok = await switchPortalToMonth(curMonth.year, curMonth.month, shouldAbort);
    if (ok && isPortalOnMonth(curMonth.year, curMonth.month)) {
      return true;
    }
    if (shouldAbort()) return false;

    // Second smooth retry after closing any lingering picker/filter overlay
    await closeDatePickerIfOpen().catch(() => undefined);
    await closePortalFilterMenuIfOpen().catch(() => undefined);
    const okRetry = await switchPortalToMonth(curMonth.year, curMonth.month, shouldAbort);
    if (okRetry && isPortalOnMonth(curMonth.year, curMonth.month)) {
      return true;
    }

    // Ironclad fallback: clean F5 resets Bigo directly to full current month (30s anti-loop guard)
    if (allowReloadFallback && !shouldAbort() && Date.now() - lastMonthRestoreReloadMs > 30_000) {
      lastMonthRestoreReloadMs = Date.now();
      setStatus(
        `🔄 Đang tải lại Bigo để đưa lịch về đúng tháng ${pad2(curMonth.month)}/${curMonth.year}...`,
        "warn"
      );
      await sleep(250);
      window.location.reload();
      return false;
    }
    return false;
  }

  function getDatePickerSpans() {
    return Array.from(document.querySelectorAll("header.select-date .date-picker span.date"));
  }

  function isElementVisiblyOpen(el, minHeight = 40) {
    if (!el) return false;
    try {
      const cs = window.getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      return el.getBoundingClientRect().height >= minHeight;
    } catch {
      return false;
    }
  }

  function getOpenDatePickerModal() {
    const candidates = [
      document.querySelector("header.select-date .date-picker .picker"),
      document.querySelector("header.select-date .date-picker.picker > .picker"),
      ...Array.from(document.querySelectorAll(".picker-panel")),
    ];
    for (const el of candidates) {
      if (isElementVisiblyOpen(el, 40) && el.querySelectorAll(".wheel-wrapper > .wheel").length >= 3) {
        return el;
      }
    }
    return null;
  }

  function dispatchRealClick(el) {
    if (!el) return;
    let cx = 0;
    let cy = 0;
    try {
      const r = el.getBoundingClientRect();
      cx = Math.round(r.left + r.width / 2);
      cy = Math.round(r.top + r.height / 2);
    } catch {
      // ignore
    }
    const baseInit = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: cx,
      clientY: cy,
      button: 0,
    };
    try {
      if (typeof PointerEvent === "function") {
        el.dispatchEvent(
          new PointerEvent("pointerdown", {
            ...baseInit,
            buttons: 1,
            pointerId: 1,
            pointerType: "mouse",
            isPrimary: true,
          })
        );
      }
      el.dispatchEvent(new MouseEvent("mousedown", { ...baseInit, buttons: 1 }));
      if (typeof PointerEvent === "function") {
        el.dispatchEvent(
          new PointerEvent("pointerup", {
            ...baseInit,
            buttons: 0,
            pointerId: 1,
            pointerType: "mouse",
            isPrimary: true,
          })
        );
      }
      el.dispatchEvent(new MouseEvent("mouseup", { ...baseInit, buttons: 0 }));
      el.dispatchEvent(new MouseEvent("click", { ...baseInit, buttons: 0 }));
    } catch {
      try {
        el.click();
      } catch {
        // ignore
      }
    }
  }

  function parseElementTranslateY(el) {
    if (!el) return null;
    const raw =
      el.style?.transform ||
      (() => {
        try {
          return window.getComputedStyle(el).transform || "";
        } catch {
          return "";
        }
      })();
    if (!raw || raw === "none") return 0;
    const ty = raw.match(/translateY\(\s*([+-]?\d+(?:\.\d+)?)px\s*\)/i);
    if (ty) return Number(ty[1]);
    const t3d = raw.match(/translate3d\(\s*[^,]+,\s*([+-]?\d+(?:\.\d+)?)px/i);
    if (t3d) return Number(t3d[1]);
    const m3d = raw.match(/matrix3d\(([^)]+)\)/i);
    if (m3d) {
      const parts = m3d[1].split(",").map((s) => Number(s.trim()));
      if (parts.length === 16 && Number.isFinite(parts[13])) return parts[13];
    }
    const m2d = raw.match(/matrix\(([^)]+)\)/i);
    if (m2d) {
      const parts = m2d[1].split(",").map((s) => Number(s.trim()));
      if (parts.length === 6 && Number.isFinite(parts[5])) return parts[5];
    }
    return null;
  }

  function readWheelState(wheelEl) {
    if (!wheelEl) return null;
    const scrollUl = wheelEl.querySelector("ul.wheel-scroll");
    const items = Array.from(wheelEl.querySelectorAll("ul.wheel-scroll > li.wheel-item"));
    if (items.length === 0) return null;

    // BetterScroll rotates the currently selected item to rotateX(0deg) and sets ul translateY(-idx * stepPx)
    let rotateZeroIdx = -1;
    for (let i = 0; i < items.length; i++) {
      const tr = items[i].style?.transform || "";
      if (/rotateX\(\s*-?0(?:\.0+)?deg\s*\)/i.test(tr)) {
        rotateZeroIdx = i;
        break;
      }
    }

    const firstHeight = items[0].offsetHeight || Math.round(items[0].getBoundingClientRect().height) || 64;
    const stepPx = firstHeight >= 24 && firstHeight <= 120 ? firstHeight : 64;
    const translateY = parseElementTranslateY(scrollUl);
    const tyIdx =
      translateY !== null
        ? Math.max(0, Math.min(items.length - 1, Math.round(-translateY / stepPx)))
        : -1;

    const selectedIndex = tyIdx >= 0 ? tyIdx : rotateZeroIdx >= 0 ? rotateZeroIdx : 0;
    const selectedText = (items[selectedIndex]?.textContent || "").trim();
    return {
      scrollUl,
      items,
      stepPx,
      translateY,
      selectedIndex,
      selectedText,
    };
  }

  async function dragBetterScrollWheel(wheelEl, deltaSteps, stepPx) {
    if (!wheelEl || deltaSteps === 0) return;
    const rect = wheelEl.getBoundingClientRect();
    const cx = Math.round(rect.left + rect.width / 2);
    const startY = Math.round(rect.top + rect.height / 2);
    // Moving to a LOWER index (e.g. Month 12 -> 11, deltaSteps = -1) means dragging DOWN (+stepPx).
    // Moving to a HIGHER index (e.g. Day 1 -> 30, deltaSteps = +29) means dragging UP (-29 * stepPx).
    const totalDy = -deltaSteps * stepPx;
    const steps = Math.min(12, Math.max(4, Math.ceil(Math.abs(deltaSteps) / 3) + 3));

    const fire = (type, y, buttons) => {
      const init = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: cx,
        clientY: Math.round(y),
        button: 0,
        buttons,
      };
      if (typeof PointerEvent === "function") {
        const pType =
          type === "mousedown" ? "pointerdown" : type === "mousemove" ? "pointermove" : "pointerup";
        wheelEl.dispatchEvent(
          new PointerEvent(pType, { ...init, pointerId: 1, pointerType: "mouse", isPrimary: true })
        );
      }
      wheelEl.dispatchEvent(new MouseEvent(type, init));
    };

    fire("mousedown", startY, 1);
    for (let s = 1; s <= steps; s++) {
      await sleep(22);
      fire("mousemove", startY + (totalDy * s) / steps, 1);
    }
    await sleep(28);
    fire("mouseup", startY + totalDy, 0);
  }

  async function selectDateWheelValue(wheelIndex, targetText, shouldAbort = () => false) {
    const getWheelAndTarget = () => {
      const modal = getOpenDatePickerModal();
      if (!modal) return null;
      const wheels = Array.from(modal.querySelectorAll(".wheel-wrapper > .wheel"));
      const wheel = wheels[wheelIndex];
      const state = readWheelState(wheel);
      if (!wheel || !state) return null;
      const targetIdx =
        targetText === "__LAST__"
          ? state.items.length - 1
          : state.items.findIndex((li) => (li.textContent || "").trim() === String(targetText));
      if (targetIdx < 0) return null;
      return { wheel, state, targetIdx };
    };

    const initial = getWheelAndTarget();
    if (!initial || shouldAbort()) return false;
    if (initial.state.selectedIndex === initial.targetIdx) {
      return true;
    }

    const isLanded = () => {
      const cur = getWheelAndTarget();
      return Boolean(cur && cur.state.selectedIndex === cur.targetIdx);
    };

    // Layer 1 (Primary): MAIN-world BetterScroll `wheelTo(targetIdx)` + `trigger('scrollEnd')`
    try {
      await sendBg({
        type: "SET_BIGO_DATE_WHEEL_MAIN_WORLD",
        wheelIndex,
        targetText: String(targetText),
      });
    } catch {
      // fall through cleanly to Layer 2
    }
    if (await waitForCondition(() => isLanded() || shouldAbort(), 500, 40)) {
      return !shouldAbort();
    }

    // Layer 2 (Fallback): Real pointer + mouse tap directly on target li.wheel-item
    const snap2 = getWheelAndTarget();
    if (!snap2 || shouldAbort()) return false;
    dispatchRealClick(snap2.state.items[snap2.targetIdx]);
    if (await waitForCondition(() => isLanded() || shouldAbort(), 500, 40)) {
      return !shouldAbort();
    }

    // Layer 3 (Guaranteed Fallback): Smooth BetterScroll vertical drag by exact pixel offset
    for (let dragTry = 0; dragTry < 2 && !shouldAbort(); dragTry++) {
      const snap3 = getWheelAndTarget();
      if (!snap3) return false;
      if (snap3.state.selectedIndex === snap3.targetIdx) return true;
      await dragBetterScrollWheel(
        snap3.wheel,
        snap3.targetIdx - snap3.state.selectedIndex,
        snap3.state.stepPx
      );
      if (await waitForCondition(() => isLanded() || shouldAbort(), 600, 45)) {
        return !shouldAbort();
      }
    }

    return isLanded() && !shouldAbort();
  }

  async function closeDatePickerIfOpen() {
    const modal = getOpenDatePickerModal();
    if (!modal) return;
    const cancelBtn = modal.querySelector(".picker-choose > span.cancel, span.cancel");
    if (cancelBtn) {
      dispatchRealClick(cancelBtn);
      await waitForCondition(() => !getOpenDatePickerModal(), 1500, 50);
    }
  }

  async function pickSingleDateWheel(spanIndex, year, month, day, shouldAbort = () => false) {
    const expectedText = `${year}.${pad2(month)}.${pad2(day)}`;
    const expectedMonthPrefix = `${year}.${pad2(month)}.`;

    for (let attempt = 0; attempt < 2; attempt++) {
      const spans = getDatePickerSpans();
      if (spans.length < 2) return false;
      if ((spans[spanIndex].textContent || "").trim() === expectedText) return true;
      if (shouldAbort()) return false;

      await closeDatePickerIfOpen();
      dispatchRealClick(spans[spanIndex]);

      const opened = await waitForCondition(
        () => Boolean(getOpenDatePickerModal()) || shouldAbort(),
        2200,
        50
      );
      if (!opened || shouldAbort()) {
        await closeDatePickerIfOpen();
        return false;
      }
      await sleep(160);

      // 1. Select Year (wheel 0) — and wait for Month column to rebuild across year rollovers
      //    (e.g. Jan 2027 only shows month ["1"] until Year flips to 2026 -> rebuilds ["1".."12"]!)
      const okYear = await selectDateWheelValue(0, String(year), shouldAbort);
      if (!okYear || shouldAbort()) {
        await closeDatePickerIfOpen();
        if (shouldAbort()) return false;
        continue;
      }
      await waitForCondition(() => {
        if (shouldAbort()) return true;
        const m = getOpenDatePickerModal();
        const monthWheel = m ? m.querySelectorAll(".wheel-wrapper > .wheel")[1] : null;
        if (!monthWheel) return false;
        return Array.from(monthWheel.querySelectorAll("ul.wheel-scroll > li.wheel-item")).some(
          (li) => (li.textContent || "").trim() === String(month)
        );
      }, 1500, 60);
      await sleep(180);
      if (shouldAbort()) {
        await closeDatePickerIfOpen();
        return false;
      }

      // Record Day wheel length BEFORE changing month so we detect Vue rebuilding valid days (e.g. 3 -> 30)
      const beforeDayCount = (() => {
        const m = getOpenDatePickerModal();
        const w = m ? m.querySelectorAll(".wheel-wrapper > .wheel")[2] : null;
        return w ? w.querySelectorAll("ul.wheel-scroll > li.wheel-item").length : 0;
      })();

      // 2. Select Month (wheel 1: "1".."12")
      const okMonth = await selectDateWheelValue(1, String(month), shouldAbort);
      if (!okMonth || shouldAbort()) {
        await closeDatePickerIfOpen();
        if (shouldAbort()) return false;
        continue;
      }

      // Wait for Day column to regenerate for the newly picked month (e.g. Dec 3 days -> Nov 30 days!)
      await waitForCondition(() => {
        if (shouldAbort()) return true;
        const m = getOpenDatePickerModal();
        const dayWheel = m ? m.querySelectorAll(".wheel-wrapper > .wheel")[2] : null;
        if (!dayWheel) return false;
        const dayItems = Array.from(dayWheel.querySelectorAll("ul.wheel-scroll > li.wheel-item"));
        return (
          dayItems.some((li) => (li.textContent || "").trim() === String(day)) ||
          (dayItems.length > 0 && dayItems.length !== beforeDayCount)
        );
      }, 1500, 60);
      await sleep(180);
      if (shouldAbort()) {
        await closeDatePickerIfOpen();
        return false;
      }

      // 3. Select Day (wheel 2: exact day if available, else last available day of that month!)
      const hasExactDay = (() => {
        const m = getOpenDatePickerModal();
        const dayWheel = m ? m.querySelectorAll(".wheel-wrapper > .wheel")[2] : null;
        if (!dayWheel) return false;
        return Array.from(dayWheel.querySelectorAll("ul.wheel-scroll > li.wheel-item")).some(
          (li) => (li.textContent || "").trim() === String(day)
        );
      })();
      const okDay = await selectDateWheelValue(
        2,
        hasExactDay ? String(day) : "__LAST__",
        shouldAbort
      );
      if (!okDay || shouldAbort()) {
        await closeDatePickerIfOpen();
        if (shouldAbort()) return false;
        continue;
      }
      await sleep(180);

      // 4. Confirm ("Xác nhận") and strictly verify header span text updated!
      const modal = getOpenDatePickerModal();
      const confirmBtn = modal?.querySelector(".picker-choose > span.confirm, span.confirm");
      if (!confirmBtn) {
        await closeDatePickerIfOpen();
        continue;
      }
      dispatchRealClick(confirmBtn);
      await waitForCondition(() => !getOpenDatePickerModal() || shouldAbort(), 2500, 60);
      if (shouldAbort()) return false;

      const headerUpdated = await waitForCondition(() => {
        const curSpans = getDatePickerSpans();
        const txt = (curSpans[spanIndex]?.textContent || "").trim();
        return txt === expectedText || (!hasExactDay && txt.startsWith(expectedMonthPrefix));
      }, 2000, 60);
      await sleep(220);

      if (headerUpdated) {
        return true;
      }
    }
    return false;
  }

  /**
   * Programmatically switches bigo.tv's BetterScroll wheel date filter to a full calendar month
   * (Start Date first, then End Date, respecting Bigo's 1-month auto-clamp rules) and waits cleanly
   * for Step 2's POST .../act58588/agentWithdrawList reload to finish!
   */
  async function switchPortalToMonth(year, month, shouldAbort = () => false) {
    if (isPortalOnMonth(year, month)) return true;
    const target = getCalendarMonthRange(year, month);
    const targetCardPrefix = `${target.year}-${pad2(target.month)}-`;
    setStatus(`📅 Đang chuyển lịch Bigo sang tháng ${pad2(month)}/${year}...`, "warn");

    // Step 1: Set Start Date FIRST (Bigo auto-clamps End Date to max 1-month window!)
    const okStart = await pickSingleDateWheel(
      0,
      target.year,
      target.month,
      target.startDay,
      shouldAbort
    );
    if (!okStart || shouldAbort()) {
      if (!shouldAbort()) {
        setStatus(`⚠️ Không chọn được ngày bắt đầu ${target.startText} trên Bigo`, "warn");
      }
      return false;
    }
    if (isBigoListLoading()) {
      await waitForCondition(() => !isBigoListLoading() || shouldAbort(), 3000, 80);
    }
    await sleep(320);
    if (shouldAbort()) return false;

    // Capture signature RIGHT BEFORE Step 2 so Step 1's list change doesn't fake Step 2 completion!
    const beforeEndCards = parseWithdrawCards();
    const beforeEndSig = `${beforeEndCards.length}|${beforeEndCards[0]?.portalOrderKey || ""}|${beforeEndCards[0]?.orderTime || ""}`;

    // Step 2: Set End Date SECOND (e.g. 2026.11.30 or 2026.12.31)
    const okEnd = await pickSingleDateWheel(
      1,
      target.year,
      target.month,
      target.endDay,
      shouldAbort
    );
    if (!okEnd || shouldAbort()) {
      if (!shouldAbort()) {
        setStatus(`⚠️ Không chọn được ngày kết thúc ${target.endText} trên Bigo`, "warn");
      }
      return false;
    }

    // Wait cleanly for Step 2's POST .../act58588/agentWithdrawList response to render the target month!
    await waitForCondition(() => {
      if (shouldAbort()) return true;
      if (isBigoListLoading()) return false;
      const curCards = parseWithdrawCards();
      const curSig = `${curCards.length}|${curCards[0]?.portalOrderKey || ""}|${curCards[0]?.orderTime || ""}`;
      const topMatchesMonth = Boolean(
        curCards[0]?.orderTime && curCards[0].orderTime.startsWith(targetCardPrefix)
      );
      return curSig !== beforeEndSig || topMatchesMonth;
    }, 5000, 100);
    if (isBigoListLoading()) {
      await waitForCondition(() => !isBigoListLoading() || shouldAbort(), 3000, 100);
    }
    await sleep(320);
    scrollToPosition(0);

    const switchedOk = isPortalOnMonth(year, month);
    if (switchedOk) {
      const range = readPortalDateRange();
      setStatus(`📅 Đã chuyển lịch Bigo sang tháng ${pad2(month)}/${year} (${range.text})`, "ok");
    }
    return switchedOk;
  }

  // ==================== NATIVE BIGO STATUS FILTER DROPDOWNS ====================
  // Exact verified DOM on #/withdrawOrderList:
  //   Menu 0 ("Trạng thái nạp"): Toàn bộ | Không nhận đơn đặt | Đã thanh toán | Chưa thanh toán | Đã hủy
  //   Menu 1 ("Xác nhận trạng thái đơn hàng"): Toàn bộ | Hóa đơn chưa được xác nhận | Đã xác nhận thanh toán
  // Note: Header trigger text stays unchanged when filtered; active option is marked via li.item-flex.active!

  function getPortalFilterTriggers() {
    return Array.from(
      document.querySelectorAll(
        "article.select-order-type header.display-box > span, article.selector-wrapper.select-order-type header.display-box > span"
      )
    );
  }

  function getOpenPortalFilterModal() {
    const modal = document.querySelector(
      "article.select-order-type article.modal-container, article.selector-wrapper.select-order-type article.modal-container"
    );
    if (!modal) return null;
    try {
      const cs = window.getComputedStyle(modal);
      if (cs.display === "none" || cs.visibility === "hidden") return null;
      if (modal.getBoundingClientRect().height < 20) return null;
    } catch {
      return null;
    }
    return modal;
  }

  async function closePortalFilterMenuIfOpen() {
    const modal = getOpenPortalFilterModal();
    if (!modal) return;
    const mask = document.querySelector(
      "article.select-order-type div.mask, article.selector-wrapper.select-order-type div.mask"
    );
    if (mask) {
      try {
        mask.click();
      } catch {
        // ignore
      }
      if (await waitForCondition(() => !getOpenPortalFilterModal(), 1200, 50)) return;
    }
    const triggers = getPortalFilterTriggers();
    if (triggers[0]) {
      try {
        triggers[0].click();
      } catch {
        // ignore
      }
      await waitForCondition(() => !getOpenPortalFilterModal(), 1000, 50);
    }
  }

  async function selectPortalStatusFilter(menuIndex, optionMatcher, { isAll = false } = {}, shouldAbort = () => false) {
    if (shouldAbort()) return { ok: false, aborted: true };
    await closePortalFilterMenuIfOpen();
    if (shouldAbort()) return { ok: false, aborted: true };

    const triggers = getPortalFilterTriggers();
    const trigger = triggers[menuIndex];
    if (!trigger) return { ok: false, reason: "no_trigger" };

    const clickTarget = trigger.querySelector(".text") || trigger;
    clickTarget.click();

    const opened = await waitForCondition(
      () =>
        shouldAbort() ||
        Boolean(
          getOpenPortalFilterModal()?.querySelectorAll("li.item-flex").length
        ),
      2000,
      50
    );
    if (!opened || shouldAbort()) {
      await closePortalFilterMenuIfOpen();
      return { ok: false, aborted: shouldAbort(), reason: "open_failed" };
    }

    const modal = getOpenPortalFilterModal();
    const items = modal ? Array.from(modal.querySelectorAll("li.item-flex")) : [];
    const targetItem = items.find((li) =>
      optionMatcher(normalizeStatusText(li.textContent || "").trim())
    );
    if (!targetItem) {
      await closePortalFilterMenuIfOpen();
      return { ok: false, reason: "option_not_found" };
    }

    // Already selected -> close cleanly with zero unnecessary API reload!
    if (targetItem.classList.contains("active")) {
      await closePortalFilterMenuIfOpen();
      return { ok: true, changed: false };
    }

    const beforeCards = parseWithdrawCards();
    const beforeSig = `${beforeCards.length}|${beforeCards[0]?.portalOrderKey || ""}|${beforeCards[0]?.portalStatus || ""}`;
    if (!isAll) {
      portalFiltersDirty = true;
    }

    targetItem.click();
    await waitForCondition(() => !getOpenPortalFilterModal() || shouldAbort(), 1500, 50);
    if (shouldAbort()) {
      await closePortalFilterMenuIfOpen();
      return { ok: false, aborted: true };
    }

    // Wait cleanly for Vue/API list update (also handles 0-card -> 0-card transitions smoothly!)
    const changed = await waitForCondition(() => {
      if (shouldAbort()) return true;
      const cur = parseWithdrawCards();
      const curSig = `${cur.length}|${cur[0]?.portalOrderKey || ""}|${cur[0]?.portalStatus || ""}`;
      return curSig !== beforeSig && !isBigoListLoading();
    }, 1800, 60);
    if (!changed && !shouldAbort()) {
      await sleep(140);
    }
    if (isBigoListLoading() && !shouldAbort()) {
      await waitForCondition(() => !isBigoListLoading() || shouldAbort(), 2500, 60);
    }
    await sleep(80);
    scrollToPosition(0);
    return { ok: !shouldAbort(), changed: true };
  }

  const MATCH_FILTER_ALL = (t) => t === "toan bo" || t === "tat ca" || t === "all";
  const MATCH_FILTER_UNPAID = (t) => t.includes("chua thanh toan") || t === "unpaid";
  const MATCH_FILTER_UNACCEPTED = (t) =>
    t.includes("khong nhan don dat") || t.includes("khong nhan don") || t.includes("unaccepted");
  const MATCH_FILTER_UNCONFIRMED = (t) =>
    t.includes("hoa don chua duoc xac nhan") || t.includes("chua duoc xac nhan") || t.includes("unconfirmed");

  async function applyPortalStatusFilters({ recharge = "all", confirm = "all" } = {}, shouldAbort = () => false) {
    if (shouldAbort()) return false;
    // Only reset the opposing menu when it is actually non-"all" (skips redundant dropdown roundtrips!)
    if (recharge !== "all") {
      if (activeConfirmFilter !== "all") {
        const r2 = await selectPortalStatusFilter(1, MATCH_FILTER_ALL, { isAll: true }, shouldAbort);
        if (!r2.ok) return false;
        activeConfirmFilter = "all";
      }
      const matcher = recharge === "unaccepted" ? MATCH_FILTER_UNACCEPTED : MATCH_FILTER_UNPAID;
      const r1 = await selectPortalStatusFilter(0, matcher, { isAll: false }, shouldAbort);
      if (r1.ok) {
        activeRechargeFilter = recharge;
        portalFiltersDirty = true;
      }
      return Boolean(r1.ok);
    }
    if (confirm !== "all") {
      if (activeRechargeFilter !== "all") {
        const r1 = await selectPortalStatusFilter(0, MATCH_FILTER_ALL, { isAll: true }, shouldAbort);
        if (!r1.ok) return false;
        activeRechargeFilter = "all";
      }
      const r2 = await selectPortalStatusFilter(1, MATCH_FILTER_UNCONFIRMED, { isAll: false }, shouldAbort);
      if (r2.ok) {
        activeConfirmFilter = confirm;
        portalFiltersDirty = true;
      }
      return Boolean(r2.ok);
    }
    // Reset only whichever menu(s) are currently dirty back to "Toàn bộ"
    if (activeRechargeFilter !== "all" || portalFiltersDirty) {
      const r1 = await selectPortalStatusFilter(0, MATCH_FILTER_ALL, { isAll: true }, shouldAbort);
      if (!r1.ok) return false;
      activeRechargeFilter = "all";
    }
    if (activeConfirmFilter !== "all") {
      const r2 = await selectPortalStatusFilter(1, MATCH_FILTER_ALL, { isAll: true }, shouldAbort);
      if (!r2.ok) return false;
      activeConfirmFilter = "all";
    }
    portalFiltersDirty = false;
    return true;
  }

  function hasNonDefaultPortalFilterInDom() {
    const triggers = getPortalFilterTriggers();
    if (triggers.length < 2) return false;
    const t0 = normalizeStatusText(triggers[0]?.textContent || "");
    const t1 = normalizeStatusText(triggers[1]?.textContent || "");
    const t0Default = !t0 || t0.includes("trang thai nap") || t0.includes("toan bo") || t0.includes("all");
    const t1Default =
      !t1 || t1.includes("xac nhan trang thai") || t1.includes("toan bo") || t1.includes("all");
    return !t0Default || !t1Default;
  }

  async function resetPortalFiltersToAll(shouldAbort = () => false) {
    await closePortalFilterMenuIfOpen();
    const domDirty = hasNonDefaultPortalFilterInDom();
    if (domDirty) {
      portalFiltersDirty = true;
      activeRechargeFilter = "unknown";
      activeConfirmFilter = "unknown";
    }
    if (!portalFiltersDirty && activeRechargeFilter === "all" && activeConfirmFilter === "all") return true;
    return applyPortalStatusFilters({ recharge: "all", confirm: "all" }, shouldAbort);
  }

  function getCurrentScrollY() {
    return Math.max(
      window.scrollY || 0,
      window.pageYOffset || 0,
      document.scrollingElement?.scrollTop || 0,
      document.documentElement?.scrollTop || 0,
      document.body?.scrollTop || 0
    );
  }

  function computeTrueScrollBottom() {
    const scroller = document.scrollingElement || document.documentElement || document.body;
    const docEl = document.documentElement;
    const body = document.body;
    const curY = getCurrentScrollY();
    const routerView = document.querySelector("section#reseller_router_view");
    const listEl =
      document.querySelector("section#reseller_router_view ul.scroll-view.order-list") ||
      document.querySelector("ul.order-list");
    const routerBottom = routerView ? Math.ceil(routerView.getBoundingClientRect().bottom + curY) : 0;
    const listBottom = listEl ? Math.ceil(listEl.getBoundingClientRect().bottom + curY) : 0;
    return Math.max(
      scroller?.scrollHeight || 0,
      docEl?.scrollHeight || 0,
      body?.scrollHeight || 0,
      routerBottom,
      listBottom
    );
  }

  function scrollToPosition(targetY) {
    const y = Math.max(0, Math.round(targetY));
    const scroller = document.scrollingElement || document.documentElement || document.body;
    if (scroller) scroller.scrollTop = y;
    if (document.documentElement) document.documentElement.scrollTop = y;
    if (document.body) document.body.scrollTop = y;
    try {
      window.scrollTo({ top: y, left: 0, behavior: "instant" });
    } catch {
      window.scrollTo(0, y);
    }
  }

  function scrollScrollableAncestorsToBottom() {
    const listEl =
      document.querySelector("section#reseller_router_view ul.scroll-view.order-list") ||
      document.querySelector("ul.order-list");
    let el = listEl;
    while (el && el !== document.documentElement) {
      try {
        const cs = window.getComputedStyle(el);
        const oy = cs?.overflowY || "";
        if (
          (oy === "auto" || oy === "scroll" || oy === "overlay") &&
          el.scrollHeight > el.clientHeight + 8
        ) {
          el.scrollTop = el.scrollHeight;
          el.dispatchEvent(new Event("scroll", { bubbles: true }));
        }
      } catch {
        // ignore
      }
      el = el.parentElement;
    }
  }

  function dispatchScrollSignals() {
    const scroller = document.scrollingElement || document.documentElement;
    const listEl =
      document.querySelector("section#reseller_router_view ul.scroll-view.order-list") ||
      document.querySelector("ul.order-list");
    window.dispatchEvent(new Event("scroll"));
    document.dispatchEvent(new Event("scroll"));
    if (scroller) scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    try {
      const wheelEvt = new WheelEvent("wheel", {
        deltaY: 500,
        deltaMode: 0,
        bubbles: true,
        cancelable: true,
      });
      (listEl || document.body || window).dispatchEvent(wheelEvt);
    } catch {
      // ignore if WheelEvent unsupported
    }
  }

  /**
   * Scrolls cleanly to the TRUE bottom (0px remaining!) so Vue's infinite-scroll threshold
   * always fires POST .../act58588/agentWithdrawList.
   * CRITICAL: NEVER call lastLi.scrollIntoView({ block: "end" }) afterwards — bigo.tv has ~47px
   * bottom padding below the last <li>, so block:"end" pulls scrollY BACK UP out of the bottom trigger zone!
   */
  async function triggerWindowScrollBottom() {
    const maxH = computeTrueScrollBottom();
    scrollToPosition(maxH + 600);
    scrollScrollableAncestorsToBottom();
    // Let Chrome's native scroll frame settle at exact bottom before dispatching fallback signals
    await sleep(60);
    dispatchScrollSignals();
  }

  async function scanAndScrollForOrder(order, options = { allowScrollOld: true }) {
    const dateRange = readPortalDateRange();

    // 1. Immediate scan of currently rendered cards
    let cards = parseWithdrawCards();
    let matchResult = findAllMatchingCards(cards, order);
    if (matchResult.hit) {
      return {
        hit: matchResult.hit,
        matches: matchResult.matches,
        needsReloadFirst: false,
        scannedCount: cards.length,
        newestTime: cards[0]?.orderTime || "",
        oldestTime: cards[cards.length - 1]?.orderTime || "",
        dateRange: dateRange.text,
        outsideDateRange: false,
        finalScrollY: Math.round(getCurrentScrollY()),
        maxScrollH: Math.round(computeTrueScrollBottom()),
        wasHidden: Boolean(document.hidden),
      };
    }

    const targetTimeMs = parsePortalDateMs(order.orderTime);
    const newestCardMs = cards.length > 0 ? parsePortalDateMs(cards[0].orderTime) : null;

    // Fast path ONLY for genuinely brand-new orders (< 15 min old & strictly newer than top card)
    const isRecentOrder =
      targetTimeMs !== null && Math.abs(Date.now() - targetTimeMs) < 15 * 60_000;
    if (
      !options.allowScrollOld ||
      (isRecentOrder && targetTimeMs !== null && newestCardMs !== null && targetTimeMs > newestCardMs + 30_000)
    ) {
      return {
        hit: null,
        matches: [],
        needsReloadFirst: true,
        scannedCount: cards.length,
        newestTime: cards[0]?.orderTime || "",
        oldestTime: cards[cards.length - 1]?.orderTime || "",
        dateRange: dateRange.text,
        outsideDateRange: false,
        finalScrollY: Math.round(getCurrentScrollY()),
        maxScrollH: Math.round(computeTrueScrollBottom()),
        wasHidden: Boolean(document.hidden),
      };
    }

    // 2. Reliable deep infinite-scroll for older orders (10 items per batch from /act58588/agentWithdrawList):
    //    - Scrolls strictly to TRUE bottom (0px remaining) without pulling back up to last <li>.
    //    - Uses 48-hour early-stop margin so global timezones (UTC-12..UTC+14) never stop early.
    //    - If tab is hidden (background tab on VPS) and silent scroll stalls, briefly foregrounds bigo.tv
    //      so Chrome's rendering/scroll pipeline fires cleanly, then restores the previous tab immediately!
    let stagnantSteps = 0;
    let tempActivatedPrevTabId = null;

    try {
      for (let step = 0; step < 150; step++) {
        // Early-stop check BEFORE scrolling further once oldest card is > 48 hours earlier than bill timestamp
        if (targetTimeMs !== null && cards.length > 0) {
          const oldestCardMs = parsePortalDateMs(cards[cards.length - 1].orderTime);
          if (oldestCardMs !== null && oldestCardMs < targetTimeMs - 48 * 60 * 60 * 1000) {
            break;
          }
        }

        const prevCount = cards.length;

        if (stagnantSteps === 1) {
          // Recovery 1: Nudge up 450px to reset Vue's scroll-direction tracker, then glide cleanly into bottom
          const curY = getCurrentScrollY();
          scrollToPosition(Math.max(0, curY - 450));
          dispatchScrollSignals();
          await sleep(180);
          const nearBottom = Math.max(0, computeTrueScrollBottom() - window.innerHeight - 140);
          scrollToPosition(nearBottom);
          await sleep(70);
          await triggerWindowScrollBottom();
        } else if (stagnantSteps === 2) {
          // Recovery 2: If tab is hidden in background (Chrome throttles rAF/scroll!), briefly foreground it
          if (document.hidden && tempActivatedPrevTabId === null) {
            const actRes = await sendBg({ type: "ACTIVATE_BIGO_TAB_TEMP" });
            if (actRes?.ok && actRes.activated && actRes.previousTabId) {
              tempActivatedPrevTabId = actRes.previousTabId;
              await sleep(220);
            }
          }
          const curY = getCurrentScrollY();
          scrollToPosition(Math.max(0, curY - 550));
          dispatchScrollSignals();
          await sleep(180);
          await triggerWindowScrollBottom();
        } else if (stagnantSteps >= 3) {
          // Recovery 3: Extra settle pause for peak-hour API jitter + deep upward nudge
          await sleep(700);
          const curY = getCurrentScrollY();
          scrollToPosition(Math.max(0, curY - 500));
          dispatchScrollSignals();
          await sleep(160);
          await triggerWindowScrollBottom();
        } else {
          await triggerWindowScrollBottom();
        }

        // Patient reactive wait (up to 4,500ms per API batch, exits immediately in ~200-400ms on DOM append!)
        const grew = await waitForCondition(
          () => parseWithdrawCards().length > prevCount,
          4500,
          80
        );
        cards = parseWithdrawCards();
        matchResult = findAllMatchingCards(cards, order);
        if (matchResult.hit) {
          return {
            hit: matchResult.hit,
            matches: matchResult.matches,
            needsReloadFirst: false,
            scannedCount: cards.length,
            newestTime: cards[0]?.orderTime || "",
            oldestTime: cards[cards.length - 1]?.orderTime || "",
            dateRange: dateRange.text,
            outsideDateRange: false,
            finalScrollY: Math.round(getCurrentScrollY()),
            maxScrollH: Math.round(computeTrueScrollBottom()),
            wasHidden: Boolean(document.hidden),
          };
        }

        if (grew && cards.length > prevCount) {
          stagnantSteps = 0;
          const oldestLabel = cards[cards.length - 1]?.orderTime || "";
          setStatus(
            `🔎 Đang cuộn tìm #${order.shortCode} (${order.bigoId}) — đã quét ${cards.length} đơn (tới ${oldestLabel})...`,
            "warn"
          );
          continue;
        }

        if (isBigoListLoading()) {
          await waitForCondition(
            () => parseWithdrawCards().length > prevCount || !isBigoListLoading(),
            3500,
            100
          );
          cards = parseWithdrawCards();
          matchResult = findAllMatchingCards(cards, order);
          if (matchResult.hit) {
            return {
              hit: matchResult.hit,
              matches: matchResult.matches,
              needsReloadFirst: false,
              scannedCount: cards.length,
              newestTime: cards[0]?.orderTime || "",
              oldestTime: cards[cards.length - 1]?.orderTime || "",
              dateRange: dateRange.text,
              outsideDateRange: false,
              finalScrollY: Math.round(getCurrentScrollY()),
              maxScrollH: Math.round(computeTrueScrollBottom()),
              wasHidden: Boolean(document.hidden),
            };
          }
        }

        if (cards.length === prevCount) {
          stagnantSteps += 1;
          if (stagnantSteps >= 4) break;
        } else {
          stagnantSteps = 0;
        }
      }
    } finally {
      if (tempActivatedPrevTabId !== null) {
        await sendBg({ type: "RESTORE_PREVIOUS_TAB", tabId: tempActivatedPrevTabId });
      }
    }

    const scannedCount = cards.length;
    const newestTime = cards[0]?.orderTime || "";
    const oldestTime = cards[cards.length - 1]?.orderTime || "";
    const finalScrollY = Math.round(getCurrentScrollY());
    const maxScrollH = Math.round(computeTrueScrollBottom());
    const outsideDateRange = Boolean(
      targetTimeMs !== null &&
        ((dateRange.startMs !== null && targetTimeMs < dateRange.startMs - 24 * 60 * 60 * 1000) ||
          (dateRange.endMs !== null && targetTimeMs > dateRange.endMs + 24 * 60 * 60 * 1000))
    );

    // Reset scroll back to top cleanly ONLY when burst queue is empty (preserves scrolled cards for queued older bills!)
    if (orderQueue.length === 0) {
      scrollToPosition(0);
    }

    return {
      hit: null,
      matches: [],
      needsReloadFirst: false,
      scannedCount,
      newestTime,
      oldestTime,
      dateRange: dateRange.text,
      outsideDateRange,
      finalScrollY,
      maxScrollH,
      wasHidden: Boolean(document.hidden),
    };
  }

  function getOrderReloadPolicy(order) {
    const orderCreatedMs = order.createdAt ? new Date(order.createdAt).getTime() : 0;
    const billTimeMs = parsePortalDateMs(order.orderTime);
    // Brand-new orders (< 15 min old or missing timestamp) get up to 4 progressive reload checks
    // (0.4s -> 2.0s -> 4.0s -> 6.0s = ~12.4s coverage) so peak-hour Bigo indexing lag NEVER causes a false "not found"!
    // Older historical orders (>= 15 min old) get up to 2 clean reloads if not found on first scroll.
    const isFreshOrder =
      billTimeMs === null || Math.abs(Date.now() - billTimeMs) < 15 * 60_000;
    return {
      isFreshOrder,
      maxReloads: isFreshOrder ? 4 : 2,
      orderCreatedMs,
    };
  }

  async function reportOrderNotFound(order, scan) {
    const rangeParts = [];
    if (scan && scan.scannedCount > 0) {
      rangeParts.push(`đã quét ${scan.scannedCount} đơn từ ${scan.newestTime || "?"} đến ${scan.oldestTime || "?"}`);
    }
    if (scan?.dateRange) {
      rangeParts.push(`lọc ngày: ${scan.dateRange}`);
    }
    if (scan?.outsideDateRange) {
      rangeParts.push("ngày đơn nằm ngoài bộ lọc trên web Bigo");
    }
    if (scan && typeof scan.finalScrollY === "number" && typeof scan.maxScrollH === "number") {
      rangeParts.push(`scroll=${scan.finalScrollY}/${scan.maxScrollH}${scan.wasHidden ? " [tab ẩn]" : ""}`);
    }
    const scanRangeNote = rangeParts.length > 0 ? ` (${rangeParts.join(" | ")})` : "";
    const res = await callApiWithRetry(`/api/bigo/orders/${order.id}/verify-result`, "POST", {
      verified: false,
      reason: `Không tìm thấy đơn rút đậu khớp ${order.bigoId} ($${order.usdAmount}) trên web bigo.tv${scanRangeNote}.`,
    });
    if (res.ok) {
      if (res.data?.order?.status === "duplicate") {
        setStatus(
          `ℹ️ Bill xác nhận đơn cũ đã tính tiền (${order.bigoId} • $${order.usdAmount}) — đã cảm ơn trên Zalo (0đ)!`,
          "ok"
        );
      } else {
        setStatus(
          `⚠️ Không tìm thấy đơn ${order.bigoId} ($${order.usdAmount}) trên web Bigo — đã báo chờ ADM duyệt!`,
          "warn"
        );
      }
    } else {
      // Transient backend error -> release lock so next 6s poll retries cleanly!
      handledOrderIds.delete(order.id);
      setStatus(`Lỗi báo trạng thái về ZaloKC (sẽ tự thử lại): ${res.error}`, "err");
    }
  }

  async function verifyWithdrawOrderOnCurrentDom(order) {
    const queueSuffix = orderQueue.length > 0 ? ` (còn ${orderQueue.length} đơn trong hàng đợi)` : "";
    setStatus(
      `🔎 Đang đối chiếu đơn #${order.shortCode}: ${order.bigoId} ($${order.usdAmount})${queueSuffix}...`,
      "warn"
    );

    // If logged out on #/login, wait up to 16s for bigo_login.js auto-relogin to complete
    if (location.hash.toLowerCase().includes("#/login")) {
      setStatus("🔐 Bigo bị đăng xuất — đang chờ tự đăng nhập lại...", "warn");
      const loggedBackIn = await waitForCondition(
        () => !location.hash.toLowerCase().includes("#/login"),
        16_000,
        250
      );
      if (!loggedBackIn) {
        setStatus(
          "⚠️ Bigo đang ở màn hình đăng nhập. Hãy kiểm tra đăng nhập trên tab này!",
          "err"
        );
        handledOrderIds.delete(order.id);
        return { action: "abort_login" };
      }
    }

    if (!isOnWithdrawOrderListRoute()) {
      await closeFollowUpConfirmModalIfOpen({ allowReloadFallback: false });
      location.hash = "#/withdrawOrderList";
      await waitForCondition(() => isOnWithdrawOrderListRoute(), 5000, 60);
    }
    if (hasVisibleConfirmModalOverlay()) {
      await closeFollowUpConfirmModalIfOpen({ allowReloadFallback: false });
    }

    // Patient 10s wait for initial cards (or date picker header on day 1 of a brand-new month with 0 orders yet!)
    await waitForCondition(
      () =>
        parseWithdrawCards().length > 0 ||
        document.querySelectorAll("header.select-date .date-picker span.date").length >= 2,
      10_000,
      100
    );
    await sleep(120);

    // Ensure portal filters are reset to "Toàn bộ" & month is current calendar month if an aborted sweep or manual click left them changed
    if (portalFiltersDirty || getOpenPortalFilterModal() || hasNonDefaultPortalFilterInDom()) {
      await resetPortalFiltersToAll(() => false);
    }
    const curMonth = getCurrentCalendarMonth();
    const orderYm = extractOrderYearMonth(order.orderTime);
    const nowMs = Date.now();
    const orderTimeMs = parsePortalDateMs(order.orderTime);
    const isPrevMonthOrder = Boolean(
      orderYm &&
        (orderYm.year !== curMonth.year || orderYm.month !== curMonth.month) &&
        orderTimeMs !== null &&
        orderTimeMs <= nowMs + 24 * 60 * 60_000 &&
        nowMs - orderTimeMs <= 366 * 24 * 60 * 60_000
    );

    if (!isPrevMonthOrder && !isPortalOnMonth(curMonth.year, curMonth.month)) {
      await restorePortalToCurrentMonth(() => false, { allowReloadFallback: false });
    }

    const submitMatchedHit = async (scanRes) => {
      const hit = scanRes.hit;
      const rawMatches =
        Array.isArray(scanRes.matches) && scanRes.matches.length > 0 ? scanRes.matches : [hit];

      // CONTINUOUS / RAPID-FIRE WITHDRAWAL GUARD (Layer 1 — Client Stale-DOM Detection):
      // If an idol withdraws the SAME amount twice in a row (e.g. $50 at 09:00 and $50 at 09:02),
      // the stale DOM from 09:00 only renders Card #1. Reload ONCE first before submitting!
      const orderCreatedMs = order.createdAt ? new Date(order.createdAt).getTime() : 0;
      const isStaleDomForOrder =
        Number.isFinite(orderCreatedMs) && orderCreatedMs > 0 && pageLoadedAtMs < orderCreatedMs + 1500;
      if (isStaleDomForOrder) {
        const targetTimeClean = String(order.orderTime || "").trim();
        const targetMinutePrefix = targetTimeClean.length >= 16 ? targetTimeClean.slice(0, 16) : "";
        const anyTimeMatch = targetMinutePrefix
          ? rawMatches.some(
              (c) =>
                c.orderTime === targetTimeClean ||
                (c.orderTime && c.orderTime.startsWith(targetMinutePrefix))
            )
          : false;
        const allAlreadyVerifiedOnThisPage = rawMatches.every((c) =>
          verifiedPortalKeysOnThisPage.has(c.portalOrderKey)
        );
        if ((targetMinutePrefix && !anyTimeMatch) || allAlreadyVerifiedOnThisPage) {
          return {
            action: "defer_reload",
            order,
            maxReloads: 4,
            emptyList: false,
            scan: scanRes,
          };
        }
      }

      const matchedCards = rawMatches
        .slice(0, 20)
        .map((c) => ({
          bigoId: c.bigoId,
          beansAmount: c.beansAmount,
          usdAmount: c.usdAmount,
          orderTime: c.orderTime,
          portalStatus: c.portalStatus,
          portalNickname: c.nickname,
        }));
      hit.cardEl.scrollIntoView({ behavior: "smooth", block: "center" });
      hit.cardEl.style.outline = "2.5px solid #10b981";
      hit.cardEl.style.borderRadius = "10px";

      const res = await callApiWithRetry(`/api/bigo/orders/${order.id}/verify-result`, "POST", {
        verified: true,
        bigoId: hit.bigoId,
        beansAmount: hit.beansAmount,
        usdAmount: hit.usdAmount,
        orderTime: hit.orderTime,
        portalStatus: hit.portalStatus,
        portalNickname: hit.nickname,
        matchedCards,
        pageLoadedAtMs,
      });

      if (res.ok) {
        // CONTINUOUS WITHDRAWAL GUARD (Layer 2 — Server Authoritative Stale-DOM Check):
        // Backend saw every matched card on this stale DOM is already paid for an older bill -> reload fresh!
        if (res.data?.needsReload) {
          return {
            action: "defer_reload",
            order,
            maxReloads: 4,
            emptyList: false,
            scan: scanRes,
          };
        }
        const resultStatus = res.data?.order?.status;
        if (resultStatus === "approved" && hit.portalOrderKey) {
          verifiedPortalKeysOnThisPage.add(hit.portalOrderKey);
        }
        if (resultStatus === "duplicate") {
          setStatus(
            `ℹ️ Bill xác nhận trùng đơn đã tính tiền (${hit.bigoId} • $${hit.usdAmount}) — đã cảm ơn trên Zalo (0đ)!`,
            "ok"
          );
        } else if (resultStatus === "pending") {
          setStatus(
            `⚠️ Đơn ${hit.bigoId} ($${hit.usdAmount}) cần ADM xác nhận (có cả đơn cũ & mới) — đã báo về Zalo!`,
            "warn"
          );
        } else {
          setStatus(
            `✅ Đã đối chiếu khớp ${hit.bigoId} ($${hit.usdAmount} • ${hit.portalStatus}) & báo công nợ về Zalo!`,
            "ok"
          );
        }
      } else {
        handledOrderIds.delete(order.id);
        setStatus(`Lỗi gửi kết quả đối chiếu về ZaloKC (sẽ tự thử lại): ${res.error}`, "err");
      }
      return { action: "verified" };
    };

    // If order explicitly belongs to a previous month (e.g. Nov 30 order sent on Dec 1-3!),
    // automatically switch the date picker to that month, verify, and ALWAYS restore current month!
    if (isPrevMonthOrder && orderYm) {
      setStatus(
        `📅 Đơn #${order.shortCode} đặt ở tháng ${pad2(orderYm.month)}/${orderYm.year} — đang tự lùi lịch trên Bigo để đối chiếu...`,
        "warn"
      );
      let prevScan = null;
      try {
        const switched = await switchPortalToMonth(orderYm.year, orderYm.month);
        if (switched) {
          prevScan = await scanAndScrollForOrder(order, { allowScrollOld: true });
          if (prevScan.hit) {
            return await submitMatchedHit(prevScan);
          }
        }
      } finally {
        if (!isPortalOnMonth(curMonth.year, curMonth.month)) {
          await restorePortalToCurrentMonth(() => false, { allowReloadFallback: true });
        }
      }
      if (prevScan) {
        return { action: "report_not_found", order, scan: prevScan };
      }
    }

    if (parseWithdrawCards().length === 0) {
      // NEVER falsely declare "not found" when 0 cards rendered (network blip / slow Bigo portal)!
      return {
        action: "defer_reload",
        order,
        maxReloads: 3,
        emptyList: true,
        scan: { scannedCount: 0, newestTime: "", oldestTime: "" },
      };
    }

    const scan = await scanAndScrollForOrder(order, { allowScrollOld: true });
    if (scan.hit) {
      return await submitMatchedHit(scan);
    }

    const { isFreshOrder, maxReloads, orderCreatedMs } = getOrderReloadPolicy(order);
    const alreadyFreshForOldOrder =
      !isFreshOrder && orderCreatedMs > 0 && pageLoadedAtMs >= orderCreatedMs + 500;

    if (!alreadyFreshForOldOrder) {
      return {
        action: "defer_reload",
        order,
        maxReloads,
        emptyList: false,
        needsPrevMonthFallback: Boolean(!orderYm && new Date().getDate() <= 15),
        scan,
      };
    }

    // Fallback: ONLY after the current month DOM is already fresh, if order had NO orderTime
    // (cropped confirmation bill sent on Dec 1-15!) and still wasn't found in current month,
    // check the previous month ONCE before giving up!
    if (!orderYm && new Date().getDate() <= 15) {
      const prevM = getPreviousCalendarMonth();
      setStatus(
        `📅 Không thấy #${order.shortCode} ở tháng hiện tại — đang kiểm tra thêm tháng ${pad2(prevM.month)}/${prevM.year}...`,
        "warn"
      );
      try {
        const switched = await switchPortalToMonth(prevM.year, prevM.month);
        if (switched) {
          const prevScan = await scanAndScrollForOrder(order, { allowScrollOld: true });
          if (prevScan.hit) {
            return await submitMatchedHit(prevScan);
          }
        }
      } finally {
        if (!isPortalOnMonth(curMonth.year, curMonth.month)) {
          await restorePortalToCurrentMonth(() => false, { allowReloadFallback: true });
        }
      }
    }

    return { action: "report_not_found", order, scan };
  }

  /**
   * 2-Phase Burst-Smart Queue Draining:
   *  - Pass 1: Verify ALL queued orders that are ALREADY visible on the current DOM first (zero wasted reloads!).
   *  - Pass 2: If any orders weren't visible yet (e.g. brand-new orders awaiting Bigo refresh), trigger ONE
   *    shared page reload for the entire deferred batch instead of reloading once per order!
   */
  async function drainQueue() {
    if (verifyInFlight) return;
    verifyInFlight = true;
    lastVerifyActivityMs = Date.now();
    // Preempt any running low-priority background sweep / official-review follow-up IMMEDIATELY!
    if (unconfirmedSweepInFlight || officialReviewInFlight) {
      unconfirmedSweepAbort = true;
      officialReviewAbort = true;
      await waitForCondition(() => !unconfirmedSweepInFlight && !officialReviewInFlight, 2500, 20);
    }
    collapsed = false;
    render();

    try {
      while (orderQueue.length > 0) {
        const deferredReloads = [];
        const immediateNotFound = [];
        let abortedForLogin = false;

        // Pass 1: Sweep all currently queued orders on the live DOM before reloading!
        while (orderQueue.length > 0) {
          const next = orderQueue.shift();
          if (!next) continue;
          let outcome;
          try {
            outcome = await verifyWithdrawOrderOnCurrentDom(next);
          } catch (err) {
            // Never silently strand an order on an unexpected DOM/runtime exception — release & retry on next poll!
            handledOrderIds.delete(next.id);
            setStatus(`⚠️ Lỗi tạm khi quét #${next.shortCode} (sẽ tự thử lại): ${String(err?.message || err)}`, "warn");
            continue;
          }
          if (outcome.action === "abort_login") {
            // Re-release any other queued orders so next poll picks them all up after login
            while (orderQueue.length > 0) {
              const rem = orderQueue.shift();
              if (rem?.id) handledOrderIds.delete(rem.id);
            }
            abortedForLogin = true;
            break;
          }
          if (outcome.action === "defer_reload") {
            deferredReloads.push(outcome);
          } else if (outcome.action === "report_not_found") {
            immediateNotFound.push(outcome);
          }
        }

        if (abortedForLogin) return;

        for (const item of immediateNotFound) {
          await reportOrderNotFound(item.order, item.scan);
        }

        if (deferredReloads.length > 0) {
          const batchRes = await sendBg({
            type: "CONSUME_BIGO_RELOAD_BATCH",
            items: deferredReloads.map((d) => ({
              orderId: d.order.id,
              maxReloads: d.maxReloads,
            })),
          });
          const eligibleIds = new Set(Array.isArray(batchRes?.eligibleIds) ? batchRes.eligibleIds : []);

          // Finalize any orders that already exhausted all reload checks
          for (const item of deferredReloads) {
            if (eligibleIds.has(item.order.id)) continue;
            if (item.emptyList) {
              // Bigo page failed to load any cards -> NEVER falsely reject! Retry on next poll.
              handledOrderIds.delete(item.order.id);
              setStatus(
                "⚠️ Danh sách đơn trên web bigo.tv đang trống (0 đơn) — sẽ tự kiểm tra lại sau vài giây!",
                "warn"
              );
            } else {
              // One-time previous-month fallback ONLY after all current-month reloads are exhausted
              // (for cropped bills with no orderTime sent on days 1-15 of the month).
              let matchedInPrevMonth = false;
              if (item.needsPrevMonthFallback) {
                const curMonth = getCurrentCalendarMonth();
                const prevM = getPreviousCalendarMonth();
                setStatus(
                  `📅 Không thấy #${item.order.shortCode} ở tháng hiện tại — kiểm tra 1 lần sang tháng ${pad2(prevM.month)}/${prevM.year}...`,
                  "warn"
                );
                try {
                  const switched = await switchPortalToMonth(prevM.year, prevM.month);
                  if (switched) {
                    const prevScan = await scanAndScrollForOrder(item.order, { allowScrollOld: true });
                    if (prevScan.hit) {
                      const matchedCards = Array.isArray(prevScan.matchedCards)
                        ? prevScan.matchedCards.map((c) => ({
                            bigoId: c.bigoId,
                            beansAmount: c.beansAmount,
                            usdAmount: c.usdAmount,
                            orderTime: c.orderTime,
                            portalStatus: c.portalStatus,
                            portalNickname: c.nickname,
                            portalOrderKey: c.portalOrderKey,
                          }))
                        : undefined;
                      const hit = prevScan.hit;
                      const res = await callApiWithRetry(`/api/bigo/orders/${item.order.id}/verify-result`, "POST", {
                        verified: true,
                        bigoId: hit.bigoId,
                        beansAmount: hit.beansAmount,
                        usdAmount: hit.usdAmount,
                        orderTime: hit.orderTime,
                        portalStatus: hit.portalStatus,
                        portalNickname: hit.nickname,
                        matchedCards,
                        pageLoadedAtMs,
                      });
                      if (res.ok) {
                        if (res.data?.order?.status === "approved" && hit.portalOrderKey) {
                          verifiedPortalKeysOnThisPage.add(hit.portalOrderKey);
                        }
                        matchedInPrevMonth = true;
                        setStatus(
                          `✅ Đã đối chiếu khớp ${hit.bigoId} ($${hit.usdAmount} • tháng ${pad2(prevM.month)}/${prevM.year}) & báo về Zalo!`,
                          "ok"
                        );
                      }
                    }
                  }
                } finally {
                  if (!isPortalOnMonth(curMonth.year, curMonth.month)) {
                    await restorePortalToCurrentMonth(() => false, { allowReloadFallback: true });
                  }
                }
              }
              if (!matchedInPrevMonth) {
                await reportOrderNotFound(item.order, item.scan);
              }
            }
          }

          // Perform ONE shared reload for all still-eligible deferred orders!
          if (batchRes?.ok && batchRes.allowed && eligibleIds.size > 0) {
            const maxUsed = Number(batchRes.maxUsed || 1);
            const settleDelayMs =
              maxUsed <= 1 ? 400 : maxUsed === 2 ? 2000 : maxUsed === 3 ? 4000 : 6000;
            const summaryLabel =
              eligibleIds.size === 1
                ? `${deferredReloads.find((d) => eligibleIds.has(d.order.id))?.order?.bigoId || ""}`
                : `${eligibleIds.size} đơn rút đậu`;
            setStatus(
              `🔄 Đang tải mới web Bigo để đối chiếu ${summaryLabel} (lần ${maxUsed}/4, đợi ${(settleDelayMs / 1000).toFixed(1)}s)...`,
              "warn"
            );
            await sleep(settleDelayMs);
            window.location.reload();
            return;
          }
        }
      }
    } finally {
      verifyInFlight = false;
      lastVerifyActivityMs = Date.now();
    }
  }

  /**
   * Low-priority, strictly preemptive background sweep for "Hóa đơn chưa được xác nhận" cards:
   *  - NEVER runs while withdrawal bills are verifying/queued or within 60s of recent withdrawal activity.
   *  - Yields & exits in < 50ms the instant ANY new withdrawal bill enters `orderQueue`.
   *  - Phase 1: Lightweight metadata scan -> server computes ONLY the exact `dueKeys`.
   *  - Phase 2: Captures cropped screenshots ONLY for `dueKeys` (0 tab switches when nothing is due!).
   */
  async function sleepInterruptible(ms, shouldAbort) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (shouldAbort()) return false;
      await sleep(Math.min(40, end - Date.now()));
    }
    return !shouldAbort();
  }

  // ==================== AUTO FOLLOW-UP FOR "Chờ đánh giá chính thức" ====================

  function isCardEligibleForAutoFollowUp(card) {
    if (!card || !card.portalOrderKey) return false;
    if (!isPortalStatusOfficialReviewText(card.portalStatus)) return false;
    if (serverClaimedFollowUpKeys.has(card.portalOrderKey)) return false;
    if (isLocallyFollowUpCoolingDown(card.portalOrderKey)) return false;
    const cardMs = parsePortalDateMs(card.orderTime);
    const cutoffMs = parsePortalDateMs(serverAutoFollowUpSinceStr || DEFAULT_AUTO_FOLLOWUP_SINCE);
    // STRICT cutoff: ONLY process brand-new orders >= autoFollowUpSince (NEVER touch old orders!)
    if (cardMs === null || cutoffMs === null) return false;
    if (cardMs < cutoffMs) return false;
    return true;
  }

  function isCardEligibleForAutoConfirmUnpaid(card) {
    if (!card || !card.portalOrderKey) return false;
    if (!isPortalStatusUnpaidText(card.portalStatus)) return false;
    const payKey = `pay::${card.portalOrderKey}`;
    // NOTE: Unlike "Chờ đánh giá chính thức", Bigo immediately removes a confirmed order from "Chưa thanh toán" ->
    // "Hóa đơn chưa được xác nhận". Never block permanently on 45-day serverClaimedFollowUpKeys if card is STILL unpaid!
    if (isLocallyFollowUpCoolingDown(payKey, UNPAID_CONFIRM_COOLDOWN_MS)) return false;
    const cardMs = parsePortalDateMs(card.orderTime);
    if (cardMs === null) return false;
    // Safety window: only auto-confirm unpaid orders placed within the last 45 days
    if (Date.now() - cardMs > UNPAID_CONFIRM_MAX_AGE_MS) return false;
    return true;
  }

  function isCardEligibleForAutoConfirmUnaccepted(card) {
    if (!card || !card.portalOrderKey) return false;
    if (!isPortalStatusUnacceptedText(card.portalStatus)) return false;
    const unaccKey = `unacc::${card.portalOrderKey}`;
    if (isLocallyFollowUpCoolingDown(unaccKey, UNPAID_CONFIRM_COOLDOWN_MS)) return false;
    const cardMs = parsePortalDateMs(card.orderTime);
    if (cardMs === null) return false;
    // Safety window: only auto-confirm unaccepted orders placed within the last 45 days
    if (Date.now() - cardMs > UNPAID_CONFIRM_MAX_AGE_MS) return false;
    return true;
  }

  function findConfirmPaymentPrimaryButton(allowUnacceptedConfirm = false) {
    const candidates = Array.from(
      document.querySelectorAll(
        ".buttons-container a.common-button.primary, footer a.common-button.primary, footer button.common-button.primary"
      )
    );
    const exactPaymentBtn =
      candidates.find((el) => {
        if (el.classList?.contains("inactive")) return false;
        const t = normalizeStatusText(el.textContent || "");
        return (
          t.includes("xac nhan thanh toan") ||
          t.includes("confirm payment") ||
          t.includes("confirm pay")
        );
      }) || null;
    if (exactPaymentBtn || !allowUnacceptedConfirm) return exactPaymentBtn;

    // For "Không nhận đơn đặt", primary action button may say "Xác nhận", "Xác nhận đơn", "Nhận đơn đặt", etc.
    // Explicitly exclude destructive/non-confirm buttons (Hủy, Từ chối, Liên hệ, Từ mình theo dõi, Đã nhận).
    return (
      candidates.find((el) => {
        if (el.classList?.contains("inactive")) return false;
        const t = normalizeStatusText(el.textContent || "").trim();
        if (
          !t ||
          t.includes("huy") ||
          t.includes("tu choi") ||
          t.includes("reject") ||
          t.includes("cancel") ||
          t.includes("lien he") ||
          t.includes("tu minh theo doi") ||
          t.includes("da nhan")
        ) {
          return false;
        }
        return (
          t.includes("xac nhan") ||
          t.includes("nhan don") ||
          t.includes("confirm") ||
          t.includes("accept")
        );
      }) || null
    );
  }

  function isDetailPageUnpaidOrUnacceptedOrder(allowUnaccepted = false) {
    const titleStatus =
      document.querySelector(".withdraw-order-detail .title")?.textContent ||
      document.querySelector("header.order-list-detail-header-status")?.textContent ||
      "";
    const detailTexts = Array.from(
      document.querySelectorAll("article.order-info .detail, article.order-info .detail.orange")
    ).map((el) => el.textContent || "");
    const combinedDetails = detailTexts.join(" | ");
    if (isPortalStatusUnpaidText(titleStatus) || isPortalStatusUnpaidText(combinedDetails)) {
      return true;
    }
    if (
      allowUnaccepted &&
      (isPortalStatusUnacceptedText(titleStatus) || isPortalStatusUnacceptedText(combinedDetails))
    ) {
      return true;
    }
    // Bigo ONLY renders an active "Xác nhận thanh toán" primary button when the order is awaiting payment confirmation
    // (once confirmed it disappears and is replaced by "Liên hệ User").
    if (Boolean(findConfirmPaymentPrimaryButton(false))) {
      return true;
    }
    return false;
  }

  function findPaymentConfirmModalElements() {
    const isVisibleEl = (el) => {
      if (!el) return false;
      try {
        const cs = window.getComputedStyle(el);
        return cs.display !== "none" && cs.visibility !== "hidden";
      } catch {
        return false;
      }
    };

    const extractFromDialog = (dialog, requireAgreeText) => {
      if (!isVisibleEl(dialog)) return null;
      const checkbox =
        dialog.querySelector(".checkbox-wrapper input#checkbox") ||
        dialog.querySelector('.checkbox-wrapper input[type="checkbox"]') ||
        dialog.querySelector('input[type="checkbox"].checkbox') ||
        dialog.querySelector('input[type="checkbox"]');
      const checkboxWrapper =
        dialog.querySelector(".checkbox-wrapper") || checkbox?.parentElement || null;
      if (!checkbox) return null;
      if (requireAgreeText) {
        const wrapperText = normalizeStatusText(
          checkboxWrapper?.textContent || dialog.textContent || ""
        );
        if (!wrapperText.includes("dong y") && !wrapperText.includes("agree")) {
          return null;
        }
      }
      const confirmBtn =
        dialog.querySelector(".btns .btn.confirm") ||
        Array.from(dialog.querySelectorAll(".btn")).find((el) => {
          const t = normalizeStatusText(el.textContent || "").trim();
          return t === "xac nhan" || t === "confirm";
        });
      const cancelBtn =
        dialog.querySelector(".btns .btn.cancel") ||
        dialog.querySelector(".btn.cancel, .cancel") ||
        Array.from(dialog.querySelectorAll(".btn, a, button, span, div")).find((el) => {
          if (el.children.length > 0) return false;
          const t = normalizeStatusText(el.textContent || "").trim();
          return t === "huy" || t === "cancel";
        });
      if (!confirmBtn) return null;
      const textNorm = normalizeStatusText(confirmBtn.textContent || "").trim();
      if (!textNorm.includes("xac nhan") && !textNorm.includes("confirm")) return null;
      return { dialog, checkbox, checkboxWrapper, confirmBtn, cancelBtn };
    };

    const primaryDialog = document.querySelector(".withdraw-order-confirm");
    const primaryMatch = extractFromDialog(primaryDialog, false);
    if (primaryMatch) return primaryMatch;

    // Resilient fallback for any sibling modal inside .mask-box .dialog-container (e.g. "Không nhận đơn đặt")
    // Strictly requires BOTH a "đồng ý" checkbox AND a "Xác nhận" button!
    const fallbackContainers = Array.from(
      document.querySelectorAll(".mask-box .dialog-container > div, .mask-box .dialog-container")
    );
    for (const container of fallbackContainers) {
      const m = extractFromDialog(container, true);
      if (m) return m;
    }
    return null;
  }

  function findFollowUpPrimaryButton() {
    const candidates = Array.from(
      document.querySelectorAll(
        "footer a.common-button.primary, .buttons-container a.common-button.primary, footer button.common-button.primary"
      )
    );
    return (
      candidates.find((el) => {
        if (el.classList?.contains("inactive")) return false;
        const t = normalizeStatusText(el.textContent || "");
        return (
          t.includes("tu minh theo doi") ||
          t.includes("follow up by myself") ||
          t.includes("follow myself")
        );
      }) || null
    );
  }

  function findAlreadyClaimedButton() {
    const candidates = Array.from(
      document.querySelectorAll(
        "footer a.common-button.inactive, .buttons-container a.common-button.inactive, footer button.common-button.inactive, .buttons-container a.common-button"
      )
    );
    return (
      candidates.find((el) => {
        const t = normalizeStatusText(el.textContent || "").trim();
        return (
          t.includes("da nhan don dat") ||
          t.includes("da nhan don") ||
          (el.classList?.contains("inactive") &&
            (t.includes("received") || t.includes("accepted") || t.includes("claimed")))
        );
      }) || null
    );
  }

  function isDetailPageStillOfficialReview() {
    const titleStatus =
      document.querySelector(".withdraw-order-detail .title")?.textContent ||
      document.querySelector("header.order-list-detail-header-status")?.textContent ||
      "";
    const detailStatus = document.querySelector("article.order-info .detail.orange")?.textContent || "";
    return (
      isPortalStatusOfficialReviewText(titleStatus) ||
      isPortalStatusOfficialReviewText(detailStatus)
    );
  }

  function findFollowUpConfirmButton() {
    const isVisibleDialog = (el) => {
      if (!el) return false;
      try {
        const cs = window.getComputedStyle(el);
        return cs.display !== "none" && cs.visibility !== "hidden" && el.getBoundingClientRect().height > 20;
      } catch {
        return false;
      }
    };
    const extractConfirm = (dialog) => {
      if (!isVisibleDialog(dialog)) return null;
      const btn =
        dialog.querySelector(".btns .btn.confirm") ||
        Array.from(dialog.querySelectorAll(".btn")).find((el) => {
          const t = normalizeStatusText(el.textContent || "").trim();
          return t === "xac nhan" || t === "confirm";
        });
      if (!btn) return null;
      const textNorm = normalizeStatusText(btn.textContent || "").trim();
      if (!textNorm.includes("xac nhan") && !textNorm.includes("confirm")) return null;
      return btn;
    };

    const primary = extractConfirm(document.querySelector(".withdraw-follow-confirm"));
    if (primary) return primary;

    // Fallback for any non-checkbox confirm dialog opened by "Từ mình theo dõi" on "Không nhận đơn đặt"
    const dialogs = Array.from(
      document.querySelectorAll(".mask-box .dialog-container > div, .mask-box .dialog-container")
    );
    for (const d of dialogs) {
      if (d.querySelector('input[type="checkbox"]')) continue;
      const hit = extractConfirm(d);
      if (hit) return hit;
    }
    return null;
  }

  let lastModalRecoverReloadMs = 0;

  function isModalNodeVisible(el) {
    if (!el) return false;
    try {
      const cs = window.getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) {
        return false;
      }
      const r = el.getBoundingClientRect();
      return r.width > 40 && r.height > 40;
    } catch {
      return false;
    }
  }

  function findVisibleConfirmModalContainers() {
    const raw = Array.from(
      document.querySelectorAll(
        ".withdraw-order-confirm, .withdraw-follow-confirm, .mask-box .dialog-container > div, .mask-box .dialog-container"
      )
    );
    return raw.filter((el) => {
      if (!isModalNodeVisible(el)) return false;
      if (el.closest("header.select-date, article.select-order-type, #zalokc-bigo-root")) {
        return false;
      }
      const txt = normalizeStatusText(el.textContent || "");
      return (
        txt.includes("xac nhan thanh toan") ||
        txt.includes("tu minh theo doi") ||
        txt.includes("chinh sach khau tru") ||
        txt.includes("dong y") ||
        (txt.includes("xac nhan") && txt.includes("huy"))
      );
    });
  }

  function hasVisibleConfirmModalOverlay() {
    return (
      Boolean(findPaymentConfirmModalElements()) ||
      Boolean(findFollowUpConfirmButton()) ||
      findVisibleConfirmModalContainers().length > 0
    );
  }

  function findVisibleConfirmModalCancelButton() {
    const payModal = findPaymentConfirmModalElements();
    if (payModal?.cancelBtn && isModalNodeVisible(payModal.cancelBtn)) {
      return payModal.cancelBtn;
    }
    const containers = findVisibleConfirmModalContainers();
    for (const box of containers) {
      const bySel = box.querySelector(".btns .btn.cancel, .btn.cancel, .cancel");
      if (bySel && isModalNodeVisible(bySel)) return bySel;
      const byText = Array.from(box.querySelectorAll(".btn, a, button, span, div")).find((el) => {
        if (el.children.length > 0 || !isModalNodeVisible(el)) return false;
        const t = normalizeStatusText(el.textContent || "").trim();
        return t === "huy" || t === "cancel";
      });
      if (byText) return byText;
    }
    return null;
  }

  async function closeFollowUpConfirmModalIfOpen({ allowReloadFallback = false } = {}) {
    if (!hasVisibleConfirmModalOverlay()) return true;
    for (let attempt = 0; attempt < 2; attempt++) {
      const cancelBtn = findVisibleConfirmModalCancelButton();
      if (!cancelBtn) break;
      dispatchRealClick(cancelBtn);
      try {
        cancelBtn.click();
      } catch {
        // ignore
      }
      const closed = await waitForCondition(() => !hasVisibleConfirmModalOverlay(), 1200, 50);
      if (closed) return true;
    }
    // Also try clicking the backdrop mask if cancel button didn't dismiss it
    if (hasVisibleConfirmModalOverlay()) {
      const mask = document.querySelector(".mask-box");
      if (mask && isModalNodeVisible(mask)) {
        try {
          mask.click();
        } catch {
          // ignore
        }
        if (await waitForCondition(() => !hasVisibleConfirmModalOverlay(), 800, 50)) {
          return true;
        }
      }
    }
    // Ironclad fallback: if a Vue global modal got orphaned on #/withdrawOrderList and refuses to close,
    // cleanly reload the page once (25s anti-loop guard) so the tab NEVER stays stuck!
    if (
      allowReloadFallback &&
      hasVisibleConfirmModalOverlay() &&
      Date.now() - lastModalRecoverReloadMs > 25_000
    ) {
      lastModalRecoverReloadMs = Date.now();
      setStatus("🔄 Phát hiện hộp thoại kẹt trên màn hình — tự tải lại Bigo để gỡ kẹt!", "warn");
      await sleep(200);
      window.location.reload();
      return false;
    }
    return !hasVisibleConfirmModalOverlay();
  }

  async function returnToWithdrawOrderList(shouldYield = () => false) {
    await closeFollowUpConfirmModalIfOpen({ allowReloadFallback: false });
    if (isOnWithdrawOrderDetailRoute()) {
      const backBtn = document.querySelector(".nav-bar .icon-back");
      if (backBtn) {
        try {
          backBtn.click();
        } catch {
          location.hash = "#/withdrawOrderList";
        }
      } else {
        location.hash = "#/withdrawOrderList";
      }
      const backOk = await waitForCondition(() => isOnWithdrawOrderListRoute(), 1200, 60);
      if (!backOk && !isOnWithdrawOrderListRoute()) {
        location.hash = "#/withdrawOrderList";
        const hashOk = await waitForCondition(() => isOnWithdrawOrderListRoute(), 2000, 60);
        if (!hashOk && !isOnWithdrawOrderListRoute()) {
          window.location.replace(
            `${location.origin}${location.pathname}${location.search}#/withdrawOrderList`
          );
          return;
        }
      }
      // Returning from detail route remounts #/withdrawOrderList with default "Toàn bộ" filters
      portalFiltersDirty = false;
      activeRechargeFilter = "all";
      activeConfirmFilter = "all";
    }
    // Re-check AFTER navigating back: if Vue left a global modal floating over #/withdrawOrderList, dismiss it!
    if (hasVisibleConfirmModalOverlay()) {
      await closeFollowUpConfirmModalIfOpen({ allowReloadFallback: !shouldYield() });
    }
    if (isOnWithdrawOrderListRoute() && !shouldYield()) {
      await waitForCondition(
        () =>
          shouldYield() ||
          parseWithdrawCards().length > 0 ||
          document.querySelectorAll("header.select-date .date-picker span.date").length >= 2,
        4500,
        80
      );
    }
  }

  /**
   * Claims ONE "Chờ đánh giá chính thức" order via the exact verified flow:
   *   1. Click card's "Chờ đánh giá chính thức" link -> #/withdrawOrderListDetail/agent/<id>
   *   2. Verify detail status is STILL "Chờ đánh giá chính thức" + button text === "Từ mình theo dõi"
   *   3. Click "Từ mình theo dõi" -> wait for .withdraw-follow-confirm modal
   *   4. Verify modal button text === "Xác nhận" -> click "Xác nhận" -> wait for modal close
   *   5. Always return cleanly to #/withdrawOrderList!
   * Strictly yields to any incoming withdrawal bill at every step before clicking "Xác nhận".
   */
  async function performOfficialReviewFollowUpOnCard(card, shouldYield) {
    if (!card || !card.portalOrderKey || shouldYield() || !isOnWithdrawOrderListRoute()) {
      return { status: "aborted" };
    }
    if (isLocallyFollowUpCoolingDown(card.portalOrderKey)) {
      return { status: "skipped_locked" };
    }

    const lockRes = await sendBg({
      type: "ACQUIRE_BIGO_FOLLOWUP_LOCK",
      portalOrderKey: card.portalOrderKey,
    });
    if (!lockRes?.ok || !lockRes.allowed) {
      locallyAttemptedFollowUpKeys.set(card.portalOrderKey, Date.now());
      return { status: "skipped_locked" };
    }

    let confirmClicked = false;
    let abortedBeforeConfirm = false;

    try {
      if (shouldYield() || !isOnWithdrawOrderListRoute()) {
        abortedBeforeConfirm = true;
        return { status: "aborted" };
      }

      const actionLink = card.cardEl?.querySelector(".footer-box a.action-btn") || card.cardEl;
      if (!actionLink) {
        locallyAttemptedFollowUpKeys.set(card.portalOrderKey, Date.now());
        return { status: "failed" };
      }
      if (
        actionLink.matches?.("a.action-btn") &&
        !isPortalStatusOfficialReviewText(actionLink.textContent || "")
      ) {
        locallyAttemptedFollowUpKeys.set(card.portalOrderKey, Date.now());
        return { status: "already_changed" };
      }

      setStatus(
        `⚡ Đơn ${card.bigoId} ($${card.usdAmount}) đang Chờ đánh giá chính thức — đang bấm "Từ mình theo dõi"...`,
        "warn"
      );
      actionLink.click();

      // Wait for detail route + either "Từ mình theo dõi" OR already-claimed "Đã nhận đơn đặt"
      await waitForCondition(
        () =>
          shouldYield() ||
          (isOnWithdrawOrderDetailRoute() &&
            (Boolean(findFollowUpPrimaryButton()) || Boolean(findAlreadyClaimedButton()))),
        6000,
        60
      );
      if (shouldYield()) {
        abortedBeforeConfirm = true;
        return { status: "aborted" };
      }
      if (!isOnWithdrawOrderDetailRoute()) {
        locallyAttemptedFollowUpKeys.set(card.portalOrderKey, Date.now());
        void callApi("/api/bigo/auto-followup/log", "POST", {
          bigoId: card.bigoId,
          usdAmount: card.usdAmount,
          beansAmount: card.beansAmount,
          orderTime: card.orderTime,
          portalOrderKey: card.portalOrderKey,
          portalNickname: card.nickname,
          succeeded: false,
          detail: "Không mở được trang chi tiết đơn",
        });
        return { status: "failed" };
      }

      // Let Vue status header settle briefly
      if (!(await sleepInterruptible(160, shouldYield))) {
        abortedBeforeConfirm = true;
        return { status: "aborted" };
      }

      // Check if order was ALREADY claimed manually (shows inactive "Đã nhận đơn đặt" while list still says "Chờ đánh giá chính thức")
      if (findAlreadyClaimedButton()) {
        serverClaimedFollowUpKeys.add(card.portalOrderKey);
        locallyAttemptedFollowUpKeys.set(card.portalOrderKey, Date.now());
        void callApi("/api/bigo/auto-followup/log", "POST", {
          bigoId: card.bigoId,
          usdAmount: card.usdAmount,
          beansAmount: card.beansAmount,
          orderTime: card.orderTime,
          portalOrderKey: card.portalOrderKey,
          portalNickname: card.nickname,
          succeeded: true,
          alreadyClaimed: true,
        });
        return { status: "already_claimed" };
      }

      // Safety check: ONLY proceed if detail page STILL shows "Chờ đánh giá chính thức"
      if (!isDetailPageStillOfficialReview()) {
        serverClaimedFollowUpKeys.add(card.portalOrderKey);
        locallyAttemptedFollowUpKeys.set(card.portalOrderKey, Date.now());
        return { status: "already_changed" };
      }

      const followBtn = findFollowUpPrimaryButton();
      if (!followBtn) {
        locallyAttemptedFollowUpKeys.set(card.portalOrderKey, Date.now());
        void callApi("/api/bigo/auto-followup/log", "POST", {
          bigoId: card.bigoId,
          usdAmount: card.usdAmount,
          beansAmount: card.beansAmount,
          orderTime: card.orderTime,
          portalOrderKey: card.portalOrderKey,
          portalNickname: card.nickname,
          succeeded: false,
          detail: 'Không thấy nút "Từ mình theo dõi" trên trang chi tiết',
        });
        return { status: "failed" };
      }

      followBtn.click();

      // Wait for .withdraw-follow-confirm confirmation dialog
      await waitForCondition(
        () => shouldYield() || Boolean(findFollowUpConfirmButton()),
        5000,
        60
      );
      if (shouldYield()) {
        abortedBeforeConfirm = true;
        return { status: "aborted" };
      }

      const confirmBtn = findFollowUpConfirmButton();
      if (!confirmBtn) {
        locallyAttemptedFollowUpKeys.set(card.portalOrderKey, Date.now());
        void callApi("/api/bigo/auto-followup/log", "POST", {
          bigoId: card.bigoId,
          usdAmount: card.usdAmount,
          beansAmount: card.beansAmount,
          orderTime: card.orderTime,
          portalOrderKey: card.portalOrderKey,
          portalNickname: card.nickname,
          succeeded: false,
          detail: 'Không thấy hộp thoại "Xác nhận" sau khi bấm Từ mình theo dõi',
        });
        return { status: "failed" };
      }

      if (!(await sleepInterruptible(120, shouldYield))) {
        abortedBeforeConfirm = true;
        return { status: "aborted" };
      }

      confirmBtn.click();
      confirmClicked = true;
      serverClaimedFollowUpKeys.add(card.portalOrderKey);
      locallyAttemptedFollowUpKeys.set(card.portalOrderKey, Date.now());

      // Wait cleanly for confirmation modal to close & button to flip to "Đã nhận đơn đặt"
      await waitForCondition(
        () =>
          (!document.querySelector(".withdraw-follow-confirm") &&
            (Boolean(findAlreadyClaimedButton()) || !isOnWithdrawOrderDetailRoute())) ||
          shouldYield(),
        5000,
        70
      );
      await sleepInterruptible(320, shouldYield);

      setStatus(
        `✅ Đã tự bấm "Từ mình theo dõi → Xác nhận" cho ${card.bigoId} ($${card.usdAmount})!`,
        "ok"
      );
      void callApi("/api/bigo/auto-followup/log", "POST", {
        bigoId: card.bigoId,
        usdAmount: card.usdAmount,
        beansAmount: card.beansAmount,
        orderTime: card.orderTime,
        portalOrderKey: card.portalOrderKey,
        portalNickname: card.nickname,
        succeeded: true,
      });
      return { status: "confirmed" };
    } catch (err) {
      locallyAttemptedFollowUpKeys.set(card.portalOrderKey, Date.now());
      void callApi("/api/bigo/auto-followup/log", "POST", {
        bigoId: card.bigoId,
        usdAmount: card.usdAmount,
        beansAmount: card.beansAmount,
        orderTime: card.orderTime,
        portalOrderKey: card.portalOrderKey,
        portalNickname: card.nickname,
        succeeded: false,
        detail: String(err?.message || err).slice(0, 200),
      });
      return { status: "failed" };
    } finally {
      if (abortedBeforeConfirm && !confirmClicked) {
        locallyAttemptedFollowUpKeys.delete(card.portalOrderKey);
        void sendBg({
          type: "RELEASE_BIGO_FOLLOWUP_LOCK",
          portalOrderKey: card.portalOrderKey,
        });
      }
      await returnToWithdrawOrderList(shouldYield).catch(() => undefined);
    }
  }

  /**
   * Confirms ONE "Chưa thanh toán" (mode="unpaid") OR "Không nhận đơn đặt" (mode="unaccepted") order:
   *   1. Click card link -> #/withdrawOrderListDetail/agent/<id>
   *   2. Verify detail status matches unpaid/unaccepted + primary confirm button present
   *   3. Click primary button ("Xác nhận thanh toán" / "Xác nhận") -> wait for agreement modal
   *   4. Tick checkbox "Tôi đã đọc và đồng ý..." (input[type="checkbox"]) and verify checked === true
   *   5. Click "Xác nhận" (.btns .btn.confirm) -> wait for modal close
   *   6. Always return cleanly to #/withdrawOrderList!
   * Strictly yields to any incoming withdrawal bill at every step before clicking final "Xác nhận".
   */
  async function performUnpaidConfirmOnCard(card, shouldYield, mode = "unpaid") {
    if (!card || !card.portalOrderKey || shouldYield() || !isOnWithdrawOrderListRoute()) {
      return { status: "aborted" };
    }
    const isUnaccepted = mode === "unaccepted";
    const claimKey = isUnaccepted ? `unacc::${card.portalOrderKey}` : `pay::${card.portalOrderKey}`;
    const actionType = isUnaccepted ? "confirm_unaccepted" : "confirm_payment";
    const statusLabel = isUnaccepted ? "Không nhận đơn đặt" : "Chưa thanh toán";

    if (isLocallyFollowUpCoolingDown(claimKey, UNPAID_CONFIRM_COOLDOWN_MS)) {
      return { status: "skipped_locked" };
    }

    const lockRes = await sendBg({
      type: "ACQUIRE_BIGO_FOLLOWUP_LOCK",
      portalOrderKey: claimKey,
    });
    if (!lockRes?.ok || !lockRes.allowed) {
      locallyAttemptedFollowUpKeys.set(claimKey, Date.now());
      return { status: "skipped_locked" };
    }

    let confirmClicked = false;
    let abortedBeforeConfirm = false;

    try {
      if (shouldYield() || !isOnWithdrawOrderListRoute()) {
        abortedBeforeConfirm = true;
        return { status: "aborted" };
      }

      const actionLink = card.cardEl?.querySelector(".footer-box a.action-btn") || card.cardEl;
      if (!actionLink) {
        setLocalShortRetryCooldown(claimKey);
        void sendBg({ type: "RELEASE_BIGO_FOLLOWUP_LOCK", portalOrderKey: claimKey });
        return { status: "failed" };
      }
      if (actionLink.matches?.("a.action-btn")) {
        const txt = actionLink.textContent || "";
        const stillMatches = isUnaccepted
          ? isPortalStatusUnacceptedText(txt)
          : isPortalStatusUnpaidText(txt);
        if (!stillMatches) {
          locallyAttemptedFollowUpKeys.set(claimKey, Date.now());
          void sendBg({ type: "RELEASE_BIGO_FOLLOWUP_LOCK", portalOrderKey: claimKey });
          return { status: "already_changed" };
        }
      }

      setStatus(
        `⚡ Đơn ${card.bigoId} ($${card.usdAmount}) đang ${statusLabel} — đang bấm xác nhận...`,
        "warn"
      );
      actionLink.click();

      // Wait for detail route + either "Xác nhận thanh toán" OR (for "Không nhận đơn đặt") "Từ mình theo dõi"
      await waitForCondition(
        () =>
          shouldYield() ||
          (isOnWithdrawOrderDetailRoute() &&
            (Boolean(findConfirmPaymentPrimaryButton(isUnaccepted)) ||
              (isUnaccepted && Boolean(findFollowUpPrimaryButton())))),
        6000,
        55
      );
      if (shouldYield()) {
        abortedBeforeConfirm = true;
        return { status: "aborted" };
      }
      if (!isOnWithdrawOrderDetailRoute()) {
        setLocalShortRetryCooldown(claimKey);
        void sendBg({ type: "RELEASE_BIGO_FOLLOWUP_LOCK", portalOrderKey: claimKey });
        void callApi("/api/bigo/auto-followup/log", "POST", {
          actionType,
          bigoId: card.bigoId,
          usdAmount: card.usdAmount,
          beansAmount: card.beansAmount,
          orderTime: card.orderTime,
          portalOrderKey: card.portalOrderKey,
          portalNickname: card.nickname,
          succeeded: false,
          detail: `Không mở được trang chi tiết đơn ${statusLabel}`,
        });
        return { status: "failed" };
      }

      // Give Vue detail API up to 2.5s to finish painting status header & action button before evaluating
      if (!isDetailPageUnpaidOrUnacceptedOrder(isUnaccepted)) {
        await waitForCondition(
          () => shouldYield() || isDetailPageUnpaidOrUnacceptedOrder(isUnaccepted),
          2500,
          60
        );
        if (shouldYield()) {
          abortedBeforeConfirm = true;
          return { status: "aborted" };
        }
      }

      // Safety check: detail page MUST still show unpaid / unaccepted status (or active "Xác nhận thanh toán" button)
      if (!isDetailPageUnpaidOrUnacceptedOrder(isUnaccepted)) {
        setLocalShortRetryCooldown(claimKey);
        void sendBg({ type: "RELEASE_BIGO_FOLLOWUP_LOCK", portalOrderKey: claimKey });
        return { status: "already_changed" };
      }

      // Stage A (for "Không nhận đơn đặt"): click "Từ mình theo dõi" (+ confirm popup if shown)
      // so Bigo flips the order into "Đã nhận đơn đặt" & reveals "Xác nhận thanh toán"!
      if (isUnaccepted && !findConfirmPaymentPrimaryButton(false)) {
        const followBtn = findFollowUpPrimaryButton();
        if (followBtn) {
          setStatus(
            `⚡ Đơn ${card.bigoId} ($${card.usdAmount}) Không nhận đơn đặt — bấm "Từ mình theo dõi" → "Xác nhận thanh toán"...`,
            "warn"
          );
          dispatchRealClick(followBtn);

          await waitForCondition(
            () =>
              shouldYield() ||
              Boolean(findFollowUpConfirmButton()) ||
              Boolean(findPaymentConfirmModalElements()) ||
              Boolean(findConfirmPaymentPrimaryButton(false)),
            3500,
            45
          );
          if (shouldYield()) {
            abortedBeforeConfirm = true;
            return { status: "aborted" };
          }

          const followConfirmBtn = findFollowUpConfirmButton();
          if (followConfirmBtn) {
            dispatchRealClick(followConfirmBtn);
            await waitForCondition(
              () =>
                shouldYield() ||
                (!findFollowUpConfirmButton() &&
                  (Boolean(findConfirmPaymentPrimaryButton(false)) || !isOnWithdrawOrderDetailRoute())),
              5000,
              55
            );
            if (shouldYield()) {
              abortedBeforeConfirm = true;
              return { status: "aborted" };
            }
          }

          // Wait briefly for "Xác nhận thanh toán" button to render right after claiming
          if (isOnWithdrawOrderDetailRoute() && !findPaymentConfirmModalElements()) {
            await waitForCondition(
              () => shouldYield() || Boolean(findConfirmPaymentPrimaryButton(false)),
              3500,
              55
            );
            if (shouldYield()) {
              abortedBeforeConfirm = true;
              return { status: "aborted" };
            }
          }
          await sleepInterruptible(80, shouldYield);
        }
      }

      // Stage B: Click "Xác nhận thanh toán" -> tick "Tôi đã đọc và đồng ý" -> click "Xác nhận"!
      if (!findPaymentConfirmModalElements()) {
        const payBtn = findConfirmPaymentPrimaryButton(isUnaccepted);
        if (!payBtn) {
          setLocalShortRetryCooldown(claimKey);
          void sendBg({ type: "RELEASE_BIGO_FOLLOWUP_LOCK", portalOrderKey: claimKey });
          void callApi("/api/bigo/auto-followup/log", "POST", {
            actionType,
            bigoId: card.bigoId,
            usdAmount: card.usdAmount,
            beansAmount: card.beansAmount,
            orderTime: card.orderTime,
            portalOrderKey: card.portalOrderKey,
            portalNickname: card.nickname,
            succeeded: false,
            detail: `Không thấy nút "Xác nhận thanh toán" trên trang chi tiết (${statusLabel})`,
          });
          return { status: "failed" };
        }

        dispatchRealClick(payBtn);

        // Once "Xác nhận thanh toán" has been clicked, finish the ~200ms modal (tick + Xác nhận)
        // cleanly without aborting halfway so the order is CONFIRMED and the popup is never orphaned!
        await waitForCondition(() => Boolean(findPaymentConfirmModalElements()), 3500, 45);
      }

      const modal = findPaymentConfirmModalElements();
      if (!modal) {
        setLocalShortRetryCooldown(claimKey);
        void sendBg({ type: "RELEASE_BIGO_FOLLOWUP_LOCK", portalOrderKey: claimKey });
        void callApi("/api/bigo/auto-followup/log", "POST", {
          actionType,
          bigoId: card.bigoId,
          usdAmount: card.usdAmount,
          beansAmount: card.beansAmount,
          orderTime: card.orderTime,
          portalOrderKey: card.portalOrderKey,
          portalNickname: card.nickname,
          succeeded: false,
          detail: `Không thấy hộp thoại đồng ý & Xác nhận (${statusLabel})`,
        });
        return { status: "failed" };
      }

      // Tick "Tôi đã đọc và đồng ý..." checkbox safely WITHOUT ever clicking the cyan policy <a> link!
      const isCheckedNow = () =>
        Boolean(modal.checkbox.checked || modal.checkbox.classList?.contains("checked"));
      if (!isCheckedNow()) {
        modal.checkbox.click();
        let okCheck = await waitForCondition(() => isCheckedNow(), 600, 40);
        if (!okCheck) {
          // Try clicking the circle/label directly (never center of checkboxWrapper which hits the policy link!)
          const safeTarget =
            modal.dialog.querySelector('label[for="checkbox"]') ||
            modal.checkbox.closest("label") ||
            modal.checkbox;
          dispatchRealClick(safeTarget);
          okCheck = await waitForCondition(() => isCheckedNow(), 600, 40);
        }
        if (!okCheck && modal.checkbox.tagName === "INPUT") {
          // Native DOM fallback: toggle checked + fire Vue input/change events
          modal.checkbox.checked = true;
          modal.checkbox.dispatchEvent(new Event("input", { bubbles: true }));
          modal.checkbox.dispatchEvent(new Event("change", { bubbles: true }));
          await waitForCondition(() => isCheckedNow(), 500, 40);
        }
      }
      if (!isCheckedNow()) {
        await closeFollowUpConfirmModalIfOpen({ allowReloadFallback: false });
        setLocalShortRetryCooldown(claimKey);
        void sendBg({ type: "RELEASE_BIGO_FOLLOWUP_LOCK", portalOrderKey: claimKey });
        void callApi("/api/bigo/auto-followup/log", "POST", {
          actionType,
          bigoId: card.bigoId,
          usdAmount: card.usdAmount,
          beansAmount: card.beansAmount,
          orderTime: card.orderTime,
          portalOrderKey: card.portalOrderKey,
          portalNickname: card.nickname,
          succeeded: false,
          detail: 'Không tick được ô "Tôi đã đọc và đồng ý"',
        });
        return { status: "failed" };
      }

      await sleep(50);

      dispatchRealClick(modal.confirmBtn);
      confirmClicked = true;

      // Wait cleanly for confirmation modal to close (API request sent!) before navigating back
      const modalClosed = await waitForCondition(
        () => !findPaymentConfirmModalElements() || !isOnWithdrawOrderDetailRoute(),
        3500,
        55
      );
      await sleepInterruptible(140, shouldYield);

      // Return to #/withdrawOrderList FIRST so we can verify status flip & capture the freshly-flipped card!
      await returnToWithdrawOrderList(shouldYield).catch(() => undefined);
      activeRechargeFilter = "all";
      activeConfirmFilter = "all";
      portalFiltersDirty = false;

      let screenshotBase64 = null;
      let cropRect = null;
      let stillUnpaidOnList = false;
      if (isOnWithdrawOrderListRoute() && !shouldYield()) {
        await sleepInterruptible(120, shouldYield);
        const listAfter = parseWithdrawCards();
        const cardAfter = listAfter.find((c) => c.portalOrderKey === card.portalOrderKey);
        if (
          cardAfter &&
          (isPortalStatusUnpaidText(cardAfter.portalStatus) ||
            isPortalStatusUnacceptedText(cardAfter.portalStatus))
        ) {
          stillUnpaidOnList = true;
        }
        const updatedCard =
          cardAfter && isPortalStatusUnconfirmedText(cardAfter.portalStatus) ? cardAfter : null;
        if (updatedCard && !shouldYield()) {
          let tempCapturePrevTabId = null;
          host.style.display = "none";
          try {
            if (document.hidden) {
              const actRes = await sendBg({ type: "ACTIVATE_BIGO_TAB_TEMP" });
              if (actRes?.ok && actRes.activated && actRes.previousTabId) {
                tempCapturePrevTabId = actRes.previousTabId;
                await sleepInterruptible(140, shouldYield);
              }
            }
            if (!shouldYield()) {
              try {
                updatedCard.cardEl.scrollIntoView({ behavior: "instant", block: "center" });
              } catch {
                updatedCard.cardEl.scrollIntoView(true);
              }
              if (await sleepInterruptible(90, shouldYield)) {
                const rect = updatedCard.cardEl.getBoundingClientRect();
                const dpr = window.devicePixelRatio || 1;
                const capRes = await sendBg({ type: "CAPTURE_VISIBLE_BIGO_TAB" });
                if (capRes?.ok && capRes.dataUrl) {
                  screenshotBase64 = capRes.dataUrl;
                  cropRect = {
                    x: Math.round(rect.left),
                    y: Math.round(rect.top),
                    width: Math.round(rect.width),
                    height: Math.round(rect.height),
                    dpr,
                  };
                }
              }
            }
          } finally {
            host.style.display = "";
            if (tempCapturePrevTabId !== null) {
              await sendBg({ type: "RESTORE_PREVIOUS_TAB", tabId: tempCapturePrevTabId });
            }
          }
        }
      }

      // If Bigo rejected/ignored the click and the card is STILL unpaid/unaccepted, retry quickly in 25s!
      if (!modalClosed || stillUnpaidOnList) {
        setLocalShortRetryCooldown(claimKey);
        void sendBg({ type: "RELEASE_BIGO_FOLLOWUP_LOCK", portalOrderKey: claimKey });
        void callApi("/api/bigo/auto-followup/log", "POST", {
          actionType,
          bigoId: card.bigoId,
          usdAmount: card.usdAmount,
          beansAmount: card.beansAmount,
          orderTime: card.orderTime,
          portalOrderKey: card.portalOrderKey,
          portalNickname: card.nickname,
          succeeded: false,
          detail: `Bigo chưa đổi trạng thái sau khi bấm Xác nhận (${statusLabel}) — sẽ tự thử lại sau 25 giây`,
        });
        setStatus(`⚠️ Đơn ${card.bigoId} ($${card.usdAmount}) chưa kịp đổi trạng thái — sẽ tự thử lại sau 25s!`, "warn");
        return { status: "failed" };
      }

      locallyAttemptedFollowUpKeys.set(claimKey, Date.now());

      // Fire backend crop + immediate Zalo reminder asynchronously so UI loop immediately confirms the NEXT order!
      void callApiWithRetry("/api/bigo/auto-followup/log", "POST", {
        actionType,
        bigoId: card.bigoId,
        usdAmount: card.usdAmount,
        beansAmount: card.beansAmount,
        orderTime: card.orderTime,
        portalOrderKey: card.portalOrderKey,
        portalNickname: card.nickname,
        avatarUrl: card.avatarUrl || null,
        screenshotBase64,
        cropRect,
        succeeded: true,
      });

      setStatus(
        `✅ Đã xác nhận (${statusLabel}) & đẩy nhắc idol NGAY cho ${card.bigoId} ($${card.usdAmount})!`,
        "ok"
      );
      return { status: "confirmed" };
    } catch (err) {
      setLocalShortRetryCooldown(claimKey);
      void sendBg({ type: "RELEASE_BIGO_FOLLOWUP_LOCK", portalOrderKey: claimKey });
      void callApi("/api/bigo/auto-followup/log", "POST", {
        actionType,
        bigoId: card.bigoId,
        usdAmount: card.usdAmount,
        beansAmount: card.beansAmount,
        orderTime: card.orderTime,
        portalOrderKey: card.portalOrderKey,
        portalNickname: card.nickname,
        succeeded: false,
        detail: String(err?.message || err).slice(0, 200),
      });
      return { status: "failed" };
    } finally {
      if (abortedBeforeConfirm && !confirmClicked) {
        locallyAttemptedFollowUpKeys.delete(claimKey);
        void sendBg({
          type: "RELEASE_BIGO_FOLLOWUP_LOCK",
          portalOrderKey: claimKey,
        });
      }
      if (!isOnWithdrawOrderListRoute()) {
        await returnToWithdrawOrderList(shouldYield).catch(() => undefined);
      }
    }
  }

  /**
   * Fast idle pass for any currently visible actionable cards on #/withdrawOrderList:
   *  - "Chưa thanh toán" -> "Xác nhận thanh toán" -> tick "Tôi đã đọc và đồng ý" -> "Xác nhận"
   *  - "Không nhận đơn đặt" -> "Xác nhận" -> tick "Tôi đã đọc và đồng ý" -> "Xác nhận"
   *  - "Chờ đánh giá chính thức" (>= autoFollowUpSince) -> "Từ mình theo dõi" -> "Xác nhận"
   * Re-queries DOM fresh after each order so Vue re-renders never cause stale element errors.
   */
  async function runOfficialReviewFollowUpPass({
    maxPerPass = 20,
    allowOfficialReview = true,
    allowConfirmUnpaid = true,
    useNativeLiveFilters = false,
  } = {}) {
    if (officialReviewInFlight || unconfirmedSweepInFlight || verifyInFlight || orderQueue.length > 0) {
      return;
    }
    if (location.hash.toLowerCase().includes("#/login") || !isOnWithdrawOrderListRoute()) return;

    officialReviewInFlight = true;
    officialReviewAbort = false;
    const shouldYield = () => officialReviewAbort || orderQueue.length > 0 || verifyInFlight;

    try {
      // Zero-F5 Fast Live Filter Check (every 20s!): queries Bigo's live server directly for
      // "Không nhận đơn đặt" & "Chưa thanh toán" so brand-new orders are caught in seconds without waiting for F5!
      if (useNativeLiveFilters && allowConfirmUnpaid && getPortalFilterTriggers().length >= 2) {
        lastQuickFilterCheckAtMs = Date.now();
        for (const mode of ["unaccepted", "unpaid"]) {
          if (shouldYield() || !isOnWithdrawOrderListRoute()) break;
          const statusMatcher =
            mode === "unaccepted" ? isPortalStatusUnacceptedText : isPortalStatusUnpaidText;
          const eligibilityFn =
            mode === "unaccepted"
              ? isCardEligibleForAutoConfirmUnaccepted
              : isCardEligibleForAutoConfirmUnpaid;

          const okFilter = await applyPortalStatusFilters({ recharge: mode, confirm: "all" }, shouldYield);
          if (!okFilter || shouldYield()) break;

          let confirmedInMode = 0;
          while (confirmedInMode < maxPerPass && !shouldYield() && isOnWithdrawOrderListRoute()) {
            if (activeRechargeFilter !== mode) {
              const okRe = await applyPortalStatusFilters({ recharge: mode, confirm: "all" }, shouldYield);
              if (!okRe || shouldYield()) break;
            }
            const nextCard = parseWithdrawCards().find(
              (c) => statusMatcher(c.portalStatus) && eligibilityFn(c)
            );
            if (!nextCard) break;
            const res = await performUnpaidConfirmOnCard(nextCard, shouldYield, mode);
            if (res.status === "aborted" || shouldYield()) break;
            confirmedInMode++;
            if (res.status === "confirmed") {
              if (!(await sleepInterruptible(100, shouldYield))) break;
            }
          }
        }
        // Reset filter cleanly back to "Toàn bộ" — which ALSO refreshes the live top list of "Chờ đánh giá chính thức"!
        if (!shouldYield() && isOnWithdrawOrderListRoute()) {
          await resetPortalFiltersToAll(shouldYield).catch(() => undefined);
        }
      }

      for (let i = 0; i < maxPerPass; i++) {
        if (shouldYield() || !isOnWithdrawOrderListRoute()) break;
        const cards = parseWithdrawCards();
        const nextUnpaid = allowConfirmUnpaid
          ? cards.find((c) => isCardEligibleForAutoConfirmUnpaid(c))
          : null;
        if (nextUnpaid) {
          const res = await performUnpaidConfirmOnCard(nextUnpaid, shouldYield, "unpaid");
          if (res.status === "aborted" || shouldYield()) break;
          if (res.status === "confirmed") {
            if (!(await sleepInterruptible(100, shouldYield))) break;
          }
          continue;
        }

        const nextUnaccepted = allowConfirmUnpaid
          ? cards.find((c) => isCardEligibleForAutoConfirmUnaccepted(c))
          : null;
        if (nextUnaccepted) {
          const res = await performUnpaidConfirmOnCard(nextUnaccepted, shouldYield, "unaccepted");
          if (res.status === "aborted" || shouldYield()) break;
          if (res.status === "confirmed") {
            if (!(await sleepInterruptible(100, shouldYield))) break;
          }
          continue;
        }

        const nextOfficial = allowOfficialReview
          ? cards.find((c) => isCardEligibleForAutoFollowUp(c))
          : null;
        if (!nextOfficial) break;

        const res = await performOfficialReviewFollowUpOnCard(nextOfficial, shouldYield);
        if (res.status === "aborted" || shouldYield()) break;
        if (res.status === "confirmed") {
          if (!(await sleepInterruptible(120, shouldYield))) break;
        }
      }
    } finally {
      await closePortalFilterMenuIfOpen().catch(() => undefined);
      if (!isOnWithdrawOrderListRoute()) {
        await closeFollowUpConfirmModalIfOpen().catch(() => undefined);
        location.hash = "#/withdrawOrderList";
        activeRechargeFilter = "all";
        activeConfirmFilter = "all";
        portalFiltersDirty = false;
      } else if (!shouldYield() && (portalFiltersDirty || activeRechargeFilter !== "all" || activeConfirmFilter !== "all")) {
        await resetPortalFiltersToAll(() => false).catch(() => undefined);
      }
      officialReviewInFlight = false;
    }
  }

  function getPrevMonthSweepKey(nowDate = new Date()) {
    const prev = getPreviousCalendarMonth(nowDate);
    return `${prev.year}-${pad2(prev.month)}`;
  }

  function getLastPrevMonthSweepState() {
    let stored = null;
    try {
      const raw = window.localStorage.getItem(PREV_MONTH_SWEEP_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Number.isFinite(Number(parsed.ts)) && Number(parsed.ts) > 0) {
          stored = {
            ts: Number(parsed.ts),
            monthKey: String(parsed.monthKey || ""),
          };
        }
      }
    } catch {
      // ignore storage quota/privacy errors
    }
    if (stored && stored.ts >= lastPrevMonthSweepMem.ts) {
      return stored;
    }
    return lastPrevMonthSweepMem;
  }

  // Hydrate persistent 6-hour previous-month timer from chrome.storage.local as backup for localStorage
  const prevMonthHydratePromise = new Promise((resolve) => {
    try {
      if (chrome.storage?.local?.get) {
        chrome.storage.local.get([PREV_MONTH_SWEEP_STORAGE_KEY], (data) => {
          const stored = data?.[PREV_MONTH_SWEEP_STORAGE_KEY];
          if (stored && Number.isFinite(Number(stored.ts)) && Number(stored.ts) > lastPrevMonthSweepMem.ts) {
            lastPrevMonthSweepMem = {
              ts: Number(stored.ts),
              monthKey: String(stored.monthKey || ""),
            };
            try {
              window.localStorage.setItem(PREV_MONTH_SWEEP_STORAGE_KEY, JSON.stringify(lastPrevMonthSweepMem));
            } catch {
              // ignore
            }
          }
          resolve();
        });
        return;
      }
    } catch {
      // ignore
    }
    resolve();
  });

  function markPrevMonthSweepDone(monthKey, tsMs = Date.now()) {
    const state = { ts: tsMs, monthKey: String(monthKey || getPrevMonthSweepKey()) };
    lastPrevMonthSweepMem = state;
    try {
      window.localStorage.setItem(PREV_MONTH_SWEEP_STORAGE_KEY, JSON.stringify(state));
    } catch {
      // ignore storage quota/privacy errors
    }
    try {
      chrome.storage?.local?.set?.({ [PREV_MONTH_SWEEP_STORAGE_KEY]: state });
    } catch {
      // ignore
    }
  }

  function isPrevMonthSweepDue(nowMs = Date.now()) {
    const targetKey = getPrevMonthSweepKey(new Date(nowMs));
    const state = getLastPrevMonthSweepState();
    // Sweep immediately on first run OR right after midnight month rollover (e.g. Dec 31 -> Jan 1)
    if (!state.ts || state.monthKey !== targetKey) return true;
    // Guard against clock rollback/skew
    if (state.ts > nowMs + 60_000) return true;
    return nowMs - state.ts >= PREV_MONTH_SWEEP_INTERVAL_MS;
  }

  async function runUnconfirmedBackgroundSweep({
    forced = false,
    skipReload = false,
    includePrevMonth = false,
    autoFollowUpEnabled = true,
    autoConfirmUnpaidEnabled = true,
  } = {}) {
    if (unconfirmedSweepInFlight || officialReviewInFlight || verifyInFlight || orderQueue.length > 0) {
      return;
    }
    if (location.hash.toLowerCase().includes("#/login")) return;
    if (!isOnWithdrawOrderListRoute()) return;
    if (!forced && Date.now() - lastVerifyActivityMs < IDLE_AFTER_BILL_MS) return;

    // Smart idle F5: if bigo.tv hasn't been refreshed for >= 3 min, perform ONE clean reload first
    // so statuses ("Hóa đơn chưa được xác nhận" / "Đơn hàng đã hoàn tất" / "Chờ đánh giá chính thức") are 100% live
    // AND Chrome tab RAM stays lean 24/7. If a withdrawal bill arrives mid-reload, pollOnce() handles it FIRST!
    if (!skipReload && Date.now() - pageLoadedAtMs >= STALE_BEFORE_UNCONF_SWEEP_MS) {
      const tok = await sendBg({ type: "MARK_BIGO_UNCONF_RELOAD", forced, includePrevMonth });
      if (tok?.ok && tok.allowed && !verifyInFlight && orderQueue.length === 0) {
        window.location.reload();
        return;
      }
    }

    unconfirmedSweepInFlight = true;
    unconfirmedSweepAbort = false;
    const shouldYield = () => unconfirmedSweepAbort || orderQueue.length > 0 || verifyInFlight;
    const curMonth = getCurrentCalendarMonth();

    let tempPrevTabId = null;
    const ensureForegroundIfHidden = async () => {
      if (!document.hidden || tempPrevTabId !== null) return true;
      const actRes = await sendBg({ type: "ACTIVATE_BIGO_TAB_TEMP" });
      if (actRes?.ok && actRes.activated && actRes.previousTabId) {
        tempPrevTabId = actRes.previousTabId;
        return sleepInterruptible(200, shouldYield);
      }
      return !shouldYield();
    };

    const scrollCurrentListToEnd = async ({
      maxScrollSteps,
      maxCards,
      cutoffMs = null,
      fastSmallList = false,
    }) => {
      let cards = parseWithdrawCards();
      if (cards.length === 0) return { cards: [], aborted: false, hitMax: false };

      let abortedEarly = false;
      let stagnantSteps = 0;
      // Bigo loads 10 items per page; on filtered views with < 8 items, do at most 1 quick probe!
      const maxStagnantAllowed = fastSmallList && cards.length < 8 ? 1 : 3;
      const waitPerStepMs = fastSmallList && cards.length < 8 ? 900 : 2800;

      for (let step = 0; step < maxScrollSteps; step++) {
        if (shouldYield()) {
          abortedEarly = true;
          break;
        }
        if (cutoffMs !== null) {
          const oldestMs = parsePortalDateMs(cards[cards.length - 1]?.orderTime);
          if (oldestMs !== null && oldestMs < cutoffMs) break;
        }
        if (cards.length >= maxCards) break;

        const prevCount = cards.length;
        if (stagnantSteps === 1) {
          // Recovery 1: Nudge up 450px to reset Vue's scroll-direction tracker, then glide cleanly into bottom
          const curY = getCurrentScrollY();
          scrollToPosition(Math.max(0, curY - 450));
          dispatchScrollSignals();
          if (!(await sleepInterruptible(160, shouldYield))) {
            abortedEarly = true;
            break;
          }
          const nearBottom = Math.max(0, computeTrueScrollBottom() - window.innerHeight - 140);
          scrollToPosition(nearBottom);
          if (!(await sleepInterruptible(70, shouldYield))) {
            abortedEarly = true;
            break;
          }
          await triggerWindowScrollBottom();
        } else if (stagnantSteps === 2) {
          // Recovery 2: If tab is hidden in background on VPS (Chrome throttles rAF/scroll!), briefly foreground it
          if (!(await ensureForegroundIfHidden())) {
            abortedEarly = true;
            break;
          }
          const curY = getCurrentScrollY();
          scrollToPosition(Math.max(0, curY - 350));
          if (!(await sleepInterruptible(120, shouldYield))) {
            abortedEarly = true;
            break;
          }
          await triggerWindowScrollBottom();
        } else {
          await triggerWindowScrollBottom();
        }

        const waitEnd = Date.now() + waitPerStepMs;
        while (Date.now() < waitEnd) {
          if (shouldYield()) {
            abortedEarly = true;
            break;
          }
          if (parseWithdrawCards().length > prevCount) break;
          await sleep(50);
        }
        if (abortedEarly) break;
        cards = parseWithdrawCards();
        if (cards.length > prevCount) {
          stagnantSteps = 0;
        } else {
          stagnantSteps += 1;
          if (stagnantSteps >= maxStagnantAllowed) break;
        }
      }

      return {
        cards,
        aborted: abortedEarly || shouldYield(),
        hitMax: cards.length >= maxCards,
      };
    };

    const captureAndDispatchDueCards = async (dueKeys) => {
      if (!Array.isArray(dueKeys) || dueKeys.length === 0 || shouldYield()) return 0;
      const liveCards = parseWithdrawCards();
      const byKey = new Map(liveCards.map((c) => [c.portalOrderKey, c]));
      const targets = dueKeys
        .map((k) => byKey.get(k))
        .filter(Boolean)
        .slice(0, 20);
      if (targets.length === 0 || shouldYield()) return 0;

      if (!(await ensureForegroundIfHidden())) return 0;

      const captures = [];
      host.style.display = "none";
      try {
        for (const target of targets) {
          if (shouldYield()) break;
          try {
            target.cardEl.scrollIntoView({ behavior: "instant", block: "center" });
          } catch {
            target.cardEl.scrollIntoView(true);
          }
          if (!(await sleepInterruptible(140, shouldYield))) break;

          const rect = target.cardEl.getBoundingClientRect();
          const dpr = window.devicePixelRatio || 1;
          const capRes = await sendBg({ type: "CAPTURE_VISIBLE_BIGO_TAB" });
          if (shouldYield()) break;

          captures.push({
            portalOrderKey: target.portalOrderKey,
            screenshotBase64: capRes?.ok && capRes.dataUrl ? capRes.dataUrl : null,
            cropRect: {
              x: Math.round(rect.left),
              y: Math.round(rect.top),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
              dpr,
            },
          });
        }
      } finally {
        host.style.display = "";
      }

      if (captures.length > 0 && !shouldYield()) {
        const dispRes = await callApi("/api/bigo/unconfirmed/dispatch", "POST", { captures });
        if (dispRes.ok && dispRes.data?.queuedGroupsCount > 0) {
          setStatus(
            `🔔 Đã cắt ảnh nhắc ${dispRes.data.queuedOrdersCount} đơn chưa xác nhận (${dispRes.data.queuedGroupsCount} nhóm Zalo)!`,
            "ok"
          );
        }
      }
      return captures.length;
    };

    const confirmFilteredTargetsForMonth = async ({ targetYear, targetMonth, mode }) => {
      if (shouldYield()) return { aborted: true };
      const filterName = mode === "unaccepted" ? "unaccepted" : "unpaid";
      const statusMatcher =
        mode === "unaccepted" ? isPortalStatusUnacceptedText : isPortalStatusUnpaidText;
      const eligibilityFn =
        mode === "unaccepted" ? isCardEligibleForAutoConfirmUnaccepted : isCardEligibleForAutoConfirmUnpaid;

      if (!isPortalOnMonth(targetYear, targetMonth)) {
        const okM = await switchPortalToMonth(targetYear, targetMonth, shouldYield);
        if (!okM || shouldYield()) return { aborted: shouldYield() };
      }
      const okFilter = await applyPortalStatusFilters({ recharge: filterName, confirm: "all" }, shouldYield);
      if (!okFilter || shouldYield()) return { aborted: shouldYield(), filterFailed: !okFilter };

      const scrollRes = await scrollCurrentListToEnd({
        maxScrollSteps: 20,
        maxCards: 150,
        fastSmallList: true,
      });
      if (scrollRes.aborted || shouldYield()) return { aborted: true };

      const targetKeys = scrollRes.cards
        .filter((c) => eligibilityFn(c))
        .map((c) => c.portalOrderKey)
        .slice(0, 30);

      for (const targetKey of targetKeys) {
        if (shouldYield()) return { aborted: true };
        if (!isPortalOnMonth(targetYear, targetMonth)) {
          const okM = await switchPortalToMonth(targetYear, targetMonth, shouldYield);
          if (!okM || shouldYield()) return { aborted: true };
        }
        // After navigating back from detail page, Vue resets filters to "Toàn bộ" -> re-apply filter in 1 click!
        if (activeRechargeFilter !== filterName) {
          const okRe = await applyPortalStatusFilters({ recharge: filterName, confirm: "all" }, shouldYield);
          if (!okRe || shouldYield()) return { aborted: true };
        }

        let freshCard = parseWithdrawCards().find(
          (c) => c.portalOrderKey === targetKey && statusMatcher(c.portalStatus)
        );
        for (let s = 0; !freshCard && s < 20 && !shouldYield(); s++) {
          const prevLen = parseWithdrawCards().length;
          await triggerWindowScrollBottom();
          await waitForCondition(
            () => shouldYield() || parseWithdrawCards().length > prevLen,
            2200,
            60
          );
          const curList = parseWithdrawCards();
          freshCard = curList.find(
            (c) => c.portalOrderKey === targetKey && statusMatcher(c.portalStatus)
          );
          if (curList.length === prevLen) break;
        }
        if (!freshCard || shouldYield()) continue;
        const res = await performUnpaidConfirmOnCard(freshCard, shouldYield, mode);
        if (res.status === "aborted" || shouldYield()) return { aborted: true };
      }
      return { aborted: false };
    };

    const scanVisibleMonthFallback = async ({
      targetYear,
      targetMonth,
      maxScrollSteps,
      maxCards,
      cutoffMs,
    }) => {
      const scrollRes = await scrollCurrentListToEnd({
        maxScrollSteps,
        maxCards,
        cutoffMs,
        fastSmallList: false,
      });
      if (scrollRes.aborted || shouldYield()) {
        return { scanned: scrollRes.cards.length, completed: false, aborted: true };
      }
      const cards = scrollRes.cards;
      if (cards.length === 0) return { scanned: 0, completed: true, aborted: false };

      const unconfirmed = [];
      const completedKeys = [];
      const officialReviewKeys = [];
      const unpaidConfirmTargets = [];
      for (const c of cards) {
        if (isPortalStatusUnconfirmedText(c.portalStatus)) {
          unconfirmed.push({
            bigoId: c.bigoId,
            beansAmount: c.beansAmount,
            usdAmount: c.usdAmount,
            orderTime: c.orderTime,
            portalStatus: c.portalStatus,
            portalNickname: c.nickname,
            avatarUrl: c.avatarUrl || null,
          });
        } else if (isPortalStatusCompletedText(c.portalStatus)) {
          completedKeys.push(c.portalOrderKey);
        } else if (autoConfirmUnpaidEnabled && isCardEligibleForAutoConfirmUnpaid(c)) {
          unpaidConfirmTargets.push({ portalOrderKey: c.portalOrderKey, mode: "unpaid" });
        } else if (autoConfirmUnpaidEnabled && isCardEligibleForAutoConfirmUnaccepted(c)) {
          unpaidConfirmTargets.push({ portalOrderKey: c.portalOrderKey, mode: "unaccepted" });
        } else if (autoFollowUpEnabled && isCardEligibleForAutoFollowUp(c)) {
          officialReviewKeys.push(c.portalOrderKey);
        }
      }

      const newestScannedTime = cards[0]?.orderTime || null;
      const oldestScannedTime = cards[cards.length - 1]?.orderTime || null;
      const syncRes = await callApi("/api/bigo/unconfirmed/sync", "POST", {
        unconfirmed: unconfirmed.slice(0, 500),
        completedKeys: completedKeys.slice(0, 1000),
        fullScan: !scrollRes.aborted && !scrollRes.hitMax,
        newestScannedTime,
        oldestScannedTime,
      });
      if (!syncRes.ok || shouldYield()) {
        return { scanned: cards.length, completed: false, aborted: shouldYield() };
      }

      const dueKeys = Array.isArray(syncRes.data?.dueKeys) ? syncRes.data.dueKeys : [];
      const capturedCount = await captureAndDispatchDueCards(dueKeys);

      if (autoConfirmUnpaidEnabled && unpaidConfirmTargets.length > 0 && !shouldYield()) {
        for (const item of unpaidConfirmTargets.slice(0, 12)) {
          if (shouldYield()) break;
          if (!isPortalOnMonth(targetYear, targetMonth)) {
            const okM = await switchPortalToMonth(targetYear, targetMonth, shouldYield);
            if (!okM || shouldYield()) break;
          }
          const statusMatcher =
            item.mode === "unaccepted" ? isPortalStatusUnacceptedText : isPortalStatusUnpaidText;
          let freshCard = parseWithdrawCards().find(
            (c) => c.portalOrderKey === item.portalOrderKey && statusMatcher(c.portalStatus)
          );
          for (let s = 0; !freshCard && s < maxScrollSteps && !shouldYield(); s++) {
            const prevLen = parseWithdrawCards().length;
            await triggerWindowScrollBottom();
            await waitForCondition(
              () => shouldYield() || parseWithdrawCards().length > prevLen,
              2200,
              60
            );
            const curList = parseWithdrawCards();
            freshCard = curList.find(
              (c) => c.portalOrderKey === item.portalOrderKey && statusMatcher(c.portalStatus)
            );
            if (curList.length === prevLen) break;
          }
          if (!freshCard || shouldYield()) continue;
          const res = await performUnpaidConfirmOnCard(freshCard, shouldYield, item.mode);
          if (res.status === "aborted" || shouldYield()) break;
        }
      }

      if (autoFollowUpEnabled && officialReviewKeys.length > 0 && !shouldYield()) {
        for (const targetKey of officialReviewKeys.slice(0, 3)) {
          if (shouldYield()) break;
          if (!isPortalOnMonth(targetYear, targetMonth)) {
            const okM = await switchPortalToMonth(targetYear, targetMonth, shouldYield);
            if (!okM || shouldYield()) break;
          }
          let freshCard = parseWithdrawCards().find(
            (c) =>
              c.portalOrderKey === targetKey &&
              isPortalStatusOfficialReviewText(c.portalStatus)
          );
          for (let s = 0; !freshCard && s < maxScrollSteps && !shouldYield(); s++) {
            const prevLen = parseWithdrawCards().length;
            await triggerWindowScrollBottom();
            await waitForCondition(
              () => shouldYield() || parseWithdrawCards().length > prevLen,
              2200,
              60
            );
            const curList = parseWithdrawCards();
            freshCard = curList.find(
              (c) =>
                c.portalOrderKey === targetKey &&
                isPortalStatusOfficialReviewText(c.portalStatus)
            );
            if (curList.length === prevLen) break;
          }
          if (!freshCard || shouldYield()) continue;
          const res = await performOfficialReviewFollowUpOnCard(freshCard, shouldYield);
          if (res.status === "aborted" || shouldYield()) break;
        }
      }

      return {
        scanned: cards.length,
        dueCount: capturedCount,
        completed: !shouldYield(),
        aborted: shouldYield(),
      };
    };

    /**
     * Native Bigo Server-Filtered Full-Month Sweep:
     * Uses bigo.tv's own "Xác nhận trạng thái đơn hàng" & "Trạng thái nạp" dropdowns so even months
     * with 2,000+ orders are swept 100% completely in seconds with ZERO missed orders!
     */
    const scanMonthWithNativeFilters = async ({
      targetYear,
      targetMonth,
      checkOfficialReview = false,
    }) => {
      if (shouldYield()) return { completed: false, aborted: true };
      const mRange = getCalendarMonthRange(targetYear, targetMonth);
      const monthStartStr = `${mRange.year}-${pad2(mRange.month)}-01 00:00:00`;
      const monthEndStr = `${mRange.year}-${pad2(mRange.month)}-${pad2(mRange.endDay)} 23:59:59`;
      const monthStartMs = new Date(targetYear, targetMonth - 1, 1, 0, 0, 0).getTime();

      if (!isPortalOnMonth(targetYear, targetMonth)) {
        const okM = await switchPortalToMonth(targetYear, targetMonth, shouldYield);
        if (!okM || shouldYield()) return { completed: false, aborted: shouldYield() };
      }

      if (getPortalFilterTriggers().length < 2) {
        return scanVisibleMonthFallback({
          targetYear,
          targetMonth,
          maxScrollSteps: 40,
          maxCards: 400,
          cutoffMs: monthStartMs,
        });
      }

      // Pass 1: Filter Menu 2 -> "Hóa đơn chưa được xác nhận" (100% of unconfirmed orders in this month!)
      const okUnconf = await applyPortalStatusFilters(
        { recharge: "all", confirm: "unconfirmed" },
        shouldYield
      );
      if (!okUnconf) {
        if (shouldYield()) return { aborted: true };
        await resetPortalFiltersToAll(shouldYield);
        return scanVisibleMonthFallback({
          targetYear,
          targetMonth,
          maxScrollSteps: 40,
          maxCards: 400,
          cutoffMs: monthStartMs,
        });
      }

      const unconfScroll = await scrollCurrentListToEnd({
        maxScrollSteps: 40,
        maxCards: 400,
        fastSmallList: true,
      });
      if (unconfScroll.aborted || shouldYield()) return { aborted: true };

      const unconfirmed = unconfScroll.cards
        .filter((c) => isPortalStatusUnconfirmedText(c.portalStatus))
        .map((c) => ({
          bigoId: c.bigoId,
          beansAmount: c.beansAmount,
          usdAmount: c.usdAmount,
          orderTime: c.orderTime,
          portalStatus: c.portalStatus,
          portalNickname: c.nickname,
          avatarUrl: c.avatarUrl || null,
        }));

      const syncRes = await callApi("/api/bigo/unconfirmed/sync", "POST", {
        unconfirmed: unconfirmed.slice(0, 500),
        completedKeys: [],
        fullScan: !unconfScroll.aborted && !unconfScroll.hitMax,
        newestScannedTime: monthEndStr,
        oldestScannedTime: monthStartStr,
      });
      if (!syncRes.ok || shouldYield()) return { completed: false, aborted: shouldYield() };

      const dueKeys = Array.isArray(syncRes.data?.dueKeys) ? syncRes.data.dueKeys : [];
      if (dueKeys.length > 0 && !shouldYield()) {
        await captureAndDispatchDueCards(dueKeys);
      }
      if (shouldYield()) return { aborted: true };

      // Pass 2: Filter Menu 1 -> "Chưa thanh toán" (confirms ALL unpaid orders in this month + notifies 24/7!)
      if (autoConfirmUnpaidEnabled && !shouldYield()) {
        const unpaidRes = await confirmFilteredTargetsForMonth({
          targetYear,
          targetMonth,
          mode: "unpaid",
        });
        if (unpaidRes?.aborted || shouldYield()) return { aborted: true };
      }

      // Pass 3: Filter Menu 1 -> "Không nhận đơn đặt" (confirms ALL unaccepted orders in this month + notifies 24/7!)
      if (autoConfirmUnpaidEnabled && !shouldYield()) {
        const unaccRes = await confirmFilteredTargetsForMonth({
          targetYear,
          targetMonth,
          mode: "unaccepted",
        });
        if (unaccRes?.aborted || shouldYield()) return { aborted: true };
      }

      // Reset both filters back to "Toàn bộ" cleanly
      if (!shouldYield()) {
        await resetPortalFiltersToAll(shouldYield);
      }

      // Pass 4 (Current month only): quick check top ~60 unfiltered cards for brand-new "Chờ đánh giá chính thức"
      if (checkOfficialReview && autoFollowUpEnabled && !shouldYield()) {
        if (!isPortalOnMonth(targetYear, targetMonth)) {
          const okCur = await switchPortalToMonth(targetYear, targetMonth, shouldYield);
          if (!okCur || shouldYield()) return { aborted: true };
        }
        const topScroll = await scrollCurrentListToEnd({
          maxScrollSteps: 6,
          maxCards: 60,
          cutoffMs: parsePortalDateMs(serverAutoFollowUpSinceStr || DEFAULT_AUTO_FOLLOWUP_SINCE),
          fastSmallList: true,
        });
        if (!topScroll.aborted && !shouldYield()) {
          const officialKeys = topScroll.cards
            .filter((c) => isCardEligibleForAutoFollowUp(c))
            .map((c) => c.portalOrderKey)
            .slice(0, 5);
          for (const targetKey of officialKeys) {
            if (shouldYield()) break;
            let freshCard = parseWithdrawCards().find(
              (c) =>
                c.portalOrderKey === targetKey &&
                isPortalStatusOfficialReviewText(c.portalStatus)
            );
            for (let s = 0; !freshCard && s < 6 && !shouldYield(); s++) {
              const prevLen = parseWithdrawCards().length;
              await triggerWindowScrollBottom();
              await waitForCondition(
                () => shouldYield() || parseWithdrawCards().length > prevLen,
                2000,
                60
              );
              const curList = parseWithdrawCards();
              freshCard = curList.find(
                (c) =>
                  c.portalOrderKey === targetKey &&
                  isPortalStatusOfficialReviewText(c.portalStatus)
              );
              if (curList.length === prevLen) break;
            }
            if (!freshCard || shouldYield()) continue;
            const res = await performOfficialReviewFollowUpOnCard(freshCard, shouldYield);
            if (res.status === "aborted" || shouldYield()) break;
          }
        }
      }

      return { completed: !shouldYield(), aborted: shouldYield() };
    };

    try {
      // Wait cleanly for Vue cards or date header to mount right after an idle reload (yields to new bills!)
      const mountEnd = Date.now() + 8000;
      while (
        parseWithdrawCards().length === 0 &&
        document.querySelectorAll("header.select-date .date-picker span.date").length < 2 &&
        Date.now() < mountEnd
      ) {
        if (shouldYield()) return;
        await sleep(80);
      }

      if (shouldYield()) return;

      // 1. Native-filtered full sweep of CURRENT calendar month (Hóa đơn chưa được xác nhận + Chưa thanh toán + Không nhận đơn đặt + Chờ đánh giá chính thức)
      const curRes = await scanMonthWithNativeFilters({
        targetYear: curMonth.year,
        targetMonth: curMonth.month,
        checkOfficialReview: true,
      });
      if (curRes?.aborted || shouldYield()) return;

      // 2. Native-filtered full sweep of PREVIOUS calendar month (once every 6h or manual/prev-month forced scan)
      if (includePrevMonth && !shouldYield()) {
        if (!(await ensureForegroundIfHidden())) return;
        const prevMonth = getPreviousCalendarMonth();
        const prevMonthKey = `${prevMonth.year}-${pad2(prevMonth.month)}`;
        setStatus(
          `📅 Đang quét định kỳ tháng ${pad2(prevMonth.month)}/${prevMonth.year} (6 tiếng/lần)...`,
          "neutral"
        );
        const prevRes = await scanMonthWithNativeFilters({
          targetYear: prevMonth.year,
          targetMonth: prevMonth.month,
          checkOfficialReview: false,
        });
        if (prevRes?.completed && !prevRes?.aborted && !shouldYield()) {
          markPrevMonthSweepDone(prevMonthKey);
        }
      }

      if (!shouldYield()) {
        lastUnconfirmedSweepAtMs = Date.now();
      }
    } catch {
      // Never disturb withdrawal verification on any background sweep error!
    } finally {
      host.style.display = "";
      await closePortalFilterMenuIfOpen().catch(() => undefined);
      if (!isOnWithdrawOrderListRoute()) {
        await closeFollowUpConfirmModalIfOpen().catch(() => undefined);
        location.hash = "#/withdrawOrderList";
        activeRechargeFilter = "all";
        activeConfirmFilter = "all";
        portalFiltersDirty = false;
      }
      if (!shouldYield() && isOnWithdrawOrderListRoute()) {
        const liveCurMonth = getCurrentCalendarMonth();
        if (portalFiltersDirty) {
          await resetPortalFiltersToAll(() => false).catch(() => undefined);
        }
        if (!isPortalOnMonth(liveCurMonth.year, liveCurMonth.month)) {
          await restorePortalToCurrentMonth(() => false, { allowReloadFallback: true }).catch(
            () => undefined
          );
        }
      }
      if (tempPrevTabId !== null) {
        await sendBg({ type: "RESTORE_PREVIOUS_TAB", tabId: tempPrevTabId });
      }
      if (!shouldYield() && orderQueue.length === 0) {
        scrollToPosition(0);
      }
      unconfirmedSweepInFlight = false;
    }
  }

  function enqueueOrder(order) {
    if (!order || !order.id) return;
    lastVerifyActivityMs = Date.now();
    // Immediately abort any running low-priority background tasks so withdrawal bills NEVER wait!
    if (unconfirmedSweepInFlight) {
      unconfirmedSweepAbort = true;
    }
    if (officialReviewInFlight) {
      officialReviewAbort = true;
    }
    const prevAddedAt = handledOrderIds.get(order.id);
    if (prevAddedAt) {
      // 24/7 Watchdog: if an order was marked handled > 3 minutes ago, queue is idle, AND server STILL
      // says status='verifying', automatically recover and re-verify instead of stranding it forever!
      if (!verifyInFlight && Date.now() - prevAddedAt > 180_000) {
        handledOrderIds.delete(order.id);
      } else {
        return;
      }
    }
    handledOrderIds.set(order.id, Date.now());
    // Prune ancient handled entries (>30 min) so long-lived 24/7 tab keeps tiny memory footprint
    if (handledOrderIds.size > 300) {
      const cutoff = Date.now() - 30 * 60_000;
      for (const [k, ts] of handledOrderIds.entries()) {
        if (ts < cutoff) handledOrderIds.delete(k);
      }
    }
    orderQueue.push(order);
    void drainQueue();
  }

  async function pollOnce() {
    let res = await callApi(
      `/api/bigo/orders/verifying?bigoPaths=${encodeURIComponent(location.pathname + location.hash)}`,
      "GET"
    );
    if (!res.ok) {
      await sleep(1200);
      res = await callApi(
        `/api/bigo/orders/verifying?bigoPaths=${encodeURIComponent(location.pathname + location.hash)}`,
        "GET"
      );
    }
    if (!res.ok) {
      connected = false;
      setStatus(`Mất kết nối ZaloKC (127.0.0.1:4000): ${res.error}`, "err");
      return;
    }
    const wasOff = !connected;
    connected = true;
    if (wasOff) {
      setStatus("🟢 Đã kết nối ZaloKC Bot — sẵn sàng đối chiếu rút đậu Bigo!", "ok");
    }
    const list = Array.isArray(res.data?.orders) ? res.data.orders : [];
    for (const o of list) {
      if (o.status === "verifying") enqueueOrder(o);
    }

    // Secondary low-priority tasks: ONLY when ZERO withdrawal bills are verifying/queued!
    if (
      list.length === 0 &&
      !verifyInFlight &&
      orderQueue.length === 0 &&
      !unconfirmedSweepInFlight &&
      !officialReviewInFlight
    ) {
      const hint = res.data?.unconfirmedScanHint;
      if (typeof hint?.autoFollowUpSince === "string" && hint.autoFollowUpSince.trim()) {
        serverAutoFollowUpSinceStr = hint.autoFollowUpSince.trim();
      }
      if (Array.isArray(hint?.claimedFollowUpKeys)) {
        for (const k of hint.claimedFollowUpKeys) {
          if (k) serverClaimedFollowUpKeys.add(String(k));
        }
      }
      await prevMonthHydratePromise;
      const autoFollowUpEnabled = hint?.autoFollowUpOfficialReview !== false;
      const autoConfirmUnpaidEnabled = hint?.autoConfirmUnpaidOrder !== false;
      const prevMonthDueNow = isPrevMonthSweepDue();

      // Watchdog: NEVER leave the bigo.tv tab stranded on a detail page (#/withdrawOrderListDetail/...)!
      //  - If already confirmed ("Đã nhận đơn đặt"), return IMMEDIATELY to #/withdrawOrderList to welcome new bills.
      //  - Otherwise, if sitting idle on a detail page >= 15s, return cleanly to #/withdrawOrderList.
      if (isOnWithdrawOrderDetailRoute()) {
        if (!detailRouteIdleSinceMs) detailRouteIdleSinceMs = Date.now();
        const isClaimedView = Boolean(findAlreadyClaimedButton());
        if (isClaimedView || Date.now() - detailRouteIdleSinceMs >= 15_000) {
          detailRouteIdleSinceMs = 0;
          await returnToWithdrawOrderList(() => orderQueue.length > 0 || verifyInFlight);
          return;
        }
      } else {
        detailRouteIdleSinceMs = 0;
      }

      // Watchdog 2: NEVER allow bigo.tv to stay stuck on an orphaned confirmation modal (e.g. "Xác nhận thanh toán?" floating over #/withdrawOrderList)!
      if (isOnWithdrawOrderListRoute() && hasVisibleConfirmModalOverlay()) {
        await closeFollowUpConfirmModalIfOpen({ allowReloadFallback: true }).catch(() => undefined);
        return;
      }

      // Watchdog 3: NEVER allow bigo.tv to stay stuck on a previous/partial month (e.g. November or 12.01~12.01)!
      // Whenever idle on #/withdrawOrderList, auto-snap straight back to the full current month!
      if (isOnWithdrawOrderListRoute() && !location.hash.toLowerCase().includes("#/login")) {
        const curMonthNow = getCurrentCalendarMonth();
        const curRange = readPortalDateRange();
        if (curRange.startText && curRange.endText && !isPortalOnMonth(curMonthNow.year, curMonthNow.month)) {
          await closePortalFilterMenuIfOpen().catch(() => undefined);
          if (portalFiltersDirty) {
            await resetPortalFiltersToAll(() => orderQueue.length > 0 || verifyInFlight).catch(() => undefined);
          }
          await restorePortalToCurrentMonth(
            () => orderQueue.length > 0 || verifyInFlight,
            { allowReloadFallback: true }
          ).catch(() => undefined);
          return;
        }
      }

      const postReload = await sendBg({ type: "CONSUME_BIGO_UNCONF_RELOAD" });
      if (postReload?.ok && postReload.pending) {
        void runUnconfirmedBackgroundSweep({
          forced: true,
          skipReload: true,
          includePrevMonth: Boolean(postReload.includePrevMonth) || prevMonthDueNow,
          autoFollowUpEnabled,
          autoConfirmUnpaidEnabled,
        });
        return;
      }

      // Priority 2 (Fast Idle):
      //  - After 3s idle: handle ANY actionable visible cards immediately (0 reload cost, up to 20/pass, yields <50ms!)
      //  - Every 20s (after 5s idle): zero-F5 live Bigo filter check for "Không nhận đơn đặt" & "Chưa thanh toán"
      //    so brand-new orders are caught in seconds even on a static Vue DOM!
      if (
        (autoFollowUpEnabled || autoConfirmUnpaidEnabled) &&
        isOnWithdrawOrderListRoute() &&
        !location.hash.toLowerCase().includes("#/login") &&
        Date.now() - lastVerifyActivityMs >= IDLE_BEFORE_FOLLOWUP_MS
      ) {
        const visibleCards = parseWithdrawCards();
        const hasActionable = visibleCards.some(
          (c) =>
            (autoConfirmUnpaidEnabled &&
              (isCardEligibleForAutoConfirmUnpaid(c) ||
                isCardEligibleForAutoConfirmUnaccepted(c))) ||
            (autoFollowUpEnabled && isCardEligibleForAutoFollowUp(c))
        );
        const quickFilterDue = Boolean(
          autoConfirmUnpaidEnabled &&
            Date.now() - lastQuickFilterCheckAtMs >= QUICK_FILTER_CHECK_INTERVAL_MS &&
            Date.now() - lastVerifyActivityMs >= IDLE_BEFORE_QUICK_FILTER_MS &&
            getPortalFilterTriggers().length >= 2
        );
        if (hasActionable || quickFilterDue) {
          void runOfficialReviewFollowUpPass({
            maxPerPass: 20,
            allowOfficialReview: autoFollowUpEnabled,
            allowConfirmUnpaid: autoConfirmUnpaidEnabled,
            useNativeLiveFilters: quickFilterDue,
          });
          return;
        }
      }

      // Priority 3: Periodic 2.5-min F5 + full-system sweep of current month (+ previous month strictly every 6h,
      // or explicit manual scan / explicit previous-month force reminder — NEVER triggered by current-month force flags!)
      const forceCurrentNow = Boolean(hint?.hasForceRequests || hint?.manualScanRequested);
      const forcePrevNow = Boolean(hint?.hasPrevMonthForceRequests || hint?.manualScanRequested);
      const periodicDue = Boolean(
        (hint?.reminderEnabled || autoConfirmUnpaidEnabled || autoFollowUpEnabled) &&
          Date.now() - lastUnconfirmedSweepAtMs >= UNCONFIRMED_SWEEP_INTERVAL_MS &&
          Date.now() - lastVerifyActivityMs >= IDLE_AFTER_BILL_MS
      );
      if (forceCurrentNow || periodicDue) {
        void runUnconfirmedBackgroundSweep({
          forced: forceCurrentNow,
          skipReload: false,
          includePrevMonth: forcePrevNow || prevMonthDueNow,
          autoFollowUpEnabled,
          autoConfirmUnpaidEnabled,
        });
        return;
      }
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === "VERIFY_BIGO_WITHDRAW" && msg.order) {
      connected = true;
      enqueueOrder(msg.order);
      sendResponse({ ok: true });
      return true;
    }
    return false;
  });

  render();
  void pollOnce();
  const pollTimer = setInterval(() => void pollOnce(), 6000);

  const onVisibilityChange = () => {
    if (!document.hidden) void pollOnce();
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  window.__zaloKcBigoCleanup = () => {
    clearInterval(pollTimer);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    host.remove();
  };
})();
