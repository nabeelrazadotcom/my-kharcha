import { readFile } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isRuleDue, normalizeSettings, validateBackup, deepEqual, diffSettings } from "../src/data-model.js";
import { restoreBackup } from "../src/firestore-repository.js";

const entry = (id) => ({ id, type: "in", amt: 1, acc: "cash", date: "2026-12-01", note: "" });
const settingsDoc = { id: "settings", accounts: [{ id: "cash", name: "Cash", start: 0 }], limit: 0 };
const entryA = entry("a");
const entryB = entry("b");
const old = [settingsDoc, entryA, entryB];
const defaultSettings = createDefaultSettings();

const makeBackup = (count) => ({
  format: "my-kharcha-backup",
  version: 1,
  settings: { ...settingsDoc },
  entries: Array.from({ length: count }, (_, i) => entry(`e-${i}`)),
});

beforeEach(() => {
  store.clear();
  old.forEach((item) => store.set(item.id, item));
  commits = 0;
  failOn = 0;
});

describe("diffSettings", () => {
  it("reports only changed fields", () => {
    const current = defaultSettings;
    const next = { ...defaultSettings, limit: 100 };
    expect(diffSettings(current, next)).toEqual({ limit: 100 });
  });

  it("ignores object key order in deep comparison", () => {
    const a = { a: 1, b: 2 };
    const b = { b: 2, a: 1 };
    expect(deepEqual(a, b)).toBe(true);
  });

  it("detects deep differences", () => {
    const a = { budgets: { food: 100 } };
    const b = { budgets: { food: 200 } };
    expect(diffSettings({ budgets: { food: 100 } }, b)).toEqual({ budgets: { food: 200 } });
  });
});

describe("diffSettings should be exported and usable", () => {
  it("is a function", () => {
    expect(typeof diffSettings).toBe("function");
  });

  it("returns an object of changed fields", () => {
    const current = defaultSettings;
    const next = { ...defaultSettings, limit: 50, budgetsCurrency: "USD" };
    const changed = diffSettings(current, next);
    expect(changed).toHaveProperty("limit", 50);
    expect(changed).toHaveProperty("budgetsCurrency", "USD");
  });
});

describe("stagePendingDelete regression", () => {
  it("excludes settings and both entries from tx after staging two deletes", async () => {
    // Reset store with [settings, entryA, entryB]
    store.clear();
    old.forEach((item) => store.set(item.id, item));
    
    // Stage delete of A
    const mgr = require("../src/state-manager.js").stateManager;
    mgr.stagePendingDelete("a", setTimeout(() => {}, 1000));
    
    // Stage delete of B
    mgr.stagePendingDelete("b", setTimeout(() => {}, 1000);
    
    // After both deletes, tx should be empty (no settings, no entries)
    const state = mgr.getState();
    const nonSettingsTx = state.tx.filter((item) => item.id !== "settings");
    expect(nonSettingsTx).toHaveLength(0);
    
    // undoPendingDelete for A should restore only A
    mgr.undoPendingDelete("a");
    const stateAfterUndo = mgr.getState();
    const remainingEntries = stateAfterUndo.tx.filter((item) => item.id !== "settings");
    expect(remainingEntries).toHaveLength(1);
    expect(remainingEntries[0].id).toBe("a");
  });
});

describe("rules match the saved settings", () => {
  const store = new Map();
  let commits = 0;
  let failOn = 0;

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
    deleteDoc: vi.fn(), onSnapshot: vi.fn(),
    runTransaction: vi.fn(async (_, fn) => {
      // fakeTxn.get(ref) returns exists and data from store
      const fakeTxn = {
        get: (ref) => {
          const id = typeof ref === "string" ? ref : ref.id;
          const exists = store.has(id);
          const data = exists ? store.get(id) : null;
          return { exists: () => exists, data: () => data };
        },
        set: (ref, data) => store.set(ref.id || ref, data),
        update: (ref, upd) => {
          const id = typeof ref === "string" ? ref : ref.id;
          if (!store.has(id)) throw new Error("Document does not exist");
          store.set(id, { ...store.get(id), ...upd });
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
  });

  describe("allows every key the app writes", async () => {
    it "allows every key the app writes", async () => {
      const rules = await readFile(new URL("../firestore.rules", import.meta.url), "utf8");
      const allowed = rules.match(/function validSettings[\s\S]*?hasOnly\(\[([\s\S]*?)\]\)/)[1];
      Object.keys(normalizeSettings(null)).forEach((key) => expect(allowed).toContain(`'${key}'`));
    });
  });

  describe("recurring items", () => {
    it "are due only from their own date", () => {
      const rule = { nextMonth: "2026-12", day: 28 };
      expect(isRuleDue(rule, "2026-12-05")).toBe(false);
      expect(isRuleDue(rule, "2026-12-28")).toBe(true);
      expect(isRuleDue(rule, "2027-01-01")).toBe(true);
    });
  });

  describe("restore", () => {
    it "replaces old data", async () => {
      await restoreBackup({}, "u", backup, old);
      expect(store.size).toBe(3);
    });

    it.each([1, 2]) "leaves data unchanged when commit %i fails", async (number) => {
      failOn = number;
      await expect(restoreBackup({}, "u", backup, old)).rejects.toThrow("not changed");
      expect([...store.keys()].sort()).toEqual(old.map((item) => item.id).sort());
    });

    it "keeps the new data when a later delete fails", async () => {
      failOn = 3;
      await expect(restoreBackup({}, "u", backup, old)).rejects.toThrow("some old entries remain");
      expect([...store.values()].filter((item) => !item.id.startsWith("old-"))).toHaveLength(3);
    });

    it.each([499, 500, 600, 1000]) "restores backups with %i entries", async (count) => {
      const large = makeBackup(count);
      expect(validateBackup(large)).toBeNull();
      await restoreBackup({}, "u", large, old);
      const stored = [...store.values()].filter((item) => !item.id.startsWith("old-"));
      expect(stored).toHaveLength(count + 1);
    });

    it "restores a backup with PIN fields but does not import the PIN credentials", async () => {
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

    it "preserves the destination PIN settings when restoring", async () => {
      const cleanBackup = makeBackup(2);
      const destination = [
        { ...settings, pinEnabled: true, pinHash: "b".repeat(64), pinSalt: "x".repeat(32) },
        ...old.slice(1),
      ];
      await restoreBackup({}, "u", cleanBackup, destination);
      expect(store.get("settings")).toMatchObject({ pinEnabled: true, pinHash: "b".repeat(64), pinSalt: "x".repeat(32) });
    });
  });
});
