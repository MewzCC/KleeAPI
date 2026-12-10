import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { createService } from '../klee-api/app/server.mjs';
import qoder from '../klee-api/Klee-qoder-web/provider.mjs';

const day = 24 * 60 * 60 * 1000;
function read(service, path = '/api/checkin', method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = httpRequest({hostname:'127.0.0.1',port:service.server.address().port,path,method,
      headers:{Host:'127.0.0.1:'+service.config.ports[service.store.platform],Authorization:'Bearer '+service.store.apiKey,'Content-Type':'application/json'}},res=>{
      let text='';res.on('data',part=>{text+=part;});res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(text)}));
    });
    req.on('error',reject);req.end(method==='POST'?'{}':undefined);
  });
}
async function fixture(t, platform, refresh) {
  const base=await mkdtemp(join(tmpdir(),'klee-expiry-'));
  const service=await createService({platform,base,protectKey:false,callback:false,adapter:{normalize:async a=>a,refresh,
    checkin:async()=>({enabled:true,checkedIn:false})}});
  t.after(async()=>{await service.close();await rm(base,{recursive:true,force:true});});
  await new Promise(resolve=>service.server.listen(0,'127.0.0.1',resolve));
  return service;
}

for(const platform of ['workbuddy','trae','qoder'])test(`${platform} renews on use only below five days and preserves account selection`,async t=>{
  const now=Date.now(),calls=[];t.mock.method(Date,'now',()=>now);
  const service=await fixture(t,platform,async a=>{calls.push(a.uid);return {...a,accessToken:'new-'+a.uid,refreshToken:'rotated-'+a.uid,expiresAt:now+10*day};});
  for(const [uid,expiresAt,refreshToken,enabled]of [['boundary',now+5*day,'refresh',true],['soon',now+5*day-1,'refresh',true],['expired',now-1,'refresh',true],['unknown',0,'refresh',true],['no-refresh',now+day,'',true],['disabled',now+day,'refresh',false]]){
    await service.store.save({uid,accessToken:'old-'+uid,refreshToken,expiresAt,enabled},uid==='boundary');
  }
  assert.deepEqual(calls,[],'saving accounts must not create a background task');
  const result=await read(service);
  assert.equal(result.status,200);
  assert.deepEqual(calls,['soon','expired']);
  assert.equal(service.store.get('soon').refreshToken,'rotated-soon');
  assert.equal(service.store.state.activeUid,'boundary');
  await read(service);assert.deepEqual(calls,['soon','expired']);
});

test('short-lived tokens are renewed once early, reused and renewed again near actual expiry',async t=>{
  let now=Date.now(),calls=0;t.mock.method(Date,'now',()=>now);
  const service=await fixture(t,'workbuddy',async a=>({...a,accessToken:'new-'+(++calls),refreshToken:'rotated-'+calls,expiresAt:now+3600000}));
  await service.store.save({uid:'short',accessToken:'old',refreshToken:'refresh',expiresAt:now+3600000});
  await read(service);assert.equal(calls,1);
  await read(service);assert.equal(calls,1,'a provider-issued one-hour token must not refresh on every page read');
  now+=56*60000;
  await read(service);assert.equal(calls,2);
  await read(service,'/api/accounts/short/refresh','POST');assert.equal(calls,3,'manual refresh still forces renewal');
});

test('crossing the five-day boundary of a long-lived replacement still triggers the next early renewal',async t=>{
  let now=Date.now(),calls=0;t.mock.method(Date,'now',()=>now);
  const service=await fixture(t,'trae',async a=>({...a,accessToken:'new-'+(++calls),expiresAt:now+10*day}));
  await service.store.save({uid:'long',accessToken:'old',refreshToken:'refresh',expiresAt:now+4*day});
  await read(service);assert.equal(calls,1);
  now+=5*day+1;
  await read(service);assert.equal(calls,2);
});

test('Qoder checks device authorization independently at five days without rotating a healthy job token',async t=>{
  const now=Date.now(),paths=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    paths.push(new URL(url).pathname);
    assert.equal(JSON.parse(init.body).refresh_token,'device-refresh');
    return Response.json({code:0,device_token:'new-device',refresh_token:'new-device-refresh',expire_time:Math.floor(now/1000)+10*24*3600});
  });
  const a={uid:'cn:test',region:'cn',accessToken:'job-token',refreshToken:'job-refresh',expiresAt:now+10*day,deviceToken:'old-device',deviceRefreshToken:'device-refresh',deviceExpiresAt:now+4*day};
  const next=await qoder.refresh(a);
  assert.deepEqual(paths,['/api/v1/deviceToken/refresh']);
  assert.equal(next.deviceToken,'new-device');assert.equal(next.accessToken,'job-token');
});
