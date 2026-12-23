import { reactive } from "vue";
import type { Platform, AccountPlatform } from "../types";
export const platforms: Platform[] = ["gateway", "workbuddy", "trae", "qoder"];
export const workspacePlatforms: AccountPlatform[] = [...platforms, "codex", "custom"];
export const names: Record<AccountPlatform, string> = {
  gateway: "统一网关",
  workbuddy: "WorkBuddy",
  trae: "Trae",
  qoder: "Qoder",
  custom: "自定义渠道",
  codex: "ChatGPT / Codex",
};
export const session = reactive({
  adminLogin: false,
  locked: false,
  ready: false,
  error: "",
  platform: "gateway" as Platform,
  ports: { gateway: 18887, workbuddy: 18791, trae: 17864, qoder: 17865 },
  gatewayLanAccess: false,
  gatewayLanBaseURLs: [] as string[],
  keys: {} as Record<Platform, string>,
  onboarding: { completed: false } as {
    completed: boolean;
    platform?: Platform;
  },
});
export function storedKey(p: Platform) {
  try {
    return (
      sessionStorage.getItem(`klee.${p}`) ||
      localStorage.getItem(`klee.${p}`) ||
      ""
    );
  } catch {
    return "";
  }
}
export function remembered(p: Platform) {
  try {
    return !!localStorage.getItem(`klee.${p}`);
  } catch {
    return false;
  }
}
let pendingFragment: URLSearchParams | undefined;
/** 兼容启动器与旧入口的 fragment 密钥，进入页面立即移除地址中的凭据。 */
export async function initialize() {
  session.error = "";
  session.ready = false;
  const incoming = (pendingFragment ||= new URLSearchParams(
    location.hash.slice(1),
  ));
  if (location.hash)
    history.replaceState(
      history.state,
      "",
      location.pathname + location.search,
    );
  for (const p of platforms) session.keys[p] = storedKey(p);
  try {
    const response = await fetch("/api/config", {
      signal: AbortSignal.timeout(15000),
    });
    if (response.status === 401) {
      session.locked = true;
      return;
    }
    if (!response.ok)
      throw new Error("无法读取本地服务配置，请检查服务是否启动。");
    const config = await response.json();
    session.adminLogin = config.adminLogin === true;
    session.locked = false;
    for (const p of platforms) {
      const port = config.ports?.[p];
      if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new Error("本地服务端口配置无效。");
      session.ports[p] = port;
    }
    if (!platforms.includes(config.platform))
      throw new Error("本地服务平台配置无效。");
    session.platform = config.platform;
    if (session.adminLogin) {
      // Load local keys into memory only after the server has verified the session.
      await Promise.all(platforms.map(async p => {
        session.keys[p] = "";
        try {
          const result = await fetch(baseURL(p) + "/api/key/local", {
            method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
            body: "{}", signal: AbortSignal.timeout(5000),
          });
          if (result.ok) session.keys[p] = (await result.json()).apiKey || "";
        } catch { /* Other platforms can still be managed if one is offline. */ }
      }));
    }
    session.gatewayLanAccess = config.gatewayLanAccess === true;
    session.gatewayLanBaseURLs = Array.isArray(config.gatewayLanBaseURLs)
      ? config.gatewayLanBaseURLs.filter(
          (url: unknown) => typeof url === "string",
        )
      : [];
    if (typeof config.onboarding?.completed === "boolean")
      session.onboarding = config.onboarding;
    const routePlatform = location.pathname.split("/")[2] as Platform;
    const codexRoute = location.pathname === "/admin/codex";
    const current = codexRoute || location.pathname === "/admin/custom"
      ? "gateway"
      : platforms.includes(routePlatform)
        ? routePlatform
        : config.platform;
    for (const p of platforms) {
      const candidate = incoming.get(p);
      if (!candidate || session.adminLogin) continue;
      let accept = true;
      if (p === current && session.keys[p] && session.keys[p] !== candidate) {
        try {
          const check = await fetch(
            baseURL(p) +
              (codexRoute && p === "gateway"
                ? "/api/codex/status"
                : p === "gateway"
                  ? "/api/gateway/status"
                  : "/api/accounts"),
            {
              headers: { Authorization: `Bearer ${session.keys[p]}` },
              signal: AbortSignal.timeout(30000),
            },
          );
          accept = check.status === 401 || check.status === 403;
        } catch {
          accept = false;
        }
      }
      if (accept) saveLocal(p, candidate, remembered(p));
    }
    session.ready = true;
    pendingFragment = undefined;
  } catch (e) {
    session.error = safe(e);
  }
}
export function baseURL(p: Platform) {
  return !import.meta.env.DEV && p === session.platform
    ? location.origin
    : `${location.protocol}//${location.hostname}:${session.ports[p]}`;
}
export function codexBaseURL() {
  return baseURL("gateway") + "/codex/v1";
}
export function platformLink(p: AccountPlatform, tab?: string) {
  if (p === "gateway" && tab === "codex") return "/admin/codex";
  return "/admin/" + p + (tab ? "?tab=" + encodeURIComponent(tab) : "");
}
export function portalLink() {
  return "/admin";
}
export function saveLocal(p: Platform, key: string, remember: boolean) {
  session.keys[p] = key;
  try {
    sessionStorage.setItem(`klee.${p}`, key);
    if (remember) localStorage.setItem(`klee.${p}`, key);
    else localStorage.removeItem(`klee.${p}`);
  } catch {
    /* 浏览器禁止存储时仍保留本页会话。 */
  }
}
/** 错误与服务端文本遮蔽已知密钥及常见凭据格式。 */
export function safe(value: unknown, extra = "") {
  let text = value instanceof Error ? value.message : String(value ?? "");
  for (const key of [...Object.values(session.keys), extra].filter(Boolean))
    text = text.split(key).join("[Key 已隐藏]");
  return text
    .replace(/klee-[\x21-\x7e]{3,251}/g, "[Key 已隐藏]")
    .replace(
      /(access_token|refresh_token|authorization)(["'\s:=]+)[^\s,"'}]+/gi,
      "$1$2[已隐藏]",
    );
}
export const date = (value?: string | number) =>
  value && Number.isFinite(new Date(value).getTime())
    ? new Date(value).toLocaleString("zh-CN")
    : "未知";
export const number = (value?: number) =>
  typeof value === "number" && Number.isFinite(value)
    ? value.toLocaleString("zh-CN", { maximumFractionDigits: 4 })
    : "未知";
export const statusName = (value?: string) =>
  ({
    ready: "可用",
    expired: "已过期",
    reauth: "需重新登录",
    disabled: "已停用",
    claimed: "签到成功",
    already: "已签到",
    available: "未签到",
    unknown: "状态未知",
    pending: "待确认",
    failed: "失败",
    no_activity: "无签到活动",
    skipped: "已跳过",
    canceled: "已取消",
  })[value || "unknown"] || value;
