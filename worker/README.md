# bw-signup worker

Cloudflare Worker backing the landing-page **"Notify me"** signup form (`overrides/home.html`). It runs a double opt-in
waitlist: verify a Turnstile token, store a pending subscriber in D1, email a single-use magic link, and confirm the
subscriber when they click it.

This Worker deploys independently of the Zensical/GitHub Pages site — it is not part of `make build`.

## Endpoints

- `POST /subscribe` — body `{ "email", "turnstileToken" }`. Verifies Turnstile, upserts a pending subscriber, sends the
  magic link. Always returns the same generic `200` (no account enumeration).
- `GET /verify?token=…` — confirms the subscriber (single-use), then `302` redirects to `…/?confirmed=1#signup` (or
  `=already|expired|invalid`).
- `GET /health` — `200 {"ok":true}`.

## Architecture

- **Storage:** Cloudflare D1 (`migrations/0001_init.sql`).
- **Bot protection:** Cloudflare Turnstile (server-side `siteverify`).
- **Email:** Resend (`EMAIL_PROVIDER=resend`), called over HTTPS.
- **Tokens:** 256-bit opaque, emailed raw, stored only as a SHA-256 hash, 24h single-use.

## Prerequisites

1. Cloudflare account and the Wrangler CLI (`npx wrangler login`).
2. A D1 database — see setup below.
3. A Turnstile site (gives a public **site key** for the form and a **secret key** for this Worker).
4. A Resend account with a verified sending domain and an API key.

## Setup

Install dependencies and create the database:

```sh
npm install
npx wrangler d1 create bw-signup
```

Copy the printed `database_id` into `wrangler.toml`, then apply the schema:

```sh
npm run migrate:local   # local dev database
npm run migrate:remote  # production database
```

Set the secrets (never commit these):

```sh
npx wrangler secret put TURNSTILE_SECRET
npx wrangler secret put RESEND_API_KEY
```

Review the public values in `wrangler.toml` (`ALLOWED_ORIGIN`, `SITE_URL`, `FROM_EMAIL`). The Turnstile **site key** and
this Worker's URL are configured on the front end in `overrides/home.html`, not here.

## Local development

```sh
npm run dev
```

Use the Turnstile **test keys** for deterministic runs (no real challenge):

- Always passes: site `1x00000000000000000000AA`, secret `1x0000000000000000000000000000000AA`.
- Always fails: site `2x00000000000000000000AB`, secret `2x0000000000000000000000000000000AA`.

Exercise the endpoint and inspect the database:

```sh
curl -X POST http://localhost:8787/subscribe \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","turnstileToken":"test"}'

npx wrangler d1 execute bw-signup --local \
  --command "SELECT email, status FROM subscribers"
```

## Deploy

The branded `api.bitwisemedia.uk` route in `wrangler.toml` requires the `bitwisemedia.uk` zone to be on Cloudflare.
Until then, comment that `routes` line out and use the `*.workers.dev` URL.

```sh
npm run deploy
```

CI deploys automatically on pushes to `main` that touch `worker/**` — see `.github/workflows/worker-deploy.yaml`. It
needs the repo secrets `CLOUDFLARE_API_TOKEN` (scoped to Workers Scripts + D1) and `CLOUDFLARE_ACCOUNT_ID`.
