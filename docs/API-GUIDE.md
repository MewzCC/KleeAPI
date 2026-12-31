# API 接入指南

## 管理登录

在项目根目录运行 `node scripts/set-admin-password.mjs`，按提示输入两次新密码，再重启 KleeAPI 网关和所有平台服务。首次启用和重置密码使用同一命令。管理员账号为 `admin`。未配置的实例沿用原有本机鉴权方式。妥善保护 `Gateway-Chat/data/Gateway/admin/` 目录，勿删除或分发。

启用后从本机打开 `/admin` 登录。管理接口需有效会话，原先要求 API Key 的接口仍需提供 Key。连续失败 5 次后暂停登录 60 秒。会话有效期 8 小时，退出登录会撤销当前会话，重启网关会撤销全部会话。模型调用继续通过原有 API Key 鉴权。请勿将本机管理入口通过明文 HTTP 暴露到公网。

管理接口按会话和服务分别限速，最多突发 120 次，之后每秒恢复 10 次，超过限制返回 HTTP 429。控制台要求搜索引擎不索引页面，并拦截 F12、常用调试快捷键及非编辑区域的右键菜单。浏览器菜单、代理和本机网络工具仍可查看请求，请使用可信设备。

## 接入模型

启动 KleeAPI 后，推荐从门户进入「统一网关」，只配置一个 URL 与网关 Key。工作台提供 Base URL 复制与快捷操作；「连接设置」管理服务 Key，「API 接入」生成可复制示例。各平台的「API 接入」用于直接调用对应平台。

本机控制台的 `POST /api/key/local` 支持在没有旧 Key 时直接设置自定义值：请求体 `{apiKey:"klee-自定义值"}`，成功返回 `{ok:true}`。报错后的可选「一键补填」发送 `{}`，返回 `{apiKey:当前值}`，只填入表单。此入口仅允许回环连接、已配置控制台 Origin、`Sec-Fetch-Site: same-origin/same-site` 和 `application/json` 请求；不供外部客户端调用，响应禁止缓存。原 `POST /api/key` 仍需当前 Key 鉴权。

在指南填写模型 ID、stream 和可选 max_tokens 后，点击「打开测试聊天」，也可在模型目录点击「用于 API 示例」直接带入模型。窗口显示实际 Base URL、模型与 Key 保存状态。点击「发送」会实际调用模型，可能消耗额度。测试窗口的对话历史保存在页面内存，经统一网关发出的测试消息遵循「记录与隐私」设置。关闭窗口会停止请求，切换模型或地址会清空上下文。复制接入配置时使用占位 Key，需要在客户端替换为自己的 Key。测试窗不执行模型返回的工具调用。

Trae 新版「官方登录」为每次授权生成独立的 EC P-256 设备密钥、设备号和 PKCE 会话。授权码交换时通过 `DeviceInfo` 提交公钥并建立绑定；私钥与令牌一起加密保存在本机账号库。后续令牌续期使用同一设备签名证明，签到查询、领取、复查和余额查询沿用账号绑定的设备。不会在领取时临时生成或轮换设备号。

旧版网页登录账号缺少这份绑定。签到被 `9074` 拒绝时，应重新使用「官方登录」授权该账号，再核对官方状态与到账；不能仅凭 `9074` 判定所有拒绝都是设备问题。`9004` / `9095` 表示设备已领取，不能代替当前账号的 `checked_in`。每个账号每轮最多领取一次，失败只影响该账号，其他账号继续。只有复查当前账号已签到才记为已确认；HTTP 200 或设备已签不会单独计为成功。

`POST /api/accounts/:uid/device` 是可选的本机设备同步，只能读取已确认登录同一账号的官方客户端。独立设备已绑定的账号不能用此操作覆盖成另一个设备，应重新官方登录更换绑定。旧 `checkin-device.json` 保留在本地，但不再读取或覆盖。旧 `/api/checkin/pool` 和 `/api/checkin/desktop` 入口仍兼容，`accountId` 只校验账号存在，不再指定全局设备。

