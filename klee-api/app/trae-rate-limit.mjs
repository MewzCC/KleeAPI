import {ApiError} from './http.mjs';

export const traeCooldownMs = 60000;

export function traeLimitError(remainingMs = traeCooldownMs) {
  const seconds = Math.max(1, Math.ceil(remainingMs / 1000));
  return Object.assign(new ApiError(
    `Trae 请求过于频繁（4011），请在 ${seconds} 秒后重试`, 429, 'trae_rate_limited',
  ), {retryable:true, retryAfterSeconds:seconds});
}

export function isTraeLimit(platform, data) {
  return platform === 'trae' && [4011, '4011', 'trae_rate_limited'].includes(data?.error?.code ?? data?.code);
}
