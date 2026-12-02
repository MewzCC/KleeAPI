import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir,writeFile} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {createCodexRuntime} from '../klee-api/Klee-codex-web/runtime.mjs';import {createCodexProvider} from '../klee-api/Klee-codex-web/provider.mjs';
import {codexUpstream,offlineModel} from './fixtures/codex-upstream.mjs';import {png} from './fixtures/codex-provider.mjs';

test('official Codex runtime: text/image tools, image bytes, local path rejection and unavailable command handler',{skip:process.env.KLEE_CODEX_PROTOCOL_TEST!=='1',timeout:30000},async t=>{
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
 assert.deepEqual(upstream.state.externalConnections,[]);
});
