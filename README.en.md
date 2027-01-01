<p align="center">
  <img src="build/icon-512.png" width="80" height="80" alt="Clab logo">
</p>
<h1 align="center">Clab</h1>
<p align="center">Chat with one agent, bring a team together, and review their work in one desktop app.</p>
<p align="center"><a href="https://www.clab.work/">Website</a> · <a href="https://www.clab.work/download/Clab-0.2.4.2-x64-setup.exe?build=627004dc">Windows</a> · <a href="https://www.clab.work/download/Clab-0.2.4-arm64.dmg?build=604e6376">macOS preview</a> · <a href="./README.md">简体中文</a></p>
<p align="center"><a href="#what-it-is">What it is</a> · <a href="#what-you-can-do">What you can do</a> · <a href="#quick-start">Quick start</a> · <a href="#data--privacy">Data &amp; privacy</a> · <a href="#further-reading">Further reading</a> · <a href="#acknowledgments">Acknowledgments</a></p>

[![Clab group chat showing how to select Codex and Claude Code, change one model and receive two replies](docs/screenshots/clab-team.gif)](website/assets/product-team.mp4)

<sub>Recorded with sample data in the current development build. <a href="docs/screenshots/03-group.png">Group chat</a> · <a href="website/assets/product-members.webp">Model selection for this turn</a> · <a href="website/assets/product-modes.webp">Collaboration modes</a></sub>

## What it is

Clab brings Codex, Claude Code, Gemini CLI and other agents into a local desktop workspace. Ask one agent to fix a bug, or start a group and work on the same task together.

**Switch agents without starting over.** ZCode finds 32 duplicate rows in November’s orders. Switch to Pi and ask “What’s the total after deduplication?” Then ask Codex to turn those rules into a script for next month. [Watch the handoff](website/assets/product-switch.mp4) · [View the screenshot](website/assets/product-switch.webp)

For a group discussion, try a service update. Report exports will be unavailable for half an hour on Friday evening. How should you tell customers?

- **Get two opinions.** As in the demo above, use `@` to select Codex and Claude Code and ask each to draft a notice. You can choose a different model for either agent for this turn.
- **Have another member check the work.** Click **Auto collaboration** at the bottom right of the group composer and turn on **Independent verification**. When members divide the work, someone who didn’t draft the notice checks the time and scope of the outage.
- **Let Clab choose.** With **Auto collaboration**, Clab can ask one member to answer, start a discussion or divide the work. You can also select **Independent answers**, **Independent review** or **Deep research**.

## What you can do

![Codex returns a PDF customer interview guide and an Excel worksheet for notes](docs/screenshots/02-chat.png)

Direct and group chats use the same cards for documents, spreadsheets, web pages and videos. Play audio inline. Hover over a reply to copy or forward it and see usage when available.

| Task | How it works |
| --- | --- |
| Reuse prompts | Type `/template` to find, insert or manage templates. In a direct chat, press `Tab` to turn a suggested follow-up into an editable draft. |
| Track delegated work | Open the assistant's task list to clarify, pause, retry or reassign work. Handle approvals and questions in the inbox. |
| Schedule a task | Open scheduling from the **+** menu. A recurring direct chat can reuse the conversation or start fresh each time. Keep Clab running for local schedules. |
| Compare approaches | Use `/compare` to run 2–4 independent sessions and review answers, file changes and checks. For replies in the group itself, choose **Independent answers**. |
| Search and cite | Use `Ctrl+K` to find messages, files, agents and actions. Preview another conversation's messages or summary with `/reference`. |
| Save a draft | Use `/stash` to save, `/drafts` to restore and `/context` to check context usage when available. |
| Investigate a question | Run Deep Research to divide source checks and trace findings to the evidence. [Sample report](website/assets/product-research.webp) |
| Hand off context | Right-click a conversation to forward it, or hover over a single reply to forward just that message. Add the next instruction. [Handoff dialog](website/assets/product-handoff.webp) |
| Work in parallel | Create a Git worktree from the workspace's changes panel to give a conversation its own branch. |
| Review a GitHub PR | Check failing tests, comments and changed files. Return feedback to the original conversation as a draft. |
| Queue follow-ups | Edit, remove or pause queued messages. Review pending items before resuming after a restart. |
| Continue on a phone | Open a paired browser to check progress, handle requests and follow up while the host stays online. [Phone view](website/assets/product-remote.webp) |

## Quick start

