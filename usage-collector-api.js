/**
 * Usage Collector API v2 — 利用量・制限ダッシュボード
 * ------------------------------------------------------------------
 * 対象: Google AI Studio (Gemini) / Firebase (Firestore) / GitHub / Cloudflare Workers / Google Cloud
 *
 * v2 の変更点 (今回の編集):
 *  - Google の「上限だけ」を卒業: Cloud Monitoring から実使用量を取得して used に入れる
 *      * クォータ使用量: serviceruntime.googleapis.com/quota/allocation/usage + quota/rate/net_usage
 *      * Firestore: document/read_ops_count, write_ops_count, delete_ops_count (24h合計)
 *      * APIリクエスト数: serviceruntime.googleapis.com/api/request_count (24h合計)
 *  - Google トークンの自動更新: サービスアカウント JSON があれば JWT (RS256) で
 *    アクセストークンを自動取得・自動更新するので、手動の gcloud コピペが不要で「自動」で回る
 *  - Cloud Quotas API の実フィールドに合わせた修正: details.quotaValue (旧コードの details.value も互換維持)
 *  - .env ファイルの自動読み込み (依存ゼロのまま)
 *  - 履歴保持: メモリ内に直近の収集結果を貯め /api/history とダッシュボードの推移表示に使う
 *  - ダッシュボード刷新: 全体リロードなしの自動更新 (60秒), 80%以上のアラートバナー, セットアップ状態表示
 *  - GitHub: Actions に加えて Packages / Shared Storage の課金取得を試行
 *  - Cloudflare: 本日に加えて当月累計 (月初〜今日) も取得
 *  - Gemini は対象を 2 モデルだけに絞る (ユーザー指定): 4 Hydrogen / 3.5 Flash-Lite
 *    モデル一覧もクォータもこの2つ以外は表示しない
 *
 * 使い方:
 *   node usage-collector-api.js              → http://localhost:8787 ダッシュボード + API (自動収集)
 *   node usage-collector-api.js --once       → 1回だけ取得して JSON を標準出力
 *   node usage-collector-api.js --once github
 *   node usage-collector-api.js --check      → 設定状況だけ表示 (どのキーが足りないか)
 *
 * 環境変数 (.env ファイルでも可 / 使いたいものだけでOK):
 *   PORT=8787
 *   CACHE_TTL_SEC=300
 *   GITHUB_TOKEN=ghp_...                       read-only でOK
 *   GITHUB_OWNER=your-github-username
 *   CLOUDFLARE_API_TOKEN=...                   Workers Scripts:Read + Account Analytics:Read
 *   CLOUDFLARE_ACCOUNT_ID=...
 *   GCP_PROJECT_ID=your-gcp-project-id
 *   GEMINI_API_KEY=AIza...                     AI Studio キー (モデル一覧の疎通確認用)
 *   GOOGLE_ACCESS_TOKEN=ya29....               任意: 手動トークン (期限が短いので下記SA推奨)
 *   GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json   ★自動化はこれ推奨
 *   GOOGLE_SERVICE_ACCOUNT_JSON={"type":"service_account",...}     JSONを直接渡す場合
 *     SAに必要な権限: roles/monitoring.viewer + roles/cloudquotas.viewer (閲覧のみ)
 *     有効化が必要なAPI: monitoring.googleapis.com / cloudquotas.googleapis.com / serviceusage.googleapis.com
 *
 * エンドポイント:
 *   GET /                 ダッシュボード (HTML, JSで60秒自動更新)
 *   GET /api/health       死活 + 設定状態
 *   GET /api/config       何が未設定か + 取得方法のヒント (秘密情報は返さない)
 *   GET /api/usage        全サービス (?fresh=1 でキャッシュ無視)
 *   GET /api/usage/:id    aistudio | firebase | github | cloudflare | gcp
 *   GET /api/history      直近の収集履歴 (推移グラフ用)
 *
 * 設計: 依存ゼロ (Node.js 18+ 標準 fetch / http / crypto のみ)。1サービス失敗しても他は返す。
 * 正規化: { service, label, status, collectedAt, metrics[], links[], note }
 *         metrics[]: { id, label, used, limit, unit, percent, resetAt }
 * 数値は公式APIが返したものだけ。取れない項目は推測で埋めず null + note。
 */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');

// ---------- .env 読み込み (依存ゼロ) ----------
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) {
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
      }
    }
  }
} catch { /* .env が無くても動く */ }

