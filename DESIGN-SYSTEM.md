# DESIGN-SYSTEM.md — 设计系统唯一真源

> 建立于 2026-10-27（A133）。配套闸门：`npm run verify:uiux-tokens`。
>
> 产品流程和文案约定见 [Clab 产品手册](./PRODUCT.md)。
>
> **使用规则只有一条**：改任何页面前先查这里。查得到就照抄类名，查不到就先回来加一条
> 并说明为什么现有档位不够 —— **不要就地新造一个值**。
> 用户提的要求原话是「避免每改一个页面就出现一套新的颜色、字号和控件样式」，
> 这份文档 + 那道闸门就是这句话的落地。

---

## 1. 颜色

### 1.1 表面（四档，按 ΔL\* 逐档推导，不要引入第五档）

| 令牌 | 浅色 | 深色 | 用在哪 |
|---|---|---|---|
| `--tc-surface-rail` | `#f9fafb` | `#1b1b1c` | 导航条（与框架面同值，不加第三档） |
| `--tc-surface-chrome` | `#f9fafb` | `#1b1b1c` | 列表栏、框架面 |
| `--tc-surface-content` | `#ffffff` | `#151517` | 主内容区、会话头部 |
| `--tc-surface-aside` | `#fcfcfc` | `#1c1c1c` | 右侧工作区（文件/浏览器/终端） |
| `--tc-surface-raised` | `#ffffff` | `#2c2c2e` | 浮在框架面上的控件 |

浅色方向：**越亮越靠后**。深色方向：**越亮越靠前**。两个主题不能共用一组数值。

### 1.2 文字（三级，只用这三档）

| 令牌 | 浅色 | 深色 | 用在哪 |
|---|---|---|---|
| `--td-text-color-primary` | `#171717` | `#fafafa` | 正文、标题、列表主文字 |
| `--td-text-color-secondary` | `#737373` | `#a3a3a3` | 辅助说明、时间、路径、预览 |
| `--td-text-color-placeholder` | `#a3a3a3` | `#737373` | 输入占位符（**只用于占位**） |
| `--td-text-color-disabled` | `#d4d4d4` | `#525252` | 禁用态 |

> ⚠️ `placeholder` 在白底上约 2.5:1，**不要**拿它当「次要文字」用。次要文字是
> `secondary`（4.7:1，达标）。这是本项目最容易犯的一处降级。

### 1.3 品牌与语义

| 令牌 | 浅色 | 深色 | 说明 |
|---|---|---|---|
| `--td-brand-color` | `#1f1f1f` | `#e5e5e5` | **石墨黑**，不是蓝。用户 2026-10-27 确认、**2026-10-28 第三次拍板维持**（P2-3 至此关闭） |
| `--tc-on-brand` | `#ffffff` | `#171717` | 品牌底上的文字（必须反向配对） |
| `--td-success-color` | `#2ba471` | 同值 | 成功 / 在线 |
| `--td-warning-color` | `#ed7b2f` | 同值 | 待处理 / 需登录 |
| `--td-error-color` | `#e34d59` | 同值 | 错误 / 危险操作 |

`verify:tokens` 有一条**遍历性断言：全 DOM 不许出现任何蓝色渲染色**。换强调色要先过用户。

> **P2-3 已结案（2026-10-28）**：外部优化方案建议的 `#416BE6` 蓝**不采纳**，
> 维持石墨黑。理由不只是「用户偏好」：`#1f1f1f` 是纯中性，与四档表面（按 ΔL\* 推导）
> 同属一条无彩色轴，换成有彩色蓝会让「选中/主按钮」的语义从**明度对比**变成
> **色相对比**，届时 `--tc-fill-selected`、`--tc-edge-strong` 那一整套按墨色百分比
> 算出来的强度全部要重推。**这条不再讨论**；真要换，等于重做第 1.1 / 1.4 节。

#### 主题色预设令牌（`--tc-accent-*`）

原生窗口图标联动：除界面内 Logo 与 favicon 外，Electron 主进程监听 `clab:set-accent-preset` 调 `BrowserWindow.setIcon`（Windows 读 `dist-electron/icon-<preset>.ico` 7 档多尺寸文件避免系统图标缓存串色，macOS 额外调 `app.dock.setIcon` 用 256 PNG，石墨档用石墨青灰 `#334155` 底白蟹 `icon-graphite` 与紫色拉开区分，界面内标题栏、`public/favicon*.png`、关于页图标同为该石墨徽章）。图标文件由 `node scripts/make-accent-taskbar-icons.mjs` 从各预设 `app-logo-<preset>.png` 统一裁出 0.22 圆角透明角生成，build-electron 负责拷入 `dist-electron/`；托盘保持原默认图标，exe 与固定快捷方式图标不变。Windows 窗口创建后与每次切换前会调 win.setAppDetails 写入独立的窗口级 System.AppUserModel.ID（打包态 com.catexlab.clab.win、开发态 com.catexlab.clab.win.dev），因为 Explorer 在 AppUserModelID 命中 Clab.lnk 时优先画快捷方式图标并忽略 setIcon；同时开发态进程 AppUserModelID 用 com.catexlab.clab.dev 避免与已安装版混组。

预设定义在 `shared/accent-preset.ts`：`graphite`（默认）/ `tsinghua` / `wechat` / `claude` / `ocean`。
`<html data-accent-preset="...">` 由 `applyAccentPreset()` 在首帧前写入；默认档**不覆写任何现有 CSS 规则**（所有预设覆盖规则都带 `:not([data-accent-preset='graphite'])`），保证石墨档与加预设前逐像素一致。

