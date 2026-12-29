import {
  collection, deleteDoc, doc, onSnapshot, runTransaction, setDoc, writeBatch,
} from "firebase/firestore";
import {
  CATEGORY_NAMES, validateEntry, validateBackup, normalizeSettings, isRuleDue, withoutPinCredentials,
} from "./data-model.js";

export function subscribeToUserData(db, userId, onData, onError) {
  const path = `users/${userId}/items`;
  return onSnapshot(collection(db, path), (snapshot) => {
    onData(snapshot.docs.map((item) => ({ ...item.data(), id: item.id })));
  }, onError);
}

export async function writeEntry(db, userId, entry) {
  const error = validateEntry(entry);
  if (error) throw new Error(error);
  const reference = doc(db, `users/${userId}/items`, entry.id);
  await setDoc(reference, entry);
}

export async function deleteEntry(db, userId, id) {
  await deleteDoc(doc(db, `users/${userId}/items`, id));
}

export async function applyNextDueRecurringEntry(db, userId, today) {
  const collectionRef = collection(db, `users/${userId}/items`);
  const settingsRef = doc(collectionRef, "settings");
  return runTransaction(db, async (transaction) => {
    const settingsSnapshot = await transaction.get(settingsRef);
    const current = normalizeSettings(settingsSnapshot.exists() ? settingsSnapshot.data() : null);
    const rule = current.recurring.find((item) => isRuleDue(item, today));
    if (!rule) return false;
    if (rule.active !== false) {
      const entryId = `rec_${rule.id}_${rule.nextMonth}`;
      const entryRef = doc(collectionRef, entryId);
      const entrySnapshot = await transaction.get(entryRef);
      if (!entrySnapshot.exists()) {
        transaction.set(entryRef, {
          id: entryId,
          type: rule.type,
          amt: rule.amt,
          acc: rule.acc,
          date: `${rule.nextMonth}-${String(rule.day).padStart(2, "0")}`,
          note: rule.note,
          ...(rule.type === "out" ? { cat: rule.cat } : {}),
        });
      }
    }
    const [year, month] = rule.nextMonth.split("-").map(Number);
    const nextDate = new Date(year, month, 1);
    const nextMonth = `${nextDate.getFullYear()}-${String(nextDate.getMonth() + 1).padStart(2, "0")}`;
    transaction.set(settingsRef, {
      ...current,
      recurring: current.recurring.map((item) => item.id === rule.id
        ? { ...item, ...(rule.active === false ? {} : { lastGenerated: rule.nextMonth }), nextMonth }
        : item),
    });
    return true;
  });
}

export async function updateSettings(db, userId, update) {
  const reference = doc(db, `users/${userId}/items/settings`);
  await runTransaction(db, async (transaction) => {
    const snapshot = await transaction.get(reference);
    const current = normalizeSettings(snapshot.exists() ? snapshot.data() : null);
    const next = normalizeSettings(update(current));
    // Compute diff: only update fields that actually changed
    const updates = {};
    if (next.accounts !== current.accounts) updates.accounts = next.accounts;
    if (next.limit !== current.limit) updates.limit = next.limit;
    if (next.displayCurrency !== current.displayCurrency) updates.displayCurrency = next.displayCurrency;
    if (next.limitCurrency !== current.limitCurrency) updates.limitCurrency = next.limitCurrency;
    if (next.budgetsCurrency !== current.budgetsCurrency) updates.budgetsCurrency = next.budgetsCurrency;
    if (JSON.stringify(next.budgets) !== JSON.stringify(current.budgets)) updates.budgets = next.budgets;
    if (JSON.stringify(next.recurring) !== JSON.stringify(current.recurring)) updates.recurring = next.recurring;
    if (next.pinEnabled !== current.pinEnabled) updates.pinEnabled = next.pinEnabled;
    if (next.pinHash !== current.pinHash) updates.pinHash = next.pinHash;
    if (next.pinSalt !== current.pinSalt) updates.pinSalt = next.pinSalt;
    if (Object.keys(updates).length > 0) {
      transaction.update(reference, updates);
    }
  });
}

export async function restoreBackup(db, userId, backup, currentDocuments) {
  const validationError = validateBackup(backup);
  if (validationError) throw new Error(validationError);
  const existingEntries = currentDocuments.filter((item) => item.id !== "settings");
  const currentSettingsDoc = currentDocuments.find((item) => item.id === "settings");
  const collectionRef = collection(db, `users/${userId}/items`);
  // PIN credentials must never travel in a portable backup file. Preserve the
  // destination account's existing PIN settings instead of importing them.
  const settings = {
    ...withoutPinCredentials(backup.settings),
    pinHash: currentSettingsDoc?.pinHash ?? null,
    pinSalt: currentSettingsDoc?.pinSalt ?? null,
    pinEnabled: Boolean(currentSettingsDoc?.pinEnabled),
  };
  const added = backup.entries.map((entry) => ({ ...entry, id: crypto.randomUUID() }));
  const commit = async (operations) => {
    const batch = writeBatch(db);
    operations.forEach((apply) => apply(batch));
    await batch.commit();
  };
  const remove = (item) => (batch) => batch.delete(doc(collectionRef, item.id));
  const CHUNK_SIZE = 400;
  // Order matters: nothing old is deleted until the new data and settings are saved.
  const written = [];
  let firstDeletes;
  try {
    for (let index = 0; index < added.length; index += CHUNK_SIZE) {
      const chunk = added.slice(index, index + CHUNK_SIZE);
      await commit(chunk.map((entry) => (batch) => batch.set(doc(collectionRef, entry.id), entry)));
      written.push(...chunk);
    }
    firstDeletes = existingEntries.slice(0, CHUNK_SIZE - 1);
    await commit([
      (batch) => batch.set(doc(collectionRef, "settings"), normalizeSettings(settings)),
      ...firstDeletes.map(remove),
    ]);
  } catch (error) {
    try {
      for (let index = 0; index < written.length; index += CHUNK_SIZE) {
        await commit(written.slice(index, index + CHUNK_SIZE).map(remove));
      }
    } catch (cleanupError) {
      throw new Error("Restore failed. Your old data is safe, but some copied entries remain.", { cause: cleanupError });
    }
    throw new Error("Restore failed. Your data was not changed.", { cause: error });
  }
  try {
    for (let index = firstDeletes.length; index < existingEntries.length; index += CHUNK_SIZE) {
      await commit(existingEntries.slice(index, index + CHUNK_SIZE).map(remove));
    }
  } catch (error) {
    throw new Error("Backup restored, but some old entries remain. Restore the same file again.", { cause: error });
  }
}

export async function saveCategoryBudget(db, userId, category, amount, currency) {
  if (!CATEGORY_NAMES.includes(category) || !Number.isFinite(amount)
    || amount < 0 || amount > 1_000_000_000_000) {
    throw new Error("Category budget is invalid.");
  }
  await updateSettings(db, userId, (current) => {
    const budgets = { ...current.budgets };
    if (amount === 0) delete budgets[category];
    else budgets[category] = amount;
    return { ...current, budgets, budgetsCurrency: currency || current.budgetsCurrency || "PKR" };
  });
}
