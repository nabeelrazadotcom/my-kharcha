import "./styles.css";
import {
  onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  sendEmailVerification, sendPasswordResetEmail, signOut,
} from "firebase/auth";
import { app, auth, getDatabase } from "./firebase-client.js";
import { fetchExchangeRate } from "./currency-service.js";
import { prepareGoogleDriveBackup, uploadBackupToGoogleDrive } from "./google-drive-backup.js";
import {
  CATEGORY_NAMES, ENTRY_TYPES, MAX_ACCOUNTS, calculateBalance, createDefaultSettings,
  normalizeSettings, summarizeMonth, validateEntry, validateBackup,
} from "./data-model.js";

const $ = (selector) => document.querySelector(selector);
const COLORS = ["#ffd447", "#d9b554", "#f6e2a2", "#b89138", "#e8c86b", "#c9a64a", "#ffe39a"];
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
let historyQuery = "";
let historyType = "all";
let historyAccount = "all";
let fxRates = {};
let fxRateDates = {};
let analytics = null;
let sentrySdk = null;
let recurringRunActive = false;

const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
function formatMoney(amount, currency) {
  const fractionalDigits = ["BTC", "ETH", "SOL", "XRP", "LTC", "BNB", "ADA", "DOT", "AVAX", "LINK"].includes(currency) ? 8
    : ["USDT", "USDC"].includes(currency) ? 4 : 2;
  const rounded = Math.round(amount * (10 ** fractionalDigits)) / (10 ** fractionalDigits);
  if (currency === "PKR") return `${rounded < 0 ? "−" : ""}Rs ${Math.abs(rounded).toLocaleString("en-PK")}`;
  if (currency === "USDT") return `${rounded < 0 ? "−" : ""}USDT ${Math.abs(rounded).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: fractionalDigits }).format(rounded);
  } catch {
    return `${currency} ${rounded.toLocaleString("en-US", { maximumFractionDigits: fractionalDigits })}`;
  }
}
function convertAmount(amount, from, to = state.displayCurrency) {
  if (from === to) return amount;
  const rate = fxRates[`${from}_${to}`];
  return Number.isFinite(rate) ? amount * rate : null;
}
function showAmount(amount, currency) {
  const equivalent = convertAmount(amount, currency);
  return equivalent === null ? `${formatMoney(amount, currency)} · rate unavailable`
    : currency === state.displayCurrency ? formatMoney(amount, currency)
      : `${formatMoney(amount, currency)} · ${formatMoney(equivalent, state.displayCurrency)}`;
}
async function refreshFxRates() {
  const userId = activeUser?.uid;
  const display = state.displayCurrency || "PKR";
  const currencies = [...new Set([
    ...state.accounts.map((account) => account.currency || "PKR"),
    state.limitCurrency || "PKR", state.budgetsCurrency || "PKR",
  ])].filter((currency) => currency !== display);
  const results = await Promise.all(currencies.map(async (currency) => {
    try {
      return [currency, await fetchExchangeRate(currency, display)];
    } catch (error) {
      console.warn(`No exchange rate available for ${currency}/${display}`, error);
      return [currency, null];
    }
  }));
  if (!userId || activeUser?.uid !== userId || state.displayCurrency !== display) return;
  fxRates = {};
  fxRateDates = {};
  results.forEach(([currency, result]) => {
    if (result) {
      fxRates[`${currency}_${display}`] = result.rate;
      fxRateDates[`${currency}_${display}`] = result;
    }
  });
  render();
}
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
  void refreshFxRates();
  void generateDueRecurringEntries();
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
    displayCurrency: nextState.displayCurrency,
    limitCurrency: nextState.limitCurrency,
    budgetsCurrency: nextState.budgetsCurrency,
    recurring: nextState.recurring,
  }));
  state = normalizeSettings(nextState);
  notify("Settings saved.", "success");
  render();
  void refreshFxRates();
}

async function generateDueRecurringEntries() {
  if (recurringRunActive || !repository || !activeUser || !navigator.onLine) return;
  recurringRunActive = true;
  try {
    for (let count = 0; count < 100; count += 1) {
      if (!await repository.applyNextDueRecurringEntry(db, activeUser.uid, today().slice(0, 7))) break;
    }
  } catch (error) {
    console.error("Could not generate due recurring entries", error);
  } finally {
    recurringRunActive = false;
  }
}

function transactionLine(entry) {
  const sign = entry.type === "move" ? 0 : ENTRY_TYPES[entry.type]?.[1] || 0;
  const label = entry.note || (entry.type === "out" ? entry.cat : ENTRY_TYPES[entry.type]?.[0] || "Entry");
  return `<article class="entry-item"><span class="entry-icon">${ICONS.receipt}</span>
    <div class="item-copy"><b>${escapeHtml(label)}</b><small>${escapeHtml(entry.date)} · ${escapeHtml(accountName(entry.acc))}
    ${entry.to ? ` → ${escapeHtml(accountName(entry.to))} (${escapeHtml(formatMoney(entry.toAmt ?? entry.amt, state.accounts.find((account) => account.id === entry.to)?.currency || "PKR"))})` : ""}${entry.person ? ` · ${escapeHtml(entry.person)}` : ""}</small></div>
    <div class="entry-actions"><b class="item-amount ${sign > 0 ? "in" : sign < 0 ? "out" : ""}">${escapeHtml(showAmount(entry.amt, state.accounts.find((account) => account.id === entry.acc)?.currency || "PKR"))}</b>
    <button class="secondary" type="button" data-edit="${escapeHtml(entry.id)}" aria-label="Edit ${escapeHtml(label)}">Edit</button>
    <button class="delete-entry" type="button" data-delete="${escapeHtml(entry.id)}" aria-label="Delete ${escapeHtml(label)}">Delete</button></div></article>`;
}

function openLoans() {
  const loans = {};
  tx.forEach((entry) => {
    const direction = { lend: 1, payback: 1, getback: -1, borrow: -1 }[entry.type];
    if (direction && entry.person) {
      const person = entry.person.trim();
      const currency = state.accounts.find((account) => account.id === entry.acc)?.currency || "PKR";
      const key = `${person.toLocaleLowerCase()}_${currency}`;
      if (!loans[key]) loans[key] = { name: person, currency, amount: 0 };
      loans[key].amount += direction * entry.amt;
    }
  });
  return Object.values(loans).filter(({ amount }) => Math.abs(amount) > 0.001)
    .map(({ name, amount, currency }) => [name, amount, currency]);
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

function exportMonthlyReport() {
  const entries = tx.filter((entry) => entry.date?.startsWith(reportMonth));
  const fields = ["Date", "Type", "Amount", "Currency", `Amount in ${state.displayCurrency}`, "Account", "To account", "Received amount", "Received currency", "Category", "Person", "Note"];
  const rows = entries.map((entry) => {
    const currency = state.accounts.find((account) => account.id === entry.acc)?.currency || "PKR";
    const targetCurrency = state.accounts.find((account) => account.id === entry.to)?.currency || "";
    return [entry.date, ENTRY_TYPES[entry.type]?.[0] || entry.type, entry.amt, currency,
      convertAmount(entry.amt, currency) ?? "", accountName(entry.acc), accountName(entry.to), entry.toAmt ?? "", targetCurrency,
      entry.cat || "", entry.person || "", entry.note || ""];
  });
  const csv = [fields, ...rows].map((row) => row.map((value) => {
    const text = String(value);
    const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return `"${safe.replaceAll('"', '""')}"`;
  }).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `my-kharcha-report-${reportMonth}.csv`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  notify(`Monthly report for ${reportMonth} downloaded.`, "success");
}

