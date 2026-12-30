import { createDefaultSettings, normalizeSettings } from "./data-model.js";

class StateManager {
  constructor() {
    this.tx = [];
    this.documents = [];
    this.state = createDefaultSettings();
    this.tab = "home";
    this.activeUser = null;
    this.settingsWriteActive = false;
    this.pendingDeletes = new Map();
    this.listeners = new Set();
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notifyListeners() {
    for (const listener of this.listeners) {
      try {
        listener(this.getState());
      } catch (error) {
        console.error("State listener error:", error);
      }
    }
  }

  getState() {
    return {
      tx: this.tx,
      documents: this.documents,
      state: this.state,
      tab: this.tab,
      activeUser: this.activeUser,
      settingsWriteActive: this.settingsWriteActive,
    };
  }

  setDocuments(documents, { silent = false } = {}) {
    this.documents = Array.isArray(documents) ? documents : [];
    const settingsDocument = this.documents.find((doc) => doc.id === "settings");
    this.state = normalizeSettings(settingsDocument || createDefaultSettings());
    this.tx = this.documents
      .filter((doc) => doc.id !== "settings" && !this.pendingDeletes.has(doc.id));
    this.tx.sort((a, b) => (b.date + b.id).localeCompare(a.date + a.id));
    if (!silent) this.notifyListeners();
  }

  stagePendingDelete(id, timerId) {
    const entry = this.tx.find((item) => item.id === id);
    if (!entry) return null;
    this.pendingDeletes.set(id, { entry, timerId });
    this.tx = this.tx.filter((item) => item.id !== id);
    this.notifyListeners();
    return entry;
  }

  undoPendingDelete(id) {
    const pending = this.pendingDeletes.get(id);
    if (!pending) return null;
    clearTimeout(pending.timerId);
    this.pendingDeletes.delete(id);
    this.tx = this.documents.filter((doc) => doc.id !== "settings" && !this.pendingDeletes.has(doc.id));
    this.tx.sort((a, b) => (b.date + b.id).localeCompare(a.date + a.id));
    this.notifyListeners();
    return pending.entry;
  }

  completePendingDelete(id) {
    const pending = this.pendingDeletes.get(id);
    if (pending) clearTimeout(pending.timerId);
    this.pendingDeletes.delete(id);
  }

  clearPendingDeletes() {
    const ids = [...this.pendingDeletes.keys()];
    for (const pending of this.pendingDeletes.values()) {
      clearTimeout(pending.timerId);
    }
    this.pendingDeletes.clear();
    return ids;
  }

  setTab(tab, { silent = false } = {}) {
    this.tab = tab;
    if (!silent) this.notifyListeners();
  }

  setActiveUser(user, { silent = false } = {}) {
    this.activeUser = user;
    if (!silent) this.notifyListeners();
  }

  setSettingsWriteActive(active, { silent = false } = {}) {
    this.settingsWriteActive = active;
    if (!silent) this.notifyListeners();
  }

  updateOptimisticSettings(nextState, { silent = false, trusted = false } = {}) {
    this.state = trusted ? nextState : normalizeSettings(nextState);
    if (!silent) this.notifyListeners();
  }

  reset({ silent = true } = {}) {
    this.clearPendingDeletes();
    this.tx = [];
    this.documents = [];
    this.state = createDefaultSettings();
    this.tab = "home";
    this.settingsWriteActive = false;
    if (!silent) this.notifyListeners();
  }
}

export const stateManager = new StateManager();
