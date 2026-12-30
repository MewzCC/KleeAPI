const MAX_IMAGE_BYTES=32*1024*1024

export function decodeCodexImage(payload:unknown):{blob:Blob;extension:string}{
  const data=(payload as {data?:{b64_json?:unknown}[]}|null)?.data
  if(!Array.isArray(data)||data.length!==1)throw new Error('服务未返回单张图片。')
  const encoded=data[0]?.b64_json
  if(typeof encoded!=='string'||!encoded.length||encoded.length%4!==0||encoded.length>Math.ceil(MAX_IMAGE_BYTES/3)*4||!(/^[A-Za-z0-9+/]+={0,2}$/).test(encoded))throw new Error('返回的图片数据无效或超过 32 MB。')
  const bytes=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0))
  if(bytes.length>MAX_IMAGE_BYTES)throw new Error('返回的图片超过 32 MB。')
  let extension=''
  if([137,80,78,71,13,10,26,10].every((v,i)=>bytes[i]===v))extension='png'
  else if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255)extension='jpg'
  else if(bytes.length>=12&&String.fromCharCode(...bytes.slice(0,4))==='RIFF'&&String.fromCharCode(...bytes.slice(8,12))==='WEBP')extension='webp'
  if(!extension)throw new Error('返回的图片格式不受支持。')
  return {blob:new Blob([bytes],{type:extension==='jpg'?'image/jpeg':`image/${extension}`}),extension}
}

export async function generateCodexImage(options:{baseURL:string;adminLogin?:boolean;apiKey:string;prompt:string;signal?:AbortSignal;timeoutMs?:number;scope?:'codex'}){
  const prompt=options.prompt.trim()
  if(!prompt||prompt.length>64000)throw new Error('请输入 1 至 64000 字符的提示词。')
  if(!options.adminLogin && !options.apiKey)throw new Error('请先保存网关 API Key。')
  const controller=new AbortController()
  let timedOut=false
  const cancel=()=>controller.abort()
  if(options.signal?.aborted)cancel()
  options.signal?.addEventListener('abort',cancel,{once:true})
  const timer=setTimeout(()=>{timedOut=true;controller.abort()},options.timeoutMs??300000)
  try{
    if(controller.signal.aborted)throw new Error('已取消本次出图请求。')
    const response=await fetch((options.adminLogin?'/api/console/gateway':options.baseURL)+(options.scope==='codex'?'/codex':'')+'/v1/images/generations',{
      method:'POST',headers:{...(options.adminLogin?{}:{Authorization:`Bearer ${options.apiKey}`}),'Content-Type':'application/json'},
      body:JSON.stringify({model:'Klee/image-generation',prompt,n:1,response_format:'b64_json'}),signal:controller.signal,
    })
    const payload=await response.json().catch(()=>null)
    if(!response.ok)throw new Error(typeof payload?.error?.message==='string'?payload.error.message:`生图请求失败（HTTP ${response.status}）。`)
    return decodeCodexImage(payload)
  }catch(error){
    if(controller.signal.aborted)throw new Error(timedOut?'出图请求超时，请稍后重试。':'已取消本次出图请求。')
    throw error
  }finally{clearTimeout(timer);options.signal?.removeEventListener('abort',cancel)}
}
