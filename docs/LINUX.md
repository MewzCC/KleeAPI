# Linux 部署

适用于 Debian 12/13、Ubuntu Server 24.04 等仍受维护的现代 glibc Linux，支持 x64 与 arm64。自 v1.0.7 起，便携包内置对应架构的官方 Node.js 24.22.2 LTS，解压即可启动，无需安装 Node、npm 或编译前端。此发布方式不提供 CentOS 7 或 Alpine/musl 兼容保证；请下载与 CPU 架构对应的包。

Linux 便携包包含 `runtime/node`、Node 许可证和来源校验记录，以及构建好的前端；不包含 npm、Windows EXE/DLL、账号、API Key、设备身份或宠物数据。主服务启动不需要 npm。Codex 和 Qoder 原生组件按需独立安装。

## 启动与停止

从 Releases 下载匹配架构的 Linux 包，校验并解压到当前用户可写的目录。保留归档中的执行权限，无需先安装 Node。

```bash
sha256sum -c KleeAPI-1.0.7-linux-x64.tar.gz.sha256
tar -xzf KleeAPI-1.0.7-linux-x64.tar.gz
cd KleeAPI-1.0.7-linux-x64
bash ./Start-Manager.sh
bash ./Status-Manager.sh
bash ./Stop-Manager.sh
```

文件名中的版本及架构按实际下载文件替换。脚本支持带空格的目录。使用非默认 Node 时设置其绝对路径：`export KLEE_NODE=/usr/local/bin/node`。显式指定的路径不可用时会停止，不会改用其他 Node。

`Start-Manager.sh` 默认后台启动；`bash ./Start-Manager.sh --foreground` 前台运行，适合已有进程管理器。首次启动自动生成全新的本地 Key 和加密账号存储，账号需要在这台 Linux 上重新授权。Windows 的 DPAPI 加密账号无法直接迁移到 Linux；不要复制 Windows 数据目录进行部署。

管理器使用操作系统持有的实例锁和原子写入的状态文件。进程崩溃或机器重启后，旧 PID 被复用、状态文件损坏不会阻止新实例恢复；活跃实例存在时不会启动第二份，也不会按状态文件中的 PID 杀进程。升级此机制前先正常停止旧版服务。后台脚本模式被强制结束后若平台子进程仍占用端口，需确认并停止原实例的子进程；正式服务器推荐使用下面的 systemd 配置，由进程组统一回收。

源码启动需要先安装 Node 和 npm。运行 `bash ./Start-Manager.sh` 时会自动准备缺失的前端依赖和页面；正式部署建议使用预构建发布包，让 2GB 服务器避免现场构建。默认只监听回环地址，各平台默认端口见 `klee-config.json`。服务日志在 `runtime/logs`。

## systemd 常驻

将程序解压到 `/opt/klee-api`。创建专用服务用户及 HOME，并让它拥有程序、配置、runtime 及各平台数据目录的写权限：

```bash
sudo useradd --system --user-group --create-home --home-dir /var/lib/klee-api --shell /usr/sbin/nologin klee-api
sudo chown -R klee-api:klee-api /opt/klee-api
sudo install -m 0644 /opt/klee-api/deploy/linux/klee-api.service /etc/systemd/system/klee-api.service
sudo systemctl daemon-reload
sudo systemctl enable --now klee-api
sudo systemctl status klee-api
```

用户已存在时跳过创建步骤。unit 默认使用 `/opt/klee-api/runtime/node`，无需系统 Node；程序安装在其他目录时同步修改 `WorkingDirectory`、`ExecStart` 和 PATH 中的路径。源码部署或自行使用系统 Node 时，将 `ExecStart` 改成实际 Node 绝对路径。安装可选 CLI 后，也要让其目录出现在 unit 的 PATH 中。unit 使用固定 HOME 与前台 Node 管理器，不要同时运行后台启动脚本。停止、重启使用 `systemctl stop/restart klee-api`；`journalctl -u klee-api` 查看管理器输出。管理器拥有各平台子进程，退出时会清理它们。

升级前停止服务并备份 `klee-config.json` 和各 `*-Chat/data`；新版解压到独立目录，检查清单后只迁移同一 Linux 服务用户的业务数据和必要配置。保留旧版本以便回滚。不要复制旧 `runtime/manager.json`、日志、Node 或整目录覆盖新版。内置 Node 随发布包更新，Codex、Qoder 等可选组件需要单独维护。

## 管理页面与可选组件

在客户端使用 SSH 隧道访问管理页面：

```bash
ssh -N -L 18887:127.0.0.1:18887 your-user@your-server
```

浏览器打开 `http://127.0.0.1:18887/admin`。管理端口需要与隧道本地端口一致，才能通过应用的 Host 校验；本地端口已被占用时，修改服务器配置中的网关端口，并将隧道两端端口同步修改。WorkBuddy、Trae、Qoder 独立页面还需要对应的 18791、17864、17865 隧道，端口以实际配置为准。使用需要本地回调的登录流程时，还需转发页面/官方 CLI 给出的实际回调端口；Trae 默认 18080。不要将管理页面或登录回调直接公开。

ChatGPT/Codex 接入依赖可用的官方 Linux Codex CLI。按官方文档安装后，用服务用户确认 `codex --version` 可执行；必要时将 `codex.executable` 配置成正确的 Linux 可执行文件绝对路径。Linux 不会使用 Windows 应用目录或 `.exe`。账号授权和 CLI 功能依赖实际安装版本，发布包测试不包含真实账号登录或付费模型调用。