// ---------- 設定 ----------
const PORT = Number(process.env.PORT || 8787);
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_SEC || 300) * 1000;
const TIMEOUT_MS = 20000;
const CFG = {
  githubToken: process.env.GITHUB_TOKEN || '',
  githubOwner: process.env.GITHUB_OWNER || '',
  cfToken: process.env.CLOUDFLARE_API_TOKEN || '',
  cfAccountId: process.env.CLOUDFLARE_ACCOUNT_ID || '',
  googleToken: process.env.GOOGLE_ACCESS_TOKEN || '',
  gcpProject: process.env.GCP_PROJECT_ID || '',
  geminiKey: process.env.GEMINI_API_KEY || '',
  saPath: process.env.GOOGLE_APPLICATION_CREDENTIALS || '',
  saJson: process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '',
};

// ---------- Gemini 対象モデル (この2つだけ) ----------
// ユーザー指定: Gemini は今「4 Hydrogen」と「3.5 Flash-Lite」しかないので、それだけでいい。
// API 側の表記ゆれ (models/ プレフィックス, ハイフン/ドット等) を吸収するため、
// 完全一致ではなく識別子部分で判定する。他モデルは一覧・クォータとも表示しない。
const GEMINI_TARGET_MODELS = [
  { key: 'hydrogen', label: '4 Hydrogen', test: (s) => /hydrogen/i.test(String(s || '')) },
  // 今ある flash-lite は 3.5 だけなので、3.5 表記の有無にかかわらず flash-lite を対象にする
  { key: 'flash-lite-3.5', label: '3.5 Flash-Lite', test: (s) => /flash[-_ ]?lite/i.test(String(s || '')) },
];
function isTargetGeminiModel(name) {
  return GEMINI_TARGET_MODELS.some(m => m.test(name));
}
function geminiTargetLabel(name) {
  const s = String(name || '');
  if (/hydrogen/i.test(s)) return '4 Hydrogen';
  if (/flash[-_ ]?lite/i.test(s)) return '3.5 Flash-Lite';
  return null;
}

// ---------- 小物 ----------
async function fetchJSON(url, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal, headers: { 'User-Agent': 'usage-collector-api/2.0', ...(opts.headers || {}) } });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* keep null */ }
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(json && (json.error?.message || json.message || JSON.stringify(json).slice(0, 200))) || text.slice(0, 200)}`);
    return json;
  } finally { clearTimeout(t); }
}
const pct = (used, limit) => (used == null || !limit) ? null : Math.round((used / limit) * 1000) / 10;
const metric = (id, label, used, limit, unit, resetAt = null) =>
  ({ id, label, used: used ?? null, limit: limit ?? null, unit, percent: pct(used, limit), resetAt });
const base = (service, label) => ({ service, label, status: 'ok', collectedAt: new Date().toISOString(), metrics: [], links: [], note: null });
const notConfigured = (service, label, note) => ({ ...base(service, label), status: 'not_configured', note });
const failed = (service, label, err, keep) => ({ ...base(service, label), ...(keep || {}), status: 'error', note: String(err.message || err) });

// ---------- Google 認証: サービスアカウント JWT → アクセストークン自動取得 ----------
let _saCache = null; // { token, expiresAt }
function loadServiceAccount() {
  if (CFG.saJson) { try { return JSON.parse(CFG.saJson); } catch { return null; } }
  if (CFG.saPath && fs.existsSync(CFG.saPath)) { try { return JSON.parse(fs.readFileSync(CFG.saPath, 'utf8')); } catch { return null; } }
  return null;
}
const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function getGoogleToken() {
  if (_saCache && Date.now() < _saCache.expiresAt - 60000) return _saCache.token;
  const sa = loadServiceAccount();
  if (sa && sa.client_email && sa.private_key) {
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claim = b64url(JSON.stringify({
      iss: sa.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform.read-only https://www.googleapis.com/auth/monitoring.read',
      aud: 'https://oauth2.googleapis.com/token', exp: now + 3600, iat: now,
    }));
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${header}.${claim}`);
    const jwt = `${header}.${claim}.${b64url(signer.sign(sa.private_key))}`;
    const body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt });
    const j = await fetchJSON('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    _saCache = { token: j.access_token, expiresAt: Date.now() + (j.expires_in || 3600) * 1000 };
    return _saCache.token;
  }
  return CFG.googleToken || '';
}
const hasGoogleAuth = () => !!(CFG.googleToken || loadServiceAccount());
const gHeaders = async () => ({ Authorization: `Bearer ${await getGoogleToken()}` });

