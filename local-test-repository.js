const storageKey = "kharcha-local-test-documents";
let listener = null;
const initial = () => [{
  id: "settings", accounts: [], limit: 0, budgets: {}, recurring: [], displayCurrency: "PKR",
}];
let documents = JSON.parse(localStorage.getItem(storageKey) || "null") || initial();
const emit = () => {
  localStorage.setItem(storageKey, JSON.stringify(documents));
  listener?.(documents.map((item) => ({ ...item })));
};

export function subscribeToUserData(_db, _userId, onData) {
  listener = onData;
  queueMicrotask(emit);
  return () => { listener = null; };
}
export async function writeEntry(_db, _userId, entry) {
  documents = [...documents.filter((item) => item.id !== entry.id), { ...entry }];
  emit();
}
export async function deleteEntry(_db, _userId, id) {
  documents = documents.filter((item) => item.id !== id);
  emit();
}
export async function updateSettings(_db, _userId, update) {
  const current = documents.find((item) => item.id === "settings") || initial()[0];
  const next = update({ ...current });
  documents = [...documents.filter((item) => item.id !== "settings"), { ...next, id: "settings" }];
  emit();
}
export async function applyNextDueRecurringEntry() { return false; }
export async function restoreBackup() { throw new Error("Not used in this local test."); }
