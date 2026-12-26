/**
 * 验证品牌图标资产、标题栏和关于页里的应用图标。
 * 运行：node scripts/verify-logo.mjs（界面层需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, mkdir, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import process from 'node:process';
import { chromium } from 'playwright-core';
import { pngSize, icoSizes, SRC } from './make-icons.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check');
const CHROME = process.env.CLAB_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const failures = [];
const checks = { total: 0 };
function ok(cond, label, detail) {
  checks.total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}

/* ── [1] 资产层 ─────────────────────────────────────────────────── */

console.log('\n[1] 资产层：设计源 / ICO 容器 / PNG 尺寸 / 应用引用');

async function read(p) {
  return readFile(join(ROOT, p));
}

// 1a. 设计源：彩色徽章位图
//
// 2026-10-29：这里原来验的是「几何 SVG 母版」—— 黑底、7 根白爻、白描边、
// 只有黑白两个色值、圆角 28。Logo 换成设计稿位图后这些断言全部失效
// （位图没有 rect 可数、没有色值可枚举），改成验「源在、尺寸够、是真 PNG」。
{
  ok(existsSync(SRC), '设计源 build/logo-source.png 存在');
  const src = await read('build/logo-source.png');
  const s = pngSize(src);
  ok(!!s && s.width === s.height && s.width >= 512, '设计源是 ≥512 的正方形 PNG', `${s?.width}x${s?.height}`);
  // PNG 魔数：扩展名对但内容不是 PNG（比如被存成 WebP）会让后面整条链静默出错
  ok(src.toString('latin1', 1, 4) === 'PNG', '设计源是真正的 PNG（魔数校验）');
}

// 1b. 界面标记与 favicon：同一源图生成，各自尺寸对得上
{
  const logo = pngSize(await read('src/assets/app-logo.png'));
  ok(logo?.width === 256 && logo?.height === 256, 'src/assets/app-logo.png 是 256×256', `${logo?.width}x${logo?.height}`);
  const fav32 = pngSize(await read('public/favicon.png'));
  const fav16 = pngSize(await read('public/favicon-16.png'));
  ok(fav32?.width === 32, 'public/favicon.png 是 32×32', `${fav32?.width}`);
  ok(fav16?.width === 16, 'public/favicon-16.png 是 16×16', `${fav16?.width}`);
  // 旧的几何 SVG 已删除 —— 只留 `build/logo-source.png` 这一个真源。
  // 「文件不在」是肯定式，防止有人悄悄把旧资产加回来造成两套 Logo 并存。
  ok(!existsSync(join(ROOT, 'public/favicon.svg')), '旧 favicon.svg 已删除（只留位图真源）');
  ok(!existsSync(join(ROOT, 'src/assets/app-logo.svg')), '旧 app-logo.svg 已删除（只留位图真源）');
  ok(!existsSync(join(ROOT, 'build/icon.svg')), '旧 build/icon.svg 已删除（真源是 logo-source.png）');
}

// 1c. ICO 容器：主图标 7 尺寸、托盘 4 尺寸，条目全是 PNG
{
  const ico = await read('build/icon.ico');
  const tray = await read('build/tray-icon.ico');
  const wantIco = [16, 24, 32, 48, 64, 128, 256];
  const wantTray = [16, 20, 24, 32];
  ok(JSON.stringify(icoSizes(ico)) === JSON.stringify(wantIco), 'icon.ico 含 7 个标准尺寸', icoSizes(ico).join('/'));
  ok(JSON.stringify(icoSizes(tray)) === JSON.stringify(wantTray), 'tray-icon.ico 含托盘四档', icoSizes(tray).join('/'));
  // 逐条目验 PNG 魔数：容器尺寸对但内容是 BMP/空块，Windows 会显示裂图
  const allPngEntries = buf => {
    const count = buf.readUInt16LE(4);
    for (let i = 0; i < count; i++) {
      const start = buf.readUInt32LE(6 + i * 16 + 12);
      if (buf.toString('latin1', start, start + 4) !== '\x89PNG') return false;
    }
    return true;
  };
  ok(allPngEntries(ico), 'icon.ico 每个条目都是 PNG（Vista+ 格式）');
  ok(allPngEntries(tray), 'tray-icon.ico 每个条目都是 PNG');
  ok(ico.length > 6 + 16 * 7, 'icon.ico 体积合理（不是空壳）', `${ico.length} B`);
}

// 1d. PNG 尺寸：窗口 256 / 关于页与官网 512，且 512 两份同源
{
  const png256 = pngSize(await read('build/icon.png'));
  ok(png256?.width === 256 && png256?.height === 256, 'build/icon.png 是 256×256', `${png256?.width}x${png256?.height}`);
  const png512 = pngSize(await read('build/icon-512.png'));
  ok(png512?.width === 512, 'build/icon-512.png 是 512', `${png512?.width}`);
  const appIcon = await read('src/assets/app-icon.png');
  ok(Buffer.compare(appIcon, await read('build/icon-512.png')) === 0, '关于页图标与 icon-512 逐字节一致（同源，不会两张脸）');
  ok(pngSize(appIcon)?.width === 512, '关于页图标 512×512');
  // A150：`site/assets/icon*`（512 PNG + 52/104 WebP）的三条断言随官网目录一起移除。
  // 那三个文件只服务于落地页的 favicon / 主屏图标，应用内一个都不引用；
  // 官网整体下架后留在这里会变成「断言一个不存在的文件」，而修法只有两种：
  // 要么让 make-icons 继续把 site/ 重建出来（等于没删），要么删断言。选了后者。
}

