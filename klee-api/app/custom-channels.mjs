import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { lookup } from 'node:dns';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { AccountStore } from './store.mjs';
import { ApiError } from './http.mjs';
import { isUpstreamModelId } from './gateway-models.mjs';
import { capabilities, modelHints } from './model-capabilities.mjs';

function check(ok, message) {
  if (!ok) throw new ApiError(message, 400, 'invalid_channel');
}

function address(value) {
  check(typeof value === 'string' && value.length <= 1024 && URL.canParse(value), '请输入有效的 API 地址');
  const url = new URL(value);
  check(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash &&
    !isIP(url.hostname) && !url.hostname.includes(':') && url.hostname.includes('.') && !url.hostname.endsWith('.localhost'),
  '请使用公网 HTTPS 域名，不含账号、参数或密钥');
  return url.origin + (url.pathname.replace(/\/+$/, '') || '/v1');
}

// Resolve and validate the actual socket destination. Never follow a redirect with credentials.
function publicLookup(host, options, callback) {
  lookup(host, { family: 4 }, (error, ip) => {
    if (error) return callback(error);
    const [a,b] = ip.split('.').map(Number);
    if ([0,10,127].includes(a) || a >= 224 || a === 169 && b === 254 ||
        a === 100 && b >= 64 && b <= 127 || a === 172 && b >= 16 && b <= 31 ||
        a === 192 && [0,168].includes(b) || a === 198 && [18,19].includes(b))
      return callback(new Error('Private destination'));
    callback(null, ip, 4);
  });
}

function send(url, { secret, body, signal }) {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      family: 4, lookup: publicLookup, agent: false, signal, method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json', 'Accept-Encoding': 'identity' },
    }, res => {
      const status = res.statusCode;
      if (status !== 200) res.destroy();
      resolve(new Response(status === 200 ? Readable.toWeb(res) : null, {
        status: status >= 400 && status <= 599 || status === 200 ? status : 502,
        headers: { 'content-type': /^text\/event-stream\b/i.test(res.headers['content-type']) ? 'text/event-stream' : 'application/json' },
      }));
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}

const validRaw = id => typeof id === 'string' && id.length > 0 && id.length <= 507 && !/[\x00-\x1f\x7f]/.test(id) && id === id.trim();
function parseModel(row) {
  const id = typeof row === 'string' ? row : row?.id;
  if (!validRaw(id)) return null;
  const hints = modelHints(row);
  const unsupported = /(?:embed|rerank|dall-e|gpt-image|image-generation|image-edit|text-to-image|sora-|whisper|tts-|moderation|realtime|imagen-|veo-)/i.test(id)
    || /embed|rerank|audio|speech/i.test(row.type || '')
    || !capabilities({ id, ...hints }).supportedEndpoints.length;
  return { id, ...hints, unsupported };
}

