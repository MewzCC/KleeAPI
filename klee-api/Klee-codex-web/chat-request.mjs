import {ApiError} from '../app/http.mjs';

const maxTextBytes = 1024 * 1024;
const maxImageBytes = 8 * 1024 * 1024;
const bad = message => new ApiError(message, 400, 'codex_invalid_request');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Both Codex transports accept these compatibility fields without a hard cap. */
export function codexTokenLimits(body, names = ['max_tokens','max_completion_tokens']) {
  const ignored = [];
  for (const name of names) {
    if (!object(body) || !Object.hasOwn(body,name)) continue;
    const value = body[name];
    if (value != null && (!Number.isSafeInteger(value) || value <= 0)) throw bad(`${name} 必须是正整数或 null`);
    if (value != null) ignored.push(name);
  }
  return ignored;
}

function fields(value, allowed, label) {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) {
    throw bad(`${label} 含不支持的字段或格式`);
  }
}

function text(value, label, {empty = false, limit = maxTextBytes} = {}) {
  if (typeof value !== 'string' || (!empty && !value.trim()) || Buffer.byteLength(value) > limit) {
    throw bad(`${label} 需要有效文本且不能超过 ${limit} 字节`);
  }
  return value;
}

function name(value, label) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) throw bad(`${label} 格式无效`);
  return value;
}

// Only JSON data enters schemas/history; depth and node budgets also bound recursive validation.
function checkJson(value, depth = 0, budget = {nodes:0}, ancestors = new Set()) {
  if (++budget.nodes > 100000 || depth > 64) throw bad('请求 JSON 过大或嵌套过深');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value !== 'object' || ancestors.has(value) || (!Array.isArray(value) && ![Object.prototype,null].includes(Object.getPrototypeOf(value)))) throw bad('请求必须是有效 JSON 数据');
  ancestors.add(value);
  for (const entry of Object.values(value)) checkJson(entry, depth + 1, budget, ancestors);
  ancestors.delete(value);
}

const schemaKeys = ['type','title','description','default','examples','enum','const','$schema','$ref','$defs','definitions',
  'properties','required','additionalProperties','items','prefixItems','anyOf','oneOf','allOf','not',
  'minimum','maximum','exclusiveMinimum','exclusiveMaximum','multipleOf','minLength','maxLength','pattern','format',
  'minItems','maxItems','uniqueItems','minProperties','maxProperties'];
const schemaTypes = ['object','array','string','number','integer','boolean','null'];
// A dialect URI is descriptive only; never retrieve caller-supplied schemas.
const schemaDialects = new Set(['draft-07/schema','draft/2019-09/schema','draft/2020-12/schema']
  .flatMap(path => ['http','https'].flatMap(scheme => [`${scheme}://json-schema.org/${path}`,`${scheme}://json-schema.org/${path}#`])));

