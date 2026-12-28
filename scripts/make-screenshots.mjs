/**
 * Render the built Clab UI with a fresh profile, an offline origin and invented data.
 * npm run screenshots                    → PNGs for the README
 * npm run screenshots -- --motion         → also export website clips + README GIF (FFmpeg)
 * npm run screenshots -- --motion team    → regenerate one scene
 */
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';
import { tsImport } from 'tsx/esm/api';
import { resolveChromePath } from './lib/chrome.mjs';
import { now, response, groupReply, orderHistory, continuation } from './fixtures/product-demo.mjs';

const dist = resolve(process.env.CLAB_VERIFY_DIST || 'dist');
const docs = resolve('docs/screenshots');
const assets = resolve('website/assets');
const args = process.argv.slice(2);
const animate = args.includes('--motion');
const preview = args.includes('--preview');
const requested = args.filter(arg => !arg.startsWith('--'));
const debug = resolve('.render-check/product');
const origin = 'https://clab.test';
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png',
  '.webp': 'image/webp', '.woff2': 'font/woff2' };
const png = { contacts: '01-contacts', inbox: '02-chat', team: '03-group', settings: '04-settings' };

async function serve(route) {
  const url = new URL(route.request().url());
  if (url.origin !== origin) return route.abort();
  if (url.pathname === '/api/group-chat') return route.fulfill({contentType: 'text/event-stream', body: groupReply()});
  if (url.pathname.startsWith('/api/')) return route.fulfill({ json: response(url) });
  const file = resolve(dist, '.' + decodeURIComponent(url.pathname));
  if (!file.startsWith(dist + sep)) return route.abort();
  const ext = extname(file);
  const body = await readFile(ext ? file : join(dist, 'index.html')).catch(() => null);
  if (!body) return route.fulfill({ status: 404 });
  return route.fulfill({ contentType: mime[ext || '.html'] || 'application/octet-stream', body });
}

function ffmpeg(...params) {
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-y', '-filter_threads', '3', ...params], { stdio: 'inherit' });
}

