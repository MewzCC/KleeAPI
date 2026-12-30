import test from 'node:test';
import assert from 'node:assert/strict';
import trae from '../klee-api/Klee-trae-web/provider.mjs';
import {relayCompletion} from '../klee-api/app/stream.mjs';

const account = {uid:'test',accessToken:'fixture'};
const v3 = 'deepseek-v4.1-flash-1214';
const v5 = 'minimax-m4';
const event = (name,data) => 'event: '+name+'\ndata: '+JSON.stringify(data)+'\n\n';
const sse = (text,headers) => new Response(text,{headers:{'content-type':'text/event-stream',...headers}});
const limited = event('error',{code:4011,message:'private-error'});
const done = event('turn_completion',{task_completion:true});
test('1214 uploads only the current image and keeps the same context on a text follow-up',async t=>{
  const data=Buffer.from('image fixture').toString('base64');
  const calls=[],requests=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const path=new URL(url).pathname;
    calls.push(path);
    if (path.endsWith('/get_resource_upload_url')) return Response.json({session_key:'s',
      upload_hosts:['test.bytedancevod.com'],store_infos:[{auth:'temporary',store_uri:'img'}]});
    if (path==='/img') {
      assert.equal(init.headers.Authorization,'temporary');
      assert.equal(init.headers['X-Ide-Token'],undefined);
      assert.equal(init.body.toString('base64'),data);
      return new Response('');
    }
    if (path.endsWith('/commit_resource_upload_result')) return Response.json({});
    assert.ok(!init.body.includes(data));
    requests.push(JSON.parse(init.body));
    return sse(event('context_config',{context_id:'image-ctx'})+event('history',{history:{history_id:'h'}})+
      event('output_text_delta',{delta:'ok'})+done);
  });
  const messages=[{role:'user',content:[{type:'text',text:'inspect'},{type:'image_url',image_url:{url:'data:image/png;base64,'+data}}]}];
  const next=()=>run(v3,false,{messages,tools:[{type:'function',function:{name:'read'}}]});
  messages.push((await next()).choices[0].message,{role:'user',content:'continue'});
  await next();
  assert.equal(calls.length,5);
  assert.deepEqual(requests[0].input.user_message.messages[1],{type:'image',image_id:'img'});
  assert.equal(requests[1].context_id,'image-ctx');
  assert.equal(requests[1].input.user_message.messages.length,1);
});

test('1214 rebuilds old attachment history without fetching URLs or dropping text',async t=>{
  let prompt;
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(new URL(url).pathname,'/api/agent/v5/generate');
    prompt=init.body;
    return sse(event('output_text_delta',{delta:'ok'})+done);
  });
  const messages=[{role:'user',content:[{type:'text',text:'before'},{type:'image_url',image_url:{url:'https://example.invalid/private'}},
    {type:'file',file:{file_data:'data:application/pdf;base64,QUJD'}}]},
    {role:'user',content:[{type:'input_text',text:'continue'},{type:'file',file:{file_data:'data:text/plain;base64,TVlDT0RF'}}]}];
  assert.equal((await run(v3,false,{messages})).choices[0].message.content,'ok');
  assert.match(prompt,/before.*continue.*MYCODE/);
  assert.doesNotMatch(prompt,/example.invalid|base64|QUJD/);
});

test('Trae combines per-field object deltas without losing command prefixes or sibling fields',async t=>{
  const chunks=[
    [0,{command:'ps aux --sort=-pm'}],
    [1,{command:"docker ps --format '{{",opts:{flags:['a']}}],
    [0,{command:'em | head -16',session:''}],
    [1,{command:".Names}}' | sort",opts:{flags:['b']}}],
    [0,{session:'session:2'}],
  ];
  t.mock.method(globalThis,'fetch',async()=>sse(chunks.map(([index,args])=>
    event('tool_call_delta',{index,tool_call_id:'c'+index,tool_name:'mcp_client_run_command',
      arguments_delta:JSON.stringify(args)})).join('')+done));
  const result=await run('deepseek-v4.1-flash',false,{tools:[{type:'function',function:{name:'run_command'}}]});
  assert.deepEqual(result.choices[0].message.tool_calls.map(c=>JSON.parse(c.function.arguments)),[
    {command:'ps aux --sort=-pmem | head -16',session:'session:2'},
    {command:"docker ps --format '{{.Names}}' | sort",opts:{flags:['a','b']}},
  ]);
});

