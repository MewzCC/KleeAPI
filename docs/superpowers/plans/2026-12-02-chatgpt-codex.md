# ChatGPT / Codex Local Gateway Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** 将用户自己的 ChatGPT 登录、Codex 文本与单张生图接入现有本地网关。

**Architecture:** 网关内置惰性启动的 stdio RPC 客户端，使用独立本地 Codex 状态目录。Codex 路由与原积分号池分离，登录和额度管理作为网关内的独立面板。

**Tech Stack:** Node.js 内置模块、Vue 3 / TypeScript、现有 Element Plus；不新增运行依赖。

**Spec:** `docs/superpowers/specs/2026-12-02-chatgpt-codex-design.md`（用户于 2026-12-02 确认执行）。

## Global Constraints

- 单个 ChatGPT 账号；每请求独立会话，串行处理，最多等待 8 个请求。
- 本机回环监听及网关 Key，独立 CODEX_HOME，不导入桌面令牌，不回退 API Key。
- 生图模型 ID `codex/image-generation`，`n=1`，`b64_json`，保留本地图片。
- 模型回合只在工具隔离得到验证后开放；无法验证时返回明确错误。
- 宠物数据保持本地，不读取或上传。

## Review Focus

- 运行时配置被新版忽略时必须拒绝开放模型回合，不能只依赖提示词。
- RPC 通知可能先于 turn/start 响应；图片与文本不能丢失或串入下一请求。
- 排队取消、超时、登录切换与关闭不能遗留回合或重复消耗。
- 图片的附件 ID 和真实路径必须属于当前任务，不能变为任意文件读取。
- 未登录、模型目录失败、限额未知不能显示为可用或伪造余额。

### Task 1: 运行时协议与隔离

**Files:** 新增 `klee-api/Klee-codex-web/rpc.mjs`、`runtime.mjs`；测试 `tests/codex-runtime.test.mjs` 和本地伪运行时 fixture。

**Interfaces:** `createCodexRpc({executable,args,env,cwd,timeoutMs})` 提供 `start/request/subscribe/close`；运行时封装隔离环境、固定启动配置和可执行文件发现。

- [x] 验证真实运行时关闭本地工具的有效机制；用本地伪上游捕获模型请求验证，不使用真实账号或消耗额度。
- [x] 先写并运行失败测试：初始化、响应与通知交错、退出、超时、未知服务端请求拒绝和错误脱敏。
- [x] 实现有界 JSONL RPC、生命周期和固定隔离配置，执行测试至通过。

### Task 2: 登录、额度、聊天与图片桥接

**Files:** 新增 `klee-api/Klee-codex-web/provider.mjs`；测试 `tests/codex-provider.test.mjs`。

**Interfaces:** `createCodexProvider({base,executable,rpcFactory})` 提供 `status/login/cancelLogin/logout/models/chat/image/close`。聊天接收 `{body,signal,onDelta}`，图片接收 `{body,signal}`。

- [x] 先写并运行失败测试：ChatGPT 认证限定、登录完成/取消、目录与额度、参数拒绝、消息历史、真实图片事件、附件读取、路径越界、排队/取消和假成功。
- [x] 实现 bridge，图片保存于 `Gateway-Chat/data/Gateway/codex/output/<task>/`，原始凭据不离开运行时。
- [x] 针对 mock 的流、异常及取消运行测试至通过。

### Task 3: 网关与管理页面

**Files:** 修改 `klee-api/app/config.mjs`、`gateway.mjs`、`frontend/src/views/WorkspaceView.vue`；新增 `frontend/src/components/CodexPanel.vue`；测试 `tests/codex-gateway.test.mjs`。

**Interfaces:** Key 保护的 `/api/codex/status`、`/api/codex/login`（POST/DELETE）、`/api/codex/logout`（POST），统一目录及显式 `codex/` 聊天路由、图片接口。

- [x] 先写并运行失败测试：Key / Host / Origin、Codex 目录、文本 SSE、图片 JSON、上游错误、客户端中断与网关关闭。
- [x] 接入桥接与统计，原积分号池保持现有规则；模型目录只在登录成功时增加 Codex。
- [x] 在网关内增加 ChatGPT / Codex 标签和管理面板，沿用原组件，显示账号、额度窗口和登录结果。
- [x] 执行后端测试、前端类型检查与构建。

### Task 4: 文档、运行时实测与最终审阅

**Files:** 更新 `README.md`、`docs/API-GUIDE.md`、`docs/TUTORIAL.md` 和发布白名单（如需要）。