// The frames are Chromium screenshots. Only the pointer is drawn by the recorder,
// so mouse gestures are visible in headless mode, including over native popovers.
async function capture(name, path, run) {
  const mobile = name === 'remote';
  const theme = name === 'group' ? 'dark' : 'light';
  const viewport = mobile ? {width: 420, height: 750} : {width: 1152, height: 816};
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2, locale: 'zh-CN',
    colorScheme: theme, serviceWorkers: 'block' });
  const folder = await mkdtemp(join(tmpdir(), 'clab-showcase-'));
  const frames = [];
  const page = await ctx.newPage();
  const problems = [];
  page.on('pageerror', error => problems.push(error.message));
  page.setDefaultTimeout(4300);
  await ctx.route('**/*', serve);
  await ctx.addInitScript(({theme, now, mobile, ticking}) => {
    localStorage.setItem('theme', theme);
    if (mobile) window.__CLAB_REMOTE_CHAT__ = true;
    const RealDate = Date;
    const start = performance.now();
    const time = () => ticking ? now + Math.floor(performance.now() - start) : now;
    window.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [time()])); }
      static now() { return time(); }
    };
  }, {theme, now, mobile, ticking: name === 'switch'});
  const stem = join(assets, 'product-' + name);
  const recording = animate && !preview && name !== 'settings';
  const wait = ms => page.waitForTimeout(ms);
  const snap = () => page.screenshot({ animations: 'disabled', caret: 'hide' });
  let last;
  async function frame(seconds) {
    if (!recording) return;
    const file = String(frames.length) + '.png';
    await writeFile(join(folder, file), await snap());
    frames.push("file '" + file + "'\nduration " + seconds);
  }
  async function hold(duration = 1.15) {
    await wait(180);
    // These offline sessions have no interrupted work or missing model catalogs.
    if (await page.locator('[data-team-recovery]').count() ||
        await page.getByText('重新读取模型', { exact: true }).count()) {
      throw Error('Unexpected group recovery or model error in ' + name);
    }
    await frame(duration);
  }
  async function poster(key = name) {
    await wait(300);
    await page.evaluate(() => document.querySelector('[data-recorder]')?.hidePopover());
    const image = await snap();
    if (preview) return writeFile(join(debug, key + '.png'), image);
    if (png[key]) await writeFile(join(docs, png[key] + '.png'), image);
    if (animate && key !== 'settings') {
      const file = join(folder, key + '.png');
      await writeFile(file, image);
      ffmpeg('-i', file, '-c:v', 'libwebp', '-lossless', '1', '-compression_level', '4',
        join(assets, 'product-' + key + '.webp'));
    }
  }
  async function move(locator, pressed = false) {
    await locator.waitFor();
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.boundingBox();
    const x = box.x + Math.min(100, box.width / 2), y = box.y + box.height / 2;
    if (!recording) return page.mouse.move(x, y);
    const [sx, sy] = last || [viewport.width * .62, viewport.height * .7];
    const length = Math.hypot(sx - x, sy - y);
    const count = Math.min(12, Math.max(5, Math.ceil(length / 54)));
    for (let i = 1; i <= count; i++) {
      const t = (1 - Math.cos(i / count * Math.PI)) / 2;
      const mx = sx + (x - sx) * t, my = sy + (y - sy) * t;
      await page.mouse.move(mx, my);
      await page.evaluate(({mx, my, pressed}) => {
        const cursor = document.querySelector('[data-recorder]');
        cursor.showPopover();
        cursor.style.translate = (mx - 10) + 'px ' + (my - 10) + 'px';
        cursor.style.background = pressed ? '#853dba48' : 'transparent';
      }, {mx, my, pressed: pressed && i === count});
      await frame(i === count ? .16 : .04);
    }
    last = [x, y];
  }
  async function click(locator, button = 'left') {
    await move(locator, true);
    await locator.click({ button });
    await page.evaluate(() => {
      const cursor = document.querySelector('[data-recorder]');
      if (cursor) cursor.style.background = 'transparent';
    });
    await wait(220);
  }
  async function write(input, value) {
    const before = await input.inputValue();
    const chars = Array.from(value);
    const stride = recording ? Math.max(1, Math.ceil(chars.length / 12)) : chars.length;
    for (let i = 0; i < chars.length; i += stride) {
      await input.fill(before + chars.slice(0, i + stride).join(''));
      if (i + stride < chars.length) await frame(.08);
    }
  }
  try {
    await page.goto(origin + path, { waitUntil: 'networkidle', timeout: 15000 });
    await page.evaluate(() => document.fonts.ready);
    // The sidebar only shows a preview once the conversation has been opened.
    if (path.startsWith('/chat/') && name !== 'contacts') {
      const current = path.slice('/chat/'.length);
      const rows = page.locator('[data-conversation-item]');
      await rows.first().waitFor();
      const ids = await rows.evaluateAll(nodes => nodes.map(node => node.dataset.conversationItem));
      for (const id of [...ids.filter(id => id !== current), current]) {
        await page.locator('[data-conversation-item="' + id + '"] > [role="button"]').click();
        await page.locator('[data-message-id^="' + id + '-"]').first().waitFor();
      }
      await page.mouse.move(5, 5);
    }
    await wait(480);
    if (recording) await page.evaluate(() => {
      const pointer = document.createElement('div');
      pointer.popover = 'manual';
      pointer.dataset.recorder = '';
      pointer.style.cssText = 'position:fixed;inset:0 auto auto 0;pointer-events:none;width:28px;height:28px;border:0;border-radius:50%;padding:0;margin:0;overflow:visible;background:transparent';
      pointer.innerHTML = '<svg width="32" height="34" viewBox="0 0 32 34" style="filter:drop-shadow(0 1px 1px #0005)"><path stroke="white" stroke-width="1.5" stroke-linejoin="round" fill="#231a2b" d="M10 10L11 29L16 24L20 32L24 30L20 22L27 22Z"/></svg>';
      document.body.append(pointer);
    });
    await run({ page, click, hold, poster, move, write,
      input: page.locator('t-chat-sender textarea').first(),
      button: (name, root = page) => root.getByRole('button', { name, exact: true }),
    });
    if (problems.length) throw Error(problems.join('\n'));
    if (recording) {
      // Encoding only needs the captured frames. Release the app renderer first.
      await page.close();
      await writeFile(join(folder, 'list.txt'), frames.join('\n') + "\nfile '" + (frames.length - 1) + ".png'\n");
      ffmpeg('-f', 'concat', '-safe', '0', '-threads', '2', '-i', join(folder, 'list.txt'),
        '-vf', 'fps=25,scale=' + (mobile ? '840' : '1920') + ':-2:flags=lanczos',
        '-c:v', 'libx264', '-threads', '3', '-preset', 'fast', '-rc-lookahead', '10', '-crf', '15', '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart', '-an', stem + '.mp4');
      if (name === 'team') {
        ffmpeg('-i', stem + '.mp4', '-filter_complex_threads', '2', '-filter_complex',
          'fps=12.5,scale=1440:-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle',
          '-loop', '0', join(docs, 'clab-team.gif'));
      }
    }
    console.log('Rendered', name, frames.length);
  } catch (error) {
    if (!page.isClosed()) await page.screenshot({path: join(debug, name + '-error.png')}).catch(() => {});
    const body = page.isClosed() ? '' : await page.locator('body').innerText().catch(() => '');
    console.error(name, error.message, problems, body.slice(-330));
    process.exitCode = 1;
  } finally {
    await ctx.close();
    await rm(folder, { recursive: true, force: true });
  }
}

