import { parseLoginCallback } from './login-callback.mjs';
import { capabilities, selectModels } from "./model-capabilities.mjs";
import { isAdminPage, serveFrontend } from "./web.mjs";
import { localKey } from "./local-key.mjs";
import { createAdminAuth } from "./admin-auth.mjs";
import { clientError, clientModel } from "./public-api.mjs";
import { gatewayNetwork, allowsExtensionOrigin } from "./network.mjs";
import { readOnboarding, saveOnboarding } from "./onboarding.mjs";
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID, createHash } from "node:crypto";
import { loadConfig, root, credentialRefreshWindowMs } from "./config.mjs";
import { AccountStore, atomicWrite } from "./store.mjs";
import {
  ApiError,
  json,
  readBody,
  sessionRevoked,
  upstreamUnauthorized,
} from "./http.mjs";
import { relayCompletion } from "./stream.mjs";
import { watchCompletion } from "./completion-watch.mjs";
import { toolNamespaces } from "./responses-compat.mjs";
import { responsesRequest } from "./responses.mjs";
import { createPool } from "./pool.mjs";
import { mapAccounts } from "./concurrency.mjs";
import { isUpstreamModelId } from "./gateway-models.mjs";
import { checkinTarget, checkinFailure } from "./checkin.mjs";
import workbuddy from "../Klee-workbuddy-web/provider.mjs";
import { authEvent, withRecovery } from "../Klee-workbuddy-web/recovery.mjs";
import trae from "../Klee-trae-web/provider.mjs";
import qoder from "../Klee-qoder-web/provider.mjs";

const adapters = { workbuddy, trae, qoder };
const folder = { workbuddy: "WorkBuddy", trae: "Trae", qoder: "Qoder" };
const deviceFields = [
  "deviceId",
  "reqSource",
  "deviceBrand",
  "deviceType",
  "osVersion",
  "appVersion",
];

