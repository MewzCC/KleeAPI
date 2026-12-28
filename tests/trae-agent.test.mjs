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
async function run(model,stream=false,extra={}) {
  const response = await trae.chat(account,{model,messages:[{role:'user',content:'hello'}],...extra});
  let out = '';
  const res = {writeHead(){this.headersSent=true;},write(v){out+=v;return true;},end(v){out+=v??'';}};
  await relayCompletion(response,res,{platform:'trae',format:'solo',model,stream});
  return stream?out:JSON.parse(out);
}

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
