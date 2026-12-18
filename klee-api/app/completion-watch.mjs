import {ApiError} from './http.mjs';

export const completionIdleMs = 300000;
export const heartbeatMs = 15000;

// Only model output advances this clock. SSE comments keep the connection alive
// without acknowledging an upstream attempt or postponing its deadline.
export function watchCompletion(req,res,controller,{
  firstMs, firstError, idleMs = completionIdleMs, stream = false, heartbeat = heartbeatMs,
  now = () => performance.now(),
}){
  const {signal} = controller;
  let lastOutput, pulse, disconnected, closed = false;
  let timer = setTimeout(() => controller.abort(firstError()), Math.max(1,firstMs));
  // A busy stream only updates a timestamp, without allocating a timer per token.
  function checkIdle(){
    if(closed || signal.aborted)return;
    const remaining = idleMs - (now() - lastOutput);
    if(remaining > 0)timer = setTimeout(checkIdle, Math.ceil(remaining));
    else controller.abort(new ApiError('模型长时间没有新的有效输出',504,'upstream_idle_timeout'));
  }
  function disconnect(source){
    if(signal.aborted || res.writableEnded)return;
    disconnected = source;
    controller.abort(new ApiError('下游连接已断开',499,'request_canceled'));
  }
  const abort = () => disconnect('request_aborted');
  const close = () => disconnect('response_closed');
  req.once('aborted',abort);
  res.once('close',close);
  if(req.aborted)abort();
  else if(res.destroyed)close();

  function progress(){
    if(closed || signal.aborted)return;
    if(lastOutput === undefined){
      clearTimeout(timer);
      timer = setTimeout(checkIdle,idleMs);
      if(stream) pulse = setInterval(() => {
        if(!res.headersSent || res.destroyed || res.writableEnded || res.writableNeedDrain || signal.aborted)return;
        res.write(': keep-alive\n\n');
      },heartbeat);
    }
    lastOutput = now();
  }
  function finish(record){
    closed = true;
    clearTimeout(timer);
    clearInterval(pulse);
    req.off('aborted',abort);
    res.off('close',close);
    if(record?.httpStatus === 499){
      record.disconnectSource = disconnected || (signal.aborted ? 'gateway_abort' : 'upstream_cancel');
      record.outputStarted = lastOutput !== undefined;
      record.lastOutputAgoMs = record.outputStarted ? Math.round(now()-lastOutput) : null;
    }
  }
  return {progress,finish};
}
