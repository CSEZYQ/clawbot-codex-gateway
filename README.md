# clawbot-codex-gateway

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?logo=node.js&logoColor=white)](#安装)
[![Codex Desktop](https://img.shields.io/badge/Codex-Desktop%20App%20Server-111111)](#工作方式)
[![Windows Verified](https://img.shields.io/badge/Windows-verified-2563eb?logo=windows&logoColor=white)](#平台兼容)
[![License: MIT](https://img.shields.io/badge/License-MIT-16a34a.svg)](LICENSE)

**微信连接 Codex 桌面端，支持多微信号。**

简体中文 | [English](README.en.md)

`clawbot-codex-gateway` 是一个运行在本机的轻量网关，用来把 ClawBot 收到的微信消息转发给本机 Codex桌面端，再把 Codex 的回复发回微信。

它不是一个新的聊天系统，也不自己实现记忆、模型或定时平台。它的目标很简单：让你可以在微信里使用本机 Codex桌面端，并能用上完整Codex桌面端的功能。

让codex帮你完成安装，然后用命令clawgw绑定微信号，支持多微信号绑定。

Codex桌面端 开启状态，网关会自动拉起。

## 能解决什么问题

- 能用上满血 Codex桌面端的所有功能
- 一个 ClawBot 微信账号长期绑定一个 Codex 线程，上下文持续保留。
- 多个 ClawBot 微信账号可以共用一个本机网关进程。
- 网关只做登录、转发、状态和配置，尽量保持轻量。
- 适合把个人微信或专用微信账号变成本机 Codex 的移动入口。

## 项目特点

- 一个用户命令：`clawgw`。
- 终端直接显示二维码，扫码登录微信侧 ClawBot/iLink。
- 扫码后默认隐藏后台运行，不弹出碍眼黑窗口。
- Codex Desktop 启动时，自动拉起本机网关。
- 默认自动选择当前可用的最高模型和最高思考档位。
- 微信侧不拦截 `/help`、`/status`、`/model` 等斜杠命令，用户发什么都默认交给 Codex。
- 一个微信账号对应一个长期 Codex 线程，不会因为聊天反复新建线程。
- 基于 Codex App Server，支持停止任务、运行中引导和线程级自动化工具接入。

## 工作方式

整体链路如下：

```text
微信用户
  -> ClawBot/iLink
  -> 本机 clawbot-codex-gateway
  -> 本机 Codex App Server
  -> 当前微信账号绑定的长期 Codex 线程
  -> 网关把 Codex 回复发回微信
```

网关会在本机保存少量状态，用来记录：

- 已登录的 ClawBot 账号；
- 每个微信账号绑定的 Codex 线程；
- 最近可用的微信 `context_token`；
- 已经投递过的 Codex 回复，避免重复发送。

## 安装

要求：

- Node.js `>= 22.5.0`
- 已安装并登录 Codex Desktop / Codex CLI
- 一个可用的 ClawBot/iLink 微信账号

从源码运行：

```bash
npm install
npm run build
node dist/index.js
```

发布到 npm 后：

```bash
npm install -g clawbot-codex-gateway
clawgw
```

从 GitHub 安装：

```bash
npm install -g user/repo
clawgw
```

## 快速使用

运行：

```bash
clawgw
```

然后在菜单里完成：

1. 扫码登录或刷新微信。
2. 查看当前网关状态。
3. 设置模型、思考档位和权限。
4. Codex MCP bootstrap 会自动写入，无需手动启用。

登录完成后，直接给绑定的 ClawBot 微信账号发消息即可。网关会把消息转给该微信账号绑定的长期 Codex 线程，并把 Codex 回复发回微信。

## 微信侧行为

- 微信里没有网关命令。
- `/help`、`/status`、`/model` 等文本不会被网关拦截。
- 如果当前 Codex 任务正在运行，后续微信消息会优先尝试引导当前任务。
- 如果引导不可用，消息会作为补充上下文排队，在当前任务结束后继续处理。
- 只有完整发送 `stop`、`cancel`、`停止` 或 `取消` 才会停止当前任务。
- 类似“请不要停止”这样的普通句子不会触发停止。

## 自动化与主动推送

项目支持 Codex 线程里的自动化工具接入，但这里有一个重要边界：

- `context_token` 由 ClawBot/iLink 微信侧生成。
- 网关不能伪造、续期或主动刷新 `context_token`。
- 普通聊天是主要稳定场景。
- 长期主动推送，例如每周新闻总结、每天定时提醒，依赖最近是否有可用的微信 `context_token`。
- 如果自动化结果暂时无法发回微信，网关会保留待补发结果。
- 同一个微信账号有多个待补发结果时，只保留最新的一条，避免用户回来后被旧消息刷屏。
- 同一个自动化任务重复运行时，新的计划运行结果优先；迟到的旧结果会被忽略。

因此，这个项目更适合作为“微信里的本机 Codex 入口”。长期无人值守主动推送可以用，但不要把它理解成微信官方推送通道。

## 本地状态与隐私

本地状态目录：

- Windows: `%APPDATA%\clawbot-codex-gateway`
- macOS: `~/Library/Application Support/clawbot-codex-gateway`
- Linux: `~/.config/clawbot-codex-gateway`

重要文件包括：

- `config.json`：网关配置。
- `accounts.json`：ClawBot/iLink 账号 token。
- `sessions.json`：微信账号和 Codex 线程绑定关系。
- `context-tokens.json`：最近可用的微信回复凭证。
- `delivery-state.json`：回复去重和自动化补发状态。
- `logs/gateway.jsonl`：运行日志。


## 平台兼容

- Windows：已在本机验证菜单、二维码登录、隐藏后台运行、MCP bootstrap、App Server runner 和测试套件。
- macOS/Linux：代码路径已保留，但还需要真实机器验证。

## 开发

```bash
npm install
npm run build
npm test
npm run check
```

常用本地命令：

```bash
node dist/index.js
node dist/index.js __doctor
node dist/index.js __run
node dist/index.js __mcp
```

排障开关：

```bash
CLAWGW_THREAD_MCP_ENABLED=0 node dist/index.js __run
CLAWGW_APP_SERVER_STREAMING_DELIVERY=0 node dist/index.js __run
```

## 当前边界

- 这是一个本机项目，不是云端托管服务。
- 需要用户自己拥有可用的 Codex 环境。
- 需要可用的 ClawBot/iLink 账号。
- 自动化主动推送受微信侧 `context_token` 限制。
- Codex App Server 和 Desktop 自动化相关能力仍属于相对新的集成路径，后续可能需要跟随 Codex 版本调整。

## License

MIT
