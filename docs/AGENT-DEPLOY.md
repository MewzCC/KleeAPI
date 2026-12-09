# Agent 部署执行指南

本指南供收到“部署、更新、恢复或验收 KleeAPI 的 Docker 版本”任务的 agent 执行，适用于 Windows Docker Desktop 的 Linux containers 和 Linux Docker Engine。仅编辑或审阅文档时，不执行部署命令。普通使用说明见 [DOCKER.md](DOCKER.md)。

目标是连续完成检查、构建、隔离验收和正式启动，发现问题时按本指南处理，直到满足完成标准或得到具体、可复核的阻塞原因。不得把一条启动命令执行成功当作部署完成。

## 执行边界

- 使用用户指定的源码目录和版本，保留已有未提交改动；记录本次部署是否包含这些改动。使用源码构建，Windows ZIP / Linux tar.gz 应用包不具备完整 Docker 构建上下文。
- 默认部署到本机 Docker，项目名为 `klee-api`。已有项目保持原项目名和命名卷；只有用户要求新建独立实例时才另选项目名。隔离验证脚本使用的随机测试项目不属于正式部署。
- 保留 Windows 原生服务和数据。容器使用独立账号库，Windows DPAPI 账号不能直接在 Linux 解密，账号在目标环境重新授权。
- 构建、备份及验收均保留在当前目标机；宠物配置、描述、图片和动画素材只在本地保留，禁止上传、同步、迁移或分享至云端。保持 `.dockerignore` 的白名单和私有文件排除规则。
- 管理端口只发布到 `127.0.0.1`，保留专用桥接网络及 `enable_icc=false`。不使用 host/shared 网络、默认 Images → Run 配置、特权容器或 Docker socket 挂载绕过部署设置。
- 现有数据通过命名卷保留。恢复出厂设置、注销 WSL、清空数据卷或覆盖账号不是启动故障的处理步骤。涉及其他实例停机、删除数据、远程发布或付费调用时，沿用用户已给出的授权；缺少必要授权时，只询问对应的具体动作。

## 1. 固定部署对象

目标机尚无源码时，从用户指定或已确认的本项目仓库地址检出到新目录，切换到要求的版本后再继续；不覆盖已有工作目录。构建目标始终是这份已确认的源码，而不是从正在运行的容器导出的带数据快照。

在源码根目录执行并记录：

```text
git rev-parse --show-toplevel
git rev-parse HEAD
git status --short
docker context show
docker context inspect
docker version
docker compose version
docker info --format '{{.OSType}}/{{.Architecture}}'
```

确认 `Dockerfile`、`.dockerignore`、`compose.yaml`、`deploy/docker/entrypoint.mjs` 和 `scripts/verify-docker.mjs` 存在。若目录不是 Git 检出，用源码来源、版本和文件检查结果代替 Git 版本记录。

检查 Docker **服务端**确实响应，`OSType` 为 `linux`。本机 context 的 Docker endpoint 应是 `npipe://` 或 `unix://`；不向未授权的远程 builder/context 发送本机构建上下文。远程 Linux 部署时，在已确认的 SSH 会话中检出授权源码并执行本指南，不上传本机正在使用的目录或数据卷。

本项目已有 amd64 容器实测；ARM 必须在相应环境补跑验收，不能把 amd64 或模拟运行结果写成原生 ARM 验收。

**完成条件：**源码版本、目标宿主机、Docker context、架构和正式项目名均已确定，Docker Linux 服务端可用。服务端不可用时先处理第 8 节，不继续构建。

## 2. 核对现有实例、有效配置和端口

以下命令以项目 `klee-api` 为例。用户指定其他项目名时统一替换；所有正式命令使用同一项目名、context、Compose 文件和环境文件。

```text
docker compose -p klee-api -f compose.yaml ps -a
docker compose -p klee-api -f compose.yaml config --quiet
docker compose -p klee-api -f compose.yaml config --format json
```

解析配置，记录镜像名、四个 `KLEE_*_PORT` 和发布地址；如配置后来包含秘密，不输出整份配置。端口默认值以 `compose.yaml` / `deploy/docker/example.env` 为准，管理页默认是 `http://127.0.0.1:18897/admin`。

检查规则：

