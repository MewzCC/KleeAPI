import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {request as httpRequest} from 'node:http';
import {gatewayNetwork,allowsExtensionOrigin} from '../klee-api/app/network.mjs';
import {createGateway} from '../klee-api/app/gateway.mjs';import {createService} from '../klee-api/app/server.mjs';
import {disconnectedCodex} from './fixtures/codex-disconnected.mjs';

const extensions=['chrome-extension://abcdefghijklmnopabcdefghijklmnop','moz-extension://12345678-abcd-1234-abcd-123456789abc'];
test('extension model origins work in both local and LAN modes, with strict scheme and ID validation',()=>{
 for(const lanAccess of [false,true]){
  const network=gatewayNetwork({ports:{gateway:18887},gateway:{lanAccess}},{interfaces:{}});
  for(const origin of extensions){
   for(const path of ['/v1/models','/v1/chat/completions','/v1/images/generations','/codex/v1/models','/codex/v1/chat/completions','/codex/v1/images/generations'])assert.equal(network.allowsOrigin(origin,path),true);
   for(const path of ['/api/key/local','/api/key','/api/accounts','/api/codex/login','/api/codex/accounts/legacy','/admin','/admin/codex','/codex/api/key/local'])assert.equal(network.allowsOrigin(origin,path),false);
  }
 }
 for(const origin of ['null','chrome-extension://invalid','chrome-extension://abcdefghijklmnopabcdefghijklmnop/','chrome-extension://user@abcdefghijklmnopabcdefghijklmnop','chrome-extension://abcdefghijklmnopabcdefghijklmnop.evil.example','moz-extension://not-a-uuid','https://abcdefghijklmnopabcdefghijklmnop','https://evil.example'])assert.equal(allowsExtensionOrigin(origin,'/v1/models'),false);
});

for(const platform of ['gateway','trae'])test(platform+' accepts extension preflight and authenticated model calls but rejects extension management',async t=>{
 const base=await mkdtemp(join(tmpdir(),'klee-extension-'));
 await writeFile(join(base,'klee-config.json'),'{"gateway":{"lanAccess":false}}');
 let chats=0,images=0;
 const service=platform==='gateway'?await createGateway({base,apiKey:'klee-extension-key',bridge:async()=>Response.json({accounts:[]}),codexProvider:{...disconnectedCodex(),async snapshot(){return {accounts:[],models:[{id:'codex/gpt-test',availableAccounts:1}]}},async chat({onDelta}){chats++;onDelta?.('hello');return {text:'hello'}},async image(){images++;return {data:[{b64_json:'fixture'}]}}}}):await createService({base,platform,protectKey:false,callback:false,adapter:{normalize:async account=>account,models:async()=>[{id:"test-model"}],quota:async()=>({})}});
 if(platform!=='gateway')await service.store.save({uid:'test-account',accessToken:'fixture',enabled:true,expiresAt:Date.now()+3600000});
 await new Promise(resolve=>service.server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{await service.close();await rm(base,{recursive:true,force:true});});
 const key=platform==='gateway'?'klee-extension-key':service.store.apiKey,host='127.0.0.1:'+service.config.ports[platform];
 const send=(path,{origin=extensions[0],method='GET',apiKey=key,body}={})=>new Promise((resolve,reject)=>{
  const req=httpRequest({host:'127.0.0.1',port:service.server.address().port,path,method,headers:{Host:host,Origin:origin,Authorization:'Bearer '+apiKey,'Content-Type':'application/json','Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'authorization,content-type'}},response=>{
   let text='';response.on('data',chunk=>text+=chunk);response.on('end',()=>resolve({status:response.statusCode,headers:response.headers,text}));
  });req.on('error',reject);req.end(body?JSON.stringify(body):undefined);
 });
 for(const origin of extensions){
  const preflight=await send('/v1/chat/completions',{origin,method:'OPTIONS',apiKey:''});assert.equal(preflight.status,204);assert.equal(preflight.headers['access-control-allow-origin'],origin);assert.match(preflight.headers['access-control-allow-headers'],/Authorization/);
  const denied=await send('/v1/models',{origin,apiKey:'wrong'});assert.equal(denied.status,401);assert.equal(denied.headers['access-control-allow-origin'],origin);
  const models=await send('/v1/models',{origin});assert.equal(models.status,200);assert.equal(models.headers['access-control-allow-origin'],origin);assert.equal(models.headers.vary,'Origin');
  for(const path of ['/api/key/local','/api/accounts','/api/codex/login']){const result=await send(path,{origin,method:'POST',body:{}});assert.equal(result.status,403);assert.equal(result.headers['access-control-allow-origin'],undefined);}
 }
 assert.equal((await send('/v1/models',{origin:'https://evil.example'})).status,403);
 if(platform==='gateway'){
  const body={model:'Klee/gpt-test',messages:[{role:'user',content:'test'}]};
  assert.equal((await send('/v1/chat/completions',{method:'POST',body})).status,200);
  const stream=await send('/v1/chat/completions',{method:'POST',body:{...body,stream:true}});assert.equal(stream.status,200);assert.match(stream.text,/data: \[DONE\]/);
  assert.equal((await send('/v1/images/generations',{method:'POST',body:{model:'Klee/image-generation',prompt:'test'}})).status,200);
  assert.equal(chats,2);assert.equal(images,1);
 }
});
