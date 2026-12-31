/**
 * 界面偏好（主题 / 界面透明度 / 两侧栏宽 / 工作区开关 / 鼠标光斑 / 默认模型 /
 * 关闭窗口行为）。
 *
 * ## 为什么必须在服务端，不能只留 localStorage
 *
 * 打包态传的是 `PORT=0`（`electron/bootstrap.cjs`），系统每次分配一个空闲端口，
 * 页面地址是 `http://127.0.0.1:<端口>`（`electron/main.ts`）。**换端口就是换源，
 * localStorage 按源隔离** —— 用户把界面调成深色 + 透明度 60，下次打开全部回默认。
 * A131 实测本机 Chromium 里出现过 43 个端口源，`theme` 同时躺在其中 3 个源上。
 *
 * 与 `dismissed-directories.json` / `user-profile.json` 同一套路：这是**全局单例**
 * 小清单，不按会话、不按项目变，建表要迁移而这里不用。
 *
 * ## 为什么是「注入 HTML」而不是让前端 fetch
 *
 * 这些值必须在**首帧之前**就位（见 `src/uiPrefs.ts` 顶部注释）：透明度晚一帧，
 * 界面会先以实色画一遍再淡成玻璃；侧栏宽度晚一帧，列表栏会先按 264px 画再跳。
 * fetch 是异步的，来不及。所以 `server/index.ts` 在返回 index.html 时把整份偏好
 * 内联成 `window.__CLAB_PREFS__`（见 `sendIndexHtml`），前端同步读。
 *
 * ## 为什么还写 localStorage
 *
 * 它是**镜像**，不是事实来源。留着有三个用处：① `npm run dev`（Vite 托管前端，
 * 拿不到注入）仍然能用；② 七条既有闸门断言的就是 localStorage 里的键，镜像让它们
 * 继续有效；③ 注入失败时还有一层兜底。读取顺序固定为 **注入 > localStorage > 默认**。
 */
import path from 'node:path';
import { dataDirPath } from './paths.js';
import { readConfigFile, writeConfigFile } from './config-file.js';
import { isCloseBehavior, type CloseBehavior } from '../shared/close-behavior.js';
import { isAnswerLanguage, type AnswerLanguage } from '../shared/answer-language.js';
import { isInterfaceLanguage, type InterfaceLanguage } from '../shared/interface-language.js';
import { isAccentPreset, type AccentPreset } from '../shared/accent-preset.js';
import { parseTypography, type Typography } from '../shared/typography.js';
import { isSoundSettings, type SoundSettings } from '../shared/sounds.js';
import { isPureModeAgentEnabled, normalizePureModeAgents } from '../shared/pure-mode.js';

export type ThemePreference = 'system' | 'light' | 'dark';

export interface GlowPrefs {
  enabled: boolean;
  /** 直径 px；null = 跟随主题的 CSS 设计值 */
  size: number | null;
  /** 亮度倍率百分比；null = 1（设计值） */
  brightness: number | null;
}

/**
 * 只存**用户真的设过**的键。
 *
 * 缺键 = 没设过（前端回落到自己的默认），而不是「设成了 null」——
 * 两者在 UI 上不同：透明度没设过要显示默认 28，而不是显示 0。
 */
