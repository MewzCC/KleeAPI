import {toolNamespaces} from '../app/responses-compat.mjs';
import {checkTool,invalidTool,mergeArguments} from '../app/completion-guard.mjs';
import {ApiError} from '../app/http.mjs';

const invalid = () => new ApiError('Codex Responses 响应无效或意外中断',502,'codex_invalid_response');
const limit = () => new ApiError('Codex Responses 输出过大',502,'codex_output_limit');
const pick = (value,keys) => Object.fromEntries(keys.filter(key => value?.[key] !== undefined).map(key => [key,value[key]]));

export function upstreamFailure(status,code = '') {
  if (status === 429 || /rate_limit|quota|usage_limit/.test(code)) return new ApiError('Codex 额度不足或请求受限',429,'codex_quota_exhausted');
  if (status === 401 || /invalid_token|unauthorized|token_expired/.test(code)) return new ApiError('ChatGPT 授权失效，请重新登录',401,'codex_login_required');
  if (status === 403 || code === 'permission_denied') return new ApiError('当前账号没有模型权限',403,'codex_permission_denied');
  if ([400,413,422].includes(status) || /invalid_request|context_length/.test(code)) return new ApiError('Codex 拒绝了请求参数，请检查模型和输入',400,'codex_invalid_request');
  return new ApiError('Codex Responses 上游请求失败',502,'codex_upstream_error');
}

async function* frames(response) {
  if (!response.body) throw invalid();
  const decoder = new TextDecoder();
  let buffer = '', total = 0;
  const json = response.headers.get('content-type')?.includes('application/json');
  function parse(frame) {
    const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    return data && data !== '[DONE]' ? JSON.parse(data) : null;
  }
  for await (const bytes of response.body) {
    total += bytes.byteLength;
    if (total > 64*1024*1024) throw limit();
    buffer += decoder.decode(bytes,{stream:true});
    if (json) continue;
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop();
    for (const block of blocks) {
      const event = parse(block);
      if (event) yield event;
    }
  }
  buffer += decoder.decode();
  if (json) {
    const value = JSON.parse(buffer);
    if (!['completed','incomplete','failed'].includes(value.status)) throw invalid();
    yield {type:'response.'+value.status,response:value};
  } else if (buffer.trim()) {
    const event = parse(buffer);
    if (event) yield event;
  }
}

function outputPart(part) {
  if (!['output_text','summary_text','refusal'].includes(part?.type)) throw invalid();
  const value = pick(part,['type','text','refusal']);
  if (part.type === 'output_text') value.annotations = [];
  return value;
}

function outputItem(item,request) {
  const value = pick(item,['type','id','status']);
  if (item?.type === 'message') {
    value.role = 'assistant';
    value.content = (item.content || []).map(outputPart);
    if (item.phase != null) value.phase = item.phase;
  } else if (item?.type === 'reasoning') {
    value.summary = (item.summary || []).map(outputPart);
    if (request.include?.includes('reasoning.encrypted_content') && typeof item.encrypted_content === 'string') value.encrypted_content = item.encrypted_content;
  } else if (item?.type === 'function_call') {
    if (request.tool_choice === 'none' || !request.tools.some(tool => tool.name === item.name)
        || typeof item.call_id !== 'string' || !item.call_id || typeof item.arguments !== 'string') throw invalid();
    Object.assign(value,pick(item,['call_id','name','arguments']),request[toolNamespaces]?.get(item.name));
  } else throw invalid();
  return value;
}

function usageOf(value) {
  const count = n => Number.isSafeInteger(n) && n >= 0;
  if (!value || ![value.input_tokens,value.output_tokens].every(count)) return;
  const usage = {input_tokens:value.input_tokens,output_tokens:value.output_tokens,
    total_tokens:count(value.total_tokens) ? value.total_tokens : value.input_tokens+value.output_tokens};
  if (count(value.input_tokens_details?.cached_tokens)) usage.input_tokens_details = {cached_tokens:value.input_tokens_details.cached_tokens};
  if (count(value.output_tokens_details?.reasoning_tokens)) usage.output_tokens_details = {reasoning_tokens:value.output_tokens_details.reasoning_tokens};
  return usage;
}

