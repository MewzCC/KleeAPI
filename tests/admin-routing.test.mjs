import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway } from '../klee-api/app/gateway.mjs';
import { createService } from '../klee-api/app/server.mjs';
import { disconnectedCodex } from './fixtures/codex-disconnected.mjs';

async function fixture(t, gatewayPort = 18887) {
  const base = await mkdtemp(join(tmpdir(), 'klee-admin-'));
  const services = [];
  t.after(async () => {
    await Promise.all(services.map(service => service.close()));
    await rm(base, {recursive:true, force:true});
  });
  await mkdir(join(base, 'frontend', 'dist'), {recursive:true});
  await writeFile(join(base, 'frontend', 'dist', 'index.html'), '<title>Test console</title>');
  await writeFile(join(base, 'klee-config.json'), JSON.stringify({gateway:{port:gatewayPort}}));
  return async platform => {
    const service = platform === 'gateway'
      ? await createGateway({base, apiKey:'klee-routing-test', codexProvider:disconnectedCodex(), bridge:async () => Response.json({accounts:[]})})
      : await createService({base, platform, protectKey:false, callback:false, adapter:{normalize:value => value}});
    await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
    services.push(service);
    return (path, method = 'GET', hostname = '127.0.0.1') => new Promise((resolve, reject) => {
      const headers = {Host:hostname + ':' + service.config.ports[platform]};
      const req = request({host:'127.0.0.1', port:service.server.address().port, path, method, headers}, res => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({status:res.statusCode, headers:res.headers, body}));
      });
      req.on('error', reject);
      req.end();
    });
  };
}

test('gateway serves every console route directly, including a hard reload with a selected tab', async t => {
  const start = await fixture(t);
  const send = await start('gateway');
  for (const path of ['/admin', '/admin/gateway', '/admin/workbuddy?tab=accounts', '/admin/trae?tab=quota', '/admin/qoder/', '/admin/custom', '/admin/codex?tab=image']) {
    const result = await send(path);
    assert.equal(result.status, 200, path);
    assert.equal(result.headers.location, undefined);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal(result.body, '<title>Test console</title>');
  }
  assert.equal((await send('/admin/workbuddy', 'HEAD')).status, 200);
  assert.equal((await send('/api/accounts')).status, 401);
});

test('legacy console addresses redirect to the configured gateway and leave the platform APIs in place', async t => {
  const start = await fixture(t, 19887);
  for (const platform of ['workbuddy', 'trae', 'qoder']) {
    const send = await start(platform);
    for (const path of ['/', '/admin', '/admin/', '/admin/' + platform + '?tab=accounts&onboarding=gateway', '/admin/custom', '/admin/codex?tab=image']) {
      const result = await send(path);
      assert.equal(result.status, 302, platform + path);
      assert.equal(result.headers.location, 'http://127.0.0.1:19887' + (path === '/' ? '/admin' : path));
      assert.equal(result.headers['cache-control'], 'no-store');
    }
    assert.equal((await send('/admin/workbuddy?tab=accounts', 'HEAD', 'localhost')).headers.location, 'http://localhost:19887/admin/workbuddy?tab=accounts');
    assert.equal(JSON.parse((await send('/api/config')).body).platform, platform);
    assert.equal((await send('/api/accounts')).status, 401);
    assert.equal((await send('/v1/models')).status, 401);
    assert.equal((await send('/admin', 'POST')).status, 401);
  }
});
