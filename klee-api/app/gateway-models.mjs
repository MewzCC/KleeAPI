export const poolPlatforms = Object.freeze({ workbuddy: 'WorkBuddy', trae: 'Trae', qoder: 'Qoder' });
export const routingPlatforms = Object.freeze([...Object.keys(poolPlatforms), 'codex', 'custom']);

/** Keep the complete upstream key, including any vendor namespace. */
export const gatewayModelId = model => 'Klee/' + model;

export const isUpstreamModelId = model => typeof model === 'string' && model.length > 0 && model.length <= 507
  && model === model.trim() && !/[\x00-\x1f\x7f]/.test(model)
  && !/^(Klee|Klee-[TWQC]|trae|workbuddy|qoder|codex|custom|auto)\//i.test(model);

export const isGatewayModelId = id => typeof id === 'string' && id.startsWith('Klee/') && isUpstreamModelId(id.slice(5));