export interface Prefs {
  theme?: ThemePreference;
  transparency?: number;
  sidebarWidth?: number;
  workspaceWidth?: number;
  groupSettingsWidth?: number;
  workspaceOpen?: boolean;
  /**
   * 左侧二级栏是否收起（标题栏左侧 logo 格的折叠开关）。
   *
   * 只决定「二级栏在不在」，不动 56px 图标栏、不动标题栏。缺键 = 展开，
   * 与加这个开关之前逐像素一致。哪些页面上真的允许收起由前端按当前选中项
   * 判断（通讯录 / 项目 / 扩展没有选中项时，收起会把唯一的入口藏起来）。
   */
  sidebarCollapsed?: boolean;
  glow?: GlowPrefs;
  defaultModel?: string;
  qoderModelOverrides?: Record<string, boolean>;
  /** 接受旧版偏好，统一按每次询问处理。 */
  closeBehavior?: CloseBehavior;
  /**
   * 正文外链的默认打开方式（A174）。
   *
   * `system` = 系统浏览器（主进程 `shell.openExternal`）；
   * `in-app` = 右侧工作区里的浏览标签页。缺键 = 没设过，前端回落到 `system`。
   */
  linkOpenMode?: LinkOpenMode;
  /**
   * 回答语言（A209）。
   *
   * 只决定 Agent 回答正文的语言，与界面文案无关；缺键 = `auto`
   * （不向模型注入任何指令，与加这个设置之前的行为逐字节一致）。
   * 判定与指令组装见 `server/answer-language.ts`。
   */
  answerLanguage?: AnswerLanguage;
  /**
   * 界面语言（i18n pilot）。
   *
   * `system` = 启动时按系统 locale 解析；`zh` / `en` = 用户显式固定。
   * 缺键等同 `system`。缺键与 `system` 在 UI 上都显示「跟随系统」，
   * 但缺键不会写文件，保持既有用户的 preferences.json 不变。
   */
  interfaceLanguage?: InterfaceLanguage;
  /** 主题色预设：默认 `graphite`（石墨），缺键等同于未设过、回落默认。 */
  accentPreset?: AccentPreset;
  typography?: Typography;
  /**
   * 真实健康度检测（canary，P1）的总开关。
   *
   * 默认开（undefined = 开）：名册状态的唯一可信源是真实调用，关掉等于
   * 退回启发式猜测。用户可在通讯录「+」菜单关闭（每次探测都花一点额度，
   * 尊重在意这一点的用户）。显式 false 才关；null = 回到默认开。
   */
  canaryEnabled?: boolean;
  promptSuggestionsEnabled?: boolean;
  keepAwakeWhileWorking?: boolean;
  onDemandAgents?: boolean;
  resumeInterruptedRuns?: boolean;
  sendWithModifier?: boolean;
  sounds?: SoundSettings;
  /** 缺省或 auto 自动选择已配置的共享模型，current 仅限本轮服务，UUID 固定服务。 */
  promptSuggestionProviderId?: string;
  /** 兼容旧客户端读写的过程面板布局。 */
  processPanel?: ProcessPanelPrefs;
  /** 纯净模式逐 Agent 开关；缺键按 shared/pure-mode.ts 默认（Pi 开、其余关）。 */
  pureModeAgents?: Record<string, boolean>;
  /** 名片设置的逐 Agent 新会话默认模型（只影响 Clab 新开会话，不改写 CLI 自身配置）。 */
  agentDefaultModels?: Record<string, string>;
  /** 新会话与看板任务默认使用的 Agent；缺键时自动选择。 */
  newChatAgent?: string;
  favoriteExtensions?: string[];
}

export type LinkOpenMode = 'system' | 'in-app';

/** 过程面板的停靠形态与浮动坐标。只存用户真的改过的键。 */
export type ProcessPanelMode = 'right' | 'top' | 'floating' | 'minimized';
export interface ProcessPanelPrefs {
  mode: ProcessPanelMode;
  /** 浮动态视口坐标；缺少时按右缘默认位置 */
  x?: number;
  y?: number;
  /** 最小化胶囊的视口坐标；缺少时按右上角默认位置 */
  minX?: number;
  minY?: number;
  /** 最小化之前的位置，点胶囊时回到这里 */
  lastMode?: Exclude<ProcessPanelMode, 'minimized'>;
}

const isLinkOpenMode = (v: unknown): v is LinkOpenMode => v === 'system' || v === 'in-app';

const PANEL_MODES: ProcessPanelMode[] = ['right', 'top', 'floating', 'minimized'];
function isProcessPanelPrefs(v: unknown): v is ProcessPanelPrefs {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (!PANEL_MODES.includes(o.mode as ProcessPanelMode)) return false;
  const coord = (x: unknown) => x === undefined || (typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 10000);
  if (!coord(o.x) || !coord(o.y) || !coord(o.minX) || !coord(o.minY)) return false;
  return o.lastMode === undefined || (typeof o.lastMode === 'string' && PANEL_MODES.includes(o.lastMode as ProcessPanelMode) && o.lastMode !== 'minimized');
}

