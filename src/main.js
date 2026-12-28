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
const COLORS = ["#d51f3b", "#ed5a44", "#e7b800", "#a52b49", "#da6c27", "#85506c", "#b78b00"];
const ANALYTICS_CONSENT_KEY = "kharcha-analytics-consent";
const ERROR_CONSENT_KEY = "kharcha-error-monitoring-consent";
const ICONS = {
  wallet: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6.5A2.5 2.5 0 0 1 6.5 4H20v16H6.5A2.5 2.5 0 0 1 4 17.5z"/><path d="M4 7h13a3 3 0 0 1 3 3v1h-5a2 2 0 0 0 0 4h5"/><path d="M15 13h.01"/></svg>',
  plus: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  arrow: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 7h13v13"/><path d="M20 7 9 18l-5-5"/></svg>',
  receipt: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 3h14v18l-3-2-4 2-4-2-3 2z"/><path d="M9 8h6M9 12h6M9 16h3"/></svg>',
  chart: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19V5M4 19h17"/><path d="m7 15 4-4 3 2 6-7"/></svg>',
  empty: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3" width="16" height="18" rx="3"/><path d="M8 8h8M8 12h8M8 16h4"/></svg>',
};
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
  $("#view").setAttribute("aria-busy", "false");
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
  return `<article class="entry-item"><span class="entry-icon">${ICONS.receipt}</span>
    <div class="item-copy"><b>${escapeHtml(label)}</b><small>${escapeHtml(entry.date)} · ${escapeHtml(accountName(entry.acc))}
    ${entry.to ? ` → ${escapeHtml(accountName(entry.to))}` : ""}${entry.person ? ` · ${escapeHtml(entry.person)}` : ""}</small></div>
    <div class="entry-actions"><b class="item-amount ${sign > 0 ? "in" : sign < 0 ? "out" : ""}">${formatRs(entry.amt)}</b>
    <button class="delete-entry" type="button" data-delete="${escapeHtml(entry.id)}" aria-label="Delete ${escapeHtml(label)}">Delete</button></div></article>`;
}

function openLoans() {
  const loans = {};
  tx.forEach((entry) => {
    const direction = { lend: 1, payback: 1, getback: -1, borrow: -1 }[entry.type];
    if (direction && entry.person) loans[entry.person] = (loans[entry.person] || 0) + direction * entry.amt;
  });
  return Object.entries(loans).filter(([, amount]) => Math.abs(amount) > 0.001);
}

function pageHeader(title, subtitle) {
  return `<header class="app-topbar">
    <div class="brand"><span class="brand-mark">${ICONS.wallet}</span>
      <span><span class="brand-name">Kharcha</span><span class="brand-caption">Your money, in balance</span></span></div>
    <span class="privacy-chip"><span aria-hidden="true"></span> Private to you</span>
  </header><h1 class="page-heading">${escapeHtml(title)}</h1><p class="page-subtitle">${escapeHtml(subtitle)}</p>`;
}

function emptyState(title, message, icon = ICONS.empty) {
  return `<div class="empty-state">${icon}<b>${escapeHtml(title)}</b><p>${escapeHtml(message)}</p></div>`;
}

