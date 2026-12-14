# 控制台离线浏览器检查

`check-custom-channels.js` 需要隔离的 `createGateway` 实例监听 127.0.0.1:18943，使用临时目录和构建后的 frontend/dist、内存 Key `klee-offline-fixture`、空号池 bridge、disconnectedCodex() 以及返回 `{data:[{id:"vendor/Original"}]}` 的模拟 customTransport。此用例会写入测试渠道，只针对该临时实例执行。

`check-model-health.js` 自带全接口拦截与虚构数据，用于模型类型筛选、New API 元数据下载、模型可用性筛选、账号错误详情、分页、搜索、启停检测和主题/窄屏检查。先用仅提供 `frontend/dist` 的隔离静态服务监听 `127.0.0.1:18943`（不要启动日常管理器），再执行 `playwright-cli run-code --filename=tests/browser/check-model-health.js`。此检查不会发送真实模型请求。

公开静态展示站检查：先在项目根目录运行 `$env:KLEE_SITE_PORT='18990'; $env:KLEE_SITE_PREVIEW='1'; node deploy/website/server.mjs`，然后用独立 CLI 会话打开 `http://127.0.0.1:18990/` 并运行 `tests/browser/check-public-website.js`。浏览器检查自行拦截只读请求使用测试夹具，不使用真实 Key 或付费调用；日常预览读取真实数据，不含演示账号。覆盖 Klee 标识、未接入状态、模型筛选/复制、GPT 窗口、过期/断线、XSS 与严格 CSP。配套接口测试：`node --test tests/website-public.test.mjs`。

Codex 模型前缀专项检查：`npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-codex-model-prefix.js`。使用独立离线 mock，验证 `Klee/` 模型目录、复制 ID、选择模型后的流式测试请求，以及生图模型不进入文本目录；不调用真实账号。

先构建前端并启动本地管理器，再使用独立的 Playwright CLI 浏览器会话。每项检查前重新安装 mock，避免上一项的领取结果影响下一项。所有 API / v1 请求由 mock 响应，外网请求一律取消；不使用真实账号、Key 或真实签到。

```powershell
npx --yes --package @playwright/cli@0.1.24 playwright-cli open http://127.0.0.1:18887/admin
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/mock-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/mock-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-platforms.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/mock-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-native-sync.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/mock-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-dashboard-checkins.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/mock-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-balances.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/mock-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-platform-balances.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/mock-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-models.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/mock-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-scroll-hint.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/mock-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-overview-key.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/mock-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-sidebar.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/mock-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-routing.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/mock-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-credit-estimates.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/mock-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-conversation.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/mock-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-usage-privacy.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/mock-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-usage-layout.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/mock-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-usage-chart-expand.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/mock-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-usage-chart-theme.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/mock-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-auto-model-history.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/mock-console.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-onboarding.js
npx --yes --package @playwright/cli@0.1.24 playwright-cli close
```

检查包含单账号/批量签到、同 UID 跨平台隔离、9074 提示、筛选、模型直达与带入示例、账号搜索/添加入口、额度、设置、平台切换后地址清理、可莉主题跨端口保留、门户、调用统计、窄屏溢出和浏览器异常。截图写入已忽略的 `output/playwright/`，截图使用模拟账号，不代表实际账号或平台状态。

自动模型检查使用独立的离线 mock，无需先运行 `mock-console.js`：`npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-auto-models.js`。覆盖本地组的创建、编辑、启停、复制 ID、删除确认、候选搜索与平台筛选、键盘排序、保存失败及侧栏切换保留草稿、读取失败保留快照、健康信息不写回、损坏配置只读，以及深色/可莉主题的 1440 与 390 像素布局。所有账号与模型状态均为模拟数据。

Key 恢复检查使用独立的离线 mock：`npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-key-recovery.js`。覆盖首次空白直接自定义、旧 Key 失效直接自定义、正常清空不显示补填、报错后才显示可选补填、补填不写回服务端、失败保留原 Key 和窄屏布局；不会修改真实服务端 Key。

模型目录检查使用 25 条模拟数据，验证网关和单平台的表格分页、跨页搜索、空结果、刷新后页码校正、每页条数、复制 ID、带入示例，以及两种主题的窄屏布局。

平台余额检查验证 WorkBuddy、Trae、Qoder 的账号管理、账号概况和额度监控使用同一余额进度条，按真实总额度计算比例；刷新更新比例，额度查询失败清除旧比例，并检查窄屏布局。

首次接入检查验证完整引导、保存失败重试、跨标签页同步完成状态、所有平台自动折叠、刷新后保持完成，以及手动展开后查看当前平台实际状态。

路由检查验证四个平台在当前端口内切换，不重新请求页面文档；保留各平台搜索状态、导航折叠和主题设置，接口仍请求各自服务端口，并检查浏览器前进后退、门户入口与直接刷新。

图表主题检查用 60 条模拟调用对比深色与可莉主题的画布主导色、纸张分隔色和提示框底色，并核对可莉主题下图表卡片的圆角、虚线分隔、四叶草标题、放大弹窗样式与 390 像素窄屏不溢出。所有数据均为模拟值。

ChatGPT / Codex 检查使用独立离线 mock：`npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-codex.js`。覆盖官方链接、取消、授权完成、额度窗口、运行时缺失、两种主题与 390 像素布局，不使用真实登录。

Codex 生图并发说明检查：`npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-codex-image-concurrency.js`。先打开隔离静态服务页面，再运行片段；它拦截全部业务接口，验证默认 1000、自定义 12、0 不限的状态说明，以及两种主题的 1440 与 390 像素布局，不发起生图请求。

Codex 号池额度检查：`npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-codex-pool.js`，覆盖 Free/Plus/Pro、5 小时和周窗口、重置时间、缺失额度、额度耗尽及两种主题的手机布局，使用模拟账号。

Codex 出图测试检查：`npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-codex-image.js`，覆盖真实字节解码预览、本地下载、失败保留预览、拒绝非图片、取消、防重复提交、未登录禁用和两种主题的手机布局。生图响应为离线模拟，不消耗实际账号额度。

ChatGPT 独立工作区检查：`npx --yes --package @playwright/cli@0.1.24 playwright-cli run-code --filename=tests/browser/check-codex-workspace.js`，覆盖首页卡片、专属菜单、只查询 ChatGPT、模型搜索和直达测试、多轮上下文、流式/非流式、失败与停止、账号/额度/生图入口、独立地址与旧链接兼容，以及两种主题窄屏。使用离线账号和模型响应。
