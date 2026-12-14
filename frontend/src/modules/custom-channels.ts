export interface ChannelKey {
  id: string
  mask: string
  enabled: boolean
  error?: string
  updated?: number
  cooldownUntil: number
  models: { id: string; unsupported?: boolean }[]
}
export interface Rule {
  id: string
  alias: string
  enabled: boolean
  manual: boolean
}
export interface Channel {
  id: string
  version: number
  name: string
  url: string
  enabled: boolean
  priority: number
  limit: number
  keys: ChannelKey[]
  rules: Rule[]
}

export function channelModels(channel: Channel) {
  const rules = new Map(channel.rules.map(r => [r.id, r]))
  const rows = new Map<string, { rule: Rule; keys: number; unsupported: boolean }>()
  for (const key of channel.keys) {
    for (const m of key.models) {
      const rule = rules.get(m.id) || { id: m.id, alias: '', enabled: true, manual: false }
      const row = rows.get(m.id) || { rule, keys: 0, unsupported: true }
      if (!m.unsupported) row.unsupported = false
      if (key.enabled) row.keys++
      rows.set(m.id, row)
    }
  }
  for (const rule of rules.values()) {
    if (!rows.has(rule.id)) rows.set(rule.id, { rule, keys: 0, unsupported: false })
  }
  return [...rows.values()]
}

