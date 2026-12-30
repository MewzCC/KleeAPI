import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createAdminAuth, setAdminPassword } from '../klee-api/app/admin-auth.mjs';
import { createGateway } from '../klee-api/app/gateway.mjs';
import { createService } from '../klee-api/app/server.mjs';
import { disconnectedCodex } from './fixtures/codex-disconnected.mjs';

test('management login protects gateway and platform, leaving model authorization independent', async t => {
  const base = await mkdtemp(join(tmpdir(), 'klee-auth-'));
  const dir = join(base, 'Gateway-Chat', 'data', 'Gateway');
  const services = [];
  t.after(async () => {
    await Promise.all(services.map(service => service.close()));
    await rm(base, { recursive:true, force:true });
  });
  const password = randomUUID();
  await setAdminPassword(base, password);
  const file = join(dir, 'admin', 'credentials.json');
  assert.ok(!(await readFile(file, 'utf8')).includes(password));
  const gateway = await createGateway({base, codexProvider:disconnectedCodex(), bridge:async () => Response.json({accounts:[]})});
  services.push(gateway);
  const trae = await createService({base, platform:'trae', protectKey:false, callback:false});
  services.push(trae);
  for (const service of services) await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  const key = (await readFile(join(dir, 'api-key.txt'), 'utf8')).trim();
  const bearer = {Authorization:'Bearer ' + key};
  function send(path, headers={}, body, service=gateway) {
    return new Promise((resolve, reject) => {
      const ports = gateway.config.ports;
      const req = request({host:'127.0.0.1', port:service.server.address().port, path, method:body?'POST':'GET',
        headers:{Host:'127.0.0.1:' + (service === gateway ? ports.gateway : ports.trae),
          Origin:'http://127.0.0.1:' + ports.gateway, 'Sec-Fetch-Site':'same-site', 'Content-Type':'application/json', ...headers}},
      res => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve({status:res.statusCode, headers:res.headers, data}));
      });
      req.on('error', reject);
      req.end(body && JSON.stringify(body));
    });
  }
  const login = '/api/admin/login';
  const credentials = {username:'admin', password};
  assert.equal((await send('/api/config')).status, 401);
  assert.equal((await send('/api/gateway/status', bearer)).status, 401);
  assert.equal((await send('/api/key/local', {}, {}, trae)).status, 401);
  assert.equal((await send('/v1/models', bearer)).status, 200);
  assert.equal((await send(login, {Origin:'https://foreign.invalid'}, credentials)).status, 403);
  assert.equal((await send(login, {}, {...credentials,password:'wrong'})).status, 401);
  const result = await send(login, {}, credentials);
  assert.equal(result.status, 200);
  const cookie = result.headers['set-cookie'][0];
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  const auth = {Cookie:cookie.split(';')[0]};
  assert.equal(JSON.parse((await send('/api/config', auth)).data).adminLogin, true);
  assert.equal((await send('/api/gateway/status', auth)).status, 200);
  assert.equal((await send('/api/accounts', auth, undefined, trae)).status, 200);
  assert.equal((await send('/api/accounts', {'X-Klee-Internal':'invalid'}, undefined, trae)).status, 401);
  assert.equal((await send('/v1/models', auth)).status, 401);
  assert.equal((await send('/v1/models', auth, undefined, trae)).status, 401);
  assert.equal((await send('/api/console/trae/api/pool/chat/completions', auth, {})).status, 404);
  assert.equal((await send('/api/console/trae/api/login', {...auth,Origin:'https://foreign.invalid'}, {})).status, 403);
  assert.equal((await send('/api/gateway/status', {...bearer,...auth})).status, 200);
  assert.equal((await send('/api/key/local', auth, {}, trae)).status, 200);
  assert.equal((await send('/api/admin/logout', auth, {})).status, 200);
  assert.equal((await send('/api/config', auth)).status, 401);
  assert.equal((await send('/api/key/local', auth, {}, trae)).status, 401);
  for (let i=0; i<5; i++) assert.equal((await send(login, {}, {})).status, 401);
  assert.equal((await send(login, {}, credentials)).status, 429);
  await writeFile(file, '{}');
  assert.throws(() => createAdminAuth(base), /配置无效/);
});
