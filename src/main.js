import "./styles.css";
import {
  onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  sendEmailVerification, sendPasswordResetEmail, signOut,
} from "firebase/auth";
import { app, auth, getDatabase } from "./firebase-client.js";
import {
  CATEGORY_NAMES, ENTRY_TYPES, MAX_ACCOUNTS, calculateBalance, createDefaultSettings,
  normalizeSettings, summarizeMonth, validateEntry, validateBackup,
} from "./data-model.js";

const $ = (selector) => document.querySelector(selector);
const COLORS = ["#2f8f5b", "#2f6fb0", "#c2412d", "#3aa35a", "#d9772b", "#7a52a8", "#0f8a8a"];
const ANALYTICS_CONSENT_KEY = "kharcha-analytics-consent";
const ERROR_CONSENT_KEY = "kharcha-error-monitoring-consent";
let tx = [];
let documents = [];
let state = createDefaultSettings();
let tab = "home";
let activeUser = null;
let db = null;
let repository = null;
let unsubscribe = null;
let reportMonth = "";
let analytics = null;
let sentrySdk = null;

const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
const formatRs = (amount) => `${amount < 0 ? "−" : ""}Rs ${Math.abs(Math.round(amount * 100) / 100).toLocaleString("en-PK")}`;
const today = () => {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};
const accountName = (id) => state.accounts.find((account) => account.id === id)?.name || "";
const balance = (account) => calculateBalance(account, tx);
const analyticsEnabled = () => localStorage.getItem(ANALYTICS_CONSENT_KEY) === "true";

function notify(message, kind = "info") {
  const status = $("#status");
  status.textContent = message;
  status.dataset.kind = kind;
  status.hidden = !message;
  if (message) window.setTimeout(() => {
    if (status.textContent === message) status.hidden = true;
  }, 5000);
}

function openDialog(html) {
  const dialog = $("#dlg");
  dialog.innerHTML = html;
  if (!dialog.open) dialog.showModal();
}

function ask(title, fields, onSave) {
  openDialog(`<form><h3 id="dialog-title">${escapeHtml(title)}</h3>${fields}
    <p class="form-error" role="alert"></p>
    <button class="primary" type="submit">Save</button>
    <button type="button" data-close-dialog>Cancel</button></form>`);
  const dialog = $("#dlg");
  const form = dialog.querySelector("form");
  form.onsubmit = async (event) => {
    event.preventDefault();
    const saveButton = form.querySelector('[type="submit"]');
    const errorTarget = form.querySelector(".form-error");
    saveButton.disabled = true;
    try {
      await onSave(Object.fromEntries(new FormData(form)));
      if (form.isConnected && dialog.open) dialog.close();
    } catch (error) {
      if (form.isConnected) errorTarget.textContent = error.message || "Could not save your changes. Try again.";
      console.error("Save action failed", error);
    } finally {
      if (saveButton.isConnected) saveButton.disabled = false;
    }
  };
}

const options = (items, selected) => items.map(([value, label]) =>
  `<option value="${escapeHtml(value)}"${value === selected ? " selected" : ""}>${escapeHtml(label)}</option>`).join("");

function loadDocuments(nextDocuments) {
  documents = nextDocuments;
  const settingsDocument = documents.find((document) => document.id === "settings");
  state = normalizeSettings(settingsDocument || state);
  tx = documents.filter((document) => document.id !== "settings");
  tx.sort((a, b) => (b.date + b.id).localeCompare(a.date + a.id));
  $("#add").disabled = false;
  render();
}

async function saveEntry(entry) {
  const error = validateEntry(entry);
  if (error) throw new Error(error);
  const pendingWrite = repository.writeEntry(db, activeUser.uid, entry);
  if (!navigator.onLine) {
    notify("Entry saved on this device and will sync when you reconnect.", "success");
    void pendingWrite.catch((writeError) => {
      notify(writeError.message || "The offline entry could not sync.", "error");
      console.error("Offline entry sync failed", writeError);
    });
    return;
  }
  await pendingWrite;
  notify("Entry saved.", "success");
}

async function removeEntry(id) {
  const pendingWrite = repository.deleteEntry(db, activeUser.uid, id);
  if (!navigator.onLine) {
    notify("Deletion queued and will sync when you reconnect.", "success");
    void pendingWrite.catch((writeError) => {
      notify(writeError.message || "The deletion could not sync.", "error");
      console.error("Offline delete sync failed", writeError);
    });
    return;
  }
  await pendingWrite;
  notify("Entry deleted.", "success");
}