test('Trae keeps snapshots separate from deltas and rejects truncated streamed commands',async t=>{
  const next=()=>run('deepseek-v4.1-flash',true,{tools:[{type:'function',function:{name:'run'}}]});
  const queue=[
    [{arguments:'{"command":"pwd"}'},{arguments:'{"command":"pwd -P"}'}],
    [{arguments_delta:'{"command":"head -'},{arguments_delta:'{"session":"s"}'}],
  ];
  t.mock.method(globalThis,'fetch',async()=>sse(event('reasoning_delta',{delta:'thinking'})+
    queue.shift().map(chunk=>event('tool_call_delta',{tool_call_id:'c',tool_name:'mcp_client_run',...chunk})).join('')+done));
  const good=await next();
  assert.match(good,/pwd -P/);
  assert.match(good,/\[DONE\]/);
  const bad=await next();
  assert.match(bad,/incomplete_tool_call/);
  assert.doesNotMatch(bad,/head -|session|\[DONE\]/);
});

test('v5 resumes two tool rounds and a user follow-up only on matching history',async t=>{
  const bodies=[];
  const messages=[{role:'user',content:'inspect'}];
  const tools=[{type:'function',function:{name:'read-file'}}];
  const next=async()=> (await run(v5,false,{messages,tools})).choices[0].message;
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const n=bodies.push(JSON.parse(init.body));
    return sse((n===1?event('context_config',{context_id:'ctx'}):'')+
      event('history',{history:{history_id:'h'+n}})+
      (n<=2?event('tool_call_delta',{index:0,tool_call_id:'id'+n,tool_name:'mcp_client_fn_0',arguments_delta:'{"x":'})+
        event('tool_call_delta',{index:0,arguments_delta:'1}'}):event('output_text_delta',{delta:'ok'}))+
      event('request_completion',{}));
  });
  for (let i=1;i<=2;i++) {
    const reply=await next();
    assert.equal(reply.tool_calls[0].function.name,'read-file');
    messages.push(reply,{role:'tool',tool_call_id:'id'+i,content:'a\nb'});
  }
  messages.push(await next(),{role:'user',content:'again'});
  await next();
  for (const [i,b] of bodies.slice(1,3).entries()) {
    assert.equal(b.context_id,'ctx');
    assert.deepEqual(b.turn,bodies[0].turn);
    assert.deepEqual(b.history_id_list,['h1','h2'].slice(0,i+1));
    assert.deepEqual(b.input,{tool_results:{results:[{tool_call_id:'id'+(i+1),tool_name:'mcp_client_fn_0',
      status:'success',content:'a\nb',output:'a\nb'}]}});
  }
  assert.equal(bodies[3].context_id,'ctx');
  assert.equal(bodies[3].input.user_message.messages[0].text_content,'again');
  messages[2].content='different';
  await next();
  assert.equal(bodies[4].context_id,undefined);
  assert.match(bodies[4].input.user_message.messages[0].text_content,/different/);
});
test('v5 isolates accounts and only resumes a complete set of parallel tool results once',async t=>{
  const bodies=[];
  const tools=[{type:'function',function:{name:'read'}}];
  const messages=[{role:'user',content:'parallel'}];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    bodies.push(JSON.parse(init.body));
    if (bodies.length>1) return sse(event('output_text_delta',{delta:'ok'})+done);
    return sse(event('context_config',{context_id:'parallel'})+event('history',{history:{history_id:'one'}})+
      [0,1].map(index=>event('tool_call_delta',{index,tool_call_id:'t'+index,tool_name:'mcp_client_read',
        arguments_delta:'{}'})).join('')+done);
  });
  const next=()=>run(v5,false,{messages,tools});
  messages.push((await next()).choices[0].message,{role:'tool',tool_call_id:'t1',content:'failed',is_error:true});
  await next();
  messages.push({role:'tool',tool_call_id:'t0',content:'ok'});
  const other=await trae.chat({...account,uid:'other'},{model:v5,messages,tools});
  await other.body.cancel();
  await next();
  await next();
  assert.deepEqual(bodies.map(b=>b.context_id),[undefined,undefined,undefined,'parallel',undefined]);
  assert.deepEqual(bodies[3].input.tool_results.results.map(r=>[r.tool_call_id,r.status]),[['t1','error'],['t0','success']]);
});