/** 每个平台一份状态与监听器；账号只手动切换，对话不排队、不自动重试或换号。 */
export async function createService({
  platform,
  base = root,
  adapter = adapters[platform],
  protectKey,
  callback = true,
  poolTimeoutMs = 300000,
  idleTimeoutMs,
} = {}) {
  if (!adapter || !Object.hasOwn(folder, platform))
    throw Error("Unknown platform");
  const config = loadConfig(base),
    port = config.ports[platform],
    dir = join(base, folder[platform] + "-Chat", "data", folder[platform]);
  const admin = createAdminAuth(base);
  const store = await new AccountStore({
    platform,
    dir,
    normalize: adapter.normalize,
    protectKey,
  }).init();
  function deviceContext(input) {
    if (
      !input ||
      ![1, 2].includes(input.reqSource) ||
      typeof input.deviceId !== "string" ||
      !input.deviceId.trim() ||
      !/^[\x20-\x7e]{1,512}$/.test(input.deviceId)
    )
      return null;
    return Object.fromEntries(
      deviceFields
        .filter(
          (field) =>
            field === "reqSource" ||
            (typeof input[field] === "string" &&
              /^[\x20-\x7e]{1,512}$/.test(input[field])),
        )
        .map((field) => [field, input[field]]),
    );
  }
  const pending = new Map(),
    refreshing = new Map();
  let checking = false,
    modelCache = null,
    callbackAvailable = false;
  const renewedShortTokens = new Map();
  if (platform === "workbuddy") {
    adapter = withRecovery(adapter, {
      store, refreshing, refresh: refreshAccount, reject: rejectUnauthorized,
      stamp: account => credentialStamp(account),
    });
  }
  const pool = createPool({
    platform,
    chatLimitFile: join(dir, 'chat-cooldowns.json'),
    store,
    adapter,
    fresh,
    chatConcurrency: config.chatConcurrency,
    poolQueryConcurrency: config.poolQueryConcurrency,
    poolRefreshIntervalSeconds: config.poolRefreshIntervalSeconds,
  });
  const origins = new Set(
    Object.values(config.ports).flatMap((p) => [
      "http://127.0.0.1:" + p,
      "http://localhost:" + p,
    ]),
  );
  if (process.env.KLEE_DEV_ORIGIN === "http://127.0.0.1:15173")
    origins.add(process.env.KLEE_DEV_ORIGIN);
  const token = (req) =>
    /^Bearer /i.test(req.headers.authorization || "")
      ? req.headers.authorization.slice(7)
      : "";

  const credentialStamp = (account, device = false) =>
    createHash("sha256")
      .update(
        JSON.stringify(
          device
            ? [
                account.deviceToken,
                account.deviceRefreshToken,
                account.deviceExpiresAt,
                account.region,
              ]
            : [
                account.accessToken,
                account.refreshToken,
                account.expiresAt,
                account.region,
                account.deviceId,
              ],
        ),
      )
      .digest("hex");
  function renewalDue(account, device = false) {
    const expiresAt = Number(
        device ? account.deviceExpiresAt : account.expiresAt,
      ),
      now = Date.now();
    if (device && (!Number.isFinite(expiresAt) || expiresAt <= 0)) return true;
    if (
      !Number.isFinite(expiresAt) ||
      expiresAt <= 0 ||
      expiresAt >= now + credentialRefreshWindowMs
    )
      return false;
    return (
      expiresAt <= now + 300000 ||
      renewedShortTokens.get(account.uid)?.[device ? "device" : "access"] !==
        credentialStamp(account, device)
    );
  }
  async function fresh(account, force = false) {
    const due =
      renewalDue(account) ||
      (platform === "qoder" &&
        account.deviceRefreshToken &&
        renewalDue(account, true));
    if (
      !force &&
      (!due ||
        !(
          account.refreshToken ||
          (platform === "qoder" && account.deviceRefreshToken)
        ))
    )
      return account;
    return refreshAccount(account);
  }

  /** 同一账号共用在途刷新，避免并发轮换 refreshToken；聊天请求仍独立执行。 */
  function refreshAccount(account, options) {
    if (!refreshing.has(account.uid))
      refreshing.set(
        account.uid,
        (async () => {
          const original = structuredClone(account);
          let changes;
          try {
            changes = await adapter.refresh(account, options);
          } catch (error) {
            throw await rejectUnauthorized(error, original, "refresh");
          }
          const next = { ...account, ...changes };
          // 令牌刷新未修改的设备字段交给当前存储，避免覆盖刷新期间刚同步的绑定。
          for (const key of [
            ...deviceFields,
            "machineId",
            "devicePrivateKey",
            "deviceRegistered",
            "oauthClientId",
          ])
            if (next[key] === original[key]) delete next[key];
          const saved = await store.saveRefreshed(original, next);
          // 平台新发令牌本来就短于五天时复用到真正临期，避免每个请求都轮换一次。
          const recent = { ...renewedShortTokens.get(account.uid) };
          for (const [key, field, device] of [
            ["access", "expiresAt", false],
            ["device", "deviceExpiresAt", true],
          ]) {
            const expiresAt = Number(saved[field]);
            if (
              !Number.isFinite(expiresAt) ||
              expiresAt <= 0 ||
              expiresAt >= Date.now() + credentialRefreshWindowMs
            )
              delete recent[key];
            else if (
              credentialStamp(saved, device) !==
              credentialStamp(original, device)
            )
              recent[key] = credentialStamp(saved, device);
          }
          if (Object.keys(recent).length)
            renewedShortTokens.set(account.uid, recent);
          else renewedShortTokens.delete(account.uid);
          return saved;
        })().finally(() => refreshing.delete(account.uid)),
      );
    return refreshing.get(account.uid);
  }

  const deviceReauth = () =>
    new ApiError(
      "Qoder 设备授权已失效，请在账号管理中使用「官方登录」重新授权该账号。",
      401,
      "qoder_device_reauth_required",
    );
  /** 仅在明确吊销、没有续期凭据或续期本身被拒绝时标记，保留原凭据。 */
  async function rejectUnauthorized(error, account, operation = "request") {
    if (platform !== "workbuddy" || !upstreamUnauthorized(error)) return error;
    const marked = await store.requireReauth(account.uid, account.accessToken).catch(() => false);
    if (marked) authEvent(account, operation, sessionRevoked(error) ? "revoked" :
      operation === "refresh" ? "refresh_rejected" : "no_refresh_token");
    const message = sessionRevoked(error)
      ? "WorkBuddy 登录会话已被上游吊销，请重新登录该账号"
      : "WorkBuddy 登录凭证已被上游拒绝，请重新登录该账号";
    return new ApiError(message, 401, "workbuddy_reauth_required");
  }

  /** Qoder 的活动和额度读取收到 401 时，复用已轮换的授权或续期一次后重读。 */
  async function readWithDeviceRecovery(account, read) {
    try {
      return { account, data: await read(account) };
    } catch (error) {
      if (!upstreamUnauthorized(error)) throw error;
      if (platform === "workbuddy")
        throw await rejectUnauthorized(error, account);
      if (platform !== "qoder") throw error;
    }
    try {
      await refreshing.get(account.uid);
      const current = store.get(account.uid);
      if (current.enabled === false) throw new ApiError("账号已停用", 403);
      if (
        current.deviceToken !== account.deviceToken ||
        current.deviceRefreshToken !== account.deviceRefreshToken
      )
        account = current;
      else {
        if (!current.deviceRefreshToken) throw deviceReauth();
        account = await refreshAccount(current, { deviceOnly: true });
      }
    } catch (error) {
      if (
        error.code === "upstream_http_error" &&
        [400, 401, 403].includes(error.status)
      )
        throw deviceReauth();
      throw error;
    }
    try {
      return { account, data: await read(account) };
    } catch (error) {
      if (upstreamUnauthorized(error)) throw deviceReauth();
      throw error;
    }
  }
  async function importAccount(input, accept = () => true, target) {
    const account = await adapter.normalize(input);
    if (!accept())
      throw new ApiError("登录请求已取消或过期", 409, "login_canceled");
    if (
      !account?.uid ||
      typeof account.uid !== "string" ||
      !account.accessToken
    )
      throw new ApiError("登录 JSON 缺少有效账号或令牌");
    // 重新导入的凭据和设备信息需重新核验绑定。
    if (platform === "trae") account.desktopBound = false;
    if (
      target &&
      (account.uid !== target.uid ||
        (account.region || "cn") !== (target.region || "cn"))
    )
      throw new ApiError(
        "登录账号或区域与原账号不匹配，请切换到原账号后重试。",
        409,
        "login_account_mismatch",
      );
    // 定向登录沿用刷新时的凭据比对，保留启用状态和当前账号。
    const saved = target
      ? await store.saveRefreshed(target, account)
      : await store.save(account, true);
    renewedShortTokens.delete(saved.uid);
    modelCache = null;
    pool.invalidate(saved.uid);
    return {
      account: store.list().find((a) => a.uid === saved.uid),
      ...(target ? {} : { credential: saved }),
    };
  }

  async function models(force) {
    const account = await fresh(store.selected());
    if (!modelCache) {
      try {
        const saved = JSON.parse(
          readFileSync(join(dir, "models.json"), "utf8"),
        );
        if (saved.uid === account.uid && Array.isArray(saved.data))
          modelCache = saved;
      } catch {}
    }
    if (
      !force &&
      modelCache?.uid === account.uid &&
      Date.now() - Date.parse(modelCache.updated_at) < 300000
    )
      return {
        ...modelCache,
        source: "cache",
        fetchedAt: modelCache.updated_at,
      };
    try {
      let entries;
      try {
        entries = await adapter.models(account);
      } catch (error) {
        throw await rejectUnauthorized(error, account);
      }
      if (!Array.isArray(entries) || !entries.length)
        throw new ApiError("平台没有返回模型目录", 502);
      const updated_at = new Date().toISOString(),
        result = {
          object: "list",
          platform,
          uid: account.uid,
          data: entries.map((m) => ({
            ...m,
            object: "model",
            owned_by: platform,
          })),
          updated_at,
        };
      atomicWrite(join(dir, "models.json"), JSON.stringify(result, null, 2));
      atomicWrite(
        join(dir, "models.txt"),
        result.data.map((m) => m.id).join("\n") + "\n",
      );
      modelCache = result;
      return { ...result, source: "account", fetchedAt: updated_at };
    } catch (error) {
      // 会话已被吊销时不能再用上次目录掩盖问题，必须提示重新登录。
      if (error.code === "workbuddy_reauth_required") throw error;
      if (modelCache?.uid === account.uid)
        return {
          ...modelCache,
          source: "cache",
          fetchedAt: modelCache.updated_at,
          warning: "平台目录未能刷新，显示此账号的上次结果",
        };
      throw error;
    }
  }

  const mapAccountReads = (read) => mapAccounts(store.list(), read);

  const checkinReads = new Map();
  /** Qoder 只共享同一凭据正在执行的查询，领取前后的复查始终直接请求上游。 */
  function readCheckin(account) {
    if (platform !== "qoder")
      return readWithDeviceRecovery(account, (current) =>
        adapter.checkin(current),
      ).then((result) => result.data);
    const key = JSON.stringify([
      account.uid,
      account.region,
      account.providerUid,
      account.deviceToken,
      account.accessToken,
    ]);
    if (!checkinReads.has(key)) {
      const task = readWithDeviceRecovery(account, (current) =>
        adapter.checkin(current),
      ).then((result) => result.data);
      checkinReads.set(
        key,
        task.finally(() => checkinReads.delete(key)),
      );
    }
    return checkinReads.get(key);
  }

  async function monitor() {
    const accounts = await mapAccountReads(async (summary) => {
      const row = {
        ...summary,
        platform,
        unit:
          platform === "qoder"
            ? summary.region === "cn"
              ? "Qoder CN Credits"
              : "Qoder Global Credits"
            : folder[platform] + " 积分",
        remaining: null,
        limit: null,
        used: null,
        packages: [],
        unlimited: false,
        checkin: null,
        checkinError: null,
        quotaError: null,
      };
      if (!summary.enabled) {
        row.quotaError = "账号已停用";
        return row;
      }
      let account;
      try {
        account = await fresh(store.get(summary.uid));
        row.expiresAt = account.expiresAt || null;
        row.status =
          account.expiresAt && account.expiresAt <= Date.now()
            ? "expired"
            : "ready";
      } catch (error) {
        const needsLogin = error?.code === "workbuddy_reauth_required";
        row.status = needsLogin ? "reauth" : "expired";
        row.quotaError = needsLogin
          ? error.message
          : "登录刷新失败，请重新登录";
        return row;
      }
      const [quota, daily] = await Promise.allSettled([
        readWithDeviceRecovery(account, (current) =>
          adapter.quota(current),
        ).then((result) => result.data),
        readCheckin(account),
      ]);
      if (quota.status === "fulfilled") {
        Object.assign(row, quota.value);
        // 上游重新接受授权后清除吊销标记，账号自动恢复可用。
        if (
          daily.status !== "rejected" ||
          daily.reason?.code !== "workbuddy_reauth_required"
        )
          await store
            .clearReauth(account.uid, account.accessToken)
            .catch(() => {});
        if (Number.isFinite(row.remaining))
          await store.updateCredits(account.uid, row.remaining);
        pool.invalidate(account.uid, false);
      } else row.quotaError = quota.reason.message || "额度查询失败";
      if (daily.status === "fulfilled") row.checkin = daily.value;
      else row.checkinError = daily.reason.message || "签到状态查询失败";
      // 本轮被上游拒绝授权时以落盘标记为准，避免界面继续显示可用。
      if (
        store.list().find((item) => item.uid === summary.uid)?.status ===
        "reauth"
      )
        row.status = "reauth";
      return row;
    });
    return {
      platform,
      unit: folder[platform] + " 积分",
      fetchedAt: Date.now(),
      accounts,
    };
  }

  /** 查询全部账号本轮状态，不领取奖励，也不重复读取额度；查询失败保持未知。 */
  async function checkinStatus() {
    const accounts = await mapAccountReads(async (summary) => {
      const row = {
        ...summary,
        checkedIn: null,
        status: "unknown",
        message: "签到状态尚未确认",
      };
      if (platform === "trae")
        row.checkinDeviceReady =
          summary.deviceRegistered === true || summary.desktopBound === true;
      if (!summary.enabled) {
        row.status = "skipped";
        row.message = "账号已停用";
        return row;
      }
      try {
        const account = await fresh(store.get(summary.uid)),
          daily = await readCheckin(account);
        for (const key of ["reward", "campaignId", "startsAt", "endsAt"])
          if (daily?.[key] !== undefined) row[key] = daily[key];
        if (typeof daily?.checkedIn === "boolean")
          row.checkedIn = daily.checkedIn;
        if (typeof daily?.deviceCheckedIn === "boolean")
          row.deviceCheckedIn = daily.deviceCheckedIn;
        if (daily?.checkedIn === true) {
          row.status = "already";
          row.message = platform === "qoder" ? "本轮已签到" : "今日已签到";
        } else if (daily?.enabled === false) {
          row.status = "no_activity";
          row.message = "当前没有可领取的签到活动";
        } else if (daily?.enabled === true && daily?.checkedIn === false) {
          row.status = "available";
          row.message = platform === "qoder" ? "本轮未签到" : "今日未签到";
        }
      } catch (error) {
        checkinFailure(
          row,
          platform === "qoder" && upstreamUnauthorized(error)
            ? deviceReauth()
            : error instanceof ApiError
              ? error
              : new Error("签到状态查询失败，请稍后刷新"),
        );
      }
      return row;
    });
    return { platform, fetchedAt: Date.now(), accounts };
  }

  async function checkinOne(
    input,
    { confirmBalance = false, poolSweep = false } = {},
  ) {
    const result = {
      uid: input.uid,
      nickname: input.nickname,
      region: input.region,
      status: "failed",
      checkedIn: null,
      message: "签到失败",
      balanceBefore: null,
      balanceAfter: null,
    };
    if (input.enabled === false)
      return { ...result, status: "skipped", message: "账号已停用" };
    let account;
    try {
      let initial = await fresh(input);
      if (poolSweep) account = initial;
      const { account: authorized, data: before } =
        await readWithDeviceRecovery(initial, (current) =>
          adapter.checkin(current),
        );
      account = authorized;
      if (typeof before.checkedIn === "boolean")
        result.checkedIn = before.checkedIn;
      if (poolSweep && typeof before.deviceCheckedIn === "boolean")
        result.deviceCheckedIn = before.deviceCheckedIn;
      for (const key of ["reward", "campaignId", "startsAt", "endsAt"])
        if (before[key] !== undefined) result[key] = before[key];
      if (before.checkedIn) {
        result.status = "already";
        result.message = "今日已签到";
      } else if (poolSweep && before.deviceCheckedIn === true) {
        checkinFailure(
          result,
          new ApiError(
            "签到设备今日已领取，当前账号未确认签到",
            502,
            "trae_9095",
          ),
        );
      } else if (!before.enabled) {
        result.status = "no_activity";
        result.message = "当前没有可领取的签到活动";
      } else if (
        poolSweep &&
        (before.checkedIn !== false || before.enabled !== true)
      ) {
        result.status = "unknown";
        result.message = "签到状态尚未确认";
      } else {
        try {
          result.balanceBefore = (await adapter.quota(account)).remaining;
        } catch {}
        let claimError;
        try {
          await adapter.claim(account, before);
        } catch (error) {
          claimError = error;
        }
        let after;
        try {
          after = await adapter.checkin(account, before);
        } catch {}
        if (poolSweep && typeof after?.deviceCheckedIn === "boolean")
          result.deviceCheckedIn = after.deviceCheckedIn;
        if (
          after &&
          (!before.campaignId || after.campaignId === before.campaignId) &&
          typeof after.checkedIn === "boolean"
        )
          result.checkedIn = after.checkedIn;
        // 活动跨轮时只能确认原领取窗口，不能把另一活动的状态作为本次成功依据。
        if (
          after?.checkedIn &&
          (!before.campaignId || after.campaignId === before.campaignId)
        ) {
          result.status = claimError ? "already" : "claimed";
          result.message = claimError
            ? "本轮已签到（复查确认）"
            : "签到状态已确认";
        } else if (claimError) {
          checkinFailure(result, claimError);
        } else {
          result.status = "pending";
          result.message = "领取请求已提交，签到结果尚未确认，请核对官方记录";
        }
        if (poolSweep && claimError?.code === "trae_9095")
          result.errorCode = claimError.code;
      }
    } catch (error) {
      checkinFailure(
        result,
        platform === "qoder" && upstreamUnauthorized(error)
          ? deviceReauth()
          : error,
      );
    }
    let recordedQuota = false;
    if (account)
      try {
        const quota = await adapter.quota(account);
        result.balanceAfter = Number.isFinite(quota.remaining)
          ? quota.remaining
          : null;
        if (result.balanceAfter !== null) {
          if (poolSweep) {
            await store.saveRefreshed(account, {
              uid: account.uid,
              credits: result.balanceAfter,
            });
            pool.recordQuota(account.uid, quota);
            recordedQuota = true;
          } else await store.updateCredits(account.uid, result.balanceAfter);
        }
      } catch {
        result.balanceAfter = null;
      }
    if (poolSweep && result.balanceAfter === null)
      result.balanceError = "未能确认并写回实际余额";
    if (result.status === "claimed" && confirmBalance) {
      const reward = Number(result.reward);
      const matchesReward =
        Number.isFinite(result.balanceBefore) &&
        Number.isFinite(result.balanceAfter) &&
        Number.isFinite(reward) &&
        reward > 0 &&
        Math.abs(result.balanceAfter - result.balanceBefore - reward) <
          0.000001;
      result.message = matchesReward
        ? "签到已确认，积分余额增加 " + reward
        : "签到已确认，到账金额待核对";
    } else if (
      result.status === "claimed" &&
      result.balanceBefore !== null &&
      result.balanceAfter === result.balanceBefore
    )
      result.message += "，当前查询余额未变化，请核对官方积分明细";
    else if (result.status === "claimed" && result.balanceAfter === null)
      result.message += "，余额暂未能读取";
    if (!recordedQuota) pool.invalidate(input.uid, false);
    return result;
  }

  async function sweepTraePool(accountId, targetUid) {
    if (checking) throw new ApiError("签到正在进行，请等待本次结果", 409);
    checking = true;
    try {
      // 兼容旧脚本的 accountId 参数，只校验账号存在，不再借用它的设备。
      if (accountId !== undefined) store.get(accountId);
      const accounts = [];
      const summaries = targetUid
        ? [store.list().find((account) => account.uid === targetUid)]
        : store.list();
      if (targetUid && !summaries[0]) throw new ApiError("账号不存在", 404);
      for (const { uid, nickname } of summaries) {
        const account = store.state.accounts.find((item) => item.uid === uid);
        let reason;
        if (!account) reason = "账号已删除";
        else if (account.enabled === false) reason = "账号已停用";
        if (reason) {
          accounts.push({
            uid,
            nickname,
            enabled: account?.enabled !== false,
            status: "skipped",
            checkedIn: null,
            message: reason,
          });
          continue;
        }
        const result = await checkinOne(structuredClone(account), {
          confirmBalance: true,
          poolSweep: true,
        });
        accounts.push({ ...result, enabled: true });
      }
      return { platform, fetchedAt: Date.now(), accounts, stopped: false };
    } finally {
      checking = false;
    }
  }

  async function claimCheckins(body) {
    if (checking) throw new ApiError("签到正在进行，请等待本次结果", 409);
    if (platform === "trae")
      return sweepTraePool(
        undefined,
        body.all === true ? undefined : body.uid || store.selected().uid,
      );
    checking = true;
    try {
      const accounts = body.all
        ? store.state.accounts.map((a) => structuredClone(a))
        : [body.uid ? store.get(body.uid) : store.selected()];
      return {
        platform,
        fetchedAt: Date.now(),
        accounts: await mapAccounts(accounts, checkinOne),
      };
    } finally {
      checking = false;
    }
  }

  function pruneLogins() {
    for (const [id, entry] of pending)
      if (Date.now() - entry.createdAt > 600000) pending.delete(id);
  }
  async function pollLogin(id) {
    pruneLogins();
    const entry = pending.get(id);
    if (!entry) throw new ApiError("登录请求已过期，请重新打开登录页", 404);
    if (
      entry.status === "pending" &&
      typeof adapter.pollLogin === "function" &&
      Date.now() > (entry.nextCheck || 0)
    ) {
      entry.nextCheck = Date.now() + 1500;
      if (!entry.polling)
        entry.polling = (async () => {
          try {
            const result = await adapter.pollLogin(entry.data);
            if (result.status === "ready" && pending.get(id) === entry) {
              const imported = await importAccount(
                result.account,
                () =>
                  pending.get(id) === entry &&
                  Date.now() - entry.createdAt <= 600000,
                entry.target,
              );
              Object.assign(entry, imported, { status: "ready" });
            }
          } catch (error) {
            entry.status = "failed";
            entry.message = error.message;
          } finally {
            entry.polling = null;
            if (entry.status !== "pending") delete entry.target;
          }
        })();
      await entry.polling;
    }
    return {
      status: entry.status === "processing" ? "pending" : entry.status,
      ...(entry.message ? { message: entry.message } : {}),
      ...(entry.status === "ready"
        ? { account: entry.account, credential: entry.credential }
        : {}),
    };
  }
  async function authorize(req, res, manual) {
    if (!manual && req.method !== "GET") {
      res.writeHead(405);
      res.end();
      return;
    }
    const url = manual?.url ?? "http://127.0.0.1:18080" + req.url;
    pruneLogins();
    const [id, entry] =
      [...pending].find(
        ([key, e]) =>
          (!manual || key === manual.id) && e.status === "pending" && adapter.matchesCallback?.(e.data, url),
      ) ?? [];
    if (!entry) {
      if (manual) throw new ApiError("登录请求不匹配或已过期",400,"invalid_callback");
      res.writeHead(400, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end("登录请求不匹配或已经过期，请回到 KleeAPI 重新登录。");
      return;
    }
    // 完成官方回调后再次核对待登录记录，取消或过期的请求不能保存账号。
    entry.status = "processing";
    try {
      const imported = await importAccount(
        await adapter.completeLogin(entry.data, url),
        () =>
          pending.get(id) === entry && Date.now() - entry.createdAt < 600000,
      );
      Object.assign(entry, imported, { status: "ready" });
      if (manual) return json(res,200,{ok:true});
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end("登录完成，请返回 KleeAPI 管理页面。");
    } catch {
      entry.status = "failed";
      entry.message = "登录回调未能完成，请重新登录。";
      if (manual) throw new ApiError(entry.message,400,"invalid_callback");
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(entry.message);
    }
  }

  const server = createServer(async (req, res) => {
    let poolRequest = false, external = false;
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    try {
      const validHost = ["127.0.0.1:" + port, "localhost:" + port];
      if (!validHost.includes(req.headers.host))
        throw new ApiError("无效的本机 Host", 400);
      const url = new URL(req.url, "http://127.0.0.1:" + port),
        path = url.pathname;
      external = path.startsWith('/v1/');
      if (req.headers.origin) {
        if (
          !origins.has(req.headers.origin) &&
          !allowsExtensionOrigin(req.headers.origin, path)
        )
          throw new ApiError("不允许的跨站请求", 403);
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
      // 旧书签回到网关控制台，保留已校验的本机主机名和当前标签页。
      if (
        (req.method === "GET" || req.method === "HEAD") &&
        (path === "/" || isAdminPage(path))
      ) {
        const host = req.headers.host.split(":")[0];
        const location =
          "http://" +
          host +
          ":" +
          config.ports.gateway +
          (path === "/" ? "/admin" : path) +
          url.search;
        res.writeHead(302, { Location: location, "Cache-Control": "no-store" });
        res.end();
        return;
      }
      if (serveFrontend(req, res, path, base)) return;
      if (admin && await admin.handle(req,res,path,origins)) return;
      if (req.method === "GET" && path === "/api/config")
        return json(res, 200, {
          name: "KleeAPI",
          platform,
          ports: config.ports,
          gatewayLanAccess: config.gateway.lanAccess,
          gatewayLanBaseURLs: gatewayNetwork(config).baseURLs,
          onboarding: readOnboarding(base),
        });
      if (req.method === "GET" && path === "/health")
        return json(res, 200, { ok: true, name: "KleeAPI", platform });
      if (req.method === "POST" && path === "/api/key/local")
        return await localKey(
          req,
          res,
          origins,
          () => store.apiKey,
          (value) => store.replaceKey(value, store.apiKey),
        );
      const managed = admin?.hasSession(req);
      if (!managed && !store.authorized(token(req)))
        throw new ApiError("API Key 无效", 401, "invalid_api_key");
      if (req.method === "POST" && path === "/api/onboarding")
        return json(
          res,
          200,
          saveOnboarding(base, platform, await readBody(req, 4096)),
        );
      if (req.method === "GET" && path === "/api/accounts")
        return json(res, 200, {
          accounts: store
            .list()
            .map((account) =>
              platform === "trae"
                ? {
                    ...account,
                    checkinDeviceReady:
                      account.deviceRegistered === true ||
                      account.desktopBound === true,
                  }
                : account,
            ),
          activeUid: store.state.activeUid,
          warning: store.warning || undefined,
        });
      if (req.method === "POST" && path === "/api/key") {
        const body = await readBody(req, 4096);
        store.replaceKey(body.apiKey, managed ? store.apiKey : token(req));
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && path === "/api/accounts/import") {
        const body = await readBody(req, 6 * 1024 * 1024);
        const imported = await importAccount(body.json);
        return json(res, 200, managed ? {account:imported.account} : imported);
      }
      if (req.method === "POST" && path === "/api/accounts/desktop") {
        if (!adapter.desktop) throw new ApiError("此平台不支持读取桌面登录");
        const imported = await importAccount(await adapter.desktop());
        return json(res, 200, managed ? {account:imported.account} : imported);
      }
      const match = path.match(
        /^\/api\/accounts\/([^/]+)(?:\/(export|refresh|device))?$/,
      );
      if (match) {
        const uid = decodeURIComponent(match[1]),
          action = match[2];
        if (req.method === "GET" && action === "export")
          return json(res, 200, store.get(uid));
        if (req.method === "POST" && action === "device") {
          if (!adapter.syncDevice)
            throw new ApiError("此平台不支持同步本机设备");
          if (checking)
            throw new ApiError("签到正在进行，请等待结果后同步设备", 409);
          checking = true;
          try {
            await readBody(req, 4096);
            const old = store.get(uid),
              binding = await adapter.syncDevice(old);
            if (
              typeof binding?.deviceId !== "string" ||
              !binding.deviceId ||
              ![1, 2].includes(binding.reqSource)
            )
              throw new ApiError("官方设备信息无效", 502);
            if (platform === "trae" && !deviceContext(binding))
              throw new ApiError("本机设备信息无效", 502);
            if (
              platform === "trae" &&
              old.deviceRegistered &&
              binding.deviceId !== old.deviceId
            )
              throw new ApiError(
                "此账号已绑定独立授权设备，无需同步另一台设备；如需更换，请重新官方登录",
                409,
                "trae_device_identity_mismatch",
              );
            const changes = Object.fromEntries(
              deviceFields
                .filter((key) => binding[key] !== undefined)
                .map((key) => [key, binding[key]]),
            );
            await store.saveRefreshed(old, {
              ...changes,
              uid,
              ...(platform === "trae" ? { desktopBound: true } : {}),
            });
            pool.invalidate(uid);
            return json(res, 200, {
              ok: true,
              account: store.list().find((a) => a.uid === uid),
            });
          } finally {
            checking = false;
          }
        }
        if (req.method === "POST" && action === "refresh") {
          const old = store.get(uid);
          if (
            !old.refreshToken &&
            !(platform === "qoder" && old.deviceRefreshToken)
          )
            throw new ApiError("账号没有刷新令牌，请重新登录");
          const next = await fresh(old, true);
          modelCache = null;
          pool.invalidate(uid);
          return json(res, 200, {
            account: store.list().find((a) => a.uid === uid),
            ...(!managed ? {credential:next} : {}),
            ...(next.refreshWarning ? { warning: next.refreshWarning } : {}),
          });
        }
        if (req.method === "PATCH" && !action) {
          await store.patch(uid, await readBody(req, 4096));
          modelCache = null;
          pool.invalidate(uid);
          return json(res, 200, { ok: true });
        }
        if (req.method === "DELETE" && !action) {
          await store.remove(uid);
          renewedShortTokens.delete(uid);
          modelCache = null;
          pool.invalidate(uid);
          return json(res, 200, { ok: true });
        }
      }
      if (req.method === "GET" && path === "/api/pool") {
        const model = url.searchParams.get("model");
        if (model !== null && !isUpstreamModelId(model))
          throw new ApiError("无效的号池模型 ID", 400, "invalid_model");
        return json(
          res,
          200,
          await pool.snapshot({
            force: url.searchParams.get("refresh") === "1",
            model,
          }),
        );
      }
      if (req.method === "POST" && path === "/api/pool/chat/completions") {
        poolRequest = true;
        // The gateway already checks the public request limit. Allow room for the routing envelope and model ID rewrite.
        const input = await readBody(
            req,
            config.chatRequestMaxBytes + 64 * 1024,
          ),
          body = input?.request;
        if (
          typeof input?.uid !== "string" ||
          !input.uid ||
          !Array.isArray(body?.messages) ||
          !body.messages.length ||
          !body.messages.every(
            (m) =>
              m &&
              typeof m === "object" &&
              !Array.isArray(m) &&
              typeof m.role === "string",
          ) ||
          typeof body.model !== "string" ||
          !body.model.trim()
        )
          throw new ApiError("需要 uid、model 和有效的非空 messages 数组");
        const controller = new AbortController();
        const stream = body.stream === true || input.streamProgress === true;
        const watch = watchCompletion(req, res, controller, {
          firstMs: poolTimeoutMs,
          idleMs: idleTimeoutMs,
          stream,
          firstError: () =>
            new ApiError("等待模型首次输出超时", 504, "upstream_timeout"),
        });
        let result;
        try {
          result = await pool.chat(input.uid, body, {
            signal: controller.signal,
            responses: platform === "workbuddy" && input.responses === true,
          });
          return await relayCompletion(result.response, res, {
            stream,
            model: body.model,
            format: adapter.streamFormat,
            platform,
            reportToolProgress: input.toolProgress === true,
            internal: true,
            onRateLimit: delay => pool.limitChat(input.uid, delay, body.model),
            signal: controller.signal,
            finalizeUsage: result.finalizeUsage,
            onProgress: watch.progress,
          });
        } catch (error) {
          throw controller.signal.reason || error;
        } finally {
          watch.finish();
          result?.release();
        }
      }
      if (req.method === "GET" && ["/v1/models","/api/models"].includes(path)) {
        const catalog = await models(url.searchParams.get("refresh") === "1");
        const rows = catalog.data.map((model) => ({
          ...model,
          ...capabilities(model),
        }));
        if (!external) return json(res, 200, {...catalog, data:rows});
        return json(res, 200, {
          object: "list",
          data: selectModels(rows, url.searchParams).map(clientModel),
        });
      }
      if (req.method === "GET" && path === "/api/monitor")
        return json(res, 200, await monitor());
      if (req.method === "GET" && path === "/api/checkin")
        return json(res, 200, await checkinStatus());
      const desktopBatch =
        platform === "trae" && path === "/api/checkin/desktop";
      if (
        req.method === "POST" &&
        platform === "trae" &&
        (path === "/api/checkin/pool" || desktopBatch)
      ) {
        const body = checkinTarget(await readBody(req, 4096));
        if (
          (desktopBatch && body.all !== true) ||
          body.uid !== undefined ||
          (body.accountId !== undefined &&
            (typeof body.accountId !== "string" ||
              !body.accountId.trim() ||
              body.accountId.length > 512))
        )
          throw new ApiError(
            "请选择批量签到或提供有效的设备参考账号 ID",
            400,
            "invalid_checkin_target",
          );
        return json(res, 200, await sweepTraePool(body.accountId));
      }
      if (req.method === "POST" && path === "/api/checkin") {
        const body = checkinTarget(await readBody(req, 4096));
        return json(res, 200, await claimCheckins(body));
      }
      if (req.method === "POST" && path === "/api/login") {
        pruneLogins();
        if (platform === "trae" && !callbackAvailable && !managed)
          throw new ApiError(
            "登录回调端口 18080 被占用，请先释放该端口或手动导入 JSON",
            503,
          );
        if (pending.size >= 20)
          throw new ApiError("登录请求过多，请取消旧请求后重试", 429);
        const body = await readBody(req, 4096);
        let target;
        if (body.uid !== undefined) {
          if (
            platform !== "workbuddy" ||
            typeof body.uid !== "string" ||
            !body.uid.trim()
          )
            throw new ApiError("重新登录需要有效的 WorkBuddy 账号 ID");
          target = store.get(body.uid);
          if (
            body.region !== undefined &&
            body.region !== (target.region || "cn")
          )
            throw new ApiError(
              "账号区域已变化，请刷新账号后重试。",
              409,
              "account_changed",
            );
        }
        const data = await adapter.startLogin({
            region: target?.region || body.region || "cn",
            callbackURL: "http://127.0.0.1:18080/authorize",
          }),
          id = randomUUID();
        pending.set(id, {
          data,
          target,
          status: "pending",
          createdAt: Date.now(),
        });
        return json(res, 200, {
          id,
          url: data.url,
          expiresAt: Date.now() + 600000,
        });
      }
      const callbackPath = path.match(/^\/api\/login\/([a-f\d-]+)\/callback$/i);
      if (platform === "trae" && managed && callbackPath && req.method === "POST") {
        const body = await readBody(req,32768);
        const url = parseLoginCallback(body?.url,"trae");
        return await authorize(req,res,{id:callbackPath[1],url:url.href});
      }
      const login = path.match(/^\/api\/login\/([a-f\d-]+)$/i);
      if (login && req.method === "GET") {
        const state = await pollLogin(login[1]);
        if (managed) delete state.credential;
        return json(res, 200, state);
      }
      if (login && req.method === "DELETE") {
        pending.delete(login[1]);
        return json(res, 200, { ok: true });
      }
      if (
        req.method === "POST" &&
        ["/v1/chat/completions", "/v1/responses"].includes(path)
      ) {
        const responses = path === "/v1/responses",
          input = await readBody(req, config.chatRequestMaxBytes),
          body = responses ? responsesRequest(input) : input;
        if (
          !Array.isArray(body?.messages) ||
          !body.messages.length ||
          !body.messages.every(
            (m) =>
              m &&
              typeof m === "object" &&
              !Array.isArray(m) &&
              typeof m.role === "string",
          ) ||
          typeof body.model !== "string" ||
          !body.model.trim()
        )
          throw new ApiError("需要 model 和有效的非空 messages 数组");
        const controller = new AbortController();
        const watch = watchCompletion(req, res, controller, {
          firstMs: poolTimeoutMs,
          idleMs: idleTimeoutMs,
          stream: body.stream === true,
          firstError: () =>
            new ApiError("等待模型首次输出超时", 504, "upstream_timeout"),
        });
        try {
          const account = await fresh(store.selected());
          pool.checkChat(account.uid, body.model);
          const response = await adapter.chat(account, body, {
              signal: controller.signal,
              responses: platform === "workbuddy" && responses,
            });
          // 401 在开始转发前抛出，可安全换成「需重新登录」提示。
          try {
            return await relayCompletion(response, res, {
              stream: body.stream === true,
              model: body.model,
              format: adapter.streamFormat,
              platform,
              signal: controller.signal,
              onProgress: watch.progress,
              namespaces: body[toolNamespaces],
              onRateLimit: delay => pool.limitChat(account.uid, delay, body.model),
              responseFormat: responses ? "responses" : "chat",
            });
          } catch (error) {
            throw await rejectUnauthorized(error, account);
          }
        } catch (error) {
          throw controller.signal.reason || error;
        } finally {
          watch.finish();
        }
      }
      if (req.method === "GET" && path === "/status")
        return json(res, 200, { platform, accounts: store.list() });
      throw new ApiError("接口不存在", 404, "not_found");
    } catch (error) {
      if (!res.headersSent && !res.destroyed && error.code === "trae_rate_limited")
        res.setHeader("Retry-After", error.retryAfterSeconds);
      if (external && !res.headersSent && !res.destroyed) {
        const safe = error instanceof ApiError ? error : new ApiError('Klee 请求失败', 500, 'internal_error');
        return json(res, safe.status, {error:{...clientError(safe), ...(safe.retryable ? {retryable:true} : {})}});
      }
      if (!res.headersSent && !res.destroyed)
        json(res, Number.isInteger(error.status) ? error.status : 500, {
          error: {
            message:
              error instanceof ApiError
                ? error.message
                : "本地服务处理失败，请检查配置或重新导入账号",
            code: error.code || "internal_error",
            ...(poolRequest && error.toolIssue
              ? { toolIssue: error.toolIssue }
              : {}),
            ...((poolRequest || error.code === "trae_rate_limited") && error.retryable === true
              ? { retryable: true }
              : {}),
          },
        });
      else if (!res.destroyed) res.end();
    }
  });
  server.requestTimeout = 120000;
  server.headersTimeout = 15000;
  const callbackServer =
    platform === "trae" && callback
      ? createServer((req, res) => {
          if (req.url?.startsWith("/authorize?"))
            authorize(req, res).catch(() => res.end("登录失败，请重新登录"));
          else {
            res.writeHead(404);
            res.end();
          }
        })
      : null;
  return {
    server,
    store,
    config,
    pool,
    async listen() {
      if (callbackServer) {
        try {
          await listen(callbackServer, 18080);
          callbackAvailable = true;
        } catch {
          callbackAvailable = false;
        }
      }
      try {
        await listen(server, port);
      } catch (error) {
        if (callbackServer?.listening) callbackServer.close();
        throw error;
      }
      pool.start();
    },
    async close() {
      const closing = pool.close();
      await Promise.all(
        [server, callbackServer]
          .filter((s) => s?.listening)
          .map(
            (s) =>
              new Promise((r) => {
                s.closeAllConnections();
                s.close(r);
              }),
          ),
      );
      await closing;
    },
  };
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  const platform = (
    process.argv[process.argv.indexOf("--provider") + 1] || ""
  ).toLowerCase();
  try {
    const service = await createService({ platform });
    await service.listen();
    console.log(
      "KleeAPI " +
        platform +
        " ready: http://127.0.0.1:" +
        service.config.ports.gateway +
        "/admin/" +
        platform,
    );
    for (const signal of ["SIGINT", "SIGTERM"])
      process.once(signal, async () => {
        await service.close();
        process.exit(0);
      });
  } catch (error) {
    console.error(
      error instanceof ApiError
        ? error.message
        : "服务启动失败：请检查端口、配置和本机数据目录。",
    );
    process.exitCode = 1;
  }
}
