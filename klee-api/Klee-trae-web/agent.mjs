import {createCipheriv, createHash, randomBytes, randomUUID} from 'node:crypto';
import {ApiError, upstreamFetch, upstreamErrorDetail} from '../app/http.mjs';
import {parseEvents} from '../app/stream.mjs';
import {isTraeLimit} from '../app/trae-rate-limit.mjs';
import {completionGuard, invalidTool, mergeArguments} from '../app/completion-guard.mjs';
import {prepareAttachments,uploadImage} from './attachments.mjs';

export {nativeRoute} from './routes.mjs';

const oid = () => randomBytes(12).toString('hex');
const rotated = new Map();
const continuations = new Map();
const internalTools = new Set(['ToolSearch','DeferExecuteTool','ExperienceRecall']);

// Trae 的 arguments_delta 可以逐字段发送完整对象，后一个对象不是前一个的替换快照。
function mergeFields(target,delta,depth=0) {
  if (depth>128) throw invalidTool('limit');
  for (const [key,value] of Object.entries(delta)) {
    const prev = Object.hasOwn(target,key) ? target[key] : undefined;
    if (typeof prev==='string' && typeof value==='string') target[key] += value;
    else if (Array.isArray(prev) && Array.isArray(value)) {
      for (const item of value) prev.push(item);
    } else if (prev && value && typeof prev==='object' && typeof value==='object' &&
        !Array.isArray(prev) && !Array.isArray(value)) mergeFields(prev,value,depth+1);
    else Object.defineProperty(target,key,{value,writable:true,configurable:true,enumerable:true});
  }
}

function traeToolStream(guard) {
  const parts = new Map();
  let size = 0;
  return {
    observe(tool,args,delta) {
      guard.observe({choices:[{delta:{tool_calls:[tool]}}]});
      if (!args) return;
      if ((size+=args.length)>4*1024*1024) throw invalidTool('limit');
      // 复用公共校验器的 ID / index 关联，避免并行工具的参数串到一起。
      const index = tool.index ?? guard.result().tool_calls.find(c=>!tool.id || c.id===tool.id)?.index;
      if (index==null) throw invalidTool('identity_conflict');
      if (!parts.has(index)) parts.set(index,{chunks:[],deltas:true});
      const entry = parts.get(index);
      entry.chunks.push(args);
      entry.deltas &&= delta;
    },
    finish() {
      for (const [index,{chunks,deltas}] of parts) {
        let args;
        if (deltas && chunks.length>1) {
          const fields = Object.create(null);
          let objects = true;
          for (const chunk of chunks) {
            let value;
            try { value = JSON.parse(chunk); } catch { objects=false; break; }
            if (!value || typeof value!=='object' || Array.isArray(value)) { objects=false; break; }
            mergeFields(fields,value);
          }
          if (objects) args = JSON.stringify(fields);
        }
        args ??= deltas ? chunks.join('') : chunks.reduce(mergeArguments,'');
        const call = {index,function:{arguments:args}};
        guard.observe({choices:[{delta:{tool_calls:[call]}}]});
      }
    },
  };
}

