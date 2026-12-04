<script setup lang="ts">
import {computed,nextTick,onDeactivated,ref,watch} from 'vue'
import {useRoute,useRouter} from 'vue-router'
import WorkspaceSidebar from '../components/WorkspaceSidebar.vue'
import ThemeToggle from '../components/ThemeToggle.vue'
import CodexPanel from '../components/CodexPanel.vue'
import CodexQuotaSummary from '../components/CodexQuotaSummary.vue'
import ApiGuide from '../components/ApiGuide.vue'
import KeyPanel from '../components/KeyPanel.vue'
import {sidebarCollapsed} from '../modules/sidebar'
import {codexBaseURL,safe,session} from '../modules/session'
import {copy} from '../modules/workspace'

const route=useRoute(),router=useRouter()
const tabs=[{id:'overview',label:'工作台'},{id:'accounts',label:'账号管理'},{id:'models',label:'模型目录'},{id:'quota',label:'额度监控'},{id:'chat',label:'对话测试'},{id:'image',label:'出图测试'},{id:'guide',label:'API 接入'},{id:'settings',label:'连接设置'}]
const validTab=(value:unknown)=>typeof value==='string'&&tabs.some(item=>item.id===value)?value:'overview'
const tab=ref(validTab(route.query.tab)),search=ref(''),selected=ref(''),revision=ref(0),tested=ref(false),confirmed=ref(false)
const connection=ref<InstanceType<typeof CodexPanel>>(),guide=ref<InstanceType<typeof ApiGuide>>()
const state=computed(()=>connection.value?.state)
const title=computed(()=>tabs.find(item=>item.id===tab.value)?.label||'工作台')
const accounts=computed(()=>(state.value?.accounts||[]).filter(row=>row.connected&&!row.duplicateOf))
const online=computed(()=>!!state.value?.available&&accounts.value.some(row=>row.enabled))
const models=computed(()=>(state.value?.models||[]).filter(model=>model.id.startsWith('Klee-C/')&&model.id!=='Klee-C/image-generation'))
const filtered=computed(()=>models.value.filter(model=>(model.id+' '+(model.name||'')).toLowerCase().includes(search.value.toLowerCase())))
const base=computed(codexBaseURL)
const section=computed(()=>['accounts','quota','image'].includes(tab.value)?tab.value as 'accounts'|'quota'|'image':'none')
const descriptions:Record<string,string>={overview:'独立管理 ChatGPT 授权、模型、额度与本地接入。',accounts:'使用自己的 ChatGPT 账号完成官方网页授权。',models:'查看各账号可用文本模型的合集与可用账号数。',quota:'逐账号查看套餐、5 小时和周额度，分别记录与消耗。',chat:'选择 ChatGPT 模型，测试多轮对话和流式响应。',image:'由号池选择具备生图权限和可用额度的账号。',guide:'仅调用 ChatGPT / Codex 的专属接口与客户端配置。',settings:'管理本页连接与 ChatGPT 专属接口地址。'}
watch(tab,value=>{if(route.path==='/admin/codex')void router.replace({path:route.path,query:{...route.query,tab:value==='overview'?undefined:value}})})
watch(()=>route.query.tab,value=>{if(route.path==='/admin/codex')tab.value=validTab(value)})
watch(models,value=>{if(!value.some(model=>model.id===selected.value))selected.value=value[0]?.id||''},{immediate:true})
watch([selected,()=>accounts.value.map(row=>row.uid+':'+row.enabled).join(','),()=>state.value?.login?.id,()=>session.keys.gateway],()=>{revision.value++;tested.value=false;confirmed.value=false})
onDeactivated(()=>guide.value?.closeChat())
async function testModel(id=selected.value){
  if(!id||!online.value)return
  selected.value=id;tab.value='chat';await nextTick();guide.value?.openChat()
}
function report(model:string,current:number,success:boolean){
  if(model!==selected.value||current!==revision.value)return
  tested.value=success;if(!success)confirmed.value=false
  else void connection.value?.refresh()
}
</script>

