import { readFile } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_BACKUP_ENTRIES, calculateBalance, createBackup, createDefaultSettings, deepEqual, diffSettings,
  isRuleDue, normalizeEntry, normalizeSettings, validateBackup,
} from "../src/data-model.js";
import {
  restoreBackup, saveCategoryBudget, subscribeToUserData, updateSettings,
} from "../src/firestore-repository.js";
import { resolvePinLockAction } from "../src/pin-lock.js";
import { stateManager } from "../src/state-manager.js";

const store = new Map();
let commits = 0;
let failOn = 0;
let txnSets = 0;
let txnUpdates = 0;
let lastTxnUpdate = null;

let lastSnapshotNext = null;
let lastSnapshotError = null;

vi.mock("firebase/firestore", () => ({
  collection: () => ({}),
  doc: (_ref, id) => id,
  writeBatch: () => {
    const operations = [];
    return {
      set: (id, data) => operations.push(() => store.set(id, data)),
      delete: (id) => operations.push(() => store.delete(id)),
      commit: async () => {
        commits += 1;
        if (commits === failOn) throw new Error("network");
        operations.forEach((run) => run());
      },
    };
  },
  deleteDoc: vi.fn(),
  onSnapshot: vi.fn((_ref, onNext, onErr) => {
    lastSnapshotNext = onNext;
    lastSnapshotError = onErr;
    return vi.fn();
  }),
  runTransaction: vi.fn(async (_db, fn) => {
    const keyFromRef = (ref) => {
      if (typeof ref === "string") return ref.split("/").pop();
      return ref?.id ?? "settings";
    };
    const fakeTxn = {
      get: async (ref) => {
        const key = keyFromRef(ref);
        return {
          exists: () => store.has(key),
          data: () => store.get(key),
        };
      },
      set: (ref, data) => {
        txnSets += 1;
        store.set(keyFromRef(ref), data);
      },
      update: (ref, upd) => {
        const key = keyFromRef(ref);
        if (!store.has(key)) throw new Error(`Document ${key} does not exist`);
        txnUpdates += 1;
        lastTxnUpdate = upd;
        store.set(key, { ...store.get(key), ...upd });
      },
    };
    return fn(fakeTxn);
  }),
  setDoc: vi.fn(),
}));

const entry = (id) => ({ id, type: "in", amt: 1, acc: "cash", date: "2026-12-01", note: "" });
const settings = { id: "settings", accounts: [{ id: "cash", name: "Cash", start: 0 }], limit: 0 };
const backup = { format: "my-kharcha-backup", version: 1, settings, entries: [entry("a"), entry("b")] };
const old = [settings, ...Array.from({ length: 900 }, (_, index) => entry(`old-${index}`))];

const makeBackup = (count) => ({
  format: "my-kharcha-backup",
  version: 1,
  settings: { ...settings },
  entries: Array.from({ length: count }, (_, i) => entry(`e-${i}`)),
});

beforeEach(() => {
  store.clear();
  old.forEach((item) => store.set(item.id, item));
  commits = 0;
  failOn = 0;
  txnSets = 0;
  txnUpdates = 0;
  lastTxnUpdate = null;
  lastSnapshotNext = null;
  lastSnapshotError = null;
  stateManager.reset();
});