1. Download the [Windows x64 installer](https://www.clab.work/download/Clab-0.2.4.2-x64-setup.exe?build=627004dc) or the [Apple Silicon preview](https://www.clab.work/download/Clab-0.2.4-arm64.dmg?build=604e6376). Apple hasn't notarized the preview, so macOS may block it on first launch. See the [Mac installation guide](https://clab.work/mac-install).
2. Open Contacts and pick an agent that's signed in. To add one, click **+** and follow the setup instructions on its profile.
3. Use **+** in the conversation list to start a group. Choose the members, keep **Auto collaboration** and ask, “Customers can still view reports while exports are paused on Friday from 8 to 8:30 pm. Write an email and a short in-app notice.”

**Windows 0.2.4.2 is available.** Check for updates in Settings → About & Privacy. Clab prefers a compatible delta. Starting with 0.2.3, it automatically downloads and verifies the EXE installer when a delta is unavailable.

If your version offers a ZIP or you use 0.1.0, save drafts, wait for tasks to finish, quit Clab from the system tray, and run the installer above. It reuses a single existing installation, keeps chats and settings, and backs up duplicate desktop shortcuts. See the [upgrade instructions](https://github.com/Rimagination/clab/releases/tag/v0.2.4.2).

The Windows installer is for 0.2.4.2 and the macOS preview is for 0.2.4. The demos preview features that may not yet be in the public source or installers. See the [release notes](https://github.com/Rimagination/clab/releases) for availability. Sign-in, quotas and charges depend on each provider. Tools and models depend on the agent's configuration.

## Further reading

- [Build and verify from source](./DEVELOPMENT.md)
- [Group collaboration](./docs/group-collaboration.md) and [research experiments](./docs/research-experiments.md)
- [Changelog](./CHANGELOG.md) and [GitHub Issues](https://github.com/Rimagination/clab/issues)

<details>
<summary>Agent integrations and developer notes</summary>

## Built-in Agents

Common integrations are listed below. See the [built-in definitions](server/agents/definitions.ts) and [provider contacts](server/agents/provider-contacts.ts) for the full list. Check Contacts for availability on your machine.

| Agent | Agent | Agent | Agent |
|---|---|---|---|
| WorkBuddy | Codex | Gemini | OpenCode |
| Claude Code | Hermes | Cursor | Qoder |
| Qoder CN | Doubao | ZCode | Kimi |
| Pi | Antigravity CLI | Kimi Code CLI | DeepSeek Harness |
| MiMo Code | Qwen Code | Devin CLI | CodeBuddy Code |

**Antigravity CLI** uses Google's ACP transport. On Windows, select Antigravity CLI in **Contacts → +** to install and verify the managed runtime from its profile. Clab also supports an existing `agy` installation (1.5.0 or later). Open the sign-in terminal in the details pane to authorize with Google. [Google ACP docs](https://antigravity.google/docs/cli/acp)

Built-in integrations detect predefined commands and installation paths.

- **CLI and ACP**: Clab looks for known agent commands in `PATH` and per-agent installation directories. ACP agents exchange messages and permission requests over the standard protocol.
- **Official SDK integrations.** WorkBuddy components come with Clab, Codex runtime components download on demand, and the Claude Code details page shows how to install its SDK separately. See [THIRD-PARTY.md](./THIRD-PARTY.md) for licensing.

> The Trae integration is currently unavailable. It requires the enterprise `traecli` executable. The `trae-cn` shim included with the IDE cannot run it.

![Codex profile in Contacts with the default model, recent conversations and completed turns this week](docs/screenshots/01-contacts.png)

*Open a profile to see connection status, the default model and recent conversations. The chats, completed turns, average duration over the last 20 turns and tasks delivered this week are all sample data.*

## Tech stack

| Layer | Choice |
|---|---|
| Desktop shell | Electron |
| Frontend | React 18 + TypeScript + Vite + TDesign |
| Backend | Express, inlined into the main process at build time |
| Database | `node:sqlite` (built into Node.js) |
| Agent access | Vendor SDKs (`@tencent-ai/agent-sdk` / `@anthropic-ai/claude-agent-sdk` / `@openai/codex-sdk`), CLI and ACP |
| Terminal | `node-pty` |

## Project layout

```
clab/
├── electron/          Main process: window, tray, CDP, terminal, updates
├── server/            Inlined backend: routes, Agent registry, database, run hub
│   └── agents/        Agent definitions and detection
├── shared/            Types and event protocols shared between frontend and backend
├── src/               Renderer (React)
│   ├── components/    UI components
│   ├── hooks/         Data and state hooks
│   └── assets/        Icons and static assets
├── scripts/           Build, packaging and verification scripts (see below)
├── build/             Packaging assets (icon sources and ICO)
└── patches/           Dependency patches
```

## Development

```bash
npm run build          # Build frontend and main process into dist/ and dist-electron/
npm run dev            # Hot-reload dev mode (frontend 5173 + backend 3000)
npm run screenshots    # Render the four README screenshots with offline fixtures
```

Finer build, packaging and verification details in [DEVELOPMENT.md](./DEVELOPMENT.md).

## Verification

The UI checks use Playwright and a local Chrome installation to test visible behavior in the app.

```bash
npm run verify:ui      # Run the UI checks in sequence
npm run verify:logo    # Icon assets vs in-app markers consistency
npm run verify:package # Byte-level checks of packaged artifacts
```

The checks cover concurrency, themes, display density, deep links and cancellation. See [package.json](package.json) for commands and the [registry](scripts/gate-registry.json) for checks outside the main suite.

</details>

## Data & privacy

Runtime data lives entirely in `data/`, **never committed** (blocked by `.gitignore`):

| File | Contents |
|---|---|
| `chat.db` | Sessions and messages — real conversation content |
| `agent-credentials.json` | API keys / access tokens per Agent |
| `permission-rules.json` | Custom permission rules |
| `images/` | Generated images |

The app collects no statistics, no analytics, no crash reporting, and has no install ID — there is no telemetry module in the codebase. Keys are read from environment variables or local credential files only, never written into source.

Open the permissions section in Settings to review custom rules, persistent grants and notification channels. The rules, grants and notification address shown below are examples.

![Clab settings showing permissions, approvals and notification channels](docs/screenshots/04-settings.png)

## Contributors

- [@MeiChern](https://github.com/MeiChern)  Added native windows, shell discovery, packaging and automated tests for Apple Silicon Macs. [#1](https://github.com/Rimagination/clab/pull/1)
- [@liujiayuGIS](https://github.com/liujiayuGIS)  Improved Mac runtime dependencies and packaging, and tested launching from a DMG, terminal interaction and session recovery. [#2](https://github.com/Rimagination/clab/pull/2)
- [@bluelwk](https://github.com/bluelwk)  Improved scrolling, file permissions, model discovery, research readiness checks, default agent selection and assistant delegation. [#5](https://github.com/Rimagination/clab/pull/5) [#6](https://github.com/Rimagination/clab/pull/6) [#7](https://github.com/Rimagination/clab/pull/7) [#8](https://github.com/Rimagination/clab/pull/8)

## Acknowledgments

Thanks to the teams and creators who shared their products, designs, and engineering work.

| Project | What informed Clab |
| --- | --- |
| [AionUi](https://github.com/iOfficeAI/AionUi) | Agent onboarding, file previews, and mobile access. |
| [Douchat](https://github.com/thinkany-ai/douchat) | The contact list and multi-agent group chat. |
| [OpenBot](https://github.com/nightly-labs/openbot) | Task handoffs and recovery when a task fails. |
| [T3 Code](https://github.com/pingdotgg/t3code) · [BaoCode](https://github.com/baocode-dev/baocode) | Reviewing code changes and following up on review feedback. |
| [Persona Side](https://personaside.com/) | Continuing chats across devices, handling pending items on a phone, and the website's layout and illustrations. |
| [Claude Research](https://www.anthropic.com/research/multi-agent-research-system) | Breaking down research questions, searching in parallel, and synthesizing findings. |
| [ClawsGO](https://clawsgo.ai/) | Revealing features as visitors scroll. |
| [DeepSeek Harness](https://deepseek.com/harness/) | Short copy paired with individual product demos. |
| [Designeer](https://designeer.xyz/) | Finding and comparing website design references. |
| [ScanSci PDF](https://github.com/Rimagination/scansci-pdf) | The README's project introduction and quick-start structure. |

Thanks also to the maintainers of the protocols, libraries, and tools Clab uses. See [third-party licenses](./THIRD-PARTY.md) and [trademark notices](./TRADEMARKS.md) for attribution details.

## License

[MIT](./LICENSE) — free to use, modify, distribute and commercialize, provided the copyright notice is kept.

Icons under `src/assets/agent-logos/` are trademarks of their respective Agent vendors and are **not** covered by the MIT license — see [TRADEMARKS.md](./TRADEMARKS.md).

Third-party components bundled in the installer (Electron, express, node-pty, etc.) carry their own licenses;
the full list is in [THIRD-PARTY-LICENSES.txt](./THIRD-PARTY-LICENSES.txt), also visible in-app under
"Settings → About & privacy → Third-party licenses". Details in [THIRD-PARTY.md](./THIRD-PARTY.md).

## Security

Please report vulnerabilities through the private disclosure channel, not public issues. See [SECURITY.md](./SECURITY.md).

The repo ships a pre-commit secret scan: after cloning, run `npm run hooks:install` once — every commit will then check
the staging area for potential secrets. Rules and acceptance criteria: `scripts/secret-scan.mjs` and `npm run verify:hooks`.

## Contributing

Pull requests are welcome. Open an issue for bugs or suggestions. Report security vulnerabilities through the private channel linked above.
Details in [CONTRIBUTING.md](./CONTRIBUTING.md).

## About the author

<p align="center">
  <a href="https://raw.githubusercontent.com/Rimagination/easygee/main/assets/readme/author-card.webp"><img src="https://raw.githubusercontent.com/Rimagination/easygee/main/assets/readme/author-card.webp" width="800" alt="Contact card for 川柏同学 with GitHub handle Rimagination and a WeChat QR code. Open the full-size image."></a>
</p>

## Star History

<p align="center">
  <a href="https://www.star-history.com/?repos=Rimagination%2Fclab&amp;type=date&amp;legend=top-left">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Rimagination%2Fclab&amp;type=date&amp;legend=top-left&amp;theme=dark">
      <img src="https://api.star-history.com/svg?repos=Rimagination%2Fclab&amp;type=date&amp;legend=top-left&amp;theme=light" width="720" alt="GitHub star history for Rimagination/clab">
    </picture>
  </a>
</p>

[Open the interactive Star History chart](https://www.star-history.com/?repos=Rimagination%2Fclab&type=date&legend=top-left)
