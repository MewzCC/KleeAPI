import test from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig } from '../klee-api/app/config.mjs';
import { createPool } from '../klee-api/app/pool.mjs';
import { requestJSON } from '../klee-api/app/http.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
const accounts = count => Array.from({length:count}, (_,i) => ({uid:String(i),region:'cn',enabled:true,status:'ready'}));
function setup(t, rows, adapter, options = {}) {
  let now = 10000;
  t.mock.timers.enable({apis:['setTimeout']});
  const pool = createPool({
    platform:'workbuddy',clock:() => now, fresh:async a => a,
    store:{list:() => rows,get:uid => rows.find(a => a.uid === uid)},
    adapter:{models:async () => [{id:'demo'}], quota:async () => ({remaining:5}), ...adapter},
    ...options,
  });
  t.after(() => pool.close());
  const advance = async ms => { now += ms; t.mock.timers.tick(ms); await flush(); };
  return {pool,advance};
}

test('query defaults and configuration keep model generation independent', () => {
  const config = parseConfig();
  assert.equal(config.poolQueryConcurrency,10);
  assert.equal(config.poolRefreshIntervalSeconds,15);
  assert.equal(config.chatConcurrency,0);
  const custom = parseConfig({poolQueryConcurrency:20,poolRefreshIntervalSeconds:0});
  assert.equal(custom.poolQueryConcurrency,20);
  assert.equal(custom.poolRefreshIntervalSeconds,0);
  assert.equal(custom.chatConcurrency,0);
  for (const value of [0,65,-1,1.5,'10',null]) assert.throws(() => parseConfig({poolQueryConcurrency:value}), /poolQueryConcurrency/);
  for (const value of [3601,-1,1.5,'15',null]) assert.throws(() => parseConfig({poolRefreshIntervalSeconds:value}), /poolRefreshIntervalSeconds/);
});

for (const limit of [10,3]) test('quota, catalog, foreground and background share a limit of ' + limit, async t => {
  const gate = Promise.withResolvers();
  const calls = [];
  let active = 0, peak = 0;
  const read = async (account,kind) => {
    peak = Math.max(peak,++active);
    calls.push(account.uid + kind);
    await gate.promise;
    active--;
    return kind === 'quota' ? {remaining:1} : [{id:'demo'}];
  };
  const {pool,advance} = setup(t,accounts(23),{
    models:a => read(a,'models'), quota:a => read(a,'quota'),
  },limit === 10 ? {} : {poolQueryConcurrency:limit});
  pool.start();
  await advance(1000);
  const one = pool.snapshot(), two = pool.snapshot();
  await flush();
  const during = active;
  gate.resolve();
  const results = await Promise.all([one,two]);
  assert.equal(during,limit);
  assert.equal(peak,limit);
  assert.equal(results[0].accounts.length,23);
  assert.equal(calls.length,46);
  assert.equal(new Set(calls).size,46);
});

test('WorkBuddy idle warm-up skips disabled or revoked accounts and probes every 5/30 minutes', async t => {
  const rows = accounts(4);
  rows[1].enabled = false;
  rows[2].status = 'reauth';
  rows[3].status = 'expired';
  const reads = [];
  const {pool,advance} = setup(t,rows,{
    quota:async a => { reads.push('q'+a.uid); return {remaining:1}; },
    models:async a => { reads.push('m'+a.uid); return [{id:'demo'}]; },
  });
  pool.start();pool.start();
  await advance(1000);
  assert.deepEqual(reads,['q0','m0']);
  await advance(240000);
  assert.equal(reads.length,2);
  await advance(60000);
  assert.deepEqual(reads,['q0','m0','q0']);
  for (let i=0;i<5;i++) await advance(300000);
  assert.deepEqual(reads.slice(3),['q0','q0','q0','q0','q0','m0']);
  await pool.close();
  await advance(600000);
  assert.equal(reads.length,9);
});

test('WorkBuddy quiet polling preserves on-demand expiry, forced probes and early renewal', async t => {
  const rows = accounts(1);
  let quotas=0, models=0, fresh=0;
  const {pool,advance}=setup(t,rows,{
    quota:async()=>({remaining:++quotas}),models:async()=>[{id:'v'+(++models)}],
  },{fresh:async a=>{fresh++;return a;}});
  pool.start();
  await advance(1000);
  await advance(60000);
  assert.deepEqual([quotas,models],[1,1]);
  assert.equal((await pool.snapshot()).accounts[0].remaining,2);
  await pool.snapshot({force:true});
  assert.deepEqual([quotas,models],[3,2]);
  rows[0].expiresAt=250000;
  await advance(60000);
  assert.equal(fresh,4);
  assert.deepEqual([quotas,models],[3,2]);
});

