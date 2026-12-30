import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync,realpathSync,statSync} from 'node:fs';
import {join,relative,isAbsolute} from 'node:path';
import {createCodexRuntime} from './runtime.mjs';
import {canceled} from './rpc.mjs';
import {ApiError} from '../app/http.mjs';
import {codexPoolAccount,codexQuotaWindows,selectCodexRateLimits} from './quota.mjs';
import {createConcurrencyLimiter} from '../app/concurrency.mjs';
import {defaultChatConcurrency,defaultImageConcurrency} from '../app/config.mjs';
import {normalizeCodexChat} from './chat-request.mjs';
import {chatRequest,responsesRequest} from './responses-request.mjs';
import {createResponsesClient} from './responses-client.mjs';

const imageModel='codex/image-generation',maxImageBytes=32*1024*1024;
const bad=message=>new ApiError(message,400,'codex_invalid_request');
const abortError=signal=>signal?.reason instanceof ApiError?signal.reason:canceled();
const validObject=value=>value&&typeof value==='object'&&!Array.isArray(value);
async function waitFor(task,signal){
  if(!signal)return task;if(signal.aborted)throw abortError(signal);
  let abort;try{return await Promise.race([task,new Promise((_,reject)=>{abort=()=>reject(abortError(signal));signal.addEventListener('abort',abort,{once:true});})]);}finally{signal.removeEventListener('abort',abort);}
}
function fields(body,allowed){if(!validObject(body)||Object.keys(body).some(key=>!allowed.includes(key)))throw bad('请求含不支持的参数，请参考 ChatGPT / Codex 接入说明');}
function turnError(error){
  const info=JSON.stringify(error||{}).toLowerCase();
  if(/usagelimit|quota|usage_limit|rate_limit|ratelimit/.test(info))return new ApiError('Codex 额度已用尽或请求受限，请查看账号额度窗口',429,'codex_quota_exhausted');
  if(/unauthorized|"401"|auth.*expired/.test(info))return new ApiError('ChatGPT 授权已失效，请重新登录',401,'codex_login_required');
  if(/permission|forbidden|"403"/.test(info))return new ApiError('当前账号没有此 Codex 能力的权限',403,'codex_permission_denied');
  return new ApiError('Codex 回合失败；未自动重试，请检查官方账号和运行时状态',502,'codex_turn_failed');
}
function checkedImage(value){
  if(typeof value!=='string'||value.length>Math.ceil(maxImageBytes/3)*4||! /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value))throw new ApiError('Codex 未返回有效图片数据',502,'codex_image_invalid');
  const bytes=Buffer.from(value,'base64');let extension;
  if(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))extension='png';
  else if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255)extension='jpg';
  else if(bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP')extension='webp';
  if(!extension||bytes.length>maxImageBytes)throw new ApiError('Codex 图片格式无效或数据过大',502,'codex_image_invalid');
  return {bytes,extension};
}
function within(root,file){const target=realpathSync(file),parent=realpathSync(root),path=relative(parent,target);if(!path||path.startsWith('..')||isAbsolute(path)||!statSync(target).isFile()||statSync(target).size>maxImageBytes)throw Error();return target;}

