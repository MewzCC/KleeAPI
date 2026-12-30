<script setup lang="ts">
import { computed, onDeactivated, onUnmounted, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { post } from '../api/client'
import { safe, session } from '../modules/session'
import type { CodexAccountState } from '../modules/codex'

const emit = defineEmits<{ imported: [] }>()
const visible = ref(false), busy = ref(false), error = ref('')
const uid = ref(''), label = ref(''), password = ref('')
const source = ref(''), file = ref<File>(), masked = ref(''), revealed = ref('')
const path = computed(() => '/api/codex/accounts/' + encodeURIComponent(uid.value) + '/export')
let version = 0
let hideTimer: ReturnType<typeof setTimeout> | undefined

function hide() {
  clearTimeout(hideTimer)
  revealed.value = ''
}
function close() {
  version++
  hide()
  visible.value = busy.value = false
  source.value = password.value = masked.value = error.value = ''
  file.value = undefined
}
async function open(account?: CodexAccountState) {
  close()
  const current = version
  uid.value = account?.uid || ''
  label.value = account?.account?.email || ''
  visible.value = true
  if (!account) return
  busy.value = true
  try {
    const result = await post('gateway', path.value, {})
    if (current === version) masked.value = JSON.stringify(result, null, 2)
  } catch (e) { if (current === version) error.value = safe(e) }
  finally { if (current === version) busy.value = false }
}
function select(event: Event) {
  const input = event.target as HTMLInputElement
  file.value = input.files?.[0]
  source.value = error.value = ''
  input.value = ''
}
async function importFile() {
  if (busy.value) return
  const current = version
  busy.value = true
  error.value = ''
  try {
    if ((file.value?.size || new Blob([source.value]).size) > 1024 * 1024)
      throw new Error('auth.json 不能超过 1 MB。')
    const text = file.value ? await file.value.text() : source.value
    if (current !== version) return
    let auth
    try { auth = JSON.parse(text.replace(/^\uFEFF/, '')) }
    catch { throw new Error('JSON 格式错误，请选择原始 auth.json。') }
    await post('gateway', '/api/codex/accounts/import', auth)
    emit('imported')
    if (current === version) {
      close()
      ElMessage.success('已导入 ChatGPT 账号。')
    }
  } catch (e) { if (current === version) error.value = safe(e) }
  finally { if (current === version) busy.value = false }
}
async function copyJson(text: string) {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return } catch { /* HTTP 内网使用手动选择。 */ }
  }
  const node = document.createElement('textarea')
  node.value = text
  node.style.cssText = 'position:fixed;left:-10000px'
  document.body.append(node)
  try {
    node.select()
    if (!document.execCommand('copy')) throw new Error('请展开预览后手动复制。')
  } finally { node.value = ''; node.remove() }
}
async function output(action: 'preview' | 'copy' | 'download') {
  if (busy.value) return
  if (action === 'preview' && revealed.value) return hide()
  const current = version
  error.value = ''
  busy.value = true
  try {
    const text = revealed.value || JSON.stringify(await post('gateway', path.value, {
      reveal: true, password: password.value,
    }), null, 2)
    if (current !== version) return
    if (action === 'preview') {
      revealed.value = text
      hideTimer = setTimeout(hide, 30000)
    } else if (action === 'copy') {
      await copyJson(text)
      ElMessage.success('已复制完整 auth.json，请妥善保管。')
    } else {
      const link = document.createElement('a')
      link.download = 'auth.json'
      const url = URL.createObjectURL(new Blob([text + '\n'], { type: 'application/json' }))
      link.href = url
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    }
  } catch (e) { if (current === version) error.value = safe(e, password.value) }
  finally { if (current === version) { password.value = ''; busy.value = false } }
}
const locked = computed(() => busy.value || !masked.value || (session.adminLogin && !revealed.value && !password.value))
onDeactivated(close)
onUnmounted(close)
defineExpose({ open, close })
</script>

<template>
  <el-dialog v-model="visible" :title="uid ? '导出 JSON' : '导入 JSON'" width="min(510px, 94vw)"
    append-to-body destroy-on-close :close-on-click-modal="false" @close="close">
    <div class="auth-file">
      <template v-if="uid">
        <div class="row"><b>导出格式</b><span class="format">官方 auth.json</span></div>
        <p>{{ label }} · 文件和剪贴板会包含完整登录凭据，请勿分享。</p>
        <el-input v-if="session.adminLogin && !revealed" v-model="password" type="password" autocomplete="off"
          aria-label="确认管理员密码" placeholder="输入管理员密码以导出完整内容" :disabled="busy" />
        <div class="row">
          <el-button :disabled="locked" @click="output('preview')">{{ revealed ? '隐藏' : '预览' }}</el-button>
          <el-button :disabled="locked" @click="output('copy')">复制</el-button>
          <el-button type="primary" :disabled="locked" @click="output('download')">下载</el-button>
        </div>
        <pre v-if="masked">{{ revealed || masked }}</pre>
        <p v-if="masked">{{ revealed ? '完整内容将在 30 秒后隐藏。' : '当前预览已脱敏，复制或下载会使用完整内容。' }}</p>
      </template>
      <template v-else>
        <p>选择官方 Codex 的 auth.json，或粘贴文件内容。每次导入一个账号，不会覆盖已有账号。</p>
        <label class="picker">选择 auth.json<input type="file" accept=".json,application/json" :disabled="busy" @change="select" /></label>
        <div v-if="file" class="row">{{ file.name }}<el-button text :disabled="busy" @click="file = undefined">移除</el-button></div>
        <el-input v-else v-model="source" type="textarea" :rows="7" autocomplete="off" :spellcheck="false"
          aria-label="auth.json 内容" placeholder="粘贴官方 auth.json 内容" :disabled="busy" />
        <div class="row end"><el-button @click="close">取消</el-button><el-button type="primary" :loading="busy"
          :disabled="!file && !source.trim()" @click="importFile">导入账号</el-button></div>
      </template>
      <p v-if="error" role="alert">{{ error }}</p>
    </div>
  </el-dialog>
</template>

<style scoped>
.auth-file{display:grid;gap:16px;overflow-wrap:anywhere;min-width:0;grid-template-columns:minmax(0,1fr)}
.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.row .el-button{margin:0}
.end{justify-content:flex-end}
.format,pre,.picker{padding:10px 14px;border:1px solid var(--border);border-radius:10px;background:var(--surface)}
.format{font-weight:600}
.picker{cursor:pointer;text-align:center;border-style:dashed;color:var(--accent);position:relative}
.picker:focus-within{outline:2px solid var(--accent)}
.picker input{position:absolute;inset:0;width:100%;opacity:0;cursor:pointer}
p,pre{margin:0;line-height:1.6}
pre{font-size:13px;white-space:pre-wrap;max-height:34vh;overflow:auto;user-select:text}
[role=alert]{color:var(--el-color-danger)}
</style>
