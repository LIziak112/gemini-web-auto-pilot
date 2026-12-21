# Gemini Web Auto-Pilot

零依赖、Manifest V3（MV3）浏览器扩展，用于在 **Gemini Web (`gemini.google.com`)** 的 **Task Mode（任务模式）**、**Custom Gems（`/gem/*`）**、**Auto-Browse / Agent（代理）** 与 **MCP 工具调用** 中实现中英双语（简/繁/英）自动授权与**多标签页后台无节流**持续推进。

## 安装步骤（两种方式任选，推荐方式一永久保留）

### 方式一：解压到固定文件夹加载（推荐，重启电脑不丢失）

1. 下载 Release 中的 **`gemini-web-auto-pilot-v0.2.9.zip`**（或直接 `git clone` 本仓库，仓库已内置预构建好的 `dist/` 与 `icons/`）。
2. 右键压缩包选择 **解压到 `gemini-web-auto-pilot-v0.2.9\`**（解压后打开该文件夹，应能直接看到顶层的 `manifest.json`）。
3. 浏览器打开 `chrome://extensions`（或 `edge://extensions`），开启右上角 **开发者模式（Developer mode）**。
4. 点击左上角 **加载已解压的扩展程序（Load unpacked）**，直接选中刚才包含 `manifest.json` 的文件夹即可（已打开的 `gemini.google.com` 标签页会自动平滑升级生效，旧实例自动销毁，无需手动刷新）。

### 方式二：直接将 `.zip` 拖入扩展页（快速体验）

- `manifest.json` 直接位于 `.zip` 根目录，开启 `chrome://extensions` **开发者模式**后可直接将 `.zip` 拖入页面安装。*(注意：Chromium 会将拖入的 `.zip` 解压至系统 `%TEMP%` 临时目录，系统清理临时文件后可能失效，日常长期使用建议采用方式一。)*

> **关于 `chrome://extensions` 显示 `检查视图：Service Worker（无效）` 的说明**：
> 简体中文版 Chrome 将 MV3 规范中的空闲休眠态 `service worker (Inactive)` 直译成了 `Service Worker（无效）`（并非报错；真报错会显示红色「错误」按钮）。本扩展顺应 MV3 事件驱动设计，在所有前台标签页空闲时主动归零后台定时器、允许 Service Worker 进入 0 内存休眠，并在页面出现新动作或打开弹窗时通过 `chrome.tabs.query` 真实标签对账 + 按需自愈秒级无损唤醒。

## 重要前置提示（官方 Connector 总开关）

在使用本扩展前，建议先打开 Gemini 官方连接器设置页 `https://gemini.google.com/customize/connectors`，将常用连接器的总开关设为 **Always allow（始终允许）**（切勿只在聊天流的单张卡片上点单次允许，否则会退回逐工具弹窗）。配置好官方总开关后，本扩展负责自动处理官方无法跳过的任务确认、自动浏览、Workspace 写操作、Deep Research 与流式续跑确认。

## 核心特性与架构亮点（v0.2.9 第一性原理极简架构 + 单一数据源状态机）

- **第一性原理减法与单一真实数据源（v0.2.9）**：移除 `storage.session` 镜像表与手写词法扫描器，由顶层页面 Content Script 唯一持有会话状态，Popup 直接通过 `chrome.tabs.query` + 点对点 `PING` 获取实时状态（即使 MV3 Service Worker 休眠或被终止仍可查看与操控）；同时完整保留前台切后台在途 `requestAnimationFrame` 迁移抢救（支持 `v2 -> v3` 原地热升级）、活跃会话 `navigator.locks` 防 5 分钟页面冻结锁、扫描期延迟 `ShadowRoot` 自动补绑与 `swInstanceId` 幂等端口自愈。
- **高内聚模块化与词法闭包隔离打包**：拆解为 `rules`（纯词法策略）、`scan-context`（单遍页面快照）、`dom-observer`（结构/流式变更分离监听）、`keepalive-port`（MV3 传输与 Web Lock 保活）及 `chrome-bridge`（统一存储、原生定时器驱动与 RPC），通过零外部依赖的 Token 级词法依赖图打包器实现模块私有作用域完全隔离。
- **单遍 DOM 快照与 ~17x 主线程性能提速**：将原先单次 6 遍全树 DFS 遍历合并为单遍零闭包 `collectPageScanSnapshot`，配合流式纯文本吐字旁路与后台空闲 `WAKE_TICK` O(1) 脏世代短路，在 150 轮重负载长对话下主线程耗时降低 **94.1%**（`159.5ms → 9.4ms`）。
- **更少 Hack、更准边界**：采用原生 Web Animations `getAnimations()` 精准区分后台第 0 帧入场动画与静态 `opacity: 0` / `pointer-events: none` 隐藏陷阱；物理隔离 AI Markdown 聊天正文与工具确认卡片风控；全局关闭下恢复单标签页单条原子指令隔离兄弟标签页；暂停态下 `MAIN` 世界 `rAF` 零包装原生直通。

