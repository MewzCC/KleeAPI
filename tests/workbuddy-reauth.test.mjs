import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { createService } from '../klee-api/app/server.mjs';
import { ApiError, requestJSON, sessionRevoked, upstreamErrorDetail } from '../klee-api/app/http.mjs';

const day = 24 * 60 * 60 * 1000;
const revoked = () => new ApiError('上游返回 HTTP 401', 401, 'upstream_http_error', 'Session has been revoked, please login again');

function call(service, path, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest({hostname:'127.0.0.1',port:service.server.address().port,path,method,
      headers:{Host:'127.0.0.1:'+service.config.ports.workbuddy,Authorization:'Bearer '+service.store.apiKey,'Content-Type':'application/json'}},res=>{
      let text='';res.on('data',part=>{text+=part;});res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(text)}));
    });
    req.on('error',reject);req.end(payload);
  });
}

async function fixture(t, upstream) {
  const base = await mkdtemp(join(tmpdir(), 'klee-reauth-'));
  const service = await createService({platform:'workbuddy',base,protectKey:false,callback:false,adapter:{
    normalize: async a => a,
    quota: async a => upstream.quota(a),
    checkin: async a => upstream.checkin(a),
    models: async a => [{id:'demo'}],
    refresh: async a => upstream.refresh(a),
    startLogin: async ({region}) => ({region, url:'https://login.test/' + region}),
    pollLogin: async data => ({status:'ready', account:await upstream.login(data)}),
  }});
  t.after(async () => { await service.close(); await rm(base, {recursive:true,force:true}); });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  return service;
}

test('targeted login uses the stored region, restores only that account and keeps the active selection', async t => {
  const service = await fixture(t, {
    login: async ({region}) => ({uid:'target',region,accessToken:'new',refreshToken:'new-refresh'}),
  });
  await service.store.save({uid:'target',region:'global',accessToken:'old'});
  await service.store.save({uid:'current',region:'cn',accessToken:'other'});
  await service.store.requireReauth('target');
  const start = await call(service, '/api/login', 'POST', {uid:'target'});
  assert.equal(start.data.url, 'https://login.test/global');
  const result = await call(service, '/api/login/' + start.data.id);
  assert.equal(result.data.status, 'ready');
  assert.equal(result.data.account.status, 'ready');
  assert.equal(result.data.credential, undefined);
  assert.equal(service.store.get('target').refreshToken, 'new-refresh');
  assert.equal(service.store.selected().uid, 'current');
  assert.equal(service.store.list().length, 2);
});

test('targeted login rejects a different identity or region and cannot overwrite newer credentials', async t => {
  let identity;
  const service = await fixture(t, {login: async () => ({...identity,accessToken:'wrong'})});
  await service.store.save({uid:'target',region:'cn',accessToken:'old'});
  await service.store.requireReauth('target');
  const start = () => call(service, '/api/login', 'POST', {uid:'target',region:'cn'});
  for (identity of [{uid:'other',region:'cn'},{uid:'target',region:'global'}]) {
    const result = await call(service, '/api/login/' + (await start()).data.id);
    assert.equal(result.data.status, 'failed');
    assert.match(result.data.message, /不匹配/);
    assert.equal(service.store.get('target').accessToken, 'old');
    assert.equal(service.store.list()[0].status, 'reauth');
    assert.equal(service.store.list().length, 1);
  }
  identity = {uid:'target',region:'cn'};
  const pending = await start();
  await service.store.save({...identity,accessToken:'newer'});
  assert.equal((await call(service, '/api/login/' + pending.data.id)).data.status, 'failed');
  assert.equal(service.store.get('target').accessToken, 'newer');
  assert.equal((await call(service, '/api/login', 'POST', {uid:'missing'})).status, 404);
  assert.equal((await call(service, '/api/login', 'POST', {uid:'target',region:'global'})).status, 409);
});

test('a delayed 401 from the old session cannot revoke the replacement login', async t => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const service = await fixture(t, {
    quota: async () => { started.resolve(); await finish.promise; throw revoked(); },
    checkin: async () => ({enabled:true}),
    login: async () => ({uid:'target',region:'cn',accessToken:'new'}),
  });
  await service.store.save({uid:'target',region:'cn',accessToken:'old'});
  await service.store.requireReauth('target');
  const monitor = call(service, '/api/monitor');
  await started.promise;
  const start = await call(service, '/api/login', 'POST', {uid:'target'});
  const result = await call(service, '/api/login/' + start.data.id);
  finish.resolve();
  await monitor;
  assert.equal(result.data.status, 'ready');
  assert.equal(service.store.list()[0].status, 'ready');
});

test('a check-in rejection remains visible in the monitor and pool when quota succeeds', async t => {
  const service = await fixture(t, {
    quota: async () => ({remaining:10}),
    checkin: async () => { throw revoked(); },
  });
  await service.store.save({uid:'target',region:'cn',accessToken:'old'});
  const monitor = await call(service, '/api/monitor');
  assert.equal(monitor.data.accounts[0].status, 'reauth');
  assert.equal((await service.pool.snapshot()).accounts[0].status, 'reauth');
});

