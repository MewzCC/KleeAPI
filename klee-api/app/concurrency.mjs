import {ApiError} from './http.mjs';

export const modelConcurrency=3;
/** 同步占用、幂等释放；超过容量直接拒绝，不创建等待队列。 */
export function createConcurrencyLimiter({limit=modelConcurrency,code='concurrency_limit',message='最多同时执行 3 个文本请求，请在一个请求结束后重试'}={}){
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
