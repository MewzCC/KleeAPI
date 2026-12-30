import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,readFile,mkdir,readdir} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {createCodexProvider} from '../klee-api/Klee-codex-web/provider.mjs';
import {fakeRuntime,png} from './fixtures/codex-provider.mjs';
async function setup(t,options={}){const base=await mkdtemp(join(tmpdir(),'klee-codex-provider-'));const runtime=fakeRuntime(base,options);const provider=createCodexProvider({textTransport:'app-server',base,runtime,timeoutMs:1000});t.after(async()=>{await provider.close();await rm(base,{recursive:true,force:true});});return {base,runtime,provider};}
const chat={model:'codex/gpt-test',messages:[{role:'system',content:'Be brief'},{role:'user',content:'Hi'},{role:'assistant',content:'Hello'},{role:'user',content:'Again'}]};
test('Codex device authorization finishes without a browser callback and clears the displayed code',async t=>{
 const {provider,runtime}=await setup(t);
 const original=runtime.request.bind(runtime);
 runtime.request=async(method,params,...rest)=>{
   if(method!=='account/login/start')return original(method,params,...rest);
   assert.deepEqual(params,{type:'chatgptDeviceCode'});
   return {type:'chatgptDeviceCode',loginId:'device-1',verificationUrl:'https://auth.openai.com/codex/device',userCode:'TEST-1234'};
 };
 const login=await provider.login('device');
 assert.equal(login.userCode,'TEST-1234');
 assert.equal(login.url,'https://auth.openai.com/codex/device');
 runtime.emit('account/login/completed',{loginId:login.id,success:true});
 assert.equal(provider.currentLogin().status,'completed');
 assert.equal(provider.currentLogin().userCode,undefined);
 await provider.login('device');
 await provider.cancelLogin();
 assert.equal(provider.currentLogin().userCode,undefined);
});
test('Codex status shows account, limits and real model IDs without credentials',async t=>{
 const {provider}=await setup(t);const status=await provider.status();assert.equal(status.connected,true);assert.deepEqual(status.account,{email:'test@example.com',plan:'plus'});assert.equal(status.rateLimits.primary.usedPercent,25);assert.equal(JSON.stringify(status).includes('do-not-display'),false);assert.ok(status.models.some(m=>m.id==='codex/image-generation'));assert.ok(status.models.some(m=>m.id==='codex/gpt-test'));
});
test('Codex accepts ChatGPT authentication only',async t=>{const {provider}=await setup(t,{accountType:'apiKey'});assert.equal((await provider.status()).connected,false);await assert.rejects(provider.chat({body:chat}),e=>e.code==='codex_login_required');});
test('Codex login completion and cancellation use their own attempt ID',async t=>{const {provider,runtime}=await setup(t);await provider.login();runtime.emit('account/login/completed',{loginId:'different',success:true});assert.equal((await provider.status()).login.status,'pending');runtime.emit('account/login/completed',{loginId:'login-1',success:true});assert.equal((await provider.status()).login.status,'completed');await provider.login();await provider.cancelLogin();assert.equal((await provider.status()).login.status,'canceled');assert.equal(runtime.calls.find(c=>c.method==='account/login/cancel').params.loginId,'login-1');});
test('Codex preserves message roles and handles notifications before turn/start returns',async t=>{const {provider,runtime}=await setup(t);const deltas=[];const result=await provider.chat({body:chat,onDelta:text=>deltas.push(text)});assert.equal(result.text,'Hello');assert.deepEqual(deltas,['Hello']);assert.equal(result.usage.total_tokens,9);assert.deepEqual(runtime.calls.find(c=>c.method==='thread/inject_items').params.items.map(m=>m.role),['developer','user','assistant']);await provider.chat({body:chat});assert.equal(runtime.calls.filter(c=>c.method==='thread/start').length,2);});
test('Codex rejects unsupported chat and image parameters before starting a model turn',async t=>{const {provider,runtime}=await setup(t);for(const body of [{...chat,temperature:1},{...chat,messages:[{role:'user',content:[{type:'image_url',image_url:{url:'https://example.com'}}]}]}])await assert.rejects(provider.chat({body}),e=>e.status===400);for(const body of [{model:'codex/image-generation',prompt:'x',n:2},{model:'codex/image-generation',prompt:'x',size:'1024x1024'},{model:'other',prompt:'x'}])await assert.rejects(provider.image({body}),e=>e.status===400);assert.equal(runtime.calls.some(c=>c.method==='turn/start'),false);});
test('Codex returns and retains actual inline image bytes',async t=>{const {provider,base}=await setup(t,{mode:'image'});const result=await provider.image({body:{model:'codex/image-generation',prompt:'A dot'}});assert.equal(result.data[0].b64_json,png);const root=join(base,'Gateway-Chat/data/Gateway/codex/output');const [task]=await readdir(root);assert.deepEqual(await readFile(join(root,task,'image.png')),Buffer.from(png,'base64'));});
for(const mode of ['fake-image','failed-image'])test(`Codex refuses ${mode} as image success`,async t=>{const {provider}=await setup(t,{mode});await assert.rejects(provider.image({body:{model:'codex/image-generation',prompt:'A dot'}}),e=>e.code==='codex_image_missing'||e.code==='codex_image_failed');});
test('Codex attachment lookup is scoped to current thread and validates its local storage path',async t=>{const {provider,runtime,base}=await setup(t,{mode:'attachment'});await mkdir(join(base,'generated_images'));runtime.imagePath=join(base,'generated_images','test.png');await writeFile(runtime.imagePath,Buffer.from(png,'base64'));assert.equal((await provider.image({body:{model:'codex/image-generation',prompt:'A dot'}})).data[0].b64_json,png);assert.equal(runtime.calls.find(c=>c.method==='thread/attachment/list').params.threadId,'thread-1');});
test('Codex rejects an image saved outside the task directory',async t=>{const {provider,runtime,base}=await setup(t,{mode:'outside'});runtime.imagePath=join(base,'private.png');await writeFile(runtime.imagePath,Buffer.from(png,'base64'));await assert.rejects(provider.image({body:{model:'codex/image-generation',prompt:'A dot'}}),e=>e.code==='codex_image_path');});
test('Codex quota errors are mapped without returning upstream secrets',async t=>{const {provider}=await setup(t,{mode:'quota'});await assert.rejects(provider.chat({body:chat}),e=>e.status===429&&e.code==='codex_quota_exhausted'&&!e.message.includes('secret'));});
test('Codex retains login completion delivered before the login RPC returns',async t=>{
 const {provider,runtime}=await setup(t);const original=runtime.request.bind(runtime);
 runtime.request=async(method,params)=>{const value=await original(method,params);if(method==='account/login/start')runtime.emit('account/login/completed',{loginId:'login-1',success:true});return value;};
 await provider.login();assert.equal((await provider.status()).login.status,'completed');assert.equal((await provider.chat({body:chat})).text,'Hello');
});
test('Codex timeout cancels a stalled preflight and releases the slot',async t=>{
 const {base,runtime}=await setup(t);const original=runtime.request.bind(runtime);let stalled=true;
 runtime.request=(method,...args)=>method==='account/read'&&stalled?new Promise(()=>{}):original(method,...args);
 const provider=createCodexProvider({textTransport:'app-server',base,runtime,timeoutMs:20});t.after(()=>provider.close());
 const result=provider.chat({body:chat});
 await assert.rejects(Promise.race([result,new Promise((_,reject)=>setTimeout(()=>reject(Error('slot stuck')),150))]),e=>e.code==='codex_timeout');
 stalled=false;assert.equal((await provider.chat({body:chat})).text,'Hello');
});
const lookup={type:'function',function:{name:'lookup',description:'Lookup',parameters:{type:'object',properties:{key:{type:'string'}},required:['key'],additionalProperties:false}}};
test('Codex delegates caller tools with real IDs and replays results in the next isolated turn',async t=>{
 const {provider,runtime}=await setup(t,{mode:'silent'}),original=runtime.request.bind(runtime),events=[];
 runtime.request=async(method,params)=>{
   const result=await original(method,params);
   if(method==='turn/interrupt'){
     const late=await runtime.callTool({threadId:params.threadId,turnId:params.turnId,callId:'next-batch',tool:'lookup',arguments:{key:'must not execute twice'}});assert.equal(late.success,false);
     runtime.emit('thread/tokenUsage/updated',{threadId:params.threadId,tokenUsage:{last:{inputTokens:7,outputTokens:3,totalTokens:10}}});
   }
   if(method==='turn/start'){
     assert.equal(await runtime.callTool({threadId:'another-thread',turnId:'turn-other',callId:'other',tool:'lookup',arguments:{key:'bad'}}),null);
     const rejected=await runtime.callTool({threadId:params.threadId,turnId:result.turn.id,callId:'unknown',tool:'shell',arguments:{}});assert.equal(rejected.success,false);
     runtime.toolReply=await runtime.callTool({threadId:params.threadId,turnId:result.turn.id,callId:'call-real',tool:'lookup',arguments:{key:'demo'}});
     runtime.emit('item/agentMessage/delta',{threadId:params.threadId,delta:'must not leak after handoff'});
     runtime.emit('thread/tokenUsage/updated',{threadId:params.threadId,tokenUsage:{last:{inputTokens:7,outputTokens:2,totalTokens:9}}});
   }
   return result;
 };
 const result=await provider.chat({body:{...chat,tools:[lookup]},onToolCall:call=>events.push(call)});
 assert.equal(result.finishReason,'tool_calls');assert.equal(result.text,'');assert.deepEqual(result.toolCalls,events);assert.equal(events[0].id,'call-real');assert.equal(events[0].function.arguments,'{"key":"demo"}');assert.equal(result.usage.total_tokens,10,'usage arriving during handoff interrupt remains billable');
 assert.equal(runtime.toolReply.success,false,'the bridge never pretends it executed the caller tool');
 assert.equal(runtime.calls.some(call=>call.method==='turn/interrupt'),true);
 const started=runtime.calls.find(call=>call.method==='thread/start');assert.equal(started.params.dynamicTools[0].name,'lookup');assert.equal(started.params.sandbox,'read-only');assert.equal(started.params.approvalPolicy,'never');
 runtime.request=original;runtime.mode='text';
 const resumed=await provider.chat({body:{model:chat.model,tools:[lookup],messages:[{role:'user',content:'Lookup demo'},{role:'assistant',content:null,tool_calls:result.toolCalls},{role:'tool',tool_call_id:'call-real',content:'{"value":42}'}]}});
 assert.equal(resumed.text,'Hello');const injected=runtime.calls.filter(call=>call.method==='thread/inject_items').at(-1).params.items;
 assert.deepEqual(injected.slice(-2),[{type:'function_call',call_id:'call-real',name:'lookup',arguments:'{"key":"demo"}'},{type:'function_call_output',call_id:'call-real',output:'{"value":42}'}]);
});
test('Codex sends images, reasoning options and structured output through the native protocol',async t=>{
 const {provider,runtime}=await setup(t),schema={type:'object',properties:{answer:{type:'string'}},required:['answer'],additionalProperties:false};
 await provider.chat({body:{model:chat.model,messages:[{role:'user',content:[{type:'text',text:'Describe'},{type:'image_url',image_url:{url:'data:image/png;base64,'+png,detail:'high'}}]}],reasoning:{effort:'high',summary:'auto'},response_format:{type:'json_schema',json_schema:{name:'reply',schema,strict:true}}}});
 const turn=runtime.calls.find(call=>call.method==='turn/start').params;assert.equal(turn.input[1].type,'image');assert.equal(turn.input[1].url,'data:image/png;base64,'+png);assert.equal(turn.effort,'high');assert.equal(turn.summary,'auto');assert.deepEqual(turn.outputSchema,schema);
});
test('Codex collects parallel tool calls across events until the model usage batch boundary',async t=>{
 const {provider,runtime}=await setup(t,{mode:'silent'}),original=runtime.request.bind(runtime);
 runtime.request=async(method,params)=>{const result=await original(method,params);if(method==='turn/start'){
   await runtime.callTool({threadId:params.threadId,turnId:result.turn.id,callId:'first',tool:'lookup',arguments:{key:'one'}});
   setTimeout(async()=>{
     await runtime.callTool({threadId:params.threadId,turnId:result.turn.id,callId:'second',tool:'lookup',arguments:{key:'two'}});
     runtime.emit('thread/tokenUsage/updated',{threadId:params.threadId,tokenUsage:{last:{inputTokens:7,outputTokens:4,totalTokens:11}}});
   },30);
 }return result;};
 const result=await provider.chat({body:{...chat,tools:[lookup]}});assert.deepEqual(result.toolCalls.map(call=>call.id),['first','second']);assert.equal(result.usage.total_tokens,11);
});
for(const outcome of ['error','retryable-error','completed'])test(`Codex tool handoff settles on terminal ${outcome} without usage`,{timeout:1000},async t=>{
 const {provider,runtime}=await setup(t,{mode:'silent'}),original=runtime.request.bind(runtime);
 runtime.request=async(method,params)=>{const result=await original(method,params);if(method==='turn/start'){
   await runtime.callTool({threadId:params.threadId,turnId:result.turn.id,callId:'terminal-call',tool:'lookup',arguments:{key:'one'}});
   if(outcome!=='completed')runtime.emit('error',{threadId:params.threadId,willRetry:outcome==='retryable-error',error:{message:'private upstream failure'}});
   else runtime.emit('turn/completed',{threadId:params.threadId,turn:{id:result.turn.id,status:'completed'}});
 }return result;};
 const request=provider.chat({body:{...chat,tools:[lookup]}});
 if(outcome!=='completed')await assert.rejects(request,error=>error.code==='codex_turn_failed'&&!error.message.includes('private'));
 else {const result=await request;assert.equal(result.toolCalls[0].id,'terminal-call');assert.equal(result.usage,undefined);}
});
test('Codex removes its first-output timeout after a valid reasoning summary and permits delayed completion',async t=>{
 const {base,runtime}=await setup(t,{mode:'silent'}),original=runtime.request.bind(runtime),summaries=[];
 const provider=createCodexProvider({textTransport:'app-server',base,runtime,timeoutMs:25});t.after(()=>provider.close());
 runtime.request=async(method,params)=>{const result=await original(method,params);if(method==='turn/start'){
   runtime.emit('item/reasoning/summaryTextDelta',{threadId:params.threadId,delta:'Thinking summary'});
   setTimeout(()=>{runtime.emit('item/agentMessage/delta',{threadId:params.threadId,delta:'Complete'});runtime.emit('turn/completed',{threadId:params.threadId,turn:{id:result.turn.id,status:'completed'}});},65);
 }return result;};
 const result=await provider.chat({body:chat,onReasoning:text=>summaries.push(text)});assert.equal(result.text,'Complete');assert.deepEqual(summaries,['Thinking summary']);assert.equal(result.reasoning,'Thinking summary');
});

test('Codex token compatibility does not truncate output or forward unsupported turn parameters',async t=>{
 const {provider,runtime}=await setup(t);
 const result=await provider.chat({body:{...chat,max_tokens:1,max_completion_tokens:1}});
 assert.equal(result.text,'Hello');
 const turn=runtime.calls.find(call=>call.method==='turn/start').params;
 assert.equal(turn.max_tokens,undefined);assert.equal(turn.max_completion_tokens,undefined);assert.equal(turn.max_output_tokens,undefined);
});
