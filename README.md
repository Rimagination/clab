<p align="center">
  <img src="build/icon-512.png" width="112" height="112" alt="Clab Logo">
</p>
<h1 align="center">Clab</h1>
<p align="center">在本地桌面把 Codex、Claude Code 和 Gemini CLI 拉进同一个群，分配任务、比较回复、交接上下文。</p>

<p align="center"><a href="https://www.clab.work/">官网</a> · <a href="https://www.clab.work/download/Clab-0.1.0-x64-setup.exe">下载 Windows 版</a> · <strong>简体中文</strong> · <a href="./README.en.md">English</a></p>
<p align="center"><a href="#这是什么">这是什么</a> · <a href="#快速开始">快速开始</a> · <a href="#能做什么">能做什么</a> · <a href="#数据与隐私">数据与隐私</a> · <a href="#进阶参考">进阶参考</a> · <a href="#致谢">致谢</a></p>

![Clab 中的 Codex、Claude Code、Gemini CLI 和 WorkBuddy 会话列表](website/assets/product-inbox.webp)

## 这是什么

Clab 是一款本地多 Agent 协作桌面应用。Codex、Claude Code、Gemini CLI 等 Agent 都能出现在同一份通讯录里。打开任意一段会话就能接着聊，也可以把多个 Agent 拉进一个群，用一条消息分别 @ 他们安排任务。每个 Agent 的回复都会回到群里。

## 快速开始

Agent 的登录、额度和费用由各自的服务管理。可用的工具取决于 Agent 的配置。跨设备续聊时，已配对的原主机需要在线。

