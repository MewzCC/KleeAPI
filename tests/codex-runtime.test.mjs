import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {createCodexRpc} from '../klee-api/Klee-codex-web/rpc.mjs';

const fixture=fileURLToPath(new URL('./fixtures/codex-rpc.mjs',import.meta.url));
function client(t,options={}) {
  const rpc=createCodexRpc({executable:process.execPath,args:[fixture],timeoutMs:500,...options});
  t.after(()=>rpc.close()); return rpc;
}
test('Codex RPC initializes once and preserves interleaved notifications',async t=>{
  const rpc=client(t),events=[];rpc.subscribe(message=>events.push(message));
  const [a,b]=await Promise.all([rpc.request('echo',{value:'a'}),rpc.request('echo',{value:'b'})]);
  assert.deepEqual(a,{value:'a'});assert.deepEqual(b,{value:'b'});
  assert.equal(events.filter(event=>event.method==='notice').length,2);
  assert.match((await rpc.start()).userAgent,/0\.171/);
});

test('Codex RPC can serve more than 1000 concurrent management calls when the limit is disabled',async t=>{
 const rpc=client(t,{maxPending:0,timeoutMs:10000});
 const values=await Promise.all(Array.from({length:1100},(_,index)=>rpc.request('echo',{index})));
 assert.equal(values.length,1100);assert.equal(values[1099].index,1099);
});
test('Codex RPC bounds waiting and never exposes upstream error text',async t=>{
  const rpc=client(t);
  await assert.rejects(rpc.request('failure',{}),error=>error.code==='codex_rpc_error'&&!error.message.includes('secret'));
  await assert.rejects(rpc.request('silent',{}),error=>error.code==='codex_rpc_timeout');
});
test('Codex RPC bounds outbound protocol frames without disconnecting other requests',async t=>{
  const rpc=client(t,{maxFrameBytes:1024});
  await assert.rejects(rpc.request('echo',{value:'x'.repeat(1100)}),error=>error.status===413&&error.code==='body_too_large');
  assert.deepEqual(await rpc.request('echo',{value:'small'}),{value:'small'});
});
for(const method of ['exit','malformed','large'])test(`Codex RPC rejects pending requests after ${method}`,async t=>{
  const rpc=client(t,{maxFrameBytes:1024});
  await assert.rejects(rpc.request(method,{}),error=>['codex_runtime_exit','codex_protocol_error'].includes(error.code));
});
test('Codex RPC rejects server requests and supports cancellation',async t=>{
  const rpc=client(t),events=[];let acknowledge;
  const rejected=new Promise(resolve=>{acknowledge=resolve});
  rpc.subscribe(message=>{events.push(message);if(message.method==='rejected')acknowledge();});
  const abort=new AbortController();const task=rpc.request('server-request',{}, {signal:abort.signal});task.catch(()=>{});
  let timer;try{await Promise.race([rejected,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Missing rejection acknowledgement')),2000);})]);}finally{clearTimeout(timer);}
  abort.abort();await assert.rejects(task,error=>error.code==='request_canceled');
  assert.equal(events.find(event=>event.method==='rejected')?.params.code,-32601);
});
test('Codex RPC hands off only registered dynamic tools and unregisters handlers',async t=>{
  const rpc=client(t),replies=[];let wake;
  rpc.subscribe(message=>{if(message.method==='tool-reply'){replies.push(message.params);wake?.();}});
  async function request(){const ready=new Promise(resolve=>{wake=resolve;});await rpc.request('tool-request');let timer;try{await Promise.race([ready,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('missing tool reply')),1000);})]);}finally{clearTimeout(timer);}}
  const remove=rpc.onToolCall(params=>{assert.equal(params.threadId,'thread-1');return {success:false,errorMessage:'delegated'};});
  await request();assert.deepEqual(replies[0].result,{success:false,errorMessage:'delegated'});
  remove();await request();assert.equal(replies[1].error.code,-32601);
  rpc.onToolCall(()=>{throw Error('private-secret');});await request();assert.equal(replies[2].error.code,-32603);assert.equal(JSON.stringify(replies[2]).includes('private-secret'),false);
});