| 令牌 | 石墨默认 | 消费位置（仅非石墨预设的局部映射生效） |
|---|---|---|
| `--tc-accent-btn` / `-hover` / `-active` | 不定义（回落原规则） | `.tc-btn-brand`（非 `.tc-send-button`）与 `.t-button--theme-primary` 局部 `--td-brand-color*` 与 `--tc-solid`；`.t-switch.t-is-checked` 背景；`t-chat-sender` 发送键（经局部 `--tc-send-fill/hover/active`） |
| `--tc-accent-on` | 各彩色预设统一 `#ffffff` | 上述彩色按钮上的文字/图标色（深色下不能沿用石墨的 `#171717` 深字） |
| `--tc-accent-ring` | 不定义 | `button:focus-visible` 的 `outline-color` 与 `.tc-btn-brand:focus-visible` 焦点柔光 |
| `--tc-accent-nav` | 不定义 | `[data-nav-rail] button[aria-current='page']` 的 `color`（背景仍 `--tc-fill-selected` 灰底） |

彩色预设各档色值（白字对比度均 ≥4.5:1，深色导航图标对 `--tc-fill-selected` 有效底 ≥4.5:1）：

| 预设 | 浅 按钮 / hover / active | 浅 焦点与导航 | 深 按钮 / hover / active | 深 焦点与导航 |
|---|---|---|---|---|
| 紫藤（tsinghua） | `#660874` / `#55065f` / `#47044f` | `#660874` | `#7b218f` / `#8c29a3` / `#6c1b7d` | 焦点 `#d6a4ea`、导航 `#d29af0` |
| 竹青（wechat） | `#06823f` / `#066f37` / `#055d2e` | 按钮 `#06823f`、导航 `#067338` | `#0d7c43` / `#0b6e3b` / `#095e32` | `#55d68b` |
| 赤陶（claude） | `#b85c3d` / `#a34e31` / `#8f4329` | 按钮 `#b85c3d`、导航 `#a34e31` | `#b35637` / `#9e4a2f` / `#8a4128` | 焦点 `#efa084`、导航 `#f0a58c` |
| 深海（ocean） | `#1d4ed8` / `#1a43b8` / `#16369a` | `#1d4ed8` | `#2457d6` / `#2f66e5` / `#1d49ba` | `#93b4ff` |

**染色边界**：不改 `:root` 的 `--td-brand-color`、`--tc-on-brand`、`--tc-fill-selected` 全局值；不全局改 `--tc-send-fill`（默认发送键紫色 `#660874` 保留，只在彩色预设块里覆写 `--tc-send-fill`）。品牌位换色仅限 Clab 自身标识：`TitleBar` 品牌 `<img>`、`link[rel="icon"]`、`ClabAvatar`（石墨档仍是原 `clab-assistant.svg`）、`AboutPanel` 图标，素材为 `src/assets/app-logo-{graphite,tsinghua,wechat,claude,ocean}.png`（256×256 PNG，由 `make-accent-taskbar-icons.mjs` 同步生成石墨档及 `public/favicon*.png`）；各 Agent 原生 Logo 不动。`verify:tokens` 的「全 DOM 无蓝色渲染色」断言只在默认 `graphite` 档成立；用户显式切到「深海」等彩色预设后允许这三处强调变蓝。回归由 `scripts/verify-accent-preset.mjs` 守护。

### 1.4 边线与填充（强度是算出来的，不要逐个调）

| 令牌 | 浅色 | 深色 | 用途 |
|---|---|---|---|
| `--tc-edge` | `rgb(0 0 0/.045)` | `rgb(255 255 255/.055)` | 卡片/输入的「边界保险」，只在面与面同色时兜底 |
| `--tc-edge-strong` | `rgb(0 0 0/.07)` | `rgb(255 255 255/.085)` | 聚焦态、可交互卡片 hover |
| `--td-component-stroke` | `rgb(0 0 0/.07)` | `rgb(255 255 255/.085)` | 全部控件轮廓的唯一真值（30+ 处引用） |
| `--tc-rule` | `rgb(0 0 0/.18)` | `rgb(255 255 255/.2)` | 思考过程的左引用线 |
| `--tc-divider` | `transparent` | `transparent` | **板块分割线一律不画**（A25 用户要求） |
| `--tc-fill-hover` | `rgb(0 0 0/.06)` | `rgb(255 255 255/.07)` | 悬停态（导航、列表行、下拉选项共用一个） |
| `--tc-fill-selected` | `rgb(0 0 0/.12)` | `rgb(229 229 229/.12)` | 选中态（导航、列表、下拉共用一个） |
| `--tc-fill-pressed` | `rgb(0 0 0/.18)` | `rgb(255 255 255/.18)` | 瞬时按下（**只给按下用**） |
| `--tc-mask-soft` | `rgba(0,0,0,.34)` | 同值 | 模态弹窗遮罩（唯一一档） |

> `verify:surface` 规定：非品牌色的可见边线 alpha **必须 ≤ 0.21**。超了就是「第二套分割线」。

### 1.5 浮层底

| 令牌 | 用途 |
|---|---|
| `--tc-overlay-surface` | 应用内浮层底（含 `--clab-overlay-alpha`，下限 0.9） |
| `--tc-overlay-surface-strong` | 需要更实的一档 |
| `--tc-glass-bg` / `--tc-glass-border` | 玻璃三件套，配 `.tc-glass` / `.tc-dialog` |

`verify:overlay` 要求有效 alpha ≥ 0.88。**不要假设 `backdrop-filter` 生效**（A27 教训）。

---

## 2. 字体与字号

界面使用 `--font-ui` 声明的系统无衬线字体。代码、命令、路径和终端使用 `--font-mono`。组件库控件和 Tailwind 字体工具类接同一组令牌。

交互文字下限为 **12px**：按钮、链接、菜单项、标签页、summary 和可点按的 chip 都用 `--text-secondary` 或更大；11px 的 `--text-caption` 只用于不可点按的角标、路径、时间等元信息。`verify:a138-settings-size` 会在设置页实测交互文字字号。

