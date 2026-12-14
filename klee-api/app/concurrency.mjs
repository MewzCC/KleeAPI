import {ApiError} from './http.mjs';
import {defaultChatConcurrency} from './config.mjs';

/** 同步占用、幂等释放；超过容量直接拒绝，不创建等待队列。 */
export function createConcurrencyLimiter({limit=defaultChatConcurrency,code='concurrency_limit',message=`文本并发已达到配置上限 ${limit}，请稍后重试`}={}){
  if(!Number.isSafeInteger(limit)||limit<0)throw new ApiError('无效的并发上限',500,'invalid_config');
  let active=0;
  return {
    get active(){return active;},
    acquire(){
      if(limit>0&&active>=limit)throw new ApiError(message,429,code);
      active++;let released=false;
      return ()=>{if(!released){released=true;active--;}};
    },
  };
}
