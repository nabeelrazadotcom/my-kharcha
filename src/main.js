import "./styles.css";
import { initializeApp } from "https://www.gstatic.com/firebasejs/12.0.0/firebase-app.js";
import {
  getAuth, onAuthStateChanged, signInWithEmailAndPassword,
  createUserWithEmailAndPassword, signOut,
} from "https://www.gstatic.com/firebasejs/12.0.0/firebase-auth.js";
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  collection, doc, setDoc, deleteDoc, onSnapshot,
} from "https://www.gstatic.com/firebasejs/12.0.0/firebase-firestore.js";
import config from "./firebase-config.js";

const $ = (selector) => document.querySelector(selector);
const DEFAULT_ACCOUNTS = ["Pocket cash", "Bank account", "JazzCash", "Easypaisa", "SadaPay", "Mashreq", "HBL Mobile"];
const COLORS = ["#2f8f5b", "#2f6fb0", "#c2412d", "#3aa35a", "#d9772b", "#7a52a8", "#0f8a8a"];
const TYPES = {
  out: ["Spent", -1], in: ["Money received", 1], move: ["Transfer", -1],
  lend: ["I lent", -1], getback: ["Got my loan back", 1],
  borrow: ["I borrowed", 1], payback: ["I paid back a loan", -1],
};
const CATEGORIES = ["Food", "Transport", "Mobile & internet", "Bills", "Shopping", "Study", "Family", "Other"];

let tx = [];
let state = { accounts: DEFAULT_ACCOUNTS.map((name, index) => ({ id: `a${index}`, name, start: 0 })), limit: 0 };
let tab = "home";
let base = null;
let db = null;
let auth = null;
let unsubscribe = null;

const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
const formatRs = (amount) => `${amount < 0 ? "−" : ""}Rs ${Math.abs(Math.round(amount * 100) / 100).toLocaleString("en-PK")}`;
const today = () => new Date().toLocaleDateString("en-CA");
const accountName = (id) => state.accounts.find((account) => account.id === id)?.name || "";
const moved = (id) => tx.reduce((sum, entry) =>
  sum + (entry.acc === id ? TYPES[entry.type]?.[1] * entry.amt : 0) + (entry.to === id ? entry.amt : 0), 0);
const balance = (account) => account.start + moved(account.id);

function openDialog(html) {
  const dialog = $("#dlg");
  dialog.innerHTML = html;
  if (!dialog.open) dialog.showModal();
}

function ask(title, fields, onSave) {
  openDialog(`<form><h3 id="dialog-title">${escapeHtml(title)}</h3>${fields}<button class="primary" type="submit">Save</button><button type="button" data-close-dialog>Cancel</button></form>`);
  const form = $("#dlg form");
  form.onsubmit = (event) => {
    event.preventDefault();
    onSave(Object.fromEntries(new FormData(event.target)));
    $("#dlg").close();
  };
}

const options = (items, selected) => items.map(([value, label]) =>
  `<option value="${escapeHtml(value)}"${value === selected ? " selected" : ""}>${escapeHtml(label)}</option>`).join("");

async function saveDocument(id, data) {
  try {
    const reference = doc(db, base, id);
    await (data ? setDoc(reference, data) : deleteDoc(reference));
  } catch (error) {
    openDialog("<p>Could not save. Check your connection and Firebase configuration.</p><br><button type=\"button\" data-close-dialog>Close</button>");
    console.error("Document save failed", error);
  }
}

function saveSettings() {
  void saveDocument("settings", { ...state, id: "settings" });
}

function loadDocuments(documents) {
  tx = [];
  documents.forEach((document) => {
    if (document.id === "settings") state = document;
    else tx.push(document);
  });
  tx.sort((a, b) => (b.date + b.id).localeCompare(a.date + a.id));
  $("#add").disabled = false;
  render();
}

function transactionLine(entry) {
  const sign = entry.type === "move" ? 0 : TYPES[entry.type][1];
  return `<div class="row">
    <div><b>${escapeHtml(entry.note || (entry.type === "out" ? entry.cat : TYPES[entry.type][0]))}</b>
    <br><small>${entry.date}, ${escapeHtml(accountName(entry.acc))}${entry.to ? ` to ${escapeHtml(accountName(entry.to))}` : ""}${entry.person ? `, ${escapeHtml(entry.person)}` : ""}</small></div>
    <div><b class="${sign > 0 ? "in" : sign < 0 ? "out" : ""}">${formatRs(entry.amt)}</b>
    <button type="button" data-delete="${escapeHtml(entry.id)}">Delete</button></div>
  </div>`;
}

