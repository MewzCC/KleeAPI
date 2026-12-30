import { ApiError } from './http.mjs';

const invalid = () => new ApiError('请粘贴本次授权完成后的完整回调地址。',400,'invalid_callback');

export function parseLoginCallback(value,platform) {
  if (typeof value !== 'string' || value.length>24576 || /[\r\n\\#]/.test(value)) throw invalid();
  let url;
  try { url = new URL(value.trim()); } catch { throw invalid(); }
  const trae = platform==='trae';
  const prefix = trae ? /^http:\/\/127\.0\.0\.1:18080\/authorize\?/ :
    /^http:\/\/(?:localhost|127\.0\.0\.1):1455\/auth\/callback\?/;
  if (!prefix.test(value.trim())) throw invalid();
  const q = url.searchParams;
  if (new Set(q.keys()).size!==q.size || q.has('error') ||
      !(q.get('code') || (trae && q.get('authCodeInfo')))) throw invalid();
  return url;
}

export async function completeCodexCallback(login,body) {
  const url = parseLoginCallback(body?.url,'codex');
  if (login?.status!=='pending' || !login.id || login.id!==body.id || !(login.expiresAt>Date.now())) throw invalid();
  const auth = new URL(login.url);
  const state = auth.searchParams.get('state');
  if (!state || url.searchParams.get('state')!==state ||
      auth.searchParams.get('redirect_uri')!==url.origin+url.pathname) throw invalid();
  // 只把已核对的授权码交给当前运行时，不访问用户输入的主机或跟随重定向。
  const target = new URL('http://127.0.0.1:1455/auth/callback');
  target.searchParams.set('state',state);
  target.searchParams.set('code',url.searchParams.get('code'));
  try {
    const res = await fetch(target,{redirect:'manual',signal:AbortSignal.timeout(30000)});
    await res.body?.cancel();
    if (!res.ok && ![302,303,307,308].includes(res.status)) throw invalid();
  } catch {
    throw new ApiError('Codex 未接受回调，请检查授权状态并重新登录。',400,'codex_callback_failed');
  }
}
