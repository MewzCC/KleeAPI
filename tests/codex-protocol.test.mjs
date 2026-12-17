import {createCodexPool} from '../klee-api/Klee-codex-web/accounts.mjs';
import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir,writeFile} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {createCodexRuntime} from '../klee-api/Klee-codex-web/runtime.mjs';import {createCodexProvider} from '../klee-api/Klee-codex-web/provider.mjs';
import {codexUpstream,offlineModel} from './fixtures/codex-upstream.mjs';import {png} from './fixtures/codex-provider.mjs';

// The isolated input tool moved to message_user in Codex 0.178.
const inputTools=['functions.request_user_input','message_user.request_user_input'];

test('official Codex runtime: text/image tools, image bytes, local path rejection and unavailable command handler',{skip:process.env.KLEE_CODEX_PROTOCOL_TEST!=='1',timeout:60000},async t=>{
 const base=await mkdtemp(join(tmpdir(),'klee-codex-protocol-'));const upstream=await codexUpstream(base);
 const runtime=createCodexRuntime({base,rpcFactory:upstream.rpcFactory});const provider=createCodexProvider({textTransport:'app-server',base,runtime,timeoutMs:15000,chatConcurrency:3,imageConcurrency:1});
 t.after(async()=>{await provider.close();await upstream.close();await rm(base,{recursive:true,force:true});});
 await mkdir(runtime.home,{recursive:true});await writeFile(join(runtime.home,'models_cache.json'),JSON.stringify({models:[offlineModel]}));
 const body={model:'codex/gpt-klee-probe',messages:[{role:'system',content:'Be brief'},{role:'user',content:'hello'}]};
 assert.equal((await provider.chat({body})).text,'Hello');
 assert.equal(upstream.state.tools.at(-1).length,1);
 assert.ok(inputTools.includes(upstream.state.tools.at(-1)[0]));
 upstream.state.mode='image';
 let generated;try{generated=await provider.image({body:{model:'codex/image-generation',prompt:'A red dot'}});}catch(error){t.diagnostic(JSON.stringify(upstream.state));throw error;}
 assert.equal(generated.data[0].b64_json,png);
 assert.equal(upstream.state.imageRequests,1);
 assert.ok(upstream.state.tools.some(tools=>tools.includes('image_gen.imagegen')));
 assert.ok(upstream.state.tools.every(tools=>tools.every(name=>[...inputTools,'image_gen.imagegen'].includes(name))));
 upstream.state.mode='outside';
 await assert.rejects(provider.image({body:{model:'codex/image-generation',prompt:'A red dot'}}),error=>error.code==='codex_image_missing');
 assert.equal(upstream.state.imageRequests,1,'A task-external reference never reaches the image backend');
 assert.ok(upstream.state.outputs.some(output=>String(output).includes('referenced image paths are unavailable')));
 upstream.state.mode='image';
 assert.equal((await provider.chat({body})).text,'Hello');
 assert.equal(upstream.state.imageRequests,1,'Text requests cannot execute the image handler even when the model requests it');
 assert.ok(upstream.state.outputs.some(output=>String(output).includes('unsupported call: image_genimagegen')));
 upstream.state.mode='command';
 assert.equal((await provider.chat({body})).text,'Hello');
 assert.ok(upstream.state.outputs.some(output=>String(output).includes('unsupported call: exec_command')));
 upstream.state.mode='parallel';upstream.state.holdResponses=true;
 const cancel=new AbortController();
 const first=provider.chat({body,signal:cancel.signal});const canceled=assert.rejects(first,error=>error.code==='request_canceled');
 const peers=Promise.all([provider.chat({body}),provider.chat({body}),provider.image({body:{model:'codex/image-generation',prompt:'A red dot'}})]);peers.catch(()=>{});
 const deadline=Date.now()+10000;
 while(upstream.state.pending.length<4){if(Date.now()>deadline)throw Error('Native runtime serialized parallel turns');await new Promise(resolve=>setTimeout(resolve,10));}
 const active=await provider.status();assert.equal(active.inFlight,4);assert.equal(active.textInFlight,3);assert.equal(active.imageInFlight,1);
 await assert.rejects(provider.chat({body}),error=>error.status===429&&error.code==='codex_concurrency_limit');
 await assert.rejects(provider.image({body:{model:'codex/image-generation',prompt:'A red dot'}}),error=>error.code==='codex_image_concurrency_limit');
 cancel.abort();await canceled;
 upstream.state.holdResponses=false;for(const release of upstream.state.pending.splice(0))release();
 const [text,secondText,image]=await peers;assert.equal(text.text,'Hello');assert.equal(secondText.text,'Hello');assert.equal(image.data[0].b64_json,png);
 assert.equal((await provider.status()).inFlight,0);
 assert.deepEqual(upstream.state.externalConnections,[]);
});

