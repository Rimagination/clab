import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

const endpoint = 'http://127.0.0.1:43325';
const executable = 'D:\\Program Files\\WorkBuddy\\WorkBuddy.exe';
// The launcher now runs versions\<version>\WorkBuddy-app.exe. Accept only
// the installed renderer, never an arbitrary page on the debugging port.
const appPage = /^D:\\Program Files\\WorkBuddy\\(?:versions\\\d+(?:\.\d+){1,3}\\)?resources\\app\.asar\\renderer\\index\.html$/i;
const fuelStation = /^Buddy\s*加油站$/;
const claimedLabel = /^(?:今日已领取|今日已领|已领取)$/;
const claimLabel = /^(?:立即领取|领取今日礼包|领取今日积分|领取积分)(?:\s*\+?\d+\s*积分)?$/;
const expectedAccount = process.argv.find(arg => arg.startsWith('--account='))?.slice('--account='.length).trim();
const checkOnly = process.argv.includes('--check');

async function hasEndpoint() {
  try {
    const response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(1_500) });
    return response.ok && Boolean((await response.json()).webSocketDebuggerUrl);
  } catch {
    return false;
  }
}

// Windows workspace-write can reject child stdio pipes with EPERM. The
// process check needs only a yes/no result, and must fail closed on errors.
async function workBuddyRunning() {
  const query = "if (Get-Process -Name 'WorkBuddy*' -ErrorAction Stop | Where-Object { $_.ProcessName -in 'WorkBuddy','WorkBuddy-app' }) { exit 10 }; exit 0";
  const child = spawn(`${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    ['-NoProfile', '-NonInteractive', '-Command', query], { windowsHide: true, stdio: 'ignore', timeout: 8_000 });
  const [code] = await once(child, 'exit');
  if (code !== 0 && code !== 10) throw new Error('无法检查 WorkBuddy 进程，未启动应用。');
  return code === 10;
}

async function connectWorkBuddy() {
  if (!await hasEndpoint()) {
    if (await workBuddyRunning()) {
      throw new Error('WorkBuddy 已从普通入口打开，本次无法操作其窗口。请关闭 WorkBuddy 后重试。');
    }
    await access(executable);
    let child;
    try {
      child = spawn(executable, [
        '--remote-debugging-port=43325',
        '--remote-debugging-address=127.0.0.1',
      ], { detached: true, stdio: 'ignore', windowsHide: true });
      await once(child, 'spawn');
      child.unref();
    } catch (error) {
      throw new Error(`无法启动 WorkBuddy（${error.code ?? error.message}），请检查当前任务的应用启动权限。`);
    }
    for (let attempt = 0; attempt < 40 && !await hasEndpoint(); attempt++) {
      if (child.exitCode) throw new Error(`WorkBuddy 启动器退出（退出码 ${child.exitCode}），未执行领取。`);
      await wait(500);
    }
    if (!await hasEndpoint()) {
      throw new Error('WorkBuddy 启动后未能连接本机端口 43325，未执行领取。请先在桌面运行脚本的 --check 检查。');
    }
  }
  return chromium.connectOverCDP(endpoint, { timeout: 6_000 });
}

async function mainWindow(browser) {
  for (let attempt = 0; attempt < 32; attempt++) {
    for (const page of browser.contexts().flatMap(context => context.pages())) {
      if (!page.url().startsWith('file:') || !appPage.test(fileURLToPath(page.url()))) continue;
      const trigger = page.locator('.user-menu-trigger--workbuddy:not(.office-shell__account-trigger)').filter({ visible: true });
      if (await trigger.count() === 1) return { page, trigger };
    }
    await wait(500);
  }
  throw new Error('未找到已加载的 WorkBuddy 主窗口。');
}

async function openAccountMenu(trigger) {
  if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click({ timeout: 6_000 });
}

async function openCreditsSettings(browser, page, trigger) {
  const getSettings = async () => {
    for (const candidate of browser.contexts().flatMap(context => context.pages())) {
      if (candidate !== page && await candidate.getByText('套餐与积分', { exact: true }).filter({ visible: true }).count() === 1) {
        return candidate;
      }
    }
  };
  let settings = await getSettings();
  if (!settings) {
    await openAccountMenu(trigger);
    await page.locator('.user-menu-popover').getByText('设置', { exact: true }).click({ timeout: 6_000 });
    for (let attempt = 0; attempt < 20 && !settings; attempt++) {
      await wait(400);
      settings = await getSettings();
    }
  }
  if (!settings) throw new Error('未打开 WorkBuddy 套餐与积分设置。');
  const frame = settings.locator('iframe[src^="https://www.workbuddy.cn/console/client-login"]');
  if (await frame.count()) {
    await settings.getByText('通用', { exact: true }).click({ timeout: 6_000 });
    await frame.waitFor({ state: 'detached', timeout: 6_000 });
  }
  await settings.getByText('套餐与积分', { exact: true }).click({ timeout: 6_000 });
}

async function readOfficialBalance(browser, page, trigger) {
  await openCreditsSettings(browser, page, trigger);
  // Electron 的积分明细跨进程渲染，需要连接到它的 iframe 调试目标来读取可见文字。
  const version = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(2_000) });
  const { webSocketDebuggerUrl } = await version.json();
  const ws = new WebSocket(webSocketDebuggerUrl);
  const pending = new Map();
  let id = 0;
  ws.addEventListener('message', event => {
    const reply = JSON.parse(event.data);
    pending.get(reply.id)?.(reply);
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error('读取 WorkBuddy 积分页超时。'));
    }, 3_000);
    pending.set(requestId, reply => {
      clearTimeout(timer);
      pending.delete(requestId);
      if (reply.error) reject(new Error(reply.error.message));
      else resolve(reply.result);
    });
    ws.send(JSON.stringify({ id: requestId, method, params, sessionId }));
  });
  try {
    await once(ws, 'open', { signal: AbortSignal.timeout(3_000) });
    for (let attempt = 0; attempt < 30; attempt++) {
      const { targetInfos } = await send('Target.getTargets');
      const target = targetInfos.find(entry => {
        if (entry.type !== 'iframe') return false;
        const url = new URL(entry.url);
        return url.origin === 'https://www.workbuddy.cn' &&
          url.pathname === '/profile/credits-usage' && !url.searchParams.has('detail');
      });
      if (target) {
        const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
        const result = await send('Runtime.evaluate', {
          expression: 'document.body?.innerText ?? ""',
          returnByValue: true,
        }, sessionId);
        await send('Target.detachFromTarget', { sessionId });
        const text = result.result.value;
        const amount = typeof text === 'string' && text.match(/^[ \t]*(\d[\d,]*(?:\.\d+)?)\s+(?:总剩余积分|可用积分)[ \t]*$/m);
        if (amount) return Number(amount[1].replaceAll(',', ''));
      }
      await wait(500);
    }
    throw new Error('官方积分明细尚未显示余额。');
  } finally {
    ws.close();
  }
}

async function claimCredits() {
  if (process.platform !== 'win32' || !expectedAccount) throw new Error('请指定当前 Windows WorkBuddy 的账户名称。');
  const browser = await connectWorkBuddy();
  const { page, trigger } = await mainWindow(browser);
  const checkAccount = async () => {
    const name = (await trigger.locator('.user-menu-trigger-name').textContent({ timeout: 6_000 }))?.trim();
    if (name !== expectedAccount) throw new Error('当前 WorkBuddy 账户与定时任务绑定的账户不一致。');
  };
  await checkAccount();

  await openAccountMenu(trigger);
  const station = page.locator('.daily-checkin').filter({ has: page.getByText(fuelStation) });
  const activeStation = station.filter({ visible: true });
  const alreadyClaimed = activeStation.getByRole('button', { name: claimedLabel }).filter({ visible: true });
  const claim = activeStation.getByRole('button', { name: claimLabel }).filter({ visible: true });
  const action = alreadyClaimed.or(claim);
  const menuEntry = page.locator('.fuel-menu-entry').filter({ has: page.getByText(fuelStation) }).filter({ visible: true });
  try {
    // A visible bubble can still have an empty body until the menu entry is opened.
    await action.or(menuEntry).first().waitFor({ timeout: 15_000 });
  } catch {
    throw new Error('WorkBuddy 当前账户未显示「Buddy 加油站」入口，无法核实今日领取状态，未执行领取。');
  }
  if (!await action.count() && await menuEntry.count() === 1) {
    await menuEntry.click({ timeout: 6_000 });
  }
  await action.first().waitFor({ timeout: 14_000 }).catch(() => {
    throw new Error('加油站未显示可领取或已领取状态，未执行领取。');
  });
  if (await alreadyClaimed.count()) {
    return checkOnly
      ? { status: 'already-claimed', balance: await readOfficialBalance(browser, page, trigger) }
      : { status: 'already-claimed' };
  }
  if (await claim.count() !== 1 || !await claim.isEnabled()) throw new Error('无法确认唯一可用的加油站领取按钮。');
  if (checkOnly) return { status: 'eligible', balance: await readOfficialBalance(browser, page, trigger) };

  const before = await readOfficialBalance(browser, page, trigger);
  await page.bringToFront();
  await openAccountMenu(trigger);
  // 头像菜单会盖住领取按钮。通过菜单里的加油站入口打开卡片并收起菜单。
  if (await trigger.getAttribute('aria-expanded') === 'true') {
    if (await menuEntry.count() !== 1) throw new Error('未找到唯一的 Buddy 加油站菜单入口。');
    await menuEntry.click({ timeout: 6_000 });
  }
  await action.first().waitFor({ timeout: 10_000 });
  if (await alreadyClaimed.count()) return { status: 'already-claimed', balance: before };
  if (await claim.count() !== 1 || !await claim.isEnabled()) throw new Error('领取前无法确认唯一可用的加油站领取按钮。');
  await checkAccount();
  await claim.click({ timeout: 6_000 });
  try {
    if (!await alreadyClaimed.count()) {
      await openAccountMenu(trigger);
      await alreadyClaimed.or(menuEntry).first().waitFor({ timeout: 9_000 });
      if (!await alreadyClaimed.count()) await menuEntry.click({ timeout: 6_000 });
      await alreadyClaimed.first().waitFor({ timeout: 9_000 });
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      await checkAccount();
      const after = await readOfficialBalance(browser, page, trigger);
      if (after > before) {
        return { status: 'claimed', before, after, added: Math.round((after - before) * 100) / 100 };
      }
      await wait(1_000);
    }
  } catch (error) {
    throw new Error(`已提交一次领取，暂未确认到账，请勿重复提交。核验失败（${error.message.split(/\r?\n/)[0]}）`);
  }
  throw new Error('已提交一次领取，余额与领取状态暂未同时得到确认，请查看 WorkBuddy 积分明细。');
}

try {
  console.log(JSON.stringify(await claimCredits()));
  process.exit(0); // 断开调试连接并保留 WorkBuddy 窗口。
} catch (error) {
  console.error('CLAB_SCHEDULE_BLOCKED: ' + error.message.split(/\r?\n/)[0]);
  console.log(JSON.stringify({ status: 'error', message: error.message }));
  process.exit(1);
}
