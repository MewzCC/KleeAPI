import test from 'node:test';import assert from 'node:assert/strict';import {request as httpRequest} from 'node:http';
import {createGateway} from '../klee-api/app/gateway.mjs';import {createPool} from '../klee-api/app/pool.mjs';
import {disconnectedCodex} from './fixtures/codex-disconnected.mjs';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseConfig} from '../klee-api/app/config.mjs';

async function configBase(t,chatConcurrency){
 const base=await mkdtemp(join(tmpdir(),'klee-chat-limit-'));
 t.after(()=>rm(base,{recursive:true,force:true}));
 await writeFile(join(base,'klee-config.json'),JSON.stringify({chatConcurrency}));
 return base;
}

test('chat concurrency defaults to unlimited and validates explicit limits',()=>{
 assert.equal(parseConfig().chatConcurrency,0);
 for(const chatConcurrency of [0,1,8])assert.equal(parseConfig({chatConcurrency}).chatConcurrency,chatConcurrency);
 for(const chatConcurrency of [-1,1.2,'3',null,true,Number.MAX_SAFE_INTEGER+1])assert.throws(()=>parseConfig({chatConcurrency}),/chatConcurrency/);
});

const body={model:'Klee/demo',messages:[{role:'user',content:'test'}]};
async function until(predicate){const end=Date.now()+1000;while(!predicate()){if(Date.now()>end)throw Error('Parallel work did not start');await new Promise(resolve=>setTimeout(resolve,5));}}
for(const limit of [undefined,0,5])test(`gateway shares one account with chatConcurrency=${limit} and reuses slots`,async t=>{
 const count=limit||12;
 let started=0,finish;const gate=new Promise(resolve=>{finish=resolve});
 const gateway=await createGateway({base:await configBase(t,limit),apiKey:'klee-parallel-key',codexProvider:disconnectedCodex(),bridge:async(platform,path)=>{
  if(path.startsWith('/api/pool?'))return Response.json({accounts:platform==='trae'?[{uid:'one',region:'cn',enabled:true,status:'ready',remaining:100,inFlight:0,models:[{id:'demo'}]}]:[]});
  started++;await gate;return Response.json({choices:[{message:{role:'assistant',content:'done'},finish_reason:'stop'}]});
 }});
 await new Promise(resolve=>gateway.server.listen(0,'127.0.0.1',resolve));t.after(async()=>{finish();await gateway.close()});
 const send=(path,payload)=>new Promise((resolve,reject)=>{const req=httpRequest({host:'127.0.0.1',port:gateway.server.address().port,path,method:payload?'POST':'GET',headers:{Host:'127.0.0.1:18887',Authorization:'Bearer klee-parallel-key','Content-Type':'application/json'}},res=>{let text='';res.on('data',chunk=>text+=chunk);res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(text)}))});req.on('error',reject);req.end(payload?JSON.stringify(payload):undefined)});
 const pending=Promise.all(Array.from({length:count},()=>send('/v1/chat/completions',body)));
 await until(()=>started===count);
 if(limit){const rejected=await send('/v1/chat/completions',body);assert.equal(rejected.status,429);assert.equal(rejected.data.error.code,'concurrency_limit');}
 const status=await send('/api/gateway/status');assert.equal(status.data.accounts.find(account=>account.platform==='trae').inFlight,count);
 finish();assert.ok((await pending).every(result=>result.status===200));assert.equal(started,count,'Rejected request never dispatches later');
 assert.equal((await send('/v1/chat/completions',body)).status,200);assert.equal(started,count+1);
});
for(const chatConcurrency of [undefined,2])test(`platform pool suppresses overlapping estimates with chatConcurrency=${chatConcurrency}`,async()=>{
 const count=chatConcurrency||10;
 const account={uid:'one',region:'cn',enabled:true};let active=0;
 const pool=createPool({chatConcurrency,platform:'trae',store:{list:()=>[account],get:()=>account},fresh:async value=>value,adapter:{models:async()=>[{id:'demo'}],quota:async()=>({remaining:100-active,limit:100,unit:'credits'}),chat:async()=>{active++;return Response.json({choices:[]})}}});
 const replies=await Promise.all(Array.from({length:count},()=>pool.chat('one',{model:'demo'})));
 assert.equal((await pool.snapshot()).accounts[0].inFlight,count);
 if(chatConcurrency)await assert.rejects(pool.chat('one',{model:'demo'}),error=>error.code==='account_busy'&&error.status===429);
 for(const reply of replies){assert.equal((await reply.finalizeUsage({total_tokens:10})).klee_credit_estimate,undefined);reply.release();reply.release();}
 assert.equal((await pool.snapshot()).accounts[0].inFlight,0);
 const next=await pool.chat('one',{model:'demo'});next.release();
});

