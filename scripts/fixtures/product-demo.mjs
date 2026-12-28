// Only fictitious product data. No host connection, credentials, or user files.
export const now = new Date(2026, 11, 9, 10, 48).getTime();
const time = minutes => new Date(now - minutes * 60_000).toISOString();
const stamp = time(4);
// Match the account types and visible capability summaries in the Agent directory.
const profiles = {
  codex: {
    authScopeName: 'OpenAI 账号', description: 'OpenAI 官方编码 Agent，擅长代码生成、重构与仓库级修改',
    capabilities: ['chat', 'code', 'tools'], eventCapabilities: ['thinking_summary', 'tool', 'tool_output', 'usage'],
  },
  claude: {
    authScopeName: 'Claude Console API Key', description: 'Anthropic 官方编码 Agent，长文本与代码理解见长',
    capabilities: ['chat', 'code', 'write', 'tools'], eventCapabilities: ['thinking', 'tool', 'usage', 'cost'],
  },
  gemini: {
    authScopeName: 'Google AI Studio API Key', description: 'Google 官方 CLI Agent，上下文窗口大，适合长文档分析与方案评审',
    capabilities: ['chat', 'code', 'write', 'search'], eventCapabilities: ['tool', 'usage'],
  },
};
export const agents = [
  ['codex', 'Codex', 'OpenAI', 'sdk'],
  ['claude', 'Claude Code', 'Anthropic', 'sdk'],
  ['gemini', 'Gemini CLI', 'Google', 'cli'],
  ['opencode', 'OpenCode', 'SST', 'cli'],
  ['zcode', 'ZCode', 'Z.ai', 'cli'],
  ['pi', 'Pi', 'Pi', 'cli'],
  ['workbuddy', 'WorkBuddy', 'Tencent', 'sdk'],
  ['qoder', 'Qoder', 'Qoder', 'cli'],
  ['hermes', 'Hermes', 'Nous Research', 'acp'],
].map(([id, name, vendor, kind]) => ({
  id, name, vendor, kind, icon: id, capabilities: ['chat', 'code', 'tools', 'search'],
  ...profiles[id],
  status: { availability: 'ready' },
  permissionSupport: { enforced: ['default', 'acceptEdits', 'plan'] },
}));
// Fictional profile activity for the offline walkthrough, never read from chat.db.
const cardStats = {
  codex:    { turns: 328, avgMs: 78000, sampleN: 20, week: 16 },
  claude:   { turns: 246, avgMs: 52000, sampleN: 20, week: 12 },
  gemini:   { turns: 173, avgMs: 64000, sampleN: 20, week: 9 },
  opencode: { turns: 112, avgMs: 46000, sampleN: 20, week: 7 },
  zcode:    { turns: 105, avgMs: 45000, sampleN: 20, week: 7 },
  pi:       { turns: 86, avgMs: 39000, sampleN: 20, week: 6 },
  workbuddy: { turns: 147, avgMs: 85000, sampleN: 20, week: 8 },
  qoder:    { turns: 93, avgMs: 71000, sampleN: 20, week: 5 },
  hermes:   { turns: 65, avgMs: 43000, sampleN: 20, week: 4 },
};
const models = {
  codex: [['gpt-5.4', 'GPT-5.4'], ['gpt-5.3-codex', 'GPT-5.3 Codex']],
  claude: [['claude-sonnet-4-6', 'Claude Sonnet 4.6'], ['claude-opus-4-6', 'Claude Opus 4.6']],
  gemini: [['gemini-3-pro', 'Gemini 3 Pro'], ['gemini-3-flash', 'Gemini 3 Flash']],
  zcode: [['glm-5', 'GLM-5']],
  pi: [['deepseek-v4-flash', 'DeepSeek V4 Flash']],
  opencode: [['deepseek-v4-flash', 'DeepSeek V4 Flash']],
};

const goal = '用示例观测比较有树荫和无遮挡步道的午后地表温度，给出证据和适用范围。';
const location = 'D:/demo/field-notes';
const branch = 'feature/menu-a11y';
const repository = 'clab-demo/field-notes';
const prPath = '/api/sessions/s-release/workspace-git/pull-requests';
const project = { id: 'field-notes', name: 'Field Notes', path: location, created_at: stamp,
  last_opened_at: stamp, managed: true, sessionCount: 1, agents: ['codex'] };
