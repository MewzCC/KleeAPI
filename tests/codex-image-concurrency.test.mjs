import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {request} from 'node:http';
import {parseConfig} from '../klee-api/app/config.mjs';
import {createConcurrencyLimiter} from '../klee-api/app/concurrency.mjs';
import {createCodexPool} from '../klee-api/Klee-codex-web/accounts.mjs';
import {createGateway} from '../klee-api/app/gateway.mjs';

const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
async function until(predicate){const end=Date.now()+4000;while(!predicate()){if(Date.now()>end)throw Error('Expected parallel image requests did not start');await new Promise(resolve=>setTimeout(resolve,5));}}

test('image concurrency defaults to 1000, accepts zero/unbounded and rejects invalid configuration',()=>{
  assert.equal(parseConfig().codex.imageConcurrency,1000);
  for(const limit of [0,1,12,1000,5000])assert.equal(parseConfig({codex:{imageConcurrency:limit}}).codex.imageConcurrency,limit);
  for(const limit of [-1,1.5,'1000',null,true,Number.MAX_SAFE_INTEGER+1])assert.throws(()=>parseConfig({codex:{imageConcurrency:limit}}),/imageConcurrency/);
});

test('zero capacity means unbounded while releases remain idempotent',()=>{
  const limiter=createConcurrencyLimiter({limit:0}),release=Array.from({length:1100},()=>limiter.acquire());
  assert.equal(limiter.active,1100);
  for(const done of release){done();done();}assert.equal(limiter.active,0);
});

for(const limit of [undefined,2,0])test(`image pool capacity ${limit??'default 1000'} is independent of text and account slots`,async t=>{
  const base=await mkdtemp(join(tmpdir(),'klee-image-capacity-')),home=join(base,'Gateway-Chat/data/Gateway/codex');
  const uid='11111111-1111-4111-8111-111111111111';await mkdir(home,{recursive:true});await writeFile(join(home,'accounts.json'),JSON.stringify({version:1,accounts:[{uid,enabled:true}]}));
  const gate=deferred();let images=0,chats=0,providerOptions;
  const chatConcurrency=limit===undefined?undefined:3;
  const pool=createCodexPool({base,chatConcurrency,...(limit===undefined?{}:{imageConcurrency:limit}),providerFactory:options=>{
    providerOptions=options;
    return {status:async()=>({available:true,connected:true,account:{email:'fixture@example.test',plan:'plus'},rateLimits:{primary:{usedPercent:10,windowDurationMins:300}},models:[{id:'codex/image-generation'},{id:'codex/text'}]}),
      image:async()=>{images++;await gate.promise;return 'image';},chat:async()=>{chats++;await gate.promise;return 'text';},close:async()=>{}};
  }});
  t.after(async()=>{gate.resolve();await pool.close();await rm(base,{recursive:true,force:true});});
  const count=limit===0?1100:limit??1000;
  const texts=Array.from({length:chatConcurrency??8},()=>pool.chat({body:{model:'codex/text'}}));texts.forEach(task=>task.catch(()=>{}));
  await until(()=>chats===texts.length);
  const pictures=Array.from({length:count},()=>pool.image({body:{model:'codex/image-generation'}}).catch(error=>error));
  await until(()=>images===count);
  assert.equal(providerOptions.imageConcurrency,limit??1000);
  assert.equal((await pool.status()).imageInFlight,count);
  assert.equal((await pool.status()).imageConcurrencyLimit,limit??1000);
  assert.equal(providerOptions.chatConcurrency,chatConcurrency??0);
  assert.equal((await pool.status()).concurrencyLimit,chatConcurrency??0);
  if(chatConcurrency)await assert.rejects(pool.chat({body:{model:'codex/text'}}),error=>error.code==='codex_concurrency_limit');
  if(limit!==0)await assert.rejects(pool.image({body:{model:'codex/image-generation'}}),error=>error.code==='codex_image_concurrency_limit'&&error.status===429);
  gate.resolve();assert.ok((await Promise.all(pictures)).every(value=>value==='image'));await Promise.all(texts);
  assert.equal((await pool.status()).inFlight,0);
});

test('both image HTTP endpoints bypass full text slots and share configured image slots',async t=>{
  const base=await mkdtemp(join(tmpdir(),'klee-image-gateway-'));
  await writeFile(join(base,'klee-config.json'),JSON.stringify({chatConcurrency:3,codex:{imageConcurrency:2}}));
  const gate=deferred();let images=0,texts=0;
  const provider={snapshot:async()=>({accounts:[],models:[{id:"codex/text"}],error:null}),status:async()=>({accounts:[]}),close:async()=>{},
    chat:async()=>{texts++;await gate.promise;return {text:'ok'};},image:async()=>{images++;await gate.promise;return {data:[]};}};
  const gateway=await createGateway({base,apiKey:'klee-image-offline-test',codexProvider:provider});
  await new Promise(resolve=>gateway.server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{gate.resolve();await gateway.close();await rm(base,{recursive:true,force:true});});
  const send=(path,body)=>new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port:gateway.server.address().port,path,method:'POST',headers:{Host:'127.0.0.1:18887',Authorization:'Bearer klee-image-offline-test','Content-Type':'application/json'}},res=>{let text='';res.on('data',part=>text+=part);res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(text)}));});req.on('error',reject);req.end(JSON.stringify(body));
  });
  const chatting=Array.from({length:3},()=>send('/codex/v1/chat/completions',{model:'Klee/text',messages:[{role:'user',content:'test'}]}));
  await until(()=>texts===3);
  const pictures=['/v1/images/generations','/codex/v1/images/generations'].map(path=>send(path,{model:'Klee/image-generation',prompt:'offline'}));
  await until(()=>images===2);
  const rejected=await send('/v1/images/generations',{model:'Klee/image-generation',prompt:'limit'});
  assert.equal(rejected.status,429);assert.equal(rejected.data.error.code,'image_concurrency_limit');
  gate.resolve();assert.ok((await Promise.all([...chatting,...pictures])).every(result=>result.status===200));
  assert.equal((await send('/v1/images/generations',{model:'Klee/image-generation',prompt:'reuse'})).status,200);
});
