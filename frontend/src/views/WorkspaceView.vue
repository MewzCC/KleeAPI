<script setup lang="ts">
import { modelTypeLabel, supportsChat } from '../modules/model-health'
import { computed, defineAsyncComponent, nextTick, onDeactivated, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import zhCn from 'element-plus/es/locale/lang/zh-cn'
import LoginCallback from '../components/LoginCallback.vue'
import KeyPanel from '../components/KeyPanel.vue'
import ApiGuide from '../components/ApiGuide.vue'
import ThemeToggle from '../components/ThemeToggle.vue'
import ConsoleIcon from '../components/ConsoleIcon.vue'
import WorkspaceSidebar from '../components/WorkspaceSidebar.vue'
import WorkspaceOverview from '../components/WorkspaceOverview.vue'
import OnboardingProgress from '../components/OnboardingProgress.vue'
import CheckinPanel from '../components/CheckinPanel.vue'
import BalanceProgress from '../components/BalanceProgress.vue'
import CodexQuotaSummary from '../components/CodexQuotaSummary.vue'
import PoolQuotaSummary from '../components/PoolQuotaSummary.vue'
import GatewayUsagePanel from '../components/GatewayUsagePanel.vue'
import { accountEligible, remainingCooldown } from '../modules/balance'
import { sidebarCollapsed } from '../modules/sidebar'
import { access, baseURL, date, names, number, platformLink, safe, session, statusName } from '../modules/session'
import { copy, feedback, useWorkspace } from '../modules/workspace'
import { onboardingCompletion, saveOnboardingCompletion } from '../modules/onboarding-sync'
import { getOnboarding, modelConnection, type OnboardingAction } from '../modules/onboarding'
import type { Account, Platform } from '../types'
const route = useRoute(), router = useRouter()
const p = route.params.platform as Platform
const { accounts, catalog, pool, quota, checkins, checkinRows, credential, login, region, tab, auto, errors, busy, warning, refresh, refreshPool, refreshAccounts, refreshModels, refreshQuota, refreshCheckins, claim, action, importCredential, readFile, download, startLogin, cancelLogin } = useWorkspace(p)
const search = ref(''), selected = ref(''), accountSearch = ref(''), accountState = ref('all'), connecting = ref(false)
const poolNow = ref(Date.now())
const cooldown = (account: Account) => remainingCooldown(account, poolNow.value)
const cooldownText = (account: Account) => {
  const seconds = cooldown(account)
  const h = Math.floor(seconds / 3600)
  const m = Math.floor(seconds % 3600 / 60)
  return [h, m, seconds % 60].map(n => String(n).padStart(2, '0')).join(':')
}
const eligible = (account: Account) => !cooldown(account) && accountEligible(account)
watch(tab, (value, _, cleanup) => {
  if (p !== 'gateway' || value !== 'pool') return
  poolNow.value = Date.now()
  const timer = setInterval(() => {
    if (document.hidden || route.params.platform !== p) return
    const previous = poolNow.value
    poolNow.value = Date.now()
    if (pool.value?.accounts.some(a => remainingCooldown(a, previous) && !cooldown(a)) ||
        Math.floor(previous / 10000) !== Math.floor(poolNow.value / 10000)) void refreshPool()
  }, 1000)
  cleanup(() => clearInterval(timer))
}, { immediate: true })
const loginDisabled = computed(() => !!(busy.login || busy.action || busy.import || login.value || !access('workbuddy')))
const apiGuide = ref<InstanceType<typeof ApiGuide>>()
const AutoModelsPanel = defineAsyncComponent(() => import('../components/AutoModelsPanel.vue'))
const CheckinSchedulePanel = defineAsyncComponent(() => import('../components/CheckinSchedulePanel.vue'))
const ModelHealthPanel = defineAsyncComponent(() => import('../components/ModelHealthPanel.vue'))

const usageGroup = ref('')
function openGroupUsage(model: string) {
  usageGroup.value = model
  tab.value = 'usage'
}
watch(tab, value => { if (value !== 'usage') usageGroup.value = '' })
const tabs = computed(() => [{ id: 'overview', label: '工作台' }, ...(p === 'gateway' ? [{ id: 'pool', label: '跨平台号池' }] : [{ id: 'accounts', label: '账号管理' }]), { id: 'checkin', label: '签到中心' }, { id: 'schedules', label: '定时任务' }, { id: 'models', label: '模型目录' }, ...(p === 'gateway' ? [{ id: 'auto-models', label: '自动模型' }, { id: 'usage', label: '调用统计' }] : [{ id: 'quota', label: '额度监控' }]), { id: 'guide', label: 'API 接入' }, { id: 'settings', label: '连接设置' }])
const filteredAccounts = computed(() => accounts.value.filter(a => `${a.nickname || ''} ${a.email || ''} ${a.uid} ${a.region || ''}`.toLowerCase().includes(accountSearch.value.toLowerCase()) && (accountState.value === 'all' || accountState.value === 'enabled' && a.enabled !== false || accountState.value === 'attention' && (a.status !== 'ready' || a.enabled === false))))
const directory = computed(() => (p === 'gateway' ? pool.value?.models || [] : catalog.value?.data || []).filter(model => model.availableAccounts === undefined || model.availableAccounts > 0))
const models = computed(() => directory.value.filter(supportsChat))
const confirmedModel = ref(''), tested = ref(false), clientConfirmed = ref(false), testRevision = ref(0)
const guided = ref(false), clientCopied = ref(false)
const progressPanel = ref<InstanceType<typeof OnboardingProgress>>()
const fromGateway = computed(() => p !== 'gateway' && route.params.platform === p && route.query.onboarding === 'gateway')
const progressAccounts = computed(() => p === 'gateway' ? pool.value?.accounts || [] : accounts.value)
const accountError = computed(() => p === 'gateway' ? errors.pool : errors.accounts)
const modelError = computed(() => p === 'gateway' ? errors.pool : errors.models)
const connection = computed(() => modelConnection(p, progressAccounts.value, models.value.find(model => model.id === confirmedModel.value)))
const onboarding = computed(() => getOnboarding({
  platform: p, keyPresent: !!access(p), accounts: progressAccounts.value, models: models.value, selected: confirmedModel.value,
  tested: tested.value, clientConfirmed: clientConfirmed.value, accountError: accountError.value, modelError: modelError.value,
  loadingAccounts: busy.pool || busy.accounts, loadingModels: busy.pool || busy.models,
}))
const nextStep = computed(() => onboarding.value.steps.find(step => !step.done))
function resetTest() { tested.value = false; clientConfirmed.value = false; clientCopied.value = false; testRevision.value++ }
watch([confirmedModel, connection, accountError, modelError, () => access(p), () => baseURL(p)], resetTest, { flush: 'sync' })
watch(() => onboardingCompletion.value.completed, complete => { if (!complete) clientConfirmed.value = false })
onDeactivated(() => apiGuide.value?.closeChat())

function handleTest(model: string, revision: number, success: boolean) {
  if (revision !== testRevision.value || model !== confirmedModel.value || !onboarding.value.modelStep.done) return
  tested.value = success
  if (!success) { clientConfirmed.value = false; clientCopied.value = false }
}
function changeGuideModel(id: string) {
  selected.value = id
  if (id !== confirmedModel.value) confirmedModel.value = ''
}
async function navigateOnboarding(action: OnboardingAction) {
  if (action === 'refresh') { refresh(); return }
  if (tab.value === 'overview') guided.value = !onboardingCompletion.value.completed && onboarding.value.completed < onboarding.value.steps.length
  if (action === 'accounts') {
    if (p === 'gateway') void returnToOnboarding()
    else if (accounts.value.length) tab.value = 'accounts'
    else addAccount()
    return
  }
  if (action === 'test' || action === 'client') {
    tab.value = 'guide'
    await nextTick()
    if (action === 'test') apiGuide.value?.openChat()
    else apiGuide.value?.focusClient()
    return
  }
  tab.value = action
}
watch(tab, value => { if (value === 'overview') guided.value = false })

async function returnToOnboarding() {
  if (route.params.platform !== p) return
  tab.value = 'overview'
  await nextTick()
  progressPanel.value?.focus()
}

function connectionSaved() {
  refresh()
  if (fromGateway.value) addAccount()
  else if (guided.value) void returnToOnboarding()
}

function confirmClient(confirmed: boolean) {
  if (confirmed && !onboarding.value.testStep.done) return
  void feedback(async () => {
    await saveOnboardingCompletion(p, confirmed)
    clientConfirmed.value = confirmed
    if (confirmed && guided.value) void returnToOnboarding()
  })
}

function configCopied() {
  if (!guided.value || tab.value !== 'guide' || route.params.platform !== p) return
  clientCopied.value = onboarding.value.testStep.done
  void returnToOnboarding()
}

function chatClosed() {
  if (guided.value && tab.value === 'guide' && onboarding.value.testStep.done) void returnToOnboarding()
}
const filtered = computed(() => directory.value.filter(m => `${m.id} ${m.name || ''} ${(m.canonicalIds || []).join(' ')}`.toLowerCase().includes(search.value.toLowerCase())))
const modelPage = ref(1), modelPageSize = ref(10)
const pagedModels = computed(() => filtered.value.slice((modelPage.value - 1) * modelPageSize.value, modelPage.value * modelPageSize.value))
watch([search, modelPageSize], () => { modelPage.value = 1 })
watch(() => filtered.value.length, total => { modelPage.value = Math.min(modelPage.value, Math.max(1, Math.ceil(total / modelPageSize.value))) })
const title = computed(() => tabs.value.find(t => t.id === tab.value)?.label || '')
const descriptions: Record<string, string> = { overview: '账号、签到与模型接入，常用操作都在这里。', pool: '掌握各平台账号的调度资格与可用模型。', accounts: '连接账号、切换当前账号，保持授权有效。', models: '找到合适的模型，一步带入 API 示例。', 'auto-models': '为常用任务配置固定模型 ID，按候选顺序自动切换。', checkin: '集中领取奖励，清楚了解每个账号的处理结果。', quota: '按实际单位查看额度与使用情况。', usage: '查看网关调用、Token 与平台上报积分。', guide: '复制接入参数，或发送消息验证配置。', settings: '管理当前平台的 API Key 与本地连接信息。' }
descriptions.schedules = '设置每日签到时间，查看下次执行与最近结果。'
const quotaTotals = computed(() => {
  const groups = new Map<string, { sum: number; known: number; count: number }>()
  for (const account of quota.value?.accounts || []) {
    const unit = (p === 'qoder' ? (account.region === 'cn' ? '国内版' : account.region === 'global' ? '国际版' : '未知区域') + ' · ' : '') + (account.unit || quota.value?.unit || '未知单位')
    const group = groups.get(unit) || { sum: 0, known: 0, count: 0 }
    group.count++
    if (typeof account.remaining === 'number' && Number.isFinite(account.remaining)) { group.sum += account.remaining; group.known++ }
    groups.set(unit, group)
  }
  return Array.from(groups, ([unit, group]) => ({ unit, ...group }))
})
function selectModel(id: string) {
  if (id === 'Klee/image-generation') { void router.push(platformLink('codex', 'image')); return }
  confirmedModel.value = id
  selected.value = id
  if (guided.value) { void returnToOnboarding(); return }
  tab.value = 'guide'
  void copy(id)
}
async function copyModel(id: string) {
  const returnAfterCopy = guided.value
  if (await copy(id) && returnAfterCopy && guided.value && tab.value === 'models' && route.params.platform === p) selectModel(id)
}
function addAccount() { tab.value = 'accounts'; connecting.value = true; setTimeout(() => document.getElementById('connect-account')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 0) }
</script>
<template>
  <div class="workspace console-workspace" :class="[p, { 'sidebar-collapsed': sidebarCollapsed }]">
    <a class="skip-link" href="#workspace-content">跳到主要内容</a>
    <WorkspaceSidebar :platform="p" v-model:tab="tab" :tabs="tabs" :account-count="accounts.length" />
    <main id="workspace-content" class="workspace-main" tabindex="-1"><header class="workspace-top"><div class="breadcrumbs">{{ names[p] }}<span>/</span><strong>{{ title }}</strong></div><div class="theme-header-actions"><span class="local-label"><i /> 本地运行</span><ThemeToggle /></div>
      <section v-if="!onboardingCompletion.completed && (fromGateway || (guided && tab !== 'overview'))" class="setup-progress" aria-label="首次接入进度">
        <template v-if="fromGateway">
          <div role="status"><strong>第 {{ onboarding.steps.indexOf(onboarding.accountStep) + 1 }} 步 / 共 {{ onboarding.steps.length }} 步 · {{ onboarding.accountStep.title }}</strong><span class="muted">{{ onboarding.accountStep.done ? '账号已授权，返回统一网关继续选择模型。' : onboarding.keyStep.done ? onboarding.accountStep.description : '先设置此平台的 API Key，再添加授权账号。' }}</span></div>
          <div class="setup-progress-actions">
            <el-button v-if="!onboarding.keyStep.done && tab !== 'settings'" size="small" @click="tab = 'settings'">设置平台 API Key</el-button>
            <el-button v-else-if="onboarding.keyStep.done && !onboarding.accountStep.done && onboarding.accountStep.action !== tab" size="small" :disabled="onboarding.accountStep.disabled" @click="navigateOnboarding(onboarding.accountStep.action)">{{ onboarding.accountStep.button }}</el-button>
            <RouterLink class="text-link" :to="platformLink('gateway', 'overview')">返回统一网关向导</RouterLink>
          </div>
        </template>
        <template v-else>
          <div role="status"><strong>已完成 {{ onboarding.completed }} / {{ onboarding.steps.length }} 步</strong><span v-if="nextStep" class="muted"><span>下一步：</span><span>{{ nextStep.title }}</span> · {{ nextStep.description }}</span></div>
          <div class="setup-progress-actions">
            <el-button v-if="nextStep && !nextStep.disabled && nextStep.action !== tab" size="small" @click="navigateOnboarding(nextStep.action)">{{ nextStep.button }}</el-button>
            <button class="text-link" type="button" @click="returnToOnboarding">返回向导</button>
          </div>
        </template>
      </section>
    </header>
    <div class="page-content"><section class="page-heading"><div><p class="eyebrow">{{ p === 'gateway' ? '你的模型连接中心' : names[p] + ' 工作空间' }}</p><h1>{{ tab === 'overview' ? '一切就绪，从这里开始。' : title }}</h1><p class="muted">{{ descriptions[tab] }}</p></div><div class="actions"><el-button v-if="tab === 'guide'" type="primary" @click="apiGuide?.openChat()">打开测试聊天</el-button><el-button v-if="tab === 'overview'" :loading="busy.accounts || busy.pool || busy.checkins" :disabled="!access(p) || busy.claim" @click="refresh"><ConsoleIcon name="refresh" :size="16" />刷新数据</el-button><el-button v-if="p !== 'gateway' && ['overview', 'accounts'].includes(tab)" type="primary" @click="addAccount"><ConsoleIcon name="add" :size="16" />{{ p === 'trae' && accounts.length ? '继续添加账号' : '添加账号' }}</el-button></div></section>
    <div v-if="!access(p) && tab !== 'settings'" class="connection-notice"><ConsoleIcon name="key" /><div><strong>先连接 {{ names[p] }}</strong><p>保存此服务的 API Key，即可读取账号、签到与额度。</p></div><el-button @click="tab = 'settings'">配置连接 →</el-button></div>
    <OnboardingProgress v-if="tab === 'overview'" ref="progressPanel" :platform="p" :progress="onboarding" :client-copied="clientCopied" @navigate="navigateOnboarding" @confirm-client="confirmClient(true)" />
    <WorkspaceOverview v-if="tab === 'overview'" :platform="p" :accounts="accounts" :pool="pool" :checkins="checkins" :checkin-loading="!!(busy.checkins || busy.claim)" :checkin-error="errors.checkins" :catalog="catalog" :connected="!!access(p)" :loading="!!(busy.accounts || busy.pool)" :error="errors.pool || errors.accounts" @navigate="tab = $event" @connect="addAccount" @saved="refresh">
      <template #reauth="{ account }">
        <el-button size="small" type="primary" :disabled="loginDisabled" @click="startLogin(account)">重新登录</el-button>
      </template>
    </WorkspaceOverview>
    <el-dialog v-if="login?.target && route.params.platform === p" :model-value="true" title="重新登录 WorkBuddy" width="min(420px, 92vw)" :show-close="false" :close-on-click-modal="false" :close-on-press-escape="false">
      <div class="reauth-status" role="status">
        <strong>{{ login.target.nickname || login.target.uid }} · {{ login.target.region === 'global' ? '国际版' : '国内版' }}</strong>
        <p>请在官方页面使用原账号完成授权，完成后将自动更新账号状态。</p>
        <p class="muted">账号 ID：{{ login.target.uid }}</p>
      </div>
      <template #footer>
        <div class="actions">
          <el-button :loading="busy.login" @click="cancelLogin">取消登录</el-button>
          <a class="text-link" :href="login.url" target="_blank" rel="noopener noreferrer">打开官方登录页面 ↗</a>
        </div>
      </template>
    </el-dialog>
    <template v-if="tab === 'settings'"><KeyPanel :platform="p" @saved="connectionSaved" /><section class="panel"><div class="section-heading"><h2>本地连接信息</h2><el-tag effect="plain">{{ p === 'gateway' && session.gatewayLanAccess ? '局域网 API 已开启' : '仅监听本机' }}</el-tag></div><div class="settings-row"><span>服务地址</span><code>{{ baseURL(p) }}</code><el-button text @click="copy(baseURL(p))">复制</el-button></div><div class="settings-row"><span>API Base URL</span><code>{{ baseURL(p) }}/v1</code><el-button text @click="copy(baseURL(p) + '/v1')">复制</el-button></div><div v-for="address in p === 'gateway' ? session.gatewayLanBaseURLs : []" :key="address" class="settings-row"><span>局域网 Base URL</span><code>{{ address }}</code><el-button text @click="copy(address)">复制</el-button></div><p v-if="p === 'gateway' && session.gatewayLanAccess" class="muted">同一局域网的客户端使用上述地址和网关 API Key。账号管理请使用已授权的控制台。</p><div class="settings-row"><span>界面外观</span><ThemeToggle /></div></section></template>
    <GatewayUsagePanel v-if="p === 'gateway' && tab === 'usage'" :initial-group="usageGroup" />
    <KeepAlive><AutoModelsPanel v-if="p === 'gateway' && tab === 'auto-models'" @changed="refreshPool()" @usage="openGroupUsage" /></KeepAlive>
    <section v-if="tab === 'pool'" class="panel"><div class="section-heading"><div><h2>跨平台号池</h2><p class="muted">{{ pool ? '更新于 ' + date(pool.fetchedAt) : '保存网关 Key 后读取实际号池。' }}</p></div><el-button :disabled="!access(p)" :loading="busy.pool" @click="refreshPool(true)">刷新号池</el-button></div><el-alert v-if="errors.pool" :title="errors.pool + (pool ? ' 显示上次快照，当前可用性待确认。' : '')" type="error" :closable="false" /><div class="stats"><div><span>已连接账号</span><strong>{{ pool ? pool.accounts.length : '—' }}</strong></div><div><span>可参与调度</span><strong>{{ pool ? pool.accounts.filter(eligible).length : '—' }}</strong></div><div><span>发现模型</span><strong>{{ pool ? models.length : '—' }}</strong></div></div><el-alert v-for="error in pool?.platforms?.filter(x => x.error)" :key="error.platform" :title="names[error.platform] + '：' + safe(error.error)" type="warning" :closable="false" />
      <PoolQuotaSummary v-if="pool" :accounts="pool.accounts" />
      <div v-if="pool?.accounts.length" class="rows"><article v-for="a in pool.accounts" :key="a.platform + ':' + a.uid" class="account-row"><span class="avatar">{{ (a.nickname || names[a.platform || 'gateway']).slice(0, 1) }}</span><div class="account-info"><h3>{{ a.nickname || a.uid }} <el-tag :type="eligible(a) ? 'success' : 'warning'">{{ a.enabled === false ? '已停用' : a.status === 'reauth' ? '需重新登录' : a.status === 'expired' ? '认证失效' : cooldown(a) ? `对话限流 (4011) · ${cooldownText(a)} 后重试` : eligible(a) ? (a.platform === 'codex' ? '可调用' : '可参与调度') : '暂不可调度' }}</el-tag></h3><p class="muted">{{ names[a.platform || 'gateway'] }}<template v-if="a.platform !== 'codex' && a.platform !== 'custom'"> · {{ a.region || '未知区域' }} · {{ a.uid }}</template></p><CodexQuotaSummary v-if="a.platform === 'codex'" :plan="a.plan" :windows="a.quotaWindows" /><div class="pool-account-meta"><BalanceProgress v-if="a.platform !== 'codex'" :account="a" /><span>· {{ a.models?.length ?? '未知' }} 个模型 · 处理中 {{ a.inFlight ?? 0 }}</span></div><p v-if="a.quotaError || a.modelsError" class="error-text">{{ a.quotaError ? '额度：' + safe(a.quotaError) : '' }} {{ a.modelsError ? '模型：' + safe(a.modelsError) : '' }}</p>
        <div v-if="a.platform === 'workbuddy' && a.status === 'reauth' && a.enabled !== false" class="actions">
          <el-button v-if="access('workbuddy')" type="primary" :disabled="loginDisabled" @click="startLogin(a)">重新登录</el-button>
          <RouterLink v-else class="text-link" :to="platformLink('workbuddy', 'settings')">连接 WorkBuddy 后重新登录 →</RouterLink>
        </div>
      </div></article></div><el-empty v-else description="暂无账号。请在各平台管理页连接账号。" /></section>

    <template v-if="tab === 'accounts'">
      <section class="panel"><div class="section-heading"><h2>已连接账号 <span class="count">{{ accounts.length }}</span></h2><el-button :disabled="!access(p)" :loading="busy.accounts" @click="refreshAccounts">刷新账号</el-button></div><el-alert v-if="warning || errors.accounts" :title="warning || errors.accounts" type="warning" :closable="false" /><div class="stats"><div><span>已连接</span><strong>{{ accounts.length }}</strong></div><div><span>已启用</span><strong>{{ accounts.filter(a => a.enabled).length }}</strong></div><div><span>当前账号</span><strong class="stat-name">{{ accounts.find(a => a.active)?.nickname || accounts.find(a => a.active)?.uid || '未选择' }}</strong></div></div><div class="filter-bar"><div class="filter-tabs"><button v-for="item in [{ id: 'all', label: '全部' }, { id: 'enabled', label: '已启用' }, { id: 'attention', label: '需关注' }]" :key="item.id" :class="{ active: accountState === item.id }" :aria-pressed="accountState === item.id" @click="accountState = item.id">{{ item.label }}</button></div><el-input v-model="accountSearch" clearable aria-label="搜索账号" placeholder="搜索昵称、邮箱或 UID" class="search" /></div><el-skeleton v-if="busy.accounts && !accounts.length" :rows="4" animated /><div class="rows"><article v-for="a in filteredAccounts" :key="a.uid" class="account-row"><span class="avatar">{{ (a.nickname || 'A').slice(0, 1).toUpperCase() }}</span><div class="account-info"><h3>{{ a.nickname || a.uid }} <el-tag v-if="a.active" type="success">当前账号</el-tag> <el-tag :type="a.enabled !== false && a.status === 'ready' ? 'success' : 'warning'">{{ a.enabled === false ? '已停用' : statusName(a.status) }}</el-tag> <el-tag v-if="p === 'trae'" :type="a.checkinDeviceReady ? 'success' : 'info'" effect="plain">{{ a.deviceRegistered ? '独立设备已绑定' : a.desktopBound ? '本机设备已绑定' : '旧版授权' }}</el-tag></h3><p class="muted">{{ a.region || '未知区域' }} · {{ a.uid }} · 来源 {{ a.source || '未知' }}<br>有效期 {{ date(a.expiresAt) }}<br v-if="a.status === 'reauth'"><span v-if="a.status === 'reauth'" class="error-text">登录会话已被上游吊销，请重新登录或重新导入该账号凭据。</span><br v-if="a.email || a.plan"><span v-if="a.email">{{ a.email }} · </span>{{ a.plan }}</p><BalanceProgress :account="a" /><div class="actions">
        <el-button v-if="p === 'workbuddy' && a.status === 'reauth' && a.enabled !== false" type="primary" :disabled="loginDisabled" @click="startLogin(a)">重新登录</el-button>
        <el-button :disabled="busy.action || a.active || !a.enabled || a.status === 'expired' || a.status === 'reauth'" @click="action(a, 'active')">设为当前</el-button><el-button :disabled="busy.action" @click="action(a, 'enabled')">{{ a.enabled ? '停用' : '启用' }}</el-button><el-button :disabled="busy.action" @click="action(a, 'refresh')">刷新授权</el-button><el-button v-if="p === 'trae'" :disabled="busy.action || busy.claim" @click="action(a, 'device')">同步本机设备</el-button><el-dropdown trigger="click" @command="(command: string) => { if (command === 'export') connecting = true; action(a, command) }"><el-button :disabled="busy.action">更多 ···</el-button><template #dropdown><el-dropdown-menu><el-dropdown-item command="export">导出凭据到编辑区</el-dropdown-item><el-dropdown-item command="delete" divided>删除此账号</el-dropdown-item></el-dropdown-menu></template></el-dropdown></div></div></article></div><el-empty v-if="!busy.accounts && !filteredAccounts.length" :description="accounts.length ? '没有符合条件的账号。' : '还没有连接账号。'" /></section>
      <details id="connect-account" class="connect-details" :open="connecting || !accounts.length" @toggle="connecting = ($event.target as HTMLDetailsElement).open"><summary><span><ConsoleIcon name="add" />连接新的账号</span><small>官方登录 / 迁移备份</small></summary><div class="connection-grid"><section class="panel"><p class="eyebrow">CONNECT ACCOUNT</p><h2>官方登录</h2>
        <div v-if="p === 'trae'">
          <p>使用「官方登录」为每个账号建立独立设备绑定。旧版网页登录账号若签到被拒，请重新授权该账号。如需同步本机客户端设备，可安装 TRAE 中国版。<a class="text-link" href="https://www.trae.cn/download" target="_blank" rel="noopener noreferrer">下载官方客户端 ↗</a></p>
          <p class="muted">独立设备绑定在官方授权成功后保存在本机，后续登录续期和签到沿用同一身份。可选的「同步本机设备」仅用于旧版账号，不会覆盖已有独立设备绑定。</p>
        </div>
        <p class="muted">在官方页面完成授权后，将账号保存到当前服务器。</p><el-form label-position="top"><el-form-item label="账号区域"><el-select v-model="region" :disabled="p === 'trae' || !!login"><el-option label="国内版" value="cn" /><el-option label="国际版" value="global" /></el-select></el-form-item></el-form><p v-if="p === 'trae'" class="muted">点击后自动打开官方授权页面。添加其他账号时，可将授权链接复制到无痕窗口或对应账号的浏览器配置，并保持 KleeAPI 页面打开。</p><div class="actions"><el-button type="primary" :loading="busy.login" :disabled="!!login || !access(p)" @click="startLogin()">官方登录</el-button><el-button v-if="p === 'workbuddy'" :loading="busy.import" @click="importCredential(true)">读取桌面登录</el-button><el-button v-if="login && !login.target" :loading="busy.login" @click="cancelLogin">取消登录</el-button></div><div v-if="login && !login.target" class="login-status" role="status"><p>等待官方授权，完成后自动导入…</p><div class="actions"><a class="text-link" :href="login.url" target="_blank" rel="noopener noreferrer">打开官方登录页面 ↗</a><el-button v-if="p === 'trae'" @click="copy(login.url)">复制授权链接</el-button></div><LoginCallback v-if="session.adminLogin && p === 'trae'" :key="login.id" platform="trae" :id="login.id" /></div></section>
      <details class="panel" :open="!!credential"><summary>账号迁移与备份（JSON）</summary><p class="muted">包含敏感凭据，请妥善保存。只在此编辑区展示完整内容。</p><el-input v-model="credential" type="textarea" :rows="6" aria-label="凭据 JSON" placeholder="粘贴完整凭据 JSON 或平台支持的凭据字符串" /><label class="file-label">选择 JSON 文件<input type="file" accept=".json,application/json" @change="readFile"></label><div class="actions"><el-button type="primary" :disabled="!credential.trim() || !access(p)" :loading="busy.import" @click="importCredential()">导入账号</el-button><el-button :disabled="!credential" @click="download">导出 JSON</el-button><el-button :disabled="!credential" @click="credential = ''">清空</el-button></div></details></div>
    </details></template>

    <ModelHealthPanel v-if="tab === 'models' && p === 'gateway'" @select="selectModel" @changed="refreshPool()" />
    <section v-if="tab === 'models' && p !== 'gateway'" class="panel model-panel">
      <div class="section-heading"><div><h2>模型目录 <span class="count">{{ directory.length }}</span></h2><p class="muted">{{ catalog ? '来源：' + (catalog.source === 'account' ? '当前账号' : '服务端缓存') + ' · ' + date(catalog.fetchedAt) : '显式刷新后显示实际可用模型。' }}</p></div><el-button :disabled="!access(p)" :loading="busy.models" @click="refreshModels()">刷新模型</el-button></div>
      <el-alert v-if="errors.models || errors.pool" :title="errors.models || errors.pool" type="error" :closable="false" />
      <el-input v-model="search" placeholder="搜索模型名称或 ID" clearable aria-label="搜索模型" class="search" />
      <el-table :data="pagedModels" row-key="id" class="model-table" aria-label="模型目录">
        <el-table-column label="模型名称" min-width="180"><template #default="{ row }"><strong>{{ row.name || row.id }}</strong></template></el-table-column>
        <el-table-column label="类型" width="130"><template #default="{ row }">{{ modelTypeLabel(row) }}</template></el-table-column>
        <el-table-column label="模型 ID" min-width="220"><template #default="{ row }"><code>{{ row.id }}</code></template></el-table-column>
        <el-table-column label="操作" width="230"><template #default="{ row }"><div class="actions"><el-button text @click="copyModel(row.id)">复制 ID</el-button><el-button :disabled="!supportsChat(row)" @click="selectModel(row.id)">{{ guided ? '确认模型' : '用于 API 示例 →' }}</el-button></div></template></el-table-column>
        <template #empty><el-empty description="没有可展示的模型，请刷新目录或检查搜索条件。" /></template>
      </el-table>
      <el-config-provider :locale="zhCn"><el-pagination v-model:current-page="modelPage" v-model:page-size="modelPageSize" :total="filtered.length" :page-sizes="[10, 20, 50]" :pager-count="5" layout="total, sizes, prev, pager, next" size="small" class="model-pagination" aria-label="模型目录分页" /></el-config-provider>
    </section>

    <CheckinPanel v-if="tab === 'checkin'" :platform="p" :rows="checkinRows" :snapshot="checkins" :busy="!!busy.claim" :loading="!!busy.checkins" :blocked="!!busy.quota" :connected="!!access(p)" :error="errors.checkins" @refresh="refreshCheckins" @claim="claim" />
    <CheckinSchedulePanel v-if="tab === 'schedules'" :platform="p" />

    <section v-if="tab === 'quota'" class="panel"><div class="section-heading"><div><h2>额度监控</h2><p class="muted">{{ quota ? '更新于 ' + date(quota.fetchedAt) : '尚无成功刷新的数据。' }}</p></div><div class="actions"><el-checkbox v-model="auto">每 60 秒刷新</el-checkbox><el-button :loading="busy.quota" :disabled="busy.claim" @click="refreshQuota">刷新额度</el-button></div></div><el-alert v-if="errors.quota" :title="errors.quota + ' 显示上次数据，额度可能已变化。'" type="error" :closable="false" /><p class="muted">未知额度不会记作零；不同区域、单位的额度分别展示。</p><div class="quota-totals"><article v-for="group in quotaTotals" :key="group.unit"><strong>{{ group.known ? number(group.sum) : '未知' }}</strong><span>{{ group.unit }}</span><p class="muted">{{ group.known }}/{{ group.count }} 个账号有余额数据<span v-if="group.known &lt; group.count"> · 合计不含未知余额</span></p></article></div><div class="result-grid"><article v-for="a in quota?.accounts || []" :key="a.uid" class="result-card"><div class="section-heading"><h3>{{ a.nickname || a.uid }}</h3><el-tag :type="a.enabled === false ? 'info' : a.status === 'ready' ? 'success' : 'warning'">{{ a.enabled === false ? '已停用' : statusName(a.status) }}</el-tag></div><p class="muted">{{ a.region || '未知区域' }} · {{ a.uid }}<br>{{ a.plan || '套餐未知' }}</p><BalanceProgress :account="a" /><p class="muted">已用 {{ number(a.used) }} · 总量 {{ number(a.limit) }}</p><p v-if="a.quotaError" class="error-text">{{ safe(a.quotaError) }}</p>
        <el-button v-if="p === 'workbuddy' && a.status === 'reauth' && a.enabled !== false" type="primary" :disabled="loginDisabled" @click="startLogin(a)">重新登录</el-button>
        <p class="muted">凭据到期 {{ date(a.expiresAt) }}</p><p v-if="a.checkin" class="muted">签到：{{ a.checkin.enabled === false ? '无签到活动' : a.checkin.checkedIn === true ? (p === 'qoder' ? '本轮已签' : '今日已签') : a.checkin.checkedIn === false ? (p === 'qoder' ? '本轮未签' : '今日未签') : '状态未知' }}<span v-if="a.checkin.reward != null"> · 奖励 {{ a.checkin.reward }}</span></p><p v-if="a.checkin?.startsAt || a.checkin?.endsAt" class="muted">{{ date(a.checkin.startsAt) }} → {{ date(a.checkin.endsAt) }}</p><p v-if="a.checkinError" class="error-text">签到：{{ safe(a.checkinError) }}</p><details v-if="a.packages?.length" class="quota-packages"><summary>额度包明细（{{ a.packages.length }}）</summary><div v-for="(pack, index) in a.packages" :key="index"><h3>{{ pack.name || pack.type || '额度包' }}</h3><p class="muted">剩余 {{ number(pack.remaining) }} / {{ number(pack.limit) }} {{ pack.unit || a.unit }}<br>已用 {{ number(pack.used) }}<span v-if="pack.expiresAt"><br>到期 {{ date(pack.expiresAt) }}</span></p></div></details></article></div><el-empty v-if="!quota?.accounts.length" description="暂无额度快照。请连接账号后刷新。" /></section>
    <ApiGuide v-if="tab === 'guide'" ref="apiGuide" :platform="p" :models="models" :selected="selected"
      :test-revision="testRevision" :can-confirm="onboarding.testStep.done" :client-confirmed="clientConfirmed" :guided="guided"
      @test-result="handleTest" @model-changed="changeGuideModel" @confirm-client="confirmClient" @config-copied="configCopied" @chat-closed="chatClosed" />
    <footer class="workspace-footer">{{ names[p] }} · {{ baseURL(p) }} <span>{{ session.adminLogin ? '管理员会话' : '本地管理，由你掌控' }}</span></footer></div></main>
  </div>
</template>

<style scoped>
.reauth-status { overflow-wrap: anywhere; line-height: 1.6; }
.reauth-status p { margin: 8px 0 0; }
.workspace-top { flex-wrap: wrap; }
.setup-progress { flex: 0 0 100%; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px 16px; min-width: 0; padding-top: 8px; border-top: 1px solid var(--border); font-size: 12px; }
.setup-progress [role='status'] { display: flex; align-items: baseline; gap: 4px 12px; flex-wrap: wrap; }
.setup-progress strong { color: var(--accent); }
.setup-progress-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
</style>
