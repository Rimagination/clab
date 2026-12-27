// 关闭确认、旧版偏好兼容与设置页。运行前构建 Web 界面。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { buildClosePrompt } from '../electron/close-policy';

const ROOT = process.cwd();
const TMP = path.join(ROOT, '.tmp', `a154-close-${Date.now()}`);
const DATA = path.join(TMP, 'data');
const SHOTS = path.join(ROOT, '.tmp', 'a154-close-behavior');
const SYSTEM_CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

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

function freePort() {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function killTree(child: ReturnType<typeof spawn> | null) {
  if (!child || child.exitCode != null) return;
  spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
    stdio: 'ignore',
    windowsHide: true,
    timeout: 10000, // 沙箱拦 reg.exe/sc.exe 时 taskkill 可能挂起，别让 spawnSync 永久阻塞
  });
}

const json = async (res: Response) => {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { _raw: text.slice(0, 300) };
  }
};

async function waitReady(
  base: string,
  child: ReturnType<typeof spawn>,
  timeoutMs = 90000
) {
  const deadline = Date.now() + timeoutMs;
  let log = '';
  child.stdout?.on('data', d => (log += String(d)));
  child.stderr?.on('data', d => (log += String(d)));
  while (Date.now() < deadline) {
    if (child.exitCode != null) return { ready: false, log };
    try {
      const res = await fetch(`${base}/api/preferences`);
      if (res.ok) return { ready: true, log };
    } catch {
      /* 还没起来 */
    }
    await new Promise(r => setTimeout(r, 400));
  }
  return { ready: false, log };
}