设备授权协议参考 [TraeWorkAssistant](https://github.com/smart-open/TraeWorkAssistant) 的 OAuth/DeviceInfo/DeviceProof 实现，保留其 MIT 许可于 Trae 适配器目录。2026-12-08 实测已确认：先前临时号码方案未让尾号 134040 的账号领取成功（9074，余额 500 不变）。新版绑定授权的离线回归覆盖 PKCE、公钥注册、签名续期及账号设备隔离；真实多账号到账必须在重新授权后验证，尚不能宣称已经成功。

## 签到管理接口

WorkBuddy、Trae、Qoder 的按需授权续期阈值为剩余有效期 `< 5 × 24 小时`，复用现有刷新接口并持久化轮换后的凭据；同一账号的在途刷新合并，不切换当前账号。Qoder 同时检查 `deviceExpiresAt`。未配置新增定时任务，空闲服务不主动刷新。平台返回的新令牌若本身短于 5 天，会在本次服务运行期间复用到剩余 5 分钟以内，避免连续刷新。缺失或无效的刷新令牌仍需用户重新授权。账号的 `expiresAt` 是访问令牌到期时间，不是订阅到期时间。

网关和各平台均提供受对应服务 Key 保护的 `GET /api/checkin`（只查询）与 `POST /api/checkin`（领取）。网关查询聚合三个平台；各平台的失败单独放在 `platforms[].error`，其他成功结果仍返回。网关总等待上限为 110 秒，超时后应先查询状态核对，避免重复领取。

批量领取与状态查询按账号异步并发执行，每个平台最多同时处理 3 个账号，网关同时请求三个平台。每个账号内部仍按查询、领取、复查的顺序执行，结果按原账号顺序返回；单账号失败不影响其他账号。批次结束前保持重复提交保护，重叠领取请求返回 409。

| 领取目标 | 网关请求体 | 单平台请求体 |
| --- | --- | --- |
| 全部账号 | `{"all":true}` | `{"all":true}` |
| 某平台全部账号 | `{"all":true,"platform":"trae"}` | 使用对应平台接口 |
| 指定账号 | `{"platform":"trae","uid":"ACCOUNT_UID"}` | `{"uid":"ACCOUNT_UID"}` |
| 当前账号 | 不提供此目标 | `{}` 或 `{"all":false}` |

指定 UID 不改变当前账号。返回的 `accounts[]` 按 `platform + uid` 区分；只有 `claimed` 或 `already` 表示已确认签到，`failed`、`pending`、`unknown` 不计为成功。可处理的异常携带 `errorCode` 和 `hint`，例如 `trae_9074`。前端批量结果替换对应平台的完整列表，单账号结果只更新该账号，成功重试会清除旧的错误提示。

## 地址和认证

平台号池与网关状态快照中的账号额度字段包含 `remaining`、`limit`、`used` 和 `unit`。未知字段返回 `null`，无限额度通过 `unlimited:true` 表示；界面只使用有效总额度计算余额比例，额度刷新失败时清除本次不可确认的额度字段。

| 平台 | 默认 Base URL | 完整对话地址 |
| --- | --- | --- |
| 统一网关（推荐） | `http://127.0.0.1:18887/v1` | `http://127.0.0.1:18887/v1/chat/completions` |
| WorkBuddy | `http://127.0.0.1:18791/v1` | `http://127.0.0.1:18791/v1/chat/completions` |
| Trae | `http://127.0.0.1:17864/v1` | `http://127.0.0.1:17864/v1/chat/completions` |
| Qoder | `http://127.0.0.1:17865/v1` | `http://127.0.0.1:17865/v1/chat/completions` |

端口可在 `klee-config.json` 中修改，修改后重新启动；页面指南显示实际配置。同一平台的国内版和国际版使用同一接入地址，通过管理页的当前账号决定调用区域。

客户端选择 **OpenAI / Chat Completions** 类型。要求 Base URL 的客户端填写以 `/v1` 结尾的地址；要求完整请求地址的客户端填写 `/v1/chat/completions`，避免重复拼接路径。以上回环地址供同一台电脑上的客户端使用。

### 局域网客户端

在 `klee-config.json` 的现有 `gateway` 对象中设置 `"lanAccess": true`，然后重启服务；不配置时仍只监听本机。开启后统一网关监听 IPv4 全部网卡，接受来自私有 IPv4 网络、Host 为本机局域网 IP 的模型 API 请求。其他平台与登录回调继续监听本机。

在本机「统一网关 → 连接设置」复制局域网 Base URL，例如 `http://192.168.1.100:18887/v1`，局域网客户端填写该地址及同一个网关 API Key。支持 `GET /v1/models`、`POST /v1/chat/completions`（含流式）和 `POST /v1/images/generations`。客户端不能填写它自己的 `127.0.0.1`。

局域网不能访问控制台、账号、登录、调用记录或密钥管理接口。浏览器调用模型 API 时允许来自私有 IPv4 地址或 localhost 的 HTTP/HTTPS Origin，仍需 Bearer Key；任意公网网站 Origin 不会获准。若系统防火墙开启，需允许当前网关 TCP 端口的本地子网入站；无需开放各平台端口。IP 地址变化后重启服务并重新复制地址，路由器的访客网络或客户端隔离也可能阻止设备互访。

### 浏览器扩展

网关和单平台的模型接口接受 Chrome／Edge 的 `chrome-extension://扩展ID` 与 Firefox 的 `moz-extension://扩展UUID` 来源，支持 OPTIONS 预检和携带 Authorization 的调用。无需开启局域网模式即可由本机扩展访问；从其他电脑访问网关时仍需开启局域网模式。扩展需配置正确的 Base URL 和 API Key，并取得浏览器对该服务地址的主机访问权限。扩展来源仅对模型接口放行，不能通过该来源读取或修改账号、登录和密钥；无效扩展 ID、`null` 及任意公网网站来源仍会被拒绝。

网关使用独立网关 Key，调用客户端无需配置三个平台的 Key。平台直连仍使用对应平台 Key。请求头认证方式一致：

```http
Authorization: Bearer klee-YOUR_API_KEY
Content-Type: application/json
```

Key 在对应平台管理页的原输入框中保存，格式为 `klee-<自定义Key>`，不会追加平台名或其他尾缀；总长 8–256 位 ASCII 字符，不能包含空格。输入框旁的「复制 Key」只复制当前平台已保存的完整密钥。编辑但未保存的值不会用于请求。更换后旧 Key 立即失效。

旧版本中缺少 `klee-` 前缀的 Key，会在下一次成功启动时补齐；已有 `klee` 但缺少连字符时只补上 `-`。加前缀后超过 256 位的旧 Key 会重新生成。请从管理页复制更新后的 Key，并同步更新已接入的客户端。示例中的 `klee-YOUR_API_KEY` 是占位符。

## 网关调用记录

进入「统一网关 → 调用统计」查看趋势、模型排行和单次调用详情。调用统计最多保留最近 2000 条，统计范围和调用列表使用相同筛选条件。

默认「只记统计」。选择「保存原文」后，新调用会在本机 `Gateway-Chat/data/Gateway/usage-content/` 保存请求消息和模型回复。列表只返回元数据和 `hasConversation`，正文按需读取。请求和回复各最多保留 16,384 个字符，支持流式回复、思考内容和工具调用。图片及音频使用占位文字，截断或未正常完成的回复会明确标记。对话文件仅保存在本机，不包含 HTTP 鉴权头。

记录与隐私接口均需要网关 Key。修改保存方式只影响后续调用，保留期限适用于已有统计和原文。设置有限期限后，超过期限的记录与对话文件会立即清理。`0` 表示不限天数，仍受 2000 条上限约束。设置保存在 `Gateway-Chat/data/Gateway/usage-settings.json`。

| 操作 | 请求 |
| --- | --- |
| 读取记录及设置 | `GET /api/gateway/usage`，返回 `records`、`limit`、`settings`、`storedConversations` 和 `warning` |
| 修改设置 | `PATCH /api/gateway/usage/settings`，可设置 `mode` 为 `stats` 或 `content`，`retentionDays` 为 `0`、`7`、`30` 或 `90` |
| 读取详情 | `GET /api/gateway/usage/:id` |
| 删除单条记录和原文 | `DELETE /api/gateway/usage/:id` |
| 清空全部统计和原文 | `DELETE /api/gateway/usage`，保留当前设置 |

积分只统计对话响应明确上报的消耗值，包括 Trae/Solo 结束帧、独立元数据帧及嵌套 `usage` 中的单次积分。明确上报的零值计入覆盖率，积分缺失显示「暂无数据」，不代表没有扣费。不同平台和地区的积分分别累计；Token 不能直接换算为积分，历史缺失记录不能准确补算。

网关使用调用前后的余额快照估算积分。若号池在最近 2 秒内刚核验了该账号的额度且结果仍有效，直接复用为调用前快照，否则尝试单独读取。可选的估算查询遇到查询名额已满或账号正在预刷新时会跳过，平台明确上报的用量仍照常记录。调用完成后，下一次请求需要重新核验额度。缺少上报积分且前后快照均有效时，以余额减少量生成 `estimatedCredits`，并在 `creditEstimate` 中保留 `balanceBefore`、`balanceAfter`、`unit` 和 `measuredAt`。模型响应的扩展计量位于 `usage.klee_credit_estimate`，其字段为 `amount`、`balance_before`、`balance_after`、`unit`、`measured_at`。估算不会写入官方 `credits` 字段，页面单独汇总并标注「估算」；平台明确上报值（含零）优先。余额探测每次最多等待 3 秒，失败不影响模型响应；余额反增、总额度或单位变化、无限额度不生成估算。估算为零仅表示当时未观察到余额减少，可能受平台记账延迟、签到奖励及其他客户端使用影响。历史调用不回填。

## 自定义渠道

在本机控制台左侧选择「自定义渠道」→「添加渠道」。填写名称、OpenAI 兼容 Base URL 和每行一个的 API Key。每站支持 1–20 个 Key。仅支持解析到公网 IPv4 的 HTTPS 域名，不跟随重定向。根地址自动补 `/v1`，其他路径按填写值使用。更换地址须移除旧 Key 并重新录入。

1. 保存时按新增 Key 分别请求 `GET {BaseURL}/models`。点击「拉取模型」重新查询启用的 Key。刷新失败保留上次列表，鉴权或欠费异常可能暂停调度。列表反映上游声明的权限，实际调用仍可能受限。
2. 在「管理密钥与映射」筛选并勾选模型。例如把 `vendor/Original` 映射为 `Shared`，客户端使用 `Klee/Shared`，上游仍收到原名。不提供列表的站点可手动补充模型，手动条目适用于该站所有 Key。
3. 确认后打开「参与网关调度」并保存。新站点默认停用。启用后，同名模型的调用、检测和自动切换可能将对话发往该站并消耗额度。统一网关模型目录可将「自定义渠道」设为全局或单模型主路由。自定义站点间按优先级升序、同级轮转，独立限制每个 Key 的并发。首个有效输出后不再切换。
4. 客户端继续使用网关地址和网关 Key。网关将聊天及兼容的 Responses 请求转到上游 `POST {BaseURL}/chat/completions`。此渠道未接入独立生图、视频、向量和重排接口。余额未知，不参加平台签到。

本机管理接口 `/api/gateway/channels` 使用网关鉴权。GET 返回脱敏列表，POST 使用 `action` 字段指定 `save`、`refresh` 或 `delete`。更新已有渠道须提交最新的 `id` 和 `version`。密钥随渠道配置加密保存在 `Gateway-Chat/data/Custom`。请勿分享该目录。

## 获取模型 ID

先在平台账号管理中登录并启用账号，再用统一网关 Key 接入。正常调用无需预先检测账号或模型，沿用原有网关调度和转发路径。模型发现接口为：

```http
GET /v1/models
Authorization: Bearer klee-YOUR_API_KEY
```

统一网关的模型启用开关仅控制 `/v1/models` 暴露哪些模型；不会在普通调用前插入检测、按检测结果挑选账号，或因一次调用失败自动改变开关。已知完整模型 ID 的调用仍按原网关逻辑处理，包括既有的账号资格、并发和自动模型切换规则。未检测模型可以直接调用；上游失败仍如实返回，不冒充检测未通过。

管理端保留全部、可用、失败、已启用和未检测筛选。这里的检测使用当前请求携带的网关 Key，向本机 `/v1/chat/completions` 发起一次正常请求，由网关自己选择账号；同一个网关请求可能切换账号、地区和平台，每次上游尝试都可能消耗额度。WorkBuddy 国内版和国际版独立参与选择，任一来源完整返回有效文本即通过并停止。Codex 生图使用一次 `/v1/images/generations`。一次全量检测的次数按模型数计，不按账号数增加。检测消耗上游额度，确认框显示模型和生图次数；只手动触发，不周期性探测。检测记录不证明所有长上下文和工具能力。

手动检测通过会启用该模型。旧版单来源失败记录遇到多个可调度来源或失败后新增来源时，状态恢复为未检测，保留手动停用。检测最终失败会停止在 `/v1/models` 中发布该模型，可重新手动检测恢复。除此之外，普通对话的成功、失败、取消及流式中断均不更新检测状态或启用状态。手动停用也不会被普通调用成功改回。检测只是管理操作，不参与正常推理流程。Trae 的 BYOK 自定义项、模板和嵌套网关 ID 不作为平台原生模型发布。

每个模型的「操作」列横向提供「检测此模型 / 重新检测」「复制 ID」和「使用」。支持跨页勾选、当前页全选、「全选筛选结果」和「检测所选」，搜索或筛选后保留选择并提示筛选外的数量。已有任务时可追加所选模型，复用最多两个检测名额，跳过已排队的模型；全部重复返回 409。停止检测取消正在执行和排队的检测请求。检测的首个有效输出等待上限为 30 秒，开始输出后取消此检测计时；该计时不加入普通调用路径。

以下管理接口使用本机网关 Key，并沿用本机管理访问限制：

| 操作 | 请求 |
| --- | --- |
| 查询手动网关检测结果与进度 | `GET /api/gateway/model-health` |
| 检测全部当前模型 | `POST /api/gateway/model-health/tests`，请求体 `{}` |
| 检测指定模型 | 同上，请求体 `{"modelIds":["Klee/example"]}` |
| 停止当前检测 | `DELETE /api/gateway/model-health/tests` |
| 控制模型目录展示 | `PATCH /api/gateway/model-health/{URL编码后的规范模型ID}`，请求体 `{"enabled":false}` |
| 设置全局主路由平台 | `PATCH /api/gateway/model-health`，请求体 `{"defaultPlatform":"trae"}`，恢复自动用 `{"defaultPlatform":null}` |
| 设置单模型主路由平台 | `PATCH /api/gateway/model-health/Klee%2Fexample`，请求体 `{"primaryPlatform":"trae"}`，恢复跟随全局用 `{"primaryPlatform":null}` |

选择 WorkBuddy 后可指定优先版本。全局请求体用 `{"defaultPlatform":"workbuddy","defaultRegion":"global"}`，单模型用 `{"primaryPlatform":"workbuddy","primaryRegion":"cn"}`。`cn` 表示国内版，`global` 表示国际版，省略时优先国内版。区域偏好只影响 WorkBuddy。若所选版本暂不可用，仍可尝试另一版本及其他平台的同名模型。

统一网关按上游完整 ID 精确合并同名模型，区分大小写，保留名称内部的 `/`。例如两个地区及不同平台的 `vendor/demo` 都对应 `Klee/vendor/demo`。平台直连仍用原始 ID。对外目录统一标记 `owned_by: klee`，来源、可用账号数和路由偏好仅在管理端 `/api/gateway/status` 中提供。模型请求限流返回 `klee_rate_limited`，发送首帧前使用 HTTP 429，客户端可根据 Retry-After 决定重试时机。已开始输出的请求通过流内错误报告失败。

「统一网关 → 模型目录」顶部可一键选择全局主路由平台。`GET /api/gateway/model-health` 返回可选渠道 `routingPlatforms` 和全局设置 `defaultPlatform`。模型行的 `primaryPlatform` 表示单独设置，为 `null` 时跟随全局。全局偏好同样适用于新增模型，不受筛选、勾选或分页影响。也可以在本机用网关 Key 调用上表接口。单模型可选值限于该模型的来源（`workbuddy`、`trae`、`qoder`、`codex`）。设置立即生效。自动模式优先在前三个平台的可调度账号间轮转，无可用账号时使用同名 Codex 模型。指定主平台时优先选该平台，无可用账号时按自动模式选择。统一入口可在首个有效输出前切换到同名 Codex 模型或从 Codex 切回其他平台。`/codex/v1` 始终只访问 Codex。

新检测结果、启停开关和路由偏好保存在 `Gateway-Chat/data/Gateway/klee-model-health.json`。升级后旧模型组和检测文件不再加载，原文件保留。请刷新客户端目录，重新创建自动组并更新别名目标。普通调用不改变检测结果。

业务别名可在 `klee-config.json` 的 `gateway.aliases` 中设置，例如 `{"my-model":["Klee/example"]}`。替换为实际的非 Codex 候选并重启。别名不能占用网关或平台保留前缀。无歧义的单平台单区域裸名仍可调用，目录不重复列出。

网关按账号验证通用余额或明确无限额度；未确认用途的专属资源包不计为所有模型通用的额度。额度未知、零余额、账号失效或停用时跳过。使用完整的 `Klee/…` 模型 ID 调用时，网关向平台号池传入原始模型 ID。平台可根据 5 分钟内的有效目录跳过不支持该模型的账号，减少无关额度查询。首次读取、目录过期或手动强制刷新时仍会查询目录。定向查询的部分结果只用于对应模型，完整模型目录和自动模型组仍使用完整号池。最终资格由平台在派发前再次检查。

`poolQueryConcurrency` 默认 10（1–64），分别限制每个平台的号池查询。后台与前台共用名额，同一账号的在途查询会合并。后台按 `poolRefreshIntervalSeconds` 检查缓存，默认间隔 15 秒，设为 0 可关闭。额度有效期 60 秒、目录有效期 5 分钟，默认在剩余 15 秒内预刷新。收到 HTTP 429 后，该平台对应区域的号池查询至少暂停 60 秒。上游指定更长的 `Retry-After` 时按上游要求等待。其他平台、区域独立运行。

文本请求默认不限本地并发。在 `klee-config.json` 顶层设置 `chatConcurrency` 后重启网关及平台服务。该项须为非负安全整数，省略或设为 `0` 表示不限，正整数同时指定网关文本总并发上限和平台号池每个账号的上限。网关超限时立即返回 HTTP 429 `concurrency_limit`，不进入等待队列。Codex 生图独立使用 `codex.imageConcurrency` 配置的名额，默认 1000，`0` 表示不设本地上限，达到上限返回 429 `image_concurrency_limit`。名额从读取请求到响应结束持续占用，成功、失败、超时或取消后释放。单条请求仍受五分钟上限约束；客户端断开会取消对应上游请求。管理和模型目录读取不占用模型名额。

`Klee/…` 模型遇到 502 等上游服务错误、渠道拒绝、限流或首个有效输出超时时，优先尝试尚未使用的平台和地区。普通号池最多尝试 3 个账号，若平台与地区组合超过 3 个，尝试上限随组合数增加，最多 20 次。原生 GPT 号池另有账号切换限制。失败账号在该模型下暂时降低优先级 30 秒。多来源请求会为后续尝试预留时间。正文、推理或工具调用开始后不再切换，取消和请求参数错误不重试。静态别名仍只对明确可重试的拒绝切换账号。客户端自身的超时若短于网关上限，会先取消生成。并行请求重叠时，平台总余额差无法准确归属于单条请求，因此不生成余额差额估算；上游明确返回的积分与 Token 用量仍会记录。

## 自动模型组

在统一网关「自动模型」新建组，例如 `auto/coding`，从真实模型目录选择候选并按优先级排序。组和候选可独立停用。保存后立即出现在 `/v1/models`，客户端将 `model` 固定为该组 ID 即可。请求使用开始时的配置快照，修改只影响新请求。

切换时，网关把当前请求中的完整 `messages` 和工具定义交给下一个候选，包括历史消息、工具调用和工具结果。客户端在每一轮都要发送希望模型看到的历史。各平台会按自身协议适配这些输入，原平台的会话 ID、缓存和内部状态无法迁移。新候选仍受自身模型的上下文容量和平台接入权限限制。

Trae CN 的 `deepseek-v4.1-flash-1214` 默认使用 v5 远程分组，设置 `TRAE_PREFER_V3=1` 并重启可切回 Agent v3。其他已适配 v5 的模型见 [routes.mjs](../klee-api/Klee-trae-web/routes.mjs)。设置 `TRAE_V5_DISABLE=1` 后，1214 使用 v3，其他模型使用 SOLO；同时禁用 `TRAE_AGENT_V3_DISABLE=1` 时全部使用 SOLO。若上游返回 1005 且附带套餐编号，内部记录 `trae_1005`。没有可用同名来源时返回 HTTP 403 `klee_model_unavailable`。原生通道支持文本、历史和客户端函数工具，按请求重放历史，不执行本地工具。暂不支持图片上传，不能保证采样与输出长度参数生效。

原生 Agent v3 收到明确的 `4011`，且没有 Retry-After、正文、推理或工具输出时，同账号换会话重试一次。v5 不做此重试。原生通道最终限流优先遵循 Retry-After，缺失时默认冷却 60 秒。已有更长的账号冷却不会缩短。

Trae 旧 SOLO 对话接口返回 `4011` 时，[官方错误码说明](https://docs.trae.cn/ide_error-codes)将其归为当日 AI 问答用量达到上限。积分余额不代表此接口仍有问答次数。KleeAPI 优先采用上游 `Retry-After`，缺失时按北京时间次日零点安排下次重试，实际恢复时间由上游决定。同账号同协议的冷却跨模型、跨重启生效，旧版冷却记录按 SOLO 读取，保留余额和登录状态。统一网关在输出前尝试其他可用账号、同名渠道或自动组候选。没有可用替代来源时，接口返回 HTTP 429、错误码 `klee_rate_limited` 和以秒为单位的 `Retry-After`。已开始输出的请求通过流事件报告错误，不会重发。Trae 直连使用当前账号，也遵守冷却时间。

HTTP 200 事件流与非 2xx JSON 响应均按结构化错误码判断。普通 HTTP 403 或消息中出现的数字不会触发 4011 冷却。跨日后再次收到 4011 时重新计算冷却，零点不保证恢复。账号冷却截止时间保存在本机。`/api/gateway/status` 和 Trae 的 `/api/pool` 通过账号字段 `cooldowns` 分别报告 `solo`、`v3`、`v5` 的冷却截止时间（Unix 毫秒）。仅在该账号的全部已列出模型都受限时提供 `cooldownUntil`，取最早到期时间。

Qoder 返回资源限制 `10605` 时，网关将同一地区的该模型冷却 30 秒，并尝试其他可用候选。冷却期间没有其他可用来源时，直接请求该模型会收到 HTTP 429 和 `Retry-After`。WorkBuddy 返回渠道拒绝 `11128` 时，统一网关会显示具体原因，自动模型组可继续切换。国际版对话要求完整的 `X-Conversation-ID`、`X-Conversation-Request-ID` 和 `X-Conversation-Message-ID`；适配器会为每次独立调用生成这些标识，避免缺失会话元数据导致全部模型报 `11128`。升级后重启本地服务，再重新检测此前失败的模型；此类错误不代表账号失效，不应据此清空账号或重复登录。

网关先按配置优先级轮转尚未尝试的模型，再考虑已经失败模型的其他账号，避免在第一个模型的多个账号上耗尽尝试机会；账号仍沿用轮次选择和单账号并发限制。忙碌或冷却的候选不会阻挡其他空闲候选。只有尚未向客户端输出时才尝试下一个候选。限流、不可用、上游认证/权限/模型错误、网络和服务端错误可切换；客户端网关 Key 错误、请求参数错误或取消立即停止。HTTP 200 仍会校验有效生成内容、拒绝说明或工具调用，空的错误响应不会被当作成功。流式已开始输出后若中断，返回流错误，不混入其他模型的输出。

自动模型默认等待首个有效输出上限 30 秒，包含元数据查询和切换的路由总等待上限 120 秒，最多尝试 20 次，失败冷却 30 秒。高级设置允许调整。等待时长还会根据剩余总时间和待尝试模型数量缩短，给后续模型保留机会。默认允许首个有效输出前超时切换，可关闭。超时不代表上游未生成，切换可能造成额外消耗。多个失败候选串行尝试，不额外发送预探测请求。

所有文本对话在首个有效输出后取消固定总时限，改为连续 300 秒无新输出才超时。正文、思考、拒答或工具调用片段均刷新计时，角色帧、用量统计和心跳不刷新。开始生成后不换号、不拼接其他来源。单独返回有效工具调用仍算成功。收到客户端取消后停止上游请求。

统一网关收到空回复或工具参数校验失败时，共享首次请求之外最多 3 次重试的预算，仍受等待时间、自动组尝试上限和账号可用性限制。工具调用按调用 ID 和索引分别合并增量参数与累积快照，校验函数名和 JSON 对象参数并确认流正常结束后再发送。正文与思考继续实时输出。仅收到工具分片时可以换源，仅输出思考时优先在原来源重试。已发送正文、拒答、工具调用或原生 Responses 事件后不重放。客户端应等待成功结束后再执行工具。

文本接口的响应头 `X-Request-ID` 对应调用详情中的请求 ID 和记录字段 `requestId`。同一次请求的不同路由尝试共用这个 ID，记录 ID 仍独立。用 `toolRetries` 查看工具重试次数，`stages[].toolSent` 标识工具发送阶段。`stages[].toolIssue` 区分参数拼接后无效（`invalid_arguments`）、标识冲突（`identity_conflict`）、缺少名称或调用（`missing_name`、`missing_call`）、超出限制（`limit`）、上游标记截断（`upstream_truncated`）和流提前中断（`stream_interrupted`）。这些字段不保存工具参数。

建议每个会话使用独立的 `X-Session-Id` 或 `X-Conversation-Id` 请求头。没有显式会话标识时，网关可通过首条用户消息摘要为包含历史的后续请求选择上次成功的上游。相同开场白可能匹配到同一来源。映射仅在内存中保留 30 分钟，最多 4096 条。不可用或满载时仍可切换。多个可用账号或平台中，首个来源通常最多等待 30 秒，剩余时间按候选数量分配。自动组使用组内设置。

统一网关在等待首次输出和持续生成期间每 15 秒发送一条 SSE 注释心跳，客户端应忽略以 `:` 开头的行。非流式客户端仍接收完整 JSON，内置平台通过内部流报告生成进度。仅返回最终 JSON 的上游无法提前报告进度。客户端和外部代理有独立的等待限制，长时间生成建议使用 `stream=true`。

在「调用统计 → 调用详情 → 调用信息」查看分阶段耗时。记录字段 `routeMs` 为路由准备时间，`emptyRetries` 为空回复重试次数，`stages` 按尝试记录可获得的选账号耗时、响应头到达时间、首次有效输出时间、耗时、帧数与错误码。各时间单位为毫秒，响应头和首次输出均从该次发送起算，不相加。诊断字段不记录密钥、会话标识、对话内容或工具参数。原有对话原文保存设置独立生效。

开始输出后若发生故障，检查 Chat 流中的 `error` 或 Responses 的 `response.failed`，不能只看已发送的 HTTP 200。调用记录中 `upstream_idle_timeout` 表示输出停滞，`empty_model_answer` 或 `codex_empty_response` 表示缺少可用答案。499 记录的 `disconnectSource`、`outputStarted`、`lastOutputAgoMs` 分别表示网关观察到的中止位置、是否已收到有效输出和距最后有效输出的毫秒数。下游可能是代理或客户端，断开位置不能单独证明是谁发起了取消。

管理接口均使用网关 Bearer Key 鉴权：

| 操作 | 地址 | 说明 |
| --- | --- | --- |
| GET | `/api/gateway/auto-models` | 返回 `{groups,warning,models}`，包含真实目录与候选健康状态 |
| POST | `/api/gateway/auto-models` | 新建配置，成功返回 201 和最新快照 |
| PATCH | `/api/gateway/auto-models/:encodedId` | 更新配置，ID 创建后固定 |
| DELETE | `/api/gateway/auto-models/:encodedId` | 删除配置，不中断已经开始的请求 |

路径中的 ID 需完整 URL 编码，例如 `auto/coding` 写为 `auto%2Fcoding`。组字段为 `id`、`name`、`enabled`、`targets:[{model,enabled}]`、`attemptTimeoutMs`、`totalTimeoutMs`、`maxAttempts`、`cooldownMs`、`retryOnTimeout`；PATCH 可部分更新。`attemptTimeoutMs` 是每个候选等待有效输出的上限，`totalTimeoutMs` 是整组选择可用模型的等待预算。运行时健康字段只读，不能随配置提交。

配置仅保存在本机 `Gateway-Chat/data/Gateway/klee-auto-models.json`，最多 50 组、每组 20 个真实模型；不允许嵌套自动组。配置文件损坏时显示告警并禁止覆盖原文件。冷却和最近成功/失败状态保存在进程内存，重启后重新判断。

调用统计保留请求组 ID、最终真实模型和 `routeAttempts` 切换路径。主记录用量对应最后一次尝试，各次尝试的上报用量在详情中分别展示，缺失值为未知。全部候选失败或尝试次数耗尽返回 503 `auto_models_exhausted`，并附上已尝试项。路由总等待时间耗尽返回 504。流式输出开始后，上游若中断，客户端会收到对应的流式错误。

## 对话参数

聊天请求体上限默认是 32 MiB，按整份 JSON 的 UTF-8 字节数计算，包括历史消息、工具定义和内联附件。需要调大时，在 `klee-config.json` 顶层设置 `"chatRequestMaxMiB": 64`，保留原有配置，然后重启 KleeAPI。允许 1–128 的整数，适用于统一网关和平台直连的 `/v1/chat/completions` 与 `/v1/responses`。超出上限返回 HTTP 413 `body_too_large`。模型的上下文容量由上游决定。

```json
{
  "model": "MODEL_ID_FROM_CATALOG",
  "messages": [
    { "role": "user", "content": "Hello" }
  ],
  "stream": false,
  "max_tokens": 512
}
```

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `model` | string，必填 | 当前账号模型目录中的非空模型 ID。 |
| `messages` | array，必填 | 非空消息数组，每条消息包含 `role` 和相应 `content`；多轮对话按顺序提交历史消息。 |
| `stream` | boolean，可选 | `true` 返回 SSE；不传或 `false` 返回完整 JSON。 |
| `max_tokens` | integer，可选 | 请求输出上限，实际限制由平台和模型决定。 |
| `max_completion_tokens` | integer，可选 | Qoder 优先采用此值，其次采用 `max_tokens`；其他平台按上游能力处理。 |
| `reasoning_effort` | string，可选 | Qoder 支持映射；`none` 在支持思考开关的模型上请求关闭思考，是否生效取决于模型配置。 |
| `tools` / `tool_choice` | array / string 或 object，可选 | 工具调用能力取决于平台和模型；客户端负责执行工具并回传结果。 |
| `temperature` / `top_p` | number，可选 | WorkBuddy、Trae 随请求转交上游；Qoder 当前未映射这两个字段，不能用于控制 Qoder 采样。 |

扩展字段是否生效以对应适配器和上游模型为准。Qoder 图片消息要求模型具备视觉能力，图片通过 `data:` URL 内联。

## Responses 接口（所有对话模型）

统一网关 `POST /v1/responses` 支持 WorkBuddy、Trae、Qoder、ChatGPT/Codex 的全部对话模型，也支持现有自动模型组、业务别名和无歧义裸模型名。WorkBuddy、Trae、Qoder 的平台直连端口同样提供 `/v1/responses`，沿用各自 API Key 和当前选中账号。`/codex/v1/responses` 仍只接入 ChatGPT/Codex。生图模型继续使用 `/v1/images/generations`。

两种协议共用原有账号调度、自动切换、并发限制及调用统计，不额外调用模型。Responses 不会增加上游模型本身没有的工具、视觉或推理能力。

```json
{
  "model": "Klee/目录中的模型名",
  "input": "你好，请介绍你自己",
  "stream": true,
  "store": false,
  "max_output_tokens": 512
}
```

`input` 可为文本或完整历史数组，支持 `instructions`、消息、内联图片、`function_call`、`function_call_output` 及可见推理摘要。函数工具由客户端执行，下一轮把原始 `input`、上次 `output` 和对应工具结果一起提交。仅支持无状态调用，`previous_response_id`、`store=true` 和后台任务会返回 400。

Codex CLI 和其他兼容客户端使用以 `/v1` 结尾的 Base URL，并将协议设为 `responses`。网关接受 `client_metadata` 和字符串映射形式的 `metadata`，不会把这些标识转发给模型。Codex 原生渠道支持 `prompt_cache_key` 和加密推理。其他渠道忽略缓存键和 `include` 中的 `reasoning.encrypted_content`，不生成加密推理内容，也不接受带加密内容的历史记录。

网关会把 `namespace` 下的函数转换成独立函数，返回工具调用时恢复原始名称和命名空间。网关不执行服务端搜索。如果客户端同时声明本地函数与可选的 `web_search`，且 `tool_choice` 省略或为 `auto`、`none`，网关仅提供本地函数。单独声明或强制使用搜索仍返回 400。

通过统一网关或 WorkBuddy 直连调用 `/v1/responses` 时，WorkBuddy 适配器会把开头连续的纯文本 `instructions`、`developer` 和 `system` 指令按原顺序接在默认系统提示之后，合成一条系统消息，以兼容 Codex 的多段指令。后续消息、附件和工具结果保持原有边界。此处理不适用于 `/v1/chat/completions` 或其他平台，也不会在收到 `11128` 后删减上下文重发。

非 Codex 模型的 `max_output_tokens` 转为 `max_tokens`，`reasoning.effort` 转为 `reasoning_effort`，`text.format` 转为 Chat 的 `response_format`。`reasoning` 及其可选字段允许 `null`，旧版 `generate_summary` 转为 `summary`；两者非空且值不一致时返回 400。其他已支持参数按平台能力处理。Codex 兼容接收 `max_output_tokens`，但不向 ChatGPT 上游传递该上限，详见下方说明。流式响应使用 `response.*` 事件：正常完成为 `response.completed`，达到输出上限为 `response.incomplete`，已输出后的失败为 `response.failed`。开始有效输出后不跨模型重试，避免拼接不同模型的结果。

非 Codex Responses 请求在入口校验失败时也会记入有界调用统计，`stage=request_validation`、`attempts=0` 表示未调用上游；诊断仅保留错误原因、推理字段名及类型，不保存参数值或对话原文。普通文本回复中的空旧版 `function_call` 占位对象不会被误认成工具调用；实际工具参数缺少名称等错误仍明确返回失败。

## Windows PowerShell 示例

以下代码只展示接入方式；替换 Key 和模型 ID 后由你手动执行。

```powershell
$apiBase = 'http://127.0.0.1:18887/v1'
$apiKey = 'klee-YOUR_API_KEY'
$headers = @{ Authorization = "Bearer $apiKey" }

Invoke-RestMethod -Method Get -Uri "$apiBase/models" -Headers $headers

$payload = @{
    model = 'MODEL_ID_FROM_CATALOG'
    messages = @(@{ role = 'user'; content = 'Hello' })
    stream = $false
    max_tokens = 512
} | ConvertTo-Json -Depth 10

Invoke-RestMethod -Method Post -Uri "$apiBase/chat/completions" `
    -Headers $headers -ContentType 'application/json' -Body $payload
```

## curl 示例（Bash / WSL）

```bash
curl 'http://127.0.0.1:18887/v1/chat/completions' \
  -H 'Authorization: Bearer klee-YOUR_API_KEY' \
  -H 'Content-Type: application/json' \
  --data-raw '{"model":"MODEL_ID_FROM_CATALOG","messages":[{"role":"user","content":"Hello"}],"stream":false}'
```

将 `stream` 改为 `true`，并给 curl 增加 `-N`，即可按事件接收流式响应。响应类型为 `text/event-stream`，正常完成以 `data: [DONE]` 结束；客户端需要检查数据帧中的 `error` 对象。

## 接入排查

- 无法连接：确认服务已启动、端口与指南一致。
- `invalid_api_key`：使用对应平台已经保存的 Key，检查 `klee` 前缀和是否误用旧 Key。
- 缺少账号或账号不可用：在管理页登录、启用并选择账号；上游授权过期时续期或重新登录。
- 模型不可用：重新刷新当前账号的模型目录，并复制完整模型 ID。
- 缺少参数或 JSON 无效：检查 `model`、非空 `messages`、字段类型及 JSON 格式。
- 上游额度、认证、限流或活动错误：根据返回信息检查官方账号。平台直连不会自动重试或换号。
- 网关文本默认不限并发，超出配置的正整数上限时立即返回 429 `concurrency_limit`；Codex 生图使用独立配置的名额。账号名额已满或冷却中会返回 `account_busy`，上游也可能独立限流。504 表示请求超时；503 表示没有可确认合格的账号；404 表示模型未知或裸 ID 存在歧义。查看网关页的平台错误和账号资格说明，必要时刷新号池。网关只按上面的严格条件换号，平台直连不自动换号。


## WorkBuddy 续期与重新登录

WorkBuddy 空闲号池启动后先预热一次，之后每隔至少 60 秒检查一次缓存。正常情况下，空闲账号每 5 分钟查询额度、每 30 分钟查询模型目录。设定更长的 `poolRefreshIntervalSeconds` 会沿用该间隔，设为 0 关闭后台检查。实际调用和前台查询仍按原缓存有效期读取，手动强制刷新、签到和用量估算会另行查询。

WorkBuddy 返回普通 HTTP 401 时，服务先尝试续期，并合并同一账号的并发续期。读取请求和还未开始输出的聊天最多补发一次。签到领取只复查状态，不重复领取。短时间内再次收到普通 401 时，服务保留凭据并暂停该凭据的自动补救 60 秒。若上游明确吊销会话、没有刷新令牌或刷新接口也返回 401，请重新登录。令牌标注的到期日不能保证会话在此之前一直有效。

可在服务日志中搜索 `[workbuddy-auth]`，按时间、账号摘要和操作定位拒绝。记录的原因包括 `401_renew`（尝试续期）、`401_after_renew`（续期后仍被拒绝）、`refresh_rejected`（续期被拒绝）、`no_refresh_token`（没有刷新令牌）和 `revoked`（上游明确吊销）。这些记录不包含令牌和上游响应正文。

在 WorkBuddy 工作台、账号管理、额度监控或统一网关的跨平台号池中，点击受影响账号的「重新登录」，在官方页面使用原账号授权。若浏览器拦截了弹窗，可在提示框内点击「打开官方登录页面」。从号池发起时也需先配置 WorkBuddy 的 Key。

本机 WorkBuddy 服务的 `POST /api/login` 可传入 `{"uid":"账号ID"}`，自动沿用该账号的区域。可选的 `region` 必须与原区域一致。使用返回的 `id` 调用 `GET /api/login/{id}` 查询，或用 `DELETE /api/login/{id}` 取消。定向登录成功时返回 `status: "ready"` 和账号摘要，保留当前账号选择和启用状态。登录身份或区域不一致时返回 `status: "failed"`，不导入其他账号。省略 `uid` 仍使用普通添加账号流程。

## ChatGPT / Codex

文本生成通过 HTTPS 直连 `https://chatgpt.com/backend-api/codex/responses`。网关使用所选账号独立运行时提供的临时授权，登录、额度查询、模型目录与生图仍依赖官方 Codex app-server。不会使用桌面登录或另一个 API Key 兜底。首页和侧栏的 ChatGPT / Codex 进入独立工作区 `/admin/codex`，包含账号管理、模型目录、额度监控、对话测试、出图测试、API 接入及连接设置。工作区仅查询 ChatGPT 状态，不要求其他平台已登录或可用。

**单平台 Base URL：** `http://127.0.0.1:18887/codex/v1`，Key 与统一网关共用；在任一入口修改网关 Key 后，两个入口都使用新值。模型 ID 继续填写 `Klee/<真实模型ID>`。专属接口不查询或回退到其他平台；只使用 ChatGPT 时也可单独启动网关进程 `node klee-api/app/gateway.mjs`。统一网关原有 `/v1` 接口保持可用，旧页面 `/admin/gateway?tab=codex` 会转到独立工作区。

局域网客户端将地址换成 `http://服务端局域网IP:18887/codex/v1`，仍需开启 `gateway.lanAccess`。专属模型接口沿用局域网及浏览器扩展的来源校验，管理接口仍只允许本机。号池继续展示 ChatGPT 账号的套餐、5 小时和周额度；Codex 模型不加入自动模型候选。

| 接口 | 用途 |
| --- | --- |
| `GET /api/codex/status` | 所有账号的独立套餐、模型、额度与进行中数量；不会返回 OAuth 凭据 |
| `POST /api/codex/login`，请求体 `{}` | 新增账号并发起官方浏览器授权，返回 `uid`、`id`、`url`、`status`、`expiresAt`；传入 `{"uid":"账号ID"}` 重新登录指定账号 |
| `DELETE /api/codex/login` | 取消当前待完成授权 |
| `POST /api/codex/logout`，请求体 `{"uid":"账号ID"}` | 退出指定账号并移出号池，保留其他账号与本地图片 |
| `PATCH /api/codex/accounts/:uid`，请求体 `{"enabled":true}` | 启用或暂停指定账号调度，不中断已开始的请求 |
| `POST /api/codex/accounts/import` | 直接提交单个官方 ChatGPT 登录文件 `auth.json` 的内容，最大 1 MiB。成功仅返回新账号的 `uid` |
| `POST /api/codex/accounts/:uid/export` | 默认返回脱敏预览。完整导出需显式传入 `reveal: true`，远程管理员还需在请求体中提供 `password` 重新验证 |
| `GET /codex/v1/models` | 各已启用 ChatGPT 账号的模型合集，`availableAccounts` 为具备权限和可用额度的账号数 |
| `POST /codex/v1/chat/completions` | 使用显式 `Klee/` 文本模型，支持流式与非流式 |
| `POST /codex/v1/responses` | Codex 原生无状态 Responses 接口，支持流式与非流式 |
| `POST /codex/v1/images/generations` | ChatGPT 专属单张文生图 |
| `GET /v1/models` | 登录后加入 `Klee/<真实模型ID>` 与生图桥接模型 |
| `POST /v1/chat/completions` | 使用显式 `Klee/` 文本模型 |
| `POST /v1/responses` | 全平台对话模型的统一 Responses 入口 |
| `POST /v1/images/generations` | 单张文生图，返回 `data[0].b64_json` |

上述接口都需要网关 Key。Chat Completions 支持文本、用户图片、客户端函数工具、推理设置及 JSON Schema 输出。消息角色支持 `system`、`developer`、`user`、`assistant`、`tool`，最后一条为用户消息或完整工具结果。网关将 Chat 消息、工具调用 ID 和工具结果转换为 Responses 的 `input`，调用方须传回完整上下文。

| 参数或能力 | Codex 支持范围 |
| --- | --- |
| `stream`、`stream_options.include_usage` | 流式文字、工具调用及已确认用量 |
| `tools` | 调用方提供的 `type=function` 工具，返回 `tool_calls`、`finish_reason=tool_calls`；客户端执行后以 `role=tool` 和匹配的 `tool_call_id` 回传结果 |
| `tool_choice` | Chat 支持 `auto` 或 `none`，Responses 还可选 `required` 或指定已声明的函数。函数 `strict` 由上游处理 |
| 图片消息 | `content` 数组中的 `image_url`，仅内联 `data:image/png/jpeg/webp;base64,...`；单图最多 8 MiB、每请求最多 16 张；不下载远程 URL、不接受本地路径 |
| `reasoning_effort` 或 `reasoning.effort` | 按所选模型实际公布的推理强度校验；`reasoning.summary` 可设置 `auto/concise/detailed/none`，仅转发上游实际提供的可见摘要 |
| `response_format` | `type=json_schema`，把对象 Schema 转为 `text.format`；不支持的 Schema 字段会明确拒绝 |
| `max_tokens`、`max_completion_tokens` | 兼容接收正整数或 `null`，不会因此返回 400；非空值仅接收但不转交 ChatGPT 上游，不截断正文或工具调用 |
| `temperature` 等未支持的采样参数 | 当前不转发，返回 400 |

模型工具仅交给客户端执行，同次模型输出中的多个工具调用会收齐后再交接。服务端仍禁用 Shell、MCP、补丁和本地文件工具，也禁用个人技能说明注入。首段有效文本、推理摘要或工具调用到达后解除首包等待超时，请求体大小遵循网关配置。上游流累计最多 64 MiB。

Responses 直接发送原生 `input`、`instructions`、函数工具与结果、`reasoning`、`text.format` 等字段。网关向上游请求 SSE 流，客户端设置 `stream=true` 时收到原生事件及上游响应 ID，非流式请求收到最终 JSON。始终使用 `store=false`，下一次把完整 `input` 和上次 `output` 一起回放。使用 `include: ["reasoning.encrypted_content"]` 可请求加密推理内容，是否返回及跨账号能否复用取决于上游。`previous_response_id`、`store=true` 和服务端内置工具返回 400。`max_output_tokens` 兼容接收正整数或 `null`，与 Chat 的 Token 上限参数一样不保证执行。

当请求带非空 Token 上限时，响应头包含 `X-Klee-Ignored-Parameters`（列出未执行的字段）和 `X-Klee-Token-Limit-Supported: false`。这仅修复协议兼容，不代表能够硬性控制生成长度或费用；无该字段时不新增限制。不能用字符数代替 Token 数截断，也不会伪造 `finish_reason=length`。需要严格 Token 上限时请使用支持该参数的原生模型 API。

接入 NewAPI 时选 **OpenAI 兼容渠道**，上游地址填 `http://KleeAPI主机:18887/codex`（NewAPI 会追加 `/v1/...`），密钥填网关 Key，模型填目录中的完整 `Klee/模型名`。本次 NewAPI 渠道测试会解析模型映射，Codex 文本默认使用 Chat Completions，生图模型使用图片接口；不再自动添加 Token 上限。客户端主动提供的合法 Token 上限参数现在可兼容接收，其他不支持字段仍需移除。两台服务分开部署时，KleeAPI 需开启局域网访问或使用既有 API 代理地址。

生图只接受 `model="Klee/image-generation"`、非空 `prompt`、可选 `n=1` 和 `response_format="b64_json"`。这个 ID 表示 Codex 内置工具桥接，不代表可自行选择底层图片模型。`size`、`quality`、批量生成和图片编辑尚未支持。

PowerShell 生图并保存到当前目录（将占位 Key 替换为自己的网关 Key）：

```powershell
$body = @{
  model = 'Klee/image-generation'
  prompt = 'A small orange cat on a windowsill'
  n = 1
  response_format = 'b64_json'
} | ConvertTo-Json
$result = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:18887/v1/images/generations' `
  -Headers @{ Authorization = 'Bearer klee-YOUR_API_KEY' } `
  -ContentType 'application/json' -Body $body
[IO.File]::WriteAllBytes((Join-Path (Get-Location) 'image.png'), [Convert]::FromBase64String($result.data[0].b64_json))
```

网关返回的图片也保留在 `Gateway-Chat/data/Gateway/codex/output/<任务ID>/`。Codex 调用统计只保存模型、结果和已确认的 Token 等元数据，不保存提示词、图片 Base64 或 OAuth 凭据。限额窗口不换算为平台积分。

GPT 文本直连请求与生图线程可并行。`/v1` 和 `/codex/v1` 的文本请求与其他网关文本共享 `chatConcurrency` 指定的名额（默认不限），超出立即返回 429 `concurrency_limit`，直接调用桥接提供方时对应错误码为 `codex_concurrency_limit`。Codex 生图不占用文本名额，两个生图接口共用独立上限；在根目录 `klee-config.json` 配置 `{"codex":{"imageConcurrency":1000}}`，默认 1000，设为 `0` 不设本地上限，保存并重启网关后生效。必须为非负安全整数，超出正整数上限返回 429 `image_concurrency_limit`，直接调用桥接提供方时为 `codex_image_concurrency_limit`，不排队。状态接口新增 `textInFlight`、`imageInFlight`、`imageConcurrencyLimit`，`inFlight` 是两类任务总数，`concurrencyLimit` 仍表示文本上限。官方额度、上游限流和资源限制仍然生效。取消和超时只停止对应请求，不影响其他并行任务。更换登录或退出指定账号时若该账号有任务正在执行，返回 `codex_busy`；其他账号的任务不受影响。网页登录因共用官方回调端口同一时间只发起一个，新增账号时已有账号仍可对话。

以下为管理端及内部诊断码。模型接口统一通过 Klee 返回错误，例如 `codex_quota_exhausted` 对外为 `klee_quota_exhausted`，未单独映射的渠道错误统一为 `klee_request_failed`。平台工作台通过管理接口 `GET /api/models?refresh=1` 查看目录来源及更新时间。

| 错误码 | 处理方式 |
| --- | --- |
| `codex_runtime_unavailable` | 安装官方 Codex，或配置其实际可执行文件路径 |
| `codex_safety_unverified` | 登录后刷新模型目录；确认运行时支持所需协议，并能禁用系统命令、MCP 等工具。无精确版本限制，配置无法确认时仍会拒绝调用 |
| `codex_login_required` / `codex_login_pending` | 在 ChatGPT 独立工作区的「账号管理」完成或取消授权 |
| `codex_model_unavailable` | 刷新当前账号模型目录，使用完整 ID |
| `codex_model_catalog_unavailable` | 当前目录读取失败，保留登录后稍后刷新；专属目录接口不会把该错误伪装为空目录成功 |
| `codex_quota_exhausted` | 检查官方账号额度和重置时间 |
| `concurrency_limit` / `codex_concurrency_limit` / `codex_timeout` | 等待任务完成后按需重新提交 |
| `codex_image_unavailable` / `codex_image_missing` / `codex_image_failed` | 当前能力缺失或未生成有效图片；不会将文字“已生成”当作图片返回 |
| `codex_image_path` / `codex_image_attachment` | 图片文件未通过任务范围校验或附件不可读，不会读取其他本地文件作为结果 |

验证工具隔离使用本机官方二进制和回环伪上游，真实账号授权、官方服务出图及额度消费仍须在用户完成专用登录后验证。

号池快照中的 Codex 账号包含 `plan`、`quotaWindows.fiveHour` 与 `quotaWindows.weekly`。窗口包含 `usedPercent`、`remainingPercent`、毫秒时间戳 `resetAt`；缺失窗口为 `null`。窗口按官方时长 300 / 10080 分钟识别，Free 账号可能只提供周窗口，不推断另一窗口为满额。`remaining`、`limit` 等积分字段对 Codex 保持 `null`。套餐优先使用本次额度读取返回的 `planType`，缺失时才沿用官方登录信息。官方的套餐内额度许可、消费上限和限额拒绝会保留并显示，不因窗口比例看似充足而宣称可用。


多账号号池：每个账号使用独立的原生授权目录。升级会原地接管原先的单账号登录（`legacy`），无需再次登录；新账号在 `codex/accounts/<uid>/` 下保存，索引 `codex/accounts.json` 只含 ID 与启停状态。索引损坏不会被自动覆盖。退出多账号时必须指定 uid，不支持无目标批量退出。

**迁移登录文件**。在「ChatGPT / Codex → 账号管理」选择「导入 JSON」，选取官方 Codex 的 `auth.json` 或粘贴完整 JSON。只支持 ChatGPT 登录凭据，不接受纯 API Key、脱敏预览或账号数组。重复账号不会覆盖原文件。导入后按现有规则检查模型权限和可用额度，通过后参与统一网关和 ChatGPT 专属入口调度。

在对应账号卡片点击「导出 JSON」。复制和下载均使用完整文件，明文预览在 30 秒后隐藏。导入导出仅供受保护的控制台使用，响应禁止缓存。文件包含可用于登录的令牌，请勿提交到 Git、发送给他人或在多台服务器同时使用同一份备份。

**自动续期**。服务启动约 10 秒后执行首次检查，此后每 5 分钟检查一次。已启用的空闲账号在访问令牌到期前 15 分钟内，由官方 Codex 运行时负责续期并写回该账号的独立目录。导入时也会检查。临时故障按 5、10、20、40、60 分钟逐步延长重试间隔。已过期且无法续期的账号暂时退出调度，确认授权失效后需在账号卡片重新登录。

`GET /api/codex/status` 的 `accounts` 数组逐账号返回安全状态；顶层 `account`、`rateLimits`、`quotaWindows` 保持 null，避免将多个账号混成一个余额。账号行中的 `account.plan`、`quotaWindows.fiveHour`、`quotaWindows.weekly` 与重置时间均属于该账号；重复身份标记 `duplicateOf` 并排除调度。未知额度不会当作满额。

文本和生图由 GPT 号池选择已启用、支持所选模型且额度可确认的账号，优先分配给当前负载少、近期较少使用的账号。原生文本请求收到 401 时，如官方运行时提供了同一账号的新令牌，可在该账号重试一次。首个有效输出前如遇授权拒绝、限流、上游服务异常或首个账号长时间静默，单轮尝试最多换一个合格账号。空回复按统一网关的重试规则处理。初始化事件会暂存，避免混入失败账号的响应。统一入口仍可按现有规则回退到其他同名平台。取消、开始有效输出后或生图时不自动换号。日志中的 `account` 记录最后尝试的账号，`attempts` 记录尝试的账号数。全部账号合计共享网关文本并发名额和独立配置的生图名额，生图不占用文本名额。`codex_no_available_account` 表示没有满足条件的账号，请逐项检查授权、启停、模型权限和独立额度。

## 模型能力与 New API 元数据

统一网关的 `GET /v1/models` 默认列出已发布模型。用 `?type=chat`、`?type=image`、`?type=video` 分别筛选普通模型、图片模型和视频模型。

- `modelType` 按输出分类。能看图的对话模型仍归普通模型，生成图片和编辑图片都归图片模型。网关默认允许多模态输入，按各平台协议转发，由上游判断能否处理。分类只用于目录和元数据，不改变主路由或模型启停状态。
- `supportedEndpoints` 与 `supported_endpoint_types` 按相同顺序列出网关路径和 New API 端点类型。常规转发使用 `openai` 和 `openai-response`。上游能否通过对话接口返回图片或视频取决于平台。专用生图模型 `Klee/image-generation` 使用 `/v1/images/generations`，仅支持单张、默认尺寸、b64_json。

### 模型厂商与标签

New API 元数据按模型系列填写厂商，先匹配模型 ID 的最后一段，再尝试显示名。单一平台的已知内置入口按服务提供方归类，其余无法判断的模型标记为「未识别厂商」。主路由不会改变厂商。例如 `Klee/deepseek-v4.1-flash` 的厂商为 `DeepSeek`，标签为 `DeepSeek,普通模型`。未发布的模型另有「未发布」标签。

已导入过旧版元数据的站点，需要重新导出并在 New API 同步预览中选择「图标」和「厂商」，需要更新分类时再选择「标签」。模型广场卡片读取模型图标，侧栏读取厂商图标。已有厂商可能不会随模型同步更新，请在厂商管理中按 `vendors.json` 的 `icon` 补齐。标签会整项替换，请先核对已有自定义标签。仅刷新页面或拉取渠道模型不会更新这两个字段。

### 导入步骤

1. 在统一网关的模型目录刷新后点击「导出 New API 元数据」。ZIP 包含当前完整的 Klee 规范模型清单 `catalog.json`、模型与厂商文件以及说明。筛选条件不影响导出。未发布的模型状态为 0。
2. 解压后仅将包内的 api 目录放在 New API 可访问的内网静态站点。确认站点根地址下 `/api/i18n/zh/newapi/models.json` 和 `vendors.json` 可读取。不要公开项目目录。
3. 在下游将 `SYNC_UPSTREAM_BASE` 临时设为站点根地址，重启下游，在模型管理中预览并仅选择需要的 Klee 条目和字段。保留本地自定义字段，完成后可恢复原同步源。所有语言路径使用相同的厂商和标签。
4. [渠道拉取](https://github.com/QuantumNous/new-api/blob/main/controller/channel_upstream_update.go) 仍使用网关地址和密钥。[元数据同步](https://github.com/QuantumNous/new-api/blob/main/controller/model_sync.go) 用于补充标签、描述、厂商和端点，无法代替渠道配置、定价或控制 New API 自行推断的默认端点。

## 本机桌面对话联调

仅在可信的单用户电脑上运行。此功能需要有人启动桌面会话，只接收本机测试请求。请勿把公网流量、其他用户的消息或敏感数据交给有系统工具权限的智能体。每个独立会话仅处理一个可信对话，切换用户或上下文时新建会话。

1. 启动本机服务。在桌面客户端添加名为 klee-local 的 stdio MCP 服务，命令为 Node 可执行文件绝对路径，唯一参数为仓库中 scripts/desktop-mcp.mjs 的绝对路径。新建无项目任务，选择对应模型，仅启用 klee_take 与 klee_submit。
2. 在仓库根目录运行以下命令。先核对账号序号和剩余积分，将示例中的 1 改为目标账号序号。桌面账号和模型需人工核对，MCP 无法锁定桌面登录身份。

```powershell
node scripts/desktop-session.mjs list
node scripts/desktop-session.mjs start 1 deepseek-v4.1-flash deepseek-v4.1-flash-1214 lite
node scripts/desktop-check.mjs
```

3. 测试启动后 60 秒内向桌面任务发送以下指令。检查脚本会生成随机标记，验证 Chat 多轮上下文、一次客户端函数调用、结果回填与 Responses 结束事件。

> 只用 klee_take 与 klee_submit 连续领取和提交四个任务。禁止其他工具、文件和命令。按 messages 作答，用原 id 提交 text 或 name 和 arguments（JSON 字符串）。函数由客户端执行，使用 tool 返回值作答。每次 delivered 后继续，四轮后停止，idle 时停止。

4. 结束后运行 `node scripts/desktop-session.mjs stop` 撤销临时凭据。会话有效期 30 分钟，到期后仍需 stop 清理文件。请勿共享 Gateway-Chat/data/Gateway/desktop-session.json。

默认 lite 仅在指定账号明确限流时交给桌面端，60 秒未领取则返回 429。将最后一个启动参数改为 desktop 可先等桌面端领取，60 秒无人领取再试普通接口。领取后不自动重发，以免重复执行工具。桌面端不会被 API 自动唤醒。

专用请求使用本机网关、会话文件内的 client Bearer 凭据、请求头 `X-Klee-Desktop: 1` 和模型 `auto/desktop`。支持 /v1/models、/v1/chat/completions 和 /v1/responses。仅适合单个在途桌面任务、64 KiB 以内的文本请求和单次函数调用，客户端须传回完整历史并校验工具参数。桌面端一次提交完整答案，网关随后封装 SSE，不提供逐 token 推送。普通网关密钥不参与该联调。
