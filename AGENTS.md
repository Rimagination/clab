# Clab 项目约定

开始修改 Clab 前，先读 [产品手册](./PRODUCT.md)。涉及 UI 或界面文案时，同时读 [设计系统](./DESIGN-SYSTEM.md)中相关的章节，并复用已有组件。用户确认的新产品规则要同步写入产品手册。

从 Codex、Claude Code 等外部 Agent 实际调用 Clab 时，优先通过 `npm run --silent clab -- status` 确认已连接用户当前的桌面工作区，再用 `create`、`send` 等命令操作普通会话，保留真实记录。仅测试时用独立的 `test` 命令，核对 `testDeleted`。不要按标题清理已有会话。离线模拟验证使用临时目录。用法见 [开发指南](./DEVELOPMENT.md#从外部-agent-调用桌面-clab)。
