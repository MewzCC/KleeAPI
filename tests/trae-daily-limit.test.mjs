import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createChatLimits,traeRetryMs} from '../klee-api/app/trae-rate-limit.mjs';
import {relayCompletion} from '../klee-api/app/stream.mjs';
import {createPool} from '../klee-api/app/pool.mjs';

test('only explicit 4011 cools the pool account and honors the server retry interval',async t=>{
  const account={uid:'fixture',enabled:true,region:'cn'};
  const responses=[
    Response.json({code:4015,message:'4011'},{status:403}),
    new Response('4011',{status:403}),
    Response.json({code:3004},{status:429}),
    Response.json({code:4011},{status:403,headers:{'Retry-After':'148'}}),
  ];
  const pool=createPool({platform:'trae',clock:()=>100000,store:{get:()=>account,list:()=>[account]},
    fresh:async a=>a,adapter:{models:async()=>[{id:'a'}],quota:async()=>({remaining:100}),
      chat:async()=>responses.shift()}});
  t.after(()=>pool.close());
  const send=()=>pool.chat(account.uid,{model:'a',messages:[{role:'user',content:'hello'}]});
  for(const status of [403,403,429]){
    await assert.rejects(send(),{status,code:'upstream_http_error'});
    pool.checkChat(account.uid);
  }
  for(let i=0;i<2;i++)await assert.rejects(send(),{status:429,code:'trae_rate_limited',retryAfterSeconds:148});
  pool.checkChat('other');
});

test('Trae CN daily retry follows Beijing date independent of server time zone',()=>{
  const now=Date.parse('2026-12-23T15:59:59.500Z');
  assert.equal(traeRetryMs(null,now),500);
  assert.equal(traeRetryMs('invalid',now+500),86400000);
  assert.equal(traeRetryMs('900',now),900000);
  assert.equal(traeRetryMs(new Date(now+90500).toUTCString(),now),90500);
});

test('Trae cooldown survives restarting without plaintext account IDs and cannot be shortened by concurrent requests',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'klee-daily-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'cooldowns.json');
  let now=1000000;
  const limits=createChatLimits(file,()=>now);
  limits.limit('private-id',7200000);
  limits.limit('private-id',1000);
  limits.limit('private-id',60000,'v5');
  assert.ok(!(await readFile(file,'utf8')).includes('private-id'));
  const restored=createChatLimits(file,()=>now);
  assert.equal(restored.get('private-id'),8200000);
  assert.equal(restored.get('private-id','v5'),1060000);
  assert.equal(restored.get('private-id','v3'),undefined);
  assert.equal(restored.get('another','v5'),undefined);
  assert.equal(restored.get('another'),undefined);
  now+=7200001;
  assert.equal(createChatLimits(file,()=>now).get('private-id'),undefined);
});

test('HTTP errors and HTTP 200 JSON 4011 honor Retry-After, unrelated HTTP 429 does not lock the account for the day',async()=>{
  for (const status of [200,403,429]) {
    let delay;
    const response=Response.json({error:{code:'4011'}},{status,headers:{'Retry-After':'300'}});
    await assert.rejects(relayCompletion(response,{},{
      platform:'trae',onRateLimit:ms=>{delay=ms;},
    }),{code:'trae_rate_limited',status:429,retryAfterSeconds:300});
    assert.equal(delay,300000);
  }
  await assert.rejects(relayCompletion(Response.json({code:3004},{status:429}),{},{
    platform:'trae',onRateLimit:()=>assert.fail('wrong limit'),
  }),{code:'upstream_http_error',status:429});
});
