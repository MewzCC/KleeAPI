import { modelHints } from '../app/model-capabilities.mjs';
import {randomBytes, randomUUID, createHash, generateKeyPairSync, createPrivateKey, createPublicKey, sign} from 'node:crypto';
import {requestJSON, upstreamFetch, ApiError} from '../app/http.mjs';
import {ugDeviceContext, localDeviceContext, syncDevice} from './device.mjs';
import {isUpstreamModelId} from '../app/gateway-models.mjs';
import {nativeChat, nativeRoute} from './agent.mjs';

const AGENT = 'https://trae-api-cn.mchost.guru';
const OAUTH = 'https://api.trae.com.cn';
const UG = 'https://api.trae.cn';
const CLIENT_ID = 'en1oxy7wnw8j9n';
const DEVICE_CLIENT_ID = 'ono9krqynydwx5';
const DEVICE_EXCHANGE = '/trae/api/v3/oauth/ExchangeToken';
const DEVICE_VERSION = '3.3.100';
const VERSION = '0.1.61';
const SOLO_AGENT_ONLY = new Set(['Doubao-Seed-Code', 'qwen3.8-flash', 'deepseek-v4.1-flash-1214']);
const SOLO_NO_CONFIG_NAME = new Set(['deepseek-v4.1-flash-1214']);
const oauthHeaders = {'Content-Type':'application/json', Accept:'application/json', 'User-Agent':`Trae/${VERSION}`};
const text = value => value == null ? '' : String(value);
const milliseconds = value => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : 0;
};

/**
 * 校验业务状态；HTTP 200 不能代替平台业务码。
 */
function checked(data, requireCode = false) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ApiError('Trae 返回了无效数据', 502, 'upstream_error');
  const code = data.code ?? data.Code ?? data.ResponseMetadata?.Error?.Code ?? data.Error?.Code;
  if ((code != null && Number(code) !== 0) || data.ResponseMetadata?.Error || data.Error) {
    const crowded = '当前参与用户太多，请稍后再试';
    const checkinRejection = data.message === crowded ? crowded : '平台拒绝本次签到';
    const messages = {9074:checkinRejection + '。奖励未确认到账',9004:'此设备今日已签到，当前账号未确认领取；请核对官方签到记录',9095:'此设备今日已签到，当前账号未确认领取；请核对官方签到记录',1001:'登录已失效，请在账号管理中重新登录'};
    throw new ApiError(`Trae 拒绝请求（${text(code ?? 'error')}）：${messages[code] || '请在官方客户端核对'}`, code == 1001 ? 401 : 502, `trae_${code ?? 'error'}`);
  }
  if (requireCode && code == null) throw new ApiError('领取响应缺少业务码，请核对官方签到记录', 502, 'upstream_error');
  return data;
}

/**
 * 导入地址仅用于识别已有官方账号配置，不能把凭证发送到任意主机。
 */