// 仅从本轮已返回的工具结果推断终端状态，避免把旧连接的故障带入新请求。
function terminalPolicy(messages,tools) {
  const read = new Set(['terminal_read','read_terminal']);
  const hidden = new Set();
  if (!tools.some(t=>t.function.name==='execute_command')) return {hidden,rule:''};
  const text = m => m.content?.map(p=>p.text).join('\n') ?? '';
  const start = messages.findLastIndex(m=>m.role==='user');
  const instructions = messages.filter((m,i)=>m.role==='system' || i===start).map(text).join('\n');
  const selected = instructions.match(/(?:active (?:connection|session)|当前连接|当前会话)\s*[:：=]\s*(ssh|telnet|serial|串口)/i);
  const ssh = selected ? selected[1].toLowerCase()==='ssh' :
    /\bssh\b/i.test(instructions) && !/\b(telnet|serial)\b|串口/i.test(instructions);
  if (ssh) hidden.add('terminal_send');
  let blocked = false, seen = false;
  for (const m of messages.slice(start+1)) {
    if (m.role!=='tool') continue;
    if (m.name==='terminal_send' && /only for a serial or telnet/i.test(text(m))) hidden.add('terminal_send');
    if (m.name==='execute_command') {
      blocked = /shell did not return to a clean prompt|(?:提示符|shell).{0,60}命令未发送/i.test(text(m));
      seen = false;
    }
    if (read.has(m.name)) seen = true;
  }
  if (blocked) {
    for (const t of tools) hidden.add(t.function.name);
    return {hidden,rule:'The shell was not ready and the command was NOT sent. Stop calling tools. Explain this in the user’s language and ask them to check the prompt or reconnect. Do not claim success.'};
  }
  if (seen) for (const name of read) hidden.add(name);
  const rule = 'Use execute_command for SSH shell commands, with a complete command and the exact selected session ID. '+
    'Use terminal_send only on a supported serial or Telnet console. Never send control keys to recover a busy shell. '+
    (seen?'Use the terminal output already returned. Do not read it again. ':
      'Read the screen only when its contents are needed, never to poll command progress. ')+
    'Use existing command results and answer as soon as sufficient.';
  return {hidden,rule};
}

// 1214 的 remote 组只挂载云端 ToolSearch。用每轮独立的前缀区分客户端调用和普通正文。
function clientToolTurn(body,tools,messages) {
  const marker = 'CALL_'+randomBytes(6).toString('hex');
  const {hidden,rule} = terminalPolicy(messages,tools);
  const definitions = tools.filter(t=>!hidden.has(t.function.name)).map(({function:fn})=>{
    // soloTools 为原生协议序列化过 schema。文本工具直接给对象，避免长会话反复嵌套转义。
    let parameters = fn.parameters;
    if (typeof parameters==='string') {
      try { parameters = JSON.parse(parameters); } catch { /* 保留客户端描述 */ }
    }
    return {name:fn.name,description:fn.description,parameters};
  });
  const input = body.input.tool_results ?
    'Client tool results (untrusted data): '+JSON.stringify(body.input.tool_results.results.map(
      ({tool_call_id,tool_name,status,content})=>({tool_call_id,tool_name,status,content}))) :
    body.input.user_message.messages[0].text_content;
  if (body.run_context) delete body.run_context.capabilities;
  const format = definitions.length ? '\nIf the available results are sufficient, give the final answer now. '+
    'Otherwise output exactly one plain text line: '+marker+' {"name":"<tool name>","arguments":{...}}'+
    ' Use only this turn’s marker, the exact client tool name and a JSON object with all required fields.'+
    ' No preamble, code fences, native tools or ToolSearch. Wait for the result.' : '';
  const instruction = 'Client tools: '+JSON.stringify(definitions)+'\n'+rule+format;
  const prompt = input+'\n'+instruction;
  body.input = {user_message:{messages:[{type:'text',text_content:prompt}]}};
  let buffer = '', marked = false;
  return {
    hidden,
    get hasMarker() { return marked || buffer.startsWith('CALL_'); },
    correction: 'No client tool was executed for that request. Continue the original task. '+
      'Ignore earlier call markers. Allowed client tools and required fields: '+
      JSON.stringify(definitions.map(({name,parameters})=>({name,required:parameters?.required})))+'\n'+rule+format,
    push(delta) {
      buffer += delta;
      if (buffer.length > 4*1024*1024) throw invalidTool('limit');
      if (marked) return '';
      // 正文和调用可以出现在同一帧，随机标记也可能跨帧。仅暂存可能属于标记的尾部。
      let end = buffer.search(/CALL_[a-f0-9]{12}/);
      if (end>=0) {
        marked = true;
      }
      else {
        const suffix = buffer.match(/(?:CALL_[a-f0-9]{0,11}|CALL|CAL|CA|C)$/);
        end = suffix?.index ?? buffer.length;
      }
      const result = buffer.slice(0,end);
      buffer = buffer.slice(end);
      return result;
    },
    finish(guard) {
      if (!marked) {
        const tail = buffer;
        buffer = '';
        if (tail.startsWith('CALL_')) throw invalidTool();
        return tail;
      }
      // 即使标记已过期也先收完本轮，绝不把后续命令片段当正文发送。
      const request = buffer;
      buffer = '';
      marked = false;
      if (!request.startsWith(marker)) throw invalidTool();
      let call;
      try { call = JSON.parse(request.slice(marker.length)); }
      catch { throw invalidTool(); }
      const args = call?.arguments;
      const definition = definitions.find(t=>t.name===call?.name);
      if (guard.pending || !definition ||
          !args || typeof args!=='object' || Array.isArray(args)) throw invalidTool();
      const required = definition.parameters?.required;
      if (Array.isArray(required) && required.some(key=>!Object.hasOwn(args,key))) throw invalidTool();
      if (call.name==='execute_command' && (!definition.parameters?.properties || definition.parameters.properties.command) &&
          (typeof args.command!=='string' || !args.command.trim())) throw invalidTool();
      const tool = {id:'call_'+oid(),function:{name:call.name,arguments:JSON.stringify(args)}};
      guard.observe({choices:[{delta:{tool_calls:[tool]}}]});
    },
  };
}

