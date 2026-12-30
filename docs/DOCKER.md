# Docker / Docker Desktop 部署

请使用本仓库源码目录进行构建；Windows ZIP / Linux tar.gz 是预构建应用包，不包含 Docker 构建所需的完整前端源码。Windows 上使用 Docker Desktop 的 **Linux containers** 引擎；Linux 服务器使用 Docker Engine 和 Compose 插件。宿主机不需要 Node 或 npm。镜像包含构建好的前端、Node 24 和完整官方 Codex CLI，默认以非 root 用户运行，根文件系统只读。

运行镜像使用 Debian glibc 环境，完整保留 Codex 的原生程序、辅助程序、语音资源及沙箱资源；不修改官方二进制。npm、Yarn、Corepack、Node 开发头文件和 Qoder CLI 不进入运行镜像；前端构建和 CLI 安装在独立构建阶段完成。WorkBuddy、Trae、Qoder 网关适配器仍保留。

当前已实测 Linux amd64 镜像及 Windows Docker Desktop 上的运行；ARM 镜像未实测，不将 x64 的结果当作 ARM 验收结果。

## 启动

在项目根目录运行：

```powershell
docker info
docker compose up -d --build
docker compose ps
```

浏览器打开 **http://127.0.0.1:18897/admin**。Docker Desktop 的 Containers 页面也可查看 `klee-api` 项目、日志和运行状态。首次构建需要联网下载官方基础镜像、npm 依赖及 CLI；构建采用文件白名单，不包含本机配置、账号、密钥、日志、Windows 运行时或宠物文件，不会发布到镜像仓库。

请先用 Compose 创建项目，再在 Docker Desktop 的 Containers 页面管理它；不要从 Images 页直接按默认 Run 配置启动，否则不会带上这里的数据卷、只读设置和网络隔离。

| 服务 | 默认本机端口 |
| --- | --- |
| 统一网关 / Codex | 18897 |
| WorkBuddy | 18801 |
| Trae | 17874 |
| Qoder | 17875 |

这些端口与 Windows 原生部署的默认端口不同，可以同时运行。默认只发布到宿主机 `127.0.0.1`，专用桥接网络禁用容器间通信，阻止同网络其他容器访问管理入口；远程管理可以使用 SSH 隧道或下方的内网 HTTPS 入口。保持 Compose 的桥接隔离和本机绑定，不要改成 host 网络、加入共享网络或把管理端口发布到 `0.0.0.0`。公网 API 使用仅开放模型路由的 HTTPS 代理，参照 [Linux 指南](LINUX.md)，上游 Host 和端口改成实际网关端口。

需要修改端口时，将 `deploy/docker/example.env` 复制为根目录 `.env`，修改对应数字后重新运行 `docker compose up -d`。Compose 会让发布端口与服务配置同步，保持浏览器 Host/Origin 校验及各平台跳转正常。端口须为 1024–65535 的不同整数，不能使用回调端口 1455、18080。网关别名、签到时间等其他配置保存在 `config` 卷中。

## 账号与登录回调

容器生成自己的 API Key，账号需要在容器中重新授权。不要把 Windows 的 `*-Chat/data` 绑定或复制到容器；Windows DPAPI 账号不能在 Linux 解密。容器数据与当前 Windows 实例独立。可通过管理页面的本机 Key 恢复/设置流程接入。

### 内网多电脑管理（Linux Docker）

主应用仍只发布回环端口。可选的 `admin-edge` 服务使用宿主机网络，仅绑定指定内网 IPv4 地址。它只转发控制台、静态资源和管理 API，不转发公网模型接口。管理员登录后可以添加、启停、删除账号，管理配置和密钥。所有使用同一管理员账号的人都拥有完整权限，包括导出凭据。请限制防火墙来源为可信管理网段。

1. 使用包含新版脚本的应用镜像。已有管理员密码时沿用原配置。首次启用时在运行中的容器设置密码，再重启主服务以加载它。

   ```sh
   docker compose exec app node scripts/set-admin-password.mjs
   docker compose restart app
   ```

