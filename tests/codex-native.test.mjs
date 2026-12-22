import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { request } from "node:http";
import { createGateway } from "../klee-api/app/gateway.mjs";
import { createCodexProvider } from "../klee-api/Klee-codex-web/provider.mjs";
import { createCodexPool } from "../klee-api/Klee-codex-web/accounts.mjs";
import { createCodexRuntime } from "../klee-api/Klee-codex-web/runtime.mjs";
import { codexUpstream } from "./fixtures/codex-upstream.mjs";
import { fakeRuntime } from "./fixtures/codex-provider.mjs";

const ids = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
];
const model = "Klee/gpt-test";
const created = (id) => ({
  type: "response.created",
  response: { id, status: "in_progress", output: [], internal: "private" },
});
const message = {
  type: "message",
  id: "msg_a",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: "一二", annotations: [] }],
};
const usage = {
  input_tokens: 6,
  output_tokens: 3,
  total_tokens: 9,
  input_tokens_details: { cached_tokens: 2 },
  output_tokens_details: { reasoning_tokens: 1 },
};
const completed = (id, output = [message]) => ({
  type: "response.completed",
  response: { id, status: "completed", output, usage, internal: "private" },
});
const delta = {
  type: "response.output_text.delta",
  item_id: "msg_a",
  output_index: 0,
  content_index: 0,
  delta: "一二",
};
const failed = {
  type: "response.failed",
  response: { error: { code: "rate_limit_exceeded", message: "private" } },
};
function stream(...events) {
  const bytes = Buffer.from(
    events
      .map((event) => "data: " + JSON.stringify(event) + "\r\n\r\n")
      .join(""),
  );
  return new Response(
    new ReadableStream({
      start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 17)
          controller.enqueue(bytes.subarray(offset, offset + 17));
        controller.close();
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}
function token(id, version = 1) {
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: id } };
  return (
    "fake." +
    Buffer.from(JSON.stringify(claims)).toString("base64url") +
    ".v" +
    version
  );
}
async function setup(
  t,
  upstream,
  { one = false, idleTimeoutMs, heartbeatIntervalMs, requestTimeoutMs } = {},
) {
  const base = await mkdtemp(join(tmpdir(), "klee-responses-")),
    home = join(base, "Gateway-Chat/data/Gateway/codex");
  await mkdir(home, { recursive: true });
  await writeFile(
    join(home, "accounts.json"),
    JSON.stringify({
      version: 1,
      accounts: ids
        .slice(0, one ? 1 : 2)
        .map((uid) => ({ uid, enabled: true })),
    }),
  );
  const calls = [],
    runtimes = [],
    refreshes = [];
  const pool = createCodexPool({
    base,
    providerFactory: (options) => {
      const runtime = fakeRuntime(options.home),
        rpc = runtime.request.bind(runtime),
        id = options.uid;
      runtimes.push(runtime);
      runtime.request = async (method, params) => {
        if (method === "getAuthStatus") {
          if (params.refreshToken) refreshes.push(id);
          return {
            authMethod: "chatgpt",
            authToken: token(id, params.refreshToken ? 2 : 1),
          };
        }
        if (method === "account/read")
          return {
            account: {
              type: "chatgpt",
              email: id + "@example.com",
              planType: "plus",
            },
          };
        return rpc(method, params);
      };
      return createCodexProvider({
        ...options,
        runtime,
        fetchResponses: async (url, init) => {
          const call = { id, url, init, body: JSON.parse(init.body) };
          calls.push(call);
          return upstream(call, calls.length);
        },
      });
    },
  });
  const key = "klee-offline-gateway-secret";
  const gateway = await createGateway({
    base,
    apiKey: key,
    codexProvider: pool,
    idleTimeoutMs,
    heartbeatIntervalMs,
    requestTimeoutMs,
    bridge: async () => Response.json({ accounts: [] }),
  });
  await new Promise((resolve) =>
    gateway.server.listen(0, "127.0.0.1", resolve),
  );
  t.after(async () => {
    await gateway.close();
    await rm(base, { recursive: true, force: true });
  });
  async function send(path, body) {
    const res = await new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port: gateway.server.address().port,
          path,
          method: body ? "POST" : "GET",
          headers: {
            Host: "127.0.0.1:18887",
            Authorization: "Bearer " + key,
            "Content-Type": "application/json",
          },
        },
        resolve,
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
    let text = "";
    for await (const chunk of res.setEncoding("utf8")) text += chunk;
    assert.doesNotMatch(text, /private|fake\.|offline-gateway-secret/);
    if (res.headers["content-type"]?.includes("event-stream")) {
      return {
        text,
        status: res.statusCode,
        events: text
          .split("\n")
          .filter((line) => line.startsWith("data: {"))
          .map((line) => JSON.parse(line.slice(6))),
      };
    }
    return {
      status: res.statusCode,
      data: JSON.parse(text),
      headers: new Headers(res.headers),
    };
  }
  return { calls, runtimes, send, pool, refreshes };
}