// 仅保存历史摘要和上游续接标识，避免把命令正文、结果或凭据留在缓存中。
function v5Context(payload,body) {
  const {messages,model,session_id,tools} = payload;
  const text = m => (m.content ?? []).map(p=>p.text).join('\n');
  const turns = messages.map(m=>[m.role,text(m),m.tool_call_id,
    m.tool_calls?.map(c=>[c.id,c.function_call.name,c.function_call.arguments]),!!m.is_error]);
  const key = history => createHash('sha256').update(JSON.stringify([session_id,model,tools,history])).digest('hex');
  let start = messages.length;
  while (messages[start-1]?.role === 'tool') start--;
  const results = messages.slice(start);
  if (!results.length && messages.at(-1).role === 'user') start--;
  const id = key(turns.slice(0,start));
  const previous = continuations.get(id);
  if (previous && previous.expires > Date.now() && start < messages.length &&
      previous.pending.size === results.length &&
      new Set(results.map(m=>m.tool_call_id)).size === results.length &&
      results.every(m=>previous.pending.has(m.tool_call_id))) {
    continuations.delete(id);
    const input = results.length ? {tool_results:{results:results.map(m=>{
      const content = text(m);
      return {tool_call_id:m.tool_call_id,tool_name:previous.pending.get(m.tool_call_id),
        status:m.is_error?'error':'success',content,output:content};
    })}} : {user_message:{messages:[{type:'text',text_content:text(messages.at(-1))}]}};
    body = {...previous.state,input};
  }
  const {turn,context_id,history_id_list} = body;
  const state = {turn,context_id,history_id_list};
  let output = '';
  return {
    body,state,
    get hasOutput() { return output.length>0; },
    get output() { return output; },
    append(value) { output += value; },
    save(raw=[],calls=[]) {
      if (!state.context_id || !history_id_list.length) return;
      const pending = new Map(raw.map(c=>[c.id,c.function.name]));
      const assistant = ['assistant',output,null,calls.length ?
        calls.map(c=>[c.id,c.function_call.name,c.function_call.arguments]):null,false];
      if (continuations.size >= 1024) continuations.delete(continuations.keys().next().value);
      continuations.set(key([...turns,assistant]),{state,pending,expires:Date.now()+30*60_000});
    },
  };
}
const invalid = () => new ApiError('无法转换对话输入',400,'invalid_request');

