<script setup lang="ts">
import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { request } from '../api/client'
import { newApiArchive } from '../modules/newapi-metadata'
import { copy } from '../modules/workspace'
import { date, names, safe, session } from '../modules/session'
import { modelTypeLabels, modelTypeLabel, type ModelType, canTestHealthModel, filteredHealthModels, healthCounts, healthLabels, matchingHealthModels, type HealthFilter, type HealthModel, type ModelHealthSnapshot } from '../modules/model-health'

const props = defineProps<{ scope?: 'codex' }>()
const emit = defineEmits<{ select: [id: string]; changed: [] }>()
const state = ref<ModelHealthSnapshot>({ models: [], job: null }), error = ref(''), loading = ref(false), busy = ref(false)
const modelType = ref<ModelType | 'all'>('all')
const query = ref(''), platform = ref('all'), filter = ref<HealthFilter>('all'), page = ref(1)
const selectedIds = ref(new Set<string>())
const connected = computed(() => !!session.keys.gateway)
const running = computed(() => state.value.job?.status === 'running')
const pendingModels = computed(() => new Set(running.value ? state.value.job?.pendingModelIds || [] : []))
const scoped = computed(() => matchingHealthModels(state.value.models, '', props.scope || platform.value, modelType.value))
const matched = computed(() => matchingHealthModels(scoped.value, query.value, 'all'))
const counts = computed(() => healthCounts(matched.value))
const filtered = computed(() => filteredHealthModels(matched.value, filter.value))
const visible = computed(() => filtered.value.slice((page.value - 1) * 10, page.value * 10))
const selectableVisible = computed(() => visible.value.filter(canSelect))
const selectableFiltered = computed(() => filtered.value.filter(canSelect))
const selectedModels = computed(() => state.value.models.filter(model => selectedIds.value.has(model.id) && canSelect(model)))
const selectedOnPage = computed(() => selectableVisible.value.filter(model => selectedIds.value.has(model.id)).length)
const allPageSelected = computed(() => selectableVisible.value.length > 0 && selectedOnPage.value === selectableVisible.value.length)
const selectedOutsideFilter = computed(() => selectedModels.value.filter(model => !filtered.value.some(row => row.id === model.id)).length)
const filters: { id: HealthFilter; name: string }[] = [{ id: 'all', name: '全部' }, { id: 'available', name: '可用' }, { id: 'failed', name: '失败' }, { id: 'enabled', name: '已启用' }, { id: 'unknown', name: '未检测' }]
const progress = computed(() => state.value.job?.total ? Math.min(100, Math.round(100 * state.value.job.completed / state.value.job.total)) : 0)
const path = '/api/gateway/model-health'
let timer: ReturnType<typeof setTimeout> | undefined, active = true, revision = 0
function apply(data: ModelHealthSnapshot) {
  if (!Array.isArray(data.models) || data.models.some(m => typeof m.id !== 'string' || typeof m.testable !== 'boolean')) throw new Error('服务返回的模型检测目录无效。')
  const completed = running.value && data.job?.status !== 'running'
  state.value = data
  selectedIds.value = new Set(data.models.filter(model => selectedIds.value.has(model.id) && canSelect(model)).map(model => model.id))
  if (completed) emit('changed')
}
function schedule() { clearTimeout(timer); if (active && running.value) timer = setTimeout(() => void refresh(), 1500) }
async function refresh() {
  if (!active || loading.value || busy.value || !connected.value) return
  const version = ++revision
  loading.value = true
  try { const data = await request<ModelHealthSnapshot>('gateway', path); if (version === revision) { apply(data); error.value = '' } }
  catch (failure) { if (version === revision) error.value = safe(failure) }
  finally { if (version === revision) { loading.value = false; schedule() } }
}
async function mutate(url: string, method: string, body?: unknown) {
  if (!active || busy.value || !connected.value) return false
  const version = ++revision
  loading.value = false; busy.value = true
  try { const data = await request<ModelHealthSnapshot>('gateway', url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); if (version === revision) { apply(data); error.value = ''; emit('changed'); return true } return false }
  catch (failure) { if (version === revision) error.value = safe(failure); return false }
  finally { busy.value = false; if (active) { if (version !== revision) void refresh(); else schedule() } }
}
function canSelect(model: HealthModel) { return canTestHealthModel(model, pendingModels.value) }
function selectModel(model: HealthModel, checked: unknown) {
  const ids = new Set(selectedIds.value)
  if (checked && canSelect(model)) ids.add(model.id); else ids.delete(model.id)
  selectedIds.value = ids
}
function exportMetadata() {
  try {
    const bytes = newApiArchive(state.value.models)
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'application/zip' }))
    link.download = 'Klee-NewAPI.zip'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 30000)
  } catch (failure) { ElMessage.error(safe(failure)) }
}
function selectPage(checked: unknown) {
  const ids = new Set(selectedIds.value)
  for (const model of selectableVisible.value) { if (checked) ids.add(model.id); else ids.delete(model.id) }
  selectedIds.value = ids
}
function selectFiltered() {
  selectedIds.value = new Set([...selectedIds.value, ...selectableFiltered.value.map(model => model.id)])
}
async function testModels(model?: HealthModel, selection?: HealthModel[]) {
  const targets = (model ? [model] : selection || scoped.value).filter(canSelect)
  if (!targets.length) { ElMessage.warning('当前没有可调用的网关模型，请刷新目录。'); return }
  const images = targets.filter(row => row.id === 'Klee/image-generation').length
  try { await ElMessageBox.confirm(`${model ? `仅检测「${model.name || model.id}」，不会检测其他模型。` : `${selection ? '仅检测勾选的' : '将检测'} ${targets.length} 个模型。`}使用当前网关 Key，每个模型发起一次网关请求。首个有效输出前失败时可能尝试多个同名来源，消耗额外额度。${images ? `其中包含 ${images} 次生图检测。` : ''}${running.value ? '提交后加入当前检测队列。' : '检测可以随时停止。'}`, model ? '单独检测模型' : selection ? '检测所选模型' : '批量检测模型', { confirmButtonText: model ? '检测此模型' : '开始检测', cancelButtonText: '取消', type: 'warning' }) }
  catch { return }
  if (await mutate(path + '/tests', 'POST', { modelIds: targets.map(row => row.id) })) {
    const tested = new Set(targets.map(row => row.id))
    selectedIds.value = new Set([...selectedIds.value].filter(id => !tested.has(id)))
  }
}
function platformName(id: string) { return names[id as keyof typeof names] || id }
function changeDefault(value: unknown, region: unknown = 'cn') {
  if (typeof value !== 'string') return
  return mutate(path, 'PATCH', { defaultPlatform: value === 'auto' ? null : value, ...(value === 'workbuddy' ? { defaultRegion: region } : {}) })
}
function routeName(platform: string, region?: string | null) {
  return platform === 'workbuddy' ? 'WorkBuddy ' + (region === 'global' ? '国际版' : '国内版') : platformName(platform)
}
function inheritedLabel(model: HealthModel) {
  const platform = state.value.defaultPlatform
  return platform && model.platforms?.includes(platform) ? '跟随 · ' + routeName(platform, state.value.defaultRegion) : '跟随 · 自动'
}
function routeValue(model: HealthModel) {
  return model.primaryPlatform === 'workbuddy' ? 'workbuddy/' + (model.primaryRegion || 'cn') : model.primaryPlatform || 'auto'
}
function routeOptions(model: HealthModel) {
  return (model.platforms || []).flatMap(item => item === 'workbuddy'
    ? ['cn', 'global'].map(region => ({ label: routeName(item, region), value: item + '/' + region }))
    : [{ label: platformName(item), value: item }])
}
function changePrimary(model: HealthModel, value: string) {
  const [platform, primaryRegion] = value.split('/')
  return mutate(path + '/' + encodeURIComponent(model.id), 'PATCH', { primaryPlatform: platform === 'auto' ? null : platform, primaryRegion })
}
function toggleModel(model: HealthModel, enabled: unknown) { return mutate(path + '/' + encodeURIComponent(model.id), 'PATCH', { enabled: Boolean(enabled) }) }
function activate() { active = true; void refresh() }
function deactivate() { active = false; revision++; loading.value = false; clearTimeout(timer) }
watch([query, platform, modelType, filter], () => { page.value = 1 })
watch(() => filtered.value.length, total => { page.value = Math.min(page.value, Math.max(1, Math.ceil(total / 10))) })
watch(() => session.keys.gateway, () => { revision++; state.value = { models: [], job: null }; selectedIds.value = new Set(); loading.value = false; void refresh() })
onMounted(activate); onActivated(activate); onDeactivated(deactivate); onUnmounted(deactivate)
</script>

