/**
 * A157：Codex SDK 接入验收闸门。
 *
 * ## 与 A156 的差别：这条通道没有「逐次审批」可接
 *
 * `ThreadOptions` 里没有 `canUseTool` 这类回调，只有 `sandboxMode` /
 * `approvalPolicy`。所以这里的验收重点是：
 *
 * 1. **分派换了**：codex 条目 kind='sdk' 且 `sdk.provider='codex'`，
 *    `createProvider` 返回 `CodexSdkAdapter` 而不是通用 `SdkAdapter`；
 * 2. **不假装支持交互审批**：源码里不应出现 `canUseTool`，`approvalPolicy`
 *    固定 `never`（headless 进程没人能应答，用 on-request 只会挂死一轮对话）；
 * 3. **权限真的落到沙箱**：`codexSandboxFor` 的映射与 CLI 通道同一矩阵，
 *    新建与续接共用 sandboxMode。
 * 4. **事件映射复用**：SDK 的 item.* 与 CLI `--json` 是同一份 schema，
 *    必须用带状态的 `createCodexLineageMapper` 算增量文本。
 *
 * 运行：npm run verify:a157-codex-sdk
 * 实跑：CLAB_LIVE=1 npm run verify:a157-codex-sdk（需 codex login / OPENAI_API_KEY）
 */
// 必须先于所有 server/** import：把 CLAB_DATA_DIR 指向临时目录，绝不触碰真实 data/
import './lib/temp-data-dir.js';
import fs from 'node:fs';
import path from 'node:path';
import { findDef, createCodexLineageMapper } from '../server/agents/definitions.js';
import { createProvider } from '../server/agents/adapters/index.js';
import { codexExecEvents, codexTurnPrompt, CodexSdkAdapter, bundledBinary, createCodexBinaryResolver } from '../server/agents/adapters/codex-sdk.js';
import { CodexWorkerPool } from '../server/agents/adapters/codex-worker.js';
import { CodexImages } from '../server/agents/adapters/codex-images.js';
import { SdkAdapter } from '../server/agents/adapters/sdk.js';
import { codexSandboxFor } from '../server/agents/permissions.js';
import { resolveModelForAgent, PLATFORM_DEFAULT_MODEL } from '../server/model-routing.js';
import type { ExecResult } from '../server/agents/probe.js';
import type { AgentEvent, SendContext } from '../server/agents/types.js';
import { availabilityLabelOf } from '../src/types.js';

const ROOT = process.cwd();