test("native Responses discards empty attempts before emitting a single lifecycle", async (t) => {
  const { send, calls } = await setup(
    t,
    (_, n) =>
      n < 4
        ? stream(created("discard"), completed("discard", []))
        : stream(created("kept"), delta, completed("kept")),
    { one: true },
  );
  const reply = await send("/v1/responses", {
    model,
    input: "Hi",
    stream: true,
  });
  assert.equal(calls.length, 4);
  assert.doesNotMatch(reply.text, /discard/);
  assert.equal(reply.events.at(-1).type, "response.completed");
  const [record] = (await send("/api/gateway/usage")).data.records;
  assert.equal(record.emptyRetries, 3);
});

test("native Responses changes silent account after a pre-output heartbeat", async (t) => {
  const { send, calls } = await setup(
    t,
    ({ init }, n) =>
      n === 1
        ? new Promise((_, reject) =>
            init.signal.addEventListener(
              "abort",
              () => reject(init.signal.reason),
              { once: true },
            ),
          )
        : stream(created("kept"), delta, completed("kept")),
    { requestTimeoutMs: 850, heartbeatIntervalMs: 20 },
  );
  const reply = await send("/v1/responses", {
    model,
    input: "Hi",
    stream: true,
  });
  assert.match(reply.text, /^: keep-alive/);
  assert.equal(reply.events.at(-1).type, "response.completed");
  assert.deepEqual(
    calls.map((c) => c.id),
    ids,
  );
});

test("native Responses restores namespaced calls and keeps CLI metadata local", async (t) => {
  const call = {
    type: "function_call",
    id: "fc_a",
    call_id: "call_a",
    name: "goals__get_goal",
    arguments: "{}",
  };
  const { send, calls } = await setup(t, (_, n) =>
    stream(created("r" + n), completed("r" + n, n === 1 ? [call] : [message])),
  );
  const body = {
    model,
    input: "Hi",
    client_metadata: { turn_id: "private-id" },
    prompt_cache_key: "cache",
    include: ["reasoning.encrypted_content"],
    reasoning: { effort: null, summary: "auto" },
    tools: [
      {
        type: "namespace",
        name: "goals",
        tools: [
          {
            type: "function",
            name: "get_goal",
            parameters: { type: "object", properties: {} },
          },
        ],
      },
      { type: "web_search", external_web_access: false },
    ],
  };
  const res = await send("/codex/v1/responses", { ...body, stream: true });
  assert.equal(res.status, 200, res.text);
  const [item] = res.events.at(-1).response.output;
  assert.deepEqual(item, { ...call, name: "get_goal", namespace: "goals" });
  assert.equal(
    res.events.find((e) => e.type === "response.output_item.done").item
      .namespace,
    "goals",
  );
  assert.equal(calls[0].body.tools[0].name, call.name);
  assert.equal(calls[0].body.tools.length, 1);
  assert.equal(calls[0].body.client_metadata, undefined);
  assert.deepEqual(calls[0].body.include, body.include);
  const next = await send("/v1/responses", {
    ...body,
    input: [
      { role: "user", content: "Hi" },
      item,
      { type: "function_call_output", call_id: call.call_id, output: "ok" },
    ],
  });
  assert.equal(next.status, 200, next.text);
  assert.deepEqual(calls[1].body.input[1], call);
});

