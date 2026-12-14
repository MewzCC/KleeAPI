import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeCodexChat} from '../klee-api/Klee-codex-web/chat-request.mjs';

const request = extra => ({model:'codex/gpt-test',messages:[{role:'user',content:'Hello'}],...extra});
const tool = {type:'function',function:{name:'lookup',description:'Look up a value',parameters:{type:'object',properties:{key:{type:'string'}},required:['key'],additionalProperties:false}}};
const call = {id:'call_test',type:'function',function:{name:'lookup',arguments:'{"key":"demo"}'}};
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPioAAAAASUVORK5CYII=';
const invalid = body => assert.throws(() => normalizeCodexChat(body), error => error.status === 400 && error.code === 'codex_invalid_request');

test('Codex leaves overall request size to configured HTTP and RPC limits rather than adding a 16 MiB cap', () => {
  const messages=Array.from({length:20},()=>({role:'user',content:'x'.repeat(900000)}));
  const result=normalizeCodexChat(request({messages}));
  assert.equal(result.history.length,19);assert.equal(result.input[0].text.length,900000);
});

test('Codex maps all previous messages and reserves the final user message for turn input', () => {
  const result = normalizeCodexChat(request({messages:[
    {role:'system',content:'Instruction'}, {role:'user',content:'First'},
    {role:'assistant',content:'Reply'}, {role:'developer',content:'More instruction'},
    {role:'user',content:'Next'},
  ]}));
  assert.deepEqual(result, {
    model:'gpt-test',
    history:[
      {type:'message',role:'developer',content:[{type:'input_text',text:'Instruction'}]},
      {type:'message',role:'user',content:[{type:'input_text',text:'First'}]},
      {type:'message',role:'assistant',content:[{type:'output_text',text:'Reply'}]},
      {type:'message',role:'developer',content:[{type:'input_text',text:'More instruction'}]},
    ], input:[{type:'text',text:'Next'}], tools:[], turnOptions:{},
  });
});

test('Codex preserves tool call IDs, arguments and outputs in raw history', () => {
  const result = normalizeCodexChat(request({tools:[tool],messages:[
    {role:'user',content:'Look it up'},
    {role:'assistant',content:'Checking',tool_calls:[call]},
    {role:'tool',tool_call_id:'call_test',content:'{"value":42}'},
  ]}));
  assert.deepEqual(result.history, [
    {type:'message',role:'user',content:[{type:'input_text',text:'Look it up'}]},
    {type:'message',role:'assistant',content:[{type:'output_text',text:'Checking'}]},
    {type:'function_call',call_id:'call_test',name:'lookup',arguments:'{"key":"demo"}'},
    {type:'function_call_output',call_id:'call_test',output:'{"value":42}'},
  ]);
  assert.deepEqual(result.tools,[{type:'function',name:'lookup',description:'Look up a value',inputSchema:tool.function.parameters}]);
  assert.equal(result.input.length,1);
  assert.equal(result.input[0].type,'text');
  assert.match(result.input[0].text,/continue/i);
});

test('Codex preserves parallel tool results and previous tool cycles before the latest user input', () => {
  const result = normalizeCodexChat(request({messages:[
    {role:'user',content:'Compute'},
    {role:'assistant',content:null,tool_calls:[call,{...call,id:'call_second'}]},
    {role:'tool',tool_call_id:'call_second',content:'second'},
    {role:'tool',tool_call_id:'call_test',content:'first'},
    {role:'assistant',content:'Done'},
    {role:'user',content:'Explain'},
  ]}));
  assert.equal(result.history.length,6);
  assert.deepEqual(result.history[1],{type:'function_call',call_id:'call_test',name:'lookup',arguments:'{"key":"demo"}'});
  assert.deepEqual(result.history[3],{type:'function_call_output',call_id:'call_second',output:'second'});
  assert.deepEqual(result.input,[{type:'text',text:'Explain'}]);
});

test('Codex accepts omitted assistant content for function calls', () => {
  const result = normalizeCodexChat(request({messages:[
    {role:'assistant',tool_calls:[call]},
    {role:'tool',tool_call_id:'call_test',content:''},
  ]}));
  assert.deepEqual(result.history,[
    {type:'function_call',call_id:'call_test',name:'lookup',arguments:'{"key":"demo"}'},
    {type:'function_call_output',call_id:'call_test',output:''},
  ]);
});

