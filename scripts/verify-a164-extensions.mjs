/**
 * A164 验证：扩展（Agent 技能 + MCP）。
 *
 * ## 这一层守的是什么
 *
 * 不是「界面存在」，而是**「从各家 Agent 目录读进来、去重、可编辑、防冲突、
 * 防泄漏」整条链路在真实数据库上成立**：
 *
 *   [1] 入口与路由    —— NavKey 有 `extensions`，三条路由都在（源码级）。
 *   [2] 导入即出现    —— 假技能目录 → POST /import → 列表出现该技能。
 *   [3] 去重          —— 同名技能放两个 Agent 目录 → 一条 item、两条 source，
 *                         列表徽章显示 ×2。
 *   [4] 本地编辑      —— PUT 改正文 → GET 读回新正文，且 `locally_modified=1`。
 *   [5] 冲突不覆盖    —— 源文件变了 + 本地改过 → refresh 返回 `conflict`，
 *                         本地正文**原样保留**（绝不自动覆盖）。
 *   [6] 敏感内容      —— 技能正文命中 `sk-` → `blocked=1` 且 body 为空；
 *                         MCP 配置命中 → 值被换成 `***`、结构保留（脱敏而非丢弃）。
 *   [7] 能力矩阵四态  —— ready / planned / local-only / unsupported 都渲染；
 *                         `unsupported` 的颜色**不是**绿色（真鼠标坐标 + 取色）。
 *                         [7b] A167 补两档：prompt 态没有这一份 = `injected`（会注入），
 *                         blocked 的 = `sealed`（含敏感内容，不注入）。
 *   [8] 删除即离开    —— 删当前项 → URL 回到 /extensions，右侧不停在幽灵详情。
 *   [9] 差异检测      —— A168/P4：外部新装 → 摘要 + 审阅弹窗 → 默认勾选 / 取消部分勾选
 *                        后同步所选 → 冲突与未找到来源进入「需要你决定」并可逐项处理 →
 *                        「交给助理处理」进入助理会话并发出提示词（拦截 /api/chat，不调用真实模型）；
 *                        助理正在运行时先等当前回答结束再发，不打断；刷新后不重发未发送的交接。
 *
 * ## 假环境
 *
 * `CLAB_EXT_HOME` 指向本脚本自建的假主目录（绝不碰真实 `~/.claude` 等），
 * `CLAB_DATA_DIR` 指向临时库。服务器用 tsx 起真进程，静态层由它托管 dist。
 *
 * 运行：node scripts/verify-a164-extensions.mjs（需先 npm run build）
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const TMP = path.join(ROOT, '.tmp', `a164-ext-${Date.now()}`);
const DATA = path.join(TMP, 'data');
const FAKE_HOME = path.join(TMP, 'home');

// 假密钥。**拆开写**：密钥扫描按「`sk-` + ≥20 位」的字面量匹配，拆开就不会命中
// （见 scripts/secret-scan.mjs 的 sk-key 规则），而运行时拼出来仍是完整的 `sk-…`。
// 本文件是测试夹具，不是真密钥。
const FAKE_SECRET = 'sk-' + 'abcdefghijklmnopqrst';

let pass = 0;
let fail = 0;
const failures = [];
function ok(cond, name, extra = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${extra ? `  [${extra}]` : ''}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  ✗ ${name}${extra ? `  [${extra}]` : ''}`);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function killTree(child) {
  if (!child || child.exitCode != null) return;
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    child.kill('SIGTERM');
  }
}

async function waitReady(base, child, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  let log = '';
  child.stdout?.on('data', d => (log += String(d)));
  child.stderr?.on('data', d => (log += String(d)));
  while (Date.now() < deadline) {
    if (child.exitCode != null) return { ready: false, log };
    try {
      const res = await fetch(`${base}/api/sessions`);
      if (res.ok) return { ready: true, log };
    } catch {
      /* 还没起来 */
    }
    await new Promise(r => setTimeout(r, 400));
  }
  return { ready: false, log };
}

const json = async res => {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { _raw: text.slice(0, 300) };
  }
};