test('canceling a targeted login prevents an in-flight result from changing the account', async t => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const service = await fixture(t, {
    login: async () => { started.resolve(); return finish.promise; },
  });
  await service.store.save({uid:'target',region:'cn',accessToken:'old'});
  await service.store.requireReauth('target');
  const start = await call(service, '/api/login', 'POST', {uid:'target'});
  const path = '/api/login/' + start.data.id;
  const poll = call(service, path);
  await started.promise;
  const canceled = await call(service, path, 'DELETE');
  finish.resolve({uid:'target',region:'cn',accessToken:'new'});
  await poll;
  assert.equal(canceled.status, 200);
  assert.equal(service.store.get('target').accessToken, 'old');
  assert.equal(service.store.list()[0].status, 'reauth');
});

test('upstream revocation reason is read locally without being echoed to clients', async t => {
  const header = new Response('<html>401</html>', {status:401, headers:{'www-authenticate':'Bearer realm="copilot", error="invalid_token", error_description="Session has been revoked, please login again"'}});
  assert.equal(await upstreamErrorDetail(header), 'Session has been revoked, please login again');
  const business = new Response(JSON.stringify({code:12153,msg:'12153: invalid_grant: refresh token revoked',requestId:'demo'}), {status:401});
  assert.equal(await upstreamErrorDetail(business), '12153: invalid_grant: refresh token revoked');
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({code:12153,msg:'invalid_grant: refresh token revoked'}), {status:401}));
  await assert.rejects(() => requestJSON('https://upstream.test/v2/plugin/auth/token/refresh', {method:'POST',body:{}}), error => {
    assert.equal(error.status, 401);
    assert.equal(error.message, '上游返回 HTTP 401', '客户端不能看到上游原文');
    assert.match(error.detail, /refresh token revoked/);
    assert.equal(sessionRevoked(error), true, '据此区分会话吊销与普通拒绝');
    return true;
  });
});

test('workbuddy 401 marks the account and reports an actionable message', async t => {
  const service = await fixture(t, {
    quota: async () => { throw revoked(); },
    checkin: async () => { throw revoked(); },
    refresh: async () => { throw revoked(); },
  });
  await service.store.save({uid:'revoked',accessToken:'access',refreshToken:'refresh',expiresAt:Date.now()+30*day});

  const before = await call(service, '/api/accounts');
  assert.equal(before.data.accounts[0].status, 'ready', '凭证未到期时仍先按可用展示');

  const monitor = await call(service, '/api/monitor');
  assert.equal(monitor.status, 200);
  const row = monitor.data.accounts[0];
  assert.equal(row.status, 'reauth');
  assert.match(row.quotaError, /吊销/);
  assert.match(row.checkinError, /吊销/);

  const after = await call(service, '/api/accounts');
  assert.equal(after.data.accounts[0].status, 'reauth', '吊销标记需要落盘并对外呈现');

  const refreshed = await call(service, '/api/accounts/revoked/refresh', 'POST', {});
  assert.equal(refreshed.status, 401);
  assert.equal(refreshed.data.error.code, 'workbuddy_reauth_required');
  assert.equal(service.store.get('revoked').accessToken, 'access', '吊销时不改写或清空令牌');
  assert.equal(service.store.get('revoked').refreshToken, 'refresh');
});

test('a rejected renewal marks the account without rewriting its tokens', async t => {
  const service = await fixture(t, {
    quota: async () => { throw revoked(); },
    checkin: async () => ({enabled:true,checkedIn:false}),
    refresh: async () => { throw revoked(); },
  });
  await service.store.save({uid:'kept',accessToken:'access',refreshToken:'refresh',expiresAt:Date.now()+1*day});
  const monitor = await call(service, '/api/monitor');
  assert.match(monitor.data.accounts[0].quotaError, /吊销/);
  assert.equal(service.store.list()[0].status, 'reauth');
  assert.equal(service.store.get('kept').refreshToken, 'refresh');
});

test('a later successful quota read clears the revocation mark', async t => {
  let rejected = true;
  const service = await fixture(t, {
    quota: async () => {
      if (rejected) throw revoked();
      return {remaining:5,limit:10,used:5,unlimited:false,packages:[],unit:'credits'};
    },
    checkin: async () => ({enabled:true,checkedIn:false}),
    refresh: async a => a,
  });
  await service.store.save({uid:'recovered',accessToken:'access',refreshToken:'refresh',expiresAt:Date.now()+30*day});
  await call(service, '/api/monitor');
  assert.equal(service.store.list()[0].status, 'reauth');

  rejected = false;
  const monitor = await call(service, '/api/monitor');
  assert.equal(monitor.data.accounts[0].status, 'ready');
  assert.equal((await call(service, '/api/accounts')).data.accounts[0].status, 'ready');
});

test('re-importing the credential clears the revocation mark', async t => {
  const service = await fixture(t, {
    quota: async () => { throw revoked(); },
    checkin: async () => { throw revoked(); },
    refresh: async () => { throw revoked(); },
  });
  await service.store.save({uid:'reimport',accessToken:'access',refreshToken:'refresh',expiresAt:Date.now()+30*day});
  await call(service, '/api/monitor');
  assert.equal(service.store.list()[0].status, 'reauth');

  const imported = await call(service, '/api/accounts/import', 'POST', {json:{uid:'reimport',accessToken:'next',refreshToken:'next-refresh',expiresAt:Date.now()+30*day}});
  assert.equal(imported.status, 200);
  assert.equal((await call(service, '/api/accounts')).data.accounts[0].status, 'ready');
  assert.equal(service.store.get('reimport').accessToken, 'next');
});
