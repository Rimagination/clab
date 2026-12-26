/**
 * P1-A 验证：工作区浏览器 Design Mode 元素拾取（纯函数 + 安全与接线契约）。
 *
 * 运行：npx tsx scripts/verify-design-mode.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  clampCaptureRect,
  formatDesignPickPrompt,
  type DesignElementPick,
} from '../shared/design-mode.js';
import { splitChatAttachments } from '../shared/pasted-image.js';

let passed = 0;
const failures: string[] = [];

function ok(cond: boolean, label: string, detail?: string) {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failures.push(detail ? `${label} —— ${detail}` : label);
    console.error(`  ✗ ${label}${detail ? ` —— ${detail}` : ''}`);
  }
}

function read(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
}

console.log('[1] 局部截图裁剪边界');
{
  const normal = clampCaptureRect({ x: 40, y: 60, width: 200, height: 80 }, { width: 800, height: 600 }, 8);
  ok(
    normal?.x === 32 && normal.y === 52 && normal.width === 216 && normal.height === 96,
    '正常元素四周留 8px 留白',
    JSON.stringify(normal)
  );

  const edge = clampCaptureRect({ x: 2, y: 3, width: 400, height: 300 }, { width: 320, height: 240 }, 8);
  ok(
    edge?.x === 0 && edge.y === 0 && edge.width === 320 && edge.height === 240,
    '贴边与超大元素被安全夹在视口范围内',
    JSON.stringify(edge)
  );

  const offscreen = clampCaptureRect({ x: 900, y: 700, width: 50, height: 50 }, { width: 800, height: 600 }, 8);
  ok(offscreen === null, '视口外元素返回 null 不触发越界截图');
}

console.log('[2] 上下文格式化与 Clab 图片附件协议兼容');
{
  const screenshotPath = 'C:\\Temp\\clab-paste\\paste-1730000000000-ab12cd.png';
  const pick: DesignElementPick = {
    url: 'http://localhost:5173/demo',
    title: 'Demo',
    tag: 'button',
    selector: 'header > button.cta',
    text: '立即开始',
    outerHTML: '<button class="cta">立即开始</button>',
    rect: { x: 24, y: 120, width: 140, height: 40 },
    viewport: { width: 600, height: 800 },
    styles: {
      display: 'inline-flex',
      'font-size': '14px',
      padding: '8px 16px',
    },
    screenshotPath,
  };

  const prompt = formatDesignPickPrompt(pick, '把这个按钮圆角改成 8px');
  ok(prompt.startsWith('把这个按钮圆角改成 8px'), '包含用户补充说明');
  ok(prompt.includes('`header > button.cta`') && prompt.includes('140 × 40 px'), '包含选择器与尺寸');
  ok(prompt.includes('display: inline-flex;') && prompt.includes('<button class="cta">'), '包含样式与 HTML');

  const split = splitChatAttachments(prompt);
  ok(!!split && split.files.length === 1, '末尾附件块可被 splitChatAttachments 正确识别');
  ok(
    split?.files[0]?.imageUrl === '/api/chat/attachment-image/paste-1730000000000-ab12cd.png',
    '局部截图自动解析为消息区图片路由',
    JSON.stringify(split?.files)
  );
}

console.log('[3] 安全边界与主进程/前端接线契约');
{
  const view = read('electron/browser-view.ts');
  const wpStart = view.indexOf('webPreferences');
  const wpBlock = view.slice(wpStart, wpStart + 400);
  ok(!/preload\s*:/.test(wpBlock), '契约：浏览器视图仍不配 preload');
  ok(/nodeIntegration:\s*false/.test(wpBlock) && /contextIsolation:\s*true/.test(wpBlock) && /sandbox:\s*true/.test(wpBlock), '契约：浏览器视图安全默认选项未放宽');
  ok(view.includes('capturePage(captureRect)') && view.includes("'clab:browser-design-pick'"), '契约：主进程负责裁剪截屏并推送拾取结果');

  const main = read('electron/main.ts');
  ok(
    main.includes("'clab:browser-design-mode'") &&
      /clab:browser-design-mode[\s\S]{0,160}rejectUntrustedIpc/.test(main),
    '契约：main 注册 clab:browser-design-mode 且带 senderFrame 来源校验'
  );

  const preload = read('electron/preload.cjs');
  ok(preload.includes('browserDesignMode(') && preload.includes('onBrowserDesignPick('), '契约：preload 暴露 Design Mode 桥接');

  const ui = read('src/components/WorkspaceBrowser.tsx');
  ok(
    ui.includes('data-browser-design-toggle') &&
      ui.includes('data-design-pick-card') &&
      ui.includes('setBrowserDesignMode(false)'),
    '契约：WorkspaceBrowser 含拾取开关、结果卡片与卸载清理'
  );
}

console.log(`\nDesign Mode 验证结果：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) process.exit(1);
