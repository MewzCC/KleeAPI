import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,rmSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {createCodexProvider} from './provider.mjs';
import {authExpiry,codexAuthFile,readCodexAuth} from './auth-file.mjs';
import {codexPoolAccount} from './quota.mjs';
import {ApiError} from '../app/http.mjs';
import {atomicWrite} from '../app/store.mjs';
import {createConcurrencyLimiter} from '../app/concurrency.mjs';
import {defaultChatConcurrency,defaultImageConcurrency} from '../app/config.mjs';
import {startImageCleanup} from './image-retention.mjs';

const quotaVersion=Symbol('quotaVersion');
const validId=id=>id==='legacy'||typeof id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
const busyError=()=>new ApiError('该账号正在执行请求，请完成或取消后再更改登录',409,'codex_busy');
async function waitFor(task,signal){
  if(!signal)return task;if(signal.aborted)throw canceled(signal);
  let abort;try{return await Promise.race([task,new Promise((_,reject)=>{abort=()=>reject(canceled(signal));signal.addEventListener('abort',abort,{once:true});})]);}finally{signal.removeEventListener('abort',abort);}
}
const canceled=signal=>signal?.reason instanceof ApiError?signal.reason:new ApiError('请求已取消',499,'request_canceled');

/** 各账号原生授权原地隔离；索引只保存不含凭据的 ID 和启停状态。 */
export function createCodexPool({base,executable,chatConcurrency=defaultChatConcurrency,imageConcurrency=defaultImageConcurrency,providerFactory=createCodexProvider,clock=Date.now}={}){
  const home=join(base,'Gateway-Chat','data','Gateway','codex'),file=join(home,'accounts.json');
  let entries=[],closed=false,managing=false,pendingUid=null,sequence=0;
  const providers=new Map(),cache=new Map(),loading=new Map(),versions=new Map(),busy=new Map(),turns=new Map(),changing=new Set(),restricted=new Map();
  const slots=createConcurrencyLimiter({limit:chatConcurrency,code:'codex_concurrency_limit'});
  const images=createConcurrencyLimiter({limit:imageConcurrency,code:'codex_image_concurrency_limit',message:`GPT 生图并发已达到配置上限 ${imageConcurrency}，请稍后重试`});
  const textBusy=new Map();
  const renewal=new Map();
  let renewing;
  function persist(next){mkdirSync(home,{recursive:true,mode:0o700});atomicWrite(file,JSON.stringify({version:1,accounts:next},null,2));entries=next;}
  if(existsSync(file)){
    try{
      if(statSync(file).size>65536)throw Error();const saved=JSON.parse(readFileSync(file,'utf8'));
      if(saved.version!==1||!Array.isArray(saved.accounts)||saved.accounts.length>64||saved.accounts.some(row=>!validId(row?.uid)||typeof row.enabled!=='boolean')||new Set(saved.accounts.map(row=>row.uid)).size!==saved.accounts.length)throw Error();
      entries=saved.accounts.map(({uid,enabled})=>({uid,enabled}));
    }catch{throw new ApiError('GPT 账号索引损坏，原文件已保留，请检查本地账号数据',503,'codex_account_store_invalid');}
  }else if(existsSync(join(home,'integration.json'))||existsSync(join(home,'auth.json')))persist([{uid:'legacy',enabled:true}]);
  const imageCleanup=startImageCleanup(base);
  function entry(uid){const row=entries.find(row=>row.uid===uid);if(!row)throw new ApiError('GPT 账号不存在',404,'codex_account_not_found');return row;}
  const accountHome=row=>row.uid==='legacy'?home:join(home,'accounts',row.uid);
  function provider(row){
    if(!providers.has(row.uid))providers.set(row.uid,providerFactory({base,executable,chatConcurrency,imageConcurrency,uid:row.uid,home:accountHome(row)}));
    return providers.get(row.uid);
  }
  function invalidate(uid){versions.set(uid,(versions.get(uid)||0)+1);cache.delete(uid);}
  // 只唤醒即将过期的空闲账号，续期与登录、退出及请求调度互斥。
  async function renewOne(row){
    const {uid}=row;
    if(closed||!row.enabled||busy.get(uid)||changing.has(uid)||loading.has(uid)||
       (currentLogin()?.uid===uid&&currentLogin()?.status==='pending'))return;
    const last=renewal.get(uid);
    let expires;
    try{expires=authExpiry(readCodexAuth(accountHome(row),false));}catch{return;}
    if(!expires||expires>clock()+15*60000){
      renewal.delete(uid);
      return;
    }
    if(last?.expires===expires&&last.next>clock())return;
    changing.add(uid);
    invalidate(uid);
    try{
      await provider(row).renewAuth();
      const updated=authExpiry(readCodexAuth(accountHome(row),false));
      if(!updated||updated<=expires)throw Error('expiry unchanged');
      renewal.delete(uid);
      restricted.delete(uid);
    }catch(error){
      const failures=(last?.failures||0)+1;
      const required=error.code==='codex_login_required';
      const delay=Math.min(60,5*2**(failures-1));
      renewal.set(uid,{failures,next:required?Infinity:clock()+delay*60000,expires,required,
        message:required?'登录授权已失效，请重新登录。':expires<=clock()?'授权已过期，自动续期失败，请检查网络或重新登录。':'自动续期暂未成功，将稍后重试。'});
    }finally{
      changing.delete(uid);
      invalidate(uid);
    }
  }
  function renewDue(){
    if(!renewing)renewing=(async()=>{
      for(const {uid} of [...entries]){
        if(closed)break;
        const row=entries.find(item=>item.uid===uid);
        if(row)await renewOne(row);
      }
    })().finally(()=>{renewing=null;});
    return renewing;
  }
  const runRenewal=()=>{void renewDue().catch(()=>{});};
  const initialRenewal=setTimeout(runRenewal,10000);
  const renewalTimer=setInterval(runRenewal,5*60000);
  initialRenewal.unref();
  renewalTimer.unref();
  async function read(row,force){
    while(!closed&&entries.some(item=>item.uid===row.uid)){
      const version=versions.get(row.uid)||0,saved=cache.get(row.uid);
      if(!force&&saved&&saved.version===version&&clock()-saved.at<5000)return {state:saved.state,version};
      let pending=loading.get(row.uid);
      if(!pending||pending.version!==version){
        const task=provider(row).status().then(state=>{
          if((versions.get(row.uid)||0)===version&&entries.some(item=>item.uid===row.uid))cache.set(row.uid,{at:clock(),version,state});
          return state;
        }).finally(()=>{if(loading.get(row.uid)?.promise===task)loading.delete(row.uid);});
        pending={version,promise:task};loading.set(row.uid,pending);
      }
      const state=await pending.promise;
      // 已结束请求或更换授权后，旧查询既不能填回缓存，也不能参与下一次调度。
      if((versions.get(row.uid)||0)===version)return {state,version};
      force=true;
    }
    return null;
  }
  async function collect(force=false){
    if(closed)return [];
    const result=[],current=[...entries];
    for(let i=0;i<current.length;i+=3)result.push(...await Promise.all(current.slice(i,i+3).map(async row=>{const value=await read(row,force);return {...value?.state,uid:row.uid,[quotaVersion]:value?.version};})));
    if(closed)return [];
    const rows=result.filter(row=>entries.some(item=>item.uid===row.uid)).map(state=>({...state,enabled:entry(state.uid).enabled,inFlight:busy.get(state.uid)||0}));
    const identities=[];
    for(const row of [...rows].sort((left,right)=>Number(right.enabled)-Number(left.enabled))){
      if(row.connected){
        const id=provider(row).identity?.(),email=row.account?.email?.trim().toLowerCase();
        const duplicate=identities.find(other=>id&&other.id?id===other.id&&(!email||!other.email||email===other.email):email&&email===other.email);
        if(duplicate)row.duplicateOf=duplicate.uid;else identities.push({id,email,uid:row.uid});
      }
      const restriction=restricted.get(row.uid);
      if(restriction&&restriction.until>clock())row.quotaError=restriction.message;else restricted.delete(row.uid);
      const failure=renewal.get(row.uid);
      if(failure&&row.enabled){
        row.renewalError=failure.message;
        if(failure.required||failure.expires<=clock())row.quotaError=failure.message;
      }
    }
    if(rows.some(row=>row[quotaVersion]!== (versions.get(row.uid)||0)))return collect();
    return rows;
  }

  function accountRow(state){
    const account=codexPoolAccount(state,busy.get(state.uid)||0);if(!account)return null;
    return {...account,uid:state.uid,enabled:state.enabled,active:false,...(state.duplicateOf?{duplicateOf:state.duplicateOf,status:'duplicate',quotaError:'同一 ChatGPT 账号已在号池中，不重复计算额度'}:{}),...(!state.enabled?{status:'disabled'}:{})};
  }
  const eligible=state=>{const row=accountRow(state);return row?.enabled&&!state.duplicateOf&&!changing.has(state.uid)&&row.status==='ready'&&!row.quotaError&&!row.modelsError;};
  function modelsOf(states){
    const models=new Map();
    for(const state of states.filter(row=>row.connected&&row.enabled&&!row.duplicateOf))for(const model of state.models||[]){
      const current=models.get(model.id)||{...model,availableAccounts:0};if(eligible(state))current.availableAccounts++;models.set(model.id,current);
    }
    return [...models.values()];
  }
  // 授权仅存在于启动它的运行时。回调不等待其他账号刷新额度和模型目录。
  function currentLogin(){
    const login=providers.get(pendingUid)?.currentLogin?.();
    return login?{...login,uid:pendingUid}:null;
  }
  async function status(){
    const accounts=await collect(true),models=modelsOf(accounts);
    const last=accounts.findLast(row=>row.login);
    const connected=accounts.some(row=>row.connected&&!row.duplicateOf),available=!accounts.length||accounts.some(row=>row.available);
    return {available,connected,account:null,rateLimits:null,quotaWindows:null,accounts,models,imageGeneration:models.some(model=>model.id==='codex/image-generation'),
      login:currentLogin()??(last?{...last.login,uid:last.uid}:null),inFlight:slots.active+images.active,concurrencyLimit:chatConcurrency,textInFlight:slots.active,imageInFlight:images.active,imageConcurrencyLimit:imageConcurrency,
      ...(!available?{error:accounts.find(row=>row.error)?.error}:{}),
      ...(connected&&!models.length&&accounts.some(row=>row.modelsError)?{modelsError:'已连接账号的模型目录暂时无法读取'}:{})};
  }
  async function snapshot(){const states=await collect();return {accounts:states.map(accountRow).filter(Boolean),models:modelsOf(states),error:states.length&&states.every(row=>!row.available)?'GPT 账号运行时暂不可用':null};}
  async function manage(operation){
    if(closed)throw new ApiError('GPT 号池已关闭',503,'codex_runtime_closed');
    if(managing)throw new ApiError('账号管理操作正在进行，请稍后重试',409,'codex_busy');
    managing=true;try{return await operation();}finally{managing=false;}
  }
  async function importAuth(input){return manage(async()=>{
    const auth=codexAuthFile(input);
    if(currentLogin()?.status==='pending')throw new ApiError('请先完成或取消网页登录。',409,'codex_login_pending');
    const identity=createHash('sha256').update(auth.tokens.account_id).digest('hex');
    if(entries.some(row=>provider(row).identity?.()===identity))
      throw new ApiError('该 ChatGPT 账号已存在，未覆盖原授权。',409,'codex_duplicate_account');
    if(entries.length>=64)throw new ApiError('GPT 号池最多保留 64 个账号',429,'codex_account_limit');
    const row={uid:randomUUID(),enabled:true};
    const dir=accountHome(row);
    mkdirSync(join(home,'accounts'),{recursive:true,mode:0o700});
    mkdirSync(dir,{mode:0o700});
    try{
      atomicWrite(join(dir,'auth.json'),JSON.stringify(auth,null,2)+'\n');
      await provider(row).loadAuthFile();
      persist([...entries,row]);
    }catch(error){
      const unused=providers.get(row.uid);
      providers.delete(row.uid);
      try{await unused?.close();}finally{rmSync(dir,{recursive:true,force:true});}
      if(error instanceof ApiError)throw error;
      throw new ApiError('无法加载 auth.json，未添加账号。',400,'codex_auth_import_failed');
    }
    await renewOne(row);
    return {uid:row.uid};
  });}
  function exportAuth(uid,preview){
    const row=entry(uid);
    if(busy.get(uid)||changing.has(uid)||(currentLogin()?.uid===uid&&currentLogin()?.status==='pending'))throw busyError();
    return readCodexAuth(accountHome(row),preview);
  }
  async function login(uid,method){return manage(async()=>{
    const current=currentLogin();
    if(current?.status==='pending'){
      if(current.expiresAt>clock())throw new ApiError('请先完成或取消当前网页登录，再添加其他账号',409,'codex_login_pending');
      await provider(entry(current.uid)).cancelLogin();
      invalidate(current.uid);
    }
    let row;if(uid!==undefined)row=entry(uid);else{
      if(entries.length>=64)throw new ApiError('GPT 号池最多保留 64 个账号',429,'codex_account_limit');
      row={uid:randomUUID(),enabled:true};
    }
    if(busy.get(row.uid)||changing.has(row.uid))throw busyError();changing.add(row.uid);invalidate(row.uid);
    try{
      const result=await provider(row).login(method);
      if(uid===undefined)persist([...entries,row]);
      renewal.delete(row.uid);
      pendingUid=row.uid;
      return {...result,uid:row.uid};
    }catch(error){
      if(uid===undefined){
        const unused=providers.get(row.uid);
        providers.delete(row.uid);
        await unused?.close();
      }
      throw error;
    }
    finally{changing.delete(row.uid);invalidate(row.uid);restricted.delete(row.uid);}
  });}
  async function cancelLogin(){return manage(async()=>{
    if(currentLogin()?.status!=='pending')return {ok:true};
    const uid=pendingUid;await provider(entry(uid)).cancelLogin();invalidate(uid);pendingUid=null;return {ok:true};
  });}
  async function logout(uid){return manage(async()=>{
    if(uid===undefined){if(entries.length!==1)throw new ApiError('请指定要退出的 GPT 账号',400,'codex_account_required');uid=entries[0].uid;}
    const row=entry(uid);if(busy.get(uid)||changing.has(uid))throw busyError();changing.add(uid);invalidate(uid);
    try{
      await provider(row).logout();persist(entries.filter(item=>item.uid!==uid));invalidate(uid);restricted.delete(uid);turns.delete(uid);if(pendingUid===uid)pendingUid=null;
      await provider(row).close();providers.delete(uid);renewal.delete(uid);return {ok:true};
    }finally{changing.delete(uid);}
  });}
  async function setEnabled(uid,enabled){return manage(async()=>{
    entry(uid);if(changing.has(uid))throw busyError();
    if(typeof enabled!=='boolean')throw new ApiError('enabled 必须为布尔值',400,'codex_invalid_request');
    persist(entries.map(row=>row.uid===uid?{...row,enabled}:row));return {ok:true};
  });}
  function decrement(map,uid){
    const count=(map.get(uid)||1)-1;
    if(count)map.set(uid,count);else map.delete(uid);
  }
  const retryable=new Set(['codex_login_required','codex_permission_denied','codex_quota_exhausted',
    'codex_upstream_error','upstream_unavailable','codex_invalid_response','codex_first_timeout']);

  async function run(kind,{body,signal,onDelta,onReasoning,onToolCall,onFirstOutput,onProgress,onAccount,onEvent,preferredUid,pinnedUid,firstOutputMs=300000}={}){
    if(closed)throw new ApiError('GPT 号池已关闭',503,'codex_runtime_closed');
    if(signal?.aborted)throw canceled(signal);
    if(typeof body?.model!=='string')throw new ApiError('需要 Codex 模型 ID',400,'codex_invalid_request');
    const image=kind==='image',release=(image?images:slots).acquire();
    let generated=false,previous;
    const started=()=>{if(!generated){generated=true;onFirstOutput?.();}};
    try{
      for(let attempt=1;attempt<=2;attempt++){
        let states;
        do{states=await waitFor(collect(),signal);}while(states.some(row=>row[quotaVersion]!== (versions.get(row.uid)||0)));
        if(signal?.aborted)throw canceled(signal);
        if(!states.some(row=>row.connected))throw new ApiError('请先添加并登录 ChatGPT 账号',401,'codex_login_required');
        const candidates=states.filter(row=>(!pinnedUid||row.uid===pinnedUid)&&row.uid!==previous?.uid&&eligible(row)&&row.models.some(model=>model.id===body.model)
          &&(image||chatConcurrency===0||(textBusy.get(row.uid)||0)<chatConcurrency));
        candidates.sort((left,right)=>Number(right.uid===preferredUid)-Number(left.uid===preferredUid)||(busy.get(left.uid)||0)-(busy.get(right.uid)||0)||(turns.get(left.uid)||0)-(turns.get(right.uid)||0));
        const selected=candidates[0];
        if(!selected)throw previous?.error || new ApiError('GPT 号池没有具备所选模型权限和可用额度的已启用账号',503,'codex_no_available_account');
        const {uid}=selected,client=provider(entry(uid));
        busy.set(uid,(busy.get(uid)||0)+1);
        turns.set(uid,++sequence);
        if(!image)textBusy.set(uid,(textBusy.get(uid)||0)+1);
        try{
          onAccount?.({uid,nickname:selected.account?.email||uid,attempt,previousCode:previous?.error?.code});
          const metadata=selected.models.find(model=>model.id===body.model);
          const timed=!image && client.responses && attempt===1 && candidates.length>1;
          const timeout=timed ? new AbortController() : null;
          const current=timed ? AbortSignal.any([signal,timeout.signal].filter(Boolean)) : signal;
          const timer=timed ? setTimeout(()=>timeout.abort(new ApiError('GPT 账号等待首次输出超时',504,'codex_first_timeout')),Math.min(30000,firstOutputMs/2)) : null;
          const progress=()=>{clearTimeout(timer);started();};
          try{
            const result=await client[kind]({body,signal:current,metadata,onDelta,onReasoning,onToolCall,onFirstOutput:progress,onProgress,onEvent});
            current?.throwIfAborted();
            return result;
          }catch(error){
            throw current?.aborted ? canceled(current) : error;
          }finally{clearTimeout(timer);}
        }catch(error){
          if(['codex_quota_exhausted','codex_login_required'].includes(error.code))restricted.set(uid,{until:clock()+30000,message:error.message});
          // Only a native text request that has not started output may switch once.
          if(image || !client.responses || attempt===2 || candidates.length<2 || generated || signal?.aborted || closed || !retryable.has(error.code))throw error;
          previous={uid,error};
        }finally{
          decrement(busy,uid);
          if(!image)decrement(textBusy,uid);
          invalidate(uid);
        }
      }
    }finally{release();}
  }
  return {status,snapshot,login,currentLogin,cancelLogin,logout,setEnabled,importAuth,exportAuth,chat:options=>run('chat',options),responses:options=>run('responses',options),image:options=>run('image',options),
    renewDue,
    async close(){
      closed=true;clearTimeout(initialRenewal);clearInterval(renewalTimer);
      await Promise.all([imageCleanup.close(),renewing,...[...providers.values()].map(value=>value.close())]);
    },
  };
}
