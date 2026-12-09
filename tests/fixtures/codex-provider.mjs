import {mkdirSync} from 'node:fs';import {join} from 'node:path';
export const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zf3sAAAAASUVORK5CYII=';
export function fakeRuntime(base,{mode='text',accountType='chatgpt'}={}) {
  const listeners=new Set(),toolHandlers=new Set(),calls=[];let id=0;
  const runtime={home:base,workspace:join(base,'workspace'),calls,mode,enabled:()=>true,enable(){},
    start:async()=>({userAgent:'codex/0.171.0-alpha.13.2'}),prepare:async()=>{},close:async()=>{},
    subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn);},
    onToolCall(fn){toolHandlers.add(fn);return()=>toolHandlers.delete(fn);},
    async callTool(params){for(const handler of toolHandlers){const result=await handler(params);if(result)return result;}return null;},
    emit(method,params){for(const listener of listeners)listener({method,params});},
    async request(method,params={}){
      calls.push({method,params});
      if(method==='account/read')return {account:{type:accountType,email:'test@example.com',planType:'plus',accessToken:'do-not-display'}};
      if(method==='account/rateLimits/read')return {rateLimits:{primary:{usedPercent:25,windowDurationMins:300,resetsAt:2000000000}}};
      if(method==='model/list')return {data:[{model:'gpt-test',displayName:'GPT Test',isDefault:true}],nextCursor:null};
      if(method==='modelProvider/capabilities/read')return {imageGeneration:true};
      if(method==='account/login/start')return {type:'chatgpt',loginId:'login-1',authUrl:'https://auth.openai.com/authorize?state=test'};
      if(method==='thread/start')return {thread:{id:'thread-'+(++id)},model:'gpt-test',modelProvider:'openai',sandbox:{type:'readOnly'},instructionSources:[]};
      if(method==='turn/start'){
        const threadId=params.threadId,turnId='turn-'+id;
        if(runtime.mode!=='silent'){
          if(runtime.mode==='text'||runtime.mode==='fake-image')runtime.emit('item/agentMessage/delta',{threadId,turnId,itemId:'msg',delta:runtime.mode==='text'?'Hello':'Generated an image'});
          if(['image','attachment','path','outside','failed-image'].includes(runtime.mode))runtime.emit('item/completed',{threadId,turnId,item:{type:'imageGeneration',id:'img',status:runtime.mode==='failed-image'?'failed':'completed',...(runtime.mode==='image'?{result:png}:runtime.mode==='attachment'?{fileId:'file-1'}:{savedPath:runtime.imagePath})}});
          runtime.emit('thread/tokenUsage/updated',{threadId,tokenUsage:{last:{inputTokens:7,outputTokens:2,totalTokens:9}}});
          runtime.emit('turn/completed',{threadId,turn:{id:turnId,status:runtime.mode==='quota'?'failed':'completed',...(runtime.mode==='quota'?{error:{codexErrorInfo:'usageLimitExceeded',message:'secret'}}:{})}});
        }
        return {turn:{id:turnId,status:'inProgress'}};
      }
      if(method==='thread/attachment/list')return {data:[{id:'file-1',identityKey:'file-1',attachmentType:'generated_image',payload:{path:runtime.imagePath}}],nextCursor:null};
      if(method==='fs/readFile')return {dataBase64:png};
      return {};
    }};
  mkdirSync(runtime.workspace,{recursive:true});return runtime;
}
