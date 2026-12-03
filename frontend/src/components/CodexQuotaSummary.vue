<script setup lang="ts">
import {computed} from 'vue'
import type {CodexQuotaWindows} from '../types'
import {codexPlanName} from '../modules/codex-quota'
import {date} from '../modules/session'
const props=withDefaults(defineProps<{plan?:string;windows?:CodexQuotaWindows;showPlan?:boolean}>(),{showPlan:true})
const rows=computed(()=>[{key:'fiveHour',label:'5 小时额度',value:props.windows?.fiveHour},{key:'weekly',label:'周额度',value:props.windows?.weekly}])
const percent=(value:number)=>value.toLocaleString('zh-CN',{maximumFractionDigits:2})+'%'
</script>
<template>
  <div class="codex-quota-summary">
    <p v-if="showPlan" class="codex-plan" aria-label="ChatGPT 套餐">套餐 <el-tag effect="plain">{{ codexPlanName(plan) }}</el-tag></p>
    <div class="codex-quota-windows">
      <section v-for="window in rows" :key="window.key" class="codex-quota-window" :aria-label="window.label">
        <div class="codex-quota-heading"><h4>{{ window.label }}</h4><strong>{{ window.value ? '剩余 ' + percent(window.value.remainingPercent) : '额度未知' }}</strong></div>
        <el-progress v-if="window.value" :percentage="window.value.remainingPercent" :show-text="false" color="var(--accent)" />
        <p class="muted">{{ window.value ? '已用 ' + percent(window.value.usedPercent) : '官方暂未返回此窗口' }}</p>
        <p class="muted">{{ window.value?.resetAt ? '重置：' + date(window.value.resetAt) : '重置时间未知' }}</p>
      </section>
    </div>
  </div>
</template>
<style scoped>
.codex-quota-summary{width:100%;max-width:740px;margin:12px 0}.codex-plan{display:flex;align-items:center;gap:10px;margin:0 0 10px;font-size:12px}.codex-quota-windows{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.codex-quota-window{padding:14px;border:1px solid var(--border);border-radius:10px;min-width:0}.codex-quota-heading{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px;flex-wrap:wrap}.codex-quota-heading h4{font-size:12px;color:var(--muted);margin:0;font-weight:500}.codex-quota-heading strong{font-size:15px}.codex-quota-window p{font-size:11px;line-height:1.7;margin:7px 0 0;overflow-wrap:anywhere}@media(max-width:600px){.codex-quota-windows{grid-template-columns:1fr}}
</style>