describe("resolvePinLockAction (Task C)", () => {
  it("waits before settings load and prompts once PIN-enabled settings arrive", () => {
    const user = { uid: "u1" };
    // First sign-in before Firestore settings arrive (defaults have pinEnabled: false)
    expect(resolvePinLockAction({ user, settings: createDefaultSettings(), settingsLoaded: false, unlocked: false, mode: null }))
      .toBe("wait");
    // Settings arrive with PIN enabled -> prompt must appear
    expect(resolvePinLockAction({ user, settings: { pinEnabled: true }, settingsLoaded: true, unlocked: false, mode: null }))
      .toBe("prompt");
    // Once unlocked or already showing unlock/setup/recovery -> no duplicate prompt
    expect(resolvePinLockAction({ user, settings: { pinEnabled: true }, settingsLoaded: true, unlocked: true, mode: null }))
      .toBe("noop");
    expect(resolvePinLockAction({ user, settings: { pinEnabled: true }, settingsLoaded: true, unlocked: false, mode: "unlock" }))
      .toBe("noop");
    // Sign out resets, second sign-in waits and prompts again
    expect(resolvePinLockAction({ user: null, settings: null, settingsLoaded: false, unlocked: true, mode: null }))
      .toBe("reset");
    expect(resolvePinLockAction({ user, settings: createDefaultSettings(), settingsLoaded: false, unlocked: false, mode: null }))
      .toBe("wait");
    expect(resolvePinLockAction({ user, settings: { pinEnabled: true }, settingsLoaded: true, unlocked: false, mode: null }))
      .toBe("prompt");
  });

  it("unlocks only when settings have loaded with PIN disabled", () => {
    expect(resolvePinLockAction({ user: { uid: "u1" }, settings: { pinEnabled: false }, settingsLoaded: true, unlocked: false, mode: null }))
      .toBe("unlock");
  });
});

describe("updateOptimisticSettings (Task D)", () => {
  it("normalizes by default and preserves identity when trusted is true", () => {
    const raw = { ...createDefaultSettings(), limit: -50 };
    stateManager.updateOptimisticSettings(raw, { silent: true });
    expect(stateManager.state).not.toBe(raw);
    expect(stateManager.state.limit).toBe(0);

    const trustedNext = normalizeSettings({ ...createDefaultSettings(), limit: 12000 });
    stateManager.updateOptimisticSettings(trustedNext, { silent: true, trusted: true });
    expect(stateManager.state).toBe(trustedNext);
  });

  it("rolls back to previous settings on failed write when state identity matches", async () => {
    const previous = normalizeSettings({ ...createDefaultSettings(), limit: 5000 });
    stateManager.updateOptimisticSettings(previous, { silent: true, trusted: true });
    const optimistic = normalizeSettings({ ...previous, limit: 9000 });
    stateManager.updateOptimisticSettings(optimistic, { silent: true, trusted: true });

    const failingSave = async () => {
      throw new Error("offline");
    };
    await expect(failingSave().catch((error) => {
      if (stateManager.state === optimistic) {
        stateManager.updateOptimisticSettings(previous, { silent: true, trusted: true });
      }
      throw error;
    })).rejects.toThrow("offline");

    expect(stateManager.state).toBe(previous);
    expect(stateManager.state.limit).toBe(5000);
  });

  it("does not overwrite newer state on rollback if state changed concurrently", () => {
    const previous = normalizeSettings({ ...createDefaultSettings(), limit: 5000 });
    const optimistic = normalizeSettings({ ...previous, limit: 9000 });
    const newer = normalizeSettings({ ...previous, limit: 15000 });
    stateManager.updateOptimisticSettings(optimistic, { silent: true, trusted: true });
    stateManager.updateOptimisticSettings(newer, { silent: true, trusted: true });

    if (stateManager.state === optimistic) {
      stateManager.updateOptimisticSettings(previous, { silent: true, trusted: true });
    }
    expect(stateManager.state).toBe(newer);
    expect(stateManager.state.limit).toBe(15000);
  });
});

describe("stagePendingDelete regression", () => {
  it("excludes settings and both entries from tx after staging two deletes, and undo restores only one", () => {
    const entryA = entry("a");
    const entryB = entry("b");
    stateManager.setDocuments([settings, entryA, entryB], { silent: true });

    const timerA = setTimeout(() => {}, 1000);
    const timerB = setTimeout(() => {}, 1000);
    stateManager.stagePendingDelete("a", timerA);
    stateManager.stagePendingDelete("b", timerB);

    expect(stateManager.tx.map((item) => item.id)).toEqual([]);

    stateManager.undoPendingDelete("a");
    expect(stateManager.tx.map((item) => item.id)).toEqual(["a"]);
    clearTimeout(timerB);
  });
});

