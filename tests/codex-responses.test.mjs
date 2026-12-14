import test from 'node:test';
import assert from 'node:assert/strict';
import {codexResponsesRequest,createCodexResponse} from '../klee-api/app/codex-responses.mjs';
import {normalizeCodexChat} from '../klee-api/Klee-codex-web/chat-request.mjs';

test('Responses input preserves instructions, parallel function calls and tool results for Codex continuation',()=>{
  const converted=codexResponsesRequest({model:'codex/gpt-test',instructions:'Help',store:false,input:[
    {role:'user',content:[{type:'input_text',text:'Look it up'}]},
    {type:'function_call',call_id:'c1',name:'lookup',arguments:'{"query":"one"}'},
    {type:'function_call',call_id:'c2',name:'lookup',arguments:'{"query":"two"}'},
    {type:'function_call_output',call_id:'c1',output:'first result'},
    {type:'function_call_output',call_id:'c2',output:'second result'},
  ],tools:[{type:'function',name:'lookup',description:'Find',parameters:{type:'object',properties:{query:{type:'string'}}}}],reasoning:{effort:'high',summary:'auto'},text:{format:{type:'json_schema',name:'result',schema:{type:'object',properties:{answer:{type:'string'}}}}}});
  const normalized=normalizeCodexChat(converted);
  assert.equal(normalized.tools[0].name,'lookup');assert.equal(normalized.turnOptions.effort,'high');
  assert.equal(normalized.turnOptions.outputSchema.properties.answer.type,'string');
  assert.deepEqual(normalized.history.filter(item=>item.type==='function_call').map(item=>item.call_id),['c1','c2']);
  assert.deepEqual(normalized.history.filter(item=>item.type==='function_call_output').map(item=>item.output),['first result','second result']);
  assert.equal(normalized.history[0].role,'developer');
});
test('Responses image input maps to inline image capability without enabling URL/file access',()=>{
  const url='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
  const request=codexResponsesRequest({model:'codex/gpt-test',input:[{type:'message',role:'user',content:[{type:'input_text',text:'Describe'},{type:'input_image',image_url:url,detail:'low'}]}]});
  assert.deepEqual(request.messages[0].content[1],{type:'image_url',image_url:{url,detail:'low'}});
  assert.equal(normalizeCodexChat(request).input[1].url,url);
});
test('Responses explicitly rejects stateful and server tool settings',()=>{
  const base={model:'codex/gpt-test',input:'Hi'};
  for(const extra of [{store:true},{previous_response_id:'resp_old'},{include:['reasoning.encrypted_content']},{tools:[{type:'web_search'}]},{background:true},{text:{verbosity:'high'}},{input:[{type:'input_file',file_id:'f'}]}])assert.throws(()=>codexResponsesRequest({...base,...extra}),{code:'codex_invalid_request'});
  assert.throws(()=>normalizeCodexChat(codexResponsesRequest({...base,tools:[{type:'function',name:'lookup',strict:true,parameters:{type:'object'}}]})),{code:'codex_invalid_request'});
});
test('Responses events preserve item identity, argument integrity, order and usage through completion',()=>{
  const events=[],response=createCodexResponse({model:'Klee-C/gpt-test',emit:event=>events.push(structuredClone(event))});
  const tool={id:'call_demo',type:'function',function:{name:'lookup',arguments:'{"query":"fixture"}'}};
  response.reasoning('Think');response.text('Hel');response.text('lo');response.tool(tool);response.tool(tool);
  const result=response.finish({text:'Hello',reasoning:'Think',toolCalls:[tool],usage:{prompt_tokens:7,completion_tokens:2,total_tokens:9}});
  assert.equal(events[0].type,'response.created');assert.deepEqual(events[0].response.output,[]);
  assert.equal(events.at(-1).type,'response.completed');assert.equal(result.status,'completed');
  assert.deepEqual(result.usage,{input_tokens:7,output_tokens:2,total_tokens:9});
  assert.deepEqual(result.output.map(item=>item.type),['reasoning','message','function_call']);
  assert.equal(result.output[1].content[0].text,'Hello');assert.equal(result.output[2].call_id,'call_demo');assert.equal(result.output[2].arguments,tool.function.arguments);
  assert.equal(events.filter(event=>event.type==='response.function_call_arguments.delta').length,1);
  for(const [index,item] of result.output.entries()){
    assert.equal(events.find(event=>event.type==='response.output_item.added'&&event.output_index===index).item.id,item.id);
    assert.deepEqual(events.find(event=>event.type==='response.output_item.done'&&event.output_index===index).item,item);
  }
  assert.deepEqual(events.map(event=>event.sequence_number),events.map((_,index)=>index));
  const replay=codexResponsesRequest({model:'codex/gpt-test',input:[{role:'user',content:'Original question'},...result.output,{type:'function_call_output',call_id:'call_demo',output:'Tool answer'}]});
  const normalized=normalizeCodexChat(replay);
  assert.equal(normalized.history.find(item=>item.type==='function_call_output').output,'Tool answer');
  assert.ok(normalized.history.some(item=>item.type==='message'&&item.content.some(part=>part.text?.includes('Think'))));
  assert.throws(()=>codexResponsesRequest({model:'codex/gpt-test',input:[{type:'reasoning',summary:[],encrypted_content:'opaque'}]}),{code:'codex_invalid_request'});
});

test('Codex Responses accepts output token compatibility without inventing a runtime limit',()=>{
 const base={model:'codex/gpt-test',input:'Hi'};
 assert.deepEqual(codexResponsesRequest({...base,max_output_tokens:40}),codexResponsesRequest(base));
 assert.deepEqual(codexResponsesRequest({...base,max_output_tokens:null}),codexResponsesRequest(base));
 for(const value of [0,-1,1.5,'40',false,{}])assert.throws(()=>codexResponsesRequest({...base,max_output_tokens:value}),{code:'codex_invalid_request'});
});
