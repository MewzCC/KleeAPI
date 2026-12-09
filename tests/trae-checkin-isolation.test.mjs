import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { createService } from '../klee-api/app/server.mjs';
import { AccountStore } from '../klee-api/app/store.mjs';
import trae from '../klee-api/Klee-trae-web/provider.mjs';

function request(service, body, path = '/api/checkin') {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port: service.server.address().port, path,
      method: body === undefined ? 'GET' : 'POST', headers: { Host: '127.0.0.1:17864', Authorization: `Bearer ${service.store.apiKey}`, 'Content-Type': 'application/json' } }, res => {
      let data = ''; res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(data) }));
    });
    req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

// Device-bound OAuth identities must not drift, credit or block another account.
test('Trae keeps registered account identities and continues after device and platform rejections', async t => {
  const base = await mkdtemp(join(tmpdir(), 'klee-trae-isolation-'));
  const dir = join(base, 'Trae-Chat/data/Trae');
  await mkdir(dir, { recursive: true });
  const legacy = JSON.stringify({ deviceId: 'legacy-shared-device', reqSource: 1 });
  await writeFile(join(dir, 'checkin-device.json'), legacy);
  const requests = [], credited = new Set();
  const devices = new Map();
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(new URL(url).origin, 'https://api.trae.cn');
    const uid = init.headers.Authorization.replace('Cloud-IDE-JWT ', '').replace('-token', '');
    const path = new URL(url).pathname;
    if (path.endsWith('ide_user_ent_usage')) {
      assert.equal(init.headers['X-Device-Id'], devices.get(uid));
      return Response.json({ code: 0, user_entitlement_pack_list: [{ entitlement_base_info: { quota: { credits_limit: credited.has(uid) ? 110 : 10 } }, usage: { credits_amount: 0 } }] });
    }
    const id = init.headers['X-Device-Id'];
    assert.match(id, /^[1-9][0-9]{15}$/);
    assert.deepEqual(JSON.parse(init.body), {});
    requests.push({ uid, id, operation: path.split('/').at(-1) });
    assert.equal(id, devices.get(uid), 'status, claim and recheck must use the registered account device');
    if (path.endsWith('/claim')) {
      if (uid === 'device-rejected') return Response.json({ code: 9095 });
      if (uid === 'platform-rejected') return Response.json({ code: 9074 });
      if (uid !== 'pending') credited.add(uid);
      return Response.json({ code: 0, credits: 100 });
    }
    return Response.json({ code: 0, enable: true, checked_in: credited.has(uid) || uid === 'already', did_checked_in: uid === 'device-used', credits: 100 });
  });
  const service = await createService({ platform: 'trae', base, protectKey: false, callback: false });
  t.after(async () => { await service.close(); await rm(base, { recursive: true, force: true }); });
  for (const uid of ['first', 'device-rejected', 'platform-rejected', 'device-used', 'pending', 'last', 'already', 'disabled', 'access-only']) {
    const deviceId = String(1000000000000000n + BigInt(devices.size));
    devices.set(uid, deviceId);
    const {privateKey} = generateKeyPairSync('ec',{namedCurve:'prime256v1',privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}});
    await service.store.save({ uid, accessToken: uid + '-token', refreshToken: uid === 'access-only' ? '' : uid + '-refresh', deviceId, devicePrivateKey:privateKey, deviceRegistered:true, oauthClientId:'ono9krqynydwx5', reqSource: 1, enabled: uid !== 'disabled' }, uid === 'first');
  }
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  const result = await request(service, { all: true }, '/api/checkin/pool');
  assert.equal(result.status, 200);
  assert.equal(result.data.stopped, false);
  assert.deepEqual(result.data.accounts.map(a => a.status), ['claimed', 'failed', 'failed', 'failed', 'pending', 'claimed', 'already', 'skipped', 'claimed']);
  assert.equal(result.data.accounts[1].errorCode, 'trae_9095');
  assert.equal(result.data.accounts[1].checkedIn, false);
  assert.equal(result.data.accounts[3].errorCode, 'trae_9095');
  assert.deepEqual(requests.filter(r => r.operation === 'claim').map(r => r.uid), ['first', 'device-rejected', 'platform-rejected', 'pending', 'last', 'access-only']);
  assert.equal(new Set(devices.values()).size, devices.size);
  assert.equal(service.store.state.activeUid, 'first');
  assert.equal(service.store.get('last').credits, 110);
  assert.equal(service.store.get('device-rejected').credits, 10);
  assert.equal(service.store.get('first').deviceId, devices.get('first'));
  assert.equal(service.store.get('first').checkinDeviceId, undefined);
  assert.equal(await readFile(join(dir, 'checkin-device.json'), 'utf8'), legacy);
  const persisted = await new AccountStore({ platform: 'trae', dir, normalize: trae.normalize, protectKey: false }).init();
  for (const saved of persisted.state.accounts) {
    assert.equal(saved.deviceId, devices.get(saved.uid));
    assert.equal(saved.checkinDeviceId, undefined, 'temporary identities must not enter account storage');
  }

  const count = requests.length;
  const again = await request(service, { uid: 'platform-rejected' });
  assert.equal(again.data.accounts[0].status, 'failed');
  assert.equal(requests[count].id, devices.get('platform-rejected'), 'retry cannot rotate away from the registered device');
  assert.equal(requests.slice(count).filter(r => r.operation === 'claim').length, 1, 'one claim per account per run');
});

test('Trae read-only status uses each saved identity and does not block claiming on another device state', async t => {
  const base = await mkdtemp(join(tmpdir(), 'klee-trae-status-'));
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push(new URL(url).pathname);
    assert.equal(init.headers['X-Device-Id'], 'native-device');
    return Response.json({ code: 0, enable: true, checked_in: false, did_checked_in: true, credits: 100 });
  });
  const service = await createService({ platform: 'trae', base, protectKey: false, callback: false });
  t.after(async () => { await service.close(); await rm(base, { recursive: true, force: true }); });
  await service.store.save({ uid: 'first', accessToken: 'fake', deviceId: 'native-device', reqSource: 2 });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  const result = await request(service);
  assert.equal(result.data.accounts[0].status, 'available');
  assert.equal(result.data.accounts[0].checkedIn, false);
  assert.equal(result.data.accounts[0].checkinDeviceReady, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].endsWith('/status'), true);
});
