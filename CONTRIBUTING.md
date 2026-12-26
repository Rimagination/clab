# 参与贡献

欢迎提交 Pull Request。

## 你可以做的事

### 报告问题

- **功能异常 / 崩溃**：开 issue，附上
  - 版本号（应用内 `设置 → 关于与隐私` 能看到）
  - 操作系统与架构
  - 能稳定复现的最小步骤
  - 相关的错误信息或截图
- **安全问题**：**不要开公开 issue**，走 [SECURITY.md](./SECURITY.md) 里的私密报告通道。

### 提建议

开 issue 讲清楚「你想解决什么问题」比直接给方案更有用 —— 场景描述清楚了，实现方式往往有好几种。

### 自己改

[MIT 许可](./LICENSE) 允许你 fork、修改、自用甚至商用，**不需要征求任何人同意**。
改完留给自己用完全没问题，这也是这个项目选 MIT 的原因。

### 提交 Pull Request

涉及较大改动时，建议先开 issue 说明要解决的问题，便于一起确认方向。

- **一个 PR 只做一件事**。混着改的 PR 没法评审。
- **说清「改了什么」和「为什么这么改」**。后者更重要。
- **跑过对应的验证**：界面相关跑 `npm run verify:ui`，其它看 `package.json` 里对应的
  `verify:*` 脚本。验证纪律见 [DEVELOPMENT.md](./DEVELOPMENT.md)。

## 开发环境

开始改动前先读 [产品手册](./PRODUCT.md)。涉及界面时，再查 [设计系统](./DESIGN-SYSTEM.md)里的组件与样式约定。
构建、跑测试、打包的完整说明在 [DEVELOPMENT.md](./DEVELOPMENT.md)。

clone 之后建议先装一次提交钩子：

```bash
npm run hooks:install
```

它会在每次提交前扫描暂存区，拦住疑似密钥。误报就在那一行加 `secret-scan:ignore`，
确实要跳过用 `git commit --no-verify`。规则与验收见 `scripts/secret-scan.mjs`
和 `npm run verify:hooks`。
