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

function invalidTool() {
  return new ApiError('工具调用缺少名称或完整的 JSON 对象参数', 502, 'incomplete_tool_call');
}

export function checkTool(name, args) {
  if (typeof name !== 'string' || !name.trim() || typeof args !== 'string') throw invalidTool();
  let parsed;
  try { parsed = JSON.parse(args); } catch { throw invalidTool(); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalidTool();
}

// Tool arguments are private and exist only until the current attempt ends.
export function completionGuard(diagnostics) {
  const tools = new Map();
  let size = 0;
  function append(key, fn) {
    diagnostics.toolStarted = true;
    const tool = tools.get(key) ?? { name: '', args: '' };
    for (const [field, value] of [['name', fn?.name], ['args', fn?.arguments]]) {
      if (value == null) continue;
      if (typeof value !== 'string' || (size += value.length) > 4 * 1024 * 1024) throw invalidTool();
      tool[field] += value;
    }
    tools.set(key, tool);
    if (tools.size > 128) throw invalidTool();
  }
  function validate() {
    for (const tool of tools.values()) checkTool(tool.name, tool.args);
    if (tools.size) diagnostics.toolsValidated = true;
  }
  return {
    observe(data) {
      diagnostics.frames++;
      if (!Array.isArray(data.choices)) return;
      for (const [i, choice] of data.choices.entries()) {
        const value = choice?.delta ?? choice?.message;
        const index = choice?.index ?? i;
        if (value?.reasoning_content) diagnostics.reasoning = true;
        if (typeof value?.content === 'string' ? value.content.trim() : value?.content?.length) diagnostics.content = true;
        if (value?.refusal) diagnostics.content = true;
        if (value?.tool_calls != null && !Array.isArray(value.tool_calls)) {
          diagnostics.toolStarted = true;
          throw new ApiError('平台工具调用过多或格式无效',502,'invalid_upstream_response');
        }
        if (Array.isArray(value?.tool_calls)) {
          for (const [j, call] of value.tool_calls.entries()) append(index + ':' + (call?.index ?? j), call?.function);
        }
        const legacy = value?.function_call;
        if (legacy?.name || legacy?.arguments) append(index + ':legacy', legacy);
        if (choice?.finish_reason) {
          const reason = choice.finish_reason;
          diagnostics.finishReason = ['stop','length','content_filter','tool_calls','function_call'].includes(reason) ? reason : 'other';
          if (['tool_calls','function_call'].includes(reason) && !tools.size) throw invalidTool();
          if (tools.size && ['length','content_filter'].includes(reason)) throw invalidTool();
          validate();
        }
      }
    },
    validate,
  };
}