阅读字号 `--tc-type-reading-size` 为 15px，用户消息、助手正文、进度说明和输入框共用。会话正文行高 1.72，输入框使用 22px 行高。正文标题使用已有的 22、17、16、15px 层级，活动行使用 13px，时间、用量等元信息使用 12px。

| 令牌 | 值 | Tailwind 类 | 旧别名 | 用在哪 |
|---|---|---|---|---|
| `--text-caption` | 11px | `text-caption` | — | 仅限不可点按的角标与极小元信息；按钮、链接、标签页、展开入口等交互文字 ≥12px |
| `--text-secondary` | 12px | `text-secondary` | `text-xs` | 辅助说明、时间戳、路径 |
| `--text-body` | 13px | `text-body` | `text-sm` | 正文、列表项 |
| `--text-body-lg` | 14px | `text-body-lg` | `text-base` | 正文放大、按钮文字 |
| `--text-title` | 15px | `text-title` | `text-lg` | 区块小标题 |
| `--text-title-lg` | 16px | `text-title-lg` | — | 区块标题、窄栏页头 |
| `--text-page` | 17px | `text-page` | — | 页面标题（`PanelHeader` 主区） |
| `--text-display` | 22px | `text-display` | — | 欢迎语、回复内一级标题 |

行高三档：`--leading-tight` 1.4（标题）、`--leading-normal` 1.5（正文）、`--leading-loose` 1.75（长文）。

执行活动随所属回复按顺序显示。运行时就地更新，完成后默认折叠成摘要。展开活动可查看步骤，再点单步可查看命令、输出或文件变化。同一条回复中的总耗时显示一次。会话列表标题已完整展示的内容可以省略预览，等待审批、失败等状态仍需显示。

**旧别名（`text-xs/sm/base/lg`）已全部重绑到令牌**，写它们不会出错，但新代码请用语义名。
`text-xl` 及以上**没有**接令牌（仍是 Tailwind 默认 20/24/30px），闸门会判红。

### 字重

| 令牌 | 浅色 | 深色 |
|---|---|---|
| `--tc-fw-body` | 400 | **350** |
| `--tc-fw-bold` | 700 | **600** |

深色降一档不是审美偏好，是 halation（亮字在黑底上发胖）的补偿，有实测断言。

---

## 3. 间距与圆角

**8pt 网格**：`--space-1` 4 / `--space-2` 8 / `--space-3` 12 / `--space-4` 16 / `--space-5` 20 / `--space-6` 24。

| 圆角令牌 | 值 | Tailwind | 用在哪 |
|---|---|---|---|
| `--td-radius-small` | 4px | `rounded-sm` | 小徽章、窗口图标 |
| `--td-radius-default` | 6px | `rounded` / `rounded-md` | 按钮、输入框 |
| `--td-radius-medium` | 8px | `rounded-lg` | 卡片（默认） |
| `--td-radius-large` | 12px | `rounded-xl` | 有内容厚度的卡片、弹窗 |
| `--td-radius-extraLarge` | 16px | `rounded-2xl` | 大弹窗 |

---

## 4. 控件清单（每个控件只有一个入口）

**这张表是「不要每页一套控件」的核心。** 要一个新控件样式，先在这里加一行。

| 控件 | 唯一入口 | 几何 / 状态 |
|---|---|---|
| 主按钮 | `.tc-btn-brand` | 高 32 / 横向内边距 15 / 字号 14，品牌色实心 + `--tc-on-brand` |
| 次按钮 | `.tc-btn-secondary` | 与主按钮同几何，只换底色 |
| 图标按钮 | `.tc-icon-btn` / `.tc-icon-btn--filled` | 方/圆 **32×32**（粗指针 44）。只用于通用语义动作，必须同时有 `aria-label` 与 `title`；禁止主操作、危险操作或歧义语义用纯图标 |
| 紧凑按钮 | `CompactButton` | 文字紧凑动作：高 28px、字号 12px、图标 14px。粗指针下触控目标高 44px。继承按钮原有语义状态。**纯图标动作不走 28px 紧凑档**，改用 `.tc-icon-btn` 的 32px 档 |
| 窗口按钮 | `.tc-caption-btn` | 标题栏最小化/最大化/关闭，`data-danger="1"` 走红 |
| 输入框 | `.tc-input` | 常态 `--tc-edge`，聚焦只加 `--tc-focus-shadow`，**不加粗不变色**；高 **32**（表单字段）/ **24**（密集列表内联编辑，见下） |
| 卡片 | `.tc-card` / `.tc-card--lg` / `.tc-card--interactive` | 8 / 12px 圆角；交互靠「抬起来」不靠描色 |
| 列表行 | `.tc-list-item` + `.is-active` | hover `--tc-fill-hover`，选中 `--tc-fill-selected` |
| 模态弹窗 | `.tc-dialog` | 玻璃底 + 双 inset 线；遮罩配 `--tc-mask-soft` |
| 应用内浮层 | `.tc-glass` | 下拉、悬停名片、提示条 |
| 彩色图标块 | `.tc-tile` | 40×40，色由内联 `--tile` 传入 |
| 品牌标签 | `.tc-chip-brand` | 小胶囊标签 |
| 区块标题 | `.tc-section-title` | 设置页各分区标题 |
| 提示文字 | `.tc-hint` | 表单下方的说明 |
| 滑块 | `.tc-range` / `.tc-range--flat` | 透明度滑条（flat = 不画圆点） |
| 卡片栅格 | `.tc-cards` | 自适应展开 |
| 可滚动内容区 | `.tc-scroll-fade` + `useOverflowY` | 溢出时底边渐隐（`--tc-fade-h: 26px`），留白与渐隐同高 |
| Agent 名片一体化主卡 | `AgentDetailPanel` 内 `data-profile-hero` | 单张卡承载全部资料，12px 圆角 + 1px `--tc-edge` 描边 + `--td-bg-color-container` 底，卡内不再叠外置折叠卡。① Hero：64px `AgentAvatar`（点击换 Logo，不叠状态点）+ 名称（`text-title-lg`）+ 厂商 + `StatusDot` 文字状态行 + 简介（一次）；② 三格真实指标块（`--td-bg-color-secondarycontainer` 浅底圆角格，标签 `text-secondary`，数值 `text-page font-semibold tabular-nums`）；③ 平铺信息行（左 `text-body` secondary 标签，右值/chip，行间 `--tc-edge` 发丝线）；④ 四个内嵌折叠行；⑤ 底部动作行（`--tc-edge` 顶线分隔，主按钮 `.tc-btn-brand`，次按钮 `.tc-btn-secondary`） |
| 名片内嵌折叠行 | `details.tc-profile-group.tc-profile-inline` + `summary.tc-profile-summary` + `.tc-profile-chevron` | 位于主卡内部、透明背景无边框，行间与上方平铺区用 `--tc-edge` 分隔；summary `min-h-11 px-4 py-2.5`（≥44px 命中），左侧 `text-body font-medium` 标题，右侧 `text-secondary` 真实摘要值 + 16px `ChevronDown`（关态 -90°、open 态 0°），悬停 `--tc-hover-chrome`，焦点环走品牌色 outline；summary 内绝不放 `<button>`。展开正文与 summary 以 `--tc-edge` 分隔，用 `--td-bg-color-secondarycontainer` 内嵌浅底托底，内部 `AgentDetailSections` 传 `flat` + `onlySections`（小标题 `px-4`，行内 `.tc-detail-rows` 不叠卡片底，`data-*` 锚点挂 `<section>`）。详情弹窗不传 `flat`/`grouped`，保持非折叠直排 |
| 名片默认模型触发器 | `AgentDetailPanel` 内 `[data-profile-model-trigger]` + 标准 `ModelSelectPopup` | 触发器复用平铺行右侧 chip 样式（`h-8`、`ModelAvatar` 16px + 模型名 + `ChevronDown` 14px，`title` 说明只影响 Clab 新会话）；弹层直接用标准 `ModelSelectPopup`（含 `readonly`/`manual`/`onSelectUnverified`/`onAddModel`/`onRefresh`），不自造第二套模型菜单 |

