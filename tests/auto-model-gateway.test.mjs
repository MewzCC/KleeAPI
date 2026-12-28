import { disconnectedCodex } from './fixtures/codex-disconnected.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createGateway } from '../klee-api/app/gateway.mjs';
import { createService } from '../klee-api/app/server.mjs';
import { openaiResponse } from '../klee-api/Klee-qoder-web/codec.mjs';

const key = 'klee-auto-test';
const completion = content => Response.json({ choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
const message = { messages: [{ role: 'user', content: 'test' }], model: 'auto/test' };
const group = changes => ({ id: 'auto/test', name: '测试自动模型', enabled: true, targets: ['a', 'b', 'c'].map(model => ({ model: 'Klee/' + model, enabled: true })), ...changes });
const stream = text => new Response(text, { headers: { 'Content-Type': 'text/event-stream' } });
const event = delta => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta }] }) + '\n\n';

async function setup(t, handler, options = {}) {
  const { poolAccounts, workbuddyAccounts = [], ...gatewayOptions } = options;
  const dispatched = [];
  const service = await createGateway({ codexProvider: disconnectedCodex(), apiKey: key, bridge: async (platform, path, init) => {
    if (path.startsWith('/api/pool?')) return Response.json({ accounts: platform === 'trae' ? poolAccounts ?? [{ uid: 'same-account', nickname: '测试账号', region: 'cn', enabled: true, status: 'ready', remaining: 100, models: ['a', 'b', 'c'].map(id => ({ id })) }] : platform === 'workbuddy' ? workbuddyAccounts : [] });
    const body = JSON.parse(init.body);
    dispatched.push(body.request.model);
    return handler(body.request.model, init, dispatched);
  }, ...gatewayOptions });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  t.after(() => service.close());
  const request = (path, body, method = body ? 'POST' : 'GET', token = key) => new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: service.server.address().port, path, method, headers: { Host: '127.0.0.1:18887', Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } }, res => {
      res.setEncoding('utf8');
      let text = ''; res.on('data', chunk => { text += chunk; });
      res.on('end', () => { let data; try { data = JSON.parse(text); } catch {} resolve({ status: res.statusCode, text, data, headers: res.headers }); });
    });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  return { service, request, dispatched };
}

test('public chat and responses hide routing metadata without rewriting user content', async t => {
  const content = 'user example: {"platform":"book"}';
  const meta = {id:'trae-private', platform:'trae', provider:'workbuddy', metadata:{source:'qoder'}};
  const {request} = await setup(t, (_model, init) => {
    const streaming = JSON.parse(init.body).request.stream;
    const choice = {index:0, platform:'trae', finish_reason:'stop',
      [streaming?'delta':'message']:{role:'assistant',content,provider:'workbuddy'}};
    const data = {...meta, choices:[choice],usage:{total_tokens:1,platform:'trae'}};
    return streaming ? stream('data: '+JSON.stringify(data)+'\n\ndata: [DONE]\n\n') : Response.json(data);
  });
  for (const streaming of [true,false]) {
    const chat = await request('/v1/chat/completions',{...message,model:'Klee/a',stream:streaming});
    assert.equal(chat.status,200);
    assert.doesNotMatch(chat.text,/trae|workbuddy|qoder/i);
    const frame = streaming ? JSON.parse(chat.text.split('\n')[0].slice(6)) : chat.data;
    assert.equal((frame.choices[0].delta ?? frame.choices[0].message).content,content);
    const response = await request('/v1/responses',{input:'test',model:'Klee/a',stream:streaming});
    assert.equal(response.status,200);
    assert.doesNotMatch(response.text,/trae|workbuddy|qoder/i);
  }
});

test('auto model management is authenticated, appears in catalog and updates without restart', async t => {
  const { request } = await setup(t, () => completion('ok'));
  assert.equal((await request('/api/gateway/auto-models', undefined, 'GET', 'wrong')).status, 401);
  assert.equal((await request('/api/gateway/auto-models', group())).status, 201);
  const listed = (await request('/v1/models')).data.data.find(row => row.id === 'auto/test');
  assert.equal(listed.auto, true);
  assert.equal(listed.canonicalIds, undefined);
  assert.equal((await request('/api/gateway/status')).data.models.find(m=>m.id==='auto/test').canonicalIds.length, 3);
  const path = '/api/gateway/auto-models/' + encodeURIComponent('auto/test');
  assert.equal((await request(path, { enabled: false }, 'PATCH')).status, 200);
  assert.equal((await request('/v1/chat/completions', message)).status, 503);
  assert.equal((await request(path, { enabled: true }, 'PATCH')).status, 200);
  assert.equal((await request('/v1/chat/completions', message)).data.model, 'auto/test');
  assert.equal((await request(path, undefined, 'DELETE')).status, 200);
  assert.equal((await request('/v1/chat/completions', message)).status, 404);
});

test('auto routing tries different models on one account and records failures before success', async t => {
  const { request, dispatched } = await setup(t, model => model === 'c' ? completion('third works') : Response.json({ error: { code: 'upstream_http_error' } }, { status: 503 }));
  await request('/api/gateway/auto-models', group());
  const result = await request('/v1/chat/completions', message);
  assert.equal(result.status, 200);
  assert.equal(result.data.choices[0].message.content, 'third works');
  assert.deepEqual(dispatched, ['a', 'b', 'c']);
  const record = (await request('/api/gateway/usage')).data.records[0];
  assert.equal(record.attempts, 3);
  assert.deepEqual(record.routeAttempts.map(row => row.status), ['failed', 'failed', 'success']);
  assert.equal(record.routeAttempts[0].totalTokens, null);
  assert.equal(record.routeAttempts[2].totalTokens, 15);
  assert.equal(record.upstreamModel, 'c');
  const groups = (await request('/api/gateway/auto-models')).data.groups;
  assert.ok(groups[0].targets[0].cooldownUntil > Date.now());
  assert.ok(groups[0].targets[2].lastSuccessAt);
});

test('model directories hide groups without eligible candidates while retaining their configuration', async t => {
  const poolAccounts = [
    { uid: 'ready', region: 'cn', enabled: true, status: 'ready', remaining: 100, models: [{ id: 'a' }] },
    { uid: 'empty', region: 'cn', enabled: true, status: 'no_credits', remaining: 0, models: [{ id: 'b' }] },
    { uid: 'disabled', region: 'cn', enabled: false, status: 'ready', remaining: 100, models: [{ id: 'c' }] },
  ];
  const { request } = await setup(t, () => completion('ok'), { poolAccounts });
  await request('/api/gateway/auto-models', group({ targets: [{ model: 'Klee/b', enabled: true }] }));
  const catalog = (await request('/v1/models')).data.data;
  assert.deepEqual(catalog.map(model => model.id).sort(), ['Klee/a']);
  const state = (await request('/api/gateway/auto-models')).data;
  assert.deepEqual(state.models.map(model => model.id), ['Klee/a']);
  assert.equal(state.groups.length, 1);
  assert.equal(state.groups[0].targets[0].model, 'Klee/b');
});

test('WorkBuddy channel rejection is actionable for direct requests and falls back for automatic requests', async t => {
  const rejectedModel = 'Klee/flash';
  const { request, dispatched } = await setup(t, model => model === 'flash'
    ? Response.json({ error: { code: '11128', message: 'PRIVATE-UPSTREAM-DETAIL' } }, { status: 502 })
    : completion('fallback'), {
    workbuddyAccounts: [{ uid: 'workbuddy-test', region: 'cn', enabled: true, status: 'ready', remaining: 100, models: [{ id: 'flash' }] }],
  });
  const direct = await request('/v1/chat/completions', { ...message, model: rejectedModel });
  assert.equal(direct.status, 403);
  assert.equal(direct.data.error.code, 'klee_channel_rejected');
  assert.equal(direct.data.error.retryable, false);
  assert.doesNotMatch(direct.text, /PRIVATE-UPSTREAM-DETAIL/);
  await request('/api/gateway/auto-models', group({ targets: [rejectedModel, 'Klee/a'].map(model => ({ model, enabled: true })) }));
  assert.equal((await request('/v1/chat/completions', message)).data?.choices?.[0]?.message?.content, 'fallback');
  assert.deepEqual(dispatched, ['flash', 'flash', 'a']);
  const { records } = (await request('/api/gateway/usage')).data;
  assert.equal(records[0].routeAttempts[0].errorCode, 'workbuddy_channel_rejected');
});

