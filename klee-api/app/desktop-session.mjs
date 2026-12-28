import {randomUUID, timingSafeEqual} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {ApiError, json, readBody} from './http.mjs';
import {responsesRequest} from './responses.mjs';
import {relayCompletion} from './stream.mjs';
import {isUpstreamModelId} from './gateway-models.mjs';

export const sessionPath = base => join(base, 'Gateway-Chat', 'data', 'Gateway', 'desktop-session.json');
const unavailable = () => new ApiError('本机对话未连接或已过期',503,'klee_session_unavailable');
const invalid = () => new ApiError('本机对话参数无效',400,'invalid_request');

// A separate, expiring capability for a single local, attended conversation.
// No desktop work is ever offered to normal gateway keys or browser requests.
export function createDesktopSession(base, call) {
  const file = sessionPath(base);
  let job;
  function authorize(req, worker) {
    if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
        req.headers.origin || req.headers.forwarded || req.headers['x-forwarded-for'] ||
        req.headers['sec-fetch-site'] || !existsSync(file)) throw unavailable();
    let config;
    try { config = JSON.parse(readFileSync(file,'utf8')); } catch { throw unavailable(); }
    const key = worker ? config.worker : config.client;
    const auth = req.headers.authorization || '';
    if (config.worker===config.client || !Number.isSafeInteger(config.expires) || config.expires <= Date.now() ||
        !/^klee-[a-f0-9]{64}$/.test(key) || !/^Bearer klee-[a-f0-9]{64}$/.test(auth) ||
        !timingSafeEqual(Buffer.from(auth.slice(7)),Buffer.from(key))) throw unavailable();
    return config;
  }
  function handoff(body, config, signal, claimMs) {
    if (job) throw new ApiError('已有本机任务正在处理',429,'account_busy');
    signal.throwIfAborted();
    return new Promise((resolve,reject)=>{
      const stop = () => reject(unavailable());
      const timer = setTimeout(stop,Math.min(120000,Math.max(1,config.expires-Date.now())));
      signal.addEventListener('abort',stop,{once:true});
      // Only an unclaimed turn may switch to Lite. Never replay a claimed tool call.
      const fallback = claimMs && setTimeout(() => {
        if (!job.claimed) resolve(null);
      },claimMs);
      job = {id:randomUUID(),worker:config.worker,body,resolve,claimed:false,
        dispose(){clearTimeout(timer);clearTimeout(fallback);signal.removeEventListener('abort',stop);}};
    }).finally(()=>{job.dispose();job=undefined;});
  }
  async function tool(req,res) {
    const config = authorize(req,true);
    const input = await readBody(req,128*1024);
    if (authorize(req,true).worker !== config.worker) throw unavailable();
    if (!job || job.worker !== config.worker) return json(res,200,{state:'idle'});
    if (input?.action === 'take' && !job.claimed) {
      job.claimed = true;
      return json(res,200,{state:'pending',id:job.id,model:config.agent,
        messages:job.body.messages,tools:job.body.tools,tool_choice:job.body.tool_choice});
    }
    if (input?.action !== 'submit' || !job.claimed || input.id !== job.id) throw invalid();
    const message = {role:'assistant'};
    if (input.name) {
      if (job.body.tool_choice === 'none' || !job.body.tools?.some(t=>t.function?.name===input.name) ||
          typeof input.arguments !== 'string' || input.text) throw invalid();
      let args;
      try { args=JSON.parse(input.arguments); } catch { throw invalid(); }
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid();
      message.content=null;
      message.tool_calls=[{id:'call_'+randomUUID(),type:'function',function:{name:input.name,arguments:input.arguments}}];
    } else {
      if (typeof input.text !== 'string' || !input.text.trim() || job.body.tool_choice==='required') throw invalid();
      message.content=input.text;
    }
    job.resolve(Response.json({id:'chatcmpl-'+randomUUID(),object:'chat.completion',created:Math.floor(Date.now()/1000),
      model:job.body.model,choices:[{index:0,message,finish_reason:input.name?'tool_calls':'stop'}]}));
    json(res,200,{state:'delivered'});
  }
  return async (req,res,path) => {
    if (path==='/_local/desktop' && req.method==='POST') {
      await tool(req,res);
      return true;
    }
    if (req.headers['x-klee-desktop'] !== '1' || !['/v1/models','/v1/chat/completions','/v1/responses'].includes(path)) return false;
    const config = authorize(req,false);
    if (!isUpstreamModelId(config.lite) || !isUpstreamModelId(config.agent) || !config.uid) throw unavailable();
    const model = 'auto/desktop';
    if (path==='/v1/models' && req.method==='GET') {
      json(res,200,{object:'list',data:[{id:model,object:'model',owned_by:'klee'}]});
      return true;
    }
    if (req.method!=='POST' || path==='/v1/models') throw invalid();
    const responses = path==='/v1/responses';
    const input = await readBody(req, 64*1024);
    const body = responses ? responsesRequest(input) : input;
    if (body?.model!==model || !Array.isArray(body.messages) || !body.messages.length ||
        body.messages.some(m=>!['system','developer','assistant','user','tool'].includes(m?.role) ||
          (m.content!=null && typeof m.content!=='string')) ||
        (body.tools!=null && (!Array.isArray(body.tools) || body.tools.some(t=>t?.type!=='function'||!t.function?.name))) ||
        ![undefined,'auto','none','required'].includes(body.tool_choice)) throw invalid();
    const controller=new AbortController();
    const cancel=()=>controller.abort();
    res.once('close',cancel);
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(150000)]);
    try {
      // Use the actual platform pool so normal account and cooldown checks still run.
      // Never retry a stream, a transport failure, or a potentially executed tool.
      const desktopFirst = config.prefer === 'desktop';
      const claimMs = Math.min(60000,Math.max(100,Number(config.claimMs)||10000));
      let response = desktopFirst ? await handoff(body,config,signal,claimMs) : null;
      if (authorize(req,false).client !== config.client) throw unavailable();
      response ??= await call('trae','/api/pool/chat/completions',{
        method:'POST', signal, body:JSON.stringify({uid:config.uid,request:{...body,stream:false,model:config.lite}}),
      });
      if (response.status===429) {
        const failure=await response.json().catch(()=>null);
        const retry = response.headers.get('retry-after');
        response = !desktopFirst && failure?.error?.code==='trae_rate_limited'
          ? await handoff(body,config,signal,claimMs) : null;
        if (!response) {
          if (retry && /^\d+$/.test(retry)) res.setHeader('Retry-After', retry);
          throw new ApiError('Klee 请求受限',429,'klee_rate_limited');
        }
      }
      if (authorize(req,false).client !== config.client) throw unavailable();
      await relayCompletion(response,res,{model,signal,stream:body.stream===true,responseFormat:responses?'responses':'chat'});
      return true;
    } finally { res.off('close',cancel); }
  };
}