<template>
  <section class="panel model-health-panel" aria-label="模型可用性管理">
    <div class="section-heading"><div><h2>模型目录与检测</h2><p class="muted">每个模型检测一次，任一同名来源完整响应即通过。首个有效输出前可切换来源。</p></div><div class="actions"><el-button :disabled="!connected || busy" :loading="loading" @click="refresh">刷新目录</el-button><el-button v-if="!scope" :disabled="!connected || loading || busy || running || !!error || !state.models.length" @click="exportMetadata">导出 New API 元数据</el-button><el-button class="health-batch-button" :disabled="!connected || busy || !selectedModels.length" :loading="busy" @click="testModels(undefined, selectedModels)">检测所选 ({{ selectedModels.length }})</el-button><el-button v-if="running" type="danger" :loading="busy" @click="mutate(path + '/tests', 'DELETE')">停止检测</el-button><el-button v-else :disabled="!connected || !scoped.some(canSelect)" :loading="busy" @click="testModels()">{{ modelType === 'all' ? '一键检测全部' : '检测此类型' }}</el-button></div></div>
    <div v-if="!scope && state.routingPlatforms?.length" class="default-route">
      <strong>全局主路由平台</strong>
      <el-radio-group aria-label="全局主路由平台" :model-value="state.defaultPlatform || 'auto'"
        :disabled="busy || loading || !connected || !!state.warning" @change="changeDefault">
        <el-radio-button value="auto">自动</el-radio-button>
        <el-radio-button v-for="item in state.routingPlatforms" :key="item" :value="item">{{ platformName(item) }}</el-radio-button>
      </el-radio-group>
      <el-radio-group v-if="state.defaultPlatform === 'workbuddy'" aria-label="WorkBuddy 优先版本"
        :model-value="state.defaultRegion || 'cn'" :disabled="busy || loading || !connected || !!state.warning"
        @change="changeDefault('workbuddy', $event)">
        <el-radio-button value="cn">国内版</el-radio-button>
        <el-radio-button value="global">国际版</el-radio-button>
      </el-radio-group>
      <p class="muted">点击即保存，适用于当前和新增模型。单独指定的平台优先。所选版本不可用时，自动尝试其他同名来源。</p>
    </div>
    <el-alert v-if="error || state.warning" :title="error || state.warning || ''" type="error" :closable="false" />
    <el-alert v-if="!connected" title="请先在连接设置保存统一网关 API Key。" type="info" :closable="false" />
    <div v-if="state.job" class="health-progress" role="status"><span>{{ running ? '正在检测' : state.job.status === 'canceled' ? '已停止检测' : '检测完成' }} · {{ state.job.completed }} / {{ state.job.total }} 个模型 · 通过 {{ state.job.available }} · 失败 {{ state.job.failed }}</span><el-progress :percentage="progress" :show-text="false" /></div>
    <div class="health-toolbar"><el-input v-model="query" clearable placeholder="搜索模型名称或 ID" aria-label="搜索模型" />
      <el-select v-model="modelType" aria-label="筛选模型类型">
        <el-option label="全部类型" value="all" />
        <el-option v-for="(label, type) in modelTypeLabels" :key="type" :label="label" :value="type" />
      </el-select>
      <el-select v-if="!scope" v-model="platform" aria-label="筛选模型平台"><el-option label="全部平台" value="all" /><el-option v-for="item in state.routingPlatforms || []" :key="item" :label="platformName(item)" :value="item" /></el-select></div>
    <el-radio-group v-model="filter" class="health-filters" aria-label="模型状态筛选"><el-radio-button v-for="item in filters" :key="item.id" :value="item.id">{{ item.name }} ({{ counts[item.id] }})</el-radio-button></el-radio-group>
    <div class="health-selection-bar" role="status"><span v-if="selectedModels.length">已选择 {{ selectedModels.length }} 个模型<span v-if="selectedOutsideFilter">，其中 {{ selectedOutsideFilter }} 个在当前筛选外</span></span><span v-else>可跨页勾选模型，表头复选框仅选择当前页。</span><el-button link :disabled="busy || !connected || !selectableFiltered.length" @click="selectFiltered">全选筛选结果 ({{ selectableFiltered.length }})</el-button><el-button v-if="selectedModels.length" link @click="selectedIds = new Set()">清除选择</el-button></div>
    <p class="health-table-hint muted">左右滑动表格，查看检测状态和操作。</p>
    <el-table :data="visible" row-key="id" empty-text="没有匹配的模型。请检查搜索条件，或连接账号后刷新目录。">
      <el-table-column width="44"><template #header><el-checkbox :model-value="allPageSelected" :indeterminate="selectedOnPage > 0 && !allPageSelected" :disabled="busy || !connected || !selectableVisible.length" aria-label="选择当前页模型" @change="selectPage" /></template><template #default="{ row }"><el-checkbox :model-value="selectedIds.has(row.id)" :disabled="busy || !connected || !canSelect(row)" :aria-label="'选择模型 ' + row.id" @change="(value: unknown) => selectModel(row, value)" /></template></el-table-column>

      <el-table-column label="模型" min-width="260"><template #default="{ row }"><strong>{{ row.name || row.id }}</strong>
        <el-tag class="model-kind" size="small" effect="plain" :type="row.modelType === 'chat' ? 'info' : 'primary'">{{ modelTypeLabel(row) }}</el-tag>
        <code class="health-model-id">{{ row.id }}</code></template></el-table-column>
      <el-table-column v-if="!scope" label="主路由平台" width="226">
        <template #default="{ row }">
          <span v-if="row.status === 'unsupported'">{{ row.platforms.map(platformName).join(' · ') }}</span>
          <el-select v-else-if="row.platforms?.length > 1 || row.platforms?.includes('workbuddy') || row.primaryPlatform" :model-value="routeValue(row)"
            :disabled="busy || !connected" :aria-label="'主路由平台 ' + row.id" @change="changePrimary(row, $event)">
            <el-option :label="inheritedLabel(row)" value="auto" />
            <el-option v-if="row.primaryPlatform && !row.platforms.includes(row.primaryPlatform)" :label="routeName(row.primaryPlatform, row.primaryRegion) + '（离线）'" :value="routeValue(row)" disabled />
            <el-option v-for="item in routeOptions(row)" :key="item.value" :label="item.label" :value="item.value" />
          </el-select>
          <small v-if="row.status !== 'unsupported' && (row.platforms?.length > 1 || row.platforms?.includes('workbuddy') || row.primaryPlatform)" class="health-model-id muted">{{ row.platforms.map(platformName).join(' · ') }}</small>
          <span v-else-if="row.status !== 'unsupported'">{{ platformName(row.platform) }}</span>
        </template>
      </el-table-column>
      <el-table-column label="检测状态" width="110"><template #default="{ row }"><el-tag :type="row.status === 'available' ? 'success' : row.status === 'failed' ? 'danger' : 'info'">{{ healthLabels[row.status as keyof typeof healthLabels] }}</el-tag></template></el-table-column>
      <el-table-column label="最近结果" min-width="200"><template #default="{ row }"><span v-if="row.status === 'unsupported'" class="muted">暂无对应接口，已跳过检测</span><span v-else-if="row.status === 'failed'" class="error-text">{{ row.errorMessage || row.errorCode || '模型调用失败' }}</span><span v-else>{{ row.status === 'available' ? '网关调用成功' : row.status === 'testing' ? '正在调用网关' : '尚未检测' }}<span v-if="row.durationMs != null"> · {{ row.durationMs }} ms</span></span><small class="muted health-model-id">{{ row.checkedAt ? date(row.checkedAt) : '尚未检测' }}</small></template></el-table-column>
      <el-table-column label="启用" width="78"><template #default="{ row }"><span v-if="row.status === 'unsupported'" class="muted">—</span><el-tooltip v-else :content="row.canEnable ? '控制模型列表展示，正常调用不改变此状态' : '手动网关检测失败，请重新检测后启用'" placement="top"><el-switch :model-value="row.enabled" :disabled="busy || !row.canEnable" :aria-label="'启用模型 ' + row.id" @change="toggleModel(row, $event)" /></el-tooltip></template></el-table-column>
      <el-table-column label="操作" width="260"><template #default="{ row }"><div class="health-row-actions"><el-button v-if="row.status !== 'unsupported'" class="health-test-button" size="small" :loading="row.status === 'testing'" :disabled="!connected || busy || !canSelect(row)" :aria-label="'单独检测 ' + row.id" @click="testModels(row)">{{ row.status === 'testing' ? '检测中' : pendingModels.has(row.id) ? '等待检测' : row.status === 'unknown' ? '检测此模型' : '重新检测' }}</el-button><el-button size="small" text @click="copy(row.id)">复制 ID</el-button><el-button v-if="row.status !== 'unsupported'" size="small" text :disabled="!row.enabled || !row.testable" @click="emit('select', row.id)">使用</el-button></div></template></el-table-column>
    </el-table>
    <el-pagination v-model:current-page="page" :page-size="10" :total="filtered.length" layout="total, prev, pager, next" :pager-count="5" class="model-pagination" aria-label="模型检测目录分页" />
  </section>
