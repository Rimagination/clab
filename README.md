<p align="center">
  <img src="build/icon-512.png" width="80" height="80" alt="Clab Logo">
</p>
<h1 align="center">Clab</h1>
<p align="center">和不同 Agent 单聊，或把它们拉进同一个群里分工。</p>
<p align="center"><a href="https://www.clab.work/">官网</a> · <a href="https://www.clab.work/download/Clab-0.2.4.2-x64-setup.exe?build=627004dc">下载 Windows 版</a> · <a href="https://www.clab.work/download/Clab-0.2.4-arm64.dmg?build=604e6376">macOS 预览版</a> · <a href="./README.en.md">English</a></p>
<p align="center"><a href="#这是什么">这是什么</a> · <a href="#能做什么">能做什么</a> · <a href="#快速开始">快速开始</a> · <a href="#数据与隐私">数据与隐私</a> · <a href="#进阶参考">进阶参考</a> · <a href="#致谢">致谢</a></p>

[![Clab 群聊实录，点名 Codex 和 Claude Code，为其中一位选择模型，两位成员各写一版客户通知](docs/screenshots/clab-team.gif)](website/assets/product-team.mp4)

<sub>开发版界面实录，回复和数据均为示例。<a href="docs/screenshots/03-group.png">群聊原图</a> · <a href="website/assets/product-members.webp">本轮模型选择</a> · <a href="website/assets/product-modes.webp">协作方式</a></sub>

## 这是什么

Clab 把 Codex、Claude Code、Gemini CLI 等 Agent 放进同一个本地桌面工作区。你可以单独找一个 Agent 改代码，也可以建群，让几位成员一起完成一件事。

**同一段对话可以换人接着做。** 月末对账时，ZCode 找出 32 行重复记录。换到 Pi，只问「去重后是多少？」就能接着核算。再切到 Codex，让它按同一套规则写成脚本，下个月继续用。[看切换演示](website/assets/product-switch.mp4) · [查看截图](website/assets/product-switch.webp)

需要几位成员一起做时，可以建群。比如周五晚上报表服务升级，导出会停半小时，怎么向客户说明影响？

- **听听不同意见**。像上面的动图一样，输入 `@`，依次选中 Codex 和 Claude Code，让两位成员各写一版通知。点名时可以单独换模型，只对本轮生效。
- **让另一位成员把关**。点群聊输入框右下角的「自动协作」，开启「独立验收」。分工交付时，由未参与起草的成员核对通知里的时间和影响范围。
- **让 Clab 决定谁来做**。保留默认的「自动协作」，Clab 会根据问题安排一人回答、多人讨论或分工交付。也可以切换到「独立作答」「独立评审」或「深度研究」。

## 能做什么

![Codex 返回客户访谈提纲和记录表，PDF 与 Excel 各有对应的文件卡片](docs/screenshots/02-chat.png)

单聊和群聊用同一套文件卡片。报告、表格、网页和视频链接各有对应的展示方式，音频可在消息里直接播放。鼠标移到回复上，就能看到复制、转发和用量等操作与信息。

| 想做什么 | 在 Clab 里怎么做 |
| --- | --- |
| 复用提示词 | 输入 `/template` 搜索、插入或管理模板。单聊出现下一句建议时，按 `Tab` 填入草稿，修改后再发送。 |
| 跟进助理派出的任务 | 在「我的助理」点「查看全部」，补充要求、暂停、重试或改派。在「需要我」处理审批和提问、忽略提醒或清理历史。 |
| 安排周期任务 | 从会话列表的「＋」打开定时任务。普通单聊能沿用原会话，也能每次新建。Clab 运行时按计划执行。 |
| 比较不同做法 | 输入 `/compare`，让 2 到 4 个独立会话执行同一任务，比较回答、文件改动和验证结果。只想在群里看不同答案时，选「独立作答」。 |
| 搜索与引用 | 按 `Ctrl+K` 搜索正文、文件、Agent 和操作。用 `/reference` 选择其他会话的消息或摘要，预览后加入草稿。 |
| 暂存提示词 | 输入 `/stash` 暂存草稿，`/drafts` 恢复，`/context` 查看可用的上下文用量。 |
| 调查一个研究问题 | 用「深度研究」让成员分头查证，在报告里查看原文和出处。[查看报告示例](website/assets/product-research.webp) |
| 交接任务 | 右键会话列表选择「转发会话」，或悬停在某条回复上单独转发，附上下一步要求。[查看交接窗口](website/assets/product-handoff.webp) |
| 并行改代码 | 在普通会话打开「工作区 → 改动 → 新建独立工作树」，让各会话在各自的分支上工作。 |
| 处理 GitHub PR 反馈 | 在「审查 GitHub PR」核对检查、评论和改动，点「交回原任务」把反馈加入原会话草稿。 |
| 追加多条消息 | 任务执行时逐条排队，可编辑、移除和暂停。服务重启后，核对待发送内容再继续队列。 |
| 在手机上接着聊 | 配对后用浏览器查看进度、处理待办和追加要求。运行 Clab 的电脑需要在线。[查看手机界面](website/assets/product-remote.webp) |

