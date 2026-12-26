/**
 * 主题色预设回归（PRODUCT.md「界面与文案」、DESIGN-SYSTEM.md 1.3「主题色预设令牌」）。
 *
 * 守的规则：
 *   1. 五档预设 graphite / tsinghua / wechat / claude / ocean，默认 graphite 与旧界面
 *      逐像素一致（--td-brand-color、骨架灰底、默认发送键紫不变；品牌螃蟹 Logo/favicon 为石墨青灰徽章，与原生任务栏一致）；
 *   2. 彩色预设只染三处：主按钮/发送键（白字对比度 ≥4.5:1）、焦点环与开关、左轨当前
 *      激活图标（背景仍是 --tc-fill-selected 灰底）；骨架底色/边框/全局 --td-brand-color
 *      与其它 Agent 原生 Logo 不变；
 *   3. Clab 品牌位联动：TitleBar Logo、favicon、ClabAvatar、AboutPanel 图标随预设换色，
 *      切回石墨恢复原图；
 *   4. 主题色只在「设置 → 外观」预设卡修改，左轨不提供重复的 Palette 快捷按钮；i18n 文案无装饰中点；
 *   5. 持久化：localStorage 镜像 + PATCH /api/preferences + 服务端落盘，换端口重启后
 *      index.html 首帧内联生效（页面零 GET /api/preferences），非法值 400 不改原值；
 *   6. 390px 窄屏无横向溢出、浮层不出屏、reduced-motion 可用、控制台零报错；
 *   7. Electron 原生任务栏/窗口图标随预设联动（WM_GETICON + 任务栏截屏像素实测，含切回石墨）。
 *
 * 运行：npm run verify:accent-preset（需先 npm run build）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium, _electron } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';
import { icoSizes } from './make-icons.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const OUT = path.join(ROOT, '.render-check', 'accent-preset');

const failures = [];
let total = 0;
function ok(cond, label, detail) {
  total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(detail ? `${label} — ${detail}` : label);
  }
}

// 与 shared/accent-preset.ts、index.css、DESIGN-SYSTEM.md 对应的独立期望值
const LIGHT = {
  graphite: null,
  tsinghua: { btn: '#660874', hover: '#55065f', ring: '#660874', nav: '#660874' },
  wechat: { btn: '#06823f', hover: '#066f37', ring: '#06823f', nav: '#067338' },
  claude: { btn: '#b85c3d', hover: '#a34e31', ring: '#b85c3d', nav: '#a34e31' },
  ocean: { btn: '#1d4ed8', hover: '#1a43b8', ring: '#1d4ed8', nav: '#1d4ed8' },
};
const DARK = {
  graphite: null,
  tsinghua: { btn: '#7b218f', hover: '#8c29a3', ring: '#d6a4ea', nav: '#d29af0' },
  wechat: { btn: '#0d7c43', hover: '#0b6e3b', ring: '#55d68b', nav: '#55d68b' },
  claude: { btn: '#b35637', hover: '#9e4a2f', ring: '#efa084', nav: '#f0a58c' },
  ocean: { btn: '#2457d6', hover: '#2f66e5', ring: '#93b4ff', nav: '#93b4ff' },
};
const ORDER = ['graphite', 'tsinghua', 'wechat', 'claude', 'ocean'];
const DEFAULT_SEND = { light: '#660874', dark: '#9c5da7' };
const DEFAULT_BRAND = { light: '#1f1f1f', dark: '#e5e5e5' };

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return `rgb(${parseInt(h.slice(0, 2), 16)}, ${parseInt(h.slice(2, 4), 16)}, ${parseInt(h.slice(4, 6), 16)})`;
}

// ── [1] 静态契约：素材尺寸/体积、CSS 手册一致、双语文案无中点 ────────────────
console.log('\n[1] 静态契约：预设资产、CSS/手册与 i18n');
{
  for (const id of ['graphite', 'tsinghua', 'wechat', 'claude', 'ocean']) {
    const p = path.join(ROOT, 'src', 'assets', `app-logo-${id}.png`);
    const exists = fs.existsSync(p);
    ok(exists, `主题 Logo 存在 app-logo-${id}.png`);
    if (exists) {
      const buf = fs.readFileSync(p);
      const w = buf.readUInt32BE(16);
      const h = buf.readUInt32BE(20);
      ok(w === 256 && h === 256 && buf.length < 80 * 1024, `${id} Logo 为 256×256 且体积 <80KB`, `${w}×${h}, ${(buf.length / 1024).toFixed(1)}KB`);
    }
  }
  const css = fs.readFileSync(path.join(ROOT, 'src', 'index.css'), 'utf8');
  for (const [mode, table] of [['light', LIGHT], ['dark', DARK]]) {
    for (const id of Object.keys(table)) {
      const c = table[id];
      if (!c) continue;
      const sel = mode === 'dark' ? `:root.dark[data-accent-preset='${id}']` : `:root[data-accent-preset='${id}']`;
      const idx = css.indexOf(sel + ' {');
      const chunk = idx >= 0 ? css.slice(idx, idx + 700) : '';
      ok(idx >= 0 && chunk.includes(`--tc-accent-btn: ${c.btn};`) && chunk.includes(`--tc-accent-btn-hover: ${c.hover};`) &&
        chunk.includes(`--tc-accent-ring: ${c.ring};`) && chunk.includes(`--tc-accent-nav: ${c.nav};`),
        `CSS ${mode} ${id} 令牌与规范表一致`);
    }
  }
  const ds = fs.readFileSync(path.join(ROOT, 'DESIGN-SYSTEM.md'), 'utf8');
  ok(ds.includes('--tc-accent-btn') && ds.includes('--tc-accent-ring') && ds.includes('--tc-accent-nav'), 'DESIGN-SYSTEM.md 已登记 --tc-accent-* 令牌');

  const zh = fs.readFileSync(path.join(ROOT, 'src', 'i18n', 'zh.ts'), 'utf8');
  const en = fs.readFileSync(path.join(ROOT, 'src', 'i18n', 'en.ts'), 'utf8');
  const keys = ['settings.appearance.accentPreset', 'settings.appearance.accentPresetHint', ...ORDER.map(v => `accent.${v}`)];
  for (const k of keys) {
    const re = new RegExp(`'${k.replace('.', '\\.')}'\\s*:\\s*'([^']*)'`);
    const z = zh.match(re)?.[1];
    const e = en.match(re)?.[1];
    ok(!!z && !!e && !/[·•]/.test(z) && !/[·•]/.test(e), `i18n 双语文案齐备且无装饰中点 ${k}`);
  }

  // 原生任务栏/窗口图标素材与 IPC 接线
  const icoWant = [16, 24, 32, 48, 64, 128, 256];
  for (const id of ['graphite', 'tsinghua', 'wechat', 'claude', 'ocean']) {
    for (const dir of ['build', 'dist-electron']) {
      const icoPath = path.join(ROOT, dir, `icon-${id}.ico`);
      const pngPath = path.join(ROOT, dir, `icon-${id}.png`);
      const icoOk = fs.existsSync(icoPath) && JSON.stringify(icoSizes(fs.readFileSync(icoPath))) === JSON.stringify(icoWant);
      const pngBuf = fs.existsSync(pngPath) ? fs.readFileSync(pngPath) : Buffer.alloc(0);
      const pngOk = pngBuf.length > 24 && pngBuf.readUInt32BE(16) === 256 && pngBuf.readUInt32BE(20) === 256;
      ok(icoOk && pngOk, `${dir}/icon-${id} 多尺寸 ICO 与 256 PNG 齐全且进得了运行目录`);
    }
  }
  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.ts'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'electron', 'preload.cjs'), 'utf8');
  const beSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'build-electron.mjs'), 'utf8');
  const accentSrc = fs.readFileSync(path.join(ROOT, 'src', 'accentPreset.ts'), 'utf8');
  ok(mainSrc.includes("clab:set-accent-preset") && mainSrc.includes('win.setIcon(image)') && mainSrc.includes('app.dock.setIcon(image)'),
    '主进程监听 clab:set-accent-preset 并调 setIcon / dock.setIcon');
  ok(mainSrc.includes('setAppDetails') && mainSrc.includes('com.catexlab.clab.win') && mainSrc.includes("app.isPackaged ? 'com.catexlab.clab' : 'com.catexlab.clab.dev'"),
    'Windows 窗口用独立 AppUserModelID 解绑开始菜单快捷方式图标，避免任务栏锁死紫螃蟹');
  ok(preloadSrc.includes('setAccentPreset') && accentSrc.includes('setAccentPreset?.(current)'),
    'preload 暴露 setAccentPreset 且 applyAccentPreset 主动同步');
  ok(!zh.includes("'accent.tsinghua': '清华紫'") && zh.includes("'accent.tsinghua': '紫藤'") && zh.includes("'accent.wechat': '竹青'") && zh.includes("'accent.claude': '赤陶'") && zh.includes("'accent.ocean': '深海'") && en.includes("'accent.tsinghua': 'Wisteria'") && en.includes("'accent.claude': 'Terracotta'"), '五档预设采用自然意象新命名（紫藤/竹青/赤陶/深海）且英文同步');
  ok(beSrc.includes('icon-${preset}.ico') && beSrc.includes("'graphite', 'tsinghua'"), 'build-electron.mjs 会把主题色图标拷入 dist-electron');

}

if (!fs.existsSync(path.join(DIST, 'index.html'))) {
  console.error('✗ 没有 dist/index.html —— 先跑 npm run build');
  process.exit(1);
}

// ── 静态 dist 服务（不含路由层，纯 UI/CSS 测试；持久化由真服务端段覆盖） ──────
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8', '.woff2': 'font/woff2',
};
const staticServer = createServer((req, res) => {
  try {
    let p = decodeURIComponent((req.url || '/').split('?')[0]);
    if (p === '/') p = '/index.html';
    let file = path.join(DIST, p);
    if (!file.startsWith(DIST)) { res.writeHead(403).end(); return; }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      if (/\.[a-z0-9]+$/i.test(p)) { res.writeHead(404).end(); return; }
      file = path.join(DIST, 'index.html');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    res.writeHead(500).end(String(e));
  }
});
await new Promise(r => staticServer.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${staticServer.address().port}`;
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });

const AGENTS = [
  { id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', icon: 'workbuddy', color: '#0EC8A9', description: '通用编码助手', capabilities: ['chat'], status: { availability: 'ready', version: '1' } },
];
const now = Date.now();
const SESSIONS = [
  { id: 'clab-personal-assistant', title: '我的助理', agent_id: 'workbuddy', model: 'm', kind: 'direct', created_at: new Date(now - 60000).toISOString(), updated_at: new Date(now).toISOString() },
  { id: 's1', title: '主题色验证会话', agent_id: 'workbuddy', model: 'm', kind: 'direct', created_at: new Date(now - 120000).toISOString(), updated_at: new Date(now - 1000).toISOString() },
];
const MESSAGES = [
  { id: 'm1', session_id: 's1', role: 'user', content: '验证主题色预设作用域。', created_at: new Date(now - 90000).toISOString() },
  { id: 'm2', session_id: 's1', role: 'assistant', content: '骨架底色与侧栏选中灰底保持中性。', model: 'm', author_agent_id: 'workbuddy', created_at: new Date(now - 80000).toISOString(), blocks: [{ id: 'b1', type: 'text', text: '骨架底色与侧栏选中灰底保持中性。', state: 'done' }] },
];

async function newPage({ theme = 'light', preset = null, viewport = { width: 1440, height: 900 }, reducedMotion = 'no-preference' } = {}) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, reducedMotion });
  await ctx.addInitScript(({ theme, preset }) => {
    localStorage.setItem('theme', theme);
    localStorage.setItem('clab.interface-language', 'zh');
    if (preset) window.__CLAB_PREFS__ = { ...(window.__CLAB_PREFS__ || {}), accentPreset: preset };
  }, { theme, preset });
  const patchBodies = [];
  await ctx.route('**/api/**', async route => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (p === '/api/preferences') {
      if (route.request().method() === 'PATCH') {
        const body = route.request().postDataJSON() || {};
        patchBodies.push(body);
        return json(body);
      }
      return json(preset ? { accentPreset: preset } : {});
    }
    if (p === '/api/sessions') return json({ sessions: SESSIONS });
    if (p.startsWith('/api/sessions/')) {
      const id = p.split('/')[3];
      return json({ session: SESSIONS.find(s => s.id === id) || SESSIONS[1], messages: MESSAGES });
    }
    if (p.includes('/api/agents')) return json({ agents: AGENTS });
    if (p.includes('/api/models')) return json({ models: [{ modelId: 'm', name: 'Test Model' }] });
    if (p.includes('/api/check-login')) return json({ isLoggedIn: true, envConfigured: true, cliConfigured: true, envVars: {} });
    if (p.includes('/api/user-profile')) return json({ nickname: '', avatar: '' });
    if (p.includes('/api/memory')) return json({ core: '', user: '', skills: [] });
    if (p.includes('/api/runs/active')) return json({ runs: [] });
    if (p.includes('/api/shared-providers')) return json({ providers: [], bindings: {} });
    return json({});
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => {
    if (m.type() === 'error' && !/Failed to load resource|favicon/i.test(m.text())) errors.push(m.text());
  });
  return { ctx, page, patchBodies, errors };
}

/** 读取主按钮/品牌按钮/开关/骨架/导航/Logo/favicon 的实渲染计算值 */
async function snapshot(page) {
  return page.evaluate(() => {
    const toRgb = v => {
      const s = (v || '').trim();
      if (!s) return null;
      if (s.startsWith('#')) {
        const h = s.slice(1);
        const f = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
        return `rgb(${parseInt(f.slice(0, 2), 16)}, ${parseInt(f.slice(2, 4), 16)}, ${parseInt(f.slice(4, 6), 16)})`;
      }
      const m = s.match(/rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?/);
      return m ? (m[4] !== undefined ? `rgba(${Math.round(+m[1])}, ${Math.round(+m[2])}, ${Math.round(+m[3])}, ${m[4]})` : `rgb(${Math.round(+m[1])}, ${Math.round(+m[2])}, ${Math.round(+m[3])})`) : s;
    };
    const lumOf = rgb => {
      const m = rgb.match(/[\d.]+/g).map(Number);
      const c = m.map(x => { const v = x / 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    const contrast = (a, b) => {
      const la = lumOf(a), lb = lumOf(b);
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    };
    const tBtn = document.createElement('button');
    tBtn.className = 't-button t-button--variant-base t-button--theme-primary';
    tBtn.textContent = 'P';
    const brandBtn = document.createElement('button');
    brandBtn.className = 'tc-btn-brand';
    brandBtn.textContent = 'B';
    const sw = document.createElement('div');
    sw.className = 't-switch t-is-checked';
    document.body.append(tBtn, brandBtn, sw);
    const tcs = getComputedStyle(tBtn), bcs = getComputedStyle(brandBtn), scs = getComputedStyle(sw);
    const tBg = toRgb(tcs.backgroundColor), tColor = toRgb(tcs.color);
    const bBg = toRgb(bcs.backgroundColor), bColor = toRgb(bcs.color);
    const sBg = toRgb(scs.backgroundColor);
    tBtn.remove(); brandBtn.remove(); sw.remove();

    const rootCs = getComputedStyle(document.documentElement);
    const activeNav = document.querySelector('[data-nav-rail] button[aria-current="page"]');
    const ncs = activeNav ? getComputedStyle(activeNav) : null;
    const sidebar = document.querySelector('[data-workspace-sidebar]');
    const titleLogo = document.querySelector('[data-titlebar-product] img[data-brand-logo]');
    const favicons = Array.from(document.querySelectorAll('link[rel="icon"]')).map(l => ({ href: l.getAttribute('href'), sizes: l.getAttribute('sizes') }));
    const avatars = Array.from(document.querySelectorAll('img[data-agent-avatar-image]')).map(i => i.getAttribute('src') || '');
    const isClabSrc = s => s.includes('app-logo-') || s.includes('clab-assistant') || (s.startsWith('data:image/svg+xml') && decodeURIComponent(s).includes('252528'));
    const clabAvatar = avatars.find(isClabSrc) || null;
    const nativeAvatars = Array.from(document.querySelectorAll('[data-workspace-sidebar] img[data-brand-avatar]')).map(i => i.getAttribute('src') || '').sort();
    const sidebarAccentColor = (() => { const d = document.createElement('span'); d.style.color = 'var(--tc-sidebar-accent)'; document.body.appendChild(d); const c = toRgb(getComputedStyle(d).color); d.remove(); return c; })();
    const ringProbe = document.createElement('div');
    ringProbe.style.color = 'var(--tc-accent-ring)';
    document.body.appendChild(ringProbe);
    const ringColor = toRgb(getComputedStyle(ringProbe).color);
    ringProbe.remove();
    let fillSelectedBg = null;
    if (activeNav) {
      const prevInline = activeNav.style.backgroundColor;
      activeNav.style.backgroundColor = 'var(--tc-fill-selected)';
      fillSelectedBg = toRgb(getComputedStyle(activeNav).backgroundColor);
      activeNav.style.backgroundColor = prevInline;
    }

    return {
      attr: document.documentElement.dataset.accentPreset || '',
      rootBrand: toRgb(rootCs.getPropertyValue('--td-brand-color')),
      sendFillVar: toRgb(rootCs.getPropertyValue('--tc-send-fill')),
      tBg, tColor, bBg, bColor, sBg,
      btnContrast: contrast(tBg, tColor),
      brandContrast: contrast(bBg, bColor),
      switchContrast: contrast(sBg, 'rgb(255, 255, 255)'),
      navColor: ncs ? toRgb(ncs.color) : null,
      navBg: ncs ? toRgb(ncs.backgroundColor) : null,
      sidebarBg: sidebar ? toRgb(getComputedStyle(sidebar).backgroundColor) : null,
      bodyBg: toRgb(getComputedStyle(document.body).backgroundColor),
      ringColor,
      fillSelectedBg,
      sidebarAccentColor,
      titleLogoAttr: titleLogo?.getAttribute('data-brand-logo') || null,
      titleLogoSrc: titleLogo?.getAttribute('src') || null,
      titleLogoRendered: titleLogo ? titleLogo.complete && titleLogo.naturalWidth === 256 : false,
      favicons,
      clabAvatar,
      nativeAvatars,
    };
  });
}

async function measureSender(page) {
  return page.evaluate(() => {
    const toRgb = v => {
      const s = (v || '').trim();
      if (!s) return null;
      if (s.startsWith('#')) {
        const h = s.slice(1);
        const f = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
        return `rgb(${parseInt(f.slice(0, 2), 16)}, ${parseInt(h.slice(2, 4), 16)}, ${parseInt(h.slice(4, 6), 16)})`;
      }
      const m = s.match(/rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)/);
      return m ? `rgb(${Math.round(+m[1])}, ${Math.round(+m[2])}, ${Math.round(+m[3])})` : s;
    };
    const sender = document.querySelector('t-chat-sender');
    if (!sender?.shadowRoot) return null;
    let wrapper = null;
    const walk = (root, depth) => {
      if (!root || depth > 6 || wrapper) return;
      for (const el of root.querySelectorAll('[part]')) {
        const p = el.getAttribute('part') || '';
        if (p.includes('actions__item__wrapper')) { wrapper = el; return; }
      }
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) { walk(el.shadowRoot, depth + 1); if (wrapper) return; }
      }
    };
    walk(sender.shadowRoot, 0);
    if (!wrapper) return null;
    let btn = null;
    const findBtn = (root, depth) => {
      if (!root || depth > 6 || btn) return;
      const direct = root.querySelector('button');
      if (direct) { btn = direct; return; }
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) { findBtn(el.shadowRoot, depth + 1); if (btn) return; }
      }
    };
    findBtn(wrapper, 0);
    const wcs = getComputedStyle(wrapper);
    const bcs = btn ? getComputedStyle(btn) : null;
    return {
      partBrand: toRgb(wcs.getPropertyValue('--td-brand-color')),
      btnBg: bcs ? toRgb(bcs.backgroundColor) : null,
      btnDisabled: btn ? btn.disabled : null,
      btnColor: bcs ? toRgb(bcs.color) : null,
    };
  });
}