function openLoans() {
  const loans = {};
  tx.forEach((entry) => {
    const direction = { lend: 1, payback: 1, getback: -1, borrow: -1 }[entry.type];
    if (direction && entry.person) loans[entry.person] = (loans[entry.person] || 0) + direction * entry.amt;
  });
  return Object.entries(loans).filter(([, amount]) => Math.abs(amount) > 0.001);
}

function render() {
  document.querySelectorAll("[data-tab]").forEach((button) =>
    button.setAttribute("aria-current", String(button.dataset.tab === tab)));
  const month = today().slice(0, 7);
  const monthExpenses = tx.filter((entry) => entry.type === "out" && entry.date.startsWith(month));
  const spent = monthExpenses.reduce((sum, entry) => sum + entry.amt, 0);
  let html = "";

  if (tab === "home") {
    const limit = state.limit;
    const progress = limit ? spent / limit : 0;
    const now = new Date();
    const daysLeft = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate() - now.getDate() + 1;
    html = `<small>Total money you have</small><h1>${formatRs(state.accounts.reduce((sum, account) => sum + balance(account), 0))}</h1>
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
        `<button class="acc" type="button" style="--c:${COLORS[index % COLORS.length]}" data-account="${account.id}">
          ${escapeHtml(account.name)}<b>${formatRs(balance(account))}</b></button>`).join("")}
        <button id="new-account" type="button">Add account</button></div><br><button id="logout" type="button">Sign out</button>`;
    const categories = {};
    monthExpenses.forEach((entry) => categories[entry.cat] = (categories[entry.cat] || 0) + entry.amt);
    if (spent) {
      html += "<h2>Where it went</h2>" + Object.entries(categories).sort((a, b) => b[1] - a[1])
        .map(([category, amount]) => `<div class="row"><span>${escapeHtml(category)}</span><b>${formatRs(amount)}</b></div>`).join("");
    }
  } else if (tab === "history") {
    html = "<h2>History</h2>" + (tx.slice(0, 200).map(transactionLine).join("") ||
      "<p class='mute'>No entries yet. Tap Add entry after your next payment.</p>");
  } else {
    html = "<h2>Loans</h2>" + (openLoans().map(([person, amount]) =>
      `<div class="row"><span>${escapeHtml(person)}<br><small>${amount > 0 ? "owes you" : "you owe"}</small></span>
      <b class="${amount > 0 ? "in" : "out"}">${formatRs(Math.abs(amount))}</b></div>`).join("") ||
      "<p class='mute'>No open loans. Add an entry and choose “I lent” or “I borrowed”.</p>");
  }
  $("#view").innerHTML = html;
}

function addEntry(type = "out") {
  const accounts = state.accounts.map((account) => [account.id, account.name]);
  ask("Add entry", `<select name="type">${options(Object.entries(TYPES).map(([key, value]) => [key, value[0]]), type)}</select>
    <input name="amount" type="number" inputmode="decimal" min="0.01" step="0.01" placeholder="Amount (Rs)" required>
    <label><small>Account</small><select name="account">${options(accounts)}</select></label>
    <label id="to-account"><small>To account</small><select name="to">${options(accounts, "a1")}</select></label>
    <p id="preview" aria-live="polite"></p>
    <select name="category">${options(CATEGORIES.map((category) => [category, category]))}</select>
    <input name="person" placeholder="Person’s name">
    <input name="note" placeholder="Note (optional)">
    <input name="date" type="date" value="${today()}" required>`, (values) => {
      const amount = Number(values.amount);
      if (!Number.isFinite(amount) || amount <= 0) return;
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const entry = { id, type: values.type, amt: amount, acc: values.account, date: values.date, note: values.note.trim() };
      if (values.type === "move") entry.to = values.to;
      if (values.type === "out") entry.cat = values.category;
      if (values.person && !["out", "in", "move"].includes(values.type)) entry.person = values.person.trim();
      void saveDocument(id, entry);
    });

  const form = $("#dlg form");
  const sync = () => {
    const loan = !["out", "in", "move"].includes(form.type.value);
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
    if (form.type.value === "move" && from !== to) {
      const insufficient = balance(from) - amount < 0;
      $("#preview").innerHTML = `<small>After this transfer</small><br>${escapeHtml(from.name)}:
        <b class="${insufficient ? "out" : ""}">${formatRs(balance(from) - amount)}</b><br>
        ${escapeHtml(to.name)}: <b>${formatRs(balance(to) + amount)}</b>
        ${insufficient ? `<br><span class="out">${escapeHtml(from.name)} does not have enough.</span>` : ""}`;
    } else $("#preview").innerHTML = "";
  };
  form.oninput = form.onchange = () => { sync(); preview(); };
  sync();
  preview();
}