const eventTypes = new Set(['created','in_progress','output_item.added','output_item.done','content_part.added','content_part.done',
  'output_text.delta','output_text.done','reasoning_summary_part.added','reasoning_summary_part.done',
  'reasoning_summary_text.delta','reasoning_summary_text.done','function_call_arguments.delta','function_call_arguments.done',
  'refusal.delta','refusal.done','completed','incomplete'].map(name => 'response.'+name));

export async function readResponses(response,request,{signal,onEvent,onFirstOutput,onProgress,onDelta,onReasoning,onToolCall}) {
  const pending = [], items = new Map(), calls = new Set();
  const staged = new Map();
  let toolBytes = 0, nextSequence = 0;
  function stageTool(raw, event) {
    const index = raw.output_index ?? 0;
    if (!Number.isInteger(index) || index < 0 || index > 4096) throw invalidTool('identity_conflict');
    const entry = staged.get(index) ?? {args:''};
    const id = raw.item_id ?? event.item?.id;
    if ((entry.id && id && entry.id !== id) || (entry.item && event.item && entry.item.call_id !== event.item.call_id))
      throw invalidTool('identity_conflict');
    entry.id ??= id;
    if (event.item) entry.item = event.item;
    const value = event.item?.arguments ?? raw.arguments ?? raw.delta ?? '';
    if (typeof value !== 'string' || (toolBytes += value.length) > 4*1024*1024) throw invalidTool('limit');
    entry.args = raw.type.endsWith('.delta') ? mergeArguments(entry.args,value) : value || entry.args;
    staged.set(index,entry);
    if (staged.size > 128) throw invalidTool('limit');
    if (entry.item) items.set(index,{...entry.item,arguments:entry.args});
    onProgress?.();
  }
  let started = false, visible = '', summary = '', sequence = 0;
  const send = async event => {
    if (!onEvent) return;
    event.sequence_number = Math.max(nextSequence,event.sequence_number ?? 0);
    nextSequence = event.sequence_number+1;
    if (!started) {
      if (pending.length >= 256) throw limit();
      pending.push(event);
      return;
    }
    for (const frame of pending.splice(0)) await onEvent(frame);
    await onEvent(event);
  };
  function start() {
    if (started) return onProgress?.();
    started = true;
    onFirstOutput?.();
  }
  function tool(item) {
    if (calls.has(item.call_id)) return;
    if (calls.size >= 128 || Buffer.byteLength(item.arguments) > 1024*1024) throw limit();
    calls.add(item.call_id);
    onToolCall?.({id:item.call_id,type:'function',function:{name:item.name,arguments:item.arguments}});
  }
  try {
    for await (const raw of frames(response)) {
      signal.throwIfAborted();
      const {type} = raw;
      if (type === 'error' || type === 'response.failed' || raw.response?.error) {
        throw upstreamFailure(raw.status,raw.response?.error?.code || raw.error?.code || raw.code);
      }
      if (!eventTypes.has(type)) continue;
      const event = pick(raw,['type','item_id','output_index','content_index','summary_index','delta','text','arguments','name','refusal']);
      event.sequence_number = raw.sequence_number ?? sequence;
      sequence = event.sequence_number+1;
      if (raw.part) event.part = outputPart(raw.part);
      if (event.part?.text || event.part?.refusal || event.text || event.refusal) start();
      if (raw.item) {
        event.item = outputItem(raw.item,request);
        if (type === 'response.output_item.done') items.set(raw.output_index,event.item);
        if (event.item.type === 'function_call') {
          stageTool(raw,event);
          continue;
        } else if (event.item.content?.some(part => part.text || part.refusal) || event.item.summary?.some(part => part.text)) start();
      }
      if (type.startsWith('response.function_call_arguments.')) {
        stageTool(raw,event);
        continue;
      }
      if (type.endsWith('.delta') && raw.delta) {
        if (typeof raw.delta !== 'string') throw invalid();
        start();
        // Some streams send only deltas and usage in the terminal envelope.
        // Prefer authoritative output_item.done items when they arrive.
        const index = raw.output_index ?? 0;
        if (type === 'response.output_text.delta' || type === 'response.refusal.delta') {
          if (!items.has(index)) items.set(index,{type:'message',id:raw.item_id,role:'assistant',status:'completed',content:[]});
          const parts = items.get(index).content, partIndex = raw.content_index ?? 0;
          if (!parts || !Number.isSafeInteger(partIndex) || partIndex < 0 || partIndex > parts.length) throw invalid();
          if (type === 'response.output_text.delta') {
            const part = parts[partIndex] ??= {type:'output_text',text:'',annotations:[]};
            part.text += raw.delta;
          } else {
            const part = parts[partIndex] ??= {type:'refusal',refusal:''};
            part.refusal += raw.delta;
          }
        }
        if (type === 'response.reasoning_summary_text.delta') {
          summary += raw.delta;
          onReasoning?.(raw.delta);
        } else if (type === 'response.output_text.delta' || type === 'response.refusal.delta') {
          visible += raw.delta;
          onDelta?.(raw.delta);
        }
        if (visible.length > 4*1024*1024 || summary.length > 4*1024*1024) throw limit();
      }
      const terminal = type === 'response.completed' || type === 'response.incomplete';
      if (raw.response) {
        const data = raw.response;
        const output = data.output?.length ? data.output.map(item => outputItem(item,request))
          : [...items.entries()].sort(([a],[b])=>a-b).map(([,item])=>item);
        if (!terminal && output.some(item=>item.type==='function_call')) continue;
        event.response = {id:data.id,object:'response',created_at:data.created_at,model:'Klee/'+request.model,
          status:terminal ? type.slice(9) : 'in_progress',output,error:null,store:false,usage:usageOf(data.usage) ?? null,
          incomplete_details:data.incomplete_details ? pick(data.incomplete_details,['reason']) : null};
      }
      if (!terminal) {
        await send(event);
        continue;
      }
      if (!event.response) throw invalid();
      const {output,usage,status} = event.response;
      const text = output.flatMap(item => item.content || []).map(part => part.text || part.refusal).join('') || visible;
      const reasoning = output.flatMap(item => item.summary || []).map(part => part.text).join('') || summary;
      const functions = output.filter(item => item.type === 'function_call');
      if (status === 'incomplete' && (staged.size || functions.length)) throw invalidTool('upstream_truncated');
      for (const [index,entry] of staged) {
        const item = output[index];
        if (item?.type !== 'function_call' || (entry.id && item.id && entry.id !== item.id) ||
            (entry.item && entry.item.call_id !== item.call_id)) throw invalidTool('identity_conflict');
      }
      if (new Set(functions.map(item=>item.call_id)).size !== functions.length) throw invalidTool('identity_conflict');
      for (const item of functions) checkTool(item.name,item.arguments);
      if (!text.trim() && !functions.length && status === 'completed') throw new ApiError('Codex 未返回文本或工具调用',502,'codex_empty_response');
      start();
      // Publish a canonical sequence only after every call passed validation.
      for (const item of functions) {
        tool(item);
        if (!onEvent) continue;
        const ref = {output_index:output.indexOf(item),item_id:item.id};
        await send({type:'response.output_item.added',output_index:ref.output_index,item:{...item,status:'in_progress',arguments:''}});
        await send({type:'response.function_call_arguments.delta',...ref,delta:item.arguments});
        await send({type:'response.function_call_arguments.done',...ref,name:item.name,arguments:item.arguments});
        await send({type:'response.output_item.done',output_index:ref.output_index,item});
      }
      await send(event);
      return {response:event.response,text,reasoning,
        toolCalls:functions.map(item => ({id:item.call_id,type:'function',function:{name:item.name,arguments:item.arguments}})),
        finishReason:status === 'incomplete' ? (event.response.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length') : 'stop',
        usage:usage && {prompt_tokens:usage.input_tokens,completion_tokens:usage.output_tokens,total_tokens:usage.total_tokens,
          prompt_tokens_details:usage.input_tokens_details,completion_tokens_details:usage.output_tokens_details}};
    }
    if (staged.size) throw invalidTool('stream_interrupted');
    throw invalid();
  } catch (error) {
    signal.throwIfAborted();
    throw error instanceof ApiError ? error : invalid();
  }
}