async function checkColoredPreset(page, id, theme, baseline, labelPrefix) {
  const exp = (theme === 'dark' ? DARK : LIGHT)[id];
  for (let i = 0; i < 20; i++) {
    const navNow = await page.evaluate(() => {
      const el = document.querySelector('[data-nav-rail] button[aria-current="page"]');
      return el ? getComputedStyle(el).color : null;
    });
    if (navNow === hexToRgb(exp.nav)) break;
    await page.waitForTimeout(100);
  }
  const s = await snapshot(page);
  ok(s.attr === id && s.tBg === hexToRgb(exp.btn) && s.tColor === 'rgb(255, 255, 255)' && s.btnContrast >= 4.5,
    `${labelPrefix} ${id}/${theme} TDesign 主按钮染色且白字对比度 ≥4.5`, `bg=${s.tBg} ratio=${s.btnContrast.toFixed(2)}`);
  ok(s.bBg === hexToRgb(exp.btn) && s.bColor === 'rgb(255, 255, 255)' && s.brandContrast >= 4.5,
    `${labelPrefix} ${id}/${theme} .tc-btn-brand 染色且白字对比度 ≥4.5`, `ratio=${s.brandContrast.toFixed(2)}`);
  ok(s.sBg === hexToRgb(exp.btn), `${labelPrefix} ${id}/${theme} 开启开关 .t-switch.t-is-checked 染色`, `got=${s.sBg}`);
  ok(s.navColor === hexToRgb(exp.nav) && s.navBg === s.fillSelectedBg,
    `${labelPrefix} ${id}/${theme} 左轨当前图标染预设色、选中底仍中性灰`, `nav=${s.navColor} bg=${s.navBg}`);
  ok(s.rootBrand === baseline.rootBrand && s.rootBrand === hexToRgb(DEFAULT_BRAND[theme]) &&
    s.sidebarBg === baseline.sidebarBg && s.bodyBg === baseline.bodyBg,
    `${labelPrefix} ${id}/${theme} 全局 --td-brand-color 与侧栏/页面骨架底色不变`);
  ok(s.sendFillVar === hexToRgb(exp.btn) && s.titleLogoAttr === id && s.titleLogoRendered &&
    s.titleLogoSrc.includes(`app-logo-${id}`) && s.favicons.every(f => f.href && f.href.includes(`app-logo-${id}`) && !f.sizes),
    `${labelPrefix} ${id}/${theme} 发送键变量、favicon 与标题栏 Logo 联动且图片 256px 正常加载`);
  ok(s.clabAvatar && s.clabAvatar.includes(`app-logo-${id}`), `${labelPrefix} ${id}/${theme} ClabAvatar 切换为对应色螃蟹图`);
  ok(JSON.stringify(s.nativeAvatars) === JSON.stringify(baseline.nativeAvatars), `${labelPrefix} ${id}/${theme} 其它 Agent 原生 Logo 完全不变`);

  let sender = null;
  for (let i = 0; i < 20; i++) {
    sender = await measureSender(page);
    if (sender && sender.partBrand === hexToRgb(exp.btn) && (sender.btnBg === null || sender.btnDisabled || sender.btnBg === hexToRgb(exp.btn))) break;
    await page.waitForTimeout(100);
  }
  ok(sender && sender.partBrand === hexToRgb(exp.btn) && (sender.btnBg === null || sender.btnDisabled || sender.btnBg === hexToRgb(exp.btn)),
    `${labelPrefix} ${id}/${theme} 输入框发送键实际染色`, sender ? `part=${sender.partBrand} btnBg=${sender.btnBg} disabled=${sender.btnDisabled} btnColor=${sender.btnColor}` : 'sender 未找到');

  // 焦点环：先按一次键盘确保 keyboard modality，再聚焦左轨按钮
  await page.keyboard.press('Tab');
  const outline = await page.evaluate(() => {
    const b = document.querySelector('[data-nav-rail] button:not([aria-current="page"])');
    b.focus();
    return { color: getComputedStyle(b).outlineColor, matches: b.matches(':focus-visible') };
  });
  ok(outline.color === hexToRgb(exp.ring), `${labelPrefix} ${id}/${theme} 键盘焦点环 outline 为预设焦点色`, `got=${outline.color}`);
}

