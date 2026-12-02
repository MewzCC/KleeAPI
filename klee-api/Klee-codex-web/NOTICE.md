# ChatGPT / Codex 本地桥接

本目录为 KleeAPI 的原生 Node.js 实现，使用官方 Codex app-server 的 stdio JSON-RPC 协议。

- 官方协议：https://learn.chatgpt.com/docs/app-server
- 官方运行时：https://github.com/openai/codex
- 内置生图与额度：https://learn.chatgpt.com/docs/image-generation

发布包不包含 Codex 二进制或用户的 ChatGPT 凭据。官方运行时需单独安装，适用其自身许可和账号权限。本实现不会自动导入桌面 Codex 登录，不使用 API Key 作为付费后备。

工具隔离针对 `0.171.0-alpha.13.2` 验证，其他版本在模型调用前返回 `codex_safety_unverified`。验证方式见 `tests/codex-protocol.test.mjs`：使用本机官方二进制、虚构身份和回环伪上游，检查工具清单、图片结果、外部路径拒绝与命令拒绝；不代表真实账号授权、消费或云端生成验证。
