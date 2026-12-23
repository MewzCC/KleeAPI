import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { createGateway } from '../klee-api/app/gateway.mjs';
import { createChannels } from '../klee-api/app/custom-channels.mjs';
import { disconnectedCodex } from './fixtures/codex-disconnected.mjs';

const path = '/api/gateway/channels';
const station = (name, secrets, priority = 1) => ({
  action: 'save', name, enabled: true, url: 'https://' + name + '.example.com', priority, limit: 1,
  keys: secrets.map(secret => ({ secret, enabled: true })),
  rules: [{ id: 'vendor/Original', enabled: true, manual: false, alias: 'Shared' }],
});
const models = () => Response.json({ data: [{ id: 'vendor/Original' }, { id: 'text-embedding-3-small' }, { id: 'visual', output_modalities: ['image'] }] });

test('custom keys discover independently, map, rotate, switch stations and preserve gateway output', async t => {
  const base = await mkdtemp(join(tmpdir(), 'custom-gateway-'));
  const sent = [];
  let fail = false;
  const gateway = await createGateway({ base, apiKey: 'klee-offline-fixture', codexProvider: disconnectedCodex(),
    bridge: async () => Response.json({ accounts: [] }),
    customTransport: async (url, { secret, body }) => {
      if (!body) {
        assert.match(url, /\/v1\/models$/);
        return secret === 'test-none' ? Response.json({ data: [] }) : models();
      }
      sent.push([secret, body.model]);
      if (fail && !url.includes('two.example')) return new Response(secret, { status: 429 });
      if (body.stream) return new Response('data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
      return Response.json({ choices: [{ message: { role: 'assistant', content: 'ok' } }] });
    },
  });
  await new Promise(resolve => gateway.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await gateway.close(); await rm(base, { recursive: true, force: true }); });
  function call(endpoint, body, method = body ? 'POST' : 'GET') {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: gateway.server.address().port, method, path: endpoint,
        headers: { Host: '127.0.0.1:18887', Authorization: 'Bearer klee-offline-fixture', 'Content-Type': 'application/json' } }, res => {
        let text = '';
        res.on('data', chunk => text += chunk);
        res.on('end', () => resolve({ status: res.statusCode, text }));
      });
      req.on('error', reject);
      req.end(body && JSON.stringify(body));
    });
  }
  const add = await call(path, station('one', ['test-first', 'test-next', 'test-none']));
  assert.equal(add.status, 200, add.text);
  assert.doesNotMatch(add.text, /test-first|test-next|test-none/);
  await call(path, station('two', ['test-last'], 2));
  const data = JSON.parse((await call('/api/gateway/status')).text).models;
  assert.deepEqual(data.map(m => [m.id, m.availableAccounts]), [['Klee/Shared', 3], ['Klee/visual', 3]]);
  assert.equal((await call('/api/gateway/model-health', { defaultPlatform: 'custom' }, 'PATCH')).status, 200);
  const chat = stream => call('/v1/chat/completions', { model: 'Klee/Shared', messages: [{ role: 'user', content: 'hi' }], stream });
  assert.equal(JSON.parse((await chat(false)).text).model, 'Klee/Shared');
  assert.match((await chat(true)).text, /Klee\/Shared.*\n\ndata: \[DONE\]/);
  assert.deepEqual(sent, [['test-first', 'vendor/Original'], ['test-next', 'vendor/Original']]);
  fail = true;
  const retry = await chat(false);
  assert.equal(retry.status, 200, retry.text);
  assert.equal(sent.at(-1)[0], 'test-last');
  assert.equal(sent.length, 4);
  const group = { id: 'auto/custom-test', name: 'Custom', enabled: true, targets: [{ model: 'Klee/Shared', enabled: true }] };
  assert.equal((await call('/api/gateway/auto-models', group)).status, 201);
  const auto = await call('/v1/chat/completions', { model: group.id, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(JSON.parse(auto.text).model, group.id);
  assert.deepEqual(sent.at(-1), ['test-last', 'vendor/Original']);
  const responses = await call('/v1/responses', { model: 'Klee/Shared', input: 'hi' });
  assert.equal(responses.status, 200, responses.text);
  assert.equal(JSON.parse(responses.text).model, 'Klee/Shared');
  assert.doesNotMatch((await call('/api/gateway/status')).text, /test-first|test-next|test-last/);
  const [one] = JSON.parse(add.text);
  assert.equal((await call(path, { ...one, action: 'delete' })).status, 200);
  assert.equal(JSON.parse((await call(path)).text).length, 1);
});

test('custom store retains encrypted keys and models across restart and rejects credential redirection', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'custom-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const first = await createChannels(dir, res => res.json(), models);
  const [saved] = await first.change(station('one', ['test-encrypted']), signal);
  assert.ok(!(await readFile(join(dir, 'accounts.klee.json'), 'utf8')).includes('test-encrypted'));
  const next = await createChannels(dir, res => res.json(), async () => { throw Error(); });
  assert.deepEqual(next.list(), [saved]);
  await assert.rejects(next.change({ ...saved, action: 'save', url: 'https://other.example.com' }, signal), /重新输入/);
  await assert.rejects(next.change({ ...saved, action: 'save', url: 'https://127.0.0.1' }, signal), /公网/);
  const [updated] = await next.change({ ...saved, action: 'refresh' }, signal);
  assert.ok(updated.keys[0].error);
  assert.equal(next.accounts()[0].models[0].id, 'Shared');
  await assert.rejects(next.change({ ...saved, action: 'delete' }, signal), /已变更/);
  await next.change({ ...updated, action: 'save', enabled: false }, signal);
  assert.equal(next.accounts()[0].enabled, false);
  const file = join(dir, 'accounts.klee.json');
  await writeFile(file, 'corrupt-fixture');
  const locked = await createChannels(dir, res => res.json(), models);
  assert.deepEqual(locked.accounts(), []);
  assert.throws(() => locked.list(), /原文件已保留/);
  await assert.rejects(locked.change(station('fixture', ['test-locked']), signal), /原文件已保留/);
  assert.equal(await readFile(file, 'utf8'), 'corrupt-fixture');
});

