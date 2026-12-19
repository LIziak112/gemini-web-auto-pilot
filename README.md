# Gemini Web Auto-Pilot

零依赖、Manifest V3（MV3）浏览器扩展，用于在 **Gemini Web (`gemini.google.com`)** 的 **Task Mode（任务模式）**、**Auto-Browse / Agent（代理）** 与 **MCP 工具调用** 中实现中英双语（CN/EN）自动授权与**多标签页后台无节流**持续推进。

---

## 核心解决的问题

1. **双语权限与任务推进自动化**：自动识别并点击中英文权限卡片（如 `Always allow` / `允许在此对话中使用` / `始终允许`）、任务计划确认（`Start task` / `开始任务` / `Continue task` / `继续任务`）以及长输出分段继续（`Continue` / `继续`）。
2. **后台多标签页无节流推进**：Chromium 会对隐藏/后台标签页（`document.hidden === true`）的 `setTimeout` 进行严重节流。本扩展通过 **Content Script -> `SCHEDULE_TICK` -> MV3 Service Worker 非节流定时器 -> `WAKE_TICK` -> `scanNow()`** 通道，使多个后台标签页并发推进而不互相干扰。
3. **严格的防误点与熔断保护**：避免误点 `Take over task` / `接管任务`、删除/重命名等危险弹窗、含输入框的表单弹窗以及代码块中的伪按钮，并在配额耗尽或响应停滞时按标签页独立熔断。

---

## 重要前置提示（Connector 总开关）

在使用本扩展前，建议先打开 Gemini 官方连接器设置页：

- **`https://gemini.google.com/customize/connectors`**

将常用连接器设为 **Always allow（始终允许）**。  
原因：如果官方连接器处于单次询问状态，每次工具调用都会弹出单卡权限确认，不仅拖慢长任务，还会在卡片只提供单次允许（`Allow once` / `允许一次`）或用户策略冲突时中断流水线。配置好官方总开关后，本扩展作为兜底与多步骤推进器效果最佳。

---

## 架构概览

```text
+-----------------------------------------------------------------------+
|  Hidden / Active Tab (Content Script: src/content/engine.mjs)         |
|  - Shadow DOM + <slot> piercing (@material/web <md-filled-button>)    |
|  - MutationObserver (childList, subtree, attributes)                  |
|  - 4-Layer Anti-Misclick Guards + Per-Tab Circuit Breaker             |
|  - Web Lock keepalive: navigator.locks.request('gwap-keepalive-...')  |
|  - 240s Port rotation (PORT_ROTATE_INTERVAL_MS)                       |
+----------------------------+----------------------+-------------------+
                             |  SCHEDULE_TICK       ^  WAKE_TICK
                             |  TAB_TELEMETRY       |  RESET_TAB_BREAKER
                             v                      |
+-----------------------------------------------------------------------+
|  MV3 Service Worker (src/background/service-worker.mjs)               |
|  - TabRegistry (unthrottled timerApi per tabId + reason)              |
|  - chrome.tabs.update(tabId, { autoDiscardable: false })              |
|  - chrome.alarms heartbeat (SW_HEARTBEAT_PERIOD_MINUTES = 0.4)        |
|  - Per-tab badge status: count (#1e8e3e) | OFF (#5f6368) | ! (#d93025)|
+-----------------------------------------------------------------------+
```

### 安全护栏（4 层防误点）

1. **标签黑名单与负向子串拦截**：直接拒绝 `Don't allow` / `不允许`、`Edit plan` / `修改方案`、`Take over task` / `接管任务`、`Delete` / `删除`、`Pause` / `暂停` 等动作。
2. **危险上下文与子树隔离**：跳过 `<nav>`、`<header>`、`<code-block>`、`<pre>`、`<code>`、`<input-area>` 及扩展自身 HUD；拦截包含“确定要删除此对话吗？”、“delete this chat”等破坏性文本的弹窗。
3. **表单与编辑态保护**：跳过包含可编辑 `<input>` / `<textarea>` 的重命名或配置弹窗，避免未完成编辑时误提交。
4. **流式等待与单标签熔断器（Circuit Breaker）**：
   - 检测到可见的 `停止生成` / `stop-button` / `.streaming-cursor` 时禁止提前点击 `继续`；
   - 流式结束后等待 `settleWindowMs`（默认 `1800ms`）再经 SW `WAKE_TICK` 唤醒点击；
   - 遇到配额/速率限制文案（如“您的配额已用尽，请稍后再试” / `"quota exceeded"`）立即将**该标签页**切换为 `TRIPPED_QUOTA`（徽章显示红色 `!`），其他标签页完全不受影响。

---

## 构建、安装与测试

### 1. 构建与加载未打包扩展

```bash
npm run build
```

1. 打开 `chrome://extensions` 或 `edge://extensions`。
2. 开启右上角 **Developer mode（开发者模式）**。
3. 点击 **Load unpacked（加载已解压的扩展程序）**，选择本项目根目录（包含 `manifest.json` 的目录）。

### 2. 运行测试与 3 标签并发 E2E 仿真

```bash
npm test
```

`npm test` 会运行 `tests/*.test.mjs`，包括：

- `tests/matcher.test.mjs`：双语匹配、路由过滤与防误点规则单元测试
- `tests/background.test.mjs`：SW `TabRegistry`、端口轮换与徽章状态单元测试
- `tests/content.test.mjs`：Shadow DOM 穿透、流式延迟与熔断器单元测试
- `tests/multi-tab-e2e.test.mjs`：使用 `tests/e2e/harness-fixture.mjs` 的 **3 标签页后台并发 E2E 仿真**（验证后台 `setTimeout >= 400ms` 节流至 `30_000ms` 时，SW 非节流 `WAKE_TICK` 仍可按期唤醒后台标签页完成点击，并包含内存增量 `< 15MB` 与零残留定时器门禁）

---

## English Quick Start

**Gemini Web Auto-Pilot** is a zero-dependency MV3 browser extension for unattended bilingual (CN/EN) permission approval and multi-tab background progression on `gemini.google.com`.

- **Prerequisite**: Set trusted connectors to **Always allow** at `https://gemini.google.com/customize/connectors` so single-use per-card prompts do not interrupt long-running tasks.
- **Safety & Reliability**: Pierces `@material/web` Shadow DOM + `<slot>` trees, blocks destructive modals (`delete this chat`), editable dialogs (`<input>`), code blocks (`<code-block>`), and `Take over task`, and isolates quota/stagnation failures with a per-tab circuit breaker (`!`, `#d93025`).
- **Background Unthrottled Progression**: Uses `SCHEDULE_TICK -> SW unthrottled timer -> WAKE_TICK -> scanNow()`, 240s port rotation, Web Locks, and `chrome.tabs.update(tabId, { autoDiscardable: false })`.
- **Install**: Run `npm run build`, then load the repository root in `chrome://extensions` or `edge://extensions` with **Developer mode** enabled.
- **Verify**: Run `npm test` to execute the unit suites and the 3-tab concurrent hidden-background E2E marathon (`tests/multi-tab-e2e.test.mjs`).
