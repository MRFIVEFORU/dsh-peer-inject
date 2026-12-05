# dsh-peer-inject

> **这是一个 AGENT 方向的仓库** —— DSH（DeepSeek Harness）插件：让「另一个信道／另一个 agent 说的话」以**可反查的来源**进会话。


DSH 宿主插件：让**另一个信道／另一个 agent 说的话**以**可反查的来源**进会话。

## 它解决什么

从外部信道（IM 桥、定时器、另一个 agent）投进来的话走 `session/prompt`，落进会话是 `role:"user"` · `source.kind:"user"` —— 和用户键击**同形**，除自贴的标头外无法分辨。那叫「借用户的嘴说话」。

本插件把这类投递标成 `source.kind:"peer-message"`：

- 会话日志里**能反查到**是哪条信道、哪个会话投的（`source.channel`／`source.senderSessionId`）；
- 前端那句 `if (source.kind !== "user")` 会把它分到 **context 行**，不再画成「用户气泡」。

## 它不能解决什么（写清楚）

- **role 仍是 `user`**。会话格式 v4 不动、适配器不动、core 零改动 —— 代价是**出网时与真人同 role**，模型侧仍只能靠正文分辨。
- **只能投进宿主当前持有的会话**：agent 只在 `agent/created` 时登记、`agent/disposed` 时摘掉；没登记就回 `404 NO_AGENT`（不假装成功）。
- 拿不到「独立气泡」：要真 `role ≠ user` ＋ 单独渲染，是 B 档（约 9–11 个 core 文件 ＋ 会话格式 4→5）。

## 接口

```
GET  /health                     → {ok, held, seen, port, kind, hasToken}
POST /peer   X-Peer-Token: <口令>
     {"sessionId":"session-…", "text":"…", "channel":"qq-c2c",
      "wake":"steer"|"inject"|"followup", "senderSessionId":"…"}
  → 200 {ok:true, sessionId, kind, form:"relay", channel, chars, delivered}
  → 400 NO_SESSION / EMPTY_TEXT / BAD_JSON    401 BAD_TOKEN
  → 404 NO_AGENT（宿主没持有这条会话）
  → 503 NO_TOKEN_FILE      403 NOT_LOOPBACK
```

- 只听 `127.0.0.1`，并校验 `remoteAddress` 是回环。
- 口令文件默认 `<系统临时目录>/dsh-peer-inject-token.txt`（可用 `config.tokenFile` 或 `PEER_INJECT_TOKEN_FILE` 改）。
- `wake`：`steer`（缺省；空闲会起一轮、运行中在下一个 step 边界消费）／`inject`（只进 inbox，**不唤醒**）／`followup`（单独起一轮）。

## 装法

```powershell
# 1) 把本目录放进你的插件目录，或用 file: 依赖装进 profile
# 2) 在 profile 的 cordis.patch.yml 里 insert：
- insert:
    - id: peer-inject
      name: dsh-peer-inject
      config:
        port: 9310
        tokenFile: <你的口令文件路径>
# 3) 重启宿主（profile 在启动时读入，重启会断当前会话）
```

## 自测

外发版未带自测脚本（原 16 条自测用到本机路径）。机制自证的判据见文末「它不能解决什么」。

*MIT · 社区版 · 2026-12-05*
