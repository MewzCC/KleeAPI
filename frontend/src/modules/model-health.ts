export const modelTypeLabels = {
  chat: '文本对话', vision: '图片理解', image_generation: '图片生成', image_edit: '图片编辑', video_generation: '视频生成',
}
export type ModelType = keyof typeof modelTypeLabels
export interface ModelCapabilities {
  modelType?: ModelType
  inputModalities?: string[]
  outputModalities?: string[]
  supportedEndpoints?: string[]
  supported_endpoint_types?: string[]
}
export function modelTypeLabel(model: ModelCapabilities) {
  return model.modelType ? modelTypeLabels[model.modelType] : '类型未知'
}
export function supportsChat(model: ModelCapabilities) {
  return model.supportedEndpoints?.includes('/v1/chat/completions') ?? true
}

export type HealthStatus = 'unknown' | 'testing' | 'available' | 'failed' | 'unsupported'
export type HealthFilter = 'all' | 'available' | 'failed' | 'enabled' | 'unknown'
export interface HealthModel extends ModelCapabilities { id: string; name: string; platform: string; platforms?: string[]; primaryPlatform?: string | null; primaryRegion?: 'cn' | 'global' | null; enabled: boolean; canEnable: boolean; status: HealthStatus; testable: boolean; checkedAt: number | null; durationMs: number | null; errorCode: string; errorMessage: string }
export interface ModelTestJob { id: string; status: 'running' | 'completed' | 'canceled'; total: number; completed: number; failed: number; available: number; modelCount: number; pendingModelIds: string[] }
export interface ModelHealthSnapshot { routingPlatforms?: string[]; defaultPlatform?: string | null; defaultRegion?: 'cn' | 'global' | null; models: HealthModel[]; job: ModelTestJob | null; warning?: string }
export const healthLabels: Record<HealthStatus, string> = { unknown: '未检测', testing: '检测中', available: '可用', failed: '失败', unsupported: '未接入' }
export function canTestHealthModel(model: HealthModel, pending: ReadonlySet<string> = new Set()) {
  return model.status !== 'testing' && !pending.has(model.id) && model.testable
}
export function matchingHealthModels(models: HealthModel[], query: string, platform: string, type: ModelType | 'all' = 'all') {
  const text = query.trim().toLowerCase()
  return models.filter(model => (type === 'all' || model.modelType === type) && (platform === 'all' || (model.platforms || [model.platform]).includes(platform)) && (!text || (model.id + ' ' + model.name).toLowerCase().includes(text)))
}
export function healthCounts(models: HealthModel[]) {
  return { all: models.length, available: models.filter(m => m.status === 'available').length, failed: models.filter(m => m.status === 'failed').length, enabled: models.filter(m => m.enabled).length, unknown: models.filter(m => m.status === 'unknown').length }
}
export function filteredHealthModels(models: HealthModel[], filter: HealthFilter) {
  return models.filter(model => filter === 'all' || (filter === 'enabled' ? model.enabled : model.status === filter))
}
