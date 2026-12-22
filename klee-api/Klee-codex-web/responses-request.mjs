import {normalizeResponses,toolNamespaces} from '../app/responses-compat.mjs';
import {ApiError} from '../app/http.mjs';
import {checkJson, checkSchema, codexTokenLimits, fields, image, name, normalizeCodexChat, text, turnOptions} from './chat-request.mjs';

const bad = message => new ApiError(message,400,'codex_invalid_request');
const defaultInstructions = 'Answer the supplied conversation. The caller executes any requested function tools.';
const userInput = value => ({type:'message',role:'user',content:[{type:'input_text',text:text(value,'input')}]});

function nativeInput(input) {
  if (typeof input === 'string') return [userInput(input)];
  if (!Array.isArray(input) || !input.length || input.length > 1000) throw bad('input 需要文本或 1 至 1000 条记录');
  let images = 0;
  const pending = new Set(), seen = new Set();
  const items = input.map(item => {
    if (item?.type === 'reasoning') {
      fields(item,['type','id','status','summary','encrypted_content'],'reasoning');
      if (item.encrypted_content != null) text(item.encrypted_content,'encrypted_content',{limit:4*1024*1024});
      if (!Array.isArray(item.summary)) throw bad('reasoning.summary 需要数组');
      for (const part of item.summary) {
        fields(part,['type','text'],'summary');
        if (part.type !== 'summary_text') throw bad('仅支持 summary_text');
        text(part.text,'summary_text',{empty:true});
      }
      return item;
    }
    if (item?.type === 'function_call') {
      fields(item,['type','id','status','call_id','name','arguments'],'function_call');
      name(item.name,'function_call.name');
      text(item.call_id,'call_id',{limit:128});
      if (seen.has(item.call_id) || /\s/.test(item.call_id)) throw bad('call_id 无效或重复');
      seen.add(item.call_id);
      pending.add(item.call_id);
      text(item.arguments,'function_call.arguments');
      return item;
    }
    if (item?.type === 'function_call_output') {
      fields(item,['type','id','status','call_id','output'],'function_call_output');
      if (!pending.delete(item.call_id)) throw bad('工具结果必须匹配前面的 call_id');
      text(item.output,'function_call_output.output',{empty:true});
      return item;
    }
    fields(item,['type','id','status','role','content','phase'],'input 消息');
    if ((item.type !== undefined && item.type !== 'message') || !['developer','system','user','assistant'].includes(item.role)) throw bad('input 消息类型或角色无效');
    const role = item.role === 'system' ? 'developer' : item.role;
    const content = typeof item.content === 'string'
      ? [{type:role === 'assistant' ? 'output_text' : 'input_text',text:item.content}] : item.content;
    if (!Array.isArray(content) || !content.length || content.length > 128) throw bad('input 消息内容无效');
    for (const part of content) {
      if (part?.type === 'input_image' && role === 'user') {
        fields(part,['type','image_url','detail'],'input_image');
        if (++images > 16) throw bad('每次最多 16 张图片');
        image({url:part.image_url,detail:part.detail});
      } else {
        fields(part,['type','text','annotations','logprobs'],'input 文本');
        if (part.type !== 'input_text' && !(role === 'assistant' && part.type === 'output_text')) throw bad('input 仅支持文本和内联图片');
        text(part.text,'input 文本',{empty:role === 'assistant'});
      }
    }
    return {...item,type:'message',role,content};
  });
  if (pending.size) throw bad('缺少工具调用结果');
  return items;
}

function nativeTools(tools = []) {
  if (!Array.isArray(tools) || tools.length > 128) throw bad('tools 需要最多 128 项的数组');
  const names = new Set();
  for (const tool of tools) {
    fields(tool,['type','name','description','parameters','strict'],'tool');
    if (tool.type !== 'function') throw bad('仅支持调用方执行的 function 工具');
    name(tool.name,'tool.name');
    if (names.has(tool.name)) throw bad('工具名重复');
    names.add(tool.name);
    if (tool.description !== undefined) text(tool.description,'tool.description',{empty:true,limit:32000});
    if (tool.strict != null && typeof tool.strict !== 'boolean') throw bad('tool.strict 必须是布尔值');
    if (tool.parameters != null) checkSchema(tool.parameters,'tool.parameters');
  }
  return tools;
}

