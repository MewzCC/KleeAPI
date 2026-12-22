import test from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGateway } from "../klee-api/app/gateway.mjs";
import { createService } from "../klee-api/app/server.mjs";
import { disconnectedCodex } from "./fixtures/codex-disconnected.mjs";

const key = "klee-responses-offline-test";
const models = {
  workbuddy: "Klee/flash",
  trae: "Klee/solo",
  qoder: "Klee/dfmodel",
};
const upstreamModels = { workbuddy: "flash", trae: "solo", qoder: "dfmodel" };
const usage = { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 };
const encoder = new TextEncoder();
const delta = (value, finish = null) =>
  "data: " +
  JSON.stringify({
    choices: [{ index: 0, delta: value, finish_reason: finish }],
  }) +
  "\n\n";
const usageEvent = () =>
  "data: " + JSON.stringify({ choices: [], usage }) + "\n\n";
const upstreamStream = (text) =>
  new Response(text, { headers: { "Content-Type": "text/event-stream" } });
const completion = (content = "fixture answer") =>
  Response.json({
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage,
  });

function client(service, host, token) {
  return (path, body, options = {}) =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: service.server.address().port,
          path,
          method: options.method ?? (body === undefined ? "GET" : "POST"),
          headers: {
            Host: host,
            Authorization: "Bearer " + (options.token ?? token),
            "Content-Type": "application/json",
          },
        },
        (res) => {
          let text = "";
          res.on("data", (chunk) => {
            text += chunk;
          });
          res.on("error", reject);
          res.on("end", () => {
            let data;
            try {
              data = JSON.parse(text);
            } catch {}
            resolve({
              status: res.statusCode,
              headers: res.headers,
              text,
              data,
            });
          });
        },
      );
      req.on("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
}

async function setupGateway(
  t,
  handler = () => completion(),
  { aliases = {}, chatConcurrency } = {},
) {
  const base = await mkdtemp(join(tmpdir(), "klee-responses-gateway-"));
  await writeFile(
    join(base, "klee-config.json"),
    JSON.stringify({ chatConcurrency, gateway: { aliases } }),
  );
  const calls = [];
  const service = await createGateway({
    base,
    apiKey: key,
    codexProvider: disconnectedCodex(),
    bridge: async (platform, path, init) => {
      if (path.startsWith("/api/pool?"))
        return Response.json({
          accounts: [
            {
              uid: platform + "-account",
              nickname: platform + " fixture",
              region: "cn",
              enabled: true,
              status: "ready",
              remaining: 100,
              models: [{ id: upstreamModels[platform] }],
            },
          ],
        });
      assert.equal(path, "/api/pool/chat/completions");
      const body = JSON.parse(init.body);
      calls.push({ platform, ...body });
      return handler(platform, body.request, init);
    },
  });
  await new Promise((resolve) =>
    service.server.listen(0, "127.0.0.1", resolve),
  );
  t.after(async () => {
    await service.close();
    await rm(base, { recursive: true, force: true });
  });
  return { service, calls, send: client(service, "127.0.0.1:18887", key) };
}

function events(reply) {
  assert.match(reply.headers["content-type"], /text\/event-stream/);
  assert.doesNotMatch(reply.text, /\[DONE\]/);
  const frames = reply.text
    .trim()
    .split(/\r?\n\r?\n/)
    .map((block) => {
      const lines = block.split(/\r?\n/);
      const event = lines.find((line) => line.startsWith("event: "))?.slice(7);
      const data = JSON.parse(
        lines
          .filter((line) => line.startsWith("data: "))
          .map((line) => line.slice(6))
          .join("\n"),
      );
      assert.equal(
        event,
        data.type,
        "SSE event names must match their typed payload",
      );
      return data;
    });
  assert.deepEqual(
    frames.map((frame) => frame.sequence_number),
    frames.map((_, index) => index),
  );
  return frames;
}

async function createGroup(send) {
  const result = await send("/api/gateway/auto-models", {
    id: "auto/responses",
    name: "Responses fixture",
    enabled: true,
    targets: [models.workbuddy, models.trae].map((model) => ({
      model,
      enabled: true,
    })),
  });
  assert.equal(result.status, 201);
}