export function createCodexProvider({base,executable,home,chatConcurrency=defaultChatConcurrency,imageConcurrency=defaultImageConcurrency,runtime=createCodexRuntime({base,executable,home,chatConcurrency,imageConcurrency}),timeoutMs=300000,textTransport='responses',fetchResponses}={}) {
  const direct=createResponsesClient(runtime,fetchResponses);
  let loginState=null,authChanging=false,closed=false,startingLogin=false,warmup=null;
  const slots=createConcurrencyLimiter({limit:chatConcurrency,code:'codex_concurrency_limit'});
  const images=createConcurrencyLimiter({limit:imageConcurrency,code:'codex_image_concurrency_limit',message:`GPT 生图并发已达到配置上限 ${imageConcurrency}，请稍后重试`});
  const activity=()=>({inFlight:slots.active+images.active,concurrencyLimit:chatConcurrency,textInFlight:slots.active,imageInFlight:images.active,imageConcurrencyLimit:imageConcurrency});
  const earlyLogins=new Map();
  const controllers=new Set();
  function finishLogin({success,error}){
    // 运行时错误可能包含授权信息，只按已知原因选择固定提示。
    let message='授权未完成，请重新发起登录';
    if(success)message='官方授权已完成';
    else if(/\b403\b|forbidden/i.test(error))message='OpenAI 拒绝了服务器的授权请求（403）。请检查服务器的网络和服务访问权限，再重新登录。';
    else if(/token exchange|oauth\/token/i.test(error))message='服务器未能向 OpenAI 换取令牌。请检查服务器网络后重新登录，不要重复提交旧回调。';
    loginState={...loginState,userCode:undefined,status:success?'completed':'failed',message};
  }
  const unsubscribe=runtime.subscribe(message=>{
    if(message.method==='account/login/completed'&&startingLogin&&earlyLogins.size<16)earlyLogins.set(message.params?.loginId,message.params);
    if(message.method==='account/login/completed'&&loginState?.status==='pending'&&message.params?.loginId===loginState.id){
      finishLogin(message.params);
    }
  });
  const rpc=(method,params,signal)=>waitFor(runtime.request(method,params,{signal}),signal);
  async function account(signal){const result=await rpc('account/read',{refreshToken:false},signal);return result?.account?.type==='chatgpt'?result.account:null;}
  async function listModels(signal){
    const entries=[];let cursor=null;
    for(let page=0;page<20;page++){
      const result=await rpc('model/list',{limit:100,...(cursor?{cursor}:{})},signal);
      for(const model of result?.data||[])if(typeof model.model==='string'&&model.model.length<=256&&!model.hidden)entries.push({id:'codex/'+model.model,name:typeof model.displayName==='string'?model.displayName:model.model,object:'model',owned_by:'codex',availableAccounts:1,canonicalIds:['codex/'+model.model],default:model.isDefault===true,...(Array.isArray(model.inputModalities)?{inputModalities:model.inputModalities.filter(value=>['text','image'].includes(value))}:{}),...(Array.isArray(model.supportedReasoningEfforts)?{supportedReasoningEfforts:model.supportedReasoningEfforts.map(value=>value.reasoningEffort).filter(value=>typeof value==='string')}:{})});
      cursor=result.nextCursor;if(!cursor)break;
    }
    return entries;
  }
  async function status(){
    if(loginState?.status==='pending'&&Date.now()>loginState.expiresAt)await cancelLogin();
    try{
      const info=await runtime.start(),current=await account();
      const result={available:true,connected:!!current,version:info?.userAgent||'',account:current?{email:current.email||'',plan:current.planType||'unknown'}:null,login:loginState,rateLimits:null,models:[],imageGeneration:false};
      if(current&&loginState?.status!=='pending'){
        const [limits,models,capabilities]=await Promise.allSettled([runtime.request('account/rateLimits/read',{}),listModels(),runtime.request('modelProvider/capabilities/read',{})]);
        if(limits.status==='fulfilled'){
          result.rateLimits=selectCodexRateLimits(limits.value);
          result.ordinaryUsageAllowed=typeof limits.value?.ordinaryUsageAllowed==='boolean'?limits.value.ordinaryUsageAllowed:null;
        }
        else result.quotaError='额度窗口暂时无法读取';
        if(models.status==='fulfilled')result.models=models.value;else result.modelsError='模型目录暂时无法读取';
        if(capabilities.status==='fulfilled'&&capabilities.value?.imageGeneration===true){result.imageGeneration=true;result.models.push({id:imageModel,name:'Codex 内置生图',object:'model',owned_by:'codex',availableAccounts:1,canonicalIds:[imageModel]});}
      }
      if(result.account&&typeof result.rateLimits?.planType==='string'&&result.rateLimits.planType&&result.rateLimits.planType!=='unknown')result.account.plan=result.rateLimits.planType;
      result.quotaWindows=codexQuotaWindows(result.rateLimits);Object.assign(result,activity());
      return result;
    }catch(error){return {available:false,connected:false,...activity(),account:null,login:loginState,models:[],rateLimits:null,imageGeneration:false,error:{code:error instanceof ApiError?error.code:'codex_unavailable',message:error instanceof ApiError?error.message:'Codex 暂不可用'}};}
  }
  async function changeAuth(operation){
    if(slots.active||images.active||authChanging)throw new ApiError('Codex 请求正在执行，请完成或取消后再更改登录',409,'codex_busy');
    authChanging=true;try{return await operation();}finally{authChanging=false;}
  }
  async function login(method='browser'){return changeAuth(async()=>{
    if(loginState?.status==='pending')return loginState;
    await runtime.reset?.({catalog:true});
    runtime.enable();earlyLogins.clear();startingLogin=true;
    const device=method==='device';
    let result;try{result=await runtime.request('account/login/start',{type:device?'chatgptDeviceCode':'chatgpt'});}finally{startingLogin=false;}
    let url;try{url=new URL(device?result.verificationUrl:result.authUrl);}catch{throw new ApiError('Codex 未返回有效登录地址',502,'codex_login_error');}
    if(url.protocol!=='https:'||!['auth.openai.com','chatgpt.com'].includes(url.hostname)||url.username||url.password)throw new ApiError('Codex 返回了不允许的登录地址',502,'codex_login_error');
    if(device&&(result.type!=='chatgptDeviceCode'||typeof result.userCode!=='string'||!/^[A-Za-z0-9-]{4,32}$/.test(result.userCode)))
      throw new ApiError('Codex 未返回有效设备码，请重新登录。',502,'codex_login_error');
    loginState={id:result.loginId,url:url.href,status:'pending',expiresAt:Date.now()+600000,...(device?{userCode:result.userCode}:{})};
    const early=earlyLogins.get(result.loginId);earlyLogins.clear();
    if(early)finishLogin(early);
    return loginState;
  });}
  async function cancelLogin(){return changeAuth(async()=>{if(loginState?.status==='pending'){await runtime.request('account/login/cancel',{loginId:loginState.id});loginState={...loginState,userCode:undefined,status:'canceled'};}return {ok:true};});}
  async function logout(){return changeAuth(async()=>{if(loginState?.status==='pending')await runtime.request('account/login/cancel',{loginId:loginState.id});await runtime.request('account/logout',{});await runtime.reset?.({catalog:true});loginState=null;return {ok:true};});}

  async function initialize(signal){
    if(!warmup){
      const controller=new AbortController();
      const promise=(async()=>{
        if(!await account(controller.signal))throw new ApiError('请先完成 ChatGPT 官方登录',401,'codex_login_required');
        const models=await listModels(controller.signal),selected=models.find(model=>model.default)||models[0];
        if(!selected)throw new ApiError('此账号没有可用的 Codex 模型',404,'codex_model_unavailable');
        await waitFor(runtime.prepare(selected.id.slice(6),controller.signal),controller.signal);return models;
      })();
      promise.catch(()=>{});warmup={controller,promise};
    }
    return waitFor(warmup.promise,signal);
  }
  async function execute(operation,external,image=false){
    if(closed)throw new ApiError('Codex 接入已关闭',503,'codex_runtime_closed');
    if(external?.aborted)throw abortError(external);
    if(authChanging||loginState?.status==='pending')throw new ApiError('请先完成或取消 ChatGPT 登录',409,'codex_login_pending');
    const release=(image?images:slots).acquire(),controller=new AbortController();controllers.add(controller);
    const timer=setTimeout(()=>controller.abort(new ApiError('Codex 请求超时，未自动重试',504,'codex_timeout')),timeoutMs);
    const abort=()=>controller.abort(abortError(external));external?.addEventListener('abort',abort,{once:true});
    try{return await operation(controller.signal,()=>clearTimeout(timer));}catch(error){throw controller.signal.aborted?abortError(controller.signal):error;}
    finally{clearTimeout(timer);external?.removeEventListener('abort',abort);controllers.delete(controller);release();if(!slots.active&&!images.active){warmup?.controller.abort();warmup=null;}}
  }
  async function runTurn({model,history=[],input,text,tools=[],turnOptions={},signal,onDelta,onReasoning,onToolCall,onFirstOutput,image=false,outputDir}){
    const models=await initialize(signal),selected=model||models.find(m=>m.default)?.id.slice(6)||models[0]?.id.slice(6);
    if(!selected||!models.some(m=>m.id==='codex/'+selected))throw new ApiError('此账号没有该 Codex 模型',404,'codex_model_unavailable');
    const metadata=models.find(m=>m.id==='codex/'+selected);
    if(turnOptions.effort&&metadata.supportedReasoningEfforts&&!metadata.supportedReasoningEfforts.includes(turnOptions.effort))throw bad('所选 Codex 模型不支持此 reasoning effort');
    if(tools.length&&!runtime.onToolCall)throw new ApiError('当前 Codex 运行时不支持客户端工具，请升级运行时',503,'codex_tools_unavailable');
    await waitFor(runtime.prepare(selected,signal),signal);
    if(signal.aborted)throw abortError(signal);
    const start=await rpc('thread/start',{model:selected,modelProvider:'openai',cwd:outputDir||runtime.workspace,ephemeral:true,approvalPolicy:'never',sandbox:'read-only',environments:[],runtimeWorkspaceRoots:[outputDir||runtime.workspace],config:{'features.image_generation':image},...(tools.length?{dynamicTools:tools}:{}),baseInstructions:image?'Generate exactly one image with the built-in image generation tool. Do not use shell, files, MCP or API keys. If the image tool is unavailable, report that failure.':tools.length?'Answer the supplied conversation. You may request the caller-provided function tools; the API caller executes them and supplies their results in the next request. Never execute host tools.':'Answer the supplied conversation directly. Do not use tools.',developerInstructions:'Only the current request is authorized. Do not execute commands or access local files.'},signal);
    const threadId=start?.thread?.id;
    if(!threadId||start.modelProvider!=='openai'||start.model!==selected||start.sandbox?.type!=='readOnly'||start.instructionSources?.length)throw new ApiError('Codex 未确认受限会话配置，已停止提交请求',503,'codex_safety_unverified');
    let turnId,reply='',reasoning='',usage,finished=false,handedOff=false,handoffClosed=false,success=false,completion,fail,outputStarted=false;
    const toolCalls=[],firstOutput=()=>{if(!outputStarted){outputStarted=true;onFirstOutput?.();}};
    const pictures=new Map();
    const result=new Promise((resolve,reject)=>{completion=resolve;fail=reject;});
    // 先处理通知，再发送 turn/start：通知可以先于 RPC 响应到达。
    const stop=runtime.subscribe(message=>{
      const params=message.params||{};
      if(message.method==='runtime/exit')return fail(new ApiError('Codex 运行时已断开',503,'codex_runtime_exit'));
      if(params.threadId!==threadId)return;
      if(message.method==='thread/tokenUsage/updated'){
        const value=params.tokenUsage?.last;
        if(value&&['inputTokens','outputTokens','totalTokens'].every(key=>Number.isSafeInteger(value[key])&&value[key]>=0)){
          usage={prompt_tokens:value.inputTokens,completion_tokens:value.outputTokens,total_tokens:value.totalTokens};
          // The runtime reports usage after the model's output batch, including parallel calls.
          if(handedOff){handoffClosed=true;completion();}
        }
      }
      if(handedOff&&message.method==='turn/completed'){finished=true;handoffClosed=true;turnId=params.turn?.id||turnId;return params.turn?.status==='completed'?completion():fail(turnError(params.turn?.error));}
      if(message.method==='error'&&(handedOff||params.willRetry!==true))return fail(turnError(params.error));
      if(finished||handedOff)return;
      if(message.method==='turn/started')turnId=params.turn?.id||turnId;
      if(message.method==='item/agentMessage/delta'&&typeof params.delta==='string'){
        reply+=params.delta;if(reply.length>4*1024*1024)return fail(new ApiError('Codex 回复过长',502,'codex_output_limit'));
        try{if(params.delta)firstOutput();onDelta?.(params.delta);}catch(error){fail(error);}
      }
      if(message.method==='item/reasoning/summaryTextDelta'&&typeof params.delta==='string'){
        reasoning+=params.delta;if(reasoning.length>4*1024*1024)return fail(new ApiError('Codex 推理摘要过长',502,'codex_output_limit'));
        try{if(params.delta)firstOutput();onReasoning?.(params.delta);}catch(error){fail(error);}
      }
      if(message.method==='item/completed'&&params.item?.type==='imageGeneration')pictures.set(params.item.id,params.item);
      if(message.method==='turn/completed'){
        finished=true;turnId=params.turn?.id||turnId;
        if(params.turn?.status==='completed')completion();else fail(turnError(params.turn?.error));
      }
    });
    const stopTools=tools.length?runtime.onToolCall(params=>{
      if(params?.threadId!==threadId)return null;
      if(finished||handoffClosed)return {success:false,contentItems:[{type:'inputText',text:'Client tool batch has already closed'}]};
      if(toolCalls.length>=128){fail(new ApiError('Codex 单次工具调用过多',502,'codex_tool_calls_limit'));return {success:false,contentItems:[{type:'inputText',text:'Too many client tool calls'}]};}
      if(params.namespace||!tools.some(tool=>tool.name===params.tool)||typeof params.callId!=='string'||!params.callId||params.callId.length>128||toolCalls.some(call=>call.id===params.callId))return {success:false,contentItems:[{type:'inputText',text:'Unknown or duplicate client tool call'}]};
      const args=JSON.stringify(params.arguments);
      if(!validObject(params.arguments)||!args||Buffer.byteLength(args)>1024*1024){fail(new ApiError('Codex 工具参数无效或过大',502,'codex_tool_arguments_invalid'));return {success:false,contentItems:[{type:'inputText',text:'Invalid client tool arguments'}]};}
      turnId=params.turnId||turnId;handedOff=true;
      const call={id:params.callId,type:'function',function:{name:params.tool,arguments:args}};toolCalls.push(call);
      try{firstOutput();onToolCall?.(call);}catch(error){fail(error);}
      // Wait for the model's batch boundary; the first call may precede later parallel calls.
      return {success:false,contentItems:[{type:'inputText',text:'Tool execution delegated to the API caller. No tool has been executed; continue only after the caller supplies the result.'}]};
    }):()=>{};
    const abort=()=>fail(abortError(signal));signal.addEventListener('abort',abort,{once:true});
    // 防止 start/inject 失败时，随后到来的运行时断开产生无人处理的拒绝。
    result.catch(()=>{});
    try{
      if(history.length)await runtime.request('thread/inject_items',{threadId,items:history},{signal});
      if(signal.aborted)throw abortError(signal);
      const started=await runtime.request('turn/start',{threadId,input:input||[{type:'text',text}],...turnOptions},{timeout:5000});turnId=started?.turn?.id||turnId;
      await result;if(signal.aborted)throw abortError(signal);
      if(!image&&!reply&&!toolCalls.length)throw new ApiError('Codex 未返回文本或工具调用',502,'codex_empty_response');
      if(handedOff&&!finished&&turnId){await runtime.request('turn/interrupt',{threadId,turnId},{timeout:5000}).catch(()=>{});finished=true;}
      if(signal.aborted)throw abortError(signal);
      success=true;return {text:reply,...(reasoning?{reasoning}:{}),...(toolCalls.length?{toolCalls}:{}),finishReason:toolCalls.length?'tool_calls':'stop',usage,pictures:[...pictures.values()],threadId,release:()=>runtime.request('thread/unsubscribe',{threadId},{timeout:5000}).catch(()=>{})};
    }catch(error){
      if(!finished&&turnId)await runtime.request('turn/interrupt',{threadId,turnId},{timeout:5000}).catch(()=>{});
      throw signal.aborted?abortError(signal):error;
    }finally{stop();stopTools();signal.removeEventListener('abort',abort);if(!image||!success)await runtime.request('thread/unsubscribe',{threadId},{timeout:5000}).catch(()=>{});}
  }
  function native(options,convert) {
    const {body,signal,onFirstOutput,metadata}=options;
    const request=convert(body);
    return execute(async (current,started)=>{
      // The pool has already matched this exact account and model.
      const model=metadata || (await listModels(current)).find(row=>row.id===body.model);
      if(!model || model.id!==body.model)throw new ApiError('此账号没有该 Codex 模型',404,'codex_model_unavailable');
      if(request.reasoning?.effort && model.supportedReasoningEfforts && !model.supportedReasoningEfforts.includes(request.reasoning.effort))throw bad('所选 Codex 模型不支持此 reasoning effort');
      return waitFor(direct(request,{...options,signal:current,onFirstOutput:()=>{started();onFirstOutput?.();}}),current);
    },signal);
  }
  async function chat({body,signal,onDelta,onReasoning,onToolCall,onFirstOutput}={}){
    const request=normalizeCodexChat(body);
    return execute((current,started)=>runTurn({...request,signal:current,onDelta,onReasoning,onToolCall,onFirstOutput:()=>{started();onFirstOutput?.();}}),signal);
  }
  async function image({body,signal}={}){
    fields(body,['model','prompt','n','response_format']);
    if(body.model!==imageModel||typeof body.prompt!=='string'||!body.prompt.trim()||body.prompt.length>64000||(body.n!==undefined&&body.n!==1)||(body.response_format!==undefined&&body.response_format!=='b64_json'))throw bad('生图需要 model=codex/image-generation、非空 prompt、n=1 和 b64_json 格式');
    return execute(async current=>{
      await initialize(current);
      if((await rpc('modelProvider/capabilities/read',{},current)).imageGeneration!==true)throw new ApiError('当前运行时不支持 Codex 内置生图',503,'codex_image_unavailable');
      const outputDir=join(base,'Gateway-Chat','data','Gateway','codex','output',randomUUID());mkdirSync(outputDir,{recursive:true,mode:0o700});
      const result=await runTurn({text:body.prompt,signal:current,image:true,outputDir});
      try{
      const picture=result.pictures.find(item=>item.status==='completed'&&!item.failure);
      if(!picture)throw new ApiError(result.pictures.length?'Codex 图片生成失败':'Codex 未调用图片工具或未返回图片',502,result.pictures.length?'codex_image_failed':'codex_image_missing');
      let data=picture.result;
      if(!data){
        let file,root=outputDir;
        if(picture.fileId){
          let cursor;for(let page=0;page<20;page++){
            const attachments=await runtime.request('thread/attachment/list',{threadId:result.threadId,limit:100,...(cursor?{cursor}:{})},{signal:current});
            const attachment=attachments.data?.find(item=>item.id===picture.fileId||item.identityKey===picture.fileId);
            if(attachment){file=attachment.payload?.path||attachment.payload?.savedPath;root=join(runtime.home,'generated_images');break;}
            cursor=attachments.nextCursor;if(!cursor)break;
          }
          if(!file)throw new ApiError('Codex 图片附件暂时无法读取',502,'codex_image_attachment');
        }else file=picture.savedPath;
        try{file=within(root,file);}catch{throw new ApiError('图片文件未通过当前任务的本地路径检查',502,'codex_image_path');}
        data=(await runtime.request('fs/readFile',{path:file},{signal:current})).dataBase64;
      }
      if(current.aborted)throw abortError(current);
      const {bytes,extension}=checkedImage(data);writeFileSync(join(outputDir,'image.'+extension),bytes,{flag:'wx',mode:0o600});
      return {created:Math.floor(Date.now()/1000),data:[{b64_json:bytes.toString('base64')}],...(result.usage?{usage:result.usage}:{})};
      }finally{await result.release();}
    },signal,true);
  }
  async function snapshot(){
    if(!runtime.enabled())return {accounts:[],models:[],error:null};
    const state=await status(),account=codexPoolAccount(state,slots.active+images.active);
    const available=account?.status==='ready'&&!account.quotaError&&!account.modelsError;
    return {accounts:account?[account]:[],models:account?state.models.map(model=>({...model,availableAccounts:available?1:0})):[],error:state.error?.message||null};
  }
  return {status,login,currentLogin:()=>loginState,cancelLogin,logout,image,snapshot,
    async loadAuthFile(){
      runtime.enable();
      const auth=await runtime.request('getAuthStatus',{includeToken:true,refreshToken:false});
      if(auth.authMethod!=='chatgpt'||!auth.authToken)throw new ApiError('Codex 未识别此 ChatGPT 登录文件，请重新导出。',400,'codex_invalid_auth_file');
    },
    renewAuth:()=>changeAuth(async()=>{
      const result=await runtime.request('account/read',{refreshToken:true});
      if(result?.account?.type!=='chatgpt')throw new ApiError('授权已失效，请重新登录。',401,'codex_login_required');
    }),
    ...(textTransport==='app-server'?{chat}:{
      chat:options=>native(options,chatRequest),
      responses:options=>native(options,responsesRequest),
    }),
    identity(){
      try{const file=join(runtime.home,'auth.json');if(statSync(file).size>1024*1024)return null;const auth=JSON.parse(readFileSync(file,'utf8')),id=auth.tokens?.account_id;if(typeof id==='string'&&id)return createHash('sha256').update(id).digest('hex');}catch{}
      return null;
    },
    async models(){return (await snapshot()).models;},
    async close(){closed=true;unsubscribe();for(const controller of controllers)controller.abort(canceled());await runtime.close();},
  };
}
