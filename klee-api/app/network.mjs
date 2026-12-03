import {networkInterfaces} from 'node:os';
import {isIP} from 'node:net';
import {ApiError} from './http.mjs';

const loopback=new Set(['127.0.0.1','::1','::ffff:127.0.0.1']);
const apiPaths=new Set(['/v1/models','/v1/chat/completions','/v1/images/generations']);
export function isPrivateIPv4(address){
  if(isIP(address)!==4)return false;
  const [a,b]=address.split('.').map(Number);
  return a===10||a===172&&b>=16&&b<=31||a===192&&b===168;
}

/** 局域网只开放鉴权后的模型接口；账号、密钥和控制台仍要求回环来源。 */
export function gatewayNetwork(config,{interfaces=networkInterfaces()}={}){
  const enabled=config.gateway.lanAccess===true,port=config.ports.gateway;
  const addresses=[...new Set(Object.values(interfaces).flat().filter(value=>value&&!value.internal&&value.family==='IPv4'&&isPrivateIPv4(value.address)).map(value=>value.address))];
  const localHosts=new Set(['127.0.0.1:'+port,'localhost:'+port]);
  const hosts=new Set([...localHosts,...(enabled?addresses.map(address=>address+':'+port):[])]);
  return {
    host:enabled?'0.0.0.0':'127.0.0.1',
    baseURLs:enabled?addresses.map(address=>`http://${address}:${port}/v1`):[],
    check(req,path){
      if(!hosts.has(req.headers.host))throw new ApiError('无效的网关 Host',400,'invalid_host');
      const peer=req.socket.remoteAddress;
      if(loopback.has(peer)&&localHosts.has(req.headers.host))return;
      if(!enabled||!isPrivateIPv4(String(peer||'').replace(/^::ffff:/,'')))throw new ApiError('仅允许本机或已启用的局域网客户端访问',403,'invalid_network');
      if(!apiPaths.has(path))throw new ApiError('账号、登录和密钥管理请在服务端电脑的本机控制台操作',403,'local_console_required');
    },
    allowsOrigin(origin,path){
      if(!enabled||!apiPaths.has(path))return false;
      try{
        const url=new URL(origin);
        return ['http:','https:'].includes(url.protocol)&&url.origin===origin&&!url.username&&!url.password&&(isPrivateIPv4(url.hostname)||['localhost','127.0.0.1','[::1]'].includes(url.hostname));
      }catch{return false;}
    },
  };
}
