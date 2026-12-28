import {randomBytes} from 'node:crypto';
import {readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {loadConfig, root} from '../klee-api/app/config.mjs';
import {sessionPath} from '../klee-api/app/desktop-session.mjs';
import {isUpstreamModelId} from '../klee-api/app/gateway-models.mjs';

const file = sessionPath(root);
const key = () => 'klee-' + randomBytes(32).toString('hex');

async function accounts() {
  const {bridge} = JSON.parse(readFileSync(join(root,'Gateway-Chat/data/Gateway/admin/credentials.json'),'utf8'));
  const token = readFileSync(join(root,'Trae-Chat/data/Trae/api-key.txt'),'utf8').trim();
  const response = await fetch('http://127.0.0.1:'+loadConfig(root).ports.trae+'/api/pool?refresh=1',{
    headers:{authorization:'Bearer '+token,'x-klee-internal':bridge},
    redirect:'error',signal:AbortSignal.timeout(20000),
  });
  if (!response.ok) throw Error();
  return (await response.json()).accounts;
}

async function main([action,index,lite,agent,prefer='lite']) {
  if (action==='stop') {
    try { unlinkSync(file); } catch (error) { if (error.code!=='ENOENT') throw error; }
    return console.log('本机联调已关闭');
  }
  if (action==='list') {
    return (await accounts()).forEach((row,i)=>console.log(i+1,row.status,Math.round(row.remaining)));
  }
  if (action!=='start'||!isUpstreamModelId(lite)||!isUpstreamModelId(agent)||
      !['lite','desktop'].includes(prefer)||!/^\d+$/.test(index)) {
    throw Error();
  }
  const row = (await accounts())[Number(index)-1];
  if (!row?.uid || row.enabled===false || row.reauthRequired) throw Error();
  const config = {uid:row.uid,lite,agent,prefer,claimMs:60000,expires:Date.now()+1800000,
    client:key(),worker:key()};
  writeFileSync(file,JSON.stringify(config),{mode:0o600,flag:'wx'});
  console.log('已开启 30 分钟本机联调，所选账号剩余积分',Math.round(row.remaining));
}

main(process.argv.slice(2)).catch(error=>{
  console.error(error.code==='EEXIST'?'已有会话文件，先用 stop 关闭':
    '请检查本机服务和参数。用法 list | start <序号> <普通模型> <桌面模型> [lite|desktop] | stop');
  process.exitCode=1;
});