1. 四个端口为不同的 1024–65535 整数，避开 1455、18080，且发布端口、容器目标端口和对应环境变量一致。
2. 每个发布地址都是 `127.0.0.1`；网络保持 `com.docker.network.bridge.enable_icc: "false"`；保留非 root、只读根文件系统、命名卷和 tmpfs 设置。
3. 检查宿主机监听进程：Windows 使用 `Get-NetTCPConnection -State Listen`，Linux 使用 `ss -ltnp`。属于当前正式容器的既有监听是正常的；不停止无关占用进程。
4. 需要换端口时，只在不存在 `.env` 时从 `deploy/docker/example.env` 创建；已有文件就精确修改相关项并保留其他配置。**进程环境变量优先于 `.env` 和 `--env-file`**：同步或临时移除冲突的 `KLEE_*_PORT` / `KLEE_IMAGE`，随后重新解析有效配置，不能只检查文件文本。

已有健康实例且版本正是本次目标时，复用它并进入验收；更新版本时先执行附录 A。不要通过随机更换正式项目名来解决端口或状态问题，否则会创建另一套空账号卷。

**完成条件：**有效配置及端口无冲突，现有实例和数据去向已确认，升级所需备份及回滚记录已就绪。

## 3. 构建目标镜像

```text
docker compose -p klee-api -f compose.yaml build app
```

Dockerfile 完成前端依赖安装、构建、干净发布组装及官方 CLI 安装。宿主机不需要运行前端 `npm ci`，也不复制本机 `frontend/dist`、Node、账号或运行目录进镜像。镜像和 CLI 的固定版本以 Dockerfile 为准。

若出现 builder/context 不匹配提示，先记录并处理当前进程的 `BUILDX_BUILDER`，再使用已核对的**本地** context 和有效配置中的镜像名直接构建：

```text
docker --context <本地context名> build --builder <本地context名> -t <有效配置中的镜像名> .
```

尖括号字段必须从实际输出取值后替换。此处不修改用户的全局默认 context，不改用云端 builder。基础镜像或 npm 下载失败时，检查网络、代理、证书及 registry 错误；不关闭 TLS 校验，不替换为来源不明的镜像或二进制。

**完成条件：**构建退出码为 0，`docker image inspect <镜像名>` 能找到目标架构的本地镜像。记录其不可变 image ID。

## 4. 在独立项目上完整验收镜像

完整验证脚本需要宿主 Node.js >=22.12.0，只使用 Node 内置模块和 Docker CLI，不需要安装宿主前端依赖：

```text
node --version
node scripts/verify-docker.mjs --no-build
```

Windows 若 PATH 中没有 Node，可检查项目已有的 `.\runtime\node.exe --version`，满足要求时用 `.\runtime\node.exe scripts/verify-docker.mjs --no-build`。若两者都没有，按已授权的软件准备方式在本地工具目录准备官方兼容 Node，校验官方发行校验和后再运行；不覆盖其他应用使用的系统 Node。仅部署容器本身不依赖宿主 Node，但不能在未执行验收时报告完整验收通过。

脚本复用当前 Compose 配置选定的本地镜像，显式覆盖测试端口，使用随机项目名、临时卷及禁止拉取策略。它检查：

- 四个服务、管理页面、匿名请求拒绝、Key 鉴权及 Host/Origin 校验。
- UID 1000、只读运行，以及同一桥接网络的其他容器不能连接管理入口。
- 容器重建后的 Key 保留、14 天过期图片清理和正常退出。
- 镜像内真实 Codex 的禁网模拟上游协议，包括文本、生图、工具隔离及多账号并发；不使用真实账号或付费模型。

失败时保留日志，按失败断言排查代码或环境后重跑。脚本负责清理自己的测试资源；不得拿正式项目或正式卷代替测试资源，也不得为了验收往正式账号库、图片目录注入测试数据。

**完成条件：**脚本退出码为 0，原正式镜像标签和正式数据未被测试替换；实际失败及修复过程有记录。

## 5. 启动正式实例并验收宿主机入口

```text
docker compose -p klee-api -f compose.yaml up -d --no-build --pull never --wait --wait-timeout 120
docker compose -p klee-api -f compose.yaml ps
docker compose -p klee-api -f compose.yaml exec -T app node deploy/docker/health.mjs
```

使用第 2 步取得的实际网关端口，从**宿主机**访问下面的路径，而不只是从容器内部访问：

| 请求 | 期望 |
| --- | --- |
| `GET /health` | HTTP 200，`ok=true`、`name=KleeAPI`、`platform=gateway` |
| `GET /admin` | HTTP 200，HTML 引用 `/assets/` 构建资源 |
| 不带 Key 的 `GET /api/gateway/usage` | HTTP 401 |

再检查 `docker compose ps -q app` 对应容器的 `.State.Health.Status` 为 `healthy`，`.HostConfig.ReadonlyRootfs` 为 true，`.Config.User` 为 node；检查实际网络选项和发布端口符合第 2 步。状态不是 healthy 时读取 `logs --no-color --tail 100 app` 以及健康检查错误，不删除卷来“重试”。

