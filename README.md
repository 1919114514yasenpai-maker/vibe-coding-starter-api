# vibe-coding-starter-api

A single-file Node.js starter API that collects usage limits and current
usage across five services — Google AI Studio (Gemini), Firebase, GitHub,
Cloudflare Workers, and Google Cloud — and serves them as JSON plus a small
built-in dashboard.

Zero dependencies: only Node.js 18+ built-ins (`fetch`, `http`). No
`npm install` needed.

## 使い方（日本語）

5つのサービス（Google AI Studio / Gemini、Firebase、GitHub、Cloudflare
Workers、Google Cloud）の利用枠と今の利用量を集めて、JSONと小さな
ダッシュボードで返す、1ファイルだけの Node.js API です。依存パッケージは
ありません。Node.js 18以上があれば `npm install` なしで動きます。

### 動かし方

```bash
node usage-collector-api.js
# ダッシュボード: http://localhost:8787
# JSON:         http://localhost:8787/api/usage
```

1回だけ取得して終わる場合:

```bash
node usage-collector-api.js --once
node usage-collector-api.js --once github
node usage-collector-api.js --check   # 取得せずに、設定状況だけ表示
```

### エンドポイント

| ルート | 内容 |
| --- | --- |
| `GET /` | ダッシュボード（60秒ごとに自動更新） |
| `GET /api/health` | 生存確認と、設定済みのサービス一覧 |
| `GET /api/config` | 設定状況と、足りないもののヒント（秘密情報は返しません） |
| `GET /api/history` | 直近の収集結果（推移表示用） |
| `GET /api/usage` | 全サービス（`?fresh=1` で5分キャッシュを無視） |
| `GET /api/usage/:service` | 1サービスだけ：`aistudio`、`firebase`、`github`、`cloudflare`、`gcp` |

各サービスは `{ service, label, status, collectedAt, metrics[], links[], note }`
を返します。メトリクスは `{ id, label, used, limit, unit, percent, resetAt }`
で、`used` が `null` のときは元のAPIがその数値を出していないという意味です。
利用量を推測で埋めることはしません。

### 設定

使いたいサービス分の環境変数だけ設定してください。設定していないサービスは
全体を止めずに `status: "not_configured"` で返ります。`.env.example` を
コピーして `.env` を作ると楽です。

| 変数 | 内容 |
| --- | --- |
| `PORT` | 待受ポート（既定 `8787`） |
| `CACHE_TTL_SEC` | キャッシュの秒数（既定 `300`） |
| `GITHUB_TOKEN` | GitHubトークン（読み取り専用でOK） |
| `GITHUB_OWNER` | GitHubのユーザー名／組織名（Actions分数用） |
| `CLOUDFLARE_API_TOKEN` | Workers Scripts:Read + Analytics:Read 権限のトークン |
| `CLOUDFLARE_ACCOUNT_ID` | CloudflareのアカウントID |
| `GOOGLE_ACCESS_TOKEN` | 短命なトークン（例：`gcloud auth print-access-token`） |
| `GCP_PROJECT_ID` | Google Cloud / Firebase のプロジェクトID |
| `GEMINI_API_KEY` | AI StudioのAPIキー（モデル一覧の確認用のみ） |
| `GOOGLE_APPLICATION_CREDENTIALS` | サービスアカウントJSONへのパス |

`GOOGLE_APPLICATION_CREDENTIALS` にサービスアカウントJSONのパスを指定すると、
アクセストークンを自動で取得・更新します（JWT、RS256）。権限は読み取り専用
（`monitoring.viewer` + `cloudquotas.viewer`）で十分です。

トークンや鍵をリポジトリに入れてはいけません。環境変数か、コミットしない
ローカルの `.env` ファイルで渡してください。

### サービスごとの取得内容

- **GitHub** — `GET /rate_limit` からREST / Search / GraphQLの制限。トークンと
  オーナーを設定すると当月のActions分数も取れます。
- **Cloudflare Workers** — GraphQL Analytics APIから、今日のリクエスト数と
  エラー数をWorkerごとに取得します。1日100,000リクエストは無料プランの目安で、
  有料プランでは変わります。
- **Google AI Studio / Gemini** — Cloud Quotas APIから枠の上限、Cloud
  Monitoring APIから実際のリクエスト数を取得します。対象モデルは
  Gemini 4 Hydrogen と Gemini 3.5 Flash-Lite の2つだけです。
- **Firebase** — Cloud Quotas APIからFirestoreとHostingの枠の上限、Cloud
  Monitoring APIから直近24時間のFirestore読み取り・書き込み・削除数を取得します。
- **Google Cloud** — プロジェクトで有効なAPIサービスの数。課金額は意図的に
  含めていません。リアルタイムの課金APIはなく、正規の方法はBigQueryへの課金
  エクスポートです。

サーバーは `/api/*` にCORSヘッダー（`Access-Control-Allow-Origin: *`）を
付けるので、利用量ダッシュボードなど別オリジンからも呼べます（例：
`http://localhost:8787/api/usage`）。

### 注意点

- Cloudflareの無料枠の数値は目安です。自分のプランを確認してください。
- 枠の上限は変わることがあります。元のAPIが返す数値が正しいものとして扱って
  ください。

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
  Only two models are tracked: Gemini 4 Hydrogen and Gemini 3.5 Flash-Lite.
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