Qoder 按官方 Linux CLI/客户端说明安装并初始化身份组件；现有发现逻辑支持官方 CLI 的 `.qoder/.bin/runtime-info-linux-<arch>-...` 缓存、`/opt/Qoder/resources/umid/runtime-info` 和对应国内版目录。通过 `QODER_RUNTIME_INFO` 或 `QODERCN_RUNTIME_INFO` 可指定官方身份程序的绝对路径。环境变量应写入 systemd 的服务配置，文件必须可执行。`npm run setup:qoder` 是 Windows 身份组件安装命令，Linux 不使用它。

Trae 本机设备同步在 Linux 查找 `$XDG_CONFIG_HOME`（须为绝对路径）或 `~/.config` 下的官方客户端配置，在 Windows 使用 `%APPDATA%`，在 macOS 使用 `~/Library/Application Support`。必须由运行 KleeAPI 的同一系统用户登录本机官方客户端，且账号一致。systemd 的独立 HOME 不会自动读取桌面用户的配置。无桌面客户端的服务器无法同步官方客户端设备。多账号签到现在使用独立的授权设备上下文，不再强制要求本机设备同步；有效授权仍是前提，平台是否接受领取需实际核对。

Codex 生成图片在本机保留 14 天，服务启动时及运行期间每天检查过期文件，关闭服务期间不执行清理。清理覆盖本项目的图片输出目录及各隔离账号的 CLI 生图附件，跳过检测到的符号链接，在删除前复核目录祖先、文件身份和修改时间，不清理账号凭据或其他业务文件。目录须仅由服务用户维护；这不是防御同用户恶意进程反复替换目录的安全隔离机制。单个文件被占用或无权限时继续清理其他文件，并在日志中报告。需要长期保留的图片请另存到输出目录之外。Windows 和 Linux 使用相同规则。

## 公网 API

在配置了可信 HTTPS 证书的 Nginx `server` 块中引入 `deploy/nginx-api.conf`。样例只开放模型列表、Chat Completions、Responses 和图像生成接口（含 `/codex/v1` 入口），保留 Bearer API Key，支持 SSE，其余路径返回 404。不要将整个 `/admin` 或 `/api` 目录代理到公网。浏览器 Origin 校验仍由应用执行；反向代理不移除 Origin，也不无条件放开跨站访问。

此样例适用于 KleeAPI 直接运行在 Linux 服务器。Windows 本机通过 Tailscale 转发时，上游应改为 `http://<Windows_Tailscale_IP>:18889`，并设置 `proxy_set_header Host <Windows_MagicDNS名称>:18889`；该地址对应另外配置的 API-only relay，不是原始管理端口。机器名/IP/端口改变后同步修改。

只用公网 IP 时也需要 HTTPS。Let’s Encrypt 已支持短期 IP 证书，使用支持 IP 证书的 ACME 客户端并配置自动续期；具体签发和端口要求按当前官方文档执行。服务使用者自行保管 Key，不在配置样例或日志中写入真实 Key。

## 制作与验证发布包

在 Linux 源码构建机安装 npm 依赖，执行（归档使用原生 Linux tar 保留 POSIX 文件权限）：

```bash
npm run release:linux
# arm64 包：npm run release:linux -- --arch=arm64
```

输出在 `output/releases`，包名包含版本、Linux 与架构，并附带 SHA-256。打包严格使用应用文件白名单，不复制当前电脑的配置、账号、日志和运行目录。前端依赖只用于构建，部署服务器不需要安装它们。

在匹配架构的真实 Linux 上验证干净包：

```bash
npm run release:verify:linux -- output/releases/KleeAPI-1.0.7-linux-x64.tar.gz
```

验证过程使用不含 Node/npm 的 PATH，取消 `KLEE_NODE` 覆盖，在临时目录启动四个服务，并确认管理器及全部平台子进程均运行包内 Node；检查空账号、鉴权、管理页面、状态、正常停止、SIGTERM 和重启，不使用当前项目的真实账号。GitHub Actions 的 Linux 发布任务执行同样的检查。Windows 上的单元测试与 shell 语法检查不能替代 Linux 实机验证。

在装有 systemd、Nginx 且可使用 `sudo` 的专用验证机上，可追加 `--systemd` 检查真实 unit 的启停、主进程崩溃重启和 API-only Nginx 代理：

```bash
npm run release:verify:linux -- output/releases/KleeAPI-1.0.7-linux-x64.tar.gz --systemd
```

该选项临时安装独立测试 unit 并在结束时删除；不修改生产 unit。CI 分别在原生 x64 与 arm64 runner 上构建、验证对应架构的包，使用 Node 22 和 24 检查兼容性。官方组件的真实账号授权和模型调用仍需在目标服务器单独验收。

在 Docker 等没有 systemd 的 Linux 验证环境中，安装 Nginx 后可使用 `--nginx` 单独验证真实反向代理和发布包生命周期，不需要提升容器权限。验证脚本固定 tar 的 UTF-8 语言环境，避免默认 `C` 环境把中文文件名转义后误判为不安全路径。

参考：[Node 支持平台](https://github.com/nodejs/node/blob/v24.x/BUILDING.md)、[Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve)、[Let’s Encrypt IP 证书](https://letsencrypt.org/2026/03/11/shorter-certs-certbot)。
