import test from 'node:test';
import assert from 'node:assert/strict';
import workbuddy from '../klee-api/Klee-workbuddy-web/provider.mjs';

const ids=['X-Conversation-ID','X-Conversation-Request-ID','X-Conversation-Message-ID'];
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const account=region=>({uid:'fixture-user',region,accessToken:'fixture-token',domain:region==='global'?'www.workbuddy.ai':'www.codebuddy.cn'});
const stream=()=>new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});

for(const region of ['global','cn'])test(`WorkBuddy ${region} chat sends complete per-request conversation metadata`,async t=>{
  const sent=[],original=globalThis.fetch;
  globalThis.fetch=async(url,options)=>{
    const headers=new Headers(options.headers);sent.push({url,headers,body:JSON.parse(options.body)});
    if(ids.some(name=>!headers.get(name)))return Response.json({code:11128,msg:'conversation id missing'},{status:400});
    return stream();
  };
  t.after(()=>{globalThis.fetch=original;});
  const body={model:'auto',messages:[{role:'user',content:'Reply OK'}],stream:false},snapshot=structuredClone(body);
  for(let i=0;i<2;i++){
    const response=await workbuddy.chat(account(region),body);
    assert.equal(response.status,200);assert.match(await response.text(),/\[DONE\]/);
  }
  assert.deepEqual(body,snapshot,'The caller body is not changed');
  assert.equal(sent[0].url,region==='global'?'https://www.workbuddy.ai/v2/chat/completions':'https://copilot.tencent.com/v2/chat/completions');
  for(const request of sent){
    for(const name of ids)assert.match(request.headers.get(name),uuid);
    assert.equal(new Set(ids.map(name=>request.headers.get(name))).size,3);
    assert.equal(request.headers.get('Authorization'),'Bearer fixture-token');
    assert.equal(request.headers.get('X-Model-ID'),'auto');
    assert.equal(request.body.stream,true);assert.equal(request.body.messages[0].role,'system');
    assert.deepEqual(request.body.messages[1],body.messages[0]);
  }
  for(const name of ids)assert.notEqual(sent[0].headers.get(name),sent[1].headers.get(name),'Independent calls cannot share conversation IDs');
});

test('only Responses combines leading Codex instructions without changing history or tools',async t=>{
  const sent=[];
  t.mock.method(globalThis,'fetch',async(_,options)=>{
    sent.push(JSON.parse(options.body));
    return stream();
  });
  const history=[
    {role:'user',content:[{type:'text',text:'Find it'},{type:'image_url',image_url:{url:'https://example.invalid/image'}}]},
    {role:'assistant',content:null,tool_calls:[{id:'c1',type:'function',function:{name:'lookup',arguments:'{}'}}]},
    {role:'tool',tool_call_id:'c1',content:'ok'},
    {role:'developer',content:'Next turn'},
    {role:'user',content:'Continue'},
  ];
  const body={model:'fixture',messages:[
    {role:'developer',content:'First'},
    {role:'system',content:[{type:'text',text:'Second'},{type:'text',text:'Third'}]},
    ...history,
  ],tools:[{type:'function',function:{name:'lookup'}}],tool_choice:'auto',parallel_tool_calls:true};
  const before=structuredClone(body);
  await workbuddy.chat(account('cn'),body,{responses:true});
  await workbuddy.chat(account('cn'),body);
  const tail=history.map(m=>m.role==='developer'?{...m,role:'system'}:m);
  assert.deepEqual(sent[0],{...before,stream:true,messages:[
    {role:'system',content:'You are a helpful assistant.\n\nFirst\n\nSecond\n\nThird'},...tail,
  ]});
  assert.deepEqual(sent[1],{...before,stream:true,messages:[
    {role:'system',content:'First'},before.messages[1],...tail,
  ]});
  assert.deepEqual(body,before);
});

test('WorkBuddy keeps upstream channel rejection and does not retry the account',async t=>{
  const original=globalThis.fetch;let calls=0;
  globalThis.fetch=async()=>{calls++;return Response.json({code:11128,msg:'request illegal'},{status:400});};
  t.after(()=>{globalThis.fetch=original;});
  await assert.rejects(workbuddy.chat(account('global'),{model:'auto',messages:[{role:'system',content:'Custom instruction'},{role:'user',content:'OK'}]}),error=>error.code==='11128');
  assert.equal(calls,1);
});
