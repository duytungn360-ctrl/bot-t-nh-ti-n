/*
 * ZaloKC Safe Auto-Relogin Helper for https://bcms.live/login*
 * Security & Safety rules:
 *  - Credentials are NEVER hardcoded; fetched ONLY over local 127.0.0.1:4000 with 256-bit X-Bridge-Token
 *    when auto-relogin is enabled by the user.
 *  - NEVER reads bcms.live cookies, localStorage, or sessionStorage.
 *  - NEVER attempts to solve or bypass any CAPTCHA, Turnstile, OTP, or 2FA challenge.
 *    If any verification challenge appears, stops immediately and alerts the Dashboard.
 *  - Coordinated by background.js with a single-leader lock (so multiple open bcms.live tabs
 *    NEVER submit duplicate logins), a 45s cooldown, and a 3-failure circuit breaker (15-min pause)
 *    so changed passwords can never lock the account.
 */

(() => {
  const SCRIPT_VERSION = "2.8.22";
  if (window.__zaloKcBcmsLoginVersion === SCRIPT_VERSION && chrome?.runtime?.id) return;
  if (typeof window.__zaloKcBcmsLoginCleanup === "function") {
    try {
      window.__zaloKcBcmsLoginCleanup();
    } catch {
      // ignore
    }
  }
  window.__zaloKcBcmsLoginVersion = SCRIPT_VERSION;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let attemptInFlight = false;

  function isOnLoginPage() {
    return location.pathname.toLowerCase().startsWith("/login");
  }

  function sendBg(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(res || { ok: false, error: "No response" });
        });
      } catch (err) {
        resolve({ ok: false, error: String(err) });
      }
    });
  }

  function callApi(path, method = "GET", body = null) {
    return sendBg({ type: "BRIDGE_API", path, method, body });
  }

  function isVisible(el) {
    if (!el) return false;
    if (el.offsetParent !== null) return true;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  async function waitForLoginForm(timeoutMs = 7000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (!isOnLoginPage()) return null;
      const usernameInput =
        document.querySelector('form input[name="username"]') ||
        document.querySelector('input[name="username"]');
      const passwordInput =
        document.querySelector('form input[name="password"]') ||
        document.querySelector('input[name="password"][type="password"]');
      const submitBtn =
        document.querySelector('form button[type="submit"]') ||
        document.querySelector('button[type="submit"]');
      if (
        usernameInput &&
        passwordInput &&
        submitBtn &&
        isVisible(usernameInput) &&
        isVisible(passwordInput)
      ) {
        return { usernameInput, passwordInput, submitBtn };
      }
      await sleep(120);
    }
    return null;
  }

  /**
   * Passive check ONLY: detects if a CAPTCHA / Turnstile / OTP / 2FA challenge is visible.
   * NEVER interacts with or attempts to bypass any verification gate!
   */
  function hasManualVerificationGate() {
    const gateSelectors = [
      'iframe[src*="recaptcha"]',
      'iframe[src*="hcaptcha"]',
      'iframe[src*="turnstile"]',
      'iframe[src*="challenges.cloudflare.com"]',
      '[class*="g-recaptcha"]',
      '[class*="h-captcha"]',
      '[class*="cf-turnstile"]',
      'input[name*="captcha" i]',
      'input[name*="otp" i]',
      'input[name*="2fa" i]',
      'input[name*="totp" i]',
      'input[autocomplete="one-time-code"]',
    ];
    for (const sel of gateSelectors) {
      const nodes = document.querySelectorAll(sel);
      for (const n of nodes) {
        if (isVisible(n)) return true;
      }
    }
    return false;
  }

  /**
   * Isolated-world fallback setter: clears input to "" first (so React detects a genuine value change
   * even if Chrome Autofill pre-filled the same string), waits 60ms, then sets the target value and blurs.
   */
  async function setReactFormInputFallback(inputEl, rawValue, useExecCommand = false) {
    const val = String(rawValue);
    const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    const setNative = (v) => {
      if (proto && proto.set) {
        proto.set.call(inputEl, v);
      } else {
        inputEl.value = v;
      }
    };

    try {
      inputEl.focus();
    } catch {
      // ignore
    }

    // Step A: Force value to "" and notify React so Chrome Autofill cannot mask the change!
    setNative("");
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(60);

    // Step B: Set target value
    if (useExecCommand) {
      try {
        if (typeof inputEl.select === "function") inputEl.select();
        document.execCommand("insertText", false, val);
      } catch {
        // fallback below
      }
    }
    if (!useExecCommand || inputEl.value !== val) {
      setNative(val);
    }

    try {
      inputEl.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: val,
        })
      );
    } catch {
      inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    }
    inputEl.dispatchEvent(new Event("change", { bubbles: true }));
    // Wait past bcms.live FieldText's 300ms debounce before blurring!
    await sleep(380);
    try {
      inputEl.blur();
    } catch {
      // ignore
    }
  }

  function extractVisibleLoginError() {
    const selectors = [
      ".euiToast--danger",
      ".euiCallOut--danger",
      ".euiFormErrorText",
      '[role="alert"]',
    ];
    for (const sel of selectors) {
      const els = Array.from(document.querySelectorAll(sel));
      for (const el of els) {
        if (!isVisible(el) || el.closest("#zalokc-bridge-root")) continue;
        const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (!txt) continue;
        // Ignore the initial SessionTerminated notice so we don't mistake it for a wrong-password error
        if (/session\s*terminated|phiên.*hết hạn|đăng nhập lại/i.test(txt) && txt.length < 160) {
          continue;
        }
        return txt.slice(0, 220);
      }
    }
    return null;
  }

  async function trySafeBcmsAutoRelogin() {
    if (!isOnLoginPage() || attemptInFlight) return;
    attemptInFlight = true;
    let lockAcquired = false;

    try {
      // Wait briefly on initial mount so SPA finishes checking tokens or redirecting if already logged in
      await sleep(700);
      if (!isOnLoginPage()) return;

      // Step 1: Check credentials FIRST (don't burn cooldown lock if disabled or unconfigured!)
      const credRes = await callApi("/api/bcms/relogin-credentials", "GET");
      if (!credRes.ok || !credRes.data?.enabled || !credRes.data.username || !credRes.data.password) {
        return;
      }

      if (!isOnLoginPage()) return;

      // Step 2: Acquire single-leader login lock + cooldown + circuit breaker from background.js
      const lockRes = await sendBg({ type: "ACQUIRE_BCMS_LOGIN_LOCK" });
      if (!lockRes?.ok || !lockRes.allowed) {
        return;
      }
      lockAcquired = true;

      // Step 3: Wait for bcms.live LoginPage form inputs
      const form = await waitForLoginForm(7000);
      if (!form) {
        if (!isOnLoginPage()) {
          // Another tab or session restore already logged in!
          await sendBg({ type: "BCMS_LOGIN_SUCCEEDED" });
          lockAcquired = false;
        } else {
          await sendBg({ type: "RELEASE_BCMS_LOGIN_LOCK" });
          lockAcquired = false;
        }
        return;
      }

      // Step 4: Passive CAPTCHA / OTP / 2FA safety guard — NEVER bypass!
      if (hasManualVerificationGate()) {
        await callApi("/api/bcms/relogin-alert", "POST", {
          message:
            "bcms.live yêu cầu xác minh thủ công (CAPTCHA/OTP) khi đăng nhập lại — anh mở tab bcms.live để hoàn tất giúp em!",
        });
        await sendBg({ type: "BCMS_LOGIN_FAILED", hardBlock: true });
        lockAcquired = false;
        return;
      }

      const username = String(credRes.data.username);
      const password = String(credRes.data.password);

      const waitButtonEnabled = async (ms) => {
        const start = Date.now();
        while (Date.now() - start < ms) {
          if (!isOnLoginPage()) return "left_login";
          if (!form.submitBtn.disabled && form.submitBtn.getAttribute("aria-disabled") !== "true") {
            return "enabled";
          }
          await sleep(100);
        }
        return !form.submitBtn.disabled ? "enabled" : "disabled";
      };

      // Step 5A (Primary): Fill in MAIN world so React's real _valueTracker & FieldText's 300ms
      // debounced onChange ALWAYS fire even when Chrome Password Manager autofilled the fields!
      await sendBg({
        type: "FILL_BCMS_LOGIN_MAIN_WORLD",
        username,
        password,
      });

      let btnState = await waitButtonEnabled(3500);
      if (btnState === "left_login") {
        await sendBg({ type: "BCMS_LOGIN_SUCCEEDED" });
        lockAcquired = false;
        return;
      }

      // Step 5B (Fallback): 2-step isolated-world clear + fill + 380ms debounce wait per input
      if (btnState === "disabled") {
        await setReactFormInputFallback(form.usernameInput, username, false);
        await setReactFormInputFallback(form.passwordInput, password, false);
        btnState = await waitButtonEnabled(1800);
      }

      if (btnState === "disabled") {
        await setReactFormInputFallback(form.usernameInput, username, true);
        await setReactFormInputFallback(form.passwordInput, password, true);
        btnState = await waitButtonEnabled(1800);
      }

      if (btnState === "left_login") {
        await sendBg({ type: "BCMS_LOGIN_SUCCEEDED" });
        lockAcquired = false;
        return;
      }

      if (
        btnState !== "enabled" ||
        form.usernameInput.value !== username ||
        form.passwordInput.value !== password
      ) {
        await callApi("/api/bcms/relogin-alert", "POST", {
          message:
            "Không thể kích hoạt nút đăng nhập trên bcms.live — anh kiểm tra lại tab bcms.live giúp em!",
        });
        await sendBg({ type: "BCMS_LOGIN_FAILED", hardBlock: false });
        lockAcquired = false;
        return;
      }

      // Final passive verification check right before clicking
      if (hasManualVerificationGate()) {
        await callApi("/api/bcms/relogin-alert", "POST", {
          message:
            "bcms.live yêu cầu xác minh thủ công (CAPTCHA/OTP) khi đăng nhập lại — anh mở tab bcms.live để hoàn tất giúp em!",
        });
        await sendBg({ type: "BCMS_LOGIN_FAILED", hardBlock: true });
        lockAcquired = false;
        return;
      }

      // Step 6: Click "Tiếp tục" ONCE!
      form.submitBtn.click();

      // Step 7: Wait up to 12s for bcms.live to authenticate and navigate away from /login
      const submitStart = Date.now();
      let loggedIn = false;
      while (Date.now() - submitStart < 12_000) {
        if (!isOnLoginPage()) {
          loggedIn = true;
          break;
        }
        // If a CAPTCHA/OTP popped up after submitting, stop immediately
        if (hasManualVerificationGate()) {
          await callApi("/api/bcms/relogin-alert", "POST", {
            message:
              "bcms.live yêu cầu xác minh bổ sung (CAPTCHA/OTP/2FA) — anh mở tab bcms.live để hoàn tất giúp em!",
          });
          await sendBg({ type: "BCMS_LOGIN_FAILED", hardBlock: true });
          lockAcquired = false;
          return;
        }
        await sleep(200);
      }

      if (loggedIn) {
        await callApi("/api/bcms/relogin-alert", "POST", { message: null, succeeded: true });
        await sendBg({ type: "BCMS_LOGIN_SUCCEEDED" });
        lockAcquired = false;
      } else {
        const errDetail = extractVisibleLoginError();
        await callApi("/api/bcms/relogin-alert", "POST", {
          message: errDetail
            ? `Tự động đăng nhập lại bcms.live thất bại: ${errDetail}`
            : "Tự động đăng nhập lại bcms.live thất bại (kiểm tra lại tên đăng nhập/mật khẩu ở tab BCMS.live).",
        });
        await sendBg({ type: "BCMS_LOGIN_FAILED", hardBlock: false });
        lockAcquired = false;
      }
    } catch {
      if (lockAcquired) {
        await sendBg({ type: "RELEASE_BCMS_LOGIN_LOCK" });
        lockAcquired = false;
      }
    } finally {
      if (lockAcquired) {
        await sendBg({ type: "RELEASE_BCMS_LOGIN_LOCK" });
      }
      attemptInFlight = false;
    }
  }

  // Watch both initial load AND React Router SPA redirects to /login!
  const watchTimer = setInterval(() => {
    if (isOnLoginPage() && !attemptInFlight) {
      void trySafeBcmsAutoRelogin();
    }
  }, 1500);

  const onMessage = (msg, _sender, sendResponse) => {
    if (msg && msg.type === "CHECK_BCMS_LOGIN") {
      if (isOnLoginPage()) {
        void trySafeBcmsAutoRelogin();
      }
      sendResponse({ ok: true, onLoginPage: isOnLoginPage() });
      return true;
    }
    return false;
  };
  chrome.runtime.onMessage.addListener(onMessage);

  if (isOnLoginPage()) {
    void trySafeBcmsAutoRelogin();
  }

  window.__zaloKcBcmsLoginCleanup = () => {
    clearInterval(watchTimer);
    chrome.runtime.onMessage.removeListener(onMessage);
  };
})();