test("native Responses preserves typed context, encrypted reasoning, IDs and usage on both gateway paths", async (t) => {
  const reasoning = {
    id: "rs_a",
    type: "reasoning",
    summary: [],
    encrypted_content: "opaque",
  };
  const { send, calls, runtimes } = await setup(t, () =>
    stream(
      created("resp_real"),
      delta,
      completed("resp_real", [reasoning, message]),
    ),
  );
  for (const prefix of ["/v1", "/codex/v1"])
    for (const streaming of [false, true]) {
      const input = [reasoning, { role: "user", content: "Hi" }];
      const res = await send(prefix + "/responses", {
        model,
        input,
        stream: streaming,
        include: ["reasoning.encrypted_content"],
        instructions: "Be brief",
        max_output_tokens: 10,
      });
      assert.equal(res.status, 200);
      const last = streaming ? res.events.at(-1).response : res.data;
      assert.equal(last.id, "resp_real");
      assert.equal(last.model, model);
      assert.deepEqual(last.output, [reasoning, message]);
      assert.deepEqual(last.usage, usage);
      if (streaming) {
        assert.deepEqual(
          res.events.map((e) => e.type),
          [
            "response.created",
            "response.output_text.delta",
            "response.completed",
          ],
        );
        assert.equal(res.events[1].delta, "一二");
        assert.doesNotMatch(res.text, /DONE/);
      } else
        assert.equal(
          res.headers.get("x-klee-ignored-parameters"),
          "max_output_tokens",
        );
      const { url, init, body, id } = calls.at(-1);
      assert.equal(url, "https://chatgpt.com/backend-api/codex/responses");
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.Authorization, "Bearer " + token(id));
      assert.equal(init.headers["ChatGPT-Account-Id"], id);
      assert.equal(body.stream, true);
      assert.equal(body.store, false);
      assert.equal(body.instructions, "Be brief");
      assert.equal(body.model, "gpt-test");
      assert.deepEqual(body.input[0], reasoning);
      assert.equal(body.messages, undefined);
      assert.equal(body.max_output_tokens, undefined);
    }
  assert.equal(calls.length, 4);
  for (const runtime of runtimes)
    assert.ok(
      !runtime.calls.some((call) =>
        ["thread/start", "turn/start"].includes(call.method),
      ),
    );
});

test("Chat translates history, tool results, usage and JSON schema without an extra model call", async (t) => {
  const fn = { name: "lookup", arguments: "{}" };
  const item = { type: "function_call", id: "fc_2", call_id: "call_2", ...fn };
  const { send, calls } = await setup(t, () =>
    stream(
      created("r"),
      { type: "response.reasoning_summary_text.delta", delta: "summary" },
      { type: "response.output_item.done", output_index: 0, item },
      completed("r", [item]),
    ),
  );
  const schema = { type: "object", properties: {} };
  for (const streaming of [true, false]) {
    const res = await send(
      (streaming ? "/codex/v1" : "/v1") + "/chat/completions",
      {
        model,
        stream: streaming,
        stream_options: { include_usage: true },
        messages: [
          { role: "system", content: "system" },
          { role: "user", content: "Hi" },
          {
            role: "assistant",
            tool_calls: [{ type: "function", id: "call_1", function: fn }],
          },
          { role: "tool", tool_call_id: "call_1", content: "done" },
        ],
        tools: [
          {
            type: "function",
            function: { name: "lookup", strict: true, parameters: schema },
          },
        ],
        reasoning_effort: "low",
        response_format: {
          type: "json_schema",
          json_schema: { name: "result", schema },
        },
      },
    );
    assert.equal(res.status, 200);
    const { body } = calls.at(-1);
    assert.equal(body.input.at(-1).type, "function_call_output");
    assert.equal(body.input[0].role, "developer");
    assert.equal(body.tools[0].name, "lookup");
    assert.equal(body.text.format.name, "result");
    assert.equal(body.reasoning.effort, "low");
    if (streaming) {
      assert.equal(
        res.events.filter((e) => e.choices[0]?.delta.tool_calls).length,
        1,
      );
      assert.equal(res.events.at(-1).usage.total_tokens, 9);
      assert.match(res.text, /\[DONE\]/);
    } else {
      assert.equal(res.data.choices[0].message.tool_calls[0].id, "call_2");
      assert.equal(res.data.choices[0].finish_reason, "tool_calls");
      assert.equal(res.data.choices[0].message.reasoning_content, "summary");
    }
  }
  assert.equal(calls.length, 2);
});

test("pre-output failure discards lifecycle events, changes account once and reports the serving account", async (t) => {
  const { send, calls, pool } = await setup(t, ({ id }) =>
    id === ids[0]
      ? stream(created("discard"), failed)
      : stream(created("kept"), delta, completed("kept")),
  );
  const res = await send("/v1/responses", { model, input: "Hi", stream: true });
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /discard/);
  assert.equal(res.events[0].response.id, "kept");
  assert.deepEqual(
    calls.map((c) => c.id),
    ids,
  );
  const records = (await send("/api/gateway/usage")).data.records;
  assert.equal(records[0].attempts, 2);
  assert.equal(records[0].totalTokens, 9);
  assert.equal(records[0].account, ids[1] + "@example.com");
  assert.equal((await pool.status()).inFlight, 0);
});

