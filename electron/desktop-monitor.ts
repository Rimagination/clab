import { app, BrowserWindow, ipcMain, screen, type IpcMainEvent, type Point } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { ASSISTANT_SESSION_ID } from '../shared/assistant-session.js';
import { join } from 'node:path';
import { BALL_WINDOW_SIZE, isMinimizeBehavior, type MonitorPreferences, isStartupMode, type StartupMode, type MonitorAction, type MonitorMode, type MonitorState, type MonitorTask } from '../shared/desktop-monitor.js';

import { adaptAnchor, anchorFor, clamp, inReservedArea, monitorPosition, type Anchor } from './monitor-geometry.js';

interface MonitorHost {
  getOrigin(): string | null;
  appearance(): Pick<MonitorState, 'english' | 'dark' | 'accent'>;
  tasks(): Promise<MonitorTask[]>;
  open(sessionId?: string): void;
  changed(enabled: boolean): void;
}

const widths = { icon: BALL_WINDOW_SIZE, bar: 308, panel: 360, tab: 30 };

function currentDisplay(p: Anchor) {
  return screen.getAllDisplays().find(display => display.id === p.displayId) ??
    screen.getDisplayNearestPoint({ x: p.x - Number(p.right), y: p.y - Number(p.bottom) });
}

export class DesktopMonitor {
  private preferences: MonitorPreferences = { minimize: 'auto', edgeHide: true };
  private beforeFold?: boolean;
  private revision = 0;
  private mode: StartupMode = 'full';
  private win?: BrowserWindow;
  private file = join(app.getPath('userData'), 'desktop-monitor.json');
  private anchor?: Anchor;
  private drag?: Point & { moved: boolean; overTaskbar?: boolean };
  private view: MonitorMode = 'icon';
  private size = { width: widths.icon, height: BALL_WINDOW_SIZE };
  private url = '';
  private timer?: NodeJS.Timeout;
  private snapshot?: MonitorState;
  private enabled = false;
  private assistantSuggestion = false;
  private assistantWaiting = false;

  assistant(suggestion: boolean, waiting: boolean) {
    if (this.assistantSuggestion === suggestion && this.assistantWaiting === waiting) return;
    this.assistantSuggestion = suggestion;
    this.assistantWaiting = waiting;
    this.refreshLayout();
  }

  constructor(private host: MonitorHost) {
    try {
      const config = JSON.parse(readFileSync(this.file, 'utf8'));
      // Older profiles have only the last visibility toggle.
      this.mode = isStartupMode(config.startupMode) ? config.startupMode : config.enabled === true ? 'combined' : 'full';
      this.enabled = this.mode !== 'full';
      if (isMinimizeBehavior(config.minimize)) this.preferences.minimize = config.minimize;
      this.preferences.edgeHide = config.edgeHide !== false;
      const p = config.anchor;
      if (p && Number.isSafeInteger(p.x) && Number.isSafeInteger(p.y) &&
          typeof p.right === 'boolean' && typeof p.bottom === 'boolean') {
        this.anchor = adaptAnchor(p, currentDisplay(p));
      }
    } catch { /* First launch uses the top right of the primary work area. */ }
    ipcMain.on('clab:monitor-action', this.onAction);
    screen.on('display-removed', this.displaysChanged);
    screen.on('display-added', this.displaysChanged);
    screen.on('display-metrics-changed', this.displaysChanged);
  }

  get isEnabled() { return this.enabled; }
  get startupMode() { return this.mode; }

  setStartupMode(mode: StartupMode) {
    // Visibility changes and the one-off shortcut never change this preference.
    if (!this.save(mode)) return false;
    this.mode = mode;
    return true;
  }

  get minimizeBehavior() { return this.preferences.minimize; }

  configure(patch?: Partial<MonitorPreferences>) {
    if (patch === undefined) return this.preferences;
    if (!patch || typeof patch !== 'object' || Object.keys(patch).some(k => k !== 'minimize' && k !== 'edgeHide') ||
        ('minimize' in patch && !isMinimizeBehavior(patch.minimize)) ||
        ('edgeHide' in patch && typeof patch.edgeHide !== 'boolean')) return null;
    const previous = this.preferences;
    this.preferences = { ...previous, ...patch };
    if (!this.save()) { this.preferences = previous; return null; }
    this.refreshLayout();
    return this.preferences;
  }