export async function createChannels(dir, readJSON, transport = send) {
  const store = new AccountStore({ platform: 'custom', dir });
  let init, warning;
  async function initialize() {
    try { await store.init(); }
    catch {
      warning = '无法打开自定义渠道密钥库，原文件已保留。请检查本机用户和文件权限后重启。';
    }
  }
  if (!dir) store.persist = () => {};
  else if (existsSync(join(dir, 'accounts.klee.json'))) await (init = initialize());
  function ensureReadable() {
    if (warning) throw new ApiError(warning, 503, 'channel_store_unavailable');
  }
  const cooldown = new Map();
  const channels = () => store.state.accounts;
  const find = id => channels().find(c => c.id === id);
  const blocked = key => (cooldown.get(key.id) || 0) > Date.now() || key.denied;
  const available = (c, key) => c.enabled && key.enabled && !blocked(key);
  function list() {
    ensureReadable();
    return channels().map(c => ({
      ...c, keys: c.keys.map(({ secret, ...key }) => ({
        ...key, mask: '••••' + (secret.length > 8 ? secret.slice(-4) : ''), cooldownUntil: cooldown.get(key.id) || 0,
      })),
    }));
  }

  async function refresh(c, key, signal) {
    try {
      const response = await transport(c.url + '/models', { secret: key.secret, signal });
      if (!response.ok) {
        await response.body?.cancel();
        if ([401,402].includes(response.status)) key.denied = true;
        key.error = '模型列表 HTTP ' + response.status;
        return;
      }
      const data = await readJSON(response, signal);
      const rows = Array.isArray(data) ? data : data?.data;
      if (!Array.isArray(rows) || rows.length > 3000) throw Error();
      const models = rows.map(parseModel).filter(m => m && !m.id.includes(key.secret));
      if (rows.length && !models.length) throw Error();
      key.models = [...new Map(models.map(m => [m.id, m])).values()];
      key.updated = Date.now();
      key.error = '';
      key.denied = false;
    } catch {
      key.error = '无法获取列表，请检查地址、网络和接口格式';
    }
  }

  async function change(body, signal) {
    if (dir) await (init ??= initialize());
    ensureReadable();
    const old = find(body?.id);
    check(body && (!body.id || old && body.version === old.version), '渠道已变更，请刷新后重试');
    const c = structuredClone(old || { id: randomUUID(), keys: [], rules: [], version: 0 });
    if (body.action === 'save') {
      const url = address(body.url);
      check(typeof body.name === 'string' && body.name.trim() && body.name.length <= 80, '请填写渠道名称');
      check(Number.isInteger(body.priority) && body.priority >= 0 && body.priority <= 999 &&
        Number.isInteger(body.limit) && body.limit >= 1 && body.limit <= 100 && typeof body.enabled === 'boolean', '调度参数无效');
      check(Array.isArray(body.keys) && body.keys.length && body.keys.length <= 20, '每个渠道支持 1–20 个密钥');
      const keys = body.keys.map(item => {
        check(typeof item?.enabled === 'boolean', '密钥状态无效');
        if (item.id) {
          const key = c.keys.find(k => k.id === item.id);
          check(key && url === c.url, '更改地址需要移除旧密钥并重新输入');
          return { ...key, enabled: item.enabled };
        }
        check(typeof item.secret === 'string' && /^[!-~]{4,2048}$/.test(item.secret), '密钥格式无效');
        return { id: randomUUID(), secret: item.secret, enabled: item.enabled, models: [] };
      });
      check(new Set(keys.map(k => k.secret)).size === keys.length, '请移除重复密钥');
      check(Array.isArray(body.rules) && body.rules.length <= 3000, '模型配置无效');
      const rules = body.rules.map(r => {
        check(validRaw(r?.id) && (r.alias === '' || isUpstreamModelId(r.alias)) &&
          typeof r.enabled === 'boolean' && typeof r.manual === 'boolean', '模型名称或映射无效，请勿使用保留前缀');
        return { id: r.id, alias: r.alias, enabled: r.enabled, manual: r.manual };
      });
      check(new Set(rules.map(r => r.id)).size === rules.length, '模型配置重复');
      Object.assign(c, { name: body.name.trim(), url, keys, rules, priority: body.priority, limit: body.limit, enabled: body.enabled });
    } else check(old && ['refresh','delete'].includes(body.action), '无效渠道操作');

    const pending = c.keys.filter(k => body.action === 'refresh' ? k.enabled : body.action === 'save' && !old?.keys.some(o => o.id === k.id));
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(25000)]);
    await Promise.all(pending.map(k => refresh(c, k, timeout)));
    signal.throwIfAborted();
    await store.mutate(state => {
      if (find(c.id)?.version !== old?.version) throw new ApiError('渠道已变更，请刷新后重试', 409);
      const index = state.accounts.findIndex(row => row.id === c.id);
      c.version++;
      if (body.action === 'delete') state.accounts.splice(index, 1);
      else if (index >= 0) state.accounts[index] = c;
      else state.accounts.push(c);
    });
    for (const k of old?.keys || []) if (body.action === 'delete' || !c.keys.some(x => x.id === k.id) ||
      pending.some(x => x.id === k.id && !x.error)) cooldown.delete(k.id);
    return list();
  }

  function accounts() {
    if (warning) return [];
    return channels().flatMap(c => {
      const rules = new Map(c.rules.map(r => [r.id, r]));
      const manual = c.rules.filter(r => r.manual).map(r => parseModel(r.id));
      return c.keys.map((key, i) => {
        const models = [];
        const discovered = new Set(key.models.map(m => m.id));
        for (const m of [...key.models, ...manual.filter(row => !discovered.has(row.id))]) {
          const rule = rules.get(m.id);
          const id = rule?.alias || m.id;
          if (rule?.enabled === false || !isUpstreamModelId(id) || m.unsupported) continue;
          models.push({ id, upstream: m.id, ...capabilities({ ...m, id }) });
        }
        return { platform: 'custom', region: c.id, uid: key.id, nickname: c.name + ' · ' + (i + 1),
          enabled: c.enabled && key.enabled, status: available(c, key) ? 'ready' : 'unavailable',
          remaining: null, inFlight: 0, priority: c.priority, concurrency: c.limit, version: c.version, models };
      });
    });
  }

  async function chat(account, body, signal) {
    const c = find(account.region);
    const key = c?.keys.find(k => k.id === account.uid);
    if (!key || c.version !== account.version || !available(c, key)) throw new ApiError('渠道暂不可用', 503, 'upstream_unavailable');
    try {
      const response = await transport(c.url + '/chat/completions', { secret: key.secret, body, signal });
      if (response.ok) return response;
      await response.body?.cancel();
      const status = response.status;
      if (find(c.id)?.version === c.version && ([401,402,429].includes(status) || status >= 500))
        cooldown.set(key.id, Date.now() + ([401,402].includes(status) ? 300000 : 30000));
      return Response.json({ error: { code: 'custom_error' } }, { status });
    } catch {
      throw new ApiError('无法连接自定义渠道', 502, 'upstream_unavailable');
    }
  }
  return { list, change, accounts, chat, configured: () => !warning && channels().length > 0 };
}