1. **双语（简/繁/英）权限与任务推进自动化**：自动识别并点击中英文权限卡片（`Always allow` / `始终允许` / `始終允許` / `允许在此对话中使用` / `允许一次`）、任务计划确认（`Start task` / `开始任务` / `Continue task` / `继续任务` / `开始研究`）及长输出分段续跑（`Continue` / `继续`），原生支持 `/app/*`、`/harness/*` 与 `/gem/*` 自定义 Gem 会话。
2. **后台多标签页解冻与三档自适应省电调度**：
   - `MAIN` World `document_start` 无指纹 `requestAnimationFrame` 解冻垫片（捕获原生未劫持定时器规避 Angular Zone.js 额外宏任务，支持 `visible -> hidden` 在途帧迁移与同帧 `cancelAnimationFrame`）；
   - 平铺树 `checkVisibility` + 后台首帧淡入动画（`opacity: 0`）精准放行，同时严格拦截隐藏/退场/`inert` 容器；
   - 前台可见标签页零后台轮询，后台隐藏标签页三档变频脉冲（`1.5s` 活跃任务 → `10s` 温备 → `5min` 空闲自动休眠），在暂停/禁用/熔断时自动释放 Web Lock 与 `autoDiscardable` 内存保护。
3. **纵深安全防误触与单页独立熔断器**：
   - 全局总开关硬总闸（Kill Switch）与顶层模态框遮罩屏障（打开模态框时绝不穿透点击底层聊天区）；
   - 硬黑名单与动态敏感权限拦截：拒绝 `Take over` / `接管任务` / `Take control`、`Don't allow` / `不允许`（含排印弯引号 `’`）、浏览器麦克风/摄像头/地理位置/通知/支付扣费授权；
   - 无条件拦截含可见可编辑 `<input>` / `<textarea>` 的表单弹窗（无论按钮得分高低）、简繁体删除/覆盖/撤销确认框、账号设置下拉菜单及代码块伪按钮；
   - 精准区分系统配额告警与模型代码讨论（代码块提及 `quota exceeded` 绝不假熔断），6 轮归一化环形指纹拦截 `A -> B -> A -> B` 交替复读死循环。
4. **最小权限与零 `innerHTML`（100% 兼容 Gemini Trusted Types CSP）**：不申请宽泛 `"tabs"` 权限（零浏览历史警告），构建期强制执行语法与 CSP 静态门禁。

## 本地开发与验证

```bash
npm run build
npm test           # 100 项契约、CSP、语料等价性与 MV3 生命周期单测
npm run test:browser # 9 大真实无头 Chromium (--headless=new) 混沌与热重载 E2E
npm run verify     # 一键全量门禁 (Node + Real Chromium)
npm run fixture:snippet # 输出线上 Gemini DOM 脱敏快照提取片段
npm run pack
```

## English Quick Start

1. Extract **`gemini-web-auto-pilot-v0.2.9.zip`** to a permanent local folder (where `manifest.json` sits directly inside that folder) or `git clone` this repository (`dist/` and `icons/` are pre-built and included).
2. Open `chrome://extensions` or `edge://extensions`, enable **Developer mode**, click **Load unpacked**, and select the folder containing `manifest.json` (already-open `gemini.google.com` tabs activate immediately without refreshing).
3. Run `npm run verify` to execute all 100 Node unit/corpus checks plus 9 real headless Chromium (`--headless=new`) MV3 chaos & hot-reload E2E scenarios, CSP, 3-tab background E2E marathon, adversarial audit regression, MV3 wake/reconciliation, and official `chrome-extensions` compliance checks.
