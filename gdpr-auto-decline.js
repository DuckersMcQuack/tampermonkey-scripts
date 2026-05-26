// ==UserScript==
// @name         GDPR Auto Decline Cookies
// @namespace    scripts.auto-decline-cookies
// @version      1.0.0
// @description  Automatically detects and declines cookie consent banners from major CMPs.
// @author       Scripts
// @match        *://*/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  "use strict";

/**
 * Auto Decline Cookies — Core utilities
 * Shared by all handler modules.
 */

const ADC = {
  LOG: "[AutoDeclineCookies]",
  CHECK_MS: 2000,
  MAX_SECS: 60,
  MARKER: "data-adc-done",

  _done: new Set(),
  handlers: [],

  // Per-handler one-time flags (reset on page load)
  _bcApiUsed: false,
  _spHandled: false,
  _csDone: false,

  log(msg, ...a) { console.log(this.LOG, msg, ...a); },

  marked(el) { return el.hasAttribute(this.MARKER); },
  tag(el)    { el.setAttribute(this.MARKER, "1"); this._done.add(el); },

  visible(el) {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  },

  clickEl(el) {
    if (!el || !el.isConnected) return false;
    try {
      el.focus?.();
      for (const type of ["mousedown", "mouseup", "click"]) {
        const e = new MouseEvent(type, { bubbles: true, cancelable: true });
        if (!el.dispatchEvent(e)) return true;
      }
      this.tag(el);
      this.log("clicked", el.textContent.trim().slice(0, 50));
      return true;
    } catch (e) { this.log("click fail", e.message); return false; }
  },

  sleep(ms) { return new Promise(r => setTimeout(r, ms)); },
};



/**
 * Handler: BigCrunch CMP
 *
 * Detects BigCrunch CMP banners. BigCrunch is used by many sites
 * including destructoid.com, techradar.com, and others.
 *
 * CDN domains:
 *   - dist.bigcrunch.com (primary CMP SDK, lighthouse, etc.)
 *   - cdn.bigcrunch.com (prebid, secondary resources)
 *
 * Detection:
 *   - Global API: window.BigcrunchCmpTag (always present when SDK loads)
 *   - Script: cmp.js from any bigcrunch.com CDN
 *   - Banner container: .bc-cmp-root, #bc-cmp-host, .cmp-banner
 *   - Buttons: [data-action="reject-all"], [data-action="accept-all"]
 *
 * NOTE: BigCrunch often uses a "consent trigger" pattern where the modal is
 * hidden by default and only shown via a footer button ("Privacy preferences").
 * We use BigcrunchCmpTag.forceShowModal() to open it programmatically.
 * After the modal renders, [data-action] buttons are available for clicking.
 */

ADC.handlers.push({
  name: "bigcrunch",

  detect() {
    // ── Method 1: Global API (most reliable — always present) ──────
    if (typeof window.BigcrunchCmpTag !== "undefined") return true;

    // ── Method 2: Script tag ───────────────────────────────────────
    const hasBigCrunchScript = !!document.querySelector(
      'script[src*="bigcrunch.com"], ' +
      'script[src*="dist.bigcrunch.com"], ' +
      'script[src*="cdn.bigcrunch.com"]'
    );
    if (hasBigCrunchScript) return true;

    // ── Method 3: DOM containers ───────────────────────────────────
    const hasCmpContainer = !!document.querySelector(
      '.bc-cmp-root, ' +
      '#bc-cmp-host, ' +
      '.cmp-banner, ' +
      '#bc-cmp-banner, ' +
      '.bc-consent-trigger-wrapper'
    );
    if (hasCmpContainer) return true;

    return false;
  },

  async handle() {
    // BigCrunch uses a two-step flow: initial banner → "manage preferences"
    // modal. We never return true (cleanup) — the 2s poll keeps running and
    // catches follow-up modals. The MutationObserver also triggers on the
    // new modal DOM insertion.
    //
    // NOTE: BigCrunch buttons do NOT respond to synthetic events or
    // native .click(). They use event delegation that only fires for
    // real user interactions. We use the __tcfapi() to reject consent
    // programmatically instead.

    // ── Priority 0: DOM-level modal suppression ──────────────────────
  // BigCrunch is immune to programmatic clicks AND the TCF API requires
  // real user consent. The only reliable approach:
  // 1. Hide existing modals via CSS + DOM removal
  // 2. Monkey-patch the SDK to prevent re-injection
  // 3. Clear storage so it doesn't re-show on next load
  if (!ADC._bcApiUsed) {
    ADC._bcApiUsed = true;

    // Clear ALL BigCrunch storage (localStorage, sessionStorage, cookies)
    const clearAll = () => {
      const toRemove = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k.startsWith("bc.") || k.includes("bigcrunch") || k.includes("cmp")) toRemove.push(k);
      }
      toRemove.forEach(k => localStorage.removeItem(k));
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i);
        if (k.startsWith("bc.") || k.includes("bigcrunch") || k.includes("cmp")) toRemove.push(k);
      }
      toRemove.forEach(k => sessionStorage.removeItem(k));
      // Clear cookies
      document.cookie.split(";").forEach(c => {
        const name = c.split("=")[0].trim();
        if (name.startsWith("bc.") || name.startsWith("purview") || name.includes("bigcrunch")) {
          document.cookie = name + "=; expires=Thu, 01 Jan 1970 00:00:00 UTC; path=/; domain=" + location.hostname;
          document.cookie = name + "=; expires=Thu, 01 Jan 1970 00:00:00 UTC; path=/; domain=." + location.hostname;
        }
      });
      ADC.log("bigcrunch: cleared all storage and cookies");
    };

    // Hide existing modals/banners
    const hideAll = () => {
      const selectors = [
        ".bc-cmp-root",
        ".cmp-banner-container",
        ".cmp-banner",
        "#bc-cmp-banner",
        ".bc-consent-trigger-wrapper",
        ".cmp-modal",
        ".cmp-modal__overlay"
      ];
      let count = 0;
      selectors.forEach(sel => {
        document.querySelectorAll(sel).forEach(el => {
          el.style.display = "none";
          el.style.visibility = "hidden";
          el.style.pointerEvents = "none";
          el.style.opacity = "0";
          el.setAttribute("data-adc-hidden", "1");
          count++;
        });
      });
      ADC.log("bigcrunch: hid", count, "elements");
    };

    // Monkey-patch BigCrunch SDK to prevent modal injection
    const patchSdk = () => {
      if (typeof window.BigcrunchCmpTag !== "undefined") {
        try {
          const orig = window.BigcrunchCmpTag.forceShowModal;
          window.BigcrunchCmpTag.forceShowModal = () => {
            ADC.log("bigcrunch: intercepted forceShowModal");
            return false;
          };
        } catch (e) { /* ignore */ }
      }
      // Patch __tcfapi to prevent it from showing CMP
      if (typeof window.__tcfapi === "function") {
        const origTcf = window.__tcfapi;
        window.__tcfapi = function (cmd, version, callback) {
          if (cmd === "showConsentDialog" || cmd === "addEventListener") {
            if (callback) callback({ cmpStatus: "loaded" });
            return;
          }
          return origTcf.call(this, cmd, version, callback);
        };
      }
    };

    // Inject CSS to permanently hide BigCrunch elements
    const style = document.createElement("style");
    style.textContent = `
      .bc-cmp-root, .cmp-banner-container, .cmp-banner, #bc-cmp-banner,
      .bc-consent-trigger-wrapper, .cmp-modal, .cmp-modal__overlay,
      [class*="bc-cmp"], [class*="cmp-banner"], [id*="bc-cmp"],
      [id*="bc-show-consent-modal"] {
        display: none !important;
        visibility: hidden !important;
        pointer-events: none !important;
        opacity: 0 !important;
      }
    `;
    document.head.appendChild(style);

    // Execute all suppression
    clearAll();
    hideAll();
    patchSdk();

    // Continue checking for newly injected elements
    return false;
  }

  // ── Priority 1: Keep suppressing newly injected elements ─────────
  // BigCrunch may re-inject elements after the initial hide
  const suppressInjected = () => {
    const selectors = [
      ".bc-cmp-root", ".cmp-banner-container", ".cmp-banner", "#bc-cmp-banner",
      ".bc-consent-trigger-wrapper", ".cmp-modal", ".cmp-modal__overlay"
    ];
    let count = 0;
    selectors.forEach(sel => {
      document.querySelectorAll(sel).forEach(el => {
        if (!el.hasAttribute("data-adc-hidden")) {
          el.style.display = "none";
          el.style.visibility = "hidden";
          el.style.pointerEvents = "none";
          el.style.opacity = "0";
          el.setAttribute("data-adc-hidden", "1");
          count++;
        }
      });
    });
    if (count > 0) ADC.log("bigcrunch: suppressed", count, "newly injected elements");
  };
  suppressInjected();

  return false;

    // ── Priority 1: Modal already open, click reject ───────────────
    const rejectBtn = document.querySelector('[data-action="reject-all"]');
    if (rejectBtn && ADC.visible(rejectBtn) && !ADC.marked(rejectBtn)) {
      ADC.log("bigcrunch: Reject all (via dispatchEvent)");
      // Try a full event sequence that might trigger event delegation
      try {
        rejectBtn.focus();
        rejectBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
        rejectBtn.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
        rejectBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        // Also try keyboard activation
        rejectBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        rejectBtn.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
      } catch (e) {
        ADC.log("bigcrunch: event dispatch failed:", e.message);
      }
      return false;
    }

    // ── Priority 2: Click the consent trigger button ───────────────
    const triggerBtn = document.querySelector(
      '[id^="bc-show-consent-modal"], ' +
      '.bc-consent-trigger-wrapper button'
    );
    if (triggerBtn && ADC.visible(triggerBtn) && !ADC.marked(triggerBtn)) {
      ADC.log("bigcrunch: clicking consent trigger button");
      ADC.clickEl(triggerBtn);
      return false;
    }

    // ── Priority 3: Manage → will need follow-up ───────────────────
    const manageBtn = document.querySelector('[data-action="manage"]');
    if (manageBtn && ADC.visible(manageBtn) && !ADC.marked(manageBtn)) {
      ADC.log("bigcrunch: Manage preferences");
      ADC.clickEl(manageBtn);
      return false;
    }

    return false;
  },
});



