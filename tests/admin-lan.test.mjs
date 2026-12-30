import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer,request } from 'node:http';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createGateway } from '../klee-api/app/gateway.mjs';
import { createService } from '../klee-api/app/server.mjs';
import { setAdminPassword } from '../klee-api/app/admin-auth.mjs';
import { completeCodexCallback,parseLoginCallback } from '../klee-api/app/login-callback.mjs';
import { adminEdge } from '../scripts/admin-edge.mjs';
import { disconnectedCodex } from './fixtures/codex-disconnected.mjs';
import trae from '../klee-api/Klee-trae-web/provider.mjs';

const listen = server=>new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve(server.address().port)));
test('single-origin edge manages all platforms, forwards Trae login and revokes the cookie',async t=>{
  const base=await mkdtemp(join(tmpdir(),'klee-lan-'));
  const services=[];
  const origin='https://192.168.1.10:9443';
  const password=randomUUID();
  const edge=createServer();
  t.after(async()=>{
    edge.closeAllConnections();
    edge.close();
    await Promise.all(services.map(s=>s.close()));
    await rm(base,{recursive:true,force:true});
  });
  await setAdminPassword(base,password);
  const config={};
  const adapter={
    normalize:async a=>a,
    startLogin:async ({callbackURL})=>({callbackURL,state:'fixture',url:'https://www.trae.cn/authorization'}),
    matchesCallback:trae.matchesCallback,
    completeLogin:async()=>({uid:'user',accessToken:'fake-token'}),
  };
  // Reserve ephemeral ports before loading the shared configuration.
  const reserved=[];
  for (const name of ['gateway','trae','workbuddy','qoder']) {
    const server=createServer();
    reserved.push(server);
    config[name]={port:await listen(server)};
  }
  await writeFile(join(base,'klee-config.json'),JSON.stringify(config));
  for (const s of reserved) await new Promise(resolve=>s.close(resolve));
  for (const platform of ['trae','workbuddy','qoder']) {
    const service=await createService({base,platform,adapter,protectKey:false,callback:false});
    services.push(service);
    await new Promise(resolve=>service.server.listen(config[platform].port,'127.0.0.1',resolve));
  }
  const codexLogin={id:'attempt',status:'pending',expiresAt:Date.now()+60000,
    url:'https://auth.openai.com/authorize?state=fixture&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback'};
  const gateway=await createGateway({base,codexProvider:{...disconnectedCodex(),currentLogin:()=>codexLogin,
    login:async(uid,method)=>({uid,method})}});
  services.push(gateway);
  await gateway.listen();
  const handler=adminEdge(origin,config.gateway.port);
  edge.on('request',(req,res)=>{
    Object.defineProperty(req.socket,'remoteAddress',{value:'192.168.1.20',configurable:true});
    return handler(req,res);
  });
  const port=await listen(edge);
  let cookie='';
  const send=(path,method='GET',body,headers={})=>new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port,path,method,headers:{host:new URL(origin).host,origin,
      'sec-fetch-site':'same-origin','content-type':'application/json',cookie,...headers}},res=>{
      let data='';
      res.on('data',c=>data+=c);
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,data:data&&JSON.parse(data)}));
    });
    req.on('error',reject);
    req.end(body&&JSON.stringify(body));
  });
  const path='/api/console/trae/api/';
  assert.equal((await send('/api/codex/login')).status,401);
  assert.equal((await send(path+'accounts')).status,401);
  assert.equal((await send('/api/admin/login','POST',{username:'admin',password},{origin:'https://foreign.invalid'})).status,403);
  const login=await send('/api/admin/login','POST',{username:'admin',password});
  assert.equal(login.status,200);
  assert.match(login.headers['set-cookie'][0],/Secure; HttpOnly; SameSite=Strict/);
  cookie=login.headers['set-cookie'][0].split(';')[0];
  assert.equal((await send('/api/config')).data.adminLogin,true);
  assert.deepEqual((await send('/api/codex/login')).data.login,codexLogin);
  assert.equal((await send('/api/codex/login','POST',{method:'device'})).data.method,'device');
  assert.equal((await send('/api/codex/login','POST',{method:'invalid'})).status,400);
  const wrong={id:'attempt',url:'http://localhost:1455/auth/callback?code=fixture&state=other'};
  assert.equal((await send('/api/codex/login/callback','POST',wrong)).data.error.code,'invalid_callback');
  for (const platform of ['trae','workbuddy','qoder']) {
    const prefix='/api/console/'+platform+'/api/';
    assert.equal((await send(prefix+'accounts')).status,200);
    assert.equal((await send(prefix+'login','POST',{})).status,200);
  }
  assert.equal((await send('/api/console/trae/api/pool')).status,404);
  assert.equal((await send('/api/console/trae/api/accounts','POST',{}, {origin:'https://foreign.invalid'})).status,403);
  assert.equal((await send('/api/console/trae/api/login/x/callback','POST',{})).status,404);
  assert.equal((await send('/v1/models')).status,404);
  const id=(await send(path+'login','POST',{})).data.id;
  const cb=path+'login/'+id+'/callback';
  const url='http://127.0.0.1:18080/authorize?loginTraceID=fixture&code=test';
  assert.equal((await send(cb,'POST',{url:url.replace('fixture','wrong')})).status,400);
  assert.equal((await send(cb,'POST',{url})).status,200);
  assert.equal((await send(cb,'POST',{url})).status,400);
  assert.equal((await send(path+'login/'+id)).data.status,'ready');
  assert.equal((await send(path+'accounts/user','PATCH',{enabled:false})).status,200);
  assert.equal((await send(path+'accounts')).data.accounts[0].enabled,false);
  assert.equal((await send(path+'accounts/user','DELETE')).status,200);
  assert.deepEqual((await send(path+'accounts')).data.accounts,[]);
  const logout=await send('/api/admin/logout','POST',{});
  assert.match(logout.headers['set-cookie'][0],/Max-Age=0/);
  assert.equal((await send(path+'accounts')).status,401);
});

test('Codex forwards only the active state and code to the fixed runtime callback',async t=>{
  const callback='http://localhost:1455/auth/callback';
  const login={id:'id',status:'pending',expiresAt:Date.now()+60000,url:'https://auth.openai.com/oauth/authorize?state=test&redirect_uri='+encodeURIComponent(callback)};
  const send=url=>completeCodexCallback(login,{id:'id',url});
  const calls=[];
  let redirect='http://localhost:1455/success?token=private';
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    calls.push([url.href,init.redirect]);
    return url.pathname==='/success'?new Response('ok'):new Response(null,{status:302,headers:{location:redirect}});
  });
  for (const url of [callback+'?state=wrong&code=test',callback+'?state=test&code=x&code=y',callback.replace('1455','8888')+'?state=test&code=x'])
    await assert.rejects(send(url),{code:'invalid_callback'});
  assert.throws(()=>parseLoginCallback('http://other:18080/authorize?code=x','trae'));
  await send(callback+'?code=fixture&state=test&next=untrusted');
  assert.deepEqual(calls,[['http://127.0.0.1:1455/auth/callback?state=test&code=fixture','manual'],['http://127.0.0.1:1455/success','manual']]);
  for(redirect of ['https://example.org/success','/cancel','http://localhost:1456/success','http://guest@localhost:1455/success','']){
    const count=calls.length;
    await assert.rejects(send(callback+'?code=fixture&state=test'),{code:'codex_callback_failed'});
    assert.equal(calls.length,count+1);
  }
  login.status='completed';
  await assert.rejects(send(callback+'?code=x&state=test'),{code:'codex_login_expired'});
});
