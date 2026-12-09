---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-21-hippocampus-window

English | [中文](2026-11-21-hippocampus-window.zh.md)

## Summary

The native agent loop records the task, window and generation and the optional SHA-256 digest of the Runtime handoff in hippocampus/window.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Hippo reads earlier DSH sessions without a window binding. A reader that does not recognize the new required event refuses the session before resuming. The handoff uses the existing durable inbox event and a normal identified user-role message.

<a id="verification"></a>
## Verification

Native agent factory tests exercised create, rejection of invalid envelopes, shutdown before the first model call, restore and pressure admission without the desktop host.

<a id="dev-note"></a>
## Dev Note

None.
