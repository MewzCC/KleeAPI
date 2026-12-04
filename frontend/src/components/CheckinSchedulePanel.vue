<script setup lang="ts">
import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import zhCn from 'element-plus/es/locale/lang/zh-cn'
import { request } from '../api/client'
import { names, platformLink, safe, session } from '../modules/session'
import type { Platform, Snapshot } from '../types'
import ConsoleIcon from './ConsoleIcon.vue'

type CheckinPlatform = 'workbuddy' | 'trae' | 'qoder'
interface Run {
  startedAt: number; finishedAt: number | null
  status: 'running' | 'success' | 'attention' | 'failed' | 'interrupted'
  total: number; claimed: number; already: number; skipped: number; attention: number
  platforms?: { platform: CheckinPlatform; status: string }[]
  message?: string
}
interface Draft { name: string; enabled: boolean; time: string; platforms: CheckinPlatform[] }
interface Task extends Draft { id: string; nextRunAt: number | null; running: boolean; lastRun: Run | null }
interface Tasks { tasks: Task[]; running: boolean; warning?: string }
const props = defineProps<{ platform: Platform }>()
const platforms: CheckinPlatform[] = ['workbuddy', 'trae', 'qoder']
const state = ref<Tasks>({ tasks: [], running: false }), loading = ref(false), busy = ref(''), error = ref('')
const editorOpen = ref(false), editingId = ref(''), formError = ref('')
const draft = ref<Draft>({ name: '每日签到', enabled: true, time: '03:00', platforms: [...platforms] })
const immediate = ref<Snapshot>()
const isGateway = computed(() => props.platform === 'gateway')
const connected = computed(() => !!session.keys[props.platform])
const locked = computed(() => !!busy.value || state.value.running)
const path = '/api/checkin/schedules'
const formatTime = (value: number | null | undefined) => value ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '—'
const runLabels = { running: '正在签到', success: '已完成', attention: '需核对', failed: '执行失败', interrupted: '执行中断' }
let timer: ReturnType<typeof setInterval> | undefined
let revision = 0
async function refresh() {
  if (!isGateway.value || loading.value || busy.value || !connected.value) return
  const version = ++revision
  loading.value = true
  try {
    const data = await request<Tasks>('gateway', path)
    if (version !== revision) return
    state.value = data
    error.value = ''
  } catch (failure) { if (version === revision) error.value = safe(failure) }
  finally { if (version === revision) loading.value = false }
}
function edit(task?: Task) {
  editingId.value = task?.id ?? ''
  draft.value = task ? { name: task.name, enabled: task.enabled, time: task.time, platforms: [...task.platforms] }
    : { name: '每日签到', enabled: true, time: '03:00', platforms: [...platforms] }
  formError.value = ''
  editorOpen.value = true
}
async function mutate(url: string, method: string, body?: unknown) {
  revision++
  loading.value = false
  busy.value = url
  try {
    state.value = await request<Tasks>('gateway', url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    error.value = ''
  } finally { busy.value = '' }
}
async function save() {
  if (!draft.value.name.trim() || !draft.value.platforms.length || !draft.value.time) {
    formError.value = '请填写任务名称、执行时间，并选择签到平台。'; return
  }
  try {
    await mutate(editingId.value ? path + '/' + editingId.value : path, editingId.value ? 'PATCH' : 'POST', draft.value)
    editorOpen.value = false
    ElMessage.success('签到任务已保存')
  } catch (failure) { formError.value = safe(failure) }
}
async function toggle(task: Task) {
  try { await mutate(path + '/' + task.id, 'PATCH', { enabled: !task.enabled }) }
  catch (failure) { error.value = safe(failure) }
}
async function remove(task: Task) {
  try {
    await ElMessageBox.confirm('删除任务「' + task.name + '」？', '删除定时任务', { confirmButtonText: '删除', cancelButtonText: '取消', type: 'warning' })
    await mutate(path + '/' + task.id, 'DELETE')
    ElMessage.success('任务已删除')
  } catch (failure) { if (failure !== 'cancel' && failure !== 'close') error.value = safe(failure) }
}
async function run(task: Task) {
  try { await mutate(path + '/' + task.id + '/run', 'POST', {}); ElMessage.success('本次签到已结束，请查看执行结果') }
  catch (failure) { error.value = safe(failure) }
}
async function checkinAll() {
  revision++
  loading.value = false
  busy.value = 'checkin'
  try {
    immediate.value = await request<Snapshot>(props.platform, '/api/checkin', { method: 'POST', body: JSON.stringify({ all: true }) })
    error.value = ''
  } catch (failure) { error.value = safe(failure) }
  finally { busy.value = '' }
}
function start() { if (!timer) { void refresh(); timer = setInterval(() => { void refresh() }, 15000) } }
function stop() { clearInterval(timer); timer = undefined; revision++; loading.value = false }
watch(() => session.keys[props.platform], () => { stop(); state.value = { tasks: [], running: false }; editorOpen.value = false; start() })
onMounted(start)
onActivated(start)
onDeactivated(stop)
onUnmounted(stop)
</script>

<template>
  <el-config-provider :locale="zhCn">
    <section class="panel schedule-intro">
      <div class="section-heading"><div><h2>签到任务</h2><p class="muted">{{ isGateway ? '创建每日任务，到点一键签到所选平台的全部已启用账号。' : '一键签到当前平台，前往统一网关管理跨平台定时任务。' }}</p></div><div class="actions"><el-button :loading="busy === 'checkin'" :disabled="!connected || locked" @click="checkinAll">一键签到</el-button><el-button v-if="isGateway" type="primary" :disabled="!connected || locked || !!state.warning" @click="edit()"><ConsoleIcon name="add" :size="16" />新建任务</el-button></div></div>
      <p class="muted schedule-note">每天按北京时间执行。关闭浏览器后仍可签到，请保持电脑唤醒、网络连接及 KleeAPI 服务运行。错过的任务会在下次启动时补签一次。</p>
    </section>
    <el-alert v-if="!connected" title="请先在连接设置中保存 API Key。" type="info" :closable="false" />
    <el-alert v-if="error || state.warning" :title="error || state.warning || ''" type="error" :closable="false" />
    <section v-if="immediate" class="panel" aria-label="一键签到结果"><div class="section-heading"><h2>本次签到结果</h2><RouterLink class="text-link" :to="platformLink(platform, 'checkin')">查看签到中心 →</RouterLink></div><p>已检查 {{ immediate.accounts.length }} 个账号 · 已确认 {{ immediate.accounts.filter(account => ['claimed', 'already'].includes(account.status || '')).length }} 个</p><el-alert v-for="result in immediate.platforms?.filter(result => result.status === 'failed')" :key="result.platform" :title="names[result.platform] + ' · ' + result.error" type="warning" :closable="false" /></section>
    <section v-if="!isGateway" class="panel"><RouterLink class="text-link" :to="platformLink('gateway', 'schedules')">管理全部定时任务 →</RouterLink></section>
    <template v-else>
      <div class="section-heading"><h2>我的任务 <span class="count">{{ state.tasks.length }}</span></h2><el-button :loading="loading" :disabled="!connected || !!busy" @click="refresh">刷新任务</el-button></div>
      <el-skeleton v-if="loading && !state.tasks.length" :rows="4" animated />
      <section v-else-if="!state.tasks.length" class="panel"><el-empty description="创建一个签到任务，设置每天的执行时间。"><el-button type="primary" :disabled="!connected || !!state.warning" @click="edit()">创建第一个任务</el-button></el-empty></section>
      <article v-for="task in state.tasks" :key="task.id" class="panel schedule-card" :aria-label="task.name">
        <div class="section-heading"><div class="schedule-title"><span class="schedule-icon"><ConsoleIcon name="schedules" /></span><div><h2>{{ task.name }}</h2><p class="muted">每天 {{ task.time }} · 北京时间</p></div></div><el-tag :type="task.running ? 'warning' : task.enabled ? 'success' : 'info'">{{ task.running ? '正在执行' : task.enabled ? '已启用' : '已停用' }}</el-tag></div>
        <div class="schedule-platforms"><el-tag v-for="item in task.platforms" :key="item" effect="plain">{{ names[item] }}</el-tag><span class="muted">全部已启用账号</span></div>
        <div class="schedule-results"><div><span class="muted">下次执行 · 北京时间</span><strong>{{ task.enabled ? formatTime(task.nextRunAt) : '任务已停用' }}</strong></div><div><span class="muted">最近执行</span><strong>{{ task.lastRun ? runLabels[task.lastRun.status] : '尚未执行' }}</strong><small v-if="task.lastRun" class="muted">{{ formatTime(task.lastRun.finishedAt || task.lastRun.startedAt) }}</small></div></div>
        <template v-if="task.lastRun"><p v-if="task.lastRun.message">{{ task.lastRun.message }}</p><p v-else-if="task.lastRun.status !== 'running'" class="muted">已检查 {{ task.lastRun.total }} 个 · 新领取 {{ task.lastRun.claimed }} · 已签到 {{ task.lastRun.already }} · 跳过 {{ task.lastRun.skipped }} · 需核对 {{ task.lastRun.attention }}</p><p v-for="result in task.lastRun.platforms?.filter(result => result.status === 'failed')" :key="result.platform" class="error-text">{{ names[result.platform] }} 签到未完成，请到签到中心核对。</p></template>
        <div class="schedule-actions"><RouterLink class="text-link" :to="platformLink('gateway', 'checkin')">查看签到状态 →</RouterLink><div class="actions"><el-button :disabled="locked" @click="edit(task)">编辑</el-button><el-button :disabled="locked" @click="toggle(task)">{{ task.enabled ? '停用' : '启用' }}</el-button><el-button :disabled="locked" @click="remove(task)">删除</el-button><el-button type="primary" :loading="busy === path + '/' + task.id + '/run'" :disabled="!connected || locked" @click="run(task)">立即签到</el-button></div></div>
      </article>
    </template>
    <el-dialog v-model="editorOpen" :title="editingId ? '编辑签到任务' : '新建签到任务'" width="min(560px, calc(100vw - 24px))" class="schedule-dialog" append-to-body align-center :close-on-click-modal="false" :close-on-press-escape="!busy" :show-close="!busy">
      <el-form label-position="top" @submit.prevent="save" id="schedule-form">
        <el-form-item label="任务名称"><el-input v-model="draft.name" maxlength="80" placeholder="例如：每日一键签到" aria-label="任务名称" :disabled="!!busy" /></el-form-item>
        <el-form-item label="每日执行时间 · 北京时间"><el-time-picker v-model="draft.time" format="HH:mm" value-format="HH:mm" :clearable="false" :editable="false" aria-label="每日执行时间" :disabled="!!busy" /></el-form-item>
        <el-form-item label="签到平台"><el-checkbox-group v-model="draft.platforms" :disabled="!!busy" aria-label="签到平台"><el-checkbox v-for="item in platforms" :key="item" :value="item">{{ names[item] }}</el-checkbox></el-checkbox-group></el-form-item>
        <p class="muted">一次执行会为所选平台的全部已启用账号签到。</p>
        <el-form-item><el-switch v-model="draft.enabled" aria-label="启用任务" :disabled="!!busy" /><span class="schedule-enable-label">启用任务</span></el-form-item>
        <el-alert v-if="formError" :title="formError" type="error" :closable="false" />
      </el-form>
      <template #footer><el-button :disabled="!!busy" @click="editorOpen = false">取消</el-button><el-button type="primary" native-type="submit" form="schedule-form" :loading="!!busy">保存任务</el-button></template>
    </el-dialog>
  </el-config-provider>
</template>

<style scoped>
.schedule-note{line-height:1.7;max-width:850px;margin-bottom:0}
.schedule-title{display:flex;align-items:center;gap:14px;min-width:0}.schedule-title h2{margin:0;overflow-wrap:anywhere}.schedule-title p{margin:6px 0 0}
.schedule-icon{display:grid;place-items:center;width:42px;height:42px;border:1px solid var(--border);border-radius:12px;color:var(--accent);flex-shrink:0}
.schedule-platforms{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:20px 0}.schedule-platforms>span:last-child{font-size:12px;margin-left:4px}
.schedule-results{border-top:1px solid var(--border);padding-top:20px;display:grid;grid-template-columns:1fr 1fr;gap:20px;margin-bottom:16px}
.schedule-results>div{display:flex;flex-direction:column;gap:8px;min-width:0}.schedule-results strong{font-size:15px;font-weight:600;overflow-wrap:anywhere}.schedule-results span,.schedule-results small{font-size:12px}
.schedule-actions{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-top:22px}.schedule-enable-label{margin-left:10px}
@media(max-width:560px){.schedule-results{grid-template-columns:1fr}.schedule-title{gap:10px}.schedule-icon{display:none}.schedule-actions>.actions{display:grid;grid-template-columns:repeat(2,1fr);width:100%}.schedule-actions .el-button{margin-left:0}.schedule-title p{font-size:12px}}
</style>
<style>
.schedule-dialog{max-height:calc(100dvh - 32px);display:flex;flex-direction:column;overflow:hidden}.schedule-dialog .el-dialog__header,.schedule-dialog .el-dialog__footer{flex-shrink:0}.schedule-dialog .el-dialog__body{min-height:0;overflow-y:auto;overscroll-behavior:contain}
</style>
