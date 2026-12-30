<script setup lang="ts">
import {computed,onActivated,onDeactivated,onMounted,onUnmounted,ref,watch} from 'vue'
import {request,post} from '../api/client'
import { access,codexBaseURL,date,safe,session} from '../modules/session'
import {copy} from '../modules/workspace'
import LoginCallback from './LoginCallback.vue'
import CodexImageTest from './CodexImageTest.vue'
import CodexQuotaSummary from './CodexQuotaSummary.vue'
import ConsoleIcon from './ConsoleIcon.vue'
import {codexPlanName} from '../modules/codex-quota'
import type {CodexState as State} from '../modules/codex'

type Login=NonNullable<State['login']>
const method=ref<'device'|'browser'>('device')
const props=withDefaults(defineProps<{section?:'all'|'accounts'|'quota'|'image'|'none'}>(),{section:'all'})
const state=ref<State>(),error=ref(''),busy=ref(''),reading=ref(false)
let timer:ReturnType<typeof setTimeout>|undefined,disposed=false,active=true
const canCopy=!!navigator.clipboard?.writeText
const login=ref<Login|null>(null)
const pending=computed(()=>login.value?.status==='pending')
let revision=0
const preparingLogin=computed(()=>busy.value==='login'||busy.value.startsWith('login:'))
const loginAccount=computed(()=>accounts.value.find(account=>account.uid===(preparingLogin.value?busy.value.slice(6):login.value?.uid))?.account?.email)
const accounts=computed(()=>state.value?.accounts||[])
const connected=computed(()=>accounts.value.filter(row=>row.connected&&!row.duplicateOf))
const url=computed(codexBaseURL)
const example=computed(()=>[
  '$body = @{',
  "  model = 'Klee/image-generation'",
  "  prompt = 'A small orange cat on a windowsill'",
  '  n = 1',
  "  response_format = 'b64_json'",
  '} | ConvertTo-Json',
  `$result = Invoke-RestMethod -Method Post -Uri '${url.value}/images/generations' ` + '`',
  "  -Headers @{ Authorization = 'Bearer klee-your-key' } `",
  "  -ContentType 'application/json' -Body $body",
  "[IO.File]::WriteAllBytes((Join-Path (Get-Location) 'image.png'), [Convert]::FromBase64String($result.data[0].b64_json))",
].join('\n'))
async function refresh(){
  clearTimeout(timer)
  if(reading.value||!access('gateway'))return
  const key=access('gateway'),version=revision
  const current=()=>!disposed&&key===access('gateway')&&version===revision
  reading.value=true
  try{
    if(session.adminLogin&&pending.value){
      const result=await request<{login:Login|null}>('gateway','/api/codex/login')
      if(!current())return
      login.value=result.login
      error.value=''
      if(pending.value)return
    }
    const result=await request<State>('gateway','/api/codex/status')
    if(current()){state.value=result;login.value=result.login;error.value=''}
  }catch(e){if(current())error.value=safe(e)}
  finally{
    reading.value=false
    if(!disposed&&active){
      if(!current())void refresh()
      else if(pending.value||(state.value?.inFlight||0)>0)timer=setTimeout(()=>void refresh(),2500)
    }
  }
}
async function action(kind:'login'|'cancel'|'logout'|'enable',uid?:string,enabled?:boolean){
  if(busy.value)return
  busy.value=kind+(uid?':'+uid:'');error.value=''
  try{
    if(kind==='login'){
      const result=await post<Login>('gateway','/api/codex/login',{uid,...(session.adminLogin?{method:method.value}:{})})
      if(disposed)return
      const official=new URL(result.url)
      if(official.protocol!=='https:'||!['auth.openai.com','chatgpt.com'].includes(official.hostname)||official.username||official.password)throw new Error('官方网页登录地址无效。')
      login.value=result
      if(state.value)state.value={...state.value,login:result}
      // 管理员可自行选择授权设备，拿到链接前不打开空白页。
      if(!session.adminLogin&&result.status==='pending'){
        try{window.open(official.href,'_blank','noopener,noreferrer')}catch{ /* 页面内保留官方链接。 */ }
      }
    }else if(kind==='cancel')await request('gateway','/api/codex/login',{method:'DELETE'})
    else if(kind==='enable')await request('gateway','/api/codex/accounts/'+encodeURIComponent(uid!),{method:'PATCH',body:JSON.stringify({enabled})})
    else await post('gateway','/api/codex/logout',{uid})
    revision++
    void refresh()
  }catch(e){if(!disposed)error.value=safe(e)}finally{busy.value=''}
}
watch(()=>access('gateway'),()=>{revision++;state.value=undefined;login.value=null;void refresh()})
onMounted(()=>void refresh())
onActivated(()=>{active=true;void refresh()})
onDeactivated(()=>{active=false;clearTimeout(timer)})
onUnmounted(()=>{disposed=true;clearTimeout(timer)})
defineExpose({state,error,reading,refresh})
</script>

