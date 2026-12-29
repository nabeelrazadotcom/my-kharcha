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
    this.offlineQueue = [];  // Queue of field-level intent operations for offline
    this.isOnline = navigator.onLine;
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
      offlineQueueLength: this.offlineQueue.length,
      isOnline: this.isOnline,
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
    this.tx = this.documents.filter((item) => item.id !== id);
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

  updateOptimisticSettings(nextState, { silent = false } = {}) {
    this.state = normalizeSettings(nextState);
    if (!silent) this.notifyListeners();
  }

  // Queue a field-level intent for offline processing
  queueFieldIntent(operation, path, value) {
    this.offlineQueue.push({ operation, path, value, timestamp: Date.now() });
    if (!this.offlineQueue.length) this.notifyListeners();
    return this.offlineQueue.length - 1;
  }

  // Set online/offline status and replay queue if coming online
  setOnlineStatus(isOnline) {
    this.isOnline = isOnline;
    if (isOnline && this.offlineQueue.length > 0) {
      // Replay queued operations when coming online
      this.replayOfflineQueue().catch((error) =>
        console.error("Offline queue replay failed", error)
      );
    }
    this.notifyListeners();
  }

  // Replay all queued operations against fresh server settings
  async replayOfflineQueue(db, userId) {
    if (this.offlineQueue.length === 0) return;
    
    notify("Syncing settings changes from this device…", "loading", 0);
    
    try {
      const updates = {};
      
      // Process each queued operation
      for (const { operation, path, value } of this.offlineQueue) {
        if (operation === 'set') {
          // Set specific field path
          const fieldPath = path.split('.');
          let target = updates;
          for (let i = 0; i < fieldPath.length - 1; i++) {
            if (target[fieldPath[i]] === undefined) target[fieldPath[i]] = {};
            target = target[fieldPath[i]];
          }
          target[fieldPath[fieldPath.length - 1]] = value;
        }
      }
      
      // Apply updates via repository - this will use the field-level transaction.update()
      if (Object.keys(updates).length > 0) {
        await repository.updateSettings(db, userId, (current) => ({
          ...current,
          ...updates,
        }));
      }
      
      // Clear the queue after successful replay
      this.offlineQueue = [];
      notify("Settings synced from this device.", "success");
    } catch (error) {
      console.error("Offline queue replay failed", error);
      notify("Failed to sync settings. Check your connection.", "error");
      throw error;
    } finally {
      this.notifyListeners();
    }
  }

  reset({ silent = true } = {}) {
    this.clearPendingDeletes();
    this.tx = [];
    this.documents = [];
    this.state = createDefaultSettings();
    this.tab = "home";
    this.settingsWriteActive = false;
    this.offlineQueue = [];
    if (!silent) this.notifyListeners();
  }
}

export const stateManager = new StateManager();