test('invalid HTTP 200 and malformed stream before output fall back, tool responses are valid', async t => {
  const { request, dispatched } = await setup(t, model => model === 'a' ? Response.json({ choices: [] }) : model === 'b' ? stream(event({ role: 'assistant' }) + 'data: {broken\n\n') : Response.json({ choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }));
  await request('/api/gateway/auto-models', group());
  const result = await request('/v1/chat/completions', { ...message, stream: true });
  assert.equal(result.status, 200);
  assert.ok(result.text.includes('lookup'));
  assert.ok(result.text.includes('[DONE]'));
  assert.deepEqual(dispatched, ['a', 'b', 'c']);
});

test('switching platforms before first output forwards the entire client conversation and tool context', async t => {
  const tool = { name: 'lookup', parameters: { type: 'object', properties: { query: { type: 'string' } } } };
  const input = {
    model: 'auto/test',
    stream: true,
    messages: [
      { role: 'developer', content: 'Preserve the original task constraints.' },
      { role: 'user', content: 'The original task identifier is KLEE-42.' },
      ...Array.from({ length: 34 }, (_, index) => [
        { role: 'assistant', content: `Update ${index}` },
        { role: 'user', content: `Context ${index}: ` + 'project details '.repeat(200) },
      ]).flat(),
      { role: 'assistant', content: null, tool_calls: [{ id: 'lookup-1', type: 'function', function: { name: tool.name, arguments: '{"query":"KLEE-42"}' } }] },
      { role: 'tool', tool_call_id: 'lookup-1', content: 'The lookup result is ready.' },
      { role: 'user', content: 'Continue from the lookup result.' },
    ],
    tools: [{ type: 'function', function: tool }],
    tool_choice: 'auto',
  };
  const forwarded = [];
  const { request } = await setup(t, (model, init) => {
    forwarded.push(JSON.parse(init.body).request);
    return model === 'flash'
      ? stream(event({ role: 'assistant' }) + 'data: [DONE]\n\n')
      : stream(event({ content: 'Continuing KLEE-42' }) + 'data: [DONE]\n\n');
  }, {
    workbuddyAccounts: [{ uid: 'workbuddy-test', region: 'cn', enabled: true, status: 'ready', remaining: 100, models: [{ id: 'flash' }] }],
  });
  const targets = ['Klee/flash', 'Klee/a'].map(model => ({ model, enabled: true }));
  assert.equal((await request('/api/gateway/auto-models', group({ targets }))).status, 201);
  const result = await request('/v1/chat/completions', input);
  assert.equal(result.status, 200);
  assert.match(result.text, /Continuing KLEE-42/);
  assert.match(result.text, /\[DONE\]/);
  assert.deepEqual(forwarded, [{ ...input, model: 'flash' }, { ...input, model: 'a' }]);
});

