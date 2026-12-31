import {protocolFor, protocols} from '../Klee-trae-web/routes.mjs';
import { modelHints } from './model-capabilities.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {defaultChatConcurrency,defaultPoolQueryConcurrency,defaultPoolRefreshIntervalSeconds} from './config.mjs';
import {ApiError,sessionRevoked,upstreamErrorDetail,upstreamUnauthorized} from './http.mjs';
import {createCreditEstimator} from './credit-estimate.mjs';
import {createProbeQueue,mapAccounts} from './concurrency.mjs';
import {createChatLimits,isTraeLimit,traeLimitError,traeRetryMs} from './trae-rate-limit.mjs';

const quotaCacheMs=60000;
const modelCacheMs=300000;
const estimateReuseMs=2000;
const due=(at,now,ttl,lead=0)=>!at||now<at||now-at>=ttl-lead;

/** 平台进程独占账号状态；号池只缓存无凭据的模型、额度，并保留请求生命周期内的槽位。 */
export function createPool({platform,store,adapter,fresh,chatLimitFile,chatConcurrency=defaultChatConcurrency,
  poolQueryConcurrency=defaultPoolQueryConcurrency,poolRefreshIntervalSeconds=defaultPoolRefreshIntervalSeconds,clock=Date.now}){
  const cache=new Map(),loading=new Map(),versions=new Map(),busy=new Map();
  const probe=createProbeQueue(poolQueryConcurrency);
  const cooldowns=new Map(),backgroundRetry=new Map();
  const chatLimits=platform==='trae'?createChatLimits(chatLimitFile,clock):null;
  const limitChat=(uid,delay,model)=>chatLimits?.limit(uid,delay,protocolFor(model));
  function checkChat(uid,model) {
    if(!chatLimits)return;
    const remaining=(chatLimits.get(uid,protocolFor(model))??0)-clock();
    if(remaining>0)throw traeLimitError(remaining);
  }
  // WorkBuddy 空闲账号降低后台探测频率，前台快照和实际调度仍使用原来的有效期。
  const quiet=platform==='workbuddy';
  const intervalMs=poolRefreshIntervalSeconds && Math.max(quiet?60000:0,poolRefreshIntervalSeconds*1000);
  const leadMs=Math.min(intervalMs,15000);
  const warmQuotaMs=quiet?5*60000:quotaCacheMs, warmModelsMs=quiet?30*60000:modelCacheMs;
  const shutdown=new AbortController();
  let timer,refreshing;
  const unit=region=>platform==='qoder'?(region==='cn'?'Qoder CN Credits':'Qoder Global Credits'):platform+' credits';
  const safeError=(error,fallback)=>error instanceof ApiError?error.message:fallback;
  const unavailable=message=>Object.assign(new ApiError(message,503,'no_available_account'),{retryable:true});
  /** 上游判定会话吊销时落盘标记，并把通用 HTTP 错误换成可操作提示。 */
  async function rejected(error,account){
    if(platform!=='workbuddy'||!upstreamUnauthorized(error))return error;
    await store.requireReauth(account.uid,account.accessToken).catch(()=>{});
    return new ApiError(sessionRevoked(error)?'WorkBuddy 登录会话已被上游吊销，请重新登录该账号':'WorkBuddy 登录凭证已被上游拒绝，请重新登录该账号',401,'workbuddy_reauth_required');
  }
  const cooling=region=>(cooldowns.get(region||'cn')||0)>clock();
  // 额度与目录共享查询名额。排队期间若同区域收到 429，不再向上游继续发送。
  function query(account,read,optional=false){
    const region=account.region||'cn';
    return probe(async()=>{
      if(shutdown.signal.aborted)throw unavailable('号池服务已关闭');
      if(cooling(region))throw new ApiError('上游限制查询频率，请稍后重试',429,'upstream_rate_limited');
      try{return await read();}
      catch(error){
        if(error.status===429){
          const until=clock()+1000*Math.max(60,error.retryAfterSeconds||0);
          cooldowns.set(region,Math.max(cooldowns.get(region)||0,until));
        }
        throw await rejected(error,account);
      }
    },{optional});
  }

  /** 账号修改清空全部元数据；对话完成只失效额度，不使其他账号的目录失效。 */
  function invalidate(uid,all=true){
    if(all)backgroundRetry.delete(uid);
    const pending=loading.get(uid);
    if(pending)pending.invalidated=true;
    if(all)versions.set(uid,(versions.get(uid)||0)+1);
    if(all)cache.delete(uid);else if(cache.has(uid))cache.get(uid).quotaAt=0;
  }
  function empty(summary){return {uid:summary.uid,nickname:summary.nickname||summary.uid,region:summary.region||'cn',enabled:summary.enabled!==false,status:'unknown',remaining:null,limit:null,used:null,unlimited:false,unit:unit(summary.region),quotaAt:0,modelsAt:0,models:[],quotaError:null,modelsError:null,inFlight:busy.get(summary.uid)?.size||0};}

  function applyQuota(row,quota){
    row.remaining=Number.isFinite(quota.remaining)?quota.remaining:null;
    row.limit=Number.isFinite(quota.limit)&&quota.limit>=0?quota.limit:null;
    row.used=Number.isFinite(quota.used)&&quota.used>=0?quota.used:null;
    row.unlimited=quota.unlimited===true;
    row.unit=typeof quota.unit==='string'&&quota.unit?quota.unit:unit(row.region);
    row.quotaAt=clock();
    row.quotaError=row.remaining===null&&!row.unlimited?'平台未能确认通用可用额度':null;
  }

  function recordQuota(uid,quota){
    const summary=store.list().find(account=>account.uid===uid);
    if(!summary||summary.enabled===false)return;
    const row={...empty(summary),...cache.get(uid)};
    invalidate(uid,false);
    applyQuota(row,quota);
    cache.set(uid,row);
  }

  /** 按账号合并同时到来的目录和额度查询，过期查询失败时不继续投放旧的正余额。 */
  async function metadata(uid,force=false,background=false){
    const summary=store.list().find(a=>a.uid===uid);
    if(!summary)throw unavailable('账号已移出号池');
    if(summary.enabled===false)return {...empty(summary),status:'disabled',quotaError:'账号已停用'};
    if(!force&&summary.status==='reauth')return {...empty(summary),status:'reauth',quotaError:'账号授权已失效，请重新登录'};
    const current=loading.get(uid),cached=cache.get(uid),now=clock();
    if(current&&!current.invalidated){
      // 预刷新期间仍可使用有效快照，不让后台慢请求阻塞前台。
      if(current.background&&!force&&cached?.status==='ready'&&summary.status==='ready'&&
        !due(cached.quotaAt,now,quotaCacheMs)&&!due(cached.modelsAt,now,modelCacheMs))
        return {...cached,inFlight:busy.get(uid)?.size||0};
      // 后台可能只查了余额。前台不能沿用后台较长的目录有效期。
      if(quiet&&current.background&&!background){
        const row=await current.task;
        if(!current.invalidated&&(force||(!row.quotaError&&!row.modelsError&&
            (due(row.quotaAt,clock(),quotaCacheMs)||due(row.modelsAt,clock(),modelCacheMs)))))
          return metadata(uid,force);
        return row;
      }
      return current.task;
    }
    const version=versions.get(uid)||0;
    const pending={invalidated:false,background};
    pending.task=(async()=>{
      let row={...empty(summary),...cache.get(uid),inFlight:busy.get(uid)?.size||0},account;
      const lead=background&&!quiet?leadMs:0;
      const needsQuota=force||due(row.quotaAt,now,background?warmQuotaMs:quotaCacheMs,lead);
      const needsModels=force||due(row.modelsAt,now,background?warmModelsMs:modelCacheMs,lead);
      try{
        if(!needsQuota&&!needsModels)account=await fresh(store.get(uid));
        else account=await query(summary,()=>{
          const current=store.get(uid);
          if(pending.invalidated||current.enabled===false)throw unavailable('账号状态已变化，请刷新号池');
          return fresh(current);
        });
        if(account.expiresAt&&account.expiresAt<=clock())throw new ApiError('账号授权已过期，请重新登录',401);
      }catch(error){
        row={...empty(summary),status:error.status===429?'unknown':error.code==='workbuddy_reauth_required'?'reauth':'expired',quotaError:safeError(error,'账号授权无法确认')};
        if(!pending.invalidated)cache.set(uid,row);
        return row;
      }
      let needsLogin=false;
      const read=method=>query(account,()=>{
        if(pending.invalidated)throw unavailable('账号状态已变化，请刷新号池');
        return adapter[method](account,{signal:shutdown.signal});
      });
      await Promise.all([
        needsQuota?(async()=>{try{
          applyQuota(row,await read('quota'));
        }catch(error){row.remaining=null;row.limit=null;row.used=null;row.unlimited=false;row.quotaAt=0;row.quotaError=safeError(error,'额度查询失败');if(error.code==='workbuddy_reauth_required')needsLogin=true;}})():null,
        needsModels?(async()=>{try{
          const models=await read('models');
          if(!Array.isArray(models)||!models.length||models.some(m=>typeof m?.id!=='string'||!m.id.trim()))throw new ApiError('平台未返回有效模型目录',502);
          row.models=models.map(m=>({id:m.id,...modelHints(m),...(typeof m.name==='string'?{name:m.name}:{}),...(Number.isFinite(m.context_length)?{context_length:m.context_length}:{})}));
          row.modelsAt=clock();row.modelsError=null;
        }catch(error){row.models=[];row.modelsAt=0;row.modelsError=safeError(error,'模型目录查询失败');if(error.code==='workbuddy_reauth_required')needsLogin=true;}})():null,
      ]);
      // 读取期间若有请求完成，旧样本不能覆盖失效标记或新的签到余额。
      if(pending.invalidated||(versions.get(uid)||0)!==version)return {...empty(summary),quotaError:'账号状态已变化，请刷新号池'};
      row.status=needsLogin||account.reauthRequired?'reauth':row.quotaError||row.modelsError?'unknown':row.unlimited||row.remaining>0?'ready':'no_credits';
      cache.set(uid,row);
      return {...row,inFlight:busy.get(uid)?.size||0};
    })();
    loading.set(uid,pending);
    try{
      const row=await pending.task;
      if(!pending.invalidated){
        if(row.quotaError||row.modelsError)backgroundRetry.set(uid,clock()+warmQuotaMs);
        else backgroundRetry.delete(uid);
      }
      return row;
    }finally{if(loading.get(uid)===pending)loading.delete(uid);}
  }

  async function snapshot({force=false,model}={}){
    const summaries=store.list();
    const present=new Set(summaries.map(a=>a.uid));
    for(const uid of cache.keys())if(!present.has(uid))cache.delete(uid);
    // 只跳过目录仍有效且明确不支持目标模型的账号。冷启动、换号和强刷仍走完整探测。
    const now=clock();
    const selected=force||!model?summaries:summaries.filter(a=>{
      const row=cache.get(a.uid);
      return !row?.modelsAt||row.region!==a.region||loading.has(a.uid)||now<row.modelsAt||
        now-row.modelsAt>=modelCacheMs||row.models.some(m=>m.id===model);
    });
    const rows=await mapAccounts(selected,a=>metadata(a.uid,force),poolQueryConcurrency);
    const accounts=rows.map(row=>{
      if (!chatLimits) return row;
      const cooldowns=Object.fromEntries(protocols.map(p=>[p,chatLimits.get(row.uid,p)]).filter(([,until])=>until>clock()));
      if (!Object.keys(cooldowns).length) return row;
      const until=Math.min(...row.models.map(m=>cooldowns[protocolFor(m.id)] ?? 0));
      return {...row,cooldowns,...(Number.isFinite(until)&&until>0?{cooldownUntil:until}:{})};
    });
    return {platform,fetchedAt:clock(),accounts,...(selected.length<summaries.length?{partial:true}:{})};
  }

  function shouldWarm(account){
    const {uid,region,status}=account,now=clock(),row=cache.get(uid);
    if(shutdown.signal.aborted||account.enabled===false||status==='reauth'||status==='expired'||
      cooling(region)||busy.has(uid)||loading.has(uid)||(backgroundRetry.get(uid)||0)>now)return false;
    if(quiet && account.expiresAt>now && account.expiresAt-now<=300000)return true;
    const lead=quiet?0:leadMs;
    return due(row?.quotaAt,now,warmQuotaMs,lead)||due(row?.modelsAt,now,warmModelsMs,lead);
  }

  async function warm(){
    // 后台最多并行刷新两个账号，并错开发送。只查额度和目录。
    const accounts=store.list().filter(shouldWarm);
    await mapAccounts(accounts,async account=>{
      if(!shouldWarm(account))return;
      await metadata(account.uid,false,true);
      if(!shutdown.signal.aborted&&accounts.length>1)
        await delay(250,undefined,{signal:shutdown.signal,ref:false});
    },Math.min(2,poolQueryConcurrency));
  }

  function start(){
    if(!intervalMs||timer||shutdown.signal.aborted)return;
    const tick=async()=>{
      refreshing=warm();
      try{await refreshing;}
      catch{if(!shutdown.signal.aborted)console.warn('号池预刷新未完成，将在下一轮检查。');}
      finally{
        refreshing=undefined;
        if(!shutdown.signal.aborted)timer=setTimeout(tick,intervalMs).unref();
      }
    };
    // 各平台独立进程同时启动，首轮错峰。
    timer=setTimeout(tick,Math.min(intervalMs,({workbuddy:1000,trae:2000,qoder:3000})[platform]||1000)).unref();
  }

  async function close(){
    shutdown.abort();
    clearTimeout(timer);
    if(refreshing)await Promise.allSettled([refreshing]);
  }

  /** 按指定账号调用，不改 activeUid；返回的 release 必须由流/JSON 响应的 finally 调用。 */
  async function chat(uid,request,{signal,responses=false}={}){
    checkChat(uid,request.model);
    if(signal?.aborted)throw new ApiError('请求已取消',499,'request_canceled');
    const requests=busy.get(uid)||new Set();
    if(chatConcurrency>0&&requests.size>=chatConcurrency)throw Object.assign(new ApiError(`该账号已有 ${chatConcurrency} 个并行请求`,429,'account_busy'),{retryable:true});
    const token={overlap:requests.size>0};
    // 只有首个请求可能尚未标记重叠，后续请求在创建时就已标记。
    if(requests.size===1)requests.values().next().value.overlap=true;
    requests.add(token);busy.set(uid,requests);let released=false,dispatched=false;
    const version=versions.get(uid)||0;
    const release=()=>{if(released)return;released=true;requests.delete(token);if(!requests.size)busy.delete(uid);invalidate(uid,false);};
    try{
      const row=await metadata(uid);
      if(row.status!=='ready')throw unavailable('账号暂不可用，请刷新号池');
      const account=await fresh(store.get(uid));
      if((versions.get(uid)||0)!==version||account.expiresAt&&account.expiresAt<=clock())throw unavailable('账号授权或状态已变化，请刷新号池');
      if(store.get(uid).enabled===false)throw unavailable('账号已停用');
      if(!row.enabled||account.reauthRequired||row.quotaError||row.modelsError||(!row.unlimited&&!(row.remaining>0))||!row.models.some(m=>m.id===request.model))throw unavailable('账号缺少所选模型的可确认通用额度或模型权限');
      if(signal?.aborted)throw new ApiError('请求已取消',499,'request_canceled');
      // 号池刚确认过的余额可作为调用前样本，调用完成或账号变更会立即失效。
      const age=clock()-row.quotaAt;
      const initialQuota=row.quotaAt>0&&age>=0&&age<=estimateReuseMs&&cache.get(uid)?.quotaAt===row.quotaAt?row:undefined;
      const estimateUsage=token.overlap||loading.get(uid)?.background?null:await createCreditEstimator({
        readQuota:()=>query(account,()=>adapter.quota(account,{signal:AbortSignal.any([shutdown.signal,signal].filter(Boolean))}),true),initialQuota,unit:row.unit,signal,
      });
      // 并发期间的余额差不能归属于单条请求；仅保留上游明确返回的用量。
      const finalizeUsage=async usage=>{if(!estimateUsage||token.overlap)return usage;const measured=await estimateUsage(usage);return token.overlap?usage:measured;};
      if(signal?.aborted)throw new ApiError('请求已取消',499,'request_canceled');
      const current=store.get(uid);
      if((versions.get(uid)||0)!==version||current.enabled===false||current.reauthRequired)throw unavailable('账号状态已变化，请刷新号池');
      checkChat(uid,request.model);
      dispatched=true;const response=await adapter.chat(account,request,{signal,responses});
      if(!response.ok){
        // 号池在流解析前处理 HTTP 错误。先检查结构化业务码，普通 403 不触发冷却。
        if(platform==='trae'){
          await upstreamErrorDetail(response,data=>{
            if(!isTraeLimit(platform,data))return;
            const delayMs=traeRetryMs(response.headers.get('retry-after'),clock());
            throw traeLimitError(limitChat(uid,delayMs,request.model));
          });
        }else await response.body?.cancel();
        const error=new ApiError('平台拒绝号池请求（HTTP '+response.status+'）',response.status,'upstream_http_error');
        if(response.status===401)throw await rejected(error,account);
        throw error;
      }
      return {response,release,finalizeUsage};
    }catch(error){release();if(!dispatched&&!signal?.aborted&&error instanceof ApiError&&(error.code==='account_changed'||error.status===404))throw unavailable('账号已移出号池或授权已改变');if(error instanceof ApiError&&error.status===429)error.retryable=true;throw error;}
  }
  return {snapshot,chat,invalidate,recordQuota,start,close,limitChat,checkChat};
}