async function openAppearanceInSettings(page) {
  if ((await page.locator('[data-settings-modal]').count()) === 0) {
    await page.locator('[data-nav-rail] button').last().click();
    await page.waitForSelector('[data-settings-modal]', { timeout: 8000 });
  }
  await page.locator('[data-settings-section="appearance"]').first().click();
  await page.waitForSelector('[data-accent-cards]');
}

async function closeSettingsIfOpen(page) {
  if ((await page.locator('[data-settings-modal]').count()) > 0) {
    await page.locator('[data-settings-close]').first().click();
    await page.waitForSelector('[data-settings-modal]', { state: 'detached' });
  }
}

async function pickAccentInSettings(page, value) {
  await openAppearanceInSettings(page);
  await page.locator(`[data-accent-cards] [data-accent-option="${value}"]`).click();
  await page.waitForTimeout(150);
}

try {
  // ── [2] 默认石墨逐像素基线 + 设置内主题色唯一入口 ──────────────────
  console.log('\n[2] 默认石墨基线、设置内主题色唯一入口与跨深浅联动（浅色）');
  const L = await newPage({ theme: 'light' });
  await L.page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
  await L.page.locator('t-chat-sender textarea').first().fill('主题色发送键测试');
  await L.page.waitForSelector('[data-nav-rail] button[aria-current="page"]');
  await L.page.waitForSelector('[data-send-ready]');
  await L.page.waitForTimeout(500);

  const baseLight = await snapshot(L.page);
  ok(baseLight.attr === 'graphite' && baseLight.rootBrand === hexToRgb('#1f1f1f') && baseLight.tBg === hexToRgb('#1f1f1f') &&
    baseLight.navColor === baseLight.sidebarAccentColor, '默认浅色为石墨（品牌 #1f1f1f、主按钮与导航图标同原样）', `nav=${baseLight.navColor} root=${baseLight.rootBrand}`);
  ok(baseLight.sendFillVar === hexToRgb('#660874'), '默认发送键仍保留原紫色 --tc-send-fill #660874', `got=${baseLight.sendFillVar}`);
  let defaultSender = null;
  for (let i = 0; i < 20; i++) {
    defaultSender = await measureSender(L.page);
    if (defaultSender && defaultSender.btnBg === hexToRgb('#660874')) break;
    await L.page.waitForTimeout(100);
  }
  ok(defaultSender && defaultSender.btnBg === hexToRgb('#660874') && defaultSender.btnColor === 'rgb(255, 255, 255)', '默认发送键实渲染背景仍是原紫色 #660874 且白字', JSON.stringify(defaultSender));
  ok(baseLight.titleLogoAttr === 'graphite' && baseLight.titleLogoRendered &&
    baseLight.titleLogoSrc.includes('app-logo-graphite') &&
    baseLight.favicons.some(f => f.href && f.href.endsWith('/favicon.png') && f.sizes === '32x32') &&
    !!baseLight.clabAvatar && (baseLight.clabAvatar.startsWith('data:image/svg+xml') || baseLight.clabAvatar.includes('clab-assistant')),
    '石墨档标题栏 Logo 为石墨青灰徽章、/favicon.png 为石墨徽章、ClabAvatar 保持原样');
  await L.page.screenshot({ path: path.join(OUT, 'graphite-light-main.png') });

  ok((await L.page.locator('[data-accent-trigger]').count()) === 0 && (await L.page.locator('[data-accent-menu]').count()) === 0,
    '左轨不再提供独立的主题色快捷按钮或菜单');

  await pickAccentInSettings(L.page, 'tsinghua');
  await closeSettingsIfOpen(L.page);
  await L.page.waitForTimeout(150);
  await checkColoredPreset(L.page, 'tsinghua', 'light', baseLight, '[设置卡→浅色]');
  await L.page.locator('t-chat-sender textarea').first().fill('主题色发送键测试');
  await L.page.screenshot({ path: path.join(OUT, 'tsinghua-light-main.png') });

  await L.page.waitForTimeout(450); // 等 250ms 防抖 PATCH 发出
  ok(L.patchBodies.some(b => b.accentPreset === 'tsinghua') &&
    (await L.page.evaluate(() => localStorage.getItem('clab.accent-preset'))) === 'tsinghua',
    '设置中切换主题色后写入 localStorage 镜像并 PATCH 到 /api/preferences');

  // 重新打开设置外观，确认预设卡持久选中，并继续检查真实光斑开关、AboutPanel Logo
  await openAppearanceInSettings(L.page);
  const cardsInitial = await L.page.evaluate(() => Array.from(document.querySelectorAll('[data-accent-cards] [data-accent-option]'))
    .filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.getAttribute('data-accent-option')));
  ok(JSON.stringify(cardsInitial) === JSON.stringify(['tsinghua']), '重开设置后预设卡保持上次选择（tsinghua aria-pressed=true）');

  await L.page.locator('[data-accent-cards] [data-accent-option="wechat"]').click();
  await L.page.waitForTimeout(120);
  // 真实光斑开关确保为 checked 状态（不点则测当前非 checked 状态不一致）
  const glowSwitch = L.page.locator('[data-settings-modal] button.t-switch:not(.t-is-disabled):not([disabled])').first();
  let glowRealBg = null;
  if (await glowSwitch.count()) {
    if (!(await glowSwitch.evaluate(el => el.classList.contains('t-is-checked')))) await glowSwitch.click();
    await L.page.mouse.move(2, 2);
    for (let i = 0; i < 20; i++) {
      glowRealBg = await glowSwitch.evaluate(el => getComputedStyle(el).backgroundColor);
      if (glowRealBg === hexToRgb('#06823f')) break;
      await L.page.waitForTimeout(100);
    }
  }
  await checkColoredPreset(L.page, 'wechat', 'light', baseLight, '[设置卡→浅色]');
  if (glowRealBg) ok(glowRealBg === hexToRgb('#06823f'), '设置页真实光斑 Switch 开启态染微信绿', glowRealBg);

  const cardsWechat = await L.page.evaluate(() => Array.from(document.querySelectorAll('[data-accent-cards] [data-accent-option]'))
    .filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.getAttribute('data-accent-option')));
  ok(JSON.stringify(cardsWechat) === JSON.stringify(['wechat']), '设置卡点击后自身选中态即时更新');

  await L.page.locator('[data-settings-section="about"]').first().click();
  await L.page.waitForSelector('[data-about-logo]');
  const aboutSrc = await L.page.locator('[data-about-logo]').getAttribute('src');
  ok((await L.page.locator('[data-about-logo]').getAttribute('data-about-logo')) === 'wechat' && aboutSrc.includes('app-logo-wechat'),
    '关于页图标随彩色预设联动', aboutSrc);
  await L.page.locator('[data-settings-section="appearance"]').first().click();
  await L.page.waitForSelector('[data-accent-cards]');
  await L.page.locator('[data-accent-cards] [data-accent-option="claude"]').click();
  await L.page.waitForTimeout(200);
  await L.page.screenshot({ path: path.join(OUT, 'claude-light-settings.png') });
  await L.page.locator('[data-settings-close]').first().click();
  await L.page.waitForSelector('[data-settings-modal]', { state: 'detached' });

  await openAppearanceInSettings(L.page);
  const selectedClaudeCards = await L.page.evaluate(() => Array.from(document.querySelectorAll('[data-accent-cards] [data-accent-option]'))
    .filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.getAttribute('data-accent-option')));
  ok(JSON.stringify(selectedClaudeCards) === JSON.stringify(['claude']), '设置页再次进入时保持 claude 选中态');
  await L.page.screenshot({ path: path.join(OUT, 'claude-light-settings-reopen.png') });

  // 通过真实主题卡切深色，验证彩色预设跨深浅主题跟随
  await L.page.locator('[data-settings-section="appearance"]').first().click();
  await L.page.locator('[data-theme-option="dark"]').click();
  await L.page.waitForTimeout(200);
  await L.page.locator('[data-settings-close]').first().click();
  await L.page.waitForSelector('[data-settings-modal]', { state: 'detached' });
  await L.page.locator('t-chat-sender textarea').first().fill('主题色发送键测试');
  const darkAfterSwitch = await L.page.evaluate(() => document.documentElement.classList.contains('dark'));
  ok(darkAfterSwitch, '浅色上下文内通过主题卡切到深色');
  await pickAccentInSettings(L.page, 'graphite');
  await closeSettingsIfOpen(L.page);
  await L.page.waitForTimeout(300);
  const baseDark = await snapshot(L.page);
  ok(baseDark.rootBrand === hexToRgb('#e5e5e5'), '深色石墨基线全局品牌色为 #e5e5e5', baseDark.rootBrand);
  await pickAccentInSettings(L.page, 'claude');
  await closeSettingsIfOpen(L.page);
  await L.page.waitForTimeout(200);
  await L.page.locator('t-chat-sender textarea').first().fill('主题色发送键测试');
  await checkColoredPreset(L.page, 'claude', 'dark', baseDark, '[跨深浅]');
  await L.page.screenshot({ path: path.join(OUT, 'claude-dark-main.png') });

  // 切回石墨验证完全还原
  await pickAccentInSettings(L.page, 'graphite');
  await closeSettingsIfOpen(L.page);
  await L.page.waitForTimeout(200);
  const backGraphite = await snapshot(L.page);
  ok(backGraphite.attr === 'graphite' && backGraphite.tBg === hexToRgb('#e5e5e5') && backGraphite.titleLogoSrc === baseLight.titleLogoSrc &&
    backGraphite.clabAvatar && (backGraphite.clabAvatar.startsWith('data:image/svg+xml') || backGraphite.clabAvatar.includes('clab-assistant')),
    '彩色切回石墨后按钮、标题栏 Logo 与 ClabAvatar 全部还原');
  ok(L.errors.length === 0, '浅色主流程控制台零报错', L.errors.slice(0, 2).join(' | '));
  await L.ctx.close();

  // ── [3] 深色首帧注入（ocean / wechat / tsinghua 三预设覆盖，跨深浅基线比对） ──
  const DG = await newPage({ theme: 'dark' });
  await DG.page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
  await DG.page.locator('t-chat-sender textarea').first().fill('深色石墨基线');
  await DG.page.waitForSelector('[data-send-ready]');
  await DG.page.waitForTimeout(500);
  const baseDarkClean = await snapshot(DG.page);
  await DG.page.screenshot({ path: path.join(OUT, 'graphite-dark-main.png') });
  await DG.ctx.close();
  for (const id of ['ocean', 'wechat', 'tsinghua']) {
    console.log(`\n[3] 深色首帧内联注入 ${id}`);
    const D = await newPage({ theme: 'dark', preset: id });
    await D.page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
    await D.page.locator('t-chat-sender textarea').first().fill('深色预设发送键验证');
    await D.page.waitForSelector('[data-nav-rail] button[aria-current="page"]');
    await D.page.waitForSelector('[data-send-ready]');
    await D.page.waitForTimeout(500);
    const s = await snapshot(D.page);
    ok(s.attr === id && s.rootBrand === hexToRgb('#e5e5e5'), `深色首帧 <html data-accent-preset> 与全局品牌色来自注入值且全局品牌色不变`);
    await checkColoredPreset(D.page, id, 'dark', baseDarkClean, '[深色注入]');
    await D.page.screenshot({ path: path.join(OUT, `dark-${id}-main.png`) });
    ok(D.errors.length === 0, `${id} 深色控制台零报错`, D.errors.slice(0, 2).join(' | '));
    await D.ctx.close();
  }

  // ── [4] 390px 窄屏 + reduced-motion + 英文语言文案 ────────────────────────
  console.log('\n[4] 390px 窄屏、reduced-motion 与英文界面文案');
  for (const [theme, id] of [['light', 'wechat'], ['dark', 'ocean']]) {
    const N = await newPage({ theme, preset: id, viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    await N.page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
    await N.page.locator('t-chat-sender textarea').first().fill('窄屏验证');
    await N.page.waitForTimeout(400);
    const overflowMain = await N.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1 || document.body.scrollWidth > window.innerWidth + 1);
    ok(!overflowMain, `390px ${theme}/${id} 主界面无横向溢出`);
    ok((await N.page.locator('[data-accent-trigger]').count()) === 0, `390px ${theme}/${id} 窄屏左轨同样无主题色快捷按钮`);
    await N.page.screenshot({ path: path.join(OUT, `narrow-390-${id}-${theme}-main.png`) });

    await N.page.getByRole('button', { name: '设置', exact: true }).click();
    await N.page.waitForSelector('[data-settings-modal]', { timeout: 8000 });
    const mobileJump = N.page.locator('[data-settings-jump]');
    if (await mobileJump.isVisible()) {
      await mobileJump.click();
      await N.page.getByRole('option', { name: '外观', exact: true }).click();
    } else {
      await N.page.locator('[data-settings-section="appearance"]').first().click();
    }
    await N.page.waitForSelector('[data-accent-cards]');
    await N.page.locator('[data-accent-cards]').scrollIntoViewIfNeeded();
    const cardsFit = await N.page.evaluate(() => {
      const grid = document.querySelector('[data-accent-cards]');
      const cards = Array.from(grid.querySelectorAll('[data-accent-option]'));
      let scroller = grid.parentElement;
      while (scroller && getComputedStyle(scroller).overflowY !== 'auto' && getComputedStyle(scroller).overflowY !== 'scroll') scroller = scroller.parentElement;
      return {
        minH: Math.min(...cards.map(c => c.getBoundingClientRect().height)),
        minFont: Math.min(...cards.map(c => parseFloat(getComputedStyle(c).fontSize))),
        gridOverflow: grid.scrollWidth > grid.clientWidth + 1,
        panelOverflow: scroller ? scroller.scrollWidth > scroller.clientWidth + 1 : true,
        maxRight: Math.max(...cards.map(c => c.getBoundingClientRect().right)),
        docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    });
    ok(cardsFit.minH >= 32 && cardsFit.minFont >= 12 && !cardsFit.gridOverflow && !cardsFit.panelOverflow && cardsFit.maxRight <= 390 && !cardsFit.docOverflow,
      `390px ${theme}/${id} 设置页预设卡 ≥32px 高、文字 ≥12px 且面板无横向溢出`, JSON.stringify(cardsFit));
    await N.page.screenshot({ path: path.join(OUT, `narrow-390-${id}-${theme}-settings.png`) });
    ok(N.errors.length === 0, `390px ${theme}/${id} 控制台零报错`, N.errors.slice(0, 2).join(' | '));
    await N.ctx.close();
  }

  {
    // 英文界面：设置内主题色标题与预设卡显示英文且不含中点，深链 ?section=language 落到外观
    const E = await newPage({ theme: 'light', preset: 'claude' });
    await E.ctx.addInitScript(() => { localStorage.setItem('clab.interface-language', 'en'); window.__CLAB_PREFS__ = { accentPreset: 'claude', interfaceLanguage: 'en' }; });
    await E.page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
    await E.page.locator('[data-nav-rail] button').last().click();
    await E.page.waitForSelector('[data-settings-modal]', { timeout: 8000 });
    await E.page.locator('[data-settings-section="appearance"]').first().click();
    await E.page.waitForSelector('[data-accent-cards]');
    const enCards = await E.page.evaluate(() => {
      const cards = document.querySelector('[data-accent-cards]');
      const panel = document.querySelector('[data-settings-panel="appearance"]');
      return {
        text: cards?.innerText ?? '',
        panelText: panel?.innerText ?? '',
        groupCount: document.querySelectorAll('[data-settings-group]').length,
        noTrigger: document.querySelectorAll('[data-accent-trigger]').length === 0,
      };
    });
    ok(enCards.text.includes('Terracotta') && enCards.text.includes('Deep Sea') && enCards.panelText.includes('Accent color') && !/[·•]/.test(enCards.text) && enCards.noTrigger,
      '英文界面下设置内主题色标题与预设名显示英文且无中点', enCards.text);
    await E.ctx.close();
  }
} finally {
  await browser.close();
  staticServer.close();
}

// ── [5] 真 Express 服务端：落盘、严格 400、换端口重启首帧注入 ─────────────────
console.log('\n[5] 真服务端 preferences.json 持久化、非法值 400 与换端口首帧生效');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'clab-accent-prefs-'));
const DATA = path.join(TMP, 'data');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}