let pass = 0;
let fail = 0;
const failures: string[] = [];
function ok(cond: unknown, name: string, extra = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${extra ? `  [${extra}]` : ''}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  ✗ ${name}${extra ? `  [${extra}]` : ''}`);
  }
}

/** 去掉注释后的源码行（理由同 A155） */
function codeLines(src: string): string[] {
  const out: string[] = [];
  let inBlock = false;
  for (const line of src.split('\n')) {
    const t = line.trim();
    if (inBlock) {
      if (t.includes('*/')) inBlock = false;
      continue;
    }
    if (t.startsWith('/*')) {
      if (!t.includes('*/')) inBlock = true;
      continue;
    }
    if (t.startsWith('//') || t.startsWith('*')) continue;
    out.push(line);
  }
  return out;
}

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf-8');
}

// ───────────────────── [1] 定义 / 工厂 / 沙箱映射 ─────────────────────
console.log('\n[1] 定义表与工厂：codex 真的走 CodexSdkAdapter');
{
  const map = createCodexLineageMapper('Codex');
  const item = { type: 'image_generation', id: 'illustration-1', result: 'private-binary-data' };
  const started = map({ type: 'item.started', item });
  const completed = map({ type: 'item.completed', item });
  ok(!Array.isArray(started) && started?.type === 'tool' && started.name === 'ImageGeneration' &&
    !Array.isArray(completed) && completed?.type === 'tool_result' && started.id === completed.toolId &&
    !JSON.stringify([started,completed]).includes(item.result), '生图步骤正确配对，不把图像写入进度');
  const def = findDef('codex');
  ok(def?.descriptor.kind === 'sdk', 'codex → kind=sdk', String(def?.descriptor.kind));
  ok(def?.sdk?.provider === 'codex', 'codex → sdk.provider=codex', String(def?.sdk?.provider));
  ok(def?.cli && typeof def.cli.buildArgs === 'function',
    '★ CLI 规格保留（codex debug models 的模型目录仍按它枚举）');

  const provider = def ? createProvider(def) : undefined;
  ok(provider instanceof CodexSdkAdapter, '工厂返回 CodexSdkAdapter');
  ok(!(provider instanceof SdkAdapter), '★ 不再落回通用 SdkAdapter（Tencent SDK）');

  const binary = bundledBinary();
  ok(binary !== null && fs.existsSync(binary), 'SDK 自带 codex 二进制可定位',
    binary ?? '未找到（平台包未安装）');
  /* 与 A156 同一条纪律：asar 内部路径 existsSync 为真、spawn 却 ENOENT，
     只判「能定位」在打包态会假绿。这里钉住「不是 asar 内部路径」。 */
  ok(binary !== null && !/app\.asar(?!\.unpacked)/.test(binary),
    '★ 解析出的二进制不在 asar 内部（否则装完 spawn ENOENT）', binary ?? '');

  // 权限模式 → 沙箱强度：与 CLI 通道的矩阵必须一致
  ok(codexSandboxFor('plan') === 'read-only', 'plan → read-only');
  ok(codexSandboxFor('acceptEdits') === 'workspace-write', 'acceptEdits → workspace-write');
  ok(codexSandboxFor('bypassPermissions') === 'danger-full-access', 'bypass → danger-full-access');
  ok(codexSandboxFor('default') === null, 'default → 不传 sandboxMode（沿用 codex 配置）');
  ok(codexSandboxFor(undefined) === null, 'undefined → 不传 sandboxMode');

  const read: SendContext = { sessionId: 'read', prompt: '检查行尾\n', permissionMode: 'acceptEdits' };
  for (const permissionMode of ['plan', 'acceptEdits', 'default'] as const) {
    const prompt = codexTurnPrompt({ ...read, permissionMode, answerLanguage: 'zh', resumeToken: 'thread' }, 'win32');
    ok(prompt.includes('ConstrainedLanguage') && prompt.includes('Get-Content -LiteralPath') &&
      prompt.includes('-AsByteStream') && prompt.includes('-Encoding Byte') &&
      prompt.includes('Simplified Chinese') && prompt.endsWith(read.prompt),
      'Windows 续接给出文本与字节读法，保留语言和原文 ' + permissionMode);
  }
  ok(codexTurnPrompt(read, 'linux') === read.prompt && codexTurnPrompt(read, 'darwin') === read.prompt &&
    codexTurnPrompt({ ...read, permissionMode: 'bypassPermissions' }, 'win32') === read.prompt &&
    codexTurnPrompt({ ...read, pureMode: true }, 'win32') === read.prompt &&
    codexTurnPrompt({ ...read, conversationOnly: true }, 'win32') === read.prompt,
    '非 Windows、完全访问、纯净模式与纯对话不附加 PowerShell 提示');

  // 模型名空间与 WorkBuddy 不同
  ok(resolveModelForAgent('codex', undefined) === undefined,
    '★ 缺省不塞平台默认模型（交 codex 自己决定）');
  ok(resolveModelForAgent('codex', PLATFORM_DEFAULT_MODEL) === undefined,
    '★ 历史遗留的 claude-sonnet-4 被拦掉');
  ok(resolveModelForAgent('codex', 'gpt-5.4') === 'gpt-5.4', '用户显式模型原样透传');
}

// ───────────────────── [2] 源码契约 ─────────────────────
console.log('\n[2] 源码契约：无假审批 / 续接不传沙箱 / 映射复用');
{
  const codex = codeLines(read('server/agents/adapters/codex-sdk.ts'));
  const factory = codeLines(read('server/agents/adapters/index.ts'));
  const routing = codeLines(read('server/model-routing.ts'));

  // 不假装支持逐次审批：没有 canUseTool 这东西
  ok(!codex.some(l => l.includes('canUseTool')),
    '★ 不出现 canUseTool（Codex SDK 没有这个回调）');
  ok(codex.some(l => l.includes("approvalPolicy: 'never'")),
    '★ approvalPolicy 固定 never（headless 无人应答）');
  ok(codex.some(l => l.includes('skipGitRepoCheck: true')), '跳过 git 仓库检查');

  ok(codex.some(l => l.includes('const sandboxMode = codexSandboxFor(ctx.permissionMode)')) &&
    codex.some(l => l.includes('...(sandboxMode ? { sandboxMode } : {})')) &&
    codex.some(l => l.includes('codex.resumeThread(ctx.resumeToken, threadOptions)')),
    '★ 新建与续接共用当前权限档，防止续接时回到本机默认沙箱');

  // 跨权限档仍隔离线程。
  // F0-02③：/api/chat 权限档/续接逻辑已迁 routes/chat.ts
  const chat = codeLines(read('server/routes/chat.ts'));
  ok(chat.some(l => l.includes('sdk_thread_permission') && l.includes('effectivePermissionMode')),
    '★ 续接前比对线程创建时的权限档');
  ok(chat.some(l => l.includes('权限档变更')) && chat.some(l => l.includes('resumeToken = null')),
    '★ 权限变更后丢弃续接令牌（强制新建线程）');
  ok(chat.some(l => l.includes('sdk_thread_permission: effectivePermissionMode')),
    '★ 线程创建时记录实际生效的权限档');

  ok(codex.some(l => l.includes('createCodexLineageMapper(')),
    '复用带状态的增量映射器');
  ok(codex.some(l => l.includes('new Codex(')), '用官方 SDK 构造');
  ok(codex.some(l => l.includes('runStreamed(')), '用 runStreamed 拿事件流');

  ok(factory.some(l => l.includes("case 'codex'")), '工厂有 codex 分支');
  ok(factory.some(l => l.includes('new CodexSdkAdapter(def)')), '★ 工厂传完整 def 给 CodexSdkAdapter');

  ok(routing.some(l => l.includes("(def.sdk?.provider ?? 'tencent') === 'tencent'")),
    '模型路由只对 Tencent SDK 用平台默认模型');

  // 原生登录态优先于环境里残留的 OPENAI_API_KEY；失败时以 stdout 终端帧为准
  const codexSrc = read('server/agents/adapters/codex-sdk.ts');
  ok(
    /const native = inspectCodexCredentials\(\);[\s\S]*?if \(native\.state === 'present' \|\| native\.state === 'expired-refreshable'\)/.test(codexSrc),
    '★ 原生 ~/.codex/auth.json 登录态优先于环境变量 OPENAI_API_KEY'
  );
  ok(
    codexSrc.includes('if (!aborted && !reportedError)'),
    '★ 已上报真实错误后不再追加通用的 Codex Exec exited 错误'
  );
  ok(
    codexSrc.includes('if (ev.message === reportedError) continue;') &&
      codexSrc.includes('if (mapped.message === reportedError) continue;'),
    '重复的 error / turn.failed 只上报一次'
  );
}

// ───────────────────── [3] 运行组件发现 ─────────────────────
console.log('\n[3] Windows 运行组件发现与状态标签');
{
  const def = findDef('codex');
  if (!def) throw new Error('找不到 Codex 定义');
  const storeRoot = path.resolve('WindowsApps', 'OpenAI.Codex fixture');
  const storeBinary = path.join(storeRoot, 'app', 'resources', 'codex.exe');
  const noPackage: ExecResult = { code: 0, stdout: '', stderr: '', timedOut: false };
  const packageFound = { ...noPackage, stdout: `${storeRoot}\r\n` };
  const fixtures = {
    platform: 'win32' as const,
    findBundled: () => null,
    find: () => null,
  };
  const overrides = process.env.CLAB_CODEX_SDK_BIN;
  delete process.env.CLAB_CODEX_SDK_BIN;
  try {
    const locateStore = createCodexBinaryResolver({
      ...fixtures,
      find: candidate => candidate === storeBinary ? storeBinary : null,
      run: async () => packageFound,
    });
    ok(await locateStore() === storeBinary, '无内置组件且 PATH 未收录时，仍能找到 Microsoft Store 版');
    for (const layout of ['ChatGPT.app/Contents/Resources/codex-cli/bin', 'ChatGPT.app/Contents/Resources', 'Codex.app/Contents/Resources']) {
      const locateMac = createCodexBinaryResolver({
        ...fixtures, platform: 'darwin',
        find: (command, dirs = []) => command === 'codex' && dirs.some(dir => dir.endsWith(path.normalize(layout))) ? layout : null,
      });
      ok(await locateMac() === layout, 'macOS 桌面程序路径 ' + layout);
    }

    const scenarios: Array<[ExecResult, string, string]> = [
      [noPackage, 'not-installed', '未安装'],
      [{ ...noPackage, code: null, timedOut: true }, 'unknown', '探测超时'],
      [{ ...noPackage, code: 1 }, 'unknown', '探测失败'],
      [{ ...noPackage, stderr: 'Access denied' }, 'unknown', '探测失败'],
      [packageFound, 'unknown', '探测失败'],
    ];
    for (const [result, expected, label] of scenarios) {
      const locateBinary = createCodexBinaryResolver({ ...fixtures, run: async () => result });
      const status = await new CodexSdkAdapter(def, locateBinary).probe();
      const actual = availabilityLabelOf({ kind: 'sdk', status });
      ok(status.availability === expected && actual === label,
        `商店查询结果 ${JSON.stringify(result)} 对应「${label}」`, actual);
    }
  } finally {
    if (overrides !== undefined) process.env.CLAB_CODEX_SDK_BIN = overrides;
  }
}

// Exercise the real worker and stdio transport against an offline app-server.
// The fixture only completes the original turn after receiving a matching steer.
{
  const cwd = process.env.CLAB_DATA_DIR!;
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const images = new CodexImages();
  const captured: AgentEvent[] = [];
  for (const [id, status, result] of [['1', 'failed', png], ['2', 'completed', 'https://example.org/image.png'],
    ['3', 'completed', png], ['4', 'completed', png]]) {
    images.collect({ id, type: 'image_generation', result, status });
  }
  await images.deliver(e => captured.push(e));
  ok(captured.length === 2 && captured[0].type === 'note' && captured[1].type === 'artifact' &&
    captured[1].uri === `/api/images/${captured[1].name}` &&
    fs.readFileSync(path.join(cwd, 'images', captured[1].name)).toString('base64') === png &&
    !JSON.stringify(captured).includes(png), 'SDK 只交付有效图片，拒绝远程地址，重复图像只保留一次',
    captured.map(e => e.type).join(','));
  fs.writeFileSync(path.join(cwd, 'app-server'), `
    import {createInterface} from 'node:readline';
    const lines = createInterface({input:process.stdin});
    const send = frame => console.log(JSON.stringify({jsonrpc:'2.0', ...frame}));
    let started = false;
    lines.on('line', line => {
      const {id,method,params} = JSON.parse(line);
      if (method === 'initialize') send({id,result:{}});
      else if (method === 'initialized') return;
      else if (method === 'thread/start') send({id,result:{thread:{id:'test-thread'},approvalPolicy:'never',sandbox:{type:'readOnly'}}});
      else if (method === 'turn/start' && !started) {
        started = true;
        send({id,result:{turn:{id:'test-turn'}}});
        send({method:'item/agentMessage/delta',params:{threadId:'test-thread',turnId:'test-turn',itemId:'one',delta:'working'}});
      } else if (method === 'turn/steer' && started && params.threadId === 'test-thread' &&
                 params.expectedTurnId === 'test-turn' && params.input[0].text === '包括其他错误') {
        send({id,result:{turnId:'test-turn'}});
        const item = {type:'imageGeneration',id:'ig',status:'completed',result:'${png}'};
        for (const method of ['item/started','item/completed','item/completed']) {
          send({method,params:{threadId:'test-thread',turnId:'test-turn',item}});
        }
        send({method:'turn/completed',params:{threadId:'test-thread',turn:{id:'test-turn',status:'completed'}}});
      } else process.exit(2);
    });
  `);
  const workers = new CodexWorkerPool();
  const steering: import('../server/agents/types.js').ActiveSteering = {};
  const seen: AgentEvent[] = [];
  let sent: Promise<void> | undefined;
  try {
    const result = await workers.run(process.execPath, {
      cwd, sessionId: 'steer', chatKind: 'direct', permissionMode: 'plan', prompt: '继续找', steering,
    }, '继续找', AbortSignal.timeout(8000), event => {
      seen.push(event);
      if (event.type === 'text') sent = steering.submit?.('包括其他错误');
    });
    await sent;
    ok(!!sent && result !== 'writer-busy' && result?.turnId === 'test-turn' && !steering.submit, '运行中向原线程和原轮次引导，完成后移除接收器');
    ok(seen.some(e => e.type === 'tool' && e.name === 'ImageGeneration') &&
      seen.filter(e => e.type === 'artifact' && e.mediaType === 'image/png').length === 1 &&
      !JSON.stringify(seen).includes(png), 'app-server 原生生图在回合完成前交付一次，不在事件中携带图片正文');
  } finally { workers.dispose(); }
}

// Two clients must never submit into the same native thread. The protocol
// fixture rejects resume, then offers an unfinished and a completed turn.
{
  const cwd = process.env.CLAB_DATA_DIR!;
  fs.writeFileSync(path.join(cwd, 'app-server'), `
    import {createInterface} from 'node:readline';
    const send = frame => console.log(JSON.stringify({jsonrpc:'2.0', ...frame}));
    createInterface({input:process.stdin}).on('line', line => {
      const {id,method,params:p} = JSON.parse(line);
      if (method === 'initialize') send({id,result:{}});
      else if (method === 'initialized') return;
      else if (method === 'thread/resume') send({id,error:{code:-32600,
        message:'thread '+p.threadId+' already has an active writer'}});
      else if (method === 'thread/turns/list' && p.sortDirection === 'desc')
        send({id,result:{data:[{id:'active',status:'inProgress'},{id:'saved',status:'completed'}]}});
      else if (method === 'thread/fork' && p.lastTurnId==='saved' && p.approvalPolicy==='never' &&
               p.cwd===process.cwd() && p.sandbox==='read-only' && p.model==='test-model')
        send({id,result:{thread:{id:'branch',forkedFromId:p.threadId==='wrong'?'other':p.threadId,ephemeral:false},
          cwd:p.cwd,model:p.model,approvalPolicy:p.approvalPolicy,sandbox:{type:p.threadId==='unsafe'?'dangerFullAccess':'readOnly'}}});
      else if (method==='turn/start' && p.threadId==='branch' && p.input[0].text==='delta') {
        send({id,result:{turn:{id:'new-turn'}}});
        send({method:'turn/completed',params:{threadId:'branch',turn:{id:'new-turn',status:'completed'}}});
      } else process.exit(2);
    });
  `);
  const pool = new CodexWorkerPool();
  try {
    for (const id of ['direct', 'group', 'wrong', 'unsafe']) {
      const events: AgentEvent[] = [];
      const result = await pool.run(process.execPath, {
        cwd, sessionId: id, prompt:'delta', resumeToken:id, permissionMode:'plan', model:'test-model',
        ...(id === 'group' ? {chatKind:'group',groupMember:{fullPrompt:'history'}} :
          {chatKind:'direct',directSession:{fullPrompt:()=>'history'}})
      }, 'delta', AbortSignal.timeout(8000), e => events.push(e));
      const init = events.filter(e => e.type==='init');
      ok(id==='wrong'||id==='unsafe' ? result==='writer-busy' && !events.length :
        result && result!=='writer-busy' && result.turnId==='new-turn' && init.length===1 &&
        init[0].resumeToken==='branch' && events.some(e=>e.type==='note'), '写入冲突分支校验 '+id);
    }
  } finally { pool.dispose(); }

  for (const mode of ['direct','group','strict','after','different','timeout']) {
    const conflict = new Error(mode==='timeout' ? 'timeout' : 'Codex Exec exited with code 1: failed to initialize thread persistence: thread-store conflict: thread ' +
      (mode==='different'?'other':'origin') + ' already has an active writer');
    const attempts: string[]=[];
    const ctx: SendContext={sessionId:mode, prompt:'delta',resumeToken:'origin',requireNativeResume:mode==='strict',
      ...(mode==='group'?{groupMember:{fullPrompt:'history'}}:{directSession:{fullPrompt:()=>'history'}})};
    const events = codexExecEvents(ctx, AbortSignal.timeout(5000), async input => (async function* () {
      attempts.push((input.resumeToken||'fresh')+'/'+input.prompt);
      if(input.resumeToken){
        if(mode==='after') yield {type:'thread.started' as const,thread_id:'origin'};
        throw conflict;
      }
      yield {type:'thread.started' as const,thread_id:'new'};
    })(),false,()=>{});
    let rejected=false;
    try { for await(const _ of events) { /* consume to completion */ } } catch { rejected=true; }
    const recover = mode==='direct' || mode==='group';
    ok(rejected!==recover && attempts.join(',')===(recover?'origin/delta,fresh/history':'origin/delta'),
      'SDK 只在提交前恢复并补齐历史 '+mode);
  }
}

// ───────────────────── [4] 实跑（可选） ─────────────────────
if (process.env.CLAB_LIVE === '1') {
  console.log('\n[4] 实跑：真跑一轮 Codex（CLAB_LIVE=1）');
  const def = findDef('codex');
  const provider = def ? createProvider(def) : undefined;
  if (!provider) {
    ok(false, '实跑：拿不到 codex provider');
  } else {
    const status = await provider.probe();
    ok(status.installed === true, '实跑：SDK 二进制可用', status.binaryPath ?? status.message);
    if (status.availability !== 'ready') {
      console.log(`  · 未登录 OpenAI，跳过真实对话（${status.message}）`);
    } else {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 120000);
      const events: AgentEvent[] = [];
      try {
        for await (const ev of provider.send({
          sessionId: 'verify-a157',
          prompt: '只回答两个字：正常',
          cwd: process.cwd(),
          permissionMode: 'plan',
          signal: ac.signal,
        })) {
          events.push(ev);
        }
      } catch (e) {
        ok(false, '实跑：一轮对话', (e as Error)?.message || String(e));
      } finally {
        clearTimeout(timer);
      }
      ok(events.some(e => e.type === 'init'), '实跑：收到 init 事件');
      ok(events.some(e => e.type === 'done'), '实跑：正常收尾（done）');
    }
  }
} else {
  console.log('\n[4] 实跑层已跳过（设 CLAB_LIVE=1 可开启，需 codex login）');
}

console.log(`\n${failures.length ? '✗' : '✓'} A157 Codex SDK 接入：${pass}/${pass + fail} 通过`);
if (failures.length) {
  console.log('失败项：\n' + failures.map(f => `  · ${f}`).join('\n'));
  process.exit(1);
}