function showSignIn() {
  $("#view").innerHTML = `<h1>My Kharcha</h1><br>
    <form id="login">
      <input name="email" type="email" autocomplete="email" placeholder="Email" required>
      <input name="password" type="password" autocomplete="current-password" placeholder="Password (6 or more characters)" minlength="6" required>
      <button class="primary" type="submit">Sign in</button>
      <button type="submit" name="mode" value="new">Create account</button>
      <p id="message" class="out" role="alert"></p>
    </form>`;
  $("#login").onsubmit = async (event) => {
    event.preventDefault();
    const submitter = event.submitter;
    const form = new FormData(event.target);
    try {
      await (submitter?.value === "new" ? createUserWithEmailAndPassword : signInWithEmailAndPassword)(
        auth, form.get("email"), form.get("password"));
    } catch (error) {
      $("#message").textContent = `Could not sign in (${error.code}). Check your email, password and connection.`;
      console.error("Authentication failed", error);
    }
  };
}

document.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (event.target.closest("[data-close-dialog]")) $("#dlg").close();
  if (!button) return;
  if (button.dataset.tab) {
    tab = button.dataset.tab;
    if (!$("#add").disabled) render();
  }
  if (button.id === "add") addEntry();
  if (button.id === "logout") void signOut(auth);
  if (button.id === "transfer") addEntry("move");
  if (button.id === "limit") ask("Monthly spending limit",
    `<input name="limit" type="number" min="0" step="1" value="${state.limit || ""}" placeholder="Rs, 0 to turn off" required>`,
    (values) => { state.limit = Math.max(0, Number(values.limit) || 0); saveSettings(); });
  if (button.id === "new-account") ask("New account", `<input name="name" placeholder="Account name" required>`,
    (values) => {
      if (!values.name.trim()) return;
      state.accounts.push({ id: `a${Date.now()}`, name: values.name.trim(), start: 0 });
      saveSettings();
    });
  if (button.dataset.account) {
    const account = state.accounts.find((item) => item.id === button.dataset.account);
    ask(account.name, `<label><small>Money in it right now (Rs)</small>
      <input name="balance" type="number" step="0.01" value="${balance(account)}" required></label>`,
      (values) => { account.start = Number(values.balance) - moved(account.id); saveSettings(); });
  }
  if (button.dataset.delete) {
    if (button.dataset.confirmed) void saveDocument(button.dataset.delete);
    else {
      button.dataset.confirmed = "true";
      button.textContent = "Tap again";
      button.className = "out";
    }
  }
});

if (config.apiKey.startsWith("PASTE")) {
  $("#view").textContent = "Add your Firebase keys to src/firebase-config.js, then reload.";
} else {
  const app = initializeApp(config);
  auth = getAuth(app);
  db = initializeFirestore(app, {
    localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
  });
  onAuthStateChanged(auth, (user) => {
    unsubscribe?.();
    unsubscribe = null;
    state = { accounts: DEFAULT_ACCOUNTS.map((name, index) => ({ id: `a${index}`, name, start: 0 })), limit: 0 };
    tx = [];
    tab = "home";
    $("#add").disabled = true;
    if ($("#dlg").open) $("#dlg").close();
    $("nav").hidden = !user;
    if (!user) return showSignIn();
    base = `users/${user.uid}/items`;
    $("#view").textContent = "Loading your money…";
    unsubscribe = onSnapshot(collection(db, base),
      (snapshot) => loadDocuments(snapshot.docs.map((document) => ({ ...document.data(), id: document.id }))),
      (error) => {
        $("#view").textContent = "Could not load your data. Check your connection and Firebase rules.";
        console.error("Firestore snapshot failed", error);
      });
  });
}

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch((error) =>
      console.error("Service worker registration failed", error));
  });
}
