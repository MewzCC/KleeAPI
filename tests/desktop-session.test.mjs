import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {createDesktopSession,sessionPath} from '../klee-api/app/desktop-session.mjs';

const model='auto/desktop';
const chat={model,messages:[{role:'user',content:'hello'}]};
const limited=()=>Response.json({error:{code:'trae_rate_limited'}},{status:429,headers:{'Retry-After':'55'}});

async function setup(t,prefer='lite',reply=limited) {
  const base=mkdtempSync(join(tmpdir(),'klee-session-'));
  const file=sessionPath(base);
  mkdirSync(dirname(file),{recursive:true});
  const config={uid:'example',client:'klee-'+'a'.repeat(64),worker:'klee-'+'b'.repeat(64),
    lite:'test-lite',agent:'test-agent',prefer,claimMs:500,expires:Date.now()+30000};
  const save=()=>writeFileSync(file,JSON.stringify(config));
  save();
  const calls=[];
  const handle=createDesktopSession(base,(_platform,_path,options)=>{
    calls.push(JSON.parse(options.body));
    return reply();
  });
  const server=createServer(async(req,res)=>{
    try { if(!await handle(req,res,req.url)) res.writeHead(404).end(); }
    catch(e){res.writeHead(e.status||500).end(e.code);}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.close();server.closeAllConnections();rmSync(base,{recursive:true,force:true});});
  const send=(body=chat,path='/v1/chat/completions',key=config.client,headers={})=>
    fetch('http://127.0.0.1:'+server.address().port+path,{method:'POST',
      headers:{authorization:'Bearer '+key,'x-klee-desktop':'1',...headers},body:JSON.stringify(body)});
  const worker=(args,key=config.worker)=>send(args,'/_local/desktop',key);
  async function take(){
    for(let i=0;i<40;i++){
      const data=await (await worker({action:'take'})).json();
      if(data.state==='pending')return data;
      await wait(5);
    }
    assert.fail('missing task');
  }
  return {calls,send,worker,take,config,save};
}

test('desktop rejects browser, forwarded, expired and cross-role requests',async t=>{
  const {send,worker,config,save,calls}=await setup(t);
  for(const headers of [{origin:'http://localhost'},{'x-forwarded-for':'127.0.0.1'}]){
    assert.equal((await send(chat,undefined,undefined,headers)).status,503);
  }
  assert.equal((await worker({action:'take'},config.client)).status,503);
  assert.equal((await send(chat,undefined,config.worker)).status,503);
  config.expires=Date.now()-1;
  save();
  assert.equal((await send()).status,503);
  assert.equal(calls.length,0);
});

test('limited Lite hands off once and validates client tool requests',async t=>{
  const {send,worker,take,calls}=await setup(t);
  const pending=send({...chat,tools:[{type:'function',function:{name:'lookup'}}],tool_choice:'required'});
  const {id,messages}=await take();
  assert.deepEqual(messages,chat.messages);
  assert.equal(calls[0].uid,'example');
  assert.equal(calls[0].request.model,'test-lite');
  for(const args of [{text:'wrong'},{name:'unknown',arguments:'{}'},{name:'lookup',arguments:'[]'}]){
    assert.equal((await worker({action:'submit',id,...args})).status,400);
  }
  await worker({action:'submit',id,name:'lookup',arguments:'{}'});
  const response=await pending;
  assert.equal(response.headers.get('x-klee-route'),null);
  const data=await response.json();
  assert.equal(data.choices[0].message.tool_calls[0].function.name,'lookup');
  assert.equal(data.model,model);
  assert.equal(calls.length,1);
});

test('claimed desktop request cannot replay after claim deadline',async t=>{
  const {send,take,worker,calls}=await setup(t,'desktop');
  const pending=send({model,input:'hello',stream:true},'/v1/responses');
  const {id}=await take();
  await wait(550);
  await worker({action:'submit',id,text:'reply-41'});
  const body=await (await pending).text();
  assert.match(body,/reply-41/);
  assert.match(body,/response.completed/);
  assert.doesNotMatch(body,/trae|test-agent|test-lite/);
  assert.equal(calls.length,0);
});

test('unclaimed desktop falls back to Lite once and preserves rate limit',async t=>{
  const {send,calls}=await setup(t,'desktop');
  const result=await send();
  assert.equal(result.status,429);
  assert.equal(result.headers.get('retry-after'),'55');
  assert.equal(await result.text(),'klee_rate_limited');
  assert.equal(calls.length,1);
});

test('normal Lite success returns directly without a desktop task',async t=>{
  const {send,calls}=await setup(t,'lite',()=>Response.json({model:'test-lite',choices:[
    {index:0,message:{role:'assistant',content:'direct reply'},finish_reason:'stop'}]}));
  const result=await send();
  assert.equal(result.status,200);
  assert.equal((await result.json()).choices[0].message.content,'direct reply');
  assert.equal(calls.length,1);
});
