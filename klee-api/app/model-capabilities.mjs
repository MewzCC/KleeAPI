import { ApiError } from './http.mjs';

const types = ['chat', 'vision', 'image_generation', 'image_edit', 'video_generation'];
const modalities = ['text', 'image', 'video'];
const known = new Map([
  ['kimi-k2.5', 'vision'],
  ['kimi-k3', 'vision'],
  ['kimi-k3.1-pro', 'vision'],
  ['minimax-m3', 'vision'],
  ['minimax-m4', 'vision'],
  ['doubao-seed-2.1-pro', 'vision'],
  ['doubao-seed-2.1-turbo', 'vision'],
  ['glm-4.6v', 'vision'],
  ['hunyuan-image-alpha', 'image_generation'],
  ['hunyuan-image-alpha-edit', 'image_edit'],
  ['kling-video-v3', 'video_generation'],
  ['minimax-video-h3', 'video_generation'],
]);

// Only carry recognized capability fields across the provider and pool boundaries.
export function modelHints(model) {
  const hints = {};
  for (const [key, raw] of [['inputModalities', model.inputModalities ?? model.input_modalities],
    ['outputModalities', model.outputModalities ?? model.output_modalities]]) {
    if (!Array.isArray(raw)) continue;
    const values = modalities.filter(value => raw.includes(value));
    if (values.length) hints[key] = values;
  }
  const type = model.modelType ?? model.model_type;
  if (types.includes(type)) hints.modelType = type;
  return hints;
}

export function capabilities(model, codex = false) {
  const hints = modelHints(model);
  const id = model.id.replace(/^Klee\//, '').toLowerCase();
  const imageBridge = codex && model.id === 'Klee/image-generation';
  const outputs = hints.outputModalities || [];
  let modelType = hints.modelType || known.get(id) || 'chat';
  if (modelType === 'vision' && hints.inputModalities && !hints.inputModalities.includes('image')) modelType = 'chat';
  if (known.has(id) && known.get(id) !== 'vision') modelType = known.get(id);
  if (imageBridge) modelType = 'image_generation';
  else if (outputs.includes('video')) modelType = 'video_generation';
  else if (outputs.includes('image') && modelType !== 'image_edit') modelType = 'image_generation';
  else if (modelType === 'chat' && hints.inputModalities?.includes('image')) modelType = 'vision';

  const chat = modelType === 'chat' || modelType === 'vision';
  const endpoints = chat ? { openai: '/v1/chat/completions', 'openai-response': '/v1/responses' }
    : imageBridge ? { 'image-generation': '/v1/images/generations' } : {};
  const inputModalities = hints.inputModalities ?? (['vision','image_edit'].includes(modelType) ? ['text','image'] : ['text']);
  const outputModalities = chat ? ['text'] : modelType === 'video_generation' ? ['video'] : ['image'];
  return { modelType, inputModalities, outputModalities,
    supportedEndpoints: Object.values(endpoints), supported_endpoint_types: Object.keys(endpoints) };
}

// Mixed routes advertise only the input modes shared by all eligible candidates.
export function chatCapabilities(candidates) {
  const vision = candidates.length > 0 && candidates.every(c => c.modelType === 'vision');
  return capabilities({ id: '', modelType: vision ? 'vision' : 'chat' });
}

export function selectModels(models, params) {
  const type = params.get('type');
  if (type === null) return models;
  if (type === 'conversation') return models.filter(m => m.supportedEndpoints.includes('/v1/chat/completions'));
  if (!types.includes(type)) throw new ApiError('未知模型类型', 400, 'invalid_model_type');
  return models.filter(m => m.modelType === type);
}
