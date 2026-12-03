# Linux / CentOS 7 部署改造方案

日期：2026-12-03。状态：待用户确认部署方向；尚未修改运行代码。

## 目标与约束

将现有 KleeAPI 部署到无桌面 Linux 服务器，重点兼容 CentOS 7 x86_64。使用本地分支 `zcc/linux-centos7-deploy`，禁止推送远端。保留进入本次任务前已有的未提交改动，不擅自提交这些改动。

本方案由助手提出，尚未得到用户确认。默认服务器可通过 SSH 访问；是否已有 Docker、服务器具体内核与架构尚未核实。宠物配置、描述、图片和动画素材禁止上传、同步、迁移或分享；本次不操作宠物文件，也不将用户本地宠物素材纳入部署包。项目自带的普通前端静态资源与用户宠物文件应在打包白名单审查时区分。

## 已确认的问题

- 根项目要求 Node.js >=22.12.0，前端使用 Vite 7。降低到 Node 16/18 不是本次兼容方案。
- Node 22 官方 Linux x64 二进制要求 glibc >=2.28，CentOS 7 常规环境为 glibc 2.17。Node.js unofficial-builds 提供 glibc-217 变体，当前说明覆盖 Node 18–23；它属于社区兼容构建，不是官方支持的 CentOS 7 运行平台。
- Windows 发布脚本、发布清单校验和浏览器启动逻辑具有平台限制。源码管理器本身已使用跨平台 Node API，并具备前台生命周期、信号清理、日志和鉴权状态控制。
- 当前 `klee-config.json` 包含 Windows Codex 绝对路径，不能原样作为 Linux 部署配置。
- `gatewayNetwork` 仅接受本机或显式开启的私网模型请求。公网域名直接访问和远程管理页面不在现有允许范围。
- Qoder 的 `setup:qoder` 只提取 Windows EXE/DLL；Linux 已有官方 CLI 缓存及 `QODER_RUNTIME_INFO` 路径发现，但是否能运行取决于实际官方 Linux 组件。
- 本机为 Windows，Docker Linux 引擎当前不可连接；尚不能声称完成 CentOS 7 真机验收。

## 推荐方向

CentOS 7 采用原生部署：固定并校验 Node 22 的 `linux-x64-glibc-217` 兼容运行时，由 systemd 托管现有前台管理器。不要替换系统 glibc，不覆盖系统 Node。现代 Linux 使用满足版本要求的官方 Node。容器部署作为以后可选项，不作为旧内核兼容的保证。

若服务器可换系统，建议选择仍受维护的 Linux 发行版。CentOS 7 已于 2024-06-30 结束维护，这一适配只能提供兼容部署路径。

## 改造范围

1. **跨平台启动**：Linux 默认无浏览器启动；保留 Windows 当前启动体验。Linux 身份路径保持大小写语义。启动、停止、状态和安装失败信息应提供对应平台可执行的命令。
2. **Linux 部署入口**：新增使用 LF 换行的启动/停止 shell 入口，明确寻找指定 Node 与项目兼容运行时，正确处理带空格路径并透传退出码。后台常驻交给 systemd，避免双重守护。
3. **兼容运行时准备**：CentOS 7 x86_64 使用固定 Node 22 版本及 SHA-256 的兼容包；下载失败、校验失败、架构不支持或运行自检失败时停止。仅安装到项目专用目录；不执行远程脚本、不调整系统 glibc。部署端执行 `node --version` 和内置模块自检，明确说明 unofficial-builds 的支持级别。
4. **干净部署材料**：新增 Linux 配置样例、systemd unit、部署指南及可复用的发布白名单。配置样例不携带 Windows Codex 路径，不携带账号、API Key、设备身份、运行日志、用户宠物文件或现有本机配置。前端在构建环境提前构建，生产服务器启动不依赖 npm 下载。Linux 包与 Windows 便携包区分，不把 Windows EXE/DLL 当成 Linux 依赖。
5. **远程访问**：默认仅回环监听。管理页面用 SSH 隧道访问；根据实际使用的登录流程，转发 Trae 回调端口 18080 和 Codex 实际使用的回调端口（先核实代码及官方运行时行为），并提示本地端口冲突。需要公网调用时，提供可选 Nginx HTTPS 示例，仅白名单转发现有模型路由：`/v1/models`、`/v1/chat/completions`、`/v1/images/generations` 及对应 `/codex/v1/...` 路由；代理明确设置上游回环 Host，保留应用 API Key 鉴权，支持 SSE、请求大小和超时设置，其余路径拒绝访问。不得把整个 `/api` 或 `/admin` 反代到公网。
6. **可选官方运行时**：Codex 使用 Linux 官方 CLI 实际可执行文件，允许通过配置指定路径；文档说明 npm 包启动器和原生程序的差异，验证 stdio app-server 启动。Qoder 使用官方 Linux CLI/身份组件，保留显式路径覆盖。未安装时显示明确的平台提示，不影响其他平台启动；在未验证真实 Linux 二进制之前，不声称这两个可选组件已通过 CentOS 7 兼容验收。

## 持久化与运维

部署目录建议 `/opt/klee-api`，由专用非 root 用户运行，并使用该用户固定 HOME。各 `*-Chat/data`、`runtime` 和配置均需可写并在升级时保留，权限限制为服务用户可访问。systemd 使用绝对 Node 路径、WorkingDirectory、明确 HOME、前台模式与 `--no-browser`，提供重启策略和停止超时，按当前管理器生命周期处理子进程。

首次部署创建干净数据目录；本方案不自动迁移当前 Windows 的账号、身份、运行数据或宠物文件。前端授权导入通过已有流程处理。升级先停止、备份必要配置和业务数据，再替换白名单程序文件；不得整目录删除或覆盖数据。文档说明现有日志路径及轮转方式。

## 验收要求

- 保留现有 Windows 启动与发布测试；增加有实际行为断言的 Linux 启动、路径大小写、配置、打包排除和清单校验测试。
- 对 Node 下载校验、安装失败和已有运行时复用使用本地 fixture，不依赖联网测试。
- 执行相关 Node 测试、前端类型检查与构建；记录本次改造前已有失败，不能归因于本次改造。
- 有 Linux 执行环境时验证 shell 语法、启动/健康检查、状态、SIGTERM 停止及重启；CentOS 7 验收需记录真实系统版本、内核、glibc、架构和 Node 版本。
- 验证部署包不含账号、Key、Windows 本机配置及用户宠物文件。公网反代示例仅开放模型路由；管理入口通过 SSH 隧道访问。
- 若没有 CentOS 7 环境或服务端权限，交付可审查改动、已完成检查及待服务器执行的验收命令，明确区分本机检查与服务器实测。

## 参考

- CentOS 生命周期：https://www.centos.org/centos-linux/
- Node 22 支持平台：https://github.com/nodejs/node/blob/v22.x/BUILDING.md
- glibc-217 兼容构建与限制：https://github.com/nodejs/unofficial-builds
- Docker 当前 CentOS 安装前提：https://docs.docker.com/engine/install/centos/
