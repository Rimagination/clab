import { useEffect, useState } from 'react';
import { api } from '../api';
import { ConfirmDialog } from './ConfirmDialog';

type FileSnapshot = { content: string; revision: string; editable: boolean };
type Draft = FileSnapshot & { text: string };
const drafts = new Map<string, Draft>();

export function hasWorkspaceDraft(sessionId: string, cwd: string) {
  return [...drafts.keys()].some(key => {
    const params = new URLSearchParams(key.split('?')[1]);
    return params.get('sessionId') === sessionId && params.get('cwd') === cwd;
  });
}

export function ProjectWorkspaceEditor({ taskId, sessionId, cwd, path, onClose }: {
  taskId?: string; sessionId: string; cwd: string; path: string; onClose: () => void;
}) {
  const base = taskId ? '/api/tasks/' + encodeURIComponent(taskId) : '/api/sessions/' + encodeURIComponent(sessionId);
  const endpoint = base + '/workspace-file?' + new URLSearchParams({ sessionId, cwd, path });
  const [draft, setDraft] = useState<Draft | undefined>(() => drafts.get(endpoint));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmReload, setConfirmReload] = useState(false);
  const dirty = !!draft && draft.text !== draft.content;

  async function read(signal?: AbortSignal) {
    setBusy(true); setError(''); setNotice('');
    try {
      const res = await api.get(endpoint, { cache: 'no-store', signal });
      const snapshot = await res.json();
      if (!res.ok) throw new Error(snapshot.error || '无法打开文本文件。');
      if (signal?.aborted) return;
      drafts.delete(endpoint);
      setDraft({ ...(snapshot as FileSnapshot), text: snapshot.content });
    } catch (failure) {
      if (!signal?.aborted) setError((failure as Error).message);
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }

  useEffect(() => {
    if (drafts.has(endpoint)) return;
    const controller = new AbortController();
    void read(controller.signal);
    return () => controller.abort();
  }, [endpoint]);

  async function save() {
    if (!draft?.editable || !dirty || busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const res = await api.put(endpoint, {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: draft.text, revision: draft.revision }),
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || '保存文件失败。');
      drafts.delete(endpoint);
      setDraft({ content: result.content, text: result.content, revision: result.revision, editable: true });
      setNotice('已保存');
    } catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); }
  }

  return <form className="flex min-h-0 flex-1 flex-col" onSubmit={event => { event.preventDefault(); void save(); }} data-project-file-editor>
    <div className="flex shrink-0 flex-wrap items-center gap-2 px-3 py-2">
      <span className="min-w-0 flex-1 truncate text-caption" title={path}>{path}</span>
      {notice && <span role="status" className="text-caption">{notice}</span>}
      <button type="submit" className="tc-btn-brand" disabled={!dirty || busy}>保存</button>
      <button type="button" className="tc-btn-secondary" disabled={busy} onClick={() => dirty ? setConfirmReload(true) : void read()}>重新读取</button>
      <button type="button" className="tc-btn-secondary" disabled={busy} onClick={onClose}>返回预览</button>
    </div>
    {error && <p className="px-3 py-1 text-caption text-[var(--td-error-color)]" role="alert">{error}</p>}
    {draft && !draft.editable && <p className="px-3 py-1 text-caption">当前文本编码仅支持预览。</p>}
    {draft && <textarea aria-label="编辑项目文件" spellCheck={false} value={draft.text} readOnly={!draft.editable || busy}
      onChange={event => {
        const next = { ...draft, text: event.target.value };
        setDraft(next); setNotice('');
        if (next.text === next.content) drafts.delete(endpoint);
        else drafts.set(endpoint, next);
      }}
      className="min-h-0 flex-1 resize-none bg-[var(--tc-surface-chrome)] px-3 py-2 font-mono text-body leading-relaxed" />}
    <ConfirmDialog open={confirmReload} title="重新读取文件" confirmText="放弃草稿并重新读取"
      onCancel={() => setConfirmReload(false)} onConfirm={() => { setConfirmReload(false); void read(); }}>
      <p>重新读取会清除这个文件的未保存修改。</p>
    </ConfirmDialog>
  </form>;
}
