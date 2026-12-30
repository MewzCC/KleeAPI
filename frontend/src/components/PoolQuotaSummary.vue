<script setup lang="ts">
import { computed } from 'vue'
import type { Account } from '../types'
import { summarizePoolQuota } from '../modules/pool-quota'
import { names, number } from '../modules/session'
import ConsoleIcon from './ConsoleIcon.vue'

const props = defineProps<{ accounts: Account[] }>()
const groups = computed(() => summarizePoolQuota(props.accounts))
const hasCodex = computed(() => groups.value.some(group => group.platform === 'codex'))
function label(region: string, unit: string) {
  const area = region === 'cn' ? '国内版' : region === 'global' ? '国际版' : region
  const name = ['credits', 'Qoder CN Credits', 'Qoder Global Credits'].includes(unit) ? '积分' : unit
  return [area, name].filter(Boolean).join(' · ')
}
</script>

<template>
  <section v-if="groups.length" class="pool-quota" aria-label="平台额度">
    <div class="quota-title">
      <h3><ConsoleIcon name="quota" :size="17" />平台额度</h3>
      <span>剩余 / 总额度</span>
    </div>
    <div class="quota-grid">
      <article v-for="group in groups" :key="group.platform" :aria-label="names[group.platform]" class="platform-quota">
        <div class="quota-line">
          <h4>{{ names[group.platform] }}</h4>
          <span>{{ group.count }} 个账号</span>
        </div>
        <div v-for="item in group.balances" :key="item.region + ':' + item.unit" class="quota-item">
          <div class="quota-line">
            <span>{{ label(item.region, item.unit) }}</span>
            <span v-if="group.platform === 'codex' && item.known < group.count">{{ item.known }}/{{ group.count }} 已上报</span>
          </div>
          <div v-if="item.known" class="quota-value">
            <strong>{{ number(item.remaining) }}{{ group.platform === 'codex' ? '%' : '' }}</strong>
            <span>/ {{ item.limit === null ? '总额未知' : number(item.limit) + (group.platform === 'codex' ? '%' : '') }}</span>
          </div>
          <p v-else>暂未上报</p>
          <el-progress v-if="item.known && item.limit !== null && item.limit > 0"
            :percentage="Math.min(100, Math.max(0, item.remaining / item.limit * 100))"
            :stroke-width="4" :show-text="false" color="var(--accent)" :aria-label="item.unit + '剩余比例'" />
        </div>
        <p v-if="group.unlimited">{{ group.unlimited }} 个账号不限额度</p>
        <p v-if="group.unknown">{{ group.unknown }} 个账号额度未知</p>
      </article>
    </div>
    <p class="quota-note">仅汇总已确认的额度，不同区域和单位分开计算。<template v-if="hasCodex">GPT 的 5 小时和每周额度分别按每个已上报账号 100% 累加。</template></p>
  </section>
</template>

<style scoped>
.pool-quota { container-type: inline-size; margin: 0 0 8px; font-size: 12px; font-variant-numeric: tabular-nums; }
.pool-quota span, .pool-quota p { color: var(--muted); }
.quota-title, .quota-title h3, .quota-line, .quota-value { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.quota-title { margin-bottom: 14px; gap: 14px; }
.quota-title h3 { font-size: 15px; margin: 0; }
.quota-title svg { color: var(--accent); }
.quota-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 205px), 1fr)); gap: 12px; }
@container (min-width: 422px) and (max-width: 855px) {
  .quota-grid:has(> :nth-child(4):last-child) { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
.platform-quota { border: 1px solid var(--border); border-radius: 10px; padding: 16px; overflow-wrap: anywhere; }
.quota-line { justify-content: space-between; }
.quota-line h4 { margin: 0; font-size: 14px; }
.quota-item, .pool-quota p { margin: 12px 0 0; }
.quota-value { align-items: baseline; margin: 4px 0 8px; font-size: 13px; }
.quota-value strong { font-size: 21px; font-weight: 600; line-height: 1.25; }
.quota-note { line-height: 1.7; }
</style>