async function run(model,stream=false,extra={}) {
  const response = await trae.chat(account,{model,messages:[{role:'user',content:'hello'}],...extra});
  let out = '';
  const res = {writeHead(){this.headersSent=true;},write(v){out+=v;return true;},end(v){out+=v??'';}};
  await relayCompletion(response,res,{platform:'trae',format:'solo',model,stream});
  return stream?out:JSON.parse(out);
}

test('1214 assembles a marked client request and continues with the actual result',async t=>{
  const messages=[{role:'user',content:'read'}];
  const tools=[{type:'function',function:{name:'read_file'}}];
  const next=()=>run(v3,false,{messages,tools});
  const bodies=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const body=JSON.parse(init.body);
    bodies.push(body);
    const prompt=body.input.user_message.messages[0].text_content;
    const marker=prompt.match(/CALL_[a-f0-9]+/)[0];
    assert.equal(body.run_context?.capabilities,undefined);
    if (bodies.length===2) {
      assert.equal(body.context_id,'ctx1214');
      assert.match(prompt,/line1.*line2/);
      return sse(event('output_text_delta',{delta:'complete'})+done);
    }
    return sse(event('context_config',{context_id:'ctx1214'})+event('history',{history:{history_id:'h'}})+
      [marker.slice(0,4),marker.slice(4)+' {"name":"read_file","arguments":{"filename":"fi','rst.txt"}}']
        .map(delta=>event('output_text_delta',{delta})).join('')+done);
  });
  const first=await next();
  assert.equal(first.choices[0].finish_reason,'tool_calls');
  const reply=first.choices[0].message;
  assert.deepEqual(reply.tool_calls[0].function,{name:'read_file',arguments:'{"filename":"first.txt"}'});
  messages.push(reply,{role:'tool',tool_call_id:reply.tool_calls[0].id,content:'line1\nline2'});
  assert.equal((await next()).choices[0].message.content,'complete');
});

test('1214 rejects malformed or undeclared calls and preserves ordinary short text',async t=>{
  const tools=[{type:'function',function:{name:'read_file'}}];
  const next=()=>run(v3,false,{tools});
  const cases=['{"name":"read_file","arguments":','{"name":"ToolSearch","arguments":{}}',
    '{"name":"read_file","arguments":[]}',null];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const prompt=JSON.parse(init.body).input.user_message.messages[0].text_content;
    const marker=prompt.match(/CALL_[a-f0-9]+/)[0];
    const args=cases.shift();
    return sse(event('output_text_delta',{delta:args?marker+' '+args:'C'})+done);
  });
  for (let i=0;i<3;i++) await assert.rejects(next(),{code:'incomplete_tool_call'});
  assert.equal((await next()).choices[0].message.content,'C');
});

