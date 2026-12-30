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
  if (login?.status!=='pending' || login.userCode || !login.id || login.id!==body.id || !(login.expiresAt>Date.now()))
    throw new ApiError('这次登录已结束或过期，请重新打开官方登录页。',409,'codex_login_expired');
  const auth = new URL(login.url);
  const state = auth.searchParams.get('state');
  if (!state || url.searchParams.get('state')!==state ||
      auth.searchParams.get('redirect_uri')!==url.origin+url.pathname) throw invalid();
  // 只把已核对的授权码交给当前运行时，不访问用户输入的主机或跟随重定向。
  const target = new URL('http://127.0.0.1:1455/auth/callback');
  target.searchParams.set('state',state);
  target.searchParams.set('code',url.searchParams.get('code'));
  try {
    const options={redirect:'manual',signal:AbortSignal.timeout(25000)};
    const res = await fetch(target,options);
    await res.body?.cancel();
    if (res.ok) return;
    if (![302,303,307,308].includes(res.status)) throw invalid();
    // 本地 Codex 可能要收到 /success 才结束登录。只访问固定路径，不转发 Location 中的凭据。
    const next=new URL(res.headers.get('location')||'',target);
    if (!['http://127.0.0.1:1455','http://localhost:1455'].includes(next.origin) ||
        next.username || next.password || next.pathname!=='/success') throw invalid();
    const finished=await fetch(new URL('/success',target),options);
    await finished.body?.cancel();
    if (!finished.ok) throw invalid();
  } catch {
    throw new ApiError('Codex 未能完成回调，请检查登录状态和服务器网络后重新授权。',400,'codex_callback_failed');
  }
}
