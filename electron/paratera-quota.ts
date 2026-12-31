import { app, BrowserWindow, session, type Session } from 'electron';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentQuotaGroup, QuotaReading } from '../shared/agent-quota.js';

const origin = 'https://ai.paratera.com';
const account = origin + '/#/cost/account';
const linked = () => join(app.getPath('userData'), 'paratera-linked');
let profile: Session | undefined;
let window: BrowserWindow | undefined;
let pending: Promise<AgentQuotaGroup | null> | undefined;
let showLogin = false;

function result(reading: QuotaReading): AgentQuotaGroup {
  return { id: 'paratera-website', agentIds: [], kind: 'api', accountLabel: '并行智算云',
    source: '并行智算云官网 · 账户可用余额', checkedAt: new Date().toISOString(), reading };
}

function websiteSession() {
  if (profile) return profile;
  profile = session.fromPartition('persist:clab-paratera-quota');
  profile.setUserAgent(profile.getUserAgent().replace(/\s+(?:Electron|Clab)\/[^\s]+/gi, ''));
  profile.setPermissionRequestHandler((_wc, _permission, answer) => answer(false));
  profile.setPermissionCheckHandler(() => false);
  profile.on('will-download', event => event.preventDefault());
  return profile;
}

function createWindow(ses: Session) {
  const win = new BrowserWindow({
    title: '并行智算云 · 账户余额', show: false, width: 1100, height: 770,
    autoHideMenuBar: true, backgroundColor: '#ffffff',
    webPreferences: { session: ses, sandbox: true, nodeIntegration: false, contextIsolation: true },
  });
  const restrict = (event: Electron.Event<{url: string}>) => {
    const url = URL.parse(event.url);
    if (!url || url.username || url.password || url.protocol !== 'https:' || url.port ||
        !['ai.paratera.com', 'user.paratera.com'].includes(url.hostname)) event.preventDefault();
  };
  win.webContents.on('will-navigate', restrict);
  win.webContents.on('will-redirect', restrict);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.once('closed', () => { if (window === win) window = undefined; });
  return win;
}

function showWebsite(win: BrowserWindow) {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// The site applies monetary quotas, credits and holds itself. Read its final
// displayed amount only, never the login form, API keys, or individual funds.
const balanceText = `(() => {
  if (location.origin !== 'https://ai.paratera.com' || location.hash.split('?')[0] !== '#/cost/account') return null;
  const card = document.querySelector('.balance-row .bal-card');
  if (!card || card.closest('.ant-spin-blur') || document.querySelector('.ant-spin-spinning, .ant-message-error')) return null;
  if (!card.querySelector('.bal-title')?.textContent.includes('可用余额')) return null;
  const value = card.querySelector('.bal-total .balance-number');
  return value?.getClientRects().length ? value.innerText.trim().slice(0, 40) : null;
})()`;

function parseParateraAmount(text: unknown): number | null {
  if (typeof text !== 'string' || !/^-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(text)) return null;
  const value = Number(text.replaceAll(',', ''));
  return Number.isFinite(value) ? value : null;
}

async function query(win: BrowserWindow, ses: Session): Promise<AgentQuotaGroup | null> {
  const wc = win.webContents;
  const pageId = wc.id;
  const failure = () => result({ state: 'read-failed', detail: '官网暂未返回可用余额。请打开官网核对，或稍后刷新。' });
  let priceReady = false;
  let loginSeen = false;
  let accountSince = 0;
  let prior: number | null = null;
  const goToAccount = () => win.loadURL(account).catch(error => {
    // A navigation to the sign-in page can replace the initial page load.
    if (error?.code !== 'ERR_ABORTED') throw error;
  });
  // The balance card renders a provisional zero before the price request.
  // Wait for that request and a stable card, without reading response bodies.
  ses.webRequest.onCompleted({urls: ['https://*.paratera.com/*']}, info => {
    if ((info.webContentsId == null || info.webContentsId === pageId) && info.method !== 'OPTIONS'
        && /\/paraUser\/getPrice\/?$/i.test(new URL(info.url).pathname))
      priceReady = info.statusCode === 200;
  });
  try {
    const wasLinked = existsSync(linked());
    if (wc.getURL() === account) wc.reloadIgnoringCache();
    else await goToAccount();
    const started = Date.now();
    while (!win.isDestroyed() && Date.now() - started < (showLogin ? 300_000 : 16_000)) {
      await new Promise(resolve => setTimeout(resolve, 450));
      if (win.isDestroyed()) return null;
      const url = new URL(wc.getURL());
      if (url.origin !== origin || url.hash.startsWith('#/login')) {
        if (!showLogin) {
          rmSync(linked(), { force: true });
          return result({ state: 'needs-login' });
        }
        loginSeen = true;
        priceReady = false;
        accountSince = 0;
        prior = null;
        continue;
      }
      if (url.hash.split('?')[0] !== '#/cost/account') {
        if (loginSeen) {
          loginSeen = false;
          priceReady = false;
          await goToAccount();
        }
        continue;
      }
      accountSince ||= Date.now();
      if (Date.now() - accountSince > 16_000) return failure();
      if (!priceReady) continue;
      const amount = parseParateraAmount(await wc.executeJavaScript(balanceText));
      if (amount !== null && amount === prior) {
        ses.flushStorageData();
        await ses.cookies.flushStore();
        writeFileSync(linked(), '1', { mode: 0o600 });
        if (!wasLinked || loginSeen) win.hide();
        return result({state: 'available', pools: [{ id: 'account', name: '官网可用余额', credits: null,
          windows: [], balance: { amount, currency: 'CNY' } }]});
      }
      prior = amount;
    }
    return win.isDestroyed() ? null : failure();
  } catch {
    return win.isDestroyed() ? null : failure();
  } finally {
    ses.webRequest.onCompleted(null);
    if (!win.isDestroyed() && !win.isVisible() && !existsSync(linked())) win.destroy();
  }
}

export async function parateraQuota(method: 'open' | 'read' | 'disconnect') {
  if (method === 'disconnect') {
    window?.destroy();
    await pending;
    await websiteSession().clearData();
    rmSync(linked(), {force: true});
    return null;
  }
  if (method === 'read' && !existsSync(linked())) return null;
  if (pending) {
    if (method === 'open' && window && !window.isDestroyed()) {
      showLogin = true;
      showWebsite(window);
    }
    return pending;
  }
  const ses = websiteSession();
  showLogin = method === 'open';
  if (!showLogin && window?.isVisible() && window.webContents.getURL() !== account) {
    return result({state: 'read-failed', detail: '请回到官网的「费用 → 账户」页面，或关闭官网窗口后刷新。'});
  }
  const win = window ??= createWindow(ses);
  if (showLogin) showWebsite(win);
  pending = query(win, ses).finally(() => { pending = undefined; });
  return pending;
}
