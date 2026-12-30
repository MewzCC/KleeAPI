import {completeCodexCallback} from './login-callback.mjs';
import { capabilities, selectModels } from './model-capabilities.mjs';
import { clientModel, clientError, cleanMetadata } from './public-api.mjs';
import {randomUUID} from 'node:crypto';
import {createCodexPool} from '../Klee-codex-web/accounts.mjs';
import {ApiError,json,readBody} from './http.mjs';
import {usageFields} from './gateway-usage.mjs';
import {isGatewayModelId} from './gateway-models.mjs';

import {codexResponsesRequest,createCodexResponse} from './codex-responses.mjs';
import {codexTokenLimits} from '../Klee-codex-web/chat-request.mjs';
import {checkTool, createAffinity, maxEmptyRetries} from './completion-guard.mjs';
import {startHeartbeat,watchCompletion} from './completion-watch.mjs';

const publicCodexId = id => id.replace(/^codex\//, 'Klee/');
function publicModels(state){
  return {...state,
    ...(Array.isArray(state.models)?{models:state.models.map(model=>typeof model==='string'?publicCodexId(model):{...model,id:publicCodexId(model.id),...capabilities({...model,id:publicCodexId(model.id)},true),...(Array.isArray(model.canonicalIds)?{canonicalIds:model.canonicalIds.map(publicCodexId)}:{})})}:{}),
    ...(Array.isArray(state.accounts)?{accounts:state.accounts.map(publicModels)}:{}),
  };
}

/** Codex 使用账号限额窗口，与原有积分号池独立调度。 */
export function createCodexRoutes({base,executable,chatConcurrency,imageConcurrency,provider=createCodexPool({base,executable,chatConcurrency,imageConcurrency}),usageLog,controllers,lookup=(_req,_res,task)=>task,timeoutMs,idleTimeoutMs,heartbeatIntervalMs,maxRequestBytes=32*1024*1024,modelHealth}={}) {
  const affinity=createAffinity();
  const published=async state=>{
    const value=publicModels(state);
    const models=value.models.filter(model=>isGatewayModelId(model.id)&&(!modelHealth||modelHealth.enabled(model.id)));
    return {...value,models,imageGeneration:models.some(m=>m.id==='Klee/image-generation')};
  };
  async function completion(req,res,body,image=false,responses=false,routing,firstOutputMs=timeoutMs){
    const native=responses && typeof provider.responses==='function';
    const requestBody=responses&&!native?codexResponsesRequest(body):body;
    if (image && body?.model !== 'Klee/image-generation') throw new ApiError('生图需要 Klee/image-generation',400,'codex_invalid_request');
    const upstreamBody={...requestBody,model:typeof body?.model==='string'?body.model.replace(/^Klee\//,'codex/'):body?.model};
    if (!image) {
      const ignored=codexTokenLimits(body,responses?['max_output_tokens']:['max_tokens','max_completion_tokens']);
      if (ignored.length && !res.headersSent) {
        res.setHeader('X-Klee-Ignored-Parameters',ignored.join(', '));
        res.setHeader('X-Klee-Token-Limit-Supported','false');
      }
      if(!responses){delete upstreamBody.max_tokens;delete upstreamBody.max_completion_tokens;}
    }
    const controller=new AbortController();controllers.add(controller);
    const watch=watchCompletion(req,res,controller,{firstMs:firstOutputMs,idleMs:idleTimeoutMs,
      stream:false,
      firstError:()=>new ApiError('Codex 请求超时，未自动重试',504,'codex_timeout')});
    const onFirstOutput=()=>{if(routing)routing.generated=true;watch.progress();};
    const id='chatcmpl-'+randomUUID(),created=Math.floor(Date.now()/1000),started=performance.now(),recordVersion=usageLog.recordVersion();
    const record={id:randomUUID(),requestId:routing?.requestId ?? res.getHeader?.('X-Request-ID'),startedAt:Date.now(),model:String(body?.model||'').slice(0,256),upstreamModel:image?null:String(upstreamBody.model||'').slice(6),platform:'codex',region:null,account:null,stream:!image&&body.stream===true,attempts:1,status:'success',httpStatus:200,errorCode:null};
    const session=routing?.session ?? affinity(req,body);
    const budget=routing ?? {emptyRetries:0};
    let usage, selected, emitted=false, stage, at, pinned;
    record.stages=[];
    record.routeMs=routing ? Math.round(started-routing.started) : 0;
    const run=async (kind,options)=>{
      for(;;){
        controller.signal.throwIfAborted();
        stage={platform:'codex',frames:0};
        at=performance.now();
        record.stages.push(stage);
        try{
          const result=await provider[kind]({...options,preferredUid:session.preferred?.startsWith('codex:') ? session.preferred.slice(6) : undefined,
            pinnedUid:pinned,firstOutputMs,
            onFirstOutput:()=>{stage.firstOutputMs ??= Math.round(performance.now()-at);onFirstOutput();}});
          if(result.toolCalls?.length){
            stage.toolStarted=true;
            for(const call of result.toolCalls)checkTool(call.function?.name,call.function?.arguments);
            stage.toolsValidated=true;
          }
          if(selected)session.remember?.('codex:'+selected);
          return result;
        }catch(error){
          stage.errorCode=error instanceof ApiError ? error.code : 'codex_error';
          if(error.toolIssue)stage.toolIssue=error.toolIssue;
          const badTool=error.code==='incomplete_tool_call';
          if(badTool)stage.toolStarted=true;
          if((!badTool && error.code!=='codex_empty_response')||emitted||stage.toolSent||controller.signal.aborted||res.destroyed||
              budget.emptyRetries>=maxEmptyRetries){
            if(emitted || stage.toolStarted || error.code==='codex_empty_response' || error.code==='incomplete_tool_call')budget.committed=true;
            throw error;
          }
          if(stage.reasoning)pinned=selected;
          budget.emptyRetries++;
          if(badTool)record.toolRetries=(record.toolRetries??0)+1;
          else record.emptyRetries=(record.emptyRetries??0)+1;
          record.attempts++;
        }finally{stage.durationMs=Math.round(performance.now()-at);}
      }
    };
    const onAccount=account=>{
      record.account=String(account.nickname||account.uid).replace(/[\x00-\x1f\x7f]/g,' ').slice(0,240);
      selected=account.uid;
      if(!stage)return;
      if(account.attempt>1){
        record.attempts++;
        stage.durationMs=Math.round(performance.now()-at);
        stage.errorCode=account.previousCode || 'codex_error';
        at=performance.now();
        stage={platform:'codex',frames:0};
        record.stages.push(stage);
      }else stage.selectMs=Math.round(performance.now()-at);
    };
    const frame=data=>{
      const delta=data.choices?.[0]?.delta;
      if(delta?.reasoning_content)stage.reasoning=true;
      else emitted=true;
      stage.frames++;
      if(controller.signal.aborted)throw controller.signal.reason;
      if(!res.headersSent)res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','Connection':'keep-alive'});
      res.write('data: '+JSON.stringify({id,object:'chat.completion.chunk',created,model:body.model,...data})+'\n\n');
    };
    let responseId,sequence=0;
    const emit=event=>{
      emitted=true;
      if(stage)stage.frames++;
      if(event.item?.type==='function_call'||event.type.startsWith('response.function_call_arguments.'))stage.toolStarted=stage.toolSent=true;
      if(controller.signal.aborted&&event.type!=='response.failed')throw controller.signal.reason;
      cleanMetadata(event);
      cleanMetadata(event.response);
      if(event.response?.error)event.response.error=clientError(event.response.error);
      if(event.response?.id)responseId=event.response.id;
      sequence=event.sequence_number+1;
      if(!res.headersSent)res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','Connection':'keep-alive'});
      res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
    };
    const response=responses&&!native?createCodexResponse({model:body.model,...(record.stream?{emit}:{})}):null;
    try{
      if(native){
        const result=await run('responses',{body:upstreamBody,signal:controller.signal,onAccount,onFirstOutput,onProgress:watch.progress,onEvent:record.stream?emit:undefined});
        controller.signal.throwIfAborted();
        usage=result.usage;
        if(record.stream){res.end();return;}
        cleanMetadata(result.response);
        if(result.response?.error)result.response.error=clientError(result.response.error);
        return json(res,200,result.response);
      }
      let textSent=false,reasoningSent=false;
      const sentTools=new Set();
      const onToolCall=tool=>{
        onFirstOutput();
        stage.toolStarted=true;
        checkTool(tool.function?.name,tool.function?.arguments);
        if(sentTools.has(tool.id))return;
        if(record.stream)stage.toolSent=true;
        const index=sentTools.size;sentTools.add(tool.id);
        if(response)response.tool(tool);
        else if(record.stream)frame({choices:[{index:0,delta:{tool_calls:[{index,...tool}]},finish_reason:null}]});
      };
      const result=image?await provider.image({body:upstreamBody,signal:controller.signal,onAccount}):await run('chat',{body:upstreamBody,signal:controller.signal,onAccount,onFirstOutput,onProgress:watch.progress,onToolCall,
        onDelta:text=>{if(text){onFirstOutput();textSent=true;if(response)response.text(text);else if(record.stream)frame({choices:[{index:0,delta:{content:text},finish_reason:null}]});}},
        onReasoning:text=>{if(text){onFirstOutput();reasoningSent=true;if(response)response.reasoning(text);else if(record.stream)frame({choices:[{index:0,delta:{reasoning_content:text},finish_reason:null}]});}},
      });
      if(controller.signal.aborted)throw controller.signal.reason;
      usage=result.usage;
      if(image){cleanMetadata(result);return json(res,200,result);}
      if(response){const completed=response.finish(result);if(record.stream){res.end();return;}return json(res,200,completed);}
      const toolCalls=result.toolCalls||[],finishReason=toolCalls.length?'tool_calls':result.finishReason||'stop';
      if(record.stream){
        if(!textSent&&result.text)frame({choices:[{index:0,delta:{content:result.text},finish_reason:null}]});
        if(!reasoningSent&&result.reasoning)frame({choices:[{index:0,delta:{reasoning_content:result.reasoning},finish_reason:null}]});
        for(const tool of toolCalls)onToolCall(tool);
        frame({choices:[{index:0,delta:{},finish_reason:finishReason}]});
        if(body.stream_options?.include_usage&&usage)frame({choices:[],usage});
        res.end('data: [DONE]\n\n');return;
      }
      return json(res,200,{id,object:'chat.completion',created,model:body.model,choices:[{index:0,message:{role:'assistant',content:result.text||null,...(toolCalls.length?{tool_calls:toolCalls}:{}),...(result.reasoning?{reasoning_content:result.reasoning}:{})},finish_reason:finishReason}],...(usage?{usage}:{})});
    }catch(error){
      if(controller.signal.reason instanceof ApiError)error=controller.signal.reason;
      record.httpStatus=error instanceof ApiError?error.status:502;record.errorCode=error instanceof ApiError?error.code:'codex_error';record.status=record.httpStatus===499?'canceled':'failed';
      const canReport=(!routing || emitted || routing.generated || !routing.allowFallback || routing.committed)&&record.stream&&res.headersSent&&!res.destroyed&&!res.writableEnded&&record.httpStatus!==499;
      if(native&&canReport){
        emit({type:'response.failed',sequence_number:sequence,response:{id:responseId,object:'response',model:body.model,status:'failed',
          error:{code:record.errorCode,message:error instanceof ApiError?error.message:'Codex 输出中断'}}});
        res.end();return;
      }
      if(response&&canReport){response.fail(error);res.end();return;}
      throw error;
    }finally{
      watch.finish(record);controllers.delete(controller);
      usageLog.add({...record,durationMs:Math.round(performance.now()-started),...usageFields(usage)},null,null,recordVersion);
    }
  }
  return {
    snapshot:async()=>publicModels(await provider.snapshot()),
    completion,
    async handle(req,res,path,managed=false,confirmPassword){
      const exportPath=path.match(/^\/api\/codex\/accounts\/([a-f0-9-]+|legacy)\/export$/);
      if(req.method==='POST'&&(path==='/api/codex/accounts/import'||exportPath)){
        res.setHeader('Cache-Control','no-store');
        const local=['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)&&
          /^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(req.headers.origin||'')&&
          ['same-origin','same-site'].includes(req.headers['sec-fetch-site']);
        if((!managed&&!local)||!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||''))
          throw new ApiError('请在管理控制台操作登录文件。',403,'local_console_required');
        if(!exportPath){
          json(res,200,await provider.importAuth(await readBody(req,1024*1024)));
          return true;
        }
        const body=await readBody(req,2048);
        const preview=body?.reveal!==true;
        if(!preview&&managed)await confirmPassword(res,body.password);
        json(res,200,provider.exportAuth(exportPath[1],preview));
        return true;
      }
      if(path==='/codex/v1/models'&&req.method==='GET'){
        const state=await provider.status();
        if(!state.available)throw new ApiError(state.error?.message||'Codex 运行时不可用',503,state.error?.code||'codex_runtime_unavailable');
        if(!state.connected)throw new ApiError('请先在 ChatGPT 工作区完成官方登录',401,'codex_login_required');
        if(state.modelsError)throw new ApiError(state.modelsError,502,'codex_model_catalog_unavailable');
        json(res,200,{object:'list',data:selectModels((await published(state)).models,new URL(req.url,'http://localhost').searchParams).map(clientModel)});return true;
      }
      if(req.method==='POST' && ['/codex/v1/chat/completions','/codex/v1/responses'].includes(path)){
        const body=await readBody(req,maxRequestBytes);
        if(!isGatewayModelId(body?.model)||body.model==='Klee/image-generation'||
          !(await lookup(req,res,provider.snapshot())).models.some(m=>publicCodexId(m.id)===body.model))
          throw new ApiError('请选择 ChatGPT 专属目录中的 Klee/ 文本模型',400,'codex_invalid_request');
        const stop=body.stream===true ? startHeartbeat(res,heartbeatIntervalMs) : null;
        try{await completion(req,res,body,false,path==='/codex/v1/responses');return true;}
        finally{stop?.();}
      }
      if(path==='/api/codex/status'&&req.method==='GET'){json(res,200,await published(await provider.status()));return true;}
      if(managed && path==='/api/codex/login' && req.method==='GET'){
        const login=provider.currentLogin?provider.currentLogin():(await provider.status()).login;
        if(login?.status==='pending'&&login.expiresAt<=Date.now()){
          json(res,200,{login:null});return true;
        }
        json(res,200,{login});return true;
      }
      if(managed && path==='/api/codex/login/callback' && req.method==='POST'){
        const body=await readBody(req,32768);
        const login=provider.currentLogin?provider.currentLogin():(await provider.status()).login;
        await completeCodexCallback(login,body);
        json(res,200,{ok:true});return true;
      }
      if(path==='/api/codex/login'&&req.method==='POST'){
        const body=await readBody(req,4096);
        if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>key!=='uid'&&key!=='method')||
            (body.uid!==undefined&&typeof body.uid!=='string')||
            (body.method!==undefined&&(!managed||!['device','browser'].includes(body.method))))
          throw new ApiError('登录参数仅支持账号 uid 和管理员登录方式',400,'codex_invalid_request');
        json(res,200,await provider.login(body.uid,body.method));return true;
      }
      if(path==='/api/codex/login'&&req.method==='DELETE'){json(res,200,await provider.cancelLogin());return true;}
      if(path==='/api/codex/logout'&&req.method==='POST'){
        const body=await readBody(req,4096);if(!body||Array.isArray(body)||Object.keys(body).some(key=>key!=='uid')||(body.uid!==undefined&&typeof body.uid!=='string'))throw new ApiError('请指定要退出的账号 uid',400,'codex_invalid_request');
        json(res,200,await provider.logout(body.uid));return true;
      }
      const accountPath=path.match(/^\/api\/codex\/accounts\/([^/]+)$/);
      if(accountPath&&req.method==='PATCH'){
        const body=await readBody(req,4096);if(!body||Array.isArray(body)||Object.keys(body).some(key=>key!=='enabled')||typeof body.enabled!=='boolean')throw new ApiError('仅支持布尔 enabled 参数',400,'codex_invalid_request');
        if(!provider.setEnabled)throw new ApiError('此接入尚不支持多账号',503,'codex_multi_account_unavailable');
        json(res,200,await provider.setEnabled(accountPath[1],body.enabled));return true;
      }
      if(['/v1/images/generations','/codex/v1/images/generations'].includes(path)&&req.method==='POST'){await completion(req,res,await readBody(req,1024*1024),true);return true;}
      return false;
    },
    close:()=>provider.close(),
  };
}
