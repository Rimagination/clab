/**
 * 神经检索模型服务设置（embedding + cross-encoder rerank）。
 *
 * 模型不随应用打包：这里配置 OpenAI 兼容 embeddings / SiliconFlow·Cohere·Jina
 * 兼容 rerank。保存后：
 *   · embedding 启用 → 可在后台建立 29k span 的神经向量索引；
 *   · rerank 启用 → 证据检索的候选集走一次真 cross-encoder。
 * 任一调用失败都会自动回退本地 n-gram + 特征重排，不会把检索打挂。
 */

import { useTranslation } from '../../i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { Brain, RefreshCw, X } from 'lucide-react';
import { api } from '../../api';

interface RagConfigView {
  embedding: {
    enabled: boolean;
    baseUrl: string;
    apiKey: string;
    model: string;
    dimensions: number | null;
    batchSize: number;
  };
  rerank: {
    enabled: boolean;
    baseUrl: string;
    apiKey: string;
    model: string;
    topN: number;
  };
  apiKeyPresent: { embedding: boolean; rerank: boolean };
}

interface RagStatus {
  state: 'idle' | 'running' | 'done' | 'error' | 'cancelled';
  total: number;
  done: number;
  provider: string | null;
  model: string;
  dimensions: number | null;
  batchSize: number;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  latencyMs: number;
  remoteVectorCount: number;
}

interface TestResult {
  embedding: { ok: boolean; dimensions: number; latencyMs: number; error?: string };
  rerank: { ok: boolean; latencyMs: number; scores?: Array<{ index: number; score: number }>; error?: string };
}

const EMPTY_CONFIG: RagConfigView = {
  embedding: {
    enabled: false,
    baseUrl: '',
    apiKey: '',
    model: '',
    dimensions: null,
    batchSize: 32,
  },
  rerank: { enabled: false, baseUrl: '', apiKey: '', model: '', topN: 30 },
  apiKeyPresent: { embedding: false, rerank: false },
};

function pct(done: number, total: number): string {
  if (!total) return '0%';
  return `${((done / total) * 100).toFixed(1)}%`;
}

