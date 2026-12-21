import test from 'node:test';
import assert from 'node:assert/strict';
import { relayCompletion, mergeCompletionUsage } from '../klee-api/app/stream.mjs';
import { usageFields } from '../klee-api/app/gateway-usage.mjs';
import { watchCompletion } from '../klee-api/app/completion-watch.mjs';
import { EventEmitter } from 'node:events';

test('default idle deadline slides through 30 minutes of active output and expires only after 300 silent seconds',t=>{
  t.mock.timers.enable({apis:['setTimeout','setInterval','Date']});
  const req=new EventEmitter(),res=new EventEmitter(),controller=new AbortController();
  const comments=[];
  res.headersSent=true;
  res.write=frame=>comments.push(frame);
  const watch=watchCompletion(req,res,controller,{firstMs:30000,firstError:()=>Error('first output'),stream:true,now:Date.now});
  for(let i=0;i<30;i++){
    watch.progress();
    t.mock.timers.tick(60000);
    assert.equal(controller.signal.aborted,false);
  }
  watch.progress();
  t.mock.timers.tick(299999);
  assert.equal(controller.signal.aborted,false);
  assert.ok(comments.length>0 && comments.every(value=>value===': keep-alive\n\n'));
  t.mock.timers.tick(1);
  assert.equal(controller.signal.reason.code,'upstream_idle_timeout');
  watch.finish();
  assert.equal(req.listenerCount('aborted'),0);
  assert.equal(res.listenerCount('close'),0);
});

test('a usage-only response is not a final answer',async()=>{
  const response=new Response('event: token_usage\ndata: {"total_tokens":3}\n\nevent: done\ndata: {}\n\n',
    {headers:{'Content-Type':'text/event-stream'}});
  await assert.rejects(relayCompletion(response,{}, {format:'solo'}),{code:'empty_model_answer'});
});

async function soloUsage(events, stream) {
  let output = '';
  events = [['output',{response:'ok'}], ...events];
  const response = new Response(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
  const res = { headersSent: false, destroyed: false, writeHead() { this.headersSent = true; }, write(value) { output += value; return true; }, end(value = '') { output += value; } };
  await relayCompletion(response, res, { model: 'demo', format: 'solo', stream });
  if (!stream) return JSON.parse(output).usage;
  const frames = output.split('\n').filter(line => line.startsWith('data: ') && line !== 'data: [DONE]').map(line => JSON.parse(line.slice(6)));
  return frames.findLast(frame => frame.usage)?.usage;
}

for (const stream of [false, true]) test(`Solo ${stream ? 'SSE' : 'JSON'} retains credits from completion metadata and nested token usage`, async () => {
  const tokens = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
  const root = await soloUsage([['token_usage', tokens], ['done', { credits_consumed: 1.25 }]], stream);
  assert.deepEqual(usageFields(root), { inputTokens: 100, outputTokens: 20, totalTokens: 120, credits: 1.25, estimatedCredits: null, creditEstimate: null });
  const nested = await soloUsage([['token_usage', { usage: tokens }], ['done', { usage: { credits_used: 0 } }]], stream);
  assert.deepEqual(usageFields(nested), { inputTokens: 100, outputTokens: 20, totalTokens: 120, credits: 0, estimatedCredits: null, creditEstimate: null });
  const explicit = await soloUsage([['billing', { usage: { credits: 2.5 } }], ['done', {}]], stream);
  assert.equal(usageFields(explicit).credits, 2.5);
});

test('missing or invalid credits stay unknown and are never inferred from tokens or currency', async () => {
  const usage = await soloUsage([['token_usage', { total_tokens: 3000 }], ['done', { cost: 0.03, credits_consumed: '12', credits: -1 }]], false);
  assert.equal(usageFields(usage).credits, null);
  assert.equal(usageFields(usage).totalTokens, 3000);
  const merged = mergeCompletionUsage({ credits_consumed: 1.5 }, { usage: { credits: NaN } });
  assert.equal(usageFields(merged).credits, 1.5);
});

test('Solo keeps reasoning live while buffering indexless tool snapshots and independent IDs',async()=>{
  let controller, output='';
  const response=new Response(new ReadableStream({start(c){controller=c;}}),{headers:{'Content-Type':'text/event-stream'}});
  const res={writeHead(){this.headersSent=true;},write(v){output+=v;return true;},end(v){output+=v;}};
  const running=relayCompletion(response,res,{model:'demo',stream:true,format:'solo',reportToolProgress:true});
  const push=(type,data)=>controller.enqueue(new TextEncoder().encode('event: '+type+'\ndata: '+JSON.stringify(data)+'\n\n'));
  const tool=(id,args)=>push('output',{tool_calls:[{id,function_call:{name:'lookup',arguments:args}}]});
  tool('a','{"n":');
  push('output',{reasoning_content:'thinking',response:'visible'});
  tool('b','{}');
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(output,/thinking/);
  assert.match(output,/visible/);
  assert.match(output,/klee.tool_progress/);
  assert.doesNotMatch(output,/lookup|tool_calls/);
  tool('a','{"n":1}');
  push('done',{finish_reason:'stop'});
  controller.close();
  await running;
  const calls=output.split('\n').filter(l=>l.includes('"tool_calls":')).flatMap(l=>JSON.parse(l.slice(6)).choices[0].delta.tool_calls);
  assert.deepEqual(calls.map(c=>[c.id,c.index,c.function.name,c.function.arguments]),[['a',0,'lookup','{"n":1}'],['b',1,'lookup','{}']]);
});
