import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const root = fileURLToPath(new URL(".", import.meta.url));
export default defineConfig({
  resolve: { alias: [
    { find: "firebase/auth", replacement: `${root}local-test-auth.js` },
    { find: "./firebase-client.js", replacement: `${root}local-test-client.js` },
    { find: "./firestore-repository.js", replacement: `${root}local-test-repository.js` },
  ] },
});
