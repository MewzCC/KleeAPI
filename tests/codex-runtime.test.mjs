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
test('Codex RPC bounds waiting and never exposes upstream error text',async t=>{
  const rpc=client(t);
  await assert.rejects(rpc.request('failure',{}),error=>error.code==='codex_rpc_error'&&!error.message.includes('secret'));
  await assert.rejects(rpc.request('silent',{}),error=>error.code==='codex_rpc_timeout');
});
for(const method of ['exit','malformed','large'])test(`Codex RPC rejects pending requests after ${method}`,async t=>{
  const rpc=client(t,{maxFrameBytes:1024});
  await assert.rejects(rpc.request(method,{}),error=>['codex_runtime_exit','codex_protocol_error'].includes(error.code));
});
test('Codex RPC rejects server requests and supports cancellation',async t=>{
  const rpc=client(t),events=[];rpc.subscribe(message=>events.push(message));
  const abort=new AbortController();const task=rpc.request('server-request',{}, {signal:abort.signal});
  await new Promise(resolve=>setTimeout(resolve,100));abort.abort();
  await assert.rejects(task,error=>error.code==='request_canceled');
  assert.equal(events.find(event=>event.method==='rejected')?.params.code,-32601);
});