for (const [platform, model] of Object.entries(models))
  test(`unified Responses routes ${platform} JSON and SSE through one account dispatch`, async (t) => {
    const { send, calls } = await setupGateway(t, (_, body) =>
      body.stream
        ? upstreamStream(
            delta({ content: "fixture " }) +
              delta({ content: "answer" }, "stop") +
              usageEvent() +
              "data: [DONE]\n\n",
          )
        : completion(),
    );
    for (const stream of [false, true]) {
      const reply = await send("/v1/responses", {
        model,
        input: "Hi",
        store: false,
        stream,
        max_output_tokens: 80,
        reasoning: { effort: "high" },
      });
      assert.equal(reply.status, 200, reply.text);
      const response = stream ? events(reply).at(-1).response : reply.data;
      assert.equal(response.object, "response");
      assert.equal(response.model, model);
      assert.equal(response.status, "completed");
      assert.equal(
        response.output.find((item) => item.type === "message").content[0].text,
        "fixture answer",
      );
      assert.deepEqual(response.usage, {
        input_tokens: 7,
        output_tokens: 4,
        total_tokens: 11,
      });
      assert.equal(calls.at(-1).platform, platform);
      assert.equal(calls.at(-1).uid, platform + "-account");
      assert.equal(calls.at(-1).request.model, upstreamModels[platform]);
      assert.equal(calls.at(-1).request.max_tokens, 80);
      assert.equal(calls.at(-1).request.reasoning_effort, "high");
      assert.deepEqual(calls.at(-1).request.messages, [
        { role: "user", content: "Hi" },
      ]);
    }
    assert.equal(calls.length, 2);
    const records = (await send("/api/gateway/usage")).data.records;
    assert.equal(records.length, 2);
    assert.ok(
      records.every(
        (record) =>
          record.platform === platform &&
          record.account === platform + " fixture" &&
          record.totalTokens === 11 &&
          record.attempts === 1,
      ),
    );
  });

test("the WorkBuddy Responses option is scoped to the route, outside the Chat payload", async (t) => {
  const { send, calls } = await setupGateway(t);
  const model = models.workbuddy;
  const messages = [
    { role: "developer", content: "Keep instructions" },
    { role: "user", content: "Hello" },
  ];
  await send("/v1/responses", { model, input: messages });
  await send("/v1/chat/completions", { model, messages });
  await send("/v1/responses", { model: models.trae, input: messages });
  assert.deepEqual(calls.map(call => call.responses), [true, undefined, undefined]);
  for (const { request } of calls) {
    assert.deepEqual(request.messages, messages);
    assert.equal(Object.hasOwn(request, "responses"), false);
  }
});

test("Codex CLI tools survive Responses streaming and replay without forwarding client identifiers", async (t) => {
  const { send, calls } = await setupGateway(t, (_, request) =>
    request.stream
      ? upstreamStream(
          delta(
            {
              tool_calls: [
                {
                  index: 0,
                  id: "call_a",
                  type: "function",
                  function: { name: "goals__get_goal", arguments: "{}" },
                },
              ],
            },
            "tool_calls",
          ) + "data: [DONE]\n\n",
        )
      : completion(),
  );
  const body = {
    model: models.trae,
    input: "Hi",
    stream: true,
    store: false,
    tool_choice: "auto",
    parallel_tool_calls: true,
    reasoning: { summary: "auto" },
    include: ["reasoning.encrypted_content"],
    prompt_cache_key: "private-cache",
    client_metadata: { thread_id: "private-thread" },
    tools: [
      {
        type: "namespace",
        name: "goals",
        description: "Goals",
        tools: [
          {
            type: "function",
            name: "get_goal",
            parameters: { type: "object" },
            strict: false,
          },
        ],
      },
      { type: "web_search", external_web_access: false },
    ],
  };
  const reply = await send("/v1/responses", body);
  assert.equal(reply.status, 200, reply.text);
  const frames = events(reply);
  const [item] = frames.at(-1).response.output;
  assert.equal(item.namespace, "goals");
  assert.equal(item.name, "get_goal");
  assert.deepEqual(
    frames.find((frame) => frame.type === "response.output_item.done").item,
    item,
  );
  assert.doesNotMatch(JSON.stringify(calls), /private-/);
  assert.equal(calls[0].request.tools.length, 1);
  assert.equal(calls[0].request.tools[0].function.name, "goals__get_goal");
  const next = await send("/v1/responses", {
    ...body,
    stream: false,
    input: [
      { role: "user", content: "Hi" },
      item,
      { type: "function_call_output", call_id: item.call_id, output: "ok" },
    ],
  });
  assert.equal(next.status, 200, next.text);
  assert.equal(
    calls[1].request.messages[1].tool_calls[0].function.name,
    "goals__get_goal",
  );
});

