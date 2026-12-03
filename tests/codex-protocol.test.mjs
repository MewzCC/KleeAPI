import {createCodexPool} from '../klee-api/Klee-codex-web/accounts.mjs';
import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir,writeFile} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {createCodexRuntime} from '../klee-api/Klee-codex-web/runtime.mjs';import {createCodexProvider} from '../klee-api/Klee-codex-web/provider.mjs';
import {codexUpstream,offlineModel} from './fixtures/codex-upstream.mjs';import {png} from './fixtures/codex-provider.mjs';

test('official Codex runtime: text/image tools, image bytes, local path rejection and unavailable command handler',{skip:process.env.KLEE_CODEX_PROTOCOL_TEST!=='1',timeout:60000},async t=>{
 const base=await mkdtemp(join(tmpdir(),'klee-codex-protocol-'));const upstream=await codexUpstream(base);
 const runtime=createCodexRuntime({base,rpcFactory:upstream.rpcFactory});const provider=createCodexProvider({base,runtime,timeoutMs:15000});
 t.after(async()=>{await provider.close();await upstream.close();await rm(base,{recursive:true,force:true});});
 await mkdir(runtime.home,{recursive:true});await writeFile(join(runtime.home,'models_cache.json'),JSON.stringify({models:[offlineModel]}));
 const body={model:'codex/gpt-klee-probe',messages:[{role:'system',content:'Be brief'},{role:'user',content:'hello'}]};
 assert.equal((await provider.chat({body})).text,'Hello');
 assert.deepEqual(upstream.state.tools.at(-1),['functions.request_user_input']);
 upstream.state.mode='image';
 let generated;try{generated=await provider.image({body:{model:'codex/image-generation',prompt:'A red dot'}});}catch(error){t.diagnostic(JSON.stringify(upstream.state));throw error;}
 assert.equal(generated.data[0].b64_json,png);
 assert.equal(upstream.state.imageRequests,1);
 assert.ok(upstream.state.tools.some(tools=>tools.includes('image_gen.imagegen')));
 assert.ok(upstream.state.tools.every(tools=>tools.every(name=>['functions.request_user_input','image_gen.imagegen'].includes(name))));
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
 const peers=Promise.all([provider.chat({body}),provider.image({body:{model:'codex/image-generation',prompt:'A red dot'}})]);peers.catch(()=>{});
 const deadline=Date.now()+10000;
 while(upstream.state.pending.length<3){if(Date.now()>deadline)throw Error('Native runtime serialized parallel turns');await new Promise(resolve=>setTimeout(resolve,10));}
 assert.equal((await provider.status()).inFlight,3);
 await assert.rejects(provider.chat({body}),error=>error.status===429&&error.code==='codex_concurrency_limit');
 cancel.abort();await canceled;
 upstream.state.holdResponses=false;for(const release of upstream.state.pending.splice(0))release();
 const [text,image]=await peers;assert.equal(text.text,'Hello');assert.equal(image.data[0].b64_json,png);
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
  const runtime=createCodexRuntime({...options,rpcFactory:upstreams[ids.indexOf(options.uid)].rpcFactory});homes.push(runtime.home);return createCodexProvider({...options,runtime,timeoutMs:15000});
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