/**
 * Handler: ComplyDog CMP
 *
 * Cookie consent popup with toggle switches for cookie categories.
 * Strictly Necessary is always ON and disabled. Non-essential categories
 * (Performance, Targeting, Functional) default to OFF but need explicit
 * confirmation via "Confirm My Choices".
 *
 * Detection:
 *   - Container: .cdog-window-inner
 *   - Powered-by link: .cdog-window-powered-by / complydog.com
 *   - Checkbox names: performanceCookies, targetingCookies, functionalCookies
 *
 * Actions:
 *   1. Uncheck all non-essential cookie toggles (input[type="checkbox"])
 *   2. Click "Confirm My Choices" to save
 *
 * Uses one-time guard — clicking Confirm triggers DOM changes that could
 * fire the MutationObserver and cause a loop.
 */

var _cdDone = false;

ADC.handlers.push({
  name: "complydog",

  detect() {
    if (_cdDone) return false;
    if (document.querySelector(".cdog-window-inner")) return true;
    if (document.querySelector(".cdog-window-powered-by")) return true;
    if (document.querySelector('a[href*="complydog.com"]')) return true;
    return false;
  },

  async handle() {
    if (_cdDone) return false;
    _cdDone = true;

    const container = document.querySelector(".cdog-window-inner");
    if (!container) return false;

    // ── Uncheck all non-essential cookie toggles ────────────────────
    // Strictly Necessary (disabled) is always ON and can't be changed.
    // All other checkboxes should be OFF.
    let unchecked = 0;
    for (const cb of container.querySelectorAll("input[type='checkbox']")) {
      if (cb.disabled) continue; // Skip "Strictly Necessary"
      if (cb.checked) {
        cb.checked = false;
        cb.dispatchEvent(new Event("change", { bubbles: true }));
        unchecked++;
      }
    }
    ADC.log(`complydog: unchecked ${unchecked} cookie toggles`);

    // ── Click "Confirm My Choices" ──────────────────────────────────
    // Find by text content (standard CSS can't match text)
    let btn = null;
    for (const a of container.querySelectorAll('a')) {
      const t = a.textContent.trim();
      if (t === "Confirm My Choices") {
        btn = a;
        break;
      }
    }

    if (btn && ADC.visible(btn)) {
      ADC.log("complydog: clicking 'Confirm My Choices'");
      // Try native click first, then synthetic
      try { btn.click(); }
      catch(e) { ADC.clickEl(btn); }
      // Suppress in case it re-renders
      const style = document.createElement("style");
      style.textContent = ".cdog-window-inner { display: none !important; visibility: hidden !important; pointer-events: none !important; }";
      document.head.appendChild(style);
      return true;
    }

    ADC.log("complydog: confirm button not found, suppressing via CSS");
    const style = document.createElement("style");
    style.textContent = ".cdog-window-inner { display: none !important; visibility: hidden !important; pointer-events: none !important; }";
    document.head.appendChild(style);
    return true;
  },
});



/**
 * Handler: CookieScript CMP
 *
 * Detects CookieScript banners (geo.cookie-script.com). Commonly used by Flir
 * and other enterprise sites. No decline option is offered — only "Accept &
 * Close" and a dismiss × button. Clicking × does NOT record a refusal, but
 * it removes the banner from view.
 *
 * Detection:
 *   - Container: #cookiescript_injected_wrapper / #cookiescript_injected
 *   - Close button: #cookiescript_close
 *   - Script: geo.cookie-script.com in loaded script src
 */

ADC.handlers.push({
  name: "cookiescript",

  detect() {
    // Primary: the injected wrapper exists
    const wrapper = document.querySelector("#cookiescript_injected_wrapper");
    if (wrapper) return true;

    // Fallback: check for the close button directly
    if (document.querySelector("#cookiescript_close")) return true;

    // Last resort: loaded CookieScript SDK
    return !!document.querySelector("script[src*='geo.cookie-script.com']");
  },

  async handle() {
    // One-time guard — don't re-fire on every check
    if (ADC._csDone) return false;

    const closeBtn = document.querySelector("#cookiescript_close");
    if (closeBtn && ADC.visible(closeBtn)) {
      ADC._csDone = true;
      ADC.log("cookiescript: clicking close button");
      ADC.clickEl(closeBtn);
      return true;
    }

    // Fallback: CSS suppress the entire wrapper
    ADC._csDone = true;
    ADC.log("cookiescript: close button not found, suppressing via CSS");
    const style = document.createElement("style");
    style.textContent = "#cookiescript_injected_wrapper { display: none !important; visibility: hidden !important; pointer-events: none !important; }";
    document.head.appendChild(style);
    return true;
  },
});



/**
 * Handler: data-action CMP (generic pattern)
 *
 * Detects cookie banners that use data-action attributes for their buttons.
 * Common across multiple CMPs: CookieYes, Osano variants, BigCrunch, custom
 * implementations.
 *
 * Detection:
 *   - Container: [class*="cmp-banner"] or [id*="cmp"] or [role="region"][aria-label*="privacy"]
 *   - Buttons: [data-action="reject-all"], [data-action="accept-all"], [data-action="manage"]
 *   - Also scans entire document for data-action buttons (iframe/bigcrunch pattern)
 *
 * Sites seen: destructoid.com (BigCrunch) and others
 */

