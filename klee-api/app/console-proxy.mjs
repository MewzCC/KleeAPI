import { request } from 'node:http';
import { ApiError } from './http.mjs';

const platformRoutes = [
  /^\/api\/(?:accounts|accounts\/(?:import|desktop)|models|monitor|checkin|onboarding|key|key\/local)$/,
  /^\/api\/accounts\/[^/]+(?:\/(?:export|refresh|device))?$/,
  /^\/api\/login(?:\/[a-f\d-]+)?$/i,
];

// 入口使用已认证会话。只连接配置中的固定回环端口，不转发客户端信任头、Host 或重定向。
export function consoleProxy(req,res,url,ports,modelKey) {
  const match = url.pathname.match(/^\/api\/console\/(gateway|trae|workbuddy|qoder)(\/.*)$/);
  if (!match) throw new ApiError('管理路径无效',404,'not_found');
  const [,platform,path] = match;
  const model = (req.method==='GET' && path==='/v1/models') ||
    (req.method==='POST' && (path==='/v1/chat/completions' ||
      (platform==='gateway' && /^\/(?:codex\/)?v1\/(?:images\/generations|chat\/completions)$/.test(path))));
  const callback = platform==='trae' && req.method==='POST' && /^\/api\/login\/[a-f\d-]+\/callback$/i.test(path);
  if (!model && !callback && (platform==='gateway' || !platformRoutes.some(pattern=>pattern.test(path))))
    throw new ApiError('管理路径无效',404,'not_found');
  const headers = {'content-type':req.headers['content-type'] || 'application/json'};
  if (model) headers.authorization = 'Bearer '+modelKey(platform);
  else {
    headers.cookie = 'klee_admin='+req.headers.cookie.match(/(?:^|;\s*)klee_admin=([a-f0-9]{64})(?:;|$)/)[1];
    headers.origin = 'http://127.0.0.1:'+ports.gateway;
    headers['sec-fetch-site'] = 'same-site';
  }
  return new Promise((resolve,reject)=>{
    const upstream = request({host:'127.0.0.1',port:ports[platform],method:req.method,path:path+url.search,headers},reply=>{
      for (const name of ['content-type','retry-after','x-request-id'])
        if (reply.headers[name]) res.setHeader(name,reply.headers[name]);
      res.writeHead(reply.statusCode);
      reply.on('error',()=>res.destroy());
      reply.pipe(res);
      reply.once('end',resolve);
    });
    upstream.once('error',()=>reject(new ApiError('平台服务不可用',502,'platform_unavailable')));
    res.once('close',()=>{upstream.destroy();resolve();});
    req.pipe(upstream);
  });
}
