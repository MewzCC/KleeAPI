import {request as httpRequest} from 'node:http';
import {createGateway} from '../klee-api/app/gateway.mjs';
import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {createCodexPool} from '../klee-api/Klee-codex-web/accounts.mjs';
import {createCodexProvider} from '../klee-api/Klee-codex-web/provider.mjs';import {fakeRuntime} from './fixtures/codex-provider.mjs';
const a='11111111-1111-4111-8111-111111111111',b='22222222-2222-4222-8222-222222222222';
const body={model:'codex/gpt-test',messages:[{role:'user',content:'test'}]};
async function setup(t,{entries=[{uid:a,enabled:true},{uid:b,enabled:true}],legacy=false,chatConcurrency,clock}={}){
 const base=await mkdtemp(join(tmpdir(),'klee-codex-accounts-')),home=join(base,'Gateway-Chat/data/Gateway/codex');await mkdir(home,{recursive:true});
 if(legacy)await writeFile(join(home,'integration.json'),'{}');else await writeFile(join(home,'accounts.json'),JSON.stringify({version:1,accounts:entries}));
 const profiles=new Map(),homes=[];
 const factory=options=>{
  homes.push(options.home);const index=options.uid===b?1:0;
  const data={connected:true,email:index?'b@example.com':'a@example.com',used:index?70:10,weekly:index?95:30,plan:index?'free':'plus',reset:index?2000000001:2000000000,models:['gpt-test'],mode:'text'};
  const runtime=fakeRuntime(options.home),original=runtime.request.bind(runtime);
  runtime.request=async(method,params,opts)=>{
   if(method==='account/read')return {account:data.connected?{type:'chatgpt',email:data.email,planType:data.plan}:null};
   if(method==='account/rateLimits/read')return {rateLimits:{planType:data.plan,primary:{usedPercent:data.used,windowDurationMins:300,resetsAt:data.reset},secondary:{usedPercent:data.weekly,windowDurationMins:10080,resetsAt:data.reset+1000}}};
   if(method==='model/list')return {data:data.models.map(model=>({model,displayName:model,isDefault:true}))};
   if(method==='account/login/start'){data.connected=false;return {loginId:'login-'+options.uid,authUrl:'https://auth.openai.com/authorize?state=local'};}
   if(method==='account/logout')data.connected=false;
   runtime.mode=data.mode;return original(method,params,opts);
  };
  const provider=createCodexProvider({textTransport:'app-server',...options,runtime,timeoutMs:1000});profiles.set(options.uid,{data,runtime,provider});return provider;
 };
 const pool=createCodexPool({base,providerFactory:factory,chatConcurrency,clock});t.after(async()=>{await pool.close();await rm(base,{recursive:true,force:true})});
 await pool.status();return {pool,profiles,base,home,homes,factory};
}
test('Codex accounts keep plans, five-hour/week quotas and resets separate with isolated homes',async t=>{
 const {pool,homes}=await setup(t),state=await pool.status();assert.equal(state.accounts.length,2);assert.equal(state.account,null);assert.equal(state.rateLimits,null);
 assert.deepEqual(state.accounts.map(row=>[row.account.plan,row.quotaWindows.fiveHour.remainingPercent,row.quotaWindows.weekly.remainingPercent,row.quotaWindows.fiveHour.resetAt]),[['plus',90,70,2000000000000],['free',30,5,2000000001000]]);
 assert.equal(new Set(homes).size,2);const snapshot=await pool.snapshot();assert.equal(snapshot.accounts.length,2);assert.equal(snapshot.models.find(m=>m.id==='codex/gpt-test').availableAccounts,2);
});
test('Codex pool distributes requests, skips exhausted/disabled accounts and never retries a generated failure',async t=>{
 const {pool,profiles}=await setup(t),selected=[];for(let i=0;i<4;i++)await pool.chat({body,onAccount:row=>selected.push(row.uid)});assert.deepEqual(selected,[a,b,a,b]);
 profiles.get(a).data.used=100;await pool.status();await pool.chat({body,onAccount:row=>selected.push(row.uid)});assert.equal(selected.at(-1),b);
 await pool.setEnabled(b,false);await assert.rejects(pool.chat({body}),error=>error.code==='codex_no_available_account');
 await pool.setEnabled(b,true);profiles.get(b).data.mode='quota';const before=profiles.get(a).runtime.calls.filter(c=>c.method==='turn/start').length;
 await assert.rejects(pool.chat({body}),error=>error.code==='codex_quota_exhausted');assert.equal(profiles.get(a).runtime.calls.filter(c=>c.method==='turn/start').length,before);
});
test('legacy login is adopted in place and new browser login does not replace another account',async t=>{
 const f=await setup(t,{legacy:true});assert.deepEqual(f.homes,[f.home]);assert.equal((await f.pool.snapshot()).accounts[0].uid,'legacy');
 const login=await f.pool.login();assert.notEqual(login.uid,'legacy');const added=f.profiles.get(login.uid);assert.ok(added);assert.notEqual(added.runtime.home,f.home);
 await assert.rejects(f.pool.login(),error=>error.code==='codex_login_pending');assert.equal((await f.pool.chat({body})).text,'Hello');
 added.data.email='new@example.com';added.data.connected=true;added.runtime.emit('account/login/completed',{loginId:login.id,success:true});
 assert.equal((await f.pool.status()).accounts.filter(row=>row.connected).length,2);assert.equal(f.profiles.get('legacy').data.connected,true);
});
test('Codex login and callback status do not wait for other accounts or echo runtime errors',async t=>{
 const f=await setup(t);
 const other=f.profiles.get(b).provider;
 const refresh=t.mock.method(other,'status',async()=>{throw Error('unrelated quota fetch');});
 const login=await f.pool.login(a);
 assert.deepEqual(f.pool.currentLogin(),login);
 await assert.rejects(f.pool.login(b),{code:'codex_login_pending'});
 f.profiles.get(a).runtime.emit('account/login/completed',{loginId:login.id,success:false,error:'Token exchange failed: 403 Forbidden private-value'});
 const result=f.pool.currentLogin();
 assert.equal(result.status,'failed');
 assert.match(result.message,/403/);
 assert.doesNotMatch(JSON.stringify(result),/private-value/);
 assert.equal(refresh.mock.callCount(),0);
 refresh.mock.restore();
 assert.equal((await f.pool.status()).login.message,result.message);
});
test('duplicate identity cannot inflate pool capacity and account metadata persists without secrets',async t=>{
 const f=await setup(t);f.profiles.get(b).data.email='A@example.com';const state=await f.pool.status();assert.equal(state.accounts.find(row=>row.uid===b).duplicateOf,a);
 assert.equal((await f.pool.snapshot()).models.find(m=>m.id==='codex/gpt-test').availableAccounts,1);
 await f.pool.setEnabled(b,false);const saved=JSON.parse(await readFile(join(f.home,'accounts.json'),'utf8'));assert.equal(saved.accounts.find(row=>row.uid===b).enabled,false);assert.ok(!JSON.stringify(saved).includes('@'));
 await assert.rejects(f.pool.setEnabled('../escape',true),error=>error.status===404);await assert.rejects(f.pool.logout(),error=>error.code==='codex_account_required');
 await f.pool.logout(b);assert.equal((await f.pool.status()).accounts.length,1);assert.equal(f.profiles.get(a).data.connected,true);
});
test('Codex pool has three shared slots and account changes cannot interrupt active requests',async t=>{
 const f=await setup(t,{chatConcurrency:3});for(const profile of f.profiles.values())profile.data.mode='silent';
 const controllers=Array.from({length:3},()=>new AbortController()),selected=[];
 const running=controllers.map(controller=>{const result=f.pool.chat({body,signal:controller.signal,onAccount:row=>selected.push(row.uid)});result.catch(()=>{});return result;});
 const until=Date.now()+500;while(selected.length<3){if(Date.now()>until)throw Error('Parallel dispatch stalled');await new Promise(resolve=>setTimeout(resolve,5));}
 assert.deepEqual(selected,[a,b,a]);assert.equal((await f.pool.snapshot()).accounts.reduce((sum,row)=>sum+row.inFlight,0),3);
 await assert.rejects(f.pool.chat({body}),error=>error.status===429);await assert.rejects(f.pool.logout(a),error=>error.code==='codex_busy');
 for(const controller of controllers)controller.abort();const results=await Promise.allSettled(running);assert.ok(results.every(result=>result.status==='rejected'&&result.reason.code==='request_canceled'));
 for(const profile of f.profiles.values())profile.data.mode='text';assert.equal((await f.pool.chat({body})).text,'Hello');
});
test('corrupt account index fails closed without overwriting it',async t=>{
 const base=await mkdtemp(join(tmpdir(),'klee-codex-index-')),home=join(base,'Gateway-Chat/data/Gateway/codex');await mkdir(home,{recursive:true});const file=join(home,'accounts.json');await writeFile(file,'broken');t.after(()=>rm(base,{recursive:true,force:true}));
 assert.throws(()=>createCodexPool({base}),error=>error.code==='codex_account_store_invalid');assert.equal(await readFile(file,'utf8'),'broken');
});