test('1214 continues past cloud ToolSearch without exposing it or losing the marker',async t=>{
  const bodies=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const body=JSON.parse(init.body);
    bodies.push(body);
    if (bodies.length===1) return sse(event('context_config',{context_id:'ctx'})+
      event('history',{history:{history_id:'h1'}})+
      event('tool_call_delta',{tool_name:'ToolSearch',tool_call_id:'internal',execution_target:'cloud',arguments_delta:'{}'})+done);
    const marker=body.input.tool_results.results[0].content.match(/CALL_[a-f0-9]+/)[0];
    return sse(event('output_text_delta',{delta:marker+' {"name":"execute_command","arguments":{"command":"uptime","session":"session:2"}}'})+done);
  });
  const reply=await run(v3,true,{tools:[{type:'function',function:{name:'execute_command'}}]});
  assert.equal(bodies.length,2);
  assert.deepEqual(bodies[1].turn,bodies[0].turn);
  assert.deepEqual(bodies[1].history_id_list,['h1']);
  assert.equal(bodies[1].input.tool_results.results[0].tool_call_id,'internal');
  assert.match(reply,/execute_command/);
  assert.match(reply,/\[DONE\]/);
  assert.doesNotMatch(reply,/ToolSearch|CALL_/);
});

test('v5 limits internal continuations and respects a declared tool of the same name',async t=>{
  let count=0;
  t.mock.method(globalThis,'fetch',async()=>sse(event('context_config',{context_id:'ctx'})+
    event('history',{history:{history_id:'h'+(++count)}})+
    event('tool_call_delta',{tool_name:'ExperienceRecall',tool_call_id:'lookup',arguments_delta:'{}'})+done));
  const next=name=>run('doubao-seed-2.2-turbo',false,{tools:[{type:'function',function:{name}}]});
  await assert.rejects(next('run'),{code:'incomplete_tool_call'});
  assert.equal(count,3);
  assert.equal((await next('ExperienceRecall')).choices[0].message.tool_calls[0].function.name,'ExperienceRecall');
  assert.equal(count,4);
});

test('1214 recovers a reasoning-only tool finish in the same context without inventing a result',async t=>{
  const bodies=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const body=JSON.parse(init.body);
    bodies.push(body);
    if (bodies.length===1) return sse(event('context_config',{context_id:'ctx'})+
      event('reasoning_delta',{delta:'checking'})+event('history',{history:{history_id:'h1'}})+
      event('request_completion',{finish_reason:'tool_calls'}));
    const marker=body.input.user_message.messages[0].text_content.match(/CALL_[a-f0-9]+/)[0];
    return sse(event('output_text_delta',{delta:marker+' {"name":"run","arguments":{"command":"uptime"}}'})+done);
  });
  const reply=await run(v3,true,{tools:[{type:'function',function:{name:'run'}}]});
  assert.equal(bodies.length,2);
  assert.deepEqual(bodies[1].turn,bodies[0].turn);
  assert.equal(bodies[1].input.tool_results,undefined);
  assert.equal(bodies[1].context_id,'ctx');
  assert.match(reply,/uptime/);
  assert.match(reply,/\[DONE\]/);
  assert.doesNotMatch(reply,/incomplete_tool_call|CALL_/);
});

for (const resume of [false,true]) test('1214 emits one preamble and one split call, resume='+resume,async t=>{
  const bodies=[];
  const intro='我先做只读检查。';
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const body=JSON.parse(init.body);
    bodies.push(body);
    const marker=body.input.user_message.messages[0].text_content.match(/CALL_[a-f0-9]+/)[0];
    const needHop=resume && bodies.length===1;
    return sse(event('context_config',{context_id:'mixed'})+event('history',{history:{history_id:'h1'}})+
      event('output_text_delta',{delta:intro})+(needHop?'':[
        '\nCA',marker.slice(2)+' {"name":"run","arguments":{"command":"up','time"}}',
      ].map(delta=>event('output_text_delta',{delta})).join(''))+
      event('request_completion',{finish_reason:'tool_calls'}));
  });
  const reply=await run(v3,true,{tools:[{type:'function',function:{name:'run'}}]});
  assert.equal(bodies.length,resume?2:1);
  assert.deepEqual(bodies.at(-1).turn,bodies[0].turn);
  assert.equal(reply.split(intro).length,2);
  assert.equal(reply.split('uptime').length,2);
  assert.doesNotMatch(reply,/CALL_|incomplete_tool_call/);
  assert.match(reply,/\[DONE\]/);
});

