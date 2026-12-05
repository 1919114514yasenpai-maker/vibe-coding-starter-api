/**
 * Usage Collector API — 利用量・制限ダッシュボード用コレクター
 * ------------------------------------------------------------------
 * 対象: Google AI Studio (Gemini) / Firebase / GitHub / Cloudflare Workers / Google Cloud
 *
 * 使い方:
 *   1) 下の「必要な環境変数」を .env や環境変数にセット
 *   2) node usage-collector-api.js            → http://localhost:8787 でダッシュボード + API
 *      node usage-collector-api.js --once     → 1回だけ取得して JSON を標準出力して終了
 *      node usage-collector-api.js --once github  → そのサービスだけ
 *
 * 必要な環境変数 (使いたいものだけでOK / 未設定のサービスは not_configured で返る):
 *   PORT=8787
 *   CACHE_TTL_SEC=300
 *
 *   GITHUB_TOKEN=ghp_...                       GitHub Personal Access Token (read-onlyでOK)
 *   GITHUB_OWNER=your-github-username      Actions分数を見たい owner (任意)
 *
 *   CLOUDFLARE_API_TOKEN=...                   Account.Workers Scripts:Read + Analytics:Read
 *   CLOUDFLARE_ACCOUNT_ID=...
 *
 *   GOOGLE_ACCESS_TOKEN=ya29....               gcloud auth print-access-token の出力 (期限短い)
 *   GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json  ※将来拡張用に予約
 *   GCP_PROJECT_ID=your-gcp-project-id              Firebase / GCP 共通プロジェクト
 *   GEMINI_API_KEY=AIza...                     AI Studio キー (モデル一覧の疎通確認用)
 *
 * 設計:
 *   - 依存ゼロ: Node.js 18+ の標準 fetch / http のみ。npm install 不要。
 *   - 全サービス並列取得 + TTLキャッシュ。1つ失敗しても他は返す (partial failure OK)。
 *   - 正規化フォーマット: { service, label, status, collectedAt, metrics[], links[], note }
 *     metrics[]: { id, label, used, limit, unit, percent, resetAt }
 *   - 数値は「公式APIが返したものだけ」を入れる。取れない項目は推測で埋めず null + note で返す。
 *
 * エンドポイント:
 *   GET /                 ダッシュボード (HTML, 60秒自動更新)
 *   GET /api/health       死活監視
 *   GET /api/usage        全サービス ( ?fresh=1 でキャッシュ無視 )
 *   GET /api/usage/:id    個別: aistudio | firebase | github | cloudflare | gcp
 */

'use strict';

const http = require('node:http');

// ---------- 設定 ----------
const PORT = Number(process.env.PORT || 8787);
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_SEC || 300) * 1000;
const TIMEOUT_MS = 15000;

const CFG = {
  githubToken: process.env.GITHUB_TOKEN || '',
  githubOwner: process.env.GITHUB_OWNER || '',
  cfToken: process.env.CLOUDFLARE_API_TOKEN || '',
  cfAccountId: process.env.CLOUDFLARE_ACCOUNT_ID || '',
  googleToken: process.env.GOOGLE_ACCESS_TOKEN || '',
  gcpProject: process.env.GCP_PROJECT_ID || '',
  geminiKey: process.env.GEMINI_API_KEY || '',
};

// ---------- 小物 ----------
async function fetchJSON(url, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal, headers: { 'User-Agent': 'usage-collector-api/1.0', ...(opts.headers || {}) } });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* keep null */ }
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(json && (json.message || JSON.stringify(json).slice(0, 200))) || text.slice(0, 200)}`);
    return json;
  } finally { clearTimeout(t); }
}
const pct = (used, limit) => (used == null || !limit) ? null : Math.round((used / limit) * 1000) / 10;
const metric = (id, label, used, limit, unit, resetAt = null) =>
  ({ id, label, used: used ?? null, limit: limit ?? null, unit, percent: pct(used, limit), resetAt });
const base = (service, label) => ({ service, label, status: 'ok', collectedAt: new Date().toISOString(), metrics: [], links: [], note: null });
const notConfigured = (service, label, note) => ({ ...base(service, label), status: 'not_configured', note });
const failed = (service, label, err, keep) => ({ ...base(service, label), ...(keep||{}), status: 'error', note: String(err.message || err) });

// ---------- GitHub ----------
// 公式: GET /rate_limit (認証なしでも可・トークンで上限UP), GET /users/:owner/settings/billing/actions (要権限)
async function collectGitHub() {
  const out = base('github', 'GitHub');
  out.links = [{ label: 'Rate limit docs', url: 'https://docs.github.com/en/rest/rate-limit' }, { label: 'Billing', url: 'https://github.com/settings/billing' }];
  try {
    const h = CFG.githubToken ? { Authorization: `Bearer ${CFG.githubToken}` } : {};
    const rl = await fetchJSON('https://api.github.com/rate_limit', { headers: h });
    const r = rl.resources || {};
    if (r.core) out.metrics.push(metric('core', 'REST API (core)', r.core.limit - r.core.remaining, r.core.limit, 'req/h', new Date(r.core.reset * 1000).toISOString()));
    if (r.search) out.metrics.push(metric('search', 'Search API', r.search.limit - r.search.remaining, r.search.limit, 'req/min', new Date(r.search.reset * 1000).toISOString()));
    if (r.graphql) out.metrics.push(metric('graphql', 'GraphQL API', r.graphql.limit - r.graphql.remaining, r.graphql.limit, 'points/h', new Date(r.graphql.reset * 1000).toISOString()));
    if (CFG.githubToken && CFG.githubOwner) {
      try {
        const b = await fetchJSON(`https://api.github.com/users/${encodeURIComponent(CFG.githubOwner)}/settings/billing/actions`, { headers: h });
        out.metrics.push(metric('actions', 'Actions 分数 (当月)', b.total_minutes_used, b.included_minutes, 'min'));
      } catch (e) { out.note = `Actions分数は取得不可 (権限不足の可能性): ${e.message}`; }
    } else if (!CFG.githubToken) {
      out.note = 'GITHUB_TOKEN 未設定のため rate_limit のみ (上限は未認証枠)。Actions分数にはトークン+ GITHUB_OWNER が必要。';
    }
    return out;
  } catch (e) { return failed('github', 'GitHub', e, out); }
}

