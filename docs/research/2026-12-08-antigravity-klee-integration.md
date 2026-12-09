# Antigravity 与 KleeAPI 接入架构研究

日期：2026-12-08。状态：设计研究，未实现、未启动、未运行真实登录或模型请求。

## 1. 结论与证据边界

KleeAPI 具备可复用的网关鉴权、局域网边界、三请求并发门闩、多账号状态版本控制、用量记录与独立工作区。最接近 Antigravity 的扩展范式是网关内的 Codex 独立 routes + accounts + provider + runtime，而不是现有积分型三平台的通用 AccountStore/pool。

但复用架构不等于协议与使用权限兼容。主研究提供的官方边界是：Antigravity 支持 ACP/headless 的完整 Agent 集成；在运行时之外使用 OAuth 做原始模型代理、共享订阅权益的多用户号池，与当前条款存在明确冲突。官方 CLI 启动成功不能作为 `/v1/chat/completions` 模型代理受支持的证明。[Antigravity Terms，第 6 节](https://antigravity.google/terms/)

因此需保留两个不同设计分支：

| 分支 | 对外契约 | 可承诺内容 | 当前结论 |
| --- | --- | --- | --- |
| A：完整 Agent relay | 建议 `/antigravity/agent` 命名空间；真实方法/帧以官方 ACP/headless 契约为准 | Agent 会话、文本与事件；透明展示工具/审批能力边界 | 优先研究与验证；不能去掉 Agent 语义后宣称仍是受支持原始模型 API |
| B：原始模型代理 | 若将来具备相应授权，才考虑统一 `/v1` 或专属 `/antigravity/v1` | OpenAI 文本 JSON/SSE；按账号与模型组调度 | 当前属于未公开协议/条款冲突方向；本研究不推荐实施，也不提供 OAuth 绕行、RPC 重放或绕过校验步骤 |

另有独立的官方 SDK/API Key 计费分支：即使其支持标准模型接口，也不能把 API 余额、模型目录或请求消耗冒充 Antigravity 订阅额度。它应明确标记为另一种凭据与计费来源。

本笔记的代码事实来自公开应用源码与测试源码，只读检查；没有读取 `*-Chat/data`、账号凭据、Key、系统 keyring 或本地 Antigravity 状态。官方协议、模型组映射、条款细节与 securekeyring 行为由主研究的官方资料负责核实；此处不虚构 RPC 方法、登录参数、模型 ID、套餐数额或平台支持矩阵。

## 2. 任务约束与设计者建议

本轮明确约束：先研究，不编码、不安装、不启动、不修改现有配置/服务/凭据；保留已有 website/deploy 用户工作；仅写本笔记；不涉及宠物。

设计目标：研究独立平台入口、多账号同时保持登录、逐账号套餐/额度/模型组、现有三并发内的公平派发、本机与 LAN 的调用边界、本机账号管理、文本/SSE 的初始范围与能力开关。这些目标需要经过官方权限和身份隔离验证，不能视为已可实现或已获上游许可。

以下均为设计者建议，并非用户已经指定：网关内懒加载、具体目录名、UUID 索引、端点命名、账号默认单回合并发、缓存 TTL、首次只做文本、默认不重试、默认未知额度不自动派发。若某项改变产品行为，应在正式实现方案中明确。

## 3. 当前代码事实与扩展位置

| 范围 | 现有位置 | 实际行为及影响 |
| --- | --- | --- |
| 全局请求并发 | `klee-api/app/concurrency.mjs:3`、`gateway.mjs:320`、`:896` | `modelConcurrency=3`；同步 acquire，第四请求立即 429，无等待队列。统一与 Codex 专属模型端点共用网关 `requests` 实例，直到处理 finally 释放。新执行入口必须加入同一个门闩 |
| 三平台适配器 | `klee-api/app/server.mjs`、`pool.mjs` | workbuddy/trae/qoder 独立进程、端口、存储；通用 eligibility 依赖正积分或 unlimited，不适合分模型组窗口 |
| 网关目录和路由 | `klee-api/app/gateway.mjs:23`、`:25`、`:413`、`:505`、`:615`、`:965`、`:1005` | 积分池经回环 HTTP；Codex 在 catalog 之后追加展示，并按 `Klee-C/` 单独分流，未进入普通 pool 的候选调度 |
| 模型前缀 | `klee-api/app/gateway-models.mjs`、`frontend/src/modules/gateway-models.ts` | 当前规范为 `Klee-W/T/Q/<region>/<model>`、`Klee-C/<model>`；兼容旧平台前缀。不存在 Antigravity 前缀；不能声称有现成固定名称 |
| 自动模型组 | `klee-api/app/auto-models.mjs:35`、`gateway.mjs:563` | 当前候选校验仅接受 Klee-W/T/Q；Codex 尚不在其逻辑目录。不能仅向 `/v1/models` append 就假定新平台支持 aliases 或 auto 组 |
| 网络边界 | `klee-api/app/network.mjs:6`、`:21` | LAN 显式 opt-in，仅真实私网 IPv4 接口 Host + 私网 peer + 固定模型路由；账号、Key、console 仍本机。Origin 与扩展来源也限定同一个路径集合 |
| 配置 | `klee-api/app/config.mjs:12`、`:32` | 四个监听端口，LAN 默认 false；Codex 仅允许 executable 绝对路径；默认对话体 32 MiB。新集成应有严格解析，不能让请求提供 executable/host/工作目录 |
| 静态前端与重定向 | `klee-api/app/web.mjs:13`、`server.mjs` | 静态 SPA 白名单含 codex；三平台服务对 `/admin/<platform>` 有重定向表。新页面既要改 Vue 路由，也要改服务端白名单及跨端口重定向 |
| Codex 账号隔离 | `klee-api/Klee-codex-web/accounts.mjs:21`、`:36` | 本地 UUID 索引只含 uid/enabled；每账号 provider 与 home；legacy 原地兼容；重复身份不增加容量；运行中的账号不允许换登录 |
| Codex 缓存与公平性 | 同文件 `:41`、`:60`、`:134` | per-uid loading/cache/version；读取批次最多三账号；调度 busy 最少，再按 turns 最久未用。请求结束失效额度，旧读取不能重新放回缓存 |
| Codex 额度 | `klee-api/Klee-codex-web/quota.mjs:6`、`:15` | 仅按官方时长映射五小时/周；unknown 保持空；任一 Codex 窗口耗尽将整账号降为 no_credits。Antigravity 的分组额度不能复用这个整账号判定 |
| Codex 运行时安全 | `klee-api/Klee-codex-web/runtime.mjs:10`、`:13`、`:16`、`:40` | 环境清除 OPENAI_/CODEX_，独立 home；禁 shell/MCP/plugins/hooks/文档发现等；验证生效配置和安全模型目录。这是 Codex 的证据，不能证明 Antigravity 支持同样参数 |
| RPC 反向调用 | `klee-api/Klee-codex-web/rpc.mjs` | spawn 参数数组、windowsHide；有帧上限/超时；运行时发送的任意客户端方法统一拒绝。可借鉴原则，不复制私有协议 |
| 路由与用量 | `klee-api/app/codex-routes.mjs:15` | 控制器、超时、断开取消、实际账号归属、JSON/SSE 适配；使用 usageLog。文本版并非完整 Agent API 的现成模板 |
| 调用隐私 | `klee-api/app/gateway-usage.mjs`、`conversation.mjs` | 默认 stats，无明确上报的 token/积分为 null；content 是可选本地保留策略。Codex routes 当前只加元数据，不会自动复用普通 chat 的 conversation capture |
| 前端平台注册 | `frontend/src/types/index.ts:1`、`modules/session.ts:3` | Platform 表示有独立端口与 Key 的服务；AccountPlatform 再加 codex。新网关内平台应扩展工作区类型，而非凭空新增监听端口/浏览器 Key |
| 门户与导航 | `frontend/src/main.ts:13`、`views/PortalView.vue`、`components/WorkspaceSidebar.vue` | codex 单独页面；门户有硬编码四平台数组、数量、说明；侧栏用 workspacePlatforms，地址对 codex 特判 |
| 指南与测试窗 | `frontend/src/components/ApiGuide.vue`、`modules/guide.ts:8` | scope 目前只有 codex；统一使用 OpenAI chat 接口。Agent relay 需要自己的会话/事件指南，不应伪装成这个请求范例 |
| 额度/UI 可用性 | `frontend/src/modules/balance.ts`、`components/CodexQuotaSummary.vue`、`WorkspaceOverview.vue` | Codex 特判按窗口；通用逻辑按积分，签到汇总排除 codex。新平台需显式排除签到、展示分组窗口、按模型判断可用性 |
| 用量展示 | `frontend/src/modules/gateway-usage.ts`、`components/GatewayUsagePanel.vue` | platform 类型/筛选含 codex；两套平台筛选选项均硬编码。应增加 platform、账号内部 ID、group 与准确执行模式，保留旧日志兼容 |
| 启动与发布 | `scripts/manager.mjs:70`、`scripts/build-release.mjs:72` | manager 起三平台+gateway；Codex 懒加载无需第五个服务。发布目录白名单只含四 adapter 目录；新目录必须显式加白名单及许可证，不含原生登录状态 |

## 4. 推荐模块边界

建议新增 `klee-api/Klee-antigravity-web/`（目录名称是建议）与 `klee-api/app/antigravity-routes.mjs`，职责分别是：

- `runtime.mjs`：只负责发现官方运行时、版本/协议协商、受限启动、有效配置检查、取消和关闭。身份隔离能力应有明确检测结果。
- `provider.mjs`：把官方 Agent 会话/事件转换为内部 Agent 契约；声明实际 capability；严格参数验证；不向模型暴露任意本机路径/命令。
- `accounts.mjs`：不含 token 的本地账号索引，逐账号状态/启停、身份冲突检测、调度预留、generation 防旧结果覆盖。
- `quota.mjs`：只规范化真实上报的 plan、模型组与额度窗口，不固化套餐数值；模型到组关系来自真实目录/官方元数据。
- `antigravity-routes.mjs`：本机管理 API、经允许的执行路由、请求鉴权、用量归属、断开取消、HTTP/SSE 输出生命周期。

建议 storage 在 Gateway 数据根内独立命名空间；配置路径由服务端根据已验证 UUID 生成。profile/account 目录仅是文件组织，是否隔离登录必须另行证明。索引损坏保留原文件并 fail closed，不能覆盖后重新建立“看似空白”的池。

不建议此时抽取通用“所有平台 provider 框架”：官方契约尚未确认，先维持小而明确的 Antigravity 边界。也不修改 existing website/deploy；公共网站未来若显示新平台，只消费无凭据、经裁剪的状态，是单独产品改动。

## 5. 多账号与额度数据模型

账号的公共状态至少区分：本地 `uid`、已确认的 `identityFingerprint`、enabled、connected、plan（未知为 unknown）、authGeneration、runtimeAvailable、models、modelGroups、fetchedAt、各项 error。邮箱仅作为本机展示信息；不是唯一去重凭据，也不应出现在 LAN 模型目录。

额度形状应为 account → group → windows：每组有 groupId、真实模型集合、五小时/周等已确认窗口；每窗口保留 duration、used/remaining percent、resetAt、observedAt、source、status。若接口只提供一窗口，另一项为 null；未上报不推算成满额。所谓“5 小时/周”来自主研究的官方额度说明，实际数据缺失时仍保持未知。

模型目录、组映射和额度都应带同一账号授权 generation。旧账号授权返回的模型组即使模型名相同，也不得关联新账号授权的余额。收到 late callback/status 后先核对 uid + generation + pending login ID，再写回。

资格判定针对 `(uid, modelId, groupId, authGeneration)`：账号启用且身份已确认，模型确实属于账号可用目录，组映射可确认，相关窗口未耗尽/过期，运行时安全检查通过，且有执行槽位。组 A 耗尽只能屏蔽 A 的模型，组 B 仍可用；若上游明确限制整个账号，则屏蔽账号。UI 整体状态可显示部分可用，不能把一组耗尽翻成整账号无额度。

套餐 plan 只是显示与解释依据，不替代实际 entitlement/catalog。不同账号套餐、组重置、用量分别保存；不相加成统一“剩余百分比”或宣称不同账户可合并额度。没有官方计量时不从窗口百分比差估算单请求积分，也不把 SDK API Key 请求消耗记入订阅窗口。

### 身份隔离是前置门槛

主研究指出本地认证采用统一 securekeyring；因此更换 profile/home 或进程 cwd 未必改变认证槽。Codex 的 `CODEX_HOME` 模式不可直接移植。

将来获准验证后，需要证明：A 登录后 B 登录不会覆盖 A；两个会话并行读取真实身份各自一致；A logout 不影响 B；重启后身份不交换；状态与模型组不会跨账号；refresh/cancel 不会写回其他身份。只要一项失败，就标记 multiAccountIsolation=false，停止自动多账号派发。若官方没有支持的独立凭据域，先限制为一个本机身份；是否使用独立 OS 用户/受支持容器取决于官方机制及平台验证，不能在本轮承诺可行。

## 6. 公平调度、三并发与重试

执行入口统一经过 gateway 的同一 `requests.acquire()`；Agent 新端点必须显式纳入，避免“原三平台3 + Codex3 + Antigravity3”意外扩容。这个3是当前网关请求范围；现有独立三平台直连端点不使用该网关实例，不能宣传成整台机器所有入口的绝对全局3。

对于官方允许且身份隔离已证明的账户使用范围，候选先经过逐模型组资格筛选，再按账号 inFlight 最少、最久未分配排序；同步保留账号槽后才 await 上游，结束在 finally 幂等释放。建议初期每账号一个 Agent 回合，待协议确认独立会话后再允许更高值；总量始终≤3。账号 status/quota/login 等管理读取不消耗模型槽，但有独立的小型读取并发限制。

额度耗尽/限流的 cooldown 以账号+组为主要粒度，不能像全模型 cooldown 那样误伤其他有余额账号。同一真实账号的多个本地 profile 去重后只贡献一次资格，不增加容量。

默认一次请求仅提交一个真实上游回合。取消、超时、未知是否已生成、SSE 已发首帧、上游断线都不自动换号/重发。只有官方契约明确证明尚未创建执行且可安全重试时，再单独设计重试语义与用量归属。若 Agent 需要持续多轮 session，应固定在创建它的身份；不能下一轮因公平调度切到另一账号。

新分支不自动加入 existing auto-models；完整 Agent 会话不能与 raw model candidates 混用。未来若有合法模型 API，再专门定义 aliases/auto 资格、计量、取消和重试边界。

## 7. 本机管理、LAN 与主机执行安全

账号/登录/退出/启停/状态详细资料建议统一位于 `/api/antigravity/...`，沿用网关 Key 且仅回环。callback 使用官方允许机制、随机 state 和期限绑定；登录 URL 必须验证 https、官方域、无 userinfo；取消或过期的回调不落盘。浏览器不接收 token/refresh token/keyring 内容。

本机及 LAN 调用是用户希望研究的能力，不意味着当前官方 Agent 协议许可作为任意网络模型服务器。A 分支若允许远程完整 Agent 客户端，应明确传输真实 Agent 能力，保留官方要求的语义；首次默认仍回环，后续仅对经过确认的执行路径添加 LAN allowlist。B 分支当前不开放 `/antigravity/v1` 或向统一 `/v1` 注册 Antigravity 模型。

网络修改必须同时审查 `network.mjs` 的 peer/Host/path、LAN Origin、extension Origin、gateway 的鉴权位置与 acquire 路径表。绝不能只加 `/api/antigravity/*` 总前缀白名单，也不能因路径含 antigravity 就放行登录、账号或配置。LAN 客户端只有执行用的网关 Key，不获得账户凭据。当前 LAN 协议是 HTTP，部署范围沿用现有显式私网约束，不额外宣称端到端加密。

外部请求内容只作为模型/Agent 用户输入。运行时可接受的客户端方法必须是固定、审查过的实现；shell、fs、任意 HTTP、浏览器、MCP、插件、安装、host callback 不因上游文本或事件而执行。参数不接受任意 executable、env、工作目录、回调端口、tool handler 或本机路径。使用 spawn/execFile 的固定参数数组，避免 shell 拼接。

首版若仅计划文本输出，应同时满足官方 Agent 允许的受限模式和安全保证；不能只靠“不要使用工具”的 prompt。必须能从官方实际协商/有效配置证明主机工具不可执行，或将工具事件明确拒绝并结束，不批准任意执行。若官方完整 Agent 模式要求的能力与本轮文本、安全范围冲突，应停留于管理/研究状态，不能裁剪协议后宣称支持。

取消必须作用于当前 request/session，不重启共享 runtime 误杀其他回合；运行时崩溃、超大帧、未知反向方法、工具执行尝试、账号改变、客户端断开时，清理资源并产生脱敏错误。日志只保留结构化错误码，stderr、OAuth 原文、cookie、原始认证响应不进 UI 或 usage。

## 8. 前端与可观测性

建议 `/admin/antigravity` 独立工作区，含概况、账号、模型与模型组、额度、Agent 测试、接入指南、连接设置；文本/JSON/SSE 能力通过真实 capabilities 展示，不承诺图像、音频、工具调用或 reasoning 格式。无签到入口，不复用积分余额条冒充订阅窗口。

必须更新 session 的 workspacePlatforms/names、AccountPlatform、新独立 route、portal 硬编码列表与平台数量、sidebar 地址、服务端 SPA/跨端口跳转。内部 Key 仍属于 gateway；不为新工作区增加一份独立 Key，除非将来选择第五个服务。

逐账号卡片显示实际套餐、身份连接状态、每模型组窗口与重置、未知/刷新失败、重复身份、当前会话数。模型行显示来自几个合格真实身份，以及所属组；上游模型 IDs 原样来自目录。A 分支使用 Agent 名称/ID 与能力，只有 B 将来具备权限时才选择 Klee 命名规则，两个端的规范化要一起更新。

Agent 测试不复用当前只认 chat completions 的 ApiGuide scope；应展示真实 session/event/cancel 示例和占位 Key。复制示例不输出凭据。保持已有测试窗取消/成功上下文原则，未完成输出不加入成功历史。

usage 在现有日志中新增 platform 与 mode（agent/subscription 或 sdk/api-key）、稳定本地 account UID、model/group、request/session 标识、duration、success/canceled/failed。上游明确上报才记录 token；无值为 null。首版保持 stats 默认；如未来允许 content，严格复用现有 captureVersion/recordVersion、保留期和清除并发保护，不能绕过隐私设置。

## 9. 发布与运行管理

采用网关内懒加载方案时不修改 manager 的四服务拓扑，不新增监听端口。config 若加 antigravity 段，仅接受明确允许字段，并兼容旧配置；默认关闭执行能力。停止 gateway 时也关闭 Antigravity controllers/sessions/owned child processes；不能停止用户自行打开的官方 IDE。

`stageRelease` 需把新源码目录与 NOTICE/许可证纳入白名单；测试夹具同步更新。Windows/Linux/Docker 能力分别核实；官方桌面组件、securekeyring、回调和原生登录状态不能因 Node 可跨平台而推定跨平台可用。用户单独安装官方运行时的模式不应打包其登录文件或不明确许可的二进制。

发布清洁检查加入 Antigravity profiles、auth/keyring 导出、quota/model 私有快照、workspace/output/session、stderr/debug log 的诱饵文件。只打包应用源码和预构建前端，始终不复制 Gateway 数据树。既有四平台、未配置 Antigravity、运行时不存在时仍能启动现有服务。

## 10. 分阶段验证计划（本轮均未执行）

| 阶段 | 范围 | 完成条件与现成参考 |
| --- | --- | --- |
| 0：官方契约 | 独立研究 ACP/headless、认证/许可、SDK 差异、模型组窗口 | 明确采用哪条合法路线；列出实际协议与能力证据；未通过不写运行时集成代码 |
| 1：离线数据契约 | 新 quota/account 单测与纯夹具 | 账号 A/B 套餐与 reset 独立；A 组耗尽不影响 B 组；unknown 不伪造满额；重复身份不扩容；可参考 `codex-quota.test.mjs`、`codex-accounts.test.mjs` |
| 2：隔离与并发 | provider/runtimeFactory + fake Agent，mock 时钟和延迟 | 两身份互不替换、generation 防旧回填；logout/busy；最少 busy+轮转公平；不同模型筛选；参考 `codex-isolation.test.mjs`、`codex-accounts.test.mjs`、`codex-parallel.test.mjs` |
| 3：网关传输 | 使用临时 base、注入 provider、临时端口 | 混合现有模型+Codex+Agent 共3，第四无排队；JSON/SSE/背压/慢读/断线/timeout/崩溃均释放槽；实际账号与 mode 准确归属；参考 `gateway-parallel.test.mjs`、`codex-gateway.test.mjs` |
| 4：网络与攻击面 | 只用测试 Key、伪造接口/peer/Host | 默认无 LAN；LAN 只允许精确执行路由；所有 manage/status 仍403；invalid Key、public Origin、DNS rebinding Host、未知反向方法、工具/文件/命令注入拒绝；参考 `gateway-lan.test.mjs`、`extension-origin.test.mjs` |
| 5：前端 mock | 新独立离线 mock 浏览器脚本 | 门户/侧栏/直接刷新、账号与模型组窗口、unknown/expired/duplicate、禁用/取消、能力隐藏、两主题与390px布局、XSS文本渲染、无真实账号；参考 `check-codex-workspace.js`、`check-codex-pool.js` |
| 6：包与回归 | 临时 staging、源码完整性与配置兼容 | 新目录/许可进入包，private bait 不入包，平台缺运行时不拖垮全局；参考 `release.test.mjs`、`container.test.mjs`、manager/startup tests；实现后再运行 typecheck/build 与适当回归 |
| 7：官方真实验证 | 需用户另行授权启动/登录/实际调用 | 首先证明 securekeyring 两身份同时隔离，再做一回合文本、事件、取消；最后核对对应账号/组用量。必须 opt-in，不能普通测试自动读取本机认证；参考 `codex-protocol.test.mjs` 的环境变量开关惯例 |

本轮没有运行 `npm test`、构建、发布、启动器、官方 CLI、协议探测或浏览器脚本；这些命令可能启动子进程、监听端口或产生文件，与当前只做设计研究的范围不符。因此这里提供的是源码依据与待验证设计，不是功能验收通过声明。

## 11. 正式实现前的决策点

1. 采用完整 Agent relay，还是另一套独立 API Key 模型产品；当前 OAuth 原始模型代理方案不进入实施。
2. 官方是否提供可验证的独立身份域；没有则先单账号，不实现自动换号。
3. 官方真实返回哪些模型组、窗口、重置和 capability；缺失数据采用什么清晰的不可用/未知状态。
4. 受支持 Agent 协议是否能满足本轮主机工具禁止执行的安全要求；若不能，保留研究/管理能力。
5. 是否以及如何允许同一授权使用者经 LAN 调用完整 Agent；不能把共享 Key 解释为获准向他人共享订阅号池。

以上决策未落实前，可完成的下一步仍是完善协议/身份隔离证据与离线设计，而不是把新平台直接接到 Klee-C 的文本路由模板。