// ---------- Cloud Quotas API (上限) ----------
async function gcpQuotas(serviceName) {
  const url = `https://cloudquotas.googleapis.com/v1/projects/${encodeURIComponent(CFG.gcpProject)}/locations/global/services/${serviceName}/quotaInfos?pageSize=200`;
  return fetchJSON(url, { headers: await gHeaders() });
}
// 実APIは details.quotaValue を返す。旧 details.value / details.effectiveValue も互換で拾う
function quotaLimitOf(d) {
  const v = d.details?.quotaValue ?? d.details?.effectiveValue ?? d.details?.value;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function quotaInfosToList(infos, prefix) {
  const list = [];
  for (const q of infos || []) {
    for (const d of q.dimensionsInfos || []) {
      const limit = quotaLimitOf(d);
      if (limit == null) continue;
      const dims = d.dimensions ? Object.values(d.dimensions).join(', ') : '';
      list.push({
        id: `${prefix}:${q.quotaId}:${dims || 'default'}`,
        label: `${q.metricDisplayName || q.quotaDisplayName || q.metric || q.quotaId}${dims ? ' (' + dims + ')' : ''}`,
        metricName: q.metric || '', quotaId: q.quotaId, limit, unit: q.quotaUnit || q.metricUnit || '',
        refreshInterval: q.refreshInterval || null,
      });
    }
  }
  return list;
}

// ---------- Cloud Monitoring API (実使用量) ----------
// GET /v3/projects/:p/timeSeries?filter=...&interval=...&aggregation=...
async function queryTimeSeries({ filter, hours = 24, aligner = 'ALIGN_SUM', reducer = 'REDUCE_SUM', periodSec = 3600 }) {
  const end = new Date();
  const start = new Date(end.getTime() - hours * 3600 * 1000);
  const qs = new URLSearchParams({
    filter,
    'interval.startTime': start.toISOString(), 'interval.endTime': end.toISOString(),
    'aggregation.alignmentPeriod': `${periodSec}s`,
    'aggregation.perSeriesAligner': aligner, 'aggregation.crossSeriesReducer': reducer,
  });
  // ラベル別に残したい場合は groupByFields を付ける呼び出し側もあるため、ここでは素の合計も返せるよう生データを返す
  const url = `https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(CFG.gcpProject)}/timeSeries?${qs}`;
  const j = await fetchJSON(url, { headers: await gHeaders() });
  return j.timeSeries || [];
}
function seriesTotal(series) {
  let total = 0, found = false;
  for (const s of series || []) for (const p of s.points || []) {
    const v = p.value?.int64Value ?? p.value?.doubleValue;
    if (v != null) { total += Number(v); found = true; }
  }
  return found ? total : null;
}
function seriesMax(series) {
  let max = null;
  for (const s of series || []) for (const p of s.points || []) {
    const v = p.value?.int64Value ?? p.value?.doubleValue;
    if (v != null) max = max == null ? Number(v) : Math.max(max, Number(v));
  }
  return max;
}
// クォータ使用量を quota_metric ラベル別に取得: { "generativelanguage.googleapis.com/xxx": used }
async function queryQuotaUsage(serviceName, kind /* 'allocation' | 'rate' */, hours) {
  const metricType = kind === 'allocation'
    ? 'serviceruntime.googleapis.com/quota/allocation/usage'
    : 'serviceruntime.googleapis.com/quota/rate/net_usage';
  const aligner = kind === 'allocation' ? 'ALIGN_MAX' : 'ALIGN_SUM';
  try {
    const series = await queryTimeSeries({
      filter: `metric.type="${metricType}" AND resource.labels.service="${serviceName}"`,
      hours, aligner, reducer: 'REDUCE_NONE', periodSec: 3600,
    });
    const map = {};
    for (const s of series) {
      const key = s.metric?.labels?.quota_metric;
      if (!key) continue;
      const v = kind === 'allocation' ? seriesMax([s]) : seriesTotal([s]);
      if (v != null) map[key] = Math.max(map[key] ?? 0, v);
    }
    return map;
  } catch { return {}; } // Monitoring 未有効化などは空で返す (上限だけでも表示する)
}
// クォータ一覧 + 実使用量をマージして metrics 化
// filterFn を渡すと、その条件に合うクォータだけに絞る (Gemini の対象2モデル用)
async function quotasWithUsage(serviceName, prefix, filterFn = null) {
  const [quotaRes, alloc, rate] = await Promise.allSettled([
    gcpQuotas(serviceName), queryQuotaUsage(serviceName, 'allocation', 24), queryQuotaUsage(serviceName, 'rate', 1),
  ]);
  if (quotaRes.status !== 'fulfilled') throw quotaRes.reason;
  const allocMap = alloc.status === 'fulfilled' ? alloc.value : {};
  const rateMap = rate.status === 'fulfilled' ? rate.value : {};
  let list = quotaInfosToList(quotaRes.value.quotaInfos, prefix);
  if (filterFn) list = list.filter(filterFn);
  // 意味のあるもの優先: 上限が0でないもの、使用量があるものを先に。最大30件に絞る
  list.sort((a, b) => ((allocMap[b.metricName] ?? rateMap[b.metricName] ?? 0) - (allocMap[a.metricName] ?? rateMap[a.metricName] ?? 0)) || (b.limit - a.limit));
  return list.slice(0, 30).map(q => {
    const used = allocMap[q.metricName] ?? rateMap[q.metricName] ?? null;
    return metric(q.id, q.label, used, q.limit, q.unit || (q.refreshInterval ? ' / ' + q.refreshInterval : ''));
  });
}
async function metricSum24h(metricType, extraFilter = '') {
  try {
    const series = await queryTimeSeries({ filter: `metric.type="${metricType}"${extraFilter}`, hours: 24, aligner: 'ALIGN_SUM', reducer: 'REDUCE_SUM' });
    return seriesTotal(series);
  } catch { return null; }
}

// ---------- GitHub ----------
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
    if (r.code_search) out.metrics.push(metric('code_search', 'Code Search API', r.code_search.limit - r.code_search.remaining, r.code_search.limit, 'req/min', new Date(r.code_search.reset * 1000).toISOString()));
    if (CFG.githubToken && CFG.githubOwner) {
      const notes = [];
      try {
        const b = await fetchJSON(`https://api.github.com/users/${encodeURIComponent(CFG.githubOwner)}/settings/billing/actions`, { headers: h });
        out.metrics.push(metric('actions', 'Actions 分数 (当月)', b.total_minutes_used, b.included_minutes, 'min'));
      } catch (e) { notes.push(`Actions: ${e.message}`); }
      try {
        const p = await fetchJSON(`https://api.github.com/users/${encodeURIComponent(CFG.githubOwner)}/settings/billing/packages`, { headers: h });
        out.metrics.push(metric('packages', 'Packages 転送量 (当月)', p.total_gigabytes_bandwidth_used, p.included_gigabytes_bandwidth, 'GB'));
      } catch { /* 権限が無ければ黙ってスキップ */ }
      try {
        const s = await fetchJSON(`https://api.github.com/users/${encodeURIComponent(CFG.githubOwner)}/settings/billing/shared-storage`, { headers: h });
        // limit はプラン依存のため percent は出さない (used のみ)
        out.metrics.push(metric('shared_storage', '共有ストレージ (当月)', s.estimated_storage_for_month, null, 'GB'));
      } catch { /* 同上 */ }
      if (notes.length) out.note = `一部取得不可: ${notes.join(' / ')} (Billing系は user スコープのトークンが必要な場合があります)`;
    } else if (!CFG.githubToken) {
      out.note = 'GITHUB_TOKEN 未設定のため rate_limit のみ (未認証枠)。Actions分数にはトークン + GITHUB_OWNER が必要。';
    }
    return out;
  } catch (e) { return failed('github', 'GitHub', e, out); }
}

