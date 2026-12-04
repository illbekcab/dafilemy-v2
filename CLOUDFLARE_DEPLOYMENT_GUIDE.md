# Dafilemy — Cloudflare Workers & Frontend Deployment Guide

This guide walks you step-by-step through deploying **Dafilemy** (React 19 + Vite frontend, Hono API backend, Neon PostgreSQL + Prisma ORM, Cloudinary cold storage, Notes module, Automatic Session Timeout, and password-protected `SECURE FOLDER`) to **Cloudflare Workers**.

---

## Architecture on Cloudflare Workers

Dafilemy is pre-configured in `wrangler.jsonc` as a **single unified Cloudflare Worker with Static Assets** (`Option A`, recommended):

- **Frontend (React 19 + Vite)**: Built into `dist/` and served directly from Cloudflare's global edge CDN via `ASSETS` with `"not_found_handling": "single-page-application"`.
- **Backend API (Hono at `src/worker/index.ts`)**: Guaranteed to intercept every `/api/*` request first (`"run_worker_first": ["/api/*"]`), backed by Neon PostgreSQL via `@prisma/adapter-neon`.
- **Hot & Cold File Storage**: Files up to `HOT_CACHE_MAX_MB` (default 10 MB) are cached inline in PostgreSQL (`files.hotData BYTEA`) for fast edge previews; larger, `COLD`, and `ARCHIVED` files are physically stored in **Cloudinary** (`type=authenticated`) with signed delivery URLs.
- **Automated Daily Cooling & Token Cleanup**: Cloudflare Cron Trigger (`0 2 * * *`, 02:00 UTC daily) runs the cooling pass and cleans expired refresh/Secure Folder sessions.

If you prefer hosting the React frontend separately on **Cloudflare Pages** while pointing to the Worker API, follow **Option B** below.

---

## Prerequisites

1. **Node.js 20+** (or **Bun 1.2+**) installed locally.
2. A free **Cloudflare** account (`https://dash.cloudflare.com`) and Wrangler CLI (`npx wrangler login`).
3. A free **Neon PostgreSQL** database (`https://neon.tech`).
4. A free **Cloudinary** account (`https://cloudinary.com`) for cold/archived binary storage.

Install project dependencies if you haven't already:

```bash
npm install
```

---

## Step 1: Set Up Neon PostgreSQL & Deploy Prisma Schema

