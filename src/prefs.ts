/**
 * 界面偏好的前端入口（A135）。
 *
 * ## 读取顺序：注入 > localStorage > 默认
 *
 * 服务端在返回 `index.html` 时把整份偏好内联成 `window.__CLAB_PREFS__`
 * （`server/preferences.ts` 的 `prefsAsInlineScript`）。它是**同步可读**的，
 * 所以 `main.tsx` 能在 `createRoot` 之前把透明度、栏宽写到 `<html>` 上，
 * 首帧就是用户上次的样子，不会先闪一下默认值。
 *
 * 另外两层是兜底，不是主路径：
 *   · localStorage —— `npm run dev`（Vite 托管前端，拿不到注入）走这条；
 *     七条既有闸门（a25 / a28 / a35 / a37 / overlay / qq-ui / surface）
 *     断言的就是它，所以写操作必须继续镜像过去。
 *   · 默认值 —— 没设过的人（也是绝大多数）。
 *
 * ## 为什么写入要防抖
 *
 * 透明度和栏宽是**拖动**出来的：一次拖动会触发几十次 `input` 事件。
 * 每次都发一个 PATCH，服务端就要重写几十次 JSON 文件。250ms 的静默期
 * 足够把一次拖动收成一个请求，用户松手之后最多四分之一秒落盘。
 *
 * ## 为什么失败只 warn 一次
 *
 * 打靶脚本会把 `**\/api/**` 全量拦成夹具，这个 PATCH 必然失败 —— 那不是
 * 产品缺陷。每次都打日志会刷屏，而且多条闸门在数「控制台错误」。所以：
 * 只提示一次，且用 warn 而不是 error。
 */
import type { GlowPrefs } from './uiPrefs';
import type { CloseBehavior } from '../shared/close-behavior';
import type { LinkOpenMode } from './answer/linkRouter';
import type { AnswerLanguage } from '../shared/answer-language';
import type { InterfaceLanguage } from '../shared/interface-language';
import type { AccentPreset } from '../shared/accent-preset';
import type { Typography } from '../shared/typography';
import type { SoundSettings } from '../shared/sounds';
import { api } from './api';

/** 与 `server/preferences.ts` 的 `Prefs` 一一对应（那边是事实来源） */
export interface Prefs {
  theme?: 'system' | 'light' | 'dark';
  transparency?: number;
  sidebarWidth?: number;
  workspaceWidth?: number;
  groupSettingsWidth?: number;
  workspaceOpen?: boolean;
  /** 左侧二级栏是否收起（标题栏 logo 格的折叠开关）。缺键 = 展开 */
  sidebarCollapsed?: boolean;
  glow?: GlowPrefs;
  defaultModel?: string;
  keepAwakeWhileWorking?: boolean;
  onDemandAgents?: boolean;
  resumeInterruptedRuns?: boolean;
  sendWithModifier?: boolean;
  sounds?: SoundSettings;
  /** 兼容旧版偏好。桌面端关闭主窗口时始终询问。 */
  closeBehavior?: CloseBehavior;
  /** 正文外链的默认打开方式（A174）：系统浏览器 / 应用内浏览 */
  linkOpenMode?: LinkOpenMode;
  /** 回答语言（A209）：auto / zh / en。缺键 = auto，不注入任何指令 */
  answerLanguage?: AnswerLanguage;
  /**
   * 界面语言：system / zh / en。缺键 = `system`（跟随系统 locale）。
   * 解析与回落规则见 `shared/interface-language.ts`。
   */
  interfaceLanguage?: InterfaceLanguage;
  /** 主题色预设：graphite（默认）/ tsinghua / wechat / claude / ocean */
  accentPreset?: AccentPreset;
  typography?: Typography;
  /** 纯净模式逐 Agent 开关（Pi 缺省开，其余缺省关） */
  pureModeAgents?: Record<string, boolean>;
  /** 名片设置的逐 Agent 新会话默认模型 */
  agentDefaultModels?: Record<string, string>;
  /** 新会话默认 Agent。缺键时自动选择 */
  newChatAgent?: string;
  favoriteExtensions?: string[];
}

export type PrefsPatch = { [K in keyof Prefs]?: Prefs[K] | null };

declare global {
  interface Window {
    __CLAB_PREFS__?: Partial<Prefs>;
  }
}

