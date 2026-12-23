import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  responsesRequest,
  createResponsesOutput,
} from "../klee-api/app/responses.mjs";
import { codexResponsesRequest } from "../klee-api/app/codex-responses.mjs";
import { ApiError } from "../klee-api/app/http.mjs";

class Response extends EventEmitter {
  headersSent = false;
  destroyed = false;
  writableEnded = false;
  chunks = [];
  writeHead(status, headers) {
    this.status = status;
    this.headers = headers;
    this.headersSent = true;
  }
  write(value) {
    this.chunks.push(value);
    return true;
  }
  end() {
    this.writableEnded = true;
  }
  get body() {
    return this.chunks.join("");
  }
  get events() {
    return this.body
      .split("\n\n")
      .filter(Boolean)
      .map((frame) => JSON.parse(frame.split("\ndata: ")[1]));
  }
}
const chunk = (delta, finishReason = null) => ({
  choices: [{ index: 0, delta, finish_reason: finishReason }],
});

test("generic Responses maps stateless history, images, tools and generation controls", () => {
  const image = "data:image/png;base64,fixture";
  const request = responsesRequest({
    model: "Klee/test",
    instructions: "Help",
    stream: true,
    store: false,
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: "Describe" },
          { type: "input_image", image_url: image, detail: "low" },
        ],
      },
      {
        type: "function_call",
        call_id: "c1",
        name: "lookup",
        arguments: '{"query":"one"}',
      },
      {
        type: "function_call",
        call_id: "c2",
        name: "lookup",
        arguments: '{"query":"two"}',
      },
      { type: "function_call_output", call_id: "c1", output: "one" },
      { type: "function_call_output", call_id: "c2", output: "two" },
    ],
    tools: [
      { type: "function", name: "lookup", parameters: { type: "object" } },
    ],
    tool_choice: { type: "function", name: "lookup" },
    reasoning: { effort: "high" },
    max_output_tokens: 120,
    temperature: 0,
    top_p: 1,
    parallel_tool_calls: false,
    text: {
      format: {
        type: "json_schema",
        name: "answer",
        schema: { type: "object" },
        strict: true,
      },
    },
  });
  assert.equal(request.messages[0].role, "developer");
  assert.deepEqual(request.messages[1].content[1], {
    type: "image_url",
    image_url: { url: image, detail: "low" },
  });
  assert.deepEqual(
    request.messages[2].tool_calls.map((call) => call.id),
    ["c1", "c2"],
  );
  assert.deepEqual(
    request.messages.slice(3).map((message) => message.tool_call_id),
    ["c1", "c2"],
  );
  assert.equal(request.reasoning_effort, "high");
  assert.equal(request.reasoning, undefined);
  assert.equal(request.max_tokens, 120);
  assert.equal(request.max_output_tokens, undefined);
  assert.equal(request.temperature, 0);
  assert.equal(request.top_p, 1);
  assert.equal(request.parallel_tool_calls, false);
  assert.deepEqual(request.tool_choice, {
    type: "function",
    function: { name: "lookup" },
  });
  assert.equal(request.response_format.json_schema.strict, true);
  assert.deepEqual(
    codexResponsesRequest({
      model: "Klee/test",
      input: "hello",
      max_output_tokens: 120,
    }),
    codexResponsesRequest({ model: "Klee/test", input: "hello" }),
  );
});

test("generic request rejects unsupported state and invalid fields before upstream work", () => {
  const base = { model: "auto/general", input: "Hello" };
  assert.deepEqual(
    responsesRequest({ ...base, include: ["reasoning.encrypted_content"] }),
    responsesRequest(base),
  );
  for (const extra of [
    { store: true },
    { previous_response_id: "resp_old" },
    { background: true },
    { include: ["unsupported"] },
    { tools: [{ type: "web_search" }] },
    { tool_choice: { type: "file_search" } },
    { parallel_tool_calls: "true" },
    { max_output_tokens: 0 },
    { max_output_tokens: -1 },
    { max_output_tokens: 1.5 },
    { max_output_tokens: Number.MAX_SAFE_INTEGER + 1 },
    { temperature: NaN },
    { top_p: 2 },
    { stream: 1 },
    { reasoning: { effort: "invalid effort" } },
    { input: [{ role: "root", content: "x" }] },
    {
      input: [
        { role: "user", content: [{ type: "input_file", file_id: "f" }] },
      ],
    },
    {
      input: [
        { type: "function_call", call_id: "c", name: "f", arguments: {} },
      ],
    },
    {
      input: [{ type: "reasoning", summary: [], encrypted_content: "opaque" }],
    },
  ])
    assert.throws(() => responsesRequest({ ...base, ...extra }), {
      code: "invalid_request",
      status: 400,
    });
});