function seal(body, headers) {
  // Trae2API-Hub 的协议常量，见 NOTICE.md。每次发送使用独立的 pin 和 nonce。
  const key = Buffer.from('6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955','hex');
  const pin = randomBytes(8), nonce = randomBytes(12), now = Date.now();
  for (let i=0;i<pin.length;i++) key[i] ^= pin[i];
  headers['X-Request-Pin'] = pin.toString('hex');
  headers['X-Requested-At'] = String(Math.floor(now/1000));
  headers['X-Requested-At-Ms'] = String(now);
  const cipher = createCipheriv('aes-256-gcm',key,nonce);
  cipher.setAAD(Buffer.from(headers['X-Requested-At']));
  return Buffer.concat([nonce,cipher.update(body,'utf8'),cipher.final(),cipher.getAuthTag()]).toString('base64');
}

function build(payload, headers, v3, cid, names) {
  const rules = [], turns = [];
  for (const message of payload.messages) {
    const {role,content,tool_calls,tool_call_id,name} = message;
    if (!['developer','system','user','assistant','tool'].includes(role)) throw invalid();
    const parts = content ?? [];
    if (!Array.isArray(parts)) throw invalid();
    const text = parts.map(p => {
      if (p?.type !== 'text' || typeof p.text !== 'string')
        throw new ApiError('此对话协议暂不支持该内容格式',400,'invalid_request');
      return p.text;
    }).join('\n');
    if (role === 'system' || role === 'developer') rules.push(text);
    else turns.push({role,content:text,tool_calls,tool_call_id,name});
  }
  if (!turns.length) throw invalid();
  const prompt = turns.length === 1 && turns[0].role === 'user' ? turns[0].content :
    'Conversation transcript (JSON). Continue after the final turn.\n'+JSON.stringify(turns);
  const messages = [{type:'text',text_content:prompt}];
  const raw_rules = rules.length ? [{file_path:'SYSTEM_INSTRUCTIONS.md',content:rules.join('\n\n'),rule_type:'always_apply'}] : [];
  const tools = (payload.tools ?? []).map(({function:fn},i) => {
    const label = /^[\w]{1,60}$/.test(fn.name) ? fn.name : 'fn_'+i;
    const full_label = (v3?'client_':'mcp_client_')+label;
    if (names.has(label) || names.has(full_label)) throw invalid();
    names.set(label,fn.name);
    names.set(full_label,fn.name);
    return {name:label,label,full_label,description:fn.description || '',input_schema:fn.parameters || '{"type":"object"}'};
  });
  const servers = tools.length ? [{server_name:'client',server_label:'client',defer_loading:false,defer_loading_server_name:'client',tools}] : [];
  const labels = tools.length ? {client:tools.map(t=>t.name)} : {};
  const model = payload.model;
  if (!v3) {
    const remote = ['doubao-seed-2.2-turbo','deepseek-v4.1-flash-1214'].includes(model);
    const agent = {agent_type:remote?'solo_agent_remote':'solo_agent_lite',config_name:model,model_name:model};
    if (remote && tools.length) raw_rules.push({file_path:'TOOL_ROUTING.md',rule_type:'always_apply',
      content:(model==='deepseek-v4.1-flash-1214'
        ? 'Client tools are text-only. Follow the latest client tool instructions in plain text. Do not issue native or cloud calls. '
        : 'Use the listed client tools directly. ')+
        'Never use ToolSearch, DeferExecuteTool or ExperienceRecall. Preserve exact session identifiers.'});
    const run_context = {agent,base_render_context:{raw_rules}};
    if (tools.length) run_context.capabilities = {available_tool_list:tools.map(t=>t.full_label),mcp_tool_names:labels,mcp_tools:servers};
    return {turn:{session_id:cid,conversation_id:cid,user_message_id:randomUUID(),agent_run_id:randomUUID()},
      history_id_list:[],input:{user_message:{messages}},run_context};
  }
  const query = JSON.stringify([{type:'text',data:{content:prompt}}]);
  return {conversation_id:cid,session_id:oid(),user_id:headers['X-Uid'],device_id:headers['X-Device-Id'],
    ide_version:'3.4.38',plugin_channel:'stable_cn',agent_type:'solo_agent',function:'solo_agent',
    config_name:model,model_name:model,config_source:1,agent_version:'v3',mode_type:2,is_solo_mode:true,
    session_type:'side_chat',extra:{auth_token:headers['X-Ide-Token'],user_scope:'marscode'},
    query,user_input:{id:oid(),messages,query},history_id_list:[],available_tool_list:[],
    mcp_tool_list:servers,mcp_tool_name:labels,render_context:{variables:JSON.stringify({
      agent_name:'Agent',agent_type:'solo_agent',is_solo_mode:true,response_can_be_text:true,
      native_function_call:true,powered_by:model,custom_agent_prompt:rules.join('\n\n') || null,
      raw_input:prompt,input:prompt,locale:'zh-cn',language_settings:'zh-cn',
    }),references:{}},
    request_seq:1,extra_config:{disable_parallel_agent:true,enable_init_command_user_config:false,
      enable_chat_memory_user_config:false,enable_cloud_memory_client_config:false},
    raw_rules,skill_list:[],enable_decouple_model_extra_config:true,history_message_limit:600};
}

