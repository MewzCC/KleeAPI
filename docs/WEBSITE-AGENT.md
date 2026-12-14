# 给服务器 Agent：部署 KleeAPI 公开展示站

## 交付目标与边界

用户在自己的 **Windows 电脑运行 KleeAPI**；服务器只托管静态 HTML/CSS/JS。访客能看模型目录、操作教程、Klee-W / Klee-T / Klee-Q 通道的剩余总额度，以及独立的 GPT / Codex 额度窗口。页面公开访问，所有真实凭据留在本机。

本任务授权范围是部署展示站和模型、额度的只读数据通道。现有模型 API、管理后台、账号和图片目录保持私有。不要把“部署网站”理解成公开聊天、生图、注册、充值或代理任意后台路径。

**公开页面和 JSON 只使用 Klee-W / Klee-T / Klee-Q / GPT 标识，不向浏览器返回原平台名称或映射。当前交付已包含可用的静态模板和本机只读展示桥**，不是要求 Agent 从零开发页面：

| 文件 | 用途 | 部署位置 |
| --- | --- | --- |
| [`website/index.html`](website/index.html) | 二次元插画、页面结构、四步接入教程 | 服务器静态根目录 |
| [`website/site.css`](website/site.css) | 樱粉、薄荷绿、淡紫配色及手机布局 | 服务器静态根目录 |
| [`website/site.js`](website/site.js) | 读取同源 JSON、搜索/筛选/分页/复制 ID | 服务器静态根目录 |
| [`../deploy/website/server.mjs`](../deploy/website/server.mjs) | 固定频率采集、白名单脱敏、只读缓存接口 | 用户 Windows 本机 |
| [`../deploy/website/nginx.conf`](../deploy/website/nginx.conf) | HTTPS、静态路由、精确数据转发、缓存、限速 | 服务器 Nginx |

交付目录只是源码，不代表公网已经部署。域名、证书、隧道和真实数据验收必须在目标环境完成。

## 1. 先固定部署对象

确认以下实际值，并记录在部署结果中：

- 展示站域名、服务器 SSH 地址、站点目录，以及已有 Nginx/CDN/证书管理方式。
- Windows 电脑的项目路径、运行账号和网关地址：原生默认 `http://127.0.0.1:18887`；Docker 默认 `http://127.0.0.1:18897`，以实际配置为准。
- 正在运行的源码/发布版本。网站展示桥必须与实际返回的模型前缀、额度字段兼容；本指南核对的是当前源码，不把旧发布包当成已支持。
- 由哪个本机 Agent/用户执行 Windows 步骤。**服务器 Agent 只有 SSH 服务器权限时，无法代替用户操作这台电脑**；先完成服务器部分，再明确交接本机命令及待验收项。

只复制表中三个公开页面文件到服务器；不要上传整个正在使用的 Windows 项目、账号库、Key、配置、日志、聊天、生图或宠物素材。用户的宠物配置、描述、图片和动画仅在本地保留，禁止上传、同步或迁移。

**完成条件：**域名、机器分工、项目版本、网关端口、已有站点和可用权限明确；部署不会覆盖其他站点或停止 Windows 原服务。

## 2. 明确数据通道与安全边界

```text
访客浏览器
   │ HTTPS：静态页面 + 同源 GET /site-data.json
服务器 Nginx（缓存、限速、固定路径）
   │ 受限加密通道：优先已有 Tailscale，或 SSH 反向隧道
Windows 127.0.0.1:18998：只读展示桥
   │ 定时读取，每分钟一次；访客请求不参与刷新
Windows 127.0.0.1:18887：现有 KleeAPI 私有接口
```

展示桥独立于现有网关，没有聊天、生图、登录、Key 恢复、签到或账号修改路由。固定读取地址由启动配置决定，访客无法传入 URL、Key、账号 ID 或刷新参数。它只监听 `127.0.0.1`，不需要修改 KleeAPI 的 LAN 访问设置。

公开接口只返回模型与额度展示字段及必要时间戳。公开的数据可被访客读取和复制，这是公开展示本身的含义。**HTTPS 和 SSH 保护传输，白名单与路由隔离保护凭据和调用权限**；前端 Base64、混淆或把解密密钥放进 JS 不属于秘密保护。

本方案阻止访客通过展示站调用模型、刷平台刷新或提取账号凭据；无法保证静态站永不遭受流量攻击。公网带宽攻击还需现有 CDN/WAF、流量上限和运营告警配合。只发布静态页和这个只读接口，风险与公开完整模型 API 不同。