function renderHome() {
  const month = today().slice(0, 7);
  const { spent, categories } = summarizeMonth(tx, month);
  const limit = state.limit;
  const progress = limit ? spent / limit : 0;
  const now = new Date();
  const daysLeft = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate() - now.getDate() + 1;
  const total = state.accounts.reduce((sum, account) => sum + balance(account), 0);
  const remaining = limit - spent;
  const accountCards = state.accounts.map((account, index) =>
    `<button class="account-card" type="button" data-account="${escapeHtml(account.id)}" aria-label="Set balance for ${escapeHtml(account.name)}, ${escapeHtml(formatRs(balance(account)))}">
      <span class="account-name"><i class="account-dot" style="--account-color:${COLORS[index % COLORS.length]}"></i>
        <span>${escapeHtml(account.name)}</span></span>
      <b class="account-balance">${formatRs(balance(account))}</b></button>`).join("");
  const overviewCategories = categories.slice(0, 4).map(([category, amount]) => {
    const budget = Number(state.budgets[category]) || 0;
    return `<div class="category-item"><span class="item-copy"><b>${escapeHtml(category)}</b>
      ${budget ? `<small>${formatRs(amount)} of ${formatRs(budget)} budget</small>` : ""}</span>
      <b class="item-amount">${formatRs(amount)}</b></div>`;
  }).join("");
  let html = `<div class="dashboard-grid">
    <section class="dashboard-section hero-section">
      <div class="surface-card hero-card">
        <span class="eyebrow">TOTAL BALANCE</span>
        <p class="hero-total">${formatRs(total)}</p>
        <div class="hero-divider"></div>
        <div class="hero-meta"><div class="hero-stat"><span>Spent this month</span><b>${formatRs(spent)}</b></div>
          ${limit ? `<div class="hero-stat"><span>${remaining >= 0 ? "Still available" : "Over monthly limit"}</span><b>${formatRs(Math.abs(remaining))}</b></div>` : `<div class="hero-stat"><span>Monthly limit</span><b>Not set</b></div>`}
        </div>
        ${limit ? `<div class="limit-panel"><div class="bar" role="progressbar" aria-label="Monthly spending limit"
          aria-valuemin="0" aria-valuemax="${limit}" aria-valuenow="${spent}">
          <i style="width:${Math.min(progress, 1) * 100}%;background:${progress >= 1 ? "var(--bad)" : "var(--gold)"}"></i></div>
          <p>${progress >= 1 ? `Over your limit by ${formatRs(spent - limit)}` :
          `${progress >= .8 ? "Getting close. " : ""}${formatRs(remaining)} left · about ${formatRs(Math.floor(remaining / daysLeft))} per day`}</p>
        </div>` : ""}
      </div>
    </section>
    <section class="dashboard-section">
      <div class="section-heading"><div><h2>Your accounts</h2><p>Tap an account to update its balance</p></div>
        <button id="new-account" class="icon-button" type="button" aria-label="Add account">${ICONS.plus}</button></div>
      <div class="account-grid">${accountCards}<button id="new-account-card" class="account-add" type="button">${ICONS.plus}<span>Add account</span></button></div>
    </section>
    <section class="dashboard-section overview-column">
      <div class="section-heading"><div><h2>Quick actions</h2><p>Move money or set a monthly target</p></div></div>
      <div class="quick-actions">
        <button id="transfer" class="primary quick-action" type="button">${ICONS.arrow}<span>Transfer money</span></button>
        <button id="limit" class="secondary quick-action" type="button">${ICONS.chart}<span>${limit ? "Edit monthly limit" : "Set monthly limit"}</span></button>
      </div>
      <div class="surface-card overview-card">
        <div class="section-heading"><div><h2>Spending this month</h2><p>${new Date().toLocaleDateString(undefined, { month: "long", year: "numeric" })}</p></div></div>
        ${overviewCategories || emptyState("A fresh start", "Your spending categories will show up here as you add expenses.")}
        ${categories.length > 4 ? `<button class="text-action" type="button" data-tab="reports">See full report</button>` : ""}
      </div>
    </section>
    <section class="dashboard-section wide">
      <details class="surface-card disclosure">
        <summary>Data, privacy & account</summary>
        <div class="disclosure-content">
          <div class="grid"><button id="export" class="secondary" type="button">Export backup</button>
            <button id="import" class="secondary" type="button">Restore backup</button></div>
          <button id="analytics-toggle" class="secondary" type="button">${analyticsEnabled() ? "Disable" : "Enable"} analytics</button>
          <button id="error-monitoring-toggle" class="secondary" type="button" ${import.meta.env.VITE_SENTRY_DSN ? "" : "disabled"}>
            ${import.meta.env.VITE_SENTRY_DSN
              ? `${localStorage.getItem(ERROR_CONSENT_KEY) === "true" ? "Disable" : "Enable"} error reporting`
              : "Error reporting is not configured"}
          </button>
          <small>Analytics and error reporting are separate optional services. Data stays off-device only in your Firebase account.</small>
          ${activeUser && !activeUser.emailVerified ? `<p class="warning" role="status">Verify your email to help secure account recovery.
            <button id="verify-email" class="secondary" type="button">Resend verification</button></p>` : ""}
          <button id="logout" class="secondary" type="button">Sign out</button>
        </div>
      </details>
    </section>
  </div>`;
  return html;
}