test('empty message objects and role-only finished streams cannot stop automatic fallback', async t => {
  const { request, dispatched } = await setup(t, model => model === 'a'
    ? Response.json({ choices: [{ message: {} }], usage: { total_tokens: 7 } })
    : model === 'b' ? stream(event({ role: 'assistant' }) + 'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { total_tokens: 3 } }) + '\n\ndata: [DONE]\n\n')
      : completion('usable'));
  await request('/api/gateway/auto-models', group());
  const result = await request('/v1/chat/completions', { ...message, stream: true });
  assert.equal(result.status, 200);
  assert.ok(result.text.includes('usable'));
  assert.deepEqual(dispatched, ['a', 'b', 'c']);
  const attempts = (await request('/api/gateway/usage')).data.records[0].routeAttempts;
  assert.equal(attempts[0].totalTokens, 7);
  assert.equal(attempts[1].totalTokens, 3);
});

test('stream interruption after content never starts another model', async t => {
  const { request, dispatched } = await setup(t, () => stream(event({ role: 'assistant' }) + event({ content: 'partial' })));
  await request('/api/gateway/auto-models', group());
  const result = await request('/v1/chat/completions', { ...message, stream: true });
  assert.ok(result.text.includes('partial'));
  assert.ok(result.text.includes('upstream_stream_error'));
  assert.deepEqual(dispatched, ['a']);
  assert.equal((await request('/api/gateway/usage')).data.records[0].status, 'failed');
});

test('per-attempt timeout falls back when enabled and does not retry when disabled', async t => {
  const { request, dispatched } = await setup(t, model => model === 'a' ? new Promise(() => {}) : completion('fallback'));
  const settings = group({ attemptTimeoutMs: 1000, totalTimeoutMs: 5000, cooldownMs: 1000 });
  await request('/api/gateway/auto-models', settings);
  assert.equal((await request('/v1/chat/completions', message)).status, 200);
  assert.deepEqual(dispatched, ['a', 'b']);
  await request('/api/gateway/auto-models/auto%2Ftest', { retryOnTimeout: false }, 'PATCH');
  // Changing retry settings does not wait through an existing cooldown.
  await new Promise(resolve=>setTimeout(resolve,1050));
  await request('/api/gateway/auto-models/auto%2Ftest', { targets: [{ model: 'Klee/a', enabled: true }] }, 'PATCH');
  const before = dispatched.length;
  const response = await request('/v1/chat/completions', message);
  assert.equal(response.status, 504);
  assert.equal(dispatched.length, before + 1);
});

test('bad request is not retried and exhausted groups report bounded attempts without secrets', async t => {
  let bad = true;
  const { request, dispatched } = await setup(t, () => Response.json({ error: { message: 'SECRET-UPSTREAM', code: 'request_error' } }, { status: bad ? 400 : 503 }));
  await request('/api/gateway/auto-models', group({ maxAttempts: 2 }));
  assert.equal((await request('/v1/chat/completions', message)).status, 400);
  assert.deepEqual(dispatched, ['a']);
  bad = false;
  const result = await request('/v1/chat/completions', message);
  assert.equal(result.status, 503);
  assert.equal(result.data.error.code, 'auto_models_exhausted');
  assert.equal(result.data.error.attempts, undefined);
  assert.equal((await request('/api/gateway/usage')).data.records[0].routeAttempts.length, 2);
  assert.ok(!result.text.includes('SECRET-UPSTREAM'));
});

test('full accounts reject immediately without dispatching', async t => {
  const base = await mkdtemp(join(tmpdir(), 'klee-auto-busy-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  await writeFile(join(base, 'klee-config.json'), JSON.stringify({ chatConcurrency: 3 }));
  const poolAccounts = [{ uid: 'busy-account', region: 'cn', enabled: true, status: 'ready', remaining: 100, inFlight: 3, models: ['a', 'b', 'c'].map(id => ({ id })) }];
  const { request, dispatched } = await setup(t, () => new Promise(() => {}), { base, requestTimeoutMs: 100, poolAccounts });
  await request('/api/gateway/auto-models', group());
  assert.equal((await request('/v1/chat/completions', message)).status, 429);
  assert.deepEqual(dispatched, []);
  assert.equal((await request('/api/gateway/usage')).data.records[0].errorCode, 'account_busy');
  assert.equal((await request('/api/gateway/usage')).data.records[0].routeAttempts.length, 0);
});

test('exhausting all candidates keeps the full path in management logs even below the attempt cap', async t => {
  const { request, dispatched } = await setup(t, () => Response.json({ error: {} }, { status: 503 }));
  await request('/api/gateway/auto-models', group());
  const result = await request('/v1/chat/completions', message);
  assert.equal(result.data.error.code, 'auto_models_exhausted');
  assert.deepEqual(dispatched, ['a', 'b', 'c']);
  assert.equal(result.data.error.attempts, undefined);
  assert.equal((await request('/api/gateway/usage')).data.records[0].routeAttempts.length, 3);
});

test('editing a group changes new requests without changing an in-flight configuration', async t => {
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const { request, dispatched } = await setup(t, async model => {
    if (model === 'a') { entered(); await held; return Response.json({ error: {} }, { status: 503 }); }
    return completion(model);
  });
  await request('/api/gateway/auto-models', group());
  const pending = request('/v1/chat/completions', message);
  await started;
  await request('/api/gateway/auto-models/auto%2Ftest', { targets: [{ model: 'Klee/c', enabled: true }] }, 'PATCH');
  release();
  assert.equal((await pending).data.choices[0].message.content, 'b');
  assert.equal((await request('/v1/chat/completions', message)).data.choices[0].message.content, 'c');
  assert.deepEqual(dispatched, ['a', 'b', 'c']);
});

test('concurrent automatic requests can share one account', async t => {
  let active = 0, maximum = 0;
  const { request } = await setup(t, async () => {
    maximum = Math.max(maximum, ++active);
    await new Promise(resolve => setTimeout(resolve, 15));
    active--;
    return completion('parallel');
  });
  await request('/api/gateway/auto-models', group());
  const responses = await Promise.all([request('/v1/chat/completions', message), request('/v1/chat/completions', message)]);
  assert.ok(responses.every(response => response.status === 200));
  assert.equal(maximum, 2);
});

test('client disconnect aborts the active attempt without dispatching fallback', async t => {
  let entered, cancelled;
  const started = new Promise(resolve => { entered = resolve; });
  const aborted = new Promise(resolve => { cancelled = resolve; });
  const { service, request, dispatched } = await setup(t, (_, init) => {
    init.signal.addEventListener('abort', cancelled, { once: true });
    entered();
    return new Promise(() => {});
  });
  await request('/api/gateway/auto-models', group());
  const req = httpRequest({ host: '127.0.0.1', port: service.server.address().port, path: '/v1/chat/completions', method: 'POST', headers: { Host: '127.0.0.1:18887', Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' } });
  req.on('error', () => {});
  req.end(JSON.stringify(message));
  await started;
  req.destroy();
  await aborted;
  assert.deepEqual(dispatched, ['a']);
  const records = (await request('/api/gateway/usage')).data.records;
  assert.equal(records[0].status, 'canceled');
});

for (const [kind, first] of [['content', { content: 'first-part' }], ['reasoning', { reasoning_content: 'thinking' }], ['tools', { tool_calls: [{ index: 0, id: 'call-1', function: { name: 'lookup', arguments: '{}' } }] }]]) test(`a working ${kind} stream can finish after its first-output timeout without switching models`, async t => {
  const { request, dispatched } = await setup(t, () => {
    let timer;
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(event(first)));
        timer = setTimeout(() => { controller.enqueue(new TextEncoder().encode(event({ content: 'last-part' }) + 'data: [DONE]\n\n')); controller.close(); }, 1250);
      },
      cancel() { clearTimeout(timer); },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  await request('/api/gateway/auto-models', group({ attemptTimeoutMs: 1000, totalTimeoutMs: 1100 }));
  const result = await request('/v1/chat/completions', { ...message, stream: true });
  assert.ok(result.text.includes('last-part'), 'An active stream must outlive both routing timers');
  assert.ok(result.text.includes('[DONE]'));
  assert.ok(!result.text.includes('"error"'));
  assert.deepEqual(dispatched, ['a']);
  assert.equal((await request('/api/gateway/usage')).data.records[0].status, 'success');
});

test('rotation visits the next model before exhausting other accounts of the first model', async t => {
  const poolAccounts = ['one', 'two'].map(uid => ({ uid, region: 'cn', enabled: true, status: 'ready', remaining: 100, models: ['a', 'b', 'c'].map(id => ({ id })) }));
  const { request, dispatched } = await setup(t, model => model === 'c' ? completion('third model works') : Response.json({ error: {} }, { status: 503 }), { poolAccounts });
  await request('/api/gateway/auto-models', group({ maxAttempts: 3 }));
  const result = await request('/v1/chat/completions', message);
  assert.equal(result.status, 200);
  assert.deepEqual(dispatched, ['a', 'b', 'c']);
});

test('remaining request time is shared across models so two silent models cannot starve the third', async t => {
  const { request, dispatched } = await setup(t, model => model === 'c' ? completion('last candidate works') : new Promise(() => {}));
  await request('/api/gateway/auto-models', group({ attemptTimeoutMs: 1000, totalTimeoutMs: 1800 }));
  const result = await request('/v1/chat/completions', { ...message, stream: true });
  assert.equal(result.status, 200);
  assert.ok(result.text.includes('last candidate works'));
  assert.deepEqual(dispatched, ['a', 'b', 'c']);
  const attempts = (await request('/api/gateway/usage')).data.records[0].routeAttempts;
  assert.deepEqual(attempts.map(row => row.errorCode), ['auto_attempt_timeout', 'auto_attempt_timeout', null]);
});

test('HTTP headers and role-only frames do not prevent timeout rotation to another model', async t => {
  const { request, dispatched } = await setup(t, model => model === 'a' ? new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(event({ role: 'assistant' }))); },
  }), { headers: { 'Content-Type': 'text/event-stream' } }) : completion('real output'));
  await request('/api/gateway/auto-models', group({ attemptTimeoutMs: 1000, totalTimeoutMs: 5000 }));
  const result = await request('/v1/chat/completions', { ...message, stream: true });
  assert.ok(result.text.includes('real output'));
  assert.ok(result.text.includes('[DONE]'));
  assert.deepEqual(dispatched, ['a', 'b']);
  const attempts = (await request('/api/gateway/usage')).data.records[0].routeAttempts;
  assert.equal(attempts[0].errorCode, 'auto_attempt_timeout');
  assert.equal(attempts[0].firstOutputMs, undefined);
  assert.equal(typeof attempts[1].firstOutputMs, 'number');
});

test('Qoder 10605 switches platforms and cools the regional model across accounts for 30 seconds', async t => {
  const base = await mkdtemp(join(tmpdir(), 'klee-qoder-capacity-'));
  let now = Date.now(), qoderCalls = 0, limited = true;
  t.mock.method(Date, 'now', () => now);
  const platformService = await createService({ platform: 'qoder', base, callback: false, protectKey: false, adapter: {
    normalize: data => data,
    models: async () => [{ id: 'dfmodel' }],
    quota: async () => ({ remaining: 100 }),
    streamFormat: 'openai',
    async chat(_, body, { signal }) {
      qoderCalls++;
      if (!limited) return completion('Qoder recovered');
      const resource = { code: '10605', message: JSON.stringify({ subCode: 'RESOURCE_LIMIT', retryAfterSeconds: 30 }) };
      const payload = { statusCodeValue: 403, body: JSON.stringify({ code: '403', message: JSON.stringify(resource) }) };
      return openaiResponse(stream('data: ' + JSON.stringify(payload) + '\n\n'), body.model, signal);
    },
  } });
  t.after(async () => { await platformService.close(); await rm(base, { recursive: true, force: true }); });
  await platformService.store.save({ uid: 'qoder-1', accessToken: 'test', region: 'cn' }, true);
  await platformService.store.save({ uid: 'qoder-2', accessToken: 'test', region: 'cn' }, false);
  await new Promise(resolve => platformService.server.listen(0, '127.0.0.1', resolve));
  const { request } = await setup(t, null, { bridge: (platform, path, options) => {
    if (platform === 'qoder') return new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: platformService.server.address().port, path, method: options.method, signal: options.signal, headers: {
        Host: '127.0.0.1:' + platformService.config.ports.qoder, Authorization: 'Bearer ' + platformService.store.apiKey,
      } }, res => resolve(new Response(Readable.toWeb(res), { status: res.statusCode, headers: res.headers })));
      req.on('error', reject);
      req.end(options.body);
    });
    if (path.startsWith('/api/pool?')) return Response.json({ accounts: platform === 'trae'
      ? [{ uid: 'backup', region: 'cn', enabled: true, status: 'ready', remaining: 100, models: [{ id: 'a' }] }]
      : [] });
    return completion('Trae fallback');
  } });
  const targets = ['Klee/dfmodel', 'Klee/a'].map(model => ({ model, enabled: true }));
  assert.equal((await request('/api/gateway/auto-models', group({ targets, cooldownMs: 90000 }))).status, 201);
  const first = await request('/v1/chat/completions', { ...message, stream: true });
  assert.match(first.text, /Trae fallback/);
  assert.match(first.text, /\[DONE\]/);
  const [record] = (await request('/api/gateway/usage')).data.records;
  assert.equal(record.routeAttempts[0].errorCode, 'qoder_resource_limit');
  assert.equal(record.routeAttempts[0].httpStatus, 429);
  const [snapshot] = (await request('/api/gateway/auto-models')).data.groups;
  assert.equal(snapshot.targets[0].availableAccounts, 0);
  assert.equal(snapshot.targets[0].cooldownUntil, now + 30000);
  const coolingCatalog = (await request('/v1/models')).data.data;
  assert.ok(!coolingCatalog.some(model => ['Klee/dfmodel', 'dfmodel'].includes(model.id)));
  assert.ok(!(await request('/api/gateway/auto-models')).data.models.some(model => model.id === 'Klee/dfmodel'));
  const direct = await request('/v1/chat/completions', { ...message, model: targets[0].model });
  assert.equal(direct.status, 429);
  assert.equal(direct.headers['retry-after'], '30');
  assert.equal(direct.data.error.code, 'klee_rate_limited');
  limited = false;
  now += 29999;
  assert.equal((await request('/v1/chat/completions', message)).data.choices[0].message.content, 'Trae fallback');
  assert.equal(qoderCalls, 1);
  now += 1;
  assert.ok((await request('/v1/models')).data.data.some(model => model.id === 'Klee/dfmodel'));
  assert.equal((await request('/v1/chat/completions', message)).data.choices[0].message.content, 'Qoder recovered');
  assert.equal(qoderCalls, 2);
});

