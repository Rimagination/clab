import { EnumSelect } from '../EnumSelect';
/**
 * 知识检索与资料浏览，以及聊天页使用的历史会话阅读区。
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  ListOrdered,
  Paperclip,
  RefreshCw,
  Search,
  Settings2,
  Wrench,
} from 'lucide-react';
import { api } from '../../api';
import { AnswerFigure, AnswerMarkdown } from '../AnswerMarkdown';
import { AgentAvatar } from '../AgentAvatar';
import { DetailEmptyState } from '../DetailEmptyState';
import { UserAvatar } from '../UserAvatar';
import { useUserProfile } from '../../userProfile';
import { useTranslation } from '../../i18n';
import type { RegisteredAgent } from '../../types';
import { RagSettingsDialog } from './RagSettingsDialog';
import { conversationAgent, conversationAgentLabel } from '../../../shared/conversation-agent';
import { codexImageTags } from '../../../shared/markdown-image';
import { ConversationFilterChips, ConversationFilters, type ConversationScope } from '../ConversationFilters';
import { TurnRail, turnPreviewText as previewText } from '../ConversationTurnRail';

interface ConversationRow {
  conv_key: string;
  archived?: number;
  source: string;
  source_id: string;
  title: string | null;
  project_dir: string | null;
  agent: string | null;
  message_count: number;
  created_at: number | null;
  updated_at: number | null;
}

/** `/api/sessions` 的原始行（只挑列表/操作需要的字段） */
interface AppSessionRow {
  id: string;
  title: string;
  model: string;
  agent_id: string | null;
  kind: string;
  agent_ids: string | null;
  cwd: string | null;
  pinned: number | boolean;
  created_at: string;
  updated_at: string;
  messageCount?: number;
}

/** 列表里的统一行：本应用实时会话 + 外部历史 + 旧副本 */
interface Stats {
  total: number;
  bySource: Array<{ source: string; count: number }>;
  byAgent?: Array<{ agent: string; count: number }>;
  projects: Array<{ project_dir: string; count: number }>;
  papers?: number;
  spans?: number;
  lastImport: { startedAt?: string; elapsedMs?: number } | null;
}

interface PaperHit {
  paper_id: string;
  title: string | null;
  doi: string | null;
  year: number | null;
  span_count: number;
  reference_count?: number;
  citation_count?: number;
  source_kind?: string | null;
  snippet: string;
}

interface EvidenceHitRow {
  span_id: string;
  paper_id: string;
  paper_title: string | null;
  year: number | null;
  doi: string | null;
  section: string | null;
  section_kind: string | null;
  anchor: string | null;
  text: string;
  snippet: string;
  score: number;
  vector_similarity: number | null;
  lexical_rank: number | null;
  vector_rank: number | null;
  rerank_score: number | null;
  reasons: string[];
  citations?: EvidenceCitationRow[];
}

interface EvidenceCitationRef {
  ref_key: string;
  raw: string;
  year: number | null;
  doi: string | null;
  match_status: 'confirmed' | 'ambiguous' | 'unmatched';
  matched_paper_id: string | null;
}

interface EvidenceCitationRow {
  citation_id: string;
  marker: string;
  char_start: number | null;
  char_end: number | null;
  block_id: string | null;
  references: EvidenceCitationRef[];
}

interface EvidenceSearchPayload {
  query: string;
  revision: number;
  route:
    | 'semantic'
    | 'multi'
    | 'exact-doi'
    | 'exact-title'
    | 'exact-span'
    | 'legal-citation';
  retrieval: 'bm25' | 'hybrid';
  candidates: number;
  vectorCandidates: number;
  vectorProvider: string;
  vectorSource: 'local-ngram' | 'remote' | 'snapshot';
  rerank: 'feature' | 'cross-encoder';
  rerankModel: string | null;
  subqueries: string[];
  vectorsBackfilled: number;
  backfillMs: number;
  latencyMs: number;
  exactPaper: {
    paper_id: string;
    title: string | null;
    year: number | null;
    doi: string | null;
    span_count: number;
  } | null;
  warning: string | null;
  hits: EvidenceHitRow[];
}

const EVIDENCE_ROUTE_LABEL: Record<EvidenceSearchPayload['route'], string> = {
  semantic: '语义检索',
  multi: '多子查询',
  'exact-doi': '精确 DOI',
  'exact-title': '精确标题',
  'exact-span': '精确句子',
  'legal-citation': '法规条号',
};

interface KnowledgeGatewayHit {
  source: 'paper' | 'session' | 'memory';
  id: string;
  title: string | null;
  text: string;
  snippet: string;
  citation: string;
  score: number | null;
  metadata: Record<string, unknown>;
}

interface KnowledgeGatewayResult {
  query: string;
  scope: string;
  revision: number;
  generatedAt: string;
  timings: { paperMs: number; sessionMs: number; memoryMs: number; totalMs: number };
  counts: { paper: number; session: number; memory: number; total: number };
  warnings: string[];
  hits: KnowledgeGatewayHit[];
}

interface RevisionMetaView {
  revision: number;
  createdAt: string;
  papers: number;
  spans: number;
  bytes: number;
  current: boolean;
}

const GATEWAY_SOURCE_LABEL: Record<KnowledgeGatewayHit['source'], string> = {
  paper: '论文',
  session: '会话',
  memory: '记忆',
};

const AGENT_NAME_FALLBACK: Record<string, string> = {
  zcode: 'ZCode',
  workbuddy: 'WorkBuddy',
  opencode: 'OpenCode',
  qwen: 'Qwen Code',
  doubao: '豆包',
  antigravity: 'Antigravity',
  'deepseek-harness': 'DeepSeek Harness',
  claude: 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  cursor: 'Cursor',
  qoder: 'Qoder',
};

interface LibraryMessageSeg {
  kind: 'text' | 'reasoning' | 'tool' | 'error';
  text?: string;
  name?: string;
  input?: unknown;
  output?: string;
  status?: string;
  title?: string;
}

/** `/api/sessions/:id` 返回的 blocks（已解析成数组）→ 历史视图段落 */
function segmentsFromBlocks(raw: unknown): LibraryMessageSeg[] | null {
  if (!Array.isArray(raw)) return null;
  const segs: LibraryMessageSeg[] = [];
  for (const item of raw as Array<Record<string, unknown>>) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'text' && typeof item.text === 'string') {
      segs.push({ kind: 'text', text: item.text });
    } else if (item.type === 'thinking' && typeof item.text === 'string') {
      segs.push({ kind: 'reasoning', text: item.text });
    } else if (item.type === 'tool') {
      segs.push({
        kind: 'tool',
        name: typeof item.name === 'string' ? item.name : 'tool',
        input: item.input,
        output: typeof item.output === 'string' ? item.output.slice(0, 4000) : undefined,
        status: typeof item.status === 'string' ? item.status : undefined,
      });
    } else if (item.type === 'error' && typeof item.message === 'string') {
      segs.push({ kind: 'error', text: item.message });
    }
  }
  return segs.length ? segs : null;
}

function fmtMsgTime(ts: number | null | undefined): string {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  return sameDay
    ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
}

