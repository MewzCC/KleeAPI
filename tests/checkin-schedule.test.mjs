import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { request as httpRequest } from 'node:http';
import { createCheckinSchedules } from '../klee-api/app/checkin-schedule.mjs';
import { createGateway } from '../klee-api/app/gateway.mjs';
import { disconnectedCodex } from './fixtures/codex-disconnected.mjs';

const task = changes => ({ name: '每日一键签到', enabled: true, time: '03:00', platforms: ['workbuddy', 'trae', 'qoder'], ...changes });
const result = () => ({ accounts: [{ status: 'claimed' }, { status: 'already' }, { status: 'skipped' }, { status: 'failed' }],
  platforms: [{ platform: 'workbuddy', status: 'ready' }, { platform: 'qoder', status: 'failed' }] });
async function temporary(t) {
  const base = await mkdtemp(join(tmpdir(), 'klee-schedules-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  return base;
}

test('tasks can be created, edited, paused and deleted without affecting other tasks', async t => {
  const base = await temporary(t), file = join(base, 'tasks.json');
  const store = createCheckinSchedules({ file, base, execute: async () => result() });
  t.after(() => store.close());
  assert.deepEqual(store.snapshot().tasks, []);
  const [first] = store.create(task()).tasks;
  const second = store.create(task({ name: '晚间签到', time: '21:00', platforms: ['qoder'] })).tasks[1];
  assert.equal(store.update(first.id, { name: '早上签到', enabled: false }).tasks[0].nextRunAt, null);
  assert.equal(store.snapshot().tasks[1].name, '晚间签到');
  const restarted = createCheckinSchedules({ file, base, execute: async () => result() });
  t.after(() => restarted.close());
  assert.equal(restarted.snapshot().tasks[0].name, '早上签到');
  restarted.remove(first.id);
  restarted.remove(second.id);
  const empty = createCheckinSchedules({ file, base, traeTime: '03:00', execute: async () => result() });
  t.after(() => empty.close());
  assert.deepEqual(empty.snapshot().tasks, [], 'deleting every task stays empty across restart');
  assert.throws(() => store.create(task({ platforms: [] })), error => error.code === 'invalid_schedule');
  assert.throws(() => store.update(first.id, { time: '25:00' }), error => error.code === 'invalid_schedule');
  assert.throws(() => store.update(first.id, { id: 'other' }), error => error.code === 'invalid_schedule');
  assert.throws(() => store.create(task({ platforms: ['codex'] })), error => error.code === 'invalid_schedule');
  assert.throws(() => store.remove('missing'), error => error.code === 'schedule_not_found');
});

test('daily execution uses the selected platforms, catches up once, and manual execution preserves the next slot', async t => {
  const base = await temporary(t), file = join(base, 'tasks.json');
  let now = Date.parse('2026-12-04T02:59:00+08:00'), calls = [];
  let store = createCheckinSchedules({ file, base, clock: () => now, execute: async selected => { calls.push(selected); return result(); } });
  const [first] = store.create(task()).tasks;
  await store.checkDue();
  assert.equal(calls.length, 0);
  now += 60000;
  await Promise.all([store.checkDue(), store.checkDue()]);
  assert.deepEqual(calls, [['workbuddy', 'trae', 'qoder']]);
  const saved = store.snapshot().tasks[0];
  assert.equal(saved.lastRun.status, 'attention');
  assert.equal(saved.lastRun.claimed, 1);
  assert.equal(saved.lastRun.attention, 1);
  assert.equal(saved.nextRunAt, Date.parse('2026-12-05T03:00:00+08:00'));
  await store.close();
  store = createCheckinSchedules({ file, base, clock: () => now, execute: async selected => { calls.push(selected); return result(); } });
  t.after(() => store.close());
  await store.checkDue();
  assert.equal(calls.length, 1);
  await store.run(first.id);
  assert.equal(calls.length, 2);
  assert.equal(store.snapshot().tasks[0].nextRunAt, saved.nextRunAt);
  now = Date.parse('2026-12-07T09:00:00+08:00');
  await store.checkDue();
  assert.equal(calls.length, 3);
  assert.equal(store.snapshot().tasks[0].lastScheduledDay, '2026-12-07');
  await store.checkDue();
  assert.equal(calls.length, 3);
});

test('running tasks reject duplicate execution and edits, and restart marks unfinished execution', async t => {
  const base = await temporary(t), file = join(base, 'tasks.json');
  let finish;
  const store = createCheckinSchedules({ file, base, execute: () => new Promise(resolve => { finish = resolve; }) });
  const [first] = store.create(task({ enabled: false })).tasks;
  const running = store.run(first.id);
  assert.equal(store.snapshot().tasks[0].running, true);
  await assert.rejects(store.run(first.id), error => error.code === 'checkin_in_progress');
  assert.throws(() => store.update(first.id, { enabled: true }), error => error.code === 'checkin_in_progress');
  assert.throws(() => store.remove(first.id), error => error.code === 'checkin_in_progress');
  const restarted = createCheckinSchedules({ file, base, execute: async () => result() });
  assert.equal(restarted.snapshot().tasks[0].lastRun.status, 'interrupted');
  await restarted.close();
  finish(result());
  await running;
  await store.close();
});

test('legacy enabled settings migrate to editable tasks and invalid storage never overwrites configuration', async t => {
  const base = await temporary(t), file = join(base, 'tasks.json');
  for (const folder of ['WorkBuddy', 'Qoder']) {
    const dir = join(base, folder + '-Chat', 'data', folder);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'checkin-schedule.json'), JSON.stringify({ version: 1, enabled: folder === 'WorkBuddy', time: '03:00' }));
  }
  const store = createCheckinSchedules({ file, base, traeTime: '03:00', execute: async () => result() });
  assert.deepEqual(store.snapshot().tasks[0].platforms, ['workbuddy', 'trae']);
  store.start();
  await store.close();
  await writeFile(file, '{broken');
  const invalid = createCheckinSchedules({ file, base, execute: async () => result() });
  assert.ok(invalid.snapshot().warning);
  assert.throws(() => invalid.create(task()), error => error.code === 'schedules_unavailable');
  assert.equal(await readFile(file, 'utf8'), '{broken');
  await invalid.close();
});

