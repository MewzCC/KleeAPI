import {existsSync,readFileSync,mkdirSync,statSync} from 'node:fs';
import {join,delimiter,isAbsolute} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createCodexRpc,canceled} from './rpc.mjs';
import {ApiError} from '../app/http.mjs';
import {atomicWrite} from '../app/store.mjs';
import {defaultChatConcurrency,defaultImageConcurrency} from '../app/config.mjs';

// 兼容性以实际协议、模型元数据及生效的隔离配置为准，不按版本号拒绝运行时。
export function assertIsolatedConfig(config){
  if(!config||['shell_tool','unified_exec','code_mode_host','apps','plugins'].some(key=>config.features?.[key]!==false)||config.project_doc_max_bytes!==0||config.skills?.include_instructions!==false||Object.values(config.mcp_servers||{}).some(server=>server.enabled!==false)||(config.notify?.length||0)>0)throw new ApiError('运行时仍有全局工具、技能说明或命令配置，已停止模型请求',503,'codex_safety_unverified');
}
export function codexEnvironment(input,home) {
  return {...Object.fromEntries(Object.entries(input).filter(([key])=>! /^(OPENAI_|CODEX_)/i.test(key))),CODEX_HOME:home};
}
export function safeCatalog(input,model) {
  if(!Array.isArray(input?.models)||!input.models.some(entry=>entry.slug===model))throw new ApiError('此账号的运行时模型目录中没有该模型，请刷新目录',404,'codex_model_unavailable');
  return {models:input.models.map(entry=>({...entry,shell_type:'disabled',apply_patch_tool_type:null,tool_mode:'direct',experimental_supported_tools:[],node_repl_disabled:true,multi_agent_version:null,multi_agent_reasoning_effort:null}))};
}
const execute=promisify(execFile);
const executableFile=file=>{try{return statSync(file).isFile();}catch{return false;}};
async function registeredCodexPackages(env){
  const powershell=join(env.SystemRoot||env.WINDIR||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  const {stdout}=await execute(powershell,['-NoProfile','-NonInteractive','-Command','Get-AppxPackage -Name OpenAI.Codex | Select-Object -ExpandProperty InstallLocation'],{env,windowsHide:true,timeout:5000,maxBuffer:32768});
  return stdout.split(/\r?\n/).map(line=>line.trim()).filter(location=>isAbsolute(location));
}
export async function resolveCodexExecutable({configured,env=process.env,platform=process.platform,registeredPackages=()=>registeredCodexPackages(env)}={}) {
  if(configured){if(!isAbsolute(configured)||!executableFile(configured))throw new ApiError('配置的 Codex 运行时文件不可用，请检查运行时路径设置',503,'codex_runtime_unavailable');return configured;}
  for(const entry of (env.PATH||env.Path||'').split(delimiter)) {
    const directory=entry.trim().replace(/^"|"$/g,'');if(!directory)continue;
    const file=join(directory,platform==='win32'?'codex.exe':'codex');
    if(executableFile(file))return file;
  }
  if(platform==='win32'){
    let installations=[];try{installations=await registeredPackages();}catch{}
    for(const location of installations){const file=join(location,'app','resources','codex.exe');if(executableFile(file))return file;}
  }
  throw new ApiError('未检测到可用的 Codex 运行时，请安装官方 Codex 应用后刷新重试',503,'codex_runtime_unavailable');
}
export function createCodexRuntime({base,executable,home:accountHome,chatConcurrency=defaultChatConcurrency,imageConcurrency=defaultImageConcurrency,rpcFactory=createCodexRpc}={}) {
  const home=accountHome||join(base,'Gateway-Chat','data','Gateway','codex'),workspace=join(home,'workspace');
  const catalogFile=join(home,'safe-models.json');
  const listeners=new Set(),toolHandlers=new Set();let rpc,creating,preparing,unsubscribe,prepared=null,closed=false;
  async function make() {
    if(closed)throw new ApiError('Codex 接入已关闭',503,'codex_runtime_closed');
    if(rpc)return rpc;
    if(creating)return creating;
    creating=(async()=>{
    const file=await resolveCodexExecutable({configured:executable});
    if(closed)throw new ApiError('Codex 接入已关闭',503,'codex_runtime_closed');
    mkdirSync(workspace,{recursive:true,mode:0o700});
    const args=['app-server','--stdio','--strict-config','-c','model_provider="openai"','-c','analytics.enabled=false','-c','project_doc_max_bytes=0','-c','skills.include_instructions=false','-c','mcp_servers={}','-c','notify=[]','-c','web_search="disabled"','-c','approval_policy="never"','-c','sandbox_mode="read-only"'];
    for(const flag of ['shell_tool','unified_exec','shell_snapshot','code_mode_host','apps','plugins','remote_plugin','browser_use','browser_use_external','in_app_browser','computer_use','multi_agent','multi_agent_v2','skill_search','skill_mcp_dependency_install','hooks','memories','goals','workspace_dependencies','view_image','sleep_tool','tool_suggest'])args.push('--disable',flag);
    args.push('--enable','skip_host_skill_discovery','--enable','image_generation');
    if(prepared){
      const text=JSON.stringify(prepared);
      if(!existsSync(catalogFile)||readFileSync(catalogFile,'utf8')!==text)atomicWrite(catalogFile,text);
      args.push('-c','model_catalog_json='+JSON.stringify(catalogFile));
    }
    // 生成线程和取消/清理 RPC 均需余量，避免旧的 256 条待处理请求限制挡住文本或生图并发。
    const maxPending=chatConcurrency===0||imageConcurrency===0?0:Math.min(Number.MAX_SAFE_INTEGER,(chatConcurrency+imageConcurrency)*4+256);
    rpc=rpcFactory({executable:file,args,env:codexEnvironment(process.env,home),cwd:workspace,maxPending});
    rpc.onToolCall?.(async params=>{
      for(const handler of toolHandlers){const result=await handler(params);if(result!==undefined&&result!==null)return result;}
      return null;
    });
    unsubscribe=rpc.subscribe(message=>{for(const listener of listeners)listener(message);});return rpc;
    })();
    try{return await creating;}finally{creating=null;}
  }
  return {
    home,workspace,
    enabled:()=>existsSync(join(home,'integration.json')),
    enable(){mkdirSync(home,{recursive:true,mode:0o700});atomicWrite(join(home,'integration.json'),'{"enabled":true}\n');},
    async start(){return (await make()).start();},
    async request(...args){return (await make()).request(...args);},
    subscribe(listener){listeners.add(listener);return()=>listeners.delete(listener);},
    onToolCall(handler){toolHandlers.add(handler);return()=>toolHandlers.delete(handler);},
    async reset({catalog=false}={}){await preparing?.catch(()=>{});await creating?.catch(()=>{});unsubscribe?.();const previous=rpc;rpc=null;await previous?.close();if(catalog)prepared=null;},
    async prepare(model,signal) {
      const check=()=>{if(signal?.aborted)throw signal.reason instanceof ApiError?signal.reason:canceled();};check();
      if(!prepared&&!preparing)preparing=(async()=>{
        await (await make()).start();check();
        const cache=join(home,'models_cache.json');let input;
        try{if(statSync(cache).size>8*1024*1024)throw Error();input=JSON.parse(readFileSync(cache,'utf8'));}
        catch{throw new ApiError('尚未取得此账号的完整模型目录，请登录后刷新；为保证工具隔离，暂不提交模型请求',503,'codex_safety_unverified');}
        prepared=safeCatalog(input,model);atomicWrite(catalogFile,JSON.stringify(prepared));
        unsubscribe?.();const previous=rpc;rpc=null;await previous.close();
      })().finally(()=>{preparing=null});
      await preparing;check();
      // 一次运行时固定使用同一份安全目录，刷新元数据不能重启其他正在生成的线程。
      safeCatalog(prepared,model);
      check();await (await make()).start();check();
      assertIsolatedConfig((await (await make()).request('config/read',{includeLayers:false},{signal})).config);check();
    },
    async close(){closed=true;await preparing?.catch(()=>{});await creating?.catch(()=>{});unsubscribe?.();await rpc?.close();rpc=null;},
  };
}
