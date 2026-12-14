import {randomUUID} from 'node:crypto';
import {ApiError} from './http.mjs';
import {codexTokenLimits} from '../Klee-codex-web/chat-request.mjs';

const bad=message=>new ApiError(message,400,'codex_invalid_request');
function fields(value,allowed,label){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!allowed.includes(key)))throw bad(`${label} 含不支持的字段或格式`);
}

/** Stateless Responses compatibility: all conversation/tool history must arrive in input. */
export function codexResponsesRequest(body){
  fields(body,['model','input','instructions','stream','tools','tool_choice','reasoning','text','store','previous_response_id','include','user','max_output_tokens'],'Responses 请求');
  codexTokenLimits(body,['max_output_tokens']);
  if(body.store!==undefined&&body.store!==false)throw bad('Codex Responses 仅支持 store=false，请由客户端保留上下文');
  if(body.previous_response_id!=null)throw bad('不支持 previous_response_id，请在 input 中传入完整上下文');
  if(body.include!==undefined&&(!Array.isArray(body.include)||body.include.length))throw bad('当前不支持 Responses include 扩展');
  const messages=[];
  if(body.instructions!==undefined){if(typeof body.instructions!=='string')throw bad('instructions 必须为文本');messages.push({role:'developer',content:body.instructions});}
  if(typeof body.input==='string')messages.push({role:'user',content:body.input});
  else if(Array.isArray(body.input))for(const item of body.input){
    if(item?.type==='reasoning'){
      fields(item,['type','id','summary','status','encrypted_content'],'reasoning');
      if(item.encrypted_content!=null)throw bad('不支持加密推理回放，请仅保留可见 summary');
      if(!Array.isArray(item.summary))throw bad('reasoning.summary 必须为数组');
      const summary=item.summary.map(part=>{fields(part,['type','text'],'reasoning summary');if(part.type!=='summary_text'||typeof part.text!=='string')throw bad('仅支持文本推理摘要');return part.text;}).join('\n');
      // Visible summaries are context only; never claim to resume hidden reasoning state.
      if(summary){
        const context='Reasoning summary from the previous response:\n'+summary,previous=messages.at(-1);
        if(previous?.role==='assistant'&&previous.tool_calls){
          if(Array.isArray(previous.content))previous.content.push({type:'text',text:context});
          else previous.content=[previous.content,context].filter(Boolean).join('\n');
        }else messages.push({role:'assistant',content:context});
      }
    }else if(item?.type==='function_call'){
      fields(item,['type','id','call_id','name','arguments','status'],'function_call');
      const call={id:item.call_id,type:'function',function:{name:item.name,arguments:item.arguments}};
      if(messages.at(-1)?.role==='assistant'){
        const previous=messages.at(-1);(previous.tool_calls||=[]).push(call);
      }else messages.push({role:'assistant',content:null,tool_calls:[call]});
    }else if(item?.type==='function_call_output'){
      fields(item,['type','id','call_id','output','status'],'function_call_output');
      messages.push({role:'tool',tool_call_id:item.call_id,content:item.output});
    }else{
      fields(item,['type','id','role','content','status'],'input 消息');
      if(item.type!==undefined&&item.type!=='message')throw bad('input 仅支持消息及 function 工具记录');
      let content=item.content;
      if(Array.isArray(content))content=content.map(part=>{
        if(part?.type==='input_text'||part?.type==='output_text'){fields(part,['type','text','annotations'],'文本内容');if(part.annotations?.length)throw bad('不支持文本 annotations');return {type:'text',text:part.text};}
        if(part?.type==='input_image'){fields(part,['type','image_url','detail'],'图片内容');return {type:'image_url',image_url:{url:part.image_url,...(part.detail?{detail:part.detail}:{})}};}
        throw bad('input 内容仅支持文本和内嵌图片');
      });
      messages.push({role:item.role,content});
    }
  }else throw bad('Responses input 必须为文本或消息数组');
  const chat={model:body.model,messages,...(body.stream!==undefined?{stream:body.stream}:{}),...(body.reasoning!==undefined?{reasoning:body.reasoning}:{}),...(body.user!==undefined?{user:body.user}:{})};
  if(body.tools!==undefined){
    if(!Array.isArray(body.tools))throw bad('tools 必须为数组');
    chat.tools=body.tools.map(tool=>{
      fields(tool,['type','name','description','parameters','strict'],'Responses 工具');
      if(tool.type!=='function')throw bad('仅支持客户端执行的 function 工具');
      const {type,...fn}=tool;return {type,function:fn};
    });
  }
  if(body.tool_choice!==undefined)chat.tool_choice=body.tool_choice;
  if(body.text!==undefined){
    fields(body.text,['format'],'text');fields(body.text.format,['type','name','description','schema','strict'],'text.format');
    if(body.text.format.type!=='json_schema')throw bad('text.format 仅支持 json_schema');
    const {type,...schema}=body.text.format;chat.response_format={type,json_schema:schema};
  }
  return chat;
}