### 可滚动内容区硬规矩（A134）

**任何会被容器裁切的内容区，都必须给出「还有更多」的信号。** 理由不是审美：
Windows 的 Chrome 用 overlay 滚动条，**静止时完全不画**。用户看到的不是「可以
往下滚」，而是一行被硬切在字中间的文字 —— 读起来像渲染坏了。

- 挂 `.tc-scroll-fade` 类 + `data-fade={overflowing ? '1' : undefined}`，
  溢出判定用 `useOverflowY()`（ResizeObserver + MutationObserver 双观察，
  内容晚到 / 容器改高都算得出来）。
- **只在真的溢出时挂**。装得下时把最后一行淡掉，等于在没有更多的地方说
  「还有更多」，是另一种假话。
- `padding-bottom` 必须**引用同一个 `--tc-fade-h`**，且挂在 `.tc-scroll-fade`
  基础类上**恒定不变**（不放在 `[data-fade='1']` 里改）：滚到底时被淡掉的是
  这段留白；若底留白随 `data-fade` 增减，`scrollHeight` 会跟着变，临界高度下
  `useOverflowY` 会出现「挂上渐隐就不再溢出」的振荡或假渐隐。
- 用 `mask-image` 淡出，**不要**盖一层渐变 div —— 弹窗是半透明玻璃面
  （`--tc-glass-bg` + backdrop-filter），渐变层要跟它配平颜色，浅色/深色/
  玻璃态各是一套值，迟早对不上。mask 是把自己淡成透明，露出来是什么颜色
  它根本不需要知道。
- 现有使用者：获取 Agent 弹窗、轨迹面板（`.tc-trace-scroll`）。

### 「全局动作不要伪装成行级动作」（A134）

获取 Agent 清单页原来每张卡都有一颗「重新检测」+ 底栏一颗 = 一屏 5 颗按钮打
同一个 `POST /api/agents/probe`（全量重探）。它画在卡上会让人以为「只重测这
一条」，同时用第三颗同色按钮稀释掉「复制命令」的主次。

- 清单页（`InstallCard` 的 `bare` 形态）**不画**，动作收进常驻底栏（`shrink-0`，永远可见）。
- 资料页（非 bare，没有底栏）**必须画**。
- 判断入口只有一处：`const canReprobe = !!onReprobe && !bare;`。

### 按钮与表单尺寸

- 触控目标三档：**28px**（文字紧凑动作 `CompactButton`）/ **32px**（默认按钮、表单字段、图标按钮）/ **40px**（大触控块）。粗指针下可点按控件至少 **44×44px**；视觉尺寸可以更小，但命中区必须靠盒尺寸、内边距或透明伪元素达到标准。
- 表单字段和并排的操作使用 32px。常规主、次按钮沿用 `.tc-btn-brand`、`.tc-btn-secondary` 及对应令牌。
- 列表行、卡片头和工具条的紧凑动作使用 `CompactButton`。桌面高 28px、字 12px、图标 14px。粗指针下的触控目标高 44px。纯图标按钮一律走 32px 的 `.tc-icon-btn`（或 `Button shape="circle"`），不能降到 28px。
- 图标按钮只表达通用动作（关闭、复制、刷新、更多、搜索、返回等），必须同时提供本地化的 `aria-label` 与 `title`（可见 tooltip）。主操作、危险操作和语义有歧义的动作使用带文字的按钮；需要确认的删除操作沿用 `Popconfirm`。
- 审批按钮使用 `.tc-permission-option` 的语义样式。
- 按钮的焦点、禁用、加载和危险操作由公共组件处理。每个可交互控件都要有可见的 `:focus-visible`（按钮走全局品牌色轮廓，输入框走 `--tc-focus-shadow`）。表单内伴生按钮跟随字段尺寸。
- 正文内不可省略的 TDesign Switch 沿用 `.tc-switch-hit` 透明扩展命中区，视觉轨保持原尺寸但可点区域 ≥32px（粗指针 ≥44px）。
- `verify:uiux-tokens` 禁止给 `Button`、`Input`、`Select` 直接设 `size="small"`，并静态检查裸 `<svg>` 白名单。