const pull = { number: 42, title: '补齐菜单的键盘交互', headRefName: branch, isDraft: false };
const alternate = { number: 43, title: '整理组件文档', headRefName: 'docs/components', isDraft: false };
const statusCheckRollup = [{ name: '键盘导航测试', conclusion: 'FAILURE' }, { name: '视口快照比较', conclusion: 'FAILURE' }, { name: '类型检查', conclusion: 'SUCCESS' }];
const feedback = { statusCheckRollup, checks: [{ name: '键盘导航测试', outcome: 'FAILURE', details: '按 Escape 关闭菜单后，焦点没有回到触发按钮。' }],
  comments: [
    { author: 'demo-reviewer', path: 'src/Menu.tsx', line: 48, body: '关闭菜单时，把焦点还给触发按钮。' },
    { author: 'demo-reviewer', path: 'tests/menu.test.tsx', line: 72, body: '补一条用键盘打开和关闭菜单的回归测试。' },
  ] };
feedback.checks.push({ name: '视口快照比较', outcome: 'FAILURE', details: '390 px 宽的视口里，菜单遮住了页首操作。' });
const findings = '三个示例点位中，树荫处平均低 4.0 °C。\n\n### 城市步道午后地表温度\n\n' +
  '| 观测点 | 树荫 | 无遮挡 |\n| --- | ---: | ---: |\n| 滨河路 | 31.1 °C | 34.7 °C |\n| 市民广场 | 30.6 °C | 34.5 °C |\n| 地铁站旁 | 29.8 °C | 34.3 °C |\n\n' +
  '原始资料：[点位观测表](https://example.invalid/demo/measurements)、[采样与校准记录](https://example.invalid/demo/method)';
const experiment = { mode: 'dependency', manifestVersion: 'a86fa7216ca025', ms: 1640,
  data: [{ id: 'observations', path: 'data/observations.csv', version: 'f8809bafd2e691ea' }],
  steps: [
    { id: 'summary', script: 'analysis/summarize.R', scriptVersion: 'bbc7a866e1094d', signature: 's1', ran: false, ms: 0,
      inputs: { observations: 'f8809bafd2e691ea' }, outputs: [{ id: 'summary-table', path: 'outputs/group-summary.csv', kind: 'table', version: '52dc14bac72768' }] },
    { id: 'figure', script: 'analysis/plot.R', scriptVersion: 'dc35b10e6aaa17', signature: 's2', ran: true, ms: 1640,
      inputs: { 'summary-table': '52dc14bac72768' }, outputs: [{ id: 'temperature-plot', path: 'outputs/shade-temperature.png', kind: 'figure', version: '6b9a00a2be7991' }] },
  ] };

