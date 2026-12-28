import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomInt} from 'node:crypto';
import {loadConfig,root} from '../klee-api/app/config.mjs';
import {sessionPath} from '../klee-api/app/desktop-session.mjs';

async function check() {
  const {client,expires}=JSON.parse(readFileSync(sessionPath(root),'utf8'));
  assert.ok(expires>Date.now());
  const endpoint='http://127.0.0.1:'+loadConfig(root).ports.gateway+'/v1/';
  async function send(body,path='chat/completions') {
    const response=await fetch(endpoint+path,{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(155000),
      headers:{authorization:'Bearer '+client,'x-klee-desktop':'1','content-type':'application/json'},
      body:JSON.stringify({model:'auto/desktop',...body}),
    });
    console.log(path,response.status);
    const text=await response.text();
    assert.equal(response.status,200);
    assert.doesNotMatch(text,/trae|workbuddy|qoder|4011|solo_agent/i);
    return body.stream ? text : JSON.parse(text).choices[0].message;
  }

  console.log('请让独立桌面会话用 klee_take 和 klee_submit 连续处理四轮。');
  const label='BOX'+randomInt(1000,10000);
  const messages=[{role:'user',content:'Remember label '+label+'. Reply only '+label+'-17.'}];
  const first=await send({messages});
  assert.equal(first.content,label+'-17');
  messages.push(first,{role:'user',content:'Request client function lookup_box with the original label. Do not invent a result.'});
  const second=await send({messages,tool_choice:'required',tools:[{type:'function',function:{
    name:'lookup_box',description:'Get label code',
    parameters:{type:'object',properties:{label:{type:'string'}},required:['label']},
  }}]});
  const call=second.tool_calls[0];
  assert.equal(call.function.name,'lookup_box');
  const args=JSON.parse(call.function.arguments);
  assert.deepEqual(args,{label});
  const boxes=new Map([[label,'CODE'+randomInt(1000,10000)]]);
  const result=boxes.get(args.label);
  messages.push(second,{role:'tool',tool_call_id:call.id,content:result},
    {role:'user',content:'Return only the lookup result prefixed by the original label and a colon.'});
  const chat=await send({messages,stream:true});
  assert.ok(chat.includes(label+':'+result)&&chat.includes('data: [DONE]'));
  const marker='END'+randomInt(1000,10000);
  const output=await send({input:'Reply exactly '+marker,stream:true},'responses');
  assert.ok(output.includes(marker)&&output.includes('response.completed'));
  console.log('四轮联调通过');
}

check().catch(()=>{
  console.error('联调未通过，请检查临时会话、模型及工具领取状态。');
  process.exitCode=1;
});