function validateAccountSource(input) {
  if (input.region && String(input.region).toLowerCase() !== 'cn') throw new ApiError('Trae 适配器仅支持中国区');
  if (input.domain && !['trae.cn','trae.com.cn'].includes(input.domain)) throw new ApiError('不支持此 Trae 域名');
  for (const key of ['endpoint','apiHost','api_host']) {
    if (!input[key]) continue;
    let url;
    try { url = new URL(input[key]); } catch { throw new ApiError('Trae API 地址无效'); }
    if (url.origin !== OAUTH || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new ApiError('不允许此 Trae API 地址');
  }
}

function jsonParameter(raw) {
  if (raw && typeof raw === 'object') return raw;
  for (let i = 0; i < 2 && typeof raw === 'string'; i++) {
    try { return JSON.parse(raw); } catch { /* 回调可能额外编码一次。 */ }
    try { raw = decodeURIComponent(raw); } catch { break; }
  }
  return {};
}

/**
 * 解析回调中的用户资料和双层编码 JSON，不访问回调地址。
 */
function callbackData(input) {
  const user = jsonParameter(input.userInfo);
  const jwt = jsonParameter(input.userJwt);
  return {
    ...input, uid:input.uid ?? user.UserID, nickname:input.nickname ?? user.ScreenName,
    enterpriseId:input.enterpriseId ?? user.TenantID ?? user.EnterpriseID,
    accessToken:input.accessToken ?? jwt.Token,
    refreshToken:input.refreshToken ?? jwt.RefreshToken,
    expiresAt:input.expiresAt ?? jwt.TokenExpireAt,
  };
}

function readInput(input) {
  if (typeof input === 'string') {
    const raw = input.trim();
    if (raw.startsWith('{')) {
      try { input = JSON.parse(raw); } catch { throw new ApiError('账号 JSON 格式无效'); }
    } else {
      try { input = Object.fromEntries(new URL(raw).searchParams); }
      catch { throw new ApiError('请输入账号 JSON 或完整回调链接'); }
    }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ApiError('账号数据无效');
  validateAccountSource(input);
  if (input.auth) validateAccountSource(input.auth);
  const merged = {...input, ...input.account, ...input.auth};
  validateAccountSource(merged);
  return callbackData(merged);
}

function accountFields(input) {
  const reqSource = input.reqSource ?? input.req_source ?? 2;
  if (![1,2].includes(reqSource)) throw new ApiError('Trae reqSource 只能为 1（IDE）或 2（SOLO）');
  const account = {
    uid:text(input.uid ?? input.UserID), nickname:text(input.nickname ?? input.ScreenName), region:'cn',
    accessToken:text(input.accessToken ?? input.access_token ?? input.Token),
    refreshToken:text(input.refreshToken ?? input.refresh_token ?? input.RefreshToken),
    expiresAt:milliseconds(input.expiresAt ?? input.expires_at ?? input.TokenExpireAt),
    domain:input.domain || 'trae.cn', endpoint:OAUTH,
    enterpriseId:text(input.enterpriseId ?? input.EnterpriseID ?? input.TenantID),
    machineId:text(input.machineId ?? input.machine_id), deviceId:text(input.deviceId ?? input.device_id),
    deviceBrand:text(input.deviceBrand ?? input.x_device_brand), deviceType:text(input.deviceType ?? input.x_device_type),
    osVersion:text(input.osVersion ?? input.x_os_version), appVersion:text(input.appVersion ?? input.x_app_version),
    reqSource,
    devicePrivateKey:text(input.devicePrivateKey),
    deviceRegistered:input.deviceRegistered===true,
    oauthClientId:text(input.oauthClientId) || CLIENT_ID,
  };
  if (account.oauthClientId && ![CLIENT_ID,DEVICE_CLIENT_ID].includes(account.oauthClientId)) throw new ApiError('Trae OAuth 客户端信息无效');
  if (account.deviceRegistered || account.devicePrivateKey) deviceKey(account);
  return account;
}

function deviceKey(account) {
  try {
    if (!account.deviceRegistered || !/^[1-9][0-9]{14,29}$/.test(account.deviceId) || account.oauthClientId !== DEVICE_CLIENT_ID || typeof account.devicePrivateKey !== 'string' || account.devicePrivateKey.length > 8192) throw Error();
    const key = createPrivateKey(account.devicePrivateKey);
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw Error();
    return key;
  } catch { throw new ApiError('Trae 设备凭证无效，请使用官方登录重新授权',409,'trae_device_reauth_required'); }
}

function exchangedAccount(account, data) {
  const result = checked(data).Result;
  if (!result?.Token) throw new ApiError('Trae 授权响应缺少令牌，请重新登录',401,'refresh_failed');
  let expiresAt = milliseconds(result.TokenExpireAt);
  if ((!expiresAt || expiresAt <= Date.now()) && Number(result.TokenExpireDuration) > 0) expiresAt = Date.now() + Number(result.TokenExpireDuration) * 1000;
  return {...account,accessToken:result.Token,refreshToken:result.RefreshToken || account.refreshToken,expiresAt};
}

const deviceOAuthHeaders = account => ({...oauthHeaders,'X-Cloudide-Token':'','X-Device-Id':account.deviceId,'X-Platform-Code':'IDE_PC','X-App-Id':'6eefa01c-1036-4c7e-9ca5-d891f63bfcd8'});

function headers(account, kind = 'solo', stream = false) {
  const h = {...oauthHeaders};
  if (kind === 'oauth') return {...h, 'X-Cloudide-Token':account.accessToken};
  h.Authorization = `Cloud-IDE-JWT ${account.accessToken}`;
  if (account.deviceId) h['X-Device-Id'] = account.deviceId;
  if (kind === 'ug') return {...h, 'X-User-Region':'CN'};
  Object.assign(h, {
    Accept:stream ? 'text/event-stream' : 'application/json',
    'X-Cloudide-Token':account.accessToken, 'X-Ide-Token':account.accessToken,
    'X-App-Id':'6eefa01c-1036-4c7e-9ca5-d891f63bfcd8', 'X-App-Version':'default',
    'X-Ide-Version':VERSION, 'X-Ide-Version-Code':'20260811', 'X-App-Version-Code':'20260811',
    'X-Ide-Version-Type':'stable', 'X-Device-Type':'windows', 'Request-Traffic-Type':'prod',
  });
  if (account.uid) h['X-Uid'] = account.uid;
  if (account.machineId) h['X-Machine-Id'] = account.machineId;
  return h;
}

/** SOLO 数据面要求 15 位设备号和 64 位十六进制机器号；不改写账号的 OAuth 设备绑定。 */
function chatDevice(account) {
  const uid = text(account.uid).trim();
  let deviceId = text(account.deviceId).trim();
  if (!/^\d{15}$/.test(deviceId)) {
    const digest = createHash('sha256').update(`trae-cn-device\0${deviceId}\0${uid}`).digest('hex');
    deviceId = String(100000000000000n + BigInt('0x' + digest.slice(0, 30)) % 900000000000000n);
  }
  let machineId = text(account.machineId).trim();
  if (!/^[a-f0-9]{64}$/i.test(machineId)) machineId = createHash('sha256').update(`trae-cn-machine\0${machineId}\0${uid}`).digest('hex');
  return {deviceId, machineId:machineId.toLowerCase()};
}

function chatHeaders(account) {
  const h = headers(account, 'solo', true);
  const device = chatDevice(account);
  h['X-Device-Id'] = device.deviceId;
  h['X-Machine-Id'] = device.machineId;
  h['X-Request-Id'] = randomUUID();
  return h;
}

async function post(host, path, account, body = {}, kind = 'solo', signal) {
  const h = headers(account, kind);
  if (kind === 'ug') {
    const device = ugDeviceContext(account);
    for (const [header, field] of [['X-Device-Id','deviceId'],['X-Device-Brand','deviceBrand'],['X-Device-Type','deviceType'],['X-Os-Version','osVersion'],['X-App-Version','appVersion']]) if (device[field]) h[header] = device[field];
    if (device.appVersion) h['User-Agent'] = `Trae/${device.appVersion}`;
  }
  return checked(await requestJSON(host + path, {method:'POST', headers:h, body, signal}));
}

/**
 * 轮换 refreshToken 后返回新账号，失败时保留调用方原有凭证。
 */
async function refresh(account) {
  validateAccountSource(account);
  if (!account.refreshToken) throw new ApiError('账号缺少 refreshToken，请重新登录', 401);
  if (account.deviceRegistered || account.devicePrivateKey) {
    const key = deviceKey(account),Timestamp = Math.floor(Date.now()/1000),Nonce = randomBytes(16).toString('hex');
    const message = ['POST',DEVICE_EXCHANGE,DEVICE_CLIENT_ID,account.refreshToken,Timestamp,Nonce].join('\n');
    const Signature = sign('sha256',Buffer.from(message),{key,dsaEncoding:'ieee-p1363'}).toString('base64');
    const data = await requestJSON(OAUTH + DEVICE_EXCHANGE,{method:'POST',headers:deviceOAuthHeaders(account),body:{
      ClientID:DEVICE_CLIENT_ID,RefreshToken:account.refreshToken,DeviceID:account.deviceId,PlatformCode:'IDE_PC',DeviceProof:{Signature,Timestamp,Nonce},
    }});
    return exchangedAccount(account,data);
  }
  const data = await requestJSON(OAUTH + '/cloudide/api/v3/trae/oauth/ExchangeToken', {
    method:'POST', headers:oauthHeaders,
    body:{ClientID:account.oauthClientId || CLIENT_ID, RefreshToken:account.refreshToken, ClientSecret:'-', UserID:''},
  });
  return exchangedAccount(account,data);
}

async function identify(account) {
  const data = await post(OAUTH, '/cloudide/api/v3/trae/GetUserInfo', account, {ReqSource:'IDE', IDEVersion:VERSION}, 'oauth');
  const user = data.Result;
  if (!user?.UserID) throw new ApiError('Trae 未返回用户身份', 502, 'upstream_error');
  return {...account, uid:text(user.UserID), nickname:text(user.ScreenName) || account.nickname, enterpriseId:text(user.EnterpriseID) || account.enterpriseId};
}

/**
 * 已完整保存的账号纯本地导入；缺少凭证或身份时才交换令牌、查询资料。
 */
async function normalize(input) {
  let account = accountFields(readInput(input));
  if (!account.accessToken) account = await refresh(account);
  if (!account.uid) account = await identify(account);
  if (!account.uid || !account.accessToken) throw new ApiError('账号缺少 uid 或 accessToken');
  return account;
}

/**
 * SOLO 目录还含 BYOK 模板和用户自定义中转；仅发布原生可见模型。
 */
async function models(account, { signal } = {}) {
  const data = await post(AGENT, '/api/ide/v1/get_detail_param', account, {
    function:'solo_work_lite', config_names:null, need_prompt:false, current_config_info:null,
    poly_prompt:true, mode_type:null, agent_type:null,
  }, 'solo', signal);
  if (!Array.isArray(data.config_info_list)) throw new ApiError('Trae 模型目录缺失', 502);
  const seen = new Set();
  const result = data.config_info_list.filter(c => {
    const id = c?.config_name;
    if (!isUpstreamModelId(id) || /^custom_model_/i.test(id) || c.display_config?.is_custom_model === true
      || c.config_switch === false || c.is_invisible_to_user === true || seen.has(id)) return false;
    seen.add(id);return true;
  }).map(c => {
    const item = {id:c.config_name, ...modelHints(c), name:c.display_config?.display_name || c.config_name};
    const size = Number(c.max_input_tokens ?? c.maxInputTokens ?? c.model_detail_list?.[0]?.max_input_tokens ?? c.model_detail_list?.[0]?.maxInputTokens);
    if (Number.isFinite(size) && size > 0) item.context_length = size;
    return item;
  });
  if (!result.length) throw new ApiError('Trae 模型目录为空', 502);
  if (account.uid) {
    try {
      const remote = checked(await requestJSON(AGENT+'/api/remote/v1/models?functions=solo_agent_remote,solo_work_remote',
        {headers:headers(account),signal,timeout:8000}));
      for (const group of remote.data?.list ?? []) {
        if (!['solo_agent_remote','solo_work_remote'].includes(group.function)) continue;
        for (const row of group.models ?? []) {
          const id = row?.name;
          if (seen.has(id) || !nativeRoute(id) || row.is_custom_model || row.config_switch===false || row.is_invisible_to_user) continue;
          seen.add(id);
          result.push({id,name:row.display_name || id});
        }
      }
    } catch (error) {
      if (signal?.aborted || error.status===401 || error.status===429) throw error;
      // 可选远程目录暂不可用时保留基础目录。
    }
  }
  return result;
}

/**
 * 仅聚合积分权益，保留原始小数；尚无用量记录的积分包按已用零计算。
 */
async function quota(account, { signal } = {}) {
  const data = await post(UG, '/trae/api/v2/pay/ide_user_ent_usage', account, {}, 'ug', signal);
  if (!Array.isArray(data.user_entitlement_pack_list)) throw new ApiError('Trae 响应缺少权益包列表', 502);
  // 免费订阅等非积分权益也在列表中，不能因它们缺少 credits_limit 而中断整次查询。
  const packages = data.user_entitlement_pack_list.filter(pack => pack?.entitlement_base_info?.quota?.credits_limit !== undefined).map(pack => {
    const info = pack.entitlement_base_info || {};
    const rawLimit = info.quota?.credits_limit;
    const rawUsed = pack.usage?.credits_amount ?? 0;
    if ([rawLimit, rawUsed].some(value => !['number','string'].includes(typeof value) || String(value).trim() === '' || !Number.isFinite(Number(value)))) throw new ApiError('Trae 额度字段不完整', 502);
    const limit = Number(rawLimit), used = Number(rawUsed);
    return {name:text(info.name ?? info.entitlement_name ?? pack.name) || '积分包', limit, used,
      remaining:limit < 0 ? null : Math.max(0, limit - used),
      expiresAt:milliseconds(info.expire_at ?? info.expires_at ?? pack.expire_at) || null};
  });
  const unlimited = packages.some(p => p.limit < 0);
  const limit = packages.filter(p => p.limit >= 0).reduce((sum,p) => sum+p.limit, 0);
  const used = packages.reduce((sum,p) => sum+p.used, 0);
  const remaining = unlimited ? null : packages.reduce((sum,p) => sum+p.remaining, 0);
  return {remaining, limit:unlimited ? null : limit, used, unlimited, packages, unit:'积分'};
}

function checkinRequest(account) {
  const reqSource = account.reqSource ?? 2;
  if (![1,2].includes(reqSource)) throw new ApiError('Trae 签到请求来源无效');
  if (account.deviceRegistered) { deviceKey(account); return {account,body:{}}; }
  return {account,body:{req_source:reqSource}};
}

async function checkin(account) {
  const request = checkinRequest(account);
  const data = await post(UG, '/trae/api/v2/ug/checkin_credits/status', request.account, request.body, 'ug');
  if (typeof data.checked_in !== 'boolean' || typeof data.enable !== 'boolean') throw new ApiError('Trae 签到状态字段缺失', 502);
  return {checkedIn:data.checked_in, enabled:data.enable, reward:data.credits ?? null,
    ...(typeof data.did_checked_in==='boolean'?{deviceCheckedIn:data.did_checked_in}:{})};
}

async function claim(account) {
  const request = checkinRequest(account);
  const data = checked(await post(UG, '/trae/api/v2/ug/checkin_credits/claim', request.account, request.body, 'ug'), true);
  return {claimed:true, reward:data.credits ?? null};
}

/**
 * 构造官方登录地址；设备标识仅在发起登录时生成，随后随账号保存。
 */
async function startLogin({region = 'cn', callbackURL = 'http://127.0.0.1:18080/authorize'} = {}) {
  if (region !== 'cn') throw new ApiError('Trae 适配器仅支持中国区');
  const callback = new URL(callbackURL);
  if (callback.origin !== 'http://127.0.0.1:18080' || callback.pathname !== '/authorize' || callback.search || callback.hash || callback.username || callback.password) throw new ApiError('Trae 登录回调必须使用本机 18080 端口');
  const machineId = randomBytes(16).toString('hex');
  const deviceId = (BigInt('0x'+randomBytes(8).toString('hex')) % 900000000000000n + 100000000000000n).toString();
  const {privateKey} = generateKeyPairSync('ec',{namedCurve:'prime256v1',privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}});
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const deviceContext = await localDeviceContext({reqSource:1, deviceId});
  const state = randomBytes(16).toString('hex');
  const url = new URL('https://www.trae.cn/authorization');
  url.search = new URLSearchParams({
    login_version:'1', auth_from:'trae', login_channel:'native_ide', plugin_version:'2.3.83560',
    auth_type:'local', client_id:DEVICE_CLIENT_ID, redirect:'0', login_trace_id:state, auth_callback_url:callbackURL,
    machine_id:machineId, device_id:deviceId, x_device_id:deviceId, x_machine_id:machineId,
    x_device_brand:deviceContext.deviceBrand || '', x_device_type:deviceContext.deviceType || '', x_os_version:deviceContext.osVersion || '', x_app_version:deviceContext.appVersion || DEVICE_VERSION, x_app_type:'stable',
    code_challenge:codeChallenge,code_challenge_method:'S256',channel_name:'common',x_env:'',
  }).toString();
  return {url:url.href,state,machineId,deviceId,deviceContext,callbackURL,codeVerifier,devicePrivateKey:privateKey};
}

/**
 * 拒绝无关联或互相矛盾的回调，避免外部请求替换当前登录账号。
 */
function matchesCallback(pending, rawURL) {
  try {
    const url = new URL(rawURL), expected = new URL(pending.callbackURL);
    if (url.origin !== expected.origin || url.pathname !== expected.pathname) return false;
    const q = url.searchParams;
    const trace = q.get('loginTraceID') || q.get('login_trace_id');
    const machine = q.get('machine_id'), device = q.get('device_id');
    if ((trace && trace !== pending.state) || (machine && machine !== pending.machineId) || (device && device !== pending.deviceId)) return false;
    return Boolean((trace && trace === pending.state) || (machine === pending.machineId && device === pending.deviceId && machine && device));
  } catch { return false; }
}

async function completeLogin(pending, rawURL) {
  if (!matchesCallback(pending, rawURL)) throw new ApiError('登录回调与当前登录请求不匹配', 400, 'invalid_callback');
  const query = new URL(rawURL).searchParams;
  if (pending.codeVerifier) {
    let host;try { host = new URL(query.get('host') || OAUTH); } catch { throw new ApiError('登录回调 API 地址无效',400,'invalid_callback'); }
    if (![OAUTH,UG].includes(host.origin) || host.pathname !== '/' || host.username || host.password || host.search || host.hash) throw new ApiError('登录回调 API 地址无效',400,'invalid_callback');
    const info = jsonParameter(query.get('authCodeInfo'));
    const code = info.AuthCode || query.get('code');
    if (typeof code !== 'string' || !code || code.length > 4096) throw new ApiError('登录回调缺少授权码，请重新官方登录',400,'invalid_callback');
    let account = {...pending.deviceContext,deviceId:pending.deviceId,machineId:pending.machineId,devicePrivateKey:pending.devicePrivateKey,deviceRegistered:true,oauthClientId:DEVICE_CLIENT_ID,reqSource:1,region:'cn',domain:'trae.cn',endpoint:OAUTH};
    const publicKey = createPublicKey(deviceKey(account)).export({type:'spki',format:'pem'});
    const version = account.appVersion || DEVICE_VERSION;
    const data = await requestJSON(host.origin + DEVICE_EXCHANGE,{method:'POST',headers:deviceOAuthHeaders(account),body:{
      ClientID:DEVICE_CLIENT_ID,AuthCode:code,CodeVerifier:pending.codeVerifier,IDEVersion:version,
      DeviceInfo:{DeviceID:account.deviceId,MachineID:account.machineId,PlatformCode:'IDE_PC',DeviceType:'PC',DeviceName:'',DeviceModel:'',ClientVersion:version,DevicePublicKey:publicKey,DeviceBrand:'',DeviceCPU:'',OSInfo:'',OSVersion:''},
    }});
    account = exchangedAccount(account,data);
    if (!account.refreshToken) throw new ApiError('Trae 授权响应缺少刷新令牌，请重新登录',502,'refresh_failed');
    return identify(account);
  }
  let account = accountFields(readInput(rawURL));
  account.machineId = pending.machineId;
  account.deviceId = pending.deviceId;
  for (const field of ['deviceBrand','deviceType','osVersion','appVersion']) if (pending.deviceContext?.[field]) account[field] = pending.deviceContext[field];
  if (account.refreshToken) account = await refresh(account);
  if (!account.accessToken) throw new ApiError('登录回调缺少令牌');
  if (!account.uid || !account.nickname) account = await identify(account);
  return account;
}

// 部分 SOLO 模型要求单条系统指令和交替对话。只合并 Codex 请求中相邻的同角色纯文本。
function soloMessages(messages) {
  if (!messages.some(message => message.role === 'developer')) return messages;
  const result = [];
  let pending;
  for (const message of messages) {
    if (message.role === 'developer') message.role = 'system';
    const parts = typeof message.content === 'string' ? [{type:'text',text:message.content}] : message.content;
    if (!['system','user'].includes(message.role) || Object.keys(message).some(key => !['role','content'].includes(key)) ||
        !Array.isArray(parts) || !parts.length || !parts.every(part => part?.type === 'text' && typeof part.text === 'string' &&
          Object.keys(part).every(key => ['type','text'].includes(key)))) {
      pending = undefined;
      result.push(message);
      continue;
    }
    if (pending?.role !== message.role) {
      pending = {role:message.role,content:[{type:'text',text:''}]};
      result.push(pending);
    } else pending.content[0].text += '\n\n';
    pending.content[0].text += parts.map(part => part.text).join('\n\n');
  }
  return result;
}

function firstUserBasis(messages) {
  for (const message of messages) {
    if (message?.role !== 'user') continue;
    if (typeof message.content === 'string' && message.content.trim()) return message.content.trim();
    if (!Array.isArray(message.content)) continue;
    const parts = message.content.map(part => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      if (typeof part.text === 'string') return part.text;
      const image = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      return typeof image === 'string' ? '[image:' + createHash('sha256').update(image).digest('hex').slice(0, 16) + ']' : '';
    }).filter(Boolean).join('\n').trim();
    if (parts) return parts;
  }
  return JSON.stringify(messages.slice(0, 1));
}

