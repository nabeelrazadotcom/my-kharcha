import "./pin-lock.css";
import {
  EmailAuthProvider, GoogleAuthProvider, reauthenticateWithCredential, reauthenticateWithPopup, signOut,
} from "firebase/auth";

const PBKDF2_PREFIX = "pbkdf2:";
const PBKDF2_ITERATIONS = 100_000;
const PIN_LENGTH = 5;
const RING_CIRCUMFERENCE = 2 * Math.PI * 8;

const ICONS = {
  lock: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path class="pin-lock-shackle" d="M8 11V7.5a4 4 0 0 1 8 0V11"/>
    <rect x="4.5" y="11" width="15" height="10" rx="3.2"/>
    <circle cx="12" cy="16" r="1.25" fill="currentColor" stroke="none"/>
  </svg>`,
  backspace: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M21 5H9l-6 7 6 7h12a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1Z"/>
    <path d="m12.5 9.5 5 5M17.5 9.5l-5 5"/>
  </svg>`,
  eyeOpen: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M2 12s3.8-7 10-7 10 7 10 7-3.8 7-10 7S2 12 2 12Z"/>
    <circle cx="12" cy="12" r="3"/>
  </svg>`,
  eyeClosed: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M3 3l18 18"/>
    <path d="M10.6 10.6a2 2 0 0 0 2.8 2.8"/>
    <path d="M9.9 5.1A10.6 10.6 0 0 1 12 5c6.2 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.1"/>
    <path d="M6.6 6.6A17.7 17.7 0 0 0 2 12s3.8 7 10 7a10.4 10.4 0 0 0 5.4-1.5"/>
  </svg>`,
  google: `<svg viewBox="0 0 24 24" aria-hidden="true">
    <path fill="#4285F4" d="M21.8 12.23c0-.72-.06-1.42-.18-2.09H12v3.96h5.5a4.7 4.7 0 0 1-2.04 3.09v2.56h3.3c1.93-1.78 3.04-4.4 3.04-7.52Z"/>
    <path fill="#34A853" d="M12 22c2.76 0 5.07-.91 6.76-2.47l-3.3-2.56c-.91.61-2.08.98-3.46.98-2.66 0-4.91-1.8-5.72-4.21H2.87v2.64A10 10 0 0 0 12 22Z"/>
    <path fill="#FBBC05" d="M6.28 13.74a6.02 6.02 0 0 1 0-3.48V7.62H2.87a10 10 0 0 0 0 8.76l3.41-2.64Z"/>
    <path fill="#EA4335" d="M12 6.05c1.5 0 2.85.52 3.91 1.53l2.93-2.93C17.07 2.99 14.76 2 12 2a10 10 0 0 0-9.13 5.62l3.41 2.64C7.09 7.85 9.34 6.05 12 6.05Z"/>
  </svg>`,
};