function renderHome() {
  const month = today().slice(0, 7);
  const displayEntries = tx.map((entry) => {
    const currency = state.accounts.find((account) => account.id === entry.acc)?.currency || "PKR";
    return { ...entry, amt: convertAmount(entry.amt, currency) };
  });
  const { spent, categories } = summarizeMonth(displayEntries, month);
  const convertedLimit = convertAmount(state.limit, state.limitCurrency || "PKR");
  const hasLimit = state.limit > 0;
  const limit = convertedLimit ?? 0;
  const progress = limit ? spent / limit : 0;
  const now = new Date();
  const daysLeft = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate() - now.getDate() + 1;
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const spentToDate = displayEntries.filter((entry) => entry.type === "out" && entry.date?.startsWith(month) && entry.date <= today())
    .reduce((sum, entry) => sum + (Number(entry.amt) || 0), 0);
  const missingExpenseRates = tx.some((entry) => entry.type === "out" && entry.date?.startsWith(month)
    && convertAmount(entry.amt, state.accounts.find((account) => account.id === entry.acc)?.currency || "PKR") === null);
  const monthEstimate = now.getDate() >= 5 && spentToDate > 0 ? spentToDate / now.getDate() * daysInMonth : 0;
  const accountTotals = state.accounts.map((account) => convertAmount(balance(account), account.currency || "PKR"));
  const total = accountTotals.every(Number.isFinite) ? accountTotals.reduce((sum, amount) => sum + amount, 0) : null;
  const latestRateDate = Object.values(fxRateDates).map((rate) => rate.date).sort().at(-1);
  const usingCachedRates = Object.values(fxRateDates).some((rate) => rate.stale);
  const remaining = limit - spent;
  const activeAccounts = state.accounts.filter((account) => !account.archived);
  const archivedAccounts = state.accounts.filter((account) => account.archived);
  const accountCards = activeAccounts.map((account, index) =>
    `<button class="account-card" type="button" data-account="${escapeHtml(account.id)}" aria-label="Manage ${escapeHtml(account.name)}, ${escapeHtml(showAmount(balance(account), account.currency || "PKR"))}">
      <span class="account-name"><i class="account-dot" style="--account-color:${COLORS[index % COLORS.length]}"></i>
        <span>${escapeHtml(account.name)}</span></span>
      <b class="account-balance">${escapeHtml(showAmount(balance(account), account.currency || "PKR"))}</b></button>`).join("");
  const overviewCategories = categories.slice(0, 4).map(([category, amount]) => {
    const nativeBudget = Number(state.budgets[category]) || 0;
    const budget = convertAmount(nativeBudget, state.budgetsCurrency || "PKR");
    return `<div class="category-item"><span class="item-copy"><b>${escapeHtml(category)}</b>
      ${nativeBudget ? `<small>${budget === null ? "Budget conversion unavailable" : `${formatMoney(amount, state.displayCurrency)} of ${formatMoney(budget, state.displayCurrency)} budget`}</small>` : ""}</span>
      <b class="item-amount">${formatMoney(amount, state.displayCurrency)}</b></div>`;
  }).join("");
  let html = `<div class="dashboard-grid">
    <section class="dashboard-section hero-section">
      <div class="surface-card hero-card">
        <span class="eyebrow">TOTAL BALANCE · ${escapeHtml(state.displayCurrency)}</span>
        <p class="hero-total">${total === null ? "Rates unavailable" : formatMoney(total, state.displayCurrency)}</p>
        ${latestRateDate ? `<small>Reference rates as of ${escapeHtml(latestRateDate)}${usingCachedRates ? " · using saved rates while offline" : ""}</small>` : ""}
        <button id="refresh-rates" class="text-action" type="button">Refresh exchange rates</button>
        <div class="hero-divider"></div>
        <div class="hero-meta"><div class="hero-stat"><span>Spent this month</span><b>${formatMoney(spent, state.displayCurrency)}</b></div>
          ${hasLimit ? `<div class="hero-stat"><span>${convertedLimit === null ? "Monthly limit" : remaining >= 0 ? "Still available" : "Over monthly limit"}</span><b>${convertedLimit === null ? "Rate unavailable" : formatMoney(Math.abs(remaining), state.displayCurrency)}</b></div>` : `<div class="hero-stat"><span>Monthly limit</span><b>Not set</b></div>`}
        </div>
        ${missingExpenseRates ? `<p class="month-estimate">Some spending is omitted because its currency rate is unavailable.</p>` : ""}
        ${monthEstimate ? `<p class="month-estimate">At this pace, you may spend about ${formatMoney(monthEstimate, state.displayCurrency)} this month.</p>` : ""}
        ${limit ? `<div class="limit-panel"><div class="bar" role="progressbar" aria-label="Monthly spending limit"
          aria-valuemin="0" aria-valuemax="${limit}" aria-valuenow="${spent}">
          <i style="width:${Math.min(progress, 1) * 100}%;background:${progress >= 1 ? "var(--bad)" : "var(--gold)"}"></i></div>
          <p>${progress >= 1 ? `Over your limit by ${formatMoney(spent - limit, state.displayCurrency)}` :
          `${progress >= .8 ? "Getting close. " : ""}${formatMoney(remaining, state.displayCurrency)} left · about ${formatMoney(Math.floor(remaining / daysLeft), state.displayCurrency)} per day`}</p>
        </div>` : ""}
      </div>
    </section>
    <section class="dashboard-section">
      <div class="section-heading"><div><h2>Your accounts</h2><p>Tap an account to update its balance</p></div>
        <button id="new-account" class="icon-button" type="button" aria-label="Add account">${ICONS.plus}</button></div>
      ${activeAccounts.length ? `<div class="account-grid">${accountCards}<button id="new-account-card" class="account-add" type="button">${ICONS.plus}<span>Add account</span></button></div>` :
    `<div class="surface-card overview-card">${emptyState("Start with an account", "Add a cash wallet, bank account, or anything else you use. You choose the name and starting balance.")}<button id="first-account" class="primary" type="button">Create your first account</button></div>`}
      ${archivedAccounts.length ? `<details class="archived-accounts"><summary>Archived accounts (${archivedAccounts.length})</summary>${archivedAccounts.map((account) =>
        `<button class="secondary" type="button" data-account="${escapeHtml(account.id)}">${escapeHtml(account.name)} · Restore or manage</button>`).join("")}</details>` : ""}
    </section>
    <section class="dashboard-section overview-column">
      <div class="section-heading"><div><h2>Quick actions</h2><p>Move money or set a monthly target</p></div></div>
      <div class="quick-actions">
        <button id="transfer" class="primary quick-action" type="button"${activeAccounts.length < 2 ? " disabled" : ""}>${ICONS.arrow}<span>Transfer money</span></button>
        <button id="limit" class="secondary quick-action" type="button">${ICONS.chart}<span>${hasLimit ? "Edit monthly limit" : "Set monthly limit"}</span></button>
      </div>
      <div class="surface-card overview-card">
        <div class="section-heading"><div><h2>Spending this month</h2><p>${new Date().toLocaleDateString(undefined, { month: "long", year: "numeric" })}</p></div></div>
        ${overviewCategories || emptyState("A fresh start", "Your spending categories will show up here as you add expenses.")}
        ${categories.length > 4 ? `<button class="text-action" type="button" data-tab="reports">See full report</button>` : ""}
      </div>
      <div class="surface-card overview-card">
        <div class="section-heading"><div><h2>Recurring items</h2><p>Monthly expenses and income</p></div>
          <button id="new-recurring" class="icon-button" type="button" aria-label="Add recurring item"${activeAccounts.length ? "" : " disabled"}>${ICONS.plus}</button></div>
        ${state.recurring.length ? state.recurring.map((rule) => `<div class="category-item"><span class="item-copy"><b>${escapeHtml(rule.note || (rule.type === "out" ? rule.cat : "Income"))}</b><small>${escapeHtml(rule.active === false ? "Paused" : `Every month on day ${rule.day}`)} · ${escapeHtml(accountName(rule.acc))}</small></span><b>${escapeHtml(formatMoney(rule.amt, state.accounts.find((account) => account.id === rule.acc)?.currency || "PKR"))}</b><button class="secondary" type="button" data-recurring="${escapeHtml(rule.id)}">${rule.active === false ? "Resume" : "Pause"}</button><button class="delete-entry" type="button" data-recurring-delete="${escapeHtml(rule.id)}" aria-label="Delete recurring item">Delete</button></div>`).join("") : emptyState("No recurring items", "Add a monthly expense or income to create entries automatically.")}
        <small>Kharcha creates one entry per scheduled month when you open the app online. You can edit or delete generated entries in Activity.</small>
      </div>
    </section>
    <section class="dashboard-section wide">
      <details class="surface-card disclosure">
        <summary>Data, privacy & account</summary>
        <div class="disclosure-content">
          <button id="display-currency" class="secondary" type="button">Display currency: ${escapeHtml(state.displayCurrency)}</button>
          <div class="grid"><button id="export" class="secondary" type="button">Export backup</button>
            <button id="import" class="secondary" type="button">Restore backup</button></div>
          <button id="drive-backup" class="secondary" type="button">${import.meta.env.VITE_GOOGLE_CLIENT_ID ? "Back up to Google Drive" : "Google Drive backup · setup needed"}</button>
          <small>Drive backup is manual. It requests access only to files created or opened by Kharcha; no Drive access token is saved.</small>
          <button id="analytics-toggle" class="secondary" type="button">${analyticsEnabled() ? "Disable" : "Enable"} analytics</button>
          <button id="error-monitoring-toggle" class="secondary" type="button" ${import.meta.env.VITE_SENTRY_DSN ? "" : "disabled"}>
            ${import.meta.env.VITE_SENTRY_DSN
              ? `${localStorage.getItem(ERROR_CONSENT_KEY) === "true" ? "Disable" : "Enable"} error reporting`
              : "Error reporting is not configured"}
          </button>
          <small>Analytics and error reporting stay off until enabled. Account data is in Firebase; a Drive copy is created only when you request one.</small>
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
  const displayEntries = tx.map((entry) => ({
    ...entry,
    amt: convertAmount(entry.amt, state.accounts.find((account) => account.id === entry.acc)?.currency || "PKR"),
  }));
  const { spent, categories } = summarizeMonth(displayEntries, reportMonth);
  const date = new Date(`${reportMonth}-01T00:00:00`);
  const monthLabel = date.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  const amounts = new Map(categories);
  const reportCategories = CATEGORY_NAMES.map((category) => [category, amounts.get(category) || 0]);
  const budgetValues = Object.values(state.budgets).map((amount) => convertAmount(Number(amount) || 0, state.budgetsCurrency || "PKR"));
  const totalBudget = budgetValues.every(Number.isFinite) ? budgetValues.reduce((sum, amount) => sum + amount, 0) : null;
  const missingExpenseRates = tx.some((entry) => entry.type === "out" && entry.date?.startsWith(reportMonth)
    && convertAmount(entry.amt, state.accounts.find((account) => account.id === entry.acc)?.currency || "PKR") === null);
  const noExpenses = !spent;
  return `<section class="surface-card report-card">
    <div class="report-controls">
      <button id="previous-month" class="icon-button" type="button" aria-label="Previous month">‹</button>
      <b>${escapeHtml(monthLabel)}</b>
      <button id="next-month" class="icon-button" type="button" aria-label="Next month">›</button>
    </div>
    <div class="report-total"><span class="eyebrow">TOTAL SPENT · ${escapeHtml(state.displayCurrency)}</span><strong>${formatMoney(spent, state.displayCurrency)}</strong>
      <small>Converted at the latest available reference rates; each transaction keeps its original currency.</small>
      ${totalBudget !== null && totalBudget ? `<small>Category budgets total ${formatMoney(totalBudget, state.displayCurrency)}</small>` : totalBudget === null ? "<small>Budget conversion is unavailable.</small>" : "<small>Set category budgets to plan your month.</small>"}
      ${missingExpenseRates ? "<small class='warning'>Some spending is omitted because its currency rate is unavailable.</small>" : ""}
    </div>
    <button id="download-monthly-report" class="secondary" type="button">Download monthly report (CSV)</button>
    <button id="refresh-rates" class="text-action" type="button">Refresh exchange rates</button>
    <h2 class="section-title">By category</h2>
    ${noExpenses ? emptyState("No spending yet", "Add expenses to see your monthly category breakdown.") : ""}
    ${reportCategories.map(([category, amount]) => {
      const nativeBudget = Number(state.budgets[category]) || 0;
      const budget = convertAmount(nativeBudget, state.budgetsCurrency || "PKR");
      const ratio = budget ? amount / budget : 0;
      return `<div class="report-row"><div class="item-copy"><b>${escapeHtml(category)}</b>
        <small>${formatMoney(amount, state.displayCurrency)}${nativeBudget && budget !== null ? ` of ${formatMoney(budget, state.displayCurrency)}` : nativeBudget ? " · budget rate unavailable" : " · no budget set"}</small>
        ${budget ? `<div class="bar"><i style="width:${Math.min(ratio, 1) * 100}%;background:${ratio >= 1 ? "var(--bad)" : "var(--gold-chart)"}"></i></div>` : ""}
        </div><button class="secondary report-budget-edit" type="button" data-budget="${escapeHtml(category)}">${nativeBudget ? "Edit" : "Set"}</button></div>`;
    }).join("")}
  </section>`;
}

function render() {
  document.querySelectorAll("[data-tab]").forEach((button) =>
    button.setAttribute("aria-current", String(button.dataset.tab === tab)));
  $("#view").setAttribute("aria-busy", "false");
  $("#add").disabled = state.accounts.every((account) => account.archived);
  if (tab === "home") {
    $("#view").innerHTML = `${pageHeader("Good to see you", "A clear view of your money today.")}${renderHome()}`;
  } else if (tab === "history") {
    const normalizedQuery = historyQuery.trim().toLocaleLowerCase();
    const filtered = tx.filter((entry) => {
      if (historyType !== "all" && entry.type !== historyType) return false;
      if (historyAccount !== "all" && entry.acc !== historyAccount && entry.to !== historyAccount) return false;
      if (!normalizedQuery) return true;
      return [entry.note, entry.cat, entry.person, accountName(entry.acc), accountName(entry.to), entry.date]
        .some((value) => String(value || "").toLocaleLowerCase().includes(normalizedQuery));
    });
    const entries = filtered.slice(0, 200).map(transactionLine).join("");
    $("#view").innerHTML = `${pageHeader("Activity", "Your recent money movements.")}<section class="surface-card list-card">
      <div class="section-heading"><div><h2>All activity</h2><p>${filtered.length} matching entries${filtered.length > 200 ? " · showing latest 200" : ""}</p></div></div>
      <div class="history-filters"><input id="history-search" type="search" placeholder="Search notes, people, accounts" value="${escapeHtml(historyQuery)}" aria-label="Search transactions">
        <select id="history-type" aria-label="Filter by transaction type">${options([["all", "All types"], ...Object.entries(ENTRY_TYPES).map(([key, value]) => [key, value[0]])], historyType)}</select>
        <select id="history-account" aria-label="Filter by account">${options([["all", "All accounts"], ...state.accounts.map((account) => [account.id, account.name])], historyAccount)}</select>
      <button id="apply-history-filters" class="secondary" type="button">Apply filters</button></div>
      ${entries ? `<div class="entry-list">${entries}</div>` : emptyState("No matching activity", "Try another search or filter, or add your first entry.")}</section>`;
  } else if (tab === "loans") {
    const loans = openLoans().map(([person, amount, currency]) =>
      `<article class="loan-item"><span class="loan-avatar" aria-hidden="true">${escapeHtml(person.trim().charAt(0).toUpperCase())}</span>
        <span class="item-copy"><b>${escapeHtml(person)}</b><small>${amount > 0 ? "Owes you" : "You owe"}</small></span>
        <b class="item-amount ${amount > 0 ? "in" : "out"}">${escapeHtml(showAmount(Math.abs(amount), currency))}</b></article>`).join("");
    $("#view").innerHTML = `${pageHeader("Loans", "Keep track of what’s owed, both ways.")}<section class="surface-card list-card">
      <div class="section-heading"><div><h2>Open balances</h2><p>Based on your loan entries</p></div></div>
      ${loans ? `<div class="loan-list">${loans}</div>` : emptyState("All settled", "Add an “I lent” or “I borrowed” entry to track a loan.")}</section>`;
  } else {
    $("#view").innerHTML = `${pageHeader("Your reports", "Monthly spending and category budgets.")}${renderReports()}`;
  }
}

function addEntry(type = "out", existing = null) {
  const accounts = state.accounts.filter((account) => !account.archived
    || account.id === existing?.acc || account.id === existing?.to)
    .map((account) => [account.id, account.name]);
  if (!accounts.length) {
    notify("Add an account before recording an entry.", "error");
    return;
  }
  ask(existing ? "Edit entry" : "Add entry", `<select name="type">${options(Object.entries(ENTRY_TYPES).map(([key, value]) => [key, value[0]]), existing?.type || type)}</select>
    <input name="amount" type="number" inputmode="decimal" min="0.00000001" max="1000000000000" step="0.00000001" placeholder="Amount" value="${existing ? escapeHtml(existing.amt) : ""}" required>
    <label><small>Account</small><select name="account">${options(accounts, existing?.acc || accounts[0][0])}</select></label>
    <label id="to-account"><small>To account</small><select name="to">${options(accounts, existing?.to || accounts[1]?.[0] || accounts[0][0])}</select></label>
    <p id="preview" aria-live="polite"></p>
    <select name="category">${options(CATEGORY_NAMES.map((category) => [category, category]), existing?.cat)}</select>
    <input name="person" maxlength="80" placeholder="Person’s name" value="${escapeHtml(existing?.person || "")}">
    <input name="note" maxlength="200" placeholder="Note (optional)" value="${escapeHtml(existing?.note || "")}">
    <input name="date" type="date" value="${escapeHtml(existing?.date || today())}" required>`, async (values) => {
      const entry = {
        id: existing?.id || crypto.randomUUID(), type: values.type, amt: Number(values.amount),
        acc: values.account, date: values.date, note: values.note.trim(),
      };
      if (values.type === "move") {
        entry.to = values.to;
        const sourceCurrency = state.accounts.find((account) => account.id === entry.acc)?.currency || "PKR";
        const targetCurrency = state.accounts.find((account) => account.id === entry.to)?.currency || "PKR";
        if (sourceCurrency === targetCurrency) entry.toAmt = entry.amt;
        else if (existing && existing.acc === entry.acc && existing.to === entry.to && existing.amt === entry.amt) {
          entry.toAmt = existing.toAmt ?? existing.amt;
        } else {
          const rate = await fetchExchangeRate(sourceCurrency, targetCurrency);
          entry.toAmt = entry.amt * rate.rate;
        }
      }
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
    form.amount.placeholder = `Amount (${state.accounts.find((account) => account.id === form.account.value)?.currency || "PKR"})`;
    form.to.setCustomValidity(form.type.value === "move" && form.to.value === form.account.value
      ? "Choose a different account" : "");
  };
  let previewRun = 0;
  const preview = async () => {
    const run = ++previewRun;
    const amount = Number(form.amount.value) || 0;
    const from = state.accounts.find((account) => account.id === form.account.value);
    const to = state.accounts.find((account) => account.id === form.to.value);
    if (form.type.value === "move" && from && to && from !== to) {
      const sourceCurrency = from.currency || "PKR";
      const targetCurrency = to.currency || "PKR";
      let received = amount;
      if (sourceCurrency !== targetCurrency) {
        if (existing && existing.acc === from.id && existing.to === to.id && existing.amt === amount) received = existing.toAmt ?? amount;
        else {
          try {
            const rate = await fetchExchangeRate(sourceCurrency, targetCurrency);
            received = amount * rate.rate;
          } catch {
            received = null;
          }
        }
      }
      if (run !== previewRun || !form.isConnected) return;
      const insufficient = balance(from) - amount < 0;
      $("#preview").innerHTML = `<small>After this transfer</small><br>${escapeHtml(from.name)}:
        <b class="${insufficient ? "out" : ""}">${escapeHtml(formatMoney(balance(from) - amount, sourceCurrency))}</b><br>
        ${escapeHtml(to.name)}: <b>${received === null ? "Rate unavailable" : escapeHtml(formatMoney(balance(to) + received, targetCurrency))}</b>
        ${sourceCurrency !== targetCurrency ? `<br><small>Uses the latest available reference rate.</small>` : ""}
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

function createBackup() {
  return {
    format: "my-kharcha-backup",
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: state,
    entries: tx,
  };
}

function exportBackup() {
  const backup = createBackup();
  const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `my-kharcha-${today()}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  notify("Backup downloaded.", "success");
}

async function backUpToGoogleDrive() {
  try {
    const file = await uploadBackupToGoogleDrive(import.meta.env.VITE_GOOGLE_CLIENT_ID, createBackup());
    notify(`Backup saved to Google Drive as ${file.name}.`, "success");
  } catch (error) {
    notify(error.message || "Could not back up to Google Drive.", "error");
    console.error("Google Drive backup failed", error);
  }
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
      const currentEntryCount = documents.filter((item) => item.id !== "settings").length;
      if (!window.confirm(`Restore ${backup.entries.length} entries and replace ${currentEntryCount} current entries and all account and budget settings? A copy of your current data will download first.`)) return;
      exportBackup();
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
  if (button.id === "new-recurring") {
    const accounts = state.accounts.filter((account) => !account.archived);
    if (accounts.length) ask("Monthly recurring item", `<label><small>Type</small><select name="type">${options([["out", "Expense"], ["in", "Income"]], "out")}</select></label>
      <input name="amount" type="number" inputmode="decimal" min="0.00000001" max="1000000000000" step="0.00000001" placeholder="Amount" required>
      <label><small>Account (${escapeHtml(accounts[0].currency || "PKR")})</small><select name="account">${options(accounts.map((account) => [account.id, account.name]), accounts[0].id)}</select></label>
      <label><small>Day of month (1–28)</small><input name="day" type="number" min="1" max="28" value="1" required></label>
      <label><small>Category, for expense</small><select name="category">${options(CATEGORY_NAMES.map((category) => [category, category]), CATEGORY_NAMES[0])}</select></label>
      <input name="note" maxlength="200" placeholder="Name (e.g. rent, salary)" required>`, async (values) => {
      const rule = { id: crypto.randomUUID(), type: values.type, amt: Number(values.amount), acc: values.account,
        day: Number(values.day), nextMonth: today().slice(0, 7), note: values.note.trim(), active: true,
        ...(values.type === "out" ? { cat: values.category } : {}) };
      const [year, month, day] = today().split("-").map(Number);
      if (day > rule.day) {
        const date = new Date(year, month, 1);
        rule.nextMonth = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
      }
      if (!Number.isFinite(rule.amt) || rule.amt <= 0) throw new Error("Enter an amount greater than zero.");
      await saveSettings({ ...state, recurring: [...state.recurring, rule] });
    });
  }
  if (button.id === "apply-history-filters") {
    historyQuery = $("#history-search").value;
    historyType = $("#history-type").value;
    historyAccount = $("#history-account").value;
    render();
  }
  if (button.id === "logout") {
    try {
      await signOut(auth);
    } catch (error) {
      notify("Could not sign out. Check your connection and try again.", "error");
      console.error("Sign out failed", error);
    }
  }
  if (button.id === "transfer") addEntry("move");
  if (button.id === "display-currency") ask("Display currency",
    `<label><small>Choose a currency code (for example PKR, USD, EUR, or USDT)</small><input name="currency" maxlength="5" pattern="[A-Za-z0-9]{3,5}" value="${escapeHtml(state.displayCurrency)}" required></label>
     <small>Conversions use the latest available reference rate. Original account and transaction amounts remain unchanged.</small>`,
    async (values) => {
      const currency = values.currency.trim().toUpperCase();
      if (!/^[A-Z0-9]{3,5}$/.test(currency)) throw new Error("Enter a three to five character currency code.");
      await saveSettings({ ...state, displayCurrency: currency });
    });
  if (button.id === "limit") ask("Monthly spending limit",
    `<small>Amount in ${escapeHtml(state.displayCurrency)}. 0 turns it off.</small><input name="limit" type="number" min="0" max="1000000000000" step="0.01" value="${convertAmount(state.limit, state.limitCurrency || "PKR") ?? 0}" placeholder="0 to turn off" required>`,
    async (values) => {
      const limit = Number(values.limit);
      if (!Number.isFinite(limit) || limit < 0) throw new Error("Enter a non-negative limit.");
      await saveSettings({ ...state, limit, limitCurrency: state.displayCurrency });
    });
  if (["new-account", "new-account-card", "first-account"].includes(button.id)) ask("New account",
    `<input name="name" maxlength="60" placeholder="Account name" required>
     <label><small>Currency code</small><input name="currency" maxlength="5" pattern="[A-Za-z0-9]{3,5}" value="PKR" required></label>
     <label><small>Starting balance</small><input name="balance" type="number" min="-1000000000000" max="1000000000000" step="0.01" value="0" required></label>`,
    async (values) => {
      const name = values.name.trim();
      if (!name || state.accounts.length >= MAX_ACCOUNTS) {
        throw new Error(`Account name is required (maximum ${MAX_ACCOUNTS} accounts).`);
      }
      const currency = values.currency.trim().toUpperCase();
      if (!/^[A-Z0-9]{3,5}$/.test(currency)) throw new Error("Enter a three to five character currency code.");
      await saveSettings({ ...state, accounts: [...state.accounts, { id: crypto.randomUUID(), name, currency, start: Number(values.balance) || 0 }] });
    });
  if (button.dataset.account) {
    const account = state.accounts.find((item) => item.id === button.dataset.account);
    if (account) {
      const accountHasEntries = tx.some((entry) => entry.acc === account.id || entry.to === account.id);
      const currencyLocked = accountHasEntries || account.start !== 0;
      ask(`Manage ${account.name}`, `<label><small>Account name</small><input name="name" maxlength="60" value="${escapeHtml(account.name)}" required></label>
      <label><small>Currency code${currencyLocked ? " (locked after money is recorded)" : ""}</small><input name="currency" maxlength="5" pattern="[A-Za-z0-9]{3,5}" value="${escapeHtml(account.currency || "PKR")}" ${currencyLocked ? "disabled" : "required"}></label>
      <label><small>Money in it right now (${escapeHtml(account.currency || "PKR")})</small>
      <input name="balance" type="number" min="-1000000000000" max="1000000000000" step="0.01" value="${balance(account)}" required></label>
      <label><small>Account status</small><select name="archived"><option value="false"${account.archived ? "" : " selected"}>Active</option><option value="true"${account.archived ? " selected" : ""}>Archived (hidden from new entries)</option></select></label>`,
    async (values) => {
      const amount = Number(values.balance);
      if (!values.name.trim()) throw new Error("Account name is required.");
      if (!Number.isFinite(amount)) throw new Error("Enter a valid balance.");
      const currency = currencyLocked ? account.currency || "PKR" : values.currency.trim().toUpperCase();
      if (!/^[A-Z0-9]{3,5}$/.test(currency)) throw new Error("Enter a three to five character currency code.");
      const moved = calculateBalance(account, tx) - account.start;
      await saveSettings({
        ...state,
        accounts: state.accounts.map((item) => item.id === account.id
          ? { ...item, currency, name: values.name.trim(), archived: values.archived === "true", start: amount - moved }
          : item),
      });
    });
    }
  }
  if (button.dataset.edit) {
    const entry = tx.find((item) => item.id === button.dataset.edit);
    if (entry) addEntry(entry.type, entry);
  }
  if (button.dataset.recurring) {
    const recurring = state.recurring.map((rule) => rule.id === button.dataset.recurring
      ? { ...rule, active: rule.active === false } : rule);
    await saveSettings({ ...state, recurring });
  }
  if (button.dataset.recurringDelete) {
    await saveSettings({ ...state, recurring: state.recurring.filter((rule) => rule.id !== button.dataset.recurringDelete) });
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
      `<small>Budget in ${escapeHtml(state.displayCurrency)}. Enter 0 to remove it.</small><input name="amount" type="number" min="0" max="1000000000000" step="0.01" value="${convertAmount(oldAmount, state.budgetsCurrency || "PKR") ?? ""}" placeholder="0 to remove budget" required>`,
      async (values) => {
        const amount = Number(values.amount);
        if (!Number.isFinite(amount) || amount < 0) throw new Error("Enter a non-negative amount.");
        const budgets = { ...state.budgets };
        if (amount === 0) delete budgets[category];
        else budgets[category] = amount;
        await repository.saveCategoryBudget(db, activeUser.uid, category, amount, state.displayCurrency);
        state.budgets = budgets;
      state.budgetsCurrency = state.displayCurrency;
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
  if (button.id === "drive-backup") await backUpToGoogleDrive();
  if (button.id === "download-monthly-report") exportMonthlyReport();
  if (button.id === "refresh-rates") {
    await refreshFxRates();
    notify(Object.values(fxRateDates).some((rate) => rate.stale)
      ? "Showing saved exchange rates; reconnect to refresh them."
      : "Exchange rates refreshed.", "success");
  }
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
    fxRates = {};
    fxRateDates = {};
    tab = "home";
    reportMonth = today().slice(0, 7);
    $("#add").disabled = true;
    if ($("#dlg").open) $("#dlg").close();
    $(".bottom-dock").hidden = !user;
    if (!user) {
      showSignIn();
      return;
    }
    if (import.meta.env.VITE_GOOGLE_CLIENT_ID) {
      void prepareGoogleDriveBackup().catch((error) => console.error("Google Drive setup did not load", error));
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

window.addEventListener("online", () => {
  notify("Back online.", "success");
  void refreshFxRates();
});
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