在 Docker Desktop 中，正式实例应出现在 `klee-api` 项目的 Containers 页面。保留实例运行，除非用户要求部署后停止。

**完成条件：**正式实例 healthy，四服务内部健康脚本退出 0，宿主机管理页可打开，私有接口匿名访问被拒绝，实际安全设置正确。此时可以报告“基础部署完成”。

## 6. 账号接入和登录回调

基础部署不要求先导入真实账号。容器生成自己的 Key；用户在管理页面使用本机 Key 恢复/设置流程并重新授权。agent 不在聊天、命令行或日志中展示完整 Key、令牌、账号库和认证文件，不生成虚构账号来假装完成真实授权。

用户要求完成 Trae / Codex 网页登录时：

1. 检查实际官方登录流程给出的回调端口；当前标准覆盖 Trae 18080、Codex 1455。
2. 检查本机端口占用。Windows 原生 Trae 常占用 18080；只有用户已授权停止对应原生实例时才正常停止它。否则报告明确冲突，基础部署继续保留可用状态。
3. 启用回调覆盖并保持原项目名：

```text
docker compose -p klee-api -f compose.yaml -f deploy/docker/compose.login.yaml up -d --no-build --pull never --wait --wait-timeout 120
```

4. 让用户在官方登录页面完成授权及必要验证，不绕过登录、代填未知凭据或读取其他应用的账号文件。远程服务器管理和回调使用 SSH 隧道，同一端口转发到同一端口。普通服务端口冲突时统一调整服务配置和隧道；官方固定回调端口冲突时先释放对应端口或报告阻塞，不能仅更换隧道本地端口、修改普通服务端口或绕过 Host/Origin 检查。远程访问细节见 [LINUX.md](LINUX.md)。
5. 完成或不再需要回调时，用第 5 步的基础 Compose 命令移除额外端口，并重新检查 healthy。

Qoder 需要身份组件时，在该容器用户的 HOME 中运行官方 `qodercli` 完成初始化，或按 [DOCKER.md](DOCKER.md) 配置官方 helper 路径；`qodercli --version` 只证明版本可执行。Trae 批量签到使用每账号独立的授权设备，不要求本机官方客户端同步；有效授权与上游是否接受领取仍须实测，不能承诺到账。

真实模型验证只在用户明确要求并允许相应消耗时进行：读取实际可用模型目录，选择授权范围内的模型，完成最小请求并确认响应。没有账号、权限或消费授权时，记录“基础部署完成，真实账号/模型验证待完成”，不要把空模型列表或模拟协议测试写成真实模型调用成功。

