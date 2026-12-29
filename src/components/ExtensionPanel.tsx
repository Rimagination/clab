import { SearchField } from './SearchField';
import { PageShell, PageInner, PageTitle, PageScroll } from './PageShell';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Download, RefreshCw, ShieldAlert, Pencil, ArrowLeftRight, BookOpen, ChevronRight, Star, Link2 } from 'lucide-react';
import { MessagePlugin } from 'tdesign-react';
import { api } from '../api';
import { FeatureDialog } from './FeatureDialog';
import { ExtensionSwitch } from './ExtensionSwitch';
import { ExtensionLogoTile } from './ExtensionLogoTile';
import { ExtensionDriftDialog } from './ExtensionDriftDialog';
import { SkillSyncDialog, type SkillBatch } from './SkillSyncDialog';
import { SkillManagerDialog } from './SkillManagerDialog';
import { CompactButton } from './CompactButton';
import { EasyRagPanel } from './EasyRagPanel';
import { EnumSelect } from './EnumSelect';
import { bootPref, pushPrefs } from '../prefs';
import './extension-library.css';
import { InfoHint, type InfoHintItem } from './InfoHint';
import {
  type ExtensionKind,
  type ExtensionListItem,
  type ExtensionStats,
  type ExtensionTargetSpec,
  type RegisteredAgent,
} from '../types';
import { useExtensionDrift } from '../hooks/useExtensions';

/** 来源 的短名；注册表之外的新目录原样显示 id，不猜。 */
const EXT_SOURCE_LABEL: Record<string, string> = {
  agents: '共享',
  zcode: 'ZCode',
  claude: 'Claude',
  qoder: 'Qoder',
  'qoder-cn': 'Qoder CN',
  gemini: 'Gemini',
  codex: 'Codex',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  workbuddy: 'WorkBuddy',
  pi: 'Pi',
  qwen: 'Qwen',
  doubao: '豆包',
  kimicode: 'Kimi',
  antigravity: 'Antigravity',
};

interface ExtensionPanelProps {
  items: ExtensionListItem[];
  targets: ExtensionTargetSpec[];
  agents: RegisteredAgent[];
  detailOpen: boolean;
  stats: ExtensionStats | null;
  loading: boolean;
  importing: boolean;
  error: string | null;
  onSelect: (kind: ExtensionKind, name: string) => void;
  onImport: () => void;
  onRefresh: () => void;
  onToggleEnabled: (kind: ExtensionKind, name: string, enabled: boolean) => void;
  onToggleKindEnabled: (kind: ExtensionKind, enabled: boolean) => void;
  onHandoffToAssistant: (prompt: string) => void;
}

type View = 'all' | 'plugin' | 'skill' | 'mcp' | 'starred';
type Side = 'left' | 'both' | 'right';
const views = { all: '全部', plugin: '插件', skill: '技能', mcp: 'MCP', starred: '收藏' } as const;
const sourceLabel = (id: string) => Object.prototype.hasOwnProperty.call(EXT_SOURCE_LABEL, id) ? EXT_SOURCE_LABEL[id] : id;
const keyOf = (item: ExtensionListItem) => item.kind + ':' + item.name;
const sourceNames = (items: ExtensionListItem[]) =>
  [...new Set(items.flatMap(item => item.sources.map(s => s.agentId)))].map(sourceLabel);
const displayName = (it: ExtensionListItem) => it.title?.trim() || it.name;

