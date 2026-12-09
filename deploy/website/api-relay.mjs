import {createServer,request} from 'node:http';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';

const methods=new Map(['','/codex'].flatMap(prefix=>[
  [prefix+'/v1/models','GET'],
  [prefix+'/v1/chat/completions','POST'],
  [prefix+'/v1/responses','POST'],
  [prefix+'/v1/images/generations','POST'],
]));
const forwardedHeaders=['authorization','content-type','accept','origin','user-agent'];
const hopHeaders=new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade']);

// Keep this deployment bridge separate from KleeAPI; it never exposes the local console.
export function createApiRelay(upstreamPort=18887){
  if(!Number.isInteger(upstreamPort)||upstreamPort<1||upstreamPort>65535)throw Error('Invalid gateway port');
  return createServer((req,res)=>{
    const path=req.url.split('?')[0];
    const reply=(status,code)=>{
      if(res.destroyed)return;
      if(res.headersSent){res.destroy();return;}
      res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});
      res.end(JSON.stringify({error:{code}}));
    };
    if(path==='/health'&&req.method==='GET'){
      res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});
      res.end(JSON.stringify({ok:true,name:'KleeAPI-api-relay'}));return;
    }
    if(!methods.has(path)){reply(404,'not_found');req.resume();return;}
    if(req.method!==methods.get(path)&&req.method!=='OPTIONS'){reply(405,'method_not_allowed');req.resume();return;}
    const headers={host:'127.0.0.1:'+upstreamPort};
    for(const name of forwardedHeaders)if(req.headers[name]!==undefined)headers[name]=req.headers[name];
    const upstream=request({hostname:'127.0.0.1',port:upstreamPort,path:req.url,method:req.method,headers},response=>{
      if(res.destroyed){response.destroy();return;}
      const outgoing={};
      const excluded=new Set([...hopHeaders,...String(response.headers.connection??'').toLowerCase().split(',').map(s=>s.trim())]);
      for(const [name,value] of Object.entries(response.headers))if(!excluded.has(name)&&value!==undefined)outgoing[name]=value;
      res.writeHead(response.statusCode,outgoing);
      response.on('error',()=>res.destroy());
      response.pipe(res);
    });
    upstream.setTimeout(300000,()=>{reply(504,'gateway_timeout');upstream.destroy();});
    upstream.on('error',()=>reply(502,'gateway_unavailable'));
    req.on('aborted',()=>upstream.destroy());
    req.on('error',()=>upstream.destroy());
    res.on('close',()=>{if(!res.writableFinished)upstream.destroy();});
    req.pipe(upstream);
  });
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const server=createApiRelay();
  server.on('error',error=>{console.error('KleeAPI API relay failed:',error.code??'unknown');process.exitCode=1;});
  server.listen(18890,'127.0.0.1',()=>console.log('KleeAPI API relay ready on 127.0.0.1:18890'));
  const stop=()=>{server.close();server.closeAllConnections();};
  process.on('SIGINT',stop);process.on('SIGTERM',stop);
}
