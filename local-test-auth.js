let listeners = [];
const savedUser = () => localStorage.getItem("kharcha-local-test-auth") === "yes"
  ? { uid: "local-test-user", email: "tester@example.test", providerData: [{ providerId: "password" }] }
  : null;
let user = savedUser();

const notify = () => listeners.forEach((listener) => listener(user));
export const auth = {};
export const app = {};
export function getAuth() { return auth; }
export async function getDatabase() { return {}; }
export function onAuthStateChanged(_auth, listener) {
  listeners.push(listener);
  queueMicrotask(() => listener(user));
  return () => { listeners = listeners.filter((item) => item !== listener); };
}
export async function signInWithEmailAndPassword(_auth, email, password) {
  if (!email || password !== "correct-horse") throw Object.assign(new Error("Invalid credentials"), { code: "auth/invalid-credential" });
  user = { uid: "local-test-user", email, providerData: [{ providerId: "password" }] };
  localStorage.setItem("kharcha-local-test-auth", "yes");
  notify();
  return { user };
}
export async function createUserWithEmailAndPassword(_auth, email, password) {
  return signInWithEmailAndPassword(_auth, email, password);
}
export async function sendEmailVerification() {}
export async function sendPasswordResetEmail() {}
export async function signOut() {
  user = null;
  localStorage.removeItem("kharcha-local-test-auth");
  notify();
}
export class GoogleAuthProvider {}
export async function signInWithPopup() { throw Object.assign(new Error("Blocked"), { code: "auth/popup-blocked" }); }
export class EmailAuthProvider { static credential(email, password) { return { email, password }; } }
export async function reauthenticateWithCredential(_user, credential) {
  if (credential.password !== "correct-horse") throw new Error("Invalid credentials");
}
export async function reauthenticateWithPopup() {}