test('official Codex multi-account pool isolates native homes, quotas and simultaneous turns',{skip:process.env.KLEE_CODEX_PROTOCOL_TEST!=='1',timeout:30000},async t=>{
 const base=await mkdtemp(join(tmpdir(),'klee-native-accounts-')),home=join(base,'Gateway-Chat/data/Gateway/codex');await mkdir(home,{recursive:true});
 const ids=['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222'];
 await writeFile(join(home,'accounts.json'),JSON.stringify({version:1,accounts:ids.map(uid=>({uid,enabled:true}))}));
 const upstreams=[],homes=[];
 for(let i=0;i<2;i++){
  const folder=join(base,'fake-upstream-'+i);await mkdir(folder);upstreams.push(await codexUpstream(folder,{email:'account'+i+'@offline.example',accountId:'offline-account-'+i,rateLimits:{primary:{usedPercent:i?80:20,windowDurationMins:300,resetsAt:2000000000+i}}}));
  const profile=join(home,'accounts',ids[i]);await mkdir(profile,{recursive:true});await writeFile(join(profile,'models_cache.json'),JSON.stringify({models:[offlineModel]}));
 }
 const pool=createCodexPool({base,providerFactory:options=>{
  const runtime=createCodexRuntime({...options,rpcFactory:upstreams[ids.indexOf(options.uid)].rpcFactory});homes.push(runtime.home);return createCodexProvider({textTransport:'app-server',...options,runtime,timeoutMs:15000});
 }});
 t.after(async()=>{await pool.close();for(const upstream of upstreams)await upstream.close();await rm(base,{recursive:true,force:true});});
 const status=await pool.status();assert.equal(new Set(homes).size,2);assert.deepEqual(status.accounts.map(row=>row.quotaWindows.fiveHour.remainingPercent),[80,20]);
 for(const upstream of upstreams)upstream.state.holdResponses=true;
 const body={model:'codex/gpt-klee-probe',messages:[{role:'user',content:'hello'}]},controller=new AbortController(),selected=[];
 const first=pool.chat({body,signal:controller.signal,onAccount:row=>selected.push(row.uid)});const canceled=assert.rejects(first,error=>error.code==='request_canceled');
 const peers=Promise.all([pool.chat({body,onAccount:row=>selected.push(row.uid)}),pool.chat({body,onAccount:row=>selected.push(row.uid)})]);peers.catch(()=>{});
 const end=Date.now()+10000;while(upstreams.reduce((sum,upstream)=>sum+upstream.state.pending.length,0)<3){if(Date.now()>end)throw Error('Native accounts did not run concurrently');await new Promise(resolve=>setTimeout(resolve,10));}
 assert.deepEqual(selected,[ids[0],ids[1],ids[0]]);controller.abort();await canceled;
 for(const upstream of upstreams){upstream.state.holdResponses=false;for(const release of upstream.state.pending.splice(0))release();}
 assert.deepEqual((await peers).map(result=>result.text),['Hello','Hello']);assert.ok(upstreams.every(upstream=>!upstream.state.externalConnections.length));
});