test("reasoning controls retain provider-specific effort and requested summary", () => {
  const request = responsesRequest({
    model: "Klee/test",
    input: "Hello",
    reasoning: { effort: "provider_high", summary: "concise" },
  });
  assert.equal(request.reasoning_effort, "provider_high");
  assert.deepEqual(request.reasoning, {
    effort: "provider_high",
    summary: "concise",
  });
});

test("tool replay rejects missing, duplicate and mismatched call results before dispatch", () => {
  const call = {
      type: "function_call",
      call_id: "c",
      name: "lookup",
      arguments: "{}",
    },
    result = { type: "function_call_output", call_id: "c", output: "answer" };
  for (const input of [
    [result],
    [call],
    [call, call, result],
    [call, result, result],
    [call, { ...result, call_id: "unknown" }],
    [call, { role: "user", content: "continue" }, result],
  ]) {
    assert.throws(() => responsesRequest({ model: "test", input }), {
      code: "invalid_request",
      status: 400,
    });
  }
  assert.equal(
    responsesRequest({
      model: "test",
      input: [call, result, { role: "user", content: "continue" }],
    }).messages.length,
    3,
  );
});

test("whole Chat JSON becomes Responses JSON with refusal and complete usage, retaining zero", async () => {
  const res = new Response(),
    output = createResponsesOutput(res, { model: "business-alias" });
  await output.observe({
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: null, refusal: "Cannot help" },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: 0,
      completion_tokens: 3,
      total_tokens: 3,
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 0 },
    },
  });
  assert.equal(res.headersSent, false);
  const result = await output.finish();
  assert.equal(result.model, "business-alias");
  assert.equal(result.status, "completed");
  assert.deepEqual(result.output[0].content, [
    { type: "refusal", refusal: "Cannot help" },
  ]);
  assert.deepEqual(result.usage, {
    input_tokens: 0,
    output_tokens: 3,
    total_tokens: 3,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 },
  });
  assert.deepEqual(JSON.parse(res.body), result);
  assert.equal(res.writableEnded, true);
  assert.deepEqual(
    responsesRequest({ model: "business-alias", input: result.output })
      .messages,
    [{ role: "assistant", content: null, refusal: "Cannot help" }],
  );
});

for (const field of ["tool_calls", "function_call"])
  test(`nullable ${field} means no tools in ordinary Chat messages and deltas`, async () => {
    for (const stream of [false, true]) {
      const res = new Response(),
        output = createResponsesOutput(res, { model: "Klee/flash", stream });
      const message = {
        role: "assistant",
        content: "Ordinary text answer",
        [field]: null,
      };
      await output.observe(
        stream
          ? chunk(message, "stop")
          : { choices: [{ index: 0, message, finish_reason: "stop" }] },
      );
      await output.observe({
        choices: [],
        usage: {
          prompt_tokens: 25511,
          completion_tokens: 29,
          total_tokens: 25540,
        },
      });
      const result = await output.finish();
      assert.equal(result.status, "completed");
      assert.deepEqual(
        result.output.map((item) => item.type),
        ["message"],
      );
      assert.equal(result.output[0].content[0].text, "Ordinary text answer");
      assert.equal(result.usage.input_tokens, 25511);
      if (stream) {
        assert.equal(res.events.at(-1).type, "response.completed");
        assert.equal(
          res.events.some((event) => event.type === "response.failed"),
          false,
        );
      }
    }
  });

test("a nullable message field does not turn streaming delta arguments into whole-message snapshots", async () => {
  const res = new Response(),
    output = createResponsesOutput(res, { model: "test", stream: true });
  const frame = (tool) => ({
    choices: [
      {
        index: 0,
        message: null,
        delta: { tool_calls: [{ index: 0, ...tool }] },
        finish_reason: null,
      },
    ],
  });
  await output.observe(
    frame({
      id: "call_delta",
      type: "function",
      function: { name: "lookup", arguments: '{"q":' },
    }),
  );
  await output.observe(frame({ function: { arguments: '"value"}' } }));
  const result = await output.finish();
  assert.equal(result.output[0].arguments, '{"q":"value"}');
});

