import {existsSync,lstatSync,mkdirSync,readFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import {atomicWrite} from './store.mjs';
import {ApiError} from './http.mjs';
import {isGatewayModelId as validId, routingPlatforms} from './gateway-models.mjs';

const clean=value=>String(value??'').replace(/\b(?:sk-|klee-)[a-z0-9._-]{6,}/gi,'[已隐藏]').replace(/[\x00-\x1f\x7f]/g,' ').slice(0,240);
/** Manual gateway checks affect discovery only. Inference never reads or updates these results. */
export function createModelHealth({file,legacyFile,clock=Date.now}={}){
  let defaultPlatform=null, defaultRegion=null;
  function routeRegion(platform, region) {
    if (platform === 'workbuddy' && region == null) return 'cn';
    if (platform === 'workbuddy' && ['cn','global'].includes(region)) return region;
    if (region == null) return null;
    throw new ApiError('仅 WorkBuddy 可指定国内版或国际版',400,'invalid_model_route');
  }
  const models=new Map(),results=new Map(),versions=new Map(),testing=new Set();let warning='';
  try{
    const source=file&&existsSync(file)?file:legacyFile&&existsSync(legacyFile)?legacyFile:null;
    if(source){
      if(lstatSync(source).isSymbolicLink()||lstatSync(source).size>8*1024*1024)throw Error();
      const data=JSON.parse(readFileSync(source,'utf8'));
      if(![1,2].includes(data.version)||!Array.isArray(data.models)||!Array.isArray(data.results)||data.models.length>5000||data.results.length>20000)throw Error();
      if(data.defaultPlatform!=null&&!routingPlatforms.includes(data.defaultPlatform))throw Error();
      defaultPlatform=data.defaultPlatform??null;
      defaultRegion=routeRegion(defaultPlatform,data.defaultRegion);
      for(const m of data.models){
        if(!validId(m.id)||typeof m.enabled!=='boolean'||(m.primaryPlatform!=null&&!routingPlatforms.includes(m.primaryPlatform)))throw Error();
        models.set(m.id,{id:m.id,name:clean(m.name||m.id),enabled:m.enabled,manualDisabled:m.manualDisabled===true,primaryPlatform:m.primaryPlatform??null,primaryRegion:routeRegion(m.primaryPlatform,m.primaryRegion)});
      }
      // Account probes from v1 are not gateway results; leave the original file intact.
      if(data.version===2)for(const r of data.results){if(!models.has(r.id)||!['available','failed'].includes(r.status)||!Number.isFinite(r.checkedAt))throw Error();results.set(r.id,{id:r.id,status:r.status,sources:Array.isArray(r.sources)?r.sources.filter(v=>typeof v==='string'):undefined,checkedAt:r.checkedAt,durationMs:Number.isFinite(r.durationMs)?r.durationMs:null,errorCode:clean(r.errorCode),errorMessage:clean(r.errorMessage)});}
    }
  }catch{defaultPlatform=null;defaultRegion=null;models.clear();results.clear();warning='网关检测记录无法读取，请保留原文件并检查配置；正常模型调用不受检测记录影响。';}
  function save(entries=models,platform=defaultPlatform,region=defaultRegion){
    if(warning)return;
    try{if(file){mkdirSync(dirname(file),{recursive:true,mode:0o700});if(existsSync(file)&&lstatSync(file).isSymbolicLink())throw Error();atomicWrite(file,JSON.stringify({version:2,defaultPlatform:platform,defaultRegion:region,models:[...entries.values()],results:[...results.values()]}));}}
    catch{warning='网关检测记录保存失败，正常模型调用不受检测记录影响。';}
  }
  const api={
    get warning(){return warning;},
    register(entries){let changed=false;for(const m of entries){if(!validId(m.id))continue;if(!models.has(m.id)){if(models.size>=5000)throw new ApiError('模型目录超过检测容量',503,'model_catalog_limit');models.set(m.id,{id:m.id,name:clean(m.name||m.id),primaryPlatform:null,primaryRegion:null,enabled:true});changed=true;}}if(changed)save();},
    get defaultPlatform(){return defaultPlatform;},
    get defaultRegion(){return defaultRegion;},
    setDefaultPlatform(platform,region){
      if(warning)throw new ApiError(warning,503,'model_health_unavailable');
      if(platform!==null&&!routingPlatforms.includes(platform))
        throw new ApiError('全局主路由平台无效',400,'invalid_model_route');
      const selected=routeRegion(platform,region);
      if(platform===defaultPlatform&&selected===defaultRegion)return;
      save(models,platform,selected);
      if(warning)throw new ApiError(warning,503,'model_health_unavailable');
      defaultPlatform=platform;
      defaultRegion=selected;
    },
    primary(id){return models.get(id)?.primaryPlatform??defaultPlatform;},
    region(id){
      const model=models.get(id);
      return model?.primaryPlatform ? model.primaryRegion : defaultRegion;
    },
    setPrimary(id,platform,available,region){
      if(warning)throw new ApiError(warning,503,'model_health_unavailable');
      if(!models.has(id)||!available||(platform!==null&&(!routingPlatforms.includes(platform)||!available.includes(platform))))
        throw new ApiError('请选择该模型的来源平台或自动路由',400,'invalid_model_route');
      const next=new Map(models);
      next.set(id,{...models.get(id),primaryPlatform:platform,primaryRegion:routeRegion(platform,region)});
      save(next);
      if(warning)throw new ApiError(warning,503,'model_health_unavailable');
      models.set(id,next.get(id));
    },
    enabled(id){return models.get(id)?.enabled!==false;},
    begin(id){const version=(versions.get(id)||0)+1;versions.set(id,version);return version;},
    setTesting(id,value){if(value)testing.add(id);else testing.delete(id);},
    setEnabled(id,enabled){if(warning)throw new ApiError(warning,503,'model_health_unavailable');if(!models.has(id)||typeof enabled!=='boolean')throw new ApiError('模型或启用状态无效',400,'invalid_model_health');if(enabled&&results.get(id)?.status==='failed')throw new ApiError('网关检测失败，请重新检测后启用',409,'model_not_verified');models.get(id).enabled=enabled;models.get(id).manualDisabled=!enabled;save();if(warning)throw new ApiError(warning,503,'model_health_unavailable');},
    record(id,outcome,version){
      if(warning||!validId(id)||version!==undefined&&versions.get(id)!==version)return false;
      if(!models.has(id))api.register([{id}]);
      if(version===undefined)api.begin(id);
      const status=outcome.status==='available'?'available':'failed';
      results.set(id,{id,status,sources:outcome.sources,checkedAt:clock(),durationMs:Number.isFinite(outcome.durationMs)?Math.max(0,outcome.durationMs):null,errorCode:clean(outcome.errorCode),errorMessage:clean(outcome.errorMessage)});
      models.get(id).enabled=status==='available';
      if(status==='available')models.get(id).manualDisabled=false;
      save();return true;
    },
    // A failed check only covers the sources present when it ran. Old checks tried one source.
    reconcile(entries){
      if(warning)return;
      let changed=false;
      for(const {id,sources} of entries){
        const result=results.get(id);
        if(result?.status!=='failed'||testing.has(id))continue;
        const untested=result.sources ? sources.some(source=>!result.sources.includes(source)) : sources.length>1;
        if(!untested)continue;
        results.delete(id);
        models.get(id).enabled=!models.get(id).manualDisabled;
        changed=true;
      }
      if(changed)save();
    },
    rows(entries){
      api.register(entries);const live=new Map(entries.map(m=>[m.id,m]));
      return [...models.values()].filter(m=>live.has(m.id)).map(m=>{
        const result=results.get(m.id),status=testing.has(m.id)?'testing':result?.status||'unknown';
        const current=live.get(m.id);
        if(current.capabilities?.supportedEndpoints.length===0){
          return {id:m.id,name:clean(current.name||m.id),platform:current.platform,platforms:current.platforms,
            ...current.capabilities,enabled:false,canEnable:false,testable:false,status:'unsupported',
            checkedAt:null,durationMs:null,errorCode:'unsupported_model_endpoint',errorMessage:'网关尚未接入该生成接口'};
        }
        return {id:m.id,...current.capabilities,enabled:m.enabled,primaryPlatform:m.primaryPlatform,primaryRegion:m.primaryRegion,name:clean(current.name||m.id),platform:current.platform,platforms:current.platforms,testable:current.testable===true,canEnable:!warning&&result?.status!=='failed',status,checkedAt:result?.checkedAt??null,durationMs:result?.durationMs??null,errorCode:result?.errorCode||'',errorMessage:result?.errorMessage||''};
      });
    },
  };return api;
}

/** A single user-triggered scan, bounded concurrency, and cancellation of active and queued probes. */
export function createModelTests({health,load,probe,concurrency=2,timeoutMs=30000}={}){
  let current=null,controller,work=Promise.resolve(),starting=false,closed=false,units=[],cursor=0;
  const activeModels=new Map(),selectedModels=new Set();
  const pendingModels=()=>[...new Set([...activeModels.keys(),...units.slice(cursor).map(unit=>unit.id)])];
  const job=()=>current?{...current,pendingModelIds:current.status==='running'?pendingModels():[]}:null;
  return {
    job,
    async snapshot(){const models=health.rows(await load());return {models,job:job(),warning:health.warning,routingPlatforms,defaultPlatform:health.defaultPlatform,defaultRegion:health.defaultRegion};},
    async start(ids,apiKey){
      if(closed)throw new ApiError('模型检测已关闭',503,'model_test_closed');
      if(ids!==undefined&&(!Array.isArray(ids)||!ids.length||ids.length>5000||ids.some(id=>!validId(id))))throw new ApiError('请选择有效的规范模型 ID',400,'invalid_model_test');
      if(starting||current?.status==='running'&&!ids)throw new ApiError('已有检测任务，可选择其他模型加入队列',409,'model_test_busy');
      starting=true;
      try{
        const entries=await load();health.register(entries);if(health.warning)throw new ApiError(health.warning,503,'model_health_unavailable');
        if(closed)throw new ApiError('模型检测已关闭',503,'model_test_closed');
        if(ids?.some(id=>!entries.some(m=>m.id===id)))throw new ApiError('所选模型已不在当前目录中',400,'invalid_model_test');
        const selected=entries.filter(m=>!ids||ids.includes(m.id)),requested=selected.filter(m=>m.testable).map(m=>({id:m.id,platform:m.platform,...(m.sources?{sources:m.sources}:{})}));
        if(!requested.length)throw new ApiError('暂无可调用的网关模型，请刷新模型目录',409,'no_testable_model');
        if(current?.status==='running'){
          const pending=new Set(pendingModels()),additions=requested.filter(unit=>!pending.has(unit.id));
          if(controller.signal.aborted||!ids||!additions.length)throw new ApiError('所选模型均已在检测队列中或任务正在停止，请勿重复提交',409,'model_test_busy');
          // Reuse the same workers and concurrency limit; no additional full scan.
          units.splice(cursor,0,...additions);current.total+=additions.length;
          for(const unit of additions)selectedModels.add(unit.id);current.modelCount=selectedModels.size;
          return job();
        }
        controller=new AbortController();const signal=controller.signal;
        units=requested;cursor=0;activeModels.clear();selectedModels.clear();for(const model of selected)selectedModels.add(model.id);
        current={id:randomUUID(),status:'running',startedAt:Date.now(),finishedAt:null,modelCount:selected.length,total:units.length,completed:0,available:0,failed:0};
        work=(async()=>{
          await Promise.all(Array.from({length:Math.min(concurrency,units.length)},async()=>{
            while(!signal.aborted&&cursor<units.length){
              const unit=units[cursor++],version=health.begin(unit.id),attempt=new AbortController(),started=performance.now();health.setTesting(unit.id,true);
              activeModels.set(unit.id,(activeModels.get(unit.id)||0)+1);
              const timer=setTimeout(()=>attempt.abort(new ApiError('模型在 30 秒内未返回有效输出',504,'model_test_timeout')),timeoutMs);
              try{const combined=AbortSignal.any([signal,attempt.signal]);await probe(unit,combined,()=>clearTimeout(timer),apiKey);if(combined.aborted)throw combined.reason;health.record(unit.id,{status:'available',autoEnable:true,durationMs:Math.round(performance.now()-started)},version);current.available++;}
              catch(error){if(!signal.aborted){const failure=attempt.signal.aborted?attempt.signal.reason:error;if(![409,429,499].includes(failure.status))health.record(unit.id,{status:'failed',sources:unit.sources,errorCode:failure.code||'upstream_error',errorMessage:failure.message||'模型检测失败',durationMs:Math.round(performance.now()-started)},version);current.failed++;}}
              finally{clearTimeout(timer);health.setTesting(unit.id,false);const count=activeModels.get(unit.id)-1;if(count)activeModels.set(unit.id,count);else activeModels.delete(unit.id);current.completed++;}
            }
          }));
          current.status=signal.aborted?'canceled':'completed';current.finishedAt=Date.now();
        })();
        return job();
      }finally{starting=false;}
    },
    cancel(){controller?.abort(new ApiError('模型检测已停止',499,'request_canceled'));},
    idle:()=>work,
    async close(){closed=true;controller?.abort(new ApiError('服务已关闭',499,'request_canceled'));await work;},
  };
}