test('multi-account gateway management is authenticated and usage attributes the actual account on success and failure',async t=>{
 const f=await setup(t),gateway=await createGateway({base:f.base,apiKey:'klee-multi-account-test',codexProvider:f.pool,bridge:async()=>Response.json({accounts:[]})});
 await new Promise(resolve=>gateway.server.listen(0,'127.0.0.1',resolve));t.after(()=>gateway.close());
 const send=(path,payload,method=payload?'POST':'GET',authorization='Bearer klee-multi-account-test')=>new Promise((resolve,reject)=>{
  const req=httpRequest({host:'127.0.0.1',port:gateway.server.address().port,path,method,headers:{Host:'127.0.0.1:18887',Authorization:authorization,'Content-Type':'application/json'}},res=>{let text='';res.on('data',chunk=>text+=chunk);res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(text)}));});req.on('error',reject);req.end(payload?JSON.stringify(payload):undefined);
 });
 assert.equal((await send('/api/codex/login',{},'POST','')).status,401);
 assert.equal((await send('/api/codex/login',{method:'device'})).status,400);
 assert.equal((await send('/api/codex/accounts/'+b,{enabled:'yes'},'PATCH')).status,400);
 assert.equal((await send('/api/codex/accounts/'+b,{enabled:false},'PATCH')).status,200);
 assert.equal((await send('/api/codex/status')).data.accounts.find(row=>row.uid===b).enabled,false);
 assert.equal((await send('/codex/v1/chat/completions',{...body,model:'Klee/gpt-test'})).status,200);
 assert.equal((await send('/api/gateway/usage')).data.records[0].account,'a@example.com');
 assert.equal((await send('/api/codex/logout',{})).status,400);
 assert.equal((await send('/api/codex/login',{uid:'../escape'})).status,404);
 await send('/api/codex/accounts/'+b,{enabled:true},'PATCH');f.profiles.get(b).data.mode='quota';
 assert.equal((await send('/v1/chat/completions',{...body,model:'Klee/gpt-test'})).status,429);
 const records=(await send('/api/gateway/usage')).data.records;assert.ok(records.some(row=>row.account==='b@example.com'&&row.errorCode==='codex_quota_exhausted'));
 assert.equal((await send('/api/codex/logout',{uid:b})).status,200);assert.equal((await send('/api/codex/status')).data.accounts.length,1);
});
test('each model selects an eligible supporting account and quota read failures remain isolated',async t=>{
 const f=await setup(t);f.profiles.get(a).data.models=['gpt-other'];await f.pool.status();let selected;
 await f.pool.chat({body,onAccount:row=>selected=row.uid});assert.equal(selected,b);
 const original=f.profiles.get(a).runtime.request;f.profiles.get(a).runtime.request=(method,...args)=>method==='account/rateLimits/read'?Promise.reject(Error('private token')):original(method,...args);
 const state=await f.pool.status();assert.ok(state.accounts.find(row=>row.uid===a).quotaError);assert.equal(state.accounts.find(row=>row.uid===b).quotaWindows.fiveHour.remainingPercent,30);
 await f.pool.chat({body,onAccount:row=>selected=row.uid});assert.equal(selected,b);assert.ok(!JSON.stringify(state).includes('private token'));
});