test('Codex accepts inline images in user input and earlier user history without opening files', () => {
  const content = [{type:'text',text:'Describe'},{type:'image_url',image_url:{url:png,detail:'high'}}];
  const result = normalizeCodexChat(request({messages:[{role:'user',content},{role:'assistant',content:'Image'},{role:'user',content}]}));
  assert.deepEqual(result.input,[{type:'text',text:'Describe'},{type:'image',url:png,detail:'high'}]);
  assert.deepEqual(result.history[0].content,[{type:'input_text',text:'Describe'},{type:'input_image',image_url:png,detail:'high'}]);
});

test('Codex maps reasoning and structured response constraints without mutating caller objects', () => {
  const schema = {type:'object',properties:{answer:{type:'string'}},required:['answer'],additionalProperties:false};
  const body = request({reasoning_effort:'high',reasoning:{effort:'high',summary:'concise'},response_format:{type:'json_schema',json_schema:{name:'answer',strict:true,schema}},tools:[tool],stream:true,stream_options:{include_usage:true},user:'fake-user'});
  const original = structuredClone(body);
  const result = normalizeCodexChat(body);
  assert.deepEqual(result.turnOptions,{effort:'high',summary:'concise',outputSchema:schema});
  result.turnOptions.outputSchema.properties.answer.type = 'number';
  result.tools[0].inputSchema.properties.key.type = 'number';
  assert.deepEqual(body,original);
});

test('Codex accepts standard JSON Schema dialect declarations without retrieving their URLs', () => {
  for (const dialect of ['http://json-schema.org/draft-07/schema#','https://json-schema.org/draft-07/schema',
    'https://json-schema.org/draft/2019-09/schema','https://json-schema.org/draft/2020-12/schema#']) {
    const schema = {$schema:dialect,type:'object',properties:{answer:{$ref:'#/$defs/answer'}},$defs:{answer:{type:'string'}}};
    const result = normalizeCodexChat(request({response_format:{type:'json_schema',json_schema:{name:'answer',schema}}}));
    assert.deepEqual(result.turnOptions.outputSchema,schema);
  }
  for (const dialect of ['https://example.test/schema','file:///private/schema.json','https://json-schema.org/draft/unknown/schema',{},null]) {
    invalid(request({tools:[{...tool,function:{...tool.function,parameters:{$schema:dialect,type:'object'}}}]}));
  }
});

test('Codex validates reasoning effort syntax while preserving advertised option extensibility', () => {
  for (const effort of ['none','minimal','low','medium','high','xhigh','max','ultra','future_standard','custom-effort']) {
    assert.deepEqual(normalizeCodexChat(request({reasoning_effort:effort})).turnOptions,{effort});
  }
  for (const effort of ['HIGH','high extra','high\n','x'.repeat(33),'1high','',null,5]) {
    invalid(request({reasoning_effort:effort}));
    invalid(request({reasoning:{effort}}));
  }
});

test('Codex maps every supported app-server image detail value on the final user input', () => {
  for (const detail of ['auto','low','high','original']) {
    assert.deepEqual(normalizeCodexChat(request({messages:[{role:'user',content:[{type:'image_url',image_url:{url:png,detail}}]}]})).input,[{type:'image',url:png,detail}]);
  }
  assert.deepEqual(normalizeCodexChat(request({messages:[{role:'user',content:[{type:'image_url',image_url:{url:png}}]}]})).input,[{type:'image',url:png}]);
});

test('Codex tool_choice none removes caller tools and auto preserves them', () => {
  assert.deepEqual(normalizeCodexChat(request({tools:[tool],tool_choice:'none'})).tools,[]);
  assert.equal(normalizeCodexChat(request({tools:[tool],tool_choice:'auto'})).tools.length,1);
  invalid(request({tools:[tool],tool_choice:'required'}));
  invalid(request({tools:[tool],tool_choice:{type:'function',function:{name:'lookup'}}}));
});

