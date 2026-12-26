import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { MessagePlugin } from 'tdesign-react';
import { deletePromptTemplate, savePromptTemplate, type PromptTemplate } from '../promptTemplates';
import { FeatureDialog } from './FeatureDialog';

interface Props {
  template: PromptTemplate;
  en: boolean;
  onClose: () => void;
  onChange: (templates: PromptTemplate[]) => void;
}

export function PromptTemplateEditor({ template, en, onClose, onChange }: Props) {
  const [name, setName] = useState(template.name);
  const [text, setText] = useState(template.systemPrompt);
  const [confirming, setConfirming] = useState(false);
  const title = template.id ? (en ? 'Edit template' : '编辑模板') : (en ? 'New template' : '新建模板');

  function commit() {
    try {
      onChange(confirming && template.id
        ? deletePromptTemplate(template.id)
        : savePromptTemplate({ id: template.id, name, systemPrompt: text }));
    } catch {
      void MessagePlugin.error(en ? 'Could not update local templates.' : '无法更新本机模板，请检查本地存储。');
    }
  }

  return <FeatureDialog width={480} anchor="data-prompt-template-editor" title={title} onClose={onClose}>
    <div className="clab-feature-body space-y-4 text-body">
      <label className="block">{en ? 'Name' : '模板名称'}
        <input autoFocus className="tc-input mt-1 block h-9 w-full px-3" value={name}
          placeholder={en ? 'e.g. Meeting notes' : '例如，整理会议纪要'}
          onChange={event => { setName(event.target.value); setConfirming(false); }} />
      </label>
      <label className="block">{en ? 'Prompt' : '提示词'}
        <textarea rows={7} className="tc-input mt-1 block w-full resize-y px-3 py-2 leading-relaxed" value={text}
          placeholder={en ? 'Text to insert in the message' : '填写要插入输入框的内容'}
          onChange={event => { setText(event.target.value); setConfirming(false); }} />
      </label>
    </div>
    <div className="clab-feature-footer">
      {template.id && !confirming && <button type="button" className="tc-icon-btn mr-auto size-8"
        title={en ? 'Delete template' : '删除模板'} aria-label={en ? 'Delete template' : '删除模板'}
        onClick={() => setConfirming(true)}><Trash2 size={14} /></button>}
      {confirming && <span className="mr-auto text-body" role="alert">{en ? 'Delete this template?' : '删除这个模板？'}</span>}
      <button type="button" className="tc-btn-secondary" onClick={() => confirming ? setConfirming(false) : onClose()}>
        {en ? 'Cancel' : '取消'}
      </button>
      {confirming
        ? <button type="button" className="tc-btn-secondary text-[var(--td-error-color)]" onClick={commit}>
          {en ? 'Confirm delete' : '确认删除'}
        </button>
        : <button type="button" className="tc-btn-brand" disabled={!name.trim() || !text.trim()} onClick={commit}>
          {en ? 'Save' : '保存'}
        </button>}
    </div>
  </FeatureDialog>;
}