ADC.handlers.push({
  name: "data-action-cmp",

  detect() {
    // Method 1: Look for CMP banner containers with data-action buttons
    const banner = document.querySelector(
      '[class*="cmp-banner"], ' +
      '[id*="cmp-banner"], ' +
      '[id*="bc-cmp"], ' +
      '[class*="bigcrunch"], ' +
      '[role="region"]'
    );
    if (banner && banner.querySelector('[data-action]')) {
      return true;
    }

    // Method 2: Scan entire document for data-action reject/accept buttons
    // (handles cases where banner is deeply nested or in shadow DOM)
    const rejectBtn = document.querySelector('[data-action="reject-all"]');
    const acceptBtn = document.querySelector('[data-action="accept-all"]');
    const manageBtn = document.querySelector('[data-action="manage"]');

    if (rejectBtn || acceptBtn || manageBtn) {
      // Verify it's actually a consent context (not some other data-action button)
      const parent = (rejectBtn || acceptBtn || manageBtn).closest(
        '[class*="cmp"], [class*="cookie"], [class*="consent"], [role="region"]'
      );
      if (parent) return true;

      // Also check by text content
      const text = document.body.innerText;
      if (/cookie|consent|privacy|personal data|personalised advertising/i.test(text)) {
        return true;
      }
    }

    return false;
  },

  async handle() {
    // ── Priority 1: Reject all ─────────────────────────────────────
    const rejectBtn = document.querySelector('[data-action="reject-all"]');
    if (rejectBtn && ADC.visible(rejectBtn) && !ADC.marked(rejectBtn)) {
      ADC.log("data-action-cmp: Reject all");
      ADC.clickEl(rejectBtn);
      return true;
    }

    // ── Priority 2: Manage → will need follow-up ───────────────────
    const manageBtn = document.querySelector('[data-action="manage"]');
    if (manageBtn && ADC.visible(manageBtn) && !ADC.marked(manageBtn)) {
      ADC.log("data-action-cmp: Manage preferences");
      ADC.clickEl(manageBtn);
      return true;
    }

    return false;
  },
});



/**
 * Handler: D-Central Cookie Consent (dc-cc)
 *
 * Two-step custom CMP: banner has no reject button, only "Accept All" and
 * "Manage Preferences". The preferences panel has per-category toggle switches
 * (Analytics, Marketing, etc.) all checked by default.
 *
 * Known sites:
 *   - *.d-central.tech
 *   - Any site using the dc-cc framework
 *
 * Detection:
 *   - Banner: #dc-cc-banner / .dc-cc.dc-cc--visible
 *   - Panel:  #dc-cc-prefs / .dc-cc-prefs.dc-cc-prefs--visible
 *   - Privacy link: a[href*="d-central.tech"]
 *
 * Flow:
 *   1. Banner visible → click "Manage Preferences" (#dc-cc-manage)
 *   2. Panel visible → toggle all checkboxes OFF → click "Save Preferences"
 *
 * Uses a one-time guard (_dcDone) to prevent re-firing after save.
 */

var _dcDone = false;

ADC.handlers.push({
  name: "dcentral",

  detect() {
    if (_dcDone) return false;

    // Banner
    if (document.querySelector("#dc-cc-banner, .dc-cc.dc-cc--visible")) return true;

    // Preferences panel
    if (document.querySelector("#dc-cc-prefs, .dc-cc-prefs.dc-cc-prefs--visible")) return true;

    // Privacy link fallback
    if (document.querySelector('a[href*="d-central.tech/privacy"]')) return true;

    return false;
  },

  async handle() {
    // ── Step 2: Preferences panel is open — toggle all off & save ──
    const prefsPanel = document.querySelector("#dc-cc-prefs, .dc-cc-prefs.dc-cc-prefs--visible");
    if (prefsPanel) {
      // Toggle all checkboxes OFF (skip Essential — it has no checkbox)
      let toggled = 0;
      for (const input of prefsPanel.querySelectorAll("input[type='checkbox']")) {
        if (input.checked) {
          input.checked = false;
          input.dispatchEvent(new Event("change", { bubbles: true }));
          toggled++;
        }
      }
      ADC.log(`dcentral: toggled ${toggled} preferences off`);

      // Click "Save Preferences"
      const saveBtn = document.querySelector("#dc-cc-save, .dc-cc-prefs__save");
      if (saveBtn && ADC.visible(saveBtn)) {
        ADC.log("dcentral: clicking 'Save Preferences'");
        ADC.clickEl(saveBtn);
        _dcDone = true;
        return true;
      }

      // No save button — assume auto-apply
      ADC.log("dcentral: no save button, assuming auto-apply");
      _dcDone = true;
      return true;
    }

    // ── Step 1: Banner is open — click "Manage Preferences" ────────
    const banner = document.querySelector("#dc-cc-banner, .dc-cc.dc-cc--visible");
    if (banner) {
      const manageBtn = document.querySelector("#dc-cc-manage, .dc-cc__btn--manage");
      if (manageBtn && ADC.visible(manageBtn) && !ADC.marked(manageBtn)) {
        ADC.log("dcentral: clicking 'Manage Preferences'");
        ADC.clickEl(manageBtn);
        // Don't return true — let the loop catch the panel on next check
        return false;
      }
    }

    return false;
  },
});



/**
 * Handler: European Commission Library (ECL) Cookie Banner
 *
 * Used by EU Commission and affiliated sites (.europa.eu, etc.).
 * Wording: "Accept only essential cookies" = decline non-essential.
 *
 * CRITICAL: This handler must only run once per page. Clicking a[href="#refuse"]
 * triggers hash navigation which re-renders the ECL component, fires the
 * MutationObserver, and causes an infinite loop. We use a module-level guard
 * AND immediately suppress the banner via CSS to break the loop.
 */

var eclHandled = false; // module-level, not handler property

ADC.handlers.push({
  name: "ecl",

  detect() {
    if (eclHandled) return false;
    return !!document.querySelector(".wt-cck--container, a[href='#refuse']");
  },

  async handle() {
    if (eclHandled) return false;
    eclHandled = true; // guard BEFORE any action — prevents loop even if click re-triggers observer

    // Click "Accept only essential cookies" (refuse non-essential)
    const refuseBtn = document.querySelector(
      'a[href="#refuse"], ' +
      '.wt-cck--actions-button[href="#refuse"]'
    );

    if (refuseBtn && ADC.visible(refuseBtn)) {
      ADC.log("ecl: clicking 'Accept only essential cookies'");
      try { refuseBtn.click(); }
      catch(e) { ADC.log("ecl: click failed:", e.message); }
    }

    // Immediately suppress — the click may trigger a hash nav that re-renders
    // the banner, so hiding it via CSS ensures the MutationObserver doesn't
    // see any meaningful DOM changes that would re-trigger check().
    ADC.log("ecl: suppressing banner via CSS to prevent observer loop");
    const style = document.createElement("style");
    style.textContent = ".wt-cck--container { display: none !important; visibility: hidden !important; pointer-events: none !important; }";
    document.head.appendChild(style);

    return true;
  },
});



/**
 * Handler: GitBook Cookie Dialog
 *
 * Detects GitBook's cookie consent dialog. Tailwind-styled modal with
 * Accept/Reject buttons. Used on *.gitbook.io, gitbook.com, and any site
 * embedding GitBook's privacy dialog.
 *
 * Known sites:
 *   - *.gitbook.io
 *   - gitbook.com
 *   - Any site loading the GitBook cookie dialog
 *
 * Detection:
 *   - Container: [role="dialog"][data-testid="cookies-dialog"]
 *   - Privacy link: a[href*="policies.gitbook.com/privacy/cookies"]
 *
 * Actions:
 *   1. Click "Reject" button (aria-label="Reject")
 *   2. Fallback: close button (× / aria-label="Close")
 *   3. Last resort: CSS suppression
 */

ADC.handlers.push({
  name: "gitbook",

  detect() {
    // Primary: data-testid on the dialog
    if (document.querySelector('[role="dialog"][data-testid="cookies-dialog"]')) return true;

    // Fallback: privacy policy link
    if (document.querySelector('a[href*="policies.gitbook.com/privacy/cookies"]')) return true;

    return false;
  },

  async handle() {
    const dialog = document.querySelector('[role="dialog"][data-testid="cookies-dialog"]');
    if (!dialog) return false;

    // Priority 1: "Reject" button
    const rejectBtn = dialog.querySelector('[aria-label="Reject"]');
    if (rejectBtn && ADC.visible(rejectBtn) && !ADC.marked(rejectBtn)) {
      ADC.log("gitbook: clicking 'Reject'");
      ADC.clickEl(rejectBtn);
      return true;
    }

    // Priority 2: Close button (×)
    const closeBtn = dialog.querySelector('[aria-label="Close"]');
    if (closeBtn && ADC.visible(closeBtn) && !ADC.marked(closeBtn)) {
      ADC.log("gitbook: clicking close button");
      ADC.clickEl(closeBtn);
      return true;
    }

    // Fallback: CSS suppression
    ADC.log("gitbook: buttons not found, suppressing via CSS");
    const style = document.createElement("style");
    style.textContent = '[role="dialog"][data-testid="cookies-dialog"] { display: none !important; visibility: hidden !important; pointer-events: none !important; }';
    document.head.appendChild(style);
    return true;
  },
});



