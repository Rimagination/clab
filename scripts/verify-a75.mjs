/**
 * A75 断言：交互填充色只有两档，且「选中」必须压得住「悬停」。
 *
 * 背景（用户原话）：「要求选中回显态的填充色要一致，截图我发现的，其他的
 * 地方的你也要检查并修复」。
 *
 * 修之前，同一档浅灰在界面上有四种写法：
 *   rgba(0,0,0,0.06)     框架面 hover
 *   rgba(31,31,31,0.06)  选中回显（--td-brand-color-light）
 *   #eeeeee              组件面 hover（下拉选项 / 模型行 / 右键菜单）
 *   rgba(0,0,0,0.12)     框架面激活（会话行）
 * 并且权限下拉里「选中」与「悬停」同色（都是 0.06），选中态等于不存在。
 *
 * 这类问题编译通过、页面不报错、截图单看一处也看不出 —— 只有把各处
 * **实际计算出来的底色**摆在一起比，才暴露得出来。所以这里不数类名、
 * 不看截图，而是逐个取 getComputedStyle 的 backgroundColor 做相等断言。
 *
 * 断言分三组：
 *   [1] 令牌阶梯：hover < selected < pressed，且两个别名指向同一档
 *   [2] 悬停：五个不同来源的悬停底色必须完全相同
 *   [3] 选中：五个不同来源的选中底色必须完全相同，且 ≠ 悬停
 *   [4] 芯片四态：统一后的模型控件和权限控件逐态同值
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check');
import { resolveChromePath } from './lib/chrome.mjs';
const CHROME = resolveChromePath();
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};

const AGENTS = [
  { id: 'qoder', name: 'Qoder', vendor: 'Alibaba', kind: 'acp', icon: 'qoder', color: '#2BA471', description: 'Qoder', capabilities: ['chat'], status: { availability: 'ready', version: '0.9.1' } },
];
/** 第一个模型有推理档位，第二个没有。 */
const MODELS = [
  {
    modelId: 'm1', name: 'Qwen3.8-Flash', providerName: 'Z.AI', multiplier: '0.0x',
    reasoning: { levels: [{ value: 'low', label: '低', description: '快' }, { value: 'high', label: '高', description: '慢' }], defaultLevel: 'low' },
  },
  { modelId: 'm2', name: 'GLM-5.3', supportsReasoning: false, providerName: 'Z.AI', multiplier: '0.34x' },
  ...Array.from({ length: 25 }, (_, index) => ({
    modelId: `extra-${index + 1}`,
    name: `Extra model ${index + 1}`,
    providerName: 'Z.AI',
  })),
];
const NOW = new Date().toISOString();
const SESSIONS = [
  { id: 's1', title: 'Qoder', agent_id: 'qoder', model: 'm1', kind: 'direct', created_at: NOW },
  { id: 's2', title: '另一个会话', agent_id: 'qoder', model: 'm1', kind: 'direct', created_at: NOW },
];
const MESSAGES = [{ id: 'm1', role: 'assistant', content: '你好', created_at: NOW }];

const failures = [];
let total = 0;
function ok(cond, label, detail) {
  total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}

