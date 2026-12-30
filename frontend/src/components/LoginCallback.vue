<script setup lang="ts">
import { ref } from 'vue'
import { post } from '../api/client'
import { safe } from '../modules/session'

const props = defineProps<{ platform: 'trae' | 'codex'; id: string; loginUrl?: string }>()
const address = ref(''), busy = ref(false), error = ref(''), sent = ref(false)
function pasteCallback(event: ClipboardEvent) {
  if (props.platform !== 'codex' || !event.clipboardData) return
  event.preventDefault()
  if (busy.value || sent.value) return
  const value = event.clipboardData.getData('text/plain').trim()
  address.value = ''
  try {
    const auth = new URL(props.loginUrl || '')
    const url = new URL(value)
    const state = auth.searchParams.get('state')
    if (!state || url.searchParams.get('state') !== state ||
        !url.searchParams.get('code') || auth.searchParams.get('redirect_uri') !== url.origin + url.pathname ||
        !/^http:\/\/(?:localhost|127\.0\.0\.1):1455\/auth\/callback\?/.test(value))
      throw new Error()
  } catch {
    error.value = '请复制本次网页登录结束后地址栏中的完整回调网址。'
    return
  }
  address.value = value
  void submit()
}
async function submit() {
  if (!address.value.trim() || busy.value || sent.value) return
  busy.value = true
  error.value = ''
  const url = address.value.trim()
  address.value = ''
  try {
    if (props.platform === 'trae') await post('trae', '/api/login/' + encodeURIComponent(props.id) + '/callback', { url })
    else await post('gateway', '/api/codex/login/callback', { id: props.id, url })
    sent.value = true
  } catch (e) { error.value = safe(e, url) }
  finally { busy.value = false }
}
</script>

<template>
  <details class="login-callback" open>
    <summary>{{ platform === 'codex' ? '登录后提示无法连接本机？' : '在另一台电脑上完成授权' }}</summary>
    <p class="muted">复制地址栏中包含 {{ platform === 'trae' ? '18080/authorize' : '1455/auth/callback' }} 的完整网址，粘贴到下方{{ platform === 'codex' ? '即可自动提交' : '后点击提交回调' }}。网址含一次性授权码，请勿分享。</p>
    <p v-if="sent" role="status">已提交回调，正在等待登录结果。</p>
    <template v-else>
      <el-input v-model="address" type="password" autocomplete="off" :spellcheck="false" aria-label="完整回调地址" placeholder="粘贴完整回调地址" :disabled="busy" @paste="pasteCallback" @keyup.enter="submit" />
      <el-button v-if="platform === 'trae' || address.trim() || busy" :loading="busy" :disabled="!address.trim()" @click="submit">提交回调</el-button>
      <p v-if="error" role="alert">{{ error }}</p>
    </template>
  </details>
</template>