function local(server, key, path, body, method = body ? 'POST' : 'GET') {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: server.address().port, path, method,
      headers: { Host: '127.0.0.1:18887', Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' } }, res => {
      let text = ''; res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(text) }));
    });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
}
test('managed task APIs authenticate, run a single all-account call per selected platform and provide one-click check-in', async t => {
  const calls = [];
  const gateway = await createGateway({ codexProvider: disconnectedCodex(), apiKey: 'klee-schedule-test', bridge: async (platform, path, options) => {
    calls.push({ platform, path, body: JSON.parse(options.body) });
    return Response.json({ accounts: [{ uid: platform, status: 'claimed' }] });
  } });
  t.after(() => gateway.close());
  await new Promise(resolve => gateway.server.listen(0, '127.0.0.1', resolve));
  const endpoint = '/api/checkin/schedules';
  const request = (path, body, method) => local(gateway.server, 'klee-schedule-test', path, body, method);
  assert.equal((await local(gateway.server, 'wrong', endpoint)).status, 401);
  assert.equal((await request(endpoint)).data.tasks.length, 0);
  assert.equal((await request(endpoint, task({ platforms: [] }))).status, 400);
  const created = await request(endpoint, task({ platforms: ['workbuddy', 'qoder'] }));
  assert.equal(created.status, 201);
  const id = created.data.tasks[0].id;
  const executed = await request(endpoint + '/' + id + '/run', {});
  assert.equal(executed.data.tasks[0].lastRun.claimed, 2);
  assert.deepEqual(calls, ['workbuddy', 'qoder'].map(platform => ({ platform, path: '/api/checkin', body: { all: true } })));
  assert.equal((await request(endpoint + '/' + id, { enabled: false }, 'PATCH')).data.tasks[0].enabled, false);
  assert.equal((await request(endpoint + '/' + id, undefined, 'DELETE')).data.tasks.length, 0);
  calls.length = 0;
  const oneClick = await request('/api/checkin', { all: true });
  assert.equal(oneClick.status, 200);
  assert.equal(oneClick.data.accounts.length, 3);
  assert.deepEqual(calls.map(call => call.platform).sort(), ['qoder', 'trae', 'workbuddy']);
  assert.equal(calls.find(call => call.platform === 'trae').path, '/api/checkin/pool');
});