test("Responses accepts SDK defaults and rejects ambiguous tools before dispatch", async (t) => {
  const { send, calls } = await setupGateway(t);
  const body = {
    model: models.workbuddy,
    input: [
      {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: "Hi",
      },
      { role: "user", content: "Next" },
    ],
    text: { verbosity: "medium", format: null },
    store: null,
    temperature: null,
    instructions: null,
    metadata: { tag: "local-only" },
    service_tier: "auto",
    truncation: "disabled",
    background: false,
    stream_options: { include_obfuscation: false },
    tools: [{ type: "function", name: "lookup", strict: null }],
  };
  const reply = await send("/v1/responses", body);
  assert.equal(reply.status, 200, reply.text);
  assert.equal(calls[0].request.verbosity, "medium");
  assert.doesNotMatch(JSON.stringify(calls), /local-only/);
  const group = {
    type: "namespace",
    name: "a",
    tools: [{ type: "function", name: "b" }],
  };
  for (const extra of [
    { tools: [group, { type: "function", name: "a__b" }] },
    { tools: [group, { type: "web_search" }], tool_choice: "required" },
    { include: ["unknown"] },
    { client_metadata: { nested: {} } },
    { unknown: true },
  ])
    assert.equal(
      (await send("/v1/responses", { ...body, ...extra })).status,
      400,
    );
  assert.equal(calls.length, 1);
});

test("Responses automatic fallback replays the complete conversation, functions and results and logs each actual attempt", async (t) => {
  const { send, calls } = await setupGateway(t, (platform) =>
    platform === "workbuddy"
      ? Response.json({ error: { code: "unavailable" } }, { status: 503 })
      : completion("continued from lookup"),
  );
  await createGroup(send);
  const input = [
    {
      role: "user",
      content: [{ type: "input_text", text: "Original task KLEE-42" }],
    },
    ...Array.from({ length: 36 }, (_, index) => [
      {
        role: "assistant",
        content: [{ type: "output_text", text: "Progress " + index }],
      },
      {
        role: "user",
        content: "Context " + index + ": " + "preserve details ".repeat(160),
      },
    ]).flat(),
    {
      type: "function_call",
      call_id: "lookup-1",
      name: "lookup",
      arguments: '{"query":"KLEE-42"}',
    },
    {
      type: "function_call_output",
      call_id: "lookup-1",
      output: "The complete lookup result.",
    },
    { role: "user", content: "Continue from the lookup." },
  ];
  const reply = await send("/v1/responses", {
    model: "auto/responses",
    input,
    instructions: "Preserve the original task.",
    tools: [
      {
        type: "function",
        name: "lookup",
        parameters: {
          type: "object",
          properties: { query: { type: "string" } },
        },
      },
    ],
    tool_choice: "auto",
  });
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.data.model, "auto/responses");
  assert.equal(reply.data.output[0].content[0].text, "continued from lookup");
  assert.deepEqual(
    calls.map((call) => call.platform),
    ["workbuddy", "trae"],
  );
  const requests = calls.map((call) => ({ ...call.request, model: "same" }));
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[0].messages.length, input.length + 1);
  assert.deepEqual(requests[0].messages[0], {
    role: "developer",
    content: "Preserve the original task.",
  });
  assert.equal(
    requests[0].messages[1].content[0].text,
    "Original task KLEE-42",
  );
  assert.equal(requests[0].messages.at(-4).content, input.at(-4).content);
  assert.deepEqual(requests[0].messages.at(-3).tool_calls, [
    {
      id: "lookup-1",
      type: "function",
      function: { name: "lookup", arguments: '{"query":"KLEE-42"}' },
    },
  ]);
  assert.deepEqual(requests[0].messages.at(-2), {
    role: "tool",
    tool_call_id: "lookup-1",
    content: "The complete lookup result.",
  });
  assert.equal(requests[0].tools[0].function.name, "lookup");
  const records = (await send("/api/gateway/usage")).data.records;
  assert.equal(records.length, 1);
  assert.equal(records[0].attempts, 2);
  assert.equal(records[0].platform, "trae");
  assert.equal(records[0].totalTokens, 11);
  assert.deepEqual(
    records[0].routeAttempts.map((row) => [
      row.platform,
      row.account,
      row.status,
      row.totalTokens,
    ]),
    [
      ["workbuddy", "workbuddy fixture", "failed", null],
      ["trae", "trae fixture", "success", 11],
    ],
  );
});

test("Responses aliases retain their public name and dedicated Codex base rejects other platforms before dispatch", async (t) => {
  const { send, calls } = await setupGateway(t, () => completion(), {
    aliases: { assistant: [models.qoder] },
  });
  const reply = await send("/v1/responses", {
    model: "assistant",
    input: "Hi",
  });
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.data.model, "assistant");
  assert.equal(calls[0].platform, "qoder");
  const rejected = await send("/codex/v1/responses", {
    model: models.trae,
    input: "Hi",
  });
  assert.equal(rejected.status, 400);
  assert.equal(calls.length, 1);
});