function checkSchema(schema, label) {
  if (!object(schema) || schema.type !== 'object') throw bad(`${label} 根节点必须为 object JSON Schema`);
  if (Buffer.byteLength(JSON.stringify(schema)) > 256 * 1024) throw bad(`${label} JSON Schema 过大`);
  const refs = [];
  const visit = (node, depth = 0) => {
    if (depth > 32) throw bad(`${label} JSON Schema 嵌套过深`);
    if (typeof node === 'boolean') return;
    fields(node, schemaKeys, `${label} JSON Schema`);
    if (node.$schema !== undefined && !schemaDialects.has(node.$schema)) throw bad(`${label} $schema 仅支持标准 draft-07、2019-09 或 2020-12 URI`);
    if (node.type !== undefined) {
      const types = Array.isArray(node.type) ? node.type : [node.type];
      if (!types.length || new Set(types).size !== types.length || types.some(type => !schemaTypes.includes(type))) throw bad(`${label} JSON Schema type 无效`);
    }
    for (const key of ['title','description','pattern','format','$ref']) if (node[key] !== undefined) text(node[key], `${label} ${key}`, {empty:key === 'description'});
    if (node.$ref !== undefined) {
      if (node.$ref !== '#' && !node.$ref.startsWith('#/')) throw bad(`${label} 仅支持本地 JSON Schema $ref`);
      refs.push(node.$ref);
    }
    if (node.pattern !== undefined) {
      try { new RegExp(node.pattern); } catch { throw bad(`${label} JSON Schema pattern 无效`); }
    }
    for (const key of ['minimum','maximum','exclusiveMinimum','exclusiveMaximum','multipleOf']) {
      if (node[key] !== undefined && (typeof node[key] !== 'number' || !Number.isFinite(node[key]) || (key === 'multipleOf' && node[key] <= 0))) throw bad(`${label} JSON Schema ${key} 无效`);
    }
    for (const key of ['minLength','maxLength','minItems','maxItems','minProperties','maxProperties']) {
      if (node[key] !== undefined && (!Number.isSafeInteger(node[key]) || node[key] < 0)) throw bad(`${label} JSON Schema ${key} 无效`);
    }
    for (const [min,max] of [['minimum','maximum'],['minLength','maxLength'],['minItems','maxItems'],['minProperties','maxProperties']]) {
      if (node[min] !== undefined && node[max] !== undefined && node[min] > node[max]) throw bad(`${label} JSON Schema 范围无效`);
    }
    if (node.uniqueItems !== undefined && typeof node.uniqueItems !== 'boolean') throw bad(`${label} JSON Schema uniqueItems 无效`);
    if (node.enum !== undefined && (!Array.isArray(node.enum) || !node.enum.length || new Set(node.enum.map(value => JSON.stringify(value))).size !== node.enum.length)) throw bad(`${label} JSON Schema enum 无效`);
    if (node.examples !== undefined && !Array.isArray(node.examples)) throw bad(`${label} JSON Schema examples 无效`);
    for (const key of ['properties','$defs','definitions']) if (node[key] !== undefined) {
      if (!object(node[key])) throw bad(`${label} JSON Schema ${key} 无效`);
      for (const child of Object.values(node[key])) visit(child, depth + 1);
    }
    if (node.required !== undefined && (!Array.isArray(node.required) || new Set(node.required).size !== node.required.length || node.required.some(key => typeof key !== 'string' || !Object.hasOwn(node.properties || {}, key)))) throw bad(`${label} JSON Schema required 无效`);
    for (const key of ['items','additionalProperties','not']) if (node[key] !== undefined) visit(node[key], depth + 1);
    for (const key of ['anyOf','oneOf','allOf','prefixItems']) if (node[key] !== undefined) {
      if (!Array.isArray(node[key]) || !node[key].length) throw bad(`${label} JSON Schema ${key} 无效`);
      for (const child of node[key]) visit(child, depth + 1);
    }
  };
  visit(schema);
  for (const ref of refs) {
    let target = schema;
    for (const segment of ref === '#' ? [] : ref.slice(2).split('/')) {
      const key = segment.replace(/~1/g,'/').replace(/~0/g,'~');
      if (!object(target) || !Object.hasOwn(target,key)) throw bad(`${label} JSON Schema $ref 目标不存在`);
      target = target[key];
    }
    if (typeof target !== 'boolean' && !object(target)) throw bad(`${label} JSON Schema $ref 目标无效`);
  }
  return structuredClone(schema);
}

function image(value) {
  fields(value, ['url','detail'], 'image_url');
  const match = typeof value.url === 'string' && /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]*={0,2})$/.exec(value.url);
  if (!match) throw bad('Codex 图片仅支持内联 data:image/png、jpeg、webp;base64；不支持远程 URL 或本地路径');
  const encoded = match[2];
  if (!encoded.length || encoded.length > Math.ceil(maxImageBytes / 3) * 4 || encoded.length % 4 !== 0) throw bad('Codex 内联图片无效或超过 8 MiB');
  const bytes = Buffer.from(encoded,'base64');
  const valid = match[1] === 'png' ? bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
    : match[1] === 'jpeg' ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
      : bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP';
  if (!valid || bytes.length > maxImageBytes || bytes.toString('base64') !== encoded) throw bad('Codex 内联图片内容与格式不匹配');
  if (value.detail !== undefined && !['auto','low','high','original'].includes(value.detail)) throw bad('image_url.detail 无效');
  return {url:value.url,...(value.detail === undefined ? {} : {detail:value.detail})};
}