async function startServer(port) {
  const child = spawn(process.execPath, [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), 'server/index.ts'], {
    cwd: ROOT,
    windowsHide: true,
    env: { ...process.env, PORT: String(port), CLAB_DATA_DIR: DATA, NODE_OPTIONS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout?.on('data', d => (log += String(d)));
  child.stderr?.on('data', d => (log += String(d)));
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    if (child.exitCode != null) break;
    try { const r = await fetch(`${baseUrl}/api/preferences`); if (r.ok) return { child, ready: true, baseUrl, log }; }
    catch { /* 尚未就绪 */ }
    await new Promise(r => setTimeout(r, 300));
  }
  return { child, ready: false, baseUrl, log };
}

async function stopServer(child, baseUrl) {
  if (!child || child.exitCode != null) return;
  try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
  await new Promise(resolve => {
    if (child.exitCode != null) return resolve();
    const t = setTimeout(resolve, 12000);
    child.once('exit', () => { clearTimeout(t); resolve(); });
  });
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try { await fetch(`${baseUrl}/api/preferences`, { signal: AbortSignal.timeout(1000) }); await new Promise(r => setTimeout(r, 200)); }
    catch { return; }
  }
}

function inlinePrefsOf(html) {
  const m = html.match(/window\.__CLAB_PREFS__=(\{.*?\});/s);
  try { return m ? JSON.parse(m[1]) : null; } catch { return null; }
}

