import {ApiError} from './http.mjs';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {atomicWrite} from './store.mjs';

const day = 86400000;
const cnOffset = 8 * 3600000;

// TRAE CN documents 4011 as a daily chat limit. Midnight is a local retry
// policy, not an upstream guarantee. An explicit Retry-After takes precedence.
export function traeRetryMs(retryAfter, now = Date.now()) {
  const delay = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now;
  if (Number.isSafeInteger(delay) && delay > 0 && Number.isSafeInteger(now + delay)) return delay;
  return day - ((now + cnOffset) % day);
}

export function traeLimitError(remainingMs = traeRetryMs()) {
  const seconds = Math.max(1, Math.ceil(remainingMs / 1000));
  return Object.assign(new ApiError(
    `Trae 对话接口用量受限（4011），${seconds} 秒后可重试`, 429, 'trae_rate_limited',
  ), {retryable:true, retryAfterSeconds:seconds});
}

// Do not store credentials, messages or raw account identifiers in the retry cache.
export function createChatLimits(file, clock) {
  const deadlines = new Map();
  // 历史文件来自 SOLO，保留原有键和到期时间。
  const key = (uid, protocol = 'solo') => createHash('sha256').update(protocol === 'solo' ? String(uid) : JSON.stringify([uid,protocol])).digest('hex');
  if (file && existsSync(file)) {
    try {
      for (const [id, until] of Object.entries(JSON.parse(readFileSync(file, 'utf8')))) {
        if (/^[a-f0-9]{64}$/.test(id) && Number.isSafeInteger(until) && until > clock()) deadlines.set(id,until);
      }
    } catch { console.warn('Trae 对话冷却记录无法读取'); }
  }
  return {
    get:(uid,protocol) => deadlines.get(key(uid,protocol)),
    limit(uid, delay, protocol) {
      const now = clock();
      for (const [id, until] of deadlines) if (until <= now) deadlines.delete(id);
      const id = key(uid,protocol);
      const until = Math.max(now + (delay ?? traeRetryMs(null, now)), deadlines.get(id) ?? 0);
      deadlines.set(id,until);
      if (file) {
        try { atomicWrite(file, JSON.stringify(Object.fromEntries(deadlines))); }
        catch { console.warn('Trae 对话冷却记录保存失败，当前进程仍保留冷却'); }
      }
      return until - now;
    },
  };
}

export function isTraeLimit(platform, data) {
  return platform === 'trae' && [4011, '4011', 'trae_rate_limited'].includes(data?.error?.code ?? data?.code);
}
