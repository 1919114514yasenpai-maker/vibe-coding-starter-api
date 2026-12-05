# vibe-coding-starter-api

A single-file Node.js starter API that collects usage limits and current
usage across five services — Google AI Studio (Gemini), Firebase, GitHub,
Cloudflare Workers, and Google Cloud — and serves them as JSON plus a small
built-in dashboard.

Zero dependencies: only Node.js 18+ built-ins (`fetch`, `http`). No
`npm install` needed.

## Quick start

```bash
node usage-collector-api.js
# Dashboard: http://localhost:8787
# JSON:      http://localhost:8787/api/usage
```

One-shot mode:

```bash
node usage-collector-api.js --once
node usage-collector-api.js --once github
node usage-collector-api.js --check   # show what is configured, without fetching
```

Set `GOOGLE_APPLICATION_CREDENTIALS` to a service-account JSON path and
the collector refreshes its Google access token automatically (JWT, RS256).
The service account only needs read-only roles (`monitoring.viewer` +
`cloudquotas.viewer`).

## Endpoints

| Route | Description |
| --- | --- |
| `GET /` | Dashboard (auto-refreshes every 60 seconds) |
| `GET /api/health` | Liveness check and which services are configured |
| `GET /api/config` | What is configured, and hints for what is missing (no secrets returned) |
| `GET /api/history` | Recent collection results, for trend views |
| `GET /api/usage` | All services (`?fresh=1` bypasses the 5-minute cache) |
| `GET /api/usage/:service` | One service: `aistudio`, `firebase`, `github`, `cloudflare`, `gcp` |

Each service returns `{ service, label, status, collectedAt, metrics[], links[], note }`.
A metric is `{ id, label, used, limit, unit, percent, resetAt }`.
`used` is `null` when the upstream API does not expose that number — the
collector never invents usage figures.

## Configuration

Set only the environment variables for the services you use. A service
without credentials returns `status: "not_configured"` instead of failing
the whole response.

| Variable | Purpose |
| --- | --- |
| `PORT` | Listen port (default `8787`) |
| `CACHE_TTL_SEC` | Cache TTL in seconds (default `300`) |
| `GITHUB_TOKEN` | GitHub token (read-only is enough) |
| `GITHUB_OWNER` | GitHub user/org, for Actions minutes |
| `CLOUDFLARE_API_TOKEN` | Token with Workers Scripts:Read + Analytics:Read |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account ID |
| `GOOGLE_ACCESS_TOKEN` | Short-lived token, e.g. `gcloud auth print-access-token` |
| `GCP_PROJECT_ID` | Google Cloud / Firebase project ID |
| `GEMINI_API_KEY` | AI Studio API key (model-list check only) |

Never commit real tokens or keys. Use environment variables or a local
`.env` file that is not checked in.

## What each service returns

- **GitHub** — REST / Search / GraphQL rate limits from `GET /rate_limit`,
  plus Actions minutes for the month when a token and owner are set.
- **Cloudflare Workers** — Today's requests and errors per Worker, from the
  GraphQL Analytics API. The 100,000 requests/day figure is the free-plan
  reference limit; paid plans differ.
- **Google AI Studio / Gemini** — Quota *limits* from the Cloud Quotas API,
  plus actual request counts from the Cloud Monitoring API
  (`serviceruntime.googleapis.com/quota/allocation/usage`).
- **Firebase** — Quota limits for Firestore and Hosting from the Cloud
  Quotas API, plus actual Firestore read/write/delete counts for the last
  24 hours from Cloud Monitoring.
- **Google Cloud** — The number of enabled API services in the project.
  Billing amounts are intentionally not included: there is no real-time
  billing API, the supported route is a BigQuery billing export.

The server sends CORS headers (`Access-Control-Allow-Origin: *`) on
`/api/*`, so the usage dashboard can fetch it from another origin, for
example `http://localhost:8787/api/usage`.

## Known limits

- The Cloudflare free-plan limit is a reference value; check your own plan.
- Quotas change over time. The limits shown by the upstream APIs are the
  source of truth, not this README.

## License

Licensed under the MIT License. See `LICENSE` for the full text.