const scenes = {
  team: ['/chat/s-group', async ({ page, input, button, hold, poster, click, write }) => {
    await input.waitFor();
    await poster();
    await hold(1.7);
    await input.fill('@');
    await hold(.75);
    const menu = page.locator('[data-composer-mentions]');
    await click(page.getByRole('option', { name: 'Codex', exact: true }));
    await hold(.55);
    await write(input, '@');
    await hold(.8);
    await click(button('选择 Claude Code 的模型', menu));
    await hold(1);
    await poster('members');
    await click(button('Claude Opus 4.6', menu));
    await hold(1.25);
    await write(input, '各写一版升级通知，控制在 60 字以内。');
    await hold(1.25);
    await input.press('Enter');
    await page.locator('[data-msg-list]').getByText(/20:30 恢复导出/).last().waitFor();
    await menu.waitFor({state:'hidden'});
    await page.mouse.move(5, 5);
    await page.evaluate(() => document.querySelector('[data-recorder]')?.hidePopover());
    await hold(2.8);
  }],
  inbox: ['/chat/s-direct', async ({ page, click, hold, poster }) => {
    const session = id => page.locator('[data-conversation-item="' + id + '"] > [role="button"]');
    await page.locator('#msg-s-direct-1').waitFor();
    await poster();
    await hold(1.85);
    await click(session('s-verify'));
    await page.locator('#msg-s-verify-1').waitFor();
    await hold(1.65);
    await click(session('s-group'));
    await page.locator('#msg-s-group-3').waitFor();
    await hold(1.8);
    await click(session('s-direct'));
    await hold(1.3);
  }],
  group: ['/chat/s-group', async ({ page, click, hold, poster, button }) => {
    await hold(.85);
    await click(button('智能体协作'));
    const dialog = page.getByRole('dialog', { name: '智能体协作' });
    await button('Codex 的本群默认模型', dialog).waitFor();
    await dialog.getByRole('region', { name: '协作指令' }).filter({ hasNotText: '未设置' }).waitFor();
    await hold(.8);
    await click(dialog.locator('[data-orchestration-menu]'));
    await hold(1.55);
    await poster('modes');
    await click(dialog.getByRole('option').filter({hasText: '自动协作'}));
    await hold(1);
    const verify = dialog.locator('[data-group-verification]');
    await click(verify);
    await dialog.locator('[data-group-verification][aria-checked="true"]').waitFor();
    await hold(1.1);
    await poster();
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    await hold(1.6);
  }],
  trace: ['/chat/s-direct', async ({page, input, hold, click, poster}) => {
    const options = page.locator('[data-composer-actions]').getByRole('option');
    await hold(1.25);
    await input.fill('/');
    await hold(1.3);
    await click(options.filter({hasText: '提示词模板'}));
    await page.getByRole('textbox', { name: '搜索模板' }).waitFor();
    await hold(2.1);
    await poster();
    await click(options.filter({hasText: '周报'}));
    await hold(2.2);
  }],
  switch: ['/chat/s-orders', async ({ page, input, click, hold, poster, write }) => {
    // Use the same summary builder as the handoff route. Agent replies stay offline.
    const { historySummary } = await tsImport('../server/history.ts', import.meta.url);
    const history = [...orderHistory];
    const sessionId = history[0].session_id;
    const trigger = page.locator('[data-chat-agent-switch]');
    await trigger.filter({ hasText: 'ZCode' }).waitFor();
    await hold(2.8);
    for (const { agentId, question, answer } of continuation) {
      const previous = history.at(-1);
      const handoffSummary = historySummary(history);
      await page.route(origin + '/api/sessions/' + sessionId + '/handoff', async route => {
        const { expectedAgentId, targetAgentId } = route.request().postDataJSON();
        if (expectedAgentId !== previous.author_agent_id || targetAgentId !== agentId) return route.abort();
        const createdAt = await page.evaluate(() => new Date().toISOString());
        return route.fulfill({ json: { ok: true, carried: true, switchEvent: {
          id: 'switch-' + agentId, sessionId, kind: 'agent', createdAt, handoffSummary,
          fromAgentId: expectedAgentId, fromModel: previous.model, toAgentId: agentId, toModel: '',
        } } });
      }, { times: 1 });
      const messageId = 'answer-' + agentId;
      await page.route(origin + '/api/chat', route => {
        const req = route.request().postDataJSON();
        if (req.agentId !== agentId || req.sessionId !== sessionId || req.message !== question) return route.abort();
        history.push({ role: 'user', content: req.message },
          { role: 'assistant', content: answer, author_agent_id: agentId, model: req.model });
        const events = [
          { type: 'run_start', sessionId, agentId, messageId, model: req.model, modelEffective: req.model },
          { type: 'snapshot', blocks: [{ type: 'text', id: messageId, state: 'done', text: answer }] },
          { type: 'run_end', status: 'ok', tokens: agentId === 'pi' ? 584 : 932 },
        ];
        const body = events.map((event, i) => 'data: ' + JSON.stringify({ ...event, runId: messageId, seq: i + 1 }) + '\n\n').join('');
        return route.fulfill({ contentType: 'text/event-stream', body });
      }, { times: 1 });
      await click(trigger);
      await hold(.5);
      await click(page.locator('button[data-agent="' + agentId + '"]'));
      await page.locator('[data-handoff-summary] div').filter({ hasText: handoffSummary }).last().waitFor({ state: 'attached' });
      await page.mouse.move(5, 5);
      await page.evaluate(() => document.querySelector('[data-recorder]')?.hidePopover());
      await hold(1.1);
      await write(input, question);
      await hold(1);
      await input.press('Enter');
      await page.locator('#msg-' + messageId).filter({ hasText: '187,200' }).waitFor();
      await hold(agentId === 'pi' ? 2.6 : 3.6);
    }
    await poster();
  }],
  handoff: ['/chat/s-direct', async ({ page, click, hold, poster, button, write }) => {
    const dialog = page.locator('[data-handoff-dialog]');
    await hold(.9);
    await click(page.locator('[data-conversation-item="s-direct"]'), 'right');
    await hold(.85);
    await click(page.getByRole('menuitem', {name: '转发会话', exact: true}));
    await hold(.7);
    await click(button('已有会话', dialog));
    await hold(.85);
    await click(dialog.locator('[data-handoff-option="s-verify"]'));
    await write(dialog.locator('textarea'), '请检查提纲里还有哪些问题会暗示答案。');
    await hold(2.2);
    await poster();
  }],
  research: ['/chat/s-research', async ({ page, click, hold, poster }) => {
    const activity = page.locator('[data-research-activity] > summary');
    const report = page.locator('[data-research-report]');
    await report.evaluate(node => node.scrollIntoView({block:'start', behavior:'instant'}));
    await poster();
    await hold(1.65);
    await click(activity);
    await hold(1.6);
    await click(page.locator('[data-research-experiment] > summary'));
    await hold(2);
    await click(activity);
    await hold(1.5);
  }],
  review: ['/chat/s-release', async ({ page, click, hold, poster, button }) => {
    await page.locator('[data-workspace-toggle="expand"]').click();
    await page.getByRole('tab', { name: '改动', exact: true }).click();
    await button('审查 GitHub PR').click();
    const panel = page.locator('[data-pr-review]');
    await panel.getByRole('combobox', { name: '打开的 PR' }).click();
    await panel.getByRole('option', { name: /^#42 / }).click();
    await panel.locator('[data-pr-comments]').getByText(/关闭菜单时/).waitFor();
    await button('停止跟踪', panel).waitFor();
    await page.mouse.move(10, 10);
    await poster();
    await hold(2.1);
    await click(panel.getByText(/改动文件/).first());
    await click(panel.getByRole('button', { name: /^src\/Menu.tsx/ }));
    await panel.locator('details[open] pre').scrollIntoViewIfNeeded();
    await hold(1.9);
    await click(button('交回原任务', panel));
    await panel.waitFor({state:'hidden'});
    await hold(2.25);
  }],
  remote: ['/remote', async ({page, click, hold, poster, write}) => {
    const session = page.getByRole('button', { name: /移动端菜单发布检查/ });
    await session.waitFor();
    await page.locator('[data-open-remote-inbox]').filter({ hasText: /待处理\s*\d+/ }).waitFor();
    await hold(1.45);
    await click(session);
    const draft = page.getByRole('textbox', { name: '续聊消息' });
    await draft.waitFor();
    await hold(1.8);
    await write(draft, '把键盘和窄屏的验证结果加到发布说明。');
    await poster();
    await hold(2.25);
  }],
  contacts: ['/chat/s-direct', async ({page, button, hold, click, poster}) => {
    await button('通讯录').click();
    for (const id of ['codex', 'claude', 'gemini']) {
      const row = page.locator('[data-agent-row="' + id + '"]');
      if (id === 'codex') await row.click();
      else await click(row);
      // Never record the loading placeholders, even on a slow render.
      // Some profiles (Gemini) show connection guidance instead of a description.
      await page.locator('[data-agent-detail-page] h2').filter({ hasText: new RegExp(id, 'i') }).waitFor();
      await page.locator('[data-profile-fold="ident"] summary .truncate').waitFor();
      await page.locator('[data-profile-fold="cap"] summary .truncate').waitFor();
      for (const metric of ['turns', 'avg', 'week']) {
        await page.locator('[data-stat-' + metric + ']').filter({ hasText: /\d/ }).waitFor();
      }
      await page.locator('[data-profile-actions]').scrollIntoViewIfNeeded();
      await hold(id === 'codex' ? 1.8 : 2.4);
      if (id === 'codex') await poster();
    }
  }],
  settings: ['/settings', async ({page, poster}) => {
    await page.locator('[data-settings-section="permission"]').first().click();
    await page.locator('[data-permission-rules-panel] input').first().waitFor();
    await page.locator('[data-permission-grant-row]').first().waitFor();
    await page.locator('[data-remote-url-masked]').waitFor();
    await poster();
  }],
};

await mkdir(debug, {recursive: true});
await mkdir(docs, {recursive: true});
const browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });
try {
  const names = requested.length ? requested : Object.keys(animate || preview ? scenes : png);
  for (const name of names) await capture(name, ...scenes[name]);
} finally {
  await browser.close();
}