async function saveSettings(nextState = state) {
  await repository.updateSettings(db, activeUser.uid, (current) => ({
    ...current,
    accounts: nextState.accounts,
    limit: nextState.limit,
    budgets: nextState.budgets,
  }));
  state = normalizeSettings(nextState);
  notify("Settings saved.", "success");
  render();
}

function transactionLine(entry) {
  const sign = entry.type === "move" ? 0 : ENTRY_TYPES[entry.type]?.[1] || 0;
  const label = entry.note || (entry.type === "out" ? entry.cat : ENTRY_TYPES[entry.type]?.[0] || "Entry");
  return `<div class="row"><div><b>${escapeHtml(label)}</b><br><small>${escapeHtml(entry.date)}, ${escapeHtml(accountName(entry.acc))}
    ${entry.to ? ` to ${escapeHtml(accountName(entry.to))}` : ""}${entry.person ? `, ${escapeHtml(entry.person)}` : ""}</small></div>
    <div><b class="${sign > 0 ? "in" : sign < 0 ? "out" : ""}">${formatRs(entry.amt)}</b>
    <button type="button" data-delete="${escapeHtml(entry.id)}" aria-label="Delete ${escapeHtml(label)}">Delete</button></div></div>`;
}

function openLoans() {
  const loans = {};
  tx.forEach((entry) => {
    const direction = { lend: 1, payback: 1, getback: -1, borrow: -1 }[entry.type];
    if (direction && entry.person) loans[entry.person] = (loans[entry.person] || 0) + direction * entry.amt;
  });
  return Object.entries(loans).filter(([, amount]) => Math.abs(amount) > 0.001);
}

function renderHome() {
  const month = today().slice(0, 7);
  const { spent, categories } = summarizeMonth(tx, month);
  const limit = state.limit;
  const progress = limit ? spent / limit : 0;
  const now = new Date();
  const daysLeft = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate() - now.getDate() + 1;
  let html = `<small>Total money you have</small><h1>${formatRs(state.accounts.reduce((sum, account) => sum + balance(account), 0))}</h1>
    <h2>Spent this month: ${formatRs(spent)}</h2>`;
  if (limit) {
    html += `<div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="${limit}" aria-valuenow="${spent}">
      <i style="width:${Math.min(progress, 1) * 100}%;background:var(--${progress >= 1 ? "bad" : progress >= .8 ? "warn" : "go"})"></i></div>
      <p class="${progress >= 1 ? "out" : ""}">${progress >= 1 ? `Over your limit by ${formatRs(spent - limit)}` :
      `${progress >= .8 ? "Careful, almost at your limit. " : ""}${formatRs(limit - spent)} left, about ${formatRs(Math.floor((limit - spent) / daysLeft))} a day`}</p><br>`;
  }
  html += `<button id="transfer" class="primary" type="button">Transfer money</button><br><br>
    <button id="limit" type="button">${limit ? "Change" : "Set"} monthly limit</button>
    <h2>Accounts</h2><small>Tap one to set its balance</small>
    <div class="grid">${state.accounts.map((account, index) =>
      `<button class="acc" type="button" style="--c:${COLORS[index % COLORS.length]}" data-account="${escapeHtml(account.id)}">
        ${escapeHtml(account.name)}<b>${formatRs(balance(account))}</b></button>`).join("")}
      <button id="new-account" type="button">Add account</button></div>
    <h2>Category budgets</h2><small>Set monthly targets in Reports.</small>
    ${categories.slice(0, 3).map(([category, amount]) => {
      const budget = state.budgets[category];
      return `<div class="row"><span>${escapeHtml(category)}</span>
        <span>${formatRs(amount)}${budget ? ` / ${formatRs(budget)}` : ""}</span></div>`;
    }).join("")}
    <h2>Data and privacy</h2>
    <div class="grid"><button id="export" type="button">Export backup</button><button id="import" type="button">Restore backup</button></div>
    <button id="analytics-toggle" type="button">${analyticsEnabled() ? "Disable" : "Enable"} analytics</button>
    <button id="error-monitoring-toggle" type="button" ${import.meta.env.VITE_SENTRY_DSN ? "" : "disabled"}>
      ${import.meta.env.VITE_SENTRY_DSN
        ? `${localStorage.getItem(ERROR_CONSENT_KEY) === "true" ? "Disable" : "Enable"} error reporting`
        : "Error reporting is not configured"}
    </button>
    <small>These are separate optional services. Analytics shares usage events with Firebase; error reports share stack traces with Sentry. Both are off by default.</small>
    ${activeUser && !activeUser.emailVerified ? `<p class="warning" role="status">Verify your email to help secure account recovery. <button id="verify-email" type="button">Resend verification</button></p>` : ""}
    <br><button id="logout" type="button">Sign out</button>`;
  if (categories.length) {
    html += "<h2>Where it went this month</h2>" + categories.map(([category, amount]) =>
      `<div class="row"><span>${escapeHtml(category)}</span><b>${formatRs(amount)}</b></div>`).join("");
  }
  return html;
}

