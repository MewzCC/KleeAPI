const v5 = new Set(['glm-5.4','minimax-m4','minimax-m4-highspeed','minimax-m3.1-flash',
  'Doubao-Seed-2.1-Turbo','kimi-k3.2-flash','glm-5.3-flash','glm-5.3-flashx','glm-5.3',
  'deepseek-v4.1-flash','DeepSeek-V4-Pro-Official','kimi-k3','mimo-v2.6-flash','mimo-v2.6-pro',
  'minimax-m3','step-5-preview','qwen3.8-max',
  'qwen4-max','qwen-3.6-plus','kimi-k3.1-pro','kimi-k3.1-pro-highspeed','doubao-seed-2.2-turbo','minimax-m2.7']);
export function nativeRoute(model) {
  if (model === 'deepseek-v4.1-flash-1214') {
    if (process.env.TRAE_V5_DISABLE !== '1' && process.env.TRAE_PREFER_V3 !== '1') return 'v5';
    if (process.env.TRAE_AGENT_V3_DISABLE !== '1') return 'v3';
  }
  if (v5.has(model) && process.env.TRAE_V5_DISABLE !== '1') return 'v5';
}

export const protocols = ['solo','v3','v5'];
export const protocolFor = model => nativeRoute(model) ?? 'solo';