<template>
  <div class="codex-panel">
    <section v-if="props.section==='all'||props.section==='accounts'" class="panel">
      <div class="section-heading"><div><h2>ChatGPT / Codex</h2><p class="muted">使用自己的 ChatGPT 账号，通过本地 Codex 运行时接入。</p></div><el-button :disabled="!access('gateway') || !!busy" :loading="reading" @click="refresh">刷新状态</el-button></div>
      <el-alert v-if="!access('gateway')" title="先在连接设置中保存网关 API Key，再登录 ChatGPT。" type="info" :closable="false" />
      <el-alert v-if="error" :title="error" type="error" :closable="false" />
      <el-alert v-if="state?.error && safe(state.error.message) !== error" :title="safe(state.error.message)" type="warning" :closable="false" />
      <p class="muted codex-account-intro">每个账号独立保存授权、套餐和额度。文本对话{{ state?.concurrencyLimit ? '最多 ' + state.concurrencyLimit + ' 个并发' : '不设本地并发上限' }}；生图{{ state?.imageConcurrencyLimit === 0 ? '不设本地并发上限' : '最多 ' + (state?.imageConcurrencyLimit ?? 1000) + ' 个并发' }}，独立计算。</p>
      <div v-if="session.adminLogin" class="codex-account-toolbar">
        <el-radio-group v-model="method" aria-label="登录方式" :disabled="pending || !!busy">
          <el-radio-button value="device">设备码登录</el-radio-button>
          <el-radio-button value="browser">网页登录</el-radio-button>
        </el-radio-group>
        <span class="muted">{{ method==='device' ? '在官方页面确认后自动连接，无需粘贴回调。' : '远程设备可能需要手动提交回调地址。' }}</span>
      </div>
      <div class="codex-account-toolbar"><el-button type="primary" :disabled="!access('gateway') || pending || !!busy" :loading="busy==='login'" @click="action('login')"><ConsoleIcon v-if="busy!=='login'" name="add" :size="16" />添加 ChatGPT 账号</el-button><span class="muted">已连接 {{ connected.length }} 个账号</span></div>
      <section v-if="preparingLogin || pending" class="codex-auth-status" role="status" aria-live="polite" aria-label="ChatGPT 网页授权状态">
        <div class="codex-auth-heading"><div class="codex-auth-title"><ConsoleIcon name="key" :size="20" /><h3>{{ pending ? '等待完成网页授权' : '正在准备网页登录' }}</h3></div><el-tag :type="pending ? 'warning' : 'info'" effect="plain">{{ pending ? '等待授权' : '准备中' }}</el-tag></div>
        <p v-if="loginAccount" class="muted">正在重新授权 {{ loginAccount }}</p>
        <template v-if="pending && login">
          <template v-if="login.userCode">
            <p>打开官方登录页，输入设备码 <strong>{{ login.userCode }}</strong> 并确认授权。服务器会自动接收结果。</p>
            <p class="muted">只在官方页面输入自己申请的设备码，请勿分享。如未启用，请检查 ChatGPT 安全设置或工作区权限。</p>
          </template>
          <p v-else>点击“打开官方登录页”登录 ChatGPT。请保留当前管理页，以便查看授权结果。</p>
          <div class="codex-auth-actions"><el-button tag="a" type="primary" :href="login.url" target="_blank" rel="noopener noreferrer">打开官方登录页<ConsoleIcon name="arrow" :size="16" /></el-button><el-button v-if="canCopy" @click="copy(login!.url)">复制登录链接</el-button><el-button class="codex-auth-cancel" :loading="busy==='cancel'" :disabled="!!busy && busy!=='cancel'" @click="action('cancel')">取消登录</el-button></div>
          <p v-if="!canCopy" class="muted">如需在另一台设备授权，请右键或长按“打开官方登录页”复制链接。请勿将链接分享给他人。</p>
          <LoginCallback v-if="session.adminLogin && !login.userCode" :key="login.id" platform="codex" :id="login.id" />
          <p class="muted codex-auth-note">有效期至 {{ date(login.expiresAt) }}。更换账号前请取消本次登录。</p>
        </template>
        <p v-else class="muted">正在获取官方授权信息，请稍候…</p>
      </section>
      <el-alert v-else-if="login?.status==='failed'" :title="login.message || '登录未完成，请重试。'" type="error" :closable="false" />
      <div v-if="accounts.length" class="codex-accounts">
        <article v-for="account in accounts" :key="account.uid" class="codex-account-card">
          <div class="codex-account-heading"><div><h3>{{ account.account?.email || '等待登录的账号' }}</h3><p class="muted">处理中 {{ account.inFlight || 0 }} 个请求</p></div><div class="codex-account-badges"><el-tag effect="plain" aria-label="ChatGPT 套餐">{{ codexPlanName(account.account?.plan) }}</el-tag><el-tag :type="account.connected && account.enabled && !account.duplicateOf ? 'success' : 'info'">{{ account.duplicateOf ? '重复账号' : !account.enabled ? '已暂停调度' : account.connected ? '已连接' : '尚未连接' }}</el-tag></div></div>
          <CodexQuotaSummary v-if="account.connected" :show-plan="false" :windows="account.quotaWindows || undefined" />
          <el-alert v-if="account.error || account.quotaError || account.modelsError || account.duplicateOf" :title="account.duplicateOf ? '此身份已在号池中，重复登录不会增加额度。' : safe(account.error?.message || account.quotaError || account.modelsError)" type="warning" :closable="false" />
          <div class="codex-account-actions">
            <el-button :disabled="pending || !!busy || !!account.inFlight" :loading="busy==='login:'+account.uid" @click="action('login',account.uid)">{{ account.connected ? '重新登录此账号' : '网页登录' }}</el-button>
            <el-button :disabled="!!busy || !!account.duplicateOf" @click="action('enable',account.uid,!account.enabled)">{{ account.enabled ? '暂停调度' : '启用调度' }}</el-button>
            <el-popconfirm title="退出此账号并移出号池？其他账号不受影响。" confirm-button-text="退出" cancel-button-text="取消" @confirm="action('logout',account.uid)"><template #reference><el-button class="codex-account-remove" type="danger" plain :disabled="!!busy || !!account.inFlight">退出并移出号池</el-button></template></el-popconfirm>
          </div>
        </article>
      </div>
      <el-empty v-else description="添加 ChatGPT 账号后，各账号将在这里独立显示。" />

    </section>

    <CodexImageTest v-if="props.section==='all'||props.section==='image'" scope="codex" :connected="!!state?.connected" :supported="!!state?.imageGeneration" :pending="false" @generated="refresh" />

    <section v-if="props.section==='all'||props.section==='quota'" class="panel">
      <div class="section-heading"><div><h2>账号使用额度</h2><p class="muted">官方返回的 Codex 使用窗口。未返回的额度保持未知。</p></div></div>
      <p class="muted">额度按账号分别记录和消耗，不相加为一个余额。</p>
      <div v-if="connected.length" class="codex-accounts"><article v-for="account in connected" :key="account.uid" class="codex-account-card"><h3>{{ account.account?.email || account.uid }}</h3><CodexQuotaSummary :plan="account.account?.plan" :windows="account.quotaWindows || undefined" /><p v-if="account.quotaError" class="error-text">{{ account.quotaError }}</p></article></div>
      <el-empty v-else description="登录后逐账号查看套餐和额度。" />
      <p class="muted">Codex 内置生图计入 Codex 使用额度。这里的额度不是 ChatGPT 网页端全部功能的通用余额，也不会换算成积分。</p>
    </section>

    <section v-if="props.section==='all'||props.section==='image'" class="panel">
      <div class="section-heading"><div><h2>接入本地客户端</h2><p class="muted">沿用网关地址与网关 API Key。</p></div><el-button @click="copy(url)">复制 Base URL</el-button></div>
      <code class="endpoint">{{ url }}</code>
      <p>文本聊天可使用原生 <code>/responses</code> 或兼容接口 <code>/chat/completions</code>，模型填写 <code>Klee/模型ID</code>。</p>
      <el-alert v-if="state?.modelsError" :title="state.modelsError" type="warning" :closable="false" />
      <div v-if="state?.models?.length" class="codex-models"><el-button v-for="model in state.models.filter(m => m.id !== 'Klee/image-generation')" :key="model.id" @click="copy(model.id)">{{ model.name || model.id }} · 复制 ID</el-button></div>
      <p><strong>单张生图：</strong><code>/images/generations</code>，模型填写 <code>Klee/image-generation</code>，返回 <code>data[0].b64_json</code>。</p>
      <p class="muted">{{ state?.imageGeneration ? '运行时声明支持内置生图；实际可用性以账号权限和生成结果为准。' : '当前尚未确认生图能力；登录后刷新状态。' }} 对话接口支持客户端函数工具、内联图片、推理设置与 JSON Schema 输出。工具由客户端执行；size、quality 和图片编辑尚不支持。</p>
      <div class="actions"><el-button @click="copy(example)">复制 PowerShell 生图示例</el-button></div>
      <pre class="codex-example"><code>{{ example }}</code></pre>
      <p class="muted">将示例中的占位 Key 替换为自己的网关 Key。图片保存在本地 Gateway-Chat/data/Gateway/codex/output/ 下，保留 14 天；服务启动时及每天自动清理过期图片。需要长期保存的图片请提前另存。调用统计仅保存 Codex 请求元数据。</p>
    </section>
  </div>
