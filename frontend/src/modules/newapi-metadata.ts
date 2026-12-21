import { strToU8, zipSync, type Zippable } from 'fflate'
import { modelTypeLabels, type HealthModel } from './model-health.ts'

// New API 卡片优先读取模型图标，侧栏只读取厂商图标。名称区分大小写。
const brands = {
  OpenAI: ['OpenAI', 'OpenAI'],
  Anthropic: ['Anthropic', 'Claude.Color'],
  Google: ['Google.Color', 'Gemini.Color'],
  xAI: ['XAI', 'Grok'],
  DeepSeek: ['DeepSeek.Color', 'DeepSeek.Color'],
  智谱AI: ['Zhipu.Color', 'ChatGLM.Color'],
  月之暗面: ['Moonshot', 'Kimi.Color'],
  阿里云: ['AlibabaCloud.Color', 'Qwen.Color'],
  腾讯: ['Tencent.Color', 'Hunyuan.Color'],
  字节跳动: ['ByteDance.Color', 'Doubao.Color'],
  MiniMax: ['Minimax.Color', 'Minimax.Color'],
  小米: ['XiaomiMiMo', 'XiaomiMiMo'],
  阶跃星辰: ['Stepfun', 'Stepfun'],
  快手: ['Kling.Color', 'Kling.Color'],
  未识别厂商: ['NewAPI.Color', 'NewAPI.Color'],
} as const
type Vendor = keyof typeof brands

// 优先按模型系列判断厂商。内部代号使用上游显示名。
const vendorRules: [RegExp, Vendor][] = [
  [/^(?:gpt|chatgpt|codex|o[134]|dall-e)(?=$|[\s._:-]|\d)/i, 'OpenAI'],
  [/^claude(?=$|[\s._:-]|\d)/i, 'Anthropic'],
  [/^(?:gemini|gemma|imagen|veo)(?=$|[\s._:-]|\d)/i, 'Google'],
  [/^grok(?=$|[\s._:-]|\d)/i, 'xAI'],
  [/^deepseek(?=$|[\s._:-]|\d)/i, 'DeepSeek'],
  [/^(?:glm|chatglm|zhipu)(?=$|[\s._:-]|\d)/i, '智谱AI'],
  [/^(?:kimi|moonshot)(?=$|[\s._:-]|\d)/i, '月之暗面'],
  [/^(?:qwen|qwq|qvq)(?=$|[\s._:-]|\d)/i, '阿里云'],
  [/^(?:hunyuan(?=$|[\s._:-]|\d)|hy\d|hy-image\b)/i, '腾讯'],
  [/^(?:doubao|seedance|seedream|seed-code)(?=$|[\s._:-]|\d)/i, '字节跳动'],
  [/^minimax(?=$|[\s._:-]|\d)/i, 'MiniMax'],
  [/^(?:xiaomi[\s-])?mimo(?=$|[\s._:-]|\d)/i, '小米'],
  [/^step(?=$|[\s._:-]|\d)/i, '阶跃星辰'],
  [/^kling(?=$|[\s._:-]|\d)/i, '快手'],
]

function modelBrand({ id, name, platform, platforms }: HealthModel): [Vendor, string] {
  if (id === 'Klee/image-generation') return ['OpenAI', 'OpenAI']
  // Qoder 等渠道可能使用内部代号，优先匹配上游 ID，再检查显示名。
  for (const value of [id.slice(id.lastIndexOf('/') + 1), name]) {
    const candidate = value?.trim()
    if (!candidate) continue
    const match = vendorRules.find(([pattern]) => pattern.test(candidate))
    if (match) return [match[1], brands[match[1]][1]]
  }
  // 仅为单一平台的内置入口标注服务提供方，不推断实际调用的底层模型。
  const sources = platforms?.length ? platforms : [platform]
  if (sources.length === 1) {
    if (sources[0] === 'workbuddy' && /^Klee\/(space-bunny|default|auto|fast-model|balanced-model|deep-model)$/.test(id))
      return ['腾讯', 'Tencent.Color']
    if (sources[0] === 'trae' && id === 'Klee/summary') return ['字节跳动', 'Trae.Color']
    if (sources[0] === 'qoder' && id === 'Klee/fast') return ['阿里云', 'Qoder.Color']
  }
  return ['未识别厂商', brands.未识别厂商[1]]
}

export function newApiMetadata(rows: HealthModel[]) {
  const modelsToExport = rows.filter(row => row.id.startsWith('Klee/'))
  const catalog = modelsToExport.map(row => {
    const { id, modelType, outputModalities, supportedEndpoints, supported_endpoint_types } = row
    if (!modelType || !supportedEndpoints || supported_endpoint_types?.length !== supportedEndpoints.length)
      throw new Error('模型能力信息不完整，请刷新目录后重试。')
    const published = row.enabled && row.testable && supportedEndpoints.length > 0
    return { id, modelType, outputModalities, supportedEndpoints, supported_endpoint_types, published }
  })
  if (!catalog.length) throw new Error('暂无可导出的 Klee 模型。')
  const data = catalog.map((row, index) => {
    const [vendor, icon] = modelBrand(modelsToExport[index])
    const label = modelTypeLabels[row.modelType]
    const state = row.published ? '' : '未发布'
    const endpoints = Object.fromEntries(row.supported_endpoint_types.map((type, i) =>
      [type, { path: row.supportedEndpoints[i], method: 'POST' }]))
    return {
      model_name: row.id, vendor_name: vendor, icon, name_rule: 0, status: Number(row.published),
      description: [label, state, ...row.supportedEndpoints].filter(Boolean).join(' · '),
      tags: [vendor, label, state].filter(Boolean).join(','), endpoints,
    }
  })
  const models = { success: true, message: '', data }
  const names = new Set(data.map(model => model.vendor_name))
  const vendors = { success: true, message: '', data: [...names].map(name => ({ name, icon: brands[name][0], description: '', status: 1 })) }
  return { models, vendors, catalog }
}

export function newApiArchive(rows: HealthModel[]) {
  const { models, vendors, catalog } = newApiMetadata(rows)
  const encode = (value: unknown) => strToU8(JSON.stringify(value, null, 2))
  const files: Zippable = {
    'catalog.json': encode(catalog),
    'README.txt': strToU8([
      '解压后用 New API 可访问的内网静态站点提供 api 目录。只发布导出文件，请勿公开项目目录。',
      '将 New API 的 SYNC_UPSTREAM_BASE 设为站点根地址（不含 /api），重启 New API 后在模型管理中预览元数据同步。',
      '仅勾选需要的 Klee/ 模型和字段。同步源会替换默认源，完成后可恢复原设置。',
      '渠道拉取仍使用 Klee 网关和原 Key。未发布的条目状态为 0，请勿将其作为可调用模型。',
      '已有模型请同步图标和厂商。已有厂商的侧栏图标请按 vendors.json 单独补齐。同步标签会替换原有标签，请先核对自定义内容。',
      'catalog.json 为能力清单。元数据不包含价格，也不会启用新的推理端点。',
    ].join('\n')),
  }
  for (const root of ['api/newapi', ...['zh', 'en', 'ja'].map(lang => 'api/i18n/' + lang + '/newapi')]) {
    files[root + '/models.json'] = encode(models)
    files[root + '/vendors.json'] = encode(vendors)
  }
  return zipSync(files)
}