// The ChatGPT endpoint uses stateless streaming even for downstream JSON requests.
export function responsesRequest(body) {
  body = normalizeResponses(body,bad,{native:true});
  fields(body,['model','input','instructions','tools','tool_choice','parallel_tool_calls','stream','reasoning','text',
    'include','store','previous_response_id','max_output_tokens','user','prompt_cache_key','service_tier'],'Responses 请求');
  checkJson(body);
  codexTokenLimits(body,['max_output_tokens']);
  if (typeof body.model !== 'string' || !/^codex\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/.test(body.model) || body.model === 'codex/image-generation') throw bad('需要 Codex 对话模型');
  if (body.store !== undefined && body.store !== false || body.previous_response_id != null) throw bad('请使用 store=false 并在 input 中提供完整上下文');
  for (const key of ['stream','parallel_tool_calls']) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') throw bad(key+' 必须是布尔值');
  }
  if (body.instructions !== undefined) text(body.instructions,'instructions',{empty:true});
  if (body.include !== undefined && (!Array.isArray(body.include) || body.include.some(key => key !== 'reasoning.encrypted_content'))) throw bad('include 仅支持 reasoning.encrypted_content');
  if (body.prompt_cache_key !== undefined) text(body.prompt_cache_key,'prompt_cache_key',{limit:256});
  if (body.service_tier !== undefined && !['auto','default','priority','flex'].includes(body.service_tier)) throw bad('service_tier 无效');
  if (body.reasoning != null) turnOptions({reasoning:body.reasoning});
  if (body.text !== undefined) {
    fields(body.text,['format','verbosity'],'text');
    if (body.text.verbosity !== undefined && !['low','medium','high'].includes(body.text.verbosity)) throw bad('text.verbosity 无效');
    const format = body.text.format;
    if (format?.type === 'json_schema') {
      const {type,...json_schema} = format;
      turnOptions({response_format:{type,json_schema}});
    } else if (format !== undefined && format?.type !== 'text') throw bad('text.format 仅支持 text 和 json_schema');
  }
  const tools = nativeTools(body.tools);
  const choice = body.tool_choice ?? 'auto';
  if (!['auto','none','required'].includes(choice)) {
    fields(choice,['type','name'],'tool_choice');
    if (choice.type !== 'function' || !tools.some(tool => tool.name === choice.name)) throw bad('tool_choice 必须选择已声明的客户端函数');
  }
  return {
    ...(body[toolNamespaces] ? {[toolNamespaces]:body[toolNamespaces]} : {}),
    model:body.model.slice(6),input:nativeInput(body.input),instructions:body.instructions || defaultInstructions,
    tools,tool_choice:choice,parallel_tool_calls:body.parallel_tool_calls ?? true,
    reasoning:body.reasoning ?? undefined,text:body.text,include:body.include ?? [],
    prompt_cache_key:body.prompt_cache_key,service_tier:body.service_tier,stream:true,store:false,
  };
}

export function chatRequest(body) {
  const {model,history,input,turnOptions:options} = normalizeCodexChat(body,{native:true});
  if (body.messages.at(-1).role === 'user') {
    history.push({type:'message',role:'user',content:input.map(part => part.type === 'text'
      ? {type:'input_text',text:part.text} : {type:'input_image',image_url:part.url,detail:part.detail})});
  }
  return {
    model,input:history,instructions:defaultInstructions,stream:true,store:false,
    tools:(body.tools || []).map(tool => ({type:'function',...tool.function})),
    tool_choice:body.tool_choice ?? 'auto',parallel_tool_calls:body.parallel_tool_calls ?? true,
    reasoning:options.effort || options.summary ? {effort:options.effort,summary:options.summary} : undefined,
    text:options.outputSchema ? {format:{type:'json_schema',...body.response_format.json_schema}} : undefined,
  };
}
