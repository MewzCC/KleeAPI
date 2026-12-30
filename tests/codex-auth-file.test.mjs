import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {request} from 'node:http';
import {createGateway} from '../klee-api/app/gateway.mjs';
import {setAdminPassword} from '../klee-api/app/admin-auth.mjs';
import {createCodexPool} from '../klee-api/Klee-codex-web/accounts.mjs';
import {createCodexProvider} from '../klee-api/Klee-codex-web/provider.mjs';
import {codexAuthFile} from '../klee-api/Klee-codex-web/auth-file.mjs';
import {fakeRuntime} from './fixtures/codex-provider.mjs';

const minute=60000;
function fixture(expires,id='fixture-account'){
  const token=kind=>'fixture.'+Buffer.from(JSON.stringify({
    kind,exp:Math.floor(expires/1000),'https://api.openai.com/auth':{chatgpt_account_id:id},
  })).toString('base64url')+'.example';
  return {auth_mode:'chatgpt',OPENAI_API_KEY:null,tokens:{
    id_token:token('id'),access_token:token('access'),refresh_token:'fake-refresh-value',account_id:id,
  },last_refresh:new Date().toISOString()};
}

async function setup(t){
  const base=await mkdtemp(join(tmpdir(),'klee-auth-file-'));
  const f={base,time:Date.now(),renewals:0};
  f.home=join(base,'Gateway-Chat/data/Gateway/codex');
  const providerFactory=options=>{
    const runtime=fakeRuntime(options.home);
    const original=runtime.request.bind(runtime);
    runtime.request=async(method,params,...rest)=>{
      const file=join(options.home,'auth.json');
      if(method==='getAuthStatus'){
        const auth=JSON.parse(await readFile(file,'utf8'));
        return {authMethod:f.reject?'apiKey':'chatgpt',authToken:auth.tokens.access_token};
      }
      if(method==='account/read'&&params.refreshToken){
        f.renewals++;
        if(f.revoked)return {account:null};
        if(f.failure)throw Error('private error');
        if(f.wait)await f.wait;
        const next=fixture(f.time+120*minute);
        next.tokens.refresh_token='rotated-fixture';
        await writeFile(file,JSON.stringify(next));
      }
      return original(method,params,...rest);
    };
    return createCodexProvider({...options,runtime,textTransport:'app-server'});
  };
  f.create=()=>createCodexPool({base,clock:()=>f.time,providerFactory});
  f.pool=f.create();
  t.after(async()=>{await f.pool.close();await rm(base,{recursive:true,force:true});});
  return f;
}

test('official JSON import persists across restarts, schedules chat and only exports allowed fields',async t=>{
  const f=await setup(t),auth=fixture(f.time+60*minute);
  const {uid}=await f.pool.importAuth({...auth,extra:'ignored',tokens:{...auth.tokens,other:'omitted'}});
  assert.deepEqual(f.pool.exportAuth(uid,false),auth);
  await assert.rejects(f.pool.importAuth(auth),{code:'codex_duplicate_account'});
  assert.throws(()=>f.pool.exportAuth('../other',false),{code:'codex_account_not_found'});
  const index=await readFile(join(f.home,'accounts.json'),'utf8');
  assert.doesNotMatch(index,/fake-refresh|access_token|fixture-account/);
  await f.pool.close();
  f.pool=f.create();
  const status=await f.pool.status();
  assert.equal(status.models[0].availableAccounts,1);
  assert.doesNotMatch(JSON.stringify(status),/fake-refresh|access_token/);
  let selected;
  const result=await f.pool.chat({body:{model:'codex/gpt-test',messages:[{role:'user',content:'hello'}]},onAccount:r=>{selected=r.uid;}});
  assert.equal(result.text,'Hello');
  assert.equal(selected,uid);
  assert.equal(f.renewals,0);
});

test('rejects API keys, malformed files, mismatched identities and runtime rejection without leaving a profile',async t=>{
  const f=await setup(t),auth=fixture(f.time+60*minute);
  for(const bad of [{},null,{...auth,OPENAI_API_KEY:'other'},{...auth,last_refresh:'invalid'},
    {...auth,tokens:{...auth.tokens,refresh_token:''}},{...auth,tokens:{...auth.tokens,id_token:'bad'}}])
    assert.throws(()=>codexAuthFile(bad),{code:'codex_invalid_auth_file'});
  assert.throws(()=>codexAuthFile({...auth,tokens:{...auth.tokens,account_id:'different'}}),{code:'codex_account_mismatch'});
  f.reject=true;
  await assert.rejects(f.pool.importAuth(auth),{code:'codex_invalid_auth_file'});
  assert.deepEqual(await readdir(join(f.home,'accounts')),[]);
  assert.equal((await f.pool.status()).accounts.length,0);
});

