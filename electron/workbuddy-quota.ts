import { app, BrowserWindow, session, type Session } from 'electron';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import type { AgentQuotaGroup, QuotaReading } from '../shared/agent-quota.js';
import { parateraQuota } from './paratera-quota.js';

const origin = 'https://www.workbuddy.cn';
const dashboard = `${origin}/profile/plans-usage`;
const billing = `${origin}/billing/meter/get-user-resource-summary`;
const site = 'workbuddy.cn';
const authHosts = new Set([
  site, 'www.workbuddy.cn', 'codebuddy.cn', 'www.codebuddy.cn', 'copilot.tencent.com',
  'open.weixin.qq.com', 'login.work.weixin.qq.com', 'graph.qq.com', 'xui.ptlogin2.qq.com',
]);

let webSession: Session | undefined;
let loginWindow: BrowserWindow | undefined;
let pendingLogin: Promise<AgentQuotaGroup | null> | undefined;
let pendingRead: Promise<AgentQuotaGroup | null> | undefined;

function websiteSession(): Session {
  if (webSession) return webSession;
  webSession = session.fromPartition('persist:clab-workbuddy-quota');
  webSession.setUserAgent(webSession.getUserAgent().replace(/\s+(?:Electron|Clab)\/[^\s]+/gi, ''));
  webSession.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  webSession.setPermissionCheckHandler(() => false);
  webSession.on('will-download', event => event.preventDefault());
  return webSession;
}

function group(reading: QuotaReading): AgentQuotaGroup {
  return {
    id: 'workbuddy-website', agentIds: ['workbuddy'], accountLabel: '腾讯 WorkBuddy',
    source: 'WorkBuddy 官网', checkedAt: new Date().toISOString(), reading,
  };
}

function remainingCredits(value: unknown): number | null {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim()))) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

async function readBalance(): Promise<AgentQuotaGroup | null> {
  const ses = websiteSession();
  try {
    if (!(await ses.cookies.get({ url: billing })).length) return null;
    const response = await ses.fetch(billing, {
      method: 'POST', credentials: 'include', redirect: 'manual',
      headers: {
        'Content-Type': 'application/json', Accept: 'application/json', 'Cache-Control': 'no-cache',
        Origin: origin, Referer: dashboard, 'User-Agent': ses.getUserAgent(),
      },
      body: '{}', signal: AbortSignal.timeout(8_000),
    });
    if ([301, 302, 303, 307, 308, 401].includes(response.status)) return group({ state: 'needs-login' });
    if (!response.ok) return group({ state: 'read-failed', detail: 'WorkBuddy 官网暂时未返回余额，请稍后刷新。' });
    const payload = await response.json() as { code?: unknown; data?: { Packages?: unknown } } | null;
    const packages = payload?.data?.Packages;
    if (String(payload?.code) !== '0' || !Array.isArray(packages)) {
      return group({ state: 'no-data', detail: 'WorkBuddy 官网未返回可识别的积分余额。' });
    }
    const credits = packages.filter((pkg: { CapacityUnit?: unknown } | null) => pkg?.CapacityUnit === 'credits');
    let balance = 0;
    for (const pkg of credits) {
      const amount = remainingCredits(pkg.CycleRemainCapacity);
      if (amount === null) return group({ state: 'no-data' });
      balance += amount;
    }
    if (packages.length && !credits.length) return group({ state: 'no-data' });
    return group({ state: 'available', pools: [{ id: 'workbuddy', name: null, windows: [], credits: String(balance) }] });
  } catch {
    return group({ state: 'read-failed', detail: '暂时无法连接 WorkBuddy 官网，请稍后刷新。' });
  }
}

function readWorkBuddyWebQuota(): Promise<AgentQuotaGroup | null> {
  pendingRead ??= readBalance().finally(() => { pendingRead = undefined; });
  return pendingRead;
}

function allowedNavigation(url: string): boolean {
  try {
    const target = new URL(url);
    return target.protocol === 'https:' && !target.port && !target.username && !target.password && authHosts.has(target.hostname);
  } catch {
    return false;
  }
}

