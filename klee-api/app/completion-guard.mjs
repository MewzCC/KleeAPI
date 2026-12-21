import { createHash } from 'node:crypto';
import { ApiError } from './http.mjs';

export const maxEmptyRetries = 3;

// Store only a digest and the successful candidate. Never forward the derived key.
export function createAffinity() {
  const entries = new Map();
  return (req, body) => {
    const headers = req.headers ?? {};
    const explicit = [headers['x-session-id'], headers['x-conversation-id'], headers.session_id,
      body.session_id, body.conversation_id, body.metadata?.session_id, body.prompt_cache_key]
      .find(v => typeof v === 'string' && v.trim() && v.length <= 512);
    const messages = body.messages ?? body.input;
    const first = typeof messages === 'string' ? {content:messages} :
      Array.isArray(messages) && messages.find(m => m?.role === 'user');
    if (!explicit && !first?.content) return {};
    const key = createHash('sha256').update(JSON.stringify([body.model, body.user, explicit, explicit ? null : first.content])).digest('hex');
    const previous = entries.get(key);
    const followup = explicit || Array.isArray(messages) && messages.some(m => ['assistant','tool'].includes(m?.role) || m?.type === 'function_call_output');
    return {
      preferred: followup && previous?.expires > Date.now() ? previous.id : undefined,
      remember(id) {
        entries.delete(key);
        if (entries.size >= 4096) entries.delete(entries.keys().next().value);
        entries.set(key, { id, expires: Date.now() + 30 * 60 * 1000 });
      },
    };
  };
}

export const toolIssues = ['invalid_arguments','identity_conflict','missing_name','missing_call','limit','upstream_truncated','stream_interrupted'];

export function invalidTool(issue = 'invalid_arguments') {
  const error = new ApiError('工具调用缺少名称或完整的 JSON 对象参数', 502, 'incomplete_tool_call');
  error.toolIssue = toolIssues.includes(issue) ? issue : 'invalid_arguments';
  return error;
}

export function checkTool(name, args) {
  if (typeof name !== 'string' || !name.trim()) throw invalidTool('missing_name');
  if (typeof args !== 'string') throw invalidTool();
  let parsed;
  try { parsed = JSON.parse(args); } catch { throw invalidTool(); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalidTool();
}

// A cumulative snapshot repeats the object prefix. Ordinary fragments (including
// repeated characters inside strings) must be appended verbatim.
export function mergeArguments(previous, next) {
  if (!previous || !next.trimStart().startsWith('{')) return previous + next;
  if (next.startsWith(previous)) return next;
  // A complete object can be superseded by a complete revised snapshot.
  // An unfinished outer object can instead be followed by a nested object.
  if (previous.trimEnd().endsWith('}') && next.trimEnd().endsWith('}')) {
    try {
      JSON.parse(previous);
      JSON.parse(next);
      return next;
    } catch { /* Keep fragments for final validation. */ }
  }
  return previous + next;
}

export function completionGuard(diagnostics) {
  const choices = new Map();
  let size = 0, count = 0;
  function append(state, call, position, batch, legacy = false) {
    diagnostics.toolStarted = true;
    const id = call?.id ?? '';
    const explicit = call?.index;
    if (typeof id !== 'string' || id.length > 1024 || (explicit != null &&
        (!Number.isInteger(explicit) || explicit < 0 || explicit >= 128))) throw invalidTool('identity_conflict');
    const known = id ? state.ids.get(id) : undefined;
    let index = legacy ? -1 : explicit ?? known?.index ?? position;
    if (known && explicit != null && known.index !== explicit) throw invalidTool('identity_conflict');
    if (!legacy && !id && explicit == null && batch === 1 && state.tools.size) {
      if (state.tools.size > 1) throw invalidTool('identity_conflict');
      index = state.tools.keys().next().value;
    }
    let tool = state.tools.get(index);
    if (id && tool?.id && tool.id !== id) {
      if (explicit != null) throw invalidTool('identity_conflict');
      while (state.tools.has(index)) index++;
      tool = undefined;
    }
    if (!tool) {
      if (++count > 128 || index >= 128) throw invalidTool('limit');
      tool = { index, id: '', name: '', args: '' };
      state.tools.set(index, tool);
    }
    if (id) { tool.id = id; state.ids.set(id, tool); }
    const fn = call?.function;
    if (call?.type && call.type !== 'function') throw invalidTool('identity_conflict');
    for (const [field, value] of [['name', fn?.name], ['args', fn?.arguments]]) {
      if (value == null) continue;
      if (typeof value !== 'string') throw invalidTool();
      if ((size += value.length) > 4 * 1024 * 1024) throw invalidTool('limit');
      if (field === 'args') tool.args = mergeArguments(tool.args, value);
      else if (value !== tool.name) tool.name = value.startsWith(tool.name) ? value : tool.name + value;
    }
  }
  function validate(document) {
    for (const state of choices.values()) {
      if (['tool_calls','function_call'].includes(state.reason) && !state.tools.size) throw invalidTool('missing_call');
      if (state.tools.size && ['length','content_filter'].includes(state.reason)) throw invalidTool('upstream_truncated');
      for (const tool of state.tools.values()) checkTool(tool.name, tool.args);
    }
    if (!count) return;
    diagnostics.toolsValidated = true;
    // A JSON message can contain repeated snapshots of the same call too.
    for (const [i, choice] of (document?.choices ?? []).entries()) {
      const message = choice.message;
      if (!message?.tool_calls?.length) continue;
      const calls = result(choice.index ?? i).tool_calls;
      if (calls?.length !== message.tool_calls.length) message.tool_calls = calls;
    }
  }
  function result(index = 0) {
    const delta = {};
    for (const tool of choices.get(index)?.tools.values() ?? []) {
      const fn = { name: tool.name, arguments: tool.args };
      if (tool.index === -1) delta.function_call = fn;
      else (delta.tool_calls ??= []).push({index:tool.index,id:tool.id || 'call-'+tool.index,type:'function',function:fn});
    }
    delta.tool_calls?.sort((a,b) => a.index - b.index);
    return delta;
  }
  return {
    result, validate,
    get pending() { return count > 0; },
    indexes() { return [...choices.keys()].filter(index => choices.get(index).tools.size); },
    observe(data) {
      diagnostics.frames++;
      if (!Array.isArray(data.choices)) return;
      for (const [i, choice] of data.choices.entries()) {
        const value = choice?.delta ?? choice?.message;
        const index = choice?.index ?? i;
        if (!choices.has(index)) {
          if (choices.size >= 128) throw invalidTool('limit');
          choices.set(index,{tools:new Map(), ids:new Map()});
        }
        const state = choices.get(index);
        if (value?.reasoning_content) diagnostics.reasoning = true;
        if (typeof value?.content === 'string' ? value.content.trim() : value?.content?.length) diagnostics.content = true;
        if (value?.refusal) diagnostics.content = true;
        if (value?.tool_calls != null && !Array.isArray(value.tool_calls)) {
          diagnostics.toolStarted = true;
          throw new ApiError('平台工具调用过多或格式无效',502,'invalid_upstream_response');
        }
        for (const [j, call] of (value?.tool_calls ?? []).entries()) append(state,call,j,value.tool_calls.length);
        const legacy = value?.function_call;
        if (legacy?.name || legacy?.arguments) append(state,{function:legacy},0,1,true);
        if (choice?.finish_reason) {
          const reason = choice.finish_reason;
          state.reason = diagnostics.finishReason = ['stop','length','content_filter','tool_calls','function_call'].includes(reason) ? reason : 'other';
        }
      }
    },
  };
}