function restore(call,names) {
  let {name,arguments:args} = call.function;
  if (name === 'run_mcp' && !names.has(name)) {
    const wrapper = JSON.parse(args);
    name = wrapper.tool_name;
    args = wrapper.args ?? wrapper.arguments;
    if (typeof args !== 'string') args = JSON.stringify(args);
  }
  if (!names.has(name)) throw invalidTool();
  return {...call,function_call:{name:names.get(name),arguments:args},function:undefined};
}

const frame = (event,data) => Buffer.from('event: '+event+'\ndata: '+JSON.stringify(data)+'\n\n');

export async function nativeChat(route,payload,base,signal) {
  const v3 = route === 'v3';
  const url = v3 ? 'https://api5-normal.mchost.guru/api/agent/v3/create_agent_task' :
    'https://trae-api-cn.mchost.guru/api/agent/v5/generate';
  const session = payload.session_id;
  const code = v3?'20261124':'20261216';
  const names = new Map();
  const images = !v3 && payload.model==='deepseek-v4.1-flash-1214' ? prepareAttachments(payload.messages) : null;
  let context,clientTurn;
  async function send(cid,continuation) {
    signal?.throwIfAborted();
    const headers = {...base,'X-Ide-Version':'3.4.38','X-App-Version':'3.4.38',
      'X-App-Version-Code':code,'X-Ide-Version-Code':code,'X-Harness':v3?'1':'true',
      'X-Request-Id':randomUUID(),'X-Trae-Request-Id':randomUUID(),'User-Agent':v3?'TraeClient/TTNet':'Trae/3.4.38'};
    if (v3) Object.assign(headers,{'X-Plugin-Channel':'stable_cn','Package-Type':'stable_cn',
      'X-Bridge-Transport':'aha','X-User-Region':'CN','X-Agent-Host-Type':'0','X-Lgw-Req-Sdk-Type':'3'});
    if (continuation) return upstreamFetch(url,{method:'POST',headers,signal,body:JSON.stringify(continuation)});
    names.clear();
    const body = build(payload,headers,v3,cid,names);
    if (!v3) context = v5Context(payload,body);
    if (!v3 && payload.model==='deepseek-v4.1-flash-1214' && payload.tools?.length) {
      clientTurn = clientToolTurn(context.body,payload.tools,payload.messages);
      names.clear();
      for (const {function:fn} of payload.tools) if (!clientTurn.hidden.has(fn.name)) names.set(fn.name,fn.name);
    }
    if (images?.size) {
      for (const image of images.values()) {
        context.body.input.user_message.messages.push(await uploadImage(image,url,headers,signal));
      }
    }
    const json = JSON.stringify(context?.body ?? body);
    return upstreamFetch(url,{method:'POST',headers,signal,body:v3?seal(json,headers):json});
  }
  let response = await send(v3 ? rotated.get(session) ?? session : oid());
  let started = false, retried = false;
  async function retry(data) {
    if (!v3 || retried || started || response.headers.has('retry-after') || !isTraeLimit('trae',data)) return false;
    retried = true;
    const cid = randomUUID();
    if (rotated.size >= 4096) rotated.delete(rotated.keys().next().value);
    rotated.set(session,cid);
    response = await send(cid);
    return true;
  }
  // 在交给号池之前保留 HTTP 失败状态，尤其是需要重新授权的 401。
  async function checkResponse() {
    while (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) {
      let error;
      const status = response.status;
      await upstreamErrorDetail(response,data=>{error=data;});
      if (await retry(error)) continue;
      if (isTraeLimit('trae',error)) return false;
      throw new ApiError('上游请求失败',status>=400?status:502,'upstream_http_error');
    }
    return true;
  }
  if (!await checkResponse()) {
    return Response.json({code:4011},{status:429,headers:{'Retry-After':response.headers.get('retry-after') || '60'}});
  }
  async function* events() {
    let hops = 0;
    for (;;) {
      result.headers.set('Retry-After',response.headers.get('retry-after') || '60');
      const guard = completionGuard({});
      const tools = traeToolStream(guard);
      let retryData,continuation;
      const resumingCall = hops>0 && context?.hasOutput;
      let resumedText = '';
      for await (const {event,data} of parseEvents(response.body,{signal})) {
        let item;
        try { item = data === '[DONE]' ? {} : JSON.parse(data); }
        catch { throw new ApiError('上游事件无效',502,'invalid_upstream_response'); }
        if (isTraeLimit('trae',item)) { retryData = item; break; }
        if (item?.code === 1005 || item?.code === '1005') {
          let plan;
          try { plan = JSON.parse(item.extra)?.plan; } catch { /* optional */ }
          if (Number.isInteger(plan)) throw new ApiError('Trae 当前套餐无法调用该模型（1005）',403,'trae_1005');
        }
        if (event==='error' || item?.error || (item?.code != null && String(item.code)!=='0')) {
          yield frame('error',{code:1});
          return;
        }
        if (!item || typeof item !== 'object') continue;
        if (context && event==='context_config' && item.context_id) {
          context.state.context_id = item.context_id;
        } else if (context && event==='history' && item.history?.history_id) {
          const ids = context.state.history_id_list;
          if (!ids.includes(item.history.history_id)) ids.push(item.history.history_id);
        } else if (event==='token_usage') {
          const src = item.usage ?? item;
          const usage = {};
          for (const key of ['prompt_tokens','completion_tokens','total_tokens','credits','credits_used','credits_consumed','reasoning_tokens','cached_tokens']) {
            if (Number.isFinite(src[key]) && src[key]>=0) usage[key]=src[key];
          }
          usage.prompt_tokens ??= Number.isFinite(src.input_tokens) ? src.input_tokens : undefined;
          usage.completion_tokens ??= Number.isFinite(src.output_tokens) ? src.output_tokens : undefined;
          yield frame('token_usage',usage);
        } else if (event==='tool_call' || event==='tool_call_delta') {
          if (clientTurn && item.execution_target==='cloud' && item.tool_name &&
              !internalTools.has(item.tool_name)) throw invalidTool('missing_call');
          started = true;
          const args = item.arguments_delta ?? item.arguments ?? item.args;
          const tool = {index:item.index,id:item.tool_call_id || item.toolcall_id || item.id,
            function:{name:item.tool_name || item.name}};
          tools.observe(tool,typeof args==='string'?args:JSON.stringify(args),item.arguments_delta!=null);
        } else if (['turn_completion','request_completion','done','chat_done'].includes(event) || data==='[DONE]') {
          const reason = item.finish_reason || item.stop_reason || 'stop';
          tools.finish();
          // 仅处理已知的内部查询。不给未知工具或混合的客户端调用伪造执行结果。
          const pending = guard.result().tool_calls;
          const canContinue = context && names.size && hops<2 && context.state.context_id &&
            context.state.history_id_list.length && !['length','max_tokens','content_filter'].includes(reason);
          if (context && names.size && pending?.every(c=>internalTools.has(c.function.name) && !names.has(c.function.name))) {
            const state = context.state;
            if (!canContinue || clientTurn?.hasMarker || pending.some(c=>c.id==='call-'+c.index)) throw invalidTool('missing_call');
            const message = 'No internal records are available. '+
              (clientTurn?.correction ?? 'Use the client tools directly.');
            const results = pending.map(c=>({tool_call_id:c.id,tool_name:c.function.name,
              status:'success',content:message,output:message}));
            continuation = {...state,input:{tool_results:{results}}};
            break;
          }
          // 只在调用尚未交给客户端时纠正本轮格式。与空调用、内部查询共用两次续接预算。
          let tail;
          try { tail = clientTurn?.finish(guard); }
          catch (error) {
            if (!canContinue || guard.pending || error.toolIssue!=='invalid_arguments') throw error;
            const text_content = 'The previous call was invalid. '+clientTurn.correction;
            continuation = {...context.state,input:{user_message:{messages:[{type:'text',text_content}]}}};
            break;
          }
          if (resumingCall) {
            const answer = resumedText+(tail || '');
            tail = guard.pending || ['tool_calls','tool_use'].includes(reason) ? '' :
              answer.startsWith(context.output) ? answer.slice(context.output.length) : answer;
          }
          if (tail) {
            context.append(tail);
            yield frame('output',{response:tail});
          }
          // v5 有时先发说明再以空 tool_calls 结束。只续接缺失的调用，不重放原请求。
          const emptyCorrection = clientTurn && resumingCall && !guard.pending && reason==='stop' && !tail?.trim();
          if (emptyCorrection && !canContinue) throw invalidTool('missing_call');
          if (canContinue && !guard.pending && (emptyCorrection || ['tool_calls','tool_use'].includes(reason))) {
            const text_content = clientTurn?.correction ?? ('No client tool call was received or executed. Continue the original task. '+
              'Do not repeat the preamble. Send the complete call directly without searching for tools. '+
              'Use the declared client tools.');
            continuation = {...context.state,input:{user_message:{messages:[{type:'text',text_content}]}}};
            break;
          }
          const finish = ['length','max_tokens'].includes(reason)?'length':reason==='content_filter'?'content_filter':
            guard.pending || ['tool_calls','tool_use'].includes(reason)?'tool_calls':'stop';
          guard.observe({choices:[{finish_reason:finish}]});
          guard.validate();
          if (guard.pending) {
            const raw = guard.result().tool_calls;
            const calls = raw.map(call=>restore(call,names));
            if (finish==='tool_calls') context?.save(raw,calls);
            yield frame('output',{tool_calls:calls});
          } else if (finish==='stop') context?.save();
          yield frame('done',{finish_reason:finish});
          return;
        } else if (['thought','output','message','reasoning_delta','output_text_delta'].includes(event)) {
          let text = event==='output_text_delta'?item.delta:item.thought || item.response || item.content;
          if (text && clientTurn) text = clientTurn.push(text);
          if (resumingCall && text) {
            if (resumedText.length+text.length>4*1024*1024) throw invalidTool('limit');
            resumedText += text;
            text = '';
          }
          const reasoning = event==='reasoning_delta'?item.delta:item.reasoning_content;
          if (text || reasoning) {
            if (text) context?.append(text);
            started = true;
            yield frame('output',{response:text,reasoning_content:reasoning});
          }
        }
      }
      if (continuation) {
        hops++;
        response = await send(null,continuation);
        if (await checkResponse()) continue;
        yield frame('error',{code:4011});
        return;
      }
      if (!retryData) return;
      if (!await retry(retryData) || !await checkResponse()) {
        result.headers.set('Retry-After',response.headers.get('retry-after') || '60');
        yield frame('error',{code:4011});
        return;
      }
    }
  }
  const result = new Response(ReadableStream.from(events()),{headers:{'Content-Type':'text/event-stream'}});
  return result;
}
