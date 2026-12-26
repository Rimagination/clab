import express, { type Express, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Browser, Page } from 'playwright-core';
import { terminalEnvironment } from './remote-workspace.js';
import { STREAM_TAB_LIMIT, type StreamState } from '../shared/browser-tabs.js';

const size = { width: 1200, height: 760 };
const root = '/api/remote/workspace/preview';
type Tab = { id: string; page: Page };
type Instance = { browser: Browser; tabs: Tab[]; current: Tab; open: () => Promise<Tab>; valid: (url: string) => boolean; origin: string };
type Job = { port: number; running: Promise<Instance>; stream?: Response; seen: number; busy: boolean; frame: boolean; serial: number };

async function launch(port: number, authorized: () => boolean): Promise<Instance> {
  const { chromium } = await import('playwright-core');
  const options = {
    headless: true, chromiumSandbox: true, timeout: 10000, env: terminalEnvironment(process.env) as Record<string, string>,
    args: ['--disable-background-networking', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
  };
  const browser = await chromium.launch({ ...options, channel: 'chrome' }).catch(() => chromium.launch({ ...options, channel: 'msedge' }));
  const origin = 'http://127.0.0.1:' + port;
  const valid = (url: string, socket = false) => {
    try {
      const parsed = new URL(url);
      return authorized() && parsed.protocol === (socket ? 'ws:' : 'http:') && !parsed.username && !parsed.password &&
        parsed.origin === (socket ? 'ws://127.0.0.1:' + port : origin);
    } catch { return false; }
  };
  try {
    if (!authorized()) throw Error();
    const context = await browser.newContext({ viewport: size, serviceWorkers: 'block', acceptDownloads: false, permissions: [] });
    // Intercept subresources as well as navigation. Check Location before Chromium
    // can follow a redirect, even for an otherwise permitted loopback request.
    await context.route('**/*', async route => {
      try {
        const url = route.request().url();
        if (!valid(url)) return await route.abort();
        const response = await route.fetch({ maxRedirects: 0, timeout: 7000 });
        try {
          const location = response.headers().location;
          if (!valid(url) || (location && !valid(new URL(location, url).href))) return await route.abort();
          await route.fulfill({ response });
        } finally { await response.dispose(); }
      } catch { await route.abort().catch(() => { }); }
    });
    await context.routeWebSocket('**/*', socket => {
      if (valid(socket.url(), true)) socket.connectToServer();
      else void socket.close();
    });
    const open = async () => {
      const page = await context.newPage();
      page.on('popup', popup => void popup.close().catch(() => { }));
      page.on('dialog', dialog => void dialog.dismiss().catch(() => { }));
      page.on('download', download => void download.cancel().catch(() => { }));
      page.setDefaultTimeout(6000);
      try {
        if (!authorized()) throw Error();
        await page.goto(origin, { waitUntil: 'domcontentloaded' });
        if (!valid(page.url())) throw Error();
        return { id: randomUUID(), page };
      } catch (error) { await page.close().catch(() => { }); throw error; }
    };
    const current = await open();
    return { browser, origin, valid, tabs: [current], current, open };
  } catch (error) { await browser.close(); throw error; }
}

export function registerRemoteBrowser(remote: Express, portFor: (id: string) => number | undefined) {
  const jobs = new Map<string, Job>();
  const valid = (id: string, job: Job) => jobs.get(id) === job && portFor(id) === job.port;
  let cleanup: ReturnType<typeof setInterval> | undefined;
  function close(id: string) {
    const job = jobs.get(id);
    if (!job) return;
    jobs.delete(id);
    job.stream?.destroy();
    void job.running.then(({ browser }) => browser.close()).catch(() => { });
    if (!jobs.size) { clearInterval(cleanup); cleanup = undefined; }
  }
  function create(id: string, port: number) {
    const job: Job = {
      port, seen: Date.now(), busy: false, frame: false, serial: 0,
      running: launch(port, () => valid(id, job))
    };
    jobs.set(id, job);
    const drop = () => { if (jobs.get(id) === job) close(id); };
    void job.running.then(({ browser }) => browser.once('disconnected', drop)).catch(drop);
    cleanup ??= setInterval(() => {
      for (const [key, item] of jobs) if (!valid(key, item) || Date.now() - item.seen > 60000) close(key);
    }, 3000).unref();
    return job;
  }
  const error = (res: Response) => {
    if (!res.destroyed && !res.headersSent) res.status(409).json({ error: '无法预览。请检查已授权的开发服务和主机的 Chrome 或 Edge。' });
  };
  remote.use(root, (_req, res, next) => {
    const port = portFor(res.locals.device.id);
    if (!port) return res.status(403).json({ error: '设备没有浏览器授权。' });
    res.locals.previewPort = port;
    next();
  });
  remote.post(root + '/action', express.json({ limit: '24kb' }), async (req, res) => {
    const id: string = res.locals.device.id;
    const { action, x, y, delta, text, key, tab, path } = req.body ?? {};
    const job = jobs.get(id);
    if (action === 'close') { close(id); return res.json({ ok: true }); }
    if (!job && action !== 'open') return error(res);
    if (!job && jobs.size >= 4) return res.sendStatus(429);
    const live = job ?? create(id, res.locals.previewPort);
    if (live.busy) return res.sendStatus(429);
    live.busy = true;
    try {
      const instance = await live.running;
      if (!valid(id, live) || res.destroyed) return res.sendStatus(410);
      live.seen = Date.now();
      const { current, tabs, origin } = instance;
      const { page } = current;
      if (tab !== undefined && action !== 'select' && action !== 'remove' && tab !== current.id) return res.sendStatus(409);
      if (tabs.length > 1 && tab === undefined && action !== 'open') return res.sendStatus(409);
      if (action === 'select' || action === 'remove') {
        const index = tabs.findIndex(t => t.id === tab);
        if (index < 0 || action === 'remove' && tabs.length === 1) return res.sendStatus(400);
        if (action === 'select') instance.current = tabs[index];
        else {
          const [old] = tabs.splice(index, 1);
          if (old === current) instance.current = tabs[Math.min(index, tabs.length - 1)];
          await old.page.close();
        }
        live.serial++;
      } else if (action === 'new') {
        if (tabs.length >= STREAM_TAB_LIMIT) return res.sendStatus(409);
        const added = await instance.open();
        tabs.push(added);
        instance.current = added;
        live.serial++;
      } else if (action === 'navigate' || action === 'reload') {
        const target = action === 'reload' ? (instance.valid(page.url()) ? page.url() : origin) : path;
        if (typeof target !== 'string' || target.length > 2048) return res.sendStatus(400);
        let url: URL;
        try { url = new URL(target, origin); } catch { return res.sendStatus(400); }
        if (!instance.valid(url.href)) return res.sendStatus(400);
        live.serial++;
        await page.goto(url.href, { waitUntil: 'domcontentloaded' });
      } else if (!instance.valid(page.url())) return error(res);
      else if (action === 'click' && Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1 && y >= 0 && y <= 1) {
        await page.mouse.click(x * size.width, y * size.height);
      } else if (action === 'scroll' && Number.isFinite(delta)) await page.mouse.wheel(0, Math.max(-1200, Math.min(1200, delta)));
      else if (action === 'text' && typeof text === 'string' && text.length <= 4096) await page.keyboard.insertText(text);
      else if (action === 'key' && ['Enter', 'Tab', 'Escape', 'Backspace', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(key)) await page.keyboard.press(key);
      else if (action === 'back') await page.goBack({ waitUntil: 'domcontentloaded' });
      else if (action === 'forward') await page.goForward({ waitUntil: 'domcontentloaded' });
      else if (action !== 'open') return res.sendStatus(400);
      if (!instance.valid(instance.current.page.url())) return error(res);
      const titles = await Promise.all(tabs.map(async t => ({ id: t.id, title: instance.valid(t.page.url()) ? (await t.page.title().catch(() => '')).slice(0, 80) : '' })));
      if (!valid(id, live)) return res.sendStatus(410);
      const state: StreamState = { tab: instance.current.id, tabs: titles, path: new URL(instance.current.page.url()).pathname };
      res.json({ ok: true, ...state });
    } catch { error(res); }
    finally { live.busy = false; }
  });

  async function frame(id: string, job: Job) {
    if (job.frame) return;
    job.frame = true;
    try {
      const instance = await job.running;
      const { current, valid: matches } = instance;
      const serial = job.serial;
      if (!matches(current.page.url())) throw Error();
      const image = await current.page.screenshot({ type: 'jpeg', quality: 73, timeout: 3000 });
      if (!valid(id, job) || !matches(current.page.url())) throw Error();
      if (current !== instance.current || serial !== job.serial) return;
      return { image, tab: current.id, serial };
    } finally { job.frame = false; }
  }
  // Single-frame API remains available to older clients.
  remote.get(root + '/frame', async (_req, res) => {
    const id: string = res.locals.device.id;
    const job = jobs.get(id);
    if (!job) return res.sendStatus(404);
    job.seen = Date.now();
    try {
      const result = await frame(id, job);
      if (!result) return res.status(204).end();
      if (!res.destroyed && valid(id, job)) res.type('jpeg').send(result.image);
    } catch { error(res); }
  });
  remote.get(root + '/stream', async (req, res) => {
    const id: string = res.locals.device.id;
    const job = jobs.get(id);
    if (!job) return res.sendStatus(404);
    if (req.method !== 'GET' || !valid(id, job)) return res.sendStatus(403);
    job.stream?.end();
    job.stream = res;
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const current = () => !res.destroyed && !res.writableEnded && job.stream === res && valid(id, job);
    let previous: Buffer | undefined, serial = -1, last = 0;
    try {
      while (current()) {
        if (res.writableNeedDrain) {
          if (Date.now() - job.seen > 8000) break;
          await delay(120);
          continue;
        }
        job.seen = Date.now();
        const result = await frame(id, job);
        if (!current()) break;
        if (result && (serial !== result.serial || !previous?.equals(result.image) || Date.now() - last >= 4000)) {
          previous = result.image; serial = result.serial; last = Date.now();
          res.write('data: ' + JSON.stringify({ tab: result.tab, jpeg: previous.toString('base64') }) + '\n\n');
        }
        await delay(100);
      }
    } catch { /* Client must explicitly reconnect after failure. */ }
    finally {
      if (job.stream === res) job.stream = undefined;
      if (!res.destroyed) res.end();
    }
  });
  return { close, closeAll: () => { for (const id of jobs.keys()) close(id); } };
}
