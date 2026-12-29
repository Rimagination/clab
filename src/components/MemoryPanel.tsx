import { CompactButton } from './CompactButton';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Textarea, MessagePlugin, Input } from 'tdesign-react';
import { EnumSelect } from './EnumSelect';
import { InfoHint } from './InfoHint';
import { useTranslation } from '../i18n';
import { api } from '../api';

/** 编辑和检索核心记忆及全局用户画像。核心记忆可按项目切换。 */
interface MemoryStats {
  coreBudget: number;
  userBudget: number;
}

interface MemoryHit {
  key: string;
  kind: string;
  title: string;
  snippet: string;
  scope?: string;
}

/** A98：项目记忆的作用域统计 */
interface ProjectStats {
  exists: boolean;
  coreBudget: number;
}

interface ProjectBrief {
  id: string;
  name: string;
  path: string;
  sessionCount: number;
}

export function MemoryPanel() {
  const { t, locale } = useTranslation();
  const [core, setCore] = useState('');
  const [user, setUser] = useState('');
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState<'core' | 'user' | null>(null);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<MemoryHit[]>([]);
  const [searching, setSearching] = useState(false);
  // A98：作用域。'' = 全局；否则是项目的原始路径
  const [projects, setProjects] = useState<ProjectBrief[]>([]);
  const [projectPath, setProjectPath] = useState('');
  const [projectStats, setProjectStats] = useState<ProjectStats | null>(null);
  const [loadedScope, setLoadedScope] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const readVersion = useRef(0);
  const searchVersion = useRef(0);
  const readUser = useRef(false);
  const revisions = useRef(new Map<string, string>());
  const coreDrafts = useRef(new Map<string, string>());

  const isProject = !!projectPath;
  const scopeReady = loadedScope === projectPath;

  const refresh = useCallback(async () => {
    const version = ++readVersion.current;
    setLoadFailed(false);
    try {
      const qs = projectPath ? `?cwd=${encodeURIComponent(projectPath)}` : '';
      const r = await api.get(`/api/memory${qs}`);
      const j = await r.json();
      if (!r.ok) throw new Error(j.error);
      if (version !== readVersion.current) return;
      if (!readUser.current) {
        setUser(j.user ?? '');
        readUser.current = true;
      }
      if (!coreDrafts.current.has(projectPath)) {
        revisions.current.set(projectPath, (projectPath ? j.project : j)?.revision ?? '');
      }
      setStats(j.stats ?? null);
      if (projectPath) {
        setCore(coreDrafts.current.get(projectPath) ?? j.project?.core ?? '');
        setProjectStats(j.project?.stats ?? null);
      } else {
        setCore(coreDrafts.current.get('') ?? j.core ?? '');
        setProjectStats(null);
      }
      setLoadedScope(projectPath);
    } catch {
      if (version === readVersion.current) setLoadFailed(true);
    } finally {
      if (version === readVersion.current) setLoading(false);
    }
  }, [projectPath]);

  // 项目列表只在挂载时拉一次：项目是「用过的目录」，不需要跟着记忆刷新
  useEffect(() => {
    void (async () => {
      try {
        const r = await api.get('/api/projects');
        const j = await r.json();
        setProjects(j.projects ?? []);
      } catch {
        /* 拉不到就只剩「全局」一项，不影响其它功能 */
      }
    })();
  }, []);

  useEffect(() => {
    void refresh();
    return () => { readVersion.current++; searchVersion.current++; };
  }, [refresh]);

  const save = async (which: 'core' | 'user') => {
    if (saving || !scopeReady) return;
    setSaving(which);
    try {
      // 画像永远写全局；核心记忆跟随当前作用域
      const body =
        which === 'core'
          ? { core, expectedRevision: revisions.current.get(projectPath), scope: isProject ? 'project' : 'global', cwd: isProject ? projectPath : undefined }
          : { user };
      const r = await api.put('/api/memory', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || t('settings.memory.saveFailedShort'));
      if (which === 'core') {
        revisions.current.set(projectPath, j.core.revision);
        coreDrafts.current.delete(projectPath);
        if (isProject) setProjectStats(j.projectStats ?? null);
      }
      setStats(j.stats ?? null);
      const over = which === 'core' ? j.core?.overBudget : j.user?.overBudget;
      if (over) {
        MessagePlugin.warning(
          isProject && which === 'core'
            ? t('settings.memory.projectSavedOverBudget')
            : t('settings.memory.savedOverBudget')
        );
      } else {
        MessagePlugin.success(
          isProject && which === 'core'
            ? t('settings.memory.projectSaved')
            : t('settings.memory.saved')
        );
      }
      window.dispatchEvent(new Event('clab:memstore-refreshed'));
    } catch (e) {
      MessagePlugin.error((e as Error).message);
    } finally {
      setSaving(null);
    }
  };

  const search = async () => {
    if (!query.trim()) {
      setHits([]);
      return;
    }
    const version = ++searchVersion.current;
    setSearching(true);
    try {
      const r = await api.post('/api/memory/search', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query,
          limit: 10,
          includeSkills: false,
          // 选项目时搜「全局 + 该项目」；不选只搜全局（后端口径）
          cwd: projectPath || undefined,
        }),
      });
      const j = await r.json();
      if (version !== searchVersion.current) return;
      if (!r.ok) throw new Error(j.error);
      const memoryHits: MemoryHit[] = (j.hits ?? []).filter((hit: MemoryHit) => hit.kind !== 'skill');
      setHits(memoryHits);
      if (memoryHits.length === 0) MessagePlugin.info(t('settings.memory.noHits'));
    } catch {
      if (version === searchVersion.current) MessagePlugin.error(t('settings.memory.searchFailed'));
    } finally {
      if (version === searchVersion.current) setSearching(false);
    }
  };

  const counter = (tokens: number, budget: number) => (
    <span
      className="text-xs"
      style={{ color: tokens > budget ? 'var(--td-warning-color)' : 'var(--td-text-color-placeholder)' }}
    >
      {tokens} / {budget} token{tokens > budget ? t('settings.memory.overBudget') : ''}
    </span>
  );

  if (loading) return <div className="py-10 text-center text-body">{t('settings.memory.loading')}</div>;

  return (
    <div>
      {/* T2-1（P0）：记忆的生效边界改常驻提示条，置于统计条上方 —— 原本藏在标题旁的
          橙色 ⓘ 里，用户写了半天记忆却对 CLI 类 Agent 完全无效而不知（A19：重要信息
          不应只靠弱悬停承载）。完整细节收进条内那枚 ⓘ（精简到 ≤40 字的悬停版）。 */}
      <div
        className="mb-4 flex items-center gap-2 rounded-lg px-3 py-2"
        style={{
          backgroundColor: 'var(--tc-surface-chrome)',
          border: '1px solid var(--tc-edge-strong)',
        }}
        data-memory-injection-banner
      >
        <InfoHint
          label={t('settings.memory.injectionHintLabel')}
          text={t('settings.memory.injectionHint')}
        />
        <span className="text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
          {t('settings.memory.injectionBanner')}
        </span>
      </div>

      {/* L1 核心记忆 */}
      <section className="mb-6" style={{ scrollMarginTop: 16 }}>
        {/* A98：作用域切换 —— T2-3：移到核心记忆编辑器正上方，紧挨它实际控制的东西 */}
        <div className="mb-4">
          <div className="flex flex-wrap items-center gap-2">
            {/* 英文的「Global (shared by all projects)」比中文长一半：给下拉多留 40px，
                中文仍是 260px，不改变既有布局 */}
            <div style={{ width: locale === 'en' ? 300 : 260 }}>
              <EnumSelect label={t('settings.memory.scopePlaceholder')} size="field"
                value={projectPath}
                disabled={Boolean(saving)}
                onChange={next => {
                  readVersion.current++;
                  searchVersion.current++;
                  setProjectPath(next);
                  setLoadedScope(null);
                  setLoadFailed(false);
                  setCore('');
                  setHits([]);
                  setSearching(false);
                }}
                options={[
                  { label: t('settings.memory.scopeGlobal'), value: '' },
                  ...projects.map(p => ({
                    label: t('settings.memory.scopeProject', { name: p.name, n: p.sessionCount }),
                    value: p.path, hint: p.path,
                  })),
                ]}
              />
            </div>
            {isProject && scopeReady && (
              <span className="text-xs" style={{ color: 'var(--td-text-color-placeholder)' }}>
                {projectStats?.exists
                  ? t('settings.memory.projectHasMemory')
                  : t('settings.memory.projectNoMemory')}
              </span>
            )}
          </div>
        </div>
        <h3 className="mb-1 text-body font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
          {isProject ? t('settings.memory.coreTitleProject') : t('settings.memory.coreTitleGlobal')}
        </h3>
        {!scopeReady && <div className="mb-2 flex items-center gap-2 text-caption" role={loadFailed ? 'alert' : 'status'}>
          {loadFailed ? t('settings.memory.readFailed') : t('settings.memory.loading')}
          {loadFailed && <CompactButton variant="text" onClick={() => void refresh()}>{t('settings.memory.retry')}</CompactButton>}
        </div>}
        <Textarea
          value={core}
          disabled={!scopeReady || Boolean(saving)}
          onChange={v => { const text = String(v); coreDrafts.current.set(projectPath, text); setCore(text); }}
          autosize={{ minRows: 6, maxRows: 16 }}
          placeholder={
            isProject
              ? t('settings.memory.corePlaceholderProject')
              : t('settings.memory.corePlaceholderGlobal')
          }
        />
        <div className="mt-1 flex items-center justify-between">
          {counter(estimate(core), isProject ? (projectStats?.coreBudget ?? 800) : (stats?.coreBudget ?? 800))}
          {/* T2-3：按钮文案带作用域（只改文案 —— 保存目标仍由 save() 里的 scope 参数决定） */}
          <Button variant="outline" disabled={!scopeReady || saving === 'user'} loading={saving === 'core'} onClick={() => void save('core')}>
            {isProject ? t('settings.memory.saveProject') : t('settings.memory.saveGlobal')}
          </Button>
        </div>
      </section>

      {/* L2 用户画像 —— T2-3：「始终全局」徽标常驻（这条事实原本只藏在 ⓘ 里，
          而核心记忆的保存按钮却会跟着作用域变，两相对照最容易存错地方） */}
      <section className="mb-6" style={{ scrollMarginTop: 16 }}>
        <div className="mb-1 flex items-center gap-2">
          <h3 className="text-body font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
            {t('settings.memory.userTitle')}
          </h3>
          <span
            className="rounded-full px-2 py-0.5 text-caption"
            style={{ color: 'var(--td-text-color-secondary)', backgroundColor: 'var(--td-bg-color-component)' }}
          >
            {t('settings.memory.alwaysGlobal')}
          </span>
          <InfoHint
            label={t('settings.memory.userHintLabel')}
            text={t('settings.memory.userHint')}
          />
        </div>
        <Textarea
          value={user}
          disabled={!scopeReady || Boolean(saving)}
          onChange={v => setUser(String(v))}
          autosize={{ minRows: 4, maxRows: 12 }}
          placeholder={t('settings.memory.userPlaceholder')}
        />
        <div className="mt-1 flex items-center justify-between">
          {counter(estimate(user), stats?.userBudget ?? 500)}
          <Button variant="outline" disabled={!scopeReady || saving === 'core'} loading={saving === 'user'} onClick={() => void save('user')}>
            {t('settings.memory.save')}
          </Button>
        </div>
      </section>

      {/* L4 检索 —— T2-5：加 1 行范围说明，与知识库面板的检索划清口径 */}
      <section className="mb-6" style={{ scrollMarginTop: 16 }}>
        <h3 className="mb-1 text-body font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
          {t('settings.memory.searchTitle')}
        </h3>
        <div className="flex items-center gap-2">
          <Input
            value={query}
            onChange={v => { searchVersion.current++; setSearching(false); setQuery(String(v)); setHits([]); }}
            placeholder={t('settings.memory.searchPlaceholder')}
            onEnter={() => void search()}
          />
          <Button variant="outline" disabled={!query.trim()} loading={searching} onClick={() => void search()}>
            {t('settings.memory.search')}
          </Button>
        </div>
        {hits.length > 0 && (
          <ul className="mt-2 space-y-1">
            {hits.map(h => (
              <li
                key={h.key}
                className="rounded-md px-3 py-2 text-xs"
                style={{ backgroundColor: 'var(--td-bg-color-container)', color: 'var(--td-text-color-secondary)' }}
              >
                <div className="mb-0.5 font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
                  {h.title} <span className="ml-1 font-normal opacity-60">{h.kind}</span>
                </div>
                <div className="whitespace-pre-wrap break-words">{h.snippet}</div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

/** 前端只做「刻度」用的粗估：CJK 一字≈1 token，其余 4 字符≈1 token。 */
function estimate(text: string): number {
  if (!text) return 0;
  const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff\uff00-\uffef\u3040-\u30ff]/g) ?? []).length;
  return cjk + Math.ceil((text.length - cjk) / 4);
}
