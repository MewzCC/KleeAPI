import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { createGateway } from '../klee-api/app/gateway.mjs';
import { createAutoModelStore } from '../klee-api/app/auto-models.mjs';
import { disconnectedCodex } from './fixtures/codex-disconnected.mjs';
import { modelConnection } from '../frontend/src/modules/onboarding.ts';

test('gateway aggregates same-name sources, honors preferences and rejects legacy IDs', async t => {
  const base = await mkdtemp(join(tmpdir(), 'klee-prefix-'));
  await writeFile(join(base, 'klee-config.json'), JSON.stringify({ gateway: { aliases: {
    legacy: ['trae/cn/shared', 'workbuddy/global/shared'], modern: ['Klee/shared'], 'Klee/spoof': ['Klee/shared'],
    'Klee-T/cn/spoof': ['workbuddy/cn/shared'], 'trae/cn/spoof': ['workbuddy/cn/shared'],
  } } }));
  const sent = [];
  let offline = false, limited = false;
  const codexProvider = { ...disconnectedCodex(),
    snapshot: async () => ({ accounts: [], models: [{ id: 'codex/shared', availableAccounts: 1 }] }),
    chat: async ({body}) => { sent.push(['codex', body.model]); return { text: 'OK' }; },
  };
  const gateway = await createGateway({ base, apiKey: 'klee-prefix-test', codexProvider, bridge: async (platform, path, init) => {
    if (path.startsWith('/api/pool?')) return Response.json({ accounts: ['cn', 'global'].map(region => ({
      uid: `${platform}-${region}`, region, enabled: !offline || platform !== 'trae', status: 'ready', remaining: 10,
      models: [{ id: 'shared' }, { id: 'vendor/shared' }, { id: 'Klee/shared' }, { id: 'Klee-W/cn/shared' }, { id: 'auto/rimtalk' }, ...(platform === 'workbuddy' ? [{ id: 'Klee-T/cn/spoof' }, { id: 'trae/cn/spoof' }] : [])],
    })) });
    const body = JSON.parse(init.body);
    sent.push([platform, body.uid, body.request.model]);
    if (limited && platform === 'qoder') return Response.json({ error: { code: 'qoder_resource_limit' } }, { status: 429 });
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
  } });
  await new Promise(resolve => gateway.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await gateway.close(); await rm(base, { recursive: true, force: true }); });
  const request = (path, body, method = body ? 'POST' : 'GET') => new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: gateway.server.address().port, path, method, headers: {
      Host: '127.0.0.1:18887', Authorization: 'Bearer klee-prefix-test', 'Content-Type': 'application/json',
    } }, res => { let text = ''; res.on('data', chunk => text += chunk); res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(text) })); });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  const models = (await request('/v1/models')).data.data;
  assert.deepEqual(models.map(m => m.id).sort(), ['Klee/shared', 'Klee/vendor/shared', 'modern']);
  assert.doesNotMatch(JSON.stringify(models), /platform|region|account|trae|workbuddy|qoder|codex/i);
  const shared = (await request('/api/gateway/status')).data.models.find(m => m.id === 'Klee/shared');
  assert.equal(shared.availableAccounts, 7);
  assert.deepEqual(shared.platforms.sort(), ['codex', 'qoder', 'trae', 'workbuddy']);
  const chat = model => request('/v1/chat/completions', { model, messages: [{ role: 'user', content: 'test' }] });
  for (const id of ['Klee-T/cn/shared', 'Klee-W/global/shared', 'Klee-Q/cn/shared', 'Klee-C/shared', 'trae/cn/shared', 'shared', 'Klee/Klee/shared'])
    assert.equal((await chat(id)).status, 404, id);
  assert.equal(sent.length, 0);
  const health = '/api/gateway/model-health';
  const set = primaryPlatform => request(health + '/Klee%2Fshared', { primaryPlatform }, 'PATCH');
  const setDefault = defaultPlatform => request(health, { defaultPlatform }, 'PATCH');
  const snapshot = (await request(health)).data;
  assert.deepEqual(snapshot.routingPlatforms.sort(), [...shared.platforms, 'custom'].sort());
  assert.equal(snapshot.defaultPlatform, null);
  for (const body of [{ defaultPlatform: 'invalid' }, { defaultPlatform: false }, { defaultPlatform: 'trae', enabled: true }, {}])
    assert.equal((await request(health, body, 'PATCH')).status, 400);
  assert.equal((await setDefault('qoder')).data.defaultPlatform, 'qoder');
  assert.equal((await chat('Klee/shared')).status, 200);
  assert.equal(sent.at(-1)[0], 'qoder');
  assert.equal((await set('trae')).status, 200);
  assert.equal((await setDefault('workbuddy')).status, 200);
  assert.equal((await chat('Klee/shared')).status, 200);
  assert.equal(sent.at(-1)[0], 'trae');
  assert.equal((await chat('Klee/vendor/shared')).status, 200);
  assert.equal(sent.at(-1)[0], 'workbuddy');
  assert.equal((await set(null)).status, 200);
  assert.equal((await setDefault('codex')).status, 200);
  assert.equal((await chat('Klee/shared')).status, 200);
  assert.equal(sent.at(-1)[0], 'codex');
  assert.equal((await chat('Klee/vendor/shared')).status, 200);
  assert.notEqual(sent.at(-1)[0], 'codex');
  assert.equal((await setDefault(null)).data.defaultPlatform, null);
  assert.equal((await request(health)).data.defaultPlatform, null);
  assert.equal((await set('other')).status, 400);
  for (const platform of ['workbuddy', 'qoder', 'codex', 'trae']) {
    const updated = await set(platform);
    assert.equal(updated.status, 200);
    assert.equal(updated.data.models.filter(m => m.id === 'Klee/shared').length, 1);
    assert.equal(updated.data.models.find(m => m.id === 'Klee/shared').primaryPlatform, platform);
    const result = await chat('Klee/shared');
    assert.equal(result.status, 200);
    assert.equal(result.data.model, 'Klee/shared');
    assert.equal(sent.at(-1)[0], platform);
    assert.equal(sent.at(-1).at(-1), platform === 'codex' ? 'codex/shared' : 'shared');
  }
  assert.equal((await request('/v1/responses', {model:'Klee/shared',input:'Hi'})).status, 200);
  assert.equal(sent.at(-1)[0], 'trae');
  assert.equal((await chat('modern')).status, 200);
  assert.equal(sent.at(-1)[0], 'trae');
  offline = true;
  await request('/api/gateway/status?refresh=1');
  assert.equal((await chat('Klee/shared')).status, 200);
  assert.notEqual(sent.at(-1)[0], 'trae');
  limited = true;
  assert.equal((await set('qoder')).status, 200);
  const start = sent.length;
  assert.equal((await chat('Klee/shared')).status, 200);
  assert.deepEqual(sent.slice(start).map(row => row[0]), ['qoder','qoder','workbuddy']);
  assert.notEqual(sent[start][1], sent[start+1][1], 'A regional cooldown must leave the other region available');
  const remaining = (await request('/api/gateway/status')).data.models.find(m => m.id === 'Klee/shared');
  assert.deepEqual(remaining.platforms.sort(), ['codex', 'workbuddy']);
  assert.equal((await chat('Klee/shared')).status, 200);
  assert.equal(sent.at(-1)[0], 'workbuddy');
  assert.equal((await set(null)).status, 200);
  assert.equal((await request(health)).data.models.find(m => m.id === 'Klee/shared').primaryPlatform, null);
  limited = false;
  assert.equal((await chat('Klee/vendor/shared')).status, 200);
  assert.equal(sent.at(-1).at(-1), 'vendor/shared');
  const group = model => request('/api/gateway/auto-models', { id: 'auto/prefix', name: 'prefix', targets: [{ model }] });
  assert.equal((await group('Klee-W/global/shared')).status, 400);
  assert.equal((await group('Klee/shared')).status, 201);
  assert.equal((await chat('auto/prefix')).status, 200);
});

test('saved legacy group references are rejected without overwriting the file', async t => {
  const base = await mkdtemp(join(tmpdir(), 'klee-prefix-store-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const file = join(base, 'auto-models.json');
  const saved = JSON.stringify({ version: 1, groups: [{ id: 'auto/legacy', name: 'legacy', targets: [{ model: 'Klee-T/cn/shared' }] }] });
  await writeFile(file, saved);
  const store = createAutoModelStore(file);
  assert.ok(store.snapshot().warning);
  assert.equal(await readFile(file, 'utf8'), saved);
});

test('onboarding recognizes shared IDs while retaining distinct account identities', () => {
  const account = { uid: 'test', platform: 'workbuddy', region: 'global', enabled: true, status: 'ready', remaining: 10, models: [{ id: 'shared' }] };
  const connect = a => modelConnection('gateway', [a], { id: 'Klee/shared' });
  assert.notEqual(connect(account), '');
  assert.notEqual(connect(account), connect({ ...account, region: 'cn' }));
  assert.notEqual(connect(account), connect({ ...account, platform: 'trae' }));
  assert.equal(modelConnection('gateway', [account], { id: 'Klee-W/global/shared' }), '');
});