### 图标尺寸（A141 定档）

界面图标只用一套受控家族：Lucide。尺寸档为 **20 / 16 / 14px**，线宽统一 **1.75**（`strokeWidth={1.75}`；个别品牌或系统图形保留自身线宽）。使用 `.tc-nav-control`、`.tc-icon-btn`、`.tc-pane-button` 或按钮变体继承尺寸；图标按钮提供本地化 `aria-label` 与 `title`。不在界面中混用 emoji 当图标，也不在业务组件里手写裸 `<svg>`。

Clab 自身的身份/模式标识（如 `src/assets/agent-logos/clab-assistant.svg`、`src/assets/agent-logos/clab-collaboration.svg`）是品牌图形资产，按 Agent Logo 的方形标识方式用 `<img>` 渲染，不属于 Lucide 图标族。

**裸 `<svg>` 白名单**（仅限受控的图形资产/第三方渲染表面）：`TitleBar.tsx`（系统窗口按钮）、`ClabCrabOutline.tsx`（品牌标志）、`ExtensionLogoTile.tsx`（扩展标识块）、`AnswerMarkdown.tsx`（回答内联检查标记）、`cherryCodeIcon.ts` / `linkDecor.ts`（Cherry Shadow DOM 内注入的代码复制/外链装饰）。新增例外必须先在 `verify-uiux-tokens.mjs` 登记并说明原因。

**lucide 组件不写 `size` 就是 24px**，而 24 是本项目里几乎用不到的档 —— 这是最隐蔽的一类
「太大」：class 里看不出来，只有量 `getBoundingClientRect()` 才发现。A141 一次撞到六处
（权限菜单四档 + 输入区五个 `ChevronDown`），实测 24px 图标塞在 `w-5 h-5`=20px 的槽里
**溢出 4px**，与 13px 标签的比值到 **1.85**。

判据按「跟谁并排」定，与按钮同一套逻辑：

| 场景 | 尺寸 | 依据 |
|---|---|---|
| 与 13px 正文 / 标签并排（菜单行、chip、按钮内） | **14** | 与字号比值 1.08，全站用得最多的一档（70+ 处） |
| 列表行内的纯图标动作按钮 | **14** | 按钮本身是 32×32 命中区，图标别再占满 |
| 单独成行的区块标题图标 | **16** | 只服务标题，不与正文并排 |
| 图标槽（`w-5 h-5` = 20px） | 20 | 图标必须 **≤ 槽位**，溢出就是「太挤」的直接成因 |

`verify:a141-density` 用「图标不许溢出槽位」+「图标 ≤ 标签字号 ×1.15」两条守，
比钉死 `=== 14` 更能扛字号调整。**注意：`≤ 40px 行高` 这种断言是假守** —— 24px 图标下
行高也是 36（由 TDesign 选项内边距决定），新旧两版都绿。

### 内容自适应宽度（A141）

下拉 / 芯片的宽度**不要写死**，也**不要按最长内容固定** —— 前者两头都不对（短名浪费空白、
长名被截断），后者给每个短名都带上一百多 px 空气，并排时连成一片。

口径：**`min-w` 收住下限 + `max-w` 收住上限 + 内容撑中间**，完整值挂 `title`。
模型芯片的实际取值：`min-w-0 max-w-[min(232px,100%)]`（有推理档位角标时 `max-w-[min(284px,100%)]`），
固定高 32px（`h-8 px-2`），固定开销为内边距 16 + 头像 17 + gap + 箭头 14（含档位角标时另加角标宽）。

**上限怎么定**：把真实数据里最长的那个量出来，加上固定开销，再留 2–3px 给字体回退。
A141 量了 `data/model-catalog.json` 里 **137 个真实模型名**，最宽 170.7px → 取 208。
⚠️ 量的时候**必须塞进真实 DOM**（复制目标节点的 computed style 克隆一个 span），
不能用 canvas 的 `font` 简写 —— 实测偏大约 20%，照它定上限会白留一截。

### 聊天内容列（A215）

「提示词模板」沿用输入框的快捷菜单、搜索框和单行选项。先列出本机模板，再显示内置示例。左侧显示名称，右侧截断预览，编辑按钮只出现在本机模板旁。新建或保存草稿的入口固定在列表底部，编辑复用 FeatureDialog。

下一句建议 `.tc-prompt-suggestion` 对齐输入框首行，沿用正文 15px、22px 行高和 `--td-text-color-secondary`。末尾留 8px 间距，显示带 14px `ArrowRightToLine` 的 Tab 键帽，描边使用 `--tc-edge-strong`。窄窗优先保留键帽，文字单行省略。建议浮在空输入区，不挤动工具栏，不改变发送键状态。

输入框与消息流里的横向提醒条共用 `.tc-chat-column`（`index.css`）：
`width: min(var(--tc-chat-column-max), 100%); margin-inline: auto`，
`--tc-chat-column-max: 768px`（原 `max-w-3xl` 的取值）。**组件里不要另写
`max-w-*`** ——「上一轮指令未完成」状态条曾因缺这层约束直接撑满消息滚动区，
比输入框宽两百多 px；两处各写一份宽度也迟早会漂移。

