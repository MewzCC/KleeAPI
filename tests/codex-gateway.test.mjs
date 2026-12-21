import {request as httpRequest} from 'node:http';
import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {createGateway} from '../klee-api/app/gateway.mjs';import {createCodexProvider} from '../klee-api/Klee-codex-web/provider.mjs';import {fakeRuntime,png} from './fixtures/codex-provider.mjs';
import {createService} from '../klee-api/app/server.mjs';
import {ApiError} from '../klee-api/app/http.mjs';
import {EventEmitter} from 'node:events';
import {createCodexRoutes} from '../klee-api/app/codex-routes.mjs';
async function setup(t){const base=await mkdtemp(join(tmpdir(),'klee-codex-gateway-'));const runtime=fakeRuntime(base),provider=createCodexProvider({textTransport:'app-server',base,runtime});let bridgeCalls=0;const gateway=await createGateway({base,apiKey:'klee-codex-test-key',codexProvider:provider,bridge:async()=>{bridgeCalls++;return new Response(JSON.stringify({accounts:[]}));}});await new Promise(r=>gateway.server.listen(0,'127.0.0.1',r));t.after(async()=>{await gateway.close();await rm(base,{recursive:true,force:true});});const send=(path,body,headers={})=>new Promise((resolve,reject)=>{
const req=httpRequest({host:'127.0.0.1',port:gateway.server.address().port,path,method:body===undefined?'GET':'POST',headers:{Host:'127.0.0.1:18887',Authorization:'Bearer klee-codex-test-key','Content-Type':'application/json',...headers}},response=>{
let text='';response.on('data',chunk=>text+=chunk);response.on('end',()=>{let data;try{data=JSON.parse(text);}catch{}resolve({status:response.statusCode,data,text,headers:response.headers});});
});req.on('error',reject);req.end(body===undefined?undefined:JSON.stringify(body));});return {runtime,gateway,send,base,otherPlatformReads:()=>bridgeCalls};}
const message={model:'Klee/gpt-test',messages:[{role:'user',content:'Hi'}]};

test('Codex token caps work through both API bases, JSON and SSE with explicit unsupported-limit headers',async t=>{
 const {send,runtime}=await setup(t);
 for(const prefix of ['/v1','/codex/v1'])for(const stream of [false,true]){
  const chat=await send(prefix+'/chat/completions',{...message,stream,max_tokens:1,max_completion_tokens:1});
  assert.equal(chat.status,200);assert.equal(chat.headers['x-klee-ignored-parameters'],'max_tokens, max_completion_tokens');
  assert.equal(chat.headers['x-klee-token-limit-supported'],'false');assert.match(chat.text,/Hello/);
  const response=await send(prefix+'/responses',{model:message.model,input:'Hi',stream,max_output_tokens:1});
  assert.equal(response.status,200);assert.equal(response.headers['x-klee-ignored-parameters'],'max_output_tokens');assert.match(response.text,/Hello/);
 }
 for(const call of runtime.calls.filter(call=>call.method==='turn/start')){
  assert.equal(call.params.max_tokens,undefined);assert.equal(call.params.max_completion_tokens,undefined);assert.equal(call.params.max_output_tokens,undefined);
 }
 const before=runtime.calls.filter(call=>call.method==='turn/start').length;
 assert.equal((await send('/v1/chat/completions',{...message,max_tokens:-1})).status,400);
 assert.equal((await send('/v1/responses',{model:message.model,input:'Hi',max_output_tokens:'1'})).status,400);
 assert.equal(runtime.calls.filter(call=>call.method==='turn/start').length,before);
});

