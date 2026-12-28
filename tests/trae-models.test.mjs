import test from 'node:test';
import assert from 'node:assert/strict';
import trae from '../klee-api/Klee-trae-web/provider.mjs';

test('Trae adapts consecutive Codex turns without merging attachments or tool results',async t=>{
  const image={role:'user',content:[{type:'image_url',image_url:{url:'https://example.invalid/a'}}]};
  const messages=[{role:'developer',content:'a'},{role:'developer',content:[{type:'text',text:'b'}]},
    {role:'user',content:'c'},{role:'user',content:'d'},image,{role:'user',content:'e'},
    {role:'tool',tool_call_id:'call',content:'result'},{role:'user',content:'f'}];
  const original=structuredClone(messages);
  const turn=(role,text)=>({role,content:[{type:'text',text}]});
  t.mock.method(globalThis,'fetch',async(_,init)=>{
    assert.deepEqual(JSON.parse(init.body).messages,[
      turn('system','a\n\nb'),turn('user','c\n\nd'),image,turn('user','e'),
      {...turn('tool','result'),tool_call_id:'call'},turn('user','f'),
    ]);
    return Response.json({});
  });
  await trae.chat({accessToken:'fixture-token'},{model:'fixture',messages});
  assert.deepEqual(messages,original);
});

test('Trae builds stable SOLO sessions, official device headers and model-specific requests',async t=>{
  const calls=[];
  t.mock.method(globalThis,'fetch',async(target,init)=>{
    calls.push({target:String(target),headers:init.headers,body:JSON.parse(init.body)});
    return new Response('',{headers:{'content-type':'text/event-stream'}});
  });
  const account={uid:'fixture-user',accessToken:'fixture-token',deviceId:'legacy-device',machineId:'legacy-machine'};
  const messages=[
    {role:'user',content:'Find the value'},
    {role:'assistant',content:null,tool_calls:[{id:'call_1',type:'function',function:{name:'lookup',arguments:'{"key":"a"}'}}]},
    {role:'tool',tool_call_id:'call_1',content:'42'},
  ];
  const request={model:'qwen3.8-flash',messages,session_id:'client-session',max_tokens:2048,
    tools:[{type:'function',function:{name:'lookup',parameters:{type:'object',properties:{key:{type:'string'}}}}}]};
  const original=structuredClone(request);
  await trae.chat(account,request);
  await trae.chat(account,request);
  assert.deepEqual(request,original);
  assert.equal(new URL(calls[0].target).pathname,'/api/agent/v3/llm_utils_chat');
  assert.match(calls[0].headers['X-Device-Id'],/^\d{15}$/);
  assert.match(calls[0].headers['X-Machine-Id'],/^[a-f0-9]{64}$/);
  assert.notEqual(calls[0].headers['X-Request-Id'],calls[1].headers['X-Request-Id']);
  assert.equal(calls[0].body.function,'solo_agent_remote');
  assert.equal(calls[0].body.config_name,'qwen3.8-flash');
  assert.equal(calls[0].body.session_id,calls[1].body.session_id);
  assert.notEqual(calls[0].body.request_id,calls[1].body.request_id);
  assert.equal(calls[0].body.messages[2].name,'lookup');
  assert.equal(typeof calls[0].body.tools[0].function.parameters,'string');

  await trae.chat(account,{model:'glm-5.2',messages:[{role:'user',content:'hello'}]});
  assert.equal(calls[2].body.function,'solo_work_lite');
  assert.equal(calls[2].body.config_name,'glm-5.2');
});

test('Trae lists native models once and excludes custom templates, BYOK models and gateway references',async t=>{
  const rows=[
    {config_name:'deepseek-v4.1-flash',display_config:{display_name:'DeepSeek',is_custom_model:false},max_input_tokens:128000,config_switch:true},
    {config_name:'deepseek-v4.1-flash',display_config:{display_name:'Duplicate'}},
    {config_name:'vendor/native-model',display_config:{display_name:'Native vendor model'}},
    {config_name:'custom_model_placeholder',display_config:{is_custom_model:false}},
    {config_name:'custom_model_deepseek_chat',display_config:{is_custom_model:false},custom_models:{}},
    {config_name:'deepseek-ai/DeepSeek-V4-Flash',display_config:{is_custom_model:true}},
    {config_name:'Klee-T/cn/deepseek-v4.1-flash'},
    {config_name:'Klee-W/cn/deepseek-v4.1-flash'},
    {config_name:'trae/cn/native-model'},
    {config_name:'auto/rimtalk'},
    {config_name:'disabled-native',config_switch:false},
    {config_name:'hidden-native',is_invisible_to_user:true},
    {config_name:'   '},{config_name:42},null,
  ];
  t.mock.method(globalThis,'fetch',async target=>{
    assert.equal(new URL(target).pathname,'/api/ide/v1/get_detail_param');
    return Response.json({config_info_list:rows});
  });
  assert.deepEqual(await trae.models({accessToken:'fixture-token'}),[
    {id:'deepseek-v4.1-flash',name:'DeepSeek',context_length:128000},
    {id:'vendor/native-model',name:'Native vendor model'},
  ]);
});

test('a Trae directory containing only custom models cannot claim native availability',async t=>{
  t.mock.method(globalThis,'fetch',async()=>Response.json({config_info_list:[{config_name:'custom_model_placeholder'},{config_name:'custom-name',display_config:{is_custom_model:true}}]}));
  await assert.rejects(trae.models({accessToken:'fixture-token'}),/模型目录为空/);
});