const sessions = [];
const messages = new Map();
function conversation(id, title, member, minutes, chat, options = {}) {
  const group = Array.isArray(member);
  const turns = chat.map(([who, content], index) => ({
    id: id + '-' + index, session_id: id, role: who === 'user' ? 'user' : 'assistant',
    content, author_agent_id: who === 'user' ? null : who,
    created_at: time(minutes + chat.length - index - 1), model: models[who]?.[0][0],
    tokens: who === 'user' ? undefined : 320 + content.length * 3 + index * 52,
  }));
  messages.set(id, turns);
  sessions.push({
    id, title, kind: group ? 'group' : 'direct', agent_id: group ? null : member,
    agent_ids: group ? JSON.stringify(member) : null, orchestration: group ? 'dispatch' : null,
    model: models[member]?.[0][0] ?? null, created_at: turns[0].created_at,
    updated_at: time(minutes), messageCount: turns.length, ...options,
  });
}
const team = ['codex', 'claude', 'gemini'];
conversation('s-group', '报表服务升级', team, 1, [
  ['user', '周五晚升级报表服务，导出会停半小时。怎么通知客户？'],
  ['codex', '先说影响范围。报表可以照常查看，只有导出功能暂停。'],
  ['claude', '把时间写全：**周五 20:00 至 20:30**。需要当晚交报表的客户，可以提前下载。'],
  ['gemini', '建议在导出按钮旁放一条短提示，恢复后自动撤下，避免打扰只看报表的人。'],
], { group_memory: '通知写清影响范围、恢复时间和客户可以提前做的准备。' });
conversation('s-direct', '准备客户访谈材料', 'codex', 5, [
  ['user', '下周访谈 8 位客户，帮我准备一页提纲和一份记录表。每场 30 分钟。'],
  ['codex', '访谈提纲和记录表已备好。两份文件用相同的问题编号，方便会后对照。\n\n### 客户访谈安排\n\n' +
    '- **5 分钟**　了解受访者的工作和日常工具。\n- **20 分钟**　请对方演示最近一次导出报表的过程。\n- **5 分钟**　核对关键细节，确认后续联系安排。\n\n[客户访谈提纲](客户访谈提纲.pdf)\n[访谈记录表](访谈记录表.xlsx)'],
], { cwd: 'D:/demo/访谈' });
conversation('s-orders', '核对 11 月订单', 'zcode', 9, [
  ['user', '帮我核对 11 月订单，只算已支付的，别改原表。'],
  ['zcode', '已支付的有 1,280 行，合计 192,000 元。其中 32 行重复，多算了 4,800 元。'],
], { cwd: 'D:/demo/对账' });
conversation('s-verify', '检查访谈问题', 'claude', 14, [
  ['user', '问客户“导出是不是太慢了”合适吗？'],
  ['claude', '这个问法容易暗示答案。先问：“上一次导出报表时，你做了什么？”\n\n如果对方提到等待，再追问：“等了多久？当时你怎么处理的？”'],
], { cwd: 'D:/demo/访谈' });
conversation('s-research', '城市步道遮荫调查', team, 28, [
  ['user', goal], ['codex', findings],
], { orchestration: 'research', cwd: 'D:/demo/urban-canopy' });
conversation('s-release', '移动端菜单发布检查', 'codex', 52, [
  ['user', '把菜单审查的两条反馈处理完，再给我一份发布前检查。'],
  ['codex', '两项菜单改动都已在本地验证通过。\n\n- 键盘操作：按 Escape 后焦点回到菜单按钮。\n- 窄屏显示：390 px 快照已更新。\n\n**待确认**　是否把两项结果写进本次发布说明？'],
], { cwd: location, project_id: project.id });
conversation('s-route', '梳理配送路线', 'gemini', 95, [
  ['user', '把今天的配送地址分区'], ['gemini', '按街区分成三条路线。'],
]);
conversation('s-notes', '本周项目简报', 'workbuddy', 116, [
  ['user', '整理本周进度'], ['workbuddy', '本周完成了首轮访谈。'],
]);
conversation('s-code', '优化移动端首屏加载', 'opencode', 150, [
  ['user', '帮我核对页面加载顺序'], ['opencode', '先加载首屏图表和筛选项。'],
]);

export const orderHistory = messages.get('s-orders');
export const continuation = [
  { agentId: 'pi', question: '去重后是多少？',
    answer: '按订单号去重后，剩 **1,248 笔**，实收 **187,200 元**。原表未改。' },
  { agentId: 'codex', question: '按这个口径写个脚本，下个月接着用。',
    answer: '对账脚本已写好。运行 `reconcile.py`，只读原表，筛选已支付订单，按订单号去重。11 月复核结果一致：**1,248 笔，187,200 元**。' },
];

export function groupReply() {
  const turns = [
    ['codex', '本周五 20:00 至 20:30 暂停导出，报表仍可查看。如需文件，请提前下载。'],
    ['claude', '周五晚要交报表？请在 20:00 前下载。升级期间可正常查看，20:30 恢复导出。'],
  ];
  const events = [
    { type: 'group_init', sessionId: 's-group', orchestration: 'dispatch', userMessageId: 'followup', members: agents.slice(0, 3) },
    ...turns.flatMap(([agentId, text]) => {
      const runId = 'answer-' + agentId, messageId = 'reply-' + agentId;
      return [
        { type: 'run_start', runId, agentId, messageId, sessionId: 's-group', seq: 1,
          phase: 'work', model: models[agentId][agentId === 'claude' ? 1 : 0][0] },
        { type: 'snapshot', runId, seq: 2, blocks: [{ type: 'text', id: runId + '-text', state: 'done', text }] },
        { type: 'turn_done', runId, agentId, messageId, seq: 3 },
      ];
    }),
    { type: 'done' },
  ];
  return events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
}

