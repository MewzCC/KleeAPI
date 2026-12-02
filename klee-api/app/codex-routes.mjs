import {randomUUID} from 'node:crypto';
import {createCodexProvider} from '../Klee-codex-web/provider.mjs';
import {ApiError,json,readBody} from './http.mjs';
import {usageFields} from './gateway-usage.mjs';

/** Codex 使用账号限额窗口，与原有积分号池独立调度。 */
export function createCodexRoutes({base,executable,provider=createCodexProvider({base,executable}),usageLog,controllers,timeoutMs}={}) {
  async function completion(req,res,body,image=false){
    const controller=new AbortController();controllers.add(controller);
    const timer=setTimeout(()=>controller.abort(new ApiError('Codex 请求超时，未自动重试',504,'codex_timeout')),timeoutMs);
    const abort=()=>controller.abort(new ApiError('客户端已断开',499,'request_canceled'));
    const close=()=>{if(!res.writableEnded)abort();};req.once('aborted',abort);res.once('close',close);
    const id='chatcmpl-'+randomUUID(),created=Math.floor(Date.now()/1000),started=performance.now(),recordVersion=usageLog.recordVersion();
    const record={id:randomUUID(),startedAt:Date.now(),model:String(body?.model||'').slice(0,256),upstreamModel:image?null:body.model.slice(6),platform:'codex',region:null,account:null,stream:!image&&body.stream===true,attempts:1,status:'success',httpStatus:200,errorCode:null};
    let usage;
    const frame=data=>{
      if(controller.signal.aborted)throw controller.signal.reason;
      if(!res.headersSent)res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','Connection':'keep-alive'});
      res.write('data: '+JSON.stringify({id,object:'chat.completion.chunk',created,model:body.model,...data})+'\n\n');
    };
    try{
      const result=image?await provider.image({body,signal:controller.signal}):await provider.chat({body,signal:controller.signal,...(record.stream?{onDelta:text=>frame({choices:[{index:0,delta:{content:text},finish_reason:null}]})}:{})});
      if(controller.signal.aborted)throw controller.signal.reason;
      usage=result.usage;
      if(image)return json(res,200,result);
      if(record.stream){
        frame({choices:[{index:0,delta:{},finish_reason:'stop'}]});
        if(body.stream_options?.include_usage&&usage)frame({choices:[],usage});
        res.end('data: [DONE]\n\n');return;
      }
      return json(res,200,{id,object:'chat.completion',created,model:body.model,choices:[{index:0,message:{role:'assistant',content:result.text},finish_reason:'stop'}],...(usage?{usage}:{})});
    }catch(error){
      record.httpStatus=error instanceof ApiError?error.status:502;record.errorCode=error instanceof ApiError?error.code:'codex_error';record.status=record.httpStatus===499?'canceled':'failed';throw error;
    }finally{
      clearTimeout(timer);req.off('aborted',abort);res.off('close',close);controllers.delete(controller);
      usageLog.add({...record,durationMs:Math.round(performance.now()-started),...usageFields(usage)},null,null,recordVersion);
    }
  }
  return {
    snapshot:()=>provider.snapshot(),
    completion,
    async handle(req,res,path){
      if(path==='/api/codex/status'&&req.method==='GET'){json(res,200,await provider.status());return true;}
      if(path==='/api/codex/login'&&req.method==='POST'){await readBody(req,4096);json(res,200,await provider.login());return true;}
      if(path==='/api/codex/login'&&req.method==='DELETE'){json(res,200,await provider.cancelLogin());return true;}
      if(path==='/api/codex/logout'&&req.method==='POST'){await readBody(req,4096);json(res,200,await provider.logout());return true;}
      if(path==='/v1/images/generations'&&req.method==='POST'){await completion(req,res,await readBody(req,1024*1024),true);return true;}
      return false;
    },
    close:()=>provider.close(),
  };
}