function routeFixture(chat,timeoutMs=100){
 const req=new EventEmitter(),res=new EventEmitter(),records=[],controllers=new Set();
 res.text='';res.headersSent=false;res.writableEnded=false;
 res.writeHead=()=>{res.headersSent=true;};res.write=text=>{res.text+=text;};res.end=text=>{res.text+=text||'';res.writableEnded=true;};
 const routes=createCodexRoutes({provider:{chat},controllers,timeoutMs,usageLog:{recordVersion:()=>0,add:record=>records.push(record)}});
 return {req,res,routes,records,controllers};
}
test('Codex HTTP preserves tool calls and reasoning in JSON and SSE without duplicate output',async()=>{
 const tool={id:'call_demo',type:'function',function:{name:'lookup',arguments:'{"query":"fixture"}'}};
 for(const stream of [false,true])for(const callbacks of [false,true]){
  const {req,res,routes,records,controllers}=routeFixture(async options=>{
   if(callbacks){options.onReasoning('Consider');options.onDelta('Check');options.onToolCall(tool);}
   return {text:'Check',reasoning:'Consider',toolCalls:[tool],usage:{prompt_tokens:2,completion_tokens:3,total_tokens:5}};
  });
  await routes.completion(req,res,{...message,stream,stream_options:{include_usage:true}});
  if(stream){
   const frames=res.text.split('\n').filter(line=>line.startsWith('data: {')).map(line=>JSON.parse(line.slice(6)));
   assert.deepEqual(frames.flatMap(frame=>frame.choices).flatMap(choice=>choice.delta.tool_calls||[]),[{index:0,...tool}]);
   assert.equal(frames.flatMap(frame=>frame.choices).map(choice=>choice.delta.content||'').join(''),'Check');
   assert.equal(frames.flatMap(frame=>frame.choices).map(choice=>choice.delta.reasoning_content||'').join(''),'Consider');
   assert.ok(frames.some(frame=>frame.choices[0]?.finish_reason==='tool_calls'));
   assert.equal(frames.at(-1).usage.total_tokens,5);assert.match(res.text,/data: \[DONE\]/);
  }else{
   const result=JSON.parse(res.text);assert.deepEqual(result.choices[0].message.tool_calls,[tool]);
   assert.equal(result.choices[0].message.reasoning_content,'Consider');assert.equal(result.choices[0].finish_reason,'tool_calls');
  }
  assert.equal(records[0].status,'success');assert.equal(controllers.size,0);
 }
});
test('Codex HTTP first valid output releases timeout while cancellation still aborts long tasks',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 for(const firstOutput of ['onDelta','onReasoning','onToolCall']){
  let proceed;const gate=new Promise(resolve=>proceed=resolve);let signal;
  const {req,res,routes}=routeFixture(async options=>{
   signal=options.signal;options[firstOutput](firstOutput==='onToolCall'?{id:'call_x',type:'function',function:{name:'lookup',arguments:'{}'}}:'part');
   await gate;return {text:'part'};
  });
  const pending=routes.completion(req,res,message);t.mock.timers.tick(1000);
  assert.equal(signal.aborted,false);proceed();await pending;
 }
 let signal,proceed;const gate=new Promise(resolve=>proceed=resolve);
 const {req,res,routes}=routeFixture(async options=>{signal=options.signal;options.onDelta('part');await gate;return {text:'part'};});
 const pending=routes.completion(req,res,message);req.emit('aborted');assert.equal(signal.aborted,true);proceed();await assert.rejects(pending,{code:'request_canceled'});
});
test('Codex HTTP still aborts a request with no first output',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});let proceed,signal;const gate=new Promise(resolve=>proceed=resolve);
 const {req,res,routes}=routeFixture(async options=>{signal=options.signal;await gate;return {text:''};});
 const pending=routes.completion(req,res,message);t.mock.timers.tick(101);assert.equal(signal.aborted,true);proceed();await assert.rejects(pending,{code:'codex_timeout'});
});
test('Codex Responses HTTP returns compatible tool handoff in JSON and typed SSE events',async()=>{
 const tool={id:'call_response',type:'function',function:{name:'lookup',arguments:'{}'}};
 for(const stream of [false,true]){
  const {req,res,routes}=routeFixture(async options=>{
   assert.deepEqual(options.body.messages,[{role:'user',content:'Hi'}]);assert.equal(options.body.model,'codex/gpt-test');
   options.onReasoning('Consider');options.onToolCall(tool);return {text:'',reasoning:'Consider',toolCalls:[tool],usage:{prompt_tokens:2,completion_tokens:1,total_tokens:3}};
  });
  await routes.completion(req,res,{model:'Klee/gpt-test',input:'Hi',stream},false,true);
  const response=stream?res.text.split('\n').filter(line=>line.startsWith('data: {')).map(line=>JSON.parse(line.slice(6))).at(-1).response:JSON.parse(res.text);
  assert.equal(response.object,'response');assert.equal(response.status,'completed');assert.equal(response.output[1].call_id,tool.id);
  assert.equal(response.output[1].arguments,'{}');assert.equal(response.usage.total_tokens,3);
  if(stream){assert.match(res.text,/event: response.function_call_arguments.delta/);assert.match(res.text,/event: response.completed/);assert.equal(res.text.includes('[DONE]'),false);}
 }
});
test('Codex Responses supports authenticated discovery bases and rejects unsupported stateful options',async t=>{
 const {send}=await setup(t);
 for(const path of ['/v1/responses','/codex/v1/responses']){
  const body={model:'Klee/gpt-test',input:'Hi',store:false};
  const reply=await send(path,body);assert.equal(reply.status,200);assert.equal(reply.data.object,'response');assert.equal(reply.data.output[0].content[0].text,'Hello');
  const stream=await send(path,{...body,stream:true});assert.equal(stream.status,200);assert.match(stream.text,/event: response.completed/);
  assert.equal((await send(path,body,{Authorization:''})).status,401);
  assert.equal((await send(path,{...body,previous_response_id:'resp_old'})).data.error.code,'codex_invalid_request');
  assert.equal((await send(path,{...body,model:'Klee-T/cn/demo'})).status,path==='/codex/v1/responses'?400:404);
 }
});
test('Codex Responses streams a typed failure after partial output and records failure',async()=>{
 const {req,res,routes,records,controllers}=routeFixture(async options=>{options.onDelta('partial');throw new ApiError('额度不足',429,'codex_quota_exhausted');});
 await routes.completion(req,res,{model:'Klee/gpt-test',input:'Hi',stream:true},false,true);
 const events=res.text.split('\n').filter(line=>line.startsWith('data: {')).map(line=>JSON.parse(line.slice(6)));
 assert.equal(events.at(-1).type,'response.failed');assert.equal(events.at(-1).response.error.code,'codex_quota_exhausted');
 assert.equal(events.some(event=>event.type==='response.completed'),false);assert.equal(records[0].status,'failed');assert.equal(controllers.size,0);
});

