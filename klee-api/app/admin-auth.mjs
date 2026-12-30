import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ApiError, json, readBody } from './http.mjs';
import { atomicWrite } from './store.mjs';

const derive = promisify(scrypt);
const lifetime = 8 * 3600;
const digest = value => createHash('sha256').update(value).digest('hex');
const directory = base => join(base, 'Gateway-Chat', 'data', 'Gateway', 'admin');
const hash = (password, salt) => derive(password, Buffer.from(salt, 'hex'), 32, {
  N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024,
});

export async function setAdminPassword(base, password) {
  if (typeof password !== 'string' || password.length < 10 || Buffer.byteLength(password) > 256)
    throw Error('密码需要至少 10 个字符，最多 256 字节');
  const salt = randomBytes(16).toString('hex');
  const verifier = (await hash(password, salt)).toString('hex');
  const dir = directory(base);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicWrite(join(dir, 'credentials.json'), JSON.stringify({
    version: 1, salt, verifier, bridge: randomBytes(32).toString('hex'),
  }));
}

export function createAdminAuth(base, gateway = false) {
  const dir = directory(base);
  if (!statSync(dir, { throwIfNoEntry: false })) return null;
  let config;
  try {
    // An installation without an admin directory keeps its existing API-key mode.
    config = JSON.parse(readFileSync(join(dir, 'credentials.json'), 'utf8'));
  } catch {
    throw Error('管理登录配置无法读取');
  }
  if (config?.version !== 1 || !/^[a-f0-9]{32}$/.test(config.salt) ||
      ![config.verifier,config.bridge].every(v => /^[a-f0-9]{64}$/.test(v)))
    throw Error('管理登录配置无效');

  const file = join(dir, 'sessions.json');
  const sessions = new Map();
  const limits = new Map();
  const authenticated = new WeakSet();
  const save = () => atomicWrite(file, JSON.stringify([...sessions]));
  if (gateway) save();
  const cookie = 'klee_admin';
  const sessionId = req => {
    const token = req.headers.cookie?.match(/(?:^|;\s*)klee_admin=([a-f0-9]{64})(?:;|$)/)?.[1];
    return token && digest(token);
  };
  const setCookie = (res, token, age) => res.setHeader('Set-Cookie',
    `${cookie}=${token}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${age}`);
  let checking = false, failures = 0, blockedUntil = 0;
  async function verifyPassword(res, password, username) {
    if (blockedUntil > Date.now() || checking) {
      res.setHeader('Retry-After', Math.max(1, Math.ceil((blockedUntil - Date.now()) / 1000)));
      throw new ApiError('登录尝试过于频繁，请稍后再试', 429, 'admin_login_limited');
    }
    checking = true;
    try {
      const valid = typeof password === 'string' && Buffer.byteLength(password) <= 256 &&
        timingSafeEqual(await hash(password, config.salt), Buffer.from(config.verifier, 'hex'));
      if (!valid || username !== 'admin') {
        if (++failures >= 5) { failures = 0; blockedUntil = Date.now() + 60000; }
        throw new ApiError('账号或密码错误', 401, 'invalid_admin_credentials');
      }
      failures = 0;
    } finally { checking = false; }
  }
  async function login(req, res) {
    const body = await readBody(req, 2048);
    await verifyPassword(res, body?.password, body?.username);
    const token = randomBytes(32).toString('hex');
    sessions.delete(sessionId(req));
    for (const [id, expiry] of sessions) if (expiry <= Date.now()) sessions.delete(id);
    if (sessions.size >= 16) sessions.delete(sessions.keys().next().value);
    sessions.set(digest(token), Date.now() + lifetime * 1000);
    save();
    setCookie(res, token, lifetime);
    json(res, 200, { ok: true });
  }
  return {
    bridge: config.bridge,
    confirmPassword: (res, password) => verifyPassword(res, password, 'admin'),
    hasSession: req => authenticated.has(req),
    async handle(req, res, path, origins) {
      if (!path.startsWith('/api/') && path !== '/status') return false;
      res.setHeader('Cache-Control', 'no-store');
      if (!gateway && ['/api/pool','/api/pool/chat/completions','/api/checkin','/api/checkin/pool'].includes(path)
          && req.headers['x-klee-internal'] === config.bridge) return false;
      if (gateway && ['/api/admin/login','/api/admin/logout'].includes(path)) {
        if (req.method !== 'POST' || !origins.has(req.headers.origin) ||
            !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || ''))
          throw new ApiError('请从本机控制台登录', 403, 'invalid_origin');
        if (path === '/api/admin/login') await login(req, res);
        else {
          sessions.delete(sessionId(req));
          save();
          setCookie(res, '', 0);
          json(res, 200, { ok: true });
        }
        return true;
      }
      const id = sessionId(req);
      const expiry = id && (gateway ? sessions : new Map(JSON.parse(await readFile(file, 'utf8')))).get(id);
      if (!(expiry > Date.now())) throw new ApiError('请登录管理控制台', 401, 'admin_login_required');
      if (!['GET','HEAD'].includes(req.method) && !origins.has(req.headers.origin))
        throw new ApiError('请从管理控制台发起操作',403,'invalid_origin');
      // Per-session bucket allows dashboard bursts without throttling model traffic.
      const now = Date.now();
      const last = limits.get(id);
      const remaining = last ? Math.min(120, last.remaining + (now - last.time) / 100) : 120;
      if (remaining < 1) {
        res.setHeader('Retry-After', '1');
        throw new ApiError('管理请求过于频繁，请稍后再试', 429, 'admin_rate_limited');
      }
      if (!last && limits.size >= 32) limits.delete(limits.keys().next().value);
      limits.set(id, { time: now, remaining: remaining - 1 });
      authenticated.add(req);
      return false;
    },
  };
}