test('stale quota reads cannot repopulate cache after a request completes',async t=>{
 const f=await setup(t),profile=f.profiles.get(a);let finishChat,finishRead,startedChat,startedRead,reads=0;
 const chatStarted=new Promise(resolve=>{startedChat=resolve}),readStarted=new Promise(resolve=>{startedRead=resolve});
 const chatGate=new Promise(resolve=>{finishChat=resolve}),readGate=new Promise(resolve=>{finishRead=resolve});
 const originalChat=profile.provider.chat,originalStatus=profile.provider.status;
 profile.provider.chat=async options=>{startedChat();await chatGate;profile.data.used=100;return originalChat(options)};
 const running=f.pool.chat({body});await chatStarted;
 const oldState=await originalStatus();profile.provider.status=async()=>{if(++reads===1){startedRead();await readGate;return oldState;}return originalStatus();};
 const refresh=f.pool.status();await readStarted;finishChat();await running;finishRead();assert.equal((await refresh).accounts.find(row=>row.uid===a).quotaWindows.fiveHour.remainingPercent,0);
 let selected;await f.pool.chat({body,onAccount:row=>selected=row.uid});assert.equal(selected,b,'Fresh exhausted quota must exclude account A');assert.ok(reads>=2);
});
test('removed accounts cannot be recreated by a status batch already in progress',async t=>{
 const ids=[a,b,'33333333-3333-4333-8333-333333333333','44444444-4444-4444-8444-444444444444'];
 const f=await setup(t,{entries:ids.map(uid=>({uid,enabled:true}))});let finish,entered=0;
 const gate=new Promise(resolve=>{finish=resolve});for(const uid of ids.slice(0,3)){const profile=f.profiles.get(uid),original=profile.provider.status;profile.provider.status=async()=>{entered++;await gate;return original()};}
 const pending=f.pool.status();const deadline=Date.now()+500;while(entered<3){if(Date.now()>deadline)throw Error('Status did not start');await new Promise(resolve=>setTimeout(resolve,5));}
 await f.pool.logout(ids[3]);finish();await pending;
 assert.equal(f.homes.filter(home=>home.endsWith(ids[3])).length,1,'Old batch must not create another runtime for a removed account');
});

