/**
 * 从 build/logo-source.png 生成应用标记、favicon 和 Windows 多尺寸 ICO。
 * 用法：node scripts/make-icons.mjs，依赖 playwright-core 和本机 Chrome。
 */

import { chromium } from 'playwright-core';
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CHROME = process.env.CLAB_CHROME || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  : 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');

/** 唯一设计源。换 logo 就换这个文件，再跑本脚本。 */
export const SRC = path.join(ROOT, 'build/logo-source.png');

/* ── 栅格化 ─────────────────────────────────────────────────────── */

let page;

/** 把满版 PNG 缩放到各标称尺寸，统一裁出透明圆角。 */
async function raster(size) {
  const b64 = (await readFile(SRC)).toString('base64');
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(
    `<!doctype html><html><head><meta charset="utf-8"><style>` +
      `html,body{margin:0;padding:0;background:transparent}` +
      `canvas{display:block}` +
      `</style></head><body><canvas id="c" width="${size}" height="${size}"></canvas></body></html>`
  );
  const dataUrl = await page.evaluate(
    async ([src, px]) => {
      const img = new Image();
      img.src = 'data:image/png;base64,' + src;
      await img.decode();
      const c = document.getElementById('c');
      const ctx = c.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.beginPath();
      ctx.roundRect(0, 0, px, px, px * 0.22);
      ctx.clip();
      ctx.drawImage(img, 0, 0, px, px);
      return c.toDataURL('image/png');
    },
    [b64, size]
  );
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
}

/**
 * macOS 菜单栏模板图标：黑色字形 + 原 alpha（系统按明暗自动反色）。
 * 与 raster() 同一套圆角裁剪，只是把像素压成黑。
 */
async function rasterTemplate(size) {
  const b64 = (await readFile(SRC)).toString('base64');
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(
    `<!doctype html><html><head><meta charset="utf-8"><style>` +
      `html,body{margin:0;padding:0;background:transparent}` +
      `canvas{display:block}` +
      `</style></head><body><canvas id="c" width="${size}" height="${size}"></canvas></body></html>`
  );
  const dataUrl = await page.evaluate(
    async ([src, px]) => {
      const img = new Image();
      img.src = 'data:image/png;base64,' + src;
      await img.decode();
      const c = document.getElementById('c');
      const ctx = c.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.beginPath();
      ctx.roundRect(0, 0, px, px, px * 0.22);
      ctx.clip();
      ctx.drawImage(img, 0, 0, px, px);
      const data = ctx.getImageData(0, 0, px, px);
      for (let i = 0; i < data.data.length; i += 4) {
        data.data[i] = 0;
        data.data[i + 1] = 0;
        data.data[i + 2] = 0;
        // alpha 原样保留：模板图标靠 alpha 表达字形，系统负责着色
      }
      ctx.putImageData(data, 0, 0);
      return c.toDataURL('image/png');
    },
    [b64, size]
  );
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
}


/**
 * 手写 ICO 容器（PNG 压缩条目）。
 *
 * 为什么不用 Pillow 的 save(format='ICO')：用户机器上不一定有 Pillow，而 ICO
 * 格式本身很简单 —— 6 字节头 + 每条目 16 字节 + 原样内嵌 PNG。Vista 起
 * Windows 就支持 PNG 条目，256px 必须用 PNG（BMP 条目会爆体积）。
 */
export function buildIco(pngs) {
  const count = pngs.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);
  let offset = 6 + 16 * count;
  const entries = [];
  for (const p of pngs) {
    const e = Buffer.alloc(16);
    e.writeUInt8(p.size >= 256 ? 0 : p.size, 0); // 宽，256 记 0
    e.writeUInt8(p.size >= 256 ? 0 : p.size, 1); // 高，同上
    e.writeUInt8(0, 2); // 调色板色数（PNG 条目不用）
    e.writeUInt8(0, 3); // 保留
    e.writeUInt16LE(1, 4); // 色平面
    e.writeUInt16LE(32, 6); // 位深
    e.writeUInt32LE(p.data.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += p.data.length;
    entries.push(e);
  }
  return Buffer.concat([header, ...entries, ...pngs.map(p => p.data)]);
}

