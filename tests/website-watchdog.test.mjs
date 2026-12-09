import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWatchdog, repairServe, checkApiRelay } from '../deploy/website/watchdog.mjs';

test('watchdog starts stopped tasks, restarts after three failed probes, and resets on recovery', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'klee-watchdog-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const actions = [];
  let healthy = false, task = 'Running';
  const hooks = { probe: async () => healthy, getTask: async () => task, manage: async action => actions.push(action), tailnet: async () => 'running' };
  const config = { stateDir: directory, port: 18998 };
  await runWatchdog(config, hooks); await runWatchdog(config, hooks);
  assert.deepEqual(actions, []);
  await runWatchdog(config, hooks);
  assert.deepEqual(actions, ['restart']);
  healthy = true;
  assert.equal((await runWatchdog(config, hooks)).failures, 0);
  healthy = false; task = 'Ready';
  assert.equal((await runWatchdog(config, hooks)).action, 'start');
  assert.deepEqual(actions, ['restart', 'start']);
  const state = JSON.parse(await readFile(join(directory, 'status.json'), 'utf8'));
  assert.equal(state.tailnet, 'running');
});

test('watchdog never changes a disabled, missing or mismatched task', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'klee-watchdog-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const task of ['Disabled', 'missing', 'conflict']) {
    const result = await runWatchdog({ stateDir: directory, port: 18998 }, { probe: async () => false, getTask: async () => task, manage: async () => assert.fail('Must not mutate this task'), tailnet: async () => 'running' });
    assert.equal(result.action, 'none');
  }
});

test('tailnet repair preserves other forwards, restores only missing site forward, and refuses conflicts', async () => {
  const calls = [];
  let config = { TCP: { 18889: { HTTP: true } } };
  const run = async args => { calls.push(args); return { stdout: args[0] === 'status' ? '{"BackendState":"Running"}' : args[1] === 'status' ? JSON.stringify(config) : '' }; };
  assert.equal(await repairServe('tailscale', 18998, run), 'restored');
  assert.deepEqual(calls.at(-1), ['serve', '--bg', '--tcp=18998', 'tcp://127.0.0.1:18998']);
  config.TCP[18998] = { TCPForward: '127.0.0.1:18998' };
  calls.length = 0;
  assert.equal(await repairServe('tailscale', 18998, run), 'running');
  assert.equal(calls.length, 2);
  config.TCP[18998] = { HTTP: true };
  assert.equal(await repairServe('tailscale', 18998, run), 'conflict');
  assert.ok(calls.every(args => !args.includes('reset') && !args.includes('off')));
});

test('optional gateway monitoring records login dependency without leaking provider data', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'klee-watchdog-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = await runWatchdog({ stateDir: directory, port: 18998, manageGatewayAtLogon: true }, {
    gateway: async () => 'waiting_for_logon', probe: async () => true, getTask: async () => 'Running', tailnet: async () => 'running',
  });
  assert.equal(state.gateway, 'waiting_for_logon');
  assert.equal(state.healthy, true);
  assert.equal(state.action, 'none');
});

test('model relay gets its own recovery checks even while the display bridge is healthy', async () => {
  const actions = [];
  let healthy = false, task = 'Ready';
  const hooks = { probe: async () => healthy, getTask: async () => task, manage: async action => actions.push(action) };
  const config = { relayPort: 18890, apiRelay: 'api-relay.mjs' };
  let state = await checkApiRelay(config, {}, hooks);
  assert.equal(state.relayAction, 'start');
  task = 'Running';
  state = await checkApiRelay(config, state, hooks);
  state = await checkApiRelay(config, state, hooks);
  assert.deepEqual(actions, ['start']);
  state = await checkApiRelay(config, state, hooks);
  assert.deepEqual(actions, ['start', 'restart']);
  healthy = true;
  assert.equal((await checkApiRelay(config, state, hooks)).relayFailures, 0);
  task = 'Disabled'; healthy = false;
  assert.equal((await checkApiRelay(config, {}, hooks)).relayAction, 'none');
});