export function response(url) {
  const { pathname: path } = url;
  if (path === '/api/group-chat/recovery') return null;
  if (/^\/api\/team-blueprints\/[^/]+\/models$/.test(path)) {
    return { defaults: Object.fromEntries(team.map(id => [id, models[id][0][0]])) };
  }
  const profile = path.match(/^\/api\/agents\/([^/]+)\/card-stats$/)?.[1];
  if (profile) return cardStats[profile] ?? {};
  const modelAgent = path.match(/^\/api\/agents\/([^/]+)\/models$/)?.[1];
  if (modelAgent) {
    const list = (models[modelAgent] ?? []).map(([modelId, name]) => ({ modelId, name }));
    return { selectable: !!list.length, source: 'catalog', models: list, defaultModel: list[0]?.modelId };
  }
  if (path === '/api/agents' || path === '/api/agents/probe') return { agents };
  if (path === '/api/sessions') return { sessions };
  const session = sessions.find(item => path === '/api/sessions/' + item.id);
  if (session) return { session, messages: messages.get(session.id) };
  if (path === '/api/runs/active') return { runs: [] };
  if (path === '/api/models') return { models: [] };
  if (path === '/api/tasks') return { tasks: [] };
  if (path === '/api/remote/session') return { paired: true };
  if (path === '/api/remote/review') return {
    count: 1, research: [], permissions: [],
    projectTasks: [{ id: 'menu-check', projectName: project.name, title: '移动端菜单发布检查', status: 'review' }],
  };
  if (path === '/api/permission-rules') return { rules: [
    { tool: 'Write', match: 'data/raw/', decision: 'deny', note: '保护原始观测数据' },
  ] };
  if (path === '/api/permission-grants') return { grants: [
    { id: 2, agent_id: 'codex', tool_name: 'Read', created_at: time(45) },
    { id: 1, agent_id: 'claude', tool_name: 'Glob', created_at: time(1470) },
  ] };
  if (path === '/api/notify/config') return {
    kind: 'lark', hasUrl: true, urlTail: '••••••••demo', enabled: true,
    externalBaseUrl: 'https://clab.example.com', approvalBase: 'https://clab.example.com',
  };
  if (path === '/api/remote/workspace/files') return { entries: [], truncated: false };
  if (path.endsWith('/forwards')) return { forwards: [] };
  if (path === '/api/research/s-research') return { revision: 'demo-research-v1', active: false, steering: false, paused: false, items: [], task: {
    id: 'urban-canopy', goal, status: 'complete', reportMessageId: 's-research-1', lanes: [], canRunExperiment: true, experiment,
    plan: [ { agentId: 'codex', subtask: '整理各点位的温度记录', acceptance: '按树荫与无遮挡分组，保留观测时间。' },
      { agentId: 'claude', subtask: '独立复核采样和对照条件', acceptance: '标记样本量、地表材质和其他限制。' } ],
    sources: [ { id: 'S1', title: '点位观测表', url: 'https://example.invalid/demo/measurements', locator: '观测记录', version: 'f8809bafd2e6' },
      { id: 'S2', title: '采样与校准记录', url: 'https://example.invalid/demo/method', locator: '方法记录', version: '3cab92a8a39a' } ],
  } };
  if (path === '/api/projects') return { projects: [project] };
  if (path === '/api/review-workspaces') return { workspaces: [] };
  if (path === '/api/pull-request-watches') return { items: [
    { id: 'watch-42', sessionId: 's-release', repository, number: pull.number, active: true, changes: [] },
  ] };
  if (path === '/api/sessions/s-release/workspace-git/status') return {
    branch, head: 'e99d76f90fe8414af48dcc04da3354ec54f78ca2', revision: 'e99d76f9',
    github: repository, branches: ['main', branch], stagedFiles: [], unstagedFiles: ['src/Menu.tsx', 'tests/menu.test.tsx'],
    commits: [{ sha: 'e99d76f90fe8414af48dcc04da3354ec54f78ca2', subject: pull.title }],
  };
  if (path === prPath) return [pull, alternate];
  if (path === prPath + '/42' || path === prPath + '/43') return { ...pull, state: 'OPEN', body: '补充键盘打开和关闭菜单的行为。',
    headRefOid: 'e99d76f90fe8414af48dcc04da3354ec54f78ca2', baseRefName: 'main', changedFiles: 1,
    reviewDecision: 'CHANGES_REQUESTED', mergeStateStatus: 'BLOCKED', statusCheckRollup, latestReviews: [],
    ...(path.endsWith('/43') ? { ...alternate, statusCheckRollup: [], changedFiles: 0, reviewDecision: '', mergeStateStatus: 'CLEAN' } : {}) };
  if (path === prPath + '/42/files') return [{ filename: 'src/Menu.tsx', status: 'modified', additions: 4, deletions: 1,
    patch: '@@ -47,2 +47,5 @@ function onKeyDown(event) {\n-  if (event.key === "Escape") closeMenu();\n+  if (event.key === "Escape") {\n+    event.preventDefault();\n+    closeMenu();\n+  }\n }' }];
  if (path === prPath + '/42/feedback') return feedback;
  if (path === prPath + '/43/files') return [];
  if (path === prPath + '/43/feedback') return { statusCheckRollup: [], checks: [], comments: [] };
  return {};
}