export function RagSettingsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const [config, setConfig] = useState<RagConfigView>(EMPTY_CONFIG);
  const [status, setStatus] = useState<RagStatus | null>(null);
  const [test, setTest] = useState<TestResult | null>(null);
  const [busy, setBusy] = useState<'save' | 'test' | 'index' | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    try {
      const [cr, sr] = await Promise.all([api.get('/api/rag/config'), api.get('/api/rag/status')]);
      const cj = await cr.json();
      const sj = await sr.json();
      if (cr.ok) setConfig(cj as RagConfigView);
      if (sr.ok) setStatus(sj as RagStatus);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setMessage(null);
    setError(null);
    setTest(null);
    void load();
  }, [open, load]);

  // 索引运行时轮询进度
  useEffect(() => {
    if (!open || status?.state !== 'running') return;
    timer.current = setTimeout(async () => {
      try {
        const r = await api.get('/api/rag/status');
        const j = await r.json();
        if (r.ok) setStatus(j as RagStatus);
      } catch {
        /* ignore */
      }
    }, 1500);
    return () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [open, status?.state, status?.done]);

  if (!open) return null;

  const patchEmb = (patch: Partial<RagConfigView['embedding']>) =>
    setConfig(c => ({ ...c, embedding: { ...c.embedding, ...patch } }));
  const patchRr = (patch: Partial<RagConfigView['rerank']>) =>
    setConfig(c => ({ ...c, rerank: { ...c.rerank, ...patch } }));

  const save = async (): Promise<boolean> => {
    setBusy('save');
    setError(null);
    setMessage(null);
    try {
      const r = await api.put('/api/rag/config', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ embedding: config.embedding, rerank: config.rerank }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error || `保存失败（${r.status}）`);
      setConfig(j as RagConfigView);
      setMessage('配置已保存');
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(null);
    }
  };

  const runTest = async () => {
    if (!(await save())) return;
    setBusy('test');
    setError(null);
    setTest(null);
    try {
      const r = await api.post('/api/rag/test', {
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error || `测试失败（${r.status}）`);
      setTest(j as TestResult);
      if (j?.config) setConfig(j.config as RagConfigView);
      void load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const startIndex = async (force: boolean) => {
    setBusy('index');
    setError(null);
    setMessage(null);
    try {
      if (!(await save())) return;
      const r = await api.post('/api/rag/index/start', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error || `启动索引失败（${r.status}）`);
      setStatus(j as RagStatus);
      setMessage(force ? '已开始重建索引' : '已开始/继续建立索引');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const cancelIndex = async () => {
    try {
      const r = await api.post('/api/rag/index/cancel', {
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const j = await r.json();
      if (r.ok) setStatus(j as RagStatus);
    } catch {
      /* ignore */
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ backgroundColor: 'rgba(0,0,0,0.38)' }}
      onClick={onClose}
    >
      <div
        className="flex max-h-[88vh] w-full max-w-[640px] flex-col overflow-hidden rounded-2xl border shadow-2xl"
        style={{
          backgroundColor: 'var(--td-bg-color-container)',
          borderColor: 'var(--tc-divider)',
          backdropFilter: 'blur(18px)',
        }}
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b px-4 py-3" style={{ borderColor: 'var(--tc-divider)' }}>
          <Brain className="h-4 w-4" style={{ color: 'var(--td-brand-color)' }} />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
              神经检索模型
            </div>
            <div className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
              OpenAI 兼容 embedding + cross-encoder rerank；不配置时自动回退本地 n-gram
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-[var(--tc-hover-chrome)]"
          >
            <X className="h-4 w-4" style={{ color: 'var(--td-text-color-secondary)' }} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          <section className="mb-4">
            <label className="flex items-center gap-2 text-sm" style={{ color: 'var(--td-text-color-primary)' }}>
              <input
                type="checkbox"
                checked={config.embedding.enabled}
                onChange={e => patchEmb({ enabled: e.target.checked })}
              />
              启用神经向量（embedding）
            </label>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              <Field label="Base URL">
                <input
                  value={config.embedding.baseUrl}
                  onChange={e => patchEmb({ baseUrl: e.target.value })}
                  placeholder="https://api.siliconflow.cn/v1"
                  className="h-8 w-full rounded-md px-2 text-caption outline-none"
                  style={inputStyle}
                />
              </Field>
              <Field label="Model">
                <input
                  value={config.embedding.model}
                  onChange={e => patchEmb({ model: e.target.value })}
                  placeholder="BAAI/bge-m3"
                  className="h-8 w-full rounded-md px-2 text-caption outline-none"
                  style={inputStyle}
                />
              </Field>
              <Field label={t('service.apiKeyMethod')}>
                <input
                  value={config.embedding.apiKey}
                  onChange={e => patchEmb({ apiKey: e.target.value })}
                  placeholder={config.apiKeyPresent.embedding ? '已保存，留空不改' : 'sk-…'}
                  className="h-8 w-full rounded-md px-2 text-caption outline-none"
                  style={inputStyle}
                />
              </Field>
              <Field label="Batch Size">
                <input
                  type="number"
                  min={1}
                  max={128}
                  value={config.embedding.batchSize}
                  onChange={e => patchEmb({ batchSize: Number(e.target.value) })}
                  className="h-8 w-full rounded-md px-2 text-caption outline-none"
                  style={inputStyle}
                />
              </Field>
            </div>
          </section>

          <section className="mb-4">
            <label className="flex items-center gap-2 text-sm" style={{ color: 'var(--td-text-color-primary)' }}>
              <input
                type="checkbox"
                checked={config.rerank.enabled}
                onChange={e => patchRr({ enabled: e.target.checked })}
              />
              启用 cross-encoder 重排
            </label>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              <Field label="Base URL">
                <input
                  value={config.rerank.baseUrl}
                  onChange={e => patchRr({ baseUrl: e.target.value })}
                  placeholder="https://api.siliconflow.cn/v1"
                  className="h-8 w-full rounded-md px-2 text-caption outline-none"
                  style={inputStyle}
                />
              </Field>
              <Field label="Model">
                <input
                  value={config.rerank.model}
                  onChange={e => patchRr({ model: e.target.value })}
                  placeholder="BAAI/bge-reranker-v2-m3"
                  className="h-8 w-full rounded-md px-2 text-caption outline-none"
                  style={inputStyle}
                />
              </Field>
              <Field label={t('service.apiKeyMethod')}>
                <input
                  value={config.rerank.apiKey}
                  onChange={e => patchRr({ apiKey: e.target.value })}
                  placeholder={config.apiKeyPresent.rerank ? '已保存，留空不改' : 'sk-…'}
                  className="h-8 w-full rounded-md px-2 text-caption outline-none"
                  style={inputStyle}
                />
              </Field>
              <Field label="候选数 TopN">
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={config.rerank.topN}
                  onChange={e => patchRr({ topN: Number(e.target.value) })}
                  className="h-8 w-full rounded-md px-2 text-caption outline-none"
                  style={inputStyle}
                />
              </Field>
            </div>
          </section>

          {status && (
            <section
              className="mb-4 rounded-xl px-3 py-2 text-caption"
              style={{ backgroundColor: 'var(--tc-surface-chrome)', color: 'var(--td-text-color-secondary)' }}
            >
              <div className="flex items-center gap-2">
                <span>索引：{status.state}</span>
                <span>
                  {status.done}/{status.total}（{pct(status.done, status.total)}）
                </span>
                <span>远程向量 {status.remoteVectorCount}</span>
                {status.state === 'running' && (
                  <button type="button" onClick={() => void cancelIndex()} className="ml-auto underline">
                    取消
                  </button>
                )}
              </div>
              {status.provider && <div className="mt-1 truncate">provider: {status.provider}</div>}
              {status.error && <div className="mt-1" style={{ color: 'var(--td-color-error)' }}>{status.error}</div>}
            </section>
          )}

          {test && (
            <section
              className="mb-4 rounded-xl px-3 py-2 text-caption"
              style={{ backgroundColor: 'var(--tc-surface-chrome)', color: 'var(--td-text-color-secondary)' }}
            >
              <div>
                embedding：{test.embedding.ok ? `OK，${test.embedding.dimensions} 维，${test.embedding.latencyMs}ms` : `失败：${test.embedding.error}`}
              </div>
              <div>
                rerank：{test.rerank.ok ? `OK，${test.rerank.latencyMs}ms` : `失败：${test.rerank.error}`}
              </div>
              {test.rerank.scores && <div className="mt-1">scores: {test.rerank.scores.map(s => s.score.toFixed(3)).join(' / ')}</div>}
            </section>
          )}

          {error && <div className="mb-3 text-caption" style={{ color: 'var(--td-color-error)' }}>{error}</div>}
          {message && <div className="mb-3 text-caption" style={{ color: 'var(--tc-status-ok)' }}>{message}</div>}
        </div>

        <div
          className="flex flex-wrap items-center gap-2 border-t px-4 py-3"
          style={{ borderColor: 'var(--tc-divider)' }}
        >
          <button
            type="button"
            onClick={() => void save()}
            disabled={busy !== null}
            className="inline-flex h-8 items-center rounded-lg px-3 text-secondary disabled:opacity-50"
            style={{ backgroundColor: 'var(--td-brand-color)', color: '#fff' }}
          >
            保存
          </button>
          <button
            type="button"
            onClick={() => void runTest()}
            disabled={busy !== null}
            className="inline-flex h-8 items-center rounded-lg px-3 text-secondary disabled:opacity-50"
            style={{ backgroundColor: 'var(--tc-surface-chrome)', color: 'var(--td-text-color-secondary)' }}
          >
            <RefreshCw size={14} className={`mr-1 inline ${busy === 'test' ? 'animate-spin' : ''}`} />
            保存并测试
          </button>
          <button
            type="button"
            onClick={() => void startIndex(false)}
            disabled={busy !== null || !config.embedding.enabled}
            className="inline-flex h-8 items-center rounded-lg px-3 text-secondary disabled:opacity-50"
            style={{ backgroundColor: 'var(--tc-surface-chrome)', color: 'var(--td-text-color-secondary)' }}
          >
            建立 / 续建索引
          </button>
          <button
            type="button"
            onClick={() => void startIndex(true)}
            disabled={busy !== null || !config.embedding.enabled}
            className="inline-flex h-8 items-center rounded-lg px-3 text-secondary disabled:opacity-50"
            style={{ backgroundColor: 'transparent', color: 'var(--td-color-error)' }}
          >
            重建
          </button>
        </div>
      </div>
    </div>
  );
}

const inputStyle: CSSProperties = {
  backgroundColor: 'var(--tc-surface-content)',
  color: 'var(--td-text-color-primary)',
  border: '1px solid var(--tc-divider)',
};

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
        {label}
      </span>
      {children}
    </label>
  );
}
