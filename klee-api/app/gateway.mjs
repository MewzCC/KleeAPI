import { consoleProxy } from './console-proxy.mjs';
import { capabilities, aggregateCapabilities, selectModels } from './model-capabilities.mjs';
import {createConcurrencyLimiter} from './concurrency.mjs';
import { serveFrontend } from "./web.mjs";
import { localKey } from './local-key.mjs';
import { createAdminAuth } from './admin-auth.mjs';
import { createDesktopSession } from './desktop-session.mjs';
import { clientError, clientFrame, clientModel } from './public-api.mjs';
import { readOnboarding, saveOnboarding } from './onboarding.mjs';
import { createServer } from "node:http";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { loadConfig, root } from "./config.mjs";
import { atomicWrite } from "./store.mjs";
import { ApiError, json, readBody, upstreamFetch } from "./http.mjs";
import { emptyAnswer, hasAnswer, hasModelOutput, mergeCompletionUsage, parseEvents, qoderResourceLimitError, relayCompletion, streamError } from "./stream.mjs";
import { completionGuard, createAffinity, maxEmptyRetries, invalidTool } from './completion-guard.mjs';
import { startHeartbeat, watchCompletion } from "./completion-watch.mjs";
import { createUsageLog, usageFields } from "./gateway-usage.mjs";
import { captureConversation } from "./conversation.mjs";
import { checkinTarget } from "./checkin.mjs";
import { createCheckinSchedules } from './checkin-schedule.mjs';
import { createAutoModelStore } from './auto-models.mjs';
import { poolPlatforms as platforms, gatewayModelId, isGatewayModelId, isUpstreamModelId } from './gateway-models.mjs';
import { createChannels } from './custom-channels.mjs';
import { createCodexRoutes } from './codex-routes.mjs';
import { gatewayNetwork } from './network.mjs';
import { toolNamespaces } from './responses-compat.mjs';
import { responsesRequest, createResponsesOutput } from './responses.mjs';
import { createModelHealth, createModelTests } from './model-health.mjs';
import { probeGatewayModel } from './model-probe.mjs';
import {protocolFor, protocols} from '../Klee-trae-web/routes.mjs';
import { isTraeLimit, traeRetryMs, traeLimitError } from './trae-rate-limit.mjs';

const keyPattern = /^klee-[\x21-\x7e]{3,251}$/;
const reservedModel = /^(Klee|Klee-W|Klee-T|Klee-Q|Klee-C|workbuddy|trae|qoder|codex|custom)\//;
const qoderResourceCooldownMs = 30000;
const eligible = (a) =>
  a.enabled === true &&
  a.status === "ready" &&
  !a.quotaError &&
  !a.modelsError &&
  (a.platform === 'custom' || a.unlimited === true || (Number.isFinite(a.remaining) && a.remaining > 0));
const accountId = (a) => JSON.stringify([a.platform, a.region, a.uid]);
const candidateId = c => JSON.stringify([accountId(c.account), c.canonicalId]);
const canRetryBeforeOutput = (error, group) => {
  if (['auto_attempt_timeout', 'upstream_timeout'].includes(error.code) && group?.retryOnTimeout === false) return false;
  return ['upstream_unavailable', 'invalid_platform_response', 'upstream_stream_error'].includes(error.code)
    || [401, 402, 403, 404, 408, 409, 429].includes(error.status) || error.status >= 500;
};
const abortError = (signal) =>
  signal?.reason instanceof ApiError
    ? signal.reason
    : new ApiError("Request canceled", 499, "request_canceled");

/** 注入的桥接也受取消约束，不能因忽略 signal 而无限占用请求槽位。 */
async function abortable(task, signal) {
  if (!signal) return task;
  if (signal.aborted) throw abortError(signal);
  let abort;
  try {
    return await Promise.race([
      task,
      new Promise((_, reject) => {
        abort = () => reject(abortError(signal));
        signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** 有限读取平台 JSON；平台错误正文不会进入管理页或对话错误消息。 */
async function responseJSON(response, signal) {
  if (!response.body)
    throw new ApiError(
      "Platform returned an empty response",
      502,
      "invalid_platform_response",
    );
  const reader = response.body.getReader(),
    chunks = [];
  let size = 0;
  const abort = () => {
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) throw abortError(signal);
      const { done, value } = await reader.read();
      if (signal?.aborted) throw abortError(signal);
      if (done) break;
      size += value.length;
      if (size > 8 * 1024 * 1024)
        throw new ApiError(
          "Platform response is too large",
          502,
          "invalid_platform_response",
        );
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {});
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ApiError(
      "Platform returned invalid JSON",
      502,
      "invalid_platform_response",
    );
  }
}

/** 客户端断开时结束背压等待，由外层取消平台请求并释放账号槽位。 */
async function write(res, value, signal) {
  if (signal?.aborted) throw abortError(signal);
  if (res.destroyed)
    throw new ApiError("Request canceled", 499, "request_canceled");
  if (res.write(value)) return;
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      res.off("drain", drain);
      res.off("close", close);
      signal?.removeEventListener("abort", close);
    };
    const drain = () => {
      cleanup();
      resolve();
    };
    const close = () => {
      cleanup();
      reject(abortError(signal));
    };
    res.once("drain", drain);
    res.once("close", close);
    signal?.addEventListener("abort", close, { once: true });
  });
}

// Before the first output, retain only one role and bounded leading whitespace
// per choice. Repeated SSE envelopes and tool placeholders carry no text.
function completionPrelude() {
  const choices = new Map();
  let remaining = 65536, usage;
  return {
    observe(data) {
      if (data.usage) usage = data.usage;
      for (const [i, choice] of (data.choices ?? []).entries()) {
        const delta = choice?.delta;
        if (!delta) continue;
        const index = choice.index ?? i;
        const prefix = choices.get(index) ?? {};
        if (delta.role === 'assistant') prefix.role = 'assistant';
        for (const key of ['content','reasoning_content','refusal']) {
          const value = delta[key];
          if (!remaining || typeof value !== 'string' || !value || value.trim()) continue;
          const part = value.slice(0,remaining);
          prefix[key] = (prefix[key] ?? '') + part;
          remaining -= part.length;
        }
        if (Object.keys(prefix).length) choices.set(index,prefix);
      }
    },
    async flush(source, forward) {
      if (!choices.size && !usage) return;
      const {id,object,created,model} = source;
      await forward({id,object,created,model,
        choices:[...choices].map(([index,delta])=>({index,delta,finish_reason:null})),
        ...(usage ? {usage} : {}),
      });
      choices.clear();
      usage = undefined;
    },
  };
}

/** 在对外输出前统一模型和元数据，保留工具调用、usage 和结束标志。 */
async function relay(response, res, request, signal, observe, strict = false, onProgress, platform, output, diagnostics) {
  const guard = completionGuard(diagnostics);
  if (
    !(response.headers.get("content-type") || "").includes("text/event-stream")
  ) {
    const data = await responseJSON(response, signal);
    if (strict && data && typeof data === 'object') observe(data, false);
    if (isTraeLimit(platform,data)) throw traeLimitError(traeRetryMs(response.headers.get('retry-after')));
    if (!data || data.error || !Array.isArray(data.choices))
      throw new ApiError(
        "Platform returned an invalid completion",
        502,
        "invalid_platform_response",
      );
    guard.observe(data);
    guard.validate(data);
    if (data.choices.some(c => hasModelOutput(c?.message))) onProgress();
    observe(data);
    clientFrame(data, request.model, diagnostics);
    if (!data.choices.some(c => hasAnswer(c?.message))) throw emptyAnswer();
    if (guard.pending) diagnostics.toolSent = true;
    if(output)await output.observe(data);
    if(output)return output.finish();
    if (request.stream !== true) return json(res, 200, data);
    if (!res.headersSent) res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
    });
    await write(
      res,
      "data: " +
        JSON.stringify({
          ...data,
          object: "chat.completion.chunk",
          choices: data.choices.map((c) => ({
            ...c,
            delta: c.message,
            message: undefined,
          })),
        }) +
        "\n\n",
      signal,
    );
    res.end("data: [DONE]\n\n");
    return;
  }
  if (request.stream !== true) {
    // Observe actual upstream progress even when the client requested one JSON document.
    return relayCompletion(response,res,{model:request.model,platform,signal,observe,diagnostics,onProgress,
      responseFormat:output?'responses':'chat'});
  }
  let done = false, generated = false, answered = false;
  const prelude = completionPrelude(), finishes = new Map();
  let metadata, finalUsage;
  const forward = async data => {
    if (output) await output.observe(data);
    else await write(res, 'data: '+JSON.stringify(data)+'\n\n', signal);
  };
  for await (const event of parseEvents(response.body, { signal })) {
    if (signal?.aborted) throw abortError(signal);
    if (event.event === 'klee.tool_progress') {
      diagnostics.toolStarted = true;
      onProgress(true);
      continue;
    }
    if (event.data === "[DONE]") {
      diagnostics.done = true;
      guard.validate();
      if (!answered && !guard.pending) throw emptyAnswer();
      done = true;
      if (!output && !res.headersSent)
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
        });
      if (guard.pending) {
        await prelude.flush(metadata, forward);
        const choices = guard.indexes().map(index => ({index,delta:guard.result(index),finish_reason:null}));
        const frame = {...metadata,choices};
        observe(frame);
        diagnostics.toolSent = true;
        await forward(frame);
        if (finishes.size) await forward({...metadata,choices:[...finishes.values()]});
        if (finalUsage) await forward(finalUsage);
      }
      if(output)await output.finish();else await write(res, "data: [DONE]\n\n", signal);
      break;
    }
    let data;
    try {
      data = JSON.parse(event.data);
    } catch {
      throw new ApiError(
        "Platform stream is invalid",
        502,
        "upstream_stream_error",
      );
    }
    if (strict && data && typeof data === 'object') observe(data, false);
    if (isTraeLimit(platform,data)) throw traeLimitError(traeRetryMs(response.headers.get('retry-after')));
    if (platform === 'qoder' && data?.error?.code === 'qoder_resource_limit') throw qoderResourceLimitError();
    if (
      !data ||
      typeof data !== "object" ||
      event.event === "error" ||
      data.error
    )
      throw streamError(data);
    if (strict && (!Array.isArray(data.choices) || data.choices.some(c => !c || typeof c !== 'object' || !c.delta && c.finish_reason == null)))
      throw new ApiError('Platform stream contained an invalid completion', 502, 'invalid_platform_response');
    clientFrame(data, request.model, diagnostics);
    guard.observe(data);
    if (guard.pending && Array.isArray(data.choices)) {
      metadata ??= { id:data.id, object:data.object, created:data.created, model:request.model };
      for (const [i, choice] of data.choices.entries()) {
        if (choice.message && !choice.delta) choice.delta = choice.message;
        delete choice.message;
        const delta = choice.delta;
        if (delta?.tool_calls || delta?.function_call) {
          onProgress(true);
          delete delta.tool_calls;
          delete delta.function_call;
        }
        if (choice.finish_reason) {
          const index = choice.index ?? i;
          finishes.set(index,{index,delta:{},finish_reason:choice.finish_reason});
          choice.finish_reason = null;
        }
      }
      if (data.choices.every(c => !Object.keys(c.delta ?? {}).length)) {
        if (data.usage) {
          finalUsage = {...metadata,choices:[],usage:data.usage};
          observe(finalUsage);
        }
        continue;
      }
    }
    observe(data);
    const terminalOnly = !answered && data.choices?.some(c=>c.finish_reason) && !data.choices.some(c=>hasAnswer(c.delta));
    if (terminalOnly && !diagnostics.toolStarted && !data.choices.some(c=>hasModelOutput(c.delta))) continue;
    const progress = Array.isArray(data.choices) && data.choices.some(c => hasModelOutput(c?.delta));
    if (progress) onProgress();
    if (data.choices?.some(c=>hasAnswer(c.delta))) diagnostics.contentSent = true;
    if (!answered && progress) answered = data.choices.some(c => hasAnswer(c?.delta));
    if (!generated && !progress) {
      prelude.observe(data);
      continue;
    }
    if (!output && !res.headersSent)
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
      });
    if (!generated) {
      await prelude.flush(data,forward);
      generated = true;
    }
    await forward(data);
  }
  if (!done) {
    diagnostics.toolIssue = 'stream_interrupted';
    if (diagnostics.toolStarted) throw invalidTool('stream_interrupted');
  }
  if (!done)
    throw new ApiError(
      "Platform stream ended before completion",
      502,
      "upstream_stream_error",
    );
  if(!output)res.end();
}