const sshTool = {type:'function',function:{name:'execute_command',parameters:{
  type:'object',required:['session','command'],properties:{session:{type:'string'},command:{type:'string'}},
}}};

for (const broken of ['stale','truncated','missing-field','empty-command']) test('1214 repairs '+broken+' after a long tool result without replay',async t=>{
  const bodies=[];
  const messages=[{role:'user',content:'Check status'},
    {role:'assistant',tool_calls:[{id:'old',type:'function',function:{name:'execute_command',arguments:'{"session":"2","command":"df"}'}}]},
    {role:'tool',tool_call_id:'old',content:'previous-output-'.repeat(5000)}];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const body=JSON.parse(init.body);
    bodies.push(body);
    const prompt=body.input.user_message.messages[0].text_content;
    const marker=prompt.match(/CALL_[a-f0-9]{12}/)[0];
    if (bodies.length===1) {
      const schema=JSON.parse(prompt.split('Client tools: ').at(-1).split('\n')[0])[0].parameters;
      assert.deepEqual(schema,sshTool.function.parameters);
      const old=marker.endsWith('0')?'CALL_0123456789ab':'CALL_0123456789a0';
      const args={session:'2',command:'old-command'};
      if (broken==='missing-field') delete args.session;
      if (broken==='empty-command') args.command=' ';
      let call=(broken==='stale'?old:marker)+' '+JSON.stringify({name:'execute_command',arguments:args});
      if (broken==='truncated') call=call.slice(0,-1);
      return sse(event('output_text_delta',{delta:'Checking. '+call.slice(0,8)})+
        event('output_text_delta',{delta:call.slice(8)})+event('context_config',{context_id:'long'})+
        event('history',{history:{history_id:'h1'}})+done);
    }
    assert.equal(body.context_id,'long');
    assert.deepEqual(body.turn,bodies[0].turn);
    assert.deepEqual(body.history_id_list,['h1']);
    assert.doesNotMatch(prompt,/previous-output|old-command/);
    return sse(event('output_text_delta',{delta:'Checking. '+marker+' {"name":"execute_command","arguments":{"session":"2","command":"uptime"}}'})+done);
  });
  const out=await run(v3,true,{tools:[sshTool],messages});
  assert.equal(bodies.length,2);
  assert.equal(out.split('Checking.').length,2);
  assert.equal(out.split('uptime').length,2);
  assert.doesNotMatch(out,/CALL_|old-command|incomplete_tool_call/);
  assert.match(out,/\[DONE\]/);
});

test('1214 empty and malformed calls share one recovery budget and never report success',async t=>{
  let count=0;
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const marker=JSON.parse(init.body).input.user_message.messages[0].text_content.match(/CALL_[a-f0-9]{12}/)[0];
    return sse(event('context_config',{context_id:'bad'})+event('history',{history:{history_id:'h'+(++count)}})+
      (count===1?event('output_text_delta',{delta:'One moment.'}):event('output_text_delta',{delta:marker+' {'}))+
      event('turn_completion',{finish_reason:'tool_calls'}));
  });
  const out=await run(v3,true,{tools:[sshTool]});
  assert.equal(count,3);
  assert.match(out,/incomplete_tool_call/);
  assert.doesNotMatch(out,/CALL_|\[DONE\]/);
});