2. 在 Compose 项目的 `.env` 中填写管理入口与证书目录。证书的 IP SAN 要包含实际地址，各电脑应信任签发机构。目录中仅放 `cert.pem` 和 `key.pem`，让容器用户 UID 1000 可读取。示例使用非特权端口。

   ```dotenv
   KLEE_ADMIN_ORIGIN=https://192.168.31.192:19443
   KLEE_ADMIN_TLS_DIR=/etc/klee-admin/tls
   ```

3. 使用同一套 Compose 文件启动和更新。源码构建时先执行 `docker compose build app`，确保主应用和边缘服务使用同一镜像。如果已有 `compose.override.yaml`，将 `-f compose.override.yaml` 放在下面两个文件之间。自动部署也需保留这个文件列表。网关端口由 `KLEE_GATEWAY_PORT` 读取，须与主服务实际端口一致。

   ```sh
   docker compose -f compose.yaml -f deploy/docker/compose.admin.yaml up -d
   ```

4. 各电脑访问 `https://192.168.31.192:19443/admin`，用 `admin` 登录。会话有效期 8 小时，同时保留最近 16 个登录会话。控制台通过同源路径访问平台，不需要在浏览器填写平台 API Key。外部应用仍使用单独的模型地址和 API Key。

在远程控制台打开「ChatGPT / Codex → 账号管理」，点击「添加 ChatGPT 账号」即可打开官方网页登录。浏览器拦截弹窗时，点击「打开官方登录页」。保留管理页，授权成功后账号列表会自动刷新。

远程电脑浏览器无法代替服务器接收本机回调。若授权后提示无法连接本机，复制地址栏完整网址并粘贴到原管理页的“完整回调地址”。Codex 会核对本次授权并自动提交，Trae 需要点击“提交回调”。仅接受本次待处理登录对应的 Trae `127.0.0.1:18080/authorize` 或 Codex `127.0.0.1:1455/auth/callback`（部分版本为 `localhost`）回调。无需向网段开放这两个端口。回调含一次性授权码，请勿转发或记录。JSON 导入用于迁移和备份。

管理员会话通过同源 `GET /api/codex/login` 查询当前授权进度。提交回调后，服务器上的 Codex 仍需连接 OpenAI 交换令牌。若提示换取令牌被拒绝（403），检查部署服务器的网络和服务访问权限，恢复后重新发起授权。请勿重复使用旧回调。

