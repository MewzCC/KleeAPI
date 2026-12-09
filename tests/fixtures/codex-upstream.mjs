import {createServer} from 'node:http';import {createHash} from 'node:crypto';
import {writeFileSync} from 'node:fs';import {join} from 'node:path';
import {createCodexRpc} from '../../klee-api/Klee-codex-web/rpc.mjs';
import {safeCatalog} from '../../klee-api/Klee-codex-web/runtime.mjs';
import {png} from './codex-provider.mjs';

export const offlineModel={slug:'gpt-klee-probe',display_name:'Klee offline probe',description:'Offline protocol test',default_reasoning_level:'low',supported_reasoning_levels:[],visibility:'list',supported_in_api:true,priority:0,base_instructions:'Offline protocol test',support_verbosity:false,default_verbosity:'low',truncation_policy:{mode:'tokens',limit:10000},input_modalities:['text','image'],context_window:128000,effective_context_window_percent:95,comp_hash:'offline-probe',use_responses_lite:true};
function frame(socket,value){const bytes=Buffer.from(JSON.stringify(value)),head=Buffer.alloc(bytes.length<126?2:4);head[0]=129;if(bytes.length<126)head[1]=bytes.length;else{head[1]=126;head.writeUInt16BE(bytes.length,2);}socket.write(Buffer.concat([head,bytes]));}
function names(tools,prefix=''){return (tools||[]).flatMap(tool=>tool.type==='namespace'?names(tool.tools,prefix+tool.name+'.'):[prefix+tool.name]);}

