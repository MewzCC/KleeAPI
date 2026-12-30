import type { Account, AccountPlatform } from '../types'

function total(region: string, unit: string) {
  return { region, unit, remaining: 0, limit: 0 as number | null, known: 0 }
}

function platformQuota(platform: AccountPlatform) {
  const balances = new Map<string, ReturnType<typeof total>>()
  if (platform === 'codex') {
    balances.set('fiveHour', total('', '5 小时'))
    balances.set('weekly', total('', '每周'))
  }
  return { platform, count: 0, unlimited: 0, balances }
}

/** 按号池快照汇总，不因模型查询失败、临时冷却或余额耗尽漏掉已上报的总额度。 */
export function summarizePoolQuota(accounts: Account[]) {
  const platforms = new Map<AccountPlatform, ReturnType<typeof platformQuota>>()
  for (const account of accounts) {
    const { platform, remaining, limit, status } = account
    if (!platform || platform === 'gateway' || status === 'duplicate') continue
    const group = platforms.get(platform) ?? platformQuota(platform)
    platforms.set(platform, group)
    group.count++
    if (account.enabled === false || account.quotaError || status === 'disabled' || status === 'reauth' || status === 'expired') continue
    if (platform === 'codex') {
      for (const key of ['fiveHour', 'weekly'] as const) {
        const value = account.quotaWindows?.[key]?.remainingPercent
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) continue
        const window = group.balances.get(key)!
        window.known++
        window.remaining += value
        window.limit = window.known * 100
      }
      continue
    }
    if (account.unlimited) {
      group.unlimited++
      continue
    }
    if (typeof remaining !== 'number' || !Number.isFinite(remaining)) continue
    const region = account.region || ''
    const unit = account.unit?.trim() || '未知单位'
    const key = JSON.stringify([region, unit])
    const balance = group.balances.get(key) ?? total(region, unit)
    balance.known++
    balance.remaining += remaining
    // 有账号缺少上限时，不能拿全部余额除以部分账号的上限。
    if (balance.limit !== null && typeof limit === 'number' && Number.isFinite(limit) && limit >= 0) balance.limit += limit
    else balance.limit = null
    group.balances.set(key, balance)
  }
  return Array.from(platforms.values(), group => {
    const balances = Array.from(group.balances.values())
    const unknown = group.platform === 'codex' ? 0 : group.count - group.unlimited - balances.reduce((sum, item) => sum + item.known, 0)
    return { ...group, balances, unknown }
  })
}
