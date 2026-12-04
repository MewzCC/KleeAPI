import {readFileSync,mkdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {networkInterfaces} from 'node:os';
import {createServer,createConnection} from 'node:net';
import {root,parseConfig} from '../../klee-api/app/config.mjs';
import {atomicWrite} from '../../klee-api/app/store.mjs';
import {runManager} from '../../scripts/manager.mjs';

const defaults={gateway:18897,workbuddy:18801,trae:17874,qoder:17875};
export function prepareContainer({base=root,env=process.env}={}){
  const file=join(base,'config/klee-config.json');let input;
  try{input=JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));}
  catch(error){
    if(error.code!=='ENOENT')throw Error('容器配置无法读取，原文件已保留。');
    input=JSON.parse(readFileSync(join(base,'klee-config.defaults.json'),'utf8').replace(/^\uFEFF/,''));
  }
  parseConfig(input);
  for(const [name,port]of Object.entries(defaults)){
    const value=env['KLEE_'+name.toUpperCase()+'_PORT']??String(port);
    if(!/^\d+$/.test(value)||Number(value)<1024||Number(value)>65535||[1455,18080].includes(Number(value)))throw Error(name+' 容器端口须为 1024–65535，且不能占用登录回调端口。');
    input[name]={...input[name],port:Number(value)};
  }
  input.gateway.lanAccess=false;
  const config=parseConfig(input);
  mkdirSync(join(base,'config'),{recursive:true,mode:0o700});
  atomicWrite(file,JSON.stringify(input,null,2)+'\n');return config;
}

/** 仅转发 TCP 字节，保留应用原有 Host/Origin 校验、鉴权、SSE 与断开语义。 */
export async function createTcpRelay({host,port,targetPort=port}){
  const sockets=new Set();
  const server=createServer(client=>{
    const upstream=createConnection({host:'127.0.0.1',port:targetPort});
    for(const socket of [client,upstream]){sockets.add(socket);socket.on('close',()=>sockets.delete(socket));}
    client.on('error',()=>upstream.destroy());upstream.on('error',()=>client.destroy());
    client.on('close',()=>upstream.destroy());upstream.on('close',()=>client.destroy());
    client.pipe(upstream).pipe(client);
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,resolve);});
  let closing;
  return {server,close(){return closing??=new Promise((resolve,reject)=>{
    for(const socket of sockets)socket.destroy();
    server.close(error=>error?reject(error):resolve());
  });}};
}

async function main(){
  if(process.platform!=='linux'||process.env.KLEE_CONTAINER!=='1')throw Error('请通过 Docker/Compose 运行此入口；原生部署使用 Start-Manager。');
  process.umask(0o077);
  const config=prepareContainer();
  const addresses=[...new Set(Object.values(networkInterfaces()).flat().filter(value=>value&&!value.internal&&value.family==='IPv4').map(value=>value.address))];
  if(!addresses.length)throw Error('未找到容器网络接口，请使用 Compose 默认桥接网络。');
  const relays=[];
  try{
    for(const host of addresses)for(const port of [...Object.values(config.ports),1455,18080])relays.push(await createTcpRelay({host,port}));
    await runManager({browser:false});
  }finally{await Promise.all(relays.map(relay=>relay.close()));}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error(error.message);process.exitCode=1;});
