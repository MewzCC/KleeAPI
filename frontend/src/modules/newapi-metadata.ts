import { strToU8, zipSync, type Zippable } from 'fflate'
import { modelTypeLabels, type HealthModel } from './model-health.ts'

export function newApiMetadata(rows: HealthModel[]) {
  const catalog = rows.filter(row => row.id.startsWith('Klee/')).map(row => {
    const { id, modelType, inputModalities, outputModalities, supportedEndpoints, supported_endpoint_types } = row
    if (!modelType || !supportedEndpoints || supported_endpoint_types?.length !== supportedEndpoints.length)
      throw new Error('模型能力信息不完整，请刷新目录后重试。')
    const published = row.enabled && row.testable && supportedEndpoints.length > 0
    return { id, modelType, inputModalities, outputModalities, supportedEndpoints, supported_endpoint_types, published }
  })
  if (!catalog.length) throw new Error('暂无可导出的 Klee 模型。')
  const data = catalog.map(row => {
    const label = modelTypeLabels[row.modelType]
    const state = row.published ? '' : row.supportedEndpoints.length ? '未发布' : '未接入'
    const endpoints = Object.fromEntries(row.supported_endpoint_types.map((type, i) =>
      [type, { path: row.supportedEndpoints[i], method: 'POST' }]))
    return {
      model_name: row.id, vendor_name: 'KleeAPI', name_rule: 0, status: Number(row.published),
      description: [label, state, ...row.supportedEndpoints].filter(Boolean).join(' · '),
      tags: [label, row.modelType === 'vision' && '多模态', state].filter(Boolean).join(','), endpoints,
    }
  })
  const models = { success: true, message: '', data }
  const vendors = { success: true, message: '', data: [{ name: 'KleeAPI', description: 'KleeAPI 统一网关', status: 1 }] }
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
      '渠道拉取仍使用 Klee 网关和原 Key。未发布或未接入的条目状态为 0，请勿将其作为可调用模型。',
      'catalog.json 为能力清单，标签使用中文。元数据不包含价格，也不会启用新的推理端点。',
    ].join('\n')),
  }
  for (const root of ['api/newapi', ...['zh', 'en', 'ja'].map(lang => 'api/i18n/' + lang + '/newapi')]) {
    files[root + '/models.json'] = encode(models)
    files[root + '/vendors.json'] = encode(vendors)
  }
  return zipSync(files)
}