test("Responses SSE preserves interleaved tool argument fragments, reasoning, item identities and final usage", async (t) => {
  const text =
    delta({ reasoning_content: "Think carefully." }) +
    delta({
      tool_calls: [
        {
          index: 0,
          id: "call_first",
          type: "function",
          function: { name: "lookup", arguments: '{"q":' },
        },
      ],
    }) +
    delta({
      tool_calls: [
        {
          index: 1,
          id: "call_second",
          type: "function",
          function: { name: "lookup", arguments: '{"q":"second' },
        },
      ],
    }) +
    delta({ tool_calls: [{ index: 0, function: { arguments: '"first"}' } }] }) +
    delta(
      { tool_calls: [{ index: 1, function: { arguments: '"}' } }] },
      "tool_calls",
    ) +
    usageEvent() +
    "data: [DONE]\n\n";
  const bytes = encoder.encode(text);
  const { send, calls } = await setupGateway(
    t,
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            // Split inside JSON tokens and SSE delimiters, independently of tool-call fragments.
            for (let offset = 0; offset < bytes.length; offset += 13)
              controller.enqueue(bytes.slice(offset, offset + 13));
            controller.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      ),
  );
  const reply = await send("/v1/responses", {
    model: models.qoder,
    input: "Lookup both",
    stream: true,
  });
  assert.equal(reply.status, 200, reply.text);
  const frames = events(reply);
  assert.equal(frames[0].type, "response.created");
  assert.deepEqual(frames[0].response.output, []);
  assert.equal(frames.at(-1).type, "response.completed");
  const response = frames.at(-1).response;
  assert.deepEqual(
    response.output.map((item) => item.type),
    ["reasoning", "function_call", "function_call"],
  );
  assert.equal(response.output[0].summary[0].text, "Think carefully.");
  assert.deepEqual(
    response.output
      .filter((item) => item.type === "function_call")
      .map((item) => [item.call_id, item.name, item.arguments]),
    [
      ["call_first", "lookup", '{"q":"first"}'],
      ["call_second", "lookup", '{"q":"second"}'],
    ],
  );
  assert.equal(response.usage.total_tokens, 11);
  for (const [index, item] of response.output.entries()) {
    assert.equal(
      frames.find(
        (frame) =>
          frame.type === "response.output_item.added" &&
          frame.output_index === index,
      ).item.id,
      item.id,
    );
    assert.deepEqual(
      frames.find(
        (frame) =>
          frame.type === "response.output_item.done" &&
          frame.output_index === index,
      ).item,
      item,
    );
    if (item.type === "function_call")
      assert.equal(
        frames
          .filter(
            (frame) =>
              frame.type === "response.function_call_arguments.delta" &&
              frame.item_id === item.id,
          )
          .map((frame) => frame.delta)
          .join(""),
        item.arguments,
      );
  }
  assert.equal(calls.length, 1);
});

test("Responses accepts WorkBuddy tool identity frames before the function arrives", async (t) => {
  const { send, calls } = await setupGateway(t, () =>
    upstreamStream(
      delta({ tool_calls: [{ index: 0, id: "call_wb", type: "function" }] }) +
        delta({
          tool_calls: [
            {
              index: 0,
              id: null,
              type: null,
              function: { name: "lookup", arguments: null },
            },
          ],
        }) +
        delta({ tool_calls: [{ index: 0, function: null }] }) +
        delta({
          tool_calls: [
            {
              index: 0,
              function: { name: null, arguments: '{"query":"fixture"}' },
            },
          ],
        }) +
        delta({}, "tool_calls") +
        usageEvent() +
        "data: [DONE]\n\n",
    ),
  );
  const reply = await send("/v1/responses", {
    model: models.workbuddy,
    input: "Lookup fixture",
    stream: true,
    tools: [
      { type: "function", name: "lookup", parameters: { type: "object" } },
    ],
  });
  assert.equal(reply.status, 200, reply.text);
  const frames = events(reply),
    response = frames.at(-1).response;
  assert.equal(frames.at(-1).type, "response.completed");
  assert.deepEqual(
    response.output.map((item) => [item.call_id, item.name, item.arguments]),
    [["call_wb", "lookup", '{"query":"fixture"}']],
  );
  assert.equal(response.usage.total_tokens, 11);
  assert.equal(calls.length, 1);
  const record = (await send("/api/gateway/usage")).data.records[0];
  assert.equal(record.status, "success");
  assert.equal(record.totalTokens, 11);
});