test('only active accounts nearing expiry renew, once, with the new file used for future exports',async t=>{
  const f=await setup(t);
  const {uid}=await f.pool.importAuth(fixture(f.time+60*minute));
  await f.pool.setEnabled(uid,false);
  f.time+=46*minute;
  await f.pool.renewDue();
  assert.equal(f.renewals,0);
  await f.pool.setEnabled(uid,true);
  let release;
  f.wait=new Promise(resolve=>{release=resolve;});
  const first=f.pool.renewDue();
  assert.equal(f.pool.renewDue(),first);
  assert.throws(()=>f.pool.exportAuth(uid,false),{code:'codex_busy'});
  release();
  await first;
  await f.pool.renewDue();
  assert.equal(f.renewals,1);
  assert.equal(f.pool.exportAuth(uid,false).tokens.refresh_token,'rotated-fixture');
});

test('expired import tries renewal immediately and retries safely after a transient error',async t=>{
  const f=await setup(t);
  f.failure=true;
  await f.pool.importAuth(fixture(f.time-minute));
  await f.pool.renewDue();
  assert.equal(f.renewals,1);
  const state=await f.pool.status();
  assert.match(state.accounts[0].renewalError,/过期/);
  assert.doesNotMatch(JSON.stringify(state),/private error/);
  assert.equal(state.models[0].availableAccounts,0);
  f.time+=6*minute;
  f.failure=false;
  await f.pool.renewDue();
  assert.equal(f.renewals,2);
  assert.equal((await f.pool.status()).models[0].availableAccounts,1);
});

test('confirmed revocation stops dispatch and repeated refresh attempts',async t=>{
  const f=await setup(t);
  f.revoked=true;
  await f.pool.importAuth(fixture(f.time+10*minute));
  const status=await f.pool.status();
  assert.match(status.accounts[0].renewalError,/重新登录/);
  assert.equal(status.models[0].availableAccounts,0);
  f.time+=24*60*minute;
  await f.pool.renewDue();
  assert.equal(f.renewals,1);
});

test('imported profile serves both gateway and dedicated ChatGPT requests, API key alone cannot export',async t=>{
  const f=await setup(t);
  const {uid}=await f.pool.importAuth(fixture(f.time+60*minute));
  const apiKey='klee-offline-fixture';
  const gateway=await createGateway({base:f.base,apiKey,codexProvider:f.pool,bridge:async()=>Response.json({accounts:[]})});
  await new Promise(resolve=>gateway.server.listen(0,'127.0.0.1',resolve));
  t.after(()=>gateway.close());
  const send=(path,body)=>new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port:gateway.server.address().port,path,method:'POST',
      headers:{host:'127.0.0.1:18887',authorization:'Bearer '+apiKey,'content-type':'application/json'}},res=>{
      let data='';
      res.on('data',chunk=>data+=chunk);
      res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(data)}));
    });
    req.on('error',reject);
    req.end(JSON.stringify(body));
  });
  assert.equal((await send('/api/codex/accounts/'+uid+'/export',{reveal:true})).status,403);
  for(const path of ['/v1/chat/completions','/codex/v1/chat/completions']){
    const result=await send(path,{model:'Klee/gpt-test',messages:[{role:'user',content:'hello'}]});
    assert.equal(result.status,200);
    assert.equal(result.data.choices[0].message.content,'Hello');
    assert.doesNotMatch(JSON.stringify(result.data),/fixture-account|fake-refresh-value|access_token/);
  }
});

test('remote admin must reauthenticate to export the selected account, without invalidating the session',async t=>{
  const f=await setup(t),password='offline-example-password';
  await setAdminPassword(f.base,password);
  const gateway=await createGateway({base:f.base,codexProvider:f.pool,bridge:async()=>Response.json({accounts:[]})});
  await new Promise(resolve=>gateway.server.listen(0,'127.0.0.1',resolve));
  t.after(()=>gateway.close());
  let cookie='';
  const send=(path,body,origin='http://127.0.0.1:18887')=>new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port:gateway.server.address().port,path,method:'POST',
      headers:{host:'127.0.0.1:18887',origin,cookie,'content-type':'application/json'}},res=>{
      let data='';
      res.on('data',chunk=>data+=chunk);
      res.on('end',()=>{
        if(res.headers['set-cookie'])cookie=res.headers['set-cookie'][0].split(';')[0];
        resolve({status:res.statusCode,cache:res.headers['cache-control'],data:JSON.parse(data)});
      });
    });
    req.on('error',reject);
    req.end(JSON.stringify(body));
  });
  const auth=fixture(f.time+60*minute),path='/api/codex/accounts/';
  assert.equal((await send(path+'import',auth)).status,401);
  assert.equal((await send('/api/admin/login',{username:'admin',password})).status,200);
  const imported=await send(path+'import',auth);
  assert.equal(imported.status,200);
  assert.deepEqual(Object.keys(imported.data),['uid']);
  const endpoint=path+imported.data.uid+'/export';
  assert.equal((await send(endpoint,{reveal:true,password},'https://wrong.invalid')).status,403);
  const preview=await send(endpoint,{});
  assert.equal(preview.status,200);
  assert.doesNotMatch(JSON.stringify(preview.data),/fake-refresh-value|fixture-account/);
  assert.equal((await send(endpoint,{reveal:true,password:'no'})).status,401);
  const exported=await send(endpoint,{reveal:true,password});
  assert.equal(exported.cache,'no-store');
  assert.deepEqual(exported.data,auth);
  await send('/api/admin/logout',{});
  assert.equal((await send(endpoint,{reveal:true,password})).status,401);
});
