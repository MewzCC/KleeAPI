import {spawn} from 'node:child_process';
import {ApiError} from '../app/http.mjs';

export const canceled = () => new ApiError('Codex 请求已取消',499,'request_canceled');

/** 只传递结构化结果；运行时 stderr 和原始 RPC 错误不进入页面或日志。 */
export function createCodexRpc({executable,args=['app-server','--stdio'],env,cwd,timeoutMs=30000,maxFrameBytes=64*1024*1024,maxPending=256}={}) {
  if(!Number.isSafeInteger(maxPending)||maxPending<0)throw new ApiError('无效的 Codex RPC 并发上限',500,'invalid_config');
  let child,starting,sequence=0,buffer='',closed=false;
  const pending=new Map(),listeners=new Set(),lifetimes=new Map(),toolHandlers=new Set();
  let serverRequests=0;
  const notify=message=>{for(const listener of listeners)listener(message);};
  const error=(message,code)=>new ApiError(message,503,code);
  function fail(reason,process=child) {
    if(process!==child)return;
    child=null;starting=null;buffer='';
    for(const entry of pending.values())entry.reject(reason);
    pending.clear();process?.stdin.destroy();process?.kill();
    notify({method:'runtime/exit',params:{code:reason.code}});
  }
  function send(message) {
    if(!child?.stdin.writable)throw error('Codex 运行时未连接','codex_runtime_exit');
    const frame=JSON.stringify(message)+'\n';
    if(Buffer.byteLength(frame)>maxFrameBytes)throw new ApiError('Codex 请求超过运行时协议帧上限',413,'body_too_large');
    child.stdin.write(frame);
  }
  async function serverRequest(message,process) {
    let response={id:message.id,error:{code:-32601,message:'Client method disabled'}};
    if(message.method==='item/tool/call'&&serverRequests<128){
      serverRequests++;
      try{
        for(const handler of toolHandlers){
          const result=await handler(message.params);
          if(result!==undefined&&result!==null){response={id:message.id,result};break;}
        }
      }catch{response={id:message.id,error:{code:-32603,message:'Client tool handoff failed'}};}
      finally{serverRequests--;}
    }
    // A late tool reply must never be written into a replacement process.
    if(child===process)try{send(response);}catch{}
  }
  function call(method,params={}, {signal,timeout=timeoutMs}={}) {
    if(signal?.aborted)return Promise.reject(canceled());
    if(maxPending>0&&pending.size>=maxPending)return Promise.reject(error('Codex 管理请求过多','codex_rpc_busy'));
    return new Promise((resolve,reject)=>{
      const id=++sequence;
      const finish=(callback,value)=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);pending.delete(id);callback(value);};
      const abort=()=>finish(reject,canceled());
      const timer=setTimeout(()=>finish(reject,error('Codex 运行时响应超时','codex_rpc_timeout')),timeout);
      pending.set(id,{
        deviceLogin:method==='account/login/start'&&params.type==='chatgptDeviceCode',
        renewal:method==='account/read'&&params.refreshToken===true,
        resolve:value=>finish(resolve,value),reject:reason=>finish(reject,reason),
      });
      signal?.addEventListener('abort',abort,{once:true});
      try{send({id,method,params});}catch(reason){pending.get(id)?.reject(reason);}
    });
  }
  async function start() {
    if(closed)throw error('Codex 接入已关闭','codex_runtime_closed');
    if(starting)return starting;
    starting=(async()=>{
      const process=spawn(executable,args,{env,cwd,windowsHide:true,stdio:['pipe','pipe','pipe']});
      lifetimes.set(process,new Promise(resolve=>process.once('close',()=>{lifetimes.delete(process);resolve();})));
      child=process;process.stderr.resume();process.stdin.on('error',()=>{});
      process.on('error',()=>fail(error('找不到或无法启动 Codex，请安装官方 CLI 并设置 codex.executable','codex_runtime_unavailable'),process));
      process.on('exit',()=>fail(error('Codex 运行时已退出，请重新连接','codex_runtime_exit'),process));
      process.stdout.setEncoding('utf8');
      process.stdout.on('data',chunk=>{
        if(child!==process)return;
        buffer+=chunk;
        if(Buffer.byteLength(buffer)>maxFrameBytes)return fail(error('Codex 返回的数据过大','codex_protocol_error'),process);
        let index;
        while((index=buffer.indexOf('\n'))!==-1) {
          const line=buffer.slice(0,index).trim();buffer=buffer.slice(index+1);if(!line)continue;
          let message;try{message=JSON.parse(line);}catch{return fail(error('Codex 返回了无效协议数据','codex_protocol_error'),process);}
          if(!message||typeof message!=='object')return fail(error('Codex 返回了无效协议数据','codex_protocol_error'),process);
          if(message.method&&message.id!==undefined) {
            // Only explicitly registered client tool handoffs are allowed. Approvals stay disabled.
            void serverRequest(message,process);
          }else if(message.id!==undefined) {
            const entry=pending.get(message.id);
            if(message.error&&entry?.renewal&&/invalid_grant|refresh[_ ]token.{0,80}(expired|revoked|reused|invalid)|log (?:in|out).{0,24}again/i.test(message.error.message)){
              entry.reject(new ApiError('ChatGPT 授权已失效，请重新登录。',401,'codex_login_required'));
            }else if(message.error&&entry?.deviceLogin){
              const denied=/\b403\b|forbidden/i.test(message.error.message);
              entry.reject(error(denied?'OpenAI 拒绝了服务器的设备码请求（403）。请检查服务器网络和服务访问权限。':'无法申请设备码，请检查 Codex 版本和账号的设备码登录权限，或选择网页登录。',denied?'codex_device_forbidden':'codex_device_unavailable'));
            }else if(message.error)entry?.reject(error('Codex 请求失败，请检查登录、权限及运行时版本','codex_rpc_error'));
            else entry?.resolve(message.result);
          }else if(typeof message.method==='string')notify(message);
        }
      });
      const result=await call('initialize',{clientInfo:{name:'klee_api',title:'KleeAPI',version:'1.0.3'},capabilities:{experimentalApi:true}});
      send({method:'initialized',params:{}});return result;
    })();
    try{return await starting;}catch(reason){fail(reason);throw reason;}
  }
  return {
    start,
    async request(method,params,options){await start();return call(method,params,options);},
    subscribe(listener){listeners.add(listener);return()=>listeners.delete(listener);},
    onToolCall(handler){toolHandlers.add(handler);return()=>toolHandlers.delete(handler);},
    async close(){closed=true;if(child)fail(error('Codex 接入已关闭','codex_runtime_closed'));await Promise.all(lifetimes.values());},
  };
}