/** `#rrggbb` → `[r,g,b]`；不是 hex 就返回 null（调用方降级成「只要颜色不同」） */
function hexToRgb(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec((hex || '').trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** 系统 Chrome 优先；没有就取 ms-playwright 里最新的一个 chromium 构建 */
function resolveChrome() {
  const system = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  if (fs.existsSync(system)) return system;
  const root = path.join(process.env.LOCALAPPDATA || '', 'ms-playwright');
  const dirs = fs.existsSync(root)
    ? fs.readdirSync(root).filter(d => /^chromium-\d+$/.test(d)).sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
    : [];
  for (const d of dirs) {
    const exe = path.join(root, d, 'chrome-win64', 'chrome.exe');
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

// ── [1] 源码级：入口与路由 ────────────────────────────────────────────
console.log('\n[1] 入口与路由（源码级）');
{
  const nav = fs.readFileSync(path.join(ROOT, 'src', 'components', 'NavRail.tsx'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'src', 'App.tsx'), 'utf8');
  ok(/export type NavKey = [^;]*'extensions'/.test(nav), 'NavKey 含 extensions');
  ok(/key: 'extensions'/.test(nav), 'NavRail 有第 4 个入口（扩展）');
  ok(/<Route path="\/extensions"/.test(app), '路由 /extensions 存在');
  ok(/<Route path="\/extensions\/:extKind\/:extName"/.test(app), '路由 /extensions/:extKind/:extName 存在');
  // F0-02③：扩展分发路由已迁 routes/chat.ts
  ok(/parseExtKind/.test(fs.readFileSync(path.join(ROOT, 'server', 'routes', 'chat.ts'), 'utf8')), '服务端有 kind 白名单（非法值 400）');
}

// ── 假环境 ─────────────────────────────────────────────────────────────
fs.mkdirSync(FAKE_HOME, { recursive: true });

/** 写一个假技能：`<agent 目录>/<name>/SKILL.md` */
function writeSkill(rel, name, body) {
  const dir = path.join(FAKE_HOME, rel, name);
  fs.mkdirSync(dir, { recursive: true });
  const description = name === 'beta' ? '>-\n  多行简介\n  的第二行' : name + ' 的测试技能';
  const text = `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`;
  fs.writeFileSync(path.join(dir, 'SKILL.md'), text);
  return text;
}

// alpha：claude + qoder 各一份（内容相同 → 去重为一条、两个来源）
writeSkill('.claude/skills', 'alpha', '# alpha v1\n\n这是 alpha 的原始正文。\n');
writeSkill('.qoder/skills', 'alpha', '# alpha v1\n\n这是 alpha 的原始正文。\n');
// beta：只在 gemini
writeSkill('.gemini/skills', 'beta', '# beta\n\n这是 beta 的原始正文。\n');
// codexlocal：只在 codex（有目录但挂载通道不支持 → 矩阵「本机已有、不可共享」）
writeSkill('.codex/skills', 'codexlocal', '# codexlocal\n\n只在 codex 里。\n');
// leaky：正文带 `sk-` 密钥 → blocked，正文不落库
writeSkill('.codex/skills', 'leaky', '# leaky\n\n密钥: ' + FAKE_SECRET + '\n');

// MCP：qoder/mcp.json，env 带 `sk-` → 脱敏后落库（值换 ***，结构保留）
const qoderDir = path.join(FAKE_HOME, '.qoder');
fs.mkdirSync(qoderDir, { recursive: true });
fs.writeFileSync(
  path.join(qoderDir, 'mcp.json'),
  JSON.stringify(
    {
      mcpServers: {
        filesystem: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
          env: { FS_TOKEN: FAKE_SECRET },
        },
      },
    },
    null,
    2
  )
);

// ── 起服务 ─────────────────────────────────────────────────────────────
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const child = spawn('npx tsx server/index.ts', {
  cwd: ROOT,
  shell: true,
  windowsHide: true,
  env: {
    ...process.env,
    PORT: String(port),
    CLAB_DATA_DIR: DATA,
    // 验证只扫假主目录，绝不碰真实 ~/.claude 等（见 targets.ts 的口子注释）
    CLAB_EXT_HOME: FAKE_HOME,
    NODE_OPTIONS: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const { ready, log } = await waitReady(base, child);
if (!ready) {
  console.error(`服务端没起来：\n${log.slice(-800)}`);
  process.exit(1);
}
ok(true, '服务端启动并就绪（假主目录 + 临时库）', `:${port}`);

try {
  // ── [2] 导入 → 列表出现 ──────────────────────────────────────────
  console.log('\n[2] 导入即出现');
  let res = await fetch(`${base}/api/extensions/import`, { method: 'POST' });
  let rep = await json(res);
  ok(rep.skillScanned === 5, '扫到 5 个技能文件', `skillScanned=${rep.skillScanned}`);
  ok(rep.mcpScanned === 1, '扫到 1 个 MCP', `mcpScanned=${rep.mcpScanned}`);
  ok(rep.added === 5, '新增 5 条（4 技能 + 1 MCP）', `added=${rep.added}`);
  ok(rep.blocked.length === 2, '2 条被标记敏感（leaky 技能 + filesystem MCP）', `blocked=${rep.blocked.length}`);

  res = await fetch(`${base}/api/extensions`);
  const list = await json(res);
  const alpha = list.items.find(i => i.kind === 'skill' && i.name === 'alpha');
  const beta = list.items.find(i => i.kind === 'skill' && i.name === 'beta');
  const leaky = list.items.find(i => i.kind === 'skill' && i.name === 'leaky');
  const filesystem = list.items.find(i => i.kind === 'mcp' && i.name === 'filesystem');
  ok(!!alpha && !!beta && !!leaky && !!filesystem, '列表同时出现 alpha / beta / leaky / filesystem');
  ok(list.stats.skillCount === 4, 'stats.skillCount = 4', `=${list.stats.skillCount}`);
  ok(list.stats.mcpCount === 1, 'stats.mcpCount = 1', `=${list.stats.mcpCount}`);
  ok(list.stats.duplicateCount === 1, 'stats.duplicateCount = 1（只有 alpha 是重复的）', `=${list.stats.duplicateCount}`);
  ok(beta.description === '多行简介 的第二行', '多行技能简介正确折叠，不展示 YAML 标记');
  const expectedTargets = ['claude', 'qoder', 'qoder-cn', 'gemini', 'codex', 'cursor', 'opencode',
    'zcode', 'workbuddy', 'agents', 'qwen', 'pi', 'kimicode', 'doubao', 'kimicli', 'hermes', 'antigravity'].sort();
  const completeMatrix = targets => targets.map(t => t.agentId).sort().join() === expectedTargets.join();
  ok(completeMatrix(list.targets), '矩阵拿到完整的助手与共享目录名册', `=${list.targets.length}`);

  // ── [3] 去重：一条 item、两条 source ────────────────────────────
  console.log('\n[3] 去重');
  ok(alpha.sourceCount === 2, 'alpha 一条 item、两条 source', `sourceCount=${alpha.sourceCount}`);
  ok(
    alpha.sources.map(s => s.agentId).sort().join(',') === 'claude,qoder',
    '两条来源是 claude 与 qoder（字典序）',
    alpha.sources.map(s => s.agentId).join(',')
  );
  ok(list.items.filter(i => i.kind === 'skill' && i.name === 'alpha').length === 1, '列表里 alpha 只有一行（不是两行）');

  // ── [4] 本地编辑：PUT → GET 读回新正文，locally_modified=1 ──────
  console.log('\n[4] 本地编辑');
  const localBody = '# alpha v1（本地改过）\n\n这是 OPC 里改出来的正文。\n';
  res = await fetch(`${base}/api/extensions/skill/alpha`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: localBody }),
  });
  let put = await json(res);
  ok(put.ok === true && put.item.locallyModified === true, 'PUT 成功且 locally_modified=1');
  res = await fetch(`${base}/api/extensions/skill/alpha`);
  let detail = await json(res);
  ok(detail.item.body === localBody, 'GET 读回本地改过的正文');
  ok(detail.item.locallyModified === true, 'GET 仍显示 locally_modified=1');
  ok(detail.item.contentHash !== detail.item.bodyHash, 'content_hash（源指纹）与 body_hash（本地指纹）分开');
  ok(completeMatrix(detail.targets), '详情矩阵与名册逐项匹配', `=${detail.targets.length}`);

  // ── [5] 源变了 + 本地改过 → 冲突，绝不覆盖 ─────────────────────
  console.log('\n[5] 冲突不覆盖');
  writeSkill('.claude/skills', 'alpha', '# alpha v2\n\n上游把源文件改了。\n'); // 上游 v2
  res = await fetch(`${base}/api/extensions/skill/alpha/refresh`, { method: 'POST' });
  const ref = await json(res);
  ok(ref.outcome === 'conflict', 'refresh 返回 conflict（不是 updated）', `outcome=${ref.outcome}`);
  ok(ref.item.body === localBody, '本地正文原样保留（没被 v2 覆盖）');
  ok(ref.item.locallyModified === true, 'locally_modified 仍为 1');
  ok(ref.item.revision >= 2, 'revision 单调增（本地编辑已计数）', `rev=${ref.item.revision}`);

  // 冲突三选一里的「用源的覆盖」：接受后本地标记清掉，正文跟上 v2
  res = await fetch(`${base}/api/extensions/skill/alpha/accept-source`, { method: 'POST' });
  await json(res);
  res = await fetch(`${base}/api/extensions/skill/alpha`);
  detail = await json(res);
  ok(detail.item.locallyModified === false, 'accept-source 清掉本地标记');
  ok(detail.item.body.includes('alpha v2'), 'accept-source 后正文跟上游（v2）');

  // ── [6] 敏感内容 ────────────────────────────────────────────────
  console.log('\n[6] 敏感内容');
  ok(leaky.blocked === true, 'leaky 技能 blocked=1');
  ok(leaky.body === null, 'leaky 正文为空（不落库）');
  ok(/敏感内容/.test(leaky.blockedReason || ''), 'leaky 有可读的 blockedReason');
  ok(filesystem.blocked === true, 'filesystem MCP blocked=1');
  ok(
    (filesystem.configJson || '').includes('***') && !(filesystem.configJson || '').includes(FAKE_SECRET),
    'MCP 配置值被脱敏成 ***，原文密钥不落库'
  );
  ok(JSON.parse(filesystem.configJson || '{}').command === 'npx', 'MCP 脱敏后结构保留（command 仍在）');

  // ── [6b] 可分发目标：有目标 vs 零目标 ──────────────────────────
  // 口径 = 通道（技能 prompt/flag、MCP flag）× 本机实存目录 × 差集（不由自己持有）。
  console.log('\n[6b] 可分发目标');
  ok(
    alpha.distributable === false && alpha.targetCount === 0,
    'alpha（claude+qoder 已各自持有，其余 Agent 无通道/目录）targetCount=0、不可分发',
    `targetCount=${alpha.targetCount}`
  );
  ok(
    beta.distributable === true && beta.targetCount === 2,
    'beta（仅 gemini 有；claude 提示词注入 + qoder 启动参数各算一个）targetCount=2、可分发',
    `targetCount=${beta.targetCount}`
  );
  ok(
    filesystem.distributable === false && filesystem.targetCount === 0,
    'filesystem（来源 qoder，本机没有 qoder-cn 目录）MCP targetCount=0、不可分发',
    `targetCount=${filesystem.targetCount}`
  );
  ok(
    list.items.every(i => typeof i.distributable === 'boolean' && typeof i.targetCount === 'number'),
    '每条都同时下发 distributable（布尔）与 targetCount（数字）'
  );

  // ── [6c] 批量开关跳过零目标条目 ────────────────────────────────
  // alpha 零目标（claude+qoder 已各自持有）；beta/leaky/codexlocal 各有 2 个目标。
  console.log('\n[6c] 批量开关跳过零目标');
  const bulkToggle = async (kind, enabled) => {
    const r = await fetch(`${base}/api/extensions/${kind}/kind-enabled`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    return json(r);
  };
  const reload = async () => {
    const r = await fetch(`${base}/api/extensions`);
    return json(r);
  };

  let bulk = await bulkToggle('skill', false);
  ok(
    bulk.changed === 3 && bulk.skipped === 1,
    '全关：改写 3 条可分发，跳过 alpha 1 条零目标',
    `changed=${bulk.changed} skipped=${bulk.skipped}`
  );
  let after = await reload();
  ok(
    after.items.find(i => i.name === 'alpha').enabled === true,
    '零目标 alpha 的 enabled 保持 true，未被批量写成 false'
  );
  ok(
    ['beta', 'leaky', 'codexlocal'].every(n => after.items.find(i => i.name === n).enabled === false),
    '三条可分发条目全部关掉'
  );

  bulk = await bulkToggle('skill', true);
  ok(
    bulk.changed === 3 && bulk.skipped === 1,
    '全开：改写 3 条可分发，跳过 alpha 1 条',
    `changed=${bulk.changed} skipped=${bulk.skipped}`
  );
  after = await reload();
  ok(
    after.items.find(i => i.name === 'alpha').enabled === true &&
      ['beta', 'leaky', 'codexlocal'].every(n => after.items.find(i => i.name === n).enabled === true),
    '全开后零目标仍是原值 true（没有被打成「看着开着、实际无效」的死配置）'
  );

  // no-op：MCP 整组零目标（来源 qoder，本机无 qoder-cn 目录）
  bulk = await bulkToggle('mcp', false);
  ok(
    bulk.changed === 0 && bulk.skipped === 1,
    'MCP 整组无可分发：批量动作为 no-op，回传 changed=0 / skipped=1（界面据此给提示，不静默）',
    `changed=${bulk.changed} skipped=${bulk.skipped}`
  );
  after = await reload();
  ok(
    after.items.find(i => i.kind === 'mcp' && i.name === 'filesystem').enabled === true,
    'no-op 后 filesystem 保持 enabled=true'
  );

  // ── [7]+[8] 真浏览器 ────────────────────────────────────────────
  const exe = resolveChrome();
  if (!exe) {
    ok(false, '[7][8] 找不到可用的 Chrome/Chromium，浏览器层未跑');
  } else {
    const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox', '--disable-gpu-sandbox'] });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

      // D3（需求）：冷启扫描本机目录时列表先给骨架屏，且骨架形状可数（4 行）。
      // 用路由延迟把「加载中」这一帧拉长，避免靠运气撞上短暂的空窗。
      const slowPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await slowPage.route(
        url => url.pathname.startsWith('/api/extensions'),
        async route => {
          await new Promise(r => setTimeout(r, 700));
          await route.continue();
        }
      );
      await slowPage.goto(`${base}/extensions`, { waitUntil: 'domcontentloaded' });
      await slowPage.waitForSelector('[data-ext-skeleton]', { timeout: 8000 });
      ok(
        (await slowPage.locator('.tc-ext-skel-row').count()) === 3,
        '★ 扩展冷启显示 3 行骨架屏（不是一行灰字）'
      );
      await slowPage.waitForSelector('[data-ext-skeleton]', { state: 'detached', timeout: 25000 });
      ok((await slowPage.locator('[data-ext-row]').count()) > 0, '骨架结束后列表渲染真实行');
      await slowPage.close();

      // 列表徽章：×2（[3] 的界面半边）
      await page.goto(`${base}/extensions`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-ext-source-count]', { timeout: 25000 });
      const badge = await page.getAttribute('[data-ext-source-count]', 'data-ext-source-count');
      ok(badge === '2', '[3] 列表里 alpha 的徽章显示 ×2', `badge=${badge}`);

      // [6b UI] 无可分发 ⇒ 置灰不可点；有目标 ⇒ 正常可点
      const alphaToggle = page.locator('[data-ext-row="skill:alpha"] [data-ext-row-toggle]');
      const betaToggle = page.locator('[data-ext-row="skill:beta"] [data-ext-row-toggle]');
      ok((await alphaToggle.getAttribute('aria-disabled')) === 'true', 'alpha（无可分发）开关 aria-disabled=true');
      ok((await alphaToggle.isDisabled()) === true, 'alpha 开关真的不可点（原生 disabled）');
      ok((await betaToggle.getAttribute('aria-disabled')) === null, 'beta（有目标）开关没有 aria-disabled');
      ok((await betaToggle.isDisabled()) === false, 'beta 开关可点');
      ok(
        (await page.locator('[data-ext-row="skill:alpha"] [data-ext-no-target]').count()) === 1,
        'alpha 行有常驻「无可分发」短标记（不是开关坏了）'
      );
      ok(
        (await page.locator('[data-ext-row="skill:beta"] [data-ext-no-target]').count()) === 0,
        'beta 行没有「无可分发」标记'
      );
      ok(
        (await page.getAttribute('[data-ext-group="mcp"] [data-ext-group-toggle]', 'aria-disabled')) === 'true',
        'MCP 组整组无可分发 ⇒ 组头开关置灰'
      );
      ok(
        (await page.getAttribute('[data-ext-group="mcp"] [data-ext-group-toggle]', 'aria-checked')) === 'false',
        'MCP 组头是关闭态（灰描边），不是 mixed 半填充'
      );
      ok(
        (await page.getAttribute('[data-ext-group="skill"] [data-ext-group-toggle]', 'aria-disabled')) === null,
        '技能组有可分发条目 ⇒ 组头开关不置灰'
      );

      await page.locator('[data-ext-plugin="easyrag"]').click();
      await page.locator('[data-ext-easyrag]').waitFor();
      ok(await page.locator('[data-ext-plugin-detail]').first().isVisible(), '从扩展库打开 EasyRAG 插件详情');
      await page.keyboard.press('Escape');
      await page.locator('[data-ext-easyrag]').waitFor({ state: 'hidden' });
      await page.locator('[data-ext-sources]').click();
      await page.locator('[data-ext-agent="claude"]').click();
      ok(await page.locator('[data-ext-row]').count() === 1 && !(await page.locator('[data-ext-group-toggle]').count()),
        '来源筛选只展示对应条目，隐藏整组操作');
      await page.locator('[data-ext-compare]').click();
      await page.locator('[data-ext-pair="1"]').click();
      await page.getByRole('option', { name: 'Qoder', exact: true }).click();
      await page.locator('[data-ext-side="both"]').click();
      ok(await page.locator('[data-ext-row]').count() === 1 && await alphaToggle.isVisible(),
        'Claude 和 Qoder 的共同技能只出现一次');
      await page.locator('[data-ext-side="right"]').click();
      ok(await page.locator('[data-ext-row]').count() === 1 && await page.locator('[data-ext-row="mcp:filesystem"]').isVisible(),
        '对比可找出仅 Qoder 收录的 MCP');
      await page.locator('[data-ext-compare]').click();
      await page.locator('[data-ext-favorite="skill:alpha"]').click();
      await page.locator('[data-ext-view="starred"]').click();
      ok(await page.locator('[data-ext-row]').count() === 1 && await alphaToggle.isVisible(), '收藏只展示星标扩展');
      await page.locator('[data-ext-row="skill:alpha"] .ext-open').click();
      await page.locator('[data-ext-back]').click();
      ok(await page.locator('[data-ext-view="starred"]').getAttribute('aria-pressed') === 'true' &&
        await alphaToggle.isVisible(), '返回扩展时保留收藏视图');

      // ── [7] 能力矩阵四态 ────────────────────────────────────────
      console.log('\n[7] 能力矩阵四态');
      // 进入 alpha 详情
      await page.goto(`${base}/extensions/skill/alpha`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-ext-matrix]', { timeout: 25000 });

      const rowState = async agentId =>
        await page.getAttribute(`[data-ext-matrix-row="${agentId}"]`, 'data-ext-matrix-state');
      const rowColor = async agentId =>
        await page.evaluate(id => {
          const el = document.querySelector(`[data-ext-matrix-row="${id}"] [data-ext-matrix-label]`);
          return el ? getComputedStyle(el).color : null;
        }, agentId);

      ok((await rowState('claude')) === 'ready', 'alpha · claude = ready（已就位）');
      // gemini 改为 unsupported：官方 skills link 会写 ~/.gemini，违反零写入（2026-11-02 真机 help 也没有技能目录参数）
      ok((await rowState('gemini')) === 'unsupported', 'alpha · gemini = unsupported（无零写入通道）');
      ok((await rowState('codex')) === 'unsupported', 'alpha · codex = unsupported（不支持）');

      const claudeColor = await rowColor('claude');
      const codexColor = await rowColor('codex');
      const okColor = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--tc-status-ok').trim());
      const okRgb = hexToRgb(okColor);
      ok(
        claudeColor !== null && okRgb !== null && claudeColor === `rgb(${okRgb.join(', ')})`,
        'claude（ready）颜色 = --tc-status-ok（绿）',
        claudeColor
      );
      ok(codexColor !== null && codexColor !== claudeColor, 'codex（unsupported）颜色 ≠ 绿色', codexColor);

      // ── [7c] 矩阵列网格几何：真 grid，不随内容漂移 ──────────────
      // 断言三件事：同一 lane 内状态列 left 相同；两条 lane 的同一列
      // 相对 x 相同；组头与组内行左边界一致。另附行高与 nowrap。
      const geom = await page.evaluate(() => {
        const visible = el => !!el && el.getBoundingClientRect().width > 0;
        const rows = [...document.querySelectorAll('[data-ext-matrix-row]')]
          .filter(visible)
          .map(row => {
            const lane = row.closest('[data-ext-matrix-lane]');
            const laneRect = lane.getBoundingClientRect();
            const rect = row.getBoundingClientRect();
            const agent = row.querySelector('[data-ext-matrix-agent]').getBoundingClientRect();
            const channel = row.querySelector('[data-ext-matrix-channel]');
            const status = row.querySelector('[data-ext-matrix-status]');
            return {
              agent: row.getAttribute('data-ext-matrix-row'),
              lane: Number(lane.getAttribute('data-ext-matrix-lane')),
              laneLeft: laneRect.left,
              rowLeft: rect.left,
              rowHeight: rect.height,
              agentOffset: agent.left - laneRect.left,
              channelOffset: channel.getBoundingClientRect().left - laneRect.left,
              statusLeft: status.getBoundingClientRect().left,
              statusOffset: status.getBoundingClientRect().left - laneRect.left,
              channelNowrap: getComputedStyle(channel).whiteSpace === 'nowrap',
              statusNowrap: getComputedStyle(status).whiteSpace === 'nowrap',
            };
          });
        const heads = [...document.querySelectorAll('[data-ext-matrix-group-toggle]')]
          .filter(visible)
          .map(head => {
            const group = head.closest('[data-ext-matrix-group]');
            const rowsEl = group.querySelector('[data-ext-matrix-rows]');
            // 折叠组的 lane 是 display:none，rect 为 0；只量展开的组
            if (!rowsEl || getComputedStyle(rowsEl).display === 'none') return null;
            const rect = head.getBoundingClientRect();
            const lane = group.querySelector('[data-ext-matrix-lane]');
            return {
              left: rect.left,
              height: rect.height,
              laneLeft: lane ? lane.getBoundingClientRect().left : null,
            };
          })
          .filter(Boolean);
        return { rows, heads };
      });

      const near = (a, b) => Math.abs(a - b) < 0.6;
      const uniqueNear = values => {
        const out = [];
        for (const v of values) if (!out.some(u => near(u, v))) out.push(v);
        return out;
      };
      const laneIds = [...new Set(geom.rows.map(r => r.lane))].sort();
      const perLaneStatus = laneIds.map(id =>
        uniqueNear(geom.rows.filter(r => r.lane === id).map(r => r.statusLeft))
      );
      ok(geom.rows.length >= 3, '[7c] 量到足够多的可见行', `rows=${geom.rows.length} lanes=${laneIds.join('/')}`);
      ok(
        laneIds.length === 2,
        '[7c] 1440 宽下确实是两条 lane（xl 断点生效）',
        `lanes=${laneIds.join('/')}`
      );
      ok(
        perLaneStatus.every(u => u.length === 1),
        '[7c] 同一 lane 内所有状态列 getBoundingClientRect().left 相同',
        JSON.stringify(perLaneStatus)
      );
      ok(
        uniqueNear(geom.rows.map(r => r.channelOffset)).length === 1,
        '[7c] 两条 lane 的通道列相对 x 相同（不随「提示词注入」等文案漂移）',
        JSON.stringify(uniqueNear(geom.rows.map(r => r.channelOffset)))
      );
      ok(
        uniqueNear(geom.rows.map(r => r.statusOffset)).length === 1,
        '[7c] 两条 lane 的状态列相对 x 相同',
        JSON.stringify(uniqueNear(geom.rows.map(r => r.statusOffset)))
      );
      ok(
        uniqueNear(geom.rows.map(r => r.agentOffset)).length === 1,
        '[7c] Agent 名列起点一致（行内统一缩进 34px）',
        JSON.stringify(uniqueNear(geom.rows.map(r => r.agentOffset)))
      );
      ok(
        uniqueNear(geom.rows.map(r => r.rowLeft)).length === laneIds.length,
        '[7c] 每行左边界贴 lane 左缘（每个 lane 一个 x）',
        JSON.stringify(uniqueNear(geom.rows.map(r => r.rowLeft)))
      );
      const heights = geom.rows.map(r => r.rowHeight);
      ok(
        Math.max(...heights) - Math.min(...heights) < 1,
        '[7c] 所有行行高一致（状态点基线不抖）',
        `min=${Math.min(...heights)} max=${Math.max(...heights)}`
      );
      ok(
        geom.heads.every(h => h.laneLeft != null && near(h.left, h.laneLeft)),
        '[7c] 组头左边界 = 组内 lane 左边界（组头不额外缩进）',
        JSON.stringify(geom.heads.map(h => [h.left, h.laneLeft]))
      );
      ok(
        geom.heads.every(h => near(h.height, heights[0])),
        '[7c] 组头高度 = 行高（组头与行同一基线）',
        `head=${geom.heads[0]?.height} row=${heights[0]}`
      );
      ok(
        geom.rows.every(r => r.channelNowrap && r.statusNowrap),
        '[7c] 通道 / 状态列 nowrap —— 窄宽下换列宽不换行',
        JSON.stringify(geom.rows.filter(r => !r.channelNowrap || !r.statusNowrap).map(r => r.agent))
      );

      // local-only：只在 codex 的技能
      await page.goto(`${base}/extensions/skill/codexlocal`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-ext-matrix]', { timeout: 25000 });
      ok((await rowState('codex')) === 'local-only', 'codexlocal · codex = local-only（本机已有、不可共享）');
      // 事实标记：codex 目录里确实有它
      ok(
        await page.locator('[data-ext-matrix-row="codex"] [data-ext-matrix-present]').isVisible(),
        'local-only 行也显示「确实已就位」的事实标记'
      );

      // ── [7b] A167：prompt 态的两档新状态 ────────────────────────
      // beta 只在 gemini：claude / workbuddy 是 prompt 态且自己没有这一份
      // ⇒ P3 之后它**真的会送到**，不能再画成「通道已确认（将来）」。
      console.log('\n[7b] A167 注入档');
      await page.goto(`${base}/extensions/skill/beta`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-ext-matrix]', { timeout: 25000 });
      ok((await rowState('gemini')) === 'local-only', 'beta · gemini = local-only（自己有，但送不进去）');
      ok((await rowState('claude')) === 'injected', 'beta · claude = injected（会注入，不是「将来」）');
      ok((await rowState('workbuddy')) === 'injected', 'beta · workbuddy = injected');
      ok(
        (await rowState('qoder')) === 'planned',
        'beta · qoder = planned（flag 态，启动时由 --plugin-dir 挂载）'
      );
      const injectedLabel = await page.locator(
        '[data-ext-matrix-row="claude"] [data-ext-matrix-label]'
      ).innerText();
      ok(injectedLabel.trim() === '会注入', 'injected 的文案是「会注入」', injectedLabel);

      // leaky：正文含 sk-（blocked）且只在 codex ⇒ 对 claude 不注入（不镜像带密钥的正文）
      await page.goto(`${base}/extensions/skill/leaky`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-ext-matrix]', { timeout: 25000 });
      ok((await rowState('claude')) === 'sealed', 'leaky · claude = sealed（含敏感内容，不注入）');

      // ── [8] 删除即离开 ──────────────────────────────────────────
      console.log('\n[8] 删除即离开');
      await page.goto(`${base}/extensions/skill/beta`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-ext-detail]', { timeout: 25000 });
      await page.locator('[data-ext-delete]').first().click();
      await page.waitForSelector('[data-confirm-dialog]', { timeout: 10000 });
      await page.locator('[data-confirm-dialog] button', { hasText: '移除副本' }).click();
      // 删除后的路由跳转是异步的：固定 600ms 在整链高负载时会早于 navigate，
      // 2026-11-11 第三次 verify:ui 就在这里仍停在 /extensions/skill/beta，
      // 单跑却 95/95 绿。改成等 URL 与空态都到位（超时显式判红），不靠 sleep 猜时序。
      let leftDetail = true;
      try {
        await page.waitForURL(/\/extensions$/, { timeout: 15000 });
        await page.locator('[data-ext-list]').waitFor({ state: 'visible', timeout: 15000 });
      } catch {
        leftDetail = false;
      }
      const urlAfter = page.url();
      ok(leftDetail, '删除后确实离开详情页（等待 URL 与扩展库都到位）', urlAfter.replace(base, ''));
      ok(/\/extensions$/.test(urlAfter), '删除后 URL 回到 /extensions', urlAfter.replace(base, ''));
      ok(await page.locator('[data-ext-list]').isVisible() && !(await page.locator('[data-ext-detail]').count()), '列表可见，旧的详情已卸载');
      // 肯定式：列表还在。「空态」必须是因为删掉了那一项，而不是整页崩成空白。
      ok((await page.locator('[data-ext-row]').count()) > 0, '删除后列表仍渲染真实行（空态不是整页崩掉的假象）');

      // ── [9] A168 / P4：差异检测（摘要 / 弹窗 / 批量同步 / 交接）──
      console.log('\n[9] 差异检测（P4）');
      const openDrift = async () => {
        await page.waitForSelector('[data-ext-drift]', { timeout: 25000 });
        if (!(await page.locator('[data-ext-drift-dialog]').isVisible().catch(() => false))) {
          await page.locator('[data-ext-drift-toggle]').click();
        }
        await page.waitForSelector('[data-ext-drift-dialog]', { timeout: 10000 });
      };
      const waitFor = async (check, timeout = 15000) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (check()) return true;
          await new Promise(r => setTimeout(r, 100));
        }
        return check();
      };

      await page.goto(`${base}/extensions`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-ext-panel]', { timeout: 25000 });

      /* 路由顺序：drift 若注册在 :kind/:name 之后，这里会是 400 */
      let dres = await fetch(`${base}/api/extensions/drift`);
      let drep = await json(dres);
      ok(dres.status === 200, 'GET /api/extensions/drift → 200（没被 :kind/:name 抢走）', String(dres.status));
      /* [8] 删掉了 beta 的 OPC 副本，但源文件还在 gemini 目录 ⇒ 差异里应重新出现为「新发现」 */
      ok(
        (drep.counts?.total ?? 0) >= 1,
        '删掉 OPC 副本后，源还在 ⇒ 差异里重新出现',
        JSON.stringify(drep.counts)
      );

      // 外部新装一条（模拟用户在自己客户端里刚装好）
      const deltaDir = path.join(FAKE_HOME, '.codex', 'skills', 'delta');
      fs.mkdirSync(deltaDir, { recursive: true });
      fs.writeFileSync(
        path.join(deltaDir, 'SKILL.md'),
        '---\nname: delta\ndescription: 刚装上的\n---\n\n# delta\n',
        'utf8'
      );

      // 栏头「重新读取」应同时刷新列表与差异（P4 的手动重扫入口）
      await page.locator('[data-ext-refresh]').click();
      await openDrift();
      await page.locator('[data-ext-drift-row="skill:delta"]').waitFor();
      const total = await page.getAttribute('[data-ext-drift]', 'data-ext-drift-total');
      ok(Number(total) >= 2, '差异摘要出现且条数 ≥ 2', total);
      ok(
        (await page.locator('[data-ext-drift-decision-list]').count()) === 0,
        '当前全是可以直接同步，不显示「需要你决定」'
      );
      ok(
        (await page.getAttribute('[data-ext-drift-row="skill:delta"]', 'data-ext-drift-state')) === 'new' &&
          (await page.getAttribute('[data-ext-drift-row="skill:delta"]', 'data-ext-drift-selected')) === '1',
        'delta 显示为「新发现」且默认勾选'
      );
      ok(
        (await page.getAttribute('[data-ext-drift-row="skill:beta"]', 'data-ext-drift-state')) === 'new' &&
          (await page.getAttribute('[data-ext-drift-row="skill:beta"]', 'data-ext-drift-selected')) === '1',
        'beta 也默认勾选'
      );
      ok(
        (await page.locator('[data-ext-drift-apply-selected]').innerText()).includes('同步所选（2）'),
        '底部按钮显示已选数量',
        await page.locator('[data-ext-drift-apply-selected]').innerText()
      );

      // 取消一条，只同步所选的 delta
      await page.locator('[data-ext-drift-check="skill:beta"]').uncheck();
      ok(
        (await page.getAttribute('[data-ext-drift-row="skill:beta"]', 'data-ext-drift-selected')) === '0',
        '取消勾选 beta 后状态变为未选'
      );
      ok(
        (await page.locator('[data-ext-drift-apply-selected]').innerText()).includes('同步所选（1）'),
        '批量按钮随勾选数量更新'
      );
      await page.locator('[data-ext-drift-apply-selected]').click();
      await page.waitForSelector('[data-ext-drift-row="skill:delta"]', { state: 'detached', timeout: 25000 });
      ok(
        (await page.locator('[data-ext-drift-result]').innerText()).includes('已同步 1 条'),
        '只同步了所选的 1 条',
        await page.locator('[data-ext-drift-result]').innerText().catch(() => '')
      );
      ok(
        (await page.getAttribute('[data-ext-drift-row="skill:beta"]', 'data-ext-drift-state')) === 'new' &&
          (await page.getAttribute('[data-ext-drift-row="skill:beta"]', 'data-ext-drift-selected')) === '0',
        '未勾选的 beta 留在清单里，且没有被偷偷重新勾上'
      );
      drep = await json(await fetch(`${base}/api/extensions/drift`));
      ok(
        drep.counts?.new === 1 && drep.entries?.some(e => e.name === 'beta'),
        '服务端差异只剩 beta',
        JSON.stringify(drep.counts)
      );

      // 再全选剩余项并同步，弹窗提示处理完成
      await page.locator('[data-ext-drift-select-all]').click();
      ok(
        (await page.getAttribute('[data-ext-drift-row="skill:beta"]', 'data-ext-drift-selected')) === '1',
        '点击全选后 beta 重新勾选'
      );
      await page.locator('[data-ext-drift-apply-selected]').click();
      await page.waitForSelector('[data-ext-drift-row="skill:beta"]', { state: 'detached', timeout: 25000 });
      ok(
        await page.locator('[data-ext-drift-dialog]').getByText('扩展变化已经处理完了。').isVisible(),
        '清单清空后弹窗给出完成态'
      );
      await page.locator('[data-ext-drift-dialog]').getByRole('button', { name: '完成', exact: true }).click();
      await page.waitForSelector('[data-ext-drift-dialog]', { state: 'detached', timeout: 10000 });
      await page.waitForSelector('[data-ext-drift]', { state: 'detached', timeout: 10000 });
      ok(true, '同步完成后关闭弹窗且摘要消失（不是「应用了但徽章还挂着」）');
      // 应用后列表由 onRefresh 异步重拉，等行真正渲染出来再断言，避免读在刷新前
      await page.waitForSelector('[data-ext-row="skill:delta"]', { state: 'visible', timeout: 25000 });
      ok(await page.locator('[data-ext-row="skill:delta"]').isVisible(), '列表里出现了 delta');

      /* 冲突 + 源消失：都进入「需要你决定」，不给勾选/同步 */
      await fetch(`${base}/api/extensions/skill/alpha`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: '# 我又改了一次\n' }),
      });
      fs.writeFileSync(
        path.join(FAKE_HOME, '.claude', 'skills', 'alpha', 'SKILL.md'),
        '---\nname: alpha\ndescription: alpha 的测试技能\n---\n\n# alpha v9\n',
        'utf8'
      );
      fs.rmSync(path.join(FAKE_HOME, '.codex', 'skills', 'leaky'), { recursive: true, force: true });
      await page.locator('[data-ext-refresh]').click();
      await openDrift();
      ok(
        (await page.getAttribute('[data-ext-drift-row="skill:alpha"]', 'data-ext-drift-state')) === 'conflict',
        'alpha 显示为「有冲突」'
      );
      ok(
        (await page.getAttribute('[data-ext-drift-row="skill:leaky"]', 'data-ext-drift-state')) === 'gone',
        'leaky 未找到来源'
      );
      ok(
        (await page.locator('[data-ext-drift-safe-list]').count()) === 0,
        '没有可直接同步的条目时不渲染同步区'
      );
      ok(
        (await page.locator('[data-ext-drift-decision-list] [data-ext-drift-row]').count()) === 2,
        '冲突与源消失都进入决策区'
      );
      ok(
        (await page.locator('[data-ext-drift-check="skill:alpha"]').count()) === 0 &&
          (await page.locator('[data-ext-drift-check="skill:leaky"]').count()) === 0,
        '决策项没有勾选框'
      );
      ok(
        (await page.locator('[data-ext-drift-apply="skill:alpha"]').count()) === 0 &&
          (await page.locator('[data-ext-drift-apply-selected]').count()) === 0,
        '决策项没有「同步」按钮（不给一键丢掉自己的编辑或删库）'
      );
      ok(
        await page.locator('[data-ext-drift-open="skill:alpha"]').isVisible() &&
          await page.locator('[data-ext-drift-open="skill:leaky"]').isVisible(),
        '冲突与未找到来源都可查看'
      );
      const alphaAfter = await json(await fetch(`${base}/api/extensions/skill/alpha`));
      ok(alphaAfter.item?.body === '# 我又改了一次\n', '本地正文没有被差异检测动过', alphaAfter.item?.body);

      // 交给助理：进入助理会话并自动发送当前清单（拦截 /api/chat，不调用真实模型）
      // 模拟扩展页已打开，磁盘上的旧脚本被下一次构建替换，旧地址回退到 HTML。
      const missingScripts = [];
      const replacedAssets = async route => {
        missingScripts.push(new URL(route.request().url()).pathname);
        await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Clab</title>' });
      };
      await page.route('**/assets/ChatPage-*.js', replacedAssets);
      const handoffRequests = [];
      await page.route('**/api/chat', async route => {
        const body = route.request().postDataJSON();
        handoffRequests.push(body);
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: '验证拦截：不调用真实模型' }),
        });
      });
      await page.locator('[data-ext-drift-handoff]').click();
      await page.waitForSelector('[data-ext-drift-dialog]', { state: 'detached', timeout: 10000 });
      ok(
        (await page.evaluate(() => location.pathname)) === '/chat/clab-personal-assistant',
        '交给助理后进入「我的助理」会话',
        await page.evaluate(() => location.pathname)
      );
      const gotHandoff = await waitFor(() => handoffRequests.length > 0, 20000);
      await page.unroute('**/assets/ChatPage-*.js', replacedAssets);
      ok(missingScripts.length === 0 && await page.locator('[data-chat-composer]').isVisible(),
        '已打开的扩展页在构建更新后仍能直接进入助理，不请求已失效的聊天脚本', missingScripts.join(', '));
      ok(gotHandoff, '助理空闲时自动发送交接提示词');
      const handoffBody = handoffRequests[0] ?? {};
      ok(handoffBody.sessionId === 'clab-personal-assistant', '发送目标就是助理会话', String(handoffBody.sessionId));
      ok(
        typeof handoffBody.message === 'string' &&
          handoffBody.message.includes('请帮我处理 Clab 的扩展变化') &&
          handoffBody.message.includes('需要判断的变化') &&
          handoffBody.message.includes('alpha') &&
          handoffBody.message.includes('leaky') &&
          handoffBody.message.includes('不要覆盖本地编辑或删除条目'),
        '交接提示词包含当前清单与冲突/删除边界',
        String(handoffBody.message).slice(0, 120)
      );
      await page.waitForTimeout(800);
      ok(handoffRequests.length === 1, '交接发送失败后不会自动无限重试', `requests=${handoffRequests.length}`);
      await page.unroute('**/api/chat');

      // 助理正在运行：先占住一轮，再交接；必须等这一轮结束才发，不打断当前回答
      const busyRequests = [];
      let releaseBusy;
      const busyHeld = new Promise(resolve => { releaseBusy = resolve; });
      let holdNext = true;
      await page.route('**/api/chat', async route => {
        const body = route.request().postDataJSON();
        busyRequests.push(body);
        if (holdNext) {
          holdNext = false;
          await busyHeld;
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: '验证拦截：不调用真实模型' }),
          }).catch(() => {});
          return;
        }
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: '验证拦截：不调用真实模型' }),
        });
      });
      const composer = page.locator('t-chat-sender textarea').first();
      await composer.waitFor({ state: 'visible', timeout: 20000 });
      await composer.fill('先占住助理这一轮');
      await composer.press('Enter');
      ok(await waitFor(() => busyRequests.length === 1, 15000), '助理有一轮正在运行（拦截请求保持挂起）', `requests=${busyRequests.length}`);
      await page.getByRole('button', { name: '扩展', exact: true }).click();
      await page.waitForSelector('[data-ext-panel]', { timeout: 20000 });
      await openDrift();
      await page.locator('[data-ext-drift-handoff]').click();
      await page.waitForSelector('[data-ext-drift-dialog]', { state: 'detached', timeout: 10000 });
      await page.waitForTimeout(800);
      ok(
        busyRequests.length === 1 &&
          (await page.evaluate(() => location.pathname)) === '/chat/clab-personal-assistant',
        '助理运行中不立即发送交接（不打断当前回答）',
        `requests=${busyRequests.length} path=${await page.evaluate(() => location.pathname)}`
      );
      releaseBusy();
      ok(await waitFor(() => busyRequests.length >= 2, 20000), '当前回答结束后才自动发送交接提示词', `requests=${busyRequests.length}`);
      ok(
        typeof busyRequests[1]?.message === 'string' &&
          busyRequests[1].message.includes('请帮我处理 Clab 的扩展变化'),
        '延迟发送的仍是交接提示词'
      );
      await page.unroute('**/api/chat');

      // 刷新页面：尚未发出的交接内容只活在当前页面内存里，刷新后不应自动重发
      const reloadRequests = [];
      let releaseReload;
      const reloadHeld = new Promise(resolve => { releaseReload = resolve; });
      let holdReload = true;
      await page.route('**/api/chat', async route => {
        const body = route.request().postDataJSON();
        reloadRequests.push(body);
        if (holdReload) {
          holdReload = false;
          await reloadHeld;
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: '验证拦截：不调用真实模型' }),
          }).catch(() => {});
          return;
        }
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: '验证拦截：不调用真实模型' }),
        });
      });
      const composer2 = page.locator('t-chat-sender textarea').first();
      await composer2.waitFor({ state: 'visible', timeout: 20000 });
      await composer2.fill('再占住助理一轮');
      await composer2.press('Enter');
      ok(await waitFor(() => reloadRequests.length === 1, 15000), '助理再次进入运行中', `requests=${reloadRequests.length}`);
      await page.getByRole('button', { name: '扩展', exact: true }).click();
      await page.waitForSelector('[data-ext-panel]', { timeout: 20000 });
      await openDrift();
      await page.locator('[data-ext-drift-handoff]').click();
      await page.waitForSelector('[data-ext-drift-dialog]', { state: 'detached', timeout: 10000 });
      await page.waitForTimeout(500);
      ok(reloadRequests.length === 1, '刷新前交接仍在等待', `requests=${reloadRequests.length}`);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1200);
      ok(reloadRequests.length === 1, '刷新后不重发未发送的交接内容', `requests=${reloadRequests.length}`);
      releaseReload();
      await page.unroute('**/api/chat');

      await page.goto(base + '/extensions');
      await openDrift();
      const reviewDialog = page.locator('[data-ext-drift-dialog]');
      const staleRow = reviewDialog.locator('[data-ext-drift-row="skill:leaky"]');
      ok((await staleRow.innerText()).includes('Codex') && (await staleRow.innerText()).includes('未找到来源') &&
        !(await reviewDialog.getByRole('button', { name: '完成', exact: true }).count()), '展示原来源，尚有未处理项时不显示完成');
      await reviewDialog.getByRole('button', { name: '稍后处理' }).click();
      await openDrift();
      ok(!await reviewDialog.locator('[data-ext-drift-remove="skill:alpha"]').count(), '冲突不能直接移除');
      await reviewDialog.locator('[data-ext-drift-keep="skill:alpha"]').click();
      await reviewDialog.locator('[data-ext-drift-row="skill:alpha"]').waitFor({ state: 'detached' });
      await page.reload();
      await openDrift();
      ok((await page.getAttribute('[data-ext-drift]', 'data-ext-drift-total')) === '1', '保留副本后刷新只剩未处理项');
      await staleRow.locator('[data-ext-drift-remove]').click();
      await page.getByRole('button', { name: '取消', exact: true }).last().click();
      ok(await staleRow.isVisible(), '取消确认后未移除');
      await staleRow.locator('[data-ext-drift-remove]').click();
      await page.getByRole('button', { name: '确认移除', exact: true }).click();
      await staleRow.waitFor({ state: 'detached' });
      await reviewDialog.getByRole('button', { name: '完成', exact: true }).click();
      await page.reload();
      await page.waitForSelector('[data-ext-row="skill:alpha"]');
      const finalDrift = await json(await fetch(base + '/api/extensions/drift'));
      ok(!finalDrift.counts.total && !await page.locator('[data-ext-drift]').count() &&
        (await fetch(base + '/api/extensions/skill/leaky')).status === 404, '确认后副本移除，重开页面仍无待处理项');

      console.log('\n[10] 对比来源与原生技能同步');
      const targetDir = path.join(FAKE_HOME, '.zcode/skills');
      const nativePath = name => path.join(targetDir, name);
      writeSkill('.zcode/skills', 'z-only', 'ZCode only');
      for (const name of ['manual-link', 'parallel', 'existing', 'collision', 'stale', 'shared']) {
        writeSkill('.codex/skills', name, name);
      }
      writeSkill('.codex/skills', 'private-test', FAKE_SECRET);
      await fetch(base + '/api/extensions/import', { method: 'POST' });
      const before = await json(await fetch(base + '/api/extensions'));
      const link = (name, to = 'zcode', from = 'codex') => {
        const sourceHash = before.items.find(it => it.name === name)?.sources.find(s => s.agentId === from)?.contentHash;
        return fetch(base + '/api/extensions/skill/' + encodeURIComponent(name) + '/link', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ from, to, sourceHash: sourceHash ?? 'unknown' }),
        });
      };
      await page.goto(base + '/extensions');
      await page.locator('[data-ext-sources]').click();
      await page.locator('[data-ext-agent="codex"]').click();
      await page.locator('[data-ext-compare]').click();
      const peer = page.locator('[data-ext-pair="1"]');
      if (!(await peer.innerText()).includes('ZCode')) {
        await peer.click();
        await page.getByRole('option', { name: 'ZCode', exact: true }).click();
      }
      const row = page.locator('[data-ext-row="skill:manual-link"]');
      ok(!await page.locator('[data-ext-row="skill:private-test"] [data-ext-sync]').count(), '敏感技能不展示同步操作');
      await row.locator('[data-ext-sync="zcode"]').click();
      await row.waitFor({ state: 'detached' });
      await page.locator('[data-ext-side="both"]').click();
      await row.waitFor();
      ok(!await row.locator('[data-ext-sync]').count(), '同步后移动到共同拥有，不能重复点同步');
      ok(fs.realpathSync.native(nativePath('manual-link')) === fs.realpathSync.native(path.join(FAKE_HOME, '.codex/skills/manual-link')),
        '两个入口确实指向相同的技能目录');
      const replies = await Promise.all([link('parallel'), link('parallel')]);
      const outcomes = await Promise.all(replies.map(async r => (await r.json()).outcome));
      ok(outcomes.sort().join(',') === 'linked,present', '并发同步只创建一次，其余请求复用已有入口');
      writeSkill('.zcode/skills', 'existing', 'existing');
      ok((await (await link('existing')).json()).outcome === 'present' && !fs.lstatSync(nativePath('existing')).isSymbolicLink(),
        '刚刚手动安装的相同技能只补登记');
      const original = writeSkill('.zcode/skills', 'collision', 'do not replace');
      ok((await link('collision')).status === 409 && fs.readFileSync(path.join(nativePath('collision'), 'SKILL.md'), 'utf8') === original,
        '同名异版不覆盖');
      writeSkill('.codex/skills', 'stale', 'changed after import');
      ok((await link('stale')).status === 409 && !fs.existsSync(nativePath('stale')), '导入后来源变更要求先审阅');
      writeSkill('.agents/skills', 'shared', 'shared');
      ok((await (await link('shared')).json()).outcome === 'shared' && !fs.existsSync(nativePath('shared')),
        '共享目录已提供的技能不会再创建链接');
      ok((await link('private-test')).status === 409 && (await link('../outside')).status === 409 &&
        (await link('manual-link', 'agents')).status === 409, '服务端拒绝敏感技能、路径和共享目录目标');
      await fetch(base + '/api/extensions/import', { method: 'POST' });
      const refreshed = await json(await fetch(base + '/api/extensions/skill/manual-link'));
      ok(refreshed.sources.map(s => s.agentId).sort().join() === 'codex,zcode' &&
        refreshed.targets.some(t => t.agentId === 'zcode' && t.present), '重新导入后来源不重复，矩阵也标记目标已有');

      console.log('\n[11] 批量同步只处理所选，跳过冲突并复用已有技能');
      const names = Array.from({ length: 36 }, (_, i) => 'batch-' + String(i).padStart(2, '0'));
      for (const name of names) writeSkill('.codex/skills', name, name);
      writeSkill('.codex/skills', 'batch-private', FAKE_SECRET);
      writeSkill('.codex/skills', 'not-filtered', 'outside');
      fs.mkdirSync(path.join(FAKE_HOME, '.qwen'), { recursive: true });
      await fetch(base + '/api/extensions/import', { method: 'POST' });
      const inventory = await json(await fetch(base + '/api/extensions'));
      const readSample = () => fetch(base + '/api/extensions/skill/' + names[6]).then(json);
      const originalTargets = (await readSample()).targets;
      const requestEntries = names.map(name => ({
        name, sourceHash: inventory.items.find(it => it.name === name).sources[0].contentHash,
      }));
      const batchLink = (from, to, entries) => fetch(base + '/api/extensions/skills/link', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ from, to, entries }),
      });
      await page.goto(base + '/extensions');
      await page.locator('[data-ext-sources]').click();
      await page.locator('[data-ext-agent="codex"]').click();
      await page.locator('[data-ext-compare]').click();
      if (!(await peer.innerText()).includes('ZCode')) {
        await peer.click();
        await page.getByRole('option', { name: 'ZCode', exact: true }).click();
      }
      await page.locator('[data-ext-search]').fill('batch-');
      await page.locator('[data-ext-batch=zcode]').click();
      const dialog = page.locator('[data-ext-batch-dialog]');
      await dialog.waitFor();
      ok(await dialog.locator('[data-ext-batch-choice]:checked').count() === names.length,
        '默认全选筛选结果里的独立技能，排除敏感项');
      const all = dialog.locator('[data-ext-batch-all]');
      const submit = dialog.locator('[data-ext-batch-submit]');
      await all.click();
      ok(await submit.isDisabled(), '清空勾选后不能提交');
      await all.click();
      await dialog.locator('[data-ext-batch-choice="batch-00"]').uncheck();
      // 模拟对话框打开后用户自行安装、改动文件，及已有路径被其他程序占用。
      writeSkill('.zcode/skills', names[1], names[1]);
      const different = writeSkill('.zcode/skills', names[2], 'preserve-this-version');
      writeSkill('.agents/skills', names[3], names[3]);
      writeSkill('.codex/skills', names[4], 'modified');
      fs.writeFileSync(nativePath(names[5]), 'keep');
      const response = page.waitForResponse(r => r.url().endsWith('/api/extensions/skills/link'));
      await submit.click();
      const report = (await (await response).json()).results;
      await dialog.locator('[data-ext-batch-result]').waitFor();
      ok(await dialog.locator('[data-assistant-handoff="skills"]').isVisible(), '同步冲突可交给助理排查');
      ok(report.length === 35 && report.filter(r => r.outcome === 'linked').length === 30 &&
        (await dialog.innerText()).includes('新增 30 项，复用 2 项，跳过 3 项'), '混合结果逐项处理并列明数量');
      ok([names[0], names[3], names[4], 'batch-private', 'not-filtered'].every(n => !fs.existsSync(nativePath(n))) &&
        !fs.lstatSync(nativePath(names[1])).isSymbolicLink() && fs.readFileSync(nativePath(names[5]), 'utf8') === 'keep' &&
        fs.readFileSync(path.join(nativePath(names[2]), 'SKILL.md'), 'utf8') === different,
        '已取消、共享、来源已变、敏感和筛选外的技能不写入，原文件与不同版本原样保留');
      ok(names.slice(6).every(n => fs.realpathSync.native(nativePath(n)) ===
        fs.realpathSync.native(path.join(FAKE_HOME, '.codex/skills', n))), '30 个入口共用源文件');
      const updatedTargets = (await readSample()).targets;
      ok(updatedTargets.some(t => t.agentId === 'zcode' && t.present) &&
        originalTargets.every(t => t.agentId === 'zcode' ||
          updatedTargets.some(u => u.agentId === t.agentId && u.checkedAt === t.checkedAt)),
        '只更新本次目标的检查记录，其他助手不被改写');
      await dialog.locator('[data-ext-batch-done]').click();
      await page.locator('[data-ext-row="skill:batch-06"]').waitFor({ state: 'detached' });
      await page.locator('[data-ext-side=both]').click();
      ok(await page.locator('[data-ext-batch]').count() === 0, '共同拥有不显示批量操作');
      const subset = requestEntries.slice(6);
      const repeat = await json(await batchLink('codex', 'zcode', [...subset, ...subset]));
      ok(repeat.results.length === subset.length && repeat.results.every(r => r.outcome === 'present'),
        '重复条目合并，整批重试没有新链接');
      ok((await readSample()).targets.find(t => t.agentId === 'zcode').checkedAt ===
        updatedTargets.find(t => t.agentId === 'zcode').checkedAt, '整批重试不改写已登记的相同来源');
      const safe = await json(await batchLink('codex', 'zcode', [
        requestEntries[0], { name: names[0], sourceHash: 'outdated' }, { name: '../outside', sourceHash: 'x' },
      ]));
      ok(safe.results.length === 2 && safe.results.every(r => r.outcome === 'conflict') && !fs.existsSync(nativePath(names[0])),
        '同名不同指纹、非法路径均不写入');
      const race = await Promise.all([1, 2].map(async () => json(await batchLink('zcode', 'claude', subset))));
      ok(race.flatMap(r => r.results).filter(r => r.outcome === 'linked').length === subset.length &&
        race.flatMap(r => r.results).filter(r => r.outcome === 'present').length === subset.length,
        'ZCode 到 Claude 两批并发请求仅创建一套入口');
      await peer.click();
      await page.getByRole('option', { name: 'Qwen', exact: true }).click();
      await page.locator('[data-ext-side=left]').click();
      await page.locator('[data-ext-batch=qwen]').click();
      await dialog.locator('[data-ext-batch-submit]').click();
      await dialog.locator('[data-ext-batch-result]').waitFor();
      ok(fs.existsSync(path.join(FAKE_HOME, '.qwen/skills', names[0], 'SKILL.md')) &&
        !fs.existsSync(path.join(FAKE_HOME, '.qwen/skills', names[3])), '零技能助手也能接收，跳过已在共享目录的技能');
      await dialog.locator('[data-ext-batch-done]').click();
      await fetch(base + '/api/extensions/import', { method: 'POST' });
      const merged = await json(await fetch(base + '/api/extensions/skill/' + names[6]));
      ok(merged.sources.map(s => s.agentId).sort().join() === 'claude,codex,qwen,zcode',
        '多助手重复导入仍为一个条目，每个来源只有一条记录');

      console.log('\n[12] 本机版本、原生卸载和恢复');
      const fileAt = (agent, name) => path.join(FAKE_HOME, '.' + agent, 'skills', name, 'SKILL.md');
      for (const agent of ['codex', 'zcode', 'claude']) {
        const version = agent === 'codex' ? '1.10.0' : '1.9.0';
        const raw = writeSkill('.' + agent + '/skills', 'release-demo', version);
        fs.writeFileSync(fileAt(agent, 'release-demo'), raw.replace('description:', 'version: ' + version + '\ndescription:'));
        writeSkill('.' + agent + '/skills', 'unknown-demo', agent);
      }
      const old = fileAt('zcode', 'release-demo');
      const latest = fileAt('codex', 'release-demo');
      await fetch(base + '/api/extensions/import', { method: 'POST' });
      const installs = async () => (await json(await fetch(base + '/api/extensions/installs'))).installs;
      const manage = (action, body) => fetch(base + '/api/extensions/installs/' + action, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-clab-skill-management': '1' },
        body: JSON.stringify(body),
      });
      const rows = await installs();
      const itemToken = (agent, name) => rows.find(s => s.agentId === agent && s.name === name).token;
      await page.goto(base + '/extensions');
      await page.locator('[data-ext-updates]').click();
      const manager = page.locator('[data-ext-manager]');
      const updateAll = manager.locator('[data-ext-update-all]');
      await updateAll.waitFor();
      ok((await updateAll.innerText()).includes('2 项'), '1.10 高于 1.9，无版本差异不自动更新');
      ok(!await manager.locator('[data-ext-install=codex]').filter({ hasText: 'release-demo' }).count(), '新版本不提供降级入口');
      const downgrade = await json(await manage('update', { entries: [{
        source: itemToken('zcode', 'release-demo'), target: itemToken('codex', 'release-demo'),
      }] }));
      ok(downgrade.results[0].error && !fs.lstatSync(path.dirname(latest)).isSymbolicLink(), '服务端同样拦截降级');
      await updateAll.click();
      await manager.locator('[data-ext-action-report]').waitFor();
      ok(fs.realpathSync.native(old) === fs.realpathSync.native(latest) &&
        fs.realpathSync.native(fileAt('claude', 'release-demo')) === fs.realpathSync.native(latest) &&
        !fs.lstatSync(path.dirname(fileAt('zcode', 'unknown-demo'))).isSymbolicLink(),
        '一键更新只处理明确较旧的两份，保留未标版本的独立目录');
      const backups = await manager.locator('details').allTextContents();
      ok(backups.length === 2 && backups.every(s => fs.readFileSync(path.join(s.replace('查看备份位置', ''), 'SKILL.md'), 'utf8').includes('1.9.0')),
        '两份原始目录可在独立备份中读取');
      const staleUninstall = await json(await manage('uninstall', { entries: [{ target: itemToken('zcode', 'release-demo') }] }));
      ok(staleUninstall.results[0].error && fs.existsSync(old), '不能用旧快照卸载已更新的入口');
      await manager.locator('[data-ext-manage-done]').click();
      await page.goto(base + '/extensions/skill/release-demo');
      await page.locator('[data-ext-manage-skill]').click();
      const uninstall = manager.locator('[data-ext-uninstall=zcode]');
      await uninstall.waitFor();
      ok(!await manager.locator('[data-ext-uninstall=codex]').count(), '阻止移走仍被其他助手使用的原目录');
      await uninstall.click();
      await manager.locator('[data-ext-confirm-uninstall]').click();
      await manager.locator('[data-ext-undo]').waitFor();
      ok(!fs.existsSync(old) && fs.existsSync(latest) && fs.existsSync(fileAt('claude', 'release-demo')) &&
        (await fetch(base + '/api/extensions/skill/release-demo')).ok, '卸载链接保留原目录、其他助手与 Clab 副本');
      await manager.locator('[data-ext-undo]').click();
      await manager.locator('[data-ext-undo]').waitFor({ state: 'detached' });
      ok(fs.realpathSync.native(old) === fs.realpathSync.native(latest), '撤销后恢复同一入口');
      await manager.locator('[data-ext-manage-done]').click();
      const removeOriginal = async () => (await json(await manage('uninstall', {
        entries: [{ target: (await installs()).find(s => s.agentId === 'zcode' && s.name === 'unknown-demo').token }],
      }))).results[0];
      const originalFile = fileAt('zcode', 'unknown-demo');
      const removed = await removeOriginal();
      ok(!fs.existsSync(originalFile) && fs.existsSync(path.join(removed.backup, 'SKILL.md')) &&
        (await manage('undo', { undo: removed.undo })).ok && fs.existsSync(originalFile), '卸载独立目录并撤销');
      const removedAgain = await removeOriginal();
      const reinstalled = writeSkill('.zcode/skills', 'unknown-demo', 'new install');
      ok((await manage('undo', { undo: removedAgain.undo })).status === 409 &&
        fs.readFileSync(originalFile, 'utf8') === reinstalled, '重新安装后撤销不会覆盖新文件');
      ok((await fetch(base + '/api/extensions/installs/uninstall', { method: 'POST' })).status === 403,
        '拒绝缺少本机管理请求头的操作');
    } finally {
      await browser.close();
    }
  }
} finally {
  killTree(child);
}

console.log(`\nA164 结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) {
  console.log('失败项：\n  - ' + failures.join('\n  - '));
  process.exit(1);
}
