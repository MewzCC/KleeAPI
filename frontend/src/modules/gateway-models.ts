const prefixes: Record<string, string> = { trae: 'Klee-T', workbuddy: 'Klee-W', qoder: 'Klee-Q', codex: 'Klee-C' }

export const gatewayModelId = (platform: string, region: string, model: string) => platform === 'codex' ? `Klee-C/${model}` : `${prefixes[platform] || platform}/${region}/${model}`
export function modelPlatform(id: string) {
  const prefix = id.split('/')[0] || ''
  return Object.keys(prefixes).find(platform => prefixes[platform] === prefix) || prefix
}