function restrictNavigation(win: BrowserWindow, ses: Session) {
  const restrict = (event: Electron.Event<{ url: string }>) => {
    if (!allowedNavigation(event.url)) event.preventDefault();
  };
  win.webContents.on('will-navigate', restrict);
  win.webContents.on('will-redirect', restrict);
  win.webContents.setWindowOpenHandler(({ url }) => allowedNavigation(url) ? {
    action: 'allow',
    overrideBrowserWindowOptions: {
      autoHideMenuBar: true,
      webPreferences: { session: ses, sandbox: true, nodeIntegration: false, contextIsolation: true },
    },
  } : { action: 'deny' });
  win.webContents.on('did-create-window', child => restrictNavigation(child, ses));
}

function openWorkBuddyWebsite(): Promise<AgentQuotaGroup | null> {
  if (loginWindow && !loginWindow.isDestroyed()) {
    loginWindow.show();
    loginWindow.focus();
    if (pendingLogin) return pendingLogin;
    void loginWindow.loadURL(dashboard).catch(() => {});
    return readWorkBuddyWebQuota();
  }

  const ses = websiteSession();
  const win = new BrowserWindow({
    width: 1050, height: 740, minWidth: 540, minHeight: 450, show: false,
    title: 'WorkBuddy 官网', autoHideMenuBar: true, backgroundColor: '#ffffff',
    webPreferences: { session: ses, sandbox: true, nodeIntegration: false, contextIsolation: true },
  });
  const contents = win.webContents;
  loginWindow = win;
  win.once('ready-to-show', () => { win.show(); win.focus(); });
  restrictNavigation(win, ses);

  pendingLogin = new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let finished = false;
    const finish = (result: AgentQuotaGroup | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      ses.cookies.removeListener('changed', onCookie);
      contents.removeListener('did-finish-load', checkSoon);
      contents.removeListener('did-navigate-in-page', checkSoon);
      pendingLogin = undefined;
      resolve(result);
    };
    const checkSoon = () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const result = await readWorkBuddyWebQuota();
        if (result?.reading.state === 'available' && !finished) {
          await ses.cookies.flushStore().catch(() => {});
          finish(result);
        }
      }, 500);
    };
    const onCookie = (_event: Electron.Event, cookie: Electron.Cookie, _cause: string, removed: boolean) => {
      const domain = cookie.domain?.replace(/^\./, '');
      if (!removed && (domain === site || domain === `www.${site}`)) checkSoon();
    };
    ses.cookies.on('changed', onCookie);
    contents.on('did-finish-load', checkSoon);
    contents.on('did-navigate-in-page', checkSoon);
    win.once('closed', () => {
      loginWindow = undefined;
      if (!finished) readWorkBuddyWebQuota().then(finish);
    });
    void win.loadURL(dashboard).catch(error => {
      if (win.isDestroyed() || error?.code === 'ERR_ABORTED') return;
      finish(group({ state: 'read-failed', detail: '打不开 WorkBuddy 官网，请检查网络后重试。' }));
      win.close();
    });
  });
  return pendingLogin;
}

// Run outside Clab's browser process so its Agent-facing CDP port cannot see this session.
app.on('window-all-closed', () => {});
const ready = app.whenReady();
const socket = connect(process.env.CLAB_WORKBUDDY_QUOTA_SOCKET!);
socket.on('error', () => app.quit());
socket.on('close', () => app.quit());
const input = createInterface({ input: socket });
input.on('line', async line => {
  let request: { id: number; method: 'read' | 'open' | 'disconnect'; site: 'workbuddy' | 'paratera' };
  try { request = JSON.parse(line); } catch { return; }
  const { id, method } = request;
  let result: AgentQuotaGroup | null;
  try {
    await ready;
    result = await (request.site === 'paratera' ? parateraQuota(method)
      : method === 'open' ? openWorkBuddyWebsite() : readWorkBuddyWebQuota());
  } catch {
    result = request.site === 'paratera'
      ? { id: 'paratera-website', agentIds: [], accountLabel: '并行智算云', checkedAt: new Date().toISOString(),
          reading: { state: 'read-failed', detail: method === 'disconnect' ? '未能清除官网会话，请重新断开。' : '无法读取并行智算云官网余额，请重试。' } }
      : group({ state: 'read-failed', detail: '无法读取 WorkBuddy 官网余额，请重试。' });
  }
  socket.write(JSON.stringify({ id, result }) + '\n');
});