function prefersReducedMotion() {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

function pulseHaptic(pattern) {
  try { navigator.vibrate?.(pattern); }
  catch { /* Haptics are optional. */ }
}

function setButtonBusy(button, label) {
  const previous = button.innerHTML;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  button.innerHTML = `<span class="button-spinner" aria-hidden="true"></span><span>${label}</span>`;
  return () => {
    if (!button.isConnected) return;
    button.innerHTML = previous;
    button.disabled = false;
    button.removeAttribute("aria-busy");
  };
}

function spawnRipple(button, clientX, clientY) {
  if (prefersReducedMotion()) return;
  const rect = button.getBoundingClientRect();
  const ripple = document.createElement("span");
  ripple.className = "pin-ripple";
  const x = Number.isFinite(clientX) ? clientX - rect.left : rect.width / 2;
  const y = Number.isFinite(clientY) ? clientY - rect.top : rect.height / 2;
  ripple.style.left = `${x}px`;
  ripple.style.top = `${y}px`;
  button.append(ripple);
  window.setTimeout(() => ripple.remove(), 560);
}

function flashKey(button) {
  if (!button) return;
  button.classList.remove("is-pressed");
  void button.offsetWidth;
  button.classList.add("is-pressed");
  spawnRipple(button);
  window.setTimeout(() => button.classList.remove("is-pressed"), 180);
}

function bytesToHex(bytes) {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex) {
  const pairs = hex.match(/.{1,2}/g) || [];
  return new Uint8Array(pairs.map((byte) => Number.parseInt(byte, 16)));
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

async function legacySha256Hash(pin, salt) {
  const encoder = new TextEncoder();
  const data = encoder.encode(salt + pin);
  const hashBuffer = await window.crypto.subtle.digest("SHA-256", data);
  return bytesToHex(new Uint8Array(hashBuffer));
}

async function pbkdf2Hash(pin, saltHex, iterations = PBKDF2_ITERATIONS) {
  const encoder = new TextEncoder();
  const keyMaterial = await window.crypto.subtle.importKey(
    "raw",
    encoder.encode(pin),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const derivedBits = await window.crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: hexToBytes(saltHex),
      iterations,
      hash: "SHA-256",
    },
    keyMaterial,
    256,
  );
  return bytesToHex(new Uint8Array(derivedBits));
}

async function hashPin(pin, storedSalt) {
  if (typeof storedSalt === "string" && storedSalt.startsWith(PBKDF2_PREFIX)) {
    const [, iterationText, saltHex] = storedSalt.split(":");
    const iterations = Number.parseInt(iterationText, 10);
    if (Number.isInteger(iterations) && iterations >= 10_000 && /^[0-9a-f]+$/i.test(saltHex || "")) {
      return pbkdf2Hash(pin, saltHex, iterations);
    }
  }
  return legacySha256Hash(pin, storedSalt);
}

function createPinSalt() {
  const saltBytes = window.crypto.getRandomValues(new Uint8Array(16));
  return `${PBKDF2_PREFIX}${PBKDF2_ITERATIONS}:${bytesToHex(saltBytes)}`;
}

function buildKeypadHtml() {
  const digitButton = (n) =>
    `<button type="button" class="pin-key" data-digit="${n}" aria-label="Digit ${n}">${n}</button>`;
  return `<div class="pin-keypad">
    ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map(digitButton).join("")}
    <button type="button" class="pin-key pin-key--action" data-action="clear" aria-label="Clear PIN">Clear</button>
    ${digitButton(0)}
    <button type="button" class="pin-key pin-key--action" data-action="backspace" aria-label="Delete last digit">${ICONS.backspace}</button>
  </div>`;
}

function buildDotsHtml() {
  return `<div class="pin-dots-shell" aria-hidden="true">
    ${Array.from({ length: PIN_LENGTH }, () => `<span class="pin-dot"></span>`).join("")}
  </div>`;
}

export function resolvePinLockAction({ user, settings, settingsLoaded = false, unlocked = false, mode = null }) {
  if (!user) return "reset";
  if (!settingsLoaded) return "wait";
  if (settings?.pinEnabled) {
    return !unlocked && !["unlock", "recovery", "setup"].includes(mode) ? "prompt" : "noop";
  }
  return "unlock";
}

export class PinLockController {
  constructor(auth, repository) {
    this.auth = auth;
    this.repository = repository;
    this.dialog = document.createElement("dialog");
    this.dialog.id = "pin-lock-dialog";
    this.dialog.className = "pin-lock-dialog";
    this.dialog.tabIndex = -1;
    this.dialog.innerHTML = `
      <div class="pin-ambient" aria-hidden="true">
        <span class="pin-orb pin-orb--blue"></span>
        <span class="pin-orb pin-orb--gold"></span>
        <span class="pin-orb pin-orb--teal"></span>
      </div>
      <div class="pin-glass-card">
        <div class="pin-header">
          <div class="pin-badge" aria-hidden="true">${ICONS.lock}</div>
          <span class="pin-wordmark" aria-hidden="true">KHARCHA</span>
          <div class="pin-step-slot"></div>
          <div class="pin-copy">
            <h2 class="pin-title"></h2>
            <p class="pin-subtitle"></p>
          </div>
        </div>
        <div class="pin-body"></div>
      </div>`;
    document.body.append(this.dialog);

    this.card = this.dialog.querySelector(".pin-glass-card");
    this.stepSlot = this.dialog.querySelector(".pin-step-slot");
    this.copyEl = this.dialog.querySelector(".pin-copy");
    this.titleEl = this.dialog.querySelector(".pin-title");
    this.subtitleEl = this.dialog.querySelector(".pin-subtitle");
    this.bodyEl = this.dialog.querySelector(".pin-body");

    this.user = null;
    this.settings = null;
    this.unlocked = false;
    this.failedAttempts = 0;
    this.lockoutUntil = 0;
    this.lockoutDuration = 0;
    this.lockoutTimer = null;
    this.closeTimer = null;
    this.timers = new Set();
    this.keydownHandler = null;
    this.mode = null;

    this.attachPointerGlow();

    this.dialog.addEventListener("cancel", (event) => {
      if (!this.unlocked && this.settings?.pinEnabled) event.preventDefault();
    });
    this.dialog.addEventListener("close", () => {
      this.clearKeyboardHandler();
      this.clearTransientTimers();
      this.dialog.classList.remove("is-closing");
      this.card.classList.remove("is-unlocked", "is-error");
      this.mode = null;
    });
  }

  schedule(fn, delay) {
    const id = window.setTimeout(() => {
      this.timers.delete(id);
      fn();
    }, delay);
    this.timers.add(id);
    return id;
  }

  clearTransientTimers() {
    this.timers.forEach((id) => clearTimeout(id));
    this.timers.clear();
  }

  attachPointerGlow() {
    const update = (event) => {
      if (!this.dialog.open) return;
      const rect = this.card.getBoundingClientRect();
      const x = ((event.clientX - rect.left) / rect.width) * 100;
      const y = ((event.clientY - rect.top) / rect.height) * 100;
      this.card.style.setProperty("--gx", `${Math.max(0, Math.min(100, x)).toFixed(1)}%`);
      this.card.style.setProperty("--gy", `${Math.max(0, Math.min(100, y)).toFixed(1)}%`);
    };
    this.card.addEventListener("pointermove", update, { passive: true });
    this.card.addEventListener("pointerdown", update, { passive: true });
  }

  clearKeyboardHandler() {
    if (this.keydownHandler) {
      this.dialog.removeEventListener("keydown", this.keydownHandler);
      this.keydownHandler = null;
    }
  }

  attachKeyboardHandler(onDigit, onBackspace, onClear) {
    this.clearKeyboardHandler();
    this.keydownHandler = (event) => {
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      if (/^[0-9]$/.test(event.key)) {
        event.preventDefault();
        flashKey(this.bodyEl.querySelector(`[data-digit="${event.key}"]`));
        onDigit(event.key);
      } else if (event.key === "Backspace") {
        event.preventDefault();
        flashKey(this.bodyEl.querySelector("[data-action='backspace']"));
        onBackspace();
      } else if (event.key === "Delete") {
        event.preventDefault();
        flashKey(this.bodyEl.querySelector("[data-action='clear']"));
        onClear();
      }
    };
    this.dialog.addEventListener("keydown", this.keydownHandler);
  }

  setHeading(title, subtitle, animate = false) {
    const apply = () => {
      this.titleEl.textContent = title;
      this.subtitleEl.textContent = subtitle;
    };
    if (!animate || prefersReducedMotion()) {
      apply();
      return;
    }
    this.copyEl.classList.add("is-swapping");
    this.schedule(() => {
      apply();
      this.copyEl.classList.remove("is-swapping");
    }, 160);
  }

  updateDots(dotsShell, count, { state = "normal" } = {}) {
    if (!dotsShell) return;
    const dots = dotsShell.querySelectorAll(".pin-dot");
    dots.forEach((dot, index) => {
      dot.classList.remove("is-filled", "is-current", "is-error", "is-success");
      if (state === "error") {
        dot.classList.add("is-error");
      } else if (state === "success") {
        dot.classList.add("is-filled", "is-success");
      } else if (index < count) {
        dot.classList.add("is-filled");
      } else if (index === count && count < PIN_LENGTH) {
        dot.classList.add("is-current");
      }
    });
  }

  triggerErrorShake(dotsShell) {
    this.card.classList.add("is-error");
    pulseHaptic([18, 40, 18]);
    if (dotsShell && !prefersReducedMotion()) {
      dotsShell.classList.remove("is-shaking");
      void dotsShell.offsetWidth;
      dotsShell.classList.add("is-shaking");
      this.schedule(() => dotsShell.classList.remove("is-shaking"), 480);
    }
    this.schedule(() => this.card.classList.remove("is-error"), 650);
  }

  animateClose(afterClose) {
    if (!this.dialog.open) {
      afterClose?.();
      return;
    }
    if (prefersReducedMotion()) {
      this.dialog.close();
      afterClose?.();
      return;
    }
    this.clearKeyboardHandler();
    this.dialog.classList.add("is-closing");
    clearTimeout(this.closeTimer);
    this.closeTimer = window.setTimeout(() => {
      this.closeTimer = null;
      if (this.dialog.open) this.dialog.close();
      afterClose?.();
    }, 340);
  }

  playSuccessAndClose(dotsShell, announcementEl, message, afterClose) {
    this.card.classList.add("is-unlocked");
    this.updateDots(dotsShell, PIN_LENGTH, { state: "success" });
    if (announcementEl) {
      announcementEl.className = "pin-feedback is-success";
      announcementEl.textContent = message;
    }
    pulseHaptic(12);
    this.schedule(() => this.animateClose(afterClose), prefersReducedMotion() ? 0 : 460);
  }

  wireKeypad(onDigit, onBackspace, onClear) {
    this.bodyEl.querySelectorAll(".pin-key").forEach((btn) => {
      btn.addEventListener("pointerdown", (event) => {
        if (btn.disabled) return;
        spawnRipple(btn, event.clientX, event.clientY);
      });
    });
    this.bodyEl.querySelectorAll("[data-digit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.disabled) return;
        pulseHaptic(7);
        onDigit(btn.dataset.digit);
      });
    });
    this.bodyEl.querySelector("[data-action='clear']")?.addEventListener("click", (event) => {
      if (event.currentTarget.disabled) return;
      pulseHaptic(6);
      onClear();
    });
    this.bodyEl.querySelector("[data-action='backspace']")?.addEventListener("click", (event) => {
      if (event.currentTarget.disabled) return;
      pulseHaptic(6);
      onBackspace();
    });
  }

  openModal() {
    clearTimeout(this.closeTimer);
    this.closeTimer = null;
    this.dialog.classList.remove("is-closing");
    this.card.classList.remove("is-unlocked", "is-error");
    if (!this.dialog.open) this.dialog.showModal();
    // Keep keyboard Tab navigation clean without putting an initial focus ring on digit "1"
    this.dialog.focus({ preventScroll: true });
  }

  async setContext(user, settings, { settingsLoaded = false } = {}) {
    this.user = user;
    this.settings = settings;

    const action = resolvePinLockAction({
      user,
      settings,
      settingsLoaded,
      unlocked: this.unlocked,
      mode: this.mode,
    });

    if (action === "reset") {
      this.unlocked = false;
      this.failedAttempts = 0;
      this.lockoutUntil = 0;
      this.lockoutDuration = 0;
      if (this.lockoutTimer) {
        clearInterval(this.lockoutTimer);
        this.lockoutTimer = null;
      }
      if (this.dialog.open) this.dialog.close();
      return;
    }

    if (action === "wait" || action === "noop") return;

    if (action === "prompt") {
      await this.promptUnlock();
      return;
    }

    this.unlocked = true;
    if (this.dialog.open && this.mode === "unlock") {
      this.animateClose();
    }
  }

  async verifyPin(enteredPin) {
    if (!this.settings?.pinHash || !this.settings?.pinSalt) return false;
    const computed = await hashPin(enteredPin, this.settings.pinSalt);
    return timingSafeEqual(computed, this.settings.pinHash);
  }

  async enablePin(pin) {
    const salt = createPinSalt();
    const hash = await hashPin(pin, salt);

    await this.repository.updateSettings({
      pinEnabled: true,
      pinHash: hash,
      pinSalt: salt,
    });
    this.unlocked = true;
  }

  async disablePin() {
    await this.repository.updateSettings({
      pinEnabled: false,
      pinHash: null,
      pinSalt: null,
    });
    this.unlocked = true;
  }

  async promptUnlock() {
    if (!this.user || !this.settings?.pinEnabled || this.unlocked) return;
    this.clearTransientTimers();
    this.mode = "unlock";
    this.dialog.dataset.mode = "unlock";
    this.titleEl.id = "pin-lock-heading";
    this.dialog.setAttribute("aria-labelledby", "pin-lock-heading");
    this.stepSlot.innerHTML = "";
    this.setHeading("Enter your PIN", "Enter your 5-digit PIN to unlock Kharcha.");

    this.bodyEl.innerHTML = `
      ${buildDotsHtml()}
      <p class="sr-only" role="status" aria-live="polite" data-pin-status>No digits entered</p>
      <div class="pin-feedback" role="alert" aria-live="polite"></div>
      ${buildKeypadHtml()}
      <div class="pin-footer">
        <button type="button" class="pin-link-btn" data-action="recovery">Forgot PIN?</button>
        <span class="pin-footer-sep" aria-hidden="true"></span>
        <button type="button" class="pin-link-btn pin-link-btn--danger" data-action="signout">Sign out</button>
      </div>`;

    const dotsShell = this.bodyEl.querySelector(".pin-dots-shell");
    const statusEl = this.bodyEl.querySelector("[data-pin-status]");
    const feedbackEl = this.bodyEl.querySelector(".pin-feedback");
    const keypadEl = this.bodyEl.querySelector(".pin-keypad");
    const keys = [...keypadEl.querySelectorAll("button")];

    let digits = "";
    let busy = false;

    const syncDots = (state = "normal") => {
      this.updateDots(dotsShell, digits.length, { state });
      statusEl.textContent = digits.length === 0 ? "No digits entered" : `${digits.length} of ${PIN_LENGTH} digits entered`;
    };

    const setFeedback = (text, kind = "") => {
      feedbackEl.className = `pin-feedback${kind ? ` is-${kind}` : ""}`;
      feedbackEl.textContent = text;
    };

    const syncLockout = () => {
      const remaining = Math.max(0, Math.ceil((this.lockoutUntil - Date.now()) / 1000));
      const locked = remaining > 0;
      keypadEl.classList.toggle("is-locked", locked);
      keypadEl.setAttribute("aria-disabled", String(locked));
      keys.forEach((key) => { key.disabled = locked || busy; });

      if (locked) {
        const total = Math.max(1, this.lockoutDuration);
        const progress = remaining / total;
        const offset = (RING_CIRCUMFERENCE * (1 - progress)).toFixed(2);
        feedbackEl.className = "pin-feedback is-error";
        feedbackEl.innerHTML = `<svg class="pin-lockout-ring" viewBox="0 0 20 20" aria-hidden="true">
          <circle class="pin-ring-track" cx="10" cy="10" r="8"/>
          <circle class="pin-ring-fill" cx="10" cy="10" r="8" stroke-dasharray="${RING_CIRCUMFERENCE.toFixed(2)}" stroke-dashoffset="${offset}"/>
        </svg><span>Too many tries. Wait ${remaining}s</span>`;
      }
      return locked;
    };

    const handleDigit = async (digit) => {
      if (busy || Date.now() < this.lockoutUntil || digits.length >= PIN_LENGTH) return;
      digits += digit;
      setFeedback("");
      syncDots();

      if (digits.length === PIN_LENGTH) {
        busy = true;
        keys.forEach((key) => { key.disabled = true; });
        const entered = digits;

        // Wait a beat so the 5th golden orb finishes popping in smoothly
        await new Promise((resolve) => this.schedule(resolve, prefersReducedMotion() ? 0 : 120));
        if (this.mode !== "unlock") return;

        const valid = await this.verifyPin(entered);
        if (this.mode !== "unlock") return;

        if (valid) {
          this.failedAttempts = 0;
          this.unlocked = true;
          this.playSuccessAndClose(dotsShell, feedbackEl, "Unlocked");
          return;
        }

        this.failedAttempts += 1;
        this.triggerErrorShake(dotsShell);
        syncDots("error");

        if (this.failedAttempts >= 3) {
          this.lockoutDuration = Math.min(300, 15 * (2 ** Math.max(0, this.failedAttempts - 3)));
          this.lockoutUntil = Date.now() + (this.lockoutDuration * 1000);
          if (this.lockoutTimer) clearInterval(this.lockoutTimer);
          this.lockoutTimer = setInterval(() => {
            if (this.mode !== "unlock") return;
            if (Date.now() >= this.lockoutUntil) {
              clearInterval(this.lockoutTimer);
              this.lockoutTimer = null;
              setFeedback("");
              syncLockout();
              return;
            }
            syncLockout();
          }, 1000);
        } else {
          const left = 3 - this.failedAttempts;
          setFeedback(`Wrong PIN · ${left} ${left === 1 ? "try" : "tries"} left`, "error");
        }

        this.schedule(() => {
          if (this.mode !== "unlock") return;
          digits = "";
          busy = false;
          syncDots();
          syncLockout();
        }, prefersReducedMotion() ? 0 : 380);
      }
    };

    const handleClear = () => {
      if (busy || Date.now() < this.lockoutUntil || !digits) return;
      digits = "";
      setFeedback("");
      syncDots();
    };

    const handleBackspace = () => {
      if (busy || Date.now() < this.lockoutUntil || !digits) return;
      digits = digits.slice(0, -1);
      syncDots();
    };

    this.wireKeypad((d) => void handleDigit(d), handleBackspace, handleClear);

    this.bodyEl.querySelector("[data-action='recovery']").addEventListener("click", () => {
      this.promptRecovery();
    });

    this.bodyEl.querySelector("[data-action='signout']").addEventListener("click", async (event) => {
      const btn = event.currentTarget;
      const finish = setButtonBusy(btn, "Signing out…");
      try {
        await signOut(this.auth);
      } catch {
        setFeedback("Could not sign out. Check your connection.", "error");
      } finally {
        finish();
      }
    });

    this.openModal();
    this.attachKeyboardHandler((d) => void handleDigit(d), handleBackspace, handleClear);
    syncDots();
    syncLockout();
  }

  promptRecovery() {
    this.clearKeyboardHandler();
    this.clearTransientTimers();
    this.mode = "recovery";
    this.dialog.dataset.mode = "recovery";
    this.titleEl.id = "pin-recovery-heading";
    this.dialog.setAttribute("aria-labelledby", "pin-recovery-heading");
    this.stepSlot.innerHTML = "";
    this.setHeading("Reset your PIN", "Verify your account to turn off your PIN and regain access.", true);

    const hasPassword = this.user.providerData.some((p) => p.providerId === "password");
    const hasGoogle = this.user.providerData.some((p) => p.providerId === "google.com");

    this.bodyEl.innerHTML = `<form class="pin-recovery-form" novalidate>
      ${hasPassword ? `<label class="pin-field-label" for="recovery-password">
        <span>Account password</span>
        <div class="pin-password-wrap">
          <input id="recovery-password" name="password" type="password" autocomplete="current-password" placeholder="Enter your password" required>
          <button type="button" class="pin-eye-btn" data-toggle-pw aria-label="Show password" aria-pressed="false">${ICONS.eyeOpen}</button>
        </div>
      </label>` : ""}
      <div class="pin-feedback" role="alert" aria-live="polite"></div>
      ${hasPassword ? `<button class="pin-cta-primary" type="submit" data-recover-password>Verify &amp; Reset PIN</button>` : ""}
      ${hasGoogle ? `<button class="pin-cta-secondary" type="button" data-recover-google>${ICONS.google}<span>Verify with Google</span></button>` : ""}
      <button class="pin-cta-secondary" type="button" data-recover-back>Back to PIN entry</button>
    </form>`;

    const form = this.bodyEl.querySelector("form");
    const feedbackEl = this.bodyEl.querySelector(".pin-feedback");
    const passwordInput = this.bodyEl.querySelector("#recovery-password");
    const eyeBtn = this.bodyEl.querySelector("[data-toggle-pw]");

    const setFeedback = (text, kind = "") => {
      feedbackEl.className = `pin-feedback${kind ? ` is-${kind}` : ""}`;
      feedbackEl.textContent = text;
    };

    eyeBtn?.addEventListener("click", () => {
      const showing = passwordInput.type === "text";
      passwordInput.type = showing ? "password" : "text";
      eyeBtn.innerHTML = showing ? ICONS.eyeOpen : ICONS.eyeClosed;
      eyeBtn.setAttribute("aria-label", showing ? "Show password" : "Hide password");
      eyeBtn.setAttribute("aria-pressed", String(!showing));
      passwordInput.focus();
    });

    this.bodyEl.querySelector("[data-recover-back]").addEventListener("click", () => {
      void this.promptUnlock();
    });

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!hasPassword) return;
      const btn = this.bodyEl.querySelector("[data-recover-password]");
      const password = passwordInput?.value || "";
      if (!password) {
        setFeedback("Enter your account password.", "error");
        passwordInput?.focus();
        return;
      }
      const finish = setButtonBusy(btn, "Verifying…");
      setFeedback("");
      try {
        const cred = EmailAuthProvider.credential(this.user.email, password);
        await reauthenticateWithCredential(this.user, cred);
        await this.disablePin();
        this.card.classList.add("is-unlocked");
        setFeedback("PIN turned off.", "success");
        this.schedule(() => this.animateClose(), prefersReducedMotion() ? 0 : 320);
      } catch (err) {
        setFeedback(
          err?.code === "auth/too-many-requests"
            ? "Too many attempts. Wait a moment and try again."
            : "Incorrect password. Please try again.",
          "error",
        );
        pulseHaptic([18, 40, 18]);
      } finally {
        finish();
      }
    });

    this.bodyEl.querySelector("[data-recover-google]")?.addEventListener("click", async (event) => {
      const btn = event.currentTarget;
      const finish = setButtonBusy(btn, "Checking with Google…");
      setFeedback("");
      try {
        await reauthenticateWithPopup(this.user, new GoogleAuthProvider());
        await this.disablePin();
        this.card.classList.add("is-unlocked");
        setFeedback("PIN turned off.", "success");
        this.schedule(() => this.animateClose(), prefersReducedMotion() ? 0 : 320);
      } catch (err) {
        setFeedback(
          err?.code === "auth/popup-closed-by-user"
            ? "Google verification was closed before finishing."
            : "Could not verify with Google. Try again.",
          "error",
        );
      } finally {
        finish();
      }
    });

    passwordInput?.focus();
  }

  promptSetup(onSuccess) {
    this.clearTransientTimers();
    this.mode = "setup";
    this.dialog.dataset.mode = "setup";
    this.titleEl.id = "pin-setup-heading";
    this.dialog.setAttribute("aria-labelledby", "pin-setup-heading");

    let step = "enter";
    let pin1 = "";
    let pin2 = "";
    let saving = false;

    const renderStepPill = () => {
      this.stepSlot.innerHTML = `<span class="pin-step-pill" aria-live="polite">
        <span class="pin-step-track" aria-hidden="true">
          <span class="pin-step-seg is-active"></span>
          <span class="pin-step-seg${step === "confirm" ? " is-active" : ""}"></span>
        </span>
        <span>${step === "enter" ? "Step 1 of 2" : "Step 2 of 2"}</span>
      </span>`;
    };

    renderStepPill();
    this.setHeading("Create your PIN", "Choose a 5-digit PIN to protect your money whenever Kharcha opens.");

    this.bodyEl.innerHTML = `
      ${buildDotsHtml()}
      <p class="sr-only" role="status" aria-live="polite" data-pin-status>No digits entered</p>
      <div class="pin-feedback" role="alert" aria-live="polite"></div>
      ${buildKeypadHtml()}
      <div class="pin-footer">
        <button type="button" class="pin-link-btn" data-action="cancel">Cancel</button>
      </div>`;

    const dotsShell = this.bodyEl.querySelector(".pin-dots-shell");
    const statusEl = this.bodyEl.querySelector("[data-pin-status]");
    const feedbackEl = this.bodyEl.querySelector(".pin-feedback");
    const keys = [...this.bodyEl.querySelectorAll(".pin-key")];

    const currentDigits = () => (step === "enter" ? pin1 : pin2);

    const syncDots = (state = "normal") => {
      const length = currentDigits().length;
      this.updateDots(dotsShell, length, { state });
      statusEl.textContent = length === 0 ? "No digits entered" : `${length} of ${PIN_LENGTH} digits entered`;
    };

    const setFeedback = (text, kind = "") => {
      feedbackEl.className = `pin-feedback${kind ? ` is-${kind}` : ""}`;
      if (kind === "busy") {
        feedbackEl.innerHTML = `<span class="button-spinner" aria-hidden="true"></span><span>${text}</span>`;
      } else {
        feedbackEl.textContent = text;
      }
    };

    const handleDigit = async (digit) => {
      if (saving) return;
      if (step === "enter") {
        if (pin1.length >= PIN_LENGTH) return;
        pin1 += digit;
        setFeedback("");
        syncDots();

        if (pin1.length === PIN_LENGTH) {
          saving = true;
          this.schedule(() => {
            if (this.mode !== "setup") return;
            step = "confirm";
            saving = false;
            renderStepPill();
            this.setHeading("Confirm your PIN", "Re-enter the same 5 digits to lock it in.", true);
            syncDots();
          }, prefersReducedMotion() ? 0 : 220);
        }
      } else {
        if (pin2.length >= PIN_LENGTH) return;
        pin2 += digit;
        setFeedback("");
        syncDots();

        if (pin2.length === PIN_LENGTH) {
          saving = true;
          keys.forEach((key) => { key.disabled = true; });
          await new Promise((resolve) => this.schedule(resolve, prefersReducedMotion() ? 0 : 120));
          if (this.mode !== "setup") return;

          if (pin1 === pin2) {
            setFeedback("Securing your PIN…", "busy");
            try {
              await this.enablePin(pin1);
              if (this.mode !== "setup") return;
              this.playSuccessAndClose(dotsShell, feedbackEl, "PIN enabled", onSuccess);
            } catch (error) {
              if (this.mode !== "setup") return;
              this.triggerErrorShake(dotsShell);
              setFeedback(error?.message || "Could not save PIN. Check your connection.", "error");
              pin1 = "";
              pin2 = "";
              step = "enter";
              saving = false;
              keys.forEach((key) => { key.disabled = false; });
              renderStepPill();
              this.setHeading("Create your PIN", "Choose a 5-digit PIN to protect your money whenever Kharcha opens.", true);
              syncDots();
            }
          } else {
            this.triggerErrorShake(dotsShell);
            syncDots("error");
            setFeedback("PINs didn’t match. Let’s try again.", "error");
            this.schedule(() => {
              if (this.mode !== "setup") return;
              pin1 = "";
              pin2 = "";
              step = "enter";
              saving = false;
              keys.forEach((key) => { key.disabled = false; });
              renderStepPill();
              this.setHeading("Create your PIN", "Choose a 5-digit PIN to protect your money whenever Kharcha opens.", true);
              syncDots();
            }, prefersReducedMotion() ? 0 : 720);
          }
        }
      }
    };

    const handleClear = () => {
      if (saving) return;
      if (step === "enter") pin1 = "";
      else pin2 = "";
      setFeedback("");
      syncDots();
    };

    const handleBackspace = () => {
      if (saving) return;
      if (step === "enter") pin1 = pin1.slice(0, -1);
      else pin2 = pin2.slice(0, -1);
      syncDots();
    };

    this.wireKeypad((d) => void handleDigit(d), handleBackspace, handleClear);

    this.bodyEl.querySelector("[data-action='cancel']").addEventListener("click", () => {
      this.animateClose();
    });

    this.openModal();
    this.attachKeyboardHandler((d) => void handleDigit(d), handleBackspace, handleClear);
    syncDots();
  }
}
