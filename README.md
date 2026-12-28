# My Kharcha

A production-oriented expense, account, and loan tracker PWA backed by Firebase.

## Project structure

```text
index.html          Application shell
src/main.js         Application logic and Firebase integration
src/styles.css      Responsive and theme styles
src/firebase-config.js  Public Firebase web configuration
public/             PWA manifest, icons, and service worker
firestore.rules     User-scoped Firestore authorization
dist/               Generated production build
```

## Local development

```bash
npm install
npm run dev
```

## Firebase setup

1. Create a Firebase project.
2. Enable Authentication > Email/Password.
3. Create a Firestore database in production mode.
4. Paste `firestore.rules` into Firestore Rules and publish it.
5. Add your web app and update `src/firebase-config.js`.

Firebase web API keys are not secrets. The Firestore rules are the authorization boundary.

## Production build

```bash
npm run build
npm run preview
```

Deploy the contents of `dist/` to a static host. Configure the host to serve `index.html` for navigation routes and enable HTTPS.

## GitHub Pages

GitHub Pages project-site URLs include a repository subpath. Before building, set Vite's `base` in `vite.config.js` to `/your-repository-name/`, or deploy from a custom domain at `/`.