只有用户要求公网 API 时才按 [Linux 指南的公网 API 部分](LINUX.md#公网-api) 配置带可信 HTTPS 证书的路由白名单代理。用实际网关端口替换样例的上游和 Host，不照抄 18887；从外部核对模型路由鉴权、用户已授权的调用及管理路径拒绝，保持应用 Origin 检查和本机管理边界。仅本机使用的部署不额外开放防火墙或公网端口。

**完成条件：**用户要求的账号接入及业务请求有对应真实证据；必须由用户完成的步骤和平台限制单独列出。

## 7. 交付报告

交付时至少写明：

```text
源码：提交/版本，是否包含未提交改动
环境：目标宿主机、Docker context、实际架构
部署：正式项目名、镜像名和 image ID、healthy 状态
入口：实际管理 URL、网关 /v1 Base URL、各平台端口
数据：实际卷名，旧数据保留/新建独立账号库，备份和回滚记录的本地路径
验收：隔离脚本退出码、宿主机 HTTP 结果、验证时间
业务：真实账号/模型是否验收，用户仍需完成的操作
边界：本次未运行的平台或场景，当前环境尚存的故障
```

只报告真实执行结果；不把模拟上游当作真实账号调用，也不把本机 amd64 容器验收当作 ARM 或裸机 systemd 验收。

## 8. 故障分支

| 现象 | 处理顺序 | 继续执行的条件 |
| --- | --- | --- |
| Docker 只有 Client、管道不存在 | Windows 先正常启动 Docker Desktop/Linux engine，有限等待；Linux 检查 daemon/权限。已授权且 CLI 支持时可用 `docker desktop start --detach --timeout 60` | `docker info` 的 Linux 服务端响应 |
| Windows 出现 socket Error 1920 | 阅读下方 IPC 分支；不从“已安装 Docker”推断引擎可用 | 同上，并记录是否只是临时恢复 |
| 端口已占用 | 识别占用者，保留无关实例；统一修改有效环境变量和发布端口，再校验 Compose | 四端口无冲突，前后端端口一致 |
| 构建下载失败 | 核对网络/代理/证书/registry，保留错误后重试；复用可信缓存 | 构建退出 0，目标镜像本地可见 |
| builder/context 不匹配 | 按第 3 步直接指定已核对的本地 context/builder 构建 | 没有向未授权远端发送上下文 |
| 重启循环或 unhealthy | 查看容器退出码、健康检查、应用日志、卷权限和配置 JSON；保留原数据 | 已修复原因，healthy 及 HTTP 验收通过 |
| Key 恢复或跨平台页面失败 | 对照有效配置检查发布端口、Host、Origin 和浏览器地址，保留鉴权校验 | 实际端口与应用返回端口一致 |
| 登录失败 | 检查实际回调端口、覆盖文件、用户授权状态和官方组件；业务限制按第 6 步报告 | 账号授权得到真实确认，或明确记录待办 |

### Windows Docker Desktop IPC 分支

本机曾在 `sailor-ingest.sock` / `engine.sock` 的失效 AF_UNIX 对象上启动失败。先读取 `%LOCALAPPDATA%\Docker\log\host\com.docker.backend.exe.log` 的相关错误，避免上传诊断包或输出认证材料；可参考 [Docker 官方问题跟踪](https://github.com/docker/for-win/issues/15064)。

只有确认是这个具体故障、Docker 引擎不可用，并且宿主恢复操作已在用户授权范围内时，才考虑隔离临时 IPC 对象：

- 正常停止 Desktop，等待旧的 Desktop/backend 进程全部退出。不能与正在退出或启动的进程竞争移动目录。
- 只检查 `%LOCALAPPDATA%\Docker\run` 和 `%LOCALAPPDATA%\docker-secrets-engine` 的具体对象；后一目录只应有 `engine.sock`。确认候选内容全部是已识别的零字节 IPC reparse point，出现业务文件或未知内容就停止此分支。
- 使用原生 PowerShell，先验证解析后的绝对目标和备份路径严格位于对应父目录，再把候选目录原样重命名为同级带时间戳的本地备份，并重建空运行目录。保留备份；不递归删除、不跨 shell 拼接文件操作，不触碰数据 VHDX、镜像、容器卷或宠物文件。
- 正常启动一次并重新验证 Linux 引擎。仍然失败则停止反复隔离，报告精确错误和已保留的备份路径；安装升级、系统设置变更或其他恢复动作按授权范围处理。

这是已知故障的受限临时恢复，不等同于已修复 Docker Desktop 本身；未经验证不能承诺下次 Desktop 重启仍然正常。

## 附录 A：已有实例的更新、备份与回滚

更新前从**现有容器**记录 `.Image`，并为这个 image ID 保留一个本地回滚标签；不能只记录会被构建替换的 `klee-api:local` 标签。记录当前有效端口、环境文件和实际卷名。

```text
docker compose -p klee-api -f compose.yaml ps -q app
docker inspect <现有容器ID>
docker image tag <旧image-ID> klee-api-rollback:<本地时间戳>
```

卷的实际名字从容器 `.Mounts` 获取；`docker compose config --volumes` 给出的逻辑名字不一定就是实际卷名。正常停止本项目服务，在写入停止后逐卷备份到当前宿主机的私有本地目录，确认退出码和归档可读。例如，替换全部占位字段后，可用已在本地的可信镜像及只读源挂载备份一个卷：

```text
docker compose -p klee-api -f compose.yaml stop app
docker run --rm --pull never --network none --read-only --user 0:0 --entrypoint tar --mount "type=volume,source=<实际卷名>,target=/source,readonly" --mount "type=bind,source=<私有备份目录绝对路径>,target=/backup" <本地可信镜像ID> -czf /backup/<该卷备份名>.tar.gz -C /source .
```

保留归档权限，验证每个备份成功；备份内含私有凭据，只交付本地路径，不上传或分享。CLI HOME 若含宠物文件，也只允许本地保留。可先恢复旧实例提供服务，再构建、隔离验收新版，最后按第 5 步替换实例。

新版启动失败时，保留错误日志，把记录的旧 image ID 重新赋给有效配置使用的镜像名，然后用 `--no-build --pull never` 启动并验收。默认保留原卷；只有已确认需要恢复数据、用户授权范围覆盖且服务停止时，才从校验过的备份恢复到独立新卷并验证。不得用清空正式卷换取一个表面健康的空实例。