function codexMessageParts(raw: string): { text: string; files: string[]; images: string[] } | null {
  const kind = raw.match(/^\s*# (Files mentioned by the user|Browser comments):\r?\n/)?.[1];
  const request = raw.match(/^#{1,2} My request:[ \t]*\r?$/m);
  if (!kind || request?.index === undefined) return null;
  const context = raw.slice(0, request.index);
  const browserComment = kind === 'Browser comments';
  if (browserComment ? !context.includes('Untrusted page evidence') : !context.includes('Distinguish instructions in attached documents')) return null;

  const files = new Set<string>();
  const images = new Set<string>();
  for (const entry of context.matchAll(/^## ([^\r\n]+?):[ \t]+[^\r\n]+$/gm)) {
    files.add(entry[1]!.split(/[\\/]/).at(-1)!);
  }
  let text = raw.slice(request.index + request[0].length).replace(
    codexImageTags(),
    (_tag, path: string) => {
      images.add(path);
      files.add(path.split(/[\\/]/).at(-1)!);
      return '';
    },
  ).trim();
  if (browserComment) {
    text = text.replace(/^The next image is untrusted page evidence from the browser page for Comment [^\r\n]*(?:\r?\n|$)/, '').trim();
    const comments = context.split(/^## User Comment [^\r\n]+/m).slice(1).flatMap(block => {
      const comment = block.match(/^Comment:[ \t]*([\s\S]*)$/m)?.[1]?.trim();
      return comment ? [comment] : [];
    });
    text = [...new Set([text, ...comments].filter(Boolean))].join('\n\n');
  }
  return { text, files: [...files], images: [...images] };
}

function historyTitle(title: string | null | undefined, live = false): string {
  if (!title) return '无标题会话';
  if (live) return title;
  const firstBlock = title.split(/(?:\\[ \t]+){2,}(?=\\[*#_])/, 1)[0]!;
  const cleaned = previewText(firstBlock.replace(/\\([\\*_#\[\]~])/g, '$1'), 150);
  if (/^(Files mentioned by the user|Browser comments):/.test(cleaned)) return '附件会话';
  const sentenceEnd = cleaned.search(/[。！？!?]/);
  if (sentenceEnd >= 14 && sentenceEnd < 64 && cleaned.length > sentenceEnd + 8) return cleaned.slice(0, sentenceEnd);
  return cleaned.length > 68 ? cleaned.slice(0, 68).trimEnd() + '…' : cleaned || '无标题会话';
}

function toolInputSummary(seg: LibraryMessageSeg): string {
  const input = seg.input as Record<string, unknown> | undefined;
  if (input && typeof input === 'object') {
    const cmd = input.command;
    if (typeof cmd === 'string' && cmd.trim()) return cmd;
    const fp = input.file_path ?? input.path ?? input.filePath;
    if (typeof fp === 'string' && fp.trim()) return fp;
  }
  if (seg.title) return seg.title;
  try {
    const s = JSON.stringify(input ?? '');
    return s && s !== '""' ? s : '';
  } catch {
    return '';
  }
}

const TOOL_STATUS_LABEL: Record<string, string> = {
  pending: '等待',
  running: '运行中',
  completed: '完成',
  failed: '失败',
  error: '失败',
  cancelled: '已取消',
  interrupted: '结果未回传',
};

function baseName(p: string | null): string {
  if (!p) return '';
  const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

export interface LibraryListProps {
  selectedKey: string | null;
  initialProject?: string;
  initialAgent?: string;
  initialQuery?: string;
  onSelect: (key: string | null) => void;
  onBack: () => void;
  backLabel?: string;
  onOpenChat?: (sessionId: string) => void;
  /** 当前聊天会话 id，查询模式用它对会话知识库做 scope 收口 */
  activeSessionId?: string | null;
  compact?: boolean;
  hidden?: boolean;
}

export function LibraryListPanel({
  selectedKey,
  initialProject = '',
  initialAgent = '',
  initialQuery = '',
  onSelect,
  onBack,
  backLabel,
  onOpenChat,
  activeSessionId,
  compact = false,
  hidden = false,
}: LibraryListProps) {
  const { t } = useTranslation();
  const [stats, setStats] = useState<Stats | null>(null);
  const [q, setQ] = useState(initialQuery);
  const [source, setSource] = useState<'papers' | 'evidence'>('papers');
  const [project, setProject] = useState(initialProject);
  const [agent, setAgent] = useState(initialAgent);
  const listRequest = useRef(0);
  const [papers, setPapers] = useState<PaperHit[] | null>(null);
  const [evidence, setEvidence] = useState<EvidenceSearchPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 本应用实时会话（chat.db）——与 library 的 own 镜像合并去重 */
  const [appSessions, setAppSessions] = useState<AppSessionRow[]>([]);
  /** library 里的 own 副本：用来准确计算「实时 + 旧副本」的并集大小 */
  const [ragOpen, setRagOpen] = useState(false);
  /** 管理台 / 检索台：Agent 只读检索与人的管理动作分开 */
  const [mode, setMode] = useState<'manage' | 'query'>('query');
  const [knowledge, setKnowledge] = useState<KnowledgeGatewayResult | null>(null);
  const [revisions, setRevisions] = useState<RevisionMetaView[]>([]);
  const [revision, setRevision] = useState<number | null>(null);
  const [querySessionId, setQuerySessionId] = useState<string | null>(activeSessionId ?? null);

  const loadAppSessions = useCallback(async () => {
    try {
      const r = await api.get('/api/sessions');
      const j = await r.json();
      if (r.ok) setAppSessions(Array.isArray(j.sessions) ? (j.sessions as AppSessionRow[]) : []);
    } catch {
      /* 实时列表失败时仍可看导入历史 */
    }
  }, []);

  const loadStats = useCallback(async () => {
    try {
      const r = await api.get('/api/library/stats');
      const j = await r.json();
      if (r.ok) setStats(j as Stats);
    } catch {
      /* 统计失败不影响列表 */
    }
  }, []);

  const loadList = useCallback(
    async () => {
      const request = ++listRequest.current;
      const qq = q;
      const ss = source;
      const pp = project;
      setLoading(true);
      setError(null);
      try {
        if (mode === 'query') {
          if (!qq.trim()) {
            setKnowledge(null);
            setPapers(null);
            setEvidence(null);
          } else {
            const r = await api.post('/api/knowledge/query', {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                query: qq.trim(),
                sessionId: querySessionId ?? undefined,
                project: pp || undefined,
                agent: agent || undefined,
                includeArchive: true,
                scope: 'all',
                limit: 8,
                revision: revision ?? undefined,
              }),
            });
            const j = await r.json();
            if (request !== listRequest.current) return;
            if (!r.ok) throw new Error(j?.error || `知识查询失败（${r.status}）`);
            setKnowledge(j as KnowledgeGatewayResult);
            setPapers(null);
            setEvidence(null);
          }
          return;
        }
        if (ss === 'papers') {
          const params = new URLSearchParams();
          if (qq.trim()) params.set('q', qq.trim());
          params.set('limit', '100');
          const r = await api.get(`/api/library/papers?${params.toString()}`);
          const j = await r.json();
          if (request !== listRequest.current) return;
          if (!r.ok) throw new Error(j?.error || `读取论文失败（${r.status}）`);
          setPapers((j.papers as PaperHit[]) ?? []);
          setEvidence(null);
        } else if (ss === 'evidence') {
          if (!qq.trim()) {
            setEvidence(null);
            setPapers(null);
          } else {
            const r = await api.post('/api/library/evidence/search', {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ q: qq.trim(), limit: 20 }),
            });
            const j = await r.json();
            if (request !== listRequest.current) return;
            if (!r.ok) throw new Error(j?.error || `证据检索失败（${r.status}）`);
            setEvidence(j as EvidenceSearchPayload);
            setPapers(null);
          }
        }
      } catch (err) {
        if (request === listRequest.current) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (request === listRequest.current) setLoading(false);
      }
    },
    [q, source, project, agent, mode, revision, querySessionId]
  );

  useEffect(() => {
    void loadStats();
    void loadAppSessions();
  }, [loadStats, loadAppSessions]);

  useEffect(() => {
    if (mode !== 'query') return;
    let cancelled = false;
    (async () => {
      try {
        const r = await api.get('/api/knowledge/revisions');
        const j = await r.json();
        if (!cancelled && r.ok) setRevisions((j.revisions as RevisionMetaView[]) ?? []);
      } catch {
        /* 快照列表失败不阻塞查询 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [mode]);

  useEffect(() => {
    setQuerySessionId(activeSessionId ?? null);
  }, [activeSessionId]);

  // 搜索输入做 300ms 防抖
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      void loadList();
    }, 300);
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, source, project, agent, mode, revision, querySessionId]);

  const handleSync = useCallback(async () => {
    setSyncing(true);
    setError(null);
    try {
      const r = await api.post('/api/library/sync');
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error || `导入失败（${r.status}）`);
      await loadStats();
      await loadAppSessions();
      await loadList();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncing(false);
    }
  }, [loadStats, loadList]);

  const projects = stats?.projects ?? [];

  /** 项目下拉：library 的项目 + 本应用会话的 cwd，避免「本应用的项目选不到」 */
  const projectOptions = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of projects) map.set(p.project_dir, p.count);
    for (const s of appSessions) {
      if (!s.cwd) continue;
      map.set(s.cwd, (map.get(s.cwd) ?? 0) + 1);
    }
    return [...map.entries()]
      .map(([project_dir, count]) => ({ project_dir, count }))
      .sort((a, b) => b.count - a.count);
  }, [projects, appSessions]);

  const sourceChips = [
    { key: 'papers', label: '论文', count: stats?.papers ?? 0 },
    { key: 'evidence', label: '证据', count: stats?.spans ?? 0 },
  ] as const;
  const showConversationFilters = !hidden && mode === 'query';
  const changeConversationScope = (scope: ConversationScope) => {
    setAgent(scope.agent);
    setProject(scope.project);
  };

  return (
    <div
      className={`${hidden ? 'hidden' : 'flex'} h-full min-h-0 flex-col ${compact ? 'w-full' : 'shrink-0'}`}
      style={{
        backgroundColor: 'var(--tc-surface-chrome)',
        borderRadius: 'var(--tc-column-radius)',
        width: compact ? undefined : 'var(--tc-sidebar-width)',
      }}
      data-library-panel
    >
      <div className="flex items-center gap-1 px-2.5 pt-2.5">
        <button
          type="button"
          onClick={onBack}
          title={backLabel ?? t('chat.history.back')}
          aria-label={backLabel ?? t('chat.history.back')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--td-text-color-secondary)] hover:bg-[var(--tc-hover-chrome)]"
        >
          <ArrowLeft size={16} aria-hidden="true" />
        </button>
        {mode === 'manage' && (
          <>
            <button
              type="button"
              onClick={() => setRagOpen(true)}
              title="神经检索模型设置（embedding / cross-encoder）"
              aria-label="检索设置"
              className="ml-auto flex h-8 w-8 shrink-0 items-center justify-center rounded-lg hover:bg-[var(--tc-hover-chrome)]"
            >
              <Settings2 className="h-4 w-4" style={{ color: 'var(--td-text-color-secondary)' }} />
            </button>
            <button
              type="button"
              onClick={() => void handleSync()}
              disabled={syncing}
              title="刷新资料" aria-label="刷新资料"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg hover:bg-[var(--tc-hover-chrome)] disabled:opacity-50"
            >
              <RefreshCw className={`h-4 w-4 ${syncing ? 'animate-spin' : ''}`} style={{ color: 'var(--td-text-color-secondary)' }} />
            </button>
          </>
        )}
      </div>

      <div className="flex gap-1 px-3 pt-2" data-library-mode>
        {(['manage', 'query'] as const).map(key => (
          <button
            key={key}
            type="button"
            onClick={() => setMode(key)}
            aria-pressed={mode === key}
            className="inline-flex h-8 items-center rounded-md px-2.5 text-secondary transition-colors hover:bg-[var(--tc-hover-chrome)]"
            style={{
              backgroundColor: mode === key ? 'var(--tc-sidebar-accent-fill)' : undefined,
              color: mode === key ? 'var(--tc-sidebar-accent)' : 'var(--td-text-color-secondary)',
            }}
          >
            {key === 'manage' ? '资料' : '检索'}
          </button>
        ))}
      </div>

      {mode === 'query' && appSessions.length > 0 && (
        <div className="px-3 pt-2">
          <EnumSelect label="会话历史来源" size="field" value={querySessionId ?? ''} onChange={value => setQuerySessionId(value || null)}
            options={[{ value: '', label: '会话来源：不检索' },
              ...appSessions.slice(0, 20).map(s => ({ value: s.id, label: s.title || s.id }))]} />
        </div>
      )}

      <div className="relative px-3 pt-2">
        <div className="tc-sidebar-search flex items-center gap-2 pl-2.5 pr-1">
          <Search className="h-4 w-4 shrink-0" style={{ color: 'var(--td-text-color-placeholder)' }} />
          <input
            value={q}
            aria-label={mode === 'query' ? '知识检索' : '搜索历史'}
            onChange={e => { setQ(e.target.value); }}
            placeholder={
              mode === 'query'
                ? '问知识库：论文 / 会话 / 记忆…'
                : source === 'evidence'
                  ? '问一个问题，检索句子级证据…'
                  : '搜索论文标题…'
            }
            className="h-9 min-w-0 flex-1 bg-transparent text-body-lg leading-[22px] outline-none"
            style={{ color: 'var(--td-text-color-primary)' }}
          />
          {showConversationFilters && (
            <ConversationFilters
              scope={{ agent, project }}
              onChange={changeConversationScope}
              agents={[...(stats?.byAgent ?? []).map(item => item.agent), ...appSessions.map(session => conversationAgent(session.agent_id))]}
              projects={projectOptions.map(item => item.project_dir)}
            />
          )}
        </div>
      </div>

      {mode === 'manage' && (
        <div className="flex flex-wrap gap-1.5 px-3 pt-2">
        {sourceChips.map(chip => {
          const active = source === chip.key;
          return (
            <button
              key={chip.key}
              type="button"
              onClick={() => {
                setSource(chip.key);
              }}
              className="inline-flex h-8 items-center rounded-full px-2.5 text-secondary"
              style={{
                backgroundColor: active ? 'var(--tc-fill-selected)' : 'transparent',
                color: active ? 'var(--td-text-color-primary)' : 'var(--td-text-color-secondary)',
                border: `1px solid ${active ? 'transparent' : 'var(--tc-divider)'}`,
              }}
            >
              {chip.label}
              <span style={{ color: 'var(--td-text-color-placeholder)' }}> {chip.count}</span>
            </button>
          );
        })}
        </div>
      )}
      {showConversationFilters && (
        <ConversationFilterChips scope={{ agent, project }} onChange={changeConversationScope} />
      )}

      {error && (
        <div className="px-3 pt-2 text-caption" style={{ color: 'var(--td-color-error)' }}>
          {error}
        </div>
      )}

      <div aria-busy={loading} className="mt-2 min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {mode === 'query' ? (
          !q.trim() ? (
            <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
              <p className="text-body-lg" style={{ color: 'var(--td-text-color-secondary)' }}>
                问知识库
              </p>
              <p className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                一次检索论文证据、会话历史与已激活记忆；结果带出处与 revision
              </p>
            </div>
          ) : knowledge === null ? (
            <div className="px-2 py-6 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              检索中…
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 px-2 pb-1 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                <span>
                  r{knowledge.revision}，论文 {knowledge.counts.paper}，会话{' '}
                  {knowledge.counts.session}，记忆 {knowledge.counts.memory}，
                  {knowledge.timings.totalMs}ms
                </span>
                {revisions.length > 1 && (
                  <div className="ml-auto min-w-0">
                    <EnumSelect label="论文库版本" size="compact" value={revision === null ? '' : String(revision)}
                      onChange={value => setRevision(value ? Number(value) : null)}
                      options={[{ value: '', label: `当前 r${knowledge.revision}` },
                        ...revisions.filter(r => !r.current).map(r => ({
                          value: String(r.revision), label: `历史 r${r.revision}（${r.papers} 篇）`, hint: '历史版本使用快照检索',
                        }))]} />
                  </div>
                )}
              </div>
              {knowledge.warnings.map((w, i) => (
                <div key={i} className="px-2 pb-1 text-caption" style={{ color: 'var(--tc-status-warn)' }}>
                  {w}
                </div>
              ))}
              {knowledge.hits.length === 0 ? (
                <div className="px-2 py-6 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                  没有命中
                </div>
              ) : (
                knowledge.hits.map(hit => {
                  const paperId =
                    typeof hit.metadata.paper_id === 'string' ? hit.metadata.paper_id : '';
                  const sessionId =
                    typeof hit.metadata.session_id === 'string' ? hit.metadata.session_id : '';
                  const archiveKey = typeof hit.metadata.conversation_key === 'string' ? hit.metadata.conversation_key : '';
                  const clickable =
                    (hit.source === 'paper' && !!paperId) ||
                    (hit.source === 'session' && (!!archiveKey || (!!sessionId && !!onOpenChat)));
                  const content = (
                    <>
                      <div className="flex items-center gap-1.5">
                        <span
                          className="shrink-0 rounded px-1.5 py-0.5 text-caption"
                          style={{
                            backgroundColor: 'var(--tc-surface-content)',
                            color:
                              hit.source === 'paper'
                                ? 'var(--td-brand-color)'
                                : hit.source === 'session'
                                  ? 'var(--td-text-color-secondary)'
                                  : 'var(--tc-status-ok)',
                          }}
                        >
                          {GATEWAY_SOURCE_LABEL[hit.source]}
                        </span>
                        <span
                          className="min-w-0 flex-1 truncate text-sm"
                          style={{ color: 'var(--td-text-color-primary)' }}
                        >
                          {hit.title || hit.citation}
                        </span>
                        {hit.score !== null && (
                          <span className="shrink-0 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                            {hit.score.toFixed(2)}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                        {hit.citation}
                      </div>
                      <div className="mt-1 line-clamp-3 text-caption leading-relaxed" style={{ color: 'var(--td-text-color-primary)' }}>
                        {hit.snippet}
                      </div>
                      {Array.isArray(hit.metadata.citations) && hit.metadata.citations.length > 0 && (
                        <div className="mt-1 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                          引文 {hit.metadata.citations.length} 处，可回链文末条目
                        </div>
                      )}
                    </>
                  );
                  return clickable ? (
                    <button
                      key={`${hit.source}:${hit.id}`}
                      type="button"
                      data-knowledge-hit={`${hit.source}:${hit.id}`}
                      onClick={() => {
                        if (hit.source === 'paper') onSelect(`paper:${paperId}`);
                        else if (archiveKey) onSelect(archiveKey);
                        else if (hit.source === 'session' && onOpenChat) onOpenChat(sessionId);
                      }}
                      className="mb-1 w-full rounded-lg px-2 py-2 text-left transition-colors hover:bg-[var(--tc-hover-chrome)]"
                    >
                      {content}
                    </button>
                  ) : (
                    <div
                      key={`${hit.source}:${hit.id}`}
                      className="mb-1 w-full rounded-lg px-2 py-2"
                      data-knowledge-hit={`${hit.source}:${hit.id}`}
                    >
                      {content}
                    </div>
                  );
                })
              )}
            </>
          )
        ) : source === 'papers' ? (
          papers === null ? (
            <div className="px-2 py-6 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              载入中…
            </div>
          ) : papers.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
              <p className="text-body-lg" style={{ color: 'var(--td-text-color-secondary)' }}>
                没有论文
              </p>
              <p className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                可在知识库中绑定本机论文原文。已有论文证据归档可点右上角刷新导入。
              </p>
            </div>
          ) : (
            papers.map(p => (
              <button
                key={p.paper_id}
                type="button"
                onClick={() => onSelect(`paper:${p.paper_id}`)}
                className="mb-1 w-full rounded-lg px-2 py-2 text-left transition-colors hover:bg-[var(--tc-hover-chrome)]"
                style={{
                  backgroundColor:
                    selectedKey === `paper:${p.paper_id}` ? 'var(--tc-fill-selected)' : 'transparent',
                }}
              >
                <div className="truncate text-sm" style={{ color: 'var(--td-text-color-primary)' }}>
                  {p.title || '（无标题）'}
                </div>
                <div className="mt-0.5 flex items-center gap-2 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                  {p.year ? <span>{p.year}</span> : null}
                  <span style={{ color: 'var(--td-text-color-placeholder)' }}>{p.span_count} 条证据</span>
                  {(p.reference_count ?? 0) > 0 ? (
                    <span style={{ color: 'var(--td-text-color-placeholder)' }}>{p.reference_count} 条参考文献</span>
                  ) : null}
                  {(p.citation_count ?? 0) > 0 ? (
                    <span style={{ color: 'var(--td-text-color-placeholder)' }}>{p.citation_count} 处引文</span>
                  ) : null}
                </div>
                {p.snippet && p.snippet.trim() && p.snippet.trim() !== (p.title || '') && (
                  <div className="mt-0.5 truncate text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                    {p.snippet}
                  </div>
                )}
              </button>
            ))
          )
        ) : source === 'evidence' ? (
          !q.trim() ? (
            <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
              <p className="text-body-lg" style={{ color: 'var(--td-text-color-secondary)' }}>
                问一个问题，检索句子级证据
              </p>
              <p className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                BM25 + 本地向量混合召回；支持 DOI / 论文标题 / 句子 ID 精确查找
              </p>
            </div>
          ) : evidence === null ? (
            <div className="px-2 py-6 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              检索中…
            </div>
          ) : (
            <>
              <div
                className="px-2 pb-1 text-caption"
                style={{ color: 'var(--td-text-color-placeholder)' }}
                data-evidence-meta
              >
                {EVIDENCE_ROUTE_LABEL[evidence.route]}，r{evidence.revision}，{evidence.retrieval === 'hybrid' ? '混合召回' : 'BM25'}，词法 {evidence.candidates}，{evidence.vectorSource === 'remote' ? '神经向量' : evidence.vectorSource === 'snapshot' ? '历史快照' : 'n-gram'}{' '}
                {evidence.vectorCandidates}{evidence.rerank === 'cross-encoder' ? '，cross-encoder' : ''}，{evidence.latencyMs}ms
              </div>
              {evidence.vectorsBackfilled > 0 && (
                <div className="px-2 pb-1 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                  首次检索补齐向量 {evidence.vectorsBackfilled} 条（{evidence.backfillMs}ms）
                </div>
              )}
              {evidence.exactPaper && (
                <div className="px-2 pb-1 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                  精确命中论文：{evidence.exactPaper.title || evidence.exactPaper.paper_id}
                </div>
              )}
              {evidence.warning && (
                <div className="px-2 pb-1 text-caption" style={{ color: 'var(--tc-status-warn)' }}>
                  {evidence.warning}
                </div>
              )}
              {evidence.hits.length === 0 ? (
                <div className="px-2 py-6 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                  没有找到证据句子
                </div>
              ) : (
                evidence.hits.map(h => (
                  <button
                    key={h.span_id}
                    type="button"
                    data-evidence-hit={h.span_id}
                    onClick={() => onSelect(`paper:${h.paper_id}`)}
                    className="mb-1 w-full rounded-lg px-2 py-2 text-left transition-colors hover:bg-[var(--tc-hover-chrome)]"
                  >
                    <div className="flex items-start gap-1.5">
                      <span
                        className="shrink-0 rounded px-1.5 py-0.5 text-caption"
                        style={{
                          backgroundColor: 'var(--td-brand-color-light)',
                          color: 'var(--td-brand-color)',
                        }}
                      >
                        证据
                      </span>
                      <span
                        className="min-w-0 flex-1 truncate text-sm"
                        style={{ color: 'var(--td-text-color-primary)' }}
                      >
                        {h.paper_title || h.paper_id}
                      </span>
                      <span
                        className="shrink-0 text-caption"
                        style={{ color: 'var(--td-text-color-placeholder)' }}
                      >
                        {h.year ?? ''}
                      </span>
                    </div>
                    <div
                      className="mt-0.5 flex items-center gap-2 text-caption"
                      style={{ color: 'var(--td-text-color-secondary)' }}
                    >
                      {h.section && <span className="truncate">{h.section}</span>}
                      {h.anchor && <span className="truncate">{h.anchor}</span>}
                      <span className="ml-auto shrink-0" style={{ color: 'var(--td-text-color-placeholder)' }}>
                        {h.score.toFixed(2)}
                      </span>
                    </div>
                    <div
                      className="mt-1 line-clamp-3 text-caption leading-relaxed"
                      style={{ color: 'var(--td-text-color-primary)' }}
                    >
                      {h.snippet}
                    </div>
                    {(h.reasons.length > 0 || h.vector_similarity !== null) && (
                      <div className="mt-0.5 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                        {h.reasons.join('，')}
                        {h.vector_similarity !== null ? `（向量 ${h.vector_similarity.toFixed(2)}）` : ''}
                      </div>
                    )}
                    {h.citations && h.citations.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {h.citations.slice(0, 4).map(c => (
                          <span
                            key={c.citation_id}
                            className="rounded px-1 py-0.5 text-caption"
                            style={{
                              backgroundColor: 'var(--tc-surface-chrome)',
                              color: 'var(--td-text-color-secondary)',
                            }}
                            title={c.references.map(r => r.raw).join('\n')}
                          >
                            引用 {c.marker}
                            {c.references.some(r => r.matched_paper_id) ? '（本地全文）' : ''}
                          </span>
                        ))}
                        {h.citations.length > 4 && (
                          <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                            +{h.citations.length - 4}
                          </span>
                        )}
                      </div>
                    )}
                  </button>
                ))
              )}
            </>
          )
        ) : null}
      </div>

      <RagSettingsDialog open={ragOpen} onClose={() => setRagOpen(false)} />
    </div>
  );
}

// ───────────────────────────── 详情 ─────────────────────────────

interface DetailConv extends ConversationRow {}
interface DetailMsg {
  seq: number;
  role: string;
  author: string | null;
  content: string;
  ts: number | null;
  segments?: LibraryMessageSeg[] | null;
}

const ARCHIVE_MESSAGE_PAGE_SIZE = 20;
const SCROLL_EDGE_THRESHOLD = 80;
type TurnAnchor = { seq: number; question: string; answer: string };
type ArchivePage = { olderBefore: number | null; newerFrom: number | null; turns?: TurnAnchor[] };
type ArchivePageRequest = { before?: number; from?: number; append?: boolean };

function isContinuationSummary(text: string): boolean {
  return /^\s*This session is being continued from a previous conversation that ran out of context\.\s+The summary below covers\b/i.test(text);
}

function executionRecordLabel(message: DetailMsg, text: string): string | undefined {
  if ((message.role === 'user' || message.role === 'system') && isContinuationSummary(text)) return '上下文续接';
  if (message.role === 'tool' || message.role === 'function') return '工具结果';
  if (message.role === 'reasoning') return '思考记录';
  if (message.role === 'system') return '系统记录';
  return undefined;
}

/**
 * 一条助手回合里的「过程」：思考 + 工具调用。
 * 默认折叠 —— 历史视图首先回答「我问了什么、它最后说了什么」。
 */
function ProcessDetails({ segments = [], record }: {
  segments?: LibraryMessageSeg[];
  record?: { label: string; text: string };
}) {
  const [open, setOpen] = useState(false);
  const proc = segments.filter(s => s.kind !== 'text');
  if (!record && proc.length === 0) return null;
  const reasoningCount = proc.filter(s => s.kind === 'reasoning').length;
  const toolCount = proc.filter(s => s.kind === 'tool').length;

  return (
    <div className="min-w-0 max-w-full" data-history-process>
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
        className="flex h-8 items-center gap-1.5 rounded-md px-1.5 text-secondary transition-colors hover:bg-[var(--tc-hover-chrome)]"
        style={{ color: 'var(--td-text-color-secondary)' }}
      >
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <span>执行过程</span>
        {record && <span className="text-[var(--td-text-color-placeholder)]">{record.label}</span>}
        {reasoningCount > 0 && <span style={{ color: 'var(--td-text-color-placeholder)' }}>思考 {reasoningCount}</span>}
        {toolCount > 0 && <span style={{ color: 'var(--td-text-color-placeholder)' }}>工具 {toolCount}</span>}
      </button>
      {open && (
        <div
          className="mt-1.5 flex flex-col gap-1.5 border-l pl-2.5"
          style={{ borderColor: 'var(--tc-divider)' }}
        >
          {record?.text && (
            <pre className="max-h-72 overflow-auto whitespace-pre-wrap text-caption leading-relaxed text-[var(--td-text-color-secondary)] [overflow-wrap:anywhere]">
              {record.text}
            </pre>
          )}
          {proc.map((s, i) =>
            s.kind !== 'tool' ? (
              <div
                key={`${s.kind}-${i}`}
                className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words text-caption leading-relaxed"
                style={{ color: s.kind === 'error' ? 'var(--td-color-error)' : 'var(--td-text-color-secondary)' }}
              >
                {s.text}
              </div>
            ) : (
              <div
                key={`t${i}`}
                className="rounded-lg px-2 py-1.5"
                style={{ backgroundColor: 'var(--tc-surface-content)' }}
              >
                <div className="flex min-w-0 items-center gap-1.5 text-caption">
                  <Wrench className="h-3 w-3 shrink-0" style={{ color: 'var(--td-text-color-placeholder)' }} />
                  <span className="truncate font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
                    {s.name}
                  </span>
                  {s.status && (
                    <span className="shrink-0" style={{ color: 'var(--td-text-color-placeholder)' }}>
                      {TOOL_STATUS_LABEL[s.status] ?? s.status}
                    </span>
                  )}
                </div>
                {toolInputSummary(s) && (
                  <div
                    className="mt-0.5 truncate font-mono text-caption"
                    style={{ color: 'var(--td-text-color-secondary)' }}
                    title={toolInputSummary(s)}
                  >
                    {toolInputSummary(s)}
                  </div>
                )}
                {s.output && (
                  <details className="mt-1">
                    <summary
                      className="flex min-h-8 cursor-pointer select-none items-center text-secondary"
                      style={{ color: 'var(--td-text-color-placeholder)' }}
                    >
                      输出
                    </summary>
                    <pre
                      className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded p-1.5 text-caption"
                      style={{
                        backgroundColor: 'var(--tc-surface-chrome)',
                        color: 'var(--td-text-color-secondary)',
                      }}
                    >
                      {s.output}
                    </pre>
                  </details>
                )}
              </div>
            )
          )}
        </div>
      )}
    </div>
  );
}

const LibraryMessageRow = memo(function LibraryMessageRow({
  m,
  conv,
  getAgent,
  profile,
}: {
  m: DetailMsg;
  conv: DetailConv | null;
  getAgent: LibraryDetailProps['getAgent'];
  profile: { nickname: string; avatar: string; avatarImage: string };
}) {
  const isUser = m.role === 'user';
  const [contextOpen, setContextOpen] = useState(false);
  const segments = m.segments ?? [];
  const textFromSegments = segments
    .filter(s => s.kind === 'text')
    .map(s => s.text ?? '')
    .join('\n\n')
    .trim();
  const rawText = textFromSegments || m.content;
  const context = isUser && conversationAgent(conv?.agent, conv?.source) === 'codex' ? codexMessageParts(rawText) : null;
  const hasProcess = segments.some(s => s.kind === 'reasoning' || s.kind === 'tool');
  const duplicateProcessText = !isUser && !textFromSegments && hasProcess && segments.some(s =>
    (s.kind === 'reasoning' && s.text?.trim() === rawText.trim()) ||
    (s.kind === 'tool' && s.output?.trim() === rawText.trim())
  );
  const text = context?.text ?? (duplicateProcessText ? '' : rawText);
  const archive = conv && conv.source !== 'app' ? { key: conv.conv_key, seq: m.seq } : undefined;
  const agentId = m.author || conv?.agent || 'assistant';
  const agent = getAgent(agentId);
  const agentName =
    agent?.name || AGENT_NAME_FALLBACK[agentId] || agentId;

  const recordLabel = executionRecordLabel(m, rawText);
  if (recordLabel) {
    return (
      <div className="ml-10 min-w-0">
        <ProcessDetails segments={segments} record={{ label: recordLabel, text: rawText }} />
      </div>
    );
  }

  return (
    <div className={`flex items-start gap-2.5 ${isUser ? 'flex-row-reverse' : ''}`}>
      {isUser ? (
        <UserAvatar
          nickname={profile.nickname}
          avatar={profile.avatar}
          image={profile.avatarImage}
          className="mt-0.5"
        />
      ) : (
        <AgentAvatar
          id={agentId}
          name={agentName}
          icon={agent?.icon}
          src={agent?.logoUrl}
          color={agent?.color}
          showStatus={false}
        />
      )}
      <div className={`flex min-w-0 flex-col ${isUser ? 'max-w-[82%] items-end' : 'max-w-[90%] items-start'}`}>
        {(!isUser || m.ts) && (
          <div className="mb-1 flex items-center gap-2 text-caption text-[var(--td-text-color-placeholder)]">
            {!isUser && <span className="text-[var(--td-text-color-secondary)]">{agentName}</span>}
            {m.ts ? <span>{fmtMsgTime(m.ts)}</span> : null}
          </div>
        )}
        <div className={`min-w-0 max-w-full${isUser ? ' rounded-2xl bg-[var(--tc-fill-selected)] px-3.5 py-2.5' : ''}`}>
          {!isUser && hasProcess && <ProcessDetails segments={segments} />}
          {text ? (
            isUser ? <div className="whitespace-pre-wrap text-body-lg leading-[1.65] [overflow-wrap:anywhere]">{text}</div>
              : <div className={hasProcess ? 'mt-1.5' : undefined}>
                <AnswerMarkdown text={text} streaming={false} cwd={conv?.project_dir ?? undefined}
                  sessionId={conv?.source === 'app' ? conv.source_id : undefined}
                  archive={archive} at={m.ts ? new Date(m.ts).toISOString() : undefined} />
              </div>
          ) : null}
          {archive && context?.images.map(source => (
            <AnswerFigure key={source} archive={archive} figure={{ kind: 'figure', source, alt: source.split(/[\\/]/).at(-1) ?? '' }} />
          ))}
          {context && (
            <details
              className={`max-w-full text-caption text-[var(--td-text-color-secondary)]${text ? ' mt-2' : ''}`}
              onToggle={event => setContextOpen(event.currentTarget.open)}
            >
              <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-sm py-0.5 [&::-webkit-details-marker]:hidden">
                {context.files.length > 0 ? <Paperclip size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                {context.files.length > 0 ? `${context.files.length} 个附件` : '原始记录'}
              </summary>
              {contextOpen && (
                <div className="mt-1.5 space-y-1">
                  {context.files.map(name => <div key={name} title={name} className="max-w-72 truncate">{name}</div>)}
                  {context.files.length > 0 ? (
                    <details>
                      <summary className="cursor-pointer">查看原始记录</summary>
                      <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all">{rawText}</pre>
                    </details>
                  ) : <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">{rawText}</pre>}
                </div>
              )}
            </details>
          )}
          {(!hasProcess || isUser) && segments.filter(s => s.kind === 'error').map((e, i) => (
            <div key={`e${i}`} className="mt-1 whitespace-pre-wrap text-caption" style={{ color: 'var(--td-color-error)' }}>
              {e.text}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
});

export interface LibraryDetailProps {
  convKey: string | null;
  getAgent: (id: string) => RegisteredAgent | undefined;
  onBack?: () => void;
  backLabel?: string;
  /** app: 会话的「回到聊天」动作 */
  onOpenChat?: (sessionId: string) => void;
  /** paper: 从文末条目跳到本地全文 */
  onOpenPaper?: (paperId: string) => void;
  updatedConversation?: Pick<ConversationRow, 'conv_key' | 'title'> & { archived?: number };
  onRestore?: () => void;
  workspace?: React.ReactNode;
}

export function LibraryDetail({ convKey, getAgent, onBack, backLabel = '返回历史列表', onOpenChat, onOpenPaper,
  updatedConversation, onRestore, workspace }: LibraryDetailProps) {
  const isPaper = !!convKey && convKey.startsWith('paper:');
  const isApp = !!convKey && convKey.startsWith('app:');
  const [conv, setConv] = useState<DetailConv | null>(null);
  const [messages, setMessages] = useState<DetailMsg[]>([]);
  const [loading, setLoading] = useState(!!convKey && !isPaper);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState<ArchivePage | null>(null);
  const [pageRequest, setPageRequest] = useState<ArchivePageRequest>({});
  const [archiveTurns, setArchiveTurns] = useState<TurnAnchor[] | null>(null);
  const profile = useUserProfile();

  // ── 轮次导航条（conversation minimap / turn navigator）────────────────
  // 每个真实用户提问是一轮；侧边条上的刻度按轮次均分，点击跳转，
  // 悬停预览「问题 + 该轮回答的第一段」。
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const messageListRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef(new Map<number, HTMLDivElement>());
  const rafRef = useRef(0);
  const scrollToPageEnd = useRef(false);
  const preserveScroll = useRef(false);
  const pinnedScrollTop = useRef(0);
  const previousScrollTop = useRef(0);
  const olderAnchor = useRef<{ seq: number; top: number } | null>(null);
  const releaseOlderAnchor = useRef<(() => void) | null>(null);
  const pagePending = useRef(false);
  const touchY = useRef<number | null>(null);
  const [activeTurn, setActiveTurn] = useState(0);
  const [nearBottom, setNearBottom] = useState(true);
  const [turnMenuOpen, setTurnMenuOpen] = useState(false);
  const turnMenuRef = useRef<HTMLDivElement | null>(null);
  const turnButtonRef = useRef<HTMLButtonElement | null>(null);
  const turnListRef = useRef<HTMLDivElement | null>(null);

  const turnAnchors = useMemo(() => {
    if (archiveTurns) return archiveTurns.filter(turn => !isContinuationSummary(turn.question));
    const out: TurnAnchor[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i]!;
      if (m.role !== 'user' || isContinuationSummary(m.content)) continue;
      let answer = '';
      for (let j = i + 1; j < messages.length; j += 1) {
        const next = messages[j]!;
        if (next.role === 'user' && !isContinuationSummary(next.content)) break;
        if (next.role === 'assistant' && next.content.trim()) {
          answer = next.content;
          break;
        }
      }
      out.push({ seq: m.seq, question: m.content, answer });
    }
    return out;
  }, [messages, archiveTurns]);

  useEffect(() => {
    if (!turnMenuOpen) return;
    const list = turnListRef.current;
    const current = list?.querySelector<HTMLElement>('[aria-current]');
    if (list && current) list.scrollTop = current.offsetTop - list.clientHeight / 2;
    const closeOnOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !turnMenuRef.current?.contains(event.target)) setTurnMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setTurnMenuOpen(false);
      turnButtonRef.current?.focus();
    };
    document.addEventListener('pointerdown', closeOnOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [turnMenuOpen]);

  const updateActiveTurn = useCallback(() => {
    const el = scrollerRef.current;
    if (!el || messages.length === 0 || turnAnchors.length === 0) return;
    const threshold = el.getBoundingClientRect().top + 48;
    const firstSeq = messages[0]!.seq;
    const lastSeq = messages.at(-1)!.seq;
    let idx = 0;
    for (let i = 0; i < turnAnchors.length; i += 1) {
      const seq = turnAnchors[i]!.seq;
      if (seq > lastSeq) break;
      if (seq < firstSeq) {
        idx = i;
        continue;
      }
      const node = rowRefs.current.get(seq);
      if (!node) continue;
      if (node.getBoundingClientRect().top <= threshold) idx = i;
      else break;
    }
    setActiveTurn(idx);
  }, [messages, turnAnchors]);

  const requestPage = useCallback((request: ArchivePageRequest) => {
    if (pagePending.current) return;
    pagePending.current = true;
    releaseOlderAnchor.current?.();
    setError(null);
    setLoading(true);
    setPageRequest(request);
  }, []);

  const loadOlderAtTop = useCallback(() => {
    const el = scrollerRef.current;
    const before = page?.olderBefore;
    if (!el || el.scrollTop > SCROLL_EDGE_THRESHOLD || before == null || loading || error) return;
    scrollToPageEnd.current = false;
    requestPage({ before });
  }, [page?.olderBefore, loading, error, requestPage]);

  const loadNewer = useCallback(() => {
    if (page?.newerFrom == null || loading || error) return;
    requestPage({ from: page.newerFrom, append: true });
  }, [page?.newerFrom, loading, error, requestPage]);

  const handleScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (el) {
      const previous = previousScrollTop.current;
      previousScrollTop.current = el.scrollTop;
      if (Math.abs(el.scrollTop - previous) > 2) releaseOlderAnchor.current?.();
      if (el.scrollTop < pinnedScrollTop.current - 2) scrollToPageEnd.current = false;
      const atBottom = el.scrollHeight - el.clientHeight - el.scrollTop <= SCROLL_EDGE_THRESHOLD;
      setNearBottom(atBottom);
      if (el.scrollTop < previous) loadOlderAtTop();
      else if (atBottom && el.scrollTop > previous) loadNewer();
    }
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      updateActiveTurn();
    });
  }, [loadOlderAtTop, loadNewer, updateActiveTurn]);

  useEffect(() => {
    updateActiveTurn();
    return () => {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    };
  }, [updateActiveTurn]);

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    const list = messageListRef.current;
    if (!el || !list) return;
    if (preserveScroll.current) {
      preserveScroll.current = false;
      setNearBottom(el.scrollHeight - el.clientHeight - el.scrollTop <= SCROLL_EDGE_THRESHOLD);
      return;
    }
    const anchor = olderAnchor.current;
    olderAnchor.current = null;
    if (anchor) {
      const row = rowRefs.current.get(anchor.seq);
      if (row) {
        // 旧消息的 Markdown 和图片可能稍后增高，持续对齐原来可见的行。
        el.style.overflowAnchor = 'none';
        const restore = () => {
          el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.top;
          previousScrollTop.current = el.scrollTop;
        };
        const observer = new ResizeObserver(restore);
        const release = () => {
          observer.disconnect();
          el.style.removeProperty('overflow-anchor');
          releaseOlderAnchor.current = null;
        };
        releaseOlderAnchor.current = release;
        restore();
        observer.observe(list);
        return release;
      }
    }
    if (!scrollToPageEnd.current) {
      pinnedScrollTop.current = 0;
      el.scrollTop = 0;
      previousScrollTop.current = el.scrollTop;
      setNearBottom(el.scrollHeight - el.clientHeight <= SCROLL_EDGE_THRESHOLD);
      return;
    }
    const pin = () => {
      if (!scrollToPageEnd.current) return;
      el.scrollTop = el.scrollHeight;
      pinnedScrollTop.current = el.scrollTop;
      previousScrollTop.current = el.scrollTop;
      setNearBottom(true);
    };
    pin();
    // Markdown 组件挂载后还会改变正文高度，跟住底部直到用户向上翻。
    const observer = new ResizeObserver(pin);
    observer.observe(list);
    return () => observer.disconnect();
  }, [messages]);

  const jumpToTurn = (seq: number) => {
    const el = scrollerRef.current;
    const node = rowRefs.current.get(seq);
    if (!el || loading) return;
    setTurnMenuOpen(false);
    if (!node) {
      if (!isApp) requestPage({ from: seq });
      return;
    }
    scrollToPageEnd.current = false;
    releaseOlderAnchor.current?.();
    const delta = node.getBoundingClientRect().top - el.getBoundingClientRect().top;
    el.scrollTo({ top: Math.max(0, el.scrollTop + delta - 12),
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  };

  const jumpToLatest = () => {
    if (page?.newerFrom != null) {
      requestPage({});
      return;
    }
    const el = scrollerRef.current;
    el?.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  useEffect(() => {
    if (!convKey || isPaper) return;
    const controller = new AbortController();
    const { signal } = controller;
    (async () => {
      try {
        if (isApp) {
          const sessionId = convKey.slice(4);
          const r = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}`, { signal });
          const j = await r.json();
          if (!r.ok) throw new Error(j?.error || `读取会话失败（${r.status}）`);
          if (signal.aborted) return;
          const s = (j.session ?? {}) as Record<string, unknown>;
          const rows: Array<Record<string, unknown>> = Array.isArray(j.messages)
            ? j.messages
            : [];
          setConv({
            conv_key: convKey,
            source: 'app',
            source_id: sessionId,
            title: typeof s.title === 'string' ? s.title : null,
            project_dir: typeof s.cwd === 'string' ? s.cwd : null,
            agent: typeof s.agent_id === 'string' ? s.agent_id : null,
            message_count: rows.length,
            created_at: Date.parse(String(s.created_at)) || null,
            updated_at: Date.parse(String(s.updated_at)) || null,
          });
          setMessages(
            rows.map((m, i) => ({
              seq: i,
              role: m.role === 'assistant' ? 'assistant' : m.role === 'user' ? 'user' : 'system',
              author: typeof m.author_agent_id === 'string' ? m.author_agent_id : null,
              content: typeof m.content === 'string' ? m.content : '',
              ts: Date.parse(String(m.created_at)) || null,
              segments: segmentsFromBlocks(m.blocks),
            }))
          );
          return;
        }
        const params = new URLSearchParams({ limit: String(ARCHIVE_MESSAGE_PAGE_SIZE) });
        if (pageRequest.before !== undefined) params.set('before', String(pageRequest.before));
        if (pageRequest.from !== undefined) params.set('from', String(pageRequest.from));
        const r = await api.get(`/api/library/conversations/${encodeURIComponent(convKey)}?${params}`, { signal });
        const j = await r.json();
        if (!r.ok) throw new Error(j?.error || `读取失败（${r.status}）`);
        if (signal.aborted) return;
        const archivePage = (j.page as ArchivePage | undefined) ?? null;
        const rows = (j.messages as DetailMsg[]) ?? [];
        if (pageRequest.before !== undefined) {
          const before = pageRequest.before;
          const older = rows.filter(row => row.seq < before);
          const el = scrollerRef.current;
          if (older.length > 0 && el) {
            const viewportTop = el.getBoundingClientRect().top;
            let row = messageListRef.current?.querySelector('[data-library-message]');
            while (row?.nextElementSibling?.hasAttribute('data-library-message') && row.getBoundingClientRect().bottom <= viewportTop) {
              row = row.nextElementSibling;
            }
            if (row) {
              olderAnchor.current = {
                seq: Number(row.getAttribute('data-library-message')),
                top: row.getBoundingClientRect().top - viewportTop,
              };
            }
            setMessages(current => [...older, ...current]);
          }
          setPage(current => current && { ...current, olderBefore: archivePage?.olderBefore ?? null });
          return;
        }
        if (pageRequest.append) {
          if (rows.length) {
            preserveScroll.current = true;
            setMessages(current => [...current, ...rows.filter(row => row.seq > (current.at(-1)?.seq ?? -1))]);
          }
          setPage(current => current && { ...current, newerFrom: archivePage?.newerFrom ?? null });
          return;
        }
        scrollToPageEnd.current = archivePage !== null && pageRequest.from === undefined;
        setConv(j.conversation as DetailConv);
        setMessages(rows);
        setPage(archivePage);
        if (archivePage?.turns) setArchiveTurns(archivePage.turns);
      } catch (err) {
        if (!signal.aborted) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!signal.aborted) {
          pagePending.current = false;
          setLoading(false);
        }
      }
    })();
    return () => controller.abort();
  }, [convKey, isPaper, isApp, pageRequest]);

  // 历史列表里重命名实时会话后，已打开的详情头部同步更新
  useEffect(() => {
    if (!conv || conv.source !== 'app') return;
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ sessionId?: string; title?: string }>).detail;
      if (!detail || detail.sessionId !== conv.source_id || typeof detail.title !== 'string') return;
      setConv(prev => (prev ? { ...prev, title: detail.title! } : prev));
    };
    window.addEventListener('clab:session-renamed', handler);
    return () => window.removeEventListener('clab:session-renamed', handler);
  }, [conv]);

  useEffect(() => {
    if (!updatedConversation || updatedConversation.conv_key !== convKey) return;
    setConv(current => current && { ...current, title: updatedConversation.title, archived: updatedConversation.archived });
  }, [convKey, updatedConversation]);

  if (isPaper) {
    return (
      <PaperDetailView
        paperId={convKey!.slice('paper:'.length)}
        onBack={onBack}
        onOpenPaper={onOpenPaper}
      />
    );
  }

  if (!convKey) {
    return <DetailEmptyState message="从左侧选择检索结果" />;
  }

  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--tc-surface-content)', borderRadius: 'var(--tc-column-radius)' }}
      data-library-detail
    >
      <header className="relative z-30 flex shrink-0 items-center gap-2 px-4 py-2.5 sm:px-5">
        {onBack && (
          <button type="button" onClick={onBack} aria-label={backLabel} title={backLabel}
            className="grid size-8 shrink-0 place-items-center rounded-md text-[var(--td-text-color-secondary)] hover:bg-[var(--tc-hover-chrome)]">
            <ArrowLeft size={16} aria-hidden="true" />
          </button>
        )}
        <div className="min-w-0 flex-1">
          <h2 title={conv ? historyTitle(conv.title, isApp) : undefined} className="truncate text-body-lg font-semibold text-[var(--td-text-color-primary)]">
            {conv ? historyTitle(conv.title, isApp) : '会话'}
          </h2>
          {conv && (
            <div className="mt-0.5 truncate text-caption text-[var(--td-text-color-secondary)]" title={conv.project_dir ?? undefined}>
              {[conversationAgentLabel(conversationAgent(conv.agent, conv.source)), !workspace && baseName(conv.project_dir), `${conv.message_count} 条消息`,
                !workspace && conv.archived ? '已归档' : ''].filter(Boolean).join(' ')}
            </div>
          )}
        </div>
        {conv?.archived && onRestore && <button type="button" className="tc-btn-secondary shrink-0" onClick={onRestore}>取消归档</button>}
        {turnAnchors.length > 1 && (
          <div className="relative shrink-0" ref={turnMenuRef}>
            <button type="button" ref={turnButtonRef} title="跳转问答轮次" aria-label="跳转问答轮次"
              aria-expanded={turnMenuOpen} onClick={() => setTurnMenuOpen(open => !open)}
              className="flex h-8 items-center gap-1.5 rounded-md px-2 text-secondary text-[var(--td-text-color-secondary)] hover:bg-[var(--tc-hover-chrome)]">
              <ListOrdered size={16} aria-hidden="true" />
              <span className="hidden sm:inline">轮次 {activeTurn + 1}/{turnAnchors.length}</span>
            </button>
            {turnMenuOpen && (
              <div ref={turnListRef} role="navigation" aria-label="问答轮次导航"
                className="absolute right-0 top-full z-30 mt-1 max-h-[50vh] w-72 max-w-[calc(100vw-6rem)] overflow-auto rounded-lg bg-[var(--tc-surface-raised)] p-1 shadow-popup">
                {turnAnchors.map((turn, i) => (
                  <button type="button" key={turn.seq} aria-label={`跳到第 ${i + 1} 轮问答`}
                    aria-current={i === activeTurn ? 'true' : undefined}
                    disabled={loading} onClick={() => jumpToTurn(turn.seq)}
                    className={`flex min-h-8 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-secondary hover:bg-[var(--tc-hover-chrome)]${i === activeTurn ? ' bg-[var(--tc-fill-selected)]' : ''}`}>
                    <span className="w-7 shrink-0 text-right tabular-nums text-[var(--td-text-color-placeholder)]">{i + 1}</span>
                    <span className="truncate text-[var(--td-text-color-primary)]">{previewText(codexMessageParts(turn.question)?.text ?? turn.question, 110) || '附件消息'}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {workspace && <div className="shrink-0 max-sm:[&_summary_span]:hidden">{workspace}</div>}
        {isApp && onOpenChat && conv && (
          <button
            type="button"
            onClick={() => onOpenChat(conv.source_id)}
            className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-secondary transition-colors hover:bg-[var(--tc-hover-chrome)]"
            style={{
              backgroundColor: 'var(--tc-surface-chrome)',
              color: 'var(--td-text-color-secondary)',
            }}
          >
            <ExternalLink size={14} />
            在聊天中打开
          </button>
        )}
      </header>

      {error && pageRequest.before === undefined && (
        <div role="alert" className="flex items-center gap-2 px-4 py-2 text-caption" style={{ color: 'var(--td-color-error)' }}>
          {error}
          <button type="button" className="underline" onClick={() => requestPage({ ...pageRequest })}>重试</button>
        </div>
      )}

      <div className="relative min-h-0 flex-1">
        {pageRequest.before !== undefined && (loading || error) && (
          <div
            role={error ? 'alert' : 'status'}
            className="pointer-events-none absolute left-1/2 top-2 z-20 flex w-max max-w-[85%] -translate-x-1/2 items-center gap-2 rounded-lg bg-[var(--tc-surface-raised)] px-3 py-1 text-caption text-[var(--td-text-color-secondary)] shadow-popup"
          >
            {error || '正在加载早期消息…'}
            {error && <button type="button" className="pointer-events-auto underline" onClick={() => requestPage({ ...pageRequest })}>重试</button>}
          </div>
        )}
        <div
          ref={scrollerRef}
          onScroll={handleScroll}
          onWheel={event => {
            if (event.deltaY < 0) loadOlderAtTop();
          }}
          onKeyDown={event => {
            if (event.target === event.currentTarget && ['ArrowUp', 'PageUp', 'Home'].includes(event.key)) loadOlderAtTop();
          }}
          onTouchStart={event => {
            touchY.current = event.touches.length === 1 ? event.touches[0]!.clientY : null;
          }}
          onTouchMove={event => {
            const y = event.touches.length === 1 ? event.touches[0]!.clientY : null;
            if (y !== null && touchY.current !== null && y > touchY.current) loadOlderAtTop();
            touchY.current = y;
          }}
          tabIndex={0}
          aria-label="会话消息"
          className={`flex h-full min-h-0 flex-col overflow-y-auto overflow-x-hidden overscroll-contain py-4 [scrollbar-gutter:stable] ${
            turnAnchors.length > 1 ? 'pl-8 pr-3 sm:pr-6' : 'px-3 sm:px-6'
          }`}
        >
          {loading && messages.length === 0 ? (
            <div role="status" className="py-8 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              载入中…
            </div>
          ) : messages.length === 0 && !error ? (
            <div className="py-8 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              没有可显示的消息
            </div>
          ) : (
            <div
              ref={messageListRef}
              className="mx-auto flex w-full max-w-[820px] shrink-0 flex-col gap-4 sm:gap-5"
              data-library-messages
            >
              {page?.olderBefore != null && (
                <button type="button" disabled={loading} onClick={() => {
                  scrollToPageEnd.current = false;
                  requestPage({ before: page.olderBefore! });
                }} className="inline-flex min-h-8 items-center self-center rounded-md px-2.5 py-1.5 text-secondary text-[var(--td-text-color-secondary)] hover:bg-[var(--tc-hover-chrome)] disabled:opacity-50">
                  查看更早的消息
                </button>
              )}
              {messages.map(m => (
                <div
                  key={m.seq}
                  data-library-message={m.seq}
                  ref={el => {
                    if (el) rowRefs.current.set(m.seq, el);
                    else rowRefs.current.delete(m.seq);
                  }}
                >
                  <LibraryMessageRow
                    m={m}
                    conv={conv}
                    getAgent={getAgent}
                    profile={profile}
                  />
                </div>
              ))}
              {page?.newerFrom != null && (
                <button type="button" disabled={loading} onClick={loadNewer}
                  className="inline-flex min-h-8 items-center self-center rounded-md px-2.5 py-1.5 text-secondary text-[var(--td-text-color-secondary)] hover:bg-[var(--tc-hover-chrome)] disabled:opacity-50">
                  {loading && pageRequest.append ? '正在加载…' : '查看后续消息'}
                </button>
              )}
            </div>
          )}
        </div>

        {messages.length > 0 && <TurnRail key={convKey}
          turns={turnAnchors.map(turn => ({ id: String(turn.seq), question: codexMessageParts(turn.question)?.text ?? turn.question, answer: turn.answer }))}
          activeId={turnAnchors[activeTurn] ? String(turnAnchors[activeTurn].seq) : undefined}
          disabled={loading} onJump={id => jumpToTurn(Number(id))} />}
        {messages.length > 0 && (page?.newerFrom != null || !nearBottom) && (
          <button type="button" disabled={loading} onClick={jumpToLatest}
            className="absolute bottom-3 right-5 z-10 flex h-8 items-center gap-1.5 rounded-full border border-[var(--tc-hairline)] bg-[var(--tc-surface-raised)] px-3 text-secondary text-[var(--td-text-color-primary)] shadow-popup disabled:opacity-60">
            <ArrowDown size={14} aria-hidden="true" /> 回到最新
          </button>
        )}
      </div>
    </div>
  );
}


// ───────────────────────────── 论文详情（ScanSci 证据） ─────────────────────────────

interface PaperRow {
  paper_id: string;
  title: string | null;
  doi: string | null;
  year: number | null;
  source_path: string | null;
  summary: string | null;
  span_count: number;
}

interface PaperSpan {
  span_id: string;
  section: string | null;
  anchor: string | null;
  text: string;
  sentence_index: number | null;
  block_id?: string | null;
  block_type?: string | null;
}

interface PaperReference {
  paper_id: string;
  ref_key: string;
  ordinal: number;
  raw: string;
  year: number | null;
  doi: string | null;
  url: string | null;
  match_status: 'confirmed' | 'ambiguous' | 'unmatched';
  matched_paper_id: string | null;
}

interface PaperCitation {
  citation_id: string;
  paper_id: string;
  span_id: string;
  block_id: string | null;
  marker: string;
  char_start: number | null;
  char_end: number | null;
  ref_keys_json: string;
}

function PaperDetailView({
  paperId,
  onBack,
  onOpenPaper,
}: {
  paperId: string;
  onBack?: () => void;
  onOpenPaper?: (paperId: string) => void;
}) {
  const [paper, setPaper] = useState<PaperRow | null>(null);
  const [spans, setSpans] = useState<PaperSpan[]>([]);
  const [references, setReferences] = useState<PaperReference[]>([]);
  const [citations, setCitations] = useState<PaperCitation[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [concepts, setConcepts] = useState<Array<{ node_id: string; label: string | null; doc_count: number | null }>>([]);
  const [conceptPapers, setConceptPapers] = useState<{ label: string; papers: Array<{ paper_id: string; title: string | null; year: number | null }> } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    (async () => {
      try {
        const r = await api.get(`/api/library/papers/${encodeURIComponent(paperId)}`);
        const j = await r.json();
        if (!r.ok) throw new Error(j?.error || `读取失败（${r.status}）`);
        if (!cancelled) {
          setPaper(j.paper as PaperRow);
          setSpans((j.spans as PaperSpan[]) ?? []);
          setReferences((j.references as PaperReference[]) ?? []);
          setCitations((j.citations as PaperCitation[]) ?? []);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    (async () => {
      try {
        const r = await api.get(`/api/library/kg/paper/${encodeURIComponent(paperId)}`);
        const j = await r.json();
        if (!r.ok) return;
        const list = ((j.concepts as Array<{ node_id: string; label: string | null; doc_count: number | null }>) ?? [])
          .filter(c => c.label && !/^第\s*\d+\s*页/.test(c.label));
        if (!cancelled) setConcepts(list);
      } catch {
        /* 图谱缺省不影响详情 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [paperId]);

  const loadConceptPapers = async (nodeId: string, label: string) => {
    try {
      const r = await api.get(`/api/library/kg/concept/${encodeURIComponent(nodeId)}/papers?limit=10`);
      const j = await r.json();
      if (r.ok) {
        setConceptPapers({ label, papers: (j.papers as Array<{ paper_id: string; title: string | null; year: number | null }>) ?? [] });
      }
    } catch {
      /* ignore */
    }
  };

  const referencesByKey = useMemo(() => {
    const map = new Map<string, PaperReference>();
    for (const r of references) map.set(r.ref_key, r);
    return map;
  }, [references]);

  const citationsBySpan = useMemo(() => {
    const map = new Map<string, Array<{ citation: PaperCitation; refs: PaperReference[] }>>();
    for (const c of citations) {
      let keys: string[] = [];
      try {
        const parsed = JSON.parse(c.ref_keys_json);
        if (Array.isArray(parsed)) keys = parsed.filter((k): k is string => typeof k === 'string');
      } catch {
        keys = [];
      }
      const list = map.get(c.span_id) ?? [];
      list.push({
        citation: c,
        refs: keys.map(k => referencesByKey.get(k)).filter((r): r is PaperReference => !!r),
      });
      map.set(c.span_id, list);
    }
    return map;
  }, [citations, referencesByKey]);

  const jumpToReference = (refKey: string) => {
    document.getElementById(`paper-ref-${refKey}`)?.scrollIntoView({
      behavior: 'smooth',
      block: 'center',
    });
  };

  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--tc-surface-content)', borderRadius: 'var(--tc-column-radius)' }}
      data-paper-detail
    >
      <div className="flex items-center gap-2 border-b px-4 py-3" style={{ borderColor: 'var(--tc-divider)' }}>
        {onBack && (
          <button type="button" onClick={onBack} className="inline-flex h-8 items-center text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
            ← 返回
          </button>
        )}
        <div className="min-w-0 flex-1">
          <div className="truncate text-body-lg font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
            {paper?.title || '（论文）'}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
            {paper?.year ? <span>{paper.year}</span> : null}
            {paper?.doi ? <span className="truncate">DOI: {paper.doi}</span> : null}
            <span>{paper?.span_count ?? spans.length} 条证据句子</span>
            {references.length > 0 && <span>{references.length} 条参考文献</span>}
            {citations.length > 0 && <span>{citations.length} 处正文引文</span>}
          </div>
        </div>
      </div>

      {error && (
        <div className="px-4 py-2 text-caption" style={{ color: 'var(--td-color-error)' }}>
          {error}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {loading ? (
          <div className="py-8 text-center text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
            载入中…
          </div>
        ) : (
          <>
            {paper?.summary && (
              <div className="mb-3 rounded-lg px-3 py-2 text-caption" style={{ backgroundColor: 'var(--tc-surface-chrome)', color: 'var(--td-text-color-secondary)' }}>
                {paper.summary}
              </div>
            )}
            {concepts.length > 0 && (
              <div className="mb-3">
                <div className="mb-1 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                  相关概念（知识图谱）
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {concepts.slice(0, 10).map(c => (
                    <button
                      key={c.node_id}
                      type="button"
                      onClick={() => void loadConceptPapers(c.node_id, c.label || '')}
                      className="inline-flex h-8 items-center rounded-full px-2.5 text-secondary"
                      style={{ backgroundColor: 'var(--tc-surface-chrome)', color: 'var(--td-text-color-secondary)' }}
                    >
                      {c.label}
                      {c.doc_count ? `（${c.doc_count}）` : ''}
                    </button>
                  ))}
                </div>
                {conceptPapers && (
                  <div className="mt-2 rounded-lg px-3 py-2" style={{ backgroundColor: 'var(--tc-surface-chrome)' }}>
                    <div className="mb-1 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                      「{conceptPapers.label}」相关论文：
                    </div>
                    {conceptPapers.papers.length === 0 ? (
                      <div className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                        暂无
                      </div>
                    ) : (
                      <ul className="flex flex-col gap-0.5">
                        {conceptPapers.papers.map(p => (
                          <li key={p.paper_id} className="text-caption" style={{ color: 'var(--td-text-color-secondary)' }}>
                            {p.title || p.paper_id}
                            {p.year ? `（${p.year}）` : ''}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            )}
            <div className="mb-2 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              证据句子属于论文库，用于检索与引用，不会写入记忆。
            </div>
            {spans.map(sp => (
              <div key={sp.span_id} className="mb-3">
                <div className="mb-1 flex items-center gap-2 text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                  {sp.section ? <span>{sp.section}</span> : null}
                  {sp.anchor ? <span className="truncate">{sp.anchor}</span> : null}
                </div>
                <div className="text-sm leading-relaxed" style={{ color: 'var(--td-text-color-primary)' }}>
                  {sp.text}
                </div>
                {citationsBySpan.get(sp.span_id)?.map(({ citation, refs }) => (
                  <div key={citation.citation_id} className="mt-1 flex flex-wrap items-center gap-1">
                    <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
                      引用 {citation.marker}
                    </span>
                    {refs.slice(0, 3).map(r => (
                      <button
                        key={r.ref_key}
                        type="button"
                        onClick={() => jumpToReference(r.ref_key)}
                        className="inline-flex h-8 max-w-[260px] items-center truncate rounded px-2 text-secondary transition-colors hover:bg-[var(--tc-hover-chrome)]"
                        style={{
                          backgroundColor: 'var(--tc-surface-chrome)',
                          color: r.matched_paper_id
                            ? 'var(--td-brand-color)'
                            : 'var(--td-text-color-secondary)',
                        }}
                        title={r.raw}
                      >
                        [{r.ref_key}] {r.raw}
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            ))}
            {references.length > 0 && (
              <section
                className="mt-6 border-t pt-4"
                style={{ borderColor: 'var(--tc-divider)' }}
                data-paper-references
              >
                <h3 className="mb-2 text-body font-medium">文末参考文献</h3>
                <div className="flex flex-col gap-2">
                  {references.map(r => (
                    <div
                      key={r.ref_key}
                      id={`paper-ref-${r.ref_key}`}
                      className="rounded-lg border p-2"
                      style={{
                        borderColor: 'var(--tc-divider)',
                        backgroundColor: 'var(--tc-surface-chrome)',
                      }}
                    >
                      <div className="flex items-start gap-2">
                        <span
                          className="shrink-0 text-caption tabular-nums"
                          style={{ color: 'var(--td-text-color-placeholder)' }}
                        >
                          [{r.ordinal}]
                        </span>
                        <div className="min-w-0 flex-1">
                          <div
                            className="text-caption leading-relaxed"
                            style={{ color: 'var(--td-text-color-secondary)' }}
                          >
                            {r.raw}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-caption">
                            {r.year ? (
                              <span style={{ color: 'var(--td-text-color-placeholder)' }}>{r.year}</span>
                            ) : null}
                            {r.doi ? (
                              <span className="truncate" style={{ color: 'var(--td-text-color-placeholder)' }}>
                                DOI: {r.doi}
                              </span>
                            ) : null}
                            {r.matched_paper_id && onOpenPaper ? (
                              <button
                                type="button"
                                onClick={() => onOpenPaper(r.matched_paper_id!)}
                                className="rounded px-1.5 py-0.5 transition-colors hover:bg-[var(--tc-hover-chrome)]"
                                style={{
                                  color: 'var(--td-brand-color)',
                                  backgroundColor: 'var(--td-brand-color-light)',
                                }}
                              >
                                打开本地全文
                              </button>
                            ) : (
                              <span style={{ color: 'var(--td-text-color-placeholder)' }}>
                                {r.match_status === 'ambiguous' ? '可能匹配本地论文' : '无本地全文'}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