## 快速开始

1. 下载 [Windows x64 安装包](https://www.clab.work/download/Clab-0.2.4.2-x64-setup.exe?build=627004dc) 或 [Apple Silicon 预览版](https://www.clab.work/download/Clab-0.2.4-arm64.dmg?build=604e6376)。macOS 预览版未经 Apple 公证，首次打开可能被系统拦截。见 [Mac 安装教程](https://clab.work/mac-install)。
2. 打开「通讯录」，选一位已登录的 Agent 开始单聊。点「＋」可以添加 Agent，在名片里完成安装或配置。
3. 在会话列表点「＋ → 发起群聊」，选好成员，保留「自动协作」。试着问「周五 20:00 到 20:30 暂停导出，报表仍可查看。请分别写一版邮件通知和一条页面提示。」

**Windows 0.2.4.2 已发布。** 在「设置 → 关于与隐私」中检查更新。Clab 优先下载可用的差分包。自 0.2.3 起，无法差分时会自动下载并校验 EXE 安装程序。

如果旧版提示下载 ZIP，或你正在使用 0.1.0，请先保存草稿，等待任务结束，从托盘退出 Clab 后运行上方安装包。无需卸载或解压。检测到唯一旧版时，安装器会沿用原目录，保留聊天记录和设置，并整理重复的桌面快捷方式。详见[升级说明](https://github.com/Rimagination/clab/releases/tag/v0.2.4.2)。

Windows 版为 0.2.4.2，macOS 预览版为 0.2.4。上图展示开发中的功能，部分界面可能还未进入公开源码或安装包。登录、额度和费用由各服务管理，工具和模型取决于 Agent 的配置。

## 进阶参考

- [源码构建与验证](./DEVELOPMENT.md)
- [群聊如何分工](./docs/group-collaboration.md)与[研究实验](./docs/research-experiments.md)
- [更新记录](./CHANGELOG.md)与 [GitHub Issues](https://github.com/Rimagination/clab/issues)

<details>
<summary>接入方式、远程连接和开发说明</summary>

## 内置 Agent

常用接入如下。完整列表见[内置定义](server/agents/definitions.ts)和[模型服务联系人](server/agents/provider-contacts.ts)，实际可用状态以通讯录为准。

| Agent | Agent | Agent | Agent |
|---|---|---|---|
| WorkBuddy | Codex | Gemini | OpenCode |
| Claude Code | Hermes | Cursor | Qoder |
| Qoder CN | 豆包 | ZCode | Kimi |
| Pi | Antigravity CLI | Kimi Code CLI | DeepSeek Harness |
| MiMo Code | Qwen Code | Devin CLI | CodeBuddy Code |

**Antigravity CLI** 通过 Google 官方 ACP 接入。在 Windows 上，从「通讯录 → ＋」选择 Antigravity CLI，在名片中安装并校验运行组件。也可直接使用本机已安装的 `agy`（1.5.0 或更新版本）。完成探测后，使用资料页的登录入口按 Google 提示授权。 [Google ACP 文档](https://antigravity.google/docs/cli/acp)

内置接入按预设命令和安装目录探测。

- **CLI 与 ACP**：按定义中的命令名，从 `PATH` 和约定目录查找 Agent 运行时。ACP Agent 通过标准协议交换消息和权限请求。
- **官方 SDK 接入**。WorkBuddy 组件随包安装，Codex 运行组件按需下载，Claude SDK 通过 Agent 详情页的说明自行安装。许可说明见 [THIRD-PARTY.md](./THIRD-PARTY.md)。

> Trae 接入暂时下架。当前集成需要企业版 `traecli`，无法使用 IDE 自带的 `trae-cn` 替代。

![通讯录中的 Codex 名片，显示默认模型、最近协作和本周完成轮次](docs/screenshots/01-contacts.png)

*点开通讯录里的名片，查看连接状态、默认模型和最近协作。截图中的会话、对话轮次、近 20 轮平均耗时与本周交付数均为示例数据。*

## 跨电脑续聊

配置了 Clab 公网入口的主机在「设置 → 远程访问」显示「连接手机」。用系统相机扫码即可打开已有会话，查看任务进度、耗时和 Token，并向深度研究任务补充要求。手机可使用移动网络，原主机需保持在线。浏览器保存配对信息，电脑上可以随时移除设备。

公网入口支持 Cloudflare Tunnel 或 Workers 中继。会话内容在设备端加密，公网入口只转发加密数据。该入口面向单台原主机，连接的设备复用原主机的会话权限。

正式构建会生成手机页面，也可以单独运行 `npm run build:connect`。原主机数据目录中的 `clab-connect-host.key` 存放随机生成的 32 字节十六进制密钥。使用 Tunnel 时，将连接程序和 `tunnel.token` 配置到数据目录的 `clab-connect/`，Clab 启动时会自动运行连接程序。Cloudflare 路由指向 `http://127.0.0.1:43117`。使用 Worker 时，在 `connect/wrangler.toml` 配置域名，将密钥字符串的 SHA-256 十六进制摘要设为 `CLAB_HOST_KEY_HASH`。构建产物只包含手机页面。

### 局域网和自托管

在运行任务的电脑打开「设置 → 远程访问 → 跨设备连接」，点「生成配对链接」。手机扫码，另一台电脑可打开同一个一次性链接。原主机在线时，发出的消息和回复会继续写入原会话。生成链接前从目标会话打开设置，配对后会直接进入该会话。

Clab 优先沿用已启用或保存的连接。初次连接时会使用已配置的中继，或在局域网生成配对链接。局域网模式需要两台设备可以互访。首次连接遇到证书提示时，核对浏览器里的 SHA-256 指纹与原主机设置页一致后继续。配对后可在网页的「正在执行」列表查看原主机任务。需要选另一张网卡时，展开「连接设置」。

要让第二台电脑只用浏览器，可以在一台有公网 HTTPS 地址的服务器上运行 **Clab 中继**。原主机由 Clab 建立出站连接，第二台电脑打开原主机生成的一次性配对链接。

- 在中继服务器配置 `CLAB_RELAY_ORIGIN`（专用 HTTPS 地址）、`CLAB_RELAY_TOKEN`（随机生成的 32 字节 Base64URL 密钥）、`CLAB_RELAY_TLS_CERT` 和 `CLAB_RELAY_TLS_KEY`（证书与私钥文件路径），再运行 `npm run remote:relay`。中继服务通过该地址直接提供 HTTPS。端口默认 443，也可以在地址中指定端口。
- 在原主机的 Clab 启动环境配置相同的 `CLAB_RELAY_ORIGIN` 和 `CLAB_RELAY_TOKEN`，重启 Clab，再点「连接设备」。已有远程连接的主机可以在「连接设置」里切换到中继。中继密钥仅在服务器和原主机配置。
- 当前每个中继地址服务一台原主机。中继服务器终止浏览器的 HTTPS 连接，因此应部署在你信任并控制的服务器上。

也可使用已有的网络入口：

- **Tailscale HTTPS**。在原主机运行 `tailscale serve --bg http://127.0.0.1:43112`，把输出的 HTTPS 地址填入 Clab，再启用续聊。两台电脑须能够在同一 tailnet 内访问。详见 [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve)。
- **SSH 开发工作区**。在「设置 → 远程访问 → 用 SSH 打开远程工作区」添加主机，点「连接」，再点「打开工作区」。首次连接会在主机的 `~/.clab-ssh` 安装并启动 Clab 服务。SSH 登录环境需要 Node.js 22.13+、npm 和 Git。打开后为会话选择主机上的工作目录。Agent 和 GitHub CLI 使用主机自己的登录状态。
- **SSH 转发已有会话**。在原主机的「跨设备 → 连接设置」留空 HTTPS 地址，点「使用 SSH 转发」并生成配对链接。在另一台电脑的「设置 → 远程访问 → 用 SSH 打开远程工作区」选择「连接已有会话」，再粘贴一次性配对链接。两种连接都使用系统 OpenSSH，沿用本机已配置的密钥和可信主机记录。

在原主机生成一次性配对链接并在另一台电脑打开。配对链接 10 分钟内有效，配对后可收藏会话地址。原主机可以关闭续聊或移除指定设备。

SSH 主机名称、地址和端口保存在 Clab 的用户数据目录。更新后可从原列表重新连接。「断开」关闭转发，SSH 开发任务继续在主机上运行。「移除主机」删除本机保存的记录。

要让指定设备操作开发现场，在原主机生成链接前勾选「允许另一台设备操作项目文件和终端」，并选择已绑定目录的会话。配对后从「开发工作区」查看和保存文本文件、看 Git 差异、打开主机终端。终端使用主机账户的权限。填写开发服务端口还可以在浏览器中点击和输入测试，原主机需装有 Chrome 或 Edge。

深度研究进行中，可以输入新指令后选择「排队下一项」或「纠正当前方向」。待办由主机保存。纠正会停止当前步骤，并用原问题和修正要求重新规划。主动停止或主机重启后，可在群里点击「继续队列」。

## 技术栈

| 层 | 选型 |
|---|---|
| 桌面壳 | Electron |
| 前端 | React 18 + TypeScript + Vite + TDesign |
| 后端 | Express，构建时内联进主进程 |
| 数据库 | `node:sqlite`（Node.js 内置模块） |
| Agent 接入 | 厂商 SDK（`@tencent-ai/agent-sdk` / `@anthropic-ai/claude-agent-sdk` / `@openai/codex-sdk`）、CLI 和 ACP |
| 终端 | `node-pty` |

## 目录结构

```
clab/
├── electron/          主进程：窗口、托盘、CDP、终端、更新
├── server/            内联后端：路由、Agent 注册表、数据库、运行中枢
│   └── agents/        Agent 接入定义与探测逻辑
├── shared/            前后端共用的类型与事件协议
├── src/               渲染进程（React）
│   ├── components/    界面组件
│   ├── hooks/         数据与状态钩子
│   └── assets/        图标等静态资源
├── scripts/           构建、打包与验证脚本（见下）
├── build/             打包资源（图标源图与 ICO）
└── patches/           依赖补丁
```

## 开发

```bash
npm run build          # 构建前端与主进程，产物在 dist/ 与 dist-electron/
npm run dev            # 热重载开发态（同时起前端 5173 与后端 3000）
npm run screenshots    # 用本地示例数据重新渲染四张 README 截图
```

更细的构建、打包与验证说明见 [DEVELOPMENT.md](./DEVELOPMENT.md)。

## 验证

界面检查用 Playwright 驱动本机 Chrome，在实际页面中验证用户可以看到和操作的行为。

```bash
npm run verify:ui      # 串行运行界面验证主链
npm run verify:logo    # 图标资产与界面标记的一致性
npm run verify:package # 打包产物逐字节核对
```

验证覆盖并发、主题、密度、深链和任务停止等行为。完整命令见 [package.json](package.json)，主链外的检查见[验证清单](scripts/gate-registry.json)。

</details>

## 数据与隐私

运行时数据全部落在 `data/` 目录，**不进版本库**（`.gitignore` 已挡）：

| 文件 | 内容 |
|---|---|
| `chat.db` | 会话与消息，真实对话内容 |
| `agent-credentials.json` | 各 Agent 的 API Key / 访问令牌 |
| `permission-rules.json` | 自定义权限规则 |
| `images/` | 生成的图片 |

应用内不收集统计、不埋点、不做崩溃上报，也没有安装 ID —— 代码里不存在遥测模块。密钥一律从环境变量或本地凭据文件读取，不写进源码。

在「设置 → 权限与审批」查看自定义规则、持久授权和通知设置。下图的规则、授权记录和通知地址均为演示数据。

![Clab 权限与审批设置，展示自定义规则、持久授权和通知渠道](docs/screenshots/04-settings.png)

## 贡献者

- [@MeiChern](https://github.com/MeiChern)  适配 Apple Silicon Mac 的原生窗口、终端环境和安装包，增加 macOS 自动化测试。 [#1](https://github.com/Rimagination/clab/pull/1)
- [@liujiayuGIS](https://github.com/liujiayuGIS)  完善 Mac 运行依赖和打包流程，验证从 DMG 启动、终端交互和会话恢复。 [#2](https://github.com/Rimagination/clab/pull/2)
- [@bluelwk](https://github.com/bluelwk)  改进会话滚动、文件权限、模型发现、深度研究的成员检测、默认助手选择和任务派发。 [#5](https://github.com/Rimagination/clab/pull/5) [#6](https://github.com/Rimagination/clab/pull/6) [#7](https://github.com/Rimagination/clab/pull/7) [#8](https://github.com/Rimagination/clab/pull/8)

## 致谢

感谢以下团队和创作者分享他们的产品、设计与开发经验。

| 项目 | 给 Clab 的参考 |
| --- | --- |
| [AionUi](https://github.com/iOfficeAI/AionUi) | 多 Agent 接入、文件预览与移动端入口。 |
| [Douchat](https://github.com/thinkany-ai/douchat) | 联系人列表和多 Agent 群聊。 |
| [OpenBot](https://github.com/nightly-labs/openbot) | 任务交接与失败后的恢复。 |
| [T3 Code](https://github.com/pingdotgg/t3code) · [BaoCode](https://github.com/baocode-dev/baocode) | 查看代码变更和处理审查反馈的流程。 |
| [Persona Side](https://personaside.com/) | 跨设备续聊、手机处理待办，以及官网的版式和插画。 |
| [Claude Research](https://www.anthropic.com/research/multi-agent-research-system) | 深度研究中的拆题、并行检索与结果汇总。 |
| [ClawsGO](https://clawsgo.ai/) | 随着页面滚动逐项展示功能。 |
| [DeepSeek Harness](https://deepseek.com/harness/) | 用简短文案配合逐项播放的产品演示。 |
| [Designeer](https://designeer.xyz/) | 官网设计案例的发现与比较。 |
| [ScanSci PDF](https://github.com/Rimagination/scansci-pdf) | README 的项目介绍与快速上手结构。 |

也感谢 Clab 所用协议、库与工具的维护者。组件许可和品牌素材的归属见 [第三方许可](./THIRD-PARTY.md)与[商标说明](./TRADEMARKS.md)。

## 许可

[MIT](./LICENSE) —— 可自由使用、修改、分发、商用，保留版权声明即可。

`src/assets/agent-logos/` 下的图标是各 Agent 厂商的商标，**不在 MIT 范围内**，
详见 [TRADEMARKS.md](./TRADEMARKS.md)。

安装包里打进去的第三方组件（Electron、express、node-pty 等）各自适用自己的许可，
完整清单见 [THIRD-PARTY-LICENSES.txt](./THIRD-PARTY-LICENSES.txt)，
应用内「设置 → 关于与隐私 → 第三方许可」也能看到主要组件。说明见 [THIRD-PARTY.md](./THIRD-PARTY.md)。

## 安全

漏洞请走私密报告通道，不要开公开 issue。详见 [SECURITY.md](./SECURITY.md)。

仓库自带提交前密钥扫描：clone 后跑一次 `npm run hooks:install`，之后每次提交都会检查
暂存区里有没有疑似密钥。规则与验收见 `scripts/secret-scan.mjs` 与 `npm run verify:hooks`。

## 参与

欢迎提交 Pull Request。问题与建议请开 issue，安全漏洞请通过上面的私密通道报告。
具体说明见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## 作者名片

<p align="center">
  <a href="https://raw.githubusercontent.com/Rimagination/easygee/main/assets/readme/author-card.webp"><img src="https://raw.githubusercontent.com/Rimagination/easygee/main/assets/readme/author-card.webp" width="800" alt="川柏同学的名片，含 GitHub 账号 Rimagination 和微信二维码。点击查看原图。"></a>
</p>

## Star History

<p align="center">
  <a href="https://www.star-history.com/?repos=Rimagination%2Fclab&amp;type=date&amp;legend=top-left">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Rimagination%2Fclab&amp;type=date&amp;legend=top-left&amp;theme=dark">
      <img src="https://api.star-history.com/svg?repos=Rimagination%2Fclab&amp;type=date&amp;legend=top-left&amp;theme=light" width="720" alt="GitHub Star 变化曲线 · Rimagination/clab">
    </picture>
  </a>
</p>

[查看交互版 Star History](https://www.star-history.com/?repos=Rimagination%2Fclab&type=date&legend=top-left)
