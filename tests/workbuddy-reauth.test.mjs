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
  }});
  t.after(async () => { await service.close(); await rm(base, {recursive:true,force:true}); });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  return service;
}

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
