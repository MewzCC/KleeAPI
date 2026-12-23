import { normalizeResponses, toolNamespaces } from "./responses-compat.mjs";
import { randomUUID } from "node:crypto";
import { ApiError } from "./http.mjs";
import { clientError } from "./public-api.mjs";

const maxOutputBytes = 16 * 1024 * 1024,
  maxTools = 128,
  maxFragments = 100000;
const record = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const bad = (message) => new ApiError(message, 400, "invalid_request");
const upstream = (message) =>
  new ApiError(message, 502, "invalid_upstream_response");
function fields(value, allowed, label) {
  if (
    !record(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  )
    throw bad(`${label} 含不支持的字段或格式`);
}
function text(value, label, { empty = true } = {}) {
  if (typeof value !== "string" || (!empty && !value.length))
    throw bad(`${label} 必须为文本`);
  return value;
}
function contentParts(value, role) {
  if (typeof value === "string") return { content: value };
  if (!Array.isArray(value)) throw bad("消息 content 必须为文本或内容数组");
  const content = [];
  let refusal;
  for (const part of value) {
    if (part?.type === "input_text" || part?.type === "output_text") {
      fields(part, ["type", "text", "annotations", "logprobs"], "文本内容");
      if (
        part.annotations !== undefined &&
        (!Array.isArray(part.annotations) || part.annotations.length)
      )
        throw bad("不支持文本 annotations");
      if (
        part.logprobs !== undefined &&
        (!Array.isArray(part.logprobs) || part.logprobs.length)
      )
        throw bad("不支持文本 logprobs");
      content.push({ type: "text", text: text(part.text, "文本内容") });
    } else if (part?.type === "input_image") {
      fields(part, ["type", "image_url", "detail"], "图片内容");
      if (role !== "user") throw bad("仅用户消息支持图片");
      if (
        part.detail !== undefined &&
        !["auto", "low", "high"].includes(part.detail)
      )
        throw bad("图片 detail 无效");
      content.push({
        type: "image_url",
        image_url: {
          url: text(part.image_url, "image_url", { empty: false }),
          ...(part.detail ? { detail: part.detail } : {}),
        },
      });
    } else if (part?.type === "refusal" && role === "assistant") {
      fields(part, ["type", "refusal"], "refusal");
      refusal = (refusal || "") + text(part.refusal, "refusal");
    } else throw bad("input 内容仅支持文本、图片及助手拒绝信息");
  }
  return {
    content: content.length ? content : null,
    ...(refusal !== undefined ? { refusal } : {}),
  };
}

/** Stateless mapping only: platform adapters continue to decide their own capabilities. */
export function responsesRequest(body) {
  body = normalizeResponses(body, bad);
  fields(
    body,
    [
      "model",
      "input",
      "instructions",
      "stream",
      "tools",
      "tool_choice",
      "reasoning",
      "text",
      "store",
      "previous_response_id",
      "include",
      "user",
      "max_output_tokens",
      "temperature",
      "top_p",
      "parallel_tool_calls",
    ],
    "Responses 请求",
  );
  text(body.model, "model", { empty: false });
  if (body.stream !== undefined && typeof body.stream !== "boolean")
    throw bad("stream 必须为布尔值");
  if (body.store !== undefined && body.store !== false)
    throw bad("仅支持 store=false，请由客户端保留上下文");
  if (body.previous_response_id != null)
    throw bad("不支持 previous_response_id，请在 input 中传入完整上下文");
  if (
    body.include !== undefined &&
    (!Array.isArray(body.include) || body.include.length)
  )
    throw bad("当前不支持 Responses include 扩展");
  const messages = [],
    callIds = new Set(),
    pendingCalls = new Set();
  if (body.instructions !== undefined)
    messages.push({
      role: "developer",
      content: text(body.instructions, "instructions"),
    });
  if (typeof body.input === "string")
    messages.push({ role: "user", content: body.input });
  else if (Array.isArray(body.input) && body.input.length <= 10000)
    for (const item of body.input) {
      if (item?.type === "function_call") {
        fields(
          item,
          ["type", "id", "call_id", "name", "arguments", "status"],
          "function_call",
        );
        const call = {
          id: text(item.call_id, "call_id", { empty: false }),
          type: "function",
          function: {
            name: text(item.name, "工具名称", { empty: false }),
            arguments: text(item.arguments, "工具参数"),
          },
        };
        if (callIds.has(call.id)) throw bad("function_call.call_id 不能重复");
        if (pendingCalls.size >= maxTools)
          throw bad("同时待处理的 function_call 不能超过 128 项");
        callIds.add(call.id);
        pendingCalls.add(call.id);
        const previous = messages.at(-1);
        if (previous?.role === "assistant")
          (previous.tool_calls ||= []).push(call);
        else
          messages.push({
            role: "assistant",
            content: null,
            tool_calls: [call],
          });
      } else if (item?.type === "function_call_output") {
        fields(
          item,
          ["type", "id", "call_id", "output", "status"],
          "function_call_output",
        );
        const callId = text(item.call_id, "call_id", { empty: false });
        if (!pendingCalls.delete(callId))
          throw bad(
            "function_call_output 必须匹配尚未返回结果的 function_call",
          );
        const output =
          typeof item.output === "string"
            ? item.output
            : contentParts(item.output, "tool").content;
        messages.push({ role: "tool", tool_call_id: callId, content: output });
      } else if (item?.type === "reasoning") {
        fields(
          item,
          ["type", "id", "summary", "status", "encrypted_content"],
          "reasoning",
        );
        if (item.encrypted_content != null)
          throw bad("不支持加密推理回放，请仅保留可见 summary");
        if (!Array.isArray(item.summary))
          throw bad("reasoning.summary 必须为数组");
        const summary = item.summary
          .map((part) => {
            fields(part, ["type", "text"], "推理摘要");
            if (part.type !== "summary_text") throw bad("仅支持文本推理摘要");
            return text(part.text, "推理摘要");
          })
          .join("\n");
        if (summary) {
          const context =
              "Reasoning summary from the previous response:\n" + summary,
            previous = messages.at(-1);
          if (previous?.role === "assistant") {
            if (Array.isArray(previous.content))
              previous.content.push({ type: "text", text: context });
            else
              previous.content = [previous.content, context]
                .filter(Boolean)
                .join("\n");
          } else messages.push({ role: "assistant", content: context });
        }
      } else {
        fields(
          item,
          ["type", "id", "role", "content", "status", "phase"],
          "input 消息",
        );
        if (
          (item.type !== undefined && item.type !== "message") ||
          !["user", "assistant", "system", "developer"].includes(item.role)
        )
          throw bad("input 消息类型或 role 无效");
        if (pendingCalls.size)
          throw bad("继续消息前必须提供所有 function_call_output");
        messages.push({
          role: item.role,
          ...contentParts(item.content, item.role),
        });
      }
    }
  else throw bad("Responses input 必须为文本或消息数组");
  if (pendingCalls.size) throw bad("input 缺少 function_call_output");
  const chat = { model: body.model, messages };
  if (body[toolNamespaces]) chat[toolNamespaces] = body[toolNamespaces];
  for (const key of ["stream", "user", "parallel_tool_calls"])
    if (body[key] !== undefined) chat[key] = body[key];
  if (body.user !== undefined) text(body.user, "user");
  if (
    body.parallel_tool_calls !== undefined &&
    typeof body.parallel_tool_calls !== "boolean"
  )
    throw bad("parallel_tool_calls 必须为布尔值");
  if (body.max_output_tokens !== undefined) {
    if (
      !Number.isSafeInteger(body.max_output_tokens) ||
      body.max_output_tokens <= 0
    )
      throw bad("max_output_tokens 必须为正安全整数");
    chat.max_tokens = body.max_output_tokens;
  }
  for (const [key, max] of [
    ["temperature", 2],
    ["top_p", 1],
  ])
    if (body[key] !== undefined) {
      if (
        typeof body[key] !== "number" ||
        !Number.isFinite(body[key]) ||
        body[key] < 0 ||
        body[key] > max
      )
        throw bad(`${key} 超出允许范围`);
      chat[key] = body[key];
    }
  if (body.reasoning != null) {
    fields(
      body.reasoning,
      ["effort", "summary", "generate_summary"],
      "reasoning",
    );
    if (body.reasoning.effort != null) {
      if (
        typeof body.reasoning.effort !== "string" ||
        !/^[a-z][a-z0-9_-]{0,31}$/.test(body.reasoning.effort)
      )
        throw bad("reasoning.effort 无效");
      chat.reasoning_effort = body.reasoning.effort;
    }
    for (const key of ["summary", "generate_summary"])
      if (
        body.reasoning[key] != null &&
        !["auto", "concise", "detailed", "none"].includes(body.reasoning[key])
      )
        throw bad(`reasoning.${key} 无效`);
    if (
      body.reasoning.summary != null &&
      body.reasoning.generate_summary != null &&
      body.reasoning.summary !== body.reasoning.generate_summary
    )
      throw bad("reasoning.summary 与 generate_summary 冲突");
    const summary = body.reasoning.summary ?? body.reasoning.generate_summary;
    if (summary != null)
      chat.reasoning = {
        ...(body.reasoning.effort != null
          ? { effort: body.reasoning.effort }
          : {}),
        summary,
      };
  }
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools) || body.tools.length > maxTools)
      throw bad("tools 必须为至多 128 项的数组");
    chat.tools = body.tools.map((tool) => {
      fields(
        tool,
        ["type", "name", "description", "parameters", "strict"],
        "Responses 工具",
      );
      if (tool.type !== "function")
        throw bad("仅支持客户端执行的 function 工具");
      text(tool.name, "工具名称", { empty: false });
      if (tool.description !== undefined) text(tool.description, "工具描述");
      if (tool.parameters !== undefined && !record(tool.parameters))
        throw bad("工具 parameters 必须为对象");
      if (tool.strict !== undefined && typeof tool.strict !== "boolean")
        throw bad("工具 strict 必须为布尔值");
      const { type, ...fn } = tool;
      return { type, function: fn };
    });
  }
  if (body.tool_choice !== undefined) {
    if (typeof body.tool_choice === "string") {
      if (!["none", "auto", "required"].includes(body.tool_choice))
        throw bad("tool_choice 无效");
      chat.tool_choice = body.tool_choice;
    } else {
      fields(body.tool_choice, ["type", "name"], "tool_choice");
      if (body.tool_choice.type !== "function")
        throw bad("仅支持 function tool_choice");
      chat.tool_choice = {
        type: "function",
        function: {
          name: text(body.tool_choice.name, "工具名称", { empty: false }),
        },
      };
    }
  }
  if (body.text !== undefined) {
    fields(body.text, ["format", "verbosity"], "text");
    if (body.text.verbosity != null) {
      if (!["low", "medium", "high"].includes(body.text.verbosity))
        throw bad("text.verbosity 无效");
      chat.verbosity = body.text.verbosity;
    }
    if (body.text.format == null) return chat;
    fields(
      body.text.format,
      ["type", "name", "description", "schema", "strict"],
      "text.format",
    );
    const { type, ...schema } = body.text.format;
    if (type === "json_schema") {
      text(schema.name, "schema 名称", { empty: false });
      if (!record(schema.schema)) throw bad("text.format.schema 必须为对象");
      if (schema.description !== undefined)
        text(schema.description, "schema 描述");
      if (schema.strict !== undefined && typeof schema.strict !== "boolean")
        throw bad("schema strict 必须为布尔值");
      chat.response_format = { type, json_schema: schema };
    } else if (
      ["text", "json_object"].includes(type) &&
      !Object.keys(schema).length
    )
      chat.response_format = { type };
    else throw bad("不支持的 text.format");
  }
  return chat;
}