1. Create a new project in [Neon Console](https://console.neon.tech).
2. In **Connection Details**, copy BOTH PostgreSQL URLs:
   - **Pooled connection string** (`-pooler` in hostname, ending in `?sslmode=require`) → use as `DATABASE_URL`.
   - **Direct connection string** (no `-pooler` in hostname, ending in `?sslmode=require`) → use as `DIRECT_URL`.
3. Create a local `.env` file (never commit `.env` to Git) with those two URLs so Prisma CLI can run migrations:

```bash
DATABASE_URL="postgresql://USER:PASSWORD@ep-xxxx-pooler.REGION.aws.neon.tech/neondb?sslmode=require"
DIRECT_URL="postgresql://USER:PASSWORD@ep-xxxx.REGION.aws.neon.tech/neondb?sslmode=require"
```

4. Generate the Prisma client and apply all database migrations (including Notes, Notebooks, Tags, Pages, Revisions, PDF Annotations, Session Timeout, and `SECURE FOLDER` tables):

```bash
npm run prisma:generate
npm run prisma:migrate:deploy
```

Verify output shows all migrations applied cleanly with zero pending migrations.

---

## Step 2: Generate Secrets & Configure Cloudflare Worker Secrets

1. Authenticate Wrangler with your Cloudflare account:

```bash
npx wrangler login
```

2. Generate two independent 64-character cryptographic signing secrets (run locally and keep them private):

```bash
node -e "console.log('JWT_SECRET=' + require('crypto').randomBytes(32).toString('hex'))"
node -e "console.log('JWT_REFRESH_SECRET=' + require('crypto').randomBytes(32).toString('hex'))"
```

3. Upload all required secrets to Cloudflare Workers (encrypted at rest by Cloudflare — never stored in `wrangler.jsonc` or Git):

```bash
npx wrangler secret put DATABASE_URL
npx wrangler secret put JWT_SECRET
npx wrangler secret put JWT_REFRESH_SECRET
npx wrangler secret put CLOUDINARY_CLOUD_NAME
npx wrangler secret put CLOUDINARY_API_KEY
npx wrangler secret put CLOUDINARY_API_SECRET
```

> **Optional Master Password Secret**:
> - **Leave `MASTER_PASSWORD` unset** if you want to create your master vault password interactively through the first-run setup screen when you first open the deployed app (recommended for easy password rotation from Settings).
> - **Or set `MASTER_PASSWORD`** (`npx wrangler secret put MASTER_PASSWORD`) to lock the vault master password to an environment secret.

*(You can also view or update these anytime in **Cloudflare Dashboard → Workers & Pages → dafilemy → Settings → Variables and Secrets**.)*

---

## Step 3 (Option A — Recommended): Deploy Backend + Frontend Together on Cloudflare Workers

Because `wrangler.jsonc` already configures Static Assets (`./dist`), SPA fallback, and `"run_worker_first": ["/api/*"]`, **no CORS configuration or separate frontend host is needed**. Both the React UI and `/api/*` run on the same origin, which also gives the strongest browser cookie and CSRF security.

1. Run a local typecheck and production bundle check first:

```bash
npm run lint
npm run prisma:generate
npm run build
```

2. Deploy both the built React frontend (`dist/`) and the Hono Worker (`src/worker/index.ts`) in one command:

```bash
npm run deploy:cf
```

3. Wrangler will output your live Workers URL, e.g.:
   `https://dafilemy.<your-subdomain>.workers.dev`

4. **(Optional) Attach a Custom Domain**:
   - Open **Cloudflare Dashboard → Workers & Pages → dafilemy → Settings → Domains & Routes → Add → Custom Domain**.
   - Enter your domain (e.g., `vault.yourdomain.com`). Cloudflare automatically provisions HTTPS certificates and enables HSTS.

---

## Step 4 (Option B — Alternative): Host the Frontend Separately on Cloudflare Pages

Only use this option if you specifically want the React SPA deployed on a separate Cloudflare Pages project (`https://app.yourdomain.com`) calling your Worker API (`https://api.yourdomain.com` or `https://dafilemy.<subdomain>.workers.dev`).

### 4.1 Allow Your Frontend Origin on the Worker
Set `ALLOWED_ORIGINS` as a Worker variable or secret (comma-separated, **no trailing slash**):

```bash
npx wrangler secret put ALLOWED_ORIGINS
# Enter: https://app.yourdomain.com
```

Dafilemy strictly validates `Origin` against this allowlist (never wildcard `*`) and enables credentialed cross-origin requests only for listed origins.

### 4.2 Build & Deploy the Frontend on Cloudflare Pages
1. In **Cloudflare Dashboard → Workers & Pages → Create → Pages → Connect to Git** (or deploy via `npx wrangler pages deploy dist`).
2. Configure the build settings:
   - **Framework preset**: `Vite`
   - **Build command**: `npm run build`
   - **Build output directory**: `dist`
3. Add the environment variable under **Settings → Environment variables (Production)**:
   - `VITE_API_BASE_URL` = `https://dafilemy.<your-subdomain>.workers.dev` *(or your custom Worker API domain, no trailing slash)*
4. Add a `_redirects` file in `public/` (only if using Pages without `_routes.json`) or rely on Cloudflare Pages' automatic SPA fallback when `index.html` is present at root.
5. Trigger a build/redeploy so Vite embeds `VITE_API_BASE_URL` into the frontend bundle.

---

## Step 5: Post-Deployment Verification Checklist

After deploying, verify every layer of the live application:

1. **API Health Check**:
   Visit `https://<your-worker-url>/api/health` and confirm:
   ```json
   {
     "status": "healthy",
     "runtime": "cloudflare-workers",
     "database": "postgres-prisma",
     "storage": "postgres-hot+cloudinary-cold"
   }
   ```
2. **First-Run Vault Lock**:
   Open `https://<your-worker-url>/` and immediately set your strong master password (or sign in with `MASTER_PASSWORD` if configured).
3. **Configure `SECURE FOLDER`**:
   Click **`SECURE FOLDER`** in the left sidebar and set a **separate strong password** (must differ from your main Dafilemy password). Verify that uploading or moving files inside `SECURE FOLDER` works while unlocked and blocks access once locked.
4. **Verify Automatic Session Timeout**:
   Open **Settings → Security**, review your inactivity timeout (default **15 minutes**, selectable 5–60 min), optional **Log out on browser close**, and Secure Folder auto-lock timer (default **5 minutes**).
5. **Verify Notes, Handwriting & PDF Annotation**:
   Open **Notes** from the sidebar, create a mixed text/handwriting note, confirm autosave reaches **Saved**, and open any uploaded PDF in the viewer to test **Annotate PDF** (original PDF remains untouched).
6. **Verify Daily Cron Trigger**:
   In **Cloudflare Dashboard → Workers & Pages → dafilemy → Settings → Triggers → Cron Triggers**, confirm `0 2 * * *` is active.

---

## Troubleshooting

| Symptom | Cause & Resolution |
|---|---|
| `503 DATABASE_URL secret is not configured` | Run `npx wrangler secret put DATABASE_URL` with your Neon **pooled** (`-pooler`) URL. |
| `503 JWT_SECRET and JWT_REFRESH_SECRET Worker secrets must be configured` | Run `npx wrangler secret put JWT_SECRET` and `npx wrangler secret put JWT_REFRESH_SECRET` (minimum 16 characters each; 64 hex chars recommended). |
| `403 Cross-site request blocked by CSRF protection` on split Pages deployment | Ensure `ALLOWED_ORIGINS` on the Worker matches your Pages URL exactly (scheme + host, no trailing slash) and `VITE_API_BASE_URL` is set when building the frontend. |
| Prisma table/column missing error on first request | Run `npm run prisma:migrate:deploy` locally with `DIRECT_URL` and `DATABASE_URL` pointing to your Neon database. |
| Cloudinary cold offload returns 502 | Double-check `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, and `CLOUDINARY_API_SECRET` secrets in Cloudflare Dashboard. |