test('Codex rejects malformed or incomplete message and tool histories', () => {
  for (const messages of [
    [], [{role:'assistant',content:'Only assistant'}], [{role:'function',content:'Legacy'}],
    [{role:'user',content:' '}], [{role:'user',content:[]}],
    [{role:'tool',tool_call_id:'unknown',content:'result'}],
    [{role:'assistant',content:null,tool_calls:[call,call]},{role:'tool',tool_call_id:'call_test',content:'result'}],
    [{role:'assistant',content:null,tool_calls:[call]},{role:'user',content:'Missing result'}],
    [{role:'assistant',content:null,tool_calls:[call]},{role:'tool',tool_call_id:'call_test',content:'one'},{role:'tool',tool_call_id:'call_test',content:'two'}],
    [{role:'assistant',content:null,tool_calls:[{...call,function:{name:'lookup',arguments:'invalid json'}}]},{role:'tool',tool_call_id:'call_test',content:'result'}],
    [{role:'user',content:'Hi',tool_calls:[call]}],
    [{role:'user',content:'Hi',name:'unmapped-name'}],
  ]) invalid(request({messages}));
});

test('Codex rejects unsupported URLs, paths, image formats and invalid encoded image bytes', () => {
  for (const url of ['https://example.test/image.png','file:///private.png','C:\\private.png','data:image/gif;base64,R0lGODlh','data:image/png;base64,aGVsbG8=','data:image/png;base64,%%%']) {
    invalid(request({messages:[{role:'user',content:[{type:'image_url',image_url:{url}}]}]}));
  }
  invalid(request({messages:[{role:'user',content:[{type:'image_url',image_url:{url:png,detail:'extreme'}}]}]}));
  invalid(request({messages:[{role:'assistant',content:[{type:'image_url',image_url:{url:png}}]},{role:'user',content:'Next'}]}));
});

test('Codex rejects malformed tools, duplicate tool names and invalid JSON schemas', () => {
  for (const tools of [null,{},[tool,tool],[{type:'shell'}],[{type:'function',function:{name:'bad name'}}],
    [{...tool,function:{...tool.function,parameters:{type:'invalid'}}}],
    [{...tool,function:{...tool.function,parameters:{type:'object',properties:{x:{type:'string'}},required:['missing']}}}],
    [{...tool,function:{...tool.function,parameters:{type:'object',properties:{x:{type:'array',items:42}}}}}],
    [{...tool,function:{...tool.function,strict:true}}],
  ]) invalid(request({tools}));
  invalid(request({response_format:{type:'json_schema',json_schema:{name:'x',schema:{type:'object',properties:[]}}}}));
});

test('Codex rejects unsupported settings and unsafe runtime configuration instead of ignoring them', () => {
  for (const extra of [
    {temperature:1},{parallel_tool_calls:false},
    {config:{}},{cwd:'C:\\private'},{response_format:{type:'json_object'}},
    {reasoning_effort:'high',reasoning:{effort:'low'}},{reasoning:{summary:'unknown'}},
    {reasoning:{effort:''}},{reasoning:{effort:null}},{reasoning_effort:null},{reasoning:{budget:5}},{stream:'true'},
    {stream_options:{include_usage:'yes'}},{stream_options:{other:true}}, {user:{}},
    {model:'gpt-test'},{model:'codex/image-generation'},
  ]) invalid(request(extra));
});

test('Codex bounds message counts, content sizes, schema depth and tool counts', () => {
  invalid(request({messages:Array.from({length:1001},()=>({role:'user',content:'Hi'}))}));
  invalid(request({messages:[{role:'user',content:'x'.repeat(1024*1024+1)}]}));
  invalid(request({tools:Array.from({length:129},(_,i)=>({...tool,function:{...tool.function,name:'tool_'+i}}))}));
  let schema = {type:'string'};
  for(let i=0;i<40;i++) schema={type:'array',items:schema};
  invalid(request({tools:[{...tool,function:{...tool.function,parameters:{type:'object',properties:{x:schema}}}}]}));
});

 test('Codex accepts token caps as compatibility fields without changing the runtime turn',()=>{
  const base=request(),expected=normalizeCodexChat(base);
  for(const extra of [{max_tokens:20},{max_completion_tokens:20},{max_tokens:null},{max_tokens:50,max_completion_tokens:30}])assert.deepEqual(normalizeCodexChat({...base,...extra}),expected);
  for(const field of ['max_tokens','max_completion_tokens'])for(const value of [0,-1,1.5,'20',false,{},Number.MAX_SAFE_INTEGER+1])invalid({...base,[field]:value});
 });