消息滚动区是 `p-6`（左右 24），输入区外层是 `px-4`（左右 16）：流内元素要先用
`-mx-2` 抵消这 8px 再套列类。滚动区的 `[scrollbar-gutter:stable]` 另占约 6px，
所以窄窗口允许 ≤8px 的差，列宽封顶时两者严格同宽。跨窗口判据见
`verify:a215-resume-width`（1440 / 1080 / 900 三档 + 反向探针）。

群聊的头像、正文和运行状态共用消息左边缘。运行中的消息只显示一个状态与计时，结束后沿用单聊的悬停操作栏。文件核对入口放在操作栏中，不另加常驻的轮次汇总。跳到底部按钮在消息滚动区外右对齐，给正文留出完整阅读区域。

单聊与群聊共用资源卡，文件识别、加载、播放、下载和错误状态保持一致。独立的资源链接用左侧缩略图、两行以内标题和来源排版，整卡可点。多条按消息列宽排成两列或一列。缩略图区分站点和文件格式，来源保留实际域名或文件名。视频组共用一个 16:9 封面区和翻页控件。音频播放条显示文件名、格式、可拖动进度和真实时长，加载失败时在原位提供重试。

单聊时间线里的模型 / Agent 切换状态行是只读 `role="group"` 行，不伪装成消息气泡或按钮：同宽 `.tc-chat-column`，最小高 38px，无底色、无描边，两端各用 18px `ModelAvatar` / `AgentAvatar` 与 13px 正文展示前后值，中间用 14px Lucide `ArrowLeftRight` / `ArrowRight` 指向；同一位置连续多次切换只保留最新一条，窄列允许换行，不横向溢出。

输入框底部的 Agent 切换入口使用 32px 芯片：18px `AgentAvatar`、13px Agent 名称和 14px Lucide `ChevronDown`，不重复显示「切换 Agent」前缀；未选定 Agent 时显示兜底头像和「选择 Agent」。

回复操作栏 `.tc-actions-assistant` 从左到右依次显示操作按钮、用量和本地发送时间。整行默认透明且不拦截鼠标，保留高度。悬停 `.tc-msg-assistant` 或操作按钮获得键盘焦点时整行淡入，鼠标点击后移开仍可收起。用户消息沿用 `.tc-actions-user`，时间在左、按钮在右。用量与时间使用 12px（`--text-secondary`）、`--td-text-color-secondary` 和等宽数字。窄列保持单行，必要时缩短日期并省略过长的用量，悬停提示保留完整值。时间采用 `YYYY-MM-DD HH:mm`，不带 `aria-label`。回归由 `verify:msg-time` 守护。

### 标准化模型选择菜单（`ModelSelectPopup`）

所有 Agent 共用同一外壳，不因 `manual` / `readonly` / 推理档位切换首屏结构：

- **模型图形**：`ModelAvatar` 直接显示图形本身，不铺 `--agent-logo-tile` 圆角矩形底衬、描边或圆角裁切；在模型菜单、输入框芯片和会话内模型标识中保持一致，避免与卡片、输入框产生色差。单色档位图标（如 WorkBuddy 的快速/均衡/极致复用 Qoder 的轻量/性能/旗舰，Qoder 的 Auto/Efficient/Ultimate 各自使用 Qoder 的 `QoderModel*Line` 官方图形）和纯黑透明底的品牌图形（如 DeepSeek）在无底衬处用 `currentColor` mask 渲染，随深浅主题和所在行文字色变化，避免深色主题下看不清；其余品牌 logo 用 `<img>` 保留原色。找不到 logo 时回退为无底衬的 16px 左右中性 `Cpu` 图标。
- **芯片**：恒渲染 `button[data-model-trigger]`（`.clab-chip h-8`），17px `ModelAvatar`（有明确模型时，无底衬）+ 13px 主色名称（`--td-text-color-primary`，只读也保持主色）+ 可选 `data-model-effort` 档位角标 + 14px `ChevronDown`（secondary 色）。只读时与菜单「当前」行使用同一模型图标，支持共享绑定和自动备用模型。禁用灰色 `modelByAgent` 静态死标签分支。
- **外壳与头部**：宽 `min(328px, 100vw - 24px)`，`rounded-xl`、1px `--tc-edge-strong` 描边、阴影 `--shadow-popup`。列表视图标题恒为 `选择模型` + `Info`（`data-model-popup-info`）+ 右侧计数（沿用 M-4：仅模型数 `>5` 时显示，secondary 色，`tabular-nums`）；「管理模型」开关列表入口放底部通栏（`data-model-manage`），不独占头部让 qoder 的头部与别家不同。
- **单行模型行**：`data-model-row` / `data-configured-model` 统一 `mx-1 min-h-9 w-[calc(100%_-_8px)] items-center gap-2 rounded-lg px-2.5`（实测行高 36px），**不放第二行可见副标题**；`providerName` / `m.source` 放进按钮 `title`，补充来源用 `（）` 不用中点。行内从左到右：20px `ModelAvatar`（无底衬图形）→ 截断名称（`truncate text-body leading-5`）→ `tag` 角标（付费中性灰、免费/限时免费成功色）或「未验证」→ 右侧 `tabular-nums` 倍率 → 选中 `Check` 14（`--td-brand-color`）。行缩进圆角同 `menuItem`，悬停 `--tc-fill-hover`、选中 `--tc-fill-selected`；`data-model-popup-list` 上限 320px 内部滚动。
- **推理强度子视图**：列表底部（footer 之上、固定不随列表滚走）放 `data-open-reasoning` 标准入口行（15px `Brain` + 「推理强度」+ 当前档位 label + 14px `ChevronRight`），点击进 `data-reasoning-select` 滑块视图；滑块视图头部左侧放 `data-back-to-models` 返回按钮（14/16px `ArrowLeft`，aria/title 用「选择模型」），`data-back-to-effort` 与底部模型名跳列表按钮已废弃。Esc 在推理视图先返回模型列表，再按一次才关闭弹层。
- **手动与只读**：手动模式保留标准头部与底部，列表区顶部放 `data-model-manual-entry`（15px `PencilLine` + 「手动指定模型」+ 未展开时的当前模型 id + 展开时旋转 90° 的 `ChevronRight`），默认收起（首屏无裸露 `data-model-manual-form`、无假 `data-model-row`），点击就地展开原输入框表单（表单容器不加 `onPointerDown`），保留 `data-model-popup-note` 非空说明、`data-model-popup-add` 在手动与只读下缺省、`data-model-popup-configure` 恒在。只读行用同样的单行列表样式，`aria-disabled="true"` + `data-model-readonly="1"` 且不绑 `onClick`（鼠标形态 `cursor: default`），右侧用「当前」角标（`data-model-current-tag`）代替 ✓，底部注明原因。空清单在列表区显示一句说明（非按钮）并保留底部「共享模型设置」。
- **键盘与选中**：模型列表视图打开即聚焦选中行（无选中则首行或面板）并 `scrollIntoView({ block: 'nearest' })`，ArrowUp/Down 移动焦点、Enter 选中、Esc 分层返回/关闭；焦点环沿用全局 `button:focus-visible` 品牌色轮廓。选中任意模型（主列表、配置组、手动确认成功、手动「仍然使用」）后统一调用 `onChange` 并关闭弹层；新模型不支持当前推理档位时由 `ChatInput` 同步清空档位。
- 回归由 `npm run verify:model-menu-standard` 守护（含深浅主题、390/320px、reduced-motion、键盘与禁中点）。

