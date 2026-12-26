/**
 * P0 验证：工作区行级 Diff 审查 + 本地批注回传 + 多终端 Tab / Shell 切换。
 *
 * 运行：npx tsx scripts/verify-workspace-p0.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  diffLineLocation,
  formatDiffReviewPrompt,
  parseUnifiedPatch,
  type DiffInlineComment,
} from '../shared/unified-diff.js';
import { listAvailableShells, pickShell } from '../electron/terminal.js';

let passed = 0;
const failures: string[] = [];

function ok(cond: boolean, label: string, detail?: string) {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failures.push(detail ? `${label} —— ${detail}` : label);
    console.error(`  ✗ ${label}${detail ? ` —— ${detail}` : ''}`);
  }
}

function read(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
}

console.log('[1] Unified Diff 解析与行内高亮');
{
  const sample = [
    'diff --git a/src/demo.ts b/src/demo.ts',
    'index 1111111..2222222 100644',
    '--- a/src/demo.ts',
    '+++ b/src/demo.ts',
    '@@ -10,4 +10,5 @@ export function demo() {',
    ' const keep = 1;',
    '-const value = 2;',
    '+const value = 42;',
    '+const extra = true;',
    ' return keep + value;',
    '@@ -30,2 +31,1 @@',
    '-// removed',
    ' export default demo;',
  ].join('\n');

  const hunks = parseUnifiedPatch(sample);
  ok(hunks.length === 2, '解析出 2 个 hunk', `got ${hunks.length}`);
  ok(hunks[0].added === 2 && hunks[0].removed === 1, '第一个 hunk 增删行数准确');
  ok(hunks[0].lines[0].oldLine === 10 && hunks[0].lines[0].newLine === 10, 'context 行旧/新行号对齐');
  ok(hunks[0].lines[1].kind === 'del' && hunks[0].lines[1].oldLine === 11 && hunks[0].lines[1].newLine === null, '删除行行号准确');
  ok(hunks[0].lines[2].kind === 'add' && hunks[0].lines[2].oldLine === null && hunks[0].lines[2].newLine === 11, '新增行行号准确');
  ok(
    hunks[0].lines[2].highlight?.[0] === 'const value = ' &&
      hunks[0].lines[2].highlight?.[1] === '4' &&
      hunks[0].lines[2].highlight?.[2] === '2;',
    '相邻 del/add 配对产生行内字符差异区间',
    JSON.stringify(hunks[0].lines[2].highlight)
  );
  ok(hunks[1].removed === 1 && hunks[1].added === 0, '第二个 hunk 仅删除统计准确');
  ok(parseUnifiedPatch('').length === 0, '空 patch 返回空数组');
  const bin = parseUnifiedPatch('Binary files a/a.png and b/a.png differ\n');
  ok(bin.length === 1 && bin[0].lines[0].kind === 'meta', '二进制差异提示保留为 meta 行');
}

console.log('[2] 本地行内批注打包格式');
{
  const comments: DiffInlineComment[] = [
    {
      id: 'c1',
      path: 'src/demo.ts',
      scope: 'unstaged',
      lineKey: 'k1',
      kind: 'add',
      oldLine: null,
      newLine: 11,
      code: 'const value = 42;',
      note: '把硬编码改成配置项',
    },
    {
      id: 'c2',
      path: 'src/demo.ts',
      scope: 'unstaged',
      lineKey: 'k2',
      kind: 'del',
      oldLine: 30,
      newLine: null,
      code: '// removed',
      note: '保留这里的说明注释',
    },
    {
      id: 'c3',
      path: 'src/other.ts',
      scope: 'staged',
      lineKey: 'k3',
      kind: 'context',
      oldLine: 5,
      newLine: 5,
      code: 'export const x = 1;',
      note: '补上类型标注',
    },
  ];
  ok(diffLineLocation(comments[0]) === 'src/demo.ts:11', '新增行位置格式为 path:line');
  ok(diffLineLocation(comments[1]) === 'src/demo.ts:30（删除行）', '删除行位置明确标注删除行');
  const prompt = formatDiffReviewPrompt(comments);
  ok(prompt.includes('3 条本地代码审查批注'), '提示包含总批注计数');
  ok(prompt.includes('### src/demo.ts') && prompt.includes('### src/other.ts'), '按文件分组输出');
  ok(prompt.includes('`src/demo.ts:11`') && prompt.includes('把硬编码改成配置项'), '包含行位置与批注正文');
  ok(prompt.includes('> `+const value = 42;`'), '包含代码摘录');
  ok(formatDiffReviewPrompt([]) === '', '空批注返回空串');
}

console.log('[3] 本机 Shell 发现与选择');
{
  const shells = listAvailableShells();
  ok(shells.length >= 1, '至少探测到 1 个本机可用 shell', JSON.stringify(shells));
  const fallback = pickShell();
  ok(
    process.platform === 'win32'
      ? fallback.id === 'cmd' && fallback.command === 'cmd.exe' && fallback.args.includes('/q')
      : fallback.command === '/bin/bash',
    '默认 shell 保持向后兼容',
    JSON.stringify(fallback)
  );
  const unknown = pickShell('nonexistent-shell-xyz');
  ok(unknown.id === fallback.id, '未知 shellId 安全回退默认 shell');
  for (const item of shells) {
    const picked = pickShell(item.id);
    ok(picked.id === item.id && picked.command === item.command, `可精确切换到 ${item.label}`);
  }
}

console.log('[4] 组件与 IPC 接线契约');
{
  const app = read('src/App.tsx');
  const panel = read('src/components/WorkspacePanel.tsx');
  const git = read('src/components/WorkspaceGit.tsx');
  const review = read('src/components/WorkspaceIndexReview.tsx');
  const termUi = read('src/components/WorkspaceTerminal.tsx');
  const main = read('electron/main.ts');
  const preload = read('electron/preload.cjs');

  ok(app.includes('onSendFeedback=') && app.includes('onInsertFeedback='), 'App 向 WorkspacePanel 传入批注回传回调');
  ok(panel.includes('onSendFeedback={onSendFeedback}') && panel.includes('onInsertFeedback={onInsertFeedback}'), 'WorkspacePanel 透传给 WorkspaceGit');
  ok(git.includes('UnifiedDiffView') && git.includes('onSendFeedback={onSendFeedback}'), 'WorkspaceGit 接入行级 Diff 与批注回传');
  ok(review.includes('data-diff-feedback-bar') && review.includes('data-diff-comment-editor'), 'WorkspaceIndexReview 提供行内批注编辑与回传栏');
  ok(termUi.includes('data-terminal-add-tab') && termUi.includes('data-terminal-shell-select') && termUi.includes('data-terminal-search'), 'WorkspaceTerminal 提供多标签、Shell 切换与搜索');
  ok(/startTerminal\(cwd, true, sessionId\)[\s\S]*?\}, \[available, cwd, sessionId\]\);/.test(termUi), '保留 a80 终端自动挂载契约');
  ok(main.includes("'clab:terminal-shells'") && /clab:terminal-shells[\s\S]{0,160}rejectUntrustedIpc/.test(main), 'main 注册 terminal-shells 且带来源校验');
  ok(preload.includes('terminalShells('), 'preload 暴露 terminalShells');
}

console.log(`\nP0 验证结果：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) {
  process.exit(1);
}