/** `null` 在补丁里表示**清空这一项**（回到「没设过」），与 `undefined`（不动）不同 */
export type PrefsPatch = { [K in keyof Prefs]?: Prefs[K] | null };

/**
 * 合法区间。**必须与 `src/uiPrefs.ts` 的同名常量一致** ——
 * 服务端是最后一道闸，前端滑块只是引导；两边分叉会出现「前端拖得动、后端 400」。
 */
export const PREFS_LIMITS = {
  transparency: [0, 100],
  sidebarWidth: [220, 460],
  workspaceWidth: [240, 560],
  groupSettingsWidth: [264, 680],
  glowSize: [200, 900],
  glowBrightness: [0, 200],
} as const;

const MAX_MODEL_ID_LEN = 200;

function qoderModelOverridesOf(value: unknown): Record<string, boolean> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries: Array<[string, boolean]> = [];
  for (const [id, enabled] of Object.entries(value)) {
    const name = id.trim().toLowerCase();
    if (!name || name.length > MAX_MODEL_ID_LEN || typeof enabled !== 'boolean') return undefined;
    entries.push([name, enabled]);
  }
  return Object.fromEntries(entries);
}

function extensionFavorites(value: unknown): string[] | undefined {
  if (Array.isArray(value) && value.length <= 2000 && value.every(key =>
    typeof key === 'string' && key.length <= 512 && /^(plugin|skill|mcp):.+$/.test(key))) return [...new Set(value)];
}

function agentIdOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  return id && id.length <= 100 && !/[\u0000-\u001f]/.test(id) ? id : undefined;
}

function agentDefaultModelsOf(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > 200) return undefined;
  const out: Array<[string, string]> = [];
  for (const [rawKey, rawVal] of entries) {
    const key = rawKey.trim();
    if (!key || key.length > 100 || /[\u0000-\u001f]/.test(key)) return undefined;
    if (typeof rawVal !== 'string') return undefined;
    const model = rawVal.trim();
    if (!model || model.length > MAX_MODEL_ID_LEN) return undefined;
    out.push([key, model]);
  }
  return Object.fromEntries(out);
}

let cached: Prefs | null = null;

function filePath(): string {
  return path.join(dataDirPath, 'preferences.json');
}

const isIntIn = (v: unknown, [lo, hi]: readonly [number, number]): v is number =>
  typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= lo && v <= hi;

const isTheme = (v: unknown): v is ThemePreference =>
  v === 'system' || v === 'light' || v === 'dark';

/**
 * 把磁盘上读到的任意内容收敛成合法形状。
 *
 * 坏字段**一律当没设过**而不是抛错：这个文件是给人手改的，改坏一个字段
 * 不该让整个服务端起不来（同 `user-profile.ts` / `dismissed-dirs.ts`）。
 */
function validPredictionChoice(value: string) {
  return value === 'auto' || value === 'current' || /^[a-f0-9-]{36}$/i.test(value);
}

