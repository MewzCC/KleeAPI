import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import trae from '../klee-api/Klee-trae-web/provider.mjs';

const callback = (pending, extra = {}) => 'http://127.0.0.1:18080/authorize?' + new URLSearchParams({
  loginTraceID: pending.state, host: 'https://api.trae.com.cn', authCodeInfo: JSON.stringify({ AuthCode: 'test-authorization-code' }), ...extra,
});

test('Trae OAuth registers one device public key using PKCE and retains its identity through refresh and check-in', async t => {
  const pending = await trae.startLogin();
  const url = new URL(pending.url);
  assert.match(pending.deviceId, /^[1-9][0-9]{14,15}$/);
  assert.equal(url.searchParams.get('client_id'), 'ono9krqynydwx5');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('code_challenge'), createHash('sha256').update(pending.codeVerifier).digest('base64url'));
  const publicKey = createPublicKey(pending.devicePrivateKey);
  assert.equal(url.href.includes('PRIVATE'), false);
  let claimed = false, refreshed = false;
  t.mock.method(globalThis, 'fetch', async (target, init) => {
    const request = new URL(target), body = JSON.parse(init.body);
    if (request.pathname === '/trae/api/v3/oauth/ExchangeToken') {
      assert.equal(request.origin, 'https://api.trae.com.cn');
      assert.equal(init.headers['X-Cloudide-Token'], '');
      assert.equal(body.ClientID, 'ono9krqynydwx5');
      if (body.AuthCode) {
        assert.equal(body.AuthCode, 'test-authorization-code');
        assert.equal(body.CodeVerifier, pending.codeVerifier);
        assert.equal(body.DeviceInfo.DeviceID, pending.deviceId);
        assert.equal(body.DeviceInfo.MachineID, pending.machineId);
        assert.equal(body.DeviceInfo.PlatformCode, 'IDE_PC');
        assert.deepEqual(createPublicKey(body.DeviceInfo.DevicePublicKey).export({ type: 'spki', format: 'der' }), publicKey.export({ type: 'spki', format: 'der' }));
      } else {
        refreshed = true;
        assert.equal(body.DeviceID, pending.deviceId);
        assert.equal(body.RefreshToken, 'test-refresh');
        const proof = body.DeviceProof;
        const message = ['POST', request.pathname, body.ClientID, body.RefreshToken, proof.Timestamp, proof.Nonce].join('\n');
        assert.equal(Number.isInteger(proof.Timestamp), true);
        assert.equal(verify('sha256', Buffer.from(message), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(proof.Signature, 'base64')), true);
      }
      return Response.json({ Result: { Token: refreshed ? 'refreshed-token' : 'login-token', RefreshToken: refreshed ? 'rotated-refresh' : 'test-refresh', TokenExpireDuration: 3600 } });
    }
    if (request.pathname.endsWith('/GetUserInfo')) return Response.json({ Result: { UserID: 'verified-user', ScreenName: 'Device test' } });
    assert.equal(request.origin, 'https://api.trae.cn');
    assert.equal(init.headers['X-Device-Id'], pending.deviceId);
    assert.deepEqual(body, {});
    if (request.pathname.endsWith('/claim')) { claimed = true; return Response.json({ code: 0, credits: 100 }); }
    return Response.json({ code: 0, enable: true, checked_in: claimed, did_checked_in: claimed });
  });
  const account = await trae.completeLogin(pending, callback(pending));
  assert.equal(account.uid, 'verified-user');
  assert.equal(account.deviceRegistered, true);
  assert.equal(account.devicePrivateKey, pending.devicePrivateKey);
  const normalized = await trae.normalize(account);
  const fresh = await trae.refresh(normalized);
  assert.equal(fresh.refreshToken, 'rotated-refresh');
  assert.equal(fresh.deviceId, pending.deviceId);
  assert.equal(fresh.devicePrivateKey, pending.devicePrivateKey);
  assert.equal((await trae.checkin(fresh)).checkedIn, false);
  await trae.claim(fresh);
  assert.equal((await trae.checkin(fresh)).checkedIn, true);
});

test('Trae rejects forged OAuth state or host before sending the authorization code or device key', async t => {
  const pending = await trae.startLogin();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw Error('must not send credentials'); });
  await assert.rejects(trae.completeLogin(pending, callback(pending, { loginTraceID: 'forged' })), e => e.code === 'invalid_callback');
  for (const host of ['https://evil.test', 'https://api.trae.com.cn.evil.test', 'http://api.trae.com.cn', 'https://api.trae.com.cn@evil.test']) {
    await assert.rejects(trae.completeLogin(pending, callback(pending, { host })), e => e.code === 'invalid_callback');
  }
  assert.equal(calls, 0);
});

test('Trae rejects corrupted or mismatched device credentials without exposing their contents', async () => {
  const pending = await trae.startLogin();
  const account = {uid:'test',accessToken:'fixture-token',deviceId:pending.deviceId,deviceRegistered:true,oauthClientId:'ono9krqynydwx5',devicePrivateKey:'private-sensitive-garbage'};
  await assert.rejects(trae.normalize(account),e=>e.code==='trae_device_reauth_required'&&!e.message.includes('private-sensitive'));
  await assert.rejects(trae.normalize({...account,devicePrivateKey:pending.devicePrivateKey,deviceId:'unregistered-hex'}),e=>e.code==='trae_device_reauth_required');
  const next = await trae.startLogin();
  assert.notEqual(next.deviceId,pending.deviceId);
  assert.notEqual(next.devicePrivateKey,pending.devicePrivateKey);
});