test("post-output failure never switches account for either protocol or JSON", async (t) => {
  const { send, calls } = await setup(t, () =>
    stream(created("r"), delta, { type: "error", code: "server_error" }),
  );
  for (const path of ["/codex/v1/responses", "/v1/chat/completions"])
    for (const streaming of [true, false]) {
      const result = await send(path, {
        model,
        stream: streaming,
        ...(path.endsWith("responses")
          ? { input: "test" }
          : { messages: [{ role: "user", content: "Hi" }] }),
      });
      if (streaming && path.endsWith("responses"))
        assert.equal(result.events.at(-1).type, "response.failed");
      else if (!streaming) assert.equal(result.status, 502);
    }
  assert.equal(calls.length, 4);
});

test("invalid and stateful inputs never reach the network", async (t) => {
  const { send, calls } = await setup(t, () => stream(completed("r")));
  for (const extra of [
    { store: true },
    { previous_response_id: "r" },
    { tools: [{ type: "shell" }] },
    {
      input: [
        {
          role: "user",
          content: [{ type: "input_image", image_url: "file:///local" }],
        },
      ],
    },
  ]) {
    const result = await send("/codex/v1/responses", {
      model,
      input: "Hi",
      ...extra,
    });
    assert.equal(result.status, 400);
    assert.equal(result.data.error.code, "codex_invalid_request");
  }
  assert.equal(calls.length, 0);
});

test("401 refreshes only the selected runtime once and does not leak errors", async (t) => {
  const { send, calls, refreshes } = await setup(
    t,
    (_, n) =>
      n === 1
        ? new Response("private", { status: 401 })
        : Response.json(completed("r").response),
    { one: true },
  );
  const result = await send("/v1/chat/completions", {
    model,
    messages: [{ role: "user", content: "Hi" }],
  });
  assert.equal(result.status, 200);
  assert.equal(result.data.choices[0].message.content, "一二");
  assert.deepEqual(refreshes, [ids[0]]);
  assert.equal(
    calls[1].init.headers.Authorization,
    "Bearer " + token(ids[0], 2),
  );
});

test("account retry stops after two attempts, rejects malformed streams and releases both slots", async (t) => {
  const { pool, calls, send } = await setup(t, () =>
    stream(created("discard")),
  );
  const result = await send("/codex/v1/responses", {
    model,
    input: "hello",
    stream: true,
  });
  assert.equal(result.status, 502);
  assert.equal(result.data.error.code, "codex_invalid_response");
  assert.deepEqual(
    calls.map((call) => call.id),
    ids,
  );
  assert.equal((await pool.status()).inFlight, 0);
});

test("terminal usage without output keeps preceding UTF-8 text deltas in the native JSON result", async (t) => {
  const { send } = await setup(t, () =>
    stream(created("r"), delta, completed("r", [])),
  );
  const { data } = await send("/v1/responses", { model, input: "Hi" });
  assert.deepEqual(data.output, [message]);
  assert.equal(data.usage.total_tokens, 9);
});

test("request cancellation aborts only the active native HTTP stream without replay", async (t) => {
  let ready;
  const started = new Promise((resolve) => {
    ready = resolve;
  });
  const { pool, calls } = await setup(
    t,
    ({ init }) =>
      new Promise((resolve, reject) => {
        init.signal.addEventListener(
          "abort",
          () => reject(init.signal.reason),
          { once: true },
        );
        ready();
      }),
  );
  const controller = new AbortController();
  const job = pool.responses({
    body: { model: "codex/gpt-test", input: "hello" },
    signal: controller.signal,
  });
  await started;
  controller.abort();
  await assert.rejects(job, { code: "request_canceled" });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].init.signal.aborted);
  assert.equal((await pool.status()).inFlight, 0);
});