test('official Codex runtime hands caller tools back and forwards tool results, inline images and output schemas',{skip:process.env.KLEE_CODEX_PROTOCOL_TEST!=='1',timeout:30000},async t=>{
 const base=await mkdtemp(join(tmpdir(),'klee-native-client-tool-')),upstream=await codexUpstream(base);
 const runtime=createCodexRuntime({base,rpcFactory:upstream.rpcFactory}),provider=createCodexProvider({textTransport:'app-server',base,runtime,timeoutMs:15000});
 t.after(async()=>{await provider.close();await upstream.close();await rm(base,{recursive:true,force:true});});
 await mkdir(runtime.home,{recursive:true});await writeFile(join(runtime.home,'models_cache.json'),JSON.stringify({models:[offlineModel]}));
 const tool={type:'function',function:{name:'lookup',description:'Look up an offline fixture value',parameters:{type:'object',properties:{key:{type:'string'}},required:['key'],additionalProperties:false}}};
 const effectiveConfig=await runtime.request('config/read',{includeLayers:false});
 t.diagnostic('Native config skills.include_instructions is false: '+(effectiveConfig.config?.skills?.include_instructions===false));
 const first={model:'codex/gpt-klee-probe',tools:[tool],messages:[{role:'user',content:'Look up the demo fixture value'}]};
 upstream.state.mode='client-tool';
 const handedOff=await provider.chat({body:first});
 assert.equal(handedOff.finishReason,'tool_calls');assert.equal(handedOff.text,'');
 assert.equal(handedOff.toolCalls.length,1);assert.equal(handedOff.toolCalls[0].function.name,'lookup');
 assert.deepEqual(JSON.parse(handedOff.toolCalls[0].function.arguments),{key:'demo'});
 assert.ok(upstream.state.tools.some(tools=>tools.includes('functions.lookup')),JSON.stringify(upstream.state.tools));
 const nativeTool=upstream.state.requests[0].input.filter(item=>item.type==='additional_tools').flatMap(item=>item.tools).flatMap(tool=>tool.type==='namespace'?tool.tools:[tool]).find(tool=>tool.name==='lookup');
 assert.deepEqual(nativeTool.parameters,tool.function.parameters);
 upstream.state.mode='text';
 const resumed=await provider.chat({body:{...first,messages:[...first.messages,
  {role:'assistant',content:null,tool_calls:handedOff.toolCalls},
  {role:'tool',tool_call_id:handedOff.toolCalls[0].id,content:'{"value":42}'},
 ]}});
 assert.equal(resumed.text,'Hello');assert.equal(resumed.finishReason,'stop');
 const resumedInput=upstream.state.inputs.at(-1);
 assert.ok(resumedInput.some(item=>item.type==='function_call'&&item.call_id===handedOff.toolCalls[0].id&&item.name==='lookup'));
 assert.ok(resumedInput.some(item=>item.type==='function_call_output'&&item.call_id===handedOff.toolCalls[0].id&&item.output==='{"value":42}'));
 // A CRC-valid 2x2 RGBA fixture is required by the native image decoder.
 const inputPng='iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII=';
 const imageUrl='data:image/png;base64,'+inputPng,schema={type:'object',properties:{answer:{type:'string'}},required:['answer'],additionalProperties:false};
 const answer=await provider.chat({body:{model:first.model,messages:[{role:'user',content:[{type:'text',text:'Describe this offline image'},{type:'image_url',image_url:{url:imageUrl,detail:'high'}}]}],reasoning:{summary:'concise'},response_format:{type:'json_schema',json_schema:{name:'answer',schema,strict:true}}}});
 assert.equal(answer.text,'Hello');
 const imageRequest=upstream.state.requests.at(-1);
 assert.ok(imageRequest.input.some(item=>item.type==='message'&&item.content?.some(part=>part.type==='input_image'&&part.image_url===imageUrl)));
 assert.deepEqual(imageRequest.text?.format?.schema,schema);
 assert.equal(imageRequest.reasoning?.summary,'concise');
 assert.equal(imageRequest.reasoning?.effort,'low','The fixture model chooses its own advertised default; the caller did not set effort');
 const hostInstructions=upstream.state.requests.flatMap(request=>request.input||[]).flatMap(item=>item.content||[]).filter(part=>part.type==='input_text').map(part=>part.text).join('\n');
 assert.equal(/[\\/]\.agents[\\/]skills/.test(hostInstructions),false,'Personal skill inventory must not enter the model context');
 t.diagnostic('Native usage: '+JSON.stringify({handoff:handedOff.usage??null,resumed:resumed.usage??null,image:answer.usage??null}));
 t.diagnostic('Native handoff outputs: '+JSON.stringify(upstream.state.outputs));
 assert.ok(upstream.state.tools.every(tools=>tools.every(name=>[...inputTools,'functions.lookup'].includes(name))));
 assert.equal(upstream.state.imageRequests,0);assert.deepEqual(upstream.state.externalConnections,[]);
});

