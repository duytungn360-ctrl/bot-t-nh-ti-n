/*
 * ZaloKC Safe Auto-Relogin Helper for https://www.bigo.tv/ssr/login-iframe*
 * Security & Safety rules:
 *  - Credentials are NEVER hardcoded; fetched ONLY over local 127.0.0.1 with 256-bit X-Bridge-Token
 *    when auto-relogin is enabled by the user.
 *  - NEVER clicks, drags, or attempts to solve/bypass any CAPTCHA or OTP challenge.
 *    If Bigo requires manual verification, stops immediately and alerts the user in Dashboard.
 *  - Enforces a 60-second cooldown between login attempts so it never loops.
 */

(() => {
  const SCRIPT_VERSION = "2.8.12";
  if (window.__zaloKcBigoLoginVersion === SCRIPT_VERSION) return;
  window.__zaloKcBigoLoginVersion = SCRIPT_VERSION;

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

  function setNativeInputValue(inputEl, value) {
    const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    if (proto && proto.set) {
      proto.set.call(inputEl, String(value));
    } else {
      inputEl.value = String(value);
    }
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    inputEl.dispatchEvent(new Event("change", { bubbles: true }));
    inputEl.dispatchEvent(new Event("blur", { bubbles: true }));
  }

  async function waitForSelector(selector, timeoutMs = 4000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const el = document.querySelector(selector);
      if (el && el.offsetParent !== null) return el;
      await sleep(100);
    }
    return null;
  }

  function isCaptchaNaturallyVerified() {
    const box = document.querySelector("#captcha-box-login");
    if (!box) return true; // No captcha box rendered
    const text = (box.textContent || "").toLowerCase();
    return (
      text.includes("verification successful") ||
      text.includes("thành công") ||
      text.includes("✔") ||
      Boolean(box.querySelector(".success, .geetest_success, .nc_ok"))
    );
  }

  async function trySafeAutoRelogin() {
    // Only run inside reseller login iframe
    if (!location.href.includes("login-iframe")) return;

    const credRes = await callApi("/api/bigo/relogin-credentials", "GET");
    if (!credRes.ok || !credRes.data?.enabled || !credRes.data.phone || !credRes.data.password) {
      return;
    }

    const cooldown = await sendBg({ type: "ACQUIRE_BIGO_LOGIN_COOLDOWN" });
    if (!cooldown?.ok || !cooldown.allowed) return;

    await sleep(600);

    // 1. Switch from QR code login to Phone + Password mode if needed
    let phoneInput = document.querySelector('.phone-number-tab input[aria-label="Phone Number"]');
    if (!phoneInput || phoneInput.offsetParent === null) {
      const toggleBtn = document.querySelector("div.right-top-change");
      if (toggleBtn) {
        toggleBtn.click();
        phoneInput = await waitForSelector('.phone-number-tab input[aria-label="Phone Number"]', 4000);
      }
    }
    if (!phoneInput) return;

    // 2. Ensure Vietnam (+84) country code is selected
    const prefixEl = document.querySelector(".phone-number-tab p.phone-number-prev");
    const currentPrefix = (prefixEl?.textContent || "").trim();
    if (!currentPrefix.includes("+84")) {
      const countryInput = document.querySelector(".CountrySelect-Component input.current_selected");
      if (countryInput) {
        countryInput.click();
        await sleep(300);
        const items = Array.from(document.querySelectorAll(".country_list_box ul.country_list li"));
        const vnItem = items.find((li) => {
          const t = (li.textContent || "").toLowerCase();
          return t.includes("vietnam") || t.includes("việt nam") || t.includes("+84");
        });
        if (vnItem) {
          vnItem.click();
          await sleep(250);
        }
      }
    }

    // Strip leading "0" when +84 country code is active (e.g. "0962456332" -> "962456332")
    const rawPhone = String(credRes.data.phone).replace(/\D/g, "");
    const prefixAfter = (
      document.querySelector(".phone-number-tab p.phone-number-prev")?.textContent || ""
    ).trim();
    const formattedPhone =
      prefixAfter.includes("+84") && rawPhone.startsWith("0") ? rawPhone.slice(1) : rawPhone;

    // 3. Fill Phone & Password
    setNativeInputValue(phoneInput, formattedPhone);
    const passInput = await waitForSelector(
      '.password-tab input[aria-label="Password"][type="password"]',
      3000
    );
    if (!passInput) return;
    setNativeInputValue(passInput, String(credRes.data.password));

    // 4. Tick policy agreement checkbox if present and unchecked
    const agreeCb = document.querySelector("#enter_policy_agree_e input.enter_policy_agree_checkbox");
    if (agreeCb && !agreeCb.checked) {
      agreeCb.click();
      await sleep(150);
    }

    // 5. Passive check ONLY: wait up to 4.5s for captcha widget to already show natural verification.
    //    NEVER click, drag, or attempt to solve any CAPTCHA!
    let verified = false;
    const waitStart = Date.now();
    while (Date.now() - waitStart < 4500) {
      if (isCaptchaNaturallyVerified()) {
        verified = true;
        break;
      }
      await sleep(250);
    }

    if (!verified) {
      await callApi("/api/bigo/relogin-alert", "POST", {
        message:
          "Bigo yêu cầu xác minh thủ công (CAPTCHA/OTP) khi đăng nhập lại — anh mở tab bigo.tv để hoàn tất giúp em!",
      });
      return;
    }

    // 6. Click Submit once!
    const submitBtn = document.querySelector("button.btn-sumbit");
    if (submitBtn && !submitBtn.disabled) {
      submitBtn.click();
      await callApi("/api/bigo/relogin-alert", "POST", { message: null });
    }
  }

  void trySafeAutoRelogin();
})();