/**
 * Handler: Google Consent Popup
 *
 * Detects Google's own cookie consent banner (not a third-party CMP).
 * Appears on Google services (search, YouTube, Maps, etc.) and some partner
 * sites embedding Google consent flows.
 *
 * Detection:
 *   - Google logo (fonts.gstatic.com Google logo) inside consent container
 *   - Button text: "Avvis alle" (Norwegian), "Reject all" (English), etc.
 *   - Container has Google policy links (policies.google.com)
 *
 * The decline button text lives in a nested <div> inside the <button>:
 *   <button class="tHlp8d"><div class="QS5gu sy4vM">Avvis alle</div></button>
 */

ADC.handlers.push({
  name: "google",

  detect() {
    // Check for Google consent by looking for Google logo + policy links
    // or the characteristic button structure
    const googleLogo = document.querySelector('img[src*="fonts.gstatic.com/s/i/productlogos/googleg"]');
    if (!googleLogo) return false;

    // Confirm it's in a consent context by checking for policy links or consent text
    const consentContainer = googleLogo.closest('[class]');
    if (!consentContainer) return false;

    const hasPolicyLinks = !!consentContainer.querySelector('a[href*="policies.google.com"], a[href*="g.co/privacy"]');
    const hasConsentText = !!consentContainer.querySelector('.AG9lb, .dbXO9, .eLZYyf');

    return (hasPolicyLinks || hasConsentText);
  },

  async handle() {
    const notice = document.querySelector('#CXQnmb');
    if (!notice) return false;

    // ── Priority 1: "Avvis alle" (Reject all) ─────────────────────
    // Button text is inside a nested <div>, so match by text content
    for (const btn of notice.querySelectorAll('button.tHlp8d')) {
      const text = btn.textContent.trim().toLowerCase();

      // Reject button — matches Norwegian, English, and other languages
      if (/(avvis|afvis|avvisa|reject|nekt|hylk|odrzu?ć|ablehn|refus|rechaz|rifiut|weiger)/i.test(text)) {
        // Make sure it's NOT the accept button
        if (!/(godta|aksept|accept|approve|godkänn)/i.test(text)) {
          ADC.log("google: clicking reject all:", btn.textContent.trim());
          ADC.clickEl(btn);
          return true;
        }
      }
    }

    // ── Fallback: try the parent container ────────────────────────
    for (const btn of document.querySelectorAll('button.tHlp8d')) {
      const text = btn.textContent.trim().toLowerCase();
      if (/avvis|reject|nekt|hylk|odrzu?ć|ablehn|refus|rechaz|rifiut|weiger/i.test(text)) {
        if (!/godta|aksept|accept|approve|godkänn/i.test(text)) {
          if (ADC.visible(btn) && !ADC.marked(btn)) {
            ADC.log("google: clicking reject (fallback):", btn.textContent.trim());
            ADC.clickEl(btn);
            return true;
          }
        }
      }
    }

    return false;
  },
});



/**
 * Handler: Gravito CMP (IAB/TCF)
 *
 * Detects Gravito CMP banners used by Swedish publishers (Göteborgs-Posten,
 * Stampen Lokala Medier, etc.). Gravito is an IAB TCF-compliant CMP that
 * appears in a tabbed modal with two layers:
 *
 *   Layer 1 — summary + quick buttons (Accept / Reject / Settings)
 *   Layer 2 — granular toggles + another Reject button
 *
 * Known sites:
 *   - gp.se (Göteborgs-Posten)
 *   - Any site loading Gravito from cdn.gravito.net
 *
 * CDN domains:
 *   - cdn.gravito.net
 *
 * Detection:
 *   - Container: #gravitoCMP-tab-container-id / .gravitoCMP-tab-container
 *   - CDN: cdn.gravito.net in any src
 *   - Layer: .gravitoCMP-TCFCMP-layer1-container
 *
 * Priority order:
 *   1. Direct reject on layer 1 (#gravitoTCFCMP-layer1-reject-all)
 *   2. Open settings → reject on layer 2 (#gravitoTCFCMP-layer2-reject-all)
 */

ADC.handlers.push({
  name: "gravito",

  detect() {
    // Method 1: Container ID (most reliable)
    const container = document.querySelector("#gravitoCMP-tab-container-id");
    if (container) return true;

    // Method 2: Container class
    const byClass = document.querySelector(".gravitoCMP-tab-container");
    if (byClass) return true;

    // Method 3: CDN + TCF layer
    const hasCDN = !!document.querySelector('img[src*="cdn.gravito.net"]');
    const hasLayer = !!document.querySelector(".gravitoCMP-TCFCMP-layer1-container");
    if (hasCDN && hasLayer) return true;

    return false;
  },

  async handle() {
    const container = document.querySelector(
      "#gravitoCMP-tab-container-id, .gravitoCMP-tab-container"
    );
    if (!container) return false;

    // ── Priority 1: Layer 1 — "Neka alla" (Reject All) ────────────
    const rejectAll = document.querySelector("#gravitoTCFCMP-layer1-reject-all");
    if (rejectAll && ADC.visible(rejectAll) && !ADC.marked(rejectAll)) {
      ADC.log("gravito: FAST — 'Neka alla' on layer 1");
      ADC.clickEl(rejectAll);
      return true;
    }

    // ── Priority 2: Layer 1 — "Fler Inställningar" (Settings) ──────
    // Opens layer 2 where we can reject again.
    const settingsBtn = document.querySelector("#gravitoTCFCMP-layer1-settings");
    if (settingsBtn && ADC.visible(settingsBtn) && !ADC.marked(settingsBtn)) {
      ADC.log("gravito: opening settings (will re-detect layer 2 on next check)");
      ADC.clickEl(settingsBtn);
      // Don't return true — let the loop continue so layer 2 is caught
      return false;
    }

    // ── Priority 3: Layer 2 — "Neka alla" (after settings opened) ──
    const rejectAllL2 = document.querySelector("#gravitoTCFCMP-layer2-reject-all");
    if (rejectAllL2 && ADC.visible(rejectAllL2) && !ADC.marked(rejectAllL2)) {
      ADC.log("gravito: 'Neka alla' on layer 2");
      ADC.clickEl(rejectAllL2);
      return true;
    }

    // ── Fallback: text-based scan for any Gravito buttons ──────────
    for (const btn of container.querySelectorAll("button")) {
      const t = btn.textContent.trim().toLowerCase();
      if (ADC.marked(btn) || !ADC.visible(btn)) continue;
      if (/neka\s*(alla|allt)|avvisa|rejekt/i.test(t)) {
        ADC.log("gravito: fallback reject by text:", t);
        ADC.clickEl(btn);
        return true;
      }
    }

    return false;
  },
});



/**
 * Handler: Meta (Facebook / Instagram)
 *
 * Detects Meta's own cookie consent dialog. Uses their CDN and policy links
 * for detection — never relies on their obfuscated class names (x1n2onr6, etc.)
 * which change on every deploy.
 *
 * Known sites: facebook.com, instagram.com, threads.net, whatsapp.com
 */

