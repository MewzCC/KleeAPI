import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {request} from 'node:http';
import {createGateway} from '../klee-api/app/gateway.mjs';
import {disconnectedCodex} from './fixtures/codex-disconnected.mjs';
import {checkModelResponse} from '../klee-api/app/model-probe.mjs';

async function fixture(t){
  const base=await mkdtemp(join(tmpdir(),'klee-health-gateway-'));let failGood=false;const calls=[];
  const gateway=await createGateway({base,apiKey:'klee-health-fixture',codexProvider:disconnectedCodex(),bridge:async(platform,path,init)=>{
    if(path.startsWith('/api/pool?'))return Response.json({accounts:platform==='trae'?['a','b'].map(uid=>({uid,region:'cn',enabled:true,status:'ready',remaining:100,models:[{id:'good'},{id:'bad'}]})):[]});
    const body=JSON.parse(init.body);calls.push(body);
    if((body.request.model==='bad'&&!failGood)||(body.request.model==='good'&&failGood))return Response.json({error:{code:'upstream_error'}},{status:502});
    return Response.json({choices:[{message:{role:'assistant',content:'OK'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}});
  }});
  await new Promise(resolve=>gateway.server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await gateway.close();await rm(base,{recursive:true,force:true});});
  const send=(path,body,method=body?'POST':'GET',key='klee-health-fixture')=>new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port:gateway.server.address().port,path,method,headers:{Host:'127.0.0.1:18887',Authorization:'Bearer '+key,'Content-Type':'application/json'}},res=>{let text='';res.on('data',chunk=>text+=chunk);res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(text)}));});req.on('error',reject);req.end(body?JSON.stringify(body):undefined);
  });
  async function scan(ids){const started=await send('/api/gateway/model-health/tests',ids?{modelIds:ids}:{});assert.equal(started.status,202);const deadline=Date.now()+2000;for(;;){const state=(await send('/api/gateway/model-health')).data;if(state.job.status!=='running')return state;if(Date.now()>deadline)throw Error('Scan did not complete');await new Promise(resolve=>setTimeout(resolve,5));}}
  return {send,scan,calls,fail:()=>{failGood=true;},recover:()=>{failGood=false;}};
}

test('manual detection uses one authenticated gateway request per model; inference and enablement remain independent',async t=>{
 const {send,scan,calls,fail,recover}=await fixture(t),good='Klee-T/cn/good',bad='Klee-T/cn/bad';
 assert.ok((await send('/v1/models')).data.data.some(m=>m.id===good));
 assert.equal((await send('/api/gateway/model-health',undefined,'GET','invalid')).status,401);
 assert.equal((await send('/v1/chat/completions',{model:good,messages:[{role:'user',content:'Hi'}]})).status,200);
 assert.equal((await send('/api/gateway/model-health')).data.models.find(m=>m.id===good).status,'unknown','Ordinary success does not run a second check');
 const before=calls.length,selected=await scan([good]);assert.equal(selected.job.total,1);assert.equal(calls.length,before+1,JSON.stringify(selected));
 assert.equal(selected.models.find(m=>m.id===bad).status,'unknown');
 const scanned=await scan();assert.equal(scanned.job.total,2);assert.equal(scanned.job.failed,1);
 assert.equal(scanned.models.find(m=>m.id===bad).enabled,false);assert.ok(!(await send('/v1/models')).data.data.some(m=>m.id===bad));
 const baseline=(await send('/api/gateway/model-health')).data.models.find(m=>m.id===good);
 fail();assert.equal((await send('/v1/chat/completions',{model:good,messages:[{role:'user',content:'Hi'}]})).status,502);
 assert.deepEqual((await send('/api/gateway/model-health')).data.models.find(m=>m.id===good),baseline,'Ordinary upstream failure must not change manually enabled state');
 recover();await send('/api/gateway/model-health/'+encodeURIComponent(good),{enabled:false},'PATCH');
 const disabled=(await send('/api/gateway/model-health')).data.models.find(m=>m.id===good);
 assert.equal((await send('/v1/chat/completions',{model:good,messages:[{role:'user',content:'Hi'}]})).status,200,'Discovery settings do not wrap or gate ordinary requests');
 assert.deepEqual((await send('/api/gateway/model-health')).data.models.find(m=>m.id===good),disabled);
 assert.ok(!(await send('/v1/models')).data.data.some(m=>m.id===good));
 await scan([good]);assert.equal((await send('/api/gateway/model-health')).data.models.find(m=>m.id===good).enabled,true);
 assert.ok(calls.every(call=>!Object.hasOwn(call,'timeoutUntilFirstOutput')),'Probes use normal gateway routing without account-test options');
});

