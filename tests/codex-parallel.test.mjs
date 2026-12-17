import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir,writeFile} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {createCodexProvider} from '../klee-api/Klee-codex-web/provider.mjs';
import {createCodexRuntime} from '../klee-api/Klee-codex-web/runtime.mjs';
import {fakeRuntime,png} from './fixtures/codex-provider.mjs';
const chat=text=>({model:'codex/gpt-test',messages:[{role:'user',content:text}]});
async function until(predicate){const end=Date.now()+1000;while(!predicate()){if(Date.now()>end)throw Error('Expected parallel requests did not start');await new Promise(resolve=>setTimeout(resolve,5));}}
async function setup(t,options={}){
 const base=await mkdtemp(join(tmpdir(),'klee-codex-parallel-')),runtime=fakeRuntime(base,{mode:'silent'}),original=runtime.request.bind(runtime),threads=new Map(),running=new Map();let resets=0;
 runtime.reset=async()=>{resets++;runtime.emit('runtime/exit',{})};
 runtime.request=async(method,params={},options)=>{
  const result=await original(method,params,options);
  if(method==='thread/start')threads.set(result.thread.id,{image:params.config['features.image_generation']});
  if(method==='turn/start'){const turnId='turn-'+params.threadId;running.set(params.threadId,{...threads.get(params.threadId),turnId,text:params.input[0].text});result.turn.id=turnId;}
  if(method==='turn/interrupt'){running.delete(params.threadId);runtime.emit('turn/completed',{threadId:params.threadId,turn:{id:params.turnId,status:'interrupted'}});}
  return result;
 };
 const provider=createCodexProvider({textTransport:'app-server',base,runtime,timeoutMs:5000,...options});t.after(async()=>{await provider.close();await rm(base,{recursive:true,force:true});});
 function finish(threadId){const turn=running.get(threadId);assert.ok(turn);if(turn.image)runtime.emit('item/completed',{threadId,item:{type:'imageGeneration',id:'img-'+threadId,status:'completed',result:png}});else runtime.emit('item/agentMessage/delta',{threadId,delta:turn.text});runtime.emit('turn/completed',{threadId,turn:{id:turn.turnId,status:'completed'}});running.delete(threadId);}
 const hold=promise=>{promise.catch(()=>{});return promise};
 return {provider,runtime,running,finish,hold,resets:()=>resets};
}
test('default Codex provider runs eight independent conversations',async t=>{
 const f=await setup(t);
 const prompts=Array.from({length:8},(_,index)=>'chat-'+index);
 const pending=prompts.map(text=>f.hold(f.provider.chat({body:chat(text)})));
 await until(()=>f.running.size===prompts.length);
 assert.equal((await f.provider.status()).concurrencyLimit,0);
 for(const id of [...f.running.keys()].reverse())f.finish(id);
 assert.deepEqual((await Promise.all(pending)).map(result=>result.text),prompts);
 assert.equal((await f.provider.status()).inFlight,0);
});

test('three chats and an independent image start together, fourth chat rejects, and results stay isolated',async t=>{
 const f=await setup(t,{chatConcurrency:3}),deltas=[];
 const a=f.hold(f.provider.chat({body:chat('first'),onDelta:text=>deltas.push(text)}));
 const image=f.hold(f.provider.image({body:{model:'codex/image-generation',prompt:'image'}}));
 const b=f.hold(f.provider.chat({body:chat('second')}));
 const c=f.hold(f.provider.chat({body:chat('third')}));
 await until(()=>f.running.size===4);
 assert.equal((await f.provider.status()).inFlight,4);assert.equal((await f.provider.status()).imageInFlight,1);assert.equal((await f.provider.snapshot()).accounts[0].inFlight,4);
 await assert.rejects(f.provider.chat({body:chat('must not run')}),error=>error.status===429&&error.code==='codex_concurrency_limit');
 assert.equal(f.runtime.calls.filter(call=>call.method==='turn/start').length,4);
 const first=[...f.running].find(([,turn])=>turn.text==='first')[0];f.finish(first);assert.equal((await a).text,'first');
 const replacement=f.hold(f.provider.chat({body:chat('replacement')}));await until(()=>f.running.size===4);
 for(const id of [...f.running.keys()].reverse())f.finish(id);
 assert.equal((await b).text,'second');assert.equal((await c).text,'third');assert.equal((await image).data[0].b64_json,png);assert.equal((await replacement).text,'replacement');assert.deepEqual(deltas,['first']);
 assert.equal(f.runtime.calls.filter(call=>call.method==='turn/start').length,5);assert.equal((await f.provider.status()).inFlight,0);
});