// 1e. 接线：关于页、favicon、托盘和打包配置
{
  const about = await read('src/components/AboutPanel.tsx').then(b => b.toString('utf8'));
  ok(about.includes('src={accentLogoFor(accent)}') && about.includes('data-about-logo={accent}'), '关于页引用当前主题的应用图标');
  const html = await read('index.html').then(b => b.toString('utf8'));
  ok(html.includes('href="/favicon.png"'), 'index.html 引用 /favicon.png（32px）');
  ok(html.includes('href="/favicon-16.png"'), 'index.html 另给 16px 一份（标签页不缩大图）');
  ok(!html.includes('href="/favicon.svg"'), 'index.html 不再引用旧 favicon.svg');

  const main = await read('electron/main.ts').then(b => b.toString('utf8'));
  ok(main.includes('new Tray(') && main.includes('tray-icon.ico'), '主进程创建托盘并用 tray-icon.ico');
  ok(/join\(__dirname, 'icon\.png'\)/.test(main), '窗口图标仍指向 dist-electron/icon.png');
  const buildElectron = await read('scripts/build-electron.mjs').then(b => b.toString('utf8'));
  ok(buildElectron.includes("cp('build/tray-icon.ico'"), 'build-electron.mjs 拷贝托盘图标进 dist-electron/');
  const yml = await read('electron-builder.yml').then(b => b.toString('utf8'));
  ok(yml.includes('icon: build/icon.ico'), 'electron-builder 仍用 build/icon.ico（exe/快捷方式/任务栏/Alt+Tab 五处同源）');
}

/* ── [2] 界面层 ─────────────────────────────────────────────────── */

console.log('\n[2] 界面层：产品名与关于页图标（需 dist/）');