export function normalizePrefs(input: unknown): Prefs {
  const o = (input ?? {}) as Record<string, unknown>;
  const out: Prefs = {};
  if (isTheme(o.theme)) out.theme = o.theme;
  if (isIntIn(o.transparency, PREFS_LIMITS.transparency)) out.transparency = o.transparency;
  if (isIntIn(o.sidebarWidth, PREFS_LIMITS.sidebarWidth)) out.sidebarWidth = o.sidebarWidth;
  if (isIntIn(o.workspaceWidth, PREFS_LIMITS.workspaceWidth)) out.workspaceWidth = o.workspaceWidth;
  if (isIntIn(o.groupSettingsWidth, PREFS_LIMITS.groupSettingsWidth)) out.groupSettingsWidth = o.groupSettingsWidth;
  if (typeof o.workspaceOpen === 'boolean') out.workspaceOpen = o.workspaceOpen;
  if (typeof o.sidebarCollapsed === 'boolean') out.sidebarCollapsed = o.sidebarCollapsed;
  if (typeof o.defaultModel === 'string' && o.defaultModel.trim()) {
    out.defaultModel = o.defaultModel.trim().slice(0, MAX_MODEL_ID_LEN);
  }
  const qoderModelOverrides = qoderModelOverridesOf(o.qoderModelOverrides);
  if (qoderModelOverrides) out.qoderModelOverrides = qoderModelOverrides;
  if (isCloseBehavior(o.closeBehavior)) out.closeBehavior = 'ask';
  if (isLinkOpenMode(o.linkOpenMode)) out.linkOpenMode = o.linkOpenMode;
  if (isAnswerLanguage(o.answerLanguage)) out.answerLanguage = o.answerLanguage;
  if (isInterfaceLanguage(o.interfaceLanguage)) out.interfaceLanguage = o.interfaceLanguage;
  if (isAccentPreset(o.accentPreset)) out.accentPreset = o.accentPreset;
  const typography = parseTypography(o.typography);
  if (typography) out.typography = typography;
  if (typeof o.canaryEnabled === 'boolean') out.canaryEnabled = o.canaryEnabled;
  if (typeof o.keepAwakeWhileWorking === 'boolean') out.keepAwakeWhileWorking = o.keepAwakeWhileWorking;
  if (typeof o.onDemandAgents === 'boolean') out.onDemandAgents = o.onDemandAgents;
  if (typeof o.resumeInterruptedRuns === 'boolean') out.resumeInterruptedRuns = o.resumeInterruptedRuns;
  if (typeof o.sendWithModifier === 'boolean') out.sendWithModifier = o.sendWithModifier;
  if (isSoundSettings(o.sounds)) out.sounds = o.sounds;
  if (typeof o.promptSuggestionsEnabled === 'boolean') out.promptSuggestionsEnabled = o.promptSuggestionsEnabled;
  if (typeof o.promptSuggestionProviderId === 'string' && validPredictionChoice(o.promptSuggestionProviderId)) {
    out.promptSuggestionProviderId = o.promptSuggestionProviderId;
  }
  // 过程面板曾经在这里漏判：写入成功、重启后注入值却没有它，偏好看起来「存不上」。
  if (isProcessPanelPrefs(o.processPanel)) out.processPanel = o.processPanel;
  const pureModeAgents = normalizePureModeAgents(o.pureModeAgents);
  if (pureModeAgents) out.pureModeAgents = pureModeAgents;
  const agentDefaultModels = agentDefaultModelsOf(o.agentDefaultModels);
  if (agentDefaultModels) out.agentDefaultModels = agentDefaultModels;
  const newChatAgent = agentIdOf(o.newChatAgent);
  if (newChatAgent) out.newChatAgent = newChatAgent;
  const favorites = extensionFavorites(o.favoriteExtensions);
  if (favorites) out.favoriteExtensions = favorites;
  const g = o.glow as Record<string, unknown> | undefined;
  if (g && typeof g === 'object') {
    const size = isIntIn(g.size, PREFS_LIMITS.glowSize) ? g.size : null;
    const brightness = isIntIn(g.brightness, PREFS_LIMITS.glowBrightness) ? g.brightness : null;
    out.glow = { enabled: g.enabled === true, size, brightness };
  }
  return out;
}

function readFromDisk(): Prefs {
  try {
    return normalizePrefs(readPreferenceDocument());
  } catch {
    return {};
  }
}

function readPreferenceDocument(): Record<string, unknown> {
  try {
    const stored = readConfigFile(filePath());
    if (stored === undefined) return {};
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) return stored as Record<string, unknown>;
  } catch {
    // Keep the existing document available for repair.
  }
  throw new Error('无法读取现有界面偏好，已保留原文件。');
}