test("ordinary WorkBuddy replies with null tool fields finish once without prompting a retry", async (t) => {
  const text = "A complete ordinary answer";
  const { send, calls } = await setupGateway(t, (_, body) =>
    body.stream
      ? upstreamStream(
          delta(
            { content: text, tool_calls: null, function_call: null },
            "stop",
          ) +
            usageEvent() +
            "data: [DONE]\n\n",
        )
      : Response.json({
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: text,
                tool_calls: null,
                function_call: null,
              },
              finish_reason: "stop",
            },
          ],
          usage,
        }),
  );
  for (const stream of [false, true]) {
    const before = calls.length,
      reply = await send("/v1/responses", {
        model: models.workbuddy,
        input: "ordinary request",
        stream,
      });
    assert.equal(reply.status, 200, reply.text);
    const response = stream ? events(reply).at(-1).response : reply.data;
    assert.equal(response.status, "completed");
    assert.deepEqual(
      response.output.map((item) => item.type),
      ["message"],
    );
    assert.equal(response.output[0].content[0].text, text);
    assert.equal(calls.length, before + 1);
    if (stream) assert.equal(events(reply).at(-1).type, "response.completed");
  }
  const records = (await send("/api/gateway/usage")).data.records;
  assert.equal(records.length, 2);
  assert.ok(
    records.every((row) => row.status === "success" && row.attempts === 1),
  );
});

test("Responses records a bounded parser failure reason without retaining malformed upstream data", async (t) => {
  const { send } = await setupGateway(t, () =>
    Response.json({
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: null,
            tool_calls: "PRIVATE_UPSTREAM_DATA",
          },
          finish_reason: "stop",
        },
      ],
    }),
  );
  const reply = await send("/v1/responses", {
    model: models.workbuddy,
    input: "parser diagnostic fixture",
  });
  assert.equal(reply.status, 502);
  assert.equal(reply.data.error.code, "invalid_upstream_response");
  const record = (await send("/api/gateway/usage")).data.records[0];
  assert.equal(record.errorMessage, "平台工具调用过多或格式无效");
  assert.equal(record.errorMessage.includes("PRIVATE_UPSTREAM_DATA"), false);
  assert.ok(record.errorMessage.length <= 240);
});

for (const platform of ["workbuddy", "trae"])
  test(`${platform} Responses accepts nullable reasoning and empty legacy tool placeholders`, async (t) => {
    const { send, calls } = await setupGateway(t, (_, body) =>
      body.stream
        ? upstreamStream(
            delta(
              {
                content: "Complete answer",
                function_call: { name: "", arguments: "" },
              },
              "stop",
            ) +
              usageEvent() +
              "data: [DONE]\n\n",
          )
        : Response.json({
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: "Complete answer",
                  function_call: {},
                },
                finish_reason: "stop",
              },
            ],
            usage,
          }),
    );
    for (const reasoning of [null, { effort: null, generate_summary: "auto" }])
      for (const stream of [false, true]) {
        const before = calls.length,
          reply = await send("/v1/responses", {
            model: models[platform],
            input: "compatibility fixture",
            reasoning,
            stream,
          });
        assert.equal(reply.status, 200, reply.text);
        const result = stream ? events(reply).at(-1).response : reply.data;
        assert.equal(result.status, "completed");
        assert.deepEqual(
          result.output.map((item) => item.type),
          ["message"],
        );
        assert.equal(calls.length, before + 1);
        assert.equal(calls.at(-1).platform, platform);
        assert.equal(
          calls.at(-1).request.reasoning?.summary,
          reasoning?.generate_summary,
        );
      }
  });

test("rejected Responses reasoning is logged as field types without request contents or model dispatch", async (t) => {
  const { send, calls } = await setupGateway(t),
    secret = "PRIVATE_REASONING_AND_PROMPT";
  const rejected = await send("/v1/responses", {
    model: models.trae,
    input: secret,
    reasoning: { unsupported_control: secret },
  });
  assert.equal(rejected.status, 400);
  assert.equal(calls.length, 0);
  const record = (await send("/api/gateway/usage")).data.records[0];
  assert.equal(record.platform, null);
  assert.equal(record.stage, "request_validation");
  assert.equal(record.attempts, 0);
  assert.deepEqual(record.reasoningDetails, {
    type: "object",
    fields: [{ name: "unsupported_control", type: "string" }],
  });
  assert.equal(record.hasConversation, undefined);
  assert.equal(record.inputTokens, null);
  assert.equal(JSON.stringify(record).includes(secret), false);
});