/** 聚合平台进程的只读快照并按 UID 调用；不加载账号存储、不修改选中账号。
 * bridge 与 apiKey 仅供离线验证注入，生产环境固定读取平台 Key 并访问配置中的回环地址。
 */
export async function createGateway({
  base = root,
  bridge,
  apiKey,
  requestTimeoutMs = 300000,
  idleTimeoutMs,
  heartbeatIntervalMs,
  codexProvider,
  customTransport,
} = {}) {
  if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0)
    throw new ApiError("Invalid request timeout", 500, "invalid_config");
  const config = loadConfig(base),
    port = config.ports.gateway;
  const network = gatewayNetwork(config);
  const keyFile = join(base, "Gateway-Chat", "data", "Gateway", "api-key.txt");
  const memoryKey = apiKey !== undefined;
  const admin = memoryKey ? null : createAdminAuth(base, true);
  if (!memoryKey) {
    mkdirSync(join(base, "Gateway-Chat", "data", "Gateway"), {
      recursive: true,
      mode: 0o700,
    });
    if (!existsSync(keyFile))
      atomicWrite(keyFile, "klee-" + randomBytes(20).toString("hex") + "\n");
    apiKey = readFileSync(keyFile, "utf8").trim();
  }
  if (!keyPattern.test(apiKey))
    throw new ApiError(
      "Invalid gateway API key format",
      500,
      "invalid_api_key_format",
    );
  const usageLog = createUsageLog(memoryKey ? undefined : join(base, "Gateway-Chat", "data", "Gateway", "usage.json"));
  const autoModels = createAutoModelStore(memoryKey ? undefined : join(base, 'Gateway-Chat', 'data', 'Gateway', 'klee-auto-models.json'));
  const modelHealth = createModelHealth({file:memoryKey?undefined:join(base,'Gateway-Chat','data','Gateway','klee-model-health.json')});
  const custom = await createChannels(memoryKey ? null : join(base, 'Gateway-Chat', 'data', 'Custom'), responseJSON, customTransport);
  const affinity = createAffinity();
  const autoHealth = new Map();
  const qoderModelCooldowns = new Map();
  // A pool snapshot may predate a concurrent 4011. Keep a local deadline too.
  const traeLimits = new Map();
  const limitKey = (a,p) => JSON.stringify([accountId(a),p]);
  const protocolLimit = (a,p) => Math.max(a.cooldowns?.[p] ?? (p==='solo'?a.cooldownUntil:0) ?? 0, traeLimits.get(limitKey(a,p)) ?? 0);
  const accountLimit = (a,model) => a.platform==='trae'?protocolLimit(a,protocolFor(model)):0;
  function limitStatus(a) {
    if (a.platform!=='trae') return {};
    const cooldowns=Object.fromEntries(protocols.map(p=>[p,protocolLimit(a,p)]).filter(([,until])=>until>Date.now()));
    const until=Math.min(...a.models.map(m=>cooldowns[protocolFor(m.id)] ?? 0));
    return {cooldowns,cooldownUntil:Number.isFinite(until)&&until>0?until:undefined};
  }
  const sourceLimit = c => Math.max(accountLimit(c.account,c.upstream), qoderModelCooldowns.get(routeKey(c)) ?? 0);
  const routeKey = c => JSON.stringify([c.account.platform, c.account.region, c.canonicalId]);
  const probeToken = randomUUID();
  const delayed = new Map();
  const deprioritize = candidate => {
    const key = candidateId(candidate);
    delayed.delete(key);
    if (delayed.size >= 5000) delayed.delete(delayed.keys().next().value);
    delayed.set(key, Date.now() + 30000);
  };
  const preferred = c => Number(modelHealth.primary(c.canonicalId) === c.account.platform);
  const hasSlot = c => Math.max(c.account.inFlight, busy.get(accountId(c.account)) || 0)
    < Math.min(config.chatConcurrency || Infinity, c.account.concurrency || Infinity);
  const candidateCooldownUntil = candidate => Math.max(
    sourceLimit(candidate),
    autoHealth.get(candidateId(candidate))?.cooldownUntil ?? 0,
  );
  const logLabel = (value) => String(value ?? "")
    .replace(/klee-[^\s]+/gi, "[Key 已隐藏]")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .slice(0, 240);
  const token = (req) =>
    /^Bearer /i.test(req.headers.authorization || "")
      ? req.headers.authorization.slice(7)
      : "";
  const authorized = (value) => {
    const a = Buffer.from(value),
      b = Buffer.from(apiKey);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const origins = new Set(
    Object.values(config.ports).flatMap((p) => [
      "http://127.0.0.1:" + p,
      "http://localhost:" + p,
    ]),
  );
  if (process.env.KLEE_DEV_ORIGIN === "http://127.0.0.1:15173")
    origins.add(process.env.KLEE_DEV_ORIGIN);
  const snapshots = new Map(),
    busy = new Map(),
    turns = new Map();
  let sequence = 0;
  let checking = false;
  const controllers = new Set();
  const codex = createCodexRoutes({base,executable:config.codex.executable,chatConcurrency:config.chatConcurrency,imageConcurrency:config.codex.imageConcurrency,provider:codexProvider,usageLog,controllers,lookup,timeoutMs:requestTimeoutMs,idleTimeoutMs,heartbeatIntervalMs,maxRequestBytes:config.chatRequestMaxBytes,modelHealth});
  const requests = createConcurrencyLimiter({limit:config.chatConcurrency});
  const imageRequests = createConcurrencyLimiter({limit:config.codex.imageConcurrency,code:'image_concurrency_limit',message:`生图并发已达到配置上限 ${config.codex.imageConcurrency}，请稍后重试`});

  function platformKey(platform) {
    let key;
    try {
      key = readFileSync(
        join(
          base,
          platforms[platform] + "-Chat",
          "data",
          platforms[platform],
          "api-key.txt",
        ),
        "utf8",
      ).trim();
    } catch {
      throw new ApiError(
        "Platform API key is unavailable",
        503,
        "platform_key_unavailable",
      );
    }
    if (!keyPattern.test(key))
      throw new ApiError(
        "Platform API key is invalid",
        503,
        "platform_key_unavailable",
      );
    return key;
  }

  async function call(platform, path, init = {}) {
    if (init.signal?.aborted) throw abortError(init.signal);
    if (bridge)
      return abortable(
        Promise.resolve().then(() => bridge(platform, path, init)),
        init.signal,
      );
    const key = platformKey(platform);
    return upstreamFetch("http://127.0.0.1:" + config.ports[platform] + path, {
      ...init,
      timeout: path === '/api/pool/chat/completions' ? null : 120000,
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + key,
        ...(admin ? {'X-Klee-Internal':admin.bridge} : {}),
        ...(init.headers?.['X-Request-ID'] ? {'X-Request-ID':init.headers['X-Request-ID']} : {}),
      },
    });
  }

  async function claimCheckins(target, selected) {
    if (checking) throw new ApiError('正在签到，请等待当前执行完成', 409, 'checkin_in_progress');
    checking = true;
    try { return await checkins(target, selected); }
    finally { checking = false; }
  }
  const schedules = createCheckinSchedules({ base,
    file: memoryKey ? undefined : join(base, 'Gateway-Chat', 'data', 'Gateway', 'checkin-tasks.json'),
    traeTime: config.trae.checkinAt, isBusy: () => checking,
    execute: selected => claimCheckins({ all: true }, selected) });

  async function checkins(target, selectedPlatforms = Object.keys(platforms)) {
    const selected = target?.platform ? [target.platform] : selectedPlatforms;
    const results = await Promise.all(selected.map(async platform => {
      let failure = '平台连接异常，请检查本地服务后刷新状态';
      const controller = new AbortController();
      controllers.add(controller);
      // 聚合先于前端的 120 秒预算结束，确保其他平台已确认的结果可返回。
      const timer = setTimeout(() => controller.abort(), Math.min(requestTimeoutMs, 110000));
      try {
        const path = platform === 'trae' && target?.all ? '/api/checkin/pool' : '/api/checkin';
        const response = await call(platform, path, {
          signal: controller.signal,
          ...(target ? { method: 'POST', body: JSON.stringify(target.uid ? { uid: target.uid } : { all: true }) } : {}),
        });
        if (!response.ok) {
          failure = response.status === 409 ? '该平台正在签到，请等待后刷新状态' : '平台服务未能完成请求，请检查服务和登录状态';
          if (path === '/api/checkin/pool' && response.status === 409) {
            const data = await responseJSON(response, controller.signal).catch(() => null);
            if (data?.error?.code === 'trae_device_binding_required') failure = '请先在 Trae 账号管理同步本机设备';
          } else await response.body?.cancel();
          throw new Error(failure);
        }
        const data = await responseJSON(response, controller.signal);
        if (!Array.isArray(data?.accounts) || data.accounts.some(a => !a || typeof a.uid !== 'string')) throw new Error('平台返回的签到数据无效');
        const fields = ['uid', 'nickname', 'region', 'enabled', 'status', 'desktopBound', 'checkinDeviceReady', 'checkedIn', 'deviceCheckedIn', 'message', 'reward', 'balanceBefore', 'balanceAfter', 'startsAt', 'endsAt', 'errorCode', 'hint'];
        const accounts = data.accounts.map(a => ({
          ...Object.fromEntries(fields.filter(key => ['string', 'number', 'boolean'].includes(typeof a[key]) || a[key] === null).map(key => [key, a[key]])), platform,
        }));
        return { platform, status: 'ready', accounts, ...(platform === 'trae' && data.stopped === true ? { stopped: true } : {}) };
      } catch (error) {
        return { platform, status: 'failed', error: controller.signal.aborted ? '平台响应超时；领取结果待确认，请刷新状态后核对' : failure, accounts: [] };
      } finally { if (target) snapshots.delete(platform); clearTimeout(timer); controllers.delete(controller); }
    }));
    return { fetchedAt: Date.now(), accounts: results.flatMap(r => r.accounts), platforms: results.map(({ accounts, ...result }) => result),
      ...(results.some(result => result.stopped) ? { stopped: true } : {}) };
  }

  /** 快照按平台独立过期；失败清空旧资格，避免继续使用过期的正余额。 */
  async function snapshot(platform, force, model) {
    let entry = snapshots.get(platform);
    while (entry?.pending) {
      await entry.pending;
      if (!force && (!entry.onlyModel || entry.onlyModel === model)) return entry;
      entry = snapshots.get(platform);
    }
    // 每个平台只保留一份快照。定向结果不能被其他模型、别名或完整目录复用。
    if (!force && entry && (!entry.onlyModel || entry.onlyModel === model) && Date.now() - entry.at < 15000) return entry;
    entry = { at: 0, accounts: [], error: null, onlyModel: model };
    snapshots.set(platform, entry);
    entry.pending = (async () => {
      const controller = new AbortController();
      controllers.add(controller);
      const timer = setTimeout(() => controller.abort(), 120000);
      try {
        const response = await call(
          platform,
          "/api/pool?refresh=" + (force ? "1" : "0") + (model ? "&model=" + encodeURIComponent(model) : ""),
          { signal: controller.signal },
        );
        if (!response.ok) {
          await response.body?.cancel();
          throw new ApiError(
            response.status === 401
              ? "Platform API key was rejected"
              : "Platform service returned HTTP " + response.status,
            503,
            "platform_unavailable",
          );
        }
        const data = await responseJSON(response, controller.signal);
        if (!Array.isArray(data?.accounts))
          throw new ApiError(
            "Platform pool response is invalid",
            502,
            "invalid_platform_response",
          );
        if (!data.partial) entry.onlyModel = undefined;
        entry.accounts = data.accounts
          .filter(
            (a) =>
              a && typeof a.uid === "string" && typeof a.region === "string",
          )
          .map((a) => ({
            platform,
            uid: a.uid,
            nickname: typeof a.nickname === "string" ? a.nickname : "",
            region: a.region,
            enabled: a.enabled === true,
            ...(platform==='trae' && a.cooldowns ? {cooldowns:Object.fromEntries(protocols.filter(p=>Number.isSafeInteger(a.cooldowns[p])).map(p=>[p,a.cooldowns[p]]))} : {}),
            ...(platform === 'trae' && Number.isSafeInteger(a.cooldownUntil) && a.cooldownUntil > Date.now()
              ? {cooldownUntil:a.cooldownUntil} : {}),
            inFlight: Number.isInteger(a.inFlight) && a.inFlight > 0 ? a.inFlight : 0,
            status: typeof a.status === "string" ? a.status : "unknown",
            remaining: Number.isFinite(a.remaining) ? a.remaining : null,
            limit: Number.isFinite(a.limit) && a.limit >= 0 ? a.limit : null,
            used: Number.isFinite(a.used) && a.used >= 0 ? a.used : null,
            unlimited: a.unlimited === true,
            unit: typeof a.unit === "string" ? a.unit : "",
            quotaAt: a.quotaAt ?? null,
            modelsAt: a.modelsAt ?? null,
            quotaError: a.quotaError ? "Quota is unavailable" : null,
            modelsError: a.modelsError ? "Model list is unavailable" : null,
            models: (Array.isArray(a.models) ? a.models : [])
              .filter((m) => isUpstreamModelId(m?.id))
              .map((m) => ({
                id: m.id,
                ...capabilities(m),
                ...(typeof m.name === "string" ? { name: m.name } : {}),
              })),
          }));
        entry.error = null;
      } catch (error) {
        entry.accounts = [];
        entry.error =
          error instanceof ApiError &&
          [
            "platform_key_unavailable",
            "platform_unavailable",
            "invalid_platform_response",
          ].includes(error.code)
            ? error.message
            : "Platform service is unavailable";
      } finally {
        clearTimeout(timer);
        controllers.delete(controller);
        entry.at = Date.now();
        entry.pending = null;
      }
    })();
    await entry.pending;
    return entry;
  }

  async function catalog(force = false, model) {
    const entries = await Promise.all(
      Object.keys(platforms).map(async (platform) => ({
        platform,
        ...(await snapshot(platform, force, model)),
      })),
    );
    const external = custom.accounts();
    if (external.length) entries.push({ platform: 'custom', accounts: external, at: Date.now(), error: null });
    const accounts = entries.flatMap((e) => e.accounts),
      canonical = new Map(),
      bare = new Map();
    for (const account of accounts)
      for (const model of account.models) {
        if (model.id === 'image-generation') continue;
        const id = gatewayModelId(model.id);
        if (!canonical.has(id))
          canonical.set(id, {
            id,
            name: model.name,
            capabilities: capabilities(model),
            platforms: new Set(),
            upstream: model.id,
            candidates: [],
          });
        const entry = canonical.get(id);
        entry.platforms.add(account.platform);
        if (
          eligible(account) &&
          !canonical
            .get(id)
            .candidates.some((c) => accountId(c.account) === accountId(account))
        )
          entry.candidates.push({ account, upstream: model.upstream ?? model.id, canonicalId: id, modelType: model.modelType });
        if (!bare.has(model.id)) bare.set(model.id, new Set());
        bare.get(model.id).add(JSON.stringify([account.platform, account.region]));
      }
    const logical = new Map(
      [...canonical].map(([id, m]) => [id, { ...m, canonicalIds: [id] }]),
    );
    for (const [id, ids] of bare)
      if (ids.size === 1 && !logical.has(id) && !reservedModel.test(id) && !autoModels.get(id)) {
        const target = gatewayModelId(id);
        logical.set(id, {
          ...canonical.get(target),
          shortcut: true,
          id,
          canonicalIds: [target],
        });
      }
    for (const [id, targets] of Object.entries(config.gateway.aliases)) {
      // 平台离线也保留其命名空间，避免裸 ID 或配置别名冒充另一个平台的规范 ID。
      if (canonical.has(id) || reservedModel.test(id) || autoModels.get(id)) continue;
      const ids = targets.filter(t => canonical.has(t));
      if (!ids.length) continue;
      const candidates = ids.flatMap((t) => canonical.get(t).candidates),
        seen = new Set();
      logical.set(id, {
        id,
        canonicalIds: ids,
        candidates: candidates.filter((c) => {
          const key = accountId(c.account);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        }),
      });
    }
    for (const group of autoModels.snapshot().groups.filter(g => g.enabled)) {
      const targets = group.targets.filter(t => t.enabled);
      logical.set(group.id, { id: group.id, name: group.name, auto: true, canonicalIds: targets.map(t => t.model), candidates: targets.flatMap(t => canonical.get(t.model)?.candidates ?? []) });
    }
    const now = Date.now();
    const publish = () => [...logical.values()]
      .filter(m => !m.shortcut)
      .map((m) => {
        const candidates = m.candidates.filter(candidate => candidateCooldownUntil(candidate) <= now && modelHealth.enabled(candidate.canonicalId));
        return {
          id: m.id,
          ...aggregateCapabilities(candidates),
          object: "model",
          owned_by: "klee",
          ...(m.name ? { name: m.name } : {}),
          canonicalIds: m.canonicalIds,
          platforms: [...new Set(candidates.map(c => c.account.platform))],
          primaryRegion: canonical.has(m.id) ? modelHealth.region(m.id) : null,
          primaryPlatform: canonical.has(m.id) ? modelHealth.primary(m.id) : null,
          availableAccounts: m.auto ? new Set(candidates.map(c => accountId(c.account))).size : candidates.length,
          ...(m.auto ? { auto: true } : {}),
        };
      })
      .filter(model => model.availableAccounts > 0);
    return {
      logical,
      canonical,
      publish,
      accounts: accounts.map((a) => ({
        ...a,
        ...limitStatus(a),
        inFlight: Math.max(a.inFlight, busy.get(accountId(a)) || 0),
      })),
      platforms: entries.map((e) => ({ platform: e.platform, error: e.error })),
      fetchedAt: Math.min(...entries.map((e) => e.at)),
    };
  }

  async function autoModelSnapshot() {
    const state = autoModels.snapshot(), data = await catalog();
    const groups = state.groups.map(group => ({ ...group, targets: group.targets.map(target => {
      const candidates = data.logical.get(target.model)?.candidates ?? [];
      const health = [...autoHealth].filter(([, value]) => value.model === target.model).map(([, value]) => value);
      const candidateCooldowns = candidates.map(candidateCooldownUntil);
      const availableAccounts = candidateCooldowns.filter(until => until <= Date.now()).length;
      return { ...target, availableAccounts,
        cooldownUntil: candidates.length && !availableAccounts ? Math.min(...candidateCooldowns) : 0,
        lastSuccessAt: Math.max(0, ...health.map(h => h.lastSuccessAt ?? 0)), lastFailureAt: Math.max(0, ...health.map(h => h.lastFailureAt ?? 0)),
        errorCode: health.sort((a, b) => (b.lastFailureAt ?? 0) - (a.lastFailureAt ?? 0))[0]?.errorCode ?? null };
    }) }));
    const models = data.publish().filter(model => data.canonical.has(model.id));
    return { groups, warning: state.warning, models };
  }

  let codexModelIds = new Set();
  const codexCandidates=(state,model)=>state.accounts.filter(a=>a.enabled!==false&&a.status==='ready'&&!a.quotaError&&!a.modelsError&&(a.models||[]).some(m=>(typeof m==='string'?m:m.id)===model.id));
  async function unifiedCatalog(force = false) {
    const [data, state] = await Promise.all([catalog(force), codex.snapshot()]);
    codexModelIds = new Set(state.models.map(m => m.id));
    const codexRows = [];
    const entries = new Map([...data.canonical.values()].map(m => [m.id, {
      id: m.id, name: m.name,
      capabilities: m.candidates.length ? aggregateCapabilities(m.candidates) : m.capabilities,
      platforms: [...m.platforms], testable: m.candidates.length > 0,
      sources: [...new Set(m.candidates.map(c => c.account.platform + '/' + c.account.region))],
    }]));
    for (const model of state.models) {
      if (!isGatewayModelId(model.id)) continue;
      const { id } = model;
      const count = model.availableAccounts ?? codexCandidates(state, model).length;
      const entry = entries.get(id) ?? { id, name: model.name, platforms: [], sources: [], testable: false };
      if (entry.platforms.includes('codex')) continue;
      if (!entry.capabilities?.supportedEndpoints.length) {
        entry.platforms = [];
        entry.capabilities = capabilities(model, true);
      } else if (entry.testable && count > 0) {
        entry.capabilities = aggregateCapabilities([entry.capabilities, model]);
      }
      entry.platforms.push('codex');
      entry.testable ||= count > 0;
      entries.set(id, entry);
      if (count > 0) {
        entry.sources.push('codex');
        codexRows.push({model, count});
      }
    }
    modelHealth.reconcile(entries.values());
    const published = new Map(data.publish().map(m => [m.id, m]));
    for (const {model, count} of codexRows) {
      const {id} = model;
      if (!modelHealth.enabled(id)) continue;
      const row = published.get(id);
      if (row) {
        Object.assign(row, aggregateCapabilities([row, model]));
        row.platforms.push('codex');
        row.availableAccounts += count;
      } else {
        published.set(id, { ...model, id, object: 'model', owned_by: 'klee', canonicalIds: [id],
          platforms: ['codex'], primaryPlatform: modelHealth.primary(id), availableAccounts: count });
      }
    }
    data.models = [...published.values()];
    data.accounts.push(...state.accounts);
    data.platforms.push({platform:'codex',error:state.error});
    data.entries = [...entries.values()].map(m => ({...m, platform: m.platforms[0]}));
    return data;
  }

  async function testCatalog() {
    return (await unifiedCatalog()).entries;
  }

  // Codex uses a separate Responses protocol. Decide before translating the body.
  async function resolveRoute(id,sticky) {
    const data = await catalog(false, id.slice('Klee/'.length));
    const native = data.canonical.get(id);
    const ready = native?.candidates.some(c => hasSlot(c) && sourceLimit(c) <= Date.now());
    if (ready && modelHealth.primary(id) !== 'codex' && !sticky?.startsWith('codex:')) return { data };
    const state = await codex.snapshot();
    const model = state.models.find(m => m.id === id);
    const useCodex = model && (!native || (model.availableAccounts ?? codexCandidates(state, model).length) > 0);
    return { data, useCodex, ready };
  }

  // Shared catalog reads may outlive an individual client. Never dispatch after cancellation.
  async function lookup(req, res, task) {
    const controller = new AbortController();
    controllers.add(controller);
    const abort = () => controller.abort();
    const timer = setTimeout(() => controller.abort(new ApiError('模型目录查询超时',504,'upstream_timeout')),requestTimeoutMs);
    req.once('aborted', abort);
    res.once('close', abort);
    try {
      const result = await abortable(task, controller.signal);
      if (res.destroyed || controller.signal.aborted) throw abortError(controller.signal);
      return result;
    } finally {
      clearTimeout(timer);
      controllers.delete(controller);
      req.off('aborted', abort);
      res.off('close', abort);
    }
  }
  const modelTests=createModelTests({health:modelHealth,load:testCatalog,probe:async(model,signal,onFirstOutput,key)=>{
    const address=server.address();
    if(!address||typeof address==='string')throw new ApiError('网关尚未启动',503,'gateway_unavailable');
    return probeGatewayModel({port:address.port,host:`127.0.0.1:${config.ports.gateway}`,apiKey:key,probeToken,model:model.id,signal,onFirstOutput});
  }});

  function autoCandidates(group, logical) {
    return group.targets.flatMap((target, priority) => target.enabled ? (logical.get(target.model)?.candidates ?? []).map(c => ({ ...c, priority })) : []);
  }

  /** 元数据查询可以合并；模型请求不入队，槽位在选择账号时同步保留。 */
  async function reserve(modelId, tried, signal, lastError, autoGroup, modelTries, initial, triedRoutes, sticky, repeat) {
    if(signal.aborted)throw abortError(signal);
    const data=initial ?? await abortable(catalog(),signal);
    const model=autoGroup?{candidates:autoCandidates(autoGroup,data.logical)}:data.logical.get(modelId);
    if(!model)throw new ApiError('Model is unknown or ambiguous; use its canonical ID',404,'model_not_found');
    if(!model.candidates.length)throw new ApiError('No eligible account is available for this model',503,'no_available_account');
    const remaining=model.candidates.filter(c=>repeat ? candidateId(c)===repeat : !tried.has(autoGroup?candidateId(c):accountId(c.account)));
    const now=Date.now();
    const firstTraeRetry=Math.min(...model.candidates.map(c=>accountLimit(c.account,c.upstream)));
    if(firstTraeRetry>now)throw traeLimitError(firstTraeRetry-now);
    if(!remaining.length)throw (autoGroup?new ApiError('自动模型组的所有可用候选均调用失败',503,'auto_models_exhausted'):lastError)||new ApiError('No eligible account is available',503,'no_available_account');
    if(!autoGroup){
      const firstReadyAt=Math.min(...remaining.map(c=>qoderModelCooldowns.get(routeKey(c))??0));
      if(firstReadyAt>now){const error=qoderResourceLimitError();error.retryAfterSeconds=Math.ceil((firstReadyAt-now)/1000);throw error;}
    }
    const ready=remaining.filter(c=>hasSlot(c) &&
      sourceLimit(c)<=now &&
      (!autoGroup||(autoHealth.get(candidateId(c))?.cooldownUntil??0)<=now));
    // Give another source a turn before spending every attempt on one region.
    const priority = c => [
      Number(triedRoutes.has(routeKey(c))),
      Number(!autoGroup && (delayed.get(candidateId(c)) ?? 0) > now),
      -preferred(c),
      Number(sticky !== candidateId(c)),
      Number(c.account.platform === 'workbuddy' && c.account.region !== (modelHealth.region(c.canonicalId) ?? 'cn')),
      c.account.priority ?? 0,
      turns.get(accountId(c.account)) || 0,
    ];
    const compare = (a,b) => {
      const left=priority(a), right=priority(b);
      for(let i=0;i<left.length;i++)if(left[i]!==right[i])return left[i]-right[i];
      return 0;
    };
    const candidate=ready.sort((a,b)=>(autoGroup && sticky && !tried.size ?
      Number(sticky!==candidateId(a))-Number(sticky!==candidateId(b)) : 0) || (autoGroup?(modelTries.get(a.canonicalId)||0)-(modelTries.get(b.canonicalId)||0)||a.priority-b.priority:0)||
        compare(a,b))[0];
    if(!candidate)throw new ApiError('账号并发名额已满或暂时不可用，请稍后重试',429,'account_busy');
    const id=accountId(candidate.account);
    busy.set(id,(busy.get(id)||0)+1);turns.set(id,++sequence);
    if(!autoGroup)return {...candidate, remainingAccounts:ready.length, hasStandby:remaining.some(c=>c!==candidate && accountLimit(c.account,c.upstream)<=now)};
    const pendingModels=new Set(remaining.filter(c=>!modelTries.has(c.canonicalId)&&sourceLimit(c)<=now).map(c=>c.canonicalId));
    pendingModels.add(candidate.canonicalId);
    return {...candidate,remainingModelCount:pendingModels.size,hasStandby:ready.length > 1};
  }

  /** 只在首个有效输出之前切换来源。每次尝试独立占用并释放账号槽位。 */
  async function chat(req, res, request, responses, initial, routing) {
    if (!initial && custom.configured()) initial = await lookup(req, res, catalog());
    const candidates = initial?.logical.get(request.model)?.candidates ?? [];
    const codexBackup = !routing.triedCodex && codexModelIds.has(request.model);
    const shared = candidates.length > 1 || codexBackup;
    const routeCount = new Set(candidates.map(routeKey)).size;
    const autoGroup = autoModels.get(request.model);
    if (autoGroup && !autoGroup.enabled) throw new ApiError('自动模型组已停用', 503, 'auto_model_disabled');
    const recordVersion = usageLog.recordVersion();
    const permit = usageLog.beginCapture();
    let conversation = permit === null ? null : captureConversation(request.messages);
    const record = {
      id: randomUUID(),
      requestId: routing.requestId,
      startedAt: Date.now(),
      model: logLabel(request.model),
      upstreamModel: null,
      platform: null,
      region: null,
      account: null,
      stream: request.stream === true,
      attempts: 0,
      status: "success",
      httpStatus: 200,
      errorCode: null,
      ...(autoGroup ? { routeAttempts: [] } : {}),
    };
    const session = routing.session;
    record.stages = [];
    record.routeMs = Math.round(performance.now() - routing.started);
    let repeat;
    const maxAttempts = autoGroup?.maxAttempts ?? Math.min(20, Math.max(3, routeCount));
    const started = performance.now();
    const timeoutMs = autoGroup ? Math.min(requestTimeoutMs, autoGroup.totalTimeoutMs)
      : Math.max(1, Math.min(requestTimeoutMs, routing.requestDeadline - started));
    const deadline = started + timeoutMs;
    const totalTimeoutError = () => new ApiError(autoGroup ? '自动模型组等待首个有效输出的总时限已用尽' : 'Platform completion timed out', 504, 'upstream_timeout');
    let usage = null, receivedOutput = false;
    const controller = new AbortController();
    const output=responses?createResponsesOutput(res,{namespaces:request[toolNamespaces],model:request.model,stream:request.stream===true,signal:controller.signal}):null;
    controllers.add(controller);
    const watch = watchCompletion(req,res,controller,{firstMs:timeoutMs,firstError:totalTimeoutError,
      idleMs:idleTimeoutMs});
    try {
      const tried = new Set(), triedRoutes = new Set();
      const modelTries = new Map();
      let lastError;
      for (let attempt = 0; attempt < maxAttempts || repeat; attempt++) {
        const selecting = performance.now();
        const candidate = await reserve(
            request.model,
            tried,
            controller.signal,
            lastError,
            autoGroup,
            modelTries,
            initial,
            triedRoutes,
            session.preferred,
            repeat,
          ),
          id = accountId(candidate.account);
        repeat = undefined;
        const stage = { platform: candidate.account.platform, selectMs: Math.round(performance.now()-selecting), frames: 0 };
        record.stages.push(stage);
        tried.add(autoGroup ? candidateId(candidate) : id);
        triedRoutes.add(routeKey(candidate));
        if (autoGroup) modelTries.set(candidate.canonicalId, (modelTries.get(candidate.canonicalId) || 0) + 1);
        const slots = Math.min(candidate.remainingAccounts ?? 1, maxAttempts - attempt);
        const budgetSlots = slots + Number(codexBackup);
        const remainingMs = Math.min(deadline, routing.deadline) - performance.now();
        const attemptBudget = autoGroup
          ? Math.min(autoGroup.attemptTimeoutMs, remainingMs / Math.min(candidate.remainingModelCount, maxAttempts - attempt))
          : budgetSlots > 1 ? Math.min(30000, remainingMs / budgetSlots) : 0;
        const attemptController = autoGroup || budgetSlots > 1 ? new AbortController() : null;
        const signal = attemptController ? AbortSignal.any([controller.signal, attemptController.signal]) : controller.signal;
        const attemptTimer = attemptController ? setTimeout(() => attemptController.abort(
          new ApiError('候选来源未在等待时限内返回有效输出', 504, autoGroup ? 'auto_attempt_timeout' : 'upstream_timeout')
        ), Math.max(1, Math.floor(attemptBudget))) : null;
        const attemptStarted = performance.now();
        const attemptRecord = autoGroup ? { model: logLabel(candidate.canonicalId), platform: candidate.account.platform, region: logLabel(candidate.account.region), account: logLabel(candidate.account.nickname || candidate.account.uid), status: 'success', httpStatus: 200, errorCode: null } : null;
        if (autoGroup || shared || attempt) {
          usage = null;
          conversation = permit === null ? null : captureConversation(request.messages);
          if (attemptRecord) record.routeAttempts.push(attemptRecord);
        }
        try {
          if (performance.now() >= deadline && !controller.signal.aborted) controller.abort(totalTimeoutError());
          if (controller.signal.aborted) throw abortError(controller.signal);
          record.platform = candidate.account.platform;
          record.region = logLabel(candidate.account.region);
          record.account = logLabel(candidate.account.nickname || candidate.account.uid);
          record.upstreamModel = logLabel(candidate.upstream);
          record.attempts++;
          const upstreamRequest = { ...request, model: candidate.upstream };
          const response = candidate.account.platform === 'custom'
            ? await custom.chat(candidate.account, upstreamRequest, signal)
            : await call(candidate.account.platform, '/api/pool/chat/completions', {
                method: 'POST',
                headers: { 'X-Request-ID': routing.requestId },
                body: JSON.stringify({
                  uid: candidate.account.uid,
                  toolProgress: true,
                  ...(responses && candidate.account.platform === 'workbuddy' ? { responses: true } : {}),
                  ...(request.stream !== true ? { streamProgress: true } : {}),
                  request: upstreamRequest,
                }),
                signal,
              });
          stage.headersMs = Math.round(performance.now()-attemptStarted);
          if (!response.ok) {
            const data = await responseJSON(response, signal).catch(() => null);
            const platformCode = data?.error?.code;
            if (isTraeLimit(candidate.account.platform,data)) {
              throw traeLimitError(traeRetryMs(response.headers.get('retry-after')));
            }
            if (['incomplete_tool_call','incomplete_stream'].includes(platformCode)) throw streamError(data);
            if (candidate.account.platform==='trae' && platformCode==='trae_1005')
              throw new ApiError('Trae 当前套餐无法调用该模型（1005）',403,'trae_1005');
            if (platformCode === 'empty_model_answer') throw emptyAnswer();
            if (platformCode === 'upstream_idle_timeout') throw streamError(data);
            const channelRejected = candidate.account.platform === 'workbuddy' &&
              (platformCode === '11128' || platformCode === 11128);
            const code = [
                "account_busy",
                "no_available_account",
                "upstream_rate_limited",
              ].includes(platformCode)
                ? platformCode
                : "platform_chat_error";
            if (autoGroup && data && typeof data === 'object') usage = mergeCompletionUsage(usage, data);
            if (signal.aborted) throw abortError(signal);
            if (candidate.account.platform === 'qoder' && response.status === 429 && platformCode === 'qoder_resource_limit')
              throw qoderResourceLimitError();
            if (channelRejected) {
              throw new ApiError('WorkBuddy 拒绝当前调用渠道（上游错误 11128）。可在 Harness 切换到自动模型组。', 403, 'workbuddy_channel_rejected');
            }
            const status = response.status >= 400 && response.status <= 599 ? response.status : 502;
            lastError = new ApiError('Platform rejected the completion (HTTP ' + response.status + ')', status, code);
            if (autoGroup) throw lastError;
            if (data?.error?.retryable === true && !controller.signal.aborted && !shared)
              continue;
            throw lastError;
          }
          await relay(response, res, request, signal, (data, capture = true) => {
            usage = mergeCompletionUsage(usage, data);
            if (capture) conversation?.observe(data);
          }, !!autoGroup || shared || candidate.account.platform === 'custom', (buffered = false) => {
            stage.firstOutputMs ??= Math.round(performance.now()-attemptStarted);
            watch.progress();
            clearTimeout(attemptTimer);
            if (buffered || receivedOutput) return;
            receivedOutput = routing.generated = true;
            if (autoGroup) {
              attemptRecord.firstOutputMs = Math.round(performance.now() - attemptStarted);
            }
          }, candidate.account.platform, output, stage);
          session.remember?.(candidateId(candidate));
          delayed.delete(candidateId(candidate));
          if (autoGroup) {
            autoHealth.set(candidateId(candidate), { model: candidate.canonicalId, lastSuccessAt: Date.now(), cooldownUntil: 0, errorCode: null });
          }
          return;
        } catch (error) {
          const interrupted = error?.message === 'terminated' || ['ECONNRESET','EPIPE','UND_ERR_SOCKET'].includes(error?.cause?.code ?? error?.code);
          const failure = signal.aborted ? abortError(signal)
            : interrupted && stage.toolStarted && !stage.toolsValidated ? invalidTool('stream_interrupted') : error;
          if (interrupted && !signal.aborted) stage.toolIssue = 'stream_interrupted';
          stage.errorCode = failure instanceof ApiError ? logLabel(failure.code) : 'gateway_error';
          if (attemptRecord) Object.assign(attemptRecord, {
            status: failure.status === 499 ? 'canceled' : 'failed',
            httpStatus: failure instanceof ApiError ? failure.status : 502,
            errorCode: stage.errorCode,
          });
          const toolFailure = failure.code === 'incomplete_tool_call' ||
            (stage.toolStarted && !stage.toolsValidated && failure.code === 'incomplete_stream');
          if (failure.code === 'incomplete_tool_call') stage.toolStarted = true;
          if (failure.toolIssue) stage.toolIssue = failure.toolIssue;
          if (failure.code === 'incomplete_stream') stage.toolIssue = 'stream_interrupted';
          // Internal progress frames have not exposed a tool to the caller.
          const traeLimited = failure.code === 'trae_rate_limited' && candidate.account.platform === 'trae';
          if (stage.toolSent || stage.contentSent || (!toolFailure && ((!traeLimited && stage.toolStarted) || stage.content))) routing.committed = true;
          if (failure.code === 'empty_model_answer' || toolFailure) {
            if (routing.committed || controller.signal.aborted || res.destroyed || res.writableEnded ||
                (toolFailure ? stage.finishReason === 'content_filter' : ['length','content_filter'].includes(stage.finishReason)) ||
                routing.emptyRetries >= maxEmptyRetries || performance.now() >= deadline ||
                (autoGroup && attempt + 1 >= maxAttempts)) {
              routing.committed = true;
              throw failure;
            }
            routing.emptyRetries++;
            if (toolFailure) record.toolRetries = (record.toolRetries ?? 0) + 1;
            else record.emptyRetries = (record.emptyRetries ?? 0) + 1;
            // Reasoning can be extended only on the original source. Never replay a tool or an answer.
            if (receivedOutput || !candidate.hasStandby || (!autoGroup && !shared) || attempt + 1 >= maxAttempts) {
              repeat = candidateId(candidate);
              continue;
            }
          }
          if (traeLimited) {
            const now = Date.now();
            for (const [key,until] of traeLimits) if (until <= now) traeLimits.delete(key);
            const until = now + failure.retryAfterSeconds * 1000;
            const key = limitKey(candidate.account,protocolFor(candidate.upstream));
            traeLimits.set(key, Math.max(until, traeLimits.get(key) ?? 0));
          }
          if (routing.committed) throw failure;
          const qoderLimited = failure.code === 'qoder_resource_limit';
          if (qoderLimited) {
            const model = routeKey(candidate);
            qoderModelCooldowns.delete(model);
            if (qoderModelCooldowns.size >= 5000) qoderModelCooldowns.delete(qoderModelCooldowns.keys().next().value);
            qoderModelCooldowns.set(model, Date.now() + qoderResourceCooldownMs);
            failure.retryAfterSeconds = qoderResourceCooldownMs / 1000;
          }
          if (!autoGroup) {
            if (!shared || !candidate.hasStandby || controller.signal.aborted || receivedOutput ||
                res.destroyed || !canRetryBeforeOutput(failure)) throw failure;
            deprioritize(candidate);
            lastError = failure;
            continue;
          }
          lastError = failure;
          const retryable = canRetryBeforeOutput(failure, autoGroup);
          if (!controller.signal.aborted) {
            if (autoHealth.size >= 5000) autoHealth.delete(autoHealth.keys().next().value);
            autoHealth.set(candidateId(candidate), { ...autoHealth.get(candidateId(candidate)), model: candidate.canonicalId, lastFailureAt: Date.now(), errorCode: attemptRecord.errorCode, cooldownUntil: retryable && !qoderLimited && !traeLimited ? Date.now() + autoGroup.cooldownMs : 0 });
          }
          if (controller.signal.aborted || receivedOutput || res.destroyed || !retryable) throw failure;
        } finally {
          stage.durationMs = Math.round(performance.now()-attemptStarted);
          if (attemptTimer) clearTimeout(attemptTimer);
          attemptController?.abort();
          if (attemptRecord) Object.assign(attemptRecord, { durationMs: Math.round(performance.now() - attemptStarted), ...usageFields(usage) });
          const count=(busy.get(id)||1)-1;
          if(count)busy.set(id,count);else busy.delete(id);
          const entry = snapshots.get(candidate.account.platform);
          if (entry) entry.at = 0;
        }
      }
      if (lastError?.code === 'trae_rate_limited') throw lastError;
      throw (
        (autoGroup ? new ApiError('已达到自动模型尝试上限，请查看切换记录', 503, 'auto_models_exhausted') : lastError) ||
        new ApiError(
          "No eligible account is available",
          503,
          "no_available_account",
        )
      );
    } catch (error) {
      let failure = controller.signal.aborted ? abortError(controller.signal) : error;
      if (autoGroup && !controller.signal.aborted && !res.headersSent && failure.code === 'no_available_account')
        failure = new ApiError('自动模型组没有可用候选，请检查账号、额度和模型配置', 503, 'auto_models_exhausted');
      if (autoGroup && !res.headersSent) failure.attempts = record.routeAttempts;
      record.httpStatus = failure instanceof ApiError ? failure.status : 502;
      record.errorCode = failure instanceof ApiError ? logLabel(failure.code) : "gateway_error";
      if(failure instanceof ApiError&&failure.code==='invalid_upstream_response')record.errorMessage=logLabel(failure.message).slice(0,240);
      record.status = record.httpStatus === 499 ? "canceled" : "failed";
      if(output&&res.headersSent&&!res.destroyed&&(receivedOutput||!codexBackup)){await output.fail(failure);return;}
      throw failure;
    } finally {
      watch.finish(record);
      controllers.delete(controller);
      controller.abort();
      usageLog.add({ ...record, durationMs: Math.round(performance.now() - started), ...usageFields(usage) }, conversation?.snapshot(record.status === 'success'), permit, recordVersion);
    }
  }

  const localDesktop = createDesktopSession(base, call);
  const server = createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    let releaseRequest, stopHeartbeat, responseModel, external = false;
    try {
      const url = new URL(req.url, "http://127.0.0.1:" + port),
        path = url.pathname;
      external = /^\/(?:codex\/)?v1\//.test(path);
      network.check(req, path);
      if ((path === '/_local/desktop' || req.headers['x-klee-desktop'] === '1') &&
          await localDesktop(req, res, path)) return;
      if (req.headers.origin) {
        if (!origins.has(req.headers.origin) && !network.allowsOrigin(req.headers.origin, path))
          throw new ApiError("Origin is not allowed", 403, "invalid_origin");
        res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
        if (origins.has(req.headers.origin)) res.setHeader("Access-Control-Allow-Credentials", "true");
        res.setHeader("Vary", "Origin");
      }
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
          "Access-Control-Allow-Headers": "Authorization,Content-Type",
          "Access-Control-Max-Age": "300",
        });
        res.end();
        return;
      }
      if (req.method === "GET" && path === "/") {
        res.writeHead(302, { Location: "/admin" });
        res.end();
        return;
      }
      if (serveFrontend(req, res, path, base)) return;
      if (req.method === "GET" && path === "/health")
        return json(res, 200, {
          ok: true,
          name: "KleeAPI",
          platform: "gateway",
        });
      if (admin && await admin.handle(req,res,path,origins)) return;
      if (req.method === "GET" && path === "/api/config")
        return json(res, 200, {
          name: "KleeAPI",
          platform: "gateway",
          ...(admin ? {adminLogin:true} : {}),
          ports: config.ports,
          gatewayLanAccess: config.gateway.lanAccess,
          gatewayLanBaseURLs: network.baseURLs,
          onboarding: readOnboarding(base),
        });
      if (req.method === 'POST' && path === '/api/key/local') return await localKey(req, res, origins, () => apiKey, value => {
        if (!memoryKey) atomicWrite(keyFile, value + '\n');
        apiKey = value;
      });
      const managed = admin?.hasSession(req);
      if (managed && path.startsWith("/api/console/"))
        return await consoleProxy(req,res,url,config.ports,p=>p==="gateway"?apiKey:platformKey(p));
      if (!managed && !authorized(token(req)))
        throw new ApiError("Invalid API key", 401, "invalid_api_key");
      if(req.method==='POST'&&['/v1/chat/completions','/v1/responses','/codex/v1/chat/completions','/codex/v1/responses'].includes(path)){
        res.setHeader('X-Request-ID',randomUUID());
        res.setHeader('Access-Control-Expose-Headers','X-Request-ID');
        releaseRequest=requests.acquire();
      }
      if(req.method==='POST'&&['/v1/images/generations','/codex/v1/images/generations'].includes(path))releaseRequest=imageRequests.acquire();
      if (path === '/api/gateway/channels') {
        if (req.method === 'GET') return json(res, 200, custom.list());
        if (req.method === 'POST') {
          const body = await readBody(req, 2 * 1024 * 1024);
          const controller = new AbortController();
          const cancel = () => controller.abort();
          controllers.add(controller);
          res.once('close', cancel);
          try { return json(res, 200, await custom.change(body, controller.signal)); }
          finally { controllers.delete(controller); res.off('close', cancel); }
        }
      }
      if (await codex.handle(req,res,path,managed,admin?.confirmPassword)) return;
      if(path==='/api/gateway/model-health'&&req.method==='GET')return json(res,200,await modelTests.snapshot());
      if(path==='/api/gateway/model-health'&&req.method==='PATCH'){
        const body=await readBody(req,4096);
        if(!body || !Object.hasOwn(body,'defaultPlatform') || Object.keys(body).some(k=>!['defaultPlatform','defaultRegion'].includes(k)))
          throw new ApiError('请指定全局主路由平台',400,'invalid_model_route');
        const state=await modelTests.snapshot();
        modelHealth.setDefaultPlatform(body.defaultPlatform,body.defaultRegion);
        return json(res,200,{...state,defaultPlatform:modelHealth.defaultPlatform,defaultRegion:modelHealth.defaultRegion});
      }
      if(path==='/api/gateway/model-health/tests'&&req.method==='POST'){
        const body=await readBody(req,65536);
        if(!body||Array.isArray(body)||Object.keys(body).some(key=>key!=='modelIds'))throw new ApiError('检测参数无效',400,'invalid_model_test');
        await modelTests.start(body.modelIds,managed ? apiKey : token(req));return json(res,202,await modelTests.snapshot());
      }
      if(path==='/api/gateway/model-health/tests'&&req.method==='DELETE'){modelTests.cancel();return json(res,200,await modelTests.snapshot());}
      const healthPath=path.match(/^\/api\/gateway\/model-health\/([^/]+)$/);
      if(healthPath&&req.method==='PATCH'){
        let id;try{id=decodeURIComponent(healthPath[1]);}catch{throw new ApiError('模型 ID 无效',400,'invalid_model_health');}
        const body=await readBody(req,4096);
        if(body && Object.hasOwn(body,'primaryPlatform') && Object.keys(body).every(k=>['primaryPlatform','primaryRegion'].includes(k))){
          const state=await modelTests.snapshot();
          const model=state.models.find(m=>m.id===id);
          modelHealth.setPrimary(id,body.primaryPlatform,model?.platforms,body.primaryRegion);
          model.primaryRegion=body.primaryPlatform ? modelHealth.region(id) : null;
          model.primaryPlatform=body.primaryPlatform;
          return json(res,200,state);
        }
        if(!body||Object.keys(body).some(key=>key!=='enabled'))throw new ApiError('启用参数无效',400,'invalid_model_health');
        if(body.enabled===true){const state=await modelTests.snapshot();const model=state.models.find(m=>m.id===id);if(model&&!model.canEnable)throw new ApiError('模型尚未检测通过、已失败或没有可用账号，请先复测，不能手动启用',409,'model_not_verified');}
        modelHealth.setEnabled(id,body.enabled);return json(res,200,await modelTests.snapshot());
      }
      if (path === '/api/gateway/auto-models' && req.method === 'GET') return json(res, 200, await autoModelSnapshot());
      if (path === '/api/gateway/auto-models' && req.method === 'POST') {
        const body = await readBody(req, 65536);
        if (Object.hasOwn(config.gateway.aliases, body?.id ?? '')) throw new ApiError('此模型 ID 已被旧模型别名使用', 409, 'auto_model_exists');
        autoModels.create(body);
        return json(res, 201, await autoModelSnapshot());
      }
      const autoModelPath = path.match(/^\/api\/gateway\/auto-models\/([^/]+)$/);
      if (autoModelPath && ['PATCH', 'DELETE'].includes(req.method)) {
        let id;
        try { id = decodeURIComponent(autoModelPath[1]); } catch { throw new ApiError('自动模型 ID 无效', 400, 'invalid_auto_model'); }
        if (req.method === 'PATCH') autoModels.update(id, await readBody(req, 65536));
        else autoModels.remove(id);
        return json(res, 200, await autoModelSnapshot());
      }
      if (req.method === 'POST' && path === '/api/onboarding')
        return json(res, 200, saveOnboarding(base, 'gateway', await readBody(req, 4096)));
      if (req.method === 'GET' && path === '/api/checkin') return json(res, 200, await checkins());
      if (req.method === 'GET' && path === '/api/checkin/schedules') return json(res, 200, schedules.snapshot());
      if (req.method === 'POST' && path === '/api/checkin/schedules')
        return json(res, 201, schedules.create(await readBody(req, 4096)));
      const schedulePath = path.match(/^\/api\/checkin\/schedules\/([a-f\d-]{36})(\/run)?$/);
      if (schedulePath && req.method === 'POST' && schedulePath[2]) {
        await readBody(req, 4096);
        return json(res, 200, await schedules.run(schedulePath[1]));
      }
      if (schedulePath && !schedulePath[2]) {
        if (req.method === 'PATCH') return json(res, 200, schedules.update(schedulePath[1], await readBody(req, 4096)));
        if (req.method === 'DELETE') return json(res, 200, schedules.remove(schedulePath[1]));
      }
      if (req.method === 'POST' && path === '/api/checkin') {
        const target = checkinTarget(await readBody(req, 4096), true);
        return json(res, 200, await claimCheckins(target));
      }
      if (req.method === "GET" && path === "/api/gateway/usage")
        return json(res, 200, usageLog.snapshot());
      if (req.method === 'PATCH' && path === '/api/gateway/usage/settings')
        return json(res, 200, usageLog.updateSettings(await readBody(req, 4096)));
      if (req.method === 'DELETE' && path === '/api/gateway/usage')
        return json(res, 200, usageLog.clear());
      const usageDetail = path.match(/^\/api\/gateway\/usage\/([a-zA-Z0-9_-]{1,80})$/);
      if (req.method === 'DELETE' && usageDetail)
        return json(res, 200, usageLog.remove(usageDetail[1]));
      if (req.method === 'GET' && usageDetail) {
        const detail = usageLog.detail(usageDetail[1]);
        if (!detail) throw new ApiError('调用记录不存在或已过期', 404, 'usage_not_found');
        return json(res, 200, detail);
      }
      if (req.method === "POST" && path === "/api/key") {
        const body = await readBody(req, 4096);
        if (!keyPattern.test(body.apiKey) || typeof body.apiKey !== "string")
          throw new ApiError(
            "Key must be klee- followed by 3–251 visible ASCII characters",
            400,
            "invalid_api_key_format",
          );
        if (!managed && !authorized(token(req)))
          throw new ApiError("Invalid API key", 401, "invalid_api_key");
        if (!memoryKey) atomicWrite(keyFile, body.apiKey + "\n");
        apiKey = body.apiKey;
        return json(res, 200, { ok: true });
      }
      if (
        req.method === "GET" &&
        (path === "/api/gateway/status" || path === "/v1/models")
      ) {
        const data = await unifiedCatalog(url.searchParams.get("refresh") === "1");
        if (path === '/v1/models') {
          data.models = selectModels(data.models, url.searchParams);
        }
        return json(
          res,
          200,
          path === "/v1/models"
            ? { object: "list", data: data.models.map(clientModel) }
            : {
                fetchedAt: data.fetchedAt,
                accounts: data.accounts,
                platforms: data.platforms,
                models: data.models,
              },
        );
      }
      if (req.method === "POST" && ['/v1/chat/completions','/v1/responses'].includes(path)) {
        const requestId = res.getHeader('X-Request-ID');
        const responses=path==='/v1/responses',input=await readBody(req, config.chatRequestMaxBytes);
        const requestDeadline = performance.now() + requestTimeoutMs;
        // Leave the probe time to read the fallback response before its 30s first-output deadline.
        const deadline = req.headers['x-klee-probe'] === probeToken
          ? Math.min(requestDeadline, performance.now() + 28000) : requestDeadline;
        const routing = { requestId, generated: false, deadline, requestDeadline, started:performance.now(), session:affinity(req,input ?? {}), emptyRetries:0 };
        if (input?.stream === true) {
          if (responses) responseModel = typeof input.model === 'string' ? input.model : '';
          stopHeartbeat = startHeartbeat(res,heartbeatIntervalMs);
        }
        if (input?.model === 'Klee/image-generation')
          throw new ApiError('请使用 /v1/images/generations',400,'unsupported_model_endpoint');
        const route = isGatewayModelId(input?.model)
          ? await lookup(req, res, resolveRoute(input.model,routing.session.preferred)) : null;
        const canSwitch = error => !routing.generated && !routing.committed && !res.writableEnded && !res.destroyed &&
          !req.aborted && performance.now() < routing.deadline && canRetryBeforeOutput(error);
        if (route?.useCodex) {
          routing.triedCodex = true;
          routing.allowFallback = route.ready;
          const budget = route.ready ? Math.min(30000, (routing.deadline - performance.now()) / 2) : requestTimeoutMs;
          try {
            return await codex.completion(req,res,input,false,responses,routing,budget);
          } catch (error) {
            if (!route.ready || !canSwitch(error)) throw error;
            if(!res.headersSent){
              res.removeHeader('X-Klee-Ignored-Parameters');
              res.removeHeader('X-Klee-Token-Limit-Supported');
            }
          }
        }
        let body;
        try{body=responses?responsesRequest(input):input;}
        catch(error){
          if(responses&&error instanceof ApiError){
            const target=typeof input?.model==='string'?input.model:'';
            const valueType=value=>value===null?'null':Array.isArray(value)?'array':typeof value;
            const reasoning=input?.reasoning,reasoningObject=reasoning&&typeof reasoning==='object'&&!Array.isArray(reasoning);
            const fields=reasoningObject?Object.keys(reasoning).slice(0,16).map(key=>({name:/^[A-Za-z_][A-Za-z0-9_]{0,47}$/.test(key)?key:'[非标准字段名]',type:valueType(reasoning[key])})):[];
            // Validation failures never dispatch a model or capture request contents.
            usageLog.add({id:randomUUID(),requestId,startedAt:Date.now(),model:logLabel(target),upstreamModel:null,platform:null,region:null,account:null,stream:input?.stream===true,attempts:0,status:'failed',httpStatus:error.status,errorCode:logLabel(error.code),errorMessage:logLabel(error.message).slice(0,240),stage:'request_validation',reasoningDetails:{type:valueType(reasoning),fields},durationMs:0,...usageFields(null)},null,null,usageLog.recordVersion());
          }
          throw error;
        }
        if (
          !body ||
          Array.isArray(body) ||
          typeof body.model !== "string" ||
          !body.model.trim() ||
          !Array.isArray(body.messages) ||
          !body.messages.length ||
          !body.messages.every(
            (m) =>
              m &&
              typeof m === "object" &&
              !Array.isArray(m) &&
              typeof m.role === "string",
          ) ||
          (body.stream !== undefined && typeof body.stream !== "boolean")
        )
          throw new ApiError(
            "A model and nonempty valid messages array are required; stream must be boolean",
            400,
            "invalid_request",
          );

        try {
          return await chat(req, res, body, responses, route?.data, routing);
        } catch (error) {
          if (!route?.data.canonical.has(body.model) || routing.triedCodex || !canSwitch(error)) throw error;
          // Only the unified entry can switch protocols. Preserve the client's original Responses input.
          const state = await lookup(req, res, codex.snapshot()).catch(() => null);
          if (!state || !canSwitch(error)) throw error;
          const model = state.models.find(m => m.id === body.model);
          const remaining = routing.deadline - performance.now();
          if (!model || !(model.availableAccounts ?? codexCandidates(state, model).length) || remaining <= 0) throw error;
          return await codex.completion(req,res,input,false,responses,routing,remaining);
        }
      }
      throw new ApiError("Endpoint not found", 404, "not_found");
    } catch (error) {
      const message =
          error instanceof ApiError ? error.message : "Gateway request failed",
        code = error instanceof ApiError ? error.code : "gateway_error";
      const visible = external ? clientError({message, code, status:error.status}) : {message, code};
      if (!res.headersSent && !res.destroyed) {
        if (['qoder_resource_limit','trae_rate_limited'].includes(code) && Number.isInteger(error.retryAfterSeconds))
          res.setHeader('Retry-After', error.retryAfterSeconds);
        json(res, error instanceof ApiError ? error.status : 502, {
          error: { ...visible, retryable: code === 'trae_rate_limited', ...(!external && Array.isArray(error.attempts) ? { attempts: error.attempts } : {}) },
        });
      } else if (responseModel !== undefined && !res.destroyed && !res.writableEnded) {
        await createResponsesOutput(res,{model:responseModel,stream:true}).fail(error);
      } else if (!res.destroyed && !res.writableEnded)
        res.end(
          "data: " +
            JSON.stringify({
              error: {
                ...visible,
                retryable: false,
              },
            }) +
            "\n\n",
        );
    } finally { stopHeartbeat?.(); releaseRequest?.(); }
  });
  server.requestTimeout = 120000;
  server.headersTimeout = 15000;
  server.on('listening', () => schedules.start());
  return {
    server,
    config,
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, network.host, () => {
          server.off("error", reject);
          resolve();
        });
      });
    },
    async close() {
      usageLog.close();
      for (const controller of controllers) controller.abort();
      await modelTests.close();
      await schedules.close();
      await codex.close();
      if (server.listening)
        await new Promise((resolve) => {
          server.closeAllConnections();
          server.close(resolve);
        });
    },
  };
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  try {
    const gateway = await createGateway();
    await gateway.listen();
    console.log(
      "KleeAPI gateway ready: http://127.0.0.1:" +
        gateway.config.ports.gateway +
        "/admin",
    );
    for (const signal of ["SIGINT", "SIGTERM"])
      process.once(signal, async () => {
        await gateway.close();
        process.exit(0);
      });
  } catch {
    console.error(
      "Gateway startup failed. Check ports, configuration and the gateway key file.",
    );
    process.exitCode = 1;
  }
}