describe("deepEqual and diffSettings", () => {
  it("compares objects recursively regardless of key order", () => {
    expect(deepEqual({ a: 1, b: { x: 2, y: 3 } }, { b: { y: 3, x: 2 }, a: 1 })).toBe(true);
    expect(deepEqual({ x: undefined }, { y: undefined })).toBe(false);
    expect(deepEqual([1, 2], { 0: 1, 1: 2 })).toBe(false);
  });

  it("reports only changed settings fields", () => {
    const current = createDefaultSettings();
    const next = { ...current, limit: 5000, budgetsCurrency: "USD" };
    expect(diffSettings(current, next)).toEqual({ limit: 5000, budgetsCurrency: "USD" });
  });
});

describe("updateSettings", () => {
  const fullConfigured = () => normalizeSettings({
    id: "settings",
    accounts: [{ id: "cash", name: "Cash", start: 100, currency: "PKR" }],
    limit: 50000,
    budgets: { Food: 12000 },
    displayCurrency: "USD",
    limitCurrency: "USD",
    budgetsCurrency: "USD",
    recurring: [],
    pinEnabled: true,
    pinHash: "a".repeat(64),
    pinSalt: "pbkdf2:100000:0123456789abcdef",
  });

  it("preserves untouched fields on a rename-only change", async () => {
    store.set("settings", fullConfigured());
    await updateSettings({}, "u", (current) => ({
      ...current,
      accounts: current.accounts.map((acc) => ({ ...acc, name: "Wallet" })),
    }));
    const saved = store.get("settings");
    expect(saved.accounts[0].name).toBe("Wallet");
    expect(saved.limit).toBe(50000);
    expect(saved.budgets).toEqual({ Food: 12000 });
    expect(saved.displayCurrency).toBe("USD");
    expect(saved.limitCurrency).toBe("USD");
    expect(saved.budgetsCurrency).toBe("USD");
    expect(saved.pinEnabled).toBe(true);
    expect(saved.pinHash).toBe("a".repeat(64));
    expect(lastTxnUpdate).toEqual({ accounts: [{ id: "cash", name: "Wallet", start: 100, currency: "PKR" }] });
  });

  it("creates the settings doc with set when it does not exist", async () => {
    store.clear();
    await updateSettings({}, "u", (current) => ({
      ...current,
      accounts: [{ id: "acc-1", name: "Bank", start: 500, currency: "PKR" }],
    }));
    expect(txnSets).toBe(1);
    expect(txnUpdates).toBe(0);
    expect(store.get("settings").accounts).toHaveLength(1);
  });

  it("preserves concurrent server changes in untouched fields", async () => {
    store.set("settings", { ...fullConfigured(), limit: 75000 });
    await updateSettings({}, "u", (current) => ({
      ...current,
      displayCurrency: "EUR",
    }));
    const saved = store.get("settings");
    expect(saved.limit).toBe(75000);
    expect(saved.displayCurrency).toBe("EUR");
    expect(lastTxnUpdate).toEqual({ displayCurrency: "EUR" });
  });

  it("performs no write for a no-op mutator", async () => {
    store.set("settings", fullConfigured());
    await updateSettings({}, "u", (current) => ({ ...current }));
    expect(txnSets).toBe(0);
    expect(txnUpdates).toBe(0);
  });

  it("persists changes to budgetsCurrency", async () => {
    store.set("settings", fullConfigured());
    await updateSettings({}, "u", (current) => ({ ...current, budgetsCurrency: "EUR" }));
    expect(store.get("settings").budgetsCurrency).toBe("EUR");
    expect(lastTxnUpdate).toEqual({ budgetsCurrency: "EUR" });
  });

  it("supports saveCategoryBudget under the unified full-object contract", async () => {
    store.set("settings", fullConfigured());
    await saveCategoryBudget({}, "u", "Bills", 8000, "USD");
    const saved = store.get("settings");
    expect(saved.budgets).toEqual({ Food: 12000, Bills: 8000 });
    expect(saved.limit).toBe(50000);
    expect(saved.pinEnabled).toBe(true);
  });
});

describe("rules match the saved settings", () => {
  it("allows every key the app writes", async () => {
    const rules = await readFile(new URL("../firestore.rules", import.meta.url), "utf8");
    const allowed = rules.match(/function validSettings[\s\S]*?hasOnly\(\[([\s\S]*?)\]\)/)[1];
    Object.keys(normalizeSettings(null)).forEach((key) => expect(allowed).toContain(`'${key}'`));
  });
});