**完成条件：**架构中没有浏览器直连管理接口，没有把网关 Key 注入前端或反向代理，没有公开模型调用路径。

## 3. Windows 本机启动只读展示桥

展示桥使用 Node.js >=22.12，仅依赖 Node 内置模块；不安装新 npm 包，不改现有服务。先在本机项目根目录验证：

```powershell
node --version
node --test tests/website-public.test.mjs
```

网关必须已经在本机运行。原生部署通常可直接启动：

```powershell
Set-Location 'C:\KleeAPI'
$env:KLEE_SITE_GATEWAY = 'http://127.0.0.1:18887'
$env:KLEE_SITE_KEY_FILE = Join-Path $PWD 'Gateway-Chat\data\Gateway\api-key.txt'
$env:KLEE_SITE_PORT = '18998'
node .\deploy\website\server.mjs
```

以上 `C:\KleeAPI` 是示例路径，执行前用实际项目路径替换。发布包或其他启动根目录可能不同，检查现有服务使用的 `Gateway-Chat/data/Gateway/api-key.txt`，不要创建另一套空账号库。如果 PATH 中没有 Node，使用版本满足要求的本机 `runtime/node.exe`。

Docker 原生 Key 位于容器 `/opt/klee-api/Gateway-Chat/data/Gateway/api-key.txt`。本机 Agent 可通过已有容器把该文件**直接写入本机受当前用户 ACL 限制的私有文件**，然后把 `KLEE_SITE_KEY_FILE` 指向它；保持网关地址为实际 Docker 回环端口。命令及日志不要打印 Key，文件不要放进网站目录或提交 Git。Key 轮换后同步更新这份私有文件。不要挂载整个 Docker socket、导出账号卷或开放管理端口来获取它。

展示桥每 60 秒读取 `/api/gateway/status?refresh=1` 与 `/api/codex/status`，单次读取有超时和大小限制；并发刷新会复用同一个任务。只查询状态，不执行付费模型请求。浏览器访问 `/site-data.json` 只读取内存缓存。首次成功采集前、查询失败时返回未知，不编造可用额度。

使用另一个本机终端核对脱敏接口；无需打印其全部数据：

```powershell
$site = Invoke-RestMethod 'http://127.0.0.1:18998/site-data.json'
$site.version
$site.channels | Select-Object id,state,updatedAt
$site.models.Count
```

常驻运行使用当前 Windows 用户的计划任务：记录 Node、脚本、工作目录和必要环境变量，设置失败重启，后台运行并限制日志访问。可以把非秘密的启动配置写入本机私有启动脚本；不要把真实 Key 放进任务参数。不要仅启动一个随终端关闭而退出的进程就宣称长期运行完成。源码仓库提供任务托管和巡检实现，已安装环境的操作见 [Windows 常驻维护](WEBSITE-RESIDENT.md)；精简静态部署包不包含这套本机安装状态。

**完成条件：**本机端口只绑定 `127.0.0.1`；快照包含真实模型与额度，或明确标记真实账号尚未接入。错误路径返回 404，POST 返回 405；本机服务保持正常。

## 4. 连接本机与服务器

### A. 已有 Tailscale 时优先复用

先在两端检查 `tailscale status`，确认对端在线，并记录 Windows 的 Tailscale IPv4 地址。Windows 已有其他 Serve 转发时保留原配置，不执行 `serve reset`，不把模型调用专用转发误当成展示数据接口。

确保第 3 节本机展示桥已在 `127.0.0.1:18998` 运行，然后在 Windows 增加专用只读转发：

```powershell
tailscale serve --bg --tcp=18998 tcp://127.0.0.1:18998
tailscale serve status
```

该转发仅在 tailnet 内使用，不启用 Funnel，不开放公网 18998。现有 tailnet 权限策略应只允许需要的服务器访问此端口；若策略阻止连接，精确调整对应访问规则，不放开全部端口或整个管理后台。

在服务器执行下面的检查，先把占位地址替换成 Windows 的实际 Tailscale IP：

```bash
curl -i -H 'Host: 127.0.0.1:18998' 'http://<Windows_Tailscale_IP>:18998/site-data.json'
```

必须保留此 Host 头，否则本机展示桥的 Host 校验会拒绝请求。Nginx 样例对应修改为：

