# KleeAPI

把 WorkBuddy、Trae、Qoder 的账号放到一个本地页面里管理，再通过同一个 API 地址调用它们的模型。

统一网关另提供 **ChatGPT / Codex** 入口：通过官方 Codex 运行时登录自己的 ChatGPT 账号，使用账号可用的 Codex 额度接入文本聊天与单张生图。多个 ChatGPT 账号可加入共享号池，每个账号独立保存授权、套餐、5 小时及周额度，与桌面 Codex 分开管理。文本对话默认不限本地并发，可在 `klee-config.json` 顶层设置 `chatConcurrency`（`0` 表示不限，正整数指定上限）；Codex 生图独立计算，默认最多 1000 个并发，可通过 `klee-config.json` 的 `codex.imageConcurrency` 调整，设为 `0` 表示不设本地生图并发上限。上游额度和限流仍然生效。首次请查看[接入步骤](docs/TUTORIAL.md#chatgpt--codex-接入)。

如果你平时在几个平台之间来回切换，KleeAPI 可以帮你把账号登录、签到、余额和模型接入放到一起。浏览器里能完成日常管理，也能直接打开测试聊天，确认模型可以使用后，再接到自己的客户端。

第一次使用，请从 **[使用教程](docs/TUTORIAL.md)** 开始。里面从下载安装、启动服务讲起，一步步带你连接账号、配置 Key，再发出第一条测试消息。

## Windows 下载即用

Windows 10/11 x64 用户可以从 [Releases](https://github.com/MewzCC/KleeAPI/releases) 下载 `KleeAPI-版本号-windows-x64.zip`（发布该版本后可见）。右键选择「全部解压」，然后双击 `Start-Manager.cmd`；用完双击 `Stop-Manager.cmd`。便携包已内置 Node.js LTS、构建好的管理页面和 Qoder 官方身份组件，无需安装 Node、npm 或执行构建命令。

启动时检查文件完整性、写权限与服务端口，成功后自动打开浏览器。首次运行会生成自己的 Key，仍需在页面登录自己的平台账号。请完整解压到可写文件夹，不要直接在压缩包中运行。

源码中的 `Code → Download ZIP` 不包含运行时和已构建页面。电脑已有 Node.js 22.12+ 和 npm 时，解压后直接双击 `Start-Manager.cmd`：首次会自动安装缺少的前端依赖并构建，完成后启动；以后文件齐全时跳过安装与构建。找不到可用 Node，或自动准备失败时，窗口才提示安装 Node/npm 或下载便携版。如果 Releases 暂无附件，可在 Actions 的「Windows portable release」成功构建记录中下载 `KleeAPI-windows-x64-node24`（或 `node22`）成品；Actions 下载需要 GitHub 登录，外层附件解压后还有一个正式发布 ZIP。

## Linux 部署与发布

Linux x64 / arm64 便携包内置对应架构的官方 Node.js LTS 和已构建的管理页面，适合 Debian 12/13、Ubuntu Server 24.04 等现代 glibc 发行版。下载对应的 `linux-x64.tar.gz` 或 `linux-arm64.tar.gz` 并完整解压，执行 `bash ./Start-Manager.sh` 即可，无需安装 Node、npm 或编译前端。状态和停止分别使用 `bash ./Status-Manager.sh`、`bash ./Stop-Manager.sh`。默认不打开浏览器，常驻运行支持 systemd；不包含本机账号数据，Codex/Qoder 可选官方组件仍按需独立安装。源码启动需要 Node.js >=22.12.0 和 npm。

完整说明见 **[Linux 部署指南](docs/LINUX.md)**，包含源码启动、预构建包、权限、可选 Codex/Qoder 组件、SSH 管理和仅开放模型 API 的 HTTPS 代理。制作本地发布包执行 `npm run release:linux`；arm64 使用 `npm run release:linux -- --arch=arm64`。真实 Linux 上执行 `npm run release:verify:linux` 验证提取包的生命周期。

## Docker / Docker Desktop

Windows Docker Desktop 使用 Linux containers，Linux 服务器使用 Docker Engine。项目根目录执行 `docker compose up -d --build`，打开 [http://127.0.0.1:18897/admin](http://127.0.0.1:18897/admin)。默认使用另一组本机端口，可与 Windows 原生部署共存；账号与 Key 使用独立持久化卷，需要重新授权。完整步骤、可选登录回调和备份说明见 **[Docker 部署指南](docs/DOCKER.md)**。

## 让 Agent 完整部署

让 agent 在 Windows Docker Desktop 或 Linux Docker Engine 上首次部署、更新、恢复或验收时，先完整阅读 **[Agent 部署执行指南](docs/AGENT-DEPLOY.md)**。指南按顺序给出环境检查、有效配置与端口核对、数据备份、构建、隔离验收、正式启动、账号接入和故障处理，并为每一步定义成功条件。

可直接把这段任务交给 agent：

> 请按 `docs/AGENT-DEPLOY.md` 在当前目标机完整部署 KleeAPI。先确认源码版本、Docker Linux 引擎和现有实例，保留已有数据及 Windows 原生服务；构建后完成隔离验收，再启动正式 Compose 项目并验证 healthy、管理页面和鉴权。保持本机端口绑定及网络隔离。账号授权由用户在官方流程完成，付费调用遵循用户授权。持续处理到验收通过或有明确阻塞，最后报告实际入口、镜像、数据卷、测试结果和待用户完成的步骤。

## 公开模型与额度展示网站

服务器只部署静态 HTML/CSS/JS，展示模型目录、操作教程、平台剩余额度及独立的 GPT 5 小时/周额度；KleeAPI 和账号仍留在自己的 Windows 电脑。见 **[公开展示站 Agent 部署指南](docs/WEBSITE-AGENT.md)**，内含可直接交给服务器 Agent 的任务、[二次元 HTML 模板](docs/website/index.html)、本机只读数据桥，以及 HTTPS、加密隧道、脱敏、缓存和防刷验收步骤。公开网站不提供聊天、生图或管理接口，前端不接触真实 Key。

本机展示桥的后台任务、自启、巡检恢复及暂停方法见 [Windows 常驻维护](docs/WEBSITE-RESIDENT.md)。本机配置和状态保存在已忽略的 `runtime/website-service/`，不要放入公开网站或部署包。

## 可以做什么

| 功能 | 说明 |
| --- | --- |
| 账号管理 | 分别管理 WorkBuddy、Trae、Qoder 账号，支持官方登录、凭据导入、启用与停用、切换当前账号。WorkBuddy 还可以读取本机桌面端登录。 |
| 统一网关 | 给客户端配置一组网关地址和 Key，调用不同平台的模型；根据账号的授权、额度和模型可用情况进行调度。也可以使用各平台自己的接口直连。 |
| 模型目录 | 浏览账号实际可用的模型，按名称或 ID 搜索、分页查看，复制完整 ID，或直接带入 API 示例。 |
| 自动模型 | 在统一网关中创建 `auto/coding` 等固定模型 ID，配置真实候选模型的顺序、启停、超时与冷却；候选不可用时按序切换。配置保存在本机，修改仅影响新请求。超时切换可能产生额外消耗。 |
| 签到与额度 | 查询签到结果，为指定账号、某个平台或全部账号领取奖励，查看余额及平台返回的额度明细。 |
| 调用统计 | 查看网关的调用记录、趋势、Token 和积分消耗。可选是否保存对话原文及保留期限，并在本机删除单条或清空全部记录。 |
| API 接入 | 工作台依次展示设置 API Key、添加授权账号、选择模型、测试消息和接入客户端。页面提供测试聊天、请求示例和 OpenAI 兼容的 Chat Completions 接入参数。 |
| ChatGPT / Codex | 首页或侧栏进入独立工作区 `/admin/codex`，添加和独立管理多个账号，查看各自套餐与额度，按模型权限和可用额度调度，测试多轮文本对话和生图。专属 Base URL 为 `/codex/v1`，只使用 ChatGPT 账号；沿用网关端口和 Key，不参加跨平台自动切换。需可运行的官方 Codex，不锁定版本号。 |

工作台可以直接查看和编辑当前服务的完整 API Key，保存后与「连接设置」同步。页面提供深色和可莉两种外观，左侧目录可以折叠，窄屏下也能使用。

网关统一发布 `Klee/模型名`。不同平台和地区的同名模型只显示一次。在「统一网关 → 模型目录」点击全局主路由平台即可设置默认来源，也可逐个模型单独指定。升级后请重新复制 ID、配置别名和自动模型组。旧平台前缀已停用。

## 网关和平台页面怎么分工

「统一网关」用于汇总各平台账号、查看可调度状态，并向客户端提供统一的模型入口。客户端通过它接入时，只需要使用网关 Key。

WorkBuddy、Trae、Qoder 各自的页面负责管理对应平台的登录、账号、签到和额度。如果你只用一个平台，也可以直接使用它的 API 地址和 Key。

默认管理入口是 [http://127.0.0.1:18887/admin](http://127.0.0.1:18887/admin)，网关 Base URL 是 `http://127.0.0.1:18887/v1`。服务启动后，在页面里可以复制实际使用的地址和模型 ID。

## 文档入口

| 你想做的事 | 看这里 |
| --- | --- |
| 第一次安装、启动，或者连接自己的客户端 | [使用教程](docs/TUTORIAL.md) |
| 让 agent 完整执行 Docker 部署、升级或故障恢复 | [Agent 部署执行指南](docs/AGENT-DEPLOY.md) |
| 找启动失败、Key 无效、模型不可用等问题的处理办法 | [教程中的常见问题](docs/TUTORIAL.md#遇到问题时) |
| 查看地址、认证方式、请求参数和 PowerShell / curl 示例 | [API 接入指南](docs/API-GUIDE.md) |
| 查看可莉主题的素材来源 | [第三方声明](docs/NOTICE.md) |
| 查看参考项目与第三方许可 | [来源与声明](docs/NOTICE.md) |

## 运行环境和数据

源码运行需要 **Node.js 22.12 或以上版本**，首次自动安装和构建还需 npm；Windows x64 与 Linux x64 / arm64 便携包已包含运行环境。[使用教程](docs/TUTORIAL.md) 分别介绍便携版与源码版，仓库提供启动与停止脚本。Start 会自动准备源码缺少的前端依赖与页面，不要求用户先手动执行安装命令。

账号和 Key 保存在本机的各平台数据目录中。单平台服务监听本机回环地址；统一网关可通过 `gateway.lanAccess: true` 开启局域网模型接口。局域网客户端使用 `http://服务端局域网IP:18887/v1` 和网关 Key；账号、登录和密钥管理仍在服务端本机控制台操作。登录、签到和模型调用会访问对应的平台服务。模型权限、可用额度与调用限制仍由平台和账号决定。

Windows 下账号存储的加密密钥受当前用户的 DPAPI 保护。换电脑或换 Windows 用户时，原来的加密账号可能无法直接读取。更新、保留数据和重新接入的说明见 [使用教程](docs/TUTORIAL.md#更新和本地文件)。

工作台会明文显示完整 Key。分享截图、日志或反馈问题前，请遮住 Key、令牌和账号隐私信息。

## 代码在哪里

前端使用 Vue 3、TypeScript、Vite 和 Element Plus，后端使用 Node.js。

```text
frontend/              管理页面
klee-api/app/          本地 API、账号存储和统一网关
klee-api/Klee-*-web/   各平台适配器
scripts/               启动管理器和组件安装脚本
docs/                  教程、接口与来源说明
```

准备贡献代码或报告问题时，请先看[贡献指南](CONTRIBUTING.md)。开发模式、构建和测试命令放在[教程末尾](docs/TUTORIAL.md#想改代码的话)。

制作 Windows x64 便携包：在 Windows x64 上执行 `npm run release:win`，命令会安装构建依赖、构建前端、校验官方运行时并生成 `output/releases/` 下的 ZIP 和 SHA-256。打包采用文件白名单，不包含本机账号、Key、聊天记录或运行日志。使用后的目录含个人数据，请分发原始发布 ZIP，勿重新压缩正在使用的目录。

## 许可与来源

项目代码使用 [MIT License](LICENSE)。平台兼容实现的参考来源、官方组件和第三方许可记录在 [NOTICE](docs/NOTICE.md) 及对应适配器目录中。

可莉主题为非官方同人主题，可莉、嘟嘟可及原神相关角色素材的权利归 HoYoverse 所有，相关角色素材不包含在本项目 MIT 许可的授权范围内。
