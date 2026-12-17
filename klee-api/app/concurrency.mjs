import {ApiError} from './http.mjs';
import {defaultChatConcurrency} from './config.mjs';

/** 保留结果顺序，所有任务结束前不释放批次锁。签到和监控仍默认三个账号。 */
export async function mapAccounts(accounts,read,limit=3){
  const rows=new Array(accounts.length);let next=0;
  const workers=await Promise.allSettled(Array.from({length:Math.min(limit,accounts.length)},async()=>{
    while(next<accounts.length){const index=next++;rows[index]=await read(accounts[index]);}
  }));
  const failed=workers.find(worker=>worker.status==='rejected');
  if(failed)throw failed.reason;
  return rows;
}

/** 多批号池查询共用同一个上限。归还名额时直接交给等待者，避免新任务插队。 */
export function createProbeQueue(limit){
  const waiting=[];
  let active=0;
  return async function run(read,{optional=false}={}){
    if(active<limit)active++;
    else if(optional)return null;
    else await new Promise(resolve=>waiting.push(resolve));
    try{return await read();}
    finally{
      if(waiting.length)waiting.shift()();
      else active--;
    }
  };
}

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
