import { useEffect, useRef, useState } from 'react';
import { MessagePlugin } from 'tdesign-react';
import { useUserProfile, saveUserProfile } from '../userProfile';
import { removeUserAvatar, uploadUserAvatar } from '../avatarApi';
import { AvatarPickerGrid, UserAvatar } from './UserAvatar';
import { InfoHint } from './InfoHint';
import { SettingDisclosure } from './SettingDisclosure';
import { AvatarCropDialog } from './AvatarCropDialog';
import { useTranslation } from '../i18n';

/**
 * 「我的资料」分区（A115）。
 *
 * 原话：「增加用户更换自己头像和昵称的功能，昵称可以被 agent 识别」。
 *
 * ## 为什么昵称走服务端
 *
 * Agent 跑在服务端子进程里，前端存什么都不够 —— 必须在拼 systemPrompt 时
 * 注入。所以这里是 PUT `/api/user-profile`，保存成功后由
 * `registry.stream()` 在**下一轮对话**带上。当前正在跑的那一轮不会变
 * （它的 prompt 已经发出去了），这也是为什么保存后没有「立即生效」的提示。
 *
 * 昵称支持点击保存、回车和离开编辑区时保存。头像在裁剪确认后单独保存。
 */
export function ProfilePanel() {
  const { t } = useTranslation();
  const profile = useUserProfile();
  const [draft, setDraft] = useState(profile.nickname);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const savingNickname = useRef(false);
  // A160：上传图片头像。待裁剪的文件放这里，null = 对话框关闭
  const [cropFile, setCropFile] = useState<File | null>(null);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // 外部变化（比如另一处入口改了昵称）要能反映到输入框里
  useEffect(() => {
    setDraft(profile.nickname);
  }, [profile.nickname]);

  const commit = async (next: string) => {
    if (savingNickname.current) return;
    const trimmed = next.trim().slice(0, 24);
    if (trimmed === profile.nickname) {
      setDraft(trimmed);
      return;
    }
    savingNickname.current = true;
    setSaving(true);
    try {
      await saveUserProfile({ nickname: trimmed });
      setDraft(trimmed);
      setSaved(true);
      if (!trimmed) MessagePlugin.success(t('settings.profile.nicknameCleared'));
    } catch (err) {
      setDraft(profile.nickname);
      MessagePlugin.error(
        t('settings.profile.saveFailed', {
          error: err instanceof Error ? err.message : String(err),
        })
      );
    } finally {
      savingNickname.current = false;
      setSaving(false);
    }
  };

  return (
    <section data-profile>
      {/* A160：待裁剪的图片。选完文件先弹裁剪，再上传 */}
      <AvatarCropDialog
        file={cropFile}
        title={t('settings.profile.changeMyAvatar')}
        onCancel={() => setCropFile(null)}
        onConfirm={dataUrl => {
          setCropFile(null);
          setUploadingAvatar(true);
          void uploadUserAvatar(dataUrl)
            .catch(err =>
              MessagePlugin.error(
                t('settings.profile.avatarUploadFailed', {
                  error: err instanceof Error ? err.message : String(err),
                })
              )
            )
            .finally(() => setUploadingAvatar(false));
        }}
      />

      <h2 className="tc-section-title">{t('settings.profile.title')}</h2>
      <div className="clab-setting-surface">
        <div className="settings-identity">
          <UserAvatar
            nickname={profile.nickname}
            avatar={profile.avatar}
            image={profile.avatarImage}
          />
          <div className="min-w-0 flex-1" onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) void commit(draft);
          }}>
            <label
              htmlFor="clab-user-nickname"
              className="mb-1.5 flex items-center justify-between text-body font-medium"
              style={{ color: 'var(--td-text-color-primary)' }}
            >
              <span className="flex items-center gap-1.5">
                {t('settings.profile.nickname')}
                <InfoHint
                  label={t('settings.profile.nicknameHintLabel')}
                  text={t('settings.profile.nicknameHint')}
                />
              </span>
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id="clab-user-nickname"
                value={draft}
                disabled={saving}
                onChange={e => {
                  setDraft(e.target.value);
                  setSaved(false);
                }}
                onKeyDown={e => {
                  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void commit(draft);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setDraft(profile.nickname);
                  }
                }}
                placeholder={t('settings.profile.nicknamePlaceholder')}
                maxLength={24}
                data-user-nickname-input
                className="tc-input min-w-0 flex-1 px-3 text-body"
              />
              <button
                type="button"
                className="tc-btn-brand shrink-0"
                disabled={saving || draft.trim() === profile.nickname}
                onClick={() => void commit(draft)}
              >
                {t('settings.profile.saveNickname')}
              </button>
            </div>
            <div className="mt-1 flex items-center justify-between gap-2">
              <span className="tc-hint tabular-nums">
                {draft.length} / 24
              </span>
              <span role="status" className="tc-hint">
                {saving ? t('settings.profile.saving') : saved ? t('settings.profile.saved') : ''}
              </span>
            </div>
          </div>

        </div>
        <SettingDisclosure label={t('settings.profile.changeMyAvatar')}>
            <AvatarPickerGrid
              forProfile
              value={profile.avatarImage ? undefined : profile.avatar}
              onChange={id =>
                void saveUserProfile({ avatar: id, avatarImage: '' }).catch(err =>
                  MessagePlugin.error(
                    t('settings.profile.avatarSaveFailed', {
                      error: err instanceof Error ? err.message : String(err),
                    })
                  )
                )
              }
            />
            {/* T1-2：上传入口归到预设网格下方（同一组）。图片是覆盖层，
                移除后回到上面的预设。 */}
            <div className="mt-2 flex items-center gap-2">
              <button
                type="button"
                className="tc-btn-secondary"
                disabled={uploadingAvatar}
                data-user-avatar-upload
                onClick={() => fileInputRef.current?.click()}
              >
                {uploadingAvatar ? t('settings.profile.uploading') : t('settings.profile.uploadImage')}
              </button>
              {profile.avatarImage && (
                <button
                  type="button"
                  className="inline-flex h-8 items-center rounded-md px-2 text-secondary underline underline-offset-2 hover:bg-[var(--tc-fill-hover)]"
                  style={{ color: 'var(--td-text-color-placeholder)' }}
                  data-user-avatar-remove
                  onClick={() => {
                    void removeUserAvatar().catch(err =>
                      MessagePlugin.error(
                        t('settings.profile.avatarRemoveFailed', {
                          error: err instanceof Error ? err.message : String(err),
                        })
                      )
                    );
                  }}
                >
                  {t('settings.profile.removeImage')}
                </button>
              )}
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              data-user-avatar-file
              onChange={e => {
                const f = e.target.files?.[0] ?? null;
                // 清空 value：同一张图再选一次也要能触发 onChange
                e.target.value = '';
                if (f) setCropFile(f);
              }}
            />
        </SettingDisclosure>
      </div>
    </section>
  );
}
