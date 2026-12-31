import { CompactButton } from './CompactButton';
/**
 * 模型选择浮层（A73）。
 *
 * 需求「把对话框里的模型选择框设计成如图所示的样式」。截图规格四条：
 *   1. 标题栏「内置模型」+ 一个 ⓘ；
 *   2. 每行包含模型品牌头像、名称、计费角标和倍率；
 *   3. 选中行右侧一个 ✓；
 *   4. 底部一条通栏「添加模型」。
 *
 * ## 为什么不用 TDesign `<Select>`
 *
 * 原来是 `<Select popupProps={{overlayInnerStyle:{width:340}}}>` + `<Select.Option>`。
 * 那套能做出「名称 + 角标 + 倍率」，但做不出截图里的三样东西：
 *   · **标题栏**：Select 的浮层第一件东西就是选项列表，塞不进一行标题 + ⓘ；
 *   · **底部通栏按钮**：同理，浮层末尾挂一条通栏要么被 Option 的 padding 挤变形，
 *     要么跟着列表一起滚（截图里它是钉在底边的）；
 *   · **选中行的 ✓**：Select 选中态是整行换品牌色，截图是「行内右侧一枚 ✓」，
 *     两者语义不同（后者在行很宽时也能一眼看到选的是哪条）。
 * 所以换成自绘 portal 浮层，写法与附件菜单（`data-attach-menu`）一致。
 *
 * ## 诚实边界
 *
 * · 「添加模型」**不是**在这里新建模型，而是跳「设置 → 模型清单」去刷新枚举。
   浮层里能选的只有厂商已经报上来的模型；摆一个「新增模型」表单是假控件。
 * · 所有 Agent 共用同一标准菜单外壳：首屏永远是「选择模型」列表，
   推理强度从统一入口进入子视图，手动填模型名从固定入口就地展开输入框。
 */

import { configuredModelExtras, displayModel, modelListKey, modelName, modelSourceHints, uniqueCatalogModels } from '../modelPresentation';
import { useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Brain, Check, ChevronRight, Infinity as InfinityIcon, Zap, Info, PencilLine, Network, RotateCcw } from 'lucide-react';
import { Switch, Tooltip } from 'tdesign-react';
import type { Model, CliConfiguredModel } from '../types';
import { modelTagKind } from '../../shared/model-tag';
import { jimengAuto, jimengChoice, jimengKinds, type JimengKind } from '../../shared/jimeng';
import { isJimeng } from '../../shared/media';
import { useTranslation } from '../i18n';
import { QuotaHint } from './QuotaPace';
import { ModelAvatar } from './ModelAvatar';
import './reasoning-slider.css';

export function ModelEffortButton({ buttonRef, label, expanded, disabled, onToggle, composer = true }: {
  buttonRef: RefObject<HTMLButtonElement>; label?: string; expanded: boolean;
  disabled?: boolean; onToggle: () => void; composer?: boolean;
}) {
  const { t } = useTranslation();
  const text = label ?? t('chat.input.default');
  return <button type="button" ref={buttonRef} data-model-effort title={t('chat.input.reasoning')}
    aria-label={t('chat.input.reasoning') + ' ' + text}
    aria-haspopup="dialog" aria-expanded={expanded} disabled={disabled}
    onPointerDown={event => { if (composer && event.button === 0) { event.preventDefault(); onToggle(); } }}
    onClick={event => { if (!composer || event.detail === 0) onToggle(); }}
    className="clab-chip h-8 shrink-0 rounded-lg px-1.5 text-body text-[var(--td-text-color-secondary)]">
    {text}
  </button>;
}

export type ModelSelectPopupProps = ({ inline: true; anchor?: never; triggerRef?: never } | {
  inline?: false; anchor: DOMRect; triggerRef: RefObject<HTMLButtonElement>;
}) & {
  agentId?: string;
  models: Model[];
  value: string;
  /**
   * 本机配置和自定义路由仅补充目录未列出的完整 ID。
   * 可切换时单独成组，标明来源和「未验证」，选中后原样传递 ID。
   */
  configuredModels?: CliConfiguredModel[];
  /** A scope may inherit its parent's model. An empty value clears only that scope. */
  inheritLabel?: string;
  modelTitle?: string;
  onChange: (modelId: string) => void;
  onSetModelEnabled?: (modelId: string, enabled: boolean) => Promise<void>;
  onClose: () => void;
  /** 「添加模型」：去设置页刷新模型清单 */
  onAddModel: () => void;
  onRefresh?: () => void;
  refreshing?: boolean;
  reasoningView?: boolean;
  onReasoningViewChange?: (open: boolean) => void;
  reasoning?: NonNullable<Model['reasoning']> & { modelName?: string; value: string; onChange: (value: string) => void };
  /**
   * 只读清单（A151）。
   *
   * 这份清单是从 Agent **自己的配置**里读出来的，
   * 本应用改不了它 —— 所以能看、能知道现在用的是哪个，但点了不会改。
   * 只读时：用同样的列表行样式展示并标「当前」，行不可点，底部注明原因，
   * 不出现「添加模型」勾选标记。
   */
  readonly?: boolean;
  /** 只读时底部那句解释（后端随清单一起给） */
  note?: string;
  /** 只读时高亮「当前用的是哪一条」 */
  currentId?: string;
  /**
   * 「未验证」模型被点击时先标定一次（A151 / P2）。
   *
   * 为什么不在打开菜单时就批量标定：一条要真起一次 CLI、最长 60s，
   * 十几条就是十几分钟，用户只会看到菜单卡死。改成**点了才验**：
   * 通过就选中，不通过就当场告诉他 CLI 的原话，并且不写进会话。
   *
   * 不传时按「未验证也可直接选」处理（老调用点）。
   */
  onSelectUnverified?: (modelId: string) => Promise<{
    ok: boolean;
    message?: string;
    /**
     * 标定结论。手动模式（P3）要靠它区分两种失败：
     * `invalid` = CLI 明确说没这个名字 → 不许选中；
     * `unknown` = CLI 没给出可判读的回应（超时 / 没装 / 没登录）→
     * 允许用户点「仍然使用」，否则像 claude 这种本机缺二进制的
     * Agent 永远填不进任何模型。
     */
    verdict?: 'ok' | 'routed' | 'invalid' | 'unknown';
  }>;
  /**
   * 手动填模型名模式（P3）。
   *
   * 这一类 Agent（gemini / claude / pi / antigravity / kimicli）接受 `--model`
   * 但没有枚举命令，没有可点列表 —— 菜单保持标准外壳，提供固定入口行，
   * 点击在菜单内就地展开「输入框 + 确认」，不再整块换成表单。
   * 与 `readonly` 互斥：只读是「看得到、改不了」，手动是「看不到、能改」。
   */
  manual?: boolean;
}