function content(value, role, {empty = false} = {}) {
  if (typeof value === 'string') {
    text(value, 'message.content', {empty});
    return value ? [{type:'text',text:value}] : [];
  }
  if (empty && (value === null || value === undefined)) return [];
  if (!Array.isArray(value) || !value.length || value.length > 128) throw bad('message.content 需要文本或非空内容数组（最多 128 项）');
  return value.map(part => {
    if (part?.type === 'text') {
      fields(part,['type','text'],'content text');
      return {type:'text',text:text(part.text,'content text')};
    }
    if (part?.type === 'image_url' && role === 'user') {
      fields(part,['type','image_url'],'content image');
      return {type:'image',...image(part.image_url)};
    }
    throw bad('消息内容仅支持 text 和 user 的 image_url');
  });
}

function normalizeTools(value, native = false) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 128) throw bad('tools 必须是最多 128 项的 function 工具数组');
  const names = new Set();
  return value.map(tool => {
    fields(tool,['type','function'],'tool');
    if (tool.type !== 'function') throw bad('仅支持调用方提供的 function 工具');
    fields(tool.function,['name','description','parameters','strict'],'tool.function');
    const fn = tool.function;
    name(fn.name,'tool.function.name');
    if (names.has(fn.name)) throw bad('tool.function.name 不能重复');
    names.add(fn.name);
    if (fn.strict !== undefined && (typeof fn.strict !== 'boolean' || (!native && fn.strict))) throw bad('当前 Codex 动态工具不支持 strict 约束');
    const description = fn.description === undefined ? '' : text(fn.description,'tool description',{empty:true,limit:32000});
    return {type:'function',name:fn.name,description,inputSchema:checkSchema(fn.parameters,'tool parameters')};
  });
}

function turnOptions(body) {
  const options = {};
  if (body.reasoning !== undefined) fields(body.reasoning,['effort','summary'],'reasoning');
  if (body.reasoning_effort === null || body.reasoning?.effort === null) throw bad('reasoning effort 需要非空文本');
  const effort = body.reasoning?.effort ?? body.reasoning_effort;
  if (body.reasoning_effort !== undefined && body.reasoning?.effort !== undefined && body.reasoning_effort !== body.reasoning.effort) throw bad('reasoning_effort 与 reasoning.effort 冲突');
  if (effort !== undefined) {
    // The protocol uses an extensible string; the provider validates model-advertised values.
    if (typeof effort !== 'string' || effort.trim() !== effort || !/^[a-z][a-z0-9_-]{0,31}$/.test(effort)) throw bad('reasoning effort 格式无效');
    options.effort = effort;
  }
  if (body.reasoning?.summary !== undefined) {
    if (!['auto','concise','detailed','none'].includes(body.reasoning.summary)) throw bad('reasoning.summary 无效');
    options.summary = body.reasoning.summary;
  }
  if (body.response_format !== undefined) {
    fields(body.response_format,['type','json_schema'],'response_format');
    if (body.response_format.type !== 'json_schema') throw bad('response_format 仅支持 json_schema');
    const json = body.response_format.json_schema;
    fields(json,['name','description','strict','schema'],'response_format.json_schema');
    name(json.name,'json_schema.name');
    if (json.description !== undefined) text(json.description,'json_schema.description',{empty:true,limit:32000});
    if (json.strict !== undefined && typeof json.strict !== 'boolean') throw bad('json_schema.strict 必须是布尔值');
    options.outputSchema = checkSchema(json.schema,'response_format');
  }
  return options;
}