test('dispatch revalidates earlier quota reads after waiting for another status batch',async t=>{
 const ids=[a,b,'33333333-3333-4333-8333-333333333333','44444444-4444-4444-8444-444444444444'];let now=Date.now();
 const f=await setup(t,{entries:ids.map((uid,index)=>({uid,enabled:index===0})),clock:()=>now});
 let finishChat,finishStatus,enteredChat,enteredStatus,calls=0;
 const chatStarted=new Promise(resolve=>{enteredChat=resolve}),statusStarted=new Promise(resolve=>{enteredStatus=resolve});
 const chatGate=new Promise(resolve=>{finishChat=resolve}),statusGate=new Promise(resolve=>{finishStatus=resolve});
 const first=f.profiles.get(a),originalChat=first.provider.chat;first.provider.chat=async options=>{calls++;enteredChat();await chatGate;first.data.used=100;return originalChat(options)};
 const running=f.pool.chat({body});await chatStarted;now+=5001;
 const fourth=f.profiles.get(ids[3]),originalStatus=fourth.provider.status;fourth.provider.status=async()=>{enteredStatus();await statusGate;return originalStatus()};
 const next=f.pool.chat({body});next.catch(()=>{});await statusStarted;finishChat();await running;finishStatus();
 await assert.rejects(next,error=>error.code==='codex_no_available_account');assert.equal(calls,1);
});

test('closed Codex pool terminates metadata collection without recreating providers',async t=>{
 const f=await setup(t),count=f.homes.length;await f.pool.close();
 assert.deepEqual((await f.pool.status()).accounts,[]);assert.deepEqual((await f.pool.snapshot()).accounts,[]);assert.equal(f.homes.length,count);
});

test('different signed-in users are not merged solely by a shared account context',async t=>{
 const f=await setup(t);for(const profile of f.profiles.values())profile.provider.identity=()=> 'same-context';
 assert.equal((await f.pool.snapshot()).models.find(model=>model.id==='codex/gpt-test').availableAccounts,2);
 f.profiles.get(b).data.email='A@example.com';await f.pool.status();assert.equal((await f.pool.snapshot()).models.find(model=>model.id==='codex/gpt-test').availableAccounts,1);
});
