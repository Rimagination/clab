import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from '../i18n';

interface RemarkDialogProps {
  open: boolean;
  field?: 'title' | 'section';
  /** 原显示名，作为输入框的提示与占位 */
  name: string;
  /** 当前备注（空 = 还没写过） */
  value: string;
  onSave: (next: string) => void;
  onCancel: () => void;
}

/**
 * 改备注的小弹窗。
 *
 * 与 ConfirmDialog 同一套外壳（玻璃面板、遮罩点击关闭、Esc、焦点管理），
 * 只是把正文换成输入框 —— 所以没有复用 ConfirmDialog：那里 `children`
 * 是静态文案，把输入框塞进去拿不到「回车保存」和自动全选。
 *
 * 三个细节：
 *   1. **自动聚焦并全选**。用户点「修改备注」就是要改现有内容，
 *      让他再点一次输入框、再全选一次，是多余的两步。
 *   2. **回车保存、Esc 取消**。这是改一个字段的弹窗，回车是唯一符合直觉的提交。
 *   3. **清空即删除**。留空保存等于「不要备注了」，回到原名 ——
 *      不给「空备注」这种半状态，否则显示逻辑要多一条分支。
 */
export function RemarkDialog({ open, field, name, value, onSave, onCancel }: RemarkDialogProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(value);
  const inputRef = useRef<HTMLInputElement>(null);

  // 每次打开都从当前备注重新起步：上次取消时留下的草稿不该被带到下一次
  useEffect(() => {
    if (!open) return;
    setDraft(value);
    // 等弹窗真的挂上再聚焦（portal 里首次渲染时 ref 才有值）
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
  }, [open, value]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCancel();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = prevOverflow;
    };
  }, [open, onCancel]);

  if (!open) return null;

  const label = field === 'title' ? t('chat.actions.conversationTitle') : field === 'section' ? t('chat.actions.sectionName') : t('chat.actions.remark');
  const title = field === 'title' ? t('chat.actions.renameTitle') : field === 'section' ? t('chat.actions.newSectionTitle') : t('chat.actions.editRemark');
  const cannotSave = !!field && !draft.trim();
  const submit = () => { if (!cannotSave) onSave(draft.trim()); };

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-6"
      style={{ backgroundColor: 'var(--tc-mask-soft)' }}
      onMouseDown={e => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="tc-remark-title"
        data-remark-dialog
        className="tc-dialog w-full max-w-[360px] rounded-xl p-6"
      >
        <h2
          id="tc-remark-title"
          className="text-title-lg font-semibold"
          style={{ color: 'var(--td-text-color-primary)' }}
        >
          {title}
        </h2>
        {!field && (
          <p className="mt-1 text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
            {t('chat.actions.remarkHelp', { name })}
          </p>
        )}

        <input
          ref={inputRef}
          value={draft}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            // 回车保存：输入法组合中的回车不能当提交（中文输入时按回车选词很常见）
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder={field ? label : name}
          aria-label={label}
          data-remark-input
          maxLength={field === 'title' ? 120 : field === 'section' ? 40 : 24}
          /* A115 续：.tc-input —— 聚焦态由 --tc-focus-shadow 抬起来，
             不再是一圈 10% 墨的静态描边。底色从 --td-bg-color-component
             换成 container：备注框压在弹窗里，两者只差一档，用 component
             会让它比弹窗底还暗，读起来像嵌进去一块。 */
          className="tc-input mt-4 h-9 w-full px-3 text-body"
        />

        <div className="mt-6 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="tc-btn-secondary"
          >
            {t('settings.common.cancel')}
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={cannotSave}
            data-remark-save
            className="px-3.5 py-1.5 text-body disabled:opacity-50"
            style={{
              borderRadius: 'var(--td-radius-default)',
              backgroundColor: 'var(--td-brand-color)',
              color: 'var(--tc-on-brand)',
            }}
          >
            {t('settings.credential.save')}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
