import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {codexEnvironment,safeCatalog,assertIsolatedConfig,createCodexRuntime} from '../klee-api/Klee-codex-web/runtime.mjs';

test('Codex child cannot inherit API credentials, endpoint overrides or another CODEX_HOME',()=>{
  const env=codexEnvironment({PATH:'bin',OPENAI_API_KEY:'private',OPENAI_BASE_URL:'https://evil.example',CODEX_HOME:'other',CODEX_AUTH_TOKEN:'private',HTTP_PROXY:'http://localhost:99'},'local');
  assert.deepEqual(env,{PATH:'bin',HTTP_PROXY:'http://localhost:99',CODEX_HOME:'local'});
});
test('Codex catalog removes shell, patch and code-mode execution metadata without inventing model IDs',()=>{
  const input={models:[{slug:'gpt-test',shell_type:'unified_exec',apply_patch_tool_type:'freeform',tool_mode:'code_mode_only',experimental_supported_tools:['danger'],node_repl_disabled:false}]};
  const result=safeCatalog(input,'gpt-test');
  assert.equal(result.models[0].slug,'gpt-test');assert.equal(result.models[0].shell_type,'disabled');
  assert.equal(result.models[0].apply_patch_tool_type,null);assert.equal(result.models[0].tool_mode,'direct');
  assert.equal(result.models[0].node_repl_disabled,true);assert.deepEqual(result.models[0].experimental_supported_tools,[]);
  assert.equal(result.models[0].multi_agent_version,null);
  assert.equal(input.models[0].shell_type,'unified_exec');
  assert.throws(()=>safeCatalog(input,'unknown'),error=>error.code==='codex_model_unavailable');
});
for(const version of ['0.171.0-alpha.13','0.171.0-alpha.13.2','1.0.0'])test('Codex admits compatible runtime '+version+' based on effective isolation',async t=>{
 const base=await mkdtemp(join(tmpdir(),'klee-version-compat-'));let reads=0;
 const config={features:{shell_tool:false,unified_exec:false,code_mode_host:false,apps:false,plugins:false},mcp_servers:{},notify:[],project_doc_max_bytes:0,skills:{include_instructions:false}};
 const runtime=createCodexRuntime({base,executable:process.execPath,rpcFactory:()=>({
  start:async()=>({userAgent:`codex/${version} (Windows)`}),subscribe:()=>()=>{},close:async()=>{},
  request:async method=>{assert.equal(method,'config/read');reads++;return {config};},
 })});
 t.after(async()=>{await runtime.close();await rm(base,{recursive:true,force:true});});
 await mkdir(runtime.home,{recursive:true});await writeFile(join(runtime.home,'models_cache.json'),JSON.stringify({models:[{slug:'gpt-test',shell_type:'unified_exec'}]}));
 await runtime.prepare('gpt-test');assert.equal(reads,1,'Version differences never skip the effective configuration check');
 config.features.shell_tool=true;
 await assert.rejects(runtime.prepare('gpt-test'),error=>error.code==='codex_safety_unverified');
});
test('Codex refuses effective configuration that retains global MCP or notification commands',()=>{
 const config={features:{shell_tool:false,unified_exec:false,code_mode_host:false,apps:false,plugins:false},mcp_servers:{},notify:[],project_doc_max_bytes:0,skills:{include_instructions:false}};
 assert.doesNotThrow(()=>assertIsolatedConfig(config));
 assert.throws(()=>assertIsolatedConfig({...config,mcp_servers:{other:{command:'untrusted'}}}),e=>e.code==='codex_safety_unverified');
 assert.throws(()=>assertIsolatedConfig({...config,notify:['untrusted']}),e=>e.code==='codex_safety_unverified');
 assert.throws(()=>assertIsolatedConfig({...config,features:{...config.features,shell_tool:true}}),e=>e.code==='codex_safety_unverified');
 assert.throws(()=>assertIsolatedConfig({...config,skills:{include_instructions:true}}),e=>e.code==='codex_safety_unverified');
 assert.throws(()=>assertIsolatedConfig({...config,skills:undefined}),e=>e.code==='codex_safety_unverified');
});
