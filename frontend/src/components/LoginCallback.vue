<script setup lang="ts">
import { ref } from 'vue'
import { post } from '../api/client'
import { safe } from '../modules/session'

const props = defineProps<{ platform: 'trae' | 'codex'; id: string }>()
const address = ref(''), busy = ref(false), error = ref(''), sent = ref(false)
async function submit() {
  if (!address.value.trim() || busy.value) return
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
    <summary>在另一台电脑上完成授权</summary>
    <p class="muted">若授权后浏览器提示无法连接本机，请复制地址栏中包含 {{ platform === 'trae' ? '18080/authorize' : '1455/auth/callback' }} 的完整网址，粘贴到下方。网址含一次性授权码，请勿分享。</p>
    <p v-if="sent" role="status">已提交回调，正在等待登录结果。</p>
    <template v-else>
      <el-input v-model="address" type="password" autocomplete="off" :spellcheck="false" aria-label="完整回调地址" placeholder="粘贴完整回调地址" @keyup.enter="submit" />
      <el-button :loading="busy" :disabled="!address.trim()" @click="submit">提交回调</el-button>
      <p v-if="error" role="alert">{{ error }}</p>
    </template>
  </details>
</template>