test('WorkBuddy foreground joins the idle quota probe and fetches the expired model list',async t=>{
  const gate=Promise.withResolvers();
  let quotas=0, models=0;
  const {pool,advance}=setup(t,accounts(1),{
    quota:async()=>{if(++quotas===2)await gate.promise;return {remaining:5};},
    models:async()=>[{id:'v'+(++models)}],
  });
  pool.start();
  await advance(1000);
  await advance(300000);
  assert.deepEqual([quotas,models],[2,1]);
  const read=pool.snapshot();
  gate.resolve();
  assert.equal((await read).accounts[0].models[0].id,'v2');
  assert.deepEqual([quotas,models],[2,2]);
});

test('setting zero disables background reads and leaves on-demand refresh working', async t => {
  let reads = 0;
  const {pool,advance} = setup(t,accounts(1),{quota:async () => { reads++; return {remaining:5}; }},{poolRefreshIntervalSeconds:0});
  pool.start();
  await advance(900000);
  assert.equal(reads,0);
  await pool.snapshot();
  assert.equal(reads,1);
});

test('a revoked account is visible without retrying its credentials on each pool read', async t => {
  const rows = accounts(1);
  rows[0].status = 'reauth';
  rows[0].reauthRequired = true;
  let reads = 0;
  const {pool} = setup(t,rows,{}, {fresh:async a => { reads++; return a; }});
  assert.equal((await pool.snapshot()).accounts[0].status,'reauth');
  await assert.rejects(pool.chat('0',{model:'demo'}), e => e.code === 'no_available_account');
  assert.equal(reads,0);
  await pool.snapshot({force:true});
  assert.equal(reads,1);
  rows[0].status = 'ready';
  rows[0].reauthRequired = false;
  pool.invalidate('0');
  assert.equal((await pool.snapshot()).accounts[0].status,'ready');
});

test('closing cancels outstanding background reads and prevents another round', async t => {
  let started = 0, aborted = 0;
  const read = (_, {signal}) => new Promise((resolve,reject) => {
    started++;
    signal.addEventListener('abort', () => { aborted++; reject(signal.reason); }, {once:true});
  });
  const {pool,advance} = setup(t,accounts(4),{quota:read,models:read});
  pool.start();
  await advance(1000);
  await advance(60000);
  assert.equal(started,4);
  await pool.close();
  await advance(60000);
  assert.equal(started,4);
  assert.equal(aborted,4);
});

test('background reads skip accounts that are serving chat and resume after release', async t => {
  let reads = 0;
  const {pool,advance} = setup(t,accounts(1),{
    quota:async () => { reads++; return {remaining:5}; },
    chat:async () => Response.json({}),
  });
  const response = await pool.chat('0',{model:'demo'});
  pool.start();
  await advance(60000);
  assert.equal(reads,1);
  response.release();
  await advance(15000);
  assert.equal(reads,1);
  await advance(45000);
  assert.equal(reads,2);
});

test('an in-progress warm-up serves only unexpired data and a failed refresh clears the balance', async t => {
  const gate = Promise.withResolvers();
  let reads = 0;
  const {pool,advance} = setup(t,accounts(1),{quota:async () => {
    if (++reads === 1) return {remaining:4};
    await gate.promise;
    throw Error('offline');
  }},{platform:'trae'});
  pool.start();
  await advance(2000);
  await advance(45000);
  let warm,expired;
  const first = pool.snapshot().then(s => { warm = s.accounts[0]; });
  await flush();
  const servedWhileValid = warm?.remaining;
  await advance(16000);
  const second = pool.snapshot().then(s => { expired = s.accounts[0]; });
  await flush();
  const servedAfterExpiry = !!expired;
  gate.resolve();
  await Promise.all([first,second]);
  assert.equal(servedWhileValid,4);
  assert.equal(servedAfterExpiry,false);
  assert.equal(expired.remaining,null);
  assert.equal(expired.status,'unknown');
  await advance(15000);
  assert.equal(reads,2);
});

test('429 stops queued probes in the affected region and respects Retry-After even on manual refresh', async t => {
  const rows = accounts(3);
  rows[2].region = 'global';
  let attempts = 0;
  t.mock.method(globalThis,'fetch',async () => {
    attempts++;
    return new Response('{}',{status:429,headers:{'Retry-After':'90'}});
  });
  const {pool,advance} = setup(t,rows,{
    quota:async a => a.region === 'cn' ? requestJSON('https://fixture.invalid/') : {remaining:5},
  },{poolQueryConcurrency:1});
  const before = await pool.snapshot();
  assert.equal(attempts,1);
  assert.deepEqual(before.accounts.map(a => a.status),['unknown','unknown','ready']);
  await advance(89000);
  await pool.snapshot({force:true});
  assert.equal(attempts,1);
  await advance(1000);
  await pool.snapshot();
  assert.equal(attempts,2);
});
