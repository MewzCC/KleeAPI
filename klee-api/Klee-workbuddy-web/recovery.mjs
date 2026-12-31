import {createHash} from 'node:crypto';
import {ApiError, sessionRevoked, upstreamErrorDetail, upstreamUnauthorized} from '../app/http.mjs';

// 只记录脱敏账号标识、接口和固定原因，不输出令牌、用户信息或上游原文。
export function authEvent(account, operation, reason) {
  const id = createHash('sha256').update(account.uid).digest('hex').slice(0,12);
  console.warn('[workbuddy-auth]', new Date().toISOString(), id, operation, reason);
}

/** 只处理上游 HTTP 401，流开始后不再接管响应。所有入口共用服务已有的单账号续期锁。 */
export function withRecovery(provider, {store, refresh, reject, refreshing, stamp}) {
  const cooldown = new Map();
  const pending = () => new ApiError('WorkBuddy 暂未接受授权，请稍后刷新',502,'workbuddy_auth_pending');

  async function invoke(method, account, args) {
    const result = await provider[method](account,...args);
    if (method==='chat' && result.status===401) {
      const detail = await upstreamErrorDetail(result);
      await result.body?.cancel().catch(()=>{});
      throw new ApiError('上游返回 HTTP 401',401,'upstream_http_error',detail);
    }
    return result;
  }

  async function request(method, account, args) {
    // 额度和模型读取可能共用同一个对象，迟到的 401 必须绑定发送时的凭据。
    const original = {...account};
    const signal = args[0]?.signal;
    let renewed;
    try {
      return await invoke(method,original,args);
    } catch (error) {
      if (!upstreamUnauthorized(error)) throw error;
      signal?.throwIfAborted();
      if (sessionRevoked(error)) throw await reject(error,original,method);
      const current = store.get(original.uid);
      if (current.enabled===false || current.region!==original.region)
        throw new ApiError('账号状态已变化，请重新读取账号',409,'account_changed');
      if (current.reauthRequired) throw new ApiError('请重新登录 WorkBuddy 账号',401,'workbuddy_reauth_required');
      const recent = cooldown.get(current.uid);
      if (stamp(current)!==stamp(original)) {
        // 只跟随同一凭据触发的续期，不能在用户重新登录后重放旧聊天。
        if (recent?.original!==stamp(original) || recent.stamp!==stamp(current))
          throw new ApiError('账号授权已变化，请重新读取账号',409,'account_changed');
        renewed = current;
      } else {
        if (!current.refreshToken) throw await reject(error,current,method);
        if (!refreshing.has(current.uid)) {
          if (recent?.until>Date.now() && recent.stamp===stamp(current)) throw pending();
          for (const [key,entry] of cooldown) if (entry.until<=Date.now()) cooldown.delete(key);
          cooldown.set(current.uid,{stamp:stamp(current),until:Date.now()+60000});
          authEvent(current,method,'401_renew');
        }
        renewed = await refresh(current);
        cooldown.set(current.uid,{original:stamp(current),stamp:stamp(renewed),until:Date.now()+60000});
      }
    }
    signal?.throwIfAborted();
    const latest = store.get(original.uid);
    if (latest.enabled===false || latest.reauthRequired || stamp(latest)!==stamp(renewed))
      throw new ApiError('账号状态已变化，请重新读取账号',409,'account_changed');
    Object.assign(account,latest);
    // 领取有副作用，由签到流程用新凭据复查结果，绝不自动重领。
    if (method==='claim') throw new ApiError('授权已刷新，请确认签到结果',502,'workbuddy_checkin_unconfirmed');
    try {
      return await invoke(method,latest,args);
    } catch (error) {
      if (!upstreamUnauthorized(error)) throw error;
      if (sessionRevoked(error)) throw await reject(error,latest,method);
      authEvent(latest,method,'401_after_renew');
      throw pending();
    }
  }

  const wrapped = {...provider};
  for (const method of ['quota','models','checkin','claim','chat']) {
    if (typeof provider[method]==='function')
      wrapped[method] = (account,...args)=>request(method,account,args);
  }
  return wrapped;
}
