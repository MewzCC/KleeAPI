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
import { modelPlatform } from '../frontend/src/modules/gateway-models.ts';

test('gateway publishes Klee prefixes and routes each regional model to its original platform ID', async t => {
  const base = await mkdtemp(join(tmpdir(), 'klee-prefix-'));
  await writeFile(join(base, 'klee-config.json'), JSON.stringify({ gateway: { aliases: {
    legacy: ['trae/cn/shared', 'workbuddy/global/shared'], modern: ['Klee-W/cn/shared'],
    'Klee-T/cn/spoof': ['workbuddy/cn/shared'], 'trae/cn/spoof': ['workbuddy/cn/shared'],
  } } }));
  const sent = [];
  const gateway = await createGateway({ base, apiKey: 'klee-prefix-test', codexProvider: disconnectedCodex(), bridge: async (platform, path, init) => {
    if (path.startsWith('/api/pool?')) return Response.json({ accounts: ['cn', 'global'].map(region => ({
      uid: `${platform}-${region}`, region, enabled: true, status: 'ready', remaining: 10,
      models: [{ id: 'shared' }, { id: 'Klee-W/cn/shared' }, { id: 'auto/rimtalk' }, ...(platform === 'workbuddy' ? [{ id: 'Klee-T/cn/spoof' }, { id: 'trae/cn/spoof' }] : [])],
    })) });
    const body = JSON.parse(init.body);
    sent.push([platform, body.uid, body.request.model]);
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
  } });
  await new Promise(resolve => gateway.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await gateway.close(); await rm(base, { recursive: true, force: true }); });
  const request = (path, body) => new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: gateway.server.address().port, path, method: body ? 'POST' : 'GET', headers: {
      Host: '127.0.0.1:18887', Authorization: 'Bearer klee-prefix-test', 'Content-Type': 'application/json',
    } }, res => { let text = ''; res.on('data', chunk => text += chunk); res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(text) })); });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  const models = (await request('/v1/models')).data.data;
  for (const id of ['Klee-T/cn/shared', 'Klee-T/global/shared', 'Klee-W/cn/shared', 'Klee-W/global/shared', 'Klee-Q/cn/shared', 'Klee-Q/global/shared', 'legacy', 'modern']) assert.ok(models.some(m => m.id === id), id);
  assert.ok(models.every(m => !/^(trae|workbuddy|qoder|codex)\//.test(m.id)));
  assert.ok(!models.some(m => m.id === 'Klee-T/cn/spoof'), 'Other platforms cannot publish bare IDs or aliases in the Trae namespace');
  assert.ok(!models.some(m=>m.canonicalIds?.some(id=>/^Klee-[TWQ]\/(cn|global)\/(Klee-[TWQC]\/|trae\/|workbuddy\/|qoder\/|codex\/|auto\/)/.test(id))),'Gateway references cannot be republished as upstream platform models');
  assert.deepEqual(models.find(m => m.id === 'legacy').canonicalIds, ['Klee-T/cn/shared', 'Klee-W/global/shared']);
  const chat = model => request('/v1/chat/completions', { model, messages: [{ role: 'user', content: 'test' }] });
  assert.equal((await chat('Klee-W/cn/Klee-T/cn/spoof')).status,404);
  assert.equal(sent.length,0,'Invalid nested routes must not dispatch an upstream request');
  for (const [id, platform, region] of [['Klee-T/cn/shared', 'trae', 'cn'], ['Klee-T/global/shared', 'trae', 'global'], ['Klee-W/cn/shared', 'workbuddy', 'cn'], ['Klee-W/global/shared', 'workbuddy', 'global'], ['Klee-Q/cn/shared', 'qoder', 'cn'], ['Klee-Q/global/shared', 'qoder', 'global'], ['qoder/cn/shared', 'qoder', 'cn'], ['trae/cn/shared', 'trae', 'cn'], ['workbuddy/global/shared', 'workbuddy', 'global']]) {
    const result = await chat(id);
    assert.equal(result.status, 200, id);
    assert.equal(result.data.model, id);
    assert.deepEqual(sent.at(-1), [platform, `${platform}-${region}`, 'shared']);
  }
  assert.equal((await chat('shared')).status, 404, 'Ambiguous bare model IDs stay ambiguous');
  assert.equal((await request('/api/gateway/auto-models', { id: 'auto/prefix', name: 'prefix', targets: [{ model: 'Klee-W/global/shared' }] })).status, 201);
  assert.equal((await chat('auto/prefix')).status, 200);
  assert.deepEqual(sent.at(-1), ['workbuddy', 'workbuddy-global', 'shared']);
  assert.equal((await request('/api/gateway/auto-models', { id: 'auto/old-prefix', name: 'old prefix', targets: [{ model: 'trae/cn/shared' }] })).status, 201);
  assert.equal((await chat('auto/old-prefix')).status, 200);
  assert.deepEqual(sent.at(-1), ['trae', 'trae-cn', 'shared']);
  assert.ok((await request('/api/gateway/auto-models')).data.models.some(m => m.id === 'Klee-T/cn/shared'));
});

test('saved automatic groups normalize old target prefixes and reject mixed-prefix duplicates', async t => {
  const base = await mkdtemp(join(tmpdir(), 'klee-prefix-store-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const file = join(base, 'auto-models.json');
  await writeFile(file, JSON.stringify({ version: 1, groups: [{ id: 'auto/legacy', name: 'legacy', targets: [{ model: 'trae/cn/shared' }, { model: 'workbuddy/global/shared' }, { model: 'qoder/global/shared' }] }] }));
  const store = createAutoModelStore(file);
  assert.equal(store.snapshot().warning, null);
  assert.deepEqual(store.get('auto/legacy').targets.map(t => t.model), ['Klee-T/cn/shared', 'Klee-W/global/shared', 'Klee-Q/global/shared']);
  assert.throws(() => store.create({ id: 'auto/duplicate', name: 'dup', targets: [{ model: 'trae/cn/shared' }, { model: 'Klee-T/cn/shared' }] }), { code: 'invalid_auto_model' });
  store.update('auto/legacy', { name: 'updated' });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).groups[0].targets.map(t => t.model), ['Klee-T/cn/shared', 'Klee-W/global/shared', 'Klee-Q/global/shared']);
});

test('onboarding recognizes Klee gateway prefixes and keeps region and account isolation', () => {
  const account = { uid: 'test', platform: 'workbuddy', region: 'global', enabled: true, status: 'ready', remaining: 10, models: [{ id: 'shared' }] };
  assert.notEqual(modelConnection('gateway', [account], { id: 'Klee-W/global/shared' }), '');
  assert.equal(modelConnection('gateway', [account], { id: 'Klee-W/cn/shared' }), '');
  assert.notEqual(modelConnection('gateway', [{ ...account, platform: 'trae', region: 'cn' }], { id: 'Klee-T/cn/shared' }), '');
  assert.equal(modelPlatform('Klee-T/cn/shared'), 'trae');
  assert.equal(modelPlatform('Klee-W/global/shared'), 'workbuddy');
  assert.equal(modelPlatform('Klee-Q/cn/shared'), 'qoder');
  assert.equal(modelPlatform('Klee-C/gpt-test'), 'codex');
});