const server = createServer(async (req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  let file = join(DIST, p);
  let body;
  try {
    body = await readFile(file);
  } catch {
    file = join(DIST, 'index.html');
    body = await readFile(file);
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
await mkdir(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
await ctx.route('**/api/**', route => {
  const u = route.request().url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (/\/api\/agents\/[^/]+\/models/.test(u)) return json({ models: MODELS });
  if (u.includes('/api/agents/probe')) return json({ agents: AGENTS });
  if (/\/api\/agents(\?|$)/.test(u)) return json({ agents: AGENTS });
  if (/\/api\/models/.test(u)) return json({ models: MODELS, defaultModel: 'm1' });
  if (/\/api\/sessions\/[^/]+$/.test(u)) return json({ session: SESSIONS[0], messages: MESSAGES });
  if (/\/api\/sessions/.test(u)) return json({ sessions: SESSIONS });
  return json({});
});

const page = await ctx.newPage();
const errors = [];
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', e => errors.push(String(e)));

const FOOT = 't-chat-sender [slot="footer-prefix"]';
const CHIP = {
  model: `${FOOT} [data-model-trigger]`,
  permission: `${FOOT} [data-permission-mode-select] .t-input`,
};

const bgOf = sel => page.evaluate(s => {
  const el = document.querySelector(s);
  return el ? getComputedStyle(el).backgroundColor : null;
}, sel);
const bgNth = (sel, i) => page.evaluate(([s, n]) => {
  const el = document.querySelectorAll(s)[n];
  return el ? getComputedStyle(el).backgroundColor : null;
}, [sel, i]);
const park = async () => { await page.mouse.move(640, 90); await page.waitForTimeout(240); };
const alphaOf = c => {
  if (!c) return null;
  const m = c.match(/rgba?\(([^)]+)\)/);
  if (!m) return null;
  const parts = m[1].split(',').map(s => Number(s.trim()));
  return parts.length === 4 ? parts[3] : 1;
};
/** 归一化：CSS 变量里写的是 `.1`、计算样式给的是 `0.1`，直接比字符串会假红。 */
const norm = c => {
  if (!c) return null;
  const m = c.match(/rgba?\(([^)]+)\)/);
  if (!m) return c;
  const p = m[1].split(',').map(s => Number(s.trim()));
  const a = p.length === 4 ? p[3] : 1;
  return `rgba(${p[0]}, ${p[1]}, ${p[2]}, ${Number(a.toFixed(3))})`;
};

await page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
await page.waitForTimeout(1600);

// ── [1] 令牌阶梯 ────────────────────────────────────────────────
console.log('\n[1] 令牌阶梯：hover < selected < pressed');
const tok = await page.evaluate(() => {
  const cs = getComputedStyle(document.documentElement);
  const v = n => cs.getPropertyValue(n).trim();
  return {
    hover: v('--tc-fill-hover'), selected: v('--tc-fill-selected'), pressed: v('--tc-fill-pressed'),
    aliasHover: v('--tc-hover-chrome'), aliasSelected: v('--td-brand-color-light'),
  };
});
const aHover = alphaOf(tok.hover);
const aSel = alphaOf(tok.selected);
const aPress = alphaOf(tok.pressed);
ok(aHover !== null && aSel !== null && aPress !== null, '三档令牌都已定义且是 rgba', `${tok.hover} / ${tok.selected} / ${tok.pressed}`);
ok(aHover < aSel, '选中比悬停深（否则选中态看不出来）', `${aHover} < ${aSel}`);
ok(aSel < aPress, '按下比选中更深', `${aSel} < ${aPress}`);
ok(tok.aliasHover === tok.hover, '--tc-hover-chrome 就是 hover 档（不留第二套值）', `${tok.aliasHover}`);
ok(tok.aliasSelected === tok.selected, '--td-brand-color-light 就是 selected 档', `${tok.aliasSelected}`);

// ── [2][4] 芯片四态 ────────────────────────────────────────────
console.log('\n[2] 输入框控件：空闲 / 悬停 / 展开 / 关闭');
await park();
const chipIdle = {};
for (const [k, s] of Object.entries(CHIP)) chipIdle[k] = await bgOf(s);
ok(Object.values(chipIdle).every(v => v === 'rgba(0, 0, 0, 0)'), '空闲态都是透明', JSON.stringify(chipIdle));

const chipHover = {};
for (const [k, s] of Object.entries(CHIP)) {
  await page.locator(s).hover();
  await page.waitForTimeout(240);
  chipHover[k] = await bgOf(s);
  await park();
}
ok(new Set(Object.values(chipHover)).size === 1, '悬停态同值', JSON.stringify(chipHover));
ok(norm(Object.values(chipHover)[0]) === norm(tok.hover), '悬停值 = hover 档', `${Object.values(chipHover)[0]}`);

const chipOpen = {};
const chipClosed = {};
for (const [k, s] of Object.entries(CHIP)) {
  await page.locator(s).click();
  await page.waitForTimeout(420);
  await page.mouse.move(500, 300); // 移到弹层上：触发器不再 hover，只剩「展开」这一个信号
  await page.waitForTimeout(320);
  chipOpen[k] = await bgOf(s);
  await page.keyboard.press('Escape');
  await park();
  chipClosed[k] = await bgOf(s);
}
ok(new Set(Object.values(chipOpen)).size === 1, '展开态同值（鼠标移开触发器后仍保持）', JSON.stringify(chipOpen));
ok(norm(Object.values(chipOpen)[0]) === norm(tok.hover), '展开值 = hover 档', `${Object.values(chipOpen)[0]}`);
ok(new Set(Object.values(chipClosed)).size === 1, '关闭后同值', JSON.stringify(chipClosed));
ok(Object.values(chipClosed)[0] === 'rgba(0, 0, 0, 0)', 'Esc 关闭后都回落到透明', JSON.stringify(chipClosed));

// ── [3] 悬停：五个来源必须同色 ────────────────────────────────
console.log('\n[3] 悬停填充：五个不同来源');
const hoverSamples = {};

// 3a 会话行
await page.locator('.tc-list-item').nth(1).hover();
await page.waitForTimeout(240);
hoverSamples['会话行'] = await bgNth('.tc-list-item', 1);
await park();

// 3b 导航图标
// A84 起当前项的标识从 `span.scale-y-100`（左侧色条）换成
// `aria-current="page"`（见 NavRail.tsx 的注释：色条已删，可断言标识是
// aria-current + 胶囊底色）。旧标记不存在时 findIndex 永远返回 0 ——
// 于是「hover 非当前项」实际 hover 了当前项，量到 selected 档 0.08，
// 同时「找当前项」返回 null。三条红同源，都是选择器过时而非产品回归。
const navActiveCount = await page.evaluate(() =>
  document.querySelectorAll('nav button[aria-current="page"]').length);
ok(navActiveCount === 1, '★ 导航当前项有可断言标识 aria-current="page"', `实测 ${navActiveCount} 个`);
const navHoverIdx = await page.evaluate(() => {
  const btns = [...document.querySelectorAll('nav button')];
  return btns.findIndex(b => b.getAttribute('aria-current') !== 'page');
});
if (navHoverIdx >= 0) {
  await page.locator('nav button').nth(navHoverIdx).hover();
  await page.waitForTimeout(240);
  hoverSamples['导航图标'] = await bgNth('nav button', navHoverIdx);
  await park();
}

// 3c 权限下拉的选项
await page.locator(CHIP.permission).click();
await page.waitForTimeout(450);
const permOpts = await page.evaluate(() =>
  [...document.querySelectorAll('.permission-select-popup .t-select-option')].map((e, i) => ({
    i, sel: e.classList.contains('t-is-selected'),
  }))
);
const permHoverIdx = permOpts.find(o => !o.sel)?.i;
if (permHoverIdx !== undefined) {
  await page.locator('.permission-select-popup .t-select-option').nth(permHoverIdx).hover();
  await page.waitForTimeout(260);
  hoverSamples['下拉选项'] = await bgNth('.permission-select-popup .t-select-option', permHoverIdx);
}
const permSelBg = await page.evaluate(() => {
  const el = document.querySelector('.permission-select-popup .t-select-option.t-is-selected');
  return el ? getComputedStyle(el).backgroundColor : null;
});
await page.keyboard.press('Escape');
await park();

// 3d 模型弹窗的行
await page.locator(CHIP.model).click();
await page.locator('[data-model-row]').first().waitFor();
await page.waitForTimeout(450);
const modelRows = await page.evaluate(() =>
  [...document.querySelectorAll('[data-model-row]')].map((e, i) => ({ i, sel: e.getAttribute('data-model-row') === '1' }))
);
const modelHoverIdx = modelRows.find(r => !r.sel)?.i;
if (modelHoverIdx !== undefined) {
  await page.locator('[data-model-row]').nth(modelHoverIdx).hover();
  await page.waitForTimeout(260);
  hoverSamples['模型行'] = await bgNth('[data-model-row]', modelHoverIdx);
}
const modelSelBg = await page.evaluate(() => {
  const el = document.querySelector('[data-model-row="1"]');
  return el ? getComputedStyle(el).backgroundColor : null;
});
await page.keyboard.press('Escape');
await page.keyboard.press('Escape');
await park();

// 3e 自绘菜单的行（附件菜单）
await page.locator('[data-attach-toggle]').click();
await page.waitForTimeout(420);
await page.locator('[data-attach-menu] [role="menuitem"]').first().hover();
await page.waitForTimeout(260);
hoverSamples['自绘菜单行'] = await page.evaluate(() => {
  const el = document.querySelector('[data-attach-menu] [role="menuitem"]');
  return el ? getComputedStyle(el).backgroundColor : null;
});
await page.keyboard.press('Escape');
await park();

for (const [k, v] of Object.entries(hoverSamples)) {
  ok(norm(v) === norm(tok.hover), `悬停 · ${k} = hover 档`, `${v}`);
}
ok(Object.keys(hoverSamples).length >= 4, '悬停采样点够多（≥4 处）', `n=${Object.keys(hoverSamples).length}`);

// ── [4] 选中 ───────────────────────────────────────────────
console.log('\n[4] 选中回显');
const selSamples = {
  '会话行(当前)': await bgNth('.tc-list-item', 0),
  '权限下拉(选中)': permSelBg,
  '模型弹窗(选中)': modelSelBg,
};
selSamples['导航(当前)'] = await bgOf('[data-nav-rail] button[aria-current="page"]');

await page.goto(base + '/settings', { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
const secSel = await page.evaluate(() => {
  const b = document.querySelector('[data-settings-section][aria-current="page"]');
  return b ? getComputedStyle(b).backgroundColor : null;
});
selSamples['设置分区(当前)'] = secSel;

for (const [k, v] of Object.entries(selSamples)) {
  ok(norm(v) === norm(tok.selected), `选中 · ${k} = selected 档`, `${v}`);
}
ok(
  Object.values(selSamples).every(v => v === Object.values(selSamples)[0]),
  '普通控件的选中底色一致',
  `${new Set(Object.values(selSamples)).size} 种取值`
);
ok(norm(Object.values(selSamples)[0]) !== norm(tok.hover), '选中 ≠ 悬停（否则看不出选中）', `${Object.values(selSamples)[0]} vs ${tok.hover}`);

console.log('\n[5] 合并入口，分别调整推理强度和选择模型');
await page.goto(base + '/chat/s1');
const trigger = page.locator(CHIP.model);
const popup = page.locator('[data-model-popup]');
const slider = popup.locator('[data-reasoning-slider]');
const modelList = popup.locator('[data-model-popup-list]');
const effortLabel = popup.locator('[data-effort-label]');
await trigger.click();
ok(await modelList.isVisible() && await slider.count() === 0 && await effortLabel.count() === 0,
  '所有模型统一先出模型列表，不先出强度滑块');
await popup.locator('[data-open-reasoning]').click();
ok(await slider.isVisible() && await modelList.count() === 0, '点推理强度入口进入滑块面板');
ok(await slider.getAttribute('aria-valuetext') === '默认', '默认档位正确回显');
const effortPatch = value => page.waitForRequest(req => req.method() === 'PATCH' &&
  req.url().endsWith('/api/sessions/s1') && req.postDataJSON()?.reasoningEffort === value);
const setHigh = effortPatch('high');
await slider.press('End');
await setHigh;
ok(await effortLabel.textContent() === '高', '可用键盘设置推理强度');
ok((await trigger.innerText()).includes('Qwen3.8-Flash') && await page.locator('[data-model-effort]').textContent() === '高',
  '输入框同时显示模型名和档位');
const resetToDefault = effortPatch(null);
await popup.locator('[data-reset-effort]').click();
await resetToDefault;
ok(await effortLabel.textContent() === '默认', '可以恢复默认强度');
const setHighAgain = effortPatch('high');
const sliderBox = await slider.boundingBox();
const sliderY = sliderBox.y + sliderBox.height / 2;
await page.mouse.move(sliderBox.x + 8, sliderY);
await page.mouse.down();
await page.mouse.move(sliderBox.x + sliderBox.width * .85, sliderY, { steps: 8 });
ok(await effortLabel.textContent() === '高' && await page.locator('[data-model-effort]').textContent() === '默认',
  '拖动时预览档位，松手前保持会话原有强度');
const effortSlider = popup.locator('.clab-effort-slider');
const rail = effortSlider.locator('.clab-effort-slider__track');
const fill = effortSlider.locator('.clab-effort-slider__fill');
ok((await rail.boundingBox()).height === 24 && await fill.evaluate(el => getComputedStyle(el).backgroundColor) === 'rgb(31, 31, 31)',
  '轨道厚 24px，已选段跟随石墨主题');
const progress = () => effortSlider.evaluate(el => Number.parseFloat(el.style.getPropertyValue('--effort-position')));
const duringDrag = await progress();
ok(duringDrag > 75 && duringDrag < 100, '滑块跟随指针，档位预览与滑块位置独立', String(duringDrag));
const sheen = effortSlider.locator('.clab-effort-slider__sheen');
ok(await sheen.evaluate(el => el.getAnimations().some(animation => animation.playState === 'running')), '拖动时轨道流光播放');
await page.mouse.up();
await setHighAgain;
ok(await progress() === 100, '松手后吸附到最近档位');
ok(await popup.evaluate(el => el.scrollWidth <= el.clientWidth), '滑块到最右端时浮层没有横向滚动条');
await page.emulateMedia({ reducedMotion: 'reduce' });
ok(await sheen.evaluate(el => getComputedStyle(el).display === 'none') &&
  await effortLabel.textContent() === '高', '减少动态效果时保留档位反馈');
await page.emulateMedia({ reducedMotion: 'no-preference' });
await popup.locator('[data-back-to-models]').click();
ok(await modelList.isVisible() && await slider.count() === 0, '返回按钮切回模型列表');
ok(await popup.locator('[data-model-row]').count() === MODELS.length, '显示完整目录');
const lastModel = modelList.locator('[data-model-id="extra-25"]');
await lastModel.scrollIntoViewIfNeeded();
ok(await modelList.evaluate(el => el.scrollTop > 0 && el.scrollHeight > el.clientHeight) &&
  await lastModel.evaluate(el => el.getBoundingClientRect().bottom <= el.closest('[data-model-popup-list]').getBoundingClientRect().bottom + 1),
  '列表内部可以滚到最后一条模型');
await popup.locator('[data-open-reasoning]').click();
ok(await slider.isVisible() && await effortLabel.textContent() === '高', '再次进入强度面板保留当前档位');
await popup.locator('[data-back-to-models]').click();
const resetEffort = effortPatch(null);
await popup.locator('[data-model-id="m2"]').click();
await resetEffort;
ok((await trigger.innerText()).includes('GLM-5.3') && await popup.count() === 0, '切换模型后关闭菜单');
ok(await page.locator('[data-model-effort]').count() === 0,
  '切换到无档位模型时移除不适用的档位');
await trigger.click();
await popup.locator('[data-model-id="m1"]').click();
ok(await popup.count() === 0 && (await trigger.innerText()).includes('Qwen3.8-Flash'), '选回模型后同样关闭菜单并更新芯片');
await trigger.click();
await popup.locator('[data-open-reasoning]').click();
ok(await slider.isVisible() && await effortLabel.textContent() === '默认', '支持推理的模型在强度面板回显默认档位');
const checkBounds = async (width, view) => {
  const rect = await popup.boundingBox();
  const button = await trigger.boundingBox();
  ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= width && rect.y + rect.height <= button.y &&
    button.x >= 0 && button.x + button.width <= width, `宽 ${width}px 时${view}和入口都在视口内`);
};
for (const width of [936, 597, 390, 320]) {
  await page.setViewportSize({ width, height: 660 });
  await page.waitForTimeout(140);
  if (!(await popup.isVisible())) await trigger.click();
  if (!(await modelList.isVisible())) await popup.locator('[data-back-to-models]').click();
  await checkBounds(width, '模型列表');
  await popup.locator('[data-open-reasoning]').click();
  await checkBounds(width, '强度面板');
  await page.keyboard.press('Escape');
  ok(await modelList.isVisible(), `宽 ${width}px 时 Escape 先返回模型列表`);
  await page.keyboard.press('Escape');
  ok(await popup.count() === 0, `宽 ${width}px 时再次 Escape 关闭菜单`);
}

await page.setViewportSize({ width: 936, height: 660 });
await trigger.click();
await popup.locator('[data-open-reasoning]').click();
await slider.press('End');
await page.keyboard.press('Escape');
await page.keyboard.press('Escape');
await page.route('**/api/chat', route => route.fulfill({
  contentType: 'text/event-stream',
  body: 'data: {"type":"done"}\n\n',
}));
await page.locator('t-chat-sender textarea').fill('验证模型与推理设置');
const sent = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/api/chat'));
await page.locator('t-chat-sender button, [class*="chat-input__actions"] button').last().click();
const request = (await sent).postDataJSON();
ok(request.model === 'm1' && request.reasoningEffort === 'high', '发送时带上所选模型与推理档位');

// ── [6] 控制台 ────────────────────────────────────────────────
console.log('\n[6] 控制台');
ok(errors.length === 0, '无控制台错误', errors.slice(0, 2).join(' | '));

console.log(`\n${failures.length === 0 ? '✓' : '✗'} ${total - failures.length}/${total} 通过`);
if (failures.length) {
  console.log('失败项：');
  failures.forEach(f => console.log(`  · ${f}`));
}
await browser.close();
server.close();
process.exit(failures.length ? 1 : 0);