test("native Responses refreshes idle time for reasoning and reports a stalled stream once", async (t) => {
  const { send, calls, pool } = await setup(
    t,
    ({ init }, n) =>
      new Response(
        new ReadableStream({
          start(controller) {
            const emit = (frame) =>
              controller.enqueue(
                Buffer.from("data: " + JSON.stringify(frame) + "\n\n"),
              );
            const reason = {
              type: "response.reasoning_summary_text.delta",
              delta: "think",
            };
            emit(created("resp"));
            emit(reason);
            let count = 0;
            const timer = setInterval(() => {
              if (++count < 5) return emit(reason);
              clearInterval(timer);
              if (n === 1) {
                emit(delta);
                emit(completed("resp"));
                controller.close();
              }
            }, 60);
            init.signal.addEventListener(
              "abort",
              () => {
                clearInterval(timer);
                controller.error(init.signal.reason);
              },
              { once: true },
            );
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      ),
    { idleTimeoutMs: 200, heartbeatIntervalMs: 40 },
  );
  const input = { model, input: "hi" };
  const json = await send("/codex/v1/responses", input);
  assert.equal(json.data.status, "completed");
  const result = await send("/v1/responses", { ...input, stream: true });
  assert.equal(result.events.at(-1).type, "response.failed");
  assert.equal(
    result.events.at(-1).response.error.code,
    "upstream_idle_timeout",
  );
  assert.match(result.text, /: keep-alive/);
  assert.equal(calls.length, 2);
  assert.equal((await pool.status()).inFlight, 0);
});

test("first-output timeout includes lifecycle-only responses and releases the native provider", async (t) => {
  const runtime = fakeRuntime(tmpdir()),
    rpc = runtime.request.bind(runtime);
  runtime.request = async (method, params) =>
    method === "getAuthStatus"
      ? { authMethod: "chatgpt", authToken: token(ids[0]) }
      : rpc(method, params);
  let aborted = false;
  const provider = createCodexProvider({
    runtime,
    timeoutMs: 35,
    fetchResponses: async (_, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              Buffer.from(
                "data: " + JSON.stringify(created("pending")) + "\n\n",
              ),
            );
            init.signal.addEventListener(
              "abort",
              () => {
                aborted = true;
                controller.error(init.signal.reason);
              },
              { once: true },
            );
          },
        }),
      ),
  });
  t.after(() => provider.close());
  const events = [];
  await assert.rejects(
    provider.responses({
      body: { model: "codex/gpt-test", input: "hello" },
      onEvent: (event) => events.push(event),
    }),
    { code: "codex_timeout" },
  );
  assert.deepEqual(events, []);
  assert.ok(aborted);
  assert.equal((await provider.status()).inFlight, 0);
});

test("incomplete output is distinct from success in Responses and Chat", async (t) => {
  const { send } = await setup(t, () =>
    stream(created("r"), delta, {
      type: "response.incomplete",
      response: {
        id: "r",
        output: [message],
        incomplete_details: { reason: "max_output_tokens" },
      },
    }),
  );
  const native = await send("/v1/responses", { model, input: "Hi" });
  assert.equal(native.data.status, "incomplete");
  assert.equal(native.data.incomplete_details.reason, "max_output_tokens");
  const chat = await send("/codex/v1/chat/completions", {
    model,
    messages: [{ role: "user", content: "Hi" }],
  });
  assert.equal(chat.data.choices[0].finish_reason, "length");
});

test(
  "official isolated runtime supplies a fake account to native HTTP without a model turn",
  { skip: process.env.KLEE_CODEX_PROTOCOL_TEST !== "1" },
  async (t) => {
    const base = await mkdtemp(join(tmpdir(), "klee-native-rpc-")),
      upstream = await codexUpstream(base);
    const runtime = createCodexRuntime({
      base,
      rpcFactory: upstream.rpcFactory,
    });
    const provider = createCodexProvider({
      base,
      runtime,
      fetchResponses: async (_, init) => {
        assert.equal(init.headers["ChatGPT-Account-Id"], "klee-offline-test");
        return stream(created("r"), delta, completed("r"));
      },
    });
    t.after(async () => {
      await provider.close();
      await upstream.close();
      await rm(base, { recursive: true, force: true });
    });
    const reply = await provider.responses({
      body: { model: "codex/gpt-klee-probe", input: "Hello" },
    });
    assert.equal(reply.text, "一二");
  },
);

test("native Responses withholds invalid tool events, then publishes one validated snapshot", async (t) => {
  const item = {
    type: "function_call",
    id: "fc_1",
    call_id: "call_1",
    name: "lookup",
    arguments: "",
  };
  const { send, calls } = await setup(
    t,
    (_, n) =>
      stream(
        created("r" + n),
        { type: "response.output_item.added", output_index: 0, item },
        {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          item_id: item.id,
          delta: n === 1 ? "private" : '{"x":',
        },
        {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          item_id: item.id,
          delta: n === 1 ? "bad" : '{"x":1}',
        },
        completed("r" + n, []),
      ),
    { one: true },
  );
  const res = await send("/v1/responses", {
    model,
    input: "Hi",
    tools: [
      {
        type: "function",
        name: "lookup",
        parameters: { type: "object", properties: {} },
      },
    ],
    stream: true,
  });
  assert.equal(calls.length, 2, res.text);
  assert.equal(res.events[0].response.id, "r2");
  assert.deepEqual(
    res.events
      .filter((e) => e.type === "response.function_call_arguments.delta")
      .map((e) => e.delta),
    ['{"x":1}'],
  );
  assert.equal(res.events.at(-1).type, "response.completed");
});
