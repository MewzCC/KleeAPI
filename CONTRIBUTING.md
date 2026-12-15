# 参与 KleeAPI 开发

欢迎提交问题、文档修正和代码变更。一个 PR 尽量解决一个可独立验证的问题，相关实现、测试和文档一起提交。

## 从干净的源码副本开始

使用符合 [package.json](package.json) 要求的 Node.js 和 npm。在仓库根目录执行以下命令。

```sh
npm run setup
npm test
npm run build
```

`setup` 按前端锁文件重新安装依赖。离线测试使用模拟上游和临时数据，构建包含 Vue 类型检查。需要运行管理页面时查看[开发说明](docs/TUTORIAL.md#想改代码的话)。开发副本与日常使用的账号目录分开，避免把真实凭据带进测试。

## 代码放在哪里

| 改动 | 从这里开始 | 评审时检查 |
| --- | --- | --- |
| 网关接口 | [gateway.mjs](klee-api/app/gateway.mjs)、[http.mjs](klee-api/app/http.mjs) | 路由负责鉴权、参数解析和响应，独立业务规则放到同目录的领域模块 |
| 模型路由与平台 | [gateway-models.mjs](klee-api/app/gateway-models.mjs)、[pool.mjs](klee-api/app/pool.mjs)、各平台 provider | 网关聚合同名模型，号池按来源管理账号，适配器转换上游协议 |
| 控制台页面 | [main.ts](frontend/src/main.ts)、[views](frontend/src/views)、[components](frontend/src/components) | 路由组织页面，组件通过有类型的 props 和事件协作 |
| 前端业务逻辑 | [modules](frontend/src/modules)、[API 客户端](frontend/src/api/client.ts)、[共享类型](frontend/src/types) | 纯计算可脱离 Vue 和浏览器测试，请求复用鉴权与错误处理 |

例如增加模型类型筛选时，在 [model-health.ts](frontend/src/modules/model-health.ts) 写筛选规则，在 [ModelHealthPanel.vue](frontend/src/components/ModelHealthPanel.vue) 绑定控件。若筛选只影响展示，切换筛选后全局主路由及其他模型的配置应保持不变。用模块测试覆盖筛选结果，用浏览器检查覆盖交互。

新增框架、全局状态库或后端运行时依赖时，在 PR 中说明现有机制缺少的能力、对安装和便携包的影响，以及如何验证。引入第三方代码、字体或图片时注明来源、许可和再分发条件，按需更新[第三方声明](docs/NOTICE.md)及打包清单。项目的 [MIT 许可](LICENSE) 不涵盖所有第三方素材。

完整规则见[代码与框架规范](.agents/skills/kleeapi-development/references/code-standards.md)。接入新渠道还需核对[模型目录与主路由](.agents/skills/kleeapi-development/SKILL.md#模型目录与主路由)。

## 如何验证

- 修复缺陷时，用能复现原问题的最小输入验证修复前后的行为。新增接口时覆盖成功和关键错误分支，检查状态码、错误码及返回字段。
- 修改界面时按[离线浏览器说明](tests/browser/README.md)选择对应检查，使用独立测试实例和模拟数据。涉及布局时附脱敏截图或复现步骤。
- 纯文档改动检查链接、示例和命令。发布、容器和平台专属改动按[验证规范](.agents/skills/kleeapi-development/references/validation.md)选择目标环境。

## 报告问题与提交变更

报告缺陷时提供版本或提交号、操作系统、部署方式、最小复现步骤、预期和实际结果。公开内容使用虚构账号与 Key，删去请求头、设备标识和对话原文。涉及凭据泄露等敏感问题时，请通过仓库可用的私密渠道联系维护者，避免公开可利用的细节。

提交标题采用 `type(scope): 摘要`，例如 `fix(pool): 释放取消请求占用的账号槽位`。破坏性变更用 `!` 标记，正文以 `BREAKING CHANGE:` 说明调用方需要调整的内容。详见[提交规范](.agents/skills/kleeapi-development/references/git-conventions.md#提交标题)。

提交前检查 `git status --short`、`git diff --cached --check` 和 `git diff --cached`。PR 中写出验证结果和未覆盖的环境，方便维护者复现。个人分支可自行命名，自动化助手的分支前缀仅适用于助手。