function renderReports() {
  const { spent, categories } = summarizeMonth(tx, reportMonth);
  const date = new Date(`${reportMonth}-01T00:00:00`);
  const monthLabel = date.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  const amounts = new Map(categories);
  const reportCategories = CATEGORY_NAMES.map((category) => [category, amounts.get(category) || 0]);
  const totalBudget = Object.values(state.budgets).reduce((sum, amount) => sum + (Number(amount) || 0), 0);
  return `<h2>Monthly report</h2>
    <div class="month-picker"><button id="previous-month" type="button" aria-label="Previous month">‹</button>
    <b>${escapeHtml(monthLabel)}</b><button id="next-month" type="button" aria-label="Next month">›</button></div>
    <p>Total spent: <b>${formatRs(spent)}</b></p>
    ${totalBudget ? `<p>Budgets used: ${formatRs(spent)} of ${formatRs(totalBudget)}</p>` : ""}
    <h2>Spending by category</h2>
    ${reportCategories.map(([category, amount]) => {
      const budget = Number(state.budgets[category]) || 0;
      const ratio = budget ? amount / budget : 0;
      return `<div class="row report-row"><div><b>${escapeHtml(category)}</b><br>
        <small>${formatRs(amount)}${budget ? ` of ${formatRs(budget)}` : " · no budget set"}</small>
        ${budget ? `<div class="bar"><i style="width:${Math.min(ratio, 1) * 100}%;background:var(--${ratio >= 1 ? "bad" : "go"})"></i></div>` : ""}
        </div><button type="button" data-budget="${escapeHtml(category)}">${budget ? "Edit" : "Set"} budget</button></div>`;
    }).join("")}`;
}

function render() {
  document.querySelectorAll("[data-tab]").forEach((button) =>
    button.setAttribute("aria-current", String(button.dataset.tab === tab)));
  if (tab === "home") $("#view").innerHTML = renderHome();
  else if (tab === "history") {
    $("#view").innerHTML = "<h2>History</h2>" + (tx.slice(0, 200).map(transactionLine).join("") ||
      "<p class='mute'>No entries yet. Tap Add entry after your next payment.</p>");
  } else if (tab === "loans") {
    $("#view").innerHTML = "<h2>Loans</h2>" + (openLoans().map(([person, amount]) =>
      `<div class="row"><span>${escapeHtml(person)}<br><small>${amount > 0 ? "owes you" : "you owe"}</small></span>
      <b class="${amount > 0 ? "in" : "out"}">${formatRs(Math.abs(amount))}</b></div>`).join("") ||
      "<p class='mute'>No open loans. Add an entry and choose “I lent” or “I borrowed”.</p>");
  } else $("#view").innerHTML = renderReports();
}