  fold() {
    if (!this.host.getOrigin()) return false;
    this.beforeFold ??= this.enabled;
    this.enabled = true;
    this.start();
    this.refreshLayout(true);
    this.host.changed(true);
    return !!this.win;
  }

  toTray() {
    this.beforeFold ??= this.enabled;
    if (!this.enabled) return;
    this.enabled = false;
    this.stop();
    this.host.changed(false);
  }

  restore() {
    const previous = this.beforeFold;
    if (previous === undefined) return;
    this.beforeFold = undefined;
    if (this.enabled !== previous) this.setEnabled(previous);
    else this.refreshLayout(true);
  }

  private layoutState() {
    return { assistantSuggestion: this.assistantSuggestion, assistantWaiting: this.assistantWaiting,
      edge: this.anchor?.edge, edgeHide: this.preferences.edgeHide, overTaskbar: this.drag?.overTaskbar,
      revision: this.revision };
  }

  private refreshLayout(collapse = false) {
    if (collapse) this.revision++;
    if (!this.win || !this.snapshot) return;
    this.snapshot = { ...this.snapshot, ...this.layoutState() };
    this.win.webContents.send('clab:monitor-state', this.snapshot);
  }

  setEnabled(value: boolean) {
    this.beforeFold = undefined;
    this.enabled = value;
    if (value) { this.start(); this.refreshLayout(true); }
    else this.stop();
    this.save();
    this.host.changed(this.enabled);
    return this.enabled;
  }

  private save(startupMode = this.mode) {
    try {
      writeFileSync(this.file, JSON.stringify({ startupMode, ...this.preferences, enabled: this.enabled, anchor: this.anchor }));
      return true;
    } catch (err) {
      console.warn('[Monitor] Cannot save preferences', err);
      return false;
    }
  }

  start() {
    const origin = this.host.getOrigin();
    if (!this.enabled || !origin) return;
    const url = origin + '/monitor.html';
    if (this.win && this.url === url) {
      if (this.win.isMinimized()) this.win.restore();
      return;
    }
    this.stop();
    this.url = url;
    const win = this.win = new BrowserWindow({
      ...this.size, title: 'Clab', icon: join(__dirname, 'icon.png'), show: false, frame: false, transparent: true,
      hasShadow: false, alwaysOnTop: true, skipTaskbar: true, resizable: false,
      minimizable: false, maximizable: false, fullscreenable: false, autoHideMenuBar: true,
      webPreferences: {
        preload: join(__dirname, 'monitor-preload.cjs'), sandbox: true,
        contextIsolation: true, nodeIntegration: false, partition: 'clab-monitor',
      },
    });
    win.setMenu(null);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    win.webContents.on('will-redirect', event => event.preventDefault());
    win.on('restore', () => {
      win.setSkipTaskbar(true);
      win.setMinimizable(false);
      win.setAlwaysOnTop(true);
      this.place();
      this.refreshLayout(true);
    });
    win.on('closed', () => {
      if (this.win === win) {
        this.win = undefined;
        this.setEnabled(false);
      }
    });
    this.place();
    void win.loadURL(url).catch(err => {
      if (win !== this.win) return;
      console.warn('[Monitor] Failed to load', err);
      this.setEnabled(false);
    });
    void this.poll(win);
  }

  stop() {
    clearTimeout(this.timer);
    this.snapshot = undefined;
    this.drag = undefined;
    const win = this.win;
    this.win = undefined;
    win?.destroy();
  }

  private async poll(win: BrowserWindow) {
    let tasks: MonitorTask[] = [];
    let online = false;
    try {
      tasks = await this.host.tasks();
      online = true;
    } catch { /* The harness can restart while the main window is hidden. */ }
    if (this.win !== win) return;
    const snapshot: MonitorState = { ...this.host.appearance(), tasks, online, ...this.layoutState() };
    if (JSON.stringify(snapshot) !== JSON.stringify(this.snapshot)) {
      this.snapshot = snapshot;
      win.webContents.send('clab:monitor-state', snapshot);
    }
    this.timer = setTimeout(() => void this.poll(win), !online ? 5000 : tasks.some(t => t.status === 'running') ? 1000 : 3000);
  }

