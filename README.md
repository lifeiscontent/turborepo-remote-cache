# Turborepo Remote Cache on Cloudflare Workers

This is a self-hosted Turborepo remote cache compatible with Cloudflare Workers + R2.

It implements the remote cache API endpoints used by Turborepo:

- `GET /v8/artifacts/status` (also `/artifacts/status`)
- `PUT /v8/artifacts/:hash` (also `/artifacts/:hash`)
- `HEAD /v8/artifacts/:hash` (also `/artifacts/:hash`)
- `GET /v8/artifacts/:hash` (also `/artifacts/:hash`)
- `POST /v8/artifacts` (artifact metadata query)
- `POST /v8/artifacts/events` (accepted as a compatibility no-op)
- `OPTIONS /v8/artifacts*` (preflight support, also `/artifacts*`)

## 1) Prerequisites

- Node.js 20+
- Cloudflare account
- `wrangler` authenticated (`wrangler login`)

## 2) Install

```bash
npm install
```

## 3) Create R2 bucket

```bash
wrangler r2 bucket create turbo-remote-cache
```

If you use a different bucket name, update `wrangler.toml`.

## 4) Configure bucket lifecycle retention (recommended)

Set an expiration policy so cache objects do not grow forever.

Default helper script (expires `artifacts/` after 30 days):

```bash
npm run r2:lifecycle:apply
```

Custom retention (example: 14 days):

```bash
RETENTION_DAYS=14 npm run r2:lifecycle:apply
```

List current lifecycle rules:

```bash
npm run r2:lifecycle:list
```

## 5) Configure auth token

Create `.dev.vars` for local dev:

```bash
TURBO_TOKEN=replace-with-strong-token
```

`TURBO_TOKEN` can also be a comma-separated list to allow multiple tokens.

For production:

```bash
wrangler secret put TURBO_TOKEN
```

## 6) Scope behavior

Artifact operations require an explicit scope query parameter:
- `teamId`
- `team` (Turbo CLI alias)
- `slug` (`teamSlug` alias is also accepted)

No global-scope fallback is used for artifact reads/writes.
`POST /artifacts/events` remains scope-agnostic and is accepted as a no-op endpoint.

## 7) Configure artifact signing (optional, parity with Turbo signatures)

If you enable signatures in `turbo.json`:

```json
{
  "remoteCache": {
    "signature": true
  }
}
```

Set the same signing secret on the Worker and every Turbo client/CI:

```bash
wrangler secret put TURBO_REMOTE_CACHE_SIGNATURE_KEY
```

The worker will:

- Verify `x-artifact-tag` on upload when provided
- Generate canonical `x-artifact-tag` using Turborepo-compatible HMAC-SHA256 payloads (`hash + teamId + body`)
- Return the tag on `GET`/`HEAD` and query responses

## 8) Run locally

```bash
npm run dev
```

By default, `wrangler dev` uses local/emulated R2 state. If you want local code execution with your real Cloudflare resources, use:

```bash
npm run dev -- --remote
```

## 9) Deploy

```bash
npm run deploy
```

After deploy, note your Worker URL:

```text
https://<worker-subdomain>.workers.dev
```

## 10) Connect Turborepo

Login manually and point Turbo at this cache server:

```bash
turbo login --manual
```

Use:

- API URL: `https://<worker-subdomain>.workers.dev`
- Token: the same `TURBO_TOKEN`

Then run with remote cache enabled:

```bash
turbo run build --cache=remote:rw
```

For cache separation, this worker uses scope as part of the R2 key prefix. Use `teamId`, or `team`/`slug`.

## 11) Environment variables reference

- `TURBO_TOKEN`:
  - Required
  - Bearer token(s), comma-separated
- `TURBO_REMOTE_CACHE_SIGNATURE_KEY`:
  - Optional signing key for `remoteCache.signature=true`
  - Used to verify/generate `x-artifact-tag`

## 12) Operational notes

- `CACHE_BUCKET` is required by this worker; it is assumed to exist and be bound.
- `GET /artifacts/status` always returns `{\"status\":\"enabled\"}` for Turbo compatibility.
- Scope prefixes used in R2 keys:
  - `artifacts/team:<teamId>/`
  - `artifacts/slug:<slug>/`

## 13) Quick validation checklist

Use the deployed URL and token:

```bash
export TURBO_API=https://<worker-subdomain>.workers.dev
export TURBO_TOKEN=<token>
```

Basic health and status:

```bash
curl -i "$TURBO_API/health"
curl -i -H "Authorization: Bearer $TURBO_TOKEN" "$TURBO_API/v8/artifacts/status"
curl -i -H "Authorization: Bearer $TURBO_TOKEN" "$TURBO_API/v8/artifacts/status?teamId=<team-id>"
```

Run Turbo twice to verify restore behavior:

```bash
turbo run build --cache=remote:rw
turbo run build --cache=remote:rw
```

Second run should produce more cache hits and fewer uploads.

## API notes

- Uploaded artifact metadata is stored as R2 custom metadata:
  - `duration` from `x-artifact-duration`
  - `tag` from `x-artifact-tag` (optional)
- `POST /artifacts` returns per-hash metadata if present, `null` for cache miss, or an error object for invalid hash/lookup failure.
- `POST /artifacts/events` is a compatibility no-op and always returns `200` with `{}`.