/** 读 PNG 的 IHDR，拿宽高（不依赖图像库） */
export function pngSize(buf) {
  if (buf.length < 24 || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** 读 ICO 的目录，返回各条目尺寸（自检用：确认没被悄悄合并成一张） */
export function icoSizes(buf) {
  const count = buf.readUInt16LE(4);
  const out = [];
  for (let i = 0; i < count; i++) {
    const off = 6 + i * 16;
    const w = buf.readUInt8(off);
    out.push(w === 0 ? 256 : w);
  }
  return out.sort((a, b) => a - b);
}

/* ── 主流程 ─────────────────────────────────────────────────────── */

const SIZES_ICO = [16, 24, 32, 48, 64, 128, 256];
/** 托盘单独一套：Windows 托盘按 DPI 取 16/20/24/32，不含大尺寸 */
const SIZES_TRAY = [16, 20, 24, 32];

async function main() {
  if (!existsSync(SRC)) {
    console.error(`✗ 找不到设计源：${SRC}`);
    process.exit(1);
  }
  if (!existsSync(CHROME)) {
    console.error(`✗ 找不到 Chrome：${CHROME}（可用 CLAB_CHROME 指定）`);
    process.exit(1);
  }
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  try {
    page = await browser.newPage();

    // 主图标（exe / 安装包 / 桌面与开始菜单快捷方式 / 任务栏固定 / Alt+Tab）
    const icoPngs = [];
    for (const s of SIZES_ICO) icoPngs.push({ size: s, data: await raster(s) });
    await writeFile(path.join(ROOT, 'build/icon.ico'), buildIco(icoPngs));

    // 托盘图标
    const trayPngs = [];
    for (const s of SIZES_TRAY) trayPngs.push({ size: s, data: await raster(s) });
    await writeFile(path.join(ROOT, 'build/tray-icon.ico'), buildIco(trayPngs));

    // macOS 菜单栏模板图标（黑色 + alpha，系统自动适配明暗），1x/2x 一套。
    // 文件名带 Template 后缀 + setTemplateImage(true) 才是原生模板图标。
    await writeFile(path.join(ROOT, 'build/tray-iconTemplate.png'), await rasterTemplate(16));
    await writeFile(path.join(ROOT, 'build/tray-iconTemplate@2x.png'), await rasterTemplate(32));

    // BrowserWindow 的 icon（256 足够，Windows 自行缩放）
    await writeFile(path.join(ROOT, 'build/icon.png'), await raster(256));
    await writeFile(path.join(ROOT, 'build/icon-512.png'), await raster(512));

    // 界面内标记 + 关于页大图
    await mkdir(path.join(ROOT, 'src/assets'), { recursive: true });
    await writeFile(path.join(ROOT, 'src/assets/app-logo.png'), await raster(256));
    await writeFile(path.join(ROOT, 'src/assets/app-icon.png'), await raster(512));

    // favicon：浏览器标签实际按 16/32 取，两个都给
    await mkdir(path.join(ROOT, 'public'), { recursive: true });
    await writeFile(path.join(ROOT, 'public/favicon.png'), await raster(32));
    await writeFile(path.join(ROOT, 'public/favicon-16.png'), await raster(16));

    // 自检：读回每个产物，确认容器里确实是多尺寸而不是被合并成一张
    const gotIco = icoSizes(await readFile(path.join(ROOT, 'build/icon.ico')));
    const gotTray = icoSizes(await readFile(path.join(ROOT, 'build/tray-icon.ico')));
    const png256 = pngSize(await readFile(path.join(ROOT, 'build/icon.png')));
    const png512 = pngSize(await readFile(path.join(ROOT, 'src/assets/app-icon.png')));

    console.log(`✓ 设计源 build/logo-source.png（紫底招潮蟹）`);
    console.log(`✓ build/icon.ico        尺寸 [${gotIco}]`);
    console.log(`✓ build/tray-icon.ico   尺寸 [${gotTray}]`);
    console.log(`✓ build/icon.png        ${png256?.width}x${png256?.height}`);
    console.log(`✓ build/icon-512.png / src/assets/app-icon.png  512x512`);
    console.log(`✓ src/assets/app-logo.png 256x256（界面内标记）`);
    console.log(`✓ public/favicon.png 32 / favicon-16.png 16`);

    const wantIco = JSON.stringify(SIZES_ICO);
    if (JSON.stringify(gotIco) !== wantIco) {
      console.error(`✗ icon.ico 尺寸不符：期望 ${wantIco}，实际 [${gotIco}]`);
      process.exit(1);
    }
    if (JSON.stringify(gotTray) !== JSON.stringify(SIZES_TRAY)) {
      console.error(`✗ tray-icon.ico 尺寸不符：期望 [${SIZES_TRAY}]，实际 [${gotTray}]`);
      process.exit(1);
    }
    if (png256?.width !== 256 || png512?.width !== 512) {
      console.error('✗ PNG 尺寸不符');
      process.exit(1);
    }
    console.log('自检通过。');
  } finally {
    await browser.close();
  }
}

// 直接执行才跑主流程 —— 被 verify-logo.mjs import 时只拿工具函数
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error('✗ 生成失败:', err);
    process.exit(1);
  });
}