test('Solo progress keeps both timers alive for automatic SSE and ordinary JSON replies', async t => {
  const base = await mkdtemp(join(tmpdir(), 'klee-stream-'));
  const modelCalls = [];
  const platformService = await createService({ platform: 'trae', base, callback: false, protectKey: false, poolTimeoutMs: 500, adapter: {
    normalize: data => data,
    models: async () => [{ id: 'a' }],
    quota: async () => ({ remaining: 100 }),
    streamFormat: 'solo',
    async chat(_, body) {
      modelCalls.push(body.model);
      let timer;
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: output\ndata: {"reasoning_content":"started"}\n\n'));
          timer = setTimeout(() => {
            controller.enqueue(encoder.encode('event: output\ndata: {"response":"complete answer"}\n\nevent: done\ndata: {}\n\n'));
            controller.close();
          }, 1000);
        },
        cancel() { clearTimeout(timer); },
      }), { headers: { 'Content-Type': 'text/event-stream' } });
    },
  } });
  t.after(async () => { await platformService.close(); await rm(base, { recursive: true, force: true }); });
  await platformService.store.save({ uid: 'test', accessToken: 'test', region: 'cn' }, true);
  await new Promise(resolve => platformService.server.listen(0, '127.0.0.1', resolve));
  const { request } = await setup(t, null, { requestTimeoutMs: 750, bridge: (platform, path, options) => {
    if (platform !== 'trae') return Response.json({ accounts: [] });
    return new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: platformService.server.address().port, path, method: options.method, signal: options.signal, headers: {
        Host: '127.0.0.1:' + platformService.config.ports.trae, Authorization: 'Bearer ' + platformService.store.apiKey,
      } }, res => resolve(new Response(Readable.toWeb(res), { status: res.statusCode, headers: res.headers })));
      req.on('error', reject);
      req.end(options.body);
    });
  } });
  await request('/api/gateway/auto-models', group());
  const result = await request('/v1/chat/completions', { ...message, stream: true });
  assert.ok(result.text.includes('started'), result.text);
  assert.ok(result.text.includes('complete answer'), result.text);
  assert.ok(result.text.includes('[DONE]'));
  assert.ok(!result.text.includes('"error"'));
  for(const responses of [false,true]){
    const json = responses
      ? await request('/v1/responses',{model:'Klee/a',input:'Hi'})
      : await request('/v1/chat/completions',{...message,model:'Klee/a'});
    assert.equal(json.status,200,json.text);
    assert.equal(json.data.model,'Klee/a');
    assert.match(json.text,/complete answer/);
    assert.match(json.text,/started/);
  }
  assert.deepEqual(modelCalls, ['a','a','a']);
});

test('disconnect after first output still cancels the active model', async t => {
  let resolveCanceled;
  const canceled = new Promise(resolve => { resolveCanceled = resolve; });
  const { service, request, dispatched } = await setup(t, () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(event({ reasoning_content: 'started' }))); },
    cancel() { resolveCanceled(); },
  }), { headers: { 'Content-Type': 'text/event-stream' } }));
  await request('/api/gateway/auto-models', group());
  await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: service.server.address().port, path: '/v1/chat/completions', method: 'POST', headers: { Host: '127.0.0.1:18887', Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' } }, res => {
      let text = '';
      res.on('data', chunk => {
        text += chunk;
        if (!text.includes('started')) return;
        resolve();
        req.destroy();
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify({ ...message, stream: true }));
  });
  await canceled;
  assert.deepEqual(dispatched, ['a']);
  const [record]=(await request('/api/gateway/usage')).data.records;
  assert.equal(record.status, 'canceled');
  assert.equal(record.httpStatus,499);
  assert.equal(record.disconnectSource,'response_closed');
  assert.equal(record.outputStarted,true);
  assert.ok(record.lastOutputAgoMs>=0);
});

const source = (region, uid = region) => ({ uid, region, enabled: true, status: 'ready', remaining: 100, models: [{ id: 'shared' }] });
const sharedRequest = { ...message, model: 'Klee/shared' };

test('Trae cooldown only blocks models using the affected protocol',async t=>{
  const account={...source('cn','one'),models:['a','b','minimax-m4','deepseek-v4.1-flash-1214'].map(id=>({id}))};
  const {request}=await setup(t,(_,init)=>{
    const {model}=JSON.parse(init.body).request;
    if(model==='a')return Response.json({error:{code:'trae_rate_limited'}},{status:429});
    return completion('ok');
  },{poolAccounts:[account],workbuddyAccounts:[]});
  const send=id=>request('/v1/chat/completions',{...message,model:'Klee/'+id});
  assert.equal((await send('a')).status,429);
  assert.equal((await send('b')).status,429);
  for(const id of ['minimax-m4','deepseek-v4.1-flash-1214'])assert.equal((await send(id)).status,200);
});

test('Trae 4011 switches platforms and cools only the matching account across models',async t=>{
  const calls=[];
  const a={...source('cn','same'),models:[{id:'shared'},{id:'second'}]};
  const {request}=await setup(t,(_,init)=>{
    calls.push(JSON.parse(init.body).uid);
    return calls.length===1?Response.json({error:{code:'trae_rate_limited'}},{status:429,headers:{'Retry-After':'7200'}}):completion('ok');
  },{poolAccounts:[a],workbuddyAccounts:[source('cn','same')]});
  await request('/api/gateway/model-health',{defaultPlatform:'trae'},'PATCH');
  const reply=await request('/v1/chat/completions',sharedRequest);
  assert.equal(reply.status,200,reply.text);
  assert.equal(calls.length,2);
  const status=(await request('/api/gateway/status')).data;
  assert.ok(status.accounts.find(a=>a.platform==='trae').cooldownUntil>Date.now());
  assert.equal(status.accounts.find(a=>a.platform==='workbuddy').cooldownUntil,undefined);
  const limited=await request('/v1/responses',{model:'Klee/second',input:'hello',stream:true});
  assert.equal(limited.status,429,limited.text);
  assert.equal(limited.data.error.code,'klee_rate_limited');
  assert.ok(+limited.headers['retry-after']>7100 && +limited.headers['retry-after']<=7200);
  assert.equal(calls.length,2);
});

test('Trae 4011 after visible output never replays and the next request uses another account',async t=>{
  const seen=[];
  const {request}=await setup(t,(_,init)=>{
    seen.push(JSON.parse(init.body).uid);
    return seen.length===1?stream(event({content:'visible'})+'event: error\ndata: {"code":4011}\n\n'):completion('ok');
  },{poolAccounts:[source('cn','one'),source('cn','two')]});
  const first=await request('/v1/chat/completions',{...sharedRequest,stream:true});
  assert.match(first.text,/visible/);
  assert.match(first.text,/klee_rate_limited/);
  assert.equal(seen.length,1);
  assert.equal((await request('/v1/chat/completions',sharedRequest)).status,200);
  assert.deepEqual(seen,['one','two']);
});

