# Gemini Web Auto-Pilot

零依赖、Manifest V3（MV3）浏览器扩展，用于在 **Gemini Web (`gemini.google.com`)** 的 **Task Mode（任务模式）**、**Custom Gems（`/gem/*`）**、**Auto-Browse / Agent（代理）** 与 **MCP 工具调用** 中实现中英双语（简/繁/英）自动授权与**多标签页后台无节流**持续推进。

## 安装步骤（两种方式任选，推荐方式一永久保留）

### 方式一：解压到固定文件夹加载（推荐，重启电脑不丢失）

1. 下载 Release 中的 **`gemini-web-auto-pilot-v0.1.3.zip`**（或直接 `git clone` 本仓库，仓库已内置预构建好的 `dist/` 与 `icons/`）。
2. 右键压缩包选择 **解压到 `gemini-web-auto-pilot-v0.1.3\`**（解压后打开该文件夹，应能直接看到顶层的 `manifest.json`）。
3. 浏览器打开 `chrome://extensions`（或 `edge://extensions`），开启右上角 **开发者模式（Developer mode）**。
4. 点击左上角 **加载已解压的扩展程序（Load unpacked）**，直接选中刚才包含 `manifest.json` 的文件夹即可（已打开的 `gemini.google.com` 标签页会自动平滑升级生效，旧实例自动销毁，无需手动刷新）。

### 方式二：直接将 `.zip` 拖入扩展页（快速体验）

- `manifest.json` 直接位于 `.zip` 根目录，开启 `chrome://extensions` **开发者模式**后可直接将 `.zip` 拖入页面安装。*(注意：Chromium 会将拖入的 `.zip` 解压至系统 `%TEMP%` 临时目录，系统清理临时文件后可能失效，日常长期使用建议采用方式一。)*

## 重要前置提示（官方 Connector 总开关）

在使用本扩展前，建议先打开 Gemini 官方连接器设置页 `https://gemini.google.com/customize/connectors`，将常用连接器的总开关设为 **Always allow（始终允许）**（切勿只在聊天流的单张卡片上点单次允许，否则会退回逐工具弹窗）。配置好官方总开关后，本扩展负责自动处理官方无法跳过的任务确认、自动浏览、Workspace 写操作、Deep Research 与流式续跑确认。

## 核心特性与官方规范对齐（v0.1.3）

1. **双语（简/繁/英）权限与任务推进自动化**：自动识别并点击中英文权限卡片（`Always allow` / `始终允许` / `始終允許` / `允许在此对话中使用` / `允许一次`）、任务计划确认（`Start task` / `开始任务` / `Continue task` / `继续任务` / `开始研究`）及长输出分段续跑（`Continue` / `继续`），原生支持 `/app/*`、`/harness/*` 与 `/gem/*` 自定义 Gem 会话。
2. **后台多标签页解冻与三档自适应省电调度**：
   - `MAIN` World `document_start` 无指纹 `requestAnimationFrame` 解冻垫片（捕获原生未劫持定时器规避 Angular Zone.js 额外宏任务，支持 `visible -> hidden` 在途帧迁移与同帧 `cancelAnimationFrame`）；
   - 平铺树 `checkVisibility` + 后台首帧淡入动画（`opacity: 0`）精准放行，同时严格拦截隐藏/退场/`inert` 容器；
   - MV3 Service Worker 三档变频脉冲（`1.5s` 活跃任务 → `10s` 温备 → `5min` 空闲自动休眠，由单共享 `MutationObserver` 秒级按需唤醒），在暂停/禁用/熔断时自动释放 Web Lock 与 `autoDiscardable` 内存保护。
3. **纵深安全防误触与单页独立熔断器**：
   - 全局总开关硬总闸（Kill Switch）与顶层模态框遮罩屏障（打开模态框时绝不穿透点击底层聊天区）；
   - 硬黑名单与动态敏感权限拦截：拒绝 `Take over` / `接管任务` / `Take control`、`Don't allow` / `不允许`（含排印弯引号 `’`）、浏览器麦克风/摄像头/地理位置/通知/支付扣费授权；
   - 无条件拦截含可见可编辑 `<input>` / `<textarea>` 的表单弹窗（无论按钮得分高低）、简繁体删除/覆盖/撤销确认框、账号设置下拉菜单及代码块伪按钮；
   - 精准区分系统配额告警与模型代码讨论（代码块提及 `quota exceeded` 绝不假熔断），6 轮归一化环形指纹拦截 `A -> B -> A -> B` 交替复读死循环。
4. **最小权限与零 `innerHTML`（100% 兼容 Gemini Trusted Types CSP）**：不申请宽泛 `"tabs"` 权限（零浏览历史警告），构建期强制执行语法与 CSP 静态门禁。

## 本地开发与验证

```bash
npm run build
npm test
npm run pack
```

## English Quick Start

1. Extract **`gemini-web-auto-pilot-v0.1.3.zip`** to a permanent local folder (where `manifest.json` sits directly inside that folder) or `git clone` this repository (`dist/` and `icons/` are pre-built and included).
2. Open `chrome://extensions` or `edge://extensions`, enable **Developer mode**, click **Load unpacked**, and select the folder containing `manifest.json` (already-open `gemini.google.com` tabs activate immediately without refreshing).
3. Run `npm test` to execute all 44 unit, CSP, 3-tab background E2E marathon, adversarial audit regression, and official `chrome-extensions` compliance checks.