test('1214 does not finish on a repeated preamble after an empty call',async t=>{
  let count=0;
  t.mock.method(globalThis,'fetch',async()=>{
    count++;
    return sse(event('context_config',{context_id:'repeat'})+event('history',{history:{history_id:'h'+count}})+
      event('output_text_delta',{delta:count===3?'All checks passed.':'Checking.'})+
      (count===1?event('turn_completion',{finish_reason:'tool_calls'}):done));
  });
  const out=await run(v3,true,{tools:[sshTool]});
  assert.equal(count,3);
  assert.equal(out.split('Checking.').length,2);
  assert.match(out,/All checks passed[.]/);
  assert.match(out,/\[DONE\]/);
});

test('1214 never repairs canceled or filtered client output',async t=>{
  let count=0;
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const marker=JSON.parse(init.body).input.user_message.messages[0].text_content.match(/CALL_[a-f0-9]{12}/)[0];
    return sse(event('context_config',{context_id:'cancel'})+event('history',{history:{history_id:'h'+(++count)}})+
      event('output_text_delta',{delta:'Checking.'})+event('output_text_delta',{delta:marker+' {'})+
      event('turn_completion',{finish_reason:count===1?'content_filter':'stop'}));
  });
  await assert.rejects(run(v3,false,{tools:[sshTool]}),{code:'incomplete_tool_call'});
  assert.equal(count,1);
  const controller=new AbortController();
  const response=await trae.chat(account,{model:v3,messages:[{role:'user',content:'check'}],tools:[sshTool]},{signal:controller.signal});
  const reader=response.body.getReader();
  assert.match(Buffer.from((await reader.read()).value).toString(),/Checking/);
  controller.abort();
  await assert.rejects(reader.read(),{name:'AbortError'});
  assert.equal(count,2);
});

test('1214 rejects a stale marker after text without disclosing the command',async t=>{
  t.mock.method(globalThis,'fetch',async()=>sse(event('output_text_delta',{delta:'checking CALL_0123'})+
    event('output_text_delta',{delta:'456789ab {"name":"run","arguments":{"command":"uptime"}}'})+done));
  const out=await run(v3,true,{tools:[{type:'function',function:{name:'run'}}]});
  assert.match(out,/incomplete_tool_call/);
  assert.doesNotMatch(out,/CALL_|uptime|\[DONE\]/);
});

for (const model of [v3,v5]) test(model+' caps missing-call recovery and never replays the preamble',async t=>{
  let count=0;
  t.mock.method(globalThis,'fetch',async()=>sse(event('context_config',{context_id:'limit'})+
    event('history',{history:{history_id:'h'+(++count)}})+event('output_text_delta',{delta:'checking now'})+
    event('request_completion',{finish_reason:'tool_calls'})));
  const out=await run(model,true,{tools:[{type:'function',function:{name:'run'}}]});
  assert.equal(count,3);
  assert.equal(out.split('checking now').length,2);
  assert.match(out,/incomplete_tool_call/);
  assert.doesNotMatch(out,/\[DONE\]/);
});

test('v5 cancellation after preamble prevents a missing-call continuation',async t=>{
  const controller=new AbortController();
  let requests=0;
  t.mock.method(globalThis,'fetch',async()=>{
    requests++;
    return sse(event('context_config',{context_id:'cancel'})+event('history',{history:{history_id:'h'}})+
      event('output_text_delta',{delta:'checking'})+event('request_completion',{finish_reason:'tool_calls'}));
  });
  const response=await trae.chat(account,{model:v5,messages:[{role:'user',content:'check'}],
    tools:[{type:'function',function:{name:'run'}}]},{signal:controller.signal});
  const reader=response.body.getReader();
  assert.match(Buffer.from((await reader.read()).value).toString(),/checking/);
  controller.abort();
  await assert.rejects(reader.read(),{name:'AbortError'});
  assert.equal(requests,1);
});

