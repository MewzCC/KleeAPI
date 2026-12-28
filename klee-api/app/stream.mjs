import {
  completionGuard,
  invalidTool,
  toolIssues,
} from "./completion-guard.mjs";
import { randomUUID } from "node:crypto";
import { ApiError, json, upstreamErrorDetail } from "./http.mjs";
import { createResponsesOutput } from "./responses.mjs";
import { isTraeLimit, traeLimitError, traeRetryMs } from "./trae-rate-limit.mjs";
import { clientError, clientFrame, cleanMetadata } from "./public-api.mjs";

export const qoderResourceLimitError = () =>
  new ApiError(
    "Qoder 模型资源暂不可用（10605），请稍后重试。",
    429,
    "qoder_resource_limit",
  );

/** 按完整 SSE 帧读取，保留跨网络分片的 UTF-8 字符与多行 data。 */
export async function* parseEvents(body, { signal } = {}) {
  const reader = body.getReader(),
    decoder = new TextDecoder();
  let buffer = "";
  const abort = () => reader.cancel(signal.reason).catch(() => {});
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const parse = (block) => {
    let event = "message";
    const data = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    }
    return { event, data: data.join("\n") };
  };
  try {
    for (;;) {
      if (signal?.aborted)
        throw new ApiError("响应读取已取消或超时", 502, "response_aborted");
      const { done, value } = await reader.read();
      if (signal?.aborted)
        throw new ApiError("响应读取已取消或超时", 502, "response_aborted");
      buffer += done
        ? decoder.decode()
        : decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, "\n");
      let end;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        if (end > 2 * 1024 * 1024) throw new ApiError("上游流事件过大", 502);
        const frame = parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
        if (frame.data) yield frame;
      }
      if (buffer.length > 2 * 1024 * 1024)
        throw new ApiError("上游流事件过大", 502);
      if (done) break;
    }
    if (buffer.trim()) {
      const frame = parse(buffer);
      if (frame.data) yield frame;
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {});
  }
}

/** JSON 正文也受请求生命周期约束，不能在已收到响应头后无限占用账号槽位。 */
async function readJSON(response, signal) {
  if (!response.body)
    throw new ApiError("平台未返回对话正文", 502, "invalid_upstream_response");
  const reader = response.body.getReader(),
    chunks = [];
  let size = 0;
  const abort = () => reader.cancel(signal.reason).catch(() => {});
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    for (;;) {
      if (signal?.aborted)
        throw new ApiError("响应读取已取消或超时", 502, "response_aborted");
      const { done, value } = await reader.read();
      if (signal?.aborted)
        throw new ApiError("响应读取已取消或超时", 502, "response_aborted");
      if (done) break;
      size += value.length;
      if (size > 16 * 1024 * 1024) throw new ApiError("对话响应过大", 502);
      chunks.push(value);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new ApiError("平台没有返回有效对话", 502);
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {});
  }
}

/** 等待可写缓冲区恢复；客户端关闭时停止读取上游，避免后台继续消耗。 */
async function write(res, value, signal) {
  if (signal?.aborted)
    throw new ApiError("响应写入已取消或超时", 502, "response_aborted");
  if (res.destroyed) throw new ApiError("客户端已断开", 499);
  if (res.write(value)) return;
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      res.off("drain", drain);
      res.off("close", close);
      signal?.removeEventListener("abort", abort);
    };
    const drain = () => {
      cleanup();
      resolve();
    };
    const close = () => {
      cleanup();
      reject(new ApiError("客户端已断开", 499));
    };
    const abort = () => {
      cleanup();
      reject(new ApiError("响应写入已取消或超时", 502, "response_aborted"));
    };
    res.once("drain", drain);
    res.once("close", close);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

function toolDelta(value) {
  return (Array.isArray(value) ? value : value ? [value] : []).map(
    (tool, index) => {
      const f = tool.function || tool.function_call || {};
      return {
        ...(tool.index != null ? { index: tool.index } : {}),
        ...(tool.id ? { id: tool.id } : {}),
        type: "function",
        function: {
          ...(f.name ? { name: f.name } : {}),
          ...(f.arguments !== undefined
            ? {
                arguments:
                  typeof f.arguments === "string"
                    ? f.arguments
                    : JSON.stringify(f.arguments),
              }
            : {}),
        },
      };
    },
  );
}