// 常见插件的中文用途。未知扩展沿用包内简介，不执行其中的指令或展示连接参数。
const packageLabels = new Map([
  ['blender', ['Blender', '创建或编辑 Blender 场景，调整模型、材质和渲染效果。']],
  ['browser-use', ['Browser Use', '浏览网页、填写表单、截图，检查页面交互。']],
  ['computer-use', ['Computer Use', '操作桌面应用，查看窗口并与界面控件交互。']],
  ['document-skills', ['Document Skills', '处理文档、表格、幻灯片和 PDF 文件。']],
  ['documents', ['Documents', '编写和编辑文档，检查排版与修订。']],
  ['pdf', ['PDF', '阅读 PDF、查看原页，针对文档内容提问。']],
  ['easyslides', ['EasySlides', '将资料整理成演示文稿，制作与检查幻灯片。']],
  ['presentations', ['Presentations', '创建、编辑幻灯片，调整内容与版式。']],
  ['plugin-creator', ['Plugin Creator', '创建和更新插件，维护插件包与本地目录。']],
  ['scansci-pdf', ['ScanSci PDF', '查找文献，获取、整理与核对论文原文。']],
  ['skill-creator', ['Skill Creator', '把常用操作整理成可复用的技能，更新已有技能。']],
]);
const serviceLabels = new Map([
  ['clab_memory', '让助手按权限查找 Clab 中保存的记忆。'],
  ['cua_repl', '通过界面操作浏览器和桌面应用。'],
  ['node_repl', '在同一个 Node.js 环境中分步执行 JavaScript。'],
  ['easygee', '使用 Google Earth Engine 检索和分析遥感数据。'],
  ['qgis', '在 QGIS 中查看图层、处理空间数据和制作地图。'],
  ['scansci-pdf', '检索论文并查看可用的 PDF 原文。'],
]);

function summary(it: ExtensionListItem) {
  if (it.kind === 'mcp') return serviceLabels.get(it.name) ?? '查看服务配置、来源与可用的助手。';
  if (it.blocked) return '含疑似密钥或本机路径，查看详情了解限制。';
  const desc = it.description?.trim();
  if (desc && !/^[>|][-+]?$/.test(desc) && desc !== displayName(it) && desc !== it.name) {
    return desc.replace(/\s+/g, ' ');
  }
  // 老副本可能只保存了 YAML 标记。仅从已获准保留的技能正文中取简介。
  const intro = it.body?.slice(0, 1600).split(/\r?\n/).find(line =>
    /^[\p{Letter}]/u.test(line) && line.length > 12 && !line.includes('://') && !line.includes('\\'));
  return intro?.replace(/[*_]/g, '') || '查看技能说明、来源与可用的助手。';
}

interface Plugin {
  id: string;
  title: string;
  description: string;
  skills: ExtensionListItem[];
}

function pluginLibrary(items: ExtensionListItem[]): Plugin[] {
  const groups = new Map<string, ExtensionListItem[]>();
  for (const item of items) {
    if (item.kind !== 'skill' || !item.name.includes('/') ||
        !item.sources.some(s => /[\\/]plugins[\\/]cache[\\/]/i.test(s.path))) continue;
    const id = item.name.split('/')[0];
    const group = groups.get(id) ?? [];
    group.push(item);
    groups.set(id, group);
  }
  const plugins: Plugin[] = [{
    id: 'easyrag', title: 'EasyRAG', description: '查找文献、笔记中的原文证据，核对引用和出处。',
    skills: groups.get('easyrag') ?? [],
  }];
  groups.delete('easyrag');
  for (const [id, skills] of groups) {
    const title = id.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    const sample = skills.find(it => !it.blocked && it.description?.trim());
    const description = sample ? summary(sample) : skills.map(it => it.name.slice(id.length + 1)).join('、');
    const label = packageLabels.get(id);
    plugins.push({ id, title: label?.[0] ?? title, description: label?.[1] ?? description, skills });
  }
  return plugins;
}