test('all public Codex catalogs use Klee and new text/image IDs route to the original provider models',async t=>{
 const {runtime,send}=await setup(t);
 for(const path of ['/v1/models','/codex/v1/models']){
  const models=(await send(path)).data.data;
  assert.ok(models.some(model=>model.id==='Klee/gpt-test'));
  assert.ok(models.every(model=>!model.id.startsWith('codex/')));
 }
 assert.ok((await send('/api/codex/status')).data.models.some(model=>model.id==='Klee/gpt-test'));
 for(const path of ['/v1/chat/completions','/codex/v1/chat/completions']){
  const result=await send(path,{...message,model:'Klee/gpt-test'});
  assert.equal(result.status,200);assert.equal(result.data.model,'Klee/gpt-test');
  const streamed=await send(path,{...message,model:'Klee/gpt-test',stream:true});
  assert.equal(streamed.status,200);assert.match(streamed.text,/"model":"Klee\/gpt-test"/);
  assert.equal((await send(path,{...message,model:'codex/gpt-test'})).status,path.startsWith('/codex/')?400:404,'Legacy Codex requests are rejected');
 }
 runtime.mode='image';
 for(const path of ['/v1/images/generations','/codex/v1/images/generations'])assert.equal((await send(path,{model:'Klee/image-generation',prompt:'fixture'})).data.data[0].b64_json,png);
 const records=(await send('/api/gateway/usage')).data.records;
 assert.ok(records.some(row=>row.model==='Klee/gpt-test'&&row.upstreamModel==='gpt-test'));
});
test('Codex management requires gateway key and rejects foreign Host and Origin',async t=>{const {send}=await setup(t);assert.equal((await send('/api/codex/status',undefined,{Authorization:''})).status,401);assert.equal((await send('/api/codex/status',undefined,{Host:'evil.example'})).status,400);assert.equal((await send('/api/codex/status',undefined,{Origin:'https://evil.example'})).status,403);assert.equal((await send('/api/codex/status')).data.connected,true);});
test('Codex models and text calls share the existing gateway address',async t=>{const {send}=await setup(t);assert.ok((await send('/v1/models')).data.data.some(m=>m.id==='Klee/gpt-test'));const response=await send('/v1/chat/completions',message);assert.equal(response.status,200);assert.equal(response.data.choices[0].message.content,'Hello');assert.equal(response.data.model,'Klee/gpt-test');assert.equal(response.data.usage.total_tokens,9);const stream=await send('/v1/chat/completions',{...message,stream:true});assert.equal(stream.status,200);assert.match(stream.headers['content-type'],/event-stream/);assert.match(stream.text,/"content":"Hello"/);assert.match(stream.text,/data: \[DONE\]/);});
test('Codex image endpoint returns actual bytes and records metadata without image or prompt content',async t=>{const {runtime,send}=await setup(t);runtime.mode='image';const response=await send('/v1/images/generations',{model:'Klee/image-generation',prompt:'private image prompt'});assert.equal(response.status,200);assert.equal(response.data.data[0].b64_json,png);const usage=(await send('/api/gateway/usage')).data;assert.equal(usage.records[0].platform,'codex');assert.equal(usage.records[0].status,'success');assert.equal(JSON.stringify(usage).includes(png),false);assert.equal(JSON.stringify(usage).includes('private image prompt'),false);});
test('Codex errors retain useful codes and do not leak runtime data',async t=>{const {runtime,send}=await setup(t);runtime.mode='quota';const result=await send('/v1/chat/completions',message);assert.equal(result.status,429);assert.equal(result.data.error.code,'codex_quota_exhausted');assert.equal(result.text.includes('secret'),false);});