test("Responses reports a token-limited upstream response as incomplete in JSON and SSE", async (t) => {
  const { send } = await setupGateway(t, (_, body) =>
    body.stream
      ? upstreamStream(
          delta({ content: "truncated" }, "length") +
            usageEvent() +
            "data: [DONE]\n\n",
        )
      : Response.json({
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "truncated" },
              finish_reason: "length",
            },
          ],
          usage,
        }),
  );
  for (const stream of [false, true]) {
    const reply = await send("/v1/responses", {
      model: models.trae,
      input: "Hi",
      stream,
    });
    assert.equal(reply.status, 200, reply.text);
    const frames = stream ? events(reply) : null;
    const response = stream ? frames.at(-1).response : reply.data;
    assert.equal(response.status, "incomplete");
    assert.deepEqual(response.incomplete_details, {
      reason: "max_output_tokens",
    });
    assert.equal(response.output[0].content[0].text, "truncated");
    assert.equal(response.usage.total_tokens, 11);
    if (frames) assert.equal(frames.at(-1).type, "response.incomplete");
  }
});

test("Responses failure after first output emits typed failure and never retries the automatic group", async (t) => {
  const { send, calls } = await setupGateway(t, () =>
    upstreamStream(
      delta({ content: "partial answer" }) +
        'data: {"error":{"code":"fixture_failure"}}\n\n',
    ),
  );
  await createGroup(send);
  const reply = await send("/v1/responses", {
    model: "auto/responses",
    input: "Hi",
    stream: true,
  });
  assert.equal(reply.status, 200, reply.text);
  const frames = events(reply);
  assert.ok(
    frames.some(
      (frame) =>
        frame.type === "response.output_text.delta" &&
        frame.delta === "partial answer",
    ),
  );
  assert.equal(frames.at(-1).type, "response.failed");
  assert.equal(frames.at(-1).response.status, "failed");
  assert.ok(frames.at(-1).response.error.code);
  assert.ok(!frames.some((frame) => frame.type === "response.completed"));
  assert.equal(calls.length, 1);
  const record = (await send("/api/gateway/usage")).data.records[0];
  assert.equal(record.status, "failed");
  assert.equal(record.routeAttempts.length, 1);
  assert.equal(record.routeAttempts[0].status, "failed");
});

test("an unfinished anonymous tool fragment permits automatic Responses fallback before public events begin", async (t) => {
  const { send, calls } = await setupGateway(t, () =>
    calls.length === 1
      ? upstreamStream(
          delta({
            tool_calls: [{ index: 0, function: { arguments: '{"x":' } }],
          }),
        )
      : completion("after failed tool fragment"),
  );
  await createGroup(send);
  const reply = await send("/v1/responses", {
    model: "auto/responses",
    input: "Hi",
    stream: true,
  });
  assert.equal(reply.status, 200, reply.text);
  assert.match(reply.text, /after failed tool fragment/);
  assert.doesNotMatch(reply.text, /function_call|response\.failed/);
  assert.equal(calls.length, 2);
  const record = (await send("/api/gateway/usage")).data.records[0];
  assert.equal(record.status, "success");
  assert.equal(record.attempts, 2);
  assert.equal(record.routeAttempts.length, 2);
  assert.equal(record.stages[0].toolIssue, "stream_interrupted");
  assert.equal(record.routeAttempts[0].status, "failed");
  assert.equal(record.routeAttempts[0].platform, "workbuddy");
  const next = await send("/v1/responses", {
    model: models.workbuddy,
    input: "after release",
  });
  assert.equal(next.status, 200, next.text);
  assert.equal(
    next.data.output[0].content[0].text,
    "after failed tool fragment",
  );
  assert.deepEqual(
    next.data.output.map((item) => item.type),
    ["message"],
  );
  assert.deepEqual(
    calls.map((call) => call.platform),
    ["workbuddy", "trae", "workbuddy"],
  );
});

