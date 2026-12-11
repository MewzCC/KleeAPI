export type HealthStatus = 'unknown' | 'testing' | 'available' | 'failed'
export type HealthFilter = 'all' | 'available' | 'failed' | 'enabled' | 'unknown'
export interface HealthModel { id: string; name: string; platform: string; enabled: boolean; canEnable: boolean; status: HealthStatus; testable: boolean; checkedAt: number | null; durationMs: number | null; errorCode: string; errorMessage: string }
export interface ModelTestJob { id: string; status: 'running' | 'completed' | 'canceled'; total: number; completed: number; failed: number; available: number; modelCount: number; pendingModelIds: string[] }
export interface ModelHealthSnapshot { models: HealthModel[]; job: ModelTestJob | null; warning?: string }
export const healthLabels: Record<HealthStatus, string> = { unknown: '未检测', testing: '检测中', available: '可用', failed: '失败' }
export function canTestHealthModel(model: HealthModel, pending: ReadonlySet<string> = new Set()) {
  return model.status !== 'testing' && !pending.has(model.id) && model.testable
}
export function matchingHealthModels(models: HealthModel[], query: string, platform: string) {
  const text = query.trim().toLowerCase()
  return models.filter(model => (platform === 'all' || model.platform === platform) && (!text || (model.id + ' ' + model.name).toLowerCase().includes(text)))
}
export function healthCounts(models: HealthModel[]) {
  return { all: models.length, available: models.filter(m => m.status === 'available').length, failed: models.filter(m => m.status === 'failed').length, enabled: models.filter(m => m.enabled).length, unknown: models.filter(m => m.status === 'unknown').length }
}
export function filteredHealthModels(models: HealthModel[], filter: HealthFilter) {
  return models.filter(model => filter === 'all' || (filter === 'enabled' ? model.enabled : model.status === filter))
}