test('provider enforces configured image slots and canceling one image releases only its own slot',async t=>{
 const f=await setup(t,{imageConcurrency:2}),controller=new AbortController();
 const texts=Array.from({length:3},(_,i)=>f.hold(f.provider.chat({body:chat('text-'+i)})));
 const image=prompt=>({model:'codex/image-generation',prompt});
 const first=f.hold(f.provider.image({body:image('cancel'),signal:controller.signal}));
 const second=f.hold(f.provider.image({body:image('keep')}));
 await until(()=>f.running.size===5);
 assert.equal((await f.provider.status()).imageConcurrencyLimit,2);
 await assert.rejects(f.provider.image({body:image('rejected')}),error=>error.code==='codex_image_concurrency_limit');
 await assert.rejects(f.provider.logout(),error=>error.code==='codex_busy');
 const canceled=assert.rejects(first,error=>error.code==='request_canceled');controller.abort();await canceled;
 const replacement=f.hold(f.provider.image({body:image('replacement')}));await until(()=>f.running.size===5);
 for(const id of [...f.running.keys()])f.finish(id);
 assert.equal((await second).data[0].b64_json,png);assert.equal((await replacement).data[0].b64_json,png);await Promise.all(texts);
 assert.equal(f.resets(),0);assert.equal((await f.provider.status()).inFlight,0);
});
test('canceling one Codex request does not reset or cancel its parallel peers',async t=>{
 const f=await setup(t),controller=new AbortController();
 const a=f.hold(f.provider.chat({body:chat('cancel'),signal:controller.signal})),b=f.hold(f.provider.chat({body:chat('keep')})),c=f.hold(f.provider.chat({body:chat('also keep')}));
 await until(()=>f.running.size===3);
 const canceled=assert.rejects(a,error=>error.code==='request_canceled');controller.abort();await canceled;
 assert.equal(f.resets(),0);assert.equal((await f.provider.status()).inFlight,2);
 for(const id of [...f.running.keys()])f.finish(id);
 assert.equal((await b).text,'keep');assert.equal((await c).text,'also keep');
 assert.equal(f.runtime.calls.filter(call=>call.method==='turn/interrupt').length,1);
});
test('image failure and timeout release configured provider capacity for the next request',async t=>{
 const f=await setup(t,{imageConcurrency:1,timeoutMs:120}),body={model:'codex/image-generation',prompt:'offline'};
 f.runtime.mode='failed-image';
 await assert.rejects(f.provider.image({body}));assert.equal((await f.provider.status()).imageInFlight,0);
 f.runtime.mode='silent';
 await assert.rejects(f.provider.image({body}),error=>error.code==='codex_timeout');assert.equal((await f.provider.status()).imageInFlight,0);
 f.runtime.mode='image';assert.equal((await f.provider.image({body})).data[0].b64_json,png);
 assert.equal((await f.provider.status()).inFlight,0);
});
for(const [chatConcurrency,imageConcurrency] of [[5,1000],[5,0],[0,1000],[5000,1]])test(`runtime RPC capacity follows text ${chatConcurrency} and image ${imageConcurrency} limits`,async t=>{
 const base=await mkdtemp(join(tmpdir(),'klee-codex-rpc-capacity-'));let options;
 const runtime=createCodexRuntime({base,executable:process.execPath,chatConcurrency,imageConcurrency,rpcFactory:input=>{options=input;return {start:async()=>({}),subscribe:()=>()=>{},close:async()=>{}};}});
 t.after(async()=>{await runtime.close();await rm(base,{recursive:true,force:true});});
 await runtime.start();
 if(!chatConcurrency||!imageConcurrency)assert.equal(options.maxPending,0);
 else assert.ok(options.maxPending>chatConcurrency+imageConcurrency);
});
test('parallel cold preparation sanitizes once and never restarts peers when metadata changes',async t=>{
 const base=await mkdtemp(join(tmpdir(),'klee-codex-prepare-'));let closes=0;
 const config={features:{shell_tool:false,unified_exec:false,code_mode_host:false,apps:false,plugins:false},mcp_servers:{},notify:[],project_doc_max_bytes:0,skills:{include_instructions:false}};
 const runtime=createCodexRuntime({base,executable:process.execPath,rpcFactory:()=>({start:async()=>({}),subscribe:()=>()=>{},close:async()=>{closes++;await new Promise(resolve=>setTimeout(resolve,5));},request:async()=>({config})})});
 t.after(async()=>{await runtime.close();await rm(base,{recursive:true,force:true});});await mkdir(runtime.home,{recursive:true});
 await writeFile(join(runtime.home,'models_cache.json'),JSON.stringify({models:[{slug:'gpt-test'}]}));
 await Promise.all([runtime.prepare('gpt-test'),runtime.prepare('gpt-test'),runtime.prepare('gpt-test')]);assert.equal(closes,1);
 await writeFile(join(runtime.home,'models_cache.json'),JSON.stringify({models:[{slug:'gpt-test'},{slug:'gpt-new'}]}));
 await runtime.prepare('gpt-test');assert.equal(closes,1,'Refreshing metadata cannot close a running process');
});