- [x] 说明官方 CLI 安装与路径配置、专用登录、接口参数、已知限制及本地数据位置。
- [x] 运行完整 `npm test`、`npm run typecheck`、`npm run build`、`git diff --check`。
- [x] 真实运行时验证启动、工具限制与未登录处理；专用账号授权需要用户实际完成。
- [x] 请独立 reviewer 检查整个改动，修复重要问题。记录无法完成的实际账号/生图验证，不冒充成功。

## Execution ledger

- 2026-12-02：用户确认执行，采用当前会话实施；在当前仓库创建 `zcc/chatgpt-codex-local` 分支，保留已生成设计文档。
- 基线：`npm test` 153 项，152 通过，1 项因文件符号链接支持跳过，0 失败。
- Ruling: 本次不新增独立平台端口或把 Codex 插入积分号池；在网关内新增管理标签，避免给 Codex 虚构签到和积分概念。

- 完成：RPC、登录、角色上下文注入、流式和非流式文本、单张生图、图片附件与路径检查、调用统计、专用管理面板、发布白名单及文档。
- 最终完整测试：开启真实运行时离线协议检查后，183 项测试，182 通过，1 项因当前 Windows 文件符号链接能力跳过，0 失败。
- 前端：类型检查及生产构建通过；Playwright 验证登录/取消/完成、额度、缺少运行时提示，以及深色/可莉主题下 1440 和 390 像素布局，无浏览器运行时错误。构建仍有现有的大 chunk 体积提示。
- 工具隔离：真实二进制 + 回环伪上游验证原生生图返回图片字节；任务外图片引用在上传前拒绝；文本会话拒绝图片工具；系统命令 handler 不可用。全程使用虚构身份与临时图片。
- 独立审阅：修复登录通知竞态、前置 RPC 取消、精确版本校验、PowerShell 示例、附件提前释放、线程 features 覆盖与模型元数据重新开启代理问题。定向复核未发现新的重要问题。
- 本地服务已重启；实际 HTTP 检查确认新页面与状态接口可用，未登录请求返回 codex_login_required，网关 Key 和参数校验正常。
- 用户明确选择稍后在 KleeAPI 页面登录；真实 ChatGPT 授权、官方生成图片和实际额度消费未进行，仍待用户完成登录后验证。

- 用户后续修正：ChatGPT / Codex 已移至左侧“切换平台”的并列入口；当前项高亮正确。登录按钮改为直接打开官方网页，并保留弹窗拦截后备链接。构建（含类型检查）、网页登录弹窗/取消/完成/拦截后备，以及侧栏折叠、键盘、主题和手机布局检查均通过。

- 修复用户双击启动后的 Codex 未发现问题：运行时定位改为异步，优先显式路径/PATH，再查询 Windows 已安装 OpenAI.Codex 包；不硬编码版本目录，并合并并发初始化。配置路径必须是文件，错误提示去重。完整测试 187 项，186 通过、1 项符号链接跳过；构建通过。以不含 Codex 的 PATH 启动真实服务后，状态接口可用、官方登录接口返回200，并在无mock的浏览器中实际打开 auth.openai.com；测试授权随后取消，未登录真实账号。

- 用户新增号池需求已完成：在号池显示当前 ChatGPT / Codex 账号、实际套餐、5 小时/周的已用与剩余比例及重置时间；窗口按 300/10080 分钟识别，缺失窗口不虚构。保留官方 included-usage 拒绝和消费/额度上限，优先明确 Codex 桶与本次额度查询的套餐；不扩展原积分调度或自动模型候选。Codex 不计入签到分母。全套 198 项，197 通过、1 项符号链接跳过；构建和 Free/Plus/Pro、缺失/耗尽及手机浏览器检查通过。已重启实际服务，并在无 mock 的实际号池页面验证当前套餐 Plus、两个额度窗口与重置时间显示正常。

- 新增页面内出图测试：登录区下方填写提示词，经现有网关接口生成一张图片，支持真实字节解码预览、本地下载、取消、防重复提交、失败保留预览及生成后刷新额度。前端请求使用 5 分钟超时，离开页面取消并释放 Blob URL。完整测试 202 项，201 通过、1 项跳过；最终构建、登录回归和出图浏览器检查通过。实际运行中的页面已提供新组件，真实账号已连接且运行时声明生图可用；未调用官方生图或消耗实际额度，浏览器生成响应均为离线模拟。
