# Windows 本机展示站常驻维护

展示桥由 Windows 任务计划程序托管，与终端、浏览器和 Codex 会话分离。配置、状态、有限大小的日志及安装备份仅保存在本机 `runtime/website-service/`，不包含 Key 的实际值，也不要将此目录放进网站或部署包。

## 已安装的任务

| 任务路径 | 启动与恢复方式 |
| --- | --- |
| `\KleeAPI\KleeAPI-SiteBridge` | 系统启动及原用户登录时启动；原用户 S4U、最低权限、不保存密码；无运行时长限制，异常退出后每分钟重试 |
| `\KleeAPI\KleeAPI-SiteBridgeWatchdog` | 启动、登录及每分钟巡检；任务不存在/被禁用/身份不符时不强行覆盖；缺失的展示进程自动启动，连续三次接口失败才重启 |
| `\KleeAPI\KleeAPI-ApiRelay` | 模型 API 的本机 `18890` 中转，供已有 Tailscale `18889` 使用；S4U 最低权限、启动/登录自启、异常退出重试，并由同一巡检独立检查。仅配置 `manageApiRelay:true` 时启用 |
| `\KleeAPI\KleeAPI-Gateway` | 原 Windows 用户登录后运行已有原生管理器，保留账号 DPAPI 身份；不自动打开浏览器，异常退出重试。此任务仅在本机配置 `manageGatewayAtLogon:true` 时启用 |

桥和巡检使用原用户 S4U 批处理身份，退出登录后仍可工作；完整网关使用交互用户身份，避免更换账号或将 DPAPI 账号交给 SYSTEM。尚未登录、原网关未运行或账号不可用时，桥返回数据未知，不制造模型或额度。

Tailscale 服务保持自动启动，启用 `set --unattended=true` 以维持未登录运行；保留服务原有故障重启规则，并启用非崩溃错误退出的恢复。巡检只补回丢失的 `18998 → 127.0.0.1:18998` 转发，保留其他转发，包括已有 `18889`；遇到端口映射冲突只记录状态，不重置登录、ACL 或所有 Serve 配置。

注意两条链路相互独立：展示页面走 `18998`，模型调用走 Tailscale `18889 → 本机 18890 → 网关 18887`。展示站正常不能证明模型 API 正常。中转只允许模型目录、Chat Completions、Responses 和生图的精确路由，透传客户端鉴权；不会把管理后台暴露出去，也不会自动发起模型请求。

## 检查

在项目根目录的 PowerShell 执行：

```powershell
Get-ScheduledTask -TaskPath '\KleeAPI\' | Select-Object TaskName, State
Get-Content .\runtime\website-service\status.json
Get-Service Tailscale
tailscale serve status
Invoke-RestMethod 'http://127.0.0.1:18998/site-data.json' | Select-Object version, generatedAt
```

`status.json` 中 `healthy:true`、`task:"Running"`、`tailnet:"running"` 表示巡检通过；`gateway:"waiting_for_logon"` 等状态表示完整网关依赖用户登录或需要检查。数据采集可能在网关恢复后的下一分钟刷新。

启用模型中转托管后，另外检查 `relayHealthy:true`、`relayTask:"Running"`。中转故障会独立触发恢复，不会因为展示页面仍健康而漏检；停用/归属不符的中转任务不会被强行启动或覆盖。

`watchdog.log` 只记录固定状态与恢复动作；超过 1 MiB 轮转，最多保留当前和一份旧日志。不会记录响应正文、Key 或账号错误内容。

## 更新与重新安装

实际路径以本机 `runtime/website-service/config.json` 为准。它只保存可执行文件、源码、私有 Key 文件的**路径**、端口、任务身份等本机设置，不保存实际 Key。不要公开此文件。

安装入口为 `deploy/website/install-resident.ps1`，需要 Windows 管理员权限，仅用于注册任务、设置 ACL 和配置 Tailscale 服务。任务日常运行使用最低权限。源文件变动后，先检查路径和现有任务归属，再从管理员 PowerShell 执行：

```powershell
& '.\deploy\website\install-resident.ps1' -ConfigPath (Join-Path $PWD 'runtime\website-service\config.json')
```

安装器会在本机备份已有任务 XML、Tailscale Serve 配置和服务恢复信息；检查 `install-result.json` 的 `success`，不能仅凭脚本窗口关闭判断成功。任务名被其他项目占用、回环端口属于未知进程或 Tailscale 映射冲突时会停止，不删除别人的任务或进程。

这是针对**已准备好本机配置**的维护入口，不是把部署包中的静态文件直接注册成系统服务。首次配置应由本机 Agent 核对实际项目、Windows 身份和 Key 路径后创建，不能复制另一台电脑的配置或账号。

## 暂停或回滚

先暂停巡检，再停止展示桥，避免巡检将它重新启动：

```powershell
Disable-ScheduledTask -TaskPath '\KleeAPI\' -TaskName 'KleeAPI-SiteBridgeWatchdog'
Disable-ScheduledTask -TaskPath '\KleeAPI\' -TaskName 'KleeAPI-SiteBridge'
Stop-ScheduledTask -TaskPath '\KleeAPI\' -TaskName 'KleeAPI-SiteBridge'
```

需要停止完整网关时，先禁用 `KleeAPI-Gateway`，再使用已有 `Stop-Manager.cmd` 正常停止。恢复时启用对应任务并启动它们。移除自启只删除上述本项目任务，保留原项目数据、账号、Key 和安装备份；需要回滚服务配置时使用对应安装备份，由管理员核对后恢复。

需要停止模型中转时，先暂停巡检，再禁用并停止 `KleeAPI-ApiRelay`；仅停止展示桥不会停止模型中转。不要在有客户端模型请求进行时做进程故障演练。

不要用 `tailscale serve reset` 停用展示站，它会影响原有模型转发。只撤销本站映射时使用 `tailscale serve --tcp=18998 off`，并先暂停巡检，保持其他端口不变。

本机断电、休眠、断网或 Tailscale 认证过期时，常驻任务不能代替实际网络连接。未实际重启/注销验收前，只报告任务触发器和恢复测试结果，不声称已验证整机重启后可用。

Tailscale 设备授权仍遵循管理台设置的密钥到期策略，本次没有取消认证过期机制。无人值守并不等于授权永不过期；到期前由设备管理员续期，或按组织安全策略在管理台单独配置可信设备。依据见 [Tailscale 官方无人值守说明](https://tailscale.com/docs/how-to/run-unattended#manage-key-expiry)。