describe("recurring items", () => {
  it("are due only from their own date", () => {
    const rule = { nextMonth: "2026-12", day: 28 };
    expect(isRuleDue(rule, "2026-12-05")).toBe(false);
    expect(isRuleDue(rule, "2026-12-28")).toBe(true);
    expect(isRuleDue(rule, "2027-01-01")).toBe(true);
  });
});

describe("restore", () => {
  it("replaces old data", async () => {
    await restoreBackup({}, "u", backup, old);
    expect(store.size).toBe(3);
  });

  it.each([1, 2])("leaves data unchanged when commit %i fails", async (number) => {
    failOn = number;
    await expect(restoreBackup({}, "u", backup, old)).rejects.toThrow("not changed");
    expect([...store.keys()].sort()).toEqual(old.map((item) => item.id).sort());
  });

  it("keeps the new data when a later delete fails", async () => {
    failOn = 3;
    await expect(restoreBackup({}, "u", backup, old)).rejects.toThrow("some old entries remain");
    expect([...store.values()].filter((item) => !item.id.startsWith("old-"))).toHaveLength(3);
  });

  it.each([499, 500, 600, 1000, 5000])("validates and restores backups with %i entries", async (count) => {
    const large = makeBackup(count);
    expect(validateBackup(large)).toBeNull();
    await restoreBackup({}, "u", large, old);
    const stored = [...store.values()].filter((item) => !item.id.startsWith("old-"));
    expect(stored).toHaveLength(count + 1);
  });

  it("rejects backups exceeding MAX_BACKUP_ENTRIES before per-entry validation", () => {
    const oversized = {
      format: "my-kharcha-backup",
      version: 1,
      settings: { ...settings },
      entries: Array.from({ length: MAX_BACKUP_ENTRIES + 1 }, () => null),
    };
    expect(validateBackup(oversized)).toMatch(/no more than/i);
  });

  it("restores a backup with 10,000 entries", async () => {
    const large = makeBackup(10_000);
    await restoreBackup({}, "u", large, old);
    const stored = [...store.values()].filter((item) => !item.id.startsWith("old-"));
    expect(stored).toHaveLength(10_001);
  });

  it("restores a backup with PIN fields but does not import the PIN credentials", async () => {
    const withPin = {
      ...makeBackup(3),
      settings: {
        ...makeBackup(3).settings,
        pinEnabled: true,
        pinHash: "f".repeat(64),
        pinSalt: "pbkdf2:100000:deadbeef",
      },
    };
    await restoreBackup({}, "u", withPin, old);
    expect(store.get("settings")).toMatchObject({ pinEnabled: false, pinHash: null, pinSalt: null });
  });

  it("strips PIN credentials in createBackup output", () => {
    const pinHash = "c".repeat(64);
    const pinSalt = "pbkdf2:100000:0123456789abcdef";
    const backupWithPin = createBackup(
      { ...settings, pinEnabled: true, pinHash, pinSalt },
      [entry("a")],
      "2026-12-30T00:00:00.000Z",
    );
    const serialized = JSON.stringify(backupWithPin);
    expect(backupWithPin).toMatchObject({
      format: "my-kharcha-backup",
      version: 1,
      exportedAt: "2026-12-30T00:00:00.000Z",
      settings: { pinEnabled: false, pinHash: null, pinSalt: null },
      entries: [entry("a")],
    });
    expect(serialized).not.toContain(pinHash);
    expect(serialized).not.toContain(pinSalt);
  });

  it("preserves the destination PIN settings when restoring", async () => {
    const cleanBackup = makeBackup(2);
    const destination = [
      { ...settings, pinEnabled: true, pinHash: "b".repeat(64), pinSalt: "x".repeat(32) },
      ...old.slice(1),
    ];
    await restoreBackup({}, "u", cleanBackup, destination);
    expect(store.get("settings")).toMatchObject({ pinEnabled: true, pinHash: "b".repeat(64), pinSalt: "x".repeat(32) });
  });

  it("disables PIN when destination salt is shorter than 16 characters", async () => {
    const cleanBackup = makeBackup(2);
    const destination = [
      { ...settings, pinEnabled: true, pinHash: "b".repeat(64), pinSalt: "short-salt" },
      ...old.slice(1),
    ];
    await restoreBackup({}, "u", cleanBackup, destination);
    expect(store.get("settings")).toMatchObject({ pinEnabled: false, pinHash: null, pinSalt: null });
  });

  it("preserves deterministic rec_ entry IDs on restore", async () => {
    const recEntry = { ...entry("rec_rent_2026-12"), type: "in" };
    const withRec = {
      format: "my-kharcha-backup",
      version: 1,
      settings: { ...settings },
      entries: [recEntry, entry("manual-1")],
    };
    await restoreBackup({}, "u", withRec, old);
    expect(store.has("rec_rent_2026-12")).toBe(true);
    expect(store.get("rec_rent_2026-12").id).toBe("rec_rent_2026-12");
  });

  it("rejects backups with duplicate entry IDs", () => {
    const dup = {
      format: "my-kharcha-backup",
      version: 1,
      settings: { ...settings },
      entries: [entry("same"), entry("same")],
    };
    expect(validateBackup(dup)).toMatch(/duplicate entry/i);
  });
});

