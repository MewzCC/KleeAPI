import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSiteSnapshot, createSiteServer } from '../deploy/website/server.mjs';

const now = Date.parse('2026-12-04T10:00:00Z');
const account = (extra = {}) => ({ uid: 'private-uid', email: 'private@example.test', nickname: 'private-name', token: 'private-token', platform: 'trae', region: 'cn', enabled: true, status: 'ready', remaining: 10, quotaAt: now, unit: '积分', ...extra });
const gateway = accounts => ({ fetchedAt: now, accounts, platforms: [{ platform: 'trae', error: null }], models: [{ id: 'Klee/demo', name: 'Demo', platforms: ['trae'], availableAccounts: 1, credential: 'private-token' }] });

test('public contract and static assets use Klee channels without exposing source platform names', async () => {
  const source = gateway([account()]);
  source.models[0].name = 'Trae WorkBuddy Qoder Demo';
  source.models.push({ id: 'Klee/Trae-private', name: 'Private source', availableAccounts: 1 });
  const data = buildSiteSnapshot(source, { accounts: [] }, now);
  assert.equal(data.version, 2);
  assert.doesNotMatch(JSON.stringify(data), /workbuddy|trae|qoder|codex/i);
  assert.equal(data.models.length, 1, 'Do not publish IDs containing an upstream brand');
  assert.deepEqual(data.channels.map(row => row.id), ['Klee-W', 'Klee-T', 'Klee-Q']);
  for (const file of ['index.html', 'site.js', 'site.css']) {
    const contents = await readFile(new URL('../docs/website/' + file, import.meta.url), 'utf8');
    assert.doesNotMatch(contents, /workbuddy|trae|qoder/i, file + ' must not disclose platform mappings');
  }
  const client = await readFile(new URL('../docs/website/site.js', import.meta.url), 'utf8');
  assert.doesNotMatch(client, /demo\.json|searchParams.*demo/);
});

test('no connected GPT accounts means no public accounts, windows or fabricated balances', () => {
  for (const input of [{ accounts: [] }, { accounts: [{ enabled: true, connected: false, quotaWindows: { fiveHour: { remainingPercent: 100 } } }] }]) {
    const data = buildSiteSnapshot(gateway([]), input, now);
    assert.deepEqual(data.gpt.accounts, []);
    assert.equal(data.gpt.state, 'unavailable');
  }
});

test('optional local preview serves only fixed public files and ignores obsolete demo mode', async t => {
  const site = createSiteServer({ preview: true, load: async () => ({ gateway: gateway([]), codex: { accounts: [] } }), now: () => now });
  await site.refresh();
  await new Promise(resolve => site.server.listen(0, '127.0.0.1', resolve));
  t.after(() => site.close());
  const base = 'http://127.0.0.1:' + site.server.address().port;
  for (const path of ['/', '/?demo=1', '/index.html', '/site.css', '/site.js']) assert.equal((await fetch(base + path)).status, 200, path);
  for (const path of ['/demo.json', '/server.mjs', '/api/key', '/Gateway-Chat/data/Gateway/api-key.txt', '/%2e%2e/server.mjs']) assert.equal((await fetch(base + path)).status, 404, path);
  const snapshot = await (await fetch(base + '/site-data.json')).json();
  assert.deepEqual(snapshot.gpt.accounts, []);
  assert.equal((await fetch(base + '/site.js', { method: 'POST' })).status, 405);
});

test('public snapshot aggregates compatible balances, keeps unknown and unlimited separate, and strips identities', () => {
  const result = buildSiteSnapshot(gateway([
    account(), account({ uid: 'second', remaining: 15 }), account({ uid: 'global', region: 'global', remaining: 7 }),
    account({ uid: 'tokens', unit: 'tokens', remaining: 300 }), account({ uid: 'unknown', remaining: null }),
    account({ uid: 'unlimited', unlimited: true, remaining: 999 }), account({ uid: 'disabled', enabled: false, remaining: 9000 }), account(),
  ]), null, now);
  const cn = result.channels.find(row => row.id === 'Klee-T').balances.find(row => row.region === 'cn' && row.unit === '积分');
  assert.deepEqual(cn, { region: 'cn', unit: '积分', remaining: 25, knownAccounts: 2, unknownAccounts: 1, unlimitedAccounts: 1 });
  assert.equal(result.channels.find(row => row.id === 'Klee-T').balances.length, 3);
  for (const secret of ['private-uid', 'private@example.test', 'private-name', 'private-token']) assert.ok(!JSON.stringify(result).includes(secret));
  assert.deepEqual(result.models, [{ id: 'Klee/demo', name: 'Demo', channel: 'Klee-T', available: true }]);
});

test('failed and stale quota reads stay unknown instead of becoming zero or full', () => {
  const result = buildSiteSnapshot(gateway([account({ remaining: 0 }), account({ uid: 'failed', remaining: 900, quotaError: 'private-token' }), account({ uid: 'stale', remaining: 800, quotaAt: now - 600000 })]), null, now);
  const cn = result.channels.find(row => row.id === 'Klee-T').balances[0];
  assert.equal(cn.remaining, 0);
  assert.equal(cn.unknownAccounts, 2);
  const stale = buildSiteSnapshot({ ...gateway([account()]), fetchedAt: now - 600000 }, null, now);
  assert.equal(stale.channels.find(row => row.id === 'Klee-T').state, 'unknown');
  assert.equal(stale.models[0].available, null);
  assert.deepEqual(buildSiteSnapshot(null, null, now).models, []);
});