function canceled(signal, res) {
  if (signal?.aborted)
    throw signal.reason instanceof ApiError
      ? signal.reason
      : new ApiError("客户端已取消请求", 499, "request_canceled");
  if (res.destroyed || res.writableEnded)
    throw new ApiError("客户端已断开", 499, "request_canceled");
}
async function write(res, value, signal) {
  canceled(signal, res);
  if (res.write(value)) return;
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      res.off("drain", drain);
      res.off("close", close);
      res.off("error", error);
      signal?.removeEventListener("abort", abort);
    };
    const drain = () => {
      cleanup();
      resolve();
    };
    const error = () => {
      cleanup();
      reject(new ApiError("响应写入失败", 499, "request_canceled"));
    };
    const close = () => error();
    const abort = () => {
      cleanup();
      try {
        canceled(signal, res);
      } catch (error) {
        reject(error);
      }
    };
    res.once("drain", drain);
    res.once("close", close);
    res.once("error", error);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    else if (res.destroyed || res.writableEnded) close();
  });
  canceled(signal, res);
}

/** Converts Chat JSON or already parsed Chat SSE frames without wrapping the HTTP response. */
export function createResponsesOutput(
  res,
  { model, stream = false, signal, namespaces } = {},
) {
  const id = "resp_" + randomUUID(),
    created = Math.floor(Date.now() / 1000),
    output = [],
    tools = new Map();
  let started = false,
    ended = false,
    sequence = 0,
    bytes = 0,
    fragments = 0,
    message,
    reasoning,
    finishReason,
    usage;
  const reserve = (value) => {
    bytes += Buffer.byteLength(value);
    if (bytes > maxOutputBytes) throw upstream("对话响应过大");
  };
  const envelope = (status = "in_progress") => ({
    id,
    object: "response",
    created_at: created,
    status,
    model,
    output,
    error: null,
    incomplete_details:
      status === "incomplete"
        ? {
            reason:
              finishReason === "length"
                ? "max_output_tokens"
                : "content_filter",
          }
        : null,
    ...(usage ? { usage: structuredClone(usage) } : {}),
  });
  const event = async (type, data, writeSignal = signal) => {
    if (!stream) return;
    if (++sequence > maxFragments * 4 && type !== "response.failed")
      throw upstream("平台流事件过多");
    if (!res.headersSent)
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      });
    await write(
      res,
      `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence - 1, ...data })}\n\n`,
      writeSignal,
    );
  };
  const start = async () => {
    if (!started) {
      started = true;
      await event("response.created", {
        response: { ...envelope(), output: [] },
      });
      await event("response.in_progress", {
        response: { ...envelope(), output: [] },
      });
    }
  };
  const add = async (item) => {
    await start();
    const index = output.push(item) - 1;
    await event("response.output_item.added", {
      output_index: index,
      item: structuredClone(item),
    });
    return index;
  };
  const append = async (type, delta) => {
    if (typeof delta !== "string") throw upstream("平台文本响应格式无效");
    if (!delta) return;
    reserve(delta);
    if (type === "reasoning") {
      if (!reasoning) {
        reasoning = {
          id: "rs_" + randomUUID(),
          type: "reasoning",
          summary: [],
        };
        await add(reasoning);
        reasoning.summary.push({ type: "summary_text", text: "" });
        await event("response.reasoning_summary_part.added", {
          item_id: reasoning.id,
          output_index: output.indexOf(reasoning),
          summary_index: 0,
          part: structuredClone(reasoning.summary[0]),
        });
      }
      reasoning.summary[0].text += delta;
      await event("response.reasoning_summary_text.delta", {
        item_id: reasoning.id,
        output_index: output.indexOf(reasoning),
        summary_index: 0,
        delta,
      });
      return;
    }
    if (!message) {
      message = {
        id: "msg_" + randomUUID(),
        type: "message",
        status: "in_progress",
        role: "assistant",
        content: [],
      };
      await add(message);
    }
    const kind = type === "refusal" ? "refusal" : "output_text",
      key = type === "refusal" ? "refusal" : "text";
    let index = message.content.findIndex((part) => part.type === kind);
    if (index < 0) {
      index =
        message.content.push({
          type: kind,
          [key]: "",
          ...(kind === "output_text" ? { annotations: [] } : {}),
        }) - 1;
      await event("response.content_part.added", {
        item_id: message.id,
        output_index: output.indexOf(message),
        content_index: index,
        part: structuredClone(message.content[index]),
      });
    }
    message.content[index][key] += delta;
    await event(
      kind === "refusal"
        ? "response.refusal.delta"
        : "response.output_text.delta",
      {
        item_id: message.id,
        output_index: output.indexOf(message),
        content_index: index,
        delta,
        ...(kind === "output_text" ? { logprobs: [] } : {}),
      },
    );
  };
  const tool = async (value, position, snapshot) => {
    if (!record(value)) throw upstream("平台工具调用格式无效");
    // Streaming deltas can announce an ID before the function payload arrives.
    // Full messages must still contain a function object.
    const type = !snapshot && value.type === null ? undefined : value.type;
    const fn = !snapshot && value.function == null ? {} : value.function;
    if ((type !== undefined && type !== "function") || !record(fn))
      throw upstream("平台工具调用格式无效");
    const index = value.index ?? position;
    if (!Number.isSafeInteger(index) || index < 0 || index >= maxTools)
      throw upstream("平台工具调用数量或索引超出限制");
    let entry = tools.get(index);
    if (!entry) {
      if (tools.size >= maxTools) throw upstream("平台工具调用过多");
      entry = { id: "", name: "", arguments: "", item: null };
      tools.set(index, entry);
    }
    for (const [key, fragment] of [
      ["id", value.id],
      ["name", fn.name],
      ["arguments", fn.arguments],
    ]) {
      if (fragment === undefined || (!snapshot && fragment === null)) continue;
      if (typeof fragment !== "string")
        throw upstream("平台工具调用字段格式无效");
      reserve(fragment);
      if (key === "id") {
        if (entry.id && fragment && entry.id !== fragment)
          throw upstream("平台工具调用标识发生变化");
        if (fragment) entry.id = fragment;
      } else if (snapshot) {
        if (entry.item && entry[key] !== fragment)
          throw upstream("平台重复工具调用不一致");
        entry[key] = fragment;
      } else if (key !== "name" || entry.name !== fragment)
        entry[key] += fragment;
      if ((key === "id" || key === "name") && entry[key].length > 1024)
        throw upstream("平台工具调用标识过长");
    }
    if (!entry.item && entry.id && entry.name) {
      entry.item = {
        id: "fc_" + randomUUID(),
        type: "function_call",
        status: "in_progress",
        call_id: entry.id,
        name: entry.name,
        ...namespaces?.get(entry.name),
        arguments: "",
      };
      await add(entry.item);
    }
    if (entry.item) {
      entry.item.call_id = entry.id;
      entry.item.name = entry.name;
      Object.assign(entry.item, namespaces?.get(entry.name));
      const delta = entry.arguments.slice(entry.item.arguments.length);
      if (delta) {
        entry.item.arguments = entry.arguments;
        await event("response.function_call_arguments.delta", {
          item_id: entry.item.id,
          output_index: output.indexOf(entry.item),
          delta,
        });
      }
    }
  };
  const mergeUsage = (value) => {
    if (!record(value)) return;
    const next = { ...usage };
    for (const [source, target] of [
      ["prompt_tokens", "input_tokens"],
      ["completion_tokens", "output_tokens"],
      ["total_tokens", "total_tokens"],
    ])
      if (Number.isSafeInteger(value[source]) && value[source] >= 0)
        next[target] = value[source];
    for (const [source, target, key] of [
      ["prompt_tokens_details", "input_tokens_details", "cached_tokens"],
      [
        "completion_tokens_details",
        "output_tokens_details",
        "reasoning_tokens",
      ],
    ]) {
      const count = value[source]?.[key];
      if (Number.isSafeInteger(count) && count >= 0)
        next[target] = { ...next[target], [key]: count };
    }
    if (Object.keys(next).length) usage = next;
  };
  return {
    async observe(data) {
      canceled(signal, res);
      if (ended) throw upstream("响应已经结束");
      if (++fragments > maxFragments) throw upstream("平台流片段过多");
      if (!record(data) || data.error || !Array.isArray(data.choices))
        throw upstream("平台没有返回有效对话");
      mergeUsage(data.usage);
      if (data.choices.length > 1) throw upstream("平台返回了多个对话结果");
      const choice = data.choices[0];
      if (choice === undefined) return;
      if (!record(choice) || (choice.index !== undefined && choice.index !== 0))
        throw upstream("平台对话选项无效");
      if (choice.finish_reason != null) {
        if (
          ![
            "stop",
            "length",
            "tool_calls",
            "function_call",
            "content_filter",
          ].includes(choice.finish_reason)
        )
          throw upstream("平台结束状态无效");
        finishReason = choice.finish_reason;
      }
      const value = choice.delta ?? choice.message;
      if (!record(value)) {
        if (choice.finish_reason != null) return;
        throw upstream("平台对话内容无效");
      }
      const snapshot = choice.delta == null;
      if (value.content != null) {
        if (typeof value.content === "string")
          await append("text", value.content);
        else if (Array.isArray(value.content))
          for (const part of value.content) {
            if (part?.type === "text" || part?.type === "output_text")
              await append("text", part.text);
            else if (part?.type === "refusal")
              await append("refusal", part.refusal);
            else throw upstream("平台返回了不支持的对话内容");
          }
        else throw upstream("平台文本响应格式无效");
      }
      if (value.reasoning_content != null)
        await append("reasoning", value.reasoning_content);
      if (value.refusal != null) await append("refusal", value.refusal);
      // Chat serializers may include optional tool fields as null on text-only replies.
      if (value.tool_calls != null) {
        if (
          !Array.isArray(value.tool_calls) ||
          value.tool_calls.length > maxTools
        )
          throw upstream("平台工具调用过多或格式无效");
        for (const [index, call] of value.tool_calls.entries())
          await tool(call, index, snapshot);
      }
      // The obsolete function_call field still appears on some Chat compatible services.
      if (value.function_call != null) {
        const legacy = value.function_call;
        // Some providers attach an empty legacy placeholder to every ordinary text reply.
        const empty =
          record(legacy) &&
          (legacy.name == null || legacy.name === "") &&
          (legacy.arguments == null || legacy.arguments === "");
        if (!empty)
          await tool(
            { id: "call_" + id.slice(5), type: "function", function: legacy },
            0,
            snapshot,
          );
      }
    },
    async finish() {
      canceled(signal, res);
      if (ended) return;
      for (const [index, entry] of tools)
        if (!entry.item)
          throw upstream(
            `平台工具调用缺少标识或名称（索引 ${index}，ID ${entry.id ? "有" : "无"}，名称 ${entry.name ? "有" : "无"}，参数 ${Buffer.byteLength(entry.arguments)} 字节）`,
          );
      if (!tools.size && ["tool_calls", "function_call"].includes(finishReason))
        throw upstream("上游声明工具调用结束，但未返回有效工具调用");
      await start();
      const incomplete =
        finishReason === "length" || finishReason === "content_filter";
      for (const [index, item] of output.entries()) {
        const ref = { item_id: item.id, output_index: index };
        if (item.type === "message") {
          item.status = incomplete ? "incomplete" : "completed";
          for (const [contentIndex, part] of item.content.entries()) {
            await event(
              part.type === "refusal"
                ? "response.refusal.done"
                : "response.output_text.done",
              {
                ...ref,
                content_index: contentIndex,
                ...(part.type === "refusal"
                  ? { refusal: part.refusal }
                  : { text: part.text, logprobs: [] }),
              },
            );
            await event("response.content_part.done", {
              ...ref,
              content_index: contentIndex,
              part: structuredClone(part),
            });
          }
        } else if (item.type === "function_call") {
          item.status = incomplete ? "incomplete" : "completed";
          await event("response.function_call_arguments.done", {
            ...ref,
            name: item.name,
            arguments: item.arguments,
          });
        } else {
          await event("response.reasoning_summary_text.done", {
            ...ref,
            summary_index: 0,
            text: item.summary[0].text,
          });
          await event("response.reasoning_summary_part.done", {
            ...ref,
            summary_index: 0,
            part: structuredClone(item.summary[0]),
          });
        }
        await event("response.output_item.done", {
          output_index: index,
          item: structuredClone(item),
        });
      }
      const response = envelope(incomplete ? "incomplete" : "completed");
      if (stream)
        await event(incomplete ? "response.incomplete" : "response.completed", {
          response,
        });
      else {
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        await write(res, JSON.stringify(response), signal);
      }
      ended = true;
      res.end();
      return response;
    },
    async fail(error) {
      if (ended) return;
      const safe =
        error instanceof ApiError
          ? error
          : new ApiError("平台响应处理失败", 502, "upstream_chat_error");
      if (res.destroyed || res.writableEnded) return;
      if (!stream || !res.headersSent) throw safe;
      const response = {
        ...envelope("failed"),
        error: clientError(safe),
      };
      // A timeout aborts upstream work, but its typed terminal event still needs to reach a connected client.
      await event("response.failed", { response }, null);
      ended = true;
      res.end();
      return response;
    },
  };
}
