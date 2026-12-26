/**
 * 主题色预设的前端状态源（「设置 → 外观」预设卡、标题栏/关于/ClabAvatar 共享）。
 *
 * 读取顺序与 A135 一致：服务端首帧注入 > localStorage 镜像 > 默认 `graphite`。
 * 写操作三同步：立即改 `<html data-accent-preset>` 与 favicon、写 localStorage 镜像、
 * 防抖 PATCH `/api/preferences`（打包态 `PORT=0` 换端口换源时靠服务端落盘保住）。
 * Electron 下同时经 `window.clab.setAccentPreset` 通知主进程切换任务栏/Dock 图标
 * （浏览器开发态无此桥，自动跳过）。
 */
import { useSyncExternalStore } from 'react';
import { bootPref, pushPrefs } from './prefs';
import {
  ACCENT_PRESET_DEFAULT,
  isAccentPreset,
  type AccentPreset,
} from '../shared/accent-preset';
import type { MessageKey } from './i18n';
import appLogoDefault from './assets/app-logo.png';
import appLogoGraphite from './assets/app-logo-graphite.png';
import appLogoTsinghua from './assets/app-logo-tsinghua.png';
import appLogoWechat from './assets/app-logo-wechat.png';
import appLogoClaude from './assets/app-logo-claude.png';
import appLogoOcean from './assets/app-logo-ocean.png';

export type { AccentPreset };
export { ACCENT_PRESET_DEFAULT, isAccentPreset };

const STORAGE_KEY = 'clab.accent-preset';

export const ACCENT_PRESET_OPTIONS: ReadonlyArray<{
  value: AccentPreset;
  labelKey: MessageKey;
  /** 预设色点预览色；石墨用当前品牌变量以同时适配深浅主题 */
  swatch: string;
}> = [
  { value: 'graphite', labelKey: 'accent.graphite', swatch: 'var(--td-brand-color)' },
  { value: 'tsinghua', labelKey: 'accent.tsinghua', swatch: '#660874' },
  { value: 'wechat', labelKey: 'accent.wechat', swatch: '#06823f' },
  { value: 'claude', labelKey: 'accent.claude', swatch: '#b85c3d' },
  { value: 'ocean', labelKey: 'accent.ocean', swatch: '#1d4ed8' },
];

const ACCENT_LOGOS: Record<AccentPreset, string> = {
  graphite: appLogoGraphite,
  tsinghua: appLogoTsinghua,
  wechat: appLogoWechat,
  claude: appLogoClaude,
  ocean: appLogoOcean,
};

export function accentLogoFor(preset: AccentPreset): string {
  return ACCENT_LOGOS[preset] ?? appLogoDefault;
}

function readStored(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export function readAccentPreset(): AccentPreset {
  const injected = bootPref('accentPreset');
  if (isAccentPreset(injected)) return injected;
  const local = readStored();
  return isAccentPreset(local) ? local : ACCENT_PRESET_DEFAULT;
}

let current: AccentPreset = readAccentPreset();
const listeners = new Set<() => void>();
let faviconOriginal: Array<{ link: HTMLLinkElement; href: string | null; sizes: string | null }> | null = null;

function applyFavicon(preset: AccentPreset): void {
  if (typeof document === 'undefined') return;
  const links = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]'));
  if (!links.length) return;
  if (!faviconOriginal) {
    faviconOriginal = links.map(link => ({
      link,
      href: link.getAttribute('href'),
      sizes: link.getAttribute('sizes'),
    }));
  }
  if (preset === 'graphite') {
    for (const orig of faviconOriginal) {
      if (orig.href === null) orig.link.removeAttribute('href');
      else orig.link.setAttribute('href', orig.href);
      if (orig.sizes === null) orig.link.removeAttribute('sizes');
      else orig.link.setAttribute('sizes', orig.sizes);
    }
    return;
  }
  const url = accentLogoFor(preset);
  for (const link of links) {
    link.setAttribute('href', url);
    link.removeAttribute('sizes');
  }
}

export function applyAccentPreset(preset: AccentPreset): void {
  current = isAccentPreset(preset) ? preset : ACCENT_PRESET_DEFAULT;
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.accentPreset = current;
  }
  applyFavicon(current);
  if (typeof window !== 'undefined') {
    (window as unknown as { clab?: { setAccentPreset?: (p: AccentPreset) => void } }).clab
      ?.setAccentPreset?.(current);
  }
  for (const cb of listeners) cb();
}

export function saveAccentPreset(next: AccentPreset): AccentPreset {
  const clean = isAccentPreset(next) ? next : ACCENT_PRESET_DEFAULT;
  applyAccentPreset(clean);
  try {
    localStorage.setItem(STORAGE_KEY, clean);
  } catch {
    // localStorage 只作镜像，写不进去不影响本次界面与服务端落盘
  }
  pushPrefs({ accentPreset: clean });
  return clean;
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function getSnapshot(): AccentPreset {
  return current;
}

export function useAccentPreset(): [AccentPreset, (next: AccentPreset) => AccentPreset] {
  const value = useSyncExternalStore(subscribe, getSnapshot);
  return [value, saveAccentPreset];
}