function addEntry(type = "out") {
  const accounts = state.accounts.map((account) => [account.id, account.name]);
  if (!accounts.length) {
    notify("Add an account before recording an entry.", "error");
    return;
  }
  ask("Add entry", `<select name="type">${options(Object.entries(ENTRY_TYPES).map(([key, value]) => [key, value[0]]), type)}</select>
    <input name="amount" type="number" inputmode="decimal" min="0.01" max="1000000000000" step="0.01" placeholder="Amount (Rs)" required>
    <label><small>Account</small><select name="account">${options(accounts)}</select></label>
    <label id="to-account"><small>To account</small><select name="to">${options(accounts, accounts[1]?.[0] || accounts[0][0])}</select></label>
    <p id="preview" aria-live="polite"></p>
    <select name="category">${options(CATEGORY_NAMES.map((category) => [category, category]))}</select>
    <input name="person" maxlength="80" placeholder="Person’s name">
    <input name="note" maxlength="200" placeholder="Note (optional)">
    <input name="date" type="date" value="${today()}" required>`, async (values) => {
      const entry = {
        id: crypto.randomUUID(), type: values.type, amt: Number(values.amount),
        acc: values.account, date: values.date, note: values.note.trim(),
      };
      if (values.type === "move") entry.to = values.to;
      if (values.type === "out") entry.cat = values.category;
      if (values.person && ["lend", "getback", "borrow", "payback"].includes(values.type)) {
        entry.person = values.person.trim();
      }
      const error = validateEntry(entry);
      if (error) throw new Error(error);
      await saveEntry(entry);
    });

  const form = $("#dlg form");
  const sync = () => {
    const loan = ["lend", "getback", "borrow", "payback"].includes(form.type.value);
    $("#to-account").hidden = form.type.value !== "move";
    form.category.hidden = form.type.value !== "out";
    form.person.hidden = !loan;
    form.person.required = loan;
    form.to.setCustomValidity(form.type.value === "move" && form.to.value === form.account.value
      ? "Choose a different account" : "");
  };
  const preview = () => {
    const amount = Number(form.amount.value) || 0;
    const from = state.accounts.find((account) => account.id === form.account.value);
    const to = state.accounts.find((account) => account.id === form.to.value);
    if (form.type.value === "move" && from && to && from !== to) {
      const insufficient = balance(from) - amount < 0;
      $("#preview").innerHTML = `<small>After this transfer</small><br>${escapeHtml(from.name)}:
        <b class="${insufficient ? "out" : ""}">${formatRs(balance(from) - amount)}</b><br>
        ${escapeHtml(to.name)}: <b>${formatRs(balance(to) + amount)}</b>
        ${insufficient ? `<br><span class="out">${escapeHtml(from.name)} may not have enough.</span>` : ""}`;
    } else $("#preview").textContent = "";
  };
  form.oninput = form.onchange = () => { sync(); preview(); };
  sync();
  preview();
}

async function setAnalyticsConsent(enabled, announce = true) {
  if (enabled) {
    localStorage.setItem(ANALYTICS_CONSENT_KEY, "true");
    try {
      const { getAnalytics, isSupported, logEvent } = await import("firebase/analytics");
      if (await isSupported()) {
        analytics = getAnalytics(app);
        logEvent(analytics, "app_open");
      }
    } catch (error) {
      console.error("Firebase Analytics initialization failed", error);
    }
    if (announce) notify("Analytics enabled on this device.", "success");
  } else {
    localStorage.removeItem(ANALYTICS_CONSENT_KEY);
    if (analytics) {
      const { setAnalyticsCollectionEnabled } = await import("firebase/analytics");
      setAnalyticsCollectionEnabled(analytics, false);
      analytics = null;
    }
    if (announce) notify("Analytics disabled.", "success");
  }
  render();
}

async function setErrorMonitoringConsent(enabled) {
  if (!import.meta.env.VITE_SENTRY_DSN) {
    notify("Error monitoring is not configured for this deployment.", "error");
    return;
  }
  if (enabled) {
    localStorage.setItem(ERROR_CONSENT_KEY, "true");
    try {
      sentrySdk = await import("@sentry/browser");
      sentrySdk.init({
        dsn: import.meta.env.VITE_SENTRY_DSN,
        sendDefaultPii: false,
        beforeSend(event) {
          if (event.request) {
            event.request.url = window.location.origin;
            delete event.request.cookies;
            delete event.request.headers;
          }
          return event;
        },
      });
      notify("Error reporting enabled on this device.", "success");
    } catch (error) {
      localStorage.removeItem(ERROR_CONSENT_KEY);
      sentrySdk = null;
      notify("Could not enable error reporting.", "error");
      console.error("Error monitoring initialization failed", error);
    }
  } else {
    localStorage.removeItem(ERROR_CONSENT_KEY);
    if (sentrySdk) {
      await sentrySdk.close(2000);
      sentrySdk = null;
    }
    notify("Error reporting disabled.", "success");
  }
  render();
}

