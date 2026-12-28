# My Kharcha
Expense tracker PWA (HTML, JavaScript, Firebase).

## Firebase (console.firebase.google.com)
1. Create a project (free Spark plan).
2. Authentication > Sign-in method > enable Email/Password.
3. Firestore Database > Create database > production mode.
4. Firestore > Rules: paste `firestore.rules`, then Publish.
5. Project settings > Your apps > Web: copy the config values into `firebase-config.js`.

## GitHub Pages
1. Create a public repository and upload all these files to its root.
2. Settings > Pages > Deploy from a branch > main, / (root).
3. Open the link in Chrome, create your account, then menu > Install app (or Add to Home screen).

## Updating
Edit, then `git add . && git commit -m "Update" && git push`. Reopen the app after a few minutes.