test('GPT publishes anonymous independent windows, no emails, credentials or summed percentages', () => {
  const fiveHour = { remainingPercent: 65, resetAt: now + 3600000 };
  const result = buildSiteSnapshot(null, { accounts: [
    { uid: 'private-uid', enabled: true, connected: true, account: { email: 'private@example.test', plan: 'plus' }, quotaWindows: { fiveHour, weekly: null }, login: { url: 'private-token' } },
    { enabled: true, connected: true, duplicateOf: 'private-uid', quotaWindows: { fiveHour } },
    { enabled: true, connected: true, quotaError: 'private-token', quotaWindows: { fiveHour } },
  ] }, now);
  assert.equal(result.gpt.accounts.length, 2);
  assert.equal(result.gpt.accounts[0].label, 'GPT 通道 1');
  assert.deepEqual(result.gpt.accounts[0].fiveHour, { remainingPercent: 65, resetAt: new Date(now + 3600000).toISOString() });
  assert.equal(result.gpt.accounts[0].weekly, null);
  assert.equal(result.gpt.accounts[1].fiveHour, null);
  for (const secret of ['private-uid', 'private@example.test', 'private-token', 'rateLimits', 'login']) assert.ok(!JSON.stringify(result).includes(secret));
});

test('public requests only read cache, cannot trigger platform refresh, and have no management or model routes', async t => {
  let reads = 0;
  const site = createSiteServer({ load: async () => { reads++; return { gateway: gateway([account()]), codex: null }; }, now: () => now });
  await site.refresh();
  await new Promise(resolve => site.server.listen(0, '127.0.0.1', resolve));
  t.after(() => site.close());
  const base = 'http://127.0.0.1:' + site.server.address().port;
  for (let i = 0; i < 8; i++) {
    const response = await fetch(base + '/site-data.json');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /max-age=30/);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.equal((await response.json()).version, 2);
  }
  assert.equal(reads, 1);
  assert.equal((await fetch(base + '/site-data.json', { method: 'POST' })).status, 405);
  for (const path of ['/admin', '/api/key', '/v1/chat/completions', '/api/codex/status', '/site-data.json?refresh=1', '/../secret']) assert.equal((await fetch(base + path)).status, 404);
});

test('poll failures replace data with safe unknown state and never return the exception', async t => {
  const site = createSiteServer({ load: async () => { throw Error('private-token'); }, now: () => now });
  await site.refresh();
  await new Promise(resolve => site.server.listen(0, '127.0.0.1', resolve));
  t.after(() => site.close());
  const data = await (await fetch('http://127.0.0.1:' + site.server.address().port + '/site-data.json')).json();
  assert.equal(data.gpt.state, 'unknown');
  assert.ok(data.channels.every(row => row.state === 'unknown'));
  assert.ok(!JSON.stringify(data).includes('private-token'));
});

test('bridge authenticates only fixed loopback metadata reads and coalesces refreshes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'klee-public-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keyFile = join(directory, 'gateway.key');
  await writeFile(keyFile, 'klee-private-test-key', { mode: 0o600 });
  const calls = [];
  const upstream = createServer((req, res) => {
    calls.push({ path: req.url, method: req.method, key: req.headers.authorization });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url.startsWith('/api/gateway/') ? gateway([account()]) : { accounts: [] }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const site = createSiteServer({ gateway: 'http://127.0.0.1:' + upstream.address().port, keyFile, now: () => now });
  t.after(() => site.close());
  await Promise.all([site.refresh(), site.refresh(), site.refresh()]);
  assert.deepEqual(calls.map(row => row.path).sort(), ['/api/codex/status', '/api/gateway/status?refresh=1']);
  assert.ok(calls.every(row => row.method === 'GET' && row.key === 'Bearer klee-private-test-key'));
  for (const address of ['https://example.test', 'http://192.168.1.2:18887', 'http://127.0.0.1:18887/path', 'http://name:password@localhost:18887', 'http://localhost:18887?target=remote']) assert.throws(() => createSiteServer({ gateway: address }));
});

test('public bridge throttles bursts without invoking the private reader', async t => {
  let reads = 0;
  const site = createSiteServer({ load: async () => { reads++; return {}; }, now: () => now });
  await new Promise(resolve => site.server.listen(0, '127.0.0.1', resolve));
  t.after(() => site.close());
  const base = 'http://127.0.0.1:' + site.server.address().port;
  const responses = await Promise.all(Array.from({ length: 48 }, () => fetch(base + '/site-data.json')));
  assert.equal(responses.filter(row => row.status === 429).length, 8);
  assert.equal(reads, 0);
  const rejected = responses.find(row => row.status === 429);
  assert.equal(rejected.headers.get('retry-after'), '1');
  await Promise.all(responses.map(row => row.text()));
});