</template>

<style scoped>
.model-health-panel { display: grid; gap: 18px; min-width: 0; }
.model-health-panel .section-heading { align-items: flex-start; flex-wrap: wrap; gap: 16px; margin-bottom: 0; }
.model-health-panel h2 { margin: 0 0 8px; }
.model-health-panel p { margin: 6px 0 0; }
.default-route { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; }
.default-route .el-radio-group { flex-wrap: wrap; row-gap: 6px; }
.default-route p { flex-basis: 100%; margin: 0; }
.health-toolbar { display: flex; flex-wrap: wrap; gap: 12px; }
.health-toolbar > .el-input { flex: 1 1 240px; }
.health-toolbar > .el-select { width: 180px; }
.health-filters { display: flex; flex-wrap: wrap; gap: 6px; }
.model-kind { margin-left: 8px; vertical-align: middle; }
.health-model-id { display: block; overflow-wrap: anywhere; line-height: 1.6; }
.health-row-actions { display: flex; align-items: center; flex-wrap: nowrap; gap: 8px; white-space: nowrap; }
.health-row-actions .el-button { flex: 0 0 auto; margin: 0; }
.health-row-actions .health-test-button { background: transparent; color: var(--muted); border-color: var(--border); }
.health-row-actions .health-test-button:not(.is-disabled):hover { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 45%, var(--border)); background: color-mix(in srgb, var(--accent) 6%, transparent); }
.health-row-actions .health-test-button.is-disabled { opacity: .5; }
.health-selection-bar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 16px; color: var(--muted); font-size: 12px; min-height: 24px; }
.health-batch-button:not(.is-disabled) { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 35%, var(--border)); background: color-mix(in srgb, var(--accent) 6%, transparent); }
.health-table-hint { display: none; }
.health-progress { display: grid; gap: 10px; font-size: 13px; }
@media (max-width: 600px) { .health-toolbar > .el-select { width: 100%; } .health-table-hint { display: block; font-size: 12px; } }
</style>
