/**
 * 纯净模式（Pure Mode）闸门。
 *
 * 守住 PRODUCT.md「纯净模式」约定：
 *   1. 缺省 Pi 开、其余 Agent 关；逐 Agent 覆盖写进 preferences.json 并可跨重启读取；
 *      非法补丁 400，不做静默纠正。
 *   2. 普通单聊开启纯净后，发给 Agent 的 prompt 不含公式审阅前缀、自动知识库片段、
 *      首轮记忆或回答语言/昵称包装，prompt 就是用户原文；显式勾选的资料仍发送。
 *   3. 非纯净 Agent 保持原有行为（有公式审阅前缀、可触发知识库自动检索）。
 *   4. Pi 的 `--skill` 共享技能挂载在纯净模式下关闭（非纯净对照确实有挂载），
 *      `--session-id` / `--model` 等原生参数保留；共享 provider 显式选择的模型路由保留。
 *   5. 注册表层：pureMode 跳过昵称注入、回答语言偏好与 good-motion 包装，保留人设原文。
 *
 * 运行：npm run verify:pure-mode（已挂 verify:ui，临时 CLAB_DATA_DIR，不碰真实 data/）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'clab-pure-mode-'));
process.env.CLAB_DATA_DIR = TMP;
process.env.CLAB_KNOWLEDGE_DIR = path.join(TMP, 'knowledge');

const failures: string[] = [];
let total = 0;
function ok(cond: unknown, label: string, detail?: string) {
  total++;
  if (cond) console.log(`  ✓ ${label}${detail ? `  [${detail}]` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? `  [${detail}]` : ''}`);
    failures.push(label);
  }
}

async function main(): Promise<void> {
  const pureShared = await import('../shared/pure-mode.js');
  const prefs = await import('../server/preferences.js');
  const { findDef } = await import('../server/agents/definitions.js');
  const { skillArgsFor } = await import('../server/extensions/distribute.js');
  const dbMod = await import('../server/db.js');
  const db = dbMod.default;

  console.log('\n[1] 开关默认规则与偏好持久化');
  ok(pureShared.isPureModeAgentEnabled('pi') === true, 'Pi 缺省开启纯净模式');
  ok(pureShared.isPureModeAgentEnabled('claude') === false, 'Claude 缺省关闭纯净模式');
  ok(pureShared.isPureModeAgentEnabled('') === false, '空 agentId 不开启');
  ok(pureShared.isPureModeAgentEnabled('pi', { pi: false }) === false, '显式 false 覆盖 Pi 默认开启');
  ok(pureShared.isPureModeAgentEnabled('claude', { claude: true }) === true, '显式 true 覆盖其他 Agent 默认关闭');
  ok(pureShared.normalizePureModeAgents({ pi: false })?.pi === false, '合法映射通过归一化');
  ok(pureShared.normalizePureModeAgents({ pi: 'true' }) === undefined, '字符串布尔拒绝');
  ok(pureShared.normalizePureModeAgents([]) === undefined, '数组拒绝');

  const badPatch = prefs.validatePrefsPatch({ pureModeAgents: { pi: 'yes' } });
  ok(!badPatch.ok, '非法 pureModeAgents 补丁校验失败');
  ok(prefs.validatePrefsPatch({ pureModeAgents: { pi: false, claude: true } }).ok, '合法补丁校验通过');

  prefs.savePrefs({ pureModeAgents: { pi: false, claude: true } });
  prefs.resetPrefsCacheForTests();
  ok(prefs.loadPrefs().pureModeAgents?.pi === false, '重启读盘后覆盖仍在');
  ok(prefs.isPureModeEnabled('pi') === false && prefs.isPureModeEnabled('claude') === true, 'isPureModeEnabled 读取覆盖值');
  prefs.savePrefs({ pureModeAgents: null });
  prefs.resetPrefsCacheForTests();
  ok(prefs.loadPrefs().pureModeAgents === undefined, 'null 清除覆盖回到默认');

  console.log('\n[2] Pi 启动参数：纯净跳过共享技能挂载');
  db.prepare(
    `INSERT INTO extension_item (id, kind, name, title, body, content_hash, body_hash, revision, blocked, enabled)
     VALUES ('pc-skill-1', 'skill', 'pc-pure-fixture-skill', 'fixture', '---\nname: pc-pure-fixture-skill\n---\n# fixture body\n', 'ch1', 'bh1', 1, 0, 1)`
  ).run();
  const skillFlags = skillArgsFor('pi');
  ok(skillFlags.includes('--skill'), '夹具共享技能确实让 skillArgsFor(pi) 产生 --skill（非空断言）', skillFlags.join(' '));
  const piDef = findDef('pi')!;
  const baseCtx = { sessionId: 'pc-args', resumeToken: 'native-sess-1', model: 'deepseek-chat', reasoningEffort: 'medium' };
  const normalArgs = piDef.cli.buildArgs('你好', baseCtx as never);
  const textArgs = piDef.cli.buildArgs('你好', { ...baseCtx, textOnlyRequest: true } as never);
  ok(!textArgs.includes('--skill') && textArgs.includes('deepseek-chat') && textArgs.includes('native-sess-1'),
    '点名纯文字回复时跳过额外技能，保留模型和会话参数');
  const pureArgs = piDef.cli.buildArgs('你好', { ...baseCtx, pureMode: true } as never);
  ok(normalArgs.includes('--skill'), '非纯净 Pi 参数挂载共享技能');
  ok(!pureArgs.includes('--skill'), '纯净 Pi 参数不挂载共享技能');
  ok(pureArgs.includes('--session-id') && pureArgs.includes('native-sess-1') && pureArgs.includes('--model') && pureArgs.includes('deepseek-chat'),
    '纯净 Pi 仍保留原生续接与模型参数');
  ok(pureArgs[pureArgs.length - 1] === '你好', '纯净 Pi 最后一个参数仍是用户 prompt 原文');
  const pureWithSharedProvider = piDef.cli.buildArgs('你好', {
    ...baseCtx,
    pureMode: true,
    piProviderRuntime: { providerId: 'shared-p', extensionPath: '/tmp/ext.mjs' },
  } as never);
  ok(pureWithSharedProvider.includes('--provider') && pureWithSharedProvider.includes('shared-p'),
    '用户显式选用的共享模型服务路由在纯净模式下仍生效');

  console.log('\n[3] 注册表层：跳过昵称、语言偏好与 good-motion 包装');
  const { registry } = await import('../server/agents/registry.js');
  const { saveUserProfile } = await import('../server/user-profile.js');
  saveUserProfile({ nickname: '老王' });
  prefs.savePrefs({ answerLanguage: 'zh' });

  const piProvider = (registry as unknown as { providers: Map<string, { send: (ctx: unknown) => AsyncIterable<unknown> }> }).providers.get('pi')!;
  const originalSend = piProvider.send;
  const received: Array<Record<string, unknown>> = [];
  piProvider.send = (ctx: unknown) => {
    received.push(ctx as Record<string, unknown>);
    return (async function* () {
      yield { type: 'text', content: '好' };
      yield { type: 'done' };
    })();
  };
  try {
    const drain = async (ctx: Record<string, unknown>) => {
      const stream = registry.stream('pi', { sessionId: 'pc-registry-test', ...ctx } as never);
      if (!stream) throw new Error('registry.stream 返回空');
      for await (const _ of stream) { /* drain */ }
    };
    await drain({ prompt: '/good-motion 做个片头', systemPrompt: '人设原文', goodMotion: true, pureMode: true });
    await drain({ prompt: '第二句', systemPrompt: '人设原文', goodMotion: false, pureMode: false });
    await drain({ prompt: '无人设', pureMode: true });

    ok(received.length === 3, '桩 provider 收到三轮请求');
    ok(received[0].prompt === '/good-motion 做个片头', '纯净模式不注入 good-motion 包装', String(received[0].prompt));
    ok(received[0].systemPrompt === '人设原文', '纯净模式保留人设原文、不追加昵称', String(received[0].systemPrompt));
    ok(received[0].answerLanguage === 'auto', '纯净模式忽略全局 zh 回答语言偏好');
    ok(String(received[1].systemPrompt).includes('「老王」') && received[1].answerLanguage === 'zh',
      '非纯净对照仍注入昵称与回答语言');
    ok(received[2].systemPrompt === undefined, '纯净且无人设时 systemPrompt 仍为 undefined（不造昵称块）');
  } finally {
    piProvider.send = originalSend;
  }

  console.log('\n[4] 真实 /api/chat 入口：纯净与对照行为');
  const nowIso = new Date().toISOString();
  const wsDir = path.join(TMP, 'ws-pure');
  fs.mkdirSync(wsDir, { recursive: true });
  const proj = dbMod.getOrCreateProject(wsDir)!;
  const makeDirect = (id: string, agentId: string) => dbMod.createSession({
    id,
    title: id,
    model: 'test-model',
    agent_id: agentId,
    sdk_session_id: agentId === 'pi' ? 'pc-native-pi-sess' : null,
    kind: 'direct',
    agent_ids: null,
    orchestration: null,
    cwd: wsDir,
    reasoning_effort: null,
    scenario_id: null,
    system_prompt: null,
    permission_mode: null,
    project_id: proj.id,
    created_at: nowIso,
    updated_at: nowIso,
  });
  const piSession = makeDirect('pc-pi-session', 'pi');
  const claudeSession = makeDirect('pc-claude-session', 'claude');

  const { app } = await import('../server/index.js');
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('未取得临时端口');
  const url = `http://127.0.0.1:${address.port}`;

  const originalStream = registry.stream;
  const originalGet = registry.get.bind(registry);
  let turns: Array<Record<string, unknown>> = [];
  registry.stream = ((_agent: string, ctx: Record<string, unknown>) => {
    turns.push(ctx);
    return (async function* () {
      yield { type: 'text' as const, content: '完成' };
      yield { type: 'done' as const };
    })();
  }) as typeof registry.stream;
  registry.get = ((id: string) => {
    const agent = originalGet(id);
    return agent ? { ...agent, status: { ...agent.status, availability: 'ready' } } : agent;
  }) as typeof registry.get;

  const sendChat = async (sessionId: string, agentId: string, message: string, extra: Record<string, unknown> = {}) => {
    turns = [];
    const res = await fetch(`${url}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, agentId, message, cwd: wsDir, ...extra }),
    });
    const text = await res.text();
    if (!res.ok || turns.length === 0) throw new Error(`聊天未送达：${res.status} ${text.slice(0, 300)}`);
    return turns[0];
  };

  try {
    const tPi = await sendChat(piSession.id, 'pi', '你好');
    ok(tPi.pureMode === true, 'Pi 普通单聊默认走纯净模式');
    ok(tPi.prompt === '你好', 'Pi 纯净模式 prompt 与用户原文逐字节一致', String(tPi.prompt));
    ok(tPi.historySearchTool === false && tPi.goodMotion === false, 'Pi 纯净模式不挂知识库工具、不触发 good-motion');

    const tMotion = await sendChat(piSession.id, 'pi', '/good-motion 做个片头');
    ok(tMotion.prompt === '/good-motion 做个片头' && tMotion.goodMotion === false, '斜杠 good-motion 在纯净模式也不改 prompt', JSON.stringify({ prompt: tMotion.prompt, goodMotion: tMotion.goodMotion }));

    const tHistory = await sendChat(piSession.id, 'pi', '查历史会话 并发写冲突');
    ok(tHistory.pureMode === true && !String(tHistory.prompt).includes('【本轮知识库检索'),
      'Pi 纯净模式不因查历史意图自动注入知识库片段');

    const tClaude = await sendChat(claudeSession.id, 'claude', '你好');
    ok(tClaude.pureMode === false && String(tClaude.prompt).includes('clab-formula-review') && String(tClaude.prompt).endsWith('你好'),
      '默认非纯净 Agent（Claude）仍带公式审阅前缀');
    const tClaudeHist = await sendChat(claudeSession.id, 'claude', '查历史会话 并发写冲突');
    ok(tClaudeHist.pureMode === false && String(tClaudeHist.prompt).includes('【本轮知识库检索'),
      '非纯净对照遇到查历史意图仍触发自动知识库检索');

    const bg = await sendChat(piSession.id, 'pi', '后台跑一下', { backgroundTurn: true });
    ok(bg.pureMode === false, '后台任务不套用纯净模式');

    const badRes = await fetch(`${url}/api/preferences`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pureModeAgents: { pi: 'yes' } }),
    });
    ok(badRes.status === 400, 'PATCH 非法 pureModeAgents 返回 400');

    const offRes = await fetch(`${url}/api/preferences`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pureModeAgents: { pi: false } }),
    });
    ok(offRes.ok, 'PATCH 关闭 Pi 纯净模式成功');
    const tPiOff = await sendChat(piSession.id, 'pi', '你好');
    ok(tPiOff.pureMode === false && String(tPiOff.prompt).includes('clab-formula-review'),
      '用户关闭 Pi 纯净模式后恢复公式审阅前缀');

    await fetch(`${url}/api/preferences`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pureModeAgents: { pi: true } }),
    });
    const folder = path.join(TMP, 'pc-pick-fixture');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'note.md'), '纯净模式显式选段夹具句子。');
    const { addKnowledgeSource, indexKnowledgeSource } = await import('../server/knowledge/source-index.js');
    const source = addKnowledgeSource('folder', folder, '纯净夹具');
    await indexKnowledgeSource(source.id);
    const picked = await (await fetch(`${url}/api/knowledge/native-search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: '显式选段夹具', sourceIds: [source.id], sessionId: piSession.id, forComposer: true }),
    })).json();
    const token = picked.hits?.[0]?.pickToken;
    ok(typeof token === 'string', '拿到真实选段凭证');
    if (typeof token === 'string') {
      const tPick = await sendChat(piSession.id, 'pi', '解释这段', { knowledgePicks: [token] });
      ok(tPick.pureMode === true && String(tPick.prompt).includes('【为本轮提问勾选的资料】') && String(tPick.prompt).includes('纯净模式显式选段夹具句子'),
        '纯净模式仍发送用户手动勾选的资料');
    }
  } finally {
    registry.stream = originalStream;
    registry.get = originalGet;
    server.close();
  }

  console.log('\n[5] 前端接线静态断言');
  const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
  ok(read('src/components/SettingsPage.tsx').includes('<PureModeSetting'), '设置 → 聊天与输入挂载 PureModeSetting');
  ok(read('src/components/PureModeSetting.tsx').includes("api.patch('/api/preferences'"), '开关通过 PATCH /api/preferences 持久化');
  ok(read('src/i18n/zh.ts').includes("'settings.pureMode.title'") && read('src/i18n/en.ts').includes("'settings.pureMode.title'"),
    '中英文案键均已提供');

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 上 SQLite 句柄释放滞后，交给系统临时目录清理 */ }
  console.log(`\n结果: ${total - failures.length}/${total} 通过`);
  if (failures.length) {
    console.error(`失败项: ${failures.join('; ')}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