test('model probes reject empty, malformed, raw tool markup and incomplete streams despite HTTP 200',async()=>{
  for(const response of [Response.json({choices:[]}),Response.json({choices:[{message:{content:'OK'}}]}),Response.json({choices:[{message:{content:'<｜DSML｜ calls>'},finish_reason:'stop'}]}),new Response('data: '+JSON.stringify({choices:[{delta:{content:'OK'}}]})+'\n\n',{headers:{'Content-Type':'text/event-stream'}})])
    await assert.rejects(checkModelResponse(response),{code:'invalid_platform_response'});
  let output=false;const checked=await checkModelResponse(new Response('data: '+JSON.stringify({choices:[{delta:{content:'OK'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}}),{onFirstOutput:()=>{output=true;}});
  assert.equal(output,true);assert.ok(checked);
});

test('Codex manual probes use normal gateway routing and ordinary failures never change discovery state',async t=>{
  const base=await mkdtemp(join(tmpdir(),'klee-health-codex-')),seen=[];let broken=false;
  const accounts=['a','b'].map(uid=>({uid,enabled:true,status:'ready',models:[{id:'codex/gpt-test'},{id:'codex/image-generation'}]}));
  const models=[{id:'codex/gpt-test'},{id:'codex/image-generation'}];
  async function invoke(options,image=false){assert.equal(options.accountUid,undefined);assert.equal(options.accountFilter,undefined);const uid='a';options.onAccount?.({uid});seen.push(uid);if(uid==='b'||broken)throw Object.assign(Error('Codex upstream failed'),{status:502,code:'codex_upstream_error'});return image?{data:[{b64_json:'fixture'}]}:{text:'OK',usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}};}
  const provider={snapshot:async()=>({accounts,models}),status:async()=>({accounts,models,available:true,connected:true}),chat:options=>invoke(options),image:options=>invoke(options,true),close:async()=>{}};
  const gateway=await createGateway({base,apiKey:'klee-codex-health',codexProvider:provider,bridge:async()=>Response.json({accounts:[]})});
  await new Promise(resolve=>gateway.server.listen(0,'127.0.0.1',resolve));t.after(async()=>{await gateway.close();await rm(base,{recursive:true,force:true});});
  const send=(path,body,method=body?'POST':'GET')=>new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port:gateway.server.address().port,path,method,headers:{Host:'127.0.0.1:18887',Authorization:'Bearer klee-codex-health','Content-Type':'application/json'}},res=>{let text='';res.on('data',chunk=>text+=chunk);res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(text)}));});req.on('error',reject);req.end(body?JSON.stringify(body):undefined);
  });
  assert.equal((await send('/codex/v1/models')).data.data.length,2);
  await send('/api/gateway/model-health/tests',{});
  const deadline=Date.now()+2000;while((await send('/api/gateway/model-health')).data.job.status==='running'){if(Date.now()>deadline)throw Error('Codex scan stalled');await new Promise(resolve=>setTimeout(resolve,2));}
  assert.equal(seen.length,2,JSON.stringify((await send('/api/gateway/model-health')).data));
  assert.equal((await send('/codex/v1/models')).data.data.length,2);
  assert.equal((await send('/codex/v1/responses',{model:'Klee-C/gpt-test',input:'Hi'})).status,200);
  assert.equal(seen.at(-1),'a');
  await send('/api/gateway/model-health/'+encodeURIComponent('Klee-C/image-generation'),{enabled:false},'PATCH');
  assert.equal((await send('/v1/images/generations',{model:'Klee-C/image-generation',prompt:'Test'})).status,200);
  broken=true;assert.equal((await send('/codex/v1/chat/completions',{model:'Klee-C/gpt-test',messages:[{role:'user',content:'Hi'}]})).status,502);
  assert.ok((await send('/codex/v1/models')).data.data.some(m=>m.id==='Klee-C/gpt-test'),'Ordinary failure leaves enabled model exposed');
});
