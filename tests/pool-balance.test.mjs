import { disconnectedCodex } from './fixtures/codex-disconnected.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPool } from '../klee-api/app/pool.mjs';
import { createGateway } from '../klee-api/app/gateway.mjs';
import { request as httpRequest } from 'node:http';

test('a slow account does not block the next probe or change the order of the pool', async () => {
  const accounts = ['a','b','c','d'].map(uid => ({uid,enabled:true,region:'cn'}));
  const gate = Promise.withResolvers();
  const started = [];
  let active = 0, peak = 0;
  const pool = createPool({
    platform:'trae', poolQueryConcurrency:3, store:{list:() => accounts,get:uid => accounts.find(a => a.uid === uid)}, fresh:async a => a,
    adapter:{
      models:async () => [{id:'demo'}],
      quota:async a => {
        started.push(a.uid);
        peak = Math.max(peak, ++active);
        if (a.uid !== 'b') await gate.promise;
        active--;
        return {remaining:1};
      },
    },
  });
  const pending = pool.snapshot();
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  assert.deepEqual(started, ['a','b','c','d']);
  assert.equal(peak, 3);
  assert.deepEqual((await pending).accounts.map(a => a.uid), started);
});

test('a quota read overlapping a completed call cannot put the previous balance back into use', async () => {
  const account = {uid:'one',enabled:true,region:'cn'};
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  let reads = 0, calls = 0;
  const pool = createPool({
    platform:'trae', store:{list:() => [account], get:() => account}, fresh:async a => a,
    adapter:{
      models:async () => [{id:'demo'}],
      quota:async () => {
        if (++reads === 2) { started.resolve(); await finish.promise; }
        return {remaining:reads > 2 ? 0 : 5};
      },
      chat:async () => { calls++; return Response.json({}); },
    },
  });
  const first = await pool.chat('one',{model:'demo'});
  const refreshing = pool.snapshot({force:true});
  await started.promise;
  first.release();
  finish.resolve();
  await refreshing;
  await assert.rejects(pool.chat('one',{model:'demo'}), error => error.code === 'no_available_account');
  assert.equal(calls, 1);
});

test('a targeted snapshot skips only accounts with a fresh, unrelated model list', async () => {
  let now = 10000;
  const reads = [];
  const accounts = ['a','b'].map(uid => ({uid, enabled:true, region:'cn'}));
  const pool = createPool({
    platform:'trae', clock:() => now, fresh:async a => a,
    store:{list:() => accounts, get:uid => accounts.find(a => a.uid === uid)},
    adapter:{
      models:async a => [{id:a.uid === 'a' ? 'vendor/Model' : 'vendor/model'}],
      quota:async a => { reads.push(a.uid); return {remaining:5}; },
    },
  });
  const model = 'vendor/Model';
  assert.equal((await pool.snapshot({model})).accounts.length, 2, 'cold accounts require discovery');
  reads.length = 0;
  now += 61000;
  const targeted = await pool.snapshot({model});
  assert.deepEqual(reads, ['a']);
  assert.equal(targeted.partial, true);
  assert.deepEqual(targeted.accounts.map(a => a.uid), ['a']);
  assert.equal((await pool.snapshot()).accounts.length, 2);
  assert.deepEqual(reads, ['a','b']);
  now += 300000;
  assert.equal((await pool.snapshot({model})).accounts.length, 2, 'expired directories must be discovered again');
  assert.equal((await pool.snapshot({model,force:true})).accounts.length, 2);
  pool.invalidate('b');
  assert.equal((await pool.snapshot({model})).accounts.length, 2);
});

test('platform pool preserves real total and used credit values and clears them after a failed refresh', async () => {
  let fail = false;
  const account = { uid: 'demo', nickname: 'Demo', region: 'cn', enabled: true };
  const store = { list: () => [account], get: () => account };
  const adapter = { quota: async () => { if (fail) throw Error('offline'); return { remaining: 2799.5476, limit: 3000, used: 200.4524, unit: '积分' }; }, models: async () => [{ id: 'demo' }] };
  const pool = createPool({ platform: 'trae', store, adapter, fresh: async a => a });
  const row = (await pool.snapshot()).accounts[0];
  assert.equal(row.limit, 3000);
  assert.equal(row.used, 200.4524);
  fail = true;
  const stale = (await pool.snapshot({ force: true })).accounts[0];
  assert.equal(stale.remaining, null);
  assert.equal(stale.limit, null);
  assert.equal(stale.used, null);
});

