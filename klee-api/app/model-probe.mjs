import {ApiError} from './http.mjs';
import {parseEvents,hasModelOutput,mergeCompletionUsage} from './stream.mjs';
import {request} from 'node:http';
import {Readable} from 'node:stream';

/** One ordinary authenticated HTTP request, without selecting or probing accounts. */
export async function probeGatewayModel({port,host,apiKey,probeToken,model,signal,onFirstOutput}){
  const image=model==='Klee/image-generation';
  const body=image?{model,prompt:'A small solid blue square on a plain background.'}:{model,stream:true,messages:[{role:'user',content:'Reply only OK.'}]};
  const response=await new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port,path:'/v1/'+(image?'images/generations':'chat/completions'),method:'POST',headers:{Host:host,...(probeToken?{'X-Klee-Probe':probeToken}:{}),Authorization:'Bearer '+apiKey,'Content-Type':'application/json'},signal},res=>resolve(new Response(Readable.toWeb(res),{status:res.statusCode,headers:res.headers})));
    req.once('error',reject);req.end(JSON.stringify(body));
  });
  return checkModelResponse(response,{signal,onFirstOutput,image});
}

async function readJson(response,signal,limit){
  const reader=response.body?.getReader();
  if(!reader)throw new ApiError('平台返回空响应',502,'invalid_platform_response');
  const abort=()=>{void reader.cancel().catch(()=>{});};
  signal?.addEventListener('abort',abort,{once:true});
  const parts=[];let size=0;
  try{
    for(;;){
      if(signal?.aborted)throw signal.reason;
      const {done,value}=await reader.read();
      if(signal?.aborted)throw signal.reason;
      if(done)break;
      size+=value.length;if(size>limit)throw new ApiError('检测响应过大',502,'invalid_platform_response');
      parts.push(value);
    }
    try{return JSON.parse(Buffer.concat(parts).toString());}
    catch{throw new ApiError('检测响应不是有效 JSON',502,'invalid_platform_response');}
  }finally{signal?.removeEventListener('abort',abort);await reader.cancel().catch(()=>{});}
}

/** Check actual content and a terminal frame, rather than treating HTTP 200 as availability. */
export async function checkModelResponse(response,{signal,onFirstOutput,image=false}={}){
  if(!response.ok){
    const data=await readJson(response,signal,65536).catch(error=>{if(signal?.aborted)throw signal.reason;return null;}),code=String(data?.error?.code||'upstream_http_error');
    const reason=['11128','workbuddy_channel_rejected'].includes(code)?'WorkBuddy 拒绝当前调用渠道（11128）':code==='qoder_resource_limit'?'Qoder 资源暂时受限（10605），请稍后复测':`平台拒绝请求（HTTP ${response.status}）`;
    throw new ApiError(reason,response.status,/^[a-zA-Z0-9_-]{1,80}$/.test(code)?code:'upstream_http_error');
  }
  if(image){const data=await readJson(response,signal,32*1024*1024);if(!data?.data?.some(item=>typeof item.b64_json==='string'&&item.b64_json.length>0||typeof item.url==='string'&&item.url.length>0))throw new ApiError('网关未返回有效图片',502,'invalid_platform_response');onFirstOutput?.();return {usage:data.usage};}
  let content='',ended=false,usage=null,size=0,first=false;
  function observe(data){
    if(data?.error)throw new ApiError('平台返回错误帧',502,'upstream_stream_error');
    usage=mergeCompletionUsage(usage,data);
    for(const choice of data?.choices||[]){
      const value=choice.delta||choice.message||{};
      if(!first&&hasModelOutput(value)){first=true;onFirstOutput?.();}
      if(typeof value.content==='string')content+=value.content;
      if(typeof value.refusal==='string')content+=value.refusal;
      if(choice.finish_reason)ended=true;
    }
  }
  if((response.headers.get('content-type')||'').includes('text/event-stream')){
    for await(const event of parseEvents(response.body,{signal})){
      if(event.data==='[DONE]')break;
      size+=event.data.length;if(size>16*1024*1024)throw new ApiError('检测响应过大',502,'invalid_platform_response');
      let data;try{data=JSON.parse(event.data);}catch{throw new ApiError('检测响应不是有效 JSON',502,'invalid_platform_response');}
      if(event.event==='error')throw new ApiError('平台流式调用失败',502,'upstream_stream_error');
      observe(data);
    }
  }else{
    observe(await readJson(response,signal,16*1024*1024));
  }
  if(signal?.aborted)throw signal.reason;
  if(!ended||!content.trim()||content.includes('DSML'))throw new ApiError('模型未返回完整的有效文本输出',502,'invalid_platform_response');
  return {usage};
}