const nativeModels=[
  'Doubao-Seed-2.1-Turbo','doubao-seed-2.2-turbo','deepseek-v4.1-flash','DeepSeek-V4-Pro-Official',
  'glm-5.4','glm-5.3','glm-5.3-flash','glm-5.3-flashx','kimi-k3','kimi-k3.2-flash',
  'kimi-k3.1-pro','kimi-k3.1-pro-highspeed','minimax-m4','minimax-m4-highspeed',
  'minimax-m3','minimax-m3.1-flash','mimo-v2.6-flash','mimo-v2.6-pro','step-5-preview',
  'qwen4-max','qwen3.8-max',
];
for (const model of nativeModels) test('v5 resumes missing native call after text: '+model,async t=>{
  const bodies=[];
  const tools=[{type:'function',function:{name:'run'}}];
  const messages=[{role:'user',content:'check '+model}];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const body=JSON.parse(init.body);
    const n=bodies.push(body);
    if (n===3) return sse(event('output_text_delta',{delta:'finished'})+done);
    return sse(event('context_config',{context_id:'ctx'})+event('history',{history:{history_id:'h'+n}})+
      event('output_text_delta',{delta:'checking'})+
      (n===1?'':event('tool_call_delta',{index:0,tool_call_id:'cmd',tool_name:'mcp_client_run',arguments_delta:'{"command":"up"}'})+
        event('tool_call_delta',{index:0,arguments_delta:'{"command":"time"}'}))+
      event('request_completion',{finish_reason:'tool_calls'}));
  });
  const first=await run(model,false,{messages,tools});
  const reply=first.choices[0].message;
  assert.equal(reply.content,'checking');
  assert.equal(reply.tool_calls.length,1);
  assert.deepEqual(reply.tool_calls[0].function,{name:'run',arguments:'{"command":"uptime"}'});
  assert.equal(bodies[0].run_context.agent.config_name,model);
  assert.deepEqual(bodies[1].turn,bodies[0].turn);
  assert.equal(bodies[1].context_id,'ctx');
  assert.deepEqual(bodies[1].history_id_list,['h1']);
  assert.ok(bodies[1].input.user_message);
  messages.push(reply,{role:'tool',tool_call_id:'cmd',content:'up 2 days'});
  const last=await run(model,true,{messages,tools});
  assert.equal(bodies.length,3);
  assert.deepEqual(bodies[2].history_id_list,['h1','h2']);
  assert.equal(bodies[2].input.tool_results.results[0].tool_call_id,'cmd');
  assert.match(last,/finished/);
  assert.match(last,/\[DONE\]/);
});

test('1214 selects SSH tools from current turn results and resets on a new user request',async t=>{
  const tools=['execute_command','terminal_send','terminal_read'].map(name=>({type:'function',function:{name}}));
  const messages=[{role:'system',content:'Active connection: SSH. Also supports Telnet.'},{role:'user',content:'查看状态'}];
  const prompts=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const body=JSON.parse(init.body);
    prompts.push(body.input.user_message.messages[0].text_content);
    return sse(event('output_text_delta',{delta:'ok'})+done);
  });
  async function offered() {
    await run(v3,false,{messages,tools});
    return JSON.parse(prompts.at(-1).split('Client tools: ').at(-1).split('\n')[0]).map(t=>t.name);
  }
  function result(name,content) {
    const id='call'+messages.length;
    messages.push({role:'assistant',tool_calls:[{id,type:'function',function:{name,arguments:'{"session":"2"}'}}]},
      {role:'tool',tool_call_id:id,content});
  }
  assert.deepEqual(await offered(),['execute_command','terminal_read']);
  result('terminal_read','old screen');
  assert.deepEqual(await offered(),['execute_command']);
  result('execute_command','ok');
  assert.deepEqual(await offered(),['execute_command','terminal_read']);
  result('execute_command','the shell did not return to a clean prompt; the command was not sent');
  assert.deepEqual(await offered(),[]);
  result('terminal_read','old screen');
  assert.deepEqual(await offered(),[]);
  messages.push({role:'user',content:'重新读取屏幕'});
  assert.deepEqual(await offered(),['execute_command','terminal_read']);
  messages[0].content='Active connection: Telnet';
  assert.deepEqual(await offered(),['execute_command','terminal_send','terminal_read']);
  messages[0].content='Terminal assistant';
  result('terminal_send','terminal_send is only for a serial or Telnet device console');
  assert.deepEqual(await offered(),['execute_command','terminal_read']);
});

