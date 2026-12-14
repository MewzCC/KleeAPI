import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {loadConfig} from '../klee-api/app/config.mjs';
import {gatewayNetwork,isPrivateIPv4} from '../klee-api/app/network.mjs';
import {createGateway} from '../klee-api/app/gateway.mjs';
import {disconnectedCodex} from './fixtures/codex-disconnected.mjs';
import {request as httpRequest} from 'node:http';

const interfaces={wifi:[{address:'192.168.31.187',family:'IPv4',internal:false}],public:[{address:'8.8.8.8',family:'IPv4',internal:false}]};
const request=(path,{host='192.168.31.187:18887',peer='192.168.31.20',origin,method='POST'}={})=>({url:path,method,socket:{remoteAddress:peer},headers:{host,...(origin?{origin}:{})}});
test('LAN is opt-in and configuration accepts only a boolean',async t=>{
 const base=await mkdtemp(join(tmpdir(),'klee-lan-config-'));t.after(()=>rm(base,{recursive:true,force:true}));
 assert.equal(loadConfig(base).gateway.lanAccess,false);
 for(const lanAccess of ['true',1,null,{}]){await writeFile(join(base,'klee-config.json'),JSON.stringify({gateway:{lanAccess}}));assert.throws(()=>loadConfig(base),/lanAccess/);}
 await writeFile(join(base,'klee-config.json'),'{"gateway":{"lanAccess":true}}');assert.equal(loadConfig(base).gateway.lanAccess,true);
});
test('LAN admits private IPv4 clients only on model API routes and actual interface hosts',()=>{
 const network=gatewayNetwork({ports:{gateway:18887},gateway:{lanAccess:true}},{interfaces});
 assert.equal(network.host,'0.0.0.0');assert.deepEqual(network.baseURLs,['http://192.168.31.187:18887/v1']);
 for(const path of ['/v1/models','/v1/chat/completions','/v1/responses','/v1/images/generations','/codex/v1/models','/codex/v1/chat/completions','/codex/v1/responses','/codex/v1/images/generations'])assert.doesNotThrow(()=>network.check(request(path),path));
 for(const path of ['/admin','/admin/codex','/api/key/local','/api/config','/api/codex/login','/api/codex/accounts/legacy','/api/gateway/usage','/api/key','/codex/api/key/local'])assert.throws(()=>network.check(request(path),path),e=>e.code==='local_console_required');
 for(const host of ['evil.example:18887','192.168.31.200:18887','8.8.8.8:18887'])assert.throws(()=>network.check(request('/v1/models',{host}),'/v1/models'),e=>e.code==='invalid_host');
 for(const peer of ['8.8.8.8','198.18.0.2','::1'])assert.throws(()=>network.check(request('/v1/models',{peer}),'/v1/models'));
 assert.doesNotThrow(()=>network.check(request('/v1/models',{peer:'::ffff:192.168.31.20'}),'/v1/models'));
});
test('LAN CORS allows private-address browser clients and keeps public sites blocked',()=>{
 const network=gatewayNetwork({ports:{gateway:18887},gateway:{lanAccess:true}},{interfaces});
 for(const origin of ['http://192.168.31.20:3000','https://10.0.0.1','http://localhost:3000'])assert.equal(network.allowsOrigin(origin,'/v1/chat/completions'),true);
 for(const origin of ['https://evil.example','https://8.8.8.8','null','http://user@192.168.31.20'])assert.equal(network.allowsOrigin(origin,'/v1/chat/completions'),false);
 assert.equal(network.allowsOrigin('http://192.168.31.20:3000','/api/key/local'),false);
 const local=gatewayNetwork({ports:{gateway:18887},gateway:{lanAccess:false}},{interfaces});
 assert.equal(local.host,'127.0.0.1');assert.deepEqual(local.baseURLs,[]);
 assert.throws(()=>local.check(request('/v1/models'),'/v1/models'));
 for(const address of ['10.0.0.1','172.16.0.1','172.31.255.255','192.168.0.1'])assert.equal(isPrivateIPv4(address),true);
 for(const address of ['172.15.0.1','172.32.0.1','192.169.0.1','127.0.0.1','10.0.0.999'])assert.equal(isPrivateIPv4(address),false);
});
test('LAN mode preserves API authentication, streaming, images and local management',async t=>{
 const base=await mkdtemp(join(tmpdir(),'klee-lan-gateway-'));await writeFile(join(base,'klee-config.json'),'{"gateway":{"lanAccess":true}}');
 let chats=0,images=0;
 const provider={...disconnectedCodex(),async snapshot(){return {accounts:[],models:[{id:'codex/gpt-test',availableAccounts:1}]}},async chat({body,onDelta}){chats++;onDelta?.('hello');return {text:'hello'}},async image(){images++;return {data:[{b64_json:'fixture'}]}}};
 const gateway=await createGateway({base,apiKey:'klee-lan-test-key',codexProvider:provider,bridge:async()=>Response.json({accounts:[]})});
 await new Promise(resolve=>gateway.server.listen(0,'0.0.0.0',resolve));
 t.after(async()=>{await gateway.close();await rm(base,{recursive:true,force:true});});
 const lan=gatewayNetwork(gateway.config).baseURLs[0],address=lan?new URL(lan).hostname:'127.0.0.1';
 const send=(path,body,key='klee-lan-test-key',host=address,origin,method=body?'POST':'GET')=>new Promise((resolve,reject)=>{
  const req=httpRequest({host,port:gateway.server.address().port,path,method,headers:{Host:host+':18887',Authorization:'Bearer '+key,'Content-Type':'application/json',...(origin?{Origin:origin}:{})}},response=>{
   const chunks=[];response.on('data',chunk=>chunks.push(chunk));response.on('end',()=>resolve(new Response(response.statusCode===204?null:Buffer.concat(chunks),{status:response.statusCode,headers:response.headers})));
  });req.on('error',reject);req.end(body?JSON.stringify(body):undefined);
 });
 assert.equal((await send('/v1/models',null,'wrong')).status,401);
 const body={model:'Klee/gpt-test',messages:[{role:'user',content:'test'}]};
 assert.equal((await (await send('/v1/chat/completions',body)).json()).choices[0].message.content,'hello');
 assert.match(await(await send('/v1/chat/completions',{...body,stream:true})).text(),/data: \[DONE\]/);
 assert.equal((await(await send('/v1/images/generations',{model:'Klee/image-generation',prompt:'test'})).json()).data.length,1);
 assert.equal(chats,2);assert.equal(images,1);
 if(lan){
  assert.equal((await send('/api/key/local',{})).status,403);
  assert.equal((await send('/api/codex/login',{})).status,403);
  assert.equal((await send('/api/codex/accounts/legacy',{enabled:false},'klee-lan-test-key',address,undefined,'PATCH')).status,403);
  assert.equal((await send('/v1/models',null,'klee-lan-test-key',address,'https://evil.example')).status,403);
  const browser=await send('/v1/models',null,'klee-lan-test-key',address,'http://192.168.31.20:3000');assert.equal(browser.status,200);assert.equal(browser.headers.get('access-control-allow-origin'),'http://192.168.31.20:3000');
  const preflight=await send('/v1/chat/completions',null,'',''+address,'http://192.168.31.20:3000','OPTIONS');assert.equal(preflight.status,204);assert.match(preflight.headers.get('access-control-allow-headers'),/Authorization/);
 }else t.diagnostic('No private IPv4 interface; request policy remains covered by unit cases');
 const config=await(await send('/api/config',null,'klee-lan-test-key','127.0.0.1')).json();assert.equal(config.gatewayLanAccess,true);
});