### 弹窗硬规矩

- 模态弹窗**固定在窗口内、不许拖拽**（A130 用户拍板）。全应用只有一个 `BrowserWindow`，
  浮层是页面内的 `absolute inset-0`，本来也出不了视口。
- 关闭键统一落点：**距顶 12 / 距右 16**。
- 会话内的定时任务和改动审阅使用 `FeatureDialog`。标题与操作保持在顶栏，表单操作固定在底部，正文单独滚动。长会话上的面板使用实色主题面和统一遮罩，打开时直接呈现。
- 非模态常驻浮层（如 A132 的权限审批 Dock）落右下角、同样不可拖拽 —— A130 的豁免只覆盖这一类。
- **尺寸不许跟内容走**（A138 用户拍板）。带内部分区的弹窗（设置是唯一一个）用
  `h-[min(700px,100%)] w-[min(900px,100%)]` 固定外框，内容多了自己滚、少了留白。
  反例就是改之前那版 `h-auto max-h-[…]`：8 个分区在 419~700px 之间跳（极差 281px），
  加上外层 `items-center`，**顶边跟着一起动** —— 用户的原话是「每打开一个设置页的选项，
  窗口大小都会重新变化」。切换分区是「同一块面板换内容」，不是「开一个新窗口」。
  配套两条，缺一条就会露馅：
  ① 滚动容器必须挂 `.tc-scroll-fade` + `useOverflowY`（固定高度后每个分区都可能溢出）；
  ② 切换分区要把内容区 `scrollTop` 归零 —— 两个长内容分区之间切换时浏览器**不会**帮你夹回去。
  闸门：`verify:a138-settings-size`。
- 列表型弹窗同样固定尺寸（如 ACP Agent 搜索弹窗 `h-[640px] max-w-[600px]`），加载、空态、错误与结果列表都占同一外框，不因结果数量伸缩；来自未放行远端域名的条目标识使用本地字母块，不直接加载远端图片。

### 设置面板的控件

- 设置项保持标题和必要说明在左、控件在右。窄窗按可用宽度折行，说明和控件分别保持完整。分隔用主题细线，表面与阴影沿用 Clab 的亮色和深色令牌。左侧分区导航按偏好设置、模型与助手、记忆与权限、连接与系统归类，顶部可搜索并用键盘直达设置项。窄窗用 EnumSelect 切换分区，长标签不挤出窗口。同一设置只保留一处入口（如主题色只在「外观」修改，不在左轨放重复快捷按钮），相关设置放进同一分区用 `GroupDivider` 分组。
- 桌面端固定选项的下拉统一用 `EnumSelect`，设置页、通讯录和看板筛选共用。菜单采用中性色、清楚的悬停态和选中对勾。左对齐的控件用 `align="start"` 对齐弹层。复杂选项可以附一行用途说明。支持方向键、Enter、Esc、Tab，菜单受视口约束并避开弹窗正文的裁切。
- 产品界面省去装饰性中点 `·`、圆点 `•` 和默认列表标记，禁止 `A·B` / `A · B` 拼接（含 `title`/`aria-label`、模型说明、状态行、Clab 生成的汇报与通知、导出文本、CSS `content: '·'`）。相邻信息按语义用间距（`gap` 或空格）、对齐、`：`、`（）` 或正常逗号/顿号区分；不换行拆开的短语优先空格，补充元信息用 `（）`，标签到值用 `：`。内部 `locator` 分隔符、密码掩码 `••••`、用户与 Agent 原文除外；`verify:uiux-tokens` 规则 M 静态拦截。列表保留 `ul`、`li` 语义，配合 `list-none` 与行间距。
- 设置内的展开项用 `SettingDisclosure`，保留原生展开语义，使用右侧箭头统一状态。主操作使用 `tc-btn-brand`，辅助操作使用 `tc-btn-secondary`，仅有图标的按钮给出可访问的名称。
- 验收时实际打开选择器，覆盖深浅主题、窄窗和键盘操作。文件选择、时间和日期等系统对话框沿用平台控件。

---

## 5. 状态（每个交互组件按需支持，不要全都画）

