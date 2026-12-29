import { EmailAuthProvider, GoogleAuthProvider, reauthenticateWithCredential, reauthenticateWithPopup } from "firebase/auth";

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

async function hashPin(pin, salt) {
  const encoder = new TextEncoder();
  const data = encoder.encode(salt + pin);
  const hashBuffer = await window.crypto.subtle.digest("SHA-256", data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class PinLockController {
  constructor(auth, repository) {
    this.auth = auth;
    this.repository = repository;
    this.dialog = document.createElement("dialog");
    this.dialog.id = "pin-lock-dialog";
    this.dialog.className = "pin-lock-dialog";
    document.body.append(this.dialog);

    this.user = null;
    this.settings = null;
    this.unlocked = false;
    this.failedAttempts = 0;
    this.lockoutUntil = 0;
    this.lockoutTimer = null;

    this.dialog.addEventListener("cancel", (event) => {
      if (!this.unlocked && this.settings?.pinEnabled) event.preventDefault();
    });
  }

  async setContext(user, settings) {
    this.user = user;
    this.settings = settings;

    if (!user) {
      this.unlocked = false;
      if (this.dialog.open) this.dialog.close();
      return;
    }

    if (settings?.pinEnabled) {
      if (!this.unlocked) {
        await this.promptUnlock();
      }
    } else {
      this.unlocked = true;
      if (this.dialog.open && this.dialog.dataset.mode === "unlock") {
        this.dialog.close();
      }
    }
  }

  async verifyPin(enteredPin) {
    if (!this.settings?.pinHash || !this.settings?.pinSalt) return false;
    const computed = await hashPin(enteredPin, this.settings.pinSalt);
    return computed === this.settings.pinHash;
  }

  async enablePin(pin) {
    const saltBytes = window.crypto.getRandomValues(new Uint8Array(16));
    const salt = Array.from(saltBytes).map((b) => b.toString(16).padStart(2, "0")).join("");
    const hash = await hashPin(pin, salt);

    await this.repository.updateSettings({
      pinEnabled: true,
      pinHash: hash,
      pinSalt: salt,
    });
    this.unlocked = true;
    if (this.dialog.open) this.dialog.close();
  }

  async disablePin() {
    await this.repository.updateSettings({
      pinEnabled: false,
      pinHash: null,
      pinSalt: null,
    });
    this.unlocked = true;
    if (this.dialog.open) this.dialog.close();
  }

  async promptUnlock() {
    if (!this.user || !this.settings?.pinEnabled || this.unlocked) return;
    this.dialog.dataset.mode = "unlock";
    
    let digits = "";
    
    const render = () => {
      const remainingLockout = Math.max(0, Math.ceil((this.lockoutUntil - Date.now()) / 1000));
      const isLockedOut = remainingLockout > 0;

      this.dialog.innerHTML = `<div class="pin-lock-card" aria-labelledby="pin-lock-heading">
        <div class="pin-lock-header">
          <div class="pin-lock-logo" aria-hidden="true">K</div>
          <h2 id="pin-lock-heading">Enter your 5-digit PIN</h2>
          <p class="pin-lock-sub">Enter your security PIN to open Kharcha.</p>
        </div>
        <div class="pin-dots" aria-hidden="true">
          <div class="pin-dot ${digits.length > 0 ? "filled" : ""}"></div>
          <div class="pin-dot ${digits.length > 1 ? "filled" : ""}"></div>
          <div class="pin-dot ${digits.length > 2 ? "filled" : ""}"></div>
          <div class="pin-dot ${digits.length > 3 ? "filled" : ""}"></div>
          <div class="pin-dot ${digits.length > 4 ? "filled" : ""}"></div>
        </div>
        <p class="form-error" role="alert" aria-live="polite">${isLockedOut ? `Too many failed attempts. Try again in ${remainingLockout}s.` : ""}</p>
        
        <div class="pin-keypad" ${isLockedOut ? 'style="pointer-events: none; opacity: 0.5;"' : ""}>
          <button type="button" data-digit="1">1</button>
          <button type="button" data-digit="2">2</button>
          <button type="button" data-digit="3">3</button>
          <button type="button" data-digit="4">4</button>
          <button type="button" data-digit="5">5</button>
          <button type="button" data-digit="6">6</button>
          <button type="button" data-digit="7">7</button>
          <button type="button" data-digit="8">8</button>
          <button type="button" data-digit="9">9</button>
          <button type="button" data-action="clear" class="pin-action-btn">Clear</button>
          <button type="button" data-digit="0">0</button>
          <button type="button" data-action="backspace" class="pin-action-btn" aria-label="Backspace">⌫</button>
        </div>
        
        <div class="pin-lock-footer">
          <button type="button" class="text-button" data-action="recovery">Forgot PIN?</button>
        </div>
      </div>`;

      const errorEl = this.dialog.querySelector(".form-error");

      this.dialog.querySelectorAll("[data-digit]").forEach((btn) => {
        btn.onclick = async () => {
          if (isLockedOut || digits.length >= 5) return;
          digits += btn.dataset.digit;
          render();

          if (digits.length === 5) {
            const valid = await this.verifyPin(digits);
            if (valid) {
              this.failedAttempts = 0;
              this.unlocked = true;
              this.dialog.close();
            } else {
              this.failedAttempts++;
              digits = "";
              if (this.failedAttempts >= 5) {
                this.lockoutUntil = Date.now() + 30_000;
                if (this.lockoutTimer) clearInterval(this.lockoutTimer);
                this.lockoutTimer = setInterval(() => {
                  if (Date.now() >= this.lockoutUntil) {
                    clearInterval(this.lockoutTimer);
                    this.lockoutTimer = null;
                  }
                  render();
                }, 1000);
              }
              errorEl.textContent = `Incorrect PIN (${5 - (this.failedAttempts % 5)} attempts left before cooldown).`;
              render();
            }
          }
        };
      });

      this.dialog.querySelector("[data-action='clear']").onclick = () => {
        digits = "";
        render();
      };

      this.dialog.querySelector("[data-action='backspace']").onclick = () => {
        digits = digits.slice(0, -1);
        render();
      };

      this.dialog.querySelector("[data-action='recovery']").onclick = () => {
        this.promptRecovery();
      };
    };

    if (!this.dialog.open) this.dialog.showModal();
    render();
  }

  promptRecovery() {
    this.dialog.dataset.mode = "recovery";
    const hasPassword = this.user.providerData.some((p) => p.providerId === "password");
    const hasGoogle = this.user.providerData.some((p) => p.providerId === "google.com");

    this.dialog.innerHTML = `<div class="pin-lock-card" aria-labelledby="pin-recovery-heading">
      <h2 id="pin-recovery-heading">Reset your PIN</h2>
      <p>Verify your account credentials to turn off or reset your security PIN.</p>
      ${hasPassword ? `<label for="recovery-password">Account Password</label>
      <input id="recovery-password" name="password" type="password" autocomplete="current-password" required>` : ""}
      <p class="form-error" role="alert" aria-live="polite"></p>
      ${hasPassword ? `<button class="primary" type="button" data-recover-password>Verify & Reset PIN</button>` : ""}
      ${hasGoogle ? `<button class="primary" type="button" data-recover-google>Verify with Google</button>` : ""}
      <button class="secondary" type="button" data-recover-back>Back to PIN entry</button>
    </div>`;

    this.dialog.querySelector("[data-recover-back]").onclick = () => {
      this.promptUnlock();
    };

    const recoverPasswordBtn = this.dialog.querySelector("[data-recover-password]");
    if (recoverPasswordBtn) recoverPasswordBtn.onclick = async (event) => {
      const btn = event.currentTarget;
      const error = this.dialog.querySelector(".form-error");
      const passwordInput = this.dialog.querySelector("input");
      const password = passwordInput?.value;
      if (!password) {
        error.textContent = "Enter your password.";
        return;
      }
      const finish = setButtonBusy(btn, "Verifying…");
      error.textContent = "";
      try {
        const cred = EmailAuthProvider.credential(this.user.email, password);
        await reauthenticateWithCredential(this.user, cred);
        await this.disablePin();
      } catch {
        error.textContent = "Incorrect password. Try again.";
      } finally {
        finish();
      }
    };

    const recoverGoogleBtn = this.dialog.querySelector("[data-recover-google]");
    if (recoverGoogleBtn) recoverGoogleBtn.onclick = async (event) => {
      const btn = event.currentTarget;
      const error = this.dialog.querySelector(".form-error");
      const finish = setButtonBusy(btn, "Verifying with Google…");
      error.textContent = "";
      try {
        await reauthenticateWithPopup(this.user, new GoogleAuthProvider());
        await this.disablePin();
      } catch {
        error.textContent = "Could not verify with Google. Try again.";
      } finally {
        finish();
      }
    };
  }

  promptSetup(onSuccess) {
    this.dialog.dataset.mode = "setup";
    let step = "enter"; // enter -> confirm
    let pin1 = "";
    let pin2 = "";

    const render = () => {
      const currentDigits = step === "enter" ? pin1 : pin2;
      this.dialog.innerHTML = `<div class="pin-lock-card" aria-labelledby="pin-setup-heading">
        <h2 id="pin-setup-heading">${step === "enter" ? "Create 5-digit PIN" : "Confirm your 5-digit PIN"}</h2>
        <p>${step === "enter" ? "Choose a secure 5-digit PIN to protect your expenses." : "Re-enter your 5-digit PIN to confirm."}</p>
        <div class="pin-dots" aria-hidden="true">
          <div class="pin-dot ${currentDigits.length > 0 ? "filled" : ""}"></div>
          <div class="pin-dot ${currentDigits.length > 1 ? "filled" : ""}"></div>
          <div class="pin-dot ${currentDigits.length > 2 ? "filled" : ""}"></div>
          <div class="pin-dot ${currentDigits.length > 3 ? "filled" : ""}"></div>
          <div class="pin-dot ${currentDigits.length > 4 ? "filled" : ""}"></div>
        </div>
        <p class="form-error" role="alert" aria-live="polite"></p>
        
        <div class="pin-keypad">
          <button type="button" data-digit="1">1</button>
          <button type="button" data-digit="2">2</button>
          <button type="button" data-digit="3">3</button>
          <button type="button" data-digit="4">4</button>
          <button type="button" data-digit="5">5</button>
          <button type="button" data-digit="6">6</button>
          <button type="button" data-digit="7">7</button>
          <button type="button" data-digit="8">8</button>
          <button type="button" data-digit="9">9</button>
          <button type="button" data-action="clear" class="pin-action-btn">Clear</button>
          <button type="button" data-digit="0">0</button>
          <button type="button" data-action="backspace" class="pin-action-btn" aria-label="Backspace">⌫</button>
        </div>
        <div class="pin-lock-footer">
          <button type="button" class="secondary" data-action="cancel">Cancel</button>
        </div>
      </div>`;

      const errorEl = this.dialog.querySelector(".form-error");

      this.dialog.querySelectorAll("[data-digit]").forEach((btn) => {
        btn.onclick = async () => {
          if (step === "enter") {
            if (pin1.length >= 5) return;
            pin1 += btn.dataset.digit;
            render();
            if (pin1.length === 5) {
              step = "confirm";
              render();
            }
          } else {
            if (pin2.length >= 5) return;
            pin2 += btn.dataset.digit;
            render();
            if (pin2.length === 5) {
              if (pin1 === pin2) {
                await this.enablePin(pin1);
                if (onSuccess) onSuccess();
              } else {
                errorEl.textContent = "PINs do not match. Try again.";
                pin1 = "";
                pin2 = "";
                step = "enter";
                setTimeout(() => render(), 1200);
              }
            }
          }
        };
      });

      this.dialog.querySelector("[data-action='clear']").onclick = () => {
        if (step === "enter") pin1 = "";
        else pin2 = "";
        render();
      };

      this.dialog.querySelector("[data-action='backspace']").onclick = () => {
        if (step === "enter") pin1 = pin1.slice(0, -1);
        else pin2 = pin2.slice(0, -1);
        render();
      };

      this.dialog.querySelector("[data-action='cancel']").onclick = () => {
        this.dialog.close();
      };
    };

    if (!this.dialog.open) this.dialog.showModal();
    render();
  }
}
