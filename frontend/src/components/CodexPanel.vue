<script setup lang="ts">
import {computed,onActivated,onDeactivated,onMounted,onUnmounted,ref,watch} from 'vue'
import {request,post} from '../api/client'
import {codexBaseURL,date,safe,session} from '../modules/session'
import {copy} from '../modules/workspace'
import CodexImageTest from './CodexImageTest.vue'
import type {CodexState as State} from '../modules/codex'

interface Login {id:string;url:string;status:string;expiresAt:number;message?:string}
const props=withDefaults(defineProps<{section?:'all'|'accounts'|'quota'|'image'|'none'}>(),{section:'all'})
const state=ref<State>(),error=ref(''),busy=ref(''),reading=ref(false)
const imageBusy=ref(false)
let timer:ReturnType<typeof setTimeout>|undefined,disposed=false,active=true
const pending=computed(()=>state.value?.login?.status==='pending')
const windows=computed(()=>(['primary','secondary'] as const).flatMap(key=>{const value=state.value?.rateLimits?.[key];return value?[{key,...value}]:[]}))
const url=computed(codexBaseURL)
const example=computed(()=>[
  '$body = @{',
  "  model = 'codex/image-generation'",
  "  prompt = 'A small orange cat on a windowsill'",
  '  n = 1',
  "  response_format = 'b64_json'",
  '} | ConvertTo-Json',
  `$result = Invoke-RestMethod -Method Post -Uri '${url.value}/images/generations' ` + '`',
  "  -Headers @{ Authorization = 'Bearer klee-your-key' } `",
  "  -ContentType 'application/json' -Body $body",
  "[IO.File]::WriteAllBytes((Join-Path (Get-Location) 'image.png'), [Convert]::FromBase64String($result.data[0].b64_json))",
].join('\n'))
function percent(value?:number){return typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=100?value:null}
async function refresh(){
  clearTimeout(timer)
  if(reading.value||!session.keys.gateway)return
  const key=session.keys.gateway
  reading.value=true
  try{const result=await request<State>('gateway','/api/codex/status');if(!disposed&&key===session.keys.gateway){state.value=result;error.value=''}}catch(e){if(!disposed&&key===session.keys.gateway)error.value=safe(e)}
  finally{reading.value=false;if(!disposed&&active){if(key!==session.keys.gateway)void refresh();else if(pending.value)timer=setTimeout(()=>void refresh(),2500)}}
}
async function action(kind:'login'|'cancel'|'logout'){
  if(busy.value||imageBusy.value)return
  let popup:Window|null=null
  // 在点击事件内预留窗口，避免等待授权接口后被浏览器拦截。
  if(kind==='login')try{popup=window.open('about:blank','_blank');if(popup)popup.opener=null}catch{ /* 保留页面内的官方链接作为后备。 */ }
  busy.value=kind;error.value=''
  try{
    if(kind==='login'){
      const login=await post<Login>('gateway','/api/codex/login',{})
      if(disposed){popup?.close();return}
      const official=new URL(login.url)
      if(official.protocol!=='https:'||!['auth.openai.com','chatgpt.com'].includes(official.hostname)||official.username||official.password)throw new Error('官方网页登录地址无效。')
      if(state.value)state.value={...state.value,login}
      if(popup)popup.location.href=official.href
    }else if(kind==='cancel')await request('gateway','/api/codex/login',{method:'DELETE'})
    else await post('gateway','/api/codex/logout',{})
    await refresh()
  }catch(e){popup?.close();if(!disposed)error.value=safe(e)}finally{busy.value=''}
}
watch(()=>session.keys.gateway,()=>{state.value=undefined;void refresh()})
onMounted(()=>void refresh())
onActivated(()=>{active=true;void refresh()})
onDeactivated(()=>{active=false;clearTimeout(timer)})
onUnmounted(()=>{disposed=true;clearTimeout(timer)})
defineExpose({state,error,reading,refresh})
</script>