已有官方 ChatGPT 登录文件时，可在账号管理页面直接导入单个 `auth.json`，也可在对应账号卡片导出备份。远程导出完整文件需再次验证管理员密码。账号和续期结果保存在网关数据卷中，启用的账号会定期检查授权。迁移时请避免多个实例使用同一份登录文件同时续期。详见 [ChatGPT / Codex](API-GUIDE.md#chatgpt--codex)。

已有 HTTPS 代理时也可仅向本机网关转发管理页面和 `/api/`，保留管理员 Cookie，先校验外部 Host 和 Origin，再转换为网关的回环地址。平台路径为 `/api/console/{trae,workbuddy,qoder}/api/…`，回调仅使用 POST `/api/console/trae/api/login/{id}/callback` 和 `/api/codex/login/callback`。请勿透传客户端内部信任头或开放任意端口代理。未配置管理员密码时禁止开放管理入口。

### 同机自动回调

Trae 本机网页授权通常需要回调 18080；Codex 官方网页登录默认回调 1455。需要这些流程时启用额外的本机回调端口：

```powershell
docker compose -f compose.yaml -f deploy/docker/compose.login.yaml up -d
```

如果 Windows 原生实例已占用 18080，先正常停止原生实例，再启用回调。两个实例不能同时占用同一个本机回调端口。服务端口修改不能替代官方登录回调端口。登录完成后，可移除额外端口：

```powershell
docker compose up -d
```

镜像自带官方 CLI。可在容器中核对版本：

```powershell
docker compose exec app codex --version
```

精简镜像不再内置 Qoder CLI。需要 Qoder 官方身份组件时，使用官方渠道在匹配平台准备组件，通过只读挂载提供给容器，并在 Compose 的 environment 中设置 `QODER_RUNTIME_INFO` / `QODERCN_RUNTIME_INFO` 的容器内官方可执行文件绝对路径；所需的伴随文件也应保留。不要伪造设备信息。Trae 的可选本机设备同步仍要求同一环境中已登录的官方桌面客户端。批量签到已改为每账号独立的授权设备，不再要求容器内安装桌面客户端；仍需有效授权，领取成功以平台状态和实际到账为准。真实账号的额度、模型和登录流程需自行在目标环境确认。

## 数据、图片与更新

平台数据、配置、运行状态/日志、官方 CLI HOME 分别保存在 Compose 命名卷中。账号和 Key 在重建容器后保留；生成图片保留 14 天，启动时及每天清理过期文件，长期保存请提前另存。Docker Desktop 本机卷与 Linux 服务器卷使用同样的布局。

查看日志、停止和更新：

```powershell
docker compose logs --tail 100 app
docker compose down
# 保留数据的前提下重新构建、启动新版
docker compose up -d --build
```

`docker compose down` 保留命名卷；`docker compose down -v` 会删除该项目的数据卷。升级前先停止服务，按 `docker compose config --volumes` 列出的卷做本地备份，并保留旧镜像以便回滚。不要直接分享运行中的数据卷或容器快照。宠物文件不在构建和挂载范围内。

如果需要更新官方 CLI，修改 Dockerfile 的对应版本参数后重建，例如 `docker compose build --build-arg CODEX_VERSION=...`。升级前使用下面的隔离验证，并单独核对账号功能。

## 构建缓存自动回收

保留近期缓存可加速构建，无需每次构建后清空。Docker Desktop 的 **Settings → Docker Engine** 支持为内置 `docker` 构建器设置回收策略。将以下内容合并到现有配置，保留其他设置，再点击 **Apply & Restart**：

```json
{
  "builder": {
    "gc": {
      "enabled": true,
      "policy": [
        {
          "all": true,
          "filter": ["until=72h"],
          "reservedSpace": "1B"
        }
      ]
    }
  }
}
```

该规则在周期性回收时清理超过 72 小时未使用且可回收的构建缓存；不是创建满三天就删除，也不是到期立即执行。`reservedSpace` 使用极小的显式值，避免旧缓存仍被容量保留目标保护。已生成的镜像、容器和数据卷不属于此规则的删除范围。应用配置会短暂重启 Docker；自定义 Buildx 构建器需单独配置。

可通过 `docker buildx inspect` 检查实际生效的 GC 规则，通过 `docker system df` 查看缓存占用。手动按相同时间条件清理使用 `docker builder prune --all --filter "until=72h"`；`168h` 是七天。`--no-cache` 只禁止复用旧缓存，不会阻止新缓存产生。参见 [Docker 自动回收说明](https://docs.docker.com/build/cache/garbage-collection/)。

## 验证

项目提供本地 Docker Engine 的完整离线业务验证，账号和图片均为全新测试数据，不调用付费模型：

```powershell
npm run docker:verify
# 已构建镜像时：
npm run docker:verify -- --no-build
```

验证使用随机空闲端口、独立 Compose 项目和临时卷，检查四个服务、管理页面、鉴权、Host/Origin、其他容器不可访问、非 root/只读运行、容器重建后的 Key 保留、14 天图片清理和正常退出。另以禁网容器和本机模拟上游验证镜像内真实 Codex 的文本、生图、工具隔离及多账号协议，不使用真实账号。默认构建使用本次测试专用的镜像标签，结束后清理；`--no-build` 复用当前 Compose 配置选定的本地镜像，不替换或删除正式标签。测试显式设置环境变量，宿主机的正式端口不会覆盖测试端口。既有 Windows 服务及正式 Compose 项目不参与测试。

Docker Desktop 如果显示已安装但 `docker info` 失败，需先恢复其 Linux 引擎；项目容器无法修复宿主机 Docker 的启动故障。当前机器曾遇到 Docker 4.88 的失效 AF_UNIX socket 问题，问题与项目代码无关；相关症状可见 [Docker 官方问题跟踪](https://github.com/docker/for-win/issues/15064)。不要用恢复出厂设置处理未备份的业务数据。