if (!existsSync(join(DIST, 'index.html'))) {
  console.log('  ⚠ 找不到 dist/index.html，跳过界面层（先 npm run build）');
} else {
  const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.json': 'application/json; charset=utf-8',
  };
  const server = createServer(async (req, res) => {
    try {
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
    } catch (e) {
      res.writeHead(500).end(String(e));
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  await mkdir(OUT, { recursive: true });

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });

  /** 深浅主题分别检查标题栏与关于页。 */
  async function checkLogo(scheme) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: scheme });
    /**
     * 拦掉 /api/**，喂最小夹具。
     *
     * 这个静态服务只 serve dist，**不代理 API** —— 不拦的话前端的
     * `/api/models`、`/api/sessions` 会拿到 index.html，`JSON.parse` 撞上
     * `<!DOCTYPE` 然后 `console.error`，把「控制台零错误」染红（实测报错原文：
     * `Unexpected token '<', "<!DOCTYPE "... is not valid JSON`）。
     *
     * 会话页有当前会话时，标题栏才提供收起二级栏的开关。
     */
    const session = { id: 'titlebar', title: 'Title bar', agent_id: 'codex', kind: 'direct', created_at: new Date().toISOString() };
    await ctx.route('**/api/**', route => {
      const url = route.request().url();
      const json = body =>
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      if (/\/api\/models/.test(url)) return json({ models: [] });
      if (/\/api\/sessions\/titlebar(?:\?|$)/.test(url)) return json({ session, messages: [] });
      if (/\/api\/sessions/.test(url)) return json({ sessions: [session] });
      if (/\/api\/agents/.test(url)) return json({ agents: [] });
      if (/\/api\/runs\/active/.test(url)) return json({ runs: [] });
      return json({});
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', m => {
      if (m.type() === 'error') errors.push(m.text());
    });
    page.on('pageerror', e => errors.push(String(e)));
    await page.goto(base + '/chat/titlebar', { waitUntil: 'networkidle' });
    const product = page.locator('[data-titlebar-product]');
    const styles = await product.evaluate(async el => {
      const logo = el.querySelector('img');
      await logo?.decode().catch(() => {});
      const logoRect = logo?.getBoundingClientRect();
      const nameRect = el.querySelector('span')?.getBoundingClientRect();
      const bar = el.closest('[data-titlebar]');
      const type = getComputedStyle(el);
      return {
        name: el.textContent.trim(),
        logoLeft: logoRect ? Math.round(logoRect.left - bar.getBoundingClientRect().left) : null,
        logoSize: logoRect ? `${logoRect.width}×${logoRect.height}` : null,
        logoDecoded: logo?.naturalWidth === 256,
        nameGap: logoRect && nameRect ? Math.round(nameRect.left - logoRect.right) : null,
        barBg: getComputedStyle(bar).backgroundColor,
        typography: [type.fontSize, type.lineHeight, type.fontWeight].join(' / '),
        logo: logo?.currentSrc,
      };
    });
    ok(styles.name === 'Clab', scheme + ' · 标题栏显示产品名 Clab', styles.name);
    ok(styles.logoDecoded && styles.logoSize === '22×22', scheme + ' · 标志成功显示为 22×22', styles.logoSize);
    ok(styles.logoLeft >= 12 && styles.logoLeft <= 24 && styles.nameGap === 8,
      scheme + ' · 标志靠左并位于产品名左侧', `边距 ${styles.logoLeft}px，间隔 ${styles.nameGap}px`);
    ok(styles.typography === '14px / 20px / 700', scheme + ' · 产品名的字号、行高与字重', styles.typography);
    const toggle = page.locator('[data-titlebar] button[data-sidebar-toggle]');
    const expanded = await toggle.getAttribute('aria-expanded');
    await toggle.focus();
    await page.keyboard.press('Enter');
    ok(['true','false'].includes(expanded) && !!await toggle.getAttribute('aria-label') &&
      (await toggle.getAttribute('aria-expanded')) === String(expanded === 'false'),
      scheme + ' · 标题栏的二级栏开关可用键盘操作');
    await toggle.press('Enter');
    await page.locator('[data-titlebar]').screenshot({ path: join(OUT, 'logo-titlebar-' + scheme + '.png') });

    await page.goto(base + '/settings?section=about', { waitUntil: 'networkidle' });
    const aboutImage = page.locator('.tc-about-tile img');
    await aboutImage.waitFor();
    const decoded = await aboutImage.evaluate(async img => {
      await img.decode().catch(() => {});
      return img.naturalWidth;
    });
    ok(decoded === 256 && (await aboutImage.evaluate(img => img.currentSrc)) === styles.logo,
      scheme + ' · 关于页图标成功解码且与标题栏一致', decoded + 'px');
    await page.close();
    await ctx.close();
    return { errors, barBg: styles.barBg };
  }

  const light = await checkLogo('light');
  const dark = await checkLogo('dark');
  // 主题真的翻了才算数：否则「深色态断言全过」可能是上下文没进深色，
  // 断言就退化成了把浅色态跑两遍。
  ok(light.barBg !== dark.barBg, '明暗两态的标题条底色确实不同（上下文真的切了主题）',
    `${light.barBg} vs ${dark.barBg}`);

  // 两种 favicon 均可访问，且响应是有效 PNG。
  for (const [file, wantType] of [['/favicon.png', 'png'], ['/favicon-16.png', 'png']]) {
    const ctx = await browser.newContext();
    const r = await ctx.request.get(base + file);
    ok(r.status() === 200, `${file} 可访问（200）`, String(r.status()));
    ok((r.headers()['content-type'] || '').includes(wantType),
      `${file} Content-Type 是 image/${wantType}`, r.headers()['content-type']);
    const body = await r.body();
    ok(body.length > 200, `${file} 不是空壳`, `${body.length} B`);
    // PNG 魔数：扩展名对但内容不是 PNG（被中间件改写/回落到 index.html）会在这里露出来
    ok(body.toString('latin1', 1, 4) === 'PNG', `${file} 是真正的 PNG`, body.toString('latin1', 1, 4));
    await ctx.close();
  }

  // dist 里关于页图标在位（AboutPanel 走 hashed 资源）
  {
    const files = await readdir(join(DIST, 'assets'));
    const hit = files.find(f => /^app-logo-graphite-.*\.png$/.test(f));
    ok(!!hit, 'dist/assets 里有关于页图标资产', hit ?? '未找到');
    if (hit) {
      const ctx = await browser.newContext();
      const r = await ctx.request.get(base + '/assets/' + hit);
      const buf = await r.body();
      const size = pngSize(buf);
      ok(r.status() === 200 && size?.width === 256 && size.height === 256, '石墨图标可访问且为 256', `${r.status()} ${size?.width}x${size?.height}`);
      await ctx.close();
    }
  }

  ok(light.errors.length === 0, '浅色态控制台零错误', light.errors.slice(0, 2).join(' | ').slice(0, 160));
  ok(dark.errors.length === 0, '深色态控制台零错误', dark.errors.slice(0, 2).join(' | ').slice(0, 160));

  await browser.close();
  server.close();
}

/* ── 汇总 ──────────────────────────────────────────────────────── */

console.log('\n[3] 目视层：截图已落 .render-check/logo-titlebar-*.png');
console.log('    （16px 托盘/任务栏的清晰度只能人眼看，脚本不假装能验）');

if (failures.length > 0) {
  console.error(`\n✗ ${failures.length} 项失败（共 ${checks.total} 项）：`);
  failures.forEach((f, i) => console.error(`  ${i + 1}. ${f}`));
  process.exit(1);
}
console.log(`\n✓ ${checks.total}/${checks.total} 全部通过`);
