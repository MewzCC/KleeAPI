import { randomUUID } from 'node:crypto';

const source = /trae|workbuddy|qoder|codex|chatgpt|platform|provider|平台|渠道/i;
const chatFields = new Set(['id','object','created','model','choices','usage','obfuscation']);
const fields = (value, names) => Object.fromEntries(names.filter(k => Object.hasOwn(value, k)).map(k => [k, value[k]]));

export function clientModel(model) {
  if (typeof model === 'string') model = {id:model};
  return {
    ...fields(model, ['id','created','modelType','outputModalities','supportedEndpoints','supported_endpoint_types','auto']),
    object:'model', owned_by:'klee',
    ...(model.name && !source.test(model.name) ? {name:model.name} : {}),
  };
}

export function clientError(error) {
  const {code, message} = error;
  if (code === 'trae_1005') return {code:'klee_model_unavailable',message:'当前账号套餐无法使用该模型'};
  if (['trae_rate_limited','qoder_resource_limit','4011','10605',4011,10605].includes(code))
    return {code:'klee_rate_limited', message:'Klee 请求受限，请稍后重试'};
  const reason = /^(?:codex|workbuddy|qoder|trae|custom)_(invalid_request|invalid_response|quota_exhausted|runtime_unavailable|login_required|model_catalog_unavailable|channel_rejected|timeout|empty_response|image_failed|model_unavailable)$/.exec(code);
  if (reason) return {code:'klee_'+reason[1], message:'Klee 暂时无法完成请求'};
  if (source.test(code) || /^custom_/.test(code) || code === '11128' || code === 11128)
    return {code:'klee_request_failed', message:'Klee 暂时无法完成请求'};
  return {code, message:source.test(message) ? 'Klee 暂时无法完成请求' : message};
}

// Only clean protocol metadata. User JSON and tool arguments may legitimately contain these names.
export function cleanMetadata(value) {
  if (!value || typeof value !== 'object') return;
  for (const key of Object.keys(value)) {
    if (source.test(key) || /region|upstream|account|vendor|channel|^source[s]?$|^routing$|^uid$|^owned_by$|^system_fingerprint$|^service_tier$/i.test(key))
      delete value[key];
  }
}

export function clientFrame(data, model, state) {
  for (const key of Object.keys(data)) if (!chatFields.has(key)) delete data[key];
  data.model = model;
  if (source.test(data.id)) data.id = state.publicId ??= 'chatcmpl-' + randomUUID();
  cleanMetadata(data.usage);
  if (Array.isArray(data.choices)) for (const choice of data.choices) {
    cleanMetadata(choice);
    cleanMetadata(choice?.message);
    cleanMetadata(choice?.delta);
  }
}