export function ExtensionPanel({
  items,
  targets,
  agents,
  detailOpen,
  stats,
  loading,
  importing,
  error,
  onSelect,
  onImport,
  onRefresh,
  onToggleEnabled,
  onToggleKindEnabled,
  onHandoffToAssistant,
}: ExtensionPanelProps) {
  const [keyword, setKeyword] = useState('');
  const [view, setView] = useState<View>('all');
  const [pluginId, setPluginId] = useState('');
  const [favorites, setFavorites] = useState(() => bootPref('favoriteExtensions') ?? []);
  const [status, setStatus] = useState('');
  const [pair, setPair] = useState<string[]>([]);
  const [side, setSide] = useState<Side>('left');
  const [linking, setLinking] = useState('');
  const [batch, setBatch] = useState<SkillBatch | null>(null);
  const [manager, setManager] = useState(false);
  const [sharedSkills, setSharedSkills] = useState<string[]>([]);
  const linkPending = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [agentFilter, setAgentFilter] = useState('');
  /**
   * 差异检测（A168 / P4）。面板挂载时才轮询，切走就停 —— 见 `useExtensionDrift`。
   */
  const drift = useExtensionDrift();
  const [driftOpen, setDriftOpen] = useState(false);
  const driftCounts = drift.report?.counts;
  const safeCount = (driftCounts?.new ?? 0) + (driftCounts?.updated ?? 0);
  const decisionCount = (driftCounts?.conflict ?? 0) + (driftCounts?.gone ?? 0);

  const applyDrift = async (entries: Array<{ kind: string; name: string }>) => {
    const results = await drift.apply(entries);
    // 只有真写进去了才重拉列表 —— `conflict` / `missing` 什么都没改，
    // 重拉一次会让列表闪一下却没变化。
    if (results?.some(r => r.outcome === 'added' || r.outcome === 'updated')) onRefresh();
    return results;
  };

  /** 栏头的「重新读取」= 列表 + 差异一起刷新。分开两个按钮只会让人猜哪个管什么。 */
  const handleRefresh = () => {
    setSharedSkills([]);
    onRefresh();
    void drift.reload();
  };

  /**
   * 全量导入结束的那一刻重扫一次差异。
   *
   * 不做的话：点完「导入」，列表已经是最新的，但差异徽章还挂着导入前的结论
   * （最长 60 秒）。用户会以为「导入没生效」，然后再点一次。
   * 用 `importing` 的**下降沿**触发，而不是在 `onImport` 里 setTimeout ——
   * 后者是猜导入要多久，猜短了扫到旧状态，猜长了白等。
   */
  const wasImporting = useRef(importing);
  useEffect(() => {
    if (wasImporting.current && !importing) void drift.reload(true);
    wasImporting.current = importing;
  }, [importing, drift]);

  /** 来源 Agent 及条目数（同一 Agent 多条来源只算一次） */
  const sourceAgents = useMemo(() => {
    const map = new Map<string, number>();
    for (const it of items) {
      const seen = new Set<string>();
      for (const s of it.sources) {
        if (seen.has(s.agentId)) continue;
        seen.add(s.agentId);
        map.set(s.agentId, (map.get(s.agentId) ?? 0) + 1);
      }
    }
    return [...map.entries()]
      .map(([agentId, count]) => ({ agentId, count }))
      .sort((a, b) => b.count - a.count || a.agentId.localeCompare(b.agentId));
  }, [items]);

  const statHintItems: InfoHintItem[] = stats
    ? [
        {
          term: '条目',
          definition: `${stats.skillCount} 条 Agent 技能、${stats.mcpCount} 条 MCP 服务。技能包含各 Agent 顶层 skills 目录、共享 .agents/skills，以及插件包里自带的 SKILL.md。`,
        },
        ...(stats.duplicateCount > 0
          ? [
              {
                term: '已合并多份',
                definition: `${stats.duplicateCount} 条：同一份内容出现在多个 Agent 目录里，已按内容去重成一条。`,
              },
            ]
          : []),
        ...(stats.blockedCount > 0
          ? [
              {
                term: '含敏感内容',
                definition: `${stats.blockedCount} 条扩展的正文包含疑似密钥或本机用户路径，Clab 暂未保存这些正文。`,
              },
            ]
          : []),
        {
          term: '开关',
          definition: '只控制 Clab 的扩展分发和提示词注入，助手自行加载的原文件保持不变。',
        },
      ]
    : [];

  const plugins = useMemo(() => pluginLibrary(items), [items]);
  const activePlugin = plugins.find(plugin => plugin.id === pluginId);
  const query = keyword.trim().toLowerCase();
  const sourceOptions = sourceAgents.map(({ agentId, count }) => ({
    value: agentId, label: sourceLabel(agentId), hint: String(count),
  }));
  const compareOptions = [...sourceOptions, ...targets
    .filter(t => t.canLinkSkills && !sourceAgents.some(s => s.agentId === t.agentId))
    .map(t => ({ value: t.agentId, label: sourceLabel(t.agentId), hint: '0' }))];
  const comparing = pair.length === 2 && pair.every(id => compareOptions.some(o => o.value === id));
  const filtered = !!(query || agentFilter || status || comparing || view === 'starred');
  const starred = new Set(favorites);
  const matches = (it: ExtensionListItem) => !query ||
    [it.name, it.title, summary(it), ...sourceNames([it])].some(v => v?.toLowerCase().includes(query));
  const visible = items.filter(it => {
    if (view === 'starred' && !starred.has(keyOf(it))) return false;
    if (view === 'skill' || view === 'mcp') {
      if (it.kind !== view) return false;
    }
    if (!matches(it) || (!comparing && agentFilter && !it.sources.some(s => s.agentId === agentFilter))) return false;
    if (status === 'modified') return it.locallyModified;
    if (status === 'blocked') return it.blocked;
    if (status === 'disabled') return !it.enabled;
    if (status === 'enabled') return it.enabled;
    return true;
  });
  const sides: Record<Side, ExtensionListItem[]> = { left: [], both: [], right: [] };
  if (comparing) {
    for (const it of visible) {
      const left = it.sources.some(s => s.agentId === pair[0]);
      const right = it.sources.some(s => s.agentId === pair[1]);
      if (left || right) sides[left && right ? 'both' : left ? 'left' : 'right'].push(it);
    }
  }
  const results = comparing ? sides[side] : visible;
  const skills = results.filter(it => it.kind === 'skill');
  const mcps = results.filter(it => it.kind === 'mcp');
  const packages = comparing || status || view === 'skill' || view === 'mcp' ? [] : plugins.filter(p =>
    (view !== 'starred' || starred.has('plugin:' + p.id)) &&
    (!agentFilter || p.skills.some(it => it.sources.some(s => s.agentId === agentFilter))) &&
    (!query || [p.id, p.title, p.description].some(v => v.toLowerCase().includes(query)) || p.skills.some(matches)));
  const preview = view === 'all' && !filtered && packages.length > 3;

  useEffect(() => { scrollRef.current?.scrollTo(0, 0); }, [view, keyword, agentFilter, status, pair, side]);

  function favorite(key: string, name: string) {
    const saved = starred.has(key);
    const label = (saved ? '取消收藏 ' : '收藏 ') + name;
    return <button type="button" className="tc-icon-btn" aria-pressed={saved}
      aria-label={label} title={label} data-ext-favorite={key} onClick={() => {
        const next = saved ? favorites.filter(k => k !== key) : [...favorites, key];
        setFavorites(next);
        pushPrefs({ favoriteExtensions: next });
      }}><Star size={15} fill={saved ? 'currentColor' : 'none'} /></button>;
  }

  const from = pair[side === 'left' ? 0 : 1];
  const to = pair[side === 'left' ? 1 : 0];
  const showSync = comparing && side !== 'both' && view !== 'mcp';
  const canReceive = targets.some(t => t.agentId === to && t.canLinkSkills);

  function syncChoice(it: ExtensionListItem) {
    const sources = it.sources.filter(s => s.agentId === from);
    const reason = to === 'agents' ? '共享目录会影响多个助手，无法作为同步目标'
      : !canReceive ? '目标助手没有可用的个人技能目录'
      : it.name.includes('/') ? '随插件管理，不能单独同步'
      : it.blocked ? '含敏感内容，暂不支持同步'
      : it.linkProtected ? '受保护的技能，暂不支持同步'
      : sources.length !== 1 ? '请先核对多个同名来源'
      : sharedSkills.includes(to + ':' + sources[0].contentHash) ? '共享目录已提供，无需再同步'
      : '';
    return { name: it.name, sourceHash: sources[0]?.contentHash, reason };
  }
  const choices = showSync ? skills.map(syncChoice) : [];
  const eligible = choices.filter(choice => !choice.reason);

  function refreshAfterSync(target: string, shared: string[]) {
    if (shared.length) setSharedSkills(keys => [...new Set([...keys, ...shared.map(hash => target + ':' + hash)])]);
    onRefresh();
    void drift.reload(true);
  }

  async function syncSkill(it: ExtensionListItem, sourceHash: string) {
    if (linkPending.current) return;
    linkPending.current = true;
    setLinking(it.id);
    try {
      const res = await api.post('/api/extensions/skill/' + encodeURIComponent(it.name) + '/link', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to, sourceHash }),
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || '同步失败，请刷新扩展。');
      const label = sourceLabel(to);
      if (result.outcome === 'shared') {
        MessagePlugin.info(label + ' 可通过共享目录读取这项技能，无需重复安装。');
      } else if (result.outcome === 'linked' || result.outcome === 'present') {
        MessagePlugin.success(result.outcome === 'linked'
          ? it.name + ' 已同步到 ' + label + '，两个助手共用原文件。'
          : label + ' 已有这项技能，已更新来源清单。');
      } else throw new Error('未能确认同步结果，请刷新扩展。');
      refreshAfterSync(to, result.outcome === 'shared' ? [sourceHash] : []);
    } catch (e) {
      MessagePlugin.warning((e as Error).message || '同步失败，请刷新后重试。');
    } finally {
      setLinking('');
      linkPending.current = false;
    }
  }

  function syncAction(it: ExtensionListItem) {
    if (!showSync || it.kind !== 'skill') return null;
    const { reason, sourceHash } = syncChoice(it);
    return <div className="ext-sync">
      {reason ? <span>{reason}</span> :
        <button type="button" className="ext-link" data-ext-sync={to} disabled={!!linking || importing || loading}
          aria-label={'将 ' + it.name + ' 同步到 ' + sourceLabel(to)}
          title={'在 ' + sourceLabel(to) + ' 的技能目录创建链接，共用 ' + sourceLabel(from) + ' 的原文件'}
          onClick={() => void syncSkill(it, sourceHash)}>
          <Link2 size={14} />{linking === it.id ? '正在同步…' : '同步到 ' + sourceLabel(to)}
        </button>}
    </div>;
  }

  function renderRow(it: ExtensionListItem) {
    const key = keyOf(it);
    const unavailable = it.distributable === false;
    const sources = sourceNames([it]).join('、');
    const name = displayName(it);
    return (
      <article key={key} className="tc-card tc-card--lg tc-card--interactive ext-card" data-ext-row={key} data-disabled={it.enabled ? undefined : '1'}>
        <button type="button" className="ext-open" onClick={() => onSelect(it.kind, it.name)}>
          <ExtensionLogoTile item={it} />
          <span className="ext-title" title={it.name}>{name}</span>
          <span className="ext-desc">{summary(it)}</span>
        </button>
        <div className="ext-foot">
          {it.blocked && <span className="ext-warning" data-ext-badge-blocked-text>
            <ShieldAlert size={13} data-ext-badge-blocked />敏感
          </span>}
          {it.locallyModified && <span title="已在 Clab 编辑"><Pencil size={13} data-ext-badge-local /></span>}
          <span className="truncate" title={sources} data-ext-source-count={it.sourceCount > 1 ? it.sourceCount : undefined}>
            {sources || '本地副本'}{it.sourceCount > 1 && '（' + it.sourceCount + ' 份）'}
          </span>
          {unavailable && !showSync && <span className="shrink-0" data-ext-no-target>无自动分发目标</span>}
          {favorite(key, name)}
          <ExtensionSwitch checked={it.enabled} disabled={unavailable}
            label={unavailable ? '无可分发目标，开关不可用' : (it.enabled ? '关闭 ' : '启用 ') + name}
            title={unavailable ? '本机没有可接收的助手' : it.enabled ? '停止分发或注入' : '启用分发或注入'}
            onClick={() => onToggleEnabled(it.kind, it.name, !it.enabled)}
            tone={it.blocked ? 'warn' : 'on'}
            dataAttrs={{ 'data-ext-row-toggle': '', 'data-enabled': it.enabled ? '1' : '0' }} />
        </div>
        {syncAction(it)}
      </article>
    );
  }

  function group(kind: ExtensionKind, rows: ExtensionListItem[], bulk: boolean) {
    if (!rows.length) return null;
    const label = kind === 'skill' ? '技能' : 'MCP 服务';
    const available = rows.filter(it => it.distributable !== false);
    return (
      <section data-ext-group={kind}>
        <div className="ext-heading">
          <h2>{label} <span>{rows.length}</span></h2>
          {kind === 'skill' && eligible.length > 1 &&
            <CompactButton theme="default" variant="outline" data-ext-batch={to}
              disabled={!!linking || importing || loading}
              onClick={() => setBatch({ from, to, fromLabel: sourceLabel(from), toLabel: sourceLabel(to), choices })}>
              <Link2 size={14} className="mr-1" />批量同步到 {sourceLabel(to)}
            </CompactButton>}
          {bulk && <GroupSwitch label={label} kind={kind} onToggleKindEnabled={onToggleKindEnabled}
            distributableCount={available.length}
            distributableDisabledCount={available.filter(it => !it.enabled).length} />}
        </div>
        <div className="ext-grid">{rows.map(renderRow)}</div>
      </section>
    );
  }

  function clearFilters() {
    setKeyword('');
    setView('all');
    setAgentFilter('');
    setStatus('');
    setPair([]);
  }

  const noResults = !packages.length && (view === 'plugin' || !results.length);
  return (
    <PageShell className="ext-library" data-ext-panel>
      <PageScroll scrollRef={scrollRef} className="ext-scroll">
        <PageInner className="ext-body">
          <div className="tc-card tc-card--lg ext-tools">
            <header className="ext-header">
              <div className="ext-heading">
                <PageTitle>扩展</PageTitle>
                {stats && <InfoHint label="扩展统计说明" title="扩展统计" items={statHintItems} />}
              </div>
              <div className="ext-actions">
                <SearchField className="ext-search" label="搜索扩展" placeholder="搜索名称、用途或来源"
                  value={keyword} onChange={setKeyword} data-ext-search />
                <button className="tc-icon-btn" aria-label="重新读取列表" title="刷新列表和本机变化"
                  onClick={handleRefresh} disabled={loading || importing} data-ext-refresh>
                  <RefreshCw size={16} className={loading ? 'animate-spin' : undefined} />
                </button>
                <button type="button" className="tc-btn-secondary shrink-0" data-ext-updates
                  disabled={loading || importing || !!linking} onClick={() => setManager(true)}>更新</button>
                <button className="tc-btn-brand flex items-center gap-1.5"
                  title="从本机 Agent 导入技能和 MCP" onClick={onImport} disabled={loading || importing} data-ext-import>
                  <Download size={15} />{importing ? '导入中' : '导入'}
                </button>
              </div>
            </header>
            <div className="ext-bar">
              <div className="ext-tabs" role="group" aria-label="扩展类型">
                {(Object.keys(views) as View[]).map(id => (
                  <button key={id} aria-pressed={view === id} data-ext-view={id} onClick={() => {
                    setView(id);
                    if (id === 'plugin') { setPair([]); setStatus(''); }
                  }}>{id === 'starred' && <Star size={13} />}{views[id]}</button>
                ))}
              </div>
              <div className="ext-filters" data-ext-agent-filter>
                {!comparing && sourceOptions.length > 0 && <EnumSelect size="compact" label="筛选来源" align="end"
                  value={agentFilter} onChange={setAgentFilter} showHints
                  triggerAttrs={{ 'data-ext-sources': '' }} optionAttrs={value => ({ 'data-ext-agent': value })}
                  options={[{ value: '', label: '全部来源' }, ...sourceOptions]} />}
                {view !== 'plugin' && <EnumSelect size="compact" label="筛选状态" align="end"
                  value={status} onChange={setStatus} triggerAttrs={{ 'data-ext-status': '' }}
                  options={[{ value: '', label: '全部状态' }, { value: 'enabled', label: '已启用' },
                    { value: 'disabled', label: '已关闭' }, { value: 'modified', label: '本地修改' },
                    { value: 'blocked', label: '含敏感内容' }]} />}
                {sourceOptions.length > 0 && compareOptions.length > 1 && <button className="ext-link" data-ext-compare aria-pressed={comparing}
                  onClick={() => {
                    if (comparing) { setPair([]); return; }
                    if (view === 'plugin') setView('all');
                    const first = agentFilter || sourceOptions[0].value;
                    setPair([first, compareOptions.find(o => o.value !== first && o.value !== 'agents')?.value
                      ?? compareOptions.find(o => o.value !== first)!.value]);
                    setAgentFilter('');
                    setSide('left');
                  }}><ArrowLeftRight size={15} />{comparing ? '结束对比' : '对比来源'}</button>}
              </div>
            </div>
          </div>
          {comparing && <div className="ext-compare">
            <div className="ext-bar">
              <div className="ext-actions">
                {pair.map((id, i) => (
                  <EnumSelect key={i} size="compact" label={i ? '第二个来源' : '第一个来源'}
                    value={id} triggerAttrs={{ 'data-ext-pair': String(i) }}
                    options={compareOptions.map(o => ({ ...o, disabled: o.value === pair[1-i] }))}
                    onChange={value => setPair(pair.map((v, j) => j === i ? value : v))} />
                ))}
              </div>
              <div className="ext-tabs" role="group" aria-label="对比结果">
                {(['left', 'both', 'right'] as const).map(id =>
                  <button key={id} data-ext-side={id} aria-pressed={side === id} onClick={() => setSide(id)}>
                    {id === 'both' ? '共同拥有' : '仅 ' + sourceLabel(pair[id === 'left' ? 0 : 1])} {sides[id].length}
                  </button>)}
              </div>
            </div>
            <p>{showSync && skills.length && canReceive
              ? '同步会在 ' + sourceLabel(to) + ' 的技能目录创建链接，共用 ' + sourceLabel(from) + ' 的原文件。后续修改两边可见，已有技能不会被覆盖。'
              : '按已导入的技能和 MCP 来源对比。助手还可能通过共享目录或 Clab 获取扩展。'}</p>
          </div>}
          {driftCounts && driftCounts.total > 0 && (
            <div className="ext-change" data-ext-drift data-ext-drift-total={driftCounts.total}>
              <AlertCircle size={15} />
              <span data-ext-drift-summary>{driftCounts.total} 处变化</span>
              <span data-ext-drift-breakdown>{[
                safeCount > 0 && `可直接同步 ${safeCount} 条`,
                decisionCount > 0 && `需要你决定 ${decisionCount} 条`,
              ].filter(Boolean).join('，')}</span>
              <button className="ext-link" onClick={() => setDriftOpen(true)} data-ext-drift-toggle>
                审阅<ChevronRight size={14} />
              </button>
            </div>
          )}
          {error && <p className="ext-warning" role="alert">{error}</p>}
          <div data-ext-list>
            {packages.length > 0 && <section>
              <div className="ext-heading">
                <h2>插件 <span>{packages.length}</span></h2>
                {preview && <button className="ext-link" onClick={() => setView('plugin')}>查看全部<ChevronRight size={14} /></button>}
              </div>
              <div className="ext-grid">
                {(preview ? packages.slice(0, 3) : packages).map(p => (
                  <article key={p.id} className="tc-card tc-card--lg tc-card--interactive ext-card ext-package">
                    <button className="ext-open" data-ext-plugin={p.id} onClick={() => setPluginId(p.id)}>
                      {p.id === 'easyrag'
                        ? <span className="ext-tile" data-tone="green"><BookOpen size={21} /></span>
                        : <ExtensionLogoTile item={p.skills.find(it => it.logoSrc) ?? p.skills[0]} />}
                      <span className="ext-title">{p.title}<ChevronRight size={15} /></span>
                      <span className="ext-desc">{p.description}</span>
                    </button>
                    <div className="ext-foot">
                      <span className="truncate">{p.id === 'easyrag' ? '按需连接' :
                        sourceNames(p.skills).join('、') + '，' + p.skills.length + ' 个技能'}</span>
                      {favorite('plugin:' + p.id, p.title)}
                    </div>
                  </article>
                ))}
              </div>
            </section>}
            {loading && !items.length ? (
              <div className="tc-ext-skeleton" role="status" aria-label="正在读取扩展…" data-ext-skeleton>
                {[0,1,2].map(i => <div key={i} className="tc-ext-skel-row"><span className="tc-ext-skel-avatar" /></div>)}
              </div>
            ) : !items.length && view === 'all' && !filtered ? (
              <div className="ext-empty" data-ext-empty>
                <h2>还没有导入技能和 MCP</h2>
                <p>从本机助手读取扩展，保留原始文件。</p>
                <button className="tc-btn-secondary" disabled={importing} onClick={onImport}>从本机导入</button>
              </div>
            ) : noResults ? (
              <div className="ext-empty" data-ext-search-empty>
                <p>{view === 'starred' && !query && !comparing && !status && !agentFilter
                  ? '点扩展上的星标，把常用项放在这里。' : '没有符合条件的扩展'}</p>
                <button className="ext-link" onClick={clearFilters} data-ext-clear-search>查看全部扩展</button>
              </div>
            ) : view !== 'plugin' && <>
              {group('mcp', mcps, !filtered)}
              {group('skill', skills, !filtered)}
            </>}
          </div>
        </PageInner>
      </PageScroll>
      {batch && <SkillSyncDialog batch={batch} onClose={() => setBatch(null)} onRefresh={refreshAfterSync} />}
      {manager && <SkillManagerDialog agents={agents} onClose={() => setManager(false)} onRefresh={handleRefresh} />}
      {activePlugin && !detailOpen && (
        <FeatureDialog title={activePlugin.title} width={760} height={420} anchor="data-ext-plugin-detail"
          subtitle={activePlugin.id === 'easyrag' ? activePlugin.description :
            '来自 ' + sourceNames(activePlugin.skills).join('、') + '。打开技能查看详情和可用助手'}
          onClose={() => setPluginId('')}>
          <div className="ext-library">
            <PageScroll className="ext-scroll">
              <PageInner className="ext-body">
                {activePlugin.id === 'easyrag' && <EasyRagPanel />}
                {group('skill', activePlugin.skills, false)}
              </PageInner>
            </PageScroll>
          </div>
        </FeatureDialog>
      )}
      {driftOpen && drift.report && (
        <ExtensionDriftDialog
          report={drift.report}
          applying={drift.applying}
          error={drift.error}
          sourceLabel={sourceLabel}
          onResolve={async (action, review) => {
            const ok = await drift.resolve(action, review);
            onRefresh();
            return ok;
          }}
          onApply={applyDrift}
          onClose={() => setDriftOpen(false)}
          onOpenEntry={(kind, name) => {
            setDriftOpen(false);
            onSelect(kind, name);
          }}
          onHandoff={prompt => {
            setDriftOpen(false);
            onHandoffToAssistant(prompt);
          }}
        />
      )}
    </PageShell>
  );
}