export function loadPrefs(fresh = false): Prefs {
  if (fresh || !cached) cached = readFromDisk();
  return { ...cached };
}

export function agentsOnDemand(): boolean {
  return loadPrefs().onDemandAgents === true;
}

export type PrefsValidation =
  | { ok: true; patch: PrefsPatch }
  /** `error` 直接回给前端（400），**不做静默纠正** —— 见 AGENTS.md 的会话设置四步 */
  | { ok: false; error: string };

/**
 * 严格校验一个补丁。
 *
 * 三条规矩：
 *   1. 未知字段 400（拼错 `sidebarWidht` 若被静默忽略，用户会以为「设了但没生效」）；
 *   2. 越界 400（不夹紧。夹紧等于替用户改值，而他看到的结果与自己拖的位置不一致）；
 *   3. 类型错 400（`"60"` 与 `60` 不接受互换 —— 前端只有一个写入口，写错就是 bug）。
 */
export function validatePrefsPatch(input: unknown): PrefsValidation {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'body 必须是一个对象' };
  }
  const o = input as Record<string, unknown>;
  const patch: PrefsPatch = {};

  for (const key of Object.keys(o)) {
    const v = o[key];
    switch (key) {
      case 'processPanel':
        if (v === null) patch.processPanel = null;
        else if (isProcessPanelPrefs(v)) patch.processPanel = v;
        else return { ok: false, error: 'processPanel 必须是 { mode, x?, y?, minX?, minY?, lastMode? }，mode 为 right/top/floating/minimized' };
        break;
      case 'keepAwakeWhileWorking':
      case 'onDemandAgents':
      case 'resumeInterruptedRuns':
        if (v === null || typeof v === 'boolean') patch[key] = v;
        else return { ok: false, error: '任务设置必须是布尔值' };
        break;
      case 'sounds':
        if (v === null || isSoundSettings(v)) patch.sounds = v;
        else return { ok: false, error: '请选择已有音效，设置播放时机和 0 到 100 的整数音量' };
        break;
      case 'sendWithModifier':
        if (v === null || typeof v === 'boolean') patch.sendWithModifier = v;
        else return { ok: false, error: 'sendWithModifier 必须是布尔值' };
        break;
      case 'promptSuggestionsEnabled':
        if (v === null || typeof v === 'boolean') patch.promptSuggestionsEnabled = v;
        else return { ok: false, error: 'promptSuggestionsEnabled 必须是布尔值' };
        break;
      case 'promptSuggestionProviderId':
        // Older clients send null for “current service only”.
        if (v === null) patch.promptSuggestionProviderId = 'current';
        else if (typeof v === 'string' && validPredictionChoice(v)) patch.promptSuggestionProviderId = v;
        else return { ok: false, error: '请选择有效的建议模型服务' };
        break;
      case 'canaryEnabled':
        if (v === null) patch.canaryEnabled = null;
        else if (typeof v === 'boolean') patch.canaryEnabled = v;
        else return { ok: false, error: `canaryEnabled 只能是布尔值，收到 ${JSON.stringify(v)}` };
        break;
      case 'favoriteExtensions': {
        if (v === null) { patch.favoriteExtensions = null; break; }
        const keys = extensionFavorites(v);
        if (!keys) return { ok: false, error: '扩展收藏列表无效' };
        patch.favoriteExtensions = keys;
        break;
      }
      case 'agentDefaultModels': {
        if (v === null) {
          patch.agentDefaultModels = null;
          break;
        }
        const map = agentDefaultModelsOf(v);
        if (!map) return { ok: false, error: 'agentDefaultModels 必须是 agentId 到模型名的映射（模型名非空且 ≤200 字）' };
        patch.agentDefaultModels = map;
        break;
      }
      case 'newChatAgent': {
        const id = v === null ? null : agentIdOf(v);
        if (id === undefined) return { ok: false, error: 'newChatAgent 必须是非空的 Agent ID（≤100 字）' };
        patch.newChatAgent = id;
        break;
      }
      case 'pureModeAgents': {
        if (v === null) {
          patch.pureModeAgents = null;
          break;
        }
        const map = normalizePureModeAgents(v);
        if (!map) return { ok: false, error: 'pureModeAgents 必须是 agentId 到布尔值的映射' };
        patch.pureModeAgents = map;
        break;
      }
      case 'theme':
        if (v === null) patch.theme = null;
        else if (isTheme(v)) patch.theme = v;
        else return { ok: false, error: `theme 只能是 system / light / dark，收到 ${JSON.stringify(v)}` };
        break;
      case 'transparency':
        if (v === null) patch.transparency = null;
        else if (isIntIn(v, PREFS_LIMITS.transparency)) patch.transparency = v;
        else return { ok: false, error: `transparency 必须是 0–100 的整数，收到 ${JSON.stringify(v)}` };
        break;
      case 'sidebarWidth':
        if (v === null) patch.sidebarWidth = null;
        else if (isIntIn(v, PREFS_LIMITS.sidebarWidth)) patch.sidebarWidth = v;
        else return { ok: false, error: `sidebarWidth 必须是 220–460 的整数，收到 ${JSON.stringify(v)}` };
        break;
      case 'workspaceWidth':
        if (v === null) patch.workspaceWidth = null;
        else if (isIntIn(v, PREFS_LIMITS.workspaceWidth)) patch.workspaceWidth = v;
        else return { ok: false, error: `workspaceWidth 必须是 240–560 的整数，收到 ${JSON.stringify(v)}` };
        break;
      case 'groupSettingsWidth':
        if (v === null) patch.groupSettingsWidth = null;
        else if (isIntIn(v, PREFS_LIMITS.groupSettingsWidth)) patch.groupSettingsWidth = v;
        else return { ok: false, error: '群聊设置宽度必须是 264–680 的整数' };
        break;
      case 'workspaceOpen':
        if (v === null) patch.workspaceOpen = null;
        else if (typeof v === 'boolean') patch.workspaceOpen = v;
        else return { ok: false, error: `workspaceOpen 必须是布尔值，收到 ${JSON.stringify(v)}` };
        break;
      case 'sidebarCollapsed':
        if (v === null) patch.sidebarCollapsed = null;
        else if (typeof v === 'boolean') patch.sidebarCollapsed = v;
        else return { ok: false, error: `sidebarCollapsed 必须是布尔值，收到 ${JSON.stringify(v)}` };
        break;
      case 'defaultModel':
        if (v === null) patch.defaultModel = null;
        else if (typeof v === 'string' && v.trim() && v.length <= MAX_MODEL_ID_LEN) {
          patch.defaultModel = v.trim();
        } else return { ok: false, error: 'defaultModel 必须是非空字符串（≤200 字）' };
        break;
      case 'qoderModelOverrides': {
        const overrides = qoderModelOverridesOf(v);
        if (!overrides) return { ok: false, error: 'Qoder 模型开关必须使用模型名和布尔值。' };
        patch.qoderModelOverrides = overrides;
        break;
      }
      case 'closeBehavior':
        if (v === null) patch.closeBehavior = null;
        else if (isCloseBehavior(v)) patch.closeBehavior = 'ask';
        else {
          return {
            ok: false,
            error: `closeBehavior 只能是 quit / tray / ask / bar / icon，收到 ${JSON.stringify(v)}`,
          };
        }
        break;
      case 'linkOpenMode':
        if (v === null) patch.linkOpenMode = null;
        else if (isLinkOpenMode(v)) patch.linkOpenMode = v;
        else {
          return {
            ok: false,
            error: `linkOpenMode 只能是 system / in-app，收到 ${JSON.stringify(v)}`,
          };
        }
        break;
      case 'answerLanguage':
        if (v === null) patch.answerLanguage = null;
        else if (isAnswerLanguage(v)) patch.answerLanguage = v;
        else {
          return {
            ok: false,
            error: `answerLanguage 只能是 auto / zh / en，收到 ${JSON.stringify(v)}`,
          };
        }
        break;
      case 'interfaceLanguage':
        if (v === null) patch.interfaceLanguage = null;
        else if (isInterfaceLanguage(v)) patch.interfaceLanguage = v;
        else {
          return {
            ok: false,
            error: `interfaceLanguage 只能是 system / zh / en，收到 ${JSON.stringify(v)}`,
          };
        }
        break;
      case 'typography': {
        const typography = v === null ? null : parseTypography(v);
        if (typography === undefined) return { ok: false, error: '无效的字体或字号设置' };
        patch.typography = typography;
        break;
      }
      case 'accentPreset':
        if (v === null) patch.accentPreset = null;
        else if (isAccentPreset(v)) patch.accentPreset = v;
        else {
          return {
            ok: false,
            error: `accentPreset 只能是 graphite / tsinghua / wechat / claude / ocean，收到 ${JSON.stringify(v)}`,
          };
        }
        break;
      case 'glow': {
        if (v === null) {
          patch.glow = null;
          break;
        }
        if (!v || typeof v !== 'object' || Array.isArray(v)) {
          return { ok: false, error: 'glow 必须是对象或 null' };
        }
        const g = v as Record<string, unknown>;
        for (const gk of Object.keys(g)) {
          if (gk !== 'enabled' && gk !== 'size' && gk !== 'brightness') {
            return { ok: false, error: `glow 里没有字段 ${gk}` };
          }
        }
        if (typeof g.enabled !== 'boolean') {
          return { ok: false, error: 'glow.enabled 必须是布尔值' };
        }
        if (g.size !== null && !isIntIn(g.size, PREFS_LIMITS.glowSize)) {
          return { ok: false, error: `glow.size 必须是 200–900 的整数或 null` };
        }
        if (g.brightness !== null && !isIntIn(g.brightness, PREFS_LIMITS.glowBrightness)) {
          return { ok: false, error: `glow.brightness 必须是 0–200 的整数或 null` };
        }
        patch.glow = {
          enabled: g.enabled,
          size: (g.size as number | null) ?? null,
          brightness: (g.brightness as number | null) ?? null,
        };
        break;
      }
      default:
        return { ok: false, error: `未知字段 ${key}` };
    }
  }

  return { ok: true, patch };
}