/** 合并响应中的累计用量，保留明确上报的单次积分及其零值。 */
export function mergeCompletionUsage(previous, data) {
  const usage = data.usage;
  const fields =
    usage && typeof usage === "object" && !Array.isArray(usage) ? usage : null;
  if (
    !fields &&
    data.credits_consumed == null &&
    data.credits_used == null &&
    data.credits == null
  )
    return previous;
  const credits = [
    fields?.credits_consumed,
    fields?.credits_used,
    fields?.credits,
    data.credits_consumed,
    data.credits_used,
    data.credits,
    previous?.credits_consumed,
  ].find((value) => Number.isFinite(value) && value >= 0);
  if (!fields && credits === undefined) return previous;
  return {
    ...previous,
    ...fields,
    ...(credits !== undefined ? { credits_consumed: credits } : {}),
  };
}

export const hasAnswer = (message) =>
  !!message &&
  typeof message === "object" &&
  ((typeof message.content === "string" && message.content.trim().length > 0) ||
    (Array.isArray(message.content) &&
      message.content.some(
        (part) =>
          part &&
          ((typeof part.text === "string" && part.text.trim()) ||
            (part.type === "image_url" && part.image_url?.url)),
      )) ||
    (typeof message.refusal === "string" &&
      message.refusal.trim().length > 0) ||
    (Array.isArray(message.tool_calls) &&
      message.tool_calls.some(
        (tool) =>
          typeof tool?.function?.name === "string" && tool.function.name.trim(),
      )) ||
    (typeof message.function_call?.name === "string" &&
      message.function_call.name.trim().length > 0));

export const hasModelOutput = (message) =>
  hasAnswer(message) ||
  (!!message &&
    ((typeof message.reasoning_content === "string" &&
      message.reasoning_content.trim().length > 0) ||
      (Array.isArray(message.tool_calls) &&
        message.tool_calls.some(
          (tool) =>
            tool &&
            typeof tool === "object" &&
            (tool.id || tool.function?.name || tool.function?.arguments),
        )) ||
      (message.function_call &&
        typeof message.function_call === "object" &&
        (message.function_call.name || message.function_call.arguments))));

export const emptyAnswer = () =>
  new ApiError("模型未返回正文、拒答或有效工具调用", 502, "empty_model_answer");
export function streamError(data) {
  if (data?.error?.code === "incomplete_tool_call") {
    const error = new ApiError(
      "上游工具调用不完整",
      502,
      "incomplete_tool_call",
    );
    if (toolIssues.includes(data.error.toolIssue))
      error.toolIssue = data.error.toolIssue;
    return error;
  }
  if (data?.error?.code === "incomplete_stream")
    return new ApiError("上游对话流提前结束", 502, "incomplete_stream");
  if (data?.error?.code === "empty_model_answer") return emptyAnswer();
  if (data?.error?.code === "upstream_idle_timeout")
    return new ApiError(
      "模型长时间没有新的有效输出",
      504,
      "upstream_idle_timeout",
    );
  return new ApiError(
    "上游模型返回了流式响应错误",
    502,
    "upstream_stream_error",
  );
}