// ---------- Cloudflare Workers ----------
async function collectCloudflare() {
  if (!CFG.cfToken || !CFG.cfAccountId) return notConfigured('cloudflare', 'Cloudflare Workers', 'CLOUDFLARE_API_TOKEN と CLOUDFLARE_ACCOUNT_ID を設定してください。');
  const out = base('cloudflare', 'Cloudflare Workers');
  out.links = [{ label: 'Workers Analytics', url: 'https://dash.cloudflare.com/?to=/:account/workers-and-pages' }, { label: 'Workers Limits', url: 'https://developers.cloudflare.com/workers/platform/limits/' }];
  try {
    const gql = async (filter) => {
      const query = `query{viewer{accounts(filter:{accountTag:"${CFG.cfAccountId}"}){workersInvocationsAdaptive(limit:1000,filter:{${filter}}){sum{requests errors subrequests} dimensions{scriptName}}}}}`;
      const j = await fetchJSON('https://api.cloudflare.com/client/v4/graphql', { method: 'POST', headers: { Authorization: `Bearer ${CFG.cfToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) });
      if (j.errors?.length) throw new Error(j.errors[0].message);
      return j.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive || [];
    };
    const today = new Date().toISOString().slice(0, 10);
    const monthStart = today.slice(0, 8) + '01';
    const [todayRows, monthRows] = await Promise.all([
      gql(`date:"${today}"`),
      gql(`date_geq:"${monthStart}",date_leq:"${today}"`),
    ]);
    const sum = (rows, k) => rows.reduce((a, r) => a + (r.sum[k] || 0), 0);
    out.metrics.push(metric('requests_today', `Workers リクエスト (本日 ${today})`, sum(todayRows, 'requests'), 100000, 'req/day'));
    out.metrics.push({ ...metric('errors_today', 'Workers エラー (本日)', sum(todayRows, 'errors'), null, '件'), percent: null });
    out.metrics.push(metric('requests_month', `Workers リクエスト (当月 ${monthStart}〜)`, sum(monthRows, 'requests'), 10000000, 'req/month'));
    out.note = 'limit は無料プランの目安 (100,000 req/日 / 有料は当月1,000万〜)。有料プランの場合は数値を読み替えてください。';
    out.raw = { byScriptToday: todayRows.map(r => ({ script: r.dimensions.scriptName, requests: r.sum.requests, errors: r.sum.errors })) };
    return out;
  } catch (e) { return failed('cloudflare', 'Cloudflare Workers', e, out); }
}

// ---------- AI Studio / Gemini ----------
async function collectAIStudio() {
  const out = base('aistudio', 'Google AI Studio / Gemini');
  out.links = [{ label: 'AI Studio', url: 'https://aistudio.google.com/' }, { label: 'Gemini Rate Limits', url: 'https://ai.google.dev/gemini-api/docs/rate-limits' }, { label: 'AI Studio 使用量', url: 'https://aistudio.google.com/rate-limit' }];
  // GEMINI_API_KEY だけでも: モデル一覧 + 疎通確認 (対象2モデルだけ)
  if (CFG.geminiKey) {
    try {
      const j = await fetchJSON(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(CFG.geminiKey)}`);
      const allNames = (j.models || []).map(m => m.name).filter(Boolean);
      const targetNames = allNames.filter(isTargetGeminiModel);
      // percent は出さない (2/2 で 100% になり、80%アラートに誤って引っかかるのを防ぐ)
      out.metrics.push({ ...metric('models', '対象モデル数 (4 Hydrogen / 3.5 Flash-Lite)', targetNames.length, GEMINI_TARGET_MODELS.length, 'models'), percent: null });
      for (const name of targetNames) {
        out.metrics.push({ ...metric(`model:${name}`, `${geminiTargetLabel(name)} (${name})`, null, null, ''), percent: null });
      }
      out.raw = { models: targetNames, targetModels: GEMINI_TARGET_MODELS.map(m => m.label) };
      if (!targetNames.length && allNames.length) {
        out.note = `モデル一覧に対象2モデル (4 Hydrogen / 3.5 Flash-Lite) が見つかりませんでした (取得できたモデル名に対象名が含まれていません)。`;
      }
    } catch (e) { out.note = `GEMINI_API_KEY 疎通失敗: ${e.message}`; }
  }
  if (!hasGoogleAuth() || !CFG.gcpProject) {
    if (!out.metrics.length) return notConfigured('aistudio', 'Google AI Studio / Gemini', 'クォータ上限+実使用量には GOOGLE_APPLICATION_CREDENTIALS (サービスアカウント) と GCP_PROJECT_ID が必要です。GEMINI_API_KEY だけでもモデル確認は可能です。');
    out.note = (out.note ? out.note + ' / ' : '') + 'クォータの上限・使用量は未接続 (サービスアカウント未設定)。AI Studio の rate-limit 画面リンクからも確認できます。';
    return out;
  }
  try {
    // クォータも対象2モデルだけ: ラベル / metric名 / quotaId のどれかに対象名を含むものだけ残す。
    // モデルを特定できない汎用クォータ (モデル名を含まないもの) は対象外として表示しない。
    const isTargetQuota = (q) => isTargetGeminiModel(`${q.label} ${q.metricName} ${q.quotaId} ${q.id}`);
    const ms = await quotasWithUsage('generativelanguage.googleapis.com', 'gemini', isTargetQuota);
    out.metrics.push(...ms);
    const reqs = await metricSum24h('serviceruntime.googleapis.com/api/request_count', ' AND resource.labels.service="generativelanguage.googleapis.com"');
    if (reqs != null) out.metrics.push(metric('api_requests_24h', 'Gemini API リクエスト数 (24h, 全体)', reqs, null, 'req/24h'));
    if (!ms.length) out.note = '対象2モデル (4 Hydrogen / 3.5 Flash-Lite) のクォータが見つかりませんでした。モデル名を含むクォータが無い場合はここは空になります。cloudquotas.googleapis.com の有効化と SA 権限 (cloudquotas.viewer) も確認してください。';
    else if (ms.every(m => m.used == null)) out.note = '上限は取得できましたが実使用量がまだ Monitoring にありません (未使用 or monitoring.googleapis.com 未有効化)。';
    return out;
  } catch (e) { return failed('aistudio', 'Google AI Studio / Gemini', e, out); }
}

// ---------- Firebase / Firestore ----------
async function collectFirebase() {
  if (!hasGoogleAuth() || !CFG.gcpProject) return notConfigured('firebase', 'Firebase', 'GOOGLE_APPLICATION_CREDENTIALS と GCP_PROJECT_ID (例: your-gcp-project-id) を設定してください。');
  const out = base('firebase', 'Firebase');
  out.links = [{ label: 'Firebase Usage', url: `https://console.firebase.google.com/project/${CFG.gcpProject}/usage` }, { label: 'Firestore Usage', url: `https://console.firebase.google.com/project/${CFG.gcpProject}/firestore/usage` }];
  try {
    // 実使用量 (24h): Firestore ドキュメント操作数 — 公式メトリクス名
    const [reads, writes, deletes] = await Promise.all([
      metricSum24h('firestore.googleapis.com/document/read_ops_count'),
      metricSum24h('firestore.googleapis.com/document/write_ops_count'),
      metricSum24h('firestore.googleapis.com/document/delete_ops_count'),
    ]);
    // 無料枠 (Spark) の目安: 読取 50,000/日, 書込 20,000/日, 削除 20,000/日 — プランで変わるため note 明記
    if (reads != null) out.metrics.push(metric('firestore_reads_24h', 'Firestore 読取 (24h)', reads, 50000, 'ops/day'));
    if (writes != null) out.metrics.push(metric('firestore_writes_24h', 'Firestore 書込 (24h)', writes, 20000, 'ops/day'));
    if (deletes != null) out.metrics.push(metric('firestore_deletes_24h', 'Firestore 削除 (24h)', deletes, 20000, 'ops/day'));
    // 上限: Firestore / Hosting のクォータ
    for (const [svc, pfx] of [['firestore.googleapis.com', 'firestore'], ['firebasehosting.googleapis.com', 'hosting']]) {
      try { out.metrics.push(...(await quotasWithUsage(svc, pfx)).slice(0, 10)); } catch { /* 片方失敗でも続行 */ }
    }
    if (!out.metrics.length) throw new Error('指標が空でした (monitoring / cloudquotas API の有効化を確認)');
    out.note = '読取/書込/削除の limit は Spark (無料) プランの目安です。Blaze プランでは従量課金のため percent は参考値として見てください。';
    return out;
  } catch (e) { return failed('firebase', 'Firebase', e, out); }
}

// ---------- Google Cloud 全体 ----------
async function collectGCP() {
  if (!hasGoogleAuth() || !CFG.gcpProject) return notConfigured('gcp', 'Google Cloud', 'GOOGLE_APPLICATION_CREDENTIALS と GCP_PROJECT_ID を設定してください (自動更新のためサービスアカウント推奨)。');
  const out = base('gcp', 'Google Cloud');
  out.links = [{ label: 'Quotas', url: `https://console.cloud.google.com/iam-admin/quotas?project=${CFG.gcpProject}` }, { label: 'Billing', url: 'https://console.cloud.google.com/billing' }, { label: 'Monitoring', url: `https://console.cloud.google.com/monitoring?project=${CFG.gcpProject}` }];
  try {
    const j = await fetchJSON(`https://serviceusage.googleapis.com/v1/projects/${encodeURIComponent(CFG.gcpProject)}/services?filter=state:ENABLED&pageSize=200`, { headers: await gHeaders() });
    out.metrics.push(metric('enabled_services', '有効なAPIサービス数', (j.services || []).length, null, 'services'));
    out.raw = { services: (j.services || []).map(s => s.config?.name).filter(Boolean) };
    const totalReq = await metricSum24h('serviceruntime.googleapis.com/api/request_count');
    if (totalReq != null) out.metrics.push(metric('api_requests_24h', '全APIリクエスト数 (24h)', totalReq, null, 'req/24h'));
    out.note = '課金額は Cloud Billing Budget API / BigQuery 課金エクスポートが正規ルートのため、ここでは推測値を出さず扱いません。';
    return out;
  } catch (e) { return failed('gcp', 'Google Cloud', e, out); }
}

// ---------- 集約 + キャッシュ + 履歴 ----------
const COLLECTORS = { aistudio: collectAIStudio, firebase: collectFirebase, github: collectGitHub, cloudflare: collectCloudflare, gcp: collectGCP };
let cache = { at: 0, data: null };
const history = []; // { at, alerts, percents: { "service:id": percent } }
async function collectAll(fresh = false) {
  if (!fresh && cache.data && Date.now() - cache.at < CACHE_TTL_MS) return cache.data;
  const results = await Promise.all(Object.entries(COLLECTORS).map(async ([id, fn]) => {
    try { return await fn(); } catch (e) { return { service: id, label: id, status: 'error', collectedAt: new Date().toISOString(), metrics: [], links: [], note: String(e.message || e) }; }
  }));
  const summary = {
    generatedAt: new Date().toISOString(), cacheTtlSec: CACHE_TTL_MS / 1000,
    totals: {
      services: results.length, ok: results.filter(r => r.status === 'ok').length,
      notConfigured: results.filter(r => r.status === 'not_configured').length, errors: results.filter(r => r.status === 'error').length,
      alerts: results.flatMap(r => (r.metrics || []).filter(m => m.percent != null && m.percent >= 80).map(m => ({ service: r.service, label: m.label, percent: m.percent }))),
    },
    services: results,
  };
  cache = { at: Date.now(), data: summary };
  const percents = {};
  for (const s of results) for (const m of s.metrics || []) if (m.percent != null) percents[`${s.service}:${m.id}`] = m.percent;
  history.push({ at: summary.generatedAt, percents });
  if (history.length > 288) history.shift(); // 5分間隔なら24時間分
  return summary;
}
function configStatus() {
  const sa = loadServiceAccount();
  return {
    github: { configured: !!CFG.githubToken, hint: 'GitHub → Settings → Developer settings → Personal access tokens (read-only)。GITHUB_OWNER もセットで Actions 分数が取れます。' },
    cloudflare: { configured: !!(CFG.cfToken && CFG.cfAccountId), hint: 'Cloudflare ダッシュボード → My Profile → API Tokens (Workers Scripts:Read + Account Analytics:Read)。Account ID は Workers 画面右側。' },
    google: { configured: hasGoogleAuth() && !!CFG.gcpProject, serviceAccount: sa ? sa.client_email : null, manualToken: !!CFG.googleToken, hint: 'GCP Console → IAM → サービスアカウント → キー (JSON) を作り GOOGLE_APPLICATION_CREDENTIALS にパスを指定。権限は monitoring.viewer + cloudquotas.viewer の閲覧のみでOK。' },
    geminiKey: { configured: !!CFG.geminiKey, hint: 'https://aistudio.google.com/apikey で発行。' },
    project: CFG.gcpProject || null,
  };
}

// ---------- ダッシュボード HTML (JSで自動更新・全体リロードなし) ----------
function dashboardHTML() {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>利用量ダッシュボード</title><style>
body{font-family:system-ui,-apple-system,sans-serif;background:#f9fafb;color:#111827;max-width:920px;margin:0 auto;padding:20px}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:16px;margin:12px 0}
.badge{font-size:12px;padding:2px 8px;border-radius:99px}.ok{background:#dcfce7}.error{background:#fee2e2}.nc{background:#fef9c3}
.barbg{background:#e5e7eb;border-radius:6px;height:10px;min-width:140px}.bar{height:10px;border-radius:6px}
table{width:100%;border-collapse:collapse;margin-top:10px;font-size:14px}td{padding:6px;border-top:1px solid #f3f4f6}
#alert{display:none;background:#fef2f2;border:1px solid #fecaca;border-radius:12px;padding:12px 16px;margin:12px 0}
button{padding:6px 14px;border-radius:8px;border:1px solid #d1d5db;background:#fff;cursor:pointer}
</style></head><body>
<h1>利用量ダッシュボード</h1>
<p style="color:#666"><span id="updated">読み込み中…</span> / 60秒ごとに自動更新 / <a href="/api/usage">JSON</a> · <a href="/api/history">履歴JSON</a> · <a href="/api/config">設定状態</a> <button onclick="load(true)">今すぐ更新</button></p>
<div id="alert"></div><div id="cards"></div>
<script>
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const fmt=n=>n==null?'—':Number(n).toLocaleString('ja-JP');
function bar(p){if(p==null)return '<span style="color:#888">—</span>';const c=p>=90?'#dc2626':p>=80?'#f59e0b':'#16a34a';return '<div class="barbg"><div class="bar" style="width:'+Math.min(100,p)+'%;background:'+c+'"></div></div><small>'+p+'%</small>'}
async function load(fresh){
  try{
    const d=await (await fetch('/api/usage'+(fresh?'?fresh=1':''))).json();
    document.getElementById('updated').textContent='更新: '+new Date(d.generatedAt).toLocaleString('ja-JP')+' / 要確認(80%以上): '+d.totals.alerts.length+'件 / OK: '+d.totals.ok+' / 未設定: '+d.totals.notConfigured+' / エラー: '+d.totals.errors;
    const al=document.getElementById('alert');
    if(d.totals.alerts.length){al.style.display='block';al.innerHTML='<strong>⚠ 制限に近づいています</strong><br>'+d.totals.alerts.map(a=>esc(a.service)+': '+esc(a.label)+' — '+a.percent+'%').join('<br>')}else{al.style.display='none'}
    document.getElementById('cards').innerHTML=d.services.map(s=>'<section class="card"><h2 style="margin:0 0 4px">'+esc(s.label)+' <span class="badge '+(s.status==='ok'?'ok':s.status==='error'?'error':'nc')+'">'+esc(s.status)+'</span></h2><div style="color:#666;font-size:12px">'+esc(s.collectedAt||'')+'</div>'
      +(s.metrics&&s.metrics.length?'<table>'+s.metrics.map(m=>'<tr><td>'+esc(m.label)+'</td><td style="text-align:right;white-space:nowrap">'+fmt(m.used)+' / '+fmt(m.limit)+' '+esc(m.unit)+'</td><td>'+bar(m.percent)+'</td></tr>').join('')+'</table>':'<p style="color:#666">指標なし</p>')
      +(s.note?'<p style="color:#666;font-size:13px">'+esc(s.note)+'</p>':'')
      +(s.links&&s.links.length?'<p>'+s.links.map(l=>'<a href="'+esc(l.url)+'" target="_blank" rel="noreferrer">'+esc(l.label)+'</a>').join(' · ')+'</p>':'')
      +'</section>').join('');
  }catch(e){document.getElementById('updated').textContent='取得失敗: '+e.message}
}
load(false); setInterval(()=>load(false),60000);
</script></body></html>`;
}

// ---------- HTTP サーバー ----------
async function handler(req, res) {
  // CORS: ダッシュボード (別オリジン) から /api/* を呼べるようにする
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const u = new URL(req.url, 'http://localhost');
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj, null, 2)); };
  try {
    if (u.pathname === '/api/health') return json(200, { ok: true, version: 2, at: new Date().toISOString(), configured: configStatus() });
    if (u.pathname === '/api/config') return json(200, configStatus());
    if (u.pathname === '/api/history') return json(200, { count: history.length, history });
    if (u.pathname === '/api/usage') return json(200, await collectAll(u.searchParams.get('fresh') === '1'));
    const m = u.pathname.match(/^\/api\/usage\/(\w+)$/);
    if (m) {
      const fn = COLLECTORS[m[1]];
      if (!fn) return json(404, { error: 'unknown service', available: Object.keys(COLLECTORS) });
      return json(200, await fn());
    }
    if (u.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(dashboardHTML()); }
    return json(404, { error: 'not found', routes: ['/', '/api/health', '/api/config', '/api/usage', '/api/usage/:service', '/api/history'] });
  } catch (e) { return json(500, { error: String(e.message || e) }); }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === '--check') {
    console.log(JSON.stringify(configStatus(), null, 2));
    console.log('\n未設定のものは hint の手順でキーを用意し、.env か環境変数にセットしてください。');
  } else if (args[0] === '--once') {
    (async () => {
      const only = args[1];
      if (only && COLLECTORS[only]) console.log(JSON.stringify(await COLLECTORS[only](), null, 2));
      else console.log(JSON.stringify(await collectAll(true), null, 2));
    })();
  } else {
    http.createServer(handler).listen(PORT, () => console.log(`Usage Collector API v2: http://localhost:${PORT}  (ダッシュボード)  /api/usage (JSON)`));
    // 自動収集: 起動直後に1回 + キャッシュTTLごとに先読みしてダッシュボード表示を速く保つ
    collectAll(true).catch(() => {});
    setInterval(() => collectAll(true).catch(() => {}), CACHE_TTL_MS);
  }
}
module.exports = { collectAll, COLLECTORS, handler, configStatus, getGoogleToken, GEMINI_TARGET_MODELS, isTargetGeminiModel, geminiTargetLabel };