test('automatic groups skip other models on the same limited Trae account and preserve 429',async t=>{
  const {request,dispatched}=await setup(t,()=>Response.json({error:{code:'trae_rate_limited'}},{status:429}));
  await request('/api/gateway/auto-models',group());
  for(const stream of [false,true]){
    const reply=await request('/v1/chat/completions',{...message,stream});
    assert.equal(reply.status,429,reply.text);
    assert.equal(reply.data.error.code,'klee_rate_limited');
    assert.ok(+reply.headers['retry-after']>0);
  }
  assert.deepEqual(dispatched,['a']);
});

test('Trae tool progress before a 4011 allows failover without publishing partial calls',async t=>{
  const {request,dispatched}=await setup(t,(_,init,calls)=>calls.length===1
    ?stream('event: klee.tool_progress\ndata: {}\n\ndata: {"error":{"code":"trae_rate_limited"}}\n\n')
    :completion('recovered'),{poolAccounts:[source('cn','one'),source('cn','two')]});
  const reply=await request('/v1/chat/completions',{...sharedRequest,stream:true});
  assert.equal(reply.status,200,reply.text);
  assert.match(reply.text,/recovered/);
  assert.equal(dispatched.length,2);
});

for (const [transport,limited] of [
  ['SSE',()=>stream('event: error\ndata: {"code":4011,"message":"private"}\n\n')],
  ['HTTP 403 JSON',()=>Response.json({code:4011,message:'private'},{status:403})],
  ['HTTP 429 nested JSON',()=>Response.json({error:{code:'4011',message:'private'}},{status:429})],
]) test('Trae '+transport+' 4011 is shared between direct chat and the account pool and expires',async t=>{
  const base=await mkdtemp(join(tmpdir(),'klee-4011-'));
  let now=Date.parse('2026-12-23T17:45:00+08:00');
  t.mock.method(Date,'now',()=>now);
  let calls=0;
  const service=await createService({platform:'trae',base,callback:false,protectKey:false,adapter:{
    normalize:data=>data,models:async()=>[{id:'a'}],quota:async()=>({remaining:100}),streamFormat:'solo',
    chat:async()=>++calls===1?limited():completion('ok'),
  }});
  t.after(async()=>{await service.close();await rm(base,{recursive:true,force:true});});
  await service.store.save({uid:'fixture',accessToken:'fixture',region:'cn'},true);
  await new Promise(resolve=>service.server.listen(0,'127.0.0.1',resolve));
  const send=(path,body)=>new Promise((resolve,reject)=>{
    const req=httpRequest({host:'127.0.0.1',port:service.server.address().port,path,method:body?'POST':'GET',
      headers:{Host:'127.0.0.1:'+service.config.ports.trae,Authorization:'Bearer '+service.store.apiKey}},res=>{
      let text='';res.on('data',c=>text+=c);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text}));
    });
    req.on('error',reject);req.end(JSON.stringify(body));
  });
  const body={model:'a',messages:message.messages,stream:true};
  const catalog=await send('/v1/models');
  assert.equal(catalog.status,200);
  assert.equal(JSON.parse(catalog.text).data[0].owned_by,'klee');
  assert.doesNotMatch(catalog.text,/platform|trae|fixture|uid|region/i);
  assert.equal(JSON.parse((await send('/api/models')).text).platform,'trae');
  const first=await send('/api/pool/chat/completions',{uid:'fixture',request:body});
  assert.equal(first.status,429,first.text);
  assert.equal(JSON.parse(first.text).error.code,'trae_rate_limited');
  assert.equal(first.headers['retry-after'],'22500');
  now+=61000;
  assert.doesNotMatch(first.text,/private/);
  const direct = await send('/v1/chat/completions',body);
  assert.equal(direct.status,429);
  assert.equal(JSON.parse(direct.text).error.code,'klee_rate_limited');
  assert.doesNotMatch(direct.text,/trae|4011/i);
  assert.equal(calls,1);
  const until=JSON.parse((await send('/api/pool')).text).accounts[0].cooldownUntil;
  assert.equal(until,Date.parse('2026-12-24T00:00:00+08:00'));
  now=until+1;
  assert.equal((await send('/v1/chat/completions',body)).status,200);
  assert.equal(calls,2);
});

test('empty retries recover on a single account and stop after three retries', async t => {
  let empty = true;
  const {request,dispatched}=await setup(t,(_,__,calls)=>empty || calls.length===5
    ? stream(event({role:'assistant'})+'data: [DONE]\n\n') : completion('recovered'));
  const input={...message,model:'Klee/a',stream:true};
  assert.equal((await request('/v1/chat/completions',input)).data.error.code,'empty_model_answer');
  assert.equal(dispatched.length,4);
  empty=false;
  const result=await request('/v1/chat/completions',input);
  assert.match(result.text,/recovered/);
  assert.equal(dispatched.length,6);
  const [record]=(await request('/api/gateway/usage')).data.records;
  assert.equal(record.emptyRetries,1);
  assert.equal(record.stages[0].errorCode,'empty_model_answer');
  assert.ok(record.stages[1].firstOutputMs>=0);
});

test('session affinity follows a successful account and a heartbeat does not prevent silent account fallback', async t=>{
  const accounts=[source('cn','one'),source('cn','two')];
  const chosen=[];
  const {request}=await setup(t,(_,init)=>{
    chosen.push(JSON.parse(init.body).uid);
    if(chosen.length===3)return new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true}));
    return completion('answer');
  },{poolAccounts:accounts,requestTimeoutMs:550,heartbeatIntervalMs:20});
  const send=()=>request('/v1/chat/completions',{...sharedRequest,stream:true,session_id:'session-private'});
  await send();
  await send();
  const reply=await send();
  assert.match(reply.text,/^: keep-alive/);
  assert.match(reply.text,/answer/);
  await send();
  assert.deepEqual(chosen,['one','one','one','two','two']);
  const records=(await request('/api/gateway/usage')).data.records;
  const stages=records.find(r=>r.attempts===2).stages;
  assert.equal(stages[0].errorCode,'upstream_timeout');
  assert.ok(stages[1].headersMs>=0);
  assert.doesNotMatch(JSON.stringify(records),/session-private/);
});

test('partial tool arguments stay private during bounded retries and never produce a success marker',async t=>{
  const tool={index:0,id:'call1',function:{name:'shell',arguments:'{"cmd":"private-argument"'}};
  const {request,dispatched}=await setup(t,()=>stream(event({tool_calls:[tool]})+'data: [DONE]\n\n'),
    {poolAccounts:[source('cn','one'),source('cn','two')]});
  const result=await request('/v1/chat/completions',{...sharedRequest,stream:true,messages:[{role:'user',content:'private-prompt'}]});
  assert.doesNotMatch(result.text,/private-argument|shell|call1/);
  assert.match(result.text,/incomplete_tool_call/);
  assert.doesNotMatch(result.text,/\[DONE\]/);
  assert.equal(dispatched.length,4);
  const [row]=(await request('/api/gateway/usage')).data.records;
  assert.equal(row.toolRetries,3);
  assert.equal(row.requestId,result.headers['x-request-id']);
  assert.equal(row.stages[0].toolIssue,'invalid_arguments');
  assert.equal(row.stages[0].toolStarted,true);
  assert.equal(row.httpStatus,502);
  assert.doesNotMatch(JSON.stringify(row),/private-|shell|call1|klee-auto-test/);
});