test('official Codex runtime collects delayed parallel caller tools before the model usage boundary',{skip:process.env.KLEE_CODEX_PROTOCOL_TEST!=='1',timeout:30000},async t=>{
 const base=await mkdtemp(join(tmpdir(),'klee-native-tool-batch-')),upstream=await codexUpstream(base);
 const runtime=createCodexRuntime({base,rpcFactory:upstream.rpcFactory}),provider=createCodexProvider({textTransport:'app-server',base,runtime,timeoutMs:15000});
 t.after(async()=>{await provider.close();await upstream.close();await rm(base,{recursive:true,force:true});});
 await mkdir(runtime.home,{recursive:true});await writeFile(join(runtime.home,'models_cache.json'),JSON.stringify({models:[offlineModel]}));
 const events=[];
 t.after(runtime.subscribe(message=>{if(message.method==='thread/tokenUsage/updated')events.push('usage');}));
 const body={model:'codex/gpt-klee-probe',tools:[{type:'function',function:{name:'lookup',description:'Offline lookup',parameters:{type:'object',properties:{key:{type:'string'}},required:['key'],additionalProperties:false}}}],messages:[{role:'user',content:'Look up both values'}]};
 upstream.state.mode='client-tool-parallel';
 const result=await provider.chat({body,onToolCall:call=>events.push(JSON.parse(call.function.arguments).key)});
 assert.equal(result.finishReason,'tool_calls');
 assert.equal(result.toolCalls.length,2);assert.equal(new Set(result.toolCalls.map(call=>call.id)).size,2);
 assert.deepEqual(result.toolCalls.map(call=>JSON.parse(call.function.arguments)),[{key:'first'},{key:'second'}]);
 assert.deepEqual(events.slice(0,3),['first','second','usage']);
 assert.deepEqual(result.usage,{prompt_tokens:7,completion_tokens:2,total_tokens:9});
 upstream.state.mode='text';
 const resumed=await provider.chat({body:{...body,messages:[...body.messages,{role:'assistant',content:null,tool_calls:result.toolCalls},
  ...result.toolCalls.map((call,index)=>({role:'tool',tool_call_id:call.id,content:JSON.stringify({value:index+1})})),
 ]}});
 assert.equal(resumed.text,'Hello');
 const outputs=upstream.state.inputs.at(-1).filter(item=>item.type==='function_call_output');
 assert.deepEqual(outputs.map(item=>({callId:item.call_id,output:item.output})),[
  {callId:result.toolCalls[0].id,output:'{"value":1}'},{callId:result.toolCalls[1].id,output:'{"value":2}'},
 ]);
 assert.ok(upstream.state.tools.every(tools=>tools.every(name=>[...inputTools,'functions.lookup'].includes(name))));
 assert.deepEqual(upstream.state.externalConnections,[]);
});
