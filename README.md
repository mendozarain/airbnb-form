# Cozy Davao D-714

Guest registration and PMO submission app for Cozy Davao D-714 (Matina Enclaves, Building D, Unit 714).

## Architecture

```text
Browser
  -> Firebase Hosting (React + Vite static site at https://cozy-d714.web.app)
       -> /api/** rewrite
            -> Cloud Run: cozy-api (Hono API + Hostex webhooks + job dispatcher)
                 -> Cloud Firestore (bookings, invites, submissions, webhookEvents, settings, audit)
                 -> Cloud Storage (cozy-d714-uploads: guest IDs, entrance pass screenshots, Google session)
                 -> Cloud Tasks (cozy-jobs -> cozy-api; cozy-browser-jobs -> cozy-browser-worker)
                 -> Cloud Run: cozy-browser-worker (Playwright / Google Form PMO submission)
                 <- Cloud Scheduler (07:00 / 12:00 / 20:00 Asia/Manila hostex-reconcile; daily cleanup)
                 -> Vertex AI Gemini (gemini-3.1-flash-lite ID review)
                 -> AgentMail (guest entrance pass emails)
                 -> Hostex v3 API (reservation sync, webhooks, guest chat)
```

Everything runs in GCP project `cozy-d714` (`asia-southeast1`) and scales to zero when idle.

## Folders

- `frontend/`: React, Vite, Tailwind, and shadcn/ui screens.
- `backend/`: Hono API, Firestore repositories, Hostex integration, AI ID review, and Playwright PMO worker.
- `shared/`: Shared Zod schemas and TypeScript domain contracts.
- `gcp/`: Cloud Build configs, Cloud Run service manifests (`cozy-api.yaml`, `cozy-browser-worker.yaml`), and `deploy.sh`.

## Local Setup

Requirements: Node.js 22 and npm.

```bash
npm install
cp backend/.env.example backend/.env
npm run dev:api
npm run dev:frontend
```

Open `http://localhost:5173`. Vite proxies `/api` to the backend.

Useful checks:

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

## Authentication

Admin endpoints (`/api/admin/*`) are protected by Firebase Auth (Google Sign-In / email allowlist via `ADMIN_EMAILS`). Internal worker/scheduler endpoints (`/internal/jobs`) require Cloud Tasks / Cloud Scheduler OIDC tokens matching `GCP_TASKS_INVOKER_SA`.

## Deployment

Prerequisites: `gcloud` CLI authenticated to project `cozy-d714` and Firebase CLI (`npx firebase-tools`).

```bash
bash gcp/deploy.sh
```

This builds `cozy/api` and `cozy/worker` images on Cloud Build, deploys both Cloud Run services in `asia-southeast1`, builds the frontend, and deploys Firebase Hosting + Firestore rules and indexes to `https://cozy-d714.web.app`.

## Google Session & Automatic Recovery

Capture a fresh Google browser session locally if needed:

```bash
GOOGLE_FORM_URL='https://docs.google.com/forms/d/e/your-form-id/viewform' GOOGLE_CHROME_PROFILE='Default' npm run capture:google --workspace backend
```

Upload the resulting `backend/google-storage-state.json` in Admin Settings. Automatic session recovery via Browser Use Cloud + 1Password is configured in `gcp/cozy-api.yaml` and `gcp/cozy-browser-worker.yaml` and can be toggled in Admin Settings.