  private displaysChanged = () => {
    if (!this.anchor) return;
    this.anchor = adaptAnchor(this.anchor, currentDisplay(this.anchor));
    this.place();
    this.refreshLayout();
  };

  private place() {
    const win = this.win;
    if (!win || win.isMinimized()) return;
    const display = this.anchor ? currentDisplay(this.anchor) : screen.getPrimaryDisplay();
    const area = display.workArea;
    this.anchor ??= adaptAnchor({ x: area.x + area.width - 12, y: area.y + 52, right: true, bottom: false }, display);
    const p = this.anchor;
    const tab = this.view === 'tab';
    const horizontal = p.edge === 'top' || p.edge === 'bottom';
    const size = {
      width: Math.min(area.width, tab ? (horizontal ? 60 : widths.tab) : this.size.width),
      height: Math.min(area.height, tab ? (horizontal ? widths.tab : 60) : this.size.height),
    };
    const target = monitorPosition(p, area, size, this.view);
    win.setBounds({ ...size, ...target });
    // Window managers may enforce a minimum size or round to physical pixels.
    // Align the visual edge using the size actually granted to this window.
    if (this.view !== 'panel') {
      const actual = win.getBounds();
      if (actual.width === size.width && actual.height === size.height) return;
      const { x, y } = monitorPosition(p, area, actual, this.view);
      if (actual.x !== x || actual.y !== y) win.setPosition(x, y);
    }
  }

  private onAction = (event: IpcMainEvent, action: MonitorAction, value?: unknown) => {
    const win = this.win;
    if (!win || event.sender !== win.webContents || !event.senderFrame ||
        event.senderFrame !== win.webContents.mainFrame || event.senderFrame.url !== this.url) return;
    switch (action) {
      case 'ready':
        if (this.snapshot) win.webContents.send('clab:monitor-state', this.snapshot);
        break;
      case 'disable':
        this.setEnabled(false);
        break;
      case 'open':
        if (value === undefined) this.host.open();
        else if (value === ASSISTANT_SESSION_ID && (this.assistantSuggestion || this.assistantWaiting)) this.host.open(value);
        else if (typeof value === 'string' && this.snapshot?.tasks.some(t => t.sessionId === value)) this.host.open(value);
        break;
      case 'layout': {
        const layout = value as { mode: MonitorMode; height: number };
        if (!layout || !Object.hasOwn(widths, layout.mode) || !Number.isFinite(layout.height)) return;
        const width = widths[layout.mode];
        const height = clamp(Math.ceil(layout.height), 60, 540);
        if (win.isVisible() && this.view === layout.mode && width === this.size.width && height === this.size.height) return;
        this.view = layout.mode;
        this.size = { width, height };
        this.place();
        if (!win.isVisible() && !win.isMinimized()) win.showInactive();
        break;
      }
      case 'drag-start': {
        const cursor = screen.getCursorScreenPoint();
        const bounds = win.getBounds();
        this.drag = { x: cursor.x - bounds.x, y: cursor.y - bounds.y, moved: false };
        break;
      }
      case 'drag-move': {
        if (!this.drag) break;
        const cursor = screen.getCursorScreenPoint();
        this.drag.moved = true;
        const edge = this.anchor?.edge;
        const display = screen.getDisplayNearestPoint(cursor);
        const overTaskbar = process.platform === 'win32' && (this.view === 'icon' || this.view === 'bar') && inReservedArea(cursor, display);
        const taskbarChanged = !!this.drag.overTaskbar !== overTaskbar;
        this.drag.overTaskbar = overTaskbar;
        const bounds = { ...this.size, x: cursor.x - this.drag.x, y: cursor.y - this.drag.y };
        this.anchor = anchorFor(bounds, display, this.anchor?.displayId === display.id ? edge : undefined);
        this.place();
        if (this.anchor.edge !== edge || taskbarChanged) this.refreshLayout();
        break;
      }
      case 'drag-end': {
        if (!this.drag) break;
        const { moved, overTaskbar } = this.drag;
        this.drag = undefined;
        if (moved) { this.save(); this.refreshLayout(); }
        if (moved && overTaskbar) {
          win.setAlwaysOnTop(false);
          win.setMinimizable(true);
          win.setSkipTaskbar(false);
          win.minimize();
        }
        break;
      }
    }
  };
}