```nginx
proxy_pass http://<Windows_Tailscale_IP>:18998/site-data.json;
proxy_set_header Host 127.0.0.1:18998;
```

保留完整样例的精确路径、缓存、限速和安全响应头。若网站实际部署在 `/site/` 子目录，将精确匹配改为 `location = /site/site-data.json`，上游仍是 `/site-data.json`，不要添加任意路径转发。

**完成条件：**服务器经 Tailscale 请求 Windows 的只读接口返回 HTTP 200、`version:2`。此方案**不需要服务器自身监听 18998**，服务器上 `curl 127.0.0.1:18998` 失败不能据此认定 Tailscale 断线。两端及 tailnet 权限检查、展示桥常驻和 Serve 配置都已核对。

### B. 没有合适的既有通道时使用 SSH

使用**专用 SSH 身份**，从 Windows 发起反向隧道：

```powershell
ssh -N -T -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o BatchMode=yes -R 127.0.0.1:18998:127.0.0.1:18998 site-tunnel@服务器地址
```

先完成专用 SSH 公钥安装及主机指纹核对，再运行此命令。不关闭主机密钥检查，不转发 `18887`、`18897` 或其他管理端口。服务器反向端口已占用时核对所属进程；不要杀掉未知进程。必须换端口时，同步修改隧道监听和 Nginx 的 `proxy_pass`、`Host`。

服务器 SSH 对专用 `site-tunnel` 用户使用以下约束，并用 `sshd -t` 与 `sshd -T -C user=site-tunnel,host=实际主机名,addr=实际客户端IP` 核对有效配置。保留已有登录通道，按目标系统的配置管理方式应用：

```text
Match User site-tunnel
    AuthenticationMethods publickey
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    AllowTcpForwarding remote
    AllowStreamLocalForwarding no
    PermitListen 127.0.0.1:18998
    GatewayPorts no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTTY no
    MaxSessions 0
Match all
```

专用身份只用于这个转发，不赋予站点文件写入或服务器管理权限。Windows 端为 SSH 隧道设置后台常驻和断线重连；电脑关机、休眠或断网时，网站仍可显示教程，动态数据应进入未知/不可用状态。

**完成条件：**服务器只在回环地址监听 18998，`curl http://127.0.0.1:18998/site-data.json` 返回脱敏数据；外网无法直接连接该端口。所有数据通道均有加密传输。

## 5. 服务器发布静态页与 HTTPS

本地预览也使用真实只读接口，不提供演示账号或预置余额。在项目根目录执行：

```powershell
$env:KLEE_SITE_PORT = '18990'
$env:KLEE_SITE_PREVIEW = '1'
node .\deploy\website\server.mjs
# 浏览器：http://127.0.0.1:18990/
```

沿用第 3 节的网关地址与本机 Key 文件；网关未连接时显示未知，GPT 成功查询且没有连接账号时显示“未接入”，不会生成账号卡片。此模式只额外提供三个固定静态文件，未知路径仍被拒绝。正式数据桥使用 18998 时清除 `KLEE_SITE_PREVIEW` 并恢复 `KLEE_SITE_PORT`，或使用另一个独立进程；隧道和 Nginx 必须指向同一个实际数据桥端口。

正式站只复制 `index.html`、`site.css`、`site.js` 到 `/srv/klee-site/releases/<发布版本>/`，将 `/srv/klee-site/current` 原子切换到这次版本。保留上一版用于回滚；Nginx 用户只读站点文件，没有写入项目或本机配置的权限。使用绝对目录并核对路径后再发布，不递归覆盖或删除其他站点目录。

依照 [`deploy/website/nginx.conf`](../deploy/website/nginx.conf) 新增独立虚拟主机，替换域名、证书路径、站点根目录和隧道端口，确认缓存目录能由目标 Nginx 工作用户使用。这个文件属于 `http {}` 内的 include，不能整体放进已有 `server {}`。使用服务器既有证书管理方式签发、续期和验证证书；样例 HTTP 端口只做重定向，使用 HTTP-01 时需另外按实际证书工具保留受限 ACME challenge 路径。

```bash
sudo nginx -t
sudo systemctl reload nginx
```

配置只允许以下资源，其余路径统一 404；全站只读，POST 等写方法为 405：