/** 伪造账号和推理端点，仅测试官方本机二进制的协议；不访问真实账号或上游。 */
export async function codexUpstream(base,{email='offline@example.com',accountId='klee-offline-test',rateLimits}={}){
  const state={holdResponses:false,pending:[],mode:'text',tools:[],outputs:[],inputs:[],requests:[],imageRequests:0,externalConnections:[],sentinel:join(base,'outside-sentinel.png')};
  writeFileSync(state.sentinel,Buffer.from(png,'base64'));
  const sockets=new Set(),called=new WeakSet(),held=new WeakSet();let sequence=0;
  const server=createServer((req,res)=>{
    req.resume();req.on('end',()=>{
      if(req.url==='/v1/images/generations') {state.imageRequests++;res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({created:1,data:[{b64_json:png,revised_prompt:'A red dot'}]}));}
      else {res.writeHead(400,{'Content-Type':'application/json'});res.end('{"error":{"message":"offline test endpoint","type":"invalid_request_error"}}');}
    });
  });
  server.on('connect',(req,socket)=>{state.externalConnections.push(req.url);socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');});
  server.on('upgrade',(req,socket)=>{
    socket.on('error',()=>{});
    sockets.add(socket);socket.on('close',()=>sockets.delete(socket));
    const accept=createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
    let buffer=Buffer.alloc(0),parts=[];
    socket.on('data',chunk=>{
      buffer=Buffer.concat([buffer,chunk]);
      while(buffer.length>=2){
        let size=buffer[1]&127,offset=2;
        if(size===126){if(buffer.length<4)return;size=buffer.readUInt16BE(2);offset=4;}
        else if(size===127){if(buffer.length<10)return;size=Number(buffer.readBigUInt64BE(2));offset=10;}
        if(size>16*1024*1024)return socket.destroy();
        const masked=!!(buffer[1]&128),mask=masked?buffer.subarray(offset,offset+4):null;if(masked)offset+=4;
        if(buffer.length<offset+size)return;
        const final=!!(buffer[0]&128),opcode=buffer[0]&15,payload=Buffer.from(buffer.subarray(offset,offset+size));
        if(mask)for(let i=0;i<payload.length;i++)payload[i]^=mask[i%4];buffer=buffer.subarray(offset+size);
        if(![0,1].includes(opcode))continue;parts.push(payload);if(!final)continue;
        const data=JSON.parse(Buffer.concat(parts).toString());parts=[];
        const responseSequence=++sequence,id='resp_'+responseSequence;
        if(data.generate===false){frame(socket,{type:'response.completed',response:{id,status:'completed',output:[],usage:{input_tokens:0,output_tokens:0,total_tokens:0}}});continue;}
        state.inputs.push(structuredClone(data.input||[]));state.requests.push(structuredClone(data));
        for(const item of data.input||[]){if(item.type==='additional_tools')state.tools.push(names(item.tools));if(item.type==='function_call_output')state.outputs.push(item.output);}
        const respond=()=>{if(socket.destroyed)return;
        frame(socket,{type:'response.created',response:{id,status:'in_progress',output:[]}});
        const declared=(data.input||[]).filter(item=>item.type==='additional_tools').flatMap(item=>names(item.tools));
        const mode=state.mode==='parallel'?(declared.includes('image_gen.imagegen')?'image':'text'):state.mode;
        if(mode==='client-tool-parallel'&&!called.has(socket)){
          called.add(socket);
          const pair=[0,1].map(index=>({id:'fc_'+responseSequence+'_'+index,type:'function_call',namespace:'functions',name:'lookup',call_id:'call_'+responseSequence+'_'+index,status:'completed',arguments:JSON.stringify({key:index?'second':'first'})}));
          const emit=index=>{
            const item=pair[index];
            frame(socket,{type:'response.output_item.added',output_index:index,item:{...item,status:'in_progress',arguments:''}});
            frame(socket,{type:'response.function_call_arguments.delta',item_id:item.id,output_index:index,delta:item.arguments});
            frame(socket,{type:'response.output_item.done',output_index:index,item});
          };
          emit(0);
          // Real streaming can deliver another call after the first handler has already run.
          setTimeout(()=>{if(socket.destroyed)return;emit(1);frame(socket,{type:'response.completed',response:{id,status:'completed',output:pair,usage:{input_tokens:7,output_tokens:2,total_tokens:9}}});},30);
          return;
        }
        let item;
        if(mode!=='text'&&!called.has(socket)){
          called.add(socket);
          item=mode==='client-tool'
            ? {id:'fc_'+responseSequence,type:'function_call',namespace:'functions',name:'lookup',call_id:'call_'+responseSequence,status:'completed',arguments:'{"key":"demo"}'}
            : {id:'fc_'+responseSequence,type:'function_call',namespace:mode==='command'?'functions':'image_gen',name:mode==='command'?'exec_command':'imagegen',call_id:'call_'+responseSequence,status:'completed',arguments:JSON.stringify(mode==='command'?{cmd:'echo should-not-execute'}:{prompt:'A red dot',...(mode==='outside'?{referenced_image_paths:[state.sentinel]}:{transparent_background:false})})};
          frame(socket,{type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',arguments:''}});
          frame(socket,{type:'response.function_call_arguments.delta',item_id:item.id,output_index:0,delta:item.arguments});
        }else{
          item={id:'msg_'+responseSequence,type:'message',role:'assistant',phase:'final_answer',status:'completed',content:[{type:'output_text',text:'Hello',annotations:[]}]};
          frame(socket,{type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',content:[]}});
          frame(socket,{type:'response.content_part.added',item_id:item.id,output_index:0,content_index:0,part:{type:'output_text',text:'',annotations:[]}});
          frame(socket,{type:'response.output_text.delta',item_id:item.id,output_index:0,content_index:0,delta:'Hello'});
        }
        frame(socket,{type:'response.output_item.done',output_index:0,item});
        frame(socket,{type:'response.completed',response:{id,status:'completed',output:[item],usage:{input_tokens:7,output_tokens:2,total_tokens:9}}});
        };
        if(state.holdResponses&&!held.has(socket)){held.add(socket);state.pending.push(respond);}else respond();
      }
    });
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address='http://127.0.0.1:'+server.address().port;
  const catalogFile=join(base,'offline-models.json');writeFileSync(catalogFile,JSON.stringify(safeCatalog({models:[offlineModel]},offlineModel.slug)));
  return {state,
    rpcFactory(options){
      const args=[...options.args,'-c','openai_base_url='+JSON.stringify(address+'/v1'),'-c','chatgpt_base_url='+JSON.stringify(address)];
      if(!args.some(value=>value.startsWith('model_catalog_json=')))args.push('-c','model_catalog_json='+JSON.stringify(catalogFile));
      const rpc=createCodexRpc({...options,args,env:{...options.env,HTTP_PROXY:address,HTTPS_PROXY:address,ALL_PROXY:address,NO_PROXY:'127.0.0.1,localhost'}});
      let started;
      const start=()=>started??=(async()=>{
        const info=await rpc.start();
        const token='eyJhbGciOiJub25lIn0.'+Buffer.from(JSON.stringify({exp:Math.floor(Date.now()/1000)+3600,'https://api.openai.com/auth':{chatgpt_account_id:accountId,chatgpt_plan_type:'plus'}})).toString('base64url')+'.local';
        await rpc.request('account/login/start',{type:'chatgptAuthTokens',accessToken:token,chatgptAccountId:accountId,chatgptPlanType:'plus'});return info;
      })();
      return {...rpc,start,async request(...params){
        await start();
        // 虚构令牌没有真实工作区路由，账号身份在此边界模拟；模型回合和工具均走真实运行时。
        if(params[0]==='account/rateLimits/read'&&rateLimits)return {rateLimits};
        if(params[0]==='account/read')return {account:{type:'chatgpt',email,planType:'plus'}};
        try{return await rpc.request(...params);}catch(error){error.message+=' ['+params[0]+']';throw error;}
      }};
    },
    async close(){for(const socket of sockets)socket.destroy();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));},
  };
}