/** 固定宽度，模型头像和间距占 28px。窄窗由视口宽度限制。 */
const PANEL_WIDTH = 328;
/** 列表最高这么高就自己滚，别把输入区顶出屏幕 */
const LIST_MAX_HEIGHT = 320;

/** 角标配色：免费/限时免费 = 成功色，付费 = 中性灰（付费不是坏事，不用警告色） */
function tagStyle(tag: NonNullable<Model['tag']>): React.CSSProperties {
  // 判断走语义分类，不比较中文文案：标签以后要翻译时这里不会跟着坏。
  return modelTagKind(tag) === 'paid'
    ? { color: 'var(--td-text-color-placeholder)', backgroundColor: 'var(--td-bg-color-component)' }
    : { color: 'var(--td-success-color)', backgroundColor: 'var(--td-success-color-1)' };
}

function priceGroup(m: Model) {
  const tag = modelTagKind(m.tag);
  return !tag ? 'unknown' : tag === 'paid' ? 'paid' : 'free';
}

export function ModelSelectPopup({
  agentId,
  models: rawModels,
  value,
  configuredModels: rawConfigured,
  inheritLabel,
  modelTitle,
  onChange,
  onSetModelEnabled,
  onClose,
  onAddModel,
  onRefresh,
  refreshing,
  inline,
  anchor,
  readonly = false,
  note,
  currentId,
  onSelectUnverified,
  manual = false,
  reasoning,
  reasoningView,
  onReasoningViewChange,
  triggerRef,
}: ModelSelectPopupProps) {
  const { t } = useTranslation();
  const allModels = useMemo(() => uniqueCatalogModels(rawModels).map(displayModel), [rawModels]);
  const jimeng = isJimeng(agentId ?? '');
  const [category, setCategory] = useState<JimengKind | undefined>(() => jimengChoice(value)?.kind);
  const categories = jimeng ? jimengKinds.filter(kind =>
    allModels.some(m => jimengChoice(m.modelId)?.kind === kind)) : [];
  const activeKind = category && categories.includes(category) ? category : categories[0];
  const [price, setPrice] = useState<'all' | 'free' | 'paid' | 'unknown'>('all');
  const showPrices = agentId === 'opencode' && !readonly && allModels.some(m => m.enabled !== false && modelTagKind(m.tag));
  const filter = showPrices && (price === 'all' || allModels.some(m => m.enabled !== false && priceGroup(m) === price)) ? price : 'all';
  const configuredModels = useMemo(() => filter === 'free' || filter === 'paid' ? [] : configuredModelExtras(rawModels, rawConfigured).map(m => ({
    ...m, label: modelName(m.id, m.label),
  })), [rawModels, rawConfigured, filter]);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const effortTrackRef = useRef<HTMLDivElement>(null);
  const [localReasoning, setLocalReasoning] = useState(false);
  const setReasoningView = onReasoningViewChange ?? setLocalReasoning;
  const [managingModels, setManagingModels] = useState(false);
  const [savingModel, setSavingModel] = useState(false);
  const [manageError, setManageError] = useState(false);
  const [dragPosition, setDragPosition] = useState<number | null>(null);
  const showReasoning = (reasoningView ?? localReasoning) && !!reasoning;
  const models = useMemo(() => {
    const enabled = allModels.filter(model => model.enabled !== false && (filter === 'all' || priceGroup(model) === filter) &&
      (!activeKind || model.modelId === jimengAuto || jimengChoice(model.modelId)?.kind === activeKind));
    if (inheritLabel && !readonly) enabled.unshift({ modelId: '', name: inheritLabel });
    return enabled;
  }, [allModels, inheritLabel, readonly, filter, activeKind]);
  const visibleCount = models.length + (readonly ? 0 : configuredModels.length);
  const count = activeKind ? models.filter(m => jimengChoice(m.modelId)?.kind === activeKind).length : visibleCount;
  const sources = useMemo(() => modelSourceHints(models, readonly ? [] : configuredModels), [models, configuredModels, readonly]);
  const selectedKey = modelListKey(readonly ? currentId || '' : value);

  const showMultipliers = !!onSetModelEnabled || allModels.some(m => m.multiplier);
  function renderMultiplier(model: Model) {
    if (!showMultipliers) return null;
    return (
      <span data-model-multiplier
        className="shrink-0 text-caption tabular-nums leading-4 text-[var(--td-text-color-secondary)]"
        title={model.multiplier ? undefined : t(onSetModelEnabled
          ? 'chat.input.modelMultiplierUnknown' : 'chat.input.modelMultiplierUnavailable')}>
        {model.multiplier || t('chat.input.modelMultiplierUnknownLabel')}
      </span>
    );
  }

  const toggleEnabled = async (model: Model) => {
    if (!onSetModelEnabled || savingModel) return;
    setSavingModel(true);
    setManageError(false);
    try {
      await onSetModelEnabled(model.modelId, model.enabled === false);
    } catch {
      setManageError(true);
    } finally {
      setSavingModel(false);
    }
  };

  /* A211：这个平级分组也装 WorkBuddy 桌面端 `models.json` 里的自定义模型。
     它们不是任何 CLI 的配置文件，整组都是它时把标题说准；混合时保留旧标题
     （那组里确实也有 CLI 配置），每条自己的 `source` 本来就写着来源。
     不改分组结构 / data-configured-group，A210 那套闸门原样有效。 */
  const wbOnlyGroup =
    configuredModels.length > 0 &&
    configuredModels.every(m => m.source.startsWith('WorkBuddy'));
  /* 用户显式登记的路由是另一类来源：它不是 CLI 配置里「写过某个名字」，
     而是本应用里保存的完整 provider/model。分组标题要说准，否则用户以为
     这些模型是从本机配置文件里偶然发现的。 */
  const userOnlyGroup =
    configuredModels.length > 0 &&
    configuredModels.every(m => m.source.startsWith('用户自定义路由'));

  // 键盘游标：进浮层时落在当前选中项上（没有选中就落第一项）。
  // 原来 TDesign Select 自带方向键 + 回车，换成自绘后这部分能力不能丢，
  // 否则「只能用鼠标」是一次静默的可用性回退。
  const [cursor, setCursor] = useState(() => {
    const i = models.findIndex(m => modelListKey(m.modelId) === selectedKey);
    return i >= 0 ? i : 0;
  });

  /** 正在标定的那一条（A151）。同一条在标定期间不接受第二次点击 */
  const [verifying, setVerifying] = useState<string | null>(null);
  /** 标定失败的提示：CLI 的原话，不是我们改写过的解释 */
  const [verifyError, setVerifyError] = useState('');

  /* ── 手动模式（P3）的状态 ──
     这一类 Agent 没有枚举列表，入口就地展开输入框。填完先标定一次：
     通过就写进会话；CLI 明确说没这个名字就不许选；CLI 没回应（超时/没装）
     则允许用户点「仍然使用」自己拍板 —— 三种结论的处置必须分开，
     否则像 claude 本机缺 native binary 的情况会被永久锁死。 */
  const [manualExpanded, setManualExpanded] = useState(false);
  const [manualValue, setManualValue] = useState(value || '');
  const [manualBusy, setManualBusy] = useState(false);
  const [manualMsg, setManualMsg] = useState('');
  const [manualCanForce, setManualCanForce] = useState(false);

  const confirmManual = async () => {
    const v = manualValue.trim();
    if (!v || manualBusy) return;
    if (!onSelectUnverified) {
      onChange(v);
      onClose();
      return;
    }
    setManualBusy(true);
    setManualMsg('');
    setManualCanForce(false);
    try {
      const r = await onSelectUnverified(v);
      if (!panelRef.current) return;
      if (r.ok) {
        onChange(v);
        onClose();
        return;
      }
      setManualMsg(r.message || t('chat.input.manualNotConfirmed'));
      setManualCanForce(r.verdict === 'unknown');
    } finally {
      setManualBusy(false);
    }
  };

  const selectModel = (id: string) => {
    onChange(id);
    setReasoningView(false);
    onClose();
  };

  const pick = async (m: Model) => {
    if (readonly || verifying) return;
    if (m.verified === false && onSelectUnverified) {
      setVerifying(m.modelId);
      setVerifyError('');
      try {
        const r = await onSelectUnverified(m.modelId);
        if (!panelRef.current) return;
        if (r.ok) selectModel(m.modelId);
        else setVerifyError(r.message || t('chat.input.manualUnavailable'));
      } finally {
        setVerifying(null);
      }
      return;
    }
    selectModel(m.modelId);
  };

  // 模型列表在视图中时，把当前模型滚进可见区，并让键盘游标可直接接管。
  useEffect(() => {
    if (showReasoning) {
      const slider = panelRef.current?.querySelector<HTMLInputElement>('[data-reasoning-slider]');
      if (slider && !triggerRef?.current?.matches(':focus-visible')) slider.dataset.pointerFocus = 'true';
      slider?.focus({ preventScroll: true });
      return;
    }
    if (managingModels) return;
    const el = listRef.current?.querySelector<HTMLElement>('[data-model-row="1"]') ??
      listRef.current?.querySelector<HTMLElement>('[data-model-row]');
    el?.scrollIntoView({ block: 'nearest' });
    const active = document.activeElement;
    if (!panelRef.current?.contains(active) || active === panelRef.current || active === triggerRef?.current) {
      (el ?? panelRef.current)?.focus({ preventScroll: true });
    }
  }, [showReasoning, managingModels, triggerRef, value]);

  const openReasoning = () => {
    setReasoningView(true);
    panelRef.current?.focus({ preventScroll: true });
  };
  const backToModels = () => {
    setReasoningView(false);
    panelRef.current?.focus({ preventScroll: true });
  };

  // 只在指针落到弹层和触发器之外时关闭。
  useEffect(() => {
    if (inline) return; // 群聊由外层点名菜单处理关闭。
    const onDown = (e: PointerEvent) => {
      const path = e.composedPath();
      if ((panelRef.current && path.includes(panelRef.current)) ||
          (triggerRef?.current && path.includes(triggerRef.current.closest('[data-composer-model]') ?? triggerRef.current))) return;
      onClose();
    };
    // 用 pointerdown 而不是 click：click 要等松开，期间浮层还挂着，
    // 用户会看到「点了没反应」再到下一步才消失。
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [inline, onClose, triggerRef]);

  // Esc 返回或关闭。方向键和回车只在模型列表中用于选模型。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (managingModels) {
          setManagingModels(false);
          panelRef.current?.focus({ preventScroll: true });
          return;
        }
        if (showReasoning) {
          backToModels();
          return;
        }
        if (panelRef.current?.contains(document.activeElement)) triggerRef?.current?.focus();
        onClose();
        return;
      }
      const target = e.composedPath()[0];
      const modelRow = target instanceof HTMLElement && target.matches('[data-model-row]');
      if (managingModels || showReasoning || manual || readonly || !panelRef.current?.contains(document.activeElement) ||
          (target !== panelRef.current && !modelRow)) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const next = Math.max(0, Math.min(models.length - 1, cursor + (e.key === 'ArrowDown' ? 1 : -1)));
        setCursor(next);
        listRef.current?.querySelectorAll<HTMLButtonElement>('[data-model-row]')[next]?.focus();
        return;
      }
      if (e.key === 'Enter' && !modelRow && target !== triggerRef?.current) {
        e.preventDefault();
        const m = models[cursor];
        if (m) void pick(m);
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
    // pick 依赖 verifying / onSelectUnverified，一并列进来
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cursor, models, manual, onChange, onClose, readonly, triggerRef, verifying, onSelectUnverified,
    showReasoning, managingModels]);

  const width = Math.min(showReasoning ? 280 : PANEL_WIDTH, window.innerWidth - 24);
  const left = Math.max(12, Math.min((anchor?.right ?? 0) - width, window.innerWidth - width - 12));
  const roomAbove = (anchor?.top ?? 0) - 20;
  const roomBelow = window.innerHeight - (anchor?.bottom ?? 0) - 20;
  const opensUp = roomAbove >= roomBelow;
  const modelId = readonly ? currentId || value : value;
  const currentName = reasoning?.modelName || allModels.find(m => m.modelId === modelId)?.name ||
    configuredModels.find(m => m.id === modelId)?.label || modelName(modelId);
  const persistent = reasoning?.levels.find(level => level.value === 'persistent');
  const isPersistent = !!persistent && reasoning?.value === persistent.value;
  const steps = [{ value: '', label: t('chat.input.default') }, ...(reasoning?.levels ?? []).filter(level => level !== persistent)];
  const maxStep = steps.length - 1;
  const savedStep = isPersistent ? maxStep : Math.max(0, steps.findIndex(level => level.value === reasoning?.value));
  const currentEffortLabel = isPersistent ? persistent.label : steps[savedStep].label;
  const position = dragPosition ?? savedStep;
  const stepIndex = Math.round(position);
  const previewLabel = dragPosition === null ? currentEffortLabel : steps[stepIndex].label;
  const defaultEffort = reasoning?.levels.find(level => level.value === reasoning.defaultLevel);
  const positionAt = (clientX: number) => {
    const track = effortTrackRef.current?.getBoundingClientRect();
    return track?.width ? Math.min(1, Math.max(0, (clientX - track.left) / track.width)) * maxStep : savedStep;
  };
  const commitEffort = (index: number) => {
    const next = steps[index]?.value;
    if (next !== undefined && next !== reasoning?.value) reasoning?.onChange(next);
  };

  const panel = (
    <div
      ref={panelRef}
      tabIndex={-1}
      role={inline ? "group" : "dialog"}
      aria-label={modelTitle ?? t(managingModels ? 'chat.input.manageModels' : showReasoning ? 'chat.input.modelAndReasoning' : 'chat.input.chooseModel')}
      data-model-popup
      data-effort-card={showReasoning || undefined}
      data-model-popup-manual={manual ? '1' : '0'}
      className={inline ? "flex min-h-0 flex-col overflow-y-auto overscroll-contain outline-none"
        : "clab-choice-panel fixed z-[60] flex flex-col overflow-y-auto overscroll-contain rounded-xl shadow-popup outline-none"}
      style={inline ? undefined : {
        left,
        ...(opensUp ? { bottom: window.innerHeight - (anchor?.top ?? 0) + 8 } : { top: (anchor?.bottom ?? 0) + 8 }),
        maxHeight: Math.max(0, opensUp ? roomAbove : roomBelow),
        width,
        border: '1px solid var(--tc-edge-strong)',
      }}
    >
      {managingModels && onSetModelEnabled ? (
        <>
          <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--tc-divider)] px-3 py-2">
            <button type="button" aria-label={t('chat.input.chooseModel')}
              onClick={() => {
                setManagingModels(false);
                panelRef.current?.focus({ preventScroll: true });
              }}
              className="grid h-8 w-8 place-items-center rounded-md hover:bg-[var(--tc-fill-hover)]">
              <ArrowLeft size={16} aria-hidden="true" />
            </button>
            <span className="text-body font-medium">{t('chat.input.manageModels')}</span>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1" style={{ maxHeight: LIST_MAX_HEIGHT }}>
            {allModels.map(model => (
              <div key={model.modelId} className="flex min-h-9 items-center gap-2 rounded-md px-2"
                data-model-switch={model.modelId}>
                <ModelAvatar agentId={agentId} id={model.modelId} name={model.name} provider={model.providerName} />
                <span className="min-w-0 flex-1 truncate text-body" title={model.name}>{model.name}</span>
                {renderMultiplier(model)}
                <Switch className="tc-switch-hit" size="small" aria-label={model.name} aria-checked={model.enabled !== false} value={model.enabled !== false}
                  disabled={savingModel} onChange={() => void toggleEnabled(model)} />
              </div>
            ))}
          </div>
          {manageError && <p role="alert" className="px-3 py-2 text-caption text-[var(--td-error-color)]">
            {t('chat.input.modelSwitchFailed')}
          </p>}
        </>
      ) : reasoning && showReasoning ? (
        <section className="clab-effort-card" data-reasoning-select aria-label={t('chat.input.reasoning')}>
          <div className="clab-effort-heading">
            <Zap size={16} fill="currentColor" aria-hidden="true" />
            <div className="min-w-0 text-center">
              <div className="clab-effort-value text-body-lg font-semibold" data-effort-label>{previewLabel}</div>
              <button type="button" data-back-to-models onClick={backToModels}
                aria-label={t('chat.input.chooseModel')} title={currentName || t('chat.input.chooseModel')}
                className="clab-effort-model text-secondary">
                <span className="truncate">{currentName || t('chat.input.chooseModel')}</span>
                <ChevronRight size={13} className="shrink-0" aria-hidden="true" />
              </button>
            </div>
            <button type="button" data-reset-effort
              aria-label={t('chat.input.resetReasoning')} title={t('chat.input.resetReasoning')}
              disabled={!reasoning.value} onClick={() => reasoning.onChange('')}
              className="tc-icon-btn h-8 w-8 disabled:opacity-40">
              <RotateCcw size={16} aria-hidden="true" />
            </button>
          </div>
          <div className="clab-effort-controls">
            <div className="clab-effort-slider" data-dragging={dragPosition !== null || undefined}
              style={{ '--effort-position': `${maxStep ? position / maxStep * 100 : 0}%` } as CSSProperties}>
              <input type="range" min={0} max={maxStep} step={1} value={stepIndex}
                data-reasoning-slider aria-label={t('chat.input.reasoning')} aria-valuetext={previewLabel}
                title={stepIndex === 0 && defaultEffort
                  ? t('chat.input.reasoningDefaultLevel', { level: defaultEffort.label })
                  : isPersistent ? persistent.description : steps[stepIndex]?.description}
                className="clab-effort-slider__input"
                onChange={event => commitEffort(event.currentTarget.valueAsNumber)}
                onKeyDown={event => {
                  delete event.currentTarget.dataset.pointerFocus;
                  if (isPersistent && ['ArrowLeft', 'ArrowDown'].includes(event.key)) {
                    event.preventDefault();
                    commitEffort(maxStep);
                  }
                }}
                onBlur={event => { delete event.currentTarget.dataset.pointerFocus; }}
                onPointerDown={event => {
                  if (!event.isPrimary || event.button !== 0) return;
                  event.preventDefault();
                  event.currentTarget.dataset.pointerFocus = 'true';
                  event.currentTarget.focus({ preventScroll: true });
                  event.currentTarget.setPointerCapture(event.pointerId);
                  setDragPosition(positionAt(event.clientX));
                }}
                onPointerMove={event => {
                  if (event.currentTarget.hasPointerCapture(event.pointerId)) setDragPosition(positionAt(event.clientX));
                }}
                onPointerUp={event => {
                  if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                  setDragPosition(null);
                  commitEffort(Math.round(positionAt(event.clientX)));
                }}
                onLostPointerCapture={() => setDragPosition(null)} />
              <div className="clab-effort-slider__track" ref={effortTrackRef} aria-hidden="true">
                <div className="clab-effort-slider__fill">
                  <span key={savedStep} className="clab-effort-slider__sheen" />
                </div>
                <div className="clab-effort-slider__ticks">
                  {steps.map((step, index) => <i key={step.value} data-passed={index <= position || undefined} />)}
                </div>
                <div className="clab-effort-slider__cursor">
                  <span className="clab-effort-slider__thumb" />
                </div>
              </div>
            </div>
            {persistent && <button type="button" className="clab-effort-persistent" data-effort-persistent
              aria-label={persistent.label} title={persistent.description || persistent.label} aria-pressed={isPersistent}
              onClick={() => reasoning.onChange(isPersistent ? steps[maxStep].value : persistent.value)}>
              <InfinityIcon size={17} aria-hidden="true" />
            </button>}
          </div>
        </section>
      ) : <>
      {/* ── 标题栏 ── */}
      <QuotaHint agentId={agentId} model={readonly ? currentId : value} />
      {!inline && <div
        className="flex shrink-0 items-center gap-1.5 px-3 py-2.5"
        style={{ borderBottom: '1px solid var(--tc-divider)' }}
      >
        <span className="min-w-0 truncate text-body font-medium" title={modelTitle} style={{ color: 'var(--td-text-color-primary)' }}>
          {modelTitle ?? t('chat.input.chooseModel')}
        </span>
        <Tooltip
          content={
            <span style={{ fontSize: 'var(--text-secondary)', lineHeight: 1.6 }}>
              {t(manual ? 'chat.input.manualModelNote' : 'chat.input.modelListNote')}
            </span>
          }
          theme="light"
        >
          <Info size={14} style={{ color: 'var(--td-text-color-placeholder)' }} data-model-popup-info />
        </Tooltip>
        {/* M-4（审查报告）：模型总数 ≤5 时不显示计数 —— 两个模型配一个「2」
            是分组开销大于信息量；>5 时计数才值得占一个角。 */}
        <span className="ml-auto text-caption tabular-nums" style={{ color: 'var(--td-text-color-secondary)' }}>
          {count > 5 ? count : null}
        </span>
      </div>}

      {categories.length > 0 && <div className="flex shrink-0 flex-wrap gap-1 px-2 py-1" data-jimeng-types>
        {categories.map(kind =>
          <CompactButton theme="default" variant="text" key={kind} data-model-kind={kind}
            aria-pressed={activeKind === kind} className="rounded-md px-2"
            style={activeKind === kind ? {backgroundColor: 'var(--tc-fill-selected)', color: 'var(--td-text-color-primary)', fontWeight: 600} : undefined}
            onClick={() => { setCategory(kind); setCursor(0); listRef.current?.scrollTo(0, 0); }}>
            {t(`media.kind.${kind}`)}
          </CompactButton>)}
      </div>}
      {showPrices && !manual && <div className="shrink-0 px-2 py-1" data-model-prices>
        <div className="flex flex-wrap gap-1">
          {(['all', 'free', 'paid', 'unknown'] as const).map(group =>
            (group === 'all' || allModels.some(m => m.enabled !== false && priceGroup(m) === group)) &&
            <CompactButton theme="default" variant="text" key={group} data-price={group} aria-pressed={filter === group}
              className="rounded-md px-2"
              style={filter === group ? {backgroundColor: 'var(--td-bg-color-component)', fontWeight: 600} : undefined}
              onClick={() => { setPrice(group); listRef.current?.scrollTo(0, 0); }}>
              {t(group === 'all' ? 'chat.input.priceAll' : group === 'paid' ? 'chat.input.pricePaid'
                : group === 'free' ? 'chat.input.priceFree' : 'chat.input.priceUnknown')}
            </CompactButton>)}
        </div>
        <p className="px-1 py-1 text-caption text-[var(--td-text-color-secondary)]">{t('chat.input.priceNote')}</p>
      </div>}
      <div ref={listRef} data-model-popup-list="" className="min-h-0 flex-1 overflow-y-auto"
        style={{ maxHeight: LIST_MAX_HEIGHT }}>
      {!jimeng && !inline && !manual && visibleCount === 0 && (
        <p className="px-3 py-3 text-caption text-[var(--td-text-color-secondary)]">
          {t(onSetModelEnabled ? 'chat.input.noEnabledModels' : 'chat.input.modelByAgentHint')}
        </p>
      )}
      {manual && (
        <div className="py-1">
          <button
            type="button"
            data-model-manual-entry
            aria-expanded={manualExpanded}
            onClick={() => {
              setManualExpanded(v => !v);
              setManualMsg('');
              setManualCanForce(false);
            }}
            className="mx-1 flex min-h-9 w-[calc(100%_-_8px)] items-center gap-2 rounded-lg px-2.5 text-left transition-colors hover:bg-[var(--tc-fill-hover)]"
            style={{ color: 'var(--td-text-color-primary)' }}
          >
            <PencilLine size={15} className="shrink-0 text-[var(--td-text-color-secondary)]" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-body leading-5">{t('chat.input.manualModel')}</span>
            {value && !manualExpanded && (
              <span className="max-w-[112px] shrink-0 truncate text-caption text-[var(--td-text-color-secondary)]">{modelName(value)}</span>
            )}
            <ChevronRight size={14}
              className={`shrink-0 text-[var(--td-text-color-secondary)] transition-transform ${manualExpanded ? 'rotate-90' : ''}`}
              aria-hidden="true" />
          </button>
          {manualExpanded && (
        <div className="px-3 py-2.5" data-model-manual-form>
          <label
            className="mb-1 block text-secondary"
            style={{ color: 'var(--td-text-color-secondary)' }}
            htmlFor="clab-manual-model"
          >
            {t('chat.input.manualModelLabel')}
          </label>
          <div className="flex items-center gap-1.5">
            <input
              id="clab-manual-model"
              data-model-manual-input
              value={manualValue}
              disabled={manualBusy}
              onChange={e => { setManualValue(e.target.value); setManualMsg(''); setManualCanForce(false); }}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  if (!e.nativeEvent.isComposing) void confirmManual();
                }
              }}
              placeholder={t('chat.input.manualModelPlaceholder')}
              spellCheck={false}
              autoComplete="off"
              className="tc-input h-8 min-w-0 flex-1 px-2 text-body"
            />
            <button
              type="button"
              data-model-manual-confirm
              disabled={manualBusy || !manualValue.trim()}
              onClick={() => void confirmManual()}
              className="tc-btn-brand shrink-0"
            >
              {t(manualBusy ? 'chat.input.confirming' : 'chat.input.confirm')}
            </button>
          </div>
          {manualMsg && (
            <p
              className="mt-1.5 text-caption leading-4"
              style={{ color: manualCanForce ? 'var(--td-warning-color)' : 'var(--td-error-color)' }}
              data-model-manual-msg
            >
              {manualMsg}
            </p>
          )}
          {manualCanForce && (
            <button
              type="button"
              data-model-manual-force
              onClick={() => { onChange(manualValue.trim()); onClose(); }}
              className="mt-1.5 flex h-8 w-full items-center justify-center rounded-lg text-secondary transition-colors hover:bg-[var(--tc-hover-chrome)]"
              style={{ color: 'var(--td-text-color-primary)' }}
            >
              {t('chat.input.useAnyway')}
            </button>
          )}
        </div>
          )}
        </div>
      )}

      {/* ── 列表 ── */}
      {models.length > 0 && (
      <div className="py-1">
        {models.map((m, i) => {
          /* 只读时「选中」的语义换成「当前用的是这条」：`value` 是会话里
             真正要传给 CLI 的模型，只读清单根本没有那个值（传下去也不生效），
             所以这里高亮的是 Agent 自己配置里最近用过的那一条。 */
          const matches = modelListKey(m.modelId) === selectedKey;
          const isCurrent = readonly && !!currentId && matches;
          const selected = readonly ? isCurrent : matches;
          return (
            <button
              key={m.modelId}
              type="button"
              role={inline ? undefined : "option"}
              aria-pressed={inline ? selected : undefined}
              aria-selected={inline ? undefined : selected}
              aria-disabled={readonly || undefined}
              data-model-row={selected ? '1' : '0'}
              data-model-id={m.modelId}
              data-model-readonly={readonly ? '1' : '0'}
              data-model-current={isCurrent ? '1' : '0'}
              onClick={readonly ? undefined : () => void pick(m)}
              title={m.providerName ? `${m.name}（${m.providerName}）` : m.name}
              onMouseEnter={() => setCursor(i)}
              onFocus={() => setCursor(i)}
              /* A75：三件事一次对齐。
               *
               * 1. 悬停底色从 --td-bg-color-component-hover(#eeeeee) 换成
               *    --tc-fill-hover —— 那是**第二套灰**，和自绘菜单行、
               *    权限下拉的行不是一个颜色，同一屏并排能看出来。
               * 2. 选中行补上底色（--tc-fill-selected）。原来这里只有
               *    「文字变品牌色 + 右侧 ✓」，全应用只有这一处弹层的选中行
               *    没有填充，正是原话里的「选中回显态填充色不一致」。
               * 3. 行改成左右内缩 4px + 圆角，与 menuItem.ts 那套菜单行同
               *    外形；否则全宽的直角底色会在浮层的圆角处溢出。 */
              className="mx-1 flex min-h-9 w-[calc(100%_-_8px)] items-center gap-2 rounded-lg px-2.5 text-left transition-colors"
              style={{
                backgroundColor: selected
                  ? 'var(--tc-fill-selected)'
                  : i === cursor
                    ? 'var(--tc-fill-hover)'
                    : 'transparent',
                color: selected ? 'var(--td-brand-color)' : 'var(--td-text-color-primary)',
                // 只读行的鼠标形态要跟着变 —— 手型光标本身就是「点了会生效」的承诺
                cursor: readonly ? 'default' : 'pointer',
              }}
            >
              {inheritLabel && !m.modelId ? <RotateCcw size={16} className="shrink-0" aria-hidden="true" />
                : <ModelAvatar agentId={agentId} id={m.modelId} name={m.name} provider={m.providerName} />}
              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="truncate text-body leading-5">{m.name}</span>
                {sources.get(m.modelId) && <span data-model-source className="max-w-[40%] truncate text-caption text-[var(--td-text-color-secondary)]">{sources.get(m.modelId)}</span>}
                {m.tag && (
                  <span
                    className="shrink-0 rounded px-1 text-caption"
                    style={tagStyle(m.tag)}
                  >
                    {m.tag}
                  </span>
                )}
                {/* A151：官方清单里有、本机还没打过的那些。
                    不标出来，用户会以为「列出来就是能用」——而实测
                    `Qwen3.7-Plus` 会被 CLI 静默换成别的模型。 */}
                {m.verified === false && (
                  <span
                    className="shrink-0 rounded px-1 text-caption"
                    style={{
                      color: 'var(--td-text-color-placeholder)',
                      backgroundColor: 'var(--td-bg-color-component)',
                    }}
                    data-model-unverified
                  >
                    {t(verifying === m.modelId ? 'chat.input.verifying' : 'chat.input.unverified')}
                  </span>
                )}
              </span>

              {/* 倍率右对齐：与官方菜单同款位置，不混进说明文字 */}
              {renderMultiplier(m)}

              {isCurrent ? (
                /* 只读时不用 ✓（✓ 表示「已选中并会生效」），改用「当前」两个字：
                   它陈述的是事实，不承诺任何动作。 */
                <span
                  className="shrink-0 rounded px-1 text-caption"
                  style={{ color: 'var(--td-text-color-secondary)', backgroundColor: 'var(--td-bg-color-component)' }}
                  data-model-current-tag
                >
                  {t('chat.input.current')}
                </span>
              ) : !readonly && selected ? (
                <Check size={14} className="shrink-0" style={{ color: 'var(--td-brand-color)' }} />
              ) : null}
            </button>
          );
        })}
      </div>
      )}

      {/* 配置中的补充项只用于可切换的菜单，不能推断账号权限。 */}
      {!readonly && configuredModels.length > 0 && (
        <div
          data-configured-group
          className="shrink-0"
          style={{ borderTop: '1px solid var(--tc-divider)' }}
        >
          {/* M-4：每行已标明来源和验证状态，小组省略标题与计数。 */}
          {configuredModels.length > 5 && (
            <div className="flex items-center gap-1.5 px-3 pt-2 pb-1">
              <span
                className="text-caption font-medium"
                style={{ color: 'var(--td-text-color-secondary)' }}
              >
                {t(userOnlyGroup ? 'chat.input.configuredCustomRoute' : wbOnlyGroup ? 'chat.input.configuredWb' : 'chat.input.configuredCli')}
              </span>
              <span
                className="text-caption tabular-nums"
                style={{ color: 'var(--td-text-color-placeholder)' }}
              >
                {configuredModels.length}
              </span>
            </div>
          )}
          <div className={configuredModels.length > 5 ? 'pb-1' : 'py-1'}>
            {configuredModels.map((m) => {
              const selected = modelListKey(m.id) === selectedKey;
              return (
              <button
                key={m.id}
                type="button"
                data-configured-model
                data-model-id={m.id}
                data-configured-selectable="1"
                aria-selected={selected}
                onClick={() => selectModel(m.id)}
                title={`${m.label || m.id}（${m.source}）`}
                className="mx-1 flex min-h-9 w-[calc(100%_-_8px)] items-center gap-2 rounded-lg px-2.5 text-left transition-colors hover:bg-[var(--tc-fill-hover)]"
                style={{
                  color: selected ? 'var(--td-brand-color)' : 'var(--td-text-color-primary)',
                  backgroundColor: selected ? 'var(--tc-fill-selected)' : undefined,
                  cursor: 'pointer',
                }}
              >
                <ModelAvatar agentId={agentId} id={m.id} name={m.label || m.id} />
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span className="truncate text-body leading-5">{m.label || m.id}</span>
                  {sources.get(m.id) && <span data-model-source className="max-w-[40%] truncate text-caption text-[var(--td-text-color-secondary)]">{sources.get(m.id)}</span>}
                  <span
                    className="shrink-0 rounded px-1 text-caption"
                    style={{
                      color: 'var(--td-text-color-placeholder)',
                      backgroundColor: 'var(--td-bg-color-component)',
                    }}
                    data-configured-unverified
                  >
                    {t(m.source.startsWith('用户自定义路由') ? 'chat.input.customUnverified' : 'chat.input.localUnverified')}
                  </span>
                </span>
                {selected && <Check size={14} className="shrink-0" style={{ color: 'var(--td-brand-color)' }} />}
              </button>
              );
            })}
          </div>
        </div>
      )}

      </div>

      {reasoning && reasoning.levels.length > 0 && (
        <div className="shrink-0 border-t border-[var(--tc-divider)] py-1">
          <button type="button" data-open-reasoning onClick={openReasoning}
            className="mx-1 flex min-h-9 w-[calc(100%_-_8px)] items-center gap-2 rounded-lg px-2.5 text-left transition-colors hover:bg-[var(--tc-fill-hover)]"
            style={{ color: 'var(--td-text-color-primary)' }}>
            <Brain size={15} className="shrink-0 text-[var(--td-text-color-secondary)]" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-body leading-5">{t('chat.input.reasoning')}</span>
            <span className="shrink-0 text-caption text-[var(--td-text-color-secondary)]">{currentEffortLabel}</span>
            <ChevronRight size={14} className="shrink-0 text-[var(--td-text-color-secondary)]" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* ── 底部通栏 ── */}
      <div className="shrink-0 p-2" style={{ borderTop: '1px solid var(--tc-divider)' }}>
        {verifyError && (
          /* 标定失败：把 CLI 的原话贴出来。改写过的「不可用」用户没法判断
             是自己账号的问题还是模型名的问题。 */
          <p
            className="mb-1 px-2 text-caption leading-4"
            style={{ color: 'var(--td-error-color)' }}
            data-model-verify-error
          >
            {verifyError}
          </p>
        )}
        {(readonly || manual || note) && (
          <p className="px-2 py-1 text-caption leading-4 text-[var(--td-text-color-secondary)]"
            data-model-popup-note>
            {note || t(manual ? 'chat.input.manualModelNote' : 'chat.input.modelListReadonly')}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-1">
          {onRefresh && <button type="button" onClick={onRefresh} disabled={refreshing}
            className="rounded-lg px-2 py-2 text-body hover:bg-[var(--tc-fill-hover)] disabled:opacity-50">
            {t(refreshing ? 'chat.input.discoveringModels' : 'chat.input.refreshModels')}
          </button>}
          {onSetModelEnabled && !manual && !readonly && (
            <button type="button" data-model-manage
              onClick={() => {
                setManageError(false);
                setManagingModels(true);
                panelRef.current?.focus({ preventScroll: true });
              }}
              className="rounded-lg px-2 py-2 text-body hover:bg-[var(--tc-fill-hover)]">
              {t('chat.input.manageModels')}
            </button>
          )}
          {!jimeng && <button type="button" data-model-popup-add={!readonly && !manual ? '' : undefined} data-model-popup-configure
            onClick={onAddModel} className="flex items-center gap-1.5 rounded-lg px-2 py-2 text-body hover:bg-[var(--tc-fill-hover)]">
            <Network size={14} aria-hidden="true" />
            {t('chat.input.configureSharedModels')}
          </button>}
        </div>
      </div>
      </>}
    </div>
  );
  return inline ? panel : createPortal(panel, triggerRef.current?.closest('dialog[open]') ?? document.body);
}
