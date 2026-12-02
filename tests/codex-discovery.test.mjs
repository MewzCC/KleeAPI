import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {resolveCodexExecutable} from '../klee-api/Klee-codex-web/runtime.mjs';

async function fixture(t){const root=await mkdtemp(join(tmpdir(),'klee-codex-discovery-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}
test('Codex discovery finds the installed Windows app when a double-click service has no Codex on PATH',async t=>{
 const root=await fixture(t),installed=join(root,'OpenAI.Codex_1.0_x64'),file=join(installed,'app','resources','codex.exe');
 await mkdir(join(file,'..'),{recursive:true});await writeFile(file,'fixture');
 assert.equal(await resolveCodexExecutable({env:{PATH:''},platform:'win32',registeredPackages:async()=>[installed]}),file);
});
test('Codex discovery keeps explicit and PATH choices ahead of registered app discovery',async t=>{
 const root=await fixture(t),file=join(root,'codex.exe');await writeFile(file,'fixture');
 let queries=0;const registeredPackages=async()=>{queries++;return [];};
 assert.equal(await resolveCodexExecutable({configured:file,env:{},platform:'win32',registeredPackages}),file);
 assert.equal(await resolveCodexExecutable({env:{PATH:root},platform:'win32',registeredPackages}),file);
 assert.equal(queries,0);
});
test('Codex discovery rejects nonexistent explicit paths and directories without silently switching runtimes',async t=>{
 const root=await fixture(t);let queries=0;const registeredPackages=async()=>{queries++;return [root];};
 for(const configured of [root,join(root,'missing.exe')])await assert.rejects(resolveCodexExecutable({configured,platform:'win32',registeredPackages}),e=>e.code==='codex_runtime_unavailable');
 assert.equal(queries,0);
});
test('Codex discovery reports a controlled unavailable result if app registration cannot be read',async()=>{
 await assert.rejects(resolveCodexExecutable({env:{PATH:''},platform:'win32',registeredPackages:async()=>{throw Error('private system error');}}),e=>e.code==='codex_runtime_unavailable'&&!e.message.includes('private system error'));
});