test('1214 uses the remote v5 group with the requested model',async t=>{
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const agent=JSON.parse(init.body).run_context.agent;
    assert.equal(agent.agent_type,'solo_agent_remote');
    assert.equal(agent.config_name,v3);
    return sse(event('output_text_delta',{delta:'ok'})+event('request_completion',{}));
  });
  assert.equal((await run(v3)).choices[0].message.content,'ok');
});

function preferV3(t) {
  const previous=process.env.TRAE_PREFER_V3;
  process.env.TRAE_PREFER_V3='1';
  t.after(()=>{if(previous===undefined)delete process.env.TRAE_PREFER_V3;else process.env.TRAE_PREFER_V3=previous;});
}

test('Agent v3 retries only one pre-output 4011, encrypts requests and stops on success',async t=>{
  preferV3(t);
  const requests=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(new URL(url).pathname,'/api/agent/v3/create_agent_task');
    assert.doesNotMatch(init.body,/hello|fixture/);
    requests.push(init.headers['X-Request-Pin']);
    return requests.length===1?sse(limited):sse(event('thought',{thought:'ok'})+done);
  });
  assert.equal((await run(v3)).choices[0].message.content,'ok');
  assert.equal(new Set(requests).size,2);
});

test('native 4011 honors Retry-After, caps retries, and never replays partial output',async t=>{
  preferV3(t);
  let calls=0;
  const queue=[sse(limited),sse(limited),sse(limited),
    Response.json({code:4011},{status:403,headers:{'Retry-After':'180'}}),
    sse(event('thought',{thought:'partial'})+limited)];
  t.mock.method(globalThis,'fetch',async()=>{calls++;return queue.shift();});
  await assert.rejects(run(v3),{status:429,retryAfterSeconds:60});
  assert.equal(calls,2);
  await assert.rejects(run(v5),{status:429,retryAfterSeconds:60});
  await assert.rejects(run(v3),{status:429,retryAfterSeconds:180});
  const text=await run(v3,true);
  assert.match(text,/partial/);
  assert.match(text,/klee_rate_limited/);
  assert.doesNotMatch(text,/private-error|4011|\[DONE\]/);
  assert.equal(calls,5);
});

test('v5 reports structured plan rejection without leaking the response',async t=>{
  t.mock.method(globalThis,'fetch',async()=>sse(event('error',{code:1005,extra:'{"plan":5}',message:'secret'})));
  await assert.rejects(run(v5),{code:'trae_1005',status:403});
});

test('v5 maps tools, usage and errors without disclosing upstream metadata',async t=>{
  let calls=0;
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(new URL(url).pathname,'/api/agent/v5/generate');
    const body=JSON.parse(init.body);
    assert.equal(body.run_context.agent.config_name,v5);
    assert.equal(body.input.user_message.messages[0].text_content,'hello');
    if (calls++) return sse(event('error',{code:1005,message:'private-error'}));
    const name=body.run_context.capabilities.mcp_tools[0].tools[0].full_label;
    return sse(event('tool_call_delta',{index:0,tool_call_id:'call',tool_name:name,arguments_delta:'{"x":'})+
      event('tool_call_delta',{index:0,arguments_delta:'2}'})+
      event('token_usage',{total_tokens:123,uid:'private-id'})+event('request_completion',{}));
  });
  const result=await run(v5,false,{tools:[{type:'function',function:{name:'get-value'}}]});
  assert.equal(result.usage.total_tokens,123);
  assert.equal(result.usage.uid,undefined);
  assert.deepEqual(result.choices[0].message.tool_calls[0].function,{name:'get-value',arguments:'{"x":2}'});
  await assert.rejects(run(v5),{code:'upstream_stream_error'});
});
