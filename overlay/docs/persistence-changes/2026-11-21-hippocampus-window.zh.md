---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-21-hippocampus-window

[English](2026-11-21-hippocampus-window.md) | 中文

## 概述

原生代理循环通过 hippocampus/window 保存任务、窗口、代次及可选的 Runtime 交接内容摘要。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-11-21-hippocampus-window
baseline: false
changes:
  - root: "event:hippocampus/window"
    previous: null
    after: "7b5cb0a57a1ec2e070c08e5ea6ddd703671183331e054283515f822010795eb3"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

Hippo 可以读取旧 DSH 会话。无法识别新必需事件的旧读取器会在恢复前拒绝这份会话。交接消息复用原生收件箱事件和现有消息格式。

<a id="verification"></a>
## 验证

原生工厂测试覆盖创建、无效交接包、首次模型调用前关闭、重新启动及上下文压力下的请求拦截。

<a id="dev-note"></a>
## 开发备注

无。
