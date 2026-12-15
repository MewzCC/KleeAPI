import { ApiError } from './http.mjs';

// Categories describe the output. Input content is handled by the upstream model.
const types = ['chat', 'image', 'video'];
const media = new Map([
  ['hunyuan-image-alpha', 'image'],
  ['hunyuan-image-alpha-edit', 'image'],
  ['kling-video-v3', 'video'],
  ['minimax-video-h3', 'video'],
]);

export function modelHints(model) {
  const outputs = model.outputModalities ?? model.output_modalities;
  const type = model.modelType ?? model.model_type ?? model.type;
  if (['video', 'video_generation'].includes(type) || model.videoGeneration ||
      (Array.isArray(outputs) && outputs.includes('video'))) return { modelType: 'video' };
  if (['image', 'image_edit', 'image_generation'].includes(type) || model.imageGeneration ||
      (Array.isArray(outputs) && outputs.includes('image'))) return { modelType: 'image' };
  return {};
}

export function capabilities(model, codex = false) {
  const id = model.id.replace(/^Klee\//, '').toLowerCase();
  const imageBridge = codex && model.id === 'Klee/image-generation';
  const modelType = imageBridge ? 'image' : modelHints(model).modelType ?? media.get(id) ?? 'chat';
  const endpoints = imageBridge ? { 'image-generation': '/v1/images/generations' }
    : { openai: '/v1/chat/completions', 'openai-response': '/v1/responses' };
  return { modelType, outputModalities: [modelType === 'chat' ? 'text' : modelType],
    supportedEndpoints: Object.values(endpoints), supported_endpoint_types: Object.keys(endpoints) };
}

export function aggregateCapabilities(candidates) {
  const first = candidates[0]?.modelType;
  return capabilities({ id: '', modelType: candidates.every(c => c.modelType === first) ? first : 'chat' });
}

export function selectModels(models, params) {
  const type = params.get('type');
  if (type === null) return models;
  if (type === 'conversation') return models.filter(m => m.supportedEndpoints.includes('/v1/chat/completions'));
  if (!types.includes(type)) throw new ApiError('未知模型类型', 400, 'invalid_model_type');
  return models.filter(m => m.modelType === type);
}