/** Translate caller-owned Chat Completions data into isolated app-server inputs. */
export function normalizeCodexChat(body, {native = false} = {}) {
  fields(body,['model','messages','stream','stream_options','tools','tool_choice','reasoning_effort','reasoning','response_format','user','max_tokens','max_completion_tokens',...(native ? ['parallel_tool_calls'] : [])],'Codex 请求');
  codexTokenLimits(body);
  checkJson(body);
  if (typeof body.model !== 'string' || !/^codex\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/.test(body.model) || body.model === 'codex/image-generation') throw bad('需要有效的 Codex 对话模型');
  if (body.stream !== undefined && typeof body.stream !== 'boolean') throw bad('stream 必须是布尔值');
  if (body.stream_options !== undefined) {
    fields(body.stream_options,['include_usage'],'stream_options');
    if (typeof body.stream_options.include_usage !== 'boolean') throw bad('仅支持 stream_options.include_usage 布尔值');
  }
  if (body.user !== undefined) text(body.user,'user',{limit:256});
  if (body.parallel_tool_calls !== undefined && typeof body.parallel_tool_calls !== 'boolean') throw bad('parallel_tool_calls 必须是布尔值');
  let tools = normalizeTools(body.tools, native);
  if (body.tool_choice !== undefined && !['none','auto'].includes(body.tool_choice)) throw bad('当前 Codex 仅支持 tool_choice=auto 或 none，无法保证 required 或指定工具');
  if (body.tool_choice === 'none') tools = [];
  const options = turnOptions(body);
  if (!Array.isArray(body.messages) || !body.messages.length || body.messages.length > 1000) throw bad('messages 需要 1 至 1000 条消息');
  const history = [], pending = new Set(), seen = new Set();
  let input;
  let imageCount = 0;
  for (let index = 0; index < body.messages.length; index++) {
    const message = body.messages[index];
    fields(message,['role','content','tool_calls','tool_call_id'],'message');
    const last = index === body.messages.length - 1;
    if (!['system','developer','user','assistant','tool'].includes(message.role)) throw bad('message.role 无效');
    if (message.role === 'tool') {
      if (message.tool_calls !== undefined || typeof message.tool_call_id !== 'string' || !pending.delete(message.tool_call_id)) throw bad('tool 消息必须匹配尚未返回结果的 tool_call_id');
      history.push({type:'function_call_output',call_id:message.tool_call_id,output:text(message.content,'tool content',{empty:true})});
      if (last) input = [{type:'text',text:'Continue the conversation using the tool results above.'}];
      continue;
    }
    if (pending.size) throw bad('继续对话前必须提供所有工具调用的结果');
    if (message.tool_call_id !== undefined || (message.role !== 'assistant' && message.tool_calls !== undefined)) throw bad('仅 assistant 可以包含 tool_calls，tool_call_id 仅用于 tool 消息');
    const calls = message.tool_calls;
    if (calls !== undefined && (!Array.isArray(calls) || !calls.length || calls.length > 128)) throw bad('assistant.tool_calls 需要 1 至 128 个工具调用');
    const parts = content(message.content,message.role,{empty:!!calls});
    imageCount += parts.filter(part => part.type === 'image').length;
    if (imageCount > 16) throw bad('每个 Codex 请求最多包含 16 张图片');
    if (last) {
      if (message.role !== 'user') throw bad('messages 必须以 user 或完整 tool 结果结束');
      input = parts;
    } else if (parts.length) {
      const role = message.role === 'system' ? 'developer' : message.role;
      history.push({type:'message',role,content:parts.map(part => part.type === 'text'
        ? {type:role === 'assistant' ? 'output_text' : 'input_text',text:part.text}
        : {type:'input_image',image_url:part.url,...(part.detail === undefined ? {} : {detail:part.detail})})});
    }
    for (const call of calls || []) {
      fields(call,['id','type','function'],'tool_call');
      if (call.type !== 'function') throw bad('tool_call 仅支持 function');
      text(call.id,'tool_call.id',{limit:128});
      if (/\s/.test(call.id) || seen.has(call.id)) throw bad('tool_call.id 无效或重复');
      seen.add(call.id);
      fields(call.function,['name','arguments'],'tool_call.function');
      name(call.function.name,'tool_call.function.name');
      text(call.function.arguments,'tool_call.function.arguments');
      let args;
      try { args = JSON.parse(call.function.arguments); } catch { throw bad('tool_call.function.arguments 需要有效 JSON 对象'); }
      if (!object(args)) throw bad('tool_call.function.arguments 需要有效 JSON 对象');
      pending.add(call.id);
      history.push({type:'function_call',call_id:call.id,name:call.function.name,arguments:call.function.arguments});
    }
  }
  if (pending.size) throw bad('缺少工具调用结果');
  return {model:body.model.slice(6),history,input,tools,turnOptions:options};
}

export {fields, checkJson, checkSchema, image, name, text, turnOptions};
