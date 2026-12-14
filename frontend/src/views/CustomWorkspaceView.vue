<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import WorkspaceSidebar from '../components/WorkspaceSidebar.vue'
import KeyPanel from '../components/KeyPanel.vue'
import ThemeToggle from '../components/ThemeToggle.vue'
import { sidebarCollapsed } from '../modules/sidebar'
import { baseURL, platformLink, safe, session } from '../modules/session'
import { channelModels, type Channel } from '../modules/custom-channels'
import { request } from '../api/client'

const route = useRoute(), router = useRouter()
const tabs = [{ id: 'accounts', label: '渠道管理' }, { id: 'settings', label: '连接设置' }]
const tab = computed({
  get: () => route.query.tab === 'settings' ? 'settings' : 'accounts',
  set: (value: string) => { void router.replace(platformLink('custom', value)) },
})
const path = '/api/gateway/channels'
const channels = ref<Channel[]>([])
const error = ref(''), busy = ref(false), open = ref(false)
const newKeys = ref(''), search = ref(''), manual = ref('')
const blank = (): Channel => ({ id: '', version: 0, name: '', url: '', enabled: false, priority: 10, limit: 3, keys: [], rules: [] })
const draft = ref(blank())
const rows = computed(() => channelModels(draft.value))
const filtered = computed(() => rows.value.filter(row => [row.rule.id, row.rule.alias].some(id => id.toLowerCase().includes(search.value.trim().toLowerCase()))))
const page = ref(1)
watch(search, () => { page.value = 1 })
let revision = 0
async function load(payload?: object) {
  const version = ++revision
  busy.value = true
  error.value = ''
  try {
    const data = await request<Channel[]>('gateway', path, payload ? { method: 'POST', body: JSON.stringify(payload) } : {})
    if (version !== revision) return
    channels.value = data
    if (payload) {
      open.value = false
      ElMessage.success('渠道已更新')
    }
  } catch (e) {
    if (version === revision) error.value = safe(e)
  } finally {
    if (version === revision) busy.value = false
  }
}
watch(() => session.keys.gateway, key => {
  revision++
  channels.value = []
  open.value = false
  if (key) void load()
}, { immediate: true })
function edit(channel?: Channel) {
  const c = channel ? JSON.parse(JSON.stringify(channel)) as Channel : blank()
  c.rules = channelModels(c).map(row => row.rule)
  draft.value = c
  newKeys.value = search.value = manual.value = error.value = ''
  page.value = 1
  open.value = true
}
function addModel() {
  const id = manual.value.trim()
  if (!id || rows.value.some(row => row.rule.id === id)) return ElMessage.warning('请输入新的上游模型 ID')
  draft.value.rules.unshift({ id, alias: '', enabled: true, manual: true })
  search.value = id
  manual.value = ''
}
function save() {
  const c = draft.value
  const keys = [
    ...c.keys.map(({ id, enabled }) => ({ id, enabled })),
    ...newKeys.value.split(/\r?\n/).map(k => k.trim()).filter(Boolean).map(secret => ({ secret, enabled: true })),
  ]
  const rules = c.rules.filter(r => r.manual || r.alias || !r.enabled)
  void load({ ...c, action: 'save', keys, rules })
}
function change(c: Channel, action: 'refresh' | 'delete') {
  void load({ action, id: c.id, version: c.version })
}
const summary = computed(() => channels.value.map(c => ({ c, models: channelModels(c) })))
</script>