for (const format of ["JSON", "SSE"])
  test(`direct Responses converts malformed ${format} tools after valid text into a typed stream failure`, async (t) => {
    const base = await mkdtemp(join(tmpdir(), "klee-responses-direct-tools-"));
    let calls = 0;
    const service = await createService({
      base,
      platform: "trae",
      protectKey: false,
      callback: false,
      adapter: {
        normalize: (value) => value,
        chat: async () => {
          calls++;
          if (format === "SSE")
            return upstreamStream(
              delta({ content: "valid text before malformed tool" }) +
                delta({
                  tool_calls: [{ index: 0, function: { arguments: '{"x":' } }],
                }) +
                delta({}, "tool_calls") +
                "data: [DONE]\n\n",
            );
          return Response.json({
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: "valid text before malformed tool",
                  tool_calls: [
                    { type: "function", function: { arguments: '{"x":' } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage,
          });
        },
      },
    });
    await service.store.save(
      { uid: "selected-fixture", accessToken: "fixture", region: "cn" },
      true,
    );
    await new Promise((resolve) =>
      service.server.listen(0, "127.0.0.1", resolve),
    );
    t.after(async () => {
      await service.close();
      await rm(base, { recursive: true, force: true });
    });
    const send = client(
      service,
      "127.0.0.1:" + service.config.ports.trae,
      service.store.apiKey,
    );
    const reply = await send("/v1/responses", {
      model: "solo",
      input: "Hi",
      stream: true,
    });
    assert.equal(reply.status, 200, reply.text);
    const frames = events(reply);
    assert.ok(
      frames.some(
        (frame) =>
          frame.type === "response.output_text.delta" &&
          frame.delta === "valid text before malformed tool",
      ),
    );
    assert.equal(frames.at(-1).type, "response.failed");
    assert.equal(frames.at(-1).response.status, "failed");
    assert.ok(frames.at(-1).response.error.code);
    assert.ok(!frames.some((frame) => frame.type === "response.completed"));
    assert.equal(calls, 1);
  });

test("Responses rejects authentication, unknown models and stateful options without account dispatch", async (t) => {
  const { send, calls } = await setupGateway(t);
  const body = { model: models.trae, input: "Hi" };
  assert.equal(
    (await send("/v1/responses", body, { token: "wrong" })).status,
    401,
  );
  for (const extra of [
    { store: true },
    { previous_response_id: "resp_existing" },
    { background: true },
    { conversation: "conv_existing" },
    { tools: [{ type: "web_search" }] },
  ]) {
    const reply = await send("/v1/responses", { ...body, ...extra });
    assert.equal(reply.status, 400, reply.text);
    assert.ok(reply.data.error.code);
  }
  assert.equal(
    (await send("/v1/responses", { ...body, model: "missing-model" })).status,
    404,
  );
  assert.equal(calls.length, 0);
});

test(
  "Responses cancellation cancels the upstream reader, releases the account and shares chat concurrency slots",
  { timeout: 10000 },
  async (t) => {
    let canceled;
    const upstreamCanceled = new Promise((resolve) => {
      canceled = resolve;
    });
    const controllers = new Set();
    let hold = true;
    const { service, send } = await setupGateway(
      t,
      () =>
        hold
          ? new Response(
              new ReadableStream({
                start(controller) {
                  controllers.add(controller);
                  controller.enqueue(
                    encoder.encode(delta({ content: "started" })),
                  );
                },
                cancel() {
                  canceled();
                },
              }),
              { headers: { "Content-Type": "text/event-stream" } },
            )
          : completion(),
      { chatConcurrency: 3 },
    );
    const open = () =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: service.server.address().port,
            path: "/v1/responses",
            method: "POST",
            headers: {
              Host: "127.0.0.1:18887",
              Authorization: "Bearer " + key,
              "Content-Type": "application/json",
            },
          },
          (res) => {
            let text = "";
            const ended = new Promise((done) => {
              res.on("end", done);
              res.on("close", done);
            });
            res.on("data", (chunk) => {
              text += chunk;
              if (text.includes("response.output_text.delta"))
                resolve({ req, ended });
            });
          },
        );
        req.on("error", (error) => {
          if (error.code !== "ECONNRESET") reject(error);
        });
        req.end(
          JSON.stringify({ model: models.trae, input: "Hi", stream: true }),
        );
      });
    const first = await open();
    first.req.destroy();
    await upstreamCanceled;
    await first.ended;
    const active = await Promise.all([open(), open(), open()]);
    const rejected = await send("/v1/chat/completions", {
      model: models.trae,
      messages: [{ role: "user", content: "Hi" }],
    });
    assert.equal(rejected.status, 429);
    assert.equal(rejected.data.error.code, "concurrency_limit");
    hold = false;
    for (const controller of controllers) {
      try {
        controller.enqueue(
          encoder.encode(delta({}, "stop") + "data: [DONE]\n\n"),
        );
        controller.close();
      } catch {}
    }
    await Promise.all(active.map((item) => item.ended));
    assert.equal(
      (
        await send("/v1/responses", {
          model: models.trae,
          input: "after release",
        })
      ).status,
      200,
    );
  },
);