test("empty legacy function_call placeholders do not create phantom tools on text-only replies", async () => {
  for (const legacy of [
    {},
    { name: "", arguments: "" },
    { name: null, arguments: null },
  ])
    for (const stream of [false, true]) {
      const res = new Response(),
        output = createResponsesOutput(res, { model: "Klee/flash", stream });
      const message = {
        role: "assistant",
        content: "Ordinary answer",
        function_call: legacy,
      };
      await output.observe(
        stream
          ? chunk(message, "stop")
          : { choices: [{ index: 0, message, finish_reason: "stop" }] },
      );
      const result = await output.finish();
      assert.equal(result.status, "completed");
      assert.deepEqual(
        result.output.map((item) => item.type),
        ["message"],
      );
      assert.equal(result.output[0].content[0].text, "Ordinary answer");
    }
});

test("a declared tool finish and an incomplete real legacy call still fail instead of pretending completion", async () => {
  for (const legacy of [{}, { name: "", arguments: '{"x":1}' }]) {
    const output = createResponsesOutput(new Response(), {
      model: "test",
      stream: true,
    });
    await output.observe(
      chunk({ content: "Partial", function_call: legacy }, "function_call"),
    );
    await assert.rejects(output.finish(), {
      code: "invalid_upstream_response",
    });
  }
});

test("Responses reasoning accepts null defaults and normalizes the deprecated summary alias", () => {
  const base = { model: "Klee/flash", input: "Hello" };
  for (const reasoning of [
    null,
    { effort: null, summary: null },
    { effort: null, summary: null, generate_summary: null },
  ]) {
    const request = responsesRequest({ ...base, reasoning });
    assert.equal(request.reasoning_effort, undefined);
    assert.equal(request.reasoning, undefined);
  }
  const mapped = responsesRequest({
    ...base,
    reasoning: { effort: "high", generate_summary: "auto" },
  });
  assert.equal(mapped.reasoning_effort, "high");
  assert.deepEqual(mapped.reasoning, { effort: "high", summary: "auto" });
  assert.throws(
    () =>
      responsesRequest({
        ...base,
        reasoning: { summary: "concise", generate_summary: "detailed" },
      }),
    { code: "invalid_request" },
  );
});

test("stream starts at content, preserves indexed parallel fragments and emits typed completion", async () => {
  const res = new Response(),
    output = createResponsesOutput(res, { model: "Klee/test", stream: true });
  await output.observe(chunk({ role: "assistant" }));
  await output.observe({
    choices: [],
    usage: { prompt_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } },
  });
  assert.equal(res.headersSent, false);
  await output.observe(
    chunk({
      tool_calls: [
        {
          index: 1,
          id: "call_two",
          type: "function",
          function: { name: "search", arguments: '{"q":' },
        },
        {
          index: 0,
          id: "call_one",
          type: "function",
          function: { name: "weather", arguments: '{"city":' },
        },
      ],
    }),
  );
  assert.equal(res.headersSent, true);
  assert.equal(
    res.events.filter(
      (event) => event.type === "response.function_call_arguments.delta",
    ).length,
    2,
  );
  await output.observe(
    chunk({
      tool_calls: [
        { index: 0, function: { arguments: '"Tokyo"}' } },
        { index: 1, function: { arguments: '"news"}' } },
      ],
    }),
  );
  await output.observe(chunk({ reasoning_content: "Thinking" }));
  await output.observe(chunk({ content: "Result" }));
  await output.observe(chunk({}, "tool_calls"));
  await output.observe({
    choices: [],
    usage: {
      completion_tokens: 7,
      total_tokens: 7,
      completion_tokens_details: { reasoning_tokens: 0 },
    },
  });
  const completed = await output.finish(),
    events = res.events;
  assert.equal(events[0].type, "response.created");
  assert.equal(events.at(-1).type, "response.completed");
  assert.deepEqual(
    events.map((event) => event.sequence_number),
    events.map((_, index) => index),
  );
  const calls = completed.output.filter(
    (item) => item.type === "function_call",
  );
  assert.deepEqual(
    calls.map((call) => [call.call_id, call.arguments]),
    [
      ["call_two", '{"q":"news"}'],
      ["call_one", '{"city":"Tokyo"}'],
    ],
  );
  for (const item of completed.output) {
    const added = events.find(
      (event) =>
        event.type === "response.output_item.added" &&
        event.item.id === item.id,
    );
    const done = events.find(
      (event) =>
        event.type === "response.output_item.done" && event.item.id === item.id,
    );
    assert.equal(added.output_index, done.output_index);
    assert.deepEqual(done.item, item);
  }
  assert.deepEqual(completed.usage, {
    input_tokens: 0,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 7,
    total_tokens: 7,
    output_tokens_details: { reasoning_tokens: 0 },
  });
  assert.equal(res.body.includes("[DONE]"), false);
  assert.equal(res.body.includes("chat.completion"), false);
});