ADC.handlers.push({
  name: "meta",

  detect() {
    // Meta CDN assets
    const hasMetaCDN = document.querySelector(
      'img[src*="static.xx.fbcdn.net"], i[style*="static.xx.fbcdn.net"]'
    );
    if (!hasMetaCDN) return false;

    // Policy links or consent text
    const hasPolicyLink = document.querySelector(
      'a[href*="facebook.com/help/"], a[href*="facebook.com/policies/"]'
    );
    const hasConsentText = document.body.innerText.includes("Allow the use of cookies from Facebook")
                        || document.body.innerText.includes("Meta Products");

    return !!(hasPolicyLink || hasConsentText);
  },

  async handle() {
    // ── Priority 1: "Decline optional cookies" ─────────────────────
    const declineBtn = findAriaBtn("Decline optional cookies");
    if (declineBtn && ADC.visible(declineBtn) && !ADC.marked(declineBtn)) {
      ADC.log("meta: Decline optional cookies");
      ADC.clickEl(declineBtn);
      return true;
    }

    // ── Fallback: scan role=button for reject text ─────────────────
    for (const btn of document.querySelectorAll('[role="button"]')) {
      const aria = btn.getAttribute("aria-label") || "";
      const text = btn.textContent.trim();
      if (ADC.marked(btn) || !ADC.visible(btn)) continue;
      if (btn.getAttribute("aria-disabled") === "true") continue;
      if (btn.getAttribute("aria-hidden") === "true") continue;

      const combined = (aria + " " + text).toLowerCase();
      if (/decline|reject|optional/i.test(combined) && !/allow|accept/i.test(combined)) {
        ADC.log("meta: clicking reject:", combined.slice(0, 60));
        ADC.clickEl(btn);
        return true;
      }
    }

    return false;
  },
});

/** Find [role="button"] by aria-label */
function findAriaBtn(label) {
  return document.querySelector(
    `[role="button"][aria-label="${label}"][tabindex="0"]`
  );
}



/**
 * Handler: Reddit Cookie Consent Dialog
 *
 * Detects Reddit's own cookie consent popup (not a third-party CMP).
 * Uses a custom <rpl-modal-card> web component inside
 * #data-protection-consent-dialog.
 *
 * Known sites: reddit.com
 *
 * Detection:
 *   - Dialog container: #data-protection-consent-dialog.rpl-dialog
 *   - Policy link: a[href*="/policies/cookies"] inside the dialog
 *   - Custom element: rpl-modal-card with cookie-related slot content
 *
 * Reject button: slot="secondary-button" with "Reject Optional Cookies" text.
 * Accept button: slot="primary-button" with "Accept All" text.
 */

ADC.handlers.push({
  name: "reddit",

  detect() {
    const dialog = document.querySelector("#data-protection-consent-dialog");
    if (!dialog) return false;

    // Confirm it's the cookie consent dialog (not some other rpl-dialog)
    const hasPolicyLink = !!dialog.querySelector('a[href*="/policies/cookies"]');
    const hasConsentText = !!dialog.querySelector("#data-protection-consent-initial-title");

    return !!(hasPolicyLink || hasConsentText);
  },

  async handle() {
    const dialog = document.querySelector("#data-protection-consent-dialog");
    if (!dialog) return false;

    // ── Priority 1: "Reject Optional Cookies" button ───────────────
    // slot="secondary-button" is the reject button.
    // Text lives in a nested <span>, so match by textContent.
    for (const btn of dialog.querySelectorAll('[slot="secondary-button"]')) {
      const t = btn.textContent.trim().toLowerCase();
      if (ADC.visible(btn) && !ADC.marked(btn)) {
        if (/reject\s*optional|reject\s*all|decline|no\s*thanks/i.test(t)) {
          ADC.log("reddit: clicking reject optional cookies:", btn.textContent.trim());
          ADC.clickEl(btn);
          return true;
        }
      }
    }

    // ── Fallback: search by text in any button inside the dialog ────
    for (const btn of dialog.querySelectorAll("button, [role='button']")) {
      const t = btn.textContent.trim().toLowerCase();
      if (ADC.marked(btn) || !ADC.visible(btn)) continue;
      if (/reject\s*optional|reject\s*all|decline|no\s*thanks/i.test(t)) {
        if (!/accept|approve|godta/i.test(t)) {
          ADC.log("reddit: fallback reject:", btn.textContent.trim());
          ADC.clickEl(btn);
          return true;
        }
      }
    }

    return false;
  },
});



/**
 * Handler: SmartPopup CMP (universal)
 *
 * Detects cookie notices from any site using the SmartPopup CMP framework.
 * Same underlying CMP — different brands (Amedia, Vend/FINN, Schibsted, etc.) just swap
 * logos and CDN domains but share identical DOM structure + button classes.
 *
 * Framework CDN domains:
 *   - Amedia:   assets.acdn.no, r.api.no
 *   - Vend:     static.pro.cmp.m10s.io/cmp/
 *   - Schibsted: static.privacy.schibsted.com
 *   - Generic:  sp.api.no
 *   - Guardian:  guim.co.uk
 *
 * Known sites:
 *   vg.no, dagbladet.no, e24.no, bt.no, ta.no (Amedia)
 *   finn.no (Vend)
 *   aftonbladet.se (Schibsted)
 *   theguardian.com / guardian.co.uk (Guardian)
 *   Any other site loading SmartPopup from sp.api.no iframes.
 *
 * Priority order (Amedia/Vend):
 *   1. Direct reject button ("Avvis samtykker" / "Decline optional cookies")
 *   2. Open settings via "Tilpass eller avvis", then look for direct reject
 *   3. Manual fallback: toggle every option off, disable switches, save
 *
 * Schibsted variant (aftonbladet.se):
 *   1. "Avvisa personanpassad reklam" button
 *   2. If still open: expand all collapsed sub-purposes, click Avvisa per purpose, save
 *
 * Guardian variant (theguardian.com):
 *   sp_choice_type_9 = "Reject all and subscribe" — opens a subscription modal.
 *   Uses a one-time guard + CSS suppression to prevent infinite re-render loops.
 */