function stableUUID(value) {
  const bytes = createHash('sha256').update(value).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

function soloSession(account, body, messages) {
  const explicit = [body.session_id, body.conversation_id, body.conversation?.id, body.metadata?.session_id]
    .find(value => typeof value === 'string' && value.trim());
  const basis = explicit ? `session|${explicit.trim()}` : `first|${firstUserBasis(messages)}`;
  return stableUUID(`trae-solo|${text(account.uid)}|${basis}`);
}

function soloTools(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.filter(tool => tool?.function && typeof tool.function.name === 'string' && tool.function.name.trim()).map(tool => {
    const result = structuredClone(tool);
    if (result.function.parameters && typeof result.function.parameters === 'object') result.function.parameters = JSON.stringify(result.function.parameters);
    return result;
  });
}

/** 保留历史内容与工具结果，将 OpenAI 请求转成 SOLO 所需的内容数组。 */
async function chat(account, body, {signal} = {}) {
  const model = text(body.model).trim() || 'glm-5.2';
  const messages = soloMessages(structuredClone(body.messages || [])).map(message => {
    if (typeof message.content === 'string') message.content = [{type:'text', text:message.content}];
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      message.tool_calls = message.tool_calls.map(call => {
        if (call.function) {call.function_call = call.function; delete call.function;}
        return call;
      }).filter(call => call.function_call?.name?.trim());
      if (!message.tool_calls.length) delete message.tool_calls;
    }
    return message;
  });
  const names = new Map();
  for (const message of messages) if (message.role === 'assistant') for (const call of message.tool_calls || []) {
    if (call.id && call.function_call?.name) names.set(call.id, call.function_call.name);
  }
  for (const message of messages) if (message.role === 'tool' && message.tool_call_id && !message.name && names.has(message.tool_call_id)) message.name = names.get(message.tool_call_id);
  if (!messages.length) throw new ApiError('Trae 对话消息不能为空', 400, 'invalid_request');
  const rawMax = body.max_tokens ?? body.max_completion_tokens ?? 1000000;
  const maxTokens = Number(rawMax);
  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) throw new ApiError('max_tokens 必须是正整数', 400, 'invalid_request');
  const payload = {
    messages,
    function:SOLO_AGENT_ONLY.has(model) ? 'solo_agent_remote' : 'solo_work_lite',
    stream:true,
    model,
    max_tokens:maxTokens,
    session_id:soloSession(account, body, messages),
    request_id:randomUUID(),
  };
  if (!SOLO_NO_CONFIG_NAME.has(model)) payload.config_name = model;
  const choice = typeof body.tool_choice === 'string' ? body.tool_choice.toLowerCase().trim() : body.tool_choice?.type;
  const tools = choice === 'none' ? [] : soloTools(body.tools);
  if (tools.length) payload.tools = tools;
  const route = nativeRoute(model);
  if (route) return nativeChat(route,payload,chatHeaders(account),signal);
  for (const field of ['temperature','top_p','frequency_penalty','presence_penalty','stop']) if (body[field] !== undefined) payload[field] = body[field];
  return upstreamFetch(AGENT + '/api/agent/v3/llm_utils_chat', {
    method:'POST', headers:chatHeaders(account), body:JSON.stringify(payload), signal,
  });
}

export default {normalize, refresh, models, quota, checkin, claim, startLogin, syncDevice,
  pollLogin:async () => ({status:'pending'}), matchesCallback, completeLogin, chat, streamFormat:'solo'};