test('gateway forwards only finite real credit totals to the balance UI', async t => {
  const gateway = await createGateway({ codexProvider: disconnectedCodex(), apiKey: 'klee-balance-test', bridge: async () => Response.json({ accounts: [
    { uid: 'demo', region: 'cn', enabled: true, status: 'ready', remaining: 80, limit: 100, used: 20, accessToken: 'secret-not-for-ui', models: [{ id: 'demo' }] },
    { uid: 'unknown', region: 'global', remaining: 10, limit: -1, used: 'invalid', models: [] },
  ] }) });
  await new Promise(resolve => gateway.server.listen(0, '127.0.0.1', resolve));
  t.after(() => gateway.close());
  const snapshot = await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: gateway.server.address().port, path: '/api/gateway/status', headers: { Host: '127.0.0.1:18887', Authorization: 'Bearer klee-balance-test' } }, res => {
      let body = ''; res.on('data', b => { body += b; }); res.on('end', () => resolve(JSON.parse(body)));
    }); req.on('error', reject); req.end();
  });
  for (const row of snapshot.accounts.filter(a => a.uid === 'demo')) { assert.equal(row.limit, 100); assert.equal(row.used, 20); }
  for (const row of snapshot.accounts.filter(a => a.uid === 'unknown')) { assert.equal(row.limit, null); assert.equal(row.used, null); }
  assert.ok(!JSON.stringify(snapshot).includes('secret-not-for-ui'));
});

test('concurrent gateway requests keep partial snapshots isolated from other models and the full catalog', async t => {
  const ids = ['vendor/Model+1', 'vendor/model+1'];
  const observed = [], otherPool = [];
  const first = Promise.withResolvers(), release = Promise.withResolvers();
  const gateway = await createGateway({
    apiKey:'klee-routing-fixture', codexProvider:disconnectedCodex(),
    bridge:async (platform,path,init) => {
      if (path.startsWith('/api/pool?')) {
        const model = new URL(path,'http://local').searchParams.get('model');
        if (platform === 'qoder') {
          otherPool.push(model);
          return Response.json({partial:!!model,accounts:model ? [] : [
            {uid:'other',region:'cn',enabled:true,status:'ready',remaining:5,models:[{id:'extra'}]},
          ]});
        }
        if (platform !== 'trae') return Response.json({accounts:[]});
        observed.push(model);
        if (model === ids[0]) { first.resolve(); await release.promise; }
        const accounts = ids.filter(id => !model || model === id).map(id => ({
          uid:id,region:'cn',enabled:true,status:'ready',remaining:5,models:[{id}],
        }));
        return Response.json({accounts,partial:!!model});
      }
      const {uid,request} = JSON.parse(init.body);
      assert.equal(uid,request.model);
      return Response.json({choices:[{message:{role:'assistant',content:'ok'},finish_reason:'stop'}]});
    },
  });
  await new Promise(resolve => gateway.server.listen(0,'127.0.0.1',resolve));
  t.after(() => gateway.close());
  const send = model => new Promise((resolve,reject) => {
    const path = model ? '/v1/chat/completions' : '/v1/models';
    const req = httpRequest({host:'127.0.0.1',port:gateway.server.address().port,path,method:model?'POST':'GET',
      headers:{Host:'127.0.0.1:18887',Authorization:'Bearer klee-routing-fixture','Content-Type':'application/json'}},res => {
      let text = '';
      res.on('data',chunk => { text += chunk; });
      res.on('end',() => resolve({status:res.statusCode,body:JSON.parse(text)}));
    });
    req.on('error',reject);
    req.end(model ? JSON.stringify({model:'Klee/'+model,messages:[{role:'user',content:'test'}]}) : undefined);
  });
  const a = send(ids[0]);
  await first.promise;
  gateway.server.once('request', req => req.once('end', () => setImmediate(release.resolve)));
  const b = send(ids[1]);
  assert.deepEqual((await Promise.all([a,b])).map(r => r.status),[200,200]);
  const catalog = await send();
  assert.deepEqual(catalog.body.data.map(m => m.id).sort(),[...ids,'extra'].map(id => 'Klee/'+id).sort());
  assert.deepEqual(observed,[...ids,null]);
  assert.deepEqual(otherPool,[...ids,null], 'a platform not chosen for chat still needs a full snapshot');
});
