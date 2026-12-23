import type { Account } from '../types'

export function remainingCooldown(account: Account, now = Date.now()): number {
  if (account.platform !== 'trae' || !account.cooldownUntil) return 0
  return Math.max(0, Math.ceil((account.cooldownUntil - now) / 1000))
}

export function accountEligible(account: Account): boolean {
  if (remainingCooldown(account)) return false
  if(account.enabled !== true || account.status !== 'ready' || account.quotaError || account.modelsError || !account.models?.length) return false
  if(account.platform === 'custom') return true
  if(account.platform === 'codex') {
    const windows = Object.values(account.quotaWindows || {}).filter(Boolean)
    return windows.length > 0 && windows.every(window => typeof window.remainingPercent === 'number' && Number.isFinite(window.remainingPercent) && window.remainingPercent > 0 && window.remainingPercent <= 100)
  }
  return account.unlimited === true || typeof account.remaining === 'number' && Number.isFinite(account.remaining) && account.remaining > 0
}

/** 仅用平台明确返回的余额和总额度计算比例；不拿账号之间的余额作比较。 */
export function balancePercentage(account: Account): number | null {
  if (account.quotaError || account.unlimited || typeof account.remaining !== 'number' || !Number.isFinite(account.remaining)
    || typeof account.limit !== 'number' || !Number.isFinite(account.limit) || account.limit < 0) return null
  if (account.limit === 0) return account.remaining === 0 ? 0 : null
  return Math.max(0, Math.min(100, Math.round(account.remaining / account.limit * 1000) / 10))
}