<template>
  <div class="workspace console-workspace codex" :class="{'sidebar-collapsed':sidebarCollapsed}">
    <a class="skip-link" href="#workspace-content">跳到主要内容</a>
    <WorkspaceSidebar platform="codex" v-model:tab="tab" :tabs="tabs" :account-count="accounts.length" />
    <main id="workspace-content" class="workspace-main" tabindex="-1">
      <header class="workspace-top"><div class="breadcrumbs">ChatGPT / Codex<span>/</span><strong>{{ title }}</strong></div><div class="theme-header-actions"><span class="local-label"><i /> 本地运行</span><ThemeToggle /></div></header>
      <div class="page-content">
        <div class="page-heading"><div><p class="eyebrow">ChatGPT / Codex 独立工作空间</p><h1>{{ title }}</h1><p>{{ descriptions[tab] }}</p></div><el-button v-if="tab!=='accounts'" :loading="connection?.reading" :disabled="!session.keys.gateway" @click="connection?.refresh()">刷新状态</el-button></div>
        <el-alert v-if="tab!=='accounts'&&(connection?.error||state?.error)" :title="connection?.error||safe(state?.error?.message)" type="warning" :closable="false" />
        <CodexPanel ref="connection" v-show="section!=='none'" :section="section" />

        <template v-if="tab==='overview'">
          <section class="panel">
            <div class="section-heading"><div><h2>ChatGPT 账号概况</h2><p class="muted">各账号独立保存授权，共享模型调度。</p></div><el-tag :type="online?'success':'info'">{{ online?'已连接 ChatGPT':state?.available===false?'运行时不可用':'尚未连接' }}</el-tag></div>
            <div class="stats"><div><span>已连接账号</span><strong>{{ state?accounts.length:'—' }}</strong></div><div><span>文本模型</span><strong>{{ state?models.length:'—' }}</strong></div><div><span>生图能力</span><strong>{{ state?state.imageGeneration?'支持':'未确认':'—' }}</strong></div></div>
            <div v-for="account in accounts" :key="account.uid" class="overview-account"><h3>{{ account.account?.email || account.uid }}</h3><CodexQuotaSummary :plan="account.account?.plan" :windows="account.quotaWindows || undefined" /></div>
            <div class="actions codex-actions"><el-button type="primary" @click="tab='accounts'">{{ online?'管理 ChatGPT 账号':'连接 ChatGPT 账号' }}</el-button><el-button :disabled="!online||!models.length" @click="testModel()">模型对话测试</el-button><el-button @click="tab='image'">出图测试</el-button><el-button @click="tab='models'">查看模型目录</el-button></div>
          </section>
          <section class="panel"><h2>ChatGPT 专属接入</h2><code class="endpoint">{{ base }}</code><p class="muted">在已启用的 ChatGPT 账号之间调度，额度按实际账号分别消耗。使用当前网关 API Key。</p><div class="actions codex-actions"><el-button @click="copy(base)">复制 Base URL</el-button><el-button @click="tab='guide'">查看 API 接入</el-button></div></section>
        </template>

        <section v-if="tab==='models'" class="panel codex-model-catalog">
          <div class="section-heading"><div><h2>ChatGPT 文本模型</h2><p class="muted">选择模型可直接开始对话测试。</p></div></div>
          <el-alert v-if="state?.modelsError" :title="state.modelsError" type="warning" :closable="false" />
          <el-input v-model="search" class="search" clearable placeholder="搜索模型名称或 ID" aria-label="搜索 ChatGPT 模型" />
          <div class="model-grid"><article v-for="model in filtered" :key="model.id" class="model-card"><h3>{{ model.name||model.id }}</h3><code>{{ model.id }}</code><p class="muted">{{ model.availableAccounts ?? 0 }} 个账号可用</p><div class="actions codex-actions"><el-button @click="copy(model.id)">复制 ID</el-button><el-button type="primary" :disabled="!online" @click="testModel(model.id)">对话测试</el-button></div></article></div>
          <el-empty v-if="!filtered.length" :description="online?'没有匹配的文本模型。':'请先在账号管理中登录 ChatGPT。'" />
          <div class="actions codex-actions"><el-button :disabled="!state?.imageGeneration" @click="tab='image'">进入出图测试</el-button></div>
        </section>

        <template v-if="tab==='chat'||tab==='guide'">
          <section class="panel"><div class="section-heading"><div><h2>模型对话测试</h2><p class="muted">支持多轮对话、流式与非流式响应，可随时停止生成。发送消息会消耗实际处理请求的账号额度。</p></div><el-button type="primary" :disabled="!online||!selected" @click="testModel()">开始对话测试</el-button></div><el-alert v-if="!online" title="请先在账号管理中连接 ChatGPT。" type="info" :closable="false" /></section>
          <ApiGuide ref="guide" platform="gateway" scope="codex" :models="models" :selected="selected" :test-revision="revision" :can-confirm="tested" :client-confirmed="confirmed" :guided="false" @model-changed="selected=$event" @test-result="report" @confirm-client="confirmed=$event" />
        </template>

        <template v-if="tab==='settings'">
          <section class="panel"><h2>ChatGPT 连接设置</h2><p class="muted">ChatGPT 专属接口与统一网关共用同一份 API Key。修改此 Key 会同时影响两个入口。</p><code class="endpoint">{{ base }}</code><div class="actions codex-actions"><el-button @click="copy(base)">复制 ChatGPT Base URL</el-button></div><div v-for="address in session.gatewayLanBaseURLs" :key="address" class="settings-row"><span>局域网专属地址</span><code>{{ address.replace(/\/v1$/, '/codex/v1') }}</code><el-button text @click="copy(address.replace(/\/v1$/, '/codex/v1'))">复制</el-button></div></section>
          <KeyPanel platform="gateway" @saved="connection?.refresh()" />
        </template>
        <footer class="workspace-footer">ChatGPT / Codex · {{ base }}<span>本地管理，由你掌控</span></footer>
      </div>
    </main>
  </div>
</template>

<style scoped>
.overview-account{border-top:1px solid var(--border);margin-top:20px;padding-top:16px}.overview-account h3{overflow-wrap:anywhere}.codex-actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:18px}.codex-actions :deep(.el-button){margin-left:0}.panel{margin-bottom:20px}.panel>.muted{line-height:1.8}.codex-model-catalog .model-card{background:var(--surface)}.codex-model-catalog .model-card h3{font-size:16px;line-height:1.5}.codex-model-catalog .model-card code{font-size:12px}.workspace-top{flex-wrap:wrap}.el-alert{margin-bottom:16px}.stats strong{font-size:26px}
</style>