for (const platform of Object.keys(models))
  test(
    `${platform} direct Responses and chat use the service key and selected account`,
    { timeout: 10000 },
    async (t) => {
      const base = await mkdtemp(join(tmpdir(), "klee-responses-direct-"));
      const calls = [];
      let cancel;
      const canceled = new Promise((resolve) => {
        cancel = resolve;
      });
      const service = await createService({
        base,
        platform,
        protectKey: false,
        callback: false,
        adapter: {
          normalize: (value) => value,
          models: async () => [{ id: upstreamModels[platform] }],
          quota: async () => ({ remaining: 100 }),
          chat: async (account, body, { signal, responses }) => {
            calls.push({ uid: account.uid, body, responses });
            if (body.messages.at(-1).content === "cancel fixture") {
              signal.addEventListener("abort", cancel, { once: true });
              return new Response(
                new ReadableStream({
                  start(controller) {
                    controller.enqueue(
                      encoder.encode(delta({ content: "started" })),
                    );
                  },
                  cancel() {
                    cancel();
                  },
                }),
                { headers: { "Content-Type": "text/event-stream" } },
              );
            }
            if (body.messages.at(-1).content === "fail fixture")
              return Response.json(
                { error: { message: "private upstream detail" } },
                { status: 503 },
              );
            return body.stream
              ? upstreamStream(
                  delta({ content: "fixture answer" }, "stop") +
                    usageEvent() +
                    "data: [DONE]\n\n",
                )
              : completion();
          },
        },
      });
      await service.store.save(
        { uid: platform + "-selected", accessToken: "fixture", region: "cn" },
        true,
      );
      await service.store.save(
        {
          uid: platform + "-other",
          accessToken: "other-fixture",
          region: "cn",
        },
        false,
      );
      await new Promise((resolve) =>
        service.server.listen(0, "127.0.0.1", resolve),
      );
      t.after(async () => {
        await service.close();
        await rm(base, { recursive: true, force: true });
      });
      const send = client(
        service,
        "127.0.0.1:" + service.config.ports[platform],
        service.store.apiKey,
      );
      for (const path of ["/v1/chat/completions", "/v1/responses"]) {
        const body = path.endsWith("responses")
          ? { model: upstreamModels[platform], input: "Hi", store: false }
          : {
              model: upstreamModels[platform],
              messages: [{ role: "user", content: "Hi" }],
            };
        assert.equal((await send(path, body, { token: key })).status, 401);
        for (const stream of [false, true]) {
          const reply = await send(path, { ...body, stream });
          assert.equal(reply.status, 200, reply.text);
          if (path.endsWith("responses")) {
            const response = stream
              ? events(reply).at(-1).response
              : reply.data;
            assert.equal(response.output[0].content[0].text, "fixture answer");
            assert.equal(response.usage.total_tokens, 11);
          } else if (stream) assert.match(reply.text, /\[DONE\]/);
          else
            assert.equal(
              reply.data.choices[0].message.content,
              "fixture answer",
            );
          assert.equal(calls.at(-1).uid, platform + "-selected");
          assert.equal(calls.at(-1).responses, platform === "workbuddy" && path.endsWith("responses"));
        }
      }
      assert.equal(calls.length, 4);
      const invalid = await send("/v1/responses", {
        model: upstreamModels[platform],
        input: "Hi",
        store: true,
      });
      assert.equal(invalid.status, 400);
      assert.equal(calls.length, 4);
      const failed = await send("/v1/responses", {
        model: upstreamModels[platform],
        input: "fail fixture",
      });
      assert.equal(failed.status, 503);
      assert.doesNotMatch(failed.text, /private upstream detail/);
      await new Promise((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: service.server.address().port,
            path: "/v1/responses",
            method: "POST",
            headers: {
              Host: "127.0.0.1:" + service.config.ports[platform],
              Authorization: "Bearer " + service.store.apiKey,
              "Content-Type": "application/json",
            },
          },
          (res) => {
            let text = "";
            res.on("data", (chunk) => {
              text += chunk;
              if (text.includes("response.output_text.delta")) {
                req.destroy();
                resolve();
              }
            });
          },
        );
        req.on("error", (error) => {
          if (error.code !== "ECONNRESET") reject(error);
        });
        req.end(
          JSON.stringify({
            model: upstreamModels[platform],
            input: "cancel fixture",
            stream: true,
          }),
        );
      });
      await canceled;
      assert.equal(
        (
          await send("/v1/responses", {
            model: upstreamModels[platform],
            input: "after cancellation",
          })
        ).status,
        200,
      );
      assert.ok(calls.every((call) => call.uid === platform + "-selected"));
    },
  );
