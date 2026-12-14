import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createModelHealth,createModelTests} from '../klee-api/app/model-health.mjs';
const id='Klee/demo',other='Klee/other';
const entries=()=>[{id,platform:'trae',testable:true},{id:other,platform:'qoder',testable:true}];

test('manual results and enablement control discovery without an account verification prerequisite',()=>{
 const health=createModelHealth();health.register(entries());
 assert.equal(health.enabled(id),true);assert.equal(health.rows(entries())[0].status,'unknown');
 health.setEnabled(id,false);assert.equal(health.enabled(id),false);
 health.setEnabled(id,true);assert.equal(health.enabled(id),true);
 health.record(id,{status:'failed',errorCode:'upstream_error'});
 assert.equal(health.enabled(id),false);assert.throws(()=>health.setEnabled(id,true),{code:'model_not_verified'});
 health.record(id,{status:'available'});assert.equal(health.enabled(id),true);
 health.setEnabled(id,false);health.rows(entries());assert.equal(health.enabled(id),false);
 assert.equal(health.rows(entries())[0].accounts,undefined);
});

test('manual gateway results persist and stale results cannot overwrite a newer result',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'klee-gateway-health-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const file=join(dir,'health.json'),health=createModelHealth({file});health.register(entries());
 const old=health.begin(id),current=health.begin(id);
 health.record(id,{status:'failed'},current);assert.equal(health.record(id,{status:'available'},old),false);
 health.setDefaultPlatform('qoder');
 health.setPrimary(id,'trae',['trae','qoder']);
 health.setEnabled(other,false);const restored=createModelHealth({file});
 assert.equal(restored.primary(id),'trae');
 assert.equal(restored.primary(other),'qoder');
 assert.equal(restored.primary('Klee/future'),'qoder');
 restored.setDefaultPlatform(null);
 assert.equal(createModelHealth({file}).primary(other),null);
 assert.equal(restored.primary(id),'trae');
 assert.equal(restored.enabled(id),false);assert.equal(restored.enabled(other),false);
 assert.equal(restored.rows(entries()).find(m=>m.id===other).status,'unknown');
 assert.equal(JSON.parse(await readFile(file,'utf8')).version,2);
});

test('legacy account probes are retained on disk but do not count as gateway verification or change enablement',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'klee-legacy-health-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const legacyFile=join(dir,'old.json'),file=join(dir,'new.json');
 const saved=JSON.stringify({version:1,models:[{id,enabled:true},{id:other,enabled:false}],results:[{id,uid:'private-account',status:'failed',checkedAt:1}]});await writeFile(legacyFile,saved);
 const health=createModelHealth({file,legacyFile});health.register(entries());
 assert.equal(health.rows(entries())[0].status,'unknown');assert.equal(health.enabled(id),true);assert.equal(health.enabled(other),false);
 health.record(id,{status:'available'});assert.equal(await readFile(legacyFile,'utf8'),saved);
 assert.equal((await readFile(file,'utf8')).includes('private-account'),false);
});

test('corrupt manual records are preserved and never introduce an inference verification flag',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'klee-health-corrupt-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const file=join(dir,'health.json');await writeFile(file,'broken');const health=createModelHealth({file});
 assert.ok(health.warning);assert.equal(health.enabled(id),true);assert.throws(()=>health.setEnabled(id,true));assert.equal(await readFile(file,'utf8'),'broken');
});

test('each selected model is called once with the supplied gateway key and no account override',async()=>{
 const health=createModelHealth(),seen=[];
 const tests=createModelTests({health,load:async()=>entries(),probe:async(model,_signal,_first,key)=>{seen.push({model,key});}});
 await tests.start([id],'klee-fixture-key');await tests.idle();
 assert.equal(seen.length,1);assert.deepEqual(seen[0],{model:{id,platform:'trae'},key:'klee-fixture-key'});
 assert.equal(tests.job().total,1);assert.equal(tests.job().modelCount,1);
 assert.equal(JSON.stringify(tests.job()).includes('klee-fixture-key'),false);assert.equal(health.rows(entries())[1].status,'unknown');await tests.close();
});

test('selected batches share workers, skip duplicates and stop without blacklisting canceled models',async t=>{
 const health=createModelHealth(),third='Klee/third',unselected='Klee/unselected',ids=[id,other,third,unselected],seen=[],release=new Map();let active=0,maximum=0;
 const tests=createModelTests({health,concurrency:1,load:async()=>ids.map(id=>({id,platform:'qoder',testable:true})),probe:async(model,signal)=>{
  seen.push(model.id);active++;maximum=Math.max(maximum,active);await new Promise(resolve=>{release.set(model.id,resolve);signal.addEventListener('abort',resolve,{once:true});});active--;
 }});t.after(()=>tests.close());
 await tests.start([id]);await tests.start([id,other,third]);assert.equal(tests.job().total,3);
 await assert.rejects(tests.start([id,other]),{code:'model_test_busy'});
 for(const name of ids.slice(0,3)){while(!release.has(name))await new Promise(resolve=>setTimeout(resolve,1));release.get(name)();}
 await tests.idle();assert.deepEqual(seen,ids.slice(0,3));assert.equal(maximum,1);
 assert.equal(health.rows(ids.map(id=>({id,testable:true}))).find(m=>m.id===unselected).status,'unknown');
 await tests.start([id]);await tests.start([other]);tests.cancel();await tests.idle();assert.equal(seen.at(-1),id);assert.equal(tests.job().status,'canceled');assert.equal(health.enabled(id),true);
});

test('a valid first output clears only the manual probe timer; a silent probe times out',async()=>{
 const health=createModelHealth();
 const tests=createModelTests({health,load:async()=>entries(),timeoutMs:20,probe:async(model,signal,first)=>{
  if(model.id===id){first();await new Promise(resolve=>setTimeout(resolve,50));return;}
  await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
 }});await tests.start();await tests.idle();
 assert.equal(health.rows(entries())[0].status,'available');assert.equal(health.rows(entries())[1].errorCode,'model_test_timeout');await tests.close();
});

test('route coverage invalidates stale failures without inventing successes or changing manual switches', async t=>{
  const dir=await mkdtemp(join(tmpdir(),'klee-coverage-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'health.json'),health=createModelHealth({file});
  health.register(entries());
  health.setDefaultPlatform('workbuddy','global');
  health.setPrimary(id,'workbuddy',['workbuddy'],'cn');
  health.setEnabled(other,false);
  health.record(id,{status:'failed'});
  const restored=createModelHealth({file});
  assert.equal(restored.region(id),'cn');
  assert.equal(restored.region(other),'global');
  const both=['workbuddy/global','workbuddy/cn'];
  restored.reconcile(entries().map(m=>({...m,sources:both})));
  assert.equal(restored.rows(entries())[0].status,'unknown');
  assert.equal(restored.enabled(id),true);
  assert.equal(restored.enabled(other),false);
  restored.record(id,{status:'failed',sources:both});
  const current=createModelHealth({file});
  current.reconcile([{id,sources:both}]);
  assert.equal(current.enabled(id),false);
  current.reconcile([{id,sources:[...both,'trae/cn']}]);
  assert.equal(current.enabled(id),true);
});
