import { useState } from 'react';
import { Pencil } from 'lucide-react';
import { GROUP_MEMORY_LIMIT } from '../../shared/group-memory';
import { useTranslation } from '../i18n';

const INSTRUCTION_PRESETS = [
  { label: '技术书稿', text: '面向首次接触本主题的读者，先用具体例子讲清概念，再给出术语。保留原始数据、查询参数、图表编号和来源。引用采用著者—出版年式；各节交付时注明待核实的事实。' },
  { label: '事实核查', text: '逐项核对关键数字、日期、参数和引文。记录原始来源与定位信息，区分已核实、有冲突和待核实的内容。给出可以直接采纳的修改建议。' },
] as const;

export function GroupAnnouncement({ memory, onSave }: {
  memory?: string;
  onSave: (text: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const title = t('groupAnnouncement.title');

  async function save() {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      await onSave(draft);
      setEditing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('groupAnnouncement.saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  function insertPreset(text: string) {
    if (draft.includes(text)) return;
    const next = [draft.trimEnd(), text].filter(Boolean).join('\n\n');
    if (next.length > GROUP_MEMORY_LIMIT) {
      setError(`指令最多可写 ${GROUP_MEMORY_LIMIT} 个字符。请缩短现有内容后再添加预设。`);
      return;
    }
    setError('');
    setDraft(next);
  }

  return <section data-group-announcement aria-label={title} className="clab-setting-surface">
    <div className="clab-setting-row">
      <div className="clab-setting-row__text">
        <h3 className="clab-setting-row__heading">{title}</h3>
        {!editing && <p className="clab-setting-row__hint line-clamp-2 whitespace-pre-wrap break-words">
          {memory?.trim() || t('groupAnnouncement.empty')}
        </p>}
      </div>
      {!editing && <button type="button" className="tc-btn-secondary"
        aria-label={`编辑${title}`} onClick={() => {
          setDraft(memory ?? '');
          setError('');
          setEditing(true);
        }}><Pencil size={14} aria-hidden="true" />编辑</button>}
    </div>
    {editing && <form className="space-y-2 border-t border-[var(--tc-edge)] px-3.5 py-3" onSubmit={event => { event.preventDefault(); void save(); }}>
      <p className="text-caption text-[var(--td-text-color-secondary)]">{t('groupAnnouncement.hint')}</p>
      <div role="group" aria-label="指令预设" className="flex flex-wrap gap-1.5">
        {INSTRUCTION_PRESETS.map(({ label, text }) => <button key={label} type="button"
          disabled={saving} className="min-h-8 rounded-md border border-[var(--tc-edge)] px-2 text-secondary hover:bg-[var(--tc-hover-chrome)]"
          onClick={() => insertPreset(text)}>{label}</button>)}
      </div>
      <textarea
        data-group-announcement-edit
        aria-label={t('groupAnnouncement.title')}
        value={draft}
        onChange={e => setDraft(e.target.value)}
        disabled={saving}
        maxLength={GROUP_MEMORY_LIMIT}
        rows={4}
        className="tc-input min-h-24 w-full resize-y px-3 py-2"
        placeholder={t('groupAnnouncement.placeholder')}
      />
      {error && <p role="alert" className="text-[var(--td-error-color)]">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className="tc-btn-secondary" disabled={saving}
          onClick={() => setEditing(false)}>{t('groupAnnouncement.cancel')}</button>
        <button type="submit" className="tc-btn-brand" disabled={saving}>
          {saving ? t('groupAnnouncement.saving') : t('groupAnnouncement.save')}
        </button>
      </div>
    </form>}
  </section>;
}
