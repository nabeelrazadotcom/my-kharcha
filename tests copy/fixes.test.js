import { readFile } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isRuleDue, normalizeSettings } from "../src/data-model.js";
import { restoreBackup } from "../src/firestore-repository.js";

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
  deleteDoc: vi.fn(), onSnapshot: vi.fn(), runTransaction: vi.fn(), setDoc: vi.fn(),
}));

const entry = (id) => ({ id, type: "in", amt: 1, acc: "cash", date: "2026-12-01", note: "" });
const settings = { id: "settings", accounts: [{ id: "cash", name: "Cash", start: 0 }], limit: 0 };
const backup = { format: "my-kharcha-backup", version: 1, settings, entries: [entry("a"), entry("b")] };
const old = [settings, ...Array.from({ length: 900 }, (_, index) => entry(`old-${index}`))];

beforeEach(() => {
  store.clear();
  old.forEach((item) => store.set(item.id, item));
  commits = 0;
  failOn = 0;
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
});
