import { useEffect, useRef, useState } from 'react';
import { BookOpen } from 'lucide-react';
import { TEAM_MEMORY_CAPACITY, TEAM_MEMORY_LIMIT, type TeamMemoryItem } from '../../shared/team-memory';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { CompactButton } from './CompactButton';
import { SettingDisclosure } from './SettingDisclosure';

export function TeamMemory({ sessionId }: { sessionId: string }) {
  return <MemoryPanel key={sessionId} sessionId={sessionId} />;
}

function MemoryPanel({ sessionId }: { sessionId: string }) {
  const { locale } = useTranslation();
  const tr = (zh: string, en: string) => locale === 'en' ? en : zh;
  const [items, setItems] = useState<TeamMemoryItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [editor, setEditor] = useState<{ item?: TeamMemoryItem; text: string } | null>(null);
  const [deleting, setDeleting] = useState('');
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  const endpoint = '/api/team-memory/' + encodeURIComponent(sessionId);
  const pending = items.filter(item => !item.approved).length;
  const full = items.length - pending >= TEAM_MEMORY_CAPACITY;
  const muted = 'text-secondary text-[var(--td-text-color-secondary)]';
  const cancel = tr('取消', 'Cancel');
  const confirm = tr('确认采纳', 'Approve');
  const remove = tr('删除', 'Delete');

  useEffect(() => () => active.current?.abort(), []);

  async function sync(action: 'read' | 'save' | 'delete', item?: TeamMemoryItem) {
    if (active.current) return;
    const request = new AbortController();
    active.current = request;
    const signal = request.signal;
    setBusy(true);
    setError('');
    try {
      const response = action === 'save' ? await api.post(endpoint, {
        signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: editor?.item?.id, revision: editor?.item?.revision, text: editor?.text.trim() }),
      }) : action === 'delete' && item ? await api.delete(endpoint + '/' + item.id, {
        signal, headers: { 'If-Match': item.revision },
      }) : await api.get(endpoint, { signal, cache: 'no-store' });
      if (!response.ok) {
        if (response.status === 404) { setItems([]); setEditor(null); setLoaded(false); }
        setError(response.status === 409 ? tr('内容已变化或容量已满，请刷新后重试。', 'Content changed or storage full. Refresh and try again.')
          : response.status === 400 ? tr('请输入有效经验，去掉凭据和指令。', 'Remove credentials and instructions before saving.')
          : tr('操作未完成，请在本机重试。', 'Could not complete. Retry on the host.'));
        return;
      }
      setItems(await response.json());
      setLoaded(true);
      setDeleting('');
      setEditor(null);
    } catch {
      if (!signal.aborted) setError(tr('连接失败，请重试。', 'Connection failed. Try again.'));
    } finally {
      active.current = null;
      setBusy(false);
    }
  }

  function form() {
    if (!editor) return null;
    const save = editor.item && !editor.item.approved ? confirm : tr('保存', 'Save');
    return <div className="space-y-2">
      <textarea className="tc-input w-full resize-y p-2 text-body" rows={3} maxLength={TEAM_MEMORY_LIMIT}
        aria-label={tr('经验内容', 'Memory text')} disabled={busy} value={editor.text}
        placeholder={tr('写下可复用的做法或注意事项', 'Enter a reusable practice or lesson')}
        onChange={e => setEditor({ ...editor, text: e.target.value })} />
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className={muted + ' mr-auto'}>{editor.text.length}/{TEAM_MEMORY_LIMIT}</span>
        <CompactButton variant="text" disabled={busy} onClick={() => setEditor(null)}>{cancel}</CompactButton>
        <CompactButton theme="primary" disabled={busy || !editor.text.trim() || (!editor.item?.approved && full)}
          onClick={() => void sync('save')}>{save}</CompactButton>
      </div>
    </div>;
  }

  return <SettingDisclosure label={tr('团队记忆', 'Team memory')} icon={BookOpen} className="clab-setting-surface"
    hint={tr('选择本群下次分工时可参考的经验', 'Review lessons for future assignments')}
    data-team-memory="" onToggle={event => {
      if (event.target === event.currentTarget && event.currentTarget.open && !editor) void sync('read');
    }}>
    <div className="space-y-2 text-body">
      <p className={muted}>{tr('验收经验需你确认。仅在本群协作时引用与任务相关的记录，保存时会过滤敏感信息。',
        'Review proposals before use. Only related memories are reused in this group. Sensitive content is filtered when saved.')}</p>
      <div className="flex flex-wrap items-center gap-2">
        {loaded && <span className={muted + ' mr-auto'}>{tr('待确认', 'Pending')} {pending} / {tr('已采纳', 'Approved')} {items.length - pending}</span>}
        <CompactButton variant="text" disabled={busy || !!editor} onClick={() => void sync('read')}>{tr('刷新', 'Refresh')}</CompactButton>
        <CompactButton variant="outline" disabled={!loaded || busy || !!editor || full}
          onClick={() => { setDeleting(''); setEditor({ text: '' }); }}>{tr('新增记忆', 'Add memory')}</CompactButton>
      </div>
      {error && <p role="alert" className="text-secondary text-[var(--td-error-color)]">{error}</p>}
      {full && <p className={muted}>{tr('本群已保存 100 条记忆，请先删除旧记录。', 'This group has 100 memories. Remove an older item first.')}</p>}
      {editor && !editor.item && form()}
      {loaded && !items.length && !editor && <p className={muted}>{tr('还没有记录。完成分工验收后可在这里查看建议。', 'No entries yet. Proposals appear after team reviews.')}</p>}
      <div className="max-h-80 space-y-2 overflow-y-auto">
        {items.map(item => <div key={item.id} className="space-y-1.5 border-t border-[var(--tc-edge)] py-2 [overflow-wrap:anywhere]">
          <div className="flex flex-wrap items-center gap-2">
            <strong>{item.kind === 'note' ? tr('手动记录', 'Note') : item.kind === 'success' ? tr('成功经验', 'Success') : tr('失败教训', 'Lesson')}</strong>
            <span className={muted}>{item.approved ? tr('已采纳', 'Approved') : tr('待确认', 'Pending')}</span>
            <time className={muted + ' ml-auto'}>{new Date(item.createdAt).toLocaleDateString()}</time>
          </div>
          {item.source && <SettingDisclosure label={tr('查看来源', 'Source')}>
            <div className={muted}>
              <p>{item.source.task}</p>
              <p>{tr('原消息', 'Message')} {item.source.messageId}</p>
              <p>{tr('子任务', 'Subtask')} {item.source.subtask} / {item.source.member}</p>
              <p>{tr('验收人', 'Reviewer')} {item.source.reviewer} / {item.source.score} {tr('分', 'points')}</p>
              <p>{item.source.evidence}</p>
              {!item.source.completed && <p>{tr('本轮未完整结束。', 'Round did not complete.')}</p>}
            </div>
          </SettingDisclosure>}
          {editor?.item?.id === item.id ? form() : <>
            <p>{item.text}</p>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {deleting === item.id ? <>
                <CompactButton variant="text" disabled={busy} onClick={() => setDeleting('')}>{cancel}</CompactButton>
                <CompactButton theme="danger" disabled={busy} onClick={() => void sync('delete', item)}>{tr('确认删除', 'Confirm deletion')}</CompactButton>
              </> : <>
                <CompactButton variant="text" theme="danger" disabled={busy || !!editor} onClick={() => setDeleting(item.id)}>{item.approved ? remove : tr('丢弃', 'Discard')}</CompactButton>
                <CompactButton variant="outline" disabled={busy || !!editor} onClick={() => { setDeleting(''); setEditor({ item, text: item.text }); }}>
                  {item.approved ? tr('编辑', 'Edit') : tr('核对并采纳', 'Review and approve')}
                </CompactButton>
              </>}
            </div>
          </>}
        </div>)}
      </div>
    </div>
  </SettingDisclosure>;
}
