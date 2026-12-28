# My Kharcha

An offline-friendly expense, account, and loan tracker PWA backed by Firebase.

## Project structure

```text
index.html                 App shell
src/main.js                UI and application flows
src/data-model.js          Validation and pure money calculations
src/firestore-repository.js Firebase data operations
src/firebase-client.js     Firebase initialization
src/styles.css             Responsive styles
public/                    PWA manifest, icons, and service worker
tests/                     Model and Firestore rules tests
e2e/                       Playwright browser smoke tests
firestore.rules            User-scoped database validation
```

## Local development

```bash
npm ci
npm run dev
```

## Firebase setup

1. Enable Authentication > Email/Password and Firestore.
2. Add the deployed domains under Authentication > Settings > Authorized domains.
3. Configure `src/firebase-config.js` with the Firebase web app settings. These browser values are public; Firestore rules enforce access.
4. Publish rules with `npx firebase deploy --only firestore:rules` after selecting your Firebase project.
5. In Authentication settings, configure the email action templates and sender details for verification and password reset.

Firestore data is scoped to the signed-in user and checked for allowed fields and transaction values. The Firestore SDK is loaded only after authentication. Never deploy with permissive rules.

## Production and Vercel

```bash
npm run build
npm run preview
```

Vercel should use the Vite preset, `npm run build`, and `dist` as the output directory. Connect the Git repository in Vercel to get automatic preview deployments for pull requests and production deployment from the selected production branch. HTTPS is required for PWA installation and service workers.

The service worker cache is versioned from the production asset names and removes previous Kharcha caches after an update. Firestore local persistence synchronizes pending writes when connectivity returns; account settings and backup restoration require a connection.

## Data backup and privacy

- **Export backup** downloads a versioned JSON copy of accounts, budgets, and entries.
- **Restore backup** replaces current app data after confirmation. Export first. Restore is limited to 240 imported entries and the Firestore 500-write atomic batch maximum.
- Analytics and error reporting are separate and disabled until a user opts in on the device. Consent is stored locally, not in the cloud.
- Optional Sentry browser error monitoring is available only when `VITE_SENTRY_DSN` is configured and the user opts in separately. Do not put secret credentials in a `VITE_` variable.

## Quality checks

```bash
npm run lint
npm test
npm run build
npx playwright install chromium
npm run test:e2e
npx firebase emulators:exec --project demo-kharcha --only firestore "npm run test:rules"
```

The Firestore emulator requires JDK 25 for the current Firebase CLI. GitHub Actions installs it and runs lint, unit tests, the production build, browser smoke tests, and Firestore rules tests for pushes to `main` and pull requests. Vercel remains responsible for deployment through its Git integration.