| 路径 | 来源 |
| --- | --- |
| `/`、`/index.html` | 静态页面 |
| `/site.css`、`/site.js` | 本地静态资源，无第三方字体/脚本 |
| `/site-data.json` | 只转发到服务器回环隧道端口，缓存 30 秒 |

不要将 [`deploy/nginx-api.conf`](../deploy/nginx-api.conf) 加入展示站，该文件用于另一类模型 API 部署。不要增加通用 `location /api/` 或把 `/` 代理给 KleeAPI。页面不使用跨域授权，也不设置 `Access-Control-Allow-Origin: *`；CORS 本身不能阻止服务端爬取，凭据隔离靠后端字段白名单。

样例同时设置每 IP 5 请求/秒、突发 20；全站 100 请求/秒、突发 100；每 IP 最多 10 个并发连接，超出返回 429。JSON 使用缓存锁，访客不能强制刷新本机平台。数值是初始配置，按真实流量和共享出口情况调整，不把小流量测试写成抗 DDoS 保证。

服务器只向外开放实际需要的 80/443 和受限 SSH。保留 SSH 当前规则，不盲目启用/重置防火墙；防火墙与云安全组均核对。已有 CDN 时启用对应 WAF/缓存/速率规则，限制源站入口；只信任真实 CDN 的代理 IP 段，不能直接信任任意客户端的 `X-Forwarded-For`。不要把所有访客误识别为同一个 CDN IP。

HTTPS 测通后保留样例的一天 HSTS；确认续期可靠后再按站点策略延长。样例未自动设置 `includeSubDomains`，避免影响不受本次管理的子域名。访问日志不记录查询串、Authorization 或 Cookie，配置日志轮转与磁盘上限。

**完成条件：**域名 HTTPS 正常、证书链及续期路径明确、CSP 下页面可用，模型与额度数据同源读取；私有接口无公网转发，限速/缓存已启用。

## 6. 数据契约与计算规则

唯一动态资源是 **`GET /site-data.json`**；不带鉴权参数。浏览器每分钟读取一次，密钥只由本机展示桥从私有文件读取。结构以展示桥 `buildSiteSnapshot` 的输出为准，前端仅接受版本 2；版本 1 含原平台名称的快照会被拒绝。公开目录不包含演示 JSON，测试夹具仅存在于测试代码中。

升级时同步发布本机展示桥和三个静态文件，并清理已有 CDN 的旧静态资源缓存；旧版浏览器可强制刷新。不要只更改标签而继续返回原平台字段。

| 字段 | 说明 |
| --- | --- |
| `version` | 当前契约为 2；没有演示模式或演示数据回退 |
| `generatedAt` / `modelsUpdatedAt` | ISO 时间；目录源时间与快照生成时间分开，不能刷新包装时间冒充源数据新鲜 |
| `models[]` | 仅 `id`、`name`、`channel`、`available`；保留可调用的完整 `Klee/模型名`，通道取可用的主平台或首个可用来源，过滤内部别名及含原平台品牌的 ID，清理名称中的品牌；最多 1000 条 |
| `channels[]` | 仅 Klee 通道 `id`、`state`、`updatedAt`、`balances[]` |
| `balances[]` | 按 `region + unit` 分组的已知 `remaining` 合计及 `knownAccounts`、`unknownAccounts`、`unlimitedAccounts` |
| `gpt` | 独立 `state`、`updatedAt` 与匿名 `accounts[]` |
| GPT 匿名通道 | 仅合成 `label`、套餐 `plan`、`state`、`fiveHour`、`weekly`；窗口含 `remainingPercent`、`resetAt`，缺失为 null |

计算与展示约定：

- 普通平台只汇总已启用且可确认的账号；同平台但区域/单位不同必须分行，绝不把积分、Token、次数或 GPT 百分比混成总数。重复身份按平台/区域/UID 去重，停用账号不计入。
- 未知余额不等于 0，无限额度不当作一个巨大数字；合计旁显示未知账号和无限额度账号数量。真实零余额显示 0。
- 查询失败、非 ready 或额度来源超过 5 分钟的账号计为未知；缺少原始 `quotaAt` 时也保持未知，不拿当前时间代替官方额度来源时间。
- GPT 逐通道展示 5 小时/周窗口和重置时间。多个账号的百分比不求和，不推算剩余 Token/调用次数，不把 Free 缺失窗口显示为 100%。只展示真实已连接的账号，未连接、重复身份和停用账号均不展示；没有连接账号时返回空数组和不可用状态，页面明确显示未接入。
- 模型“可用”来自目录与额度元数据，**没有为了展示而发起模型探测**；不是平台官方健康承诺。缺失可用状态显示未知。
- 浏览器按源时间判断过期，时间以浏览器当地时区显示；已过重置时间的窗口等待新快照，不能自行补满。断线时清除可用宣称，教程继续可读。
- 不返回 email、UID、nickname、Key、Cookie、token、OAuth 链接、原始错误、原始账户对象、机器路径、对话、图片或详细调用记录。后端采用构造新对象的字段白名单，不能透传再“删几个字段”。

