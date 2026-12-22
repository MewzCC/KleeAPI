import { createHash } from "node:crypto";

// Keep the reverse mapping local to this request and out of upstream JSON.
export const toolNamespaces = Symbol("Responses tool namespaces");
const record = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const identifier = (value) =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value);

export function normalizeResponses(input, bad, { native = false } = {}) {
  if (!record(input)) throw bad("Responses 请求必须为对象");
  const body = { ...input };
  for (const key of [
    "instructions",
    "tools",
    "tool_choice",
    "parallel_tool_calls",
    "stream",
    "store",
    "include",
    "user",
    "max_output_tokens",
    "temperature",
    "top_p",
    "text",
    "prompt_cache_key",
    "service_tier",
    "background",
    "truncation",
    "stream_options",
  ]) {
    if (body[key] === null) delete body[key];
  }
  for (const key of ["metadata", "client_metadata"]) {
    const value = body[key];
    if (
      value != null &&
      (!record(value) ||
        Object.keys(value).length > 64 ||
        Object.values(value).some(
          (item) => typeof item !== "string" || item.length > 65536,
        ))
    )
      throw bad(key + " 格式无效");
    delete body[key];
  }
  if (body.background === false) delete body.background;
  if (body.truncation === "disabled") delete body.truncation;
  if (body.conversation === null) delete body.conversation;
  if (
    record(body.stream_options) &&
    Object.keys(body.stream_options).every(
      (key) => key === "include_obfuscation",
    ) &&
    (body.stream_options.include_obfuscation ?? false) === false
  )
    delete body.stream_options;
  if (record(body.reasoning))
    body.reasoning = Object.fromEntries(
      Object.entries(body.reasoning).filter(
        ([key, value]) =>
          value !== null ||
          !["effort", "summary", "generate_summary"].includes(key),
      ),
    );
  if (record(body.text)) {
    body.text = { ...body.text };
    if (body.text.format == null) delete body.text.format;
    if (body.text.verbosity == null) delete body.text.verbosity;
  }
  if (!native) {
    if (
      body.prompt_cache_key !== undefined &&
      (typeof body.prompt_cache_key !== "string" ||
        body.prompt_cache_key.length > 256)
    )
      throw bad("prompt_cache_key 无效");
    delete body.prompt_cache_key;
    if (["auto", "default"].includes(body.service_tier))
      delete body.service_tier;
    if (Array.isArray(body.include))
      body.include = body.include.filter(
        (key) => key !== "reasoning.encrypted_content",
      );
  }

  const names = new Map(),
    plain = new Set();
  const qualify = (namespace, name) => {
    if (!identifier(namespace) || !identifier(name))
      throw bad("工具命名空间或名称无效");
    const full = namespace + "__" + name;
    const alias =
      full.length <= 64
        ? full
        : name.slice(0, 46) +
          "__" +
          createHash("sha256").update(full).digest("hex").slice(0, 16);
    const existing = names.get(alias);
    if (
      existing &&
      (existing.namespace !== namespace || existing.name !== name)
    )
      throw bad("工具名称冲突");
    names.set(alias, { namespace, name });
    return alias;
  };
  if (Array.isArray(body.tools)) {
    if (body.tools.length > 128) throw bad("工具数量超过限制");
    const tools = [];
    const optionalSearch =
      ["auto", "none"].includes(body.tool_choice ?? "auto") &&
      body.tools.some((item) => ["function", "namespace"].includes(item?.type));
    for (const tool of body.tools) {
      // Codex advertises optional hosted search alongside its local tools.
      if (tool?.type === "web_search" && optionalSearch) continue;
      if (tool?.type !== "namespace") {
        tools.push(tool);
        plain.add(tool?.name);
        continue;
      }
      if (
        !identifier(tool.name) ||
        !Array.isArray(tool.tools) ||
        !tool.tools.length ||
        tools.length + tool.tools.length > 128 ||
        Object.keys(tool).some(
          (key) => !["type", "name", "description", "tools"].includes(key),
        ) ||
        (tool.description != null && typeof tool.description !== "string")
      )
        throw bad("工具命名空间格式无效");
      for (const fn of tool.tools) {
        if (fn?.type !== "function") throw bad("命名空间仅支持 function 工具");
        tools.push({ ...fn, name: qualify(tool.name, fn.name) });
      }
    }
    if (tools.length > 128) throw bad("工具数量超过限制");
    body.tools = tools.map((tool) => {
      if (tool?.type !== "function") return tool;
      const fn = { ...tool };
      for (const key of ["description", "parameters", "strict"])
        if (fn[key] === null) delete fn[key];
      return fn;
    });
  }
  if (
    body.tool_choice?.type === "function" &&
    body.tool_choice.namespace != null
  ) {
    const { namespace, ...choice } = body.tool_choice;
    body.tool_choice = { ...choice, name: qualify(namespace, choice.name) };
  }
  if (Array.isArray(body.input) && body.input.length > (native ? 1000 : 10000))
    throw bad("input 记录过多");
  if (Array.isArray(body.input))
    body.input = body.input.map((item) => {
      if (
        item?.phase != null &&
        (item.role !== "assistant" ||
          !["commentary", "final_answer"].includes(item.phase))
      )
        throw bad("消息 phase 无效");
      if (item?.type !== "function_call" || !Object.hasOwn(item, "namespace"))
        return item;
      const { namespace, ...call } = item;
      if (namespace != null) call.name = qualify(namespace, call.name);
      return call;
    });
  for (const alias of plain) if (names.has(alias)) throw bad("工具名称冲突");
  if (names.size) body[toolNamespaces] = names;
  return body;
}