describe("legacy coercion (Task E)", () => {
  it("coerces malformed legacy accounts without dropping valid IDs and drops missing/duplicate IDs", () => {
    const normalized = normalizeSettings({
      accounts: [
        { id: "a1", name: null, start: "250", currency: "usd", archived: 1, extra: "keep" },
        { id: "a2", name: "Old", currency: "INVALID!" },
        { id: "a1", name: "Duplicate", start: 99 },
        { id: "", name: "Missing id", start: 50 },
      ],
    });
    expect(normalized.accounts).toHaveLength(2);
    expect(normalized.accounts[0]).toMatchObject({
      id: "a1", name: "Account", start: 250, currency: "USD", archived: true, extra: "keep",
    });
    expect(normalized.accounts[1]).toMatchObject({
      id: "a2", name: "Old", start: 0, currency: "PKR",
    });
  });

  it("normalizes legacy string amounts on entries and drops unreferenceable docs", () => {
    const coerced = normalizeEntry({ id: "e1", type: "in", amt: "100", acc: "a1", extra: true });
    expect(coerced).toEqual({ id: "e1", type: "in", amt: 100, acc: "a1", extra: true });
    expect(calculateBalance({ id: "a1", start: 0 }, [coerced])).toBe(100);

    const transfer = normalizeEntry({ id: "e2", type: "move", amt: "50", toAmt: "12.5", acc: "a1", to: "a2" });
    expect(transfer.toAmt).toBe(12.5);
    expect(normalizeEntry({ id: "", type: "in", amt: 10 })).toBeNull();
    expect(normalizeEntry({ id: "e3", type: "unknown", amt: 10 })).toBeNull();
  });
});

describe("subscribeToUserData (Task G)", () => {
  it("ignores an empty fromCache first snapshot and applies normalized entries from the next snapshot", () => {
    const onData = vi.fn();
    const onError = vi.fn();
    subscribeToUserData({}, "u", onData, onError);

    lastSnapshotNext({ empty: true, metadata: { fromCache: true }, docs: [] });
    expect(onData).not.toHaveBeenCalled();

    lastSnapshotNext({
      empty: false,
      metadata: { fromCache: false },
      docs: [
        { id: "settings", data: () => ({ accounts: [{ id: "cash", name: "Cash", start: 0 }] }) },
        { id: "e1", data: () => ({ type: "in", amt: "42", acc: "cash", date: "2026-12-01", note: "" }) },
        { id: "bad", data: () => ({ type: "nope", amt: 5 }) },
      ],
    });
    expect(onData).toHaveBeenCalledTimes(1);
    const docs = onData.mock.calls[0][0];
    expect(docs).toHaveLength(2);
    expect(docs[1].amt).toBe(42);

    const boom = new Error("offline");
    lastSnapshotError(boom);
    expect(onError).toHaveBeenCalledWith(boom);
  });
});
