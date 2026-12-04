const prefixes = { trae: 'Klee-T', workbuddy: 'Klee-W', qoder: 'Klee-Q', codex: 'Klee-C' };

export const gatewayModelId = (platform, region, model) => platform === 'codex' ? `Klee-C/${model}` : `${prefixes[platform] || platform}/${region}/${model}`;

/** 读取旧配置和接收旧客户端请求时统一为新的网关 ID；上游模型名不经过此转换。 */
export const normalizeGatewayModel = model => typeof model === 'string'
  ? model.replace(/^(trae|workbuddy|qoder|codex)\//, (_, platform) => prefixes[platform] + '/') : model;