test('reasoning-only recovery keeps the same account and one Responses lifecycle', async t=>{
  const accounts=[];
  const {request}=await setup(t,(_,init)=>{
    accounts.push(JSON.parse(init.body).uid);
    return stream(event(accounts.length===1?{reasoning_content:'thinking'}:{content:'recovered'})
      +'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  },{poolAccounts:[source('cn','one'),source('cn','two')]});
  const reply=await request('/v1/responses',{model:'Klee/shared',input:'test',stream:true});
  assert.deepEqual(accounts,['one','one']);
  assert.equal(reply.text.match(/event: response.created/g)?.length,1);
  assert.equal(reply.text.match(/event: response.completed/g)?.length,1);
  assert.match(reply.text,/recovered/);
  assert.doesNotMatch(reply.text,/response.failed/);
});

test('EOF before completion discards the buffered tool and fails over with a stable request ID',async t=>{
  const ids=[],accounts=[];
  const {request}=await setup(t,(_,init)=>{
    ids.push(init.headers['X-Request-ID']);
    accounts.push(JSON.parse(init.body).uid);
    return ids.length===1 ? stream(event({tool_calls:[
      {index:0,id:'cmd',type:'function',function:{name:'run',arguments:'{}'}},
    ]})) : completion('recovered');
  },{poolAccounts:[source('cn','one'),source('cn','two')]});
  const result=await request('/v1/chat/completions',{...sharedRequest,stream:true});
  assert.doesNotMatch(result.text,/tool_calls|cmd/);
  assert.match(result.text,/recovered/);
  assert.notEqual(accounts[0],accounts[1]);
  assert.match(result.headers['x-request-id'],/^[a-f0-9-]{36}$/);
  assert.deepEqual(ids,[result.headers['x-request-id'],result.headers['x-request-id']]);
  const [row]=(await request('/api/gateway/usage')).data.records;
  assert.equal(row.requestId,ids[0]);
  assert.equal(row.stages[0].toolIssue,'stream_interrupted');
});

const toolFrame=(id,args,index)=>event({tool_calls:[{id,index,type:'function',function:{name:'lookup',arguments:args}}]});
const finishTools=reason=>'data: '+JSON.stringify({choices:[{index:0,delta:{},finish_reason:reason}]})+'\n\ndata: [DONE]\n\n';

for (const path of ['/v1/chat/completions','/v1/responses']) {
  test(path+' keeps a long tool stream private until validation and emits one complete call',async t=>{
    const args=JSON.stringify({command:'echo '+ '验证'.repeat(900)});
    const fragments=Array.from(args,(part,i)=>event({
      role:'assistant',content:null,reasoning_content:'',
      tool_calls:[{index:0,...(i===0?{id:'cmd',type:'function'}:{}),function:{...(i===0?{name:'run'}:{}),arguments:part}}],
    })).join('');
    const usage='data: {"choices":[],"usage":{"total_tokens":27}}\n\n';
    const {request,dispatched}=await setup(t,()=>stream(fragments+usage+finishTools('tool_calls')));
    const reply=await request(path,{model:'Klee/a',stream:true,...(path.endsWith('responses')?{input:'ok'}:{messages:message.messages})});
    assert.equal(reply.status,200,reply.text.slice(0,200));
    assert.equal(dispatched.length,1);
    const frames=reply.text.split('\n').filter(l=>l.startsWith('data: {')).map(l=>JSON.parse(l.slice(6)));
    assert.ok(frames.length<12);
    if(path.endsWith('responses')){
      assert.equal(frames.at(-1).type,'response.completed');
      assert.deepEqual(frames.at(-1).response.output.map(i=>[i.call_id,i.name,i.arguments]),[['cmd','run',args]]);
      assert.equal(frames.at(-1).response.usage.total_tokens,27);
    }else{
      assert.equal(frames[0].choices[0].delta.role,'assistant');
      assert.deepEqual(frames.flatMap(f=>f.choices[0]?.delta.tool_calls??[]).map(c=>[c.id,c.function.name,c.function.arguments]),[['cmd','run',args]]);
      assert.equal(frames.at(-2).choices[0].finish_reason,'tool_calls');
      assert.equal(frames.at(-1).usage.total_tokens,27);
      assert.equal(reply.text.match(/\[DONE\]/g).length,1);
    }
  });
}

test('large first output bypasses the prelude and preserves whitespace, role and usage',async t=>{
  const value='文'.repeat(70000);
  const prefix=event({role:'assistant',content:''}).repeat(1200)+event({content:'  '})+
    'data: {"choices":[],"usage":{"prompt_tokens":9}}\n\n';
  const {request,dispatched}=await setup(t,()=>stream(prefix+event({content:value})+finishTools('stop')));
  const reply=await request('/v1/chat/completions',{model:'Klee/a',messages:message.messages,stream:true});
  assert.equal(reply.status,200,reply.text.slice(0,200));
  assert.equal(dispatched.length,1);
  const frames=reply.text.split('\n').filter(l=>l.startsWith('data: {')).map(l=>JSON.parse(l.slice(6)));
  assert.equal(frames.filter(f=>f.choices[0]?.delta.role==='assistant').length,1);
  assert.equal(frames.map(f=>f.choices[0]?.delta.content).join(''),'  '+value);
  assert.ok(frames.some(f=>f.usage?.prompt_tokens===9));
});

test('a long interrupted tool prelude never publishes a partial command before failover',async t=>{
  const prefix=event({role:'assistant',content:null}).repeat(1500);
  const {request,dispatched}=await setup(t,(_,init,calls)=>calls.length===1
    ? stream(toolFrame('private-call','{"command":"partial')+prefix)
    : stream(event({content:'recovered'})+finishTools('stop')),
  {poolAccounts:[source('cn','one'),source('cn','two')]});
  const reply=await request('/v1/chat/completions',{...sharedRequest,stream:true});
  assert.equal(dispatched.length,2);
  assert.doesNotMatch(reply.text,/private-call|partial|tool_calls|invalid_platform_response/);
  assert.match(reply.text,/recovered/);
  const [row]=(await request('/api/gateway/usage')).data.records;
  assert.equal(row.stages[0].toolIssue,'stream_interrupted');
});

for(const responses of [true,false])for(const streaming of [true,false]){
  test('two interleaved IDs, deltas and snapshots produce one validated batch '+responses+' '+streaming,async t=>{
    const {request,dispatched}=await setup(t,()=>stream(toolFrame('a','{"x":')+toolFrame('b','{"v":')+
      toolFrame('a','{"x":1}')+toolFrame('b','2}')+finishTools('tool_calls')));
    const reply=await request(responses?'/v1/responses':'/v1/chat/completions',
      {model:'Klee/a',stream:streaming,...(responses?{input:'ok'}:{messages:message.messages})});
    assert.equal(reply.status,200,reply.text);
    assert.equal(dispatched.length,1);
    const frames=streaming?reply.text.split('\n').filter(line=>line.startsWith('data: {')).map(line=>JSON.parse(line.slice(6))):[];
    const calls=responses?(streaming?frames.at(-1).response:reply.data).output.filter(i=>i.type==='function_call'):
      (streaming?frames.flatMap(frame=>frame.choices[0]?.delta.tool_calls??[]):reply.data.choices[0].message.tool_calls);
    assert.deepEqual(calls.map(c=>[c.call_id??c.id,(c.function??c).name,(c.function??c).arguments]),
      [['a','lookup','{"x":1}'],['b','lookup','{"v":2}']]);
  });
}

test('live text prevents replay even if a later tool is truncated',async t=>{
  const {request,dispatched}=await setup(t,()=>stream(event({content:'visible'})+toolFrame('private','{}')+finishTools('length')));
  const result=await request('/v1/chat/completions',{...message,model:'Klee/a',stream:true});
  assert.match(result.text,/visible/);
  assert.doesNotMatch(result.text,/private|lookup|\[DONE\]/);
  assert.equal(dispatched.length,1);
  const [row]=(await request('/api/gateway/usage')).data.records;
  assert.equal(row.stages[0].toolIssue,'upstream_truncated');
});

test('ordinary chat refreshes idle timeout for thinking, tool arguments and text, even past the original request budget', async t=>{
  const deltas=[{reasoning_content:'think'},{reasoning_content:'more'},
    {tool_calls:[{index:0,id:'c',function:{name:'lookup',arguments:'{'}}]},
    {tool_calls:[{index:0,function:{arguments:'}'}}]},
    {content:'answer'},{content:' finished'}];
  const {request,dispatched}=await setup(t,()=>new Response(new ReadableStream({
    start(controller){
      const send=delta=>controller.enqueue(new TextEncoder().encode(event(delta)));
      send(deltas[0]);
      let i=1;
      this.tick=setInterval(()=>{
        if(i<deltas.length)return send(deltas[i++]);
        clearInterval(this.tick);
        controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
        controller.close();
      },90);
    },
    cancel(){clearInterval(this.tick);},
  }),{headers:{'Content-Type':'text/event-stream'}}),
  {requestTimeoutMs:320,idleTimeoutMs:210,heartbeatIntervalMs:35});
  const result=await request('/v1/chat/completions',{...message,model:'Klee/a',stream:true});
  assert.match(result.text,/: keep-alive/);
  assert.match(result.text,/finished/);
  assert.match(result.text,/\[DONE\]/);
  assert.doesNotMatch(result.text,/"error"/);
  assert.deepEqual(dispatched,['a']);
});

for(const responses of [true,false])test('heartbeat and usage cannot mask a stalled '+(responses?'Responses':'Chat')+' stream',async t=>{
  let canceled=false;
  const {request,dispatched}=await setup(t,()=>new Response(new ReadableStream({
    start(controller){
      const send=data=>controller.enqueue(new TextEncoder().encode(data));
      send(event({reasoning_content:'active'}));
      this.interval=setInterval(()=>send(': upstream ping\n\n'+event({role:'assistant'})+'data: {"choices":[],"usage":{"total_tokens":1}}\n\n'),25);
    },
    cancel(){canceled=true;clearInterval(this.interval);},
  }),{headers:{'Content-Type':'text/event-stream'}}),{idleTimeoutMs:150,heartbeatIntervalMs:30});
  await request('/api/gateway/auto-models',group());
  const reply=responses?await request('/v1/responses',{model:'auto/test',input:'Hi',stream:true})
    :await request('/v1/chat/completions',{...message,stream:true});
  assert.match(reply.text,/upstream_idle_timeout/);
  assert.match(reply.text,/: keep-alive/);
  assert.doesNotMatch(reply.text,/\[DONE\]|response.completed/);
  if(responses)assert.match(reply.text,/event: response.failed/);
  assert.deepEqual(dispatched,['a']);
  assert.ok(canceled);
  const [row]=(await request('/api/gateway/usage')).data.records;
  assert.equal(row.httpStatus,504);
  assert.equal(row.errorCode,'upstream_idle_timeout');
});

test('reasoning alone retries three times on the same source, a tool-only result succeeds',async t=>{
  let tools=false;
  const {request,dispatched}=await setup(t,()=>stream(event({reasoning_content:'thinking'})+
    (tools?event({tool_calls:[{index:0,id:'c',function:{name:'lookup',arguments:'{}'}}]}):'')+'data: [DONE]\n\n'));
  await request('/api/gateway/auto-models',group());
  const result=await request('/v1/responses',{model:'auto/test',input:'Hi',stream:true});
  assert.match(result.text,/empty_model_answer/);
  assert.match(result.text,/response.failed/);
  assert.doesNotMatch(result.text,/response.completed/);
  assert.deepEqual(dispatched,['a','a','a','a']);
  const empty=await request('/v1/chat/completions',{...message,model:'Klee/a'});
  assert.equal(empty.status,502);
  assert.equal(empty.data.error.code,'empty_model_answer');
  tools=true;
  const reply=await request('/v1/chat/completions',{...message,model:'Klee/a'});
  assert.equal(reply.status,200,reply.text);
  assert.equal(reply.data.choices[0].message.tool_calls[0].function.name,'lookup');
});
const healthPath = '/api/gateway/model-health';

test('WorkBuddy defaults to CN, honors version preferences and does not let international 502 veto a healthy model', async t => {
  const seen = [];
  let rejectGlobal = false;
  const {request} = await setup(t, (_, init) => {
    const {uid} = JSON.parse(init.body);
    seen.push(uid);
    return uid === 'global' && rejectGlobal ? Response.json({error:{code:'denied'}},{status:502}) : completion(uid);
  }, { workbuddyAccounts: [source('global'),source('cn')], poolAccounts: [] });
  const chat = () => request('/v1/chat/completions', sharedRequest);
  assert.equal((await chat()).data.choices[0].message.content,'cn');
  assert.equal((await request(healthPath, {defaultPlatform:'trae',defaultRegion:'global'}, 'PATCH')).status,400);
  assert.equal((await request(healthPath, {defaultPlatform:'workbuddy',defaultRegion:'other'}, 'PATCH')).status,400);
  assert.equal((await request(healthPath, {defaultPlatform:'workbuddy',defaultRegion:'global'}, 'PATCH')).data.defaultRegion,'global');
  assert.equal((await chat()).data.choices[0].message.content,'global');
  const path = healthPath + '/Klee%2Fshared';
  assert.equal((await request(path, {primaryPlatform:'workbuddy',primaryRegion:'cn'}, 'PATCH')).status,200);
  assert.equal((await chat()).data.choices[0].message.content,'cn');
  assert.equal((await request(path, {primaryPlatform:null}, 'PATCH')).status,200);
  rejectGlobal = true;
  assert.equal((await request(healthPath+'/tests', {modelIds:['Klee/shared']})).status,202);
  let state;
  const end = Date.now()+2000;
  do {
    state = (await request(healthPath)).data;
    if (Date.now()>end) throw Error('Model test stalled');
  } while (state.job.status==='running');
  assert.deepEqual(seen,['cn','global','cn','global','cn']);
  assert.equal(state.models[0].status,'available');
  assert.equal(state.models[0].enabled,true);
  assert.equal((await request('/v1/models')).data.data[0].id,'Klee/shared');
  assert.equal((await chat()).data.choices[0].message.content,'cn');
});

for (const reason of ['502','11128','role-only timeout','partial output','bad request']) test('same-name routing handles '+reason, async t => {
  const seen = [];
  let canceled = false;
  const {request} = await setup(t, (_,init) => {
    const {uid} = JSON.parse(init.body);
    seen.push(uid);
    if (uid === 'backup') return completion('domestic backup');
    if (reason === 'partial output') return stream(event({content:'started'})+'data: {broken\n\n');
    if (reason === 'role-only timeout') return new Response(new ReadableStream({
      start(controller){controller.enqueue(new TextEncoder().encode(event({role:'assistant'})));},
      cancel(){canceled=true;},
    }),{headers:{'Content-Type':'text/event-stream'}});
    return Response.json({error:{code:reason}}, {status:reason==='bad request'?400:502});
  }, {workbuddyAccounts:[source('global')],poolAccounts:[source('cn','backup')],requestTimeoutMs:800});
  await request(healthPath,{defaultPlatform:'workbuddy',defaultRegion:'global'},'PATCH');
  const reply=await request('/v1/chat/completions',{...sharedRequest,stream:true});
  if (reason==='partial output'||reason==='bad request') {
    assert.deepEqual(seen,['global']);
    if(reason==='partial output')assert.match(reply.text,/started/);
    else assert.equal(reply.status,400);
  } else {
    assert.deepEqual(seen,['global','backup']);
    assert.match(reply.text,/domestic backup/);
    assert.equal((await request('/api/gateway/usage')).data.records[0].attempts,2);
    if(reason==='role-only timeout')assert.equal(canceled,true);
  }
  assert.ok((await request('/api/gateway/status')).data.accounts.every(row=>row.inFlight===0));
});

test('unified gateway switches both ways across Codex before output only', async t => {
  let failCodex=false, partial=false;
  const seen=[];
  const provider={...disconnectedCodex(),snapshot:async()=>({accounts:[],models:[{id:'codex/shared',availableAccounts:1}]}),
    chat:async options=>{
      seen.push('codex');
      if (partial) options.onDelta('already started');
      if (failCodex) throw Object.assign(Error('rejected'),{status:502});
      return {text:'codex answer'};
    }};
  const {request}=await setup(t,()=>{
    seen.push('native');
    return failCodex ? completion('native answer') : Response.json({error:{}},{status:502});
  },{poolAccounts:[source('cn')],codexProvider:provider});
  assert.match((await request('/v1/chat/completions',sharedRequest)).text,/codex answer/);
  await request(healthPath,{defaultPlatform:'codex'},'PATCH');
  failCodex=true;
  assert.match((await request('/v1/responses',{model:'Klee/shared',input:'Hi'})).text,/native answer/);
  partial=true;
  assert.equal((await request('/v1/chat/completions',sharedRequest)).status,502);
  assert.deepEqual(seen,['native','codex','codex','native','codex']);
});

test('native Codex Responses can fall back before output, never after generation or on the dedicated base', async t => {
  let started=false, otherCalls=0;
  const provider={...disconnectedCodex(),snapshot:async()=>({accounts:[],models:[{id:'codex/shared',availableAccounts:1}]}),
    responses:async ({body,onFirstOutput})=>{
      assert.equal(body.input,'Hi');
      assert.equal(body.messages,undefined);
      if(started)onFirstOutput();
      throw Object.assign(Error('rejected'),{status:502});
    }};
  const {request}=await setup(t,()=>{
    otherCalls++;
    return completion('fallback answer');
  },{poolAccounts:[source('cn')],codexProvider:provider});
  await request(healthPath,{defaultPlatform:'codex'},'PATCH');
  const body={model:'Klee/shared',input:'Hi'};
  assert.match((await request('/v1/responses',body)).text,/fallback answer/);
  assert.equal((await request('/codex/v1/responses',body)).status,502);
  started=true;
  assert.equal((await request('/v1/responses',body)).status,502);
  assert.equal(otherCalls,1);
});

test('output categories never gate multimodal input or model routing', async t => {
  const { newApiMetadata, newApiArchive } = await import('../frontend/src/modules/newapi-metadata.ts');
  const models = ['deepseek-v4.1-flash', 'glm-4.6v', 'kimi-k2.5', 'hunyuan-image-alpha', 'hunyuan-image-alpha-edit', 'kling-video-v3', 'minimax-video-h3'].map(id => ({ id }));
  models.push({ id: 'fixture', output_modalities: ['video'] }, { id: 'visual', inputModalities: ['text', 'image'] });
  const received = [];
  const { request, dispatched } = await setup(t, (_, init) => {
    received.push(JSON.parse(init.body).request.messages[0].content);
    return completion('ok');
  }, {
    poolAccounts: [], workbuddyAccounts: [{ ...source('cn', 'private-account'), models }],
  });
  const published = (await request('/v1/models?type=chat')).data.data;
  assert.equal(published.length, 4);
  assert.ok(published.every(m => m.modelType === 'chat'));
  assert.equal((await request('/v1/models?type=video')).data.data.length, 3);
  assert.equal((await request('/v1/models?type=image')).data.data.length, 2);
  assert.equal((await request('/v1/models?type=invalid')).status, 400);
  const id = 'Klee/kling-video-v3';
  const rows = (await request('/api/gateway/model-health')).data.models;
  assert.equal(rows.find(m => m.id === id).testable, true);
  assert.equal((await request('/v1/chat/completions', { ...message, model: id })).status, 200);
  const content = [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }];
  assert.equal((await request('/v1/chat/completions', { model: 'Klee/deepseek-v4.1-flash', messages: [{role:'user', content}] })).status, 200);
  assert.deepEqual(dispatched, ['kling-video-v3', 'deepseek-v4.1-flash']);
  assert.deepEqual(received.at(-1), content);
  const metadata = newApiMetadata(rows.map(m => ({ ...m, errorMessage: 'private-error' })));
  assert.doesNotMatch(JSON.stringify(metadata), /private-/);
  const find = id => metadata.models.data.find(m => m.model_name === id);
  assert.equal(find(id).tags, '快手,视频模型');
  assert.equal(find('Klee/deepseek-v4.1-flash').tags, 'DeepSeek,普通模型');
  assert.equal(find('Klee/hunyuan-image-alpha-edit').tags, '腾讯,图片模型');
  assert.equal(find('Klee/hunyuan-image-alpha').tags, '腾讯,图片模型');
  assert.equal(find('Klee/glm-4.6v').endpoints['openai-response'].path, '/v1/responses');
  assert.equal(find('Klee/glm-4.6v').vendor_name, '智谱AI');
  assert.equal(find('Klee/glm-4.6v').status, 1);
  assert.equal(Buffer.from(newApiArchive(rows)).subarray(0, 2).toString(), 'PK');
});

test('New API distinguishes manufacturers across aliases and namespaces without exposing source metadata', async () => {
  const { newApiMetadata } = await import('../frontend/src/modules/newapi-metadata.ts');
  const { capabilities } = await import('../klee-api/app/model-capabilities.mjs');
  const cases = [
    ['org/DeepSeek-V4-Pro', 'GPT-5', 'DeepSeek'],
    ['qmodel_latest', 'Qwen4-Max', '阿里云'],
    ['qwen3.8-max', '', '阿里云'],
    ['hy4std', '', '腾讯'],
    ['Doubao-Seed-2.1-Pro', '', '字节跳动'],
    ['kimi-k3', '', '月之暗面'],
    ['step-5', '', '阶跃星辰'],
    ['mimo-v2.6-pro', '', '小米'],
    ['minimax-m4', '', 'MiniMax'],
    ['gpt-5', '', 'OpenAI'],
    ['image-generation', '', 'OpenAI'],
    ['claude-sonnet-4', '', 'Anthropic'],
    ['gemini-3-flash', '', 'Google'],
    ['grok-4', '', 'xAI'],
    ['gptish', 'private-name,OpenAI', '未识别厂商'],
  ];
  const rows = cases.map(([key, name]) => {
    const id = 'Klee/' + key;
    return { id, name, enabled: key !== 'qmodel_latest', testable: true,
      platform: 'private-platform', ...capabilities({ id }, true) };
  });
  const metadata = newApiMetadata([...rows, { ...rows[0], id: 'auto/private-group' }]);
  assert.doesNotMatch(JSON.stringify(metadata), /private-/);
  assert.deepEqual(metadata.vendors.data.map(v => v.name).sort(), [...new Set(cases.map(c => c[2]))].sort());
  assert.deepEqual(metadata.models.data.map(m => [m.model_name, m.vendor_name, m.tags.split(',')[0]]),
    cases.map(([key, , vendor]) => ['Klee/' + key, vendor, vendor]));
  const alias = metadata.models.data.find(m => m.model_name === 'Klee/qmodel_latest');
  assert.equal(alias.icon, 'Qwen.Color');
  assert.equal(metadata.vendors.data.find(v => v.name === '阿里云').icon, 'AlibabaCloud.Color');
  assert.ok(metadata.models.data.every(m => m.icon));
  assert.ok(metadata.vendors.data.every(v => v.icon));
  assert.equal(alias.tags, '阿里云,普通模型,未发布');
  assert.equal(alias.status, 0);
  assert.equal(metadata.models.data.find(m => m.model_name === 'Klee/image-generation').tags, 'OpenAI,图片模型');
});

test('New API assigns service icons only to recognized single-source platform entries', async () => {
  const { newApiMetadata } = await import('../frontend/src/modules/newapi-metadata.ts');
  const { capabilities } = await import('../klee-api/app/model-capabilities.mjs');
  const rows = [['auto', 'workbuddy'], ['summary', 'trae'], ['fast', 'qoder'], ['default', 'workbuddy', 'trae']]
    .map(([key, ...platforms]) => ({ id: 'Klee/' + key, platforms, ...capabilities({ id: key }) }));
  const metadata = newApiMetadata(rows);
  assert.deepEqual(metadata.models.data.map(m => [m.vendor_name, m.icon]), [
    ['腾讯', 'Tencent.Color'], ['字节跳动', 'Trae.Color'], ['阿里云', 'Qoder.Color'], ['未识别厂商', 'NewAPI.Color'],
  ]);
});

test('conflicting tool IDs on an explicit index do not leak either call',async t=>{
  const {request}=await setup(t,(_,init,dispatches)=>dispatches.length===1?
    stream(toolFrame('first','{}',0)+toolFrame('second','{}',0)+finishTools('tool_calls')):completion('safe retry'));
  const result=await request('/v1/chat/completions',{...message,model:'Klee/a',stream:true});
  assert.match(result.text,/safe retry/);
  assert.doesNotMatch(result.text,/first|second|lookup/);
  const [record]=(await request('/api/gateway/usage')).data.records;
  assert.equal(record.stages[0].toolIssue,'identity_conflict');
  assert.equal(record.toolRetries,1);
});

test('revised complete snapshots replace an earlier object, nested JSON remains incremental',async t=>{
  const {request}=await setup(t,()=>stream(toolFrame('a','{"x":1}')+toolFrame('a','{"x":1,"y":2}')+
    toolFrame('b','{"inner":')+toolFrame('b','{"value":1}')+toolFrame('b','}')+finishTools('tool_calls')));
  const reply=await request('/v1/chat/completions',{...message,model:'Klee/a'});
  assert.equal(reply.status,200,reply.text);
  assert.deepEqual(reply.data.choices[0].message.tool_calls.map(c=>JSON.parse(c.function.arguments)),
    [{x:1,y:2},{inner:{value:1}}]);
});