function GroupSwitch({
  label, kind, distributableCount, distributableDisabledCount, onToggleKindEnabled,
}: {
  label: string;
  kind: ExtensionKind;
  distributableCount: number;
  distributableDisabledCount: number;
  onToggleKindEnabled: ExtensionPanelProps['onToggleKindEnabled'];
}) {
  const allEnabled = distributableDisabledCount === 0;
  const allDisabled = distributableDisabledCount === distributableCount;
  const noneDistributable = distributableCount === 0;
  return (
    <div className="ext-bulk">
      <span>{noneDistributable ? '无分发目标' : allEnabled ? '全部启用' : allDisabled ? '全部关闭' : '部分启用'}</span>
      <ExtensionSwitch
        checked={noneDistributable ? false : allEnabled ? true : allDisabled ? false : 'mixed'}
        onClick={() => onToggleKindEnabled(kind, !allEnabled)}
        label={
          noneDistributable
            ? `${label}整组无可分发目标，开关不可用`
            : allEnabled
              ? `关闭全部${label}`
              : `启用全部${label}`
        }
        title={
          noneDistributable
            ? `整组都没有能接收的 Agent（目标目录不存在或没有挂载通道），一键开关暂不可用`
            : allEnabled
              ? `一键关闭全部${label}（共 ${distributableCount} 条可分发，零目标的跳过）`
              : `一键启用全部${label}（共 ${distributableCount} 条可分发，零目标的跳过）`
        }
        disabled={noneDistributable}
        size={14}
        dataAttrs={{ 'data-ext-group-toggle': '', 'data-enabled': allEnabled ? '1' : '0' }}
      />
    </div>
  );
}
