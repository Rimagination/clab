/**
 * 生成五档主题色对应的任务栏/窗口原生图标：
 *   build/icon-<preset>.ico  7 档多尺寸 ICO（Windows 任务栏按 DPI 自选，独立文件名避开图标缓存）
 *   build/icon-<preset>.png  256×256 PNG（macOS Dock / Linux 窗口图标）
 *
 *   graphite → 石墨青灰 #334155 底白蟹（与紫色预设拉开区分，避免两档紫蟹撞车）
 *   tsinghua / wechat / claude / ocean → src/assets/app-logo-<preset>.png 原配色
 *
 * 彩色源图是直角满版方形，统一套与 scripts/make-icons.mjs 一致的 0.22 圆角透明裁剪。
 *
 * 用法：node scripts/make-accent-taskbar-icons.mjs
 */

import { chromium } from 'playwright-core';
import { mkdir, readFile, writeFile, cp } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { buildIco, pngSize, icoSizes } from './make-icons.mjs';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TASKBAR_ICON_PRESETS = ['graphite', 'tsinghua', 'wechat', 'claude', 'ocean'];
export const SIZES_ACCENT_ICO = [16, 24, 32, 48, 64, 128, 256];

const GRAPHITE_BG = [51, 65, 85]; // #334155

async function main() {
  const browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });
  try {
    const page = await browser.newPage();
    await mkdir(path.join(ROOT, 'build'), { recursive: true });

    for (const preset of TASKBAR_ICON_PRESETS) {
      const srcName = preset === 'graphite' ? 'app-logo.png' : `app-logo-${preset}.png`;
      const srcB64 = (await readFile(path.join(ROOT, 'src/assets', srcName))).toString('base64');
      const recolorTo = preset === 'graphite' ? GRAPHITE_BG : null;
      const pngs = [];
      for (const size of SIZES_ACCENT_ICO) {
        await page.setViewportSize({ width: size, height: size });
        await page.setContent('<!doctype html><html><body style="margin:0;background:transparent"><canvas id="c"></canvas></body></html>');
        const dataUrl = await page.evaluate(async ([b64, px, targetBg]) => {
          const img = new Image();
          img.src = 'data:image/png;base64,' + b64;
          await img.decode();
          const canvas = document.getElementById('c');
          canvas.width = px;
          canvas.height = px;
          const ctx = canvas.getContext('2d');
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.beginPath();
          ctx.roundRect(0, 0, px, px, px * 0.22);
          ctx.clip();
          ctx.drawImage(img, 0, 0, px, px);
          if (targetBg) {
            // 源图是紫底 (98,4,108) + 白蟹；按到白蟹方向的投影长度解混出覆盖率 t，
            // 再把底色替换为石墨青灰、前景保持纯白，抗锯齿边缘与原 alpha 一起保留。
            const srcBg = [98, 4, 108];
            const d = [255 - srcBg[0], 255 - srcBg[1], 255 - srcBg[2]];
            const denom = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
            const imageData = ctx.getImageData(0, 0, px, px);
            const pxArr = imageData.data;
            for (let i = 0; i < pxArr.length; i += 4) {
              if (pxArr[i + 3] === 0) continue;
              const t = Math.max(0, Math.min(1,
                ((pxArr[i] - srcBg[0]) * d[0] + (pxArr[i + 1] - srcBg[1]) * d[1] + (pxArr[i + 2] - srcBg[2]) * d[2]) / denom
              ));
              pxArr[i] = Math.round(targetBg[0] + t * (255 - targetBg[0]));
              pxArr[i + 1] = Math.round(targetBg[1] + t * (255 - targetBg[1]));
              pxArr[i + 2] = Math.round(targetBg[2] + t * (255 - targetBg[2]));
            }
            ctx.putImageData(imageData, 0, 0);
          }
          return canvas.toDataURL('image/png');
        }, [srcB64, size, recolorTo]);
        pngs.push({ size, data: Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64') });
      }

      const ico = buildIco(pngs);
      const png256 = pngs.find(p => p.size === 256).data;
      if (preset === 'graphite') {
        await writeFile(path.join(ROOT, 'src/assets/app-logo-graphite.png'), png256);
        await writeFile(path.join(ROOT, 'public/favicon.png'), pngs.find(p => p.size === 32).data);
        await writeFile(path.join(ROOT, 'public/favicon-16.png'), pngs.find(p => p.size === 16).data);
        console.log('✓ src/assets/app-logo-graphite.png 与 public/favicon*.png 已用石墨青灰徽章');
      }
      const icoPath = path.join(ROOT, 'build', `icon-${preset}.ico`);
      const pngPath = path.join(ROOT, 'build', `icon-${preset}.png`);
      await writeFile(icoPath, ico);
      await writeFile(pngPath, png256);

      const gotIco = icoSizes(ico);
      const gotPng = pngSize(png256);
      if (JSON.stringify(gotIco) !== JSON.stringify(SIZES_ACCENT_ICO) || gotPng?.width !== 256 || gotPng?.height !== 256) {
        throw new Error(`生成尺寸自检失败：${preset} ico=[${gotIco}] png=${gotPng?.width}x${gotPng?.height}`);
      }

      const electronOut = path.join(ROOT, 'dist-electron');
      await mkdir(electronOut, { recursive: true });
      await cp(icoPath, path.join(electronOut, `icon-${preset}.ico`));
      await cp(pngPath, path.join(electronOut, `icon-${preset}.png`));
      console.log(`✓ icon-${preset}.ico [${gotIco.join('/')}] + icon-${preset}.png 256×256（已同步到 dist-electron/）`);
    }
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error('✗ 生成主题色任务栏图标失败:', err);
    process.exit(1);
  });
}