/** 合并补丁并落盘。`null` = 清掉该项；`undefined` = 不动 */
export function isPureModeEnabled(agentId: string | null | undefined): boolean {
  return isPureModeAgentEnabled(agentId, loadPrefs().pureModeAgents);
}

export function savePrefs(patch: PrefsPatch): Prefs {
  const next = readPreferenceDocument();
  for (const key of Object.keys(patch) as (keyof Prefs)[]) {
    const v = patch[key];
    if (v === null) delete next[key];
    else if (v !== undefined) {
      if (key === 'glow' || key === 'processPanel' || key === 'qoderModelOverrides' || key === 'agentDefaultModels') {
        const old = next[key];
        const kept = old && typeof old === 'object' && !Array.isArray(old) ? { ...old } as Record<string, unknown> : {};
        if (key === 'processPanel') for (const field of ['mode', 'x', 'y', 'minX', 'minY', 'lastMode']) delete kept[field];
        next[key] = { ...kept, ...(v as object) };
      } else next[key] = v;
    }
  }
  writeConfigFile(filePath(), next);
  cached = normalizePrefs(next);
  return { ...cached };
}

/**
 * 把偏好序列化成可安全内联进 `<script>` 的 JSON。
 *
 * `<` 必须转义：`defaultModel` 是用户可控字符串，含 `</script>` 就会提前
 * 结束脚本块，后面整段变成 HTML 文本。`JSON.stringify` 不会转义它。
 */
export function prefsAsInlineScript(): string {
  const json = JSON.stringify(loadPrefs()).replace(/</g, '\\u003c');
  return `window.__CLAB_PREFS__=${json};`;
}

/** 只给闸门用：清掉进程内缓存，逼下一次读盘（模拟重启） */
export function resetPrefsCacheForTests(): void {
  cached = null;
}