/** 将平台 SSE 统一成 OpenAI 格式，同时支持流式与完整响应，不重试请求。 */
export async function relayCompletion(
  response,
  res,
  {
    stream = false,
    model,
    format = "openai",
    platform,
    signal,
    finalizeUsage,
    onProgress,
    observe,
    reportToolProgress = false,
    onRateLimit,
    internal = false,
    diagnostics = { frames: 0 },
    namespaces,
    responseFormat = "chat",
  } = {},
) {
  const guard = completionGuard(diagnostics);
  const checkRateLimit = data => {
    if (isTraeLimit(platform, data)) {
      const delay = traeRetryMs(response.headers.get("retry-after"));
      throw traeLimitError(onRateLimit?.(delay) ?? delay);
    }
  };
  const send = (value) => write(res, value, signal);
  const output =
    responseFormat === "responses"
      ? createResponsesOutput(res, { model, stream, signal, namespaces })
      : null;
  if (!response.ok) {
    const detail = await upstreamErrorDetail(response, checkRateLimit);
    throw new ApiError(
      "上游返回 HTTP " + response.status,
      response.status,
      "upstream_http_error",
      detail,
    );
  }
  if (
    !(response.headers.get("content-type") || "").includes("text/event-stream")
  ) {
    const data = await readJSON(response, signal);
    checkRateLimit(data);
    if (data.error || !Array.isArray(data.choices))
      throw new ApiError("平台拒绝对话请求", 502, "upstream_chat_error");
    if (!internal) clientFrame(data, model, diagnostics);
    try {
      guard.observe(data);
      guard.validate(data);
    } catch (error) {
      // Send only valid text from a malformed mixed reply on direct Responses.
      const { content, reasoning_content, refusal } =
        data.choices[0]?.message ?? {};
      if (!output || !stream || !hasAnswer({ content, refusal })) throw error;
      await output.observe({
        choices: [{ index: 0, delta: { content, reasoning_content, refusal } }],
      });
      return output.fail(error);
    }
    if (data.choices.some((c) => hasModelOutput(c?.message))) onProgress?.();
    if (!data.choices.some((c) => hasAnswer(c?.message))) throw emptyAnswer();
    const usage = finalizeUsage
      ? await finalizeUsage(mergeCompletionUsage(null, data))
      : mergeCompletionUsage(null, data);
    if (usage) data.usage = usage;
    if (output) {
      try {
        await output.observe(data);
        return await output.finish();
      } catch (error) {
        return output.fail(error);
      }
    }
    if (!stream) return json(res, 200, data);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
    });
    await send(
      "data: " +
        JSON.stringify({
          id: data.id,
          object: "chat.completion.chunk",
          created: data.created,
          model: data.model || model,
          choices: data.choices.map((c) => ({
            index: c.index,
            delta: c.message,
            finish_reason: c.finish_reason,
          })),
        }) +
        "\n\n",
    );
    if (usage)
      await send(
        "data: " +
          JSON.stringify({
            id: data.id,
            object: "chat.completion.chunk",
            created: data.created,
            model: data.model || model,
            choices: [],
            usage,
          }) +
          "\n\n",
      );
    res.end("data: [DONE]\n\n");
    return;
  }
  const id = "chatcmpl-" + randomUUID(),
    created = Math.floor(Date.now() / 1000);
  let content = "",
    reasoning = "",
    refusal = "",
    finish = "stop",
    usage = null,
    started = false,
    total = 0,
    terminal = false;
  const chunk = (delta, reason = null) => ({
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: reason }],
  });
  const emit = async (delta) => {
    if (!stream) return;
    if (output) return output.observe(chunk(delta));
    if (!started) {
      if (!res.headersSent)
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          "X-Accel-Buffering": "no",
        });
      started = true;
      await send(
        "data: " + JSON.stringify(chunk({ role: "assistant" })) + "\n\n",
      );
    }
    await send("data: " + JSON.stringify(chunk(delta)) + "\n\n");
  };
  try {
    for await (const event of parseEvents(response.body, { signal })) {
      if (event.event === "klee.tool_progress" && observe) {
        diagnostics.toolStarted = true;
        onProgress?.(true);
        continue;
      }
      if (event.data === "[DONE]") {
        terminal = true;
        break;
      }
      let data;
      try {
        data = JSON.parse(event.data);
      } catch {
        throw new ApiError("上游流格式无效", 502);
      }
      // SOLO 会发送 progress_notice 等 JSON 标量帧，只处理结构化事件。
      if (format === "solo" && (!data || typeof data !== "object" || Array.isArray(data))) continue;
      if (platform === "qoder" && data.error?.code === "qoder_resource_limit")
        throw qoderResourceLimitError();
      checkRateLimit(data);
      if (event.event === "error" || data.error) throw streamError(data);
      let delta = {};
      if (format === "solo") {
        const code = data.code ?? data.Code;
        if (code != null && String(code) !== "0")
          throw new ApiError("上游拒绝了对话请求", 502, "upstream_chat_error");
        // 计费可位于结束帧或独立元数据帧；不能只读取 token_usage。
        usage = mergeCompletionUsage(usage, data);
        // 部分版本省略 event 字段，按 SOLO 数据字段识别输出帧。
        if (event.event === "output" || data.response != null || data.reasoning_content != null || data.tool_calls != null) {
          if (typeof data.response === "string") delta.content = data.response;
          if (typeof data.reasoning_content === "string")
            delta.reasoning_content = data.reasoning_content;
          if (data.tool_calls) delta.tool_calls = toolDelta(data.tool_calls);
        }
        if (event.event === "token_usage" || data.prompt_tokens != null || data.total_tokens != null)
          usage = mergeCompletionUsage(usage, { usage: data.usage ?? data });
        if (event.event === "done" || data.finish_reason) {
          finish = data.finish_reason || "stop";
          terminal = true;
        }
      } else {
        const choice = data.choices?.[0];
        if (choice) {
          delta = choice.delta || choice.message || {};
          if (!internal) cleanMetadata(delta);
          if (choice.finish_reason) {
            finish = choice.finish_reason;
            terminal = true;
          }
        }
        usage = mergeCompletionUsage(usage, data);
      }
      guard.observe({ choices: [{ delta }] });
      if (hasModelOutput(delta)) {
        const buffered =
          !!(delta.tool_calls?.length || delta.function_call) &&
          !delta.content &&
          !delta.refusal &&
          !delta.reasoning_content;
        onProgress?.(buffered);
      }
      if (
        reportToolProgress &&
        stream &&
        (delta.tool_calls?.length ||
          delta.function_call?.name ||
          delta.function_call?.arguments)
      ) {
        if (!res.headersSent)
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
          });
        await send("event: klee.tool_progress\ndata: {}\n\n");
      }
      observe?.(data);
      // Never emit raw tool fragments. Text and reasoning remain live.
      if (delta.tool_calls != null || delta.function_call != null) {
        delta = { ...delta };
        delete delta.tool_calls;
        delete delta.function_call;
      }
      if (delta.content) content += delta.content;
      if (delta.reasoning_content) reasoning += delta.reasoning_content;
      if (delta.refusal) refusal += delta.refusal;
      total += JSON.stringify(delta).length;
      if (total > 16 * 1024 * 1024) throw new ApiError("对话响应过大", 502);
      // emit() supplies the assistant role. Do not turn tool placeholders
      // into a second stream of role-only or null deltas.
      if (Object.entries(delta).some(([key,value]) =>
        key !== "role" && value != null && value !== ""
      )) await emit(delta);
    }
    if (!terminal)
      throw new ApiError("上游对话流提前结束", 502, "incomplete_stream");
    diagnostics.done = true;
    guard.observe({ choices: [{ finish_reason: finish }] });
    guard.validate();
    const calls = guard.result();
    const message = {
      role: "assistant",
      content,
      ...(reasoning ? { reasoning_content: reasoning } : {}),
      ...(refusal ? { refusal } : {}),
      ...calls,
    };
    if (!hasAnswer(message)) throw emptyAnswer();
    if (finalizeUsage) usage = await finalizeUsage(usage);
    if (guard.pending) {
      diagnostics.toolSent = true;
      await emit(calls);
    }
    const completion = {
      id,
      object: "chat.completion",
      created,
      model,
      choices: [{ index: 0, message, finish_reason: finish }],
      ...(usage ? { usage } : {}),
    };
    if (output) {
      if (stream)
        await output.observe({
          ...chunk({}, finish),
          ...(usage ? { usage } : {}),
        });
      else await output.observe(completion);
      return await output.finish();
    }
    if (stream) {
      if (!started) await emit({});
      await send("data: " + JSON.stringify(chunk({}, finish)) + "\n\n");
      if (usage)
        await send(
          "data: " +
            JSON.stringify({
              id,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [],
              usage,
            }) +
            "\n\n",
        );
      res.end("data: [DONE]\n\n");
    } else json(res, 200, completion);
  } catch (error) {
    if (signal?.aborted && signal.reason instanceof ApiError)
      error = signal.reason;
    else if (!(error instanceof ApiError) && guard.pending && !terminal)
      error = invalidTool("stream_interrupted");
    if (error.code === "incomplete_stream" && guard.pending)
      error = invalidTool("stream_interrupted");
    if (output && res.headersSent && !res.destroyed) return output.fail(error);
    if (!res.headersSent) throw error;
    if (!res.destroyed)
      res.end(
        "data: " +
          JSON.stringify({
            error: {
              ...(internal ? {message:error.message, code:error.code || "upstream_stream_error", toolIssue:error.toolIssue}
                : clientError(error instanceof ApiError ? error : {code:"upstream_stream_error",message:"Klee 输出中断"})),
            },
          }) +
          "\n\n",
      );
  }
}
