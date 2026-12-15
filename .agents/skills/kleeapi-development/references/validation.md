# 验证规范

## 选择与执行

[PR 检查](../../../../.github/workflows/pr-check.yml) 在 Ubuntu 和 Node.js 24 上依次执行 `npm run setup`、`npm test`、`npm run build`。仅改 Markdown 或根目录 EditorConfig 的 PR 跳过该流程。浏览器、Docker、最低 Node 版本和跨平台便携包另行验证。

先运行最接近行为变化的定向检查，再按影响面执行下表。命令从仓库根目录执行，以当前 `package.json` 和相关说明为准。依赖缺失时使用现有 setup 流程，不把环境缺失伪装成测试通过。

| 改动 | 验证要求 |
| --- | --- |
| 仅文档、AGENTS 或 Skill | 差异空白检查、路径/命令/引用核对；Skill 另做 frontmatter 与场景检查，无需运行业务全量测试 |
| 后端、适配器、公共业务模块 | 定向行为回归后执行 `npm test` |
| 前端 TS、Vue、CSS | 受影响模块测试、`npm run build`；可见交互与布局变化补相关离线浏览器检查 |
| 前后端接口或共享契约 | `npm test`、`npm run build`，必要时补浏览器契约验证 |
| 启停、配置、组件安装 | 相关 startup、manager、installer 测试；跨平台分支在目标平台或 CI 验证 |
| 发布打包 | 相关 release 测试、对应打包与成品验证流程；不为普通改动生成发布包 |
| Docker 部署逻辑 | 相关离线测试及 `npm run docker:verify`，要求可用的 Linux 容器引擎 |

`npm run build` 已包含前端类型检查；需要只做快速类型检查时使用 `npm run typecheck`。仓库目前没有独立 `lint` 脚本，不声称已运行 lint，也不为满足规范擅自添加工具链。

`git diff --check` 不检查未跟踪文件。用 `git ls-files --others --exclude-standard` 确认本次新增文件，另逐文件核对尾随空白、编码和引用；无需为了验证擅自暂存。仅检查已跟踪差异不能证明新增文档也通过。

## 定向回归示例

调整网关模型解析与账号选择时，可从以下命令开始，按实际影响增减文件：

```powershell
node --experimental-strip-types --test tests/gateway-model-prefix.test.mjs tests/pool-balance.test.mjs tests/gateway-parallel.test.mjs
```

模型 ID 已改为仅承诺新格式。涉及 ID 的功能任务应同步改写仍要求旧前缀成功的断言，验证新 ID 的发布、解析与区域隔离，并按入口错误契约验证旧格式被拒绝；仅编写本规范不代表这些测试已经改写。

其他常见检查入口：账号隔离看 `tests/codex-isolation.test.mjs`、`tests/trae-checkin-isolation.test.mjs`；原文保存及删除看 `tests/usage-privacy.test.mjs`；局域网权限看 `tests/gateway-lan.test.mjs`。先读相关实现与测试，不把文件名列表当作穷尽清单。

## 测试写法

- 沿用 `node:test` 和 `node:assert/strict`，文件放在 `tests/*.test.mjs`；前端纯 TypeScript 模块按现有模式由 Node 导入。额外目录下的测试必须核对是否被当前命令实际包含。
- 缺陷测试复现原触发条件并断言对外行为；新增业务规则覆盖有意义的成功、失败和边界。测试应能识别错误实现，而不是仅检查源码字符串或复制实现逻辑。
- 使用 mock provider、bridge、RPC 或 fetch，配合伪造 Key、临时数据目录与回环随机端口。通过 `t.after` 等方式释放服务、定时器、子进程和临时文件。
- 时间相关逻辑优先注入 clock，异步测试等待可观察事件或使用受控 Promise，避免固定长时间睡眠。
- 账号路由变化关注平台、区域、停用、过期和未知额度；流式与并发变化关注取消、中断、超时、部分输出及资源释放。
- 低影响格式和文案调整不新增机械镜像测试；既有测试即使偏向源码断言，也不构成继续扩大此类测试的理由。

## 浏览器检查

参考 `tests/browser/README.md` 选择匹配的 `check-*.js`、CLI 调用与 mock 安装方式。这些文件是浏览器检查片段，不能直接当作 Node 单元测试执行。

每项检查使用独立会话或重新安装对应 mock，拦截业务与模型请求并取消外网请求。使用隔离测试数据根目录启动必要服务；先核对启动方式，避免接管日常管理器或真实账号实例。README 中启动日常本地管理器的步骤不能直接作为隔离验收入口；未确认可用的隔离启动方式时，明确说明缺口。

界面变化按范围检查空数据、加载、失败与禁用状态；共享组件、主题或布局变化同时检查深色、可莉主题及窄屏。检查截图和日志同样使用测试数据。

## 发布与环境限制

- Windows 成品：按 `docs/TUTORIAL.md` 和发布工作流执行 `npm run release:win`，再执行 `npm run release:verify`。
- Linux 成品：按 `docs/LINUX.md` 和工作流执行 `npm run release:linux`，在真实目标 Linux 环境执行 `npm run release:verify:linux`；架构、权限和 systemd 分支按发布目标验证。
- Docker：按 `docs/DOCKER.md` 使用隔离验收流程；正式部署另读 `docs/AGENT-DEPLOY.md`，保留已有实例和持久化数据。

未覆盖的平台、缺失的运行环境、无法验证的真实上游行为都要单独说明。不要为通过检查关闭鉴权、隔离或隐私保护，也不要以打包失败为由删除数据、覆盖已有发布文件。

## 结果报告

最终报告保留实际执行的命令与成功/失败结论；失败注明与本次改动的关系及影响。区分未运行、环境阻塞、已知失败与本次引入的失败。

本地测试不使用真实授权、真实签到或计费模型请求。需要真实平台验收时，先确认当前任务是否已经授权；没有授权则报告待验收项。离线测试通过不能证明平台实际可用、额度到账或发布后的所有环境通过。
