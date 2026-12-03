# Dafilemy — Cloudflare Workers + Neon PostgreSQL (Prisma) + Cloudinary Cooling Guide

## Architecture Overview

1. **Fast Hot Access (`POSTGRES_HOT`)**:
   - Files up to `HOT_CACHE_MAX_MB` (default **10 MB**) are stored inline inside PostgreSQL (`files.hotData BYTEA`) via Prisma ORM + `@prisma/adapter-neon`.
   - Opening a file in the native preview serves bytes directly from PostgreSQL with HTTP `Range` support for instant low-latency rendering.
   - Larger files (`> HOT_CACHE_MAX_MB`, up to `MAX_FILE_MB`) upload directly to Cloudinary authenticated storage.

2. **Physical Cooling Offload (`CLOUDINARY`)**:
   - When a file cools to `COLD` (past `COOLING_DAYS`) or is `ARCHIVED` — either manually via **"Cool to Cloudinary"** / **"Run Cooling Pass"** or automatically via the Cloudflare Cron Trigger (`0 2 * * *`) — the Worker uploads `hotData` to Cloudinary (`type=authenticated`), verifies Cloudinary's SHA-1 signature, switches `storageProvider = CLOUDINARY`, and nulls `hotData` in PostgreSQL to reclaim hot database space.
   - Clicking **"Warm to Hot"** or **"Restore to Hot"** downloads the file back into PostgreSQL `hotData` and removes the cold Cloudinary copy.

---

## Step 1: Provision Neon PostgreSQL & Run Prisma Migration

1. Create a free PostgreSQL database on [Neon](https://neon.tech).
2. Copy both connection strings:
   - `DATABASE_URL` — **Pooled** connection string (`-pooler` hostname with `?sslmode=require`)
   - `DIRECT_URL` — **Direct** connection string (non-pooler hostname with `?sslmode=require`)
3. Set them locally in `.env` (never commit `.env`), then deploy the schema:

```bash
npm run prisma:generate
npm run prisma:migrate:deploy
```

---

## Step 2: Configure Cloudflare Worker Secrets

Authenticate Wrangler (`npx wrangler login`) and store secrets securely on Cloudflare:

```bash
npx wrangler secret put DATABASE_URL
npx wrangler secret put JWT_SECRET
npx wrangler secret put JWT_REFRESH_SECRET
npx wrangler secret put CLOUDINARY_CLOUD_NAME
npx wrangler secret put CLOUDINARY_API_KEY
npx wrangler secret put CLOUDINARY_API_SECRET
```

Optional: Set `MASTER_PASSWORD` via `npx wrangler secret put MASTER_PASSWORD` if you prefer an environment-locked master password instead of first-run vault setup.

---

## Step 3: Build & Deploy to Cloudflare Workers

```bash
npm run deploy:cf
```

This runs `npx prisma generate`, builds the React 19 frontend into `dist/` (served via Cloudflare Workers Static Assets configured in `wrangler.jsonc`), and deploys `src/worker/index.ts` along with the daily `0 2 * * *` cooling Cron Trigger.