test("tool names and arguments can arrive over multiple indexed chunks", async () => {
  const res = new Response(),
    output = createResponsesOutput(res, { model: "test", stream: true });
  await output.observe(
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"a":' } }] }),
  );
  assert.equal(res.headersSent, false);
  await output.observe(
    chunk({
      tool_calls: [{ index: 0, id: "call_1", function: { name: "look" } }],
    }),
  );
  await output.observe(
    chunk({
      tool_calls: [{ index: 0, function: { name: "up", arguments: "1}" } }],
    }),
  );
  const result = await output.finish();
  assert.equal(result.output[0].name, "lookup");
  assert.equal(result.output[0].arguments, '{"a":1}');
  assert.deepEqual(
    res.events
      .filter(
        (event) => event.type === "response.function_call_arguments.delta",
      )
      .map((event) => event.delta),
    ['{"a":', "1}"],
  );
});

test("streaming tool identity may precede function data and nullable optional delta fields", async () => {
  const res = new Response(),
    output = createResponsesOutput(res, { model: "Klee/flash", stream: true });
  await output.observe(
    chunk({
      tool_calls: [{ index: 0, id: "call_metadata", type: "function" }],
    }),
  );
  assert.equal(res.headersSent, false);
  await output.observe(
    chunk({
      tool_calls: [
        {
          index: 0,
          id: null,
          type: null,
          function: { name: "lookup", arguments: null },
        },
      ],
    }),
  );
  await output.observe(chunk({ tool_calls: [{ index: 0, function: null }] }));
  await output.observe(
    chunk({
      tool_calls: [
        {
          index: 0,
          function: { name: null, arguments: '{"query":"fixture"}' },
        },
      ],
    }),
  );
  await output.observe(chunk({}, "tool_calls"));
  const result = await output.finish();
  assert.deepEqual(
    result.output.map((item) => [item.call_id, item.name, item.arguments]),
    [["call_metadata", "lookup", '{"query":"fixture"}']],
  );
  assert.equal(res.events.at(-1).type, "response.completed");
});

test("metadata-only tool deltas never conceal malformed complete tools or unsupported tool types", async () => {
  for (const value of [
    { type: "custom", function: {} },
    { type: "function", function: [] },
    { type: "function", function: "invalid" },
  ]) {
    const output = createResponsesOutput(new Response(), { model: "test" });
    await assert.rejects(
      output.observe(chunk({ tool_calls: [{ index: 0, ...value }] })),
      { code: "invalid_upstream_response" },
    );
  }
  for (const value of [
    { id: "call_missing", type: "function" },
    { id: "call_null", type: "function", function: null },
  ]) {
    const output = createResponsesOutput(new Response(), { model: "test" });
    await assert.rejects(
      output.observe({
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: null, tool_calls: [value] },
            finish_reason: "tool_calls",
          },
        ],
      }),
      { code: "invalid_upstream_response" },
    );
  }
});

test("repeated tool identity is stable and a changed call ID is rejected", async () => {
  const res = new Response(),
    output = createResponsesOutput(res, { model: "test", stream: true });
  await output.observe(
    chunk({
      tool_calls: [
        {
          index: 0,
          id: "call_1",
          function: { name: "lookup", arguments: "{" },
        },
      ],
    }),
  );
  await output.observe(
    chunk({
      tool_calls: [
        {
          index: 0,
          id: "call_1",
          function: { name: "lookup", arguments: "}" },
        },
      ],
    }),
  );
  const result = await output.finish();
  assert.equal(result.output[0].call_id, "call_1");
  assert.equal(result.output[0].name, "lookup");
  assert.equal(result.output[0].arguments, "{}");
  const other = createResponsesOutput(new Response(), { model: "test" });
  await other.observe(
    chunk({
      tool_calls: [{ index: 0, id: "call_1", function: { name: "lookup" } }],
    }),
  );
  await assert.rejects(
    other.observe(
      chunk({
        tool_calls: [{ index: 0, id: "call_2", function: { arguments: "{}" } }],
      }),
    ),
    { code: "invalid_upstream_response" },
  );
});