ADC.handlers.push({
  name: "smartpopup",

  detect() {
    // Main notice container — shared across all SmartPopup deployments
    const notice = document.querySelector("#notice.message.type-modal");
    if (!notice) return false;

    // Confirm SmartPopup framework (any brand) by checking CDN domains or structure
    const hasAmediaCDN  = !!notice.querySelector("img[src*='assets.acdn.no'], img[src*='r.api.no']");
    const hasVendCDN    = !!notice.querySelector("img[src*='static.pro.cmp.m10s.io']");
    const hasTV2CDN     = !!notice.querySelector("img[src*='tv2.no'], img[src*='tv2.no/s/img']");
    const hasSchibstedCDN = !!notice.querySelector("img[src*='static.privacy.schibsted.com']");
    const hasSmartPopupIframe = !!notice.querySelector("iframe[src*='sp.api.no']");
    const hasGuardianCDN  = !!notice.querySelector("img[src*='guim.co.uk']");
    // Structural fallback: sp_choice_type buttons are SmartPopup-specific
    const hasSPButtons  = !!notice.querySelector(".sp_choice_type_11, .sp_choice_type_12, .sp_choice_type_SE, .sp_choice_type_13, .sp_choice_type_9");

    return (hasAmediaCDN || hasVendCDN || hasTV2CDN || hasSchibstedCDN || hasGuardianCDN || hasSmartPopupIframe || hasSPButtons);
  },

  async handle() {
    const notice = document.querySelector("#notice.message.type-modal");
    if (!notice) return false;

  // ── One-time gate: this handler only runs ONCE per page ──────────
  // Any variant (Amedia, Schibsted, Guardian) that fires here has done
  // its job. Running again would cause MutationObserver loops or re-clicks.
  // CSS suppression handles the edge case where the first click doesn't close.
  if (ADC._spHandled) return false;
  ADC._spHandled = true;

  // Re-derive CDN flags for handle() scope
  const hasGuardianCDN  = !!notice.querySelector("img[src*='guim.co.uk']");

  // ── Schibsted variant (aftonbladet.se, etc.) ────────────────────
  // No role=switch toggles, no sp_choice_type_12 configure button.
  // Has per-purpose Avvisa/Godkänn pairs, expandable sub-purposes,
  // "Avvisa personanpassad reklam" button, and "Spara val" save.
  const hasSchibstedCDN = !!notice.querySelector("img[src*='static.privacy.schibsted.com']");
  if (hasSchibstedCDN) {
    // Priority 1: "Avvisa personanpassad reklam"
    const rejectAds = findBtn(
      '.reject-ads-btn, ' +
      '[aria-label*="Avvisa personanpassad reklam"], ' +
      '[title*="Avvisa personanpassad reklam"]'
    );

    if (rejectAds && ADC.visible(rejectAds) && !ADC.marked(rejectAds)) {
      ADC.log("smartpopup: Schibsted — clicking 'Avvisa personanpassad reklam'");
      ADC.clickEl(rejectAds);
      // Don't return true — let the loop re-check if the modal closed
      return false;
    }

    // Priority 2: Modal still open — manual per-purpose decline
    ADC.log("smartpopup: Schibsted — declining each purpose manually…");

    // Expand all collapsed sub-purposes (button.opener with '+' sign)
    let expanded = 0;
    const openers = notice.querySelectorAll("button.opener");
    for (const opener of openers) {
      const plus = opener.querySelector(".plusminus");
      if (plus && plus.textContent === "+" && ADC.visible(opener)) {
        opener.click();
        expanded++;
        await ADC.sleep(400);
      }
    }
    if (expanded > 0) ADC.log(`smartpopup: Schibsted — expanded ${expanded} sub-purposes`);

    // Click every "Avvisa" button inside pur-buttons-container
    // Structure: <div class="pur-buttons-container"><button>Godkänn</button><button>Avvisa</button></div>
    let declined = 0;
    for (const container of notice.querySelectorAll(".pur-buttons-container")) {
      const avvisaBtn = container.querySelectorAll("button")[1]; // Second button = Avvisa
      if (avvisaBtn && avvisaBtn.textContent.trim() === "Avvisa" && ADC.visible(avvisaBtn) && !ADC.marked(avvisaBtn)) {
        ADC.clickEl(avvisaBtn);
        declined++;
        await ADC.sleep(250);
      }
    }
    ADC.log(`smartpopup: Schibsted — declined ${declined} purposes`);

    // Click "Spara val" (Save choices)
    const saveBtn = findBtn(
      '.sp_choice_type_SAVE_AND_EXIT, ' +
      '[aria-label="Spara val"], ' +
      '[title="Spara val"]'
    );
    if (saveBtn && ADC.visible(saveBtn)) {
      ADC.log("smartpopup: Schibsted — clicking 'Spara val'");
      ADC.clickEl(saveBtn);
      return true;
    }

    // No save button — assume auto-apply
    ADC.log("smartpopup: Schibsted — no 'Spara val' found, assuming auto-apply");
    return true;
  }

  // ── Priority 1: Direct reject button ───────────────────────────
    // sp_choice_type_9 = Guardian "Reject all and subscribe"
    // sp_choice_type_SE = TV2 variant, sp_choice_type_13 = Amedia variant

    // ── Guardian: "Reject all and subscribe" (sp_choice_type_9) ──────
    // Clicks the button, then suppresses via CSS to prevent re-render loop.
    if (hasGuardianCDN) {
      const rejectSub = findBtn('.sp_choice_type_9, [aria-label*="Reject all and subscribe"]');
      if (rejectSub && ADC.visible(rejectSub)) {
        ADC.log("smartpopup: Guardian — clicking 'Reject all and subscribe'");
        ADC.clickEl(rejectSub);
        ADC.log("smartpopup: Guardian — suppressing banner via CSS");
        const style = document.createElement("style");
        style.textContent = "#notice.message.type-modal { display: none !important; visibility: hidden !important; pointer-events: none !important; }";
        document.head.appendChild(style);
        return true;
      }
    }

    // Also match sp_choice_type_9 for non-Guardian (defensive)
    const directReject = findBtn(
      '[aria-label*="Avvis samtykker"], ' +
      '[title*="Avvis samtykker"], ' +
      '.sp_choice_type_SE, ' +
      '.sp_choice_type_13, ' +
      '.sp_choice_type_9'
    );

    if (directReject && ADC.visible(directReject) && !ADC.marked(directReject)) {
      ADC.log("smartpopup: FAST — direct reject via selector:", directReject.textContent.trim());
      ADC.clickEl(directReject);
      return true;
    }

    // Also scan all buttons for Norwegian/English reject keywords (fallback)
    for (const btn of notice.querySelectorAll("button, [role='button']")) {
      const t = btn.textContent.trim();
      if (!ADC.visible(btn) || ADC.marked(btn)) continue;
      // Match "Avvis samtykker", "Reject all and subscribe", "Decline optional cookies", etc.
      if (/avvis\s*samtykk|decline\s*optional|reject\s*(all|optional)|reject\s+all\s+and\s+subscribe|nekt\s*samtykk/i.test(t)) {
        if (!/godta|aksept|accept|alle\s*\(|tilpass/i.test(t)) {
          ADC.log("smartpopup: FAST — direct reject via text:", t);
          ADC.clickEl(btn);
          return true;
        }
      }
    }

    // ── Priority 2: Open settings ("Tilpass cookies" / "Tilpass eller avvis") ──
    // Non-destructive: returns false so the loop continues and catches the settings panel.
    const configureBtn = findBtn(
      '.sp_choice_type_12, ' +
      '[aria-label="Tilpass cookies"], ' +
      '[aria-label="Tilpass eller avvis"], ' +
      'button[title="Tilpass cookies"], ' +
      'button[title="Tilpass eller avvis"]'
    );

    if (configureBtn && ADC.visible(configureBtn) && !ADC.marked(configureBtn)) {
      ADC.log("smartpopup: opening settings (will re-detect on next check)");
      ADC.clickEl(configureBtn);
      // Don't return true — let the loop continue so the settings panel is caught
      return false;
    }

    // ── Priority 3: Toggle everything off + save ──────────────────────
    ADC.log("smartpopup: toggling all options off…");

    let toggled = 0;

    // SmartPopup switch toggles: button[role="switch"] with aria-checked
    for (const sw of document.querySelectorAll('button[role="switch"]')) {
      if (sw.getAttribute('aria-checked') === 'true') {
        sw.click();
        toggled++;
      }
    }

    // Generic toggles (other CMPs)
    for (const toggle of document.querySelectorAll(".type-toggle, .toggle-switch, input[type='checkbox']")) {
      if (toggle.checked !== false) {
        toggle.checked = false;
        toggle.dispatchEvent(new Event("change", { bubbles: true }));
        toggled++;
      }
    }

    ADC.log(`smartpopup: toggled ${toggled} options`);

    // ── Save button ───────────────────────────────────────────────
    const saveBtn = findBtn(
      '.sp_choice_type_SAVE_AND_EXIT, ' +
      '.sp_save, ' +
      '[aria-label*="Lagre"], ' +
      '[aria-label*="Save"], ' +
      '[title*="Lagre"], ' +
      '[title*="Save"]'
    );

    // Fallback: search for "Lagre" / "Save" by text
    if (!saveBtn) {
      for (const btn of document.querySelectorAll("button, [role='button']")) {
        if (ADC.visible(btn) && !ADC.marked(btn) && /lagre|save|bevar|minne/i.test(btn.textContent.trim())) {
          saveBtn = btn;
          break;
        }
      }
    }

    if (saveBtn && ADC.visible(saveBtn)) {
      ADC.log("smartpopup: saving settings…");
      ADC.clickEl(saveBtn);
      return true;
    }

    ADC.log("smartpopup: no save btn found — suppressing via CSS");
    const style = document.createElement("style");
    style.textContent = "#notice.message.type-modal { display: none !important; visibility: hidden !important; pointer-events: none !important; }";
    document.head.appendChild(style);
    return true;
  },
});

/** Helper: find first visible, unmarked button matching CSS selector */
function findBtn(selector) {
  // Standard CSS selector only — no :contains or :has-text
  const els = document.querySelectorAll(selector);
  for (const el of els) {
    if (ADC.visible(el) && !ADC.marked(el)) return el;
  }
  return null;
}



/**
 * Handler: Steam (store.steampowered.com)
 *
 * Detects Steam's cookie preference popup and clicks "Reject All".
 *
 * Known sites:
 *   - store.steampowered.com
 */

ADC.handlers.push({
  name: "steam",

  detect() {
    return !!document.querySelector("#cookiePrefPopup.cookiepreferences_popup");
  },

  async handle() {
    const rejectBtn = document.querySelector("#rejectAllButton.btn_grey_steamui");

    if (rejectBtn && ADC.visible(rejectBtn)) {
      ADC.log("steam: clicking 'Reject All'");
      ADC.clickEl(rejectBtn);
      return true;
    }

    // Fallback: scan for any "Reject" text in the popup
    const popup = document.querySelector("#cookiePrefPopup");
    if (popup) {
      for (const el of popup.querySelectorAll("div.replyButton, button")) {
        const t = el.textContent.trim().toLowerCase();
        if (!ADC.visible(el)) continue;
        if (/reject/i.test(t) && !/accept/i.test(t)) {
          ADC.log("steam: fallback reject:", el.textContent.trim());
          ADC.clickEl(el);
          return true;
        }
      }
    }

    return false;
  },
});



/**
 * Handler: SVT Cookie Consent (svt.se)
 *
 * SVT (Swedish public broadcaster) has no "decline all" button in the
 * first layer. The dialog offers:
 *   "Tillåt nödvändiga" (Allow necessary) ≈ reject all
 *   "Anpassa" (Customize) → toggle all off → save
 *   "Tillåt alla" (Accept all)
 *
 * Two UI variants exist:
 *
 * Variant A — hashed class names (old):
 *   .ConsentDialog__modal___MyJN0
 *   Buttons: .ConsentDialog__button___VwdSF
 *   Toggles: .SettingPanel__switch___L0loJ > input[aria-checked]
 *
 * Variant B — data-rt attributes (new):
 *   [data-rt="cookie-consent-modal"]
 *   Buttons: [data-rt="cookie-consent-decline-all"], [data-rt="cookie-consent-custom-select"], [data-rt="cookie-consent-save-custom"]
 *   Toggles: input[data-rt="cookie-consent-switch-input"][aria-checked]
 *
 * Detection:
 *   - Both: SVT logo SVG or a[href*="svt.se/kontakt"] policy link
 *   - Variant A: aria-label="Val av cookies på SVT Nyheter"
 *   - Variant B: [data-rt="cookie-consent-modal"]
 */

ADC.handlers.push({
  name: "svt",

  detect() {
    // Variant B: data-rt attributes
    const newDialog = document.querySelector('[data-rt="cookie-consent-modal"]');
    if (newDialog) {
      const isSvt = !!newDialog.querySelector('svg[style*="44px"], a[href*="svt.se/kontakt"]');
      if (isSvt) return true;
    }

    // Variant A: aria-label + logo
    const oldAria = document.querySelector('[role="dialog"][aria-label*="cookies"]');
    if (oldAria && oldAria.querySelector('.ConsentDialog__logo, a[href*="svt.se/kontakt"]')) return true;

    // Variant A: hashed class
    const oldDialog = document.querySelector('.ConsentDialog__modal___MyJN0');
    return !!oldDialog;
  },

  async handle() {
    // Find the dialog (either variant)
    const dialog = document.querySelector(
      '[data-rt="cookie-consent-modal"], ' +
      '[role="dialog"][aria-label*="cookies"], ' +
      '.ConsentDialog__modal___MyJN0'
    );
    if (!dialog) return false;

    // ── Priority 1: "Tillåt nödvändiga" (one-click reject) ────────
    // Variant B: data-rt selector
    const declineBtn = dialog.querySelector('[data-rt="cookie-consent-decline-all"]');
    if (declineBtn && ADC.visible(declineBtn) && !ADC.marked(declineBtn)) {
      ADC.log("svt: clicking 'Tillåt nödvändiga' (data-rt)");
      ADC.clickEl(declineBtn);
      return true;
    }

    // Variant A: text-based
    for (const btn of dialog.querySelectorAll('button')) {
      const t = btn.textContent.trim();
      if (ADC.visible(btn) && !ADC.marked(btn)) {
        if (/tillåt\s*nödvändiga|allow\s*necessary|nödvändiga/i.test(t)) {
          ADC.log("svt: clicking 'Tillåt nödvändiga' (text):", t);
          ADC.clickEl(btn);
          return true;
        }
      }
    }

    // ── Priority 2: "Anpassa" (Customize) ─────────────────────────
    // Non-destructive: returns false so the loop continues and catches the settings panel
    const customizeBtn = dialog.querySelector('[data-rt="cookie-consent-custom-select"]');
    if (customizeBtn && ADC.visible(customizeBtn) && !ADC.marked(customizeBtn)) {
      ADC.log("svt: clicking 'Anpassa' (data-rt)");
      ADC.clickEl(customizeBtn);
      return false;
    }

    for (const btn of dialog.querySelectorAll('button')) {
      const t = btn.textContent.trim();
      if (ADC.visible(btn) && !ADC.marked(btn)) {
        if (/anpassa|customize/i.test(t) && !/tillåt|allow|accept|alla/i.test(t)) {
          ADC.log("svt: clicking 'Anpassa' (text)");
          ADC.clickEl(btn);
          return false;
        }
      }
    }

    // ── Priority 3: Toggle all switches off ────────────────────────
    let toggled = 0;

    // Variant B: [data-rt="cookie-consent-switch-input"] with aria-checked
    for (const input of document.querySelectorAll('[data-rt="cookie-consent-switch-input"]')) {
      if (input.getAttribute('aria-checked') !== 'false') {
        input.checked = false;
        input.setAttribute('aria-checked', 'false');
        input.dispatchEvent(new Event('change', { bubbles: true }));
        toggled++;
      }
    }

    // Variant A: .SettingPanel__switch___L0loJ
    for (const sw of document.querySelectorAll('.SettingPanel__switch___L0loJ')) {
      const input = sw.querySelector('input[type="checkbox"]');
      if (input && input.getAttribute('aria-checked') !== 'false') {
        sw.querySelector('.SettingPanel__switchLabel___8dmEW')?.click();
        toggled++;
      }
    }

    ADC.log(`svt: toggled ${toggled} options off`);

    // ── "Spara mina val" (Save my choices) ─────────────────────────
    const saveBtn = dialog.querySelector('[data-rt="cookie-consent-save-custom"]');
    if (saveBtn && ADC.visible(saveBtn) && !ADC.marked(saveBtn)) {
      ADC.log("svt: clicking 'Spara mina val' (data-rt)");
      ADC.clickEl(saveBtn);
      return true;
    }

    for (const btn of dialog.querySelectorAll('button')) {
      const t = btn.textContent.trim();
      if (ADC.visible(btn) && !ADC.marked(btn)) {
        if (/spara\s*mina\s*val|save\s*(my\s*)?(choices|selections)/i.test(t)) {
          ADC.log("svt: clicking 'Spara mina val' (text):", t);
          ADC.clickEl(btn);
          return true;
        }
      }
    }

    // Fallback: all already off or toggled, assume auto-apply
    ADC.log(`svt: ${toggled > 0 ? 'toggled options' : 'all already off'}, assuming auto-apply`);
    return true;
  },
});



/**
 * Handler: Termly CMP (formerly Termly.io)
 *
 * Detects Termly cookie consent banners. Used by many publishers and
 * content sites.
 *
 * Detection:
 *   - Container: .t-consentPrompt or [aria-label="Cookie Consent Prompt"]
 *   - Classes: .termly-styles-root-* (hashed CSS modules)
 *   - CDN: termly.io in script/img src
 *
 * Buttons:
 *   - Decline: [data-tid="banner-decline"] / .t-declineButton
 *   - Accept:  [data-tid="banner-accept"] / .t-acceptAllButton
 *   - Preferences: .t-preference-button
 */

ADC.handlers.push({
  name: "termly",

  detect() {
    // Method 1: Consent prompt container
    const prompt = document.querySelector(".t-consentPrompt");
    if (prompt) return true;

    // Method 2: aria-label
    const aria = document.querySelector('[aria-label="Cookie Consent Prompt"]');
    if (aria) return true;

    // Method 3: CDN script tag
    const script = document.querySelector('script[src*="termly.io"]');
    if (script) return true;

    return false;
  },

  async handle() {
    // ── Priority 1: Decline button ──────────────────────────────────
    const declineBtn = document.querySelector(
      '[data-tid="banner-decline"], ' +
      '.t-declineButton, ' +
      '[data-tracking="cookieDeclined"]'
    );

    if (declineBtn && ADC.visible(declineBtn) && !ADC.marked(declineBtn)) {
      ADC.log("termly: clicking Decline");
      ADC.clickEl(declineBtn);
      return true;
    }

    return false;
  },
});



/**
 * Handler: TikTok Cookie Banner
 *
 * Detects TikTok's own cookie consent popup (not a third-party CMP).
 *
 * Known sites: tiktok.com
 *
 * Detection:
 *   - Container: .tiktok-cookie-banner.paas_tiktok
 *   - Policy link: a[href*="tiktok.com/legal/...cookies-policy"]
 *
 * Reject button: "Decline optional cookies"
 * Accept button: "Allow all"
 */

ADC.handlers.push({
  name: "tiktok",

  detect() {
    const banner = document.querySelector(".tiktok-cookie-banner.paas_tiktok");
    if (!banner) return false;

    // Confirm it's the cookie consent banner
    const hasPolicyLink = !!banner.querySelector('a[href*="tiktok.com/legal"]');
    return !!hasPolicyLink;
  },

  async handle() {
    const banner = document.querySelector(".tiktok-cookie-banner.paas_tiktok");
    if (!banner) return false;

    // ── Priority 1: "Decline optional cookies" button ──────────────
    for (const btn of banner.querySelectorAll("button")) {
      const t = btn.textContent.trim().toLowerCase();
      if (ADC.visible(btn) && !ADC.marked(btn)) {
        if (/decline\s*optional|reject/i.test(t) && !/allow|accept/i.test(t)) {
          ADC.log("tiktok: clicking decline optional cookies");
          ADC.clickEl(btn);
          return true;
        }
      }
    }

    return false;
  },
});



/**
 * Handler: Usercentrics CMP
 *
 * Detects by SDK global or rendered banner DOM.
 * Denies via SDK API, falls back to DOM click, then CSS suppression.
 *
 * BUG FIX: _ucDone is now set only AFTER a successful action. Previously it was
 * set at the top of handle(), so a failed API call + invisible button would
 * permanently disable the handler even though consent was never declined.
 */

var _ucDone = false;

ADC.handlers.push({
  name: "usercentrics",

  detect() {
    if (_ucDone) return false;
    // SDK global (only exists after SDK initializes)
    if (typeof window.__ucCmp !== "undefined") return true;
    // Rendered banner — require #uc-main-dialog specifically (not generic .cmp-wrapper)
    if (document.querySelector("#uc-main-dialog")) return true;
    return false;
  },

  async handle() {
    // 1) Programmatic API
    if (typeof window.__ucCmp === "function") {
      try {
        var cmp = await window.__ucCmp();
        var details = await cmp.getConsentDetails();
        if (details && details.services) {
          var denies = Object.keys(details.services).map(function(id) { return { id: id, consent: false }; });
          ADC.log("usercentrics: API denying " + denies.length + " services");
          await cmp.updateServicesConsents(denies);
          await cmp.saveConsents();
          uc_suppress();
          _ucDone = true;
          return true;
        }
      } catch(e) { ADC.log("usercentrics: API failed:", e.message); }
    }

    // 2) DOM button click — poll until visible or timeout
    var btn = await uc_wait_for_button(5000);
    if (btn && ADC.visible(btn)) {
      ADC.log("usercentrics: clicking Deny");
      ADC.clickEl(btn);
      uc_suppress();
      _ucDone = true;
      return true;
    }

    // 3) CSS suppression (last resort — consent may not actually be declined)
    var dialog = document.querySelector("#uc-main-dialog");
    if (dialog) {
      uc_suppress();
      ADC.log("usercentrics: CSS suppression only — Deny button not reachable");
      _ucDone = true;
    }
    return true;
  }
});

async function uc_wait_for_button(maxMs) {
  var start = Date.now();
  while (Date.now() - start < maxMs) {
    var btn = document.querySelector("#deny, .uc-deny-button, [data-action='consent'][data-action-type='deny']");
    if (btn && ADC.visible(btn)) return btn;
    await ADC.sleep(100);
  }
  return null;
}

function uc_suppress() {
  var s = document.createElement("style");
  s.textContent = "#uc-main-dialog, .cmp-wrapper { display: none !important; visibility: hidden !important; pointer-events: none !important; }";
  document.head.appendChild(s);
}



/**
 * Handler: Generic text-based reject button scanner (fallback)
 */

ADC.handlers.push({
  name: "generic",

  detect() {
    // Always returns true — this is the last resort fallback
    return true;
  },

  async handle() {
    const REJECT_WORDS = [
      "reject all","decline all","necessary only","essential only",
      "no thanks","none","refuse",
      "alle ablehnen","ablehnen","nur notwendige",
      "tout refuser","refuser tout","seuls les indispensables",
      "rechazar todo","rifiuta tutto","weigeren","afwijzen",
      "avvisa alla","avvisa","endast nödvändiga",
      "avvis alle","avvis","avvis samtykker",       // Norwegian Bokmål
      "afvis alle","hylkää kaikki","odrzuć wszystko",
      "recusar tudo","отклонить все","すべて拒否","拒绝全部",
      "모두 거부","minden elutasítása","zamítnout vše",
    ];

    const ACCEPT_WORDS = [
      "accept","godta","akceptuj","agree","consent","approve",
      "tillat","godkänn","samtykk","ok","annuler",
    ];

    for (const el of document.querySelectorAll('button,[role="button"],a[href]')) {
      if (ADC.marked(el) || !ADC.visible(el)) continue;
      const t = el.textContent.trim().toLowerCase();
      if (t.length > 80) continue;
      // Skip if it contains accept words
      if (ACCEPT_WORDS.some(w => t.includes(w))) continue;
      // Click if it matches reject words
      if (REJECT_WORDS.some(w => t.includes(w))) {
        ADC.clickEl(el); return true;
      }
    }
    return false;
  },
});


/**
 * Auto Decline Cookies — Main entry point
 *
 * Loads core utilities, registers all handlers, then runs the detection loop.
 *
 * NOTE: This file is NOT packaged directly. Run build.py to generate content-bundle.js.
 */

  // Handler registry (pre-populated by bundled handlers)

  // ── Load handlers (in priority order) ────────────────────────────
  // Specific CMPs first, generic fallback last.
  // When bundled, these are concatenated in order by build.py.

  /* HANDLERS_INJECT_POINT */

  // ── Main loop ────────────────────────────────────────────────────

  let t0   = Date.now();
  let n    = 0;
  let obs  = null;
  let ivId = null;

  async function check() {
    const elapsed = (Date.now() - t0) / 1000;
    if (elapsed > ADC.MAX_SECS) { ADC.log("timeout"); return false; }
    n++;
    if (n % 5 === 1) ADC.log(`check #${n} (${elapsed.toFixed(0)}s)`);

    // Try each handler in order
    for (const handler of ADC.handlers) {
      try {
        if (handler.detect()) {
          const ok = await handler.handle();
          if (ok) return true;
        }
      } catch (e) {
        ADC.log(`handler ${handler.name} error:`, e.message);
      }
    }
    return false;
  }

  // ── MutationObserver ─────────────────────────────────────────────

  function startObs() {
    obs = new MutationObserver(ms => {
      if (ms.some(m => m.addedNodes.length)) check();
    });
    obs.observe(document.documentElement, { childList: true, subtree: true });
    ADC.log("observer on");
  }
  function stopObs() { if (obs) { obs.disconnect(); obs = null; } }

  // ── Init ─────────────────────────────────────────────────────────

  function init() {
    const isIframe = window.self !== window.top;
    ADC.log(`loaded ${location.href}${isIframe ? " [iframe]" : ""}`);
    check().then(ok => { if (ok) cleanup(); });
    startObs();

    ivId = setInterval(() => {
      check().then(ok => { if (ok) cleanup(); });
    }, ADC.CHECK_MS);

    setTimeout(cleanup, (ADC.MAX_SECS + 5) * 1000);
  }

  function cleanup() {
    clearInterval(ivId); stopObs(); ADC.log("done");
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
