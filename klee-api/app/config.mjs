import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname,join,isAbsolute} from 'node:path';
export const defaultChatConcurrency=0;
export const defaultPoolQueryConcurrency=10;
export const defaultPoolRefreshIntervalSeconds=15;
export const defaultImageConcurrency=1000;
export const root=dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const defaultChatRequestMaxMiB=32;
export const credentialRefreshWindowMs=5*24*60*60*1000;

/** 单平台服务保持回环监听；网关可以显式开启局域网模型接口。 */
export function loadConfig(base=root){
  let input={};try{input=JSON.parse(readFileSync(join(base,'klee-config.json'),'utf8').replace(/^\uFEFF/,''));}catch(e){if(e.code!=='ENOENT')throw Error('klee-config.json 格式无效');}
  return parseConfig(input);
}
export function parseConfig(input={}){
  if(!input||Array.isArray(input)||typeof input!=='object')throw Error('配置必须是 JSON 对象');
  const ports={workbuddy:18791,trae:17864,qoder:17865,gateway:18887};
  for(const platform of Object.keys(ports)){
    if(input[platform]!==undefined){const section=input[platform];if(!section||Array.isArray(section)||typeof section!=='object')throw Error(platform+' 配置无效');if(section.port!==undefined)ports[platform]=section.port;}
    if(!Number.isInteger(ports[platform])||ports[platform]<1||ports[platform]>65535||ports[platform]===18080)throw Error(platform+' 端口须为 1–65535 的整数，不能占用登录回调端口 18080');
  }
  if(new Set(Object.values(ports)).size!==Object.keys(ports).length)throw Error('各平台的端口不能相同');
  const chatConcurrency=Object.hasOwn(input,'chatConcurrency')?input.chatConcurrency:defaultChatConcurrency;
  if(!Number.isSafeInteger(chatConcurrency)||chatConcurrency<0)throw Error('chatConcurrency 必须为非负安全整数，0 表示不限本地文本并发');
  const poolQueryConcurrency=Object.hasOwn(input,'poolQueryConcurrency')?input.poolQueryConcurrency:defaultPoolQueryConcurrency;
  if(!Number.isInteger(poolQueryConcurrency)||poolQueryConcurrency<1||poolQueryConcurrency>64)throw Error('poolQueryConcurrency 必须为 1–64 的整数');
  const poolRefreshIntervalSeconds=Object.hasOwn(input,'poolRefreshIntervalSeconds')?input.poolRefreshIntervalSeconds:defaultPoolRefreshIntervalSeconds;
  if(!Number.isInteger(poolRefreshIntervalSeconds)||poolRefreshIntervalSeconds<0||poolRefreshIntervalSeconds>3600)throw Error('poolRefreshIntervalSeconds 必须为 0–3600 的整数，0 表示关闭后台预刷新');
  const chatRequestMaxMiB=Object.hasOwn(input,'chatRequestMaxMiB')?input.chatRequestMaxMiB:defaultChatRequestMaxMiB;
  if(!Number.isInteger(chatRequestMaxMiB)||chatRequestMaxMiB<1||chatRequestMaxMiB>128)throw Error('chatRequestMaxMiB 须为 1–128 的整数（MiB）');
  const aliases=Object.create(null),configured=input.gateway?.aliases??{};
  const lanAccess=input.gateway?.lanAccess===undefined?false:input.gateway.lanAccess;
  if(typeof lanAccess!=='boolean')throw Error('gateway.lanAccess 必须为布尔值');
  if(!configured||Array.isArray(configured)||typeof configured!=='object')throw Error('gateway.aliases 必须是模型别名对象');
  for(const [name,targets]of Object.entries(configured)){
    if(!name.trim()||name.length>256||!Array.isArray(targets)||!targets.length||targets.some(target=>typeof target!=='string'||!target.trim()||target.length>1024))throw Error('gateway.aliases 的每个别名必须指向非空模型 ID 数组');
    aliases[name]=[...new Set(targets)];
  }
  const checkinAt=input.trae?.checkinAt??null;
  if(checkinAt!==null&&(typeof checkinAt!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(checkinAt)))throw Error('trae.checkinAt 必须为北京时间 HH:MM 或 null');
  const codex=input.codex??{};
  if(!codex||Array.isArray(codex)||typeof codex!=='object'||Object.keys(codex).some(key=>!['executable','imageConcurrency'].includes(key))||(codex.executable!==undefined&&(typeof codex.executable!=='string'||!isAbsolute(codex.executable)||codex.executable.length>4096)))throw Error('codex.executable 必须为官方 Codex 可执行文件的绝对路径');
  const imageConcurrency=Object.hasOwn(codex,'imageConcurrency')?codex.imageConcurrency:defaultImageConcurrency;
  if(!Number.isSafeInteger(imageConcurrency)||imageConcurrency<0)throw Error('codex.imageConcurrency 必须为非负安全整数，0 表示不限本地生图并发');
  return {ports,chatConcurrency,poolQueryConcurrency,poolRefreshIntervalSeconds,callbackPort:18080,chatRequestMaxBytes:chatRequestMaxMiB*1024*1024,gateway:{aliases,lanAccess},trae:{checkinAt},codex:{executable:codex.executable,imageConcurrency}};
}
