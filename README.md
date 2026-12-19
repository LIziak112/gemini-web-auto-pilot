# Gemini Web Auto-Pilot

零依赖、Manifest V3（MV3）浏览器扩展，用于在 **Gemini Web (`gemini.google.com`)** 的 **Task Mode（任务模式）**、**Auto-Browse / Agent（代理）** 与 **MCP 工具调用** 中实现中英双语（CN/EN）自动授权与**多标签页后台无节流**持续推进。

## 安装步骤（两种方式任选，推荐方式一永久保留）

### 方式一：解压到固定文件夹加载（推荐，重启电脑不丢失）

1. 下载 Release 中的 **`gemini-web-auto-pilot-v0.1.1.zip`**（或直接 `git clone` 本仓库，仓库已内置预构建好的 `dist/` 与 `icons/`）。
2. 右键压缩包选择 **解压到 `gemini-web-auto-pilot-v0.1.1\`**（解压后打开该文件夹，应能直接看到顶层的 `manifest.json`）。
3. 浏览器打开 `chrome://extensions`（或 `edge://extensions`），开启右上角 **开发者模式（Developer mode）**。
4. 点击左上角 **加载已解压的扩展程序（Load unpacked）**，直接选中刚才包含 `manifest.json` 的文件夹即可（已打开的 `gemini.google.com` 标签页会自动生效，无需手动刷新）。

### 方式二：直接将 `.zip` 拖入扩展页（快速体验）

- `v0.1.1` 已将 `manifest.json` 直接置于 `.zip` 根目录，开启 `chrome://extensions` **开发者模式**后可直接将 `.zip` 拖入页面安装。*(注意：Chromium 会将拖入的 `.zip` 解压至系统 `%TEMP%` 临时目录，系统清理临时文件后可能失效，日常长期使用建议采用方式一。)*

## 重要前置提示（官方 Connector 总开关）

在使用本扩展前，建议先打开 Gemini 官方连接器设置页 `https://gemini.google.com/customize/connectors`，将常用连接器的总开关设为 **Always allow（始终允许）**（切勿只在聊天流的单张卡片上点单次允许，否则会退回逐工具弹窗）。配置好官方总开关后，本扩展负责自动处理官方无法跳过的任务确认、自动浏览、Workspace 写操作、Deep Research 与流式续跑确认。

## 核心特性与官方规范对齐

1. **双语权限与任务推进自动化**：自动识别并点击中英文权限卡片（`Always allow` / `始终允许` / `允许在此对话中使用` / `允许一次`）、任务计划确认（`Start task` / `开始任务` / `Continue task` / `继续任务` / `开始研究`）及长输出分段续跑（`Continue` / `继续`）。
2. **后台多标签页无节流推进与跨重启状态恢复**：通过 **Content Script -> `SCHEDULE_TICK` -> MV3 Service Worker 非节流时钟 -> `WAKE_TICK` -> 后台同步零延迟点击** 通道，配合 `autoDiscardable: false`、Web Lock 防冻结、4 分钟 `Port` 平滑轮换及 `chrome.storage.session` 会话持久化，确保多开后台页面并发推进且 Service Worker 空闲休眠重启后状态零丢失。
3. **4 层安全防误触与单页独立熔断器**：
   - 硬黑名单拒绝 `Take over` / `接管任务`、`Don't allow` / `不允许`、`Edit plan` / `修改方案`、`Stop` / `Cancel` / `Unlink` 等动作；
   - 拦截删除会话/账号/撤销令牌等破坏性弹窗、包含可编辑 `<input>` / `<textarea>` 的表单弹窗、代码块（`<code-block>`）伪按钮及 `/settings`、`/gems` 等管理路由；
   - 遇到额度上限（`quota exceeded` / `配额已用尽`）或输出哈希停滞时仅熔断当前标签页（徽章显示红色 `!`），绝不波及其他后台标签页。
4. **零 `innerHTML`（100% 兼容 Gemini Trusted Types CSP）**：页内右下角悬浮胶囊（左键单页暂停/恢复、右键切换授权档位）与工具栏多标签监控面板均采用纯 DOM API 构建。

## 本地开发与验证

```bash
npm run build
npm test
```

## English Quick Start

1. Extract **`gemini-web-auto-pilot-v0.1.1.zip`** to a permanent local folder (where `manifest.json` sits directly inside that folder) or `git clone` this repository (`dist/` and `icons/` are pre-built and included).
2. Open `chrome://extensions` or `edge://extensions`, enable **Developer mode**, click **Load unpacked**, and select the folder containing `manifest.json` (already-open `gemini.google.com` tabs activate immediately without refreshing).
3. Run `npm test` to execute all 33 unit, CSP, 3-tab background E2E marathon, adversarial regression, and official `chrome-extensions` compliance checks.