for(const outcome of ['failure','timeout','cancel'])test(`gateway releases global and account slots after ${outcome}`,async t=>{
 let started=0,firstSignal,finish;const gate=new Promise(resolve=>{finish=resolve});
 const gateway=await createGateway({base:await configBase(t,3),apiKey:'klee-parallel-key',requestTimeoutMs:outcome==='timeout'?80:1000,codexProvider:disconnectedCodex(),bridge:async(platform,path,init)=>{
  if(path.startsWith('/api/pool?'))return Response.json({accounts:platform==='trae'?[{uid:'one',region:'cn',enabled:true,status:'ready',remaining:100,inFlight:0,models:[{id:'demo'}]}]:[]});
  started++;
  if(started===1){firstSignal=init.signal;if(outcome==='failure')return Response.json({error:{}},{status:400});return new Promise(()=>{});}
  await gate;return Response.json({choices:[{message:{role:'assistant',content:'done'}}]});
 }});
 await new Promise(resolve=>gateway.server.listen(0,'127.0.0.1',resolve));t.after(async()=>{finish();await gateway.close()});
 function send(){let req;const result=new Promise(resolve=>{
  req=httpRequest({host:'127.0.0.1',port:gateway.server.address().port,path:'/v1/chat/completions',method:'POST',headers:{Host:'127.0.0.1:18887',Authorization:'Bearer klee-parallel-key','Content-Type':'application/json'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode))});
  req.on('error',()=>resolve(0));req.end(JSON.stringify(body));
 });return {result,cancel:()=>req.destroy()};}
 const first=send();await until(()=>!!firstSignal);
 if(outcome==='cancel')first.cancel();
 assert.equal(await first.result,outcome==='failure'?400:outcome==='timeout'?504:0);
 if(outcome==='cancel')await until(()=>firstSignal.aborted);
 await new Promise(resolve=>setImmediate(resolve));
 const next=[send(),send(),send()];await until(()=>started===4);finish();
 assert.deepEqual(await Promise.all(next.map(call=>call.result)),[200,200,200]);
});

test('streaming responses keep all three slots until their bodies finish',async t=>{
 const streams=[];
 const gateway=await createGateway({base:await configBase(t,3),apiKey:'klee-parallel-key',codexProvider:disconnectedCodex(),bridge:async(platform,path)=>{
  if(path.startsWith('/api/pool?'))return Response.json({accounts:platform==='trae'?[{uid:'one',region:'cn',enabled:true,status:'ready',remaining:100,inFlight:0,models:[{id:'demo'}]}]:[]});
  return new Response(new ReadableStream({start(controller){streams.push(controller);controller.enqueue(new TextEncoder().encode('data: '+JSON.stringify({choices:[{delta:{content:'first'}}]})+'\n\n'));}}),{headers:{'Content-Type':'text/event-stream'}});
 }});
 await new Promise(resolve=>gateway.server.listen(0,'127.0.0.1',resolve));
 const finish=()=>{for(const stream of streams.splice(0)){stream.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));stream.close();}};
 t.after(async()=>{finish();await gateway.close()});
 const headers={Host:'127.0.0.1:18887',Authorization:'Bearer klee-parallel-key','Content-Type':'application/json'};
 const send=payload=>new Promise((resolve,reject)=>{
  const req=httpRequest({host:'127.0.0.1',port:gateway.server.address().port,path:'/v1/chat/completions',method:'POST',headers},res=>{
   let text='';const complete=new Promise(done=>{res.on('data',chunk=>text+=chunk);res.on('end',()=>done(text));});
   resolve({status:res.statusCode,text:()=>complete});
  });req.on('error',reject);req.end(JSON.stringify(payload));
 });
 const responses=await Promise.all(Array.from({length:3},()=>send({...body,stream:true})));
 assert.ok(responses.every(response=>response.status===200));assert.equal(streams.length,3);
 const fourth=await send(body);assert.equal(fourth.status,429);assert.equal(JSON.parse(await fourth.text()).error.code,'concurrency_limit');
 finish();await Promise.all(responses.map(response=>response.text()));
});