</template>

<style scoped>
.codex-panel{display:grid;gap:20px;min-width:0}
.codex-account-intro{line-height:1.7;margin:20px 0 14px}
.codex-account-toolbar,.codex-account-actions,.codex-auth-actions{display:flex;align-items:center;flex-wrap:wrap;gap:10px}
.codex-account-toolbar{gap:16px}
.codex-account-toolbar :deep(.el-button),.codex-account-actions :deep(.el-button),.codex-auth-actions :deep(.el-button){margin-left:0}
.codex-auth-status{margin-top:20px;padding:20px;border:1px solid var(--accent);border-left-width:3px;border-radius:12px;background:var(--surface)}
.codex-auth-heading,.codex-account-heading{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}
.codex-auth-title,.codex-account-badges{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.codex-auth-title{color:var(--accent)}
.codex-auth-title h3{font-size:16px;margin:0}
.codex-auth-status p{line-height:1.7;margin:14px 0;overflow-wrap:anywhere}
.codex-auth-actions{margin-top:18px}
.codex-auth-actions :deep(.codex-auth-cancel){margin-left:auto}
.codex-auth-status .codex-auth-note{font-size:12px;margin:14px 0 0}
.codex-accounts{display:grid;gap:18px;margin-top:24px}
.codex-account-card{border:1px solid var(--border);border-radius:12px;padding:20px;min-width:0}
.codex-account-card h3{margin:0;font-size:16px;overflow-wrap:anywhere}
.codex-account-heading>div:first-child{min-width:0}
.codex-account-heading p{margin:8px 0 0;font-size:12px;line-height:1.6}
.codex-account-badges{justify-content:flex-end;flex-shrink:0}
.codex-account-card :deep(.codex-quota-summary){max-width:none;margin:20px 0}
.codex-account-actions{border-top:1px solid var(--border);padding-top:16px;margin-top:18px}
.codex-account-actions :deep(.codex-account-remove){margin-left:auto}
.codex-models{display:flex;flex-wrap:wrap;gap:8px;margin:16px 0}
.codex-models :deep(.el-button){margin-left:0;max-width:100%;height:auto;min-height:36px;white-space:normal}
.codex-example{padding:16px;overflow:auto;max-width:100%;border:1px solid var(--border);border-radius:12px;line-height:1.7}
.codex-panel code{overflow-wrap:anywhere}.codex-panel .actions{flex-wrap:wrap}.codex-panel .el-alert{margin:12px 0}
@media(max-width:600px){.codex-auth-status,.codex-account-card{padding:16px}.codex-account-heading{flex-direction:column;gap:12px}.codex-account-badges{justify-content:flex-start}.codex-auth-actions :deep(.codex-auth-cancel),.codex-account-actions :deep(.codex-account-remove){margin-left:0}}
</style>