<template>
  <div class="codex-panel">
    <section v-if="props.section==='all'||props.section==='accounts'" class="panel">
      <div class="section-heading"><div><h2>ChatGPT / Codex</h2><p class="muted">使用自己的 ChatGPT 账号，通过本地 Codex 运行时接入。</p></div><el-button :disabled="!session.keys.gateway || !!busy" :loading="reading" @click="refresh">刷新状态</el-button></div>
      <el-alert v-if="!session.keys.gateway" title="先在连接设置中保存网关 API Key，再登录 ChatGPT。" type="info" :closable="false" />
      <el-alert v-if="error" :title="error" type="error" :closable="false" />
      <el-alert v-if="state?.error && safe(state.error.message) !== error" :title="safe(state.error.message)" type="warning" :closable="false" />
      <div class="codex-account" aria-live="polite">
        <el-tag :type="state?.connected ? 'success' : 'info'">{{ state?.connected ? '已连接 ChatGPT' : '尚未登录' }}</el-tag>
        <p v-if="state?.account"><strong>{{ state.account.email || 'ChatGPT 账号' }}</strong><span class="muted"> · {{ state.account.plan }}</span></p>
        <p class="muted">登录保存在 KleeAPI 的专用本地目录，与桌面 Codex 分开管理。号池会显示此账号的套餐、5 小时和周额度；模型调用按 Codex 限额处理。对话和生图共享最多 3 个并发名额，超出立即提示繁忙。</p>
      </div>
      <div class="actions">
        <el-button type="primary" :disabled="!session.keys.gateway || pending || !!busy || imageBusy" :loading="busy === 'login'" @click="action('login')">{{ state?.connected ? '更换 ChatGPT 账号' : 'ChatGPT 网页登录' }}</el-button>
        <el-button v-if="state?.connected" :disabled="pending || !!busy || imageBusy" :loading="busy === 'logout'" @click="action('logout')">退出此接入</el-button>
      </div>
      <div v-if="pending && state?.login" class="login-status" role="status">
        <p>请在已打开的官方网页完成登录，此页会自动检查结果。如浏览器拦截了新窗口，可使用下方链接打开。</p>
        <div class="actions"><a class="text-link" :href="state.login.url" target="_blank" rel="noopener noreferrer">打开官方 ChatGPT 登录页面 ↗</a><el-button @click="copy(state!.login!.url)">复制登录链接</el-button><el-button :loading="busy === 'cancel'" @click="action('cancel')">取消登录</el-button></div>
        <p class="muted">有效期至 {{ date(state.login.expiresAt) }}。更换账号时可把链接粘贴到对应账号的浏览器中。</p>
      </div>
      <el-alert v-else-if="state?.login?.status === 'failed'" :title="state.login.message || '登录未完成，请重试。'" type="error" :closable="false" />
    </section>

    <CodexImageTest v-if="props.section==='all'||props.section==='image'" scope="codex" :connected="!!state?.connected" :supported="!!state?.imageGeneration" :pending="pending || !!busy" @busy="imageBusy = $event" @generated="refresh" />

    <section v-if="props.section==='all'||props.section==='quota'" class="panel">
      <div class="section-heading"><div><h2>账号使用额度</h2><p class="muted">官方返回的 Codex 使用窗口。未返回的额度保持未知。</p></div></div>
      <div v-if="windows.length" class="codex-limits">
        <article v-for="window in windows" :key="window.key" class="codex-limit">
          <h3>{{ window.windowDurationMins===300?'5 小时额度':window.windowDurationMins===10080?'周额度':window.key === 'primary' ? '主要窗口' : '长期窗口' }}<span v-if="window.windowDurationMins" class="muted"> · {{ window.windowDurationMins }} 分钟</span></h3>
          <p>{{ percent(window.usedPercent) === null ? '使用比例未知' : '已使用 ' + percent(window.usedPercent) + '%' }}</p>
          <el-progress v-if="percent(window.usedPercent) !== null" :percentage="percent(window.usedPercent)!" :show-text="false" />
          <p class="muted">{{ window.resetsAt ? '重置时间：' + date(window.resetsAt * 1000) : '重置时间未知' }}</p>
        </article>
      </div>
      <el-empty v-else :description="state?.connected ? '暂未返回额度窗口，可稍后刷新。' : '登录后查看账号额度。'" />
      <p class="muted">Codex 内置生图计入 Codex 使用额度。这里的额度不是 ChatGPT 网页端全部功能的通用余额，也不会换算成积分。</p>
    </section>

    <section v-if="props.section==='all'||props.section==='image'" class="panel">
      <div class="section-heading"><div><h2>接入本地客户端</h2><p class="muted">沿用网关地址与网关 API Key。</p></div><el-button @click="copy(url)">复制 Base URL</el-button></div>
      <code class="endpoint">{{ url }}</code>
      <p><strong>文本聊天：</strong><code>/chat/completions</code>，模型填写 <code>codex/模型ID</code>。</p>
      <el-alert v-if="state?.modelsError" :title="state.modelsError" type="warning" :closable="false" />
      <div v-if="state?.models?.length" class="codex-models"><el-button v-for="model in state.models.filter(m => m.id !== 'codex/image-generation')" :key="model.id" @click="copy(model.id)">{{ model.name || model.id }} · 复制 ID</el-button></div>
      <p><strong>单张生图：</strong><code>/images/generations</code>，模型填写 <code>codex/image-generation</code>，返回 <code>data[0].b64_json</code>。</p>
      <p class="muted">{{ state?.imageGeneration ? '运行时声明支持内置生图；实际可用性以账号权限和生成结果为准。' : '当前尚未确认生图能力；登录后刷新状态。' }} 首版支持文本对话和单张文生图；size、quality、图片编辑和任意工具调用会明确报错。</p>
      <div class="actions"><el-button @click="copy(example)">复制 PowerShell 生图示例</el-button></div>
      <pre class="codex-example"><code>{{ example }}</code></pre>
      <p class="muted">将示例中的占位 Key 替换为自己的网关 Key。图片保留在本地 Gateway-Chat/data/Gateway/codex/output/ 下。调用统计仅保存 Codex 请求元数据。</p>
    </section>
  </div>
</template>

<style scoped>
.codex-panel{display:grid;gap:20px;min-width:0}.codex-account{margin:20px 0}.codex-account p{overflow-wrap:anywhere;line-height:1.7}.codex-limits{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));gap:20px}.codex-limit{border:1px solid var(--border);padding:18px;border-radius:12px}.codex-limit h3{font-size:16px}.codex-limit p{line-height:1.6}.codex-models{display:flex;flex-wrap:wrap;gap:8px;margin:16px 0}.codex-models :deep(.el-button){margin-left:0;max-width:100%;height:auto;min-height:36px;white-space:normal}.codex-example{padding:16px;overflow:auto;max-width:100%;border:1px solid var(--border);border-radius:12px;line-height:1.7}.codex-panel code{overflow-wrap:anywhere}.codex-panel .actions{flex-wrap:wrap}.codex-panel .el-alert{margin:12px 0}
</style>