let srv = null;
try {
  const port1 = await freePort();
  srv = await startServer(port1);
  ok(srv.ready, '临时 dataDir 起真实服务端', srv.ready ? srv.baseUrl : srv.log.slice(-400));

  const r = await fetch(`${srv.baseUrl}/api/preferences`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accentPreset: 'wechat' }),
  });
  const saved = await r.json();
  ok(r.status === 200 && saved.accentPreset === 'wechat', 'PATCH accentPreset=wechat 返回 200');
  const disk = JSON.parse(fs.readFileSync(path.join(DATA, 'preferences.json'), 'utf8'));
  ok(disk.accentPreset === 'wechat', 'preferences.json 落盘含 accentPreset=wechat');

  let badOk = true;
  for (const v of ['purple', 123, true, '']) {
    const br = await fetch(`${srv.baseUrl}/api/preferences`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accentPreset: v }),
    });
    if (br.status !== 400) badOk = false;
  }
  const afterBad = await (await fetch(`${srv.baseUrl}/api/preferences`)).json();
  ok(badOk && afterBad.accentPreset === 'wechat', '4 种非法 accentPreset 全部 400 且不改原值', JSON.stringify(afterBad));

  const clearR = await fetch(`${srv.baseUrl}/api/preferences`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accentPreset: null }),
  });
  const cleared = await clearR.json();
  ok(clearR.status === 200 && !('accentPreset' in cleared), 'accentPreset: null 清空该项回到默认');

  await fetch(`${srv.baseUrl}/api/preferences`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accentPreset: 'ocean' }),
  });
  await stopServer(srv.child, srv.baseUrl);
  srv = null;

  const port2 = await freePort();
  srv = await startServer(port2);
  ok(srv.ready && srv.baseUrl !== `http://127.0.0.1:${port1}`, '杀掉进程换一个端口重新启动');
  const html = await (await fetch(`${srv.baseUrl}/`, { headers: { Accept: 'text/html' } })).text();
  ok(inlinePrefsOf(html)?.accentPreset === 'ocean', '新端口 index.html 内联 accentPreset=ocean', JSON.stringify(inlinePrefsOf(html)));

  const b2 = await chromium.launch({ executablePath: resolveChromePath(), headless: true });
  try {
    const page = await b2.newPage();
    const gets = [];
    page.on('request', q => { if (q.url().includes('/api/preferences') && q.method() === 'GET') gets.push(q.url()); });
    await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-titlebar-product] img[data-brand-logo]', { timeout: 15000 });
    await page.waitForTimeout(1000);
    const st = await page.evaluate(() => {
      const img = document.querySelector('[data-titlebar-product] img[data-brand-logo]');
      const nav = document.querySelector('[data-nav-rail] button[aria-current="page"]');
      const probe = document.createElement('div');
      probe.style.color = 'var(--tc-accent-nav)';
      document.body.appendChild(probe);
      const navTarget = getComputedStyle(probe).color;
      probe.remove();
      return {
        attr: document.documentElement.dataset.accentPreset,
        logoAttr: img?.getAttribute('data-brand-logo'),
        logoSrc: img?.getAttribute('src') || '',
        navColor: nav ? getComputedStyle(nav).color : null,
        navTarget,
      };
    });
    ok(st.attr === 'ocean' && st.logoAttr === 'ocean' && st.logoSrc.includes('app-logo-ocean') && st.navColor === st.navTarget && !!st.navColor,
      '★ 换端口重启后真浏览器首帧即为 ocean（Logo、favicon 与导航图标生效）', JSON.stringify(st));
    ok(gets.length === 0, '★ 首帧读取不额外 GET /api/preferences（来自内联注入）', `GET ${gets.length} 次`);
  } finally {
    await b2.close();
  }

  // ── [6] 真 Electron：切换主题色实时改原生窗口/任务栏图标（WM_GETICON 实测像素） ──
  console.log('\n[6] Electron 原生窗口/任务栏图标随主题色联动');
  {
    await fetch(`${srv.baseUrl}/api/preferences`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accentPreset: 'graphite' }),
    });
    const profileDir = path.join(TMP, 'electron-profile');
    fs.mkdirSync(profileDir, { recursive: true });
    const env = {
      ...process.env,
      CLAB_USER_DATA_DIR: profileDir,
      CLAB_DATA_DIR: path.join(profileDir, 'data'),
      CLAB_EXISTING_SERVER_URL: srv.baseUrl,
      CLAB_SAFE_GRAPHICS: '1',
      CLAB_TERMINAL_NO_PTY: '1',
    };
    delete env.ELECTRON_RUN_AS_NODE;

    let electronApp = null;
    try {
      electronApp = await _electron.launch({ args: ['.'], env, timeout: 30_000 });
      const desktop = await electronApp.firstWindow({ timeout: 30_000 });
      await desktop.waitForFunction(() => typeof window.clab?.setAccentPreset === 'function', { timeout: 20_000 });
      await desktop.waitForSelector('[data-titlebar-product] img[data-brand-logo]', { timeout: 20_000 });

      let mainOut = '';
      electronApp.process().stdout?.on('data', d => { mainOut += String(d); });
      electronApp.process().stderr?.on('data', d => { mainOut += String(d); });

      if (process.platform === 'win32') {
        const hwnd = await electronApp.evaluate(({ BrowserWindow }) => {
          const wins = BrowserWindow.getAllWindows().filter(w => w.isVisible());
          const w = wins[0] || BrowserWindow.getAllWindows()[0];
          const buf = w.getNativeWindowHandle();
          return (buf.length >= 8 ? buf.readBigUInt64LE(0) : buf.readBigUInt32LE(0)).toString();
        });
        // 预编译一次探针 DLL，后续只做 Add-Type -Path 加载，避免每次重跑 csc 编译超时
        const dllPath = path.join(TMP, 'ClabIconProbe.dll');
        const csSource = [
          'using System;',
          'using System.Drawing;',
          'using System.Runtime.InteropServices;',
          'using System.Threading;',
          'using System.Collections.Generic;',
          'public static class ClabIconProbe {',
          '  [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr res);',
          '  static string Sample(IntPtr hwnd) {',
          '    IntPtr res; IntPtr hicon = IntPtr.Zero;',
          '    IntPtr[] modes = { new IntPtr(1), new IntPtr(2), new IntPtr(0) };',
          '    foreach (var m in modes) { SendMessageTimeout(hwnd, 0x007F, m, IntPtr.Zero, 2, 1000, out res); if (res != IntPtr.Zero) { hicon = res; break; } }',
          '    if (hicon == IntPtr.Zero) return "-1,-1,-1";',
          '    Icon ic = Icon.FromHandle(hicon);',
          '    Bitmap b = ic.ToBitmap();',
          '    Color c = b.GetPixel((int)(b.Width * 0.5), (int)(b.Height * 0.25));',
          '    string r = c.R + "," + c.G + "," + c.B;',
          '    b.Dispose();',
          '    return r;',
          '  }',
          '  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();',
          '  [DllImport("user32.dll")] static extern IntPtr FindWindow(string cls, string win);',
          '  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);',
          '  struct RECT { public int Left, Top, Right, Bottom; }',
          '  public static void CaptureStrip(string path) {',
          '    SetProcessDPIAware();',
          '    var b = System.Windows.Forms.Screen.PrimaryScreen.Bounds;',
          '    int x = b.X, y = b.Height - 160, w = b.Width, h = 160;',
          '    IntPtr tb = FindWindow("Shell_TrayWnd", null); RECT r;',
          '    if (tb != IntPtr.Zero && GetWindowRect(tb, out r) && r.Right - r.Left >= 200 && r.Bottom - r.Top >= 24) {',
          '      x = r.Left; y = r.Top; w = r.Right - r.Left; h = r.Bottom - r.Top;',
          '    }',
          '    string tmp = path + ".cap.png";',
          '    using (var bmp = new Bitmap(w, h)) using (var g = Graphics.FromImage(bmp)) {',
          '      g.CopyFromScreen(x, y, 0, 0, bmp.Size);',
          '      bmp.Save(tmp, System.Drawing.Imaging.ImageFormat.Png);',
          '    }',
          '    System.IO.File.Copy(tmp, path, true);',
          '    try { System.IO.File.Delete(tmp); } catch {}',
          '  }',
          '  static bool DiffPx(Color a, Color b) { return Math.Abs(a.R-b.R) + Math.Abs(a.G-b.G) + Math.Abs(a.B-b.B) > 80; }',
          '  static string BoxFromMask(bool[,] mask, int w, int h) {',
          '    var colCnt = new Dictionary<int, int>();',
          '    int minCol = Math.Max(4, h / 24);',
          '    for (int x = 0; x < w; x++) {',
          '      int cnt = 0;',
          '      for (int y = 0; y < h; y++) if (mask[x, y]) cnt++;',
          '      if (cnt >= minCol) colCnt[x] = cnt;',
          '    }',
          '    if (colCnt.Count < 10) return "";',
          '    var cols = new List<int>(colCnt.Keys); cols.Sort();',
          '    int bestStart = -1, bestEnd = -1, bestMass = 0, curStart = cols[0], prev = cols[0], curMass = 0;',
          '    for (int i = 0; i < cols.Count; i++) {',
          '      if (i > 0 && cols[i] - prev > 4) {',
          '        int bw = prev - curStart + 1;',
          '        if (bw > bestEnd - bestStart || (bw == bestEnd - bestStart && curMass > bestMass)) { bestStart = curStart; bestEnd = prev; bestMass = curMass; }',
          '        curStart = cols[i]; curMass = 0;',
          '      }',
          '      curMass += colCnt[cols[i]]; prev = cols[i];',
          '    }',
          '    if (prev - curStart + 1 > bestEnd - bestStart) { bestStart = curStart; bestEnd = prev; }',
          '    int topY = int.MaxValue, botY = -1;',
          '    for (int x = bestStart; x <= bestEnd; x++) for (int y = 0; y < h; y++) {',
          '      if (!mask[x, y]) continue;',
          '      if (y < topY) topY = y; if (y > botY) botY = y;',
          '    }',
          '    int rw = bestEnd - bestStart + 1, rh = botY - topY + 1;',
          '    if (rw < 12 || rw > 180 || rh < 12 || rh > 180) return "";',
          '    return bestStart + "," + topY + "," + rw + "," + rh;',
          '  }',
          '  static byte[] LockBytes(Bitmap src, out int stride) {',
          '    using (var b = new Bitmap(src.Width, src.Height, System.Drawing.Imaging.PixelFormat.Format24bppRgb)) {',
          '      using (var g = Graphics.FromImage(b)) g.DrawImage(src, 0, 0, src.Width, src.Height);',
          '      var rect = new Rectangle(0, 0, b.Width, b.Height);',
          '      var d = b.LockBits(rect, System.Drawing.Imaging.ImageLockMode.ReadOnly, System.Drawing.Imaging.PixelFormat.Format24bppRgb);',
          '      stride = d.Stride;',
          '      var arr = new byte[stride * b.Height];',
          '      System.Runtime.InteropServices.Marshal.Copy(d.Scan0, arr, 0, arr.Length);',
          '      b.UnlockBits(d);',
          '      return arr;',
          '    }',
          '  }',
          '  public static string AppearedBox(string refPath, string curPath, string want) {',
          '    string[] w = want.Split(\',\');',
          '    int wr = int.Parse(w[0]), wg = int.Parse(w[1]), wb = int.Parse(w[2]);',
          '    using (var a = new Bitmap(refPath)) using (var b = new Bitmap(curPath)) {',
          '      int width = b.Width, h = b.Height, sa, sb;',
          '      var pa = LockBytes(a, out sa); var pb = LockBytes(b, out sb);',
          '      var mask = new bool[width, h];',
          '      for (int y = 0; y < h; y++) for (int x = 0; x < width; x++) {',
          '        int ib = y * sb + x * 3;',
          '        int cr = pb[ib + 2], cg = pb[ib + 1], cb = pb[ib];',
          '        if (Math.Abs(cr - wr) > 40 || Math.Abs(cg - wg) > 40 || Math.Abs(cb - wb) > 40) continue;',
          '        int ia = y * sa + x * 3;',
          '        int diff = Math.Abs(pa[ia + 2] - cr) + Math.Abs(pa[ia + 1] - cg) + Math.Abs(pa[ia] - cb);',
          '        if (diff > 60) mask[x, y] = true;',
          '      }',
          '      return BoxFromMask(mask, width, h);',
          '    }',
          '  }',
          '  public static string FindIconBox(string p1, string p2, string p3) {',
          '    using (var a = new Bitmap(p1)) using (var b = new Bitmap(p2)) using (var c = new Bitmap(p3)) {',
          '      int w = b.Width, h = b.Height; var mask = new bool[w, h];',
          '      for (int x = 0; x < w; x++) for (int y = 0; y < h; y++) {',
          '        mask[x, y] = DiffPx(a.GetPixel(x, y), b.GetPixel(x, y)) && DiffPx(b.GetPixel(x, y), c.GetPixel(x, y));',
          '      }',
          '      return BoxFromMask(mask, w, h);',
          '    }',
          '  }',
          '  static bool NearColor(string got, string want, int tol) {',
          '    string[] a = got.Split(\',\'); string[] w = want.Split(\',\');',
          '    if (a.Length != 3 || w.Length != 3 || a[0] == "-1") return false;',
          '    for (int i = 0; i < 3; i++) if (Math.Abs(int.Parse(a[i]) - int.Parse(w[i])) > tol) return false;',
          '    return true;',
          '  }',
          '  public static string CaptureSettled(string outPath, string refPath, string want, int ms) {',
          '    string tmp = outPath + ".poll.png"; string lastBox = "";',
          '    var sw = System.Diagnostics.Stopwatch.StartNew();',
          '    while (sw.ElapsedMilliseconds < ms) {',
          '      try {',
          '        CaptureStrip(tmp);',
          '        string box = AppearedBox(refPath, tmp, want);',
          '        if (box != "") {',
          '          lastBox = box;',
          '          if (NearColor(SampleStripInterior(tmp, box), want, 45)) {',
          '            System.IO.File.Copy(tmp, outPath, true);',
          '            try { System.IO.File.Delete(tmp); } catch {}',
          '            return box;',
          '          }',
          '        }',
          '      } catch {}',
          '      Thread.Sleep(250);',
          '    }',
          '    try { CaptureStrip(outPath); } catch {}',
          '    try { System.IO.File.Delete(tmp); } catch {}',
          '    return lastBox;',
          '  }',
          '  public static string SampleStripInterior(string path, string box) {',
          '    string[] p = box.Split(\',\');',
          '    int x0 = int.Parse(p[0]), y0 = int.Parse(p[1]), bw = int.Parse(p[2]), bh = int.Parse(p[3]);',
          '    var rs = new List<int>(); var gs = new List<int>(); var bs = new List<int>();',
          '    using (var b = new Bitmap(path)) {',
          '      int xStart = Math.Max(0, x0 + bw/4), xEnd = Math.Min(b.Width, x0 + 3*bw/4);',
          '      int yStart = Math.Max(0, y0 + bh/4), yEnd = Math.Min(b.Height, y0 + 3*bh/4);',
          '      for (int y = yStart; y < yEnd; y++) for (int x = xStart; x < xEnd; x++) {',
          '        Color col = b.GetPixel(x, y);',
          '        if (col.R > 210 && col.G > 210 && col.B > 210) continue;',
          '        rs.Add(col.R); gs.Add(col.G); bs.Add(col.B);',
          '      }',
          '    }',
          '    if (rs.Count == 0) return "-1,-1,-1";',
          '    rs.Sort(); gs.Sort(); bs.Sort();',
          '    int m = rs.Count / 2;',
          '    return rs[m] + "," + gs[m] + "," + bs[m];',
          '  }',
          '  public static string WaitAppearedColor(string outPath, string refPath, string want, int ms) {',
          '    string tmp = outPath + ".wait.png"; string lastInfo = "";',
          '    var sw = System.Diagnostics.Stopwatch.StartNew();',
          '    while (sw.ElapsedMilliseconds < ms) {',
          '      try {',
          '        CaptureStrip(tmp);',
          '        string box = AppearedBox(refPath, tmp, want);',
          '        if (box != "") {',
          '          string med = SampleStripInterior(tmp, box);',
          '          lastInfo = box + "|" + med;',
          '          if (NearColor(med, want, 35)) {',
          '            System.IO.File.Copy(tmp, outPath, true);',
          '            try { System.IO.File.Delete(tmp); } catch {}',
          '            return lastInfo;',
          '          }',
          '        }',
          '      } catch {}',
          '      Thread.Sleep(200);',
          '    }',
          '    try { System.IO.File.Copy(tmp, outPath, true); } catch {}',
          '    try { System.IO.File.Delete(tmp); } catch {}',
          '    return lastInfo;',
          '  }',
          '  public static string WaitColor(long hwnd, string want, int ms) {',
          '    IntPtr h = new IntPtr(hwnd); string last = "-1,-1,-1";',
          '    var sw = System.Diagnostics.Stopwatch.StartNew();',
          '    while (sw.ElapsedMilliseconds < ms) {',
          '      try { last = Sample(h); } catch {}',
          '      string[] a = last.Split(\',\'); string[] w = want.Split(\',\');',
          '      if (a.Length == 3 && Math.Abs(int.Parse(a[0])-int.Parse(w[0]))<=22 && Math.Abs(int.Parse(a[1])-int.Parse(w[1]))<=22 && Math.Abs(int.Parse(a[2])-int.Parse(w[2]))<=22) return last;',
          '      Thread.Sleep(150);',
          '    }',
          '    return last;',
          '  }',
          '}',
        ].join('\n');
        const compileCmd = `Add-Type -ReferencedAssemblies System.Drawing,System.Windows.Forms -TypeDefinition @'\n${csSource}\n'@ -OutputType Library -OutputAssembly '${dllPath.replace(/'/g, "''")}'`;
        execFileSync('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(compileCmd, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 90_000, maxBuffer: 8 * 1024 * 1024 });

        const psLoad = `$ProgressPreference='SilentlyContinue'; Add-Type -Path '${dllPath.replace(/'/g, "''")}'`;
        const runPs = (body) => {
          const out = execFileSync('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(body, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
          return out.trim().split(/\r?\n/).filter(Boolean).pop()?.trim() || '';
        };

        const pngPaths = {
          graphite: path.join(ROOT, 'build', 'icon-graphite.png'),
          tsinghua: path.join(ROOT, 'build', 'icon-tsinghua.png'),
          wechat: path.join(ROOT, 'build', 'icon-wechat.png'),
          claude: path.join(ROOT, 'build', 'icon-claude.png'),
          ocean: path.join(ROOT, 'build', 'icon-ocean.png'),
        };
        const centers = await electronApp.evaluate(({ nativeImage }, files) => {
          const out = {};
          for (const [id, p] of Object.entries(files)) {
            const img = nativeImage.createFromPath(p);
            const { width, height } = img.getSize();
            const buf = img.getBitmap();
            const o = (Math.floor(height * 0.25) * width + Math.floor(width * 0.5)) * 4;
            out[id] = `${buf[o + 2]},${buf[o + 1]},${buf[o]}`;
          }
          return out;
        }, pngPaths);
        ok(centers.graphite === '51,65,85' && centers.tsinghua !== centers.graphite,
          '石墨任务栏徽章中心为石墨青灰 #334155 且与紫藤拉开色差', JSON.stringify(centers));

        const initialPixel = runPs(`${psLoad}\nWrite-Output ([ClabIconProbe]::WaitColor(${hwnd}, '${centers.graphite}', 8000))`);
        ok(initialPixel === centers.graphite, 'Electron 启动首帧窗口图标即石墨青灰徽章', `期望 ${centers.graphite}，实测 ${initialPixel}`);

        const stripA = path.join(TMP, 'taskbar-strip-a.png').replace(/\\/g, '/');
        const stripB = path.join(TMP, 'taskbar-strip-b.png').replace(/\\/g, '/');
        const stripCur = path.join(TMP, 'taskbar-strip-cur.png').replace(/\\/g, '/');
        runPs(`${psLoad}\n[ClabIconProbe]::CaptureStrip('${stripA}')`);
        await pickAccentInSettings(desktop, 'wechat');
        runPs(`${psLoad}\nWrite-Output ([ClabIconProbe]::WaitColor(${hwnd}, '${centers.wechat}', 8000))`);
        const boxB = runPs(`${psLoad}\nWrite-Output ([ClabIconProbe]::CaptureSettled('${stripB}', '${stripA}', '${centers.wechat}', 10000))`);
        await pickAccentInSettings(desktop, 'claude');
        runPs(`${psLoad}\nWrite-Output ([ClabIconProbe]::WaitColor(${hwnd}, '${centers.claude}', 8000))`);
        const boxC = runPs(`${psLoad}\nWrite-Output ([ClabIconProbe]::CaptureSettled('${stripCur}', '${stripA}', '${centers.claude}', 10000))`);
        const iconBox = runPs(`${psLoad}\nWrite-Output ([ClabIconProbe]::FindIconBox('${stripA}', '${stripB}', '${stripCur}'))`);
        ok(!!iconBox, '从两次切换的任务栏截屏差集交集定位到本应用任务栏图标框', `box=${iconBox} B=${boxB} C=${boxC}`);

        const prevFrame = path.join(TMP, 'taskbar-strip-prev.png').replace(/\\/g, '/');
        fs.copyFileSync(stripA, prevFrame);
        for (const preset of ['wechat', 'claude', 'ocean', 'tsinghua', 'graphite']) {
          const want = centers[preset];
          await pickAccentInSettings(desktop, preset);
          const got = runPs(`${psLoad}\nWrite-Output ([ClabIconProbe]::WaitColor(${hwnd}, '${want}', 8000))`);
          const match = got.split(',').length === 3 && got.split(',').every((v, i) => Math.abs(+v - +want.split(',')[i]) <= 5);
          ok(match, `窗口 HWND 图标随「${preset}」切换（WM_GETICON 背景点像素匹配）`, `期望 ${want}，实测 ${got}`);

          const info = runPs(`${psLoad}\nWrite-Output ([ClabIconProbe]::WaitAppearedColor('${stripCur}', '${prevFrame}', '${want}', 8000))`);
          const [boxNow = '', tbGot = '-1,-1,-1'] = info.split('|');
          const tbVals = tbGot.split(',').map(Number);
          const tbNearest = tbVals.length === 3 && tbVals.every(v => Number.isFinite(v) && v >= 0)
            ? Object.keys(centers).reduce((best, id) => {
                const c = centers[id].split(',').map(Number);
                const d = (c[0] - tbVals[0]) ** 2 + (c[1] - tbVals[1]) ** 2 + (c[2] - tbVals[2]) ** 2;
                return d < best.d ? { id, d } : best;
              }, { id: null, d: Infinity }).id
            : null;
          ok(!!boxNow && tbNearest === preset, `★ 真实 Windows 任务栏绘制像素随「${preset}」切换（图标内框中位色最近邻匹配）`, `期望 ${want}（${preset}），实测 ${tbGot} box=${boxNow || '未找到'}`);

          if (!boxNow) continue;
          fs.copyFileSync(stripCur, prevFrame);

          if (preset === 'ocean') {
            fs.copyFileSync(stripCur, path.join(OUT, 'windows-taskbar-ocean-strip.png'));
            await desktop.screenshot({ path: path.join(OUT, 'electron-ocean-taskbar-icon.png') });
          }
        }
        await new Promise(r => setTimeout(r, 300));
        ok(['wechat', 'claude', 'ocean', 'tsinghua', 'graphite'].every(id => mainOut.includes(`preset=${id}`)),
          '主进程记录每次原生图标切换日志且全部来自 preload IPC', (mainOut.match(/\[AccentIcon\][^\r\n]*/g) || []).join(' | '));
      } else {
        ok(true, '非 Windows 平台跳过 WM_GETICON 像素探针（dock/窗口 setIcon 路径已静态覆盖）');
      }
    } catch (err) {
      ok(false, 'Electron 原生任务栏图标端到端验证执行成功', String(err?.stack || err).slice(0, 500));
    } finally {
      if (electronApp) {
        try { await electronApp.close(); } catch { try { electronApp.process().kill(); } catch {} }
      }
    }
  }
} finally {
  if (srv) await stopServer(srv.child, srv.baseUrl);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 句柄延迟释放不影响测试结果 */ }
}

console.log(`\n主题色预设验证：${total - failures.length}/${total} 通过`);
if (failures.length) {
  console.log('失败项：\n  - ' + failures.join('\n  - '));
  process.exit(1);
}
console.log('✓ 全部通过');