function exportBackup() {
  const backup = {
    format: "my-kharcha-backup",
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: state,
    entries: tx,
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `my-kharcha-${today()}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  notify("Backup downloaded.", "success");
}

async function importBackup() {
  if (!navigator.onLine) {
    notify("Connect to the internet before restoring a backup.", "error");
    return;
  }
  const picker = document.createElement("input");
  picker.type = "file";
  picker.accept = "application/json,.json";
  picker.onchange = async () => {
    const file = picker.files?.[0];
    if (!file) return;
    try {
      if (file.size > 2_000_000) throw new Error("Backup files must be smaller than 2 MB.");
      const backup = JSON.parse(await file.text());
      const validationError = validateBackup(backup);
      if (validationError) throw new Error(validationError);
      if (!window.confirm("Restore replaces all current accounts, budgets, and entries. Download a backup first if you may need this data. Continue?")) return;
      await repository.restoreBackup(db, activeUser.uid, backup, documents);
      notify("Backup restored.", "success");
    } catch (error) {
      notify(error.message || "Could not restore that backup.", "error");
      console.error("Backup restore failed", error);
    }
  };
  picker.click();
}

function showSignIn() {
  $("#view").innerHTML = `<h1>My Kharcha</h1><br>
    <form id="login">
      <input name="email" type="email" autocomplete="email" placeholder="Email" required>
      <input name="password" type="password" autocomplete="current-password" placeholder="Password (6 or more characters)" minlength="6" required>
      <button class="primary" type="submit" name="mode" value="login">Sign in</button>
      <button type="submit" name="mode" value="new">Create account</button>
      <button type="button" id="reset-password">Reset password</button>
      <p id="message" class="out" role="alert"></p>
    </form>`;
  $("#login").onsubmit = async (event) => {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    const email = String(formData.get("email"));
    const password = String(formData.get("password"));
    const submitter = event.submitter;
    const message = $("#message");
    submitter.disabled = true;
    try {
      if (submitter.value === "new") {
        const credential = await createUserWithEmailAndPassword(auth, email, password);
        await sendEmailVerification(credential.user);
        message.textContent = "Account created. A verification email has been sent.";
      } else {
        await signInWithEmailAndPassword(auth, email, password);
      }
    } catch (error) {
      message.textContent = `Could not ${submitter.value === "new" ? "create your account" : "sign in"} (${error.code}). Check your details and connection.`;
      console.error("Authentication failed", error);
    } finally {
      submitter.disabled = false;
    }
  };
}

document.addEventListener("click", async (event) => {
  const button = event.target.closest("button");
  if (event.target.closest("[data-close-dialog]")) $("#dlg").close();
  if (!button) return;
  if (button.dataset.tab) {
    tab = button.dataset.tab;
    if (!$("#add").disabled) render();
  }
  if (button.id === "add") addEntry();
  if (button.id === "logout") {
    try {
      await signOut(auth);
    } catch (error) {
      notify("Could not sign out. Check your connection and try again.", "error");
      console.error("Sign out failed", error);
    }
  }
  if (button.id === "transfer") addEntry("move");
  if (button.id === "limit") ask("Monthly spending limit",
    `<input name="limit" type="number" min="0" max="1000000000000" step="1" value="${state.limit || ""}" placeholder="Rs, 0 to turn off" required>`,
    async (values) => {
      const limit = Number(values.limit);
      if (!Number.isFinite(limit) || limit < 0) throw new Error("Enter a non-negative limit.");
      await saveSettings({ ...state, limit });
    });
  if (button.id === "new-account") ask("New account",
    `<input name="name" maxlength="60" placeholder="Account name" required>`,
    async (values) => {
      const name = values.name.trim();
      if (!name || state.accounts.length >= MAX_ACCOUNTS) {
        throw new Error(`Account name is required (maximum ${MAX_ACCOUNTS} accounts).`);
      }
      await saveSettings({ ...state, accounts: [...state.accounts, { id: crypto.randomUUID(), name, start: 0 }] });
    });
  if (button.dataset.account) {
    const account = state.accounts.find((item) => item.id === button.dataset.account);
    if (account) ask(account.name, `<label><small>Money in it right now (Rs)</small>
      <input name="balance" type="number" min="-1000000000000" max="1000000000000" step="0.01" value="${balance(account)}" required></label>`,
    async (values) => {
      const amount = Number(values.balance);
      if (!Number.isFinite(amount)) throw new Error("Enter a valid balance.");
      const moved = calculateBalance(account, tx) - account.start;
      await saveSettings({
        ...state,
        accounts: state.accounts.map((item) => item.id === account.id
          ? { ...item, start: amount - moved }
          : item),
      });
    });
  }
  if (button.dataset.delete) {
    if (button.dataset.confirmed) {
      try {
        await removeEntry(button.dataset.delete);
      } catch (error) {
        notify("Could not delete the entry. Check your connection and try again.", "error");
        console.error("Entry deletion failed", error);
      }
    } else {
      button.dataset.confirmed = "true";
      button.textContent = "Tap again";
      button.className = "out";
    }
  }
  if (button.dataset.budget) {
    const category = button.dataset.budget;
    const oldAmount = Number(state.budgets[category]) || 0;
    ask(`${category} monthly budget`,
      `<input name="amount" type="number" min="0" max="1000000000000" step="1" value="${oldAmount || ""}" placeholder="0 to remove budget" required>`,
      async (values) => {
        const amount = Number(values.amount);
        if (!Number.isFinite(amount) || amount < 0) throw new Error("Enter a non-negative amount.");
        await repository.saveCategoryBudget(db, activeUser.uid, category, amount);
        state.budgets[category] = amount;
        notify("Category budget saved.", "success");
        render();
      });
  }
  if (button.id === "previous-month" || button.id === "next-month") {
    const delta = button.id === "previous-month" ? -1 : 1;
    const date = new Date(`${reportMonth}-01T00:00:00`);
    date.setMonth(date.getMonth() + delta);
    reportMonth = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
    render();
  }
  if (button.id === "export") exportBackup();
  if (button.id === "import") await importBackup();
  if (button.id === "analytics-toggle") await setAnalyticsConsent(!analyticsEnabled());
  if (button.id === "error-monitoring-toggle") {
    await setErrorMonitoringConsent(localStorage.getItem(ERROR_CONSENT_KEY) !== "true");
  }
  if (button.id === "reset-password") {
    const email = $("#login [name=email]").value.trim();
    if (!email) {
      $("#message").textContent = "Enter your email address first.";
      return;
    }
    try {
      await sendPasswordResetEmail(auth, email);
      $("#message").textContent = "If an account exists for this address, a password reset email has been sent.";
    } catch (error) {
      $("#message").textContent = "Could not send a password reset email. Check the email and try again.";
      console.error("Password reset failed", error);
    }
  }
  if (button.id === "verify-email" && activeUser) {
    try {
      await sendEmailVerification(activeUser);
      notify("Verification email sent.", "success");
    } catch (error) {
      notify("Could not send verification email. Try again later.", "error");
      console.error("Verification email failed", error);
    }
  }
});

if (!auth) {
  $("#view").textContent = "Firebase is not configured. Update src/firebase-config.js, then reload.";
} else {
  onAuthStateChanged(auth, async (user) => {
    unsubscribe?.();
    unsubscribe = null;
    activeUser = user;
    db = null;
    repository = null;
    state = createDefaultSettings();
    tx = [];
    documents = [];
    tab = "home";
    reportMonth = today().slice(0, 7);
    $("#add").disabled = true;
    if ($("#dlg").open) $("#dlg").close();
    $("nav").hidden = !user;
    if (!user) {
      showSignIn();
      return;
    }
    $("#view").textContent = "Loading your money…";
    try {
      const [database, repositoryModule] = await Promise.all([
        getDatabase(),
        import("./firestore-repository.js"),
      ]);
      if (activeUser?.uid !== user.uid) return;
      db = database;
      repository = repositoryModule;
      unsubscribe = repository.subscribeToUserData(db, user.uid, loadDocuments, (error) => {
        $("#view").textContent = "Could not load your data. Check your connection and Firebase rules.";
        console.error("Firestore snapshot failed", error);
      });
    } catch (error) {
      $("#view").textContent = "Could not initialize your data store. Reload the app or check your connection.";
      console.error("Firestore initialization failed", error);
    }
  });
}

window.addEventListener("online", () => notify("Back online.", "success"));
window.addEventListener("offline", () => notify("You are offline. Changes may sync when you reconnect.", "error"));
if (!navigator.onLine) notify("You are offline. Cached data may be available.", "error");
if (analyticsEnabled()) void setAnalyticsConsent(true, false);
if (localStorage.getItem(ERROR_CONSENT_KEY) === "true") void setErrorMonitoringConsent(true);

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch((error) =>
      console.error("Service worker registration failed", error));
  });
}
