<script setup lang="ts">
import {computed,onBeforeUnmount,onDeactivated,ref} from 'vue'
import {generateCodexImage} from '../modules/codex-image'
import {baseURL,safe,session} from '../modules/session'

const props=defineProps<{connected:boolean;supported:boolean;pending:boolean;scope?:'codex'}>()
const emit=defineEmits<{busy:[value:boolean];generated:[]}>()
const prompt=ref('一只橘猫坐在窗台上，温暖的午后阳光，水彩插画。')
const generating=ref(false),error=ref(''),status=ref(''),preview=ref(''),filename=ref('')
const unavailable=computed(()=>!session.adminLogin && !session.keys.gateway?'请先保存网关 API Key。':!props.connected?'请先通过上方网页登录 ChatGPT。':!props.supported?'当前运行时尚未确认支持生图，请刷新状态。':props.pending?'请先完成当前登录操作。':'')
let controller:AbortController|undefined,disposed=false
function cancel(){controller?.abort()}
function releasePreview(){if(preview.value)URL.revokeObjectURL(preview.value);preview.value=''}
async function generate(){
  if(generating.value||unavailable.value||!prompt.value.trim())return
  const current=new AbortController();controller=current
  generating.value=true;emit('busy',true);error.value='';status.value='正在生成图片，请稍候…'
  let next=''
  try{
    const result=await generateCodexImage({baseURL:baseURL('gateway'),adminLogin:session.adminLogin,apiKey:session.keys.gateway,prompt:prompt.value,signal:current.signal,scope:props.scope})
    next=URL.createObjectURL(result.blob)
    const image=new Image();image.src=next
    await image.decode().catch(()=>{throw new Error('返回的图片无法解码，请重试。')})
    if(disposed)return
    if(current.signal.aborted){status.value='已取消本次出图请求。';return}
    releasePreview();preview.value=next;next='';filename.value=`codex-test-${Date.now()}.${result.extension}`
    status.value='生成完成，可预览并下载图片。';emit('generated')
  }catch(e){
    if(!disposed){if(current.signal.aborted)status.value='已取消本次出图请求。';else{status.value='';error.value=safe(e)}}
  }finally{
    if(next)URL.revokeObjectURL(next)
    if(!disposed){generating.value=false;emit('busy',false)}
    if(controller===current)controller=undefined
  }
}
onDeactivated(cancel)
onBeforeUnmount(()=>{disposed=true;cancel();releasePreview();emit('busy',false)})
</script>

<template>
  <section class="panel codex-image-test">
    <div class="section-heading"><div><h2>出图测试</h2><p class="muted">通过本地 KleeAPI 生成一张图片，可直接预览并下载。</p></div></div>
    <p class="muted">每次测试生成一张图片，会消耗当前账号的 Codex 额度。</p>
    <form @submit.prevent="generate">
      <label for="codex-image-prompt">图片提示词</label>
      <el-input id="codex-image-prompt" v-model="prompt" type="textarea" :rows="4" :maxlength="64000" show-word-limit resize="vertical" :disabled="generating" placeholder="描述你想生成的图片" />
      <p v-if="unavailable" class="muted">{{ unavailable }}</p>
      <div class="actions">
        <el-button type="primary" native-type="submit" :loading="generating" :disabled="!!unavailable || !prompt.trim() || generating">生成测试图片</el-button>
        <el-button v-if="generating" @click="cancel">取消生成</el-button>
        <a v-if="preview" class="text-link" :href="preview" :download="filename">下载图片</a>
      </div>
    </form>
    <p v-if="status" role="status" class="muted">{{ status }}</p>
    <el-alert v-if="error" :title="error" type="error" :closable="false" />
    <figure v-if="preview" class="image-preview"><img :src="preview" alt="Codex 出图测试结果" /><figcaption class="muted">{{ filename }}</figcaption></figure>
  </section>
</template>

<style scoped>
.codex-image-test{min-width:0}.codex-image-test label{display:block;font-weight:600;margin:20px 0 10px}.codex-image-test p{line-height:1.7}.codex-image-test .actions{display:flex;align-items:center;flex-wrap:wrap;gap:12px;margin-top:18px}.codex-image-test .actions :deep(.el-button){margin-left:0}.codex-image-test :deep(.el-textarea__inner){min-height:120px}.codex-image-test .el-alert{margin-top:16px}.image-preview{margin:20px 0 0;min-width:0}.image-preview img{display:block;max-width:100%;max-height:640px;height:auto;object-fit:contain;border:1px solid var(--border);border-radius:12px}.image-preview figcaption{font-size:12px;margin-top:10px;overflow-wrap:anywhere}
</style>
