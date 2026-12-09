# Antigravity 官方能力与接入边界核查

核查日期：2026-12-08。仅查公开官方文档；没有安装、登录、推理、读取本地凭证或修改产品代码。本记录区分文档事实和设计推断，不能替代实际版本验证。

## 结论与条款边界

当前个人版附加条款第 6 条明确禁止：把 Antigravity OAuth 等凭证或权益直接用于官方运行时之外的第三方软件；修改或绕过运行时；把 harness 改作外部 agent loop / inference backend 的原始模型代理；跨用户共享、池化或转售个人权益。原文关键短句：“repurposing the Antigravity harness to act as a raw model proxy”。同条明确允许通过支持接口运行未经修改的 harness，包括 ACP 第三方 UI、headless CLI、作为另一 harness 的工具或子代理、受支持的扩展。第 43 行说明，经企业服务接入者适用管理员接受的相关合同，不能直接套用个人条款结论。来源：[Antigravity Terms §6](https://antigravity.google/terms/)。

**设计判断：**“账号池 + OpenAI 兼容原始推理反代”与当前个人条款的上述限制直接冲突。即使底层换成官方 CLI，也不能据此声称原始模型中继获准。若保留账号订阅路线，应重新限定为用户自己的完整 Antigravity agent 会话 UI / 工具 / 子代理适配；多用户权益池不属于这条路线。该判断来自上述条款，不是技术不可实现的断言。

## 安装、认证与账号隔离

- 安装入口已集中到 [Get started](https://antigravity.google/docs/getting-started/)；Windows 官方 CLI 安装脚本为 `https://antigravity.google/cli/install.ps1`，默认二进制目录 `%LOCALAPPDATA%\agy\bin`，用 `agy --version` 验证。这里只记录地址，未执行脚本。
- `/docs/cli/install/` 当前跳转至 `/docs/install/?tab=cli`。App、CLI、IDE 扩展共享本地统一认证；CLI 自动使用系统安全钥匙串（Windows Credential Manager 等），交互式浏览器 OAuth 建立会话，headless 使用缓存凭证；`/logout` 清除凭证和本地缓存。来源：[Authenticate](https://antigravity.google/docs/install/)。
- CLI 的 API key 路线需同时设置 `modelProvider: "gemini"` 和 `GEMINI_API_KEY`，不建立账号会话。企业自动化可使用 ADC 与 `AGY_ADC_AUTH=true`。这不等于个人订阅 OAuth。来源：[Authenticate](https://antigravity.google/docs/install/)；SDK 的不同认证路线见下文。
- **未核实：**官方查阅范围没有找到同时维护多个个人账号的受支持 profile selector、独立凭证目录参数或钥匙串命名空间契约。不能假定改变 home、项目目录或启动多个进程就能隔离身份；统一认证反而表明存在串号风险。独立 OS 用户/VM 是待验证的候选隔离方式，不是官方已经确认的方案，也不改变条款限制。

## 支持的 agent 适配接口

| 接口 | 官方已公开的契约 | 对 KleeAPI 的设计含义 |
| --- | --- | --- |
| ACP | `agy acp` 子进程，stdin/stdout JSON-RPC；CLI 提供 agent、工具、认证与设置；先交互登录或 `agy acp --login` | 适合完整 agent UI / 编辑器集成；须保留工具与权限语义。[ACP](https://antigravity.google/docs/cli/acp/) |
| Headless | `agy -p`；`text` / `json` / `stream-json`；可用 conversation ID 继续；流含 init、step_update、result；状态与 stderr 都需处理 | 适合作为完整任务工具/子代理。响应的 token usage 属于 agent 会话，不应声称等于外部逐次模型计费。[Headless](https://antigravity.google/docs/cli/headless/) |
| 持续 stdin | `--input-format stream-json --output-format stream-json`；上一轮 result 后再发下一条；关闭 stdin 结束 | 是完整 agent 的多轮会话。会话 usage、duration、num_turns 累计；非文本输入块及控制请求有限制。[Headless](https://antigravity.google/docs/cli/headless/) |

Headless 默认可能自动执行工具；需要审批却无法获得时可能 soft-deny，仍退出 0，因此“进程退出 0”不足以证明任务完成。应固定权限策略、工作目录、超时并检查 terminal status 和 stderr；不默认开启全权限跳过。以上是接口设计建议，依据：[Headless permissions/errors](https://antigravity.google/docs/cli/headless/)。

模型与参数应从 `agy models` 和本机版本获取。官方参数包括 `--model`、`--effort`、`--conversation`、`--json-schema`、`--print-timeout`；没有证据表明它们与 OpenAI 原始采样、工具调用或消息字段逐项兼容。来源：[CLI reference](https://antigravity.google/docs/cli/reference/)。

## 模型、权益与额度

- 当前 [Models](https://antigravity.google/docs/models/) 列出 Gemini 4 系列和 Claude 5.5；实际可用性随免费/付费/试用/企业身份变化。页面的模型展示不是当前账号的授权结果，不能把静态列表当作可调用模型清单。
- [Plans](https://antigravity.google/docs/plans/) 说明个人权益按计划、容量和工作量计额，可调整；付费 Pro 有五小时刷新与周上限，免费/Plus 基础额度按周刷新，Ultra 更高。第三方模型和试用权益不同。Pro/Ultra 可选择额度用尽后消耗 AI credits；不能把额度等同固定请求次数或确定 token 数。
- 官方额度按**模型组**表示；组内共享五小时与周限制。CLI `v1.5.22+` 支持 `agy usage --json`，报告组、限制、剩余百分比或数量及重置时间。它等价于独立 `agy -p "/usage"`；API key 模式不支持该命令。来源：[Model quotas](https://antigravity.google/docs/cli/commands/usage/)。
- **未核实：**没有执行任何账号命令，未验证实际 JSON 字段、429/额度耗尽错误分类、并发上限、重置语义或套餐授权；不能据文档承诺自动轮询频率、跨账号聚合调度或稳定 SLA。`/usage` 不能作为输入混进持续 stream-json 会话，应走单独受支持命令。来源：[Headless](https://antigravity.google/docs/cli/headless/)。

## SDK 与官方 API 是另一条计费路线

[Antigravity SDK](https://antigravity.google/docs/sdk/overview/) 是 Python 本地 agent harness，文档标为 Alpha；它不是个人订阅凭证接口。[SDK Authentication](https://antigravity.google/docs/sdk/authentication/) 公布 Gemini Developer API key、Enterprise Express key、Enterprise Standard ADC、离线本地模型四种路线，没有公布使用个人 Antigravity 订阅 OAuth 的 SDK 路线。

Google 还公开了 [Gemini API Antigravity agent](https://aistudio.google.com/docs/antigravity-agent)：通过 Interactions API 访问受管 agent，文档使用 API key 和 `antigravity-preview-09-2026`。这是官方 agent API，可列为后续产品备选；不能因此推断享有个人 Pro/Ultra 订阅额度，或可用全部第三方模型。

## 建议路线与待解除阻塞

1. **用户仍要个人账号接入：**设计为单用户、未经修改的官方 agent 会话适配器，优先 ACP；后台完整任务可用 headless。明确展示 agent 能执行工具，保留权限、取消、会话与额度反馈；不得暗中把它包装成通用原始模型后端。
2. **用户要通用 OpenAI 兼容推理网关：**继续使用受支持的模型 API 凭证与计费接口；Antigravity SDK/受管 agent 仅作为独立 agent 能力，不能替代原始模型 API 或套取订阅权益。
3. 个人账号多实例隔离、受支持多账号切换、实际额度 schema、错误映射和并发能力仍待官方证据或之后明确授权的隔离验证。在此之前不承诺账号池、不复制凭证、不读取钥匙串、不用故障切换规避上限。
4. 本次只形成调研；下一步可以拆分架构评审、ACP/headless 契约设计和隔离验证清单，产品编码仍未开展。