<template>
  <div class="workspace console-workspace custom" :class="{ 'sidebar-collapsed': sidebarCollapsed }">
    <a class="skip-link" href="#workspace-content">跳到主要内容</a>
    <WorkspaceSidebar platform="custom" v-model:tab="tab" :tabs="tabs" :account-count="channels.length" />
    <main id="workspace-content" class="workspace-main" tabindex="-1">
      <header class="workspace-top">
        <div class="breadcrumbs">自定义渠道<span>/</span><strong>{{ tab === 'settings' ? '连接设置' : '渠道管理' }}</strong></div>
        <div class="theme-header-actions"><span class="local-label"><i /> 本地运行</span><ThemeToggle /></div>
      </header>
      <div class="page-content">
        <div class="page-heading">
          <div><p class="eyebrow">OpenAI 兼容接口</p><h1>自定义渠道</h1><p>按密钥获取模型，通过统一网关调用。相同名称的模型会自动合并。</p></div>
          <el-button v-if="tab === 'accounts'" type="primary" :disabled="busy || !session.keys.gateway" @click="edit()">＋ 添加渠道</el-button>
        </div>
        <KeyPanel v-if="tab === 'settings' || !session.keys.gateway" platform="gateway" @saved="load()" />
        <template v-else>
          <section class="panel">
            <div class="section-heading">
              <div><h2>中转站 · {{ channels.length }}</h2><p class="muted">{{ baseURL('gateway') }}/v1 · 使用统一网关 Key</p></div>
              <div class="actions"><RouterLink class="text-link" :to="platformLink('gateway','models')">网关模型目录 →</RouterLink><el-button :loading="busy" @click="load()">刷新状态</el-button></div>
            </div>
            <el-alert v-if="error && !open" :title="error" type="error" :closable="false" />
            <el-empty v-if="!channels.length && !busy && !error" description="添加第一个中转站，保存时会自动获取模型。" />
            <article v-for="{ c, models } in summary" :key="c.id" class="station">
              <div class="section-heading">
                <div><h3>{{ c.name }} <el-tag :type="c.enabled ? 'success' : 'info'" effect="plain">{{ c.enabled ? '已启用' : '已停用' }}</el-tag></h3>
                  <p class="muted">{{ c.url }}</p></div>
                <div class="actions">
                  <el-button :disabled="busy" @click="change(c, 'refresh')">拉取模型</el-button>
                  <el-button :disabled="busy" @click="edit(c)">管理密钥与映射</el-button>
                  <el-popconfirm title="删除渠道及本地密钥？" @confirm="change(c, 'delete')"><template #reference><el-button text type="danger" :disabled="busy">删除</el-button></template></el-popconfirm>
                </div>
              </div>
              <p v-if="!c.enabled" class="muted">确认模型后，进入「管理密钥与映射」开启「参与网关调度」。</p>
              <p>{{ c.keys.length }} 个密钥 · {{ models.length }} 个模型配置 · 每 Key 并发 {{ c.limit }} · 优先级 {{ c.priority }}</p>
              <div v-for="k in c.keys" :key="k.id" class="key-line muted">
                <code>{{ k.mask }}</code><span>{{ !k.enabled ? '已停用' : k.cooldownUntil > Date.now() ? '冷却中' : k.models.length + ' 个模型' }}</span>
                <span v-if="k.updated">{{ new Date(k.updated).toLocaleString() }}</span>
                <el-tag v-if="k.error" type="warning">{{ k.error }}</el-tag>
              </div>
            </article>
          </section>
        </template>
      </div>
    </main>
    <el-dialog v-model="open" :title="draft.id ? '管理渠道' : '添加渠道'" width="min(760px, 94vw)" top="5vh" destroy-on-close
      :close-on-click-modal="false" :show-close="!busy" :close-on-press-escape="!busy" @closed="newKeys = ''">
      <el-form label-position="top" :disabled="busy" @submit.prevent="save">
        <el-form-item label="渠道名称"><el-input v-model="draft.name" maxlength="80" placeholder="例如：日常中转站" /></el-form-item>
        <el-form-item label="API 地址"><el-input v-model.trim="draft.url" placeholder="https://api.example.com/v1" /></el-form-item>
        <div class="actions">
          <el-form-item label="优先级（小值优先）"><el-input-number v-model="draft.priority" :min="0" :max="999" /></el-form-item>
          <el-form-item label="每 Key 并发"><el-input-number v-model="draft.limit" :min="1" :max="100" /></el-form-item>
          <el-form-item label="参与网关调度"><el-switch v-model="draft.enabled" /></el-form-item>
        </div>
        <p class="muted">启用后，同名模型的请求和检测可能发送到此站并产生费用。停用时仍可拉取列表、调整映射。</p>
        <div v-for="(k,i) in draft.keys" :key="k.id" class="key-line">
          <el-switch v-model="k.enabled" :aria-label="'启用密钥 ' + (i+1)" /><code>{{ k.mask }}</code>
          <span>{{ k.models.length }} 个模型</span><el-button text type="danger" @click="draft.keys.splice(i,1)">移除</el-button>
        </div>
        <el-form-item label="新增 API Key（每行一个，更换站点需移除旧密钥）">
          <el-input v-model="newKeys" type="textarea" :rows="2" autocomplete="off" placeholder="保存后自动拉取新密钥的模型" class="secret" />
        </el-form-item>
        <h3>模型映射 · {{ rows.length }}</h3>
        <p class="muted">留空沿用原名。手动添加的模型适用于本站所有密钥。</p>
        <el-input v-model="manual" placeholder="手动填写上游模型 ID" @keydown.enter.prevent="addModel"><template #append><el-button @click="addModel">添加模型</el-button></template></el-input>
        <template v-if="rows.length">
          <div class="actions search"><el-input v-model="search" clearable placeholder="搜索模型" style="max-width:240px" />
            <el-button @click="filtered.forEach(row => row.rule.enabled = true)">全选</el-button>
            <el-button @click="filtered.forEach(row => row.rule.enabled = false)">全不选</el-button>
          </div>
          <div v-for="{ rule, keys, unsupported } in filtered.slice((page-1)*10,page*10)" :key="rule.id" class="mapping">
            <el-checkbox v-model="rule.enabled" :disabled="unsupported" :aria-label="rule.id" />
            <div>{{ rule.id }}<small class="muted">{{ unsupported ? '暂不支持该端点' : rule.manual ? '手动添加' : keys + ' 个已启用密钥' }}</small></div>
            <el-input v-model.trim="rule.alias" :placeholder="rule.id" :disabled="unsupported"><template #prepend>Klee/</template></el-input>
            <el-button v-if="rule.manual" text type="danger" @click="draft.rules = draft.rules.filter(r => r !== rule)">移除</el-button>
          </div>
          <el-pagination v-if="filtered.length > 10" v-model:current-page="page" :total="filtered.length" layout="prev, pager, next" :pager-count="5" />
        </template>
      </el-form>
      <template #footer>
        <el-alert v-if="error" type="error" :title="error" :closable="false" />
        <el-button :disabled="busy" @click="open=false">取消</el-button>
        <el-button type="primary" :loading="busy" @click="save">{{ draft.id ? '保存更改' : '保存并拉取模型' }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.actions, .key-line { display:flex; flex-wrap:wrap; align-items:center; gap:10px; }
.actions :deep(.el-button + .el-button) { margin:0; }
.station { border-top:1px solid var(--el-border-color); padding:20px 0; overflow-wrap:anywhere; }
.station:last-child { padding-bottom:0; }
.key-line, .search { margin:12px 0; }
.secret :deep(textarea) { -webkit-text-security:disc; }
.mapping { display:grid; grid-template-columns:auto minmax(0,1fr) minmax(0,1.4fr) auto; gap:10px; align-items:center; padding:8px 0; overflow-wrap:anywhere; }
.mapping small { display:block; }
@media(max-width:600px) {
  .mapping { grid-template-columns:auto minmax(0,1fr); }
  .mapping .el-input { grid-column:1/-1; }
}
</style>