test('Codex has a dedicated API base for models, text, streaming and images',async t=>{
 const {runtime,send}=await setup(t);
 const models=await send('/codex/v1/models');assert.equal(models.status,200);assert.ok(models.data.data.length>0);assert.ok(models.data.data.every(model=>model.id.startsWith('Klee/')));
 const reply=await send('/codex/v1/chat/completions',message);assert.equal(reply.status,200);assert.equal(reply.data.choices[0].message.content,'Hello');
 const stream=await send('/codex/v1/chat/completions',{...message,stream:true});assert.equal(stream.status,200);assert.match(stream.text,/data: \[DONE\]/);
 runtime.mode='image';const image=await send('/codex/v1/images/generations',{model:'Klee/image-generation',prompt:'A red dot'});assert.equal(image.status,200);assert.equal(image.data.data[0].b64_json,png);
 assert.equal((await send('/codex/v1/models',undefined,{Authorization:''})).status,401);
 for(const body of [{}, {...message,model:'Klee-T/cn/demo'}]){
  const rejected=await send('/codex/v1/chat/completions',body);assert.equal(rejected.status,400);assert.equal(rejected.data.error.code,'codex_invalid_request');
 }
});

test('ChatGPT and aggregate API bases use the same rotated gateway key',async t=>{
 const {send}=await setup(t),next='klee-codex-rotated-key';
 const result=await send('/api/key/local',{apiKey:next},{Origin:'http://127.0.0.1:18887','Sec-Fetch-Site':'same-origin'});assert.equal(result.status,200);
 for(const path of ['/codex/v1/models','/v1/models']){
  assert.equal((await send(path)).status,401);
  assert.equal((await send(path,undefined,{Authorization:'Bearer '+next})).status,200);
 }
});

test('dedicated model discovery reports runtime, login and catalog errors instead of an empty success',async t=>{
 const {runtime,send}=await setup(t),start=runtime.start,request=runtime.request;
 runtime.start=async()=>{throw new ApiError('运行时文件不可用',503,'codex_runtime_unavailable');};
 const unavailable=await send('/codex/v1/models');assert.equal(unavailable.status,503);assert.equal(unavailable.data.error.code,'codex_runtime_unavailable');
 runtime.start=start;
 runtime.request=(method,...args)=>method==='account/read'?Promise.resolve({account:null}):request.call(runtime,method,...args);
 const login=await send('/codex/v1/models');assert.equal(login.status,401);assert.equal(login.data.error.code,'codex_login_required');
 runtime.request=(method,...args)=>method==='model/list'?Promise.reject(Error('private upstream error')):request.call(runtime,method,...args);
 const catalog=await send('/codex/v1/models');assert.equal(catalog.status,502);assert.equal(catalog.data.error.code,'codex_model_catalog_unavailable');assert.equal(catalog.text.includes('private upstream error'),false);
});

