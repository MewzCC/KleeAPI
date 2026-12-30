import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:https';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPrivateIPv4 } from '../klee-api/app/network.mjs';
import { isAdminPage } from '../klee-api/app/web.mjs';

// 只代理管理面，浏览器不需要访问任何平台端口。地址与来源均按固定配置校验。
export function adminEdge(origin,port) {
  const endpoint = new URL(origin);
  if (endpoint.protocol!=='https:' || endpoint.origin!==origin || !isPrivateIPv4(endpoint.hostname) ||
      !Number.isInteger(port) || port<1 || port>65535) throw Error('请配置内网 HTTPS 地址及网关端口');
  const local = 'http://127.0.0.1:'+port;
  return async (req,res)=>{
    const fail = status=>{
      if (res.headersSent) return res.destroy();
      res.writeHead(status,{'Cache-Control':'no-store'});
      res.end();
    };
    try {
      const h = req.headers;
      if (!isPrivateIPv4(req.socket.remoteAddress.replace(/^::ffff:/,'')) ||
          h.host!==endpoint.host || (h.origin && h.origin!==origin) ||
          !/^\/(?![\/\\])/.test(req.url)) return fail(403);
      const read = ['GET','HEAD'].includes(req.method);
      if (!read && (h.origin!==origin || h['sec-fetch-site']!=='same-origin')) return fail(403);
      const url = new URL(req.url,origin);
      const path = url.pathname;
      const asset = read && (/^\/assets\/[\w.-]+$/.test(path) || path==='/favicon.svg');
      const page = read && (path==='/' || isAdminPage(path));
      if (!page && !asset && !path.startsWith('/api/')) return fail(404);
      if (path.includes('/callback') && (req.method!=='POST' || url.search ||
          !/^\/api\/(?:codex\/login|console\/trae\/api\/login\/[a-f\d-]+)\/callback$/.test(path))) return fail(404);
      if (!asset && !page) {
        // 未启用管理员密码的旧版网关绝不能通过边缘入口开放管理接口。
        const probe = await fetch(local+'/api/config',{redirect:'error',signal:AbortSignal.timeout(4000)});
        if (probe.status!==401 || (await probe.json()).error?.code!=='admin_login_required') return fail(503);
      }
      const headers = {};
      for (const key of ['content-type','accept','sec-fetch-site']) if (h[key]) headers[key]=h[key];
      const token = h.cookie?.match(/(?:^|;\s*)__Host-kleeAdmin=([a-f0-9]{64})(?:;|$)/)?.[1];
      if (token && !asset && !page) headers.cookie='klee_admin='+token;
      if (h.origin) headers.origin=local;
      const upstream = request({host:'127.0.0.1',port,method:req.method,path:path+url.search,headers},reply=>{
        const out = {'cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff',
          'content-security-policy':"frame-ancestors 'none'; base-uri 'none'; object-src 'none'; script-src 'self'; connect-src 'self'; form-action 'self'"};
        for (const key of ['content-type','content-disposition','retry-after','x-request-id'])
          if (reply.headers[key]) out[key]=reply.headers[key];
        if (reply.headers.location==='/admin') out.location='/admin';
        if (path==='/api/admin/login' || path==='/api/admin/logout') {
          const cookie = reply.headers['set-cookie']?.[0]?.match(/^klee_admin=([a-f0-9]{64}|);/);
          if (cookie) out['set-cookie']='__Host-kleeAdmin='+cookie[1]+'; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age='+(cookie[1]?28800:0);
        }
        res.writeHead(reply.statusCode,out);
        reply.on('error',()=>res.destroy());
        reply.pipe(res);
      });
      upstream.on('error',()=>fail(502));
      res.once('close',()=>upstream.destroy());
      req.pipe(upstream);
    } catch { fail(503); }
  };
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const env = process.env;
  const handler = adminEdge(env.KLEE_ADMIN_ORIGIN,Number(env.KLEE_GATEWAY_PORT || 18887));
  const url = new URL(env.KLEE_ADMIN_ORIGIN);
  createServer({cert:readFileSync(env.KLEE_ADMIN_CERT),key:readFileSync(env.KLEE_ADMIN_KEY)},handler)
    .listen(Number(url.port || 443),url.hostname);
}