// ---------- Cloudflare Workers ----------
// 公式: GraphQL Analytics API workersInvocationsAdaptive (当日のリクエスト数/エラー数)
async function collectCloudflare() {
  if (!CFG.cfToken || !CFG.cfAccountId) return notConfigured('cloudflare', 'Cloudflare Workers', 'CLOUDFLARE_API_TOKEN と CLOUDFLARE_ACCOUNT_ID を設定してください。');
  const out = base('cloudflare', 'Cloudflare Workers');
  out.links = [{ label: 'Workers Analytics', url: 'https://dash.cloudflare.com/?to=/:account/workers-and-pages' }, { label: 'Workers Limits', url: 'https://developers.cloudflare.com/workers/platform/limits/' }];
  try {
    const today = new Date().toISOString().slice(0, 10);
    const query = `query{viewer{accounts(filter:{accountTag:"${CFG.cfAccountId}"}){workersInvocationsAdaptive(limit:100,filter:{date:"${today}"}){sum{requests errors subrequests} dimensions{scriptName}}}}}`;
    const j = await fetchJSON('https://api.cloudflare.com/client/v4/graphql', { method: 'POST', headers: { Authorization: `Bearer ${CFG.cfToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) });
    if (j.errors?.length) throw new Error(j.errors[0].message);
    const rows = j.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive || [];
    const req = rows.reduce((a, r) => a + (r.sum.requests || 0), 0);
    const err = rows.reduce((a, r) => a + (r.sum.errors || 0), 0);
    // 無料枠の目安 100,000 req/日 (プランで変わるため limit は参考値として note 明記)
    out.metrics.push(metric('requests_today', `Workers リクエスト (本日 ${today})`, req, 100000, 'req/day'));
    out.metrics.push({ ...metric('errors_today', 'Workers エラー (本日)', err, null, '件'), percent: null });
    out.note = 'limit=100,000 は無料プランの目安です。有料プランの場合はダッシュボード側で読み替えてください。script別内訳は /api/usage/cloudflare の raw を参照。';
    out.raw = { byScript: rows.map(r => ({ script: r.dimensions.scriptName, requests: r.sum.requests, errors: r.sum.errors })) };
    return out;
  } catch (e) { return failed('cloudflare', 'Cloudflare Workers', e, out); }
}

// ---------- Google 共通 (Quota) ----------
// 公式: Cloud Quotas API  GET /v1/projects/:p/locations/global/services/:svc/quotaInfos
async function gcpQuotas(serviceName) {
  const url = `https://cloudquotas.googleapis.com/v1/projects/${encodeURIComponent(CFG.gcpProject)}/locations/global/services/${serviceName}/quotaInfos?pageSize=200`;
  return fetchJSON(url, { headers: { Authorization: `Bearer ${CFG.googleToken}` } });
}
function quotaToMetrics(infos, prefix) {
  const ms = [];
  for (const q of infos || []) {
    for (const d of q.dimensionsInfos || []) {
      const limit = Number(d.details?.value);
      if (!Number.isFinite(limit)) continue;
      ms.push(metric(`${prefix}:${q.quotaId}:${(d.dimensions && Object.values(d.dimensions).join('-')) || 'default'}`,
        `${q.metricName || q.quotaId}${d.dimensions ? ' (' + Object.values(d.dimensions).join(', ') + ')' : ''}`, null, limit, q.quotaUnit || ''));
    }
  }
  return ms;
}

// ---------- AI Studio / Gemini ----------
async function collectAIStudio() {
  if (!CFG.googleToken || !CFG.gcpProject) {
    const out = notConfigured('aistudio', 'Google AI Studio / Gemini', 'GOOGLE_ACCESS_TOKEN と GCP_PROJECT_ID を設定すると Gemini API のクォータ上限を取得します。GEMINI_API_KEY だけでも疎通確認は可能です。');
    if (CFG.geminiKey) {
      try {
        const j = await fetchJSON(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(CFG.geminiKey)}`);
        out.status = 'ok'; out.metrics.push(metric('models', '利用可能モデル数', (j.models || []).length, null, 'models')); out.raw = { models: (j.models || []).map(m => m.name) };
      } catch (e) { out.note += ` / キー疎通失敗: ${e.message}`; }
    }
    return out;
  }
  const out = base('aistudio', 'Google AI Studio / Gemini');
  out.links = [{ label: 'AI Studio', url: 'https://aistudio.google.com/' }, { label: 'Gemini Rate Limits', url: 'https://ai.google.dev/gemini-api/docs/rate-limits' }];
  try {
    const j = await gcpQuotas('generativelanguage.googleapis.com');
    out.metrics = quotaToMetrics(j.quotaInfos, 'gemini');
    out.note = 'Cloud Quotas API は「上限」を返し、実使用量は返しません。使用量は Cloud Monitoring (generativelanguage.googleapis.com) で別途取得する設計です。下記 TODO 参照。';
    return out;
  } catch (e) { return failed('aistudio', 'Google AI Studio / Gemini', e, out); }
}

// ---------- Firebase ----------
async function collectFirebase() {
  if (!CFG.googleToken || !CFG.gcpProject) return notConfigured('firebase', 'Firebase', 'GOOGLE_ACCESS_TOKEN と GCP_PROJECT_ID (例: your-gcp-project-id) を設定してください。');
  const out = base('firebase', 'Firebase');
  out.links = [{ label: 'Firebase Usage', url: `https://console.firebase.google.com/project/${CFG.gcpProject}/usage` }, { label: 'Firestore Usage', url: `https://console.firebase.google.com/project/${CFG.gcpProject}/firestore/usage` }];
  try {
    const [fs, host] = await Promise.allSettled([gcpQuotas('firestore.googleapis.com'), gcpQuotas('firebasehosting.googleapis.com')]);
    if (fs.status === 'fulfilled') out.metrics.push(...quotaToMetrics(fs.value.quotaInfos, 'firestore'));
    if (host.status === 'fulfilled') out.metrics.push(...quotaToMetrics(host.value.quotaInfos, 'hosting'));
    if (!out.metrics.length) throw new Error('クォータ情報が空でした (API未有効化の可能性: cloudquotas.googleapis.com)');
    out.note = 'Firestore の読み/書き/保存量の実績値は Cloud Monitoring API (monitoring.googleapis.com, firestore.googleapis.com/*) で取得します。次ステップで追加しやすいよう collectors を分離済み。';
    return out;
  } catch (e) { return failed('firebase', 'Firebase', e, out); }
}

// ---------- Google Cloud 全体 ----------
async function collectGCP() {
  if (!CFG.googleToken || !CFG.gcpProject) return notConfigured('gcp', 'Google Cloud', 'GOOGLE_ACCESS_TOKEN と GCP_PROJECT_ID を設定してください。取得: gcloud auth print-access-token');
  const out = base('gcp', 'Google Cloud');
  out.links = [{ label: 'Quotas', url: `https://console.cloud.google.com/iam-admin/quotas?project=${CFG.gcpProject}` }, { label: 'Billing', url: 'https://console.cloud.google.com/billing' }];
  try {
    const j = await fetchJSON(`https://serviceusage.googleapis.com/v1/projects/${encodeURIComponent(CFG.gcpProject)}/services?filter=state:ENABLED&pageSize=200`, { headers: { Authorization: `Bearer ${CFG.googleToken}` } });
    out.metrics.push(metric('enabled_services', '有効なAPIサービス数', (j.services || []).length, null, 'services'));
    out.raw = { services: (j.services || []).map(s => s.config?.name).filter(Boolean) };
    out.note = '課金額は Cloud Billing Budget API / BigQuery 課金エクスポートが正規ルートのため、ここでは扱いません (推測値を出しません)。';
    return out;
  } catch (e) { return failed('gcp', 'Google Cloud', e, out); }
}

// ---------- 集約 + キャッシュ ----------
const COLLECTORS = { aistudio: collectAIStudio, firebase: collectFirebase, github: collectGitHub, cloudflare: collectCloudflare, gcp: collectGCP };
let cache = { at: 0, data: null };
async function collectAll(fresh = false) {
  if (!fresh && cache.data && Date.now() - cache.at < CACHE_TTL_MS) return cache.data;
  const results = await Promise.all(Object.values(COLLECTORS).map(fn => fn().catch(e => ({ service: fn.name, status: 'error', note: String(e), metrics: [] }))));
  const summary = {
    generatedAt: new Date().toISOString(), cacheTtlSec: CACHE_TTL_MS / 1000,
    totals: { services: results.length, ok: results.filter(r => r.status === 'ok').length, notConfigured: results.filter(r => r.status === 'not_configured').length, errors: results.filter(r => r.status === 'error').length, alerts: results.flatMap(r => (r.metrics || []).filter(m => m.percent != null && m.percent >= 80).map(m => ({ service: r.service, label: m.label, percent: m.percent }))) },
    services: results,
  };
  cache = { at: Date.now(), data: summary };
  return summary;
}

// ---------- ダッシュボード HTML ----------
function dashboardHTML(data) {
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const bar = p => p == null ? '<span style="color:#888">—</span>' : `<div style="background:#e5e7eb;border-radius:6px;height:10px;min-width:140px"><div style="height:10px;border-radius:6px;width:${Math.min(100, p)}%;background:${p >= 90 ? '#dc2626' : p >= 80 ? '#f59e0b' : '#16a34a'}"></div></div><small>${p}%</small>`;
  const cards = data.services.map(s => `<section style="background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:16px;margin:12px 0">
    <h2 style="margin:0 0 4px">${esc(s.label)} <small style="font-size:12px;padding:2px 8px;border-radius:99px;background:${s.status === 'ok' ? '#dcfce7' : s.status === 'error' ? '#fee2e2' : '#fef9c3'}">${esc(s.status)}</small></h2>
    <div style="color:#666;font-size:12px">${esc(s.collectedAt || '')}</div>
    ${s.metrics?.length ? `<table style="width:100%;border-collapse:collapse;margin-top:10px;font-size:14px">${s.metrics.map(m => `<tr style="border-top:1px solid #f3f4f6"><td style="padding:6px">${esc(m.label)}</td><td style="padding:6px;text-align:right">${m.used ?? '—'} / ${m.limit ?? '—'} ${esc(m.unit)}</td><td style="padding:6px">${bar(m.percent)}</td></tr>`).join('')}</table>` : '<p style="color:#666">指標なし</p>'}
    ${s.note ? `<p style="color:#666;font-size:13px">${esc(s.note)}</p>` : ''}
    ${s.links?.length ? `<p>${s.links.map(l => `<a href="${esc(l.url)}" target="_blank" rel="noreferrer">${esc(l.label)}</a>`).join(' · ')}</p>` : ''}
  </section>`).join('');
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta http-equiv="refresh" content="60"><title>利用量ダッシュボード</title></head>
  <body style="font-family:system-ui;background:#f9fafb;max-width:900px;margin:0 auto;padding:20px"><h1>利用量ダッシュボード</h1>
  <p style="color:#666">更新: ${esc(data.generatedAt)} / 80%以上で要確認: ${data.totals.alerts.length}件 / <a href="/api/usage">JSON</a></p>${cards}</body></html>`;
}

// ---------- HTTP サーバー ----------
async function handler(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj, null, 2)); };
  try {
    if (u.pathname === '/api/health') return json(200, { ok: true, at: new Date().toISOString(), configured: { github: !!CFG.githubToken, cloudflare: !!(CFG.cfToken && CFG.cfAccountId), google: !!(CFG.googleToken && CFG.gcpProject), geminiKey: !!CFG.geminiKey } });
    if (u.pathname === '/api/usage') return json(200, await collectAll(u.searchParams.get('fresh') === '1'));
    const m = u.pathname.match(/^\/api\/usage\/(\w+)$/);
    if (m) {
      const fn = COLLECTORS[m[1]];
      if (!fn) return json(404, { error: 'unknown service', available: Object.keys(COLLECTORS) });
      return json(200, await fn());
    }
    if (u.pathname === '/') { const d = await collectAll(); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(dashboardHTML(d)); }
    return json(404, { error: 'not found', routes: ['/', '/api/health', '/api/usage', '/api/usage/:service'] });
  } catch (e) { return json(500, { error: String(e.message || e) }); }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === '--once') {
    (async () => {
      const only = args[1];
      if (only && COLLECTORS[only]) console.log(JSON.stringify(await COLLECTORS[only](), null, 2));
      else console.log(JSON.stringify(await collectAll(true), null, 2));
    })();
  } else {
    http.createServer(handler).listen(PORT, () => console.log(`Usage Collector API: http://localhost:${PORT}  (dashboard)  /api/usage (JSON)`));
  }
}
module.exports = { collectAll, COLLECTORS, handler };
