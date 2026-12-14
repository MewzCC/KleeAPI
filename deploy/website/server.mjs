/** 本机只读展示桥：固定频率读取管理接口，访客请求只读取脱敏缓存。 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const platforms = ['workbuddy', 'trae', 'qoder'];
const staleMs = 300000;
const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const recent = (value, now) => finite(value) && value <= now + 60000 && now - value <= staleMs;
const text = (value, max = 120) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').slice(0, max) : '';
const iso = value => new Date(value).toISOString();
const sourceBrand = /work[\s_-]*buddy|trae|qoder/i;
const publicText = (value, max = 120) => text(value, max).replace(/work[\s_-]*buddy|trae|qoder/gi, '').trim();
const channelId = { workbuddy: 'Klee-W', trae: 'Klee-T', qoder: 'Klee-Q' };

export function buildSiteSnapshot(gateway, codex, now = Date.now()) {
  const gatewayFresh = recent(gateway?.fetchedAt, now);
  const accounts = Array.isArray(gateway?.accounts) ? gateway.accounts : [];
  const status = platforms.map(id => {
    const failed = !gatewayFresh || !gateway?.platforms?.some(row => row.platform === id && !row.error);
    const seen = new Set(), groups = new Map();
    for (const row of accounts) {
      if (row?.platform !== id || row.enabled !== true) continue;
      const identity = row.region + ':' + row.uid;
      if (seen.has(identity)) continue;
      seen.add(identity);
      const region = ['cn', 'global'].includes(row.region) ? row.region : 'unknown';
      const unit = publicText(row.unit, 16) || '未知单位';
      const key = region + ':' + row.unit;
      if (!groups.has(key)) groups.set(key, { region, unit, remaining: null, knownAccounts: 0, unknownAccounts: 0, unlimitedAccounts: 0 });
      const group = groups.get(key);
      if (failed || row.status !== 'ready' || row.quotaError || !recent(row.quotaAt, now) || !row.unit) group.unknownAccounts++;
      else if (row.unlimited === true) group.unlimitedAccounts++;
      else if (finite(row.remaining)) { group.remaining = (group.remaining ?? 0) + row.remaining; group.knownAccounts++; }
      else group.unknownAccounts++;
    }
    const balances = [...groups.values()];
    const usable = balances.some(row => row.remaining > 0 || row.unlimitedAccounts > 0);
    const uncertain = balances.some(row => row.unknownAccounts > 0);
    return { id: channelId[id], state: failed ? 'unknown' : usable ? uncertain ? 'degraded' : 'available' : uncertain ? 'unknown' : 'unavailable', updatedAt: failed ? null : iso(gateway.fetchedAt), balances };
  });
  const window = value => value && finite(value.remainingPercent) && value.remainingPercent <= 100 &&
    (value.resetAt == null || (finite(value.resetAt) && value.resetAt > now && value.resetAt < now + 366 * 86400000))
    ? { remainingPercent: value.remainingPercent, resetAt: value.resetAt == null ? null : iso(value.resetAt) } : null;
  const gpt = (Array.isArray(codex?.accounts) ? codex.accounts : []).filter(row => row?.enabled === true && row.connected === true && !row.duplicateOf).slice(0, 64).map((row, index) => {
    const valid = row.connected === true && !row.error && !row.quotaError;
    const fiveHour = valid ? window(row.quotaWindows?.fiveHour) : null;
    const weekly = valid ? window(row.quotaWindows?.weekly) : null;
    const windows = [fiveHour, weekly].filter(Boolean);
    const plan = text(row.account?.plan, 24).toLowerCase();
    return { label: 'GPT 通道 ' + (index + 1), plan: ['free', 'plus', 'pro', 'team', 'business', 'enterprise', 'edu'].includes(plan) ? plan : '未确认',
      state: !valid || !windows.length ? 'unknown' : windows.some(value => value.remainingPercent === 0) ? 'unavailable' : 'available', fiveHour, weekly };
  });
  function publicChannel(row) {
    const sources = Array.isArray(row.platforms) ? row.platforms : [];
    const source = sources.includes(row.primaryPlatform) ? row.primaryPlatform : sources[0];
    return source === 'codex' ? 'Klee-C' : Object.hasOwn(channelId, source) ? channelId[source] : null;
  }
  const seenModels = new Set();
  const models = (Array.isArray(gateway?.models) ? gateway.models : []).filter(row => {
    if (typeof row?.id !== 'string' || row.id.length > 256 || !/^Klee\/[\S]+$/.test(row.id) || sourceBrand.test(row.id) || !publicChannel(row) || seenModels.has(row.id)) return false;
    seenModels.add(row.id); return true;
  }).slice(0, 1000).map(row => ({ id: text(row.id, 256), name: publicText(row.name) || text(row.id.split('/').at(-1)),
    channel: publicChannel(row),
    available: gatewayFresh ? finite(row.availableAccounts) ? row.availableAccounts > 0 : null : null }));
  return { version: 2, generatedAt: iso(now), modelsUpdatedAt: gatewayFresh ? iso(gateway.fetchedAt) : null,
    channels: status, gpt: { state: !codex ? 'unknown' : gpt.some(row => row.state === 'available') ? 'available' : gpt.some(row => row.state === 'unknown') ? 'unknown' : 'unavailable', updatedAt: codex ? iso(now) : null, accounts: gpt }, models };
}

function gatewayUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw Error('Gateway must be a loopback HTTP origin');
  return url.origin;
}

async function privateJSON(base, path, key) {
  const response = await fetch(base + path, { headers: { Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (!response.ok) { await response.body?.cancel(); throw Error('Private snapshot unavailable'); }
  const chunks = []; let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 4 * 1024 * 1024) throw Error('Private snapshot too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createSiteServer({ gateway = 'http://127.0.0.1:18887', keyFile = resolve('Gateway-Chat/data/Gateway/api-key.txt'), now = Date.now, load, preview = false } = {}) {
  const base = gatewayUrl(gateway);
  const read = load ?? (async () => {
    const key = (await readFile(keyFile, 'utf8')).trim();
    if (!/^klee-[\x21-\x7e]{3,251}$/.test(key)) throw Error('Local gateway key unavailable');
    const results = await Promise.allSettled([privateJSON(base, '/api/gateway/status?refresh=1', key), privateJSON(base, '/api/codex/status', key)]);
    return { gateway: results[0].status === 'fulfilled' ? results[0].value : null, codex: results[1].status === 'fulfilled' ? results[1].value : null };
  });
  let cached = JSON.stringify(buildSiteSnapshot(null, null, now())), pending;
  let allowance = 40, tick = now();
  async function refresh() {
    if (pending) return pending;
    pending = (async () => {
      try { const data = await read(); cached = JSON.stringify(buildSiteSnapshot(data.gateway, data.codex, now())); }
      catch { cached = JSON.stringify(buildSiteSnapshot(null, null, now())); }
      finally { pending = null; }
    })();
    return pending;
  }
  const server = createServer(async (req, res) => {
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };
    const send = (code, data) => { res.writeHead(code, headers); res.end(req.method === 'HEAD' ? undefined : data); };
    const host = req.headers.host ?? '';
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(host)) return send(421, '{"error":"invalid_host"}');
    const current = now(); allowance = Math.min(40, allowance + Math.max(0, current - tick) / 1000 * 20); tick = current;
    if (allowance < 1) { headers['Retry-After'] = '1'; return send(429, '{"error":"rate_limited"}'); }
    allowance--;
    const staticFiles = { '/': ['index.html', 'text/html; charset=utf-8'], '/index.html': ['index.html', 'text/html; charset=utf-8'], '/site.css': ['site.css', 'text/css; charset=utf-8'], '/site.js': ['site.js', 'text/javascript; charset=utf-8'] };
    const staticFile = preview ? staticFiles[req.url?.startsWith('/?') ? '/' : req.url] : null;
    if (staticFile) {
      if (!['GET', 'HEAD'].includes(req.method)) return send(405, '{"error":"method_not_allowed"}');
      try {
        const content = await readFile(new URL('../../docs/website/' + staticFile[0], import.meta.url));
        headers['Content-Type'] = staticFile[1];
        return send(200, content);
      } catch { return send(503, '{"error":"preview_unavailable"}'); }
    }
    if (req.url !== '/site-data.json') return send(404, '{"error":"not_found"}');
    if (!['GET', 'HEAD'].includes(req.method)) { headers.Allow = 'GET, HEAD'; return send(405, '{"error":"method_not_allowed"}'); }
    headers['Cache-Control'] = 'public, max-age=30';
    send(200, cached);
  });
  server.requestTimeout = 5000; server.headersTimeout = 5000; server.keepAliveTimeout = 3000; server.maxHeadersCount = 32;
  const timer = setInterval(() => { void refresh(); }, 60000); timer.unref();
  return { server, refresh, async close() { clearInterval(timer); server.closeIdleConnections(); await new Promise(resolve => server.close(resolve)); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.KLEE_SITE_PORT || 18998);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid KLEE_SITE_PORT');
  const site = createSiteServer({ gateway: process.env.KLEE_SITE_GATEWAY, keyFile: process.env.KLEE_SITE_KEY_FILE, preview: process.env.KLEE_SITE_PREVIEW === '1' });
  site.server.listen(port, '127.0.0.1', () => { console.log('Read-only site bridge: http://127.0.0.1:' + port + '/site-data.json'); void site.refresh(); });
  site.server.on('error', () => { console.error('Read-only site bridge could not start; check its local port and configuration.'); process.exitCode = 1; void site.close(); });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void site.close(); });
}