test('a platform port redirects ChatGPT workspaces without dropping the selected menu',async t=>{
 const base=await mkdtemp(join(tmpdir(),'klee-codex-redirect-'));
 const service=await createService({base,platform:'trae',protectKey:false,callback:false,adapter:{normalize:value=>value}});
 await new Promise(resolve=>service.server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{await service.close();await rm(base,{recursive:true,force:true});});
 const location=await new Promise((resolve,reject)=>{
  const req=httpRequest({host:'127.0.0.1',port:service.server.address().port,path:'/admin/codex?tab=image',headers:{Host:'127.0.0.1:17864'}},res=>{res.resume();res.on('end',()=>resolve(res.headers.location));});req.on('error',reject);req.end();
 });
 assert.equal(location,'http://127.0.0.1:18887/admin/codex?tab=image');
});
test('Codex executable configuration rejects relative paths',async t=>{const {base}=await setup(t);await writeFile(join(base,'klee-config.json'),JSON.stringify({codex:{executable:'relative.exe'}}));await assert.rejects(createGateway({base,apiKey:'klee-codex-config'}),/codex.executable/);});
test('Codex gateway pool includes plan and both official quota windows',async t=>{
 const {runtime,send}=await setup(t);const original=runtime.request.bind(runtime);
 runtime.request=(method,...args)=>method==='account/rateLimits/read'?Promise.resolve({rateLimits:{primary:{usedPercent:2,windowDurationMins:300,resetsAt:2000000000},secondary:{usedPercent:0,windowDurationMins:10080,resetsAt:2000100000}}}):original(method,...args);
 const result=await send('/api/gateway/status');const account=result.data.accounts.find(a=>a.platform==='codex');
 assert.ok(account);assert.equal(account.plan,'plus');assert.equal(account.quotaWindows.fiveHour.remainingPercent,98);assert.equal(account.quotaWindows.weekly.remainingPercent,100);
 assert.equal(account.quotaWindows.fiveHour.resetAt,2000000000000);assert.equal(account.remaining,null);assert.equal(result.text.includes('do-not-display'),false);
});
test('Codex pool uses the current Codex bucket plan and retains official included-usage denial',async t=>{
 const {runtime,send}=await setup(t);const original=runtime.request.bind(runtime);
 runtime.request=(method,...args)=>method==='account/rateLimits/read'?Promise.resolve({ordinaryUsageAllowed:false,rateLimits:{},rateLimitsByLimitId:{codex:{planType:'pro',primary:{usedPercent:2,windowDurationMins:300}}}}):original(method,...args);
 const snapshot=(await send('/api/gateway/status')).data,account=snapshot.accounts.find(a=>a.platform==='codex');
 assert.equal(account.plan,'pro');assert.equal(account.quotaWindows.fiveHour.remainingPercent,98);assert.equal(account.ordinaryUsageAllowed,false);assert.equal(account.status,'no_credits');assert.ok(account.quotaError);
 assert.ok(snapshot.models.filter(model=>model.id.startsWith('Klee/')).every(model=>model.availableAccounts===0));
});

test('a tool already written to the client blocks a later invalid-tool retry',async()=>{
 let attempts=0;
 const {req,res,routes,records}=routeFixture(async ({onToolCall})=>{
  attempts++;
  onToolCall({id:'call_once',type:'function',function:{name:'lookup',arguments:'{}'}});
  throw new ApiError('tool failed',502,'incomplete_tool_call');
 });
 await assert.rejects(routes.completion(req,res,{...message,stream:true}),{code:'incomplete_tool_call'});
 assert.equal(attempts,1);
 assert.equal(res.text.match(/call_once/g)?.length,1);
 assert.equal(records[0].stages[0].toolSent,true);
});