| 状态 | 表达方式 |
|---|---|
| 默认 | 令牌原值 |
| 悬停 | `--tc-fill-hover`（框架面）/ `--tc-layer-3`（卡片） |
| 按下 | `--tc-fill-pressed`（**唯一使用者**） |
| 选中 | `--tc-fill-selected` + 可选 3px 品牌色竖条 |
| 键盘焦点 | `:focus-visible` 轮廓；输入框走 `--tc-focus-shadow` |
| 禁用 | `--td-text-color-disabled` + `--td-bg-color-component-disabled`，**不降透明度** |
| 加载 | 骨架 / 转圈，不要用「假装有内容」的占位 |

> 写 UI 断言时：**先读 `el.disabled` 分状态再判对比度**。禁用态本就该发虚，
> 混进去只会逼人把阈值调松（A124 教训）。

---

## 6. 禁止写法（`verify:uiux-tokens` 会红）

| 禁止 | 改成 |
|---|---|
| `text-[13.5px]` | 8 档里的语义类 |
| `text-xl` / `text-2xl` / `text-3xl`… | `text-page`(17) 或 `text-display`(22) |
| `bg-[#3a3a3a]` / `text-[#fff]` / `border-[#000]` | `var(--tc-*)` / `var(--td-*)` |
| `fontSize: 12`（内联裸数字） | `fontSize: 'var(--text-secondary)'` |
| 内联 `backgroundColor` 盖 `.tc-glass` | 删掉内联，让类决定（`ContactsPanel` 踩过） |
| 板块之间的分割线 | 不画（`--tc-divider` 是 transparent） |
| 按钮/链接/标签页/summary 里写 9–11px 文字 | 改用 `text-secondary`（12px）或更大的语义字号；`text-caption` 只留给不可点按的元信息 |
| 业务组件手写裸 `<svg>` | 改用 lucide-react 图标；仅白名单文件保留原始 SVG |
| icon-only 按钮只有图标、没有名称或 tooltip | 加本地化 `aria-label` + `title`，并保证 32×32 命中区 |
| 24–28px 的无名称/纯图标按钮 | 改用 32px `.tc-icon-btn`；28px 仅限带文字的 `CompactButton` |

**不给「永远不会生效的控件」**（A141）。设置页原来有一个「允许发送匿名统计」的开关，而
上报端点在默认构建里是空字符串 —— 那个开关点了什么也不会发生，比不给更误导（用户会以为
自己在控制什么）。同类：功能未配置时给一颗永远灰着的按钮，却不说为什么。
**要么让它真能生效，要么别渲染**；真要保留「不可用」状态，必须同时说明原因（见 A139 的
`title` + 界面文案双写）。

**白名单**（值必须是数字的场景，文件级放行）：`AgentAvatar` / `UserAvatar`（字号按头像直径算）、
`WorkspaceTerminal`（xterm 的 `fontSize` 只吃 number）。

---

## 7. 改令牌的流程

1. 先确认现有 8 档 / 4 档真的不够，写清为什么；
2. 改 `index.css` 的定义（浅色 + 深色**两处**）；
3. 若新增档位，同步改 `tailwind.config.js` 与 `scripts/verify-uiux-tokens.mjs` 的 `EXPECTED`；
4. 跑 `npm run verify:uiux-tokens`（会断言令牌值与映射关系）；
5. 跑受影响的设计闸门：`verify:tokens` / `verify:surface` / `verify:overlay` / `verify:a124-button-spec`；
6. 玻璃态（`html[data-clab-glass='1']`）若涉及表面色，**四处必须一起换**，漏一处那块就成唯一的不透明块。

---

## 8. 已知的既有不一致（逐页实施时顺手处理）

| 位置 | 现象 | 优先级 | 状态 |
|---|---|---|---|
| 通讯录列表 | 3 个 Agent 只有绿点无文字，Gemini 有「未登录」橙字 | P0 | ✅ A134 已修 |
| 获取 Agent 弹窗 | ~~三个按钮样式完全相同，无主次~~ | P1 | ✅ **A134 更正：不成立**。从 A71 起就是 brand 实心 / secondary 描边两档，报告误读了「已复制」态的小截图。真正的毛病是「同一个全局动作一屏出现 5 次」，已按「全局动作不伪装成行级动作」处理 |
| 获取 Agent 弹窗 | ~~第 4 组卡片被弹窗底边裁掉一半~~ | P1 | ✅ A134 已修。实测被切的是**分组标题**（露 16.73/34px），根因是内容溢出却无「还有更多」信号；改为溢出时底边渐隐 |
| 设置弹窗 | 右侧约 150px 纯空白；无「已保存」反馈 | P1 | 待办 |
| 会话列表选中态 | 3px 近黑竖条 + 极淡底，用户文档建议避免「过强黑色边条」 | P2 | 待办 |
| 图标 | ~~lucide / tdesign-icons / 自绘三套并存~~ | P1 | ✅ 已收口：界面统一 Lucide（14/16/20，线宽 1.75）；裸 SVG 仅白名单例外，`verify:uiux-tokens` 守门 |
| 主题偏好 | 存 localStorage，打包态换端口会丢（A131 实测） | P0 | ✅ A135 已修：偏好落 `dataDir/preferences.json`，服务端内联进 `index.html` 供首帧同步读 |
| 按钮 / 输入框尺寸 | 16 处走 `.tc-btn-*` 令牌、46 处裸 `<Button>`（其中 18 处 `small`=24px，全部登记在案）；`.t-input` 无 height，但 24/32 已按「表单 32 / 行内 24」定档 | P1 | **已定档收口** · A137 三轮收口完，`verify:uiux-tokens` [F] 组棘轮守基线 **18/1/0**；剩余 19 处见 §4「刻意 24 档」表，不再视为欠账 |

> 逐页实施的顺序与理由见 `UIUX-AUDIT.md` §6。