function resolveChrome(): string | null {
  if (fs.existsSync(SYSTEM_CHROME)) return SYSTEM_CHROME;
  const root = path.join(process.env.LOCALAPPDATA || '', 'ms-playwright');
  const dirs = fs.existsSync(root)
    ? fs
        .readdirSync(root)
        .filter(d => /^chromium-\d+$/.test(d))
        .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
    : [];
  for (const d of dirs) {
    const exe = path.join(root, d, 'chrome-win64', 'chrome.exe');
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

// 实际窗口与原生关闭入口另见 verify-startup-modes.mjs。
for (const english of [false, true]) {
  for (const detached of [true, false]) {
    for (const tray of [true, false]) {
      for (const monitor of [true, false]) {
        for (const running of [0, 1, 4]) {
          const prompt = buildClosePrompt('request', { english, detached, tray, monitor, running });
          const actions = prompt.choices.map(item => item.action);
          const expected = [...(monitor ? ['float'] : []), ...(tray ? ['tray'] : []), 'cancel', 'quit'];
          const status = detached ? /继续运行|keep running/ : /停止|stops running/;
          ok(prompt.id === 'request' && actions.join() === expected.join() && status.test(prompt.detail)
            && (!running || prompt.detail.includes(english && running === 1 ? 'One' : String(running))),
            [english ? 'en' : 'zh', detached ? '独立服务' : '内置服务', running, ...expected].join(' '));
        }
      }
    }
  }
}

let child: ReturnType<typeof spawn> | null = null;
let port = await freePort();
let base = `http://127.0.0.1:${port}`;

try {
  console.log('\n[2] 偏好层：旧值统一为每次询问，非法值拒绝');
  {
    child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
      cwd: ROOT,
      windowsHide: true,
      env: { ...process.env, PORT: String(port), CLAB_DATA_DIR: DATA, NODE_OPTIONS: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const ready = await waitReady(base, child);
    ok(ready.ready, '服务端起得来', ready.ready ? base : ready.log.slice(-300));

    const initial = await json(await fetch(`${base}/api/preferences`));
    ok(typeof initial.closeBehavior === 'undefined', '全新 dataDir 下没有 closeBehavior（默认由前端/主进程给）');

    for (const value of ['tray', 'ask', 'bar', 'icon', 'quit']) {
      const r = await fetch(`${base}/api/preferences`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ closeBehavior: value }),
      });
      const saved = await json(r);
      ok(r.status === 200 && saved.closeBehavior === 'ask', `PATCH closeBehavior=${value} 被接受`, `status=${r.status}`);
    }

    const file = path.join(DATA, 'preferences.json');
    ok(fs.existsSync(file), '落到 dataDir/preferences.json', file);
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf-8'));
    ok(onDisk.closeBehavior === 'ask', '仅保留每次询问');

    // null 是「清空」语义（下面单独验），这里只打非法的**值**
    const badValues: Array<[string, string]> = [
      ['中文值', '"托盘"'],
      ['数字', '1'],
      ['布尔', 'true'],
      ['数组', '[]'],
    ];
    for (const [label, raw] of badValues) {
      const r = await fetch(`${base}/api/preferences`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: `{"closeBehavior":${raw}}`,
      });
      const j = await json(r);
      ok(r.status === 400 && typeof j.error === 'string', `${label} → 400（不静默纠正）`, `status=${r.status}`);
    }

    const cleared = await json(
      await fetch(`${base}/api/preferences`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ closeBehavior: null }),
      })
    );
    ok(!('closeBehavior' in cleared), 'null 清空已设置的偏好');

    // 真跨进程：进程内缓存会让「没落盘」看起来也对
    killTree(child);
    child = null;
    port = await freePort();
    base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
      cwd: ROOT,
      windowsHide: true,
      env: { ...process.env, PORT: String(port), CLAB_DATA_DIR: DATA, NODE_OPTIONS: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const again = await waitReady(base, child);
    ok(again.ready, '换端口重新起进程', again.ready ? base : again.log.slice(-300));
    // 先写一个值再重启，才有东西可验
    await fetch(`${base}/api/preferences`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ closeBehavior: 'tray' }),
    });
    killTree(child);
    child = null;
    port = await freePort();
    base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
      cwd: ROOT,
      windowsHide: true,
      env: { ...process.env, PORT: String(port), CLAB_DATA_DIR: DATA, NODE_OPTIONS: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const third = await waitReady(base, child);
    ok(third.ready, '第二次重启服务端', third.ready ? base : third.log.slice(-300));
    const after = await json(await fetch(`${base}/api/preferences`));
    ok(after.closeBehavior === 'ask', '重启后仍为每次询问', `got ${after.closeBehavior}`);
  }

  console.log('\n[3] 设置页：常规分区里的「关闭窗口时」说明');
  {
    const CHROME = resolveChrome();
    ok(!!CHROME, '找到可用的 Chrome/Chromium', CHROME || '');
    if (CHROME) {
      fs.mkdirSync(SHOTS, { recursive: true });
      const browser = await chromium.launch({ executablePath: CHROME, headless: true });
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      const errors: string[] = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => {
        if (m.type() === 'error') errors.push(m.text());
      });

      await page.goto(`${base}/settings`, { waitUntil: 'domcontentloaded' });
      // 关闭窗口和链接行为都在「常规」。
      await page.locator('[data-settings-section="profile"]').first().click();
      await page.waitForSelector('[data-close-behavior-setting]', { timeout: 15000 });

      ok(/每次询问|Ask every time/.test(await page.locator('[data-close-behavior-setting]').innerText()), '显示每次询问');
      ok(await page.locator('[data-close-behavior-select]').count() === 0, '不能设置直接关闭');

      const linkTrigger = await page.evaluate(() => {
        const trigger = document.querySelector('[data-link-open-select]') as HTMLElement | null;
        return {
          role: trigger?.getAttribute('role') ?? '',
          expanded: trigger?.getAttribute('aria-expanded') ?? '',
          count: document.querySelectorAll('[data-link-open-option]').length,
          selected:
            document
              .querySelector('[data-link-open-option][aria-selected="true"]')
              ?.getAttribute('data-link-open-option') ?? '',
        };
      });
      ok(
        linkTrigger.role === 'combobox' && linkTrigger.expanded === 'false' && linkTrigger.count === 2,
        '链接打开方式：combobox + 两档 + 默认收起',
        `${linkTrigger.role}/${linkTrigger.count}/${linkTrigger.expanded}`
      );
      // 2026-11-21 用户拍板：正文链接默认走右侧工作区，不再默认系统浏览器。
      ok(linkTrigger.selected === 'in-app', '链接打开方式默认选中应用内打开', linkTrigger.selected);

      await page.screenshot({ path: path.join(SHOTS, 'settings-appearance.png') });
      ok(errors.length === 0, '页面零控制台错误', errors.slice(0, 2).join(' | ') || '干净');
      await browser.close();
    }
  }

} catch (e) {
  console.log(`\n✗ 运行异常：${(e as Error)?.stack || e}`);
  failures.push('运行异常');
} finally {
  killTree(child);
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* 临时目录删不掉不影响结论 */
  }
}

console.log(`\n${failures.length ? '✗' : '✓'} A154 关闭窗口行为：${pass}/${pass + fail} 通过`);
if (failures.length) {
  console.log('失败项：\n' + failures.map(f => `  · ${f}`).join('\n'));
  process.exit(1);
}
