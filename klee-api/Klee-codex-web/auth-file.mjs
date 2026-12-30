import {lstatSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {ApiError} from '../app/http.mjs';

const invalid=()=>new ApiError('请选择官方 Codex 的 ChatGPT 登录文件 auth.json，需包含完整 tokens。',400,'codex_invalid_auth_file');
const field=(value,max=65536)=>{
  if(typeof value!=='string'||!value.length||value.length>max||!/^[!-~]+$/.test(value))throw invalid();
  return value;
};

// 只做格式和账号一致性检查。授权是否生效由独立的官方运行时判断。
function claims(token){
  const parts=token.split('.');
  if(parts.length!==3||!parts.every(part=>/^[\w-]+$/.test(part)))throw invalid();
  try{
    const data=JSON.parse(Buffer.from(parts[1],'base64url'));
    if(!data||typeof data!=='object'||Array.isArray(data))throw invalid();
    return data;
  }catch{throw invalid();}
}

export function codexAuthFile(value){
  if(!value?.tokens||value.OPENAI_API_KEY!=null||
     (value.auth_mode!=null&&value.auth_mode!=='chatgpt'))throw invalid();
  const tokens=value.tokens;
  const idToken=field(tokens.id_token),accessToken=field(tokens.access_token);
  const payloads=[claims(idToken),claims(accessToken)];
  const accountId=field(tokens.account_id??payloads[1]['https://api.openai.com/auth']?.chatgpt_account_id,256);
  if(!/^[\w-]+$/.test(accountId))throw invalid();
  for(const payload of payloads){
    const id=payload['https://api.openai.com/auth']?.chatgpt_account_id;
    if(id&&id!==accountId)throw new ApiError('授权令牌与账号 ID 不匹配。',400,'codex_account_mismatch');
  }
  const refreshed=value.last_refresh;
  if(refreshed!=null&&(typeof refreshed!=='string'||!/^\d{4}-\d\d-\d\dT/.test(refreshed)||!Number.isFinite(Date.parse(refreshed))))throw invalid();
  return {
    auth_mode:'chatgpt',OPENAI_API_KEY:null,
    tokens:{id_token:idToken,access_token:accessToken,refresh_token:field(tokens.refresh_token),account_id:accountId},
    last_refresh:refreshed??null,
  };
}

export function authExpiry(auth){
  const exp=claims(auth.tokens.access_token).exp;
  if(Number.isSafeInteger(exp)&&exp>0)return exp*1000;
  return auth.last_refresh?Date.parse(auth.last_refresh)+6*86400000:null;
}

export function readCodexAuth(home,preview){
  const file=join(home,'auth.json');
  let auth;
  try{
    const stat=lstatSync(file);
    if(!stat.isFile()||stat.size>1024*1024)throw invalid();
    auth=codexAuthFile(JSON.parse(readFileSync(file,'utf8')));
  }catch{
    throw new ApiError('该账号没有可用的官方 auth.json，请先完成网页登录。',409,'codex_auth_unavailable');
  }
  if(preview){
    for(const name of Object.keys(auth.tokens)){
      const value=auth.tokens[name];
      auth.tokens[name]=value.length>8?value.slice(0,2)+'****'+value.slice(-2):'****';
    }
  }
  return auth;
}
