# Antigravity 账号代理：公开源码证据与设计边界

调研日期：2026-12-08。只阅读公开源码与官方文档；未安装或运行第三方程序，未登录、调用推理、读取本机账号凭据。本文不含客户端密钥、用户令牌或账号提取步骤，不实现代码。

## 结论

两个项目确有 OAuth、账号调度、模型转换和流式代理源码，但这只能证明第三方如何实现，不能证明 Google 支持或允许这种使用。当前 [Antigravity 条款第 6 条](https://antigravity.google/terms/)明确限制在官方 runtime 外直接使用服务凭据、把 harness 改作外部 agent loop 的原始模型代理，以及跨用户共享、池化或转售个人权益；同时明确允许通过受支持接口运行未修改的 harness，例如 ACP、headless CLI 或作为工具/子代理调用。

因此 KleeAPI 的可选方案应分成：官方原生 Agent 中继、独立的 Gemini/Vertex API 渠道、仅供协议研究的第三方原始账号代理。不能把 CLI 包一层 HTTP 就称为受支持的 OpenAI 原始推理后端。官方 [SDK 认证文档](https://antigravity.google/docs/sdk/authentication/)列出的云端路径是 Gemini API key、Enterprise Express key、Enterprise Standard ADC；它不是个人 Antigravity OAuth 权益可直接复用的证明。

## 来源固定与许可证

研究时用公开 Git `ls-remote HEAD` 核对提交，以下源码链接均固定到提交，避免 `main` 漂移。这两个仓库都是第三方项目，不是 Google 官方协议规范。

| 项目 | 核对的 HEAD | 复用边界 |
| --- | --- | --- |
| router-for-me/CLIProxyAPI | `4b6f627dd4bd86c76248fd5f3e1fbbc01545bdc2` | [LICENSE 为 MIT](https://github.com/router-for-me/CLIProxyAPI/blob/4b6f627dd4bd86c76248fd5f3e1fbbc01545bdc2/LICENSE)，源码复用仍需保留许可声明，且不授予 Google 服务访问权。 |
| lbjlaq/Antigravity-Manager | `28c64889a4a606b47b075f38a70a4d26f8a9a0fa` | [LICENSE 为 CC BY-NC-SA 4.0](https://github.com/lbjlaq/Antigravity-Manager/blob/28c64889a4a606b47b075f38a70a4d26f8a9a0fa/LICENSE)，含非商业及相同方式共享条件，不能当成 MIT 商用代码直接搬入。 |

## 已核对的协议实现

### OAuth、身份与项目

CLIProxyAPI 的 [auth.go](https://github.com/router-for-me/CLIProxyAPI/blob/4b6f627dd4bd86c76248fd5f3e1fbbc01545bdc2/internal/auth/antigravity/auth.go)含 `GeneratePKCECodes`、`BuildAuthURLWithPKCE`、`ExchangeCodeForTokensWithPKCE`、`FetchLoginIdentity`，说明其采用授权码及可选 PKCE，并区分 email 与 subject。`FetchLoginProject`/`FetchProjectIDWithTier`读取 `loadCodeAssist` 返回的 `cloudaicompanionProject`、等级、资格和动态端点；缺项目时存在 `onboardUser` 及长操作轮询。源码拒绝把本地 workspace 占位 ID 当作上游 quota project。该类 onboarding 是账号状态操作，不能误称只读发现。

其 [antigravity_executor_auth.go](https://github.com/router-for-me/CLIProxyAPI/blob/4b6f627dd4bd86c76248fd5f3e1fbbc01545bdc2/internal/runtime/executor/antigravity_executor_auth.go)处理过期前刷新、同账号 singleflight、轮换 refresh token 的持久化及一次 401 强制刷新；正常刷新与强制刷新共享协调，避免并发刷新互相覆盖。该提交还包含独立 AICode token 缓存/作用域与 v1alpha 路由准备，不能把当前实现简化为只有旧版 v1internal。

Manager 的 [oauth.rs](https://github.com/lbjlaq/Antigravity-Manager/blob/28c64889a4a606b47b075f38a70a4d26f8a9a0fa/src-tauri/src/modules/oauth.rs)含授权码兑换、`refresh_access_token_with_client`、userinfo 及刷新提前量；[oauth_server.rs](https://github.com/lbjlaq/Antigravity-Manager/blob/28c64889a4a606b47b075f38a70a4d26f8a9a0fa/src-tauri/src/modules/oauth_server.rs)保存 flow state、client key，并处理回调超时和取消；[project_resolver.rs](https://github.com/lbjlaq/Antigravity-Manager/blob/28c64889a4a606b47b075f38a70a4d26f8a9a0fa/src-tauri/src/proxy/project_resolver.rs)通过 `loadCodeAssist` 发现项目。上述第三方代码内嵌的客户端身份不是 KleeAPI 自有 OAuth 客户端获授权的证据；本文不复制其客户端参数。

### 请求转换、生成与 SSE

CLIProxyAPI 的 [executor](https://github.com/router-for-me/CLIProxyAPI/blob/4b6f627dd4bd86c76248fd5f3e1fbbc01545bdc2/internal/runtime/executor/antigravity_executor.go)声明 `cloudcode-pa` 系列主机及 `/v1internal:generateContent`、`:streamGenerateContent`、`:countTokens`；[request.go](https://github.com/router-for-me/CLIProxyAPI/blob/4b6f627dd4bd86c76248fd5f3e1fbbc01545bdc2/internal/runtime/executor/antigravity_executor_request.go)负责 envelope、项目、会话、模型选择、tool schema、签名作用域及 AICode/v1internal 路由；[execute.go](https://github.com/router-for-me/CLIProxyAPI/blob/4b6f627dd4bd86c76248fd5f3e1fbbc01545bdc2/internal/runtime/executor/antigravity_executor_execute.go)和 [stream.go](https://github.com/router-for-me/CLIProxyAPI/blob/4b6f627dd4bd86c76248fd5f3e1fbbc01545bdc2/internal/runtime/executor/antigravity_executor_stream.go)分别实现普通响应、流响应、错误及后续分段处理。这说明适配成本包含协议语义与状态，远超替换 URL。

Manager 的 [server.rs](https://github.com/lbjlaq/Antigravity-Manager/blob/28c64889a4a606b47b075f38a70a4d26f8a9a0fa/src-tauri/src/proxy/server.rs)注册 OpenAI `/v1/chat/completions`、`/v1/responses`、Anthropic `/v1/messages`、Gemini `/v1beta/models` 等外部路由。这些是代理自身兼容接口，不能误标为 Google 官方接口。[upstream/client.rs](https://github.com/lbjlaq/Antigravity-Manager/blob/28c64889a4a606b47b075f38a70a4d26f8a9a0fa/src-tauri/src/proxy/upstream/client.rs)构造内部生成调用及 `streamGenerateContent?alt=sse`；[OpenAI streaming mapper](https://github.com/lbjlaq/Antigravity-Manager/blob/28c64889a4a606b47b075f38a70a4d26f8a9a0fa/src-tauri/src/proxy/mappers/openai/streaming.rs)解析 SSE `data`，展开上游 `response`，处理 thought signature 和 usage。未实测工具调用、图片、多模态、取消或 Responses 完整兼容。

### 模型、配额与账号调度

Manager 的 [model_mapping.rs](https://github.com/lbjlaq/Antigravity-Manager/blob/28c64889a4a606b47b075f38a70a4d26f8a9a0fa/src-tauri/src/proxy/common/model_mapping.rs)包含客户端模型名规范化、别名、自定义路由、动态模型集合与门禁。模型别名只表示代理映射，不能证明某账号真实可调用相应模型。

[modules/quota.rs](https://github.com/lbjlaq/Antigravity-Manager/blob/28c64889a4a606b47b075f38a70a4d26f8a9a0fa/src-tauri/src/modules/quota.rs)分别请求 `fetchAvailableModels` 和 `retrieveUserQuotaSummary`，后者按 groups/buckets 解读 `bucketId`、`window`、`remainingFraction`、`resetTime`。同文件明确区分模型目录、订阅等级与推理资格，避免模型目录 200 被当成健康或满配额；还包含省略零值字段与未知值的区分。故不能把每个模型做成互不相关的独立额度，也不能将未知额度写成 100%。分组与窗口是该项目对服务响应的解释，非 Google 稳定公开契约。

[token_manager.rs](https://github.com/lbjlaq/Antigravity-Manager/blob/28c64889a4a606b47b075f38a70a4d26f8a9a0fa/src-tauri/src/proxy/token_manager.rs)实现多账号选择、session 粘性、账号/模型优先级、模型级冻结、账号级禁用、并发调度和额度窗口快照；其 `quota_snapshot` 注释特别说明该快照本身尚不参与调度。跨账号切换会涉及会话、签名和缓存归属；源码中的自动换号能力不代表个人权益可跨用户池化。

### 错误与重试

CLIProxyAPI 的 [credits.go](https://github.com/router-for-me/CLIProxyAPI/blob/4b6f627dd4bd86c76248fd5f3e1fbbc01545bdc2/internal/runtime/executor/antigravity_executor_credits.go)区分容量、额度、策略拒绝、ToS、HTTP 和流内 RPC error，处理 Retry-After/RetryInfo 和有限重试；[oauth_grant.go](https://github.com/router-for-me/CLIProxyAPI/blob/4b6f627dd4bd86c76248fd5f3e1fbbc01545bdc2/internal/auth/antigravity/oauth_grant.go)避免将任意 `invalid_grant` 都认作确定的永久撤销。Manager 的 [upstream/retry.rs](https://github.com/lbjlaq/Antigravity-Manager/blob/28c64889a4a606b47b075f38a70a4d26f8a9a0fa/src-tauri/src/proxy/upstream/retry.rs)解析结构化 reset/retry delay，并处理短 Retry-After 与长配额重置冲突。不能把所有 403 判成过期令牌，或把所有 429 立即换号；流式 HTTP 200 也可能包含终止错误。

## 对 KleeAPI 的实施选择与仍缺的证明

以下为设计建议，不声称已实现或通过运行验证：

1. **原生 Agent 中继**：保留官方 runtime 负责登录、刷新和权益，使用受支持 ACP/headless 接口承载完整 Agent 任务。身份、会话、工作目录、取消和工具权限应作为独立运行实例管理。输出是 Agent 事件/结果，不能承诺与任意原始 `/v1` 推理语义等价。需要下一阶段验证官方接口的会话生命周期、结构化事件和并发边界。
2. **标准模型 API**：若 KleeAPI 目标是稳定 OpenAI/Gemini 风格推理网关，应采用独立 API key/ADC 渠道，单独核实模型、计费和访问资格；不能承诺消耗个人 Antigravity 订阅额度。
3. **原始账号代理**：保留本研究作为第三方协议证据，当前不建议作为产品支持方案。源码不是可用性验证，且其直接 OAuth/原始代理方式与当前个人服务条款边界冲突。
4. **可借鉴的数据结构**：把用户主体、账号引用、OAuth grant、runtime 实例、上游 quota project、模型能力和 quota bucket 分开；以内部 account ID 做绑定，email 仅作展示。保存 quota 的来源、读取时间和 unknown 状态，按账号/模型族/窗口识别限制。受支持中继路线只保存 runtime 的非秘密引用，勿为模拟第三方原始代理而收集官方 runtime 的 refresh token。

尚未证明：这两个固定提交在今天对任意账号仍可成功推理；所有 tier、地区、组织策略及第三方模型可用性；代理声明的全面兼容；官方允许跨用户池化；KleeAPI 自有 OAuth 客户端可取得相同权限；内部接口稳定性/SLA。没有通过凭据访问或推理探测补足这些缺口。