test("length and content filtering yield honest incomplete Responses; refusal uses refusal events", async () => {
  for (const [reason, expected] of [
    ["length", "max_output_tokens"],
    ["content_filter", "content_filter"],
  ]) {
    const res = new Response(),
      output = createResponsesOutput(res, { model: "test", stream: true });
    await output.observe(
      chunk({ content: "Partial", refusal: "Policy" }, reason),
    );
    const response = await output.finish();
    assert.equal(response.status, "incomplete");
    assert.deepEqual(response.incomplete_details, { reason: expected });
    assert.equal(response.output[0].status, "incomplete");
    assert.equal(res.events.at(-1).type, "response.incomplete");
    assert.equal(
      res.events.some(
        (event) =>
          event.type === "response.refusal.delta" && event.delta === "Policy",
      ),
      true,
    );
    assert.equal(
      res.events.some(
        (event) =>
          event.type === "response.refusal.done" && event.refusal === "Policy",
      ),
      true,
    );
  }
});

test("fail preserves HTTP error before stream start and sanitizes unexpected errors after content", async () => {
  const pending = new Response(),
    before = createResponsesOutput(pending, { model: "test", stream: true });
  const error = new ApiError("平台请求失败", 502, "fixture_failure");
  await before.observe(chunk({ role: "assistant" }));
  await assert.rejects(before.fail(error), error);
  assert.equal(pending.headersSent, false);
  const res = new Response(),
    output = createResponsesOutput(res, { model: "test", stream: true });
  await output.observe(chunk({ content: "Partial" }));
  await output.fail(new Error("secret upstream token"));
  assert.equal(res.events.at(-1).type, "response.failed");
  assert.deepEqual(res.events.at(-1).response.error, {
    code: "upstream_chat_error",
    message: "Klee 暂时无法完成请求",
  });
  assert.equal(res.body.includes("secret"), false);
  assert.equal(res.writableEnded, true);
});

test("upstream timeout still sends typed failure to a connected Responses stream", async () => {
  const res = new Response(),
    controller = new AbortController(),
    output = createResponsesOutput(res, {
      model: "test",
      stream: true,
      signal: controller.signal,
    });
  await output.observe(chunk({ content: "Partial" }));
  const timeout = new ApiError("请求超时", 504, "upstream_timeout");
  controller.abort(timeout);
  await output.fail(timeout);
  assert.equal(res.events.at(-1).type, "response.failed");
  assert.equal(res.events.at(-1).response.error.code, "upstream_timeout");
  assert.equal(res.writableEnded, true);
  assert.equal(res.body.includes("chat.completion"), false);
});

test("output limits and incomplete tool identities reject bounded invalid upstream data", async () => {
  for (const delta of [
    { content: "x".repeat(16 * 1024 * 1024 + 1) },
    { tool_calls: [{ index: 128, id: "c", function: { name: "f" } }] },
    {
      tool_calls: [
        { index: 0, id: "c", function: { name: "f", arguments: {} } },
      ],
    },
  ]) {
    const res = new Response(),
      output = createResponsesOutput(res, { model: "test", stream: true });
    await assert.rejects(output.observe(chunk(delta)), {
      code: "invalid_upstream_response",
    });
    assert.equal(res.headersSent, false);
  }
  const res = new Response(),
    output = createResponsesOutput(res, { model: "test", stream: true });
  await output.observe(
    chunk({ tool_calls: [{ index: 0, function: { arguments: "{}" } }] }),
  );
  await assert.rejects(output.finish(), { code: "invalid_upstream_response" });
  assert.equal(res.headersSent, false);
});

test("backpressure waits for drain and removes abort, close and error listeners", async () => {
  const res = new Response(),
    controller = new AbortController();
  let first = true;
  res.write = function (value) {
    this.chunks.push(value);
    if (first) {
      first = false;
      return false;
    }
    return true;
  };
  const output = createResponsesOutput(res, {
    model: "test",
    stream: true,
    signal: controller.signal,
  });
  let settled = false;
  const pending = output.observe(chunk({ content: "Hello" })).then(() => {
    settled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(res.listenerCount("drain"), 1);
  res.emit("drain");
  await pending;
  for (const event of ["drain", "close", "error"])
    assert.equal(res.listenerCount(event), 0);
  await output.finish();
});

test("cancellation while blocked rejects immediately and leaves no pending listeners", async () => {
  const res = new Response(),
    controller = new AbortController();
  res.write = () => false;
  const output = createResponsesOutput(res, {
    model: "test",
    stream: true,
    signal: controller.signal,
  });
  const pending = output.observe(chunk({ content: "Hello" }));
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, { status: 499, code: "request_canceled" });
  for (const event of ["drain", "close", "error"])
    assert.equal(res.listenerCount(event), 0);
});