1. 下载 [Clab 0.1.0 Windows x64 安装包](https://www.clab.work/download/Clab-0.1.0-x64-setup.exe)，安装并打开 Clab。
2. 打开「通讯录」，选择已经登录的 Agent。需要新增时，从「获取 Agent」进入对应的安装或授权流程。
3. 试着拉一个群，给每位成员分一项任务。例如让 Codex 整理报名页、Claude Code 核对报名流程、Gemini CLI 起草活动通知。

### 第一次群聊可以这样试

从成员列表选择两个已经登录的 Agent。先用可以交给这两家服务处理的示例材料。

```text
@Codex 为一场学术讲座拟一张五项报名表，说明为什么需要每一项。
@Claude Code 检查是否收集了多余的个人信息，是否遗漏无障碍需求。
先在群里回复，不创建文件，也不发布表单。
```

检查同一条会话里是否出现两位成员各自的回复。再把审查意见转给起草者，对照两版表单。

## 能做什么

| 想做什么 | 在 Clab 里怎么做 |
| --- | --- |
| 在多个 Agent 之间切换 | 在一个列表里打开各自的会话，从原来的进度接着问。 |
| 让几个 Agent 一起做事 | 拉群，分别 @ 成员并交代任务，在群里查看回复。 |
| 调查一个研究问题 | 用「深度研究」让成员分头查证，在报告里查看原文和出处。 |
| 交接任务 | 把一条消息或整段会话转给另一个 Agent，附上接下来要做的事。 |
| 处理 GitHub PR 反馈 | 查看失败的检查和审查评论，把反馈带回原任务继续修改。 |
| 在手机上接着聊 | 用浏览器连接已配对的原主机，查看进度并发送后续指令。 |

## 数据与隐私

运行时数据全部落在 `data/` 目录，**不进版本库**（`.gitignore` 已挡）：

| 文件 | 内容 |
|---|---|
| `chat.db` | 会话与消息，真实对话内容 |
| `agent-credentials.json` | 各 Agent 的 API Key / 访问令牌 |
| `permission-rules.json` | 自定义权限规则 |
| `images/` | 生成的图片 |

应用内不收集统计、不埋点、不做崩溃上报，也没有安装 ID —— 代码里不存在遥测模块。密钥一律从环境变量或本地凭据文件读取，不写进源码。

已连接的 Agent 可能把提示词和选中的材料发给各自的服务商。提交敏感文件前先核对数据政策。操作超出已配置权限时，Clab 会请求确认。

![权限门禁](docs/screenshots/04-settings.png)

*服务端内置 23 类危险命令 + 14 条需确认，`rm -rf`、强推主分支这类直接拒绝，任何模式都放不过去。*

## 进阶参考

- [源码构建与验证](./DEVELOPMENT.md)
- [群聊如何分工](./docs/group-collaboration.md)与[研究实验](./docs/research-experiments.md)
- [更新记录](./CHANGELOG.md)与 [GitHub Issues](https://github.com/Rimagination/clab/issues)

<details>
<summary>接入方式、远程连接和开发说明</summary>

## 内置 Agent

共 16 条接入定义：

| Agent | Agent | Agent | Agent |
|---|---|---|---|
| WorkBuddy | Codex | Gemini | OpenCode |
| Claude Code | Hermes | Cursor | Qoder |
| Qoder CN | 豆包 | ZCode | Kimi |
| Pi | Antigravity CLI | Kimi Code CLI | Trae（暂时下架） |

**Antigravity CLI** 通过 Google 官方 ACP 接入。在 Windows 的「获取 Agent」或 Antigravity 资料页点击「下载」，Clab 会安装并校验运行组件。也可直接使用本机已安装的 `agy`（1.5.0 或更新版本）。完成探测后，使用资料页的登录入口按 Google 提示授权。 [Google ACP 文档](https://antigravity.google/docs/cli/acp)

内置接入按预设命令和安装目录探测。

- **CLI 与 ACP**：按定义中的命令名，从 `PATH` 和约定目录查找 Agent 运行时。ACP Agent 通过标准协议交换消息和权限请求。
- **官方 SDK 接入**。WorkBuddy 组件随包安装，Codex 运行组件按需下载，Claude SDK 通过 Agent 详情页的说明自行安装。许可说明见 [THIRD-PARTY.md](./THIRD-PARTY.md)。

> Trae 目前下架：只认 `traecli`（企业版），IDE 自带的 `trae-cn` 是 VS Code 垫片，接进去会被当成可执行路径、拉起图形窗口。定义保留，恢复只需从 `RETIRED_AGENT_IDS` 里删掉 id。

![通讯录](docs/screenshots/01-contacts.png)

*通讯录是一条平铺名单，在线的排在最前；头像角标与行尾状态词都是探测出来的真实结果，不是配置项。*

## 跨电脑续聊

配置了 Clab 公网入口的主机在「设置 → 多机协作」显示「连接手机」。用系统相机扫码即可打开已有会话，查看任务进度、耗时和 Token，并向 Research 追加任务或纠正方向。手机可使用移动网络，原主机需保持在线。浏览器保存配对信息，电脑上可以随时移除设备。

公网入口支持 Cloudflare Tunnel 或 Workers 中继。会话内容在设备端加密，公网入口只转发加密数据。该入口面向单台原主机，连接的设备复用原主机的会话权限。

正式构建会生成手机页面，也可以单独运行 `npm run build:connect`。原主机数据目录中的 `clab-connect-host.key` 存放随机生成的 32 字节十六进制密钥。使用 Tunnel 时，将连接程序和 `tunnel.token` 配置到数据目录的 `clab-connect/`，Clab 启动时会自动运行连接程序。Cloudflare 路由指向 `http://127.0.0.1:43117`。使用 Worker 时，在 `connect/wrangler.toml` 配置域名，将密钥字符串的 SHA-256 十六进制摘要设为 `CLAB_HOST_KEY_HASH`。构建产物只包含手机页面。

### 局域网和自托管

在原主机打开「设置 → 多机协作 → 跨设备」，点「连接设备」。手机扫码，另一台电脑可打开同一个一次性链接。原主机在线时，发出的消息和回复会继续写入原会话。生成链接前从目标会话打开设置，配对后会直接进入该会话。

Clab 优先沿用已启用或保存的连接。初次连接时会使用已配置的中继，或在局域网生成配对链接。局域网模式需要两台设备可以互访。首次连接遇到证书提示时，核对浏览器里的 SHA-256 指纹与原主机设置页一致后继续。配对后可在网页的「正在执行」列表查看原主机任务。需要选另一张网卡时，展开「连接设置」。

要让第二台电脑只用浏览器，可以在一台有公网 HTTPS 地址的服务器上运行 **Clab 中继**。原主机由 Clab 建立出站连接，第二台电脑打开原主机生成的一次性配对链接。

- 在中继服务器配置 `CLAB_RELAY_ORIGIN`（专用 HTTPS 地址）、`CLAB_RELAY_TOKEN`（随机生成的 32 字节 Base64URL 密钥）、`CLAB_RELAY_TLS_CERT` 和 `CLAB_RELAY_TLS_KEY`（证书与私钥文件路径），再运行 `npm run remote:relay`。中继服务通过该地址直接提供 HTTPS。端口默认 443，也可以在地址中指定端口。
- 在原主机的 Clab 启动环境配置相同的 `CLAB_RELAY_ORIGIN` 和 `CLAB_RELAY_TOKEN`，重启 Clab，再点「连接设备」。已有远程连接的主机可以在「连接设置」里切换到中继。中继密钥仅在服务器和原主机配置。
- 当前每个中继地址服务一台原主机。中继服务器终止浏览器的 HTTPS 连接，因此应部署在你信任并控制的服务器上。

也可使用已有的网络入口：

- **Tailscale HTTPS**。在原主机运行 `tailscale serve --bg http://127.0.0.1:43112`，把输出的 HTTPS 地址填入 Clab，再启用续聊。两台电脑须能够在同一 tailnet 内访问。详见 [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve)。
- **SSH 开发工作区**。在「设置 → 多机协作 → SSH 主机」添加主机，点「连接」，再点「打开工作区」。首次连接会在主机的 `~/.clab-ssh` 安装并启动 Clab 服务。SSH 登录环境需要 Node.js 22.13+、npm 和 Git。打开后从「项目」添加远程目录，也可以粘贴 Git 仓库地址让主机克隆。Agent 和 GitHub CLI 使用主机自己的登录状态。在项目任务卡的「工作树 → 审查 GitHub PR」可以把评论和失败检查交回原任务，并在 GitHub 检查通过后确认合并。
- **SSH 转发已有会话**。在原主机的「跨设备 → 连接设置」留空 HTTPS 地址，点「使用 SSH 转发」并生成配对链接。在另一台电脑的「设置 → 多机协作 → SSH 主机」选择「连接已有会话」，再粘贴一次性配对链接。两种连接都使用系统 OpenSSH，沿用本机已配置的密钥和可信主机记录。

在原主机生成一次性配对链接并在另一台电脑打开。配对链接 10 分钟内有效，配对后可收藏会话地址。原主机可以关闭续聊或移除指定设备。

SSH 主机名称、地址和端口保存在 Clab 的用户数据目录。更新后可从原列表重新连接。「断开」关闭转发，SSH 开发任务继续在主机上运行。「移除主机」删除本机保存的记录。

要让指定设备操作开发现场，在原主机生成链接前勾选「允许操作开发工作区」，并选择已绑定目录的会话。配对后从「开发工作区」查看和保存文本文件、看 Git 差异、打开主机终端。终端使用主机账户的权限。填写开发服务端口还可以在浏览器中点击和输入测试，原主机需装有 Chrome 或 Edge。

深度研究进行中，可以输入新指令后选择「排队下一项」或「纠正当前方向」。待办由主机保存。纠正会停止当前步骤，并用原问题和修正要求重新规划。主动停止或主机重启后，可在群里点击「继续队列」。

## 技术栈

| 层 | 选型 |
|---|---|
| 桌面壳 | Electron |
| 前端 | React 18 + TypeScript + Vite + TDesign |
| 后端 | Express，构建时内联进主进程 |
| 数据库 | `node:sqlite`（Node 22 内置模块，**不是** better-sqlite3） |
| Agent 接入 | 厂商 SDK（`@tencent-ai/agent-sdk` / `@anthropic-ai/claude-agent-sdk` / `@openai/codex-sdk`）与各 Agent 自有 CLI 两条通道 |
| 终端 | `node-pty` |

## 目录结构

```
clab/
├── electron/          主进程：窗口、托盘、CDP、终端、更新
├── server/            内联后端：路由、Agent 注册表、数据库、运行中枢
│   └── agents/        16 条 Agent 定义与探测逻辑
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
npm run screenshots    # 重新生成 README 里的截图（离线夹具，不碰真实数据）
```

更细的构建、打包与验证说明见 [DEVELOPMENT.md](./DEVELOPMENT.md)。

## 验证

仓库里有一套自建的验证链，不是单元测试，而是**在真实界面里断言可观测行为**：用 Playwright 驱动本机 Chrome 打开真实页面，必要时用真实鼠标坐标点击并自证命中。

```bash
npm run verify:ui      # 主链，当前 139 段串行（段数以 package.json 为准）
npm run verify:logo    # 图标资产与界面标记的一致性
npm run verify:package # 打包产物逐字节核对
```

当前 **192 条** `verify:*` 脚本（不含 `verify:ui` 自身），其中 139 段挂在 `verify:ui`、
4 条进 CI；其余按 `scripts/gate-registry.json` 逐条登记链外原因，由
`verify:gate-registry` 守着「新增脚本不许漏挂」。覆盖并发、主题、密度、深链、停止链路等
易回归点。条数与段数会随版本变化，改动前先看 `package.json` 的实际值。

</details>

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
