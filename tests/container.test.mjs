import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';

const entry=()=>import('../deploy/docker/entrypoint.mjs');
async function fixture(t){
  const base=await mkdtemp(join(tmpdir(),'klee container '));t.after(()=>rm(base,{recursive:true,force:true}));
  await writeFile(join(base,'klee-config.defaults.json'),JSON.stringify({gateway:{port:18887,aliases:{}}}));
  await mkdir(join(base,'config'));return base;
}
test('container config selects matching host/service ports and preserves persisted account-independent settings',async t=>{
  const base=await fixture(t),file=join(base,'config/klee-config.json');
  await writeFile(file,JSON.stringify({trae:{checkinAt:'03:00'},gateway:{lanAccess:true,aliases:{my:['Klee-T/cn/demo']}}}));
  const {prepareContainer}=await entry();
  const config=prepareContainer({base,env:{KLEE_GATEWAY_PORT:'19100',KLEE_WORKBUDDY_PORT:'19101',KLEE_TRAE_PORT:'19102',KLEE_QODER_PORT:'19103'}});
  assert.deepEqual(config.ports,{workbuddy:19101,trae:19102,qoder:19103,gateway:19100});
  const saved=JSON.parse(await readFile(file,'utf8'));
  assert.equal(saved.gateway.lanAccess,false);assert.deepEqual(saved.gateway.aliases,{my:['Klee-T/cn/demo']});assert.equal(saved.trae.checkinAt,'03:00');
});
test('invalid container ports fail before changing persisted configuration',async t=>{
  const base=await fixture(t),file=join(base,'config/klee-config.json'),before='{"gateway":{"aliases":{}}}';await writeFile(file,before);
  const {prepareContainer}=await entry();
  for(const value of ['abc','80','1455','18080','65536','18801'])assert.throws(()=>prepareContainer({base,env:{KLEE_GATEWAY_PORT:value}}));
  assert.equal(await readFile(file,'utf8'),before);
});
test('a corrupt persisted container config is preserved and stops startup',async t=>{
  const base=await fixture(t),file=join(base,'config/klee-config.json');await writeFile(file,'{"gateway":');
  const {prepareContainer}=await entry();assert.throws(()=>prepareContainer({base,env:{}}));assert.equal(await readFile(file,'utf8'),'{"gateway":');
});
test('container configuration accepts Windows UTF-8 BOM files just like native deployment',async t=>{
  const base=await fixture(t),file=join(base,'config/klee-config.json');await writeFile(file,'\uFEFF{"gateway":{"aliases":{}}}');
  const {prepareContainer}=await entry();assert.equal(prepareContainer({base,env:{}}).ports.gateway,18897);
});
test('container TCP relay preserves HTTP headers, delivers streaming bytes and cancels upstream on disconnect',async t=>{
  let captured,disconnected=false;
  const upstream=createServer((req,res)=>{
    captured=req.headers;req.resume();res.writeHead(200,{'Content-Type':'text/event-stream'});res.write('data: first\n\n');res.on('close',()=>{disconnected=true;});
  });
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  let relay;
  t.after(async()=>{await relay?.close();upstream.closeAllConnections();await new Promise(resolve=>upstream.close(resolve));});
  const {createTcpRelay}=await entry();relay=await createTcpRelay({host:'127.0.0.1',port:0,targetPort:upstream.address().port});
  const url='http://127.0.0.1:'+relay.server.address().port;
  const response=await fetch(url+'/v1/chat/completions',{method:'POST',headers:{Authorization:'Bearer fixture-only',Origin:url,'Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(3000)});
  const reader=response.body.getReader(),first=await reader.read();assert.equal(new TextDecoder().decode(first.value),'data: first\n\n');
  assert.equal(captured.authorization,'Bearer fixture-only');assert.equal(captured.origin,url);assert.equal(captured.host,new URL(url).host);
  await reader.cancel();const end=Date.now()+1500;while(!disconnected&&Date.now()<end)await new Promise(resolve=>setTimeout(resolve,10));assert.equal(disconnected,true);
});