function renderReports() {
  const { spent, categories } = summarizeMonth(tx, reportMonth);
  const date = new Date(`${reportMonth}-01T00:00:00`);
  const monthLabel = date.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  const amounts = new Map(categories);
  const reportCategories = CATEGORY_NAMES.map((category) => [category, amounts.get(category) || 0]);
  const totalBudget = Object.values(state.budgets).reduce((sum, amount) => sum + (Number(amount) || 0), 0);
  const noExpenses = !spent;
  return `<section class="surface-card report-card">
    <div class="report-controls">
      <button id="previous-month" class="icon-button" type="button" aria-label="Previous month">‹</button>
      <b>${escapeHtml(monthLabel)}</b>
      <button id="next-month" class="icon-button" type="button" aria-label="Next month">›</button>
    </div>
    <div class="report-total"><span class="eyebrow">TOTAL SPENT</span><strong>${formatRs(spent)}</strong>
      ${totalBudget ? `<small>Category budgets total ${formatRs(totalBudget)}</small>` : "<small>Set category budgets to plan your month.</small>"}
    </div>
    <h2 class="section-title">By category</h2>
    ${noExpenses ? emptyState("No spending yet", "Add expenses to see your monthly category breakdown.") : ""}
    ${reportCategories.map(([category, amount]) => {
      const budget = Number(state.budgets[category]) || 0;
      const ratio = budget ? amount / budget : 0;
      return `<div class="report-row"><div class="item-copy"><b>${escapeHtml(category)}</b>
        <small>${formatRs(amount)}${budget ? ` of ${formatRs(budget)}` : " · no budget set"}</small>
        ${budget ? `<div class="bar"><i style="width:${Math.min(ratio, 1) * 100}%;background:${ratio >= 1 ? "var(--bad)" : "var(--gold-chart)"}"></i></div>` : ""}
        </div><button class="secondary report-budget-edit" type="button" data-budget="${escapeHtml(category)}">${budget ? "Edit" : "Set"}</button></div>`;
    }).join("")}
  </section>`;
}

function render() {
  document.querySelectorAll("[data-tab]").forEach((button) =>
    button.setAttribute("aria-current", String(button.dataset.tab === tab)));
  $("#view").setAttribute("aria-busy", "false");
  if (tab === "home") {
    $("#view").innerHTML = `${pageHeader("Good to see you", "A clear view of your money today.")}${renderHome()}`;
  } else if (tab === "history") {
    const entries = tx.slice(0, 200).map(transactionLine).join("");
    $("#view").innerHTML = `${pageHeader("Activity", "Your recent money movements.")}<section class="surface-card list-card">
      <div class="section-heading"><div><h2>Recent activity</h2><p>Latest 200 entries</p></div></div>
      ${entries ? `<div class="entry-list">${entries}</div>` : emptyState("Nothing here yet", "Your transactions will appear here after you add your first entry.")}</section>`;
  } else if (tab === "loans") {
    const loans = openLoans().map(([person, amount]) =>
      `<article class="loan-item"><span class="loan-avatar" aria-hidden="true">${escapeHtml(person.trim().charAt(0).toUpperCase())}</span>
        <span class="item-copy"><b>${escapeHtml(person)}</b><small>${amount > 0 ? "Owes you" : "You owe"}</small></span>
        <b class="item-amount ${amount > 0 ? "in" : "out"}">${formatRs(Math.abs(amount))}</b></article>`).join("");
    $("#view").innerHTML = `${pageHeader("Loans", "Keep track of what’s owed, both ways.")}<section class="surface-card list-card">
      <div class="section-heading"><div><h2>Open balances</h2><p>Based on your loan entries</p></div></div>
      ${loans ? `<div class="loan-list">${loans}</div>` : emptyState("All settled", "Add an “I lent” or “I borrowed” entry to track a loan.")}</section>`;
  } else {
    $("#view").innerHTML = `${pageHeader("Your reports", "Monthly spending and category budgets.")}${renderReports()}`;
  }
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
  $("#view").setAttribute("aria-busy", "false");
  $("#view").innerHTML = `<section id="login-shell">
    <div class="surface-card auth-card">
      <span class="brand-mark">${ICONS.wallet}</span>
      <h1>My Kharcha</h1>
      <p>A little more clarity, every day.</p>
      <form id="login">
        <label>Email address<input name="email" type="email" autocomplete="email" placeholder="you@example.com" required></label>
        <label>Password<input name="password" type="password" autocomplete="current-password" placeholder="At least 6 characters" minlength="6" required></label>
        <button class="primary" type="submit" name="mode" value="login">Sign in</button>
        <button class="secondary" type="submit" name="mode" value="new">Create an account</button>
        <button class="text-action" type="button" id="reset-password">Forgot password?</button>
        <p id="message" role="alert"></p>
      </form>
    </div>
  </section>`;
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
  if (button.id === "new-account" || button.id === "new-account-card") ask("New account",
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
    $("#view").setAttribute("aria-busy", "true");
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
