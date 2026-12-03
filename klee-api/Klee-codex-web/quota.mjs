import {createHash} from 'node:crypto';

export const selectCodexRateLimits=response=>response?.rateLimitsByLimitId?.codex??response?.rateLimits??null;

/** 通过官方窗口时长识别额度；Free 等套餐可能只提供一个周窗口。 */
export function codexQuotaWindows(limits){
  const result={fiveHour:null,weekly:null};
  for(const value of [limits?.primary,limits?.secondary]){
    const key=value?.windowDurationMins===300?'fiveHour':value?.windowDurationMins===10080?'weekly':null;
    if(!key||typeof value.usedPercent!=='number'||!Number.isFinite(value.usedPercent)||value.usedPercent<0||value.usedPercent>100)continue;
    result[key]={usedPercent:value.usedPercent,remainingPercent:Math.round((100-value.usedPercent)*100)/100,resetAt:Number.isFinite(value.resetsAt)&&value.resetsAt>0?value.resetsAt*1000:null};
  }
  return result;
}
export function codexPoolAccount(state,inFlight=0){
  if(!state?.connected)return null;
  const email=typeof state.account?.email==='string'?state.account.email:'';
  const quotaWindows=codexQuotaWindows(state.rateLimits),windows=Object.values(quotaWindows).filter(Boolean);
  const exhausted=windows.some(window=>window.remainingPercent===0);
  const restriction=state.rateLimits?.spendControlReached===true?'已达到账号消费上限'
    :state.rateLimits?.rateLimitReachedType?'官方已限制当前账号额度使用'
    :state.ordinaryUsageAllowed===false?'官方暂不允许使用套餐内额度':null;
  return {
    uid:'codex-'+createHash('sha256').update(email||'current-account').digest('hex').slice(0,24),
    platform:'codex',nickname:email||'ChatGPT / Codex',email,region:'',enabled:true,active:true,
    plan:typeof state.account?.plan==='string'?state.account.plan.toLowerCase():'unknown',
    status:state.login?.status==='pending'?'pending':exhausted||restriction?'no_credits':'ready',
    remaining:null,limit:null,used:null,unlimited:false,unit:'Codex 额度',quotaWindows,
    ordinaryUsageAllowed:state.ordinaryUsageAllowed??null,spendControlReached:state.rateLimits?.spendControlReached??null,rateLimitReachedType:state.rateLimits?.rateLimitReachedType??null,
    quotaError:restriction||state.quotaError||(!windows.length?'尚未取得可确认的额度窗口':null),
    modelsError:state.modelsError||null,models:(state.models||[]).map(model=>({id:model.id,name:model.name})),
    inFlight:Number.isInteger(inFlight)&&inFlight>0?inFlight:0,source:'codex',quotaAt:Date.now(),
  };
}