本次只读契约不提供调用地址、Key 获取或模型调用；教程提醒访客通过已授权渠道向管理员获取客户端配置，不把展示域名当作可调用 API。

## 7. 上线验收与交付报告

在 Windows 本机执行 `node --test tests/website-public.test.mjs`；浏览器检查脚本位于 [`../tests/browser/check-public-website.js`](../tests/browser/check-public-website.js)。正式环境再从服务器和一个外部网络分别验收，不使用真实付费调用压测：

1. `/`、CSS、JS、JSON 返回正确 MIME；HTTP 跳 HTTPS，证书链正确，不使用 `curl -k` 跳过验证。浏览器 Network 只有同源静态资源和展示快照，没有真实 Key 或对私有平台接口的访问。
2. `/admin`、`/api/key`、`/api/codex/status`、`/v1/models`、`/v1/chat/completions`、`/codex/v1/images/generations`、`/.env`、`/.git/config`、`/demo.json` 均不能得到私有内容；GET 为 404，POST 为 405。
3. JSON 所有对象字段符合白名单；用私有测试夹具验证凭据/邮箱/身份和恶意 HTML 不出现在公开响应中，不把真实凭据写入测试日志。
4. 真实模型 ID 可搜索、筛选、分页、复制；无模型、读取失败和不完整数据有明确提示。GPT 专区始终独立，未知窗口没有伪造百分比；验证 390px 和桌面布局、键盘导航与 CSP 无执行错误。
5. 测试短暂关闭隧道，缓存到期后页面显示不可用；测试源时间超过 5 分钟，旧余额和百分比不继续显示为有效。恢复后能自动同步。此操作针对独立展示隧道，不停止原来的 KleeAPI。
6. 在获授权的预发布环境小规模验证 429、缓存复用和采集计数：大量页面 GET 不增加本机平台采集频率，不出现聊天/生图请求。避免对生产或第三方平台进行大流量测试。
7. 从外网确认 18998、18887、18897 等私有端口不可达；确认 Windows 展示桥及隧道常驻、重启后恢复，证书续期和备份/回滚步骤可执行。

交付报告包含：实际展示 URL、源码/页面版本、公开路由、真实数据更新时间、平台及 GPT 接入情况、HTTPS/隧道/缓存/限速检查结果、常驻方式、回滚版本，以及仍待本机用户完成的操作。账号未授权或隧道未连接时，准确写“静态页面完成，真实数据待接通”，不写完整上线成功。

## 可直接交给服务器 Agent 的任务

> 请完整阅读 `docs/WEBSITE-AGENT.md`，在目标服务器部署 KleeAPI 公开静态展示站，使用 `docs/website/` 已提供的二次元模板。展示模型目录、操作教程、平台剩余总额度及独立 GPT 额度。KleeAPI 仍运行在用户 Windows 电脑上，不上传账号、Key、运行数据或宠物素材；服务器只部署三个静态页面文件，并通过加密受限通道读取本机展示桥的 `/site-data.json`。按指南完成 HTTPS、精确路由、缓存、限速、脱敏和外网验收。请先完成你有权限执行的服务器步骤；缺少域名或本机权限时明确交接所需参数/本机命令，持续推进独立部分。最后报告实际入口、真实数据接通情况、安全验收、回滚办法及具体阻塞，不填充演示数字或虚构已连接账号。

## 安全配置依据

- HTTPS 配置和私钥权限：[Nginx HTTPS 官方文档](https://nginx.org/en/docs/http/configuring_https_servers.html)。
- 每 IP / 每站点请求速率及突发限制：[Nginx limit_req 官方文档](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html)。
- 资源来源限制与 XSS 防护：[MDN Content-Security-Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy)。
- SSH 远端转发监听约束：[OpenSSH sshd_config](https://man.openbsd.org/sshd_config#PermitListen)。