/** Keep item IDs/indices stable from the first delta through response.completed. */
export function createCodexResponse({model,emit}){
  const id='resp_'+randomUUID(),created=Math.floor(Date.now()/1000),output=[],tools=new Set();
  let started=false,sequence=0,textItem,reasoningItem;
  const envelope=(status='in_progress',usage)=>({id,object:'response',created_at:created,status,model,output,status_details:null,error:null,incomplete_details:null,...(usage?{usage:{input_tokens:usage.prompt_tokens,output_tokens:usage.completion_tokens,total_tokens:usage.total_tokens}}:{})});
  const event=(type,data)=>emit?.({type,sequence_number:sequence++,...data});
  const start=()=>{if(!started){started=true;event('response.created',{response:{...envelope(),output:[]}});event('response.in_progress',{response:{...envelope(),output:[]}});}};
  const add=item=>{start();const index=output.push(item)-1;event('response.output_item.added',{output_index:index,item:structuredClone(item)});return index;};
  return {
    fail(error){
      const response={...envelope('failed'),error:{code:error instanceof ApiError?error.code:'codex_error',message:error instanceof ApiError?error.message:'Codex 请求失败'}};
      event('response.failed',{response});return response;
    },
    text(delta){
      if(!delta)return;
      if(!textItem){textItem={id:'msg_'+randomUUID(),type:'message',status:'in_progress',role:'assistant',content:[]};const index=add(textItem);textItem.content.push({type:'output_text',text:'',annotations:[]});event('response.content_part.added',{item_id:textItem.id,output_index:index,content_index:0,part:structuredClone(textItem.content[0])});}
      textItem.content[0].text+=delta;event('response.output_text.delta',{item_id:textItem.id,output_index:output.indexOf(textItem),content_index:0,delta,logprobs:[]});
    },
    reasoning(delta){
      if(!delta)return;
      if(!reasoningItem){reasoningItem={id:'rs_'+randomUUID(),type:'reasoning',summary:[]};const index=add(reasoningItem);reasoningItem.summary.push({type:'summary_text',text:''});event('response.reasoning_summary_part.added',{item_id:reasoningItem.id,output_index:index,summary_index:0,part:structuredClone(reasoningItem.summary[0])});}
      reasoningItem.summary[0].text+=delta;event('response.reasoning_summary_text.delta',{item_id:reasoningItem.id,output_index:output.indexOf(reasoningItem),summary_index:0,delta});
    },
    tool(tool){
      if(tools.has(tool.id))return;tools.add(tool.id);
      const item={id:'fc_'+randomUUID(),type:'function_call',status:'in_progress',call_id:tool.id,name:tool.function.name,arguments:''},index=add(item);
      item.arguments=tool.function.arguments;event('response.function_call_arguments.delta',{item_id:item.id,output_index:index,delta:item.arguments});
    },
    finish(result){
      if(!textItem&&result.text)this.text(result.text);
      if(!reasoningItem&&result.reasoning)this.reasoning(result.reasoning);
      for(const tool of result.toolCalls||[])this.tool(tool);
      start();
      output.forEach((item,index)=>{
        const ref={item_id:item.id,output_index:index};
        if(item.type==='message'){item.status='completed';event('response.output_text.done',{...ref,content_index:0,text:item.content[0].text,logprobs:[]});event('response.content_part.done',{...ref,content_index:0,part:structuredClone(item.content[0])});}
        else if(item.type==='function_call'){item.status='completed';event('response.function_call_arguments.done',{...ref,name:item.name,arguments:item.arguments});}
        else if(item.type==='reasoning'){event('response.reasoning_summary_text.done',{...ref,summary_index:0,text:item.summary[0].text});event('response.reasoning_summary_part.done',{...ref,summary_index:0,part:structuredClone(item.summary[0])});}
        event('response.output_item.done',{output_index:index,item:structuredClone(item)});
      });
      const response=envelope('completed',result.usage);event('response.completed',{response});return response;
    },
  };
}
