import { useEffect, useState } from 'react';
import { Users } from 'lucide-react';
import { AVATAR_PRESETS, PROFILE_AVATARS, avatarPresetOf } from '../userAvatarPresets';
import { api } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { AVATAR_SIZE } from '../avatarStyle';
import { useTranslation } from '../i18n';
import type { RegisteredAgent } from '../types';

let recentUpload: { path: string; blob: Promise<Blob> } | undefined;

function loadUserAvatar(path: string) {
  if (recentUpload?.path === path) return recentUpload.blob;
  // The desktop host protects API files. An img element cannot send its API header.
  const blob = api.get(path).then(response => {
    if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) {
      throw new Error('Avatar image unavailable');
    }
    return response.blob();
  });
  recentUpload = { path, blob };
  void blob.catch(() => {
    if (recentUpload?.blob === blob) recentUpload = undefined;
  });
  return blob;
}

/** 我的资料、聊天消息和本机会话共用同一个用户头像。 */
export function UserAvatar({
  nickname,
  avatar,
  image,
  className,
  title,
}: {
  nickname: string;
  avatar?: string;
  /** 上传图片优先显示，移除后恢复已选的预设或默认螃蟹。 */
  image?: string;
  className?: string;
  title?: string;
}) {
  const size = AVATAR_SIZE;
  const requested = image?.trim();
  const [uploaded, setUploaded] = useState<{ path: string; src: string }>();
  useEffect(() => {
    setUploaded(undefined);
    if (!requested || !/^\/api\/avatars\/[a-f0-9]{20,64}\.(png|jpg|webp)$/.test(requested)) return;
    let active = true;
    let src: string | undefined;
    void loadUserAvatar(requested).then(blob => {
      if (!active) return;
      src = URL.createObjectURL(blob);
      setUploaded({ path: requested, src });
    }).catch(() => {});
    return () => {
      active = false;
      if (src) URL.revokeObjectURL(src);
    };
  }, [requested]);
  const customSrc = uploaded?.path === requested ? uploaded?.src : undefined;
  const preset = PROFILE_AVATARS.find(option => option.id === avatar);
  const legacyPreset = preset ? undefined : avatarPresetOf(avatar);
  const src = customSrc ?? (legacyPreset ? undefined : preset?.src ?? PROFILE_AVATARS[0].src);
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-[var(--tc-avatar-radius)] ${className ?? ''}`}
      style={{
        width: size,
        height: size,
        fontSize: Math.round(size * 0.52),
        lineHeight: 1,
        backgroundColor: customSrc ? 'var(--agent-logo-tile)' : legacyPreset?.color,
        border: '1px solid var(--tc-edge)',
        userSelect: 'none',
      }}
      title={title ?? (nickname || '我')}
      aria-label={nickname || '我'}
      data-user-avatar={customSrc ? 'image' : preset?.id || legacyPreset?.id || 'default'}
    >
      {src ? (
        <img
          key={src}
          src={src}
          alt=""
          aria-hidden="true"
          draggable={false}
          data-user-avatar-image={customSrc ? '' : undefined}
          onError={customSrc ? () => setUploaded(current => current?.src === customSrc ? undefined : current) : undefined}
          className="block size-full object-cover"
        />
      ) : (
        legacyPreset?.glyph
      )}
    </span>
  );
}

export function AvatarPickerGrid({
  value,
  onChange,
  forProfile = false,
}: {
  value: string | undefined;
  onChange: (id: string) => void;
  forProfile?: boolean;
}) {
  const { t } = useTranslation();
  if (forProfile) {
    return (
      <div className="flex flex-wrap gap-x-3 gap-y-2" data-avatar-picker>
        {PROFILE_AVATARS.map(({ id, labelKey }) => {
          const active = id === value;
          return (
            <button
              key={id}
              type="button"
              aria-pressed={active}
              data-avatar-option={id || 'default'}
              onClick={() => onChange(id)}
              className="group flex w-[58px] flex-col items-center gap-1.5 rounded-lg px-1 py-1.5 text-secondary focus-visible:outline-2 focus-visible:outline-offset-2"
              style={{
                color: active ? 'var(--td-brand-color)' : 'var(--td-text-color-secondary)',
                outlineColor: 'var(--td-brand-color)',
              }}
            >
              <UserAvatar
                nickname={t(labelKey)}
                avatar={id}
                className={active ? 'outline-2 outline-offset-2 outline-[var(--td-brand-color)]' : undefined}
              />
              <span>{t(labelKey)}</span>
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-6 gap-2" data-avatar-picker>
      {AVATAR_PRESETS.map(p => {
        const active = p.id === value;
        return (
          <button
            key={p.id}
            type="button"
            title={p.label}
            aria-label={p.label}
            aria-pressed={active}
            data-avatar-option={p.id}
            onClick={() => onChange(p.id)}
            className="flex items-center justify-center rounded-[var(--tc-avatar-radius)]"
            style={{
              width: AVATAR_SIZE,
              height: AVATAR_SIZE,
              fontSize: Math.round(AVATAR_SIZE * 0.5),
              lineHeight: 1,
              backgroundColor: p.color,
              border: active ? '2px solid var(--td-brand-color)' : '1px solid var(--tc-edge)',
              outline: 'none',
            }}
          >
            {p.glyph}
          </button>
        );
      })}
    </div>
  );
}

/** 群头像优先显示上传图片、预设头像，然后使用成员拼贴。 */
export interface GroupAvatarMember {
  id: string;
  name: string;
  /** 内置 logo 键（AGENT_LOGOS 的键），对应 RegisteredAgent.icon */
  icon?: string;
  /** 用户上传的 logo URL（`/api/avatars/<file>`），对应 RegisteredAgent.logoUrl */
  src?: string;
  /** 品牌色（无 logo 时的首字母底色兜底） */
  color?: string;
}

export function GroupAvatar({
  sessionId,
  avatar,
  image,
  members,
  activeMembers,
  className,
  title,
  onMemberClick,
}: {
  /** 头像预设 id，空串 = 落到拼贴 / 兜底图标 */
  avatar?: string;
  /**
   * 自定义上传图片的 URL（`/api/avatars/<file>`），最高优先。
   * 图片是覆盖层：移除后自动回到预设 / 拼贴。图片加载失败（比如文件
   * 已被服务端回收）同样落回下一优先级，不让用户看到一颗空圆。
   */
  image?: string;
  /** 群成员（调用方按 session.agentIds 从注册表映射）；取前 9 位做拼贴 */
  members?: GroupAvatarMember[];
  sessionId?: string;
  activeMembers?: string[];
  className?: string;
  title?: string;
  /**
   * 点某个成员格子。只有群聊头部传（点开头像看详情）；列表里的格子
   * 不传 —— 会话行 / 通讯录行本身就是 button，格子再套一层 button
   * 是非法嵌套。
   */
  onMemberClick?: (memberId: string) => void;
}) {
  const size = AVATAR_SIZE;
  const preset = avatarPresetOf(avatar);
  const customSrc = image?.trim() ?? '';
  // 图片 404 时落回下一优先级。key 是 URL：换图时把「坏图」状态一起重置
  const [imageBroken, setImageBroken] = useState(false);
  useEffect(() => setImageBroken(false), [customSrc]);

  const showImage = !!customSrc && !imageBroken;
  const collage = !showImage && !preset ? (members ?? []).slice(0, 9) : [];
  const outer = `inline-flex shrink-0 items-center justify-center rounded-[var(--tc-avatar-radius)] ${className ?? ''}`;

  // ── ① 自定义图片 ──
  if (showImage) {
    return (
      <span
        className={outer}
        style={{
          width: size,
          height: size,
          overflow: 'hidden',
          backgroundColor: 'var(--agent-logo-tile)',
          border: '1px solid var(--tc-edge)',
          userSelect: 'none',
        }}
        title={title}
        aria-hidden={!title ? true : undefined}
        aria-label={title}
        data-group-avatar="image"
      >
        <img
          src={customSrc}
          alt=""
          aria-hidden="true"
          draggable={false}
          data-group-avatar-image
          onError={() => setImageBroken(true)}
          style={{ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }}
        />
      </span>
    );
  }

  // ── ② 预设 emoji：A115 原样 ──
  if (preset) {
    return (
      <span
        className={outer}
        style={{
          width: size,
          height: size,
          fontSize: Math.round(size * 0.5),
          lineHeight: 1,
          backgroundColor: preset.color,
          border: '1px solid var(--tc-edge)',
          userSelect: 'none',
        }}
        title={title}
        aria-hidden={!title ? true : undefined}
        aria-label={title}
        data-group-avatar={preset.id}
      >
        {preset.glyph}
      </span>
    );
  }

  if (collage.length) {
    const columns = Math.ceil(Math.sqrt(collage.length));
    const firstRowCount = collage.length % columns || columns;
    const rows = [collage.slice(0, firstRowCount)];
    for (let i = firstRowCount; i < collage.length; i += columns) {
      rows.push(collage.slice(i, i + columns));
    }
    const tileSize = (size - 4 - (columns - 1)) / columns;

    return (
      <span
        className={`${outer} flex-col gap-px overflow-hidden select-none`}
        style={{
          width: size,
          height: size,
          backgroundColor: 'var(--tc-surface-chrome)',
          border: '1px solid var(--tc-edge)',
        }}
        title={title}
        aria-hidden={!title && !onMemberClick ? true : undefined}
        aria-label={title}
        data-group-avatar="collage"
        data-group-avatar-collage=""
        data-collage-session={sessionId}
      >
        {rows.map(row => (
          <span key={row[0].id} className="flex gap-px">
            {row.map(member => {
              const tile = (
                <AgentAvatar
                  id={member.id}
                  name={member.name}
                  icon={member.icon}
                  src={member.src}
                  color={member.color}
                  tileSize={tileSize}
                  showStatus={false}
                />
              );
              return onMemberClick ? (
                <button
                  key={member.id}
                  type="button"
                  onClick={() => onMemberClick(member.id)}
                  data-group-avatar-cell={member.id}
                  data-working={activeMembers?.includes(member.id) || undefined}
                  data-member-avatar={member.id}
                  aria-label={`查看 ${member.name} 的详情`}
                  className="flex shrink-0 rounded-[2px] focus-visible:outline-1 focus-visible:outline-inset"
                >
                  {tile}
                </button>
              ) : (
                <span className="flex" key={member.id} data-group-avatar-cell={member.id} data-working={activeMembers?.includes(member.id) || undefined}>
                  {tile}
                </span>
              );
            })}
          </span>
        ))}
      </span>
    );
  }

  // ── ④ 兜底：Users 图标（没选头像且没有成员时与改造前完全一致）──
  return (
    <span
      className={outer}
      style={{
        width: size,
        height: size,
        fontSize: Math.round(size * 0.5),
        lineHeight: 1,
        backgroundColor: 'var(--tc-surface-raised)',
        color: 'var(--td-text-color-secondary)',
        border: '1px solid var(--tc-edge)',
        userSelect: 'none',
      }}
      title={title}
      aria-hidden={!title ? true : undefined}
      aria-label={title}
      data-group-avatar="default"
    >
      <Users size={Math.round(size * 0.45)} />
    </span>
  );
}

/**
 * 把会话的 agentIds 映射成 GroupAvatar 的 members。
 *
 * 只收**注册表里还存在**的 Agent（与群聊成员栏同一口径）—— 已下线的
 * Agent 没有名字也没有 logo，拼进拼贴只会留一个「?」格；全部下线时
 * GroupAvatar 自然落回 Users 兜底图标。
 */
export function groupAvatarMembersOf(
  agentIds: ReadonlyArray<string> | undefined,
  getAgent: (id: string | undefined) => RegisteredAgent | undefined
): GroupAvatarMember[] {
  return (agentIds ?? []).flatMap(id => {
    const agent = getAgent(id);
    return agent
      ? [{ id: agent.id, name: agent.name, icon: agent.icon, src: agent.logoUrl, color: agent.color }]
      : [];
  });
}