/**
 * 读一次注入值并缓存。
 *
 * 缓存是必要的：`applyUiPrefs()` 里要读四五次，每次都解一遍
 * `window.__CLAB_PREFS__` 没有意义；而这个值在页面生命周期内不会变
 * （改了偏好是写服务端 + 直接改 DOM，不需要重新读注入）。
 */
let booted: Partial<Prefs> | null = null;

function boot(): Partial<Prefs> {
  if (booted) return booted;
  // 浏览器侧模块可能被 tsx 脱机脚本间接加载 —— Node 里 `window` 是
  // ReferenceError 而不是 undefined（A132 的教训）。
  if (typeof window === 'undefined') {
    booted = {};
    return booted;
  }
  const raw = window.__CLAB_PREFS__;
  booted = raw && typeof raw === 'object' ? raw : {};
  return booted;
}

/** 读一项注入的偏好。没注入 / 没设过都返回 undefined */
export function bootPref<K extends keyof Prefs>(key: K): Prefs[K] | undefined {
  const v = boot()[key];
  return v === undefined || v === null ? undefined : v;
}

// ChatInput may remain mounted while settings are open. Read the current choice at keydown.
let sendWithModifier: boolean | undefined;
export function modifierRequiredForSend(): boolean {
  return sendWithModifier ?? bootPref('sendWithModifier') ?? (localStorage.getItem('clab.sendWithModifier') === 'true');
}

export function saveSendWithModifier(value: boolean) {
  sendWithModifier = value;
  localStorage.setItem('clab.sendWithModifier', String(value));
  pushPrefs({ sendWithModifier: value });
}

let warned = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let pending: PrefsPatch = {};

function flush(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  const body = pending;
  pending = {};
  if (!Object.keys(body).length) return;
  // keepalive：`pagehide` 时（用户关窗口）请求还在飞，不设这个会被取消，
  // 表现就是「最后一次拖动没存上」。
  void api.patch('/api/preferences', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    keepalive: true,
  }).catch((e: unknown) => {
    if (warned) return;
    warned = true;
    // 打靶脚本拦截 /api 时这里必然失败，属预期；真机上则意味着偏好存不住。
    console.warn('[Prefs] 偏好同步到服务端失败（本次界面仍已生效）:', e);
  });
}

/**
 * 把一个补丁送到服务端（防抖 250ms）。
 *
 * 调用方**不需要** await：界面上的效果由各自的 `apply*()` 同步完成，
 * 这里只负责「下次启动还认得」。存不进去不该阻塞任何交互。
 */
export function pushPrefs(patch: PrefsPatch): void {
  pending = { ...pending, ...patch };
  rememberPrefs(patch);
  if (timer) clearTimeout(timer);
  timer = setTimeout(flush, 250);
}

function rememberPrefs(patch: PrefsPatch): void {
  const cur: Partial<Prefs> = { ...boot() };
  for (const [key, value] of Object.entries(patch) as Array<[keyof Prefs, unknown]>) {
    if (value === undefined || value === null) delete cur[key];
    else (cur as Record<string, unknown>)[key] = value;
  }
  booted = cur;
  if (typeof window !== 'undefined') window.__CLAB_PREFS__ = { ...cur };
}

// 连接模式由服务端执行。确认已落盘后再刷新名册，避免读到上一种模式。
export async function saveOnDemandAgents(enabled: boolean) {
  const patch = { onDemandAgents: enabled };
  const response = await api.patch('/api/preferences', {
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
  });
  if (!response.ok) throw new Error(String(response.status));
  rememberPrefs(patch);
  window.dispatchEvent(new Event('clab:agent-runtime-settled'));
}

export function getAgentDefaultModels(): Record<string, string> {
  return bootPref('agentDefaultModels') ?? {};
}

export function setAgentDefaultModel(agentId: string, modelId: string): void {
  if (!agentId || !modelId) return;
  pushPrefs({ agentDefaultModels: { ...getAgentDefaultModels(), [agentId]: modelId } });
}

// 关窗口/切后台时把还没发出去的补丁发掉。`pagehide` 比 `beforeunload`
// 可靠：后者在移动端和 bfcache 场景里可能根本不触发。
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flush);
  // 开发态热更新会把模块重新求值，不撤掉监听会越积越多
  if (import.meta.hot) import.meta.hot.dispose(() => window.removeEventListener('pagehide', flush));
}
