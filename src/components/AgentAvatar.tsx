import { useState, type ReactNode } from 'react';
import { Bot, Cpu } from 'lucide-react';
import { getAgentLogo, fallbackColor } from '../agentLogos';
import { AVAILABILITY_META, type AgentAvailability } from '../types';
import { StatusDot } from './StatusDot';
import { AVATAR_SIZE } from '../avatarStyle';

/** 官方或自定义 Logo，共用统一的方形头像框。 */
interface AgentAvatarProps {
  /** 已关联的 Agent 标识，用于稳定取兜底色。未关联时使用中性色。 */
  id?: string;
  /** 展示名，用于悬停说明 */
  name: string;
  kind?: 'agent' | 'model';
  /** logo 标识，对应 AGENT_LOGOS 的键 */
  icon?: string;
  /** 未匹配到品牌时在同一头像框内显示的本地图形。 */
  fallback?: ReactNode;
  /**
   * A160：用户自己上传的 Logo URL。有值时**完全覆盖** icon，
   * cover 铺满 + 主题描边；恢复默认后这个值变空，自动退回 icon。
   */
  src?: string;
  /** 覆盖品牌色（用户自定义或后端下发） */
  color?: string;
  /** Member tile inside a group avatar. */
  tileSize?: number;
  /** 传了就在右下角显示在线状态点 */
  availability?: AgentAvailability;
  statusView?: Pick<(typeof AVAILABILITY_META)[AgentAvailability], 'dot' | 'dotShape' | 'label'>;
  /** 是否显示状态点（默认 true，仅当传了 availability 时生效） */
  showStatus?: boolean;
  /** 有自定义悬停卡片时关闭系统提示。 */
  showTooltip?: boolean;
  /** 直接显示图形，不铺圆角底衬与描边（模型选择菜单、输入框模型芯片） */
  noTile?: boolean;
}

export function AgentAvatar({
  id,
  name,
  kind = 'agent',
  icon,
  fallback,
  src,
  color,
  tileSize,
  availability,
  statusView,
  showStatus = true,
  showTooltip = true,
  noTile = false,
}: AgentAvatarProps) {
  const size = tileSize ?? AVATAR_SIZE;
  const [failedSrc, setFailedSrc] = useState<string>();
  const requestedSrc = src?.trim();
  const customSrc = requestedSrc !== failedSrc ? requestedSrc : undefined;
  const logo = getAgentLogo(id, icon);
  const FallbackIcon = kind === 'model' ? Cpu : Bot;
  const neutralFallback = !id && !color;

  // 状态点大小随头像等比缩放，最小 8px 以保证可见
  const dotSize = Math.max(8, Math.round(size * 0.26));
  const meta = statusView ?? (availability ? AVAILABILITY_META[availability] : null);

  const dotGap = Math.round(dotSize * 0.7);

  const inset = logo
    ? Math.round(size * (logo.inset ?? (logo.tile === 'light' ? (tileSize ? 0.08 : 0.16) : 0)))
    : 0;

  const surface = noTile
    ? 'transparent'
    : customSrc
      ? 'var(--agent-logo-tile)'
      : logo
        ? logo.tile === 'light'
          ? 'var(--agent-logo-tile)'
          : 'transparent'
        : color || (id ? fallbackColor(id) : 'var(--tc-fill-selected)');

  // 透明底衬的 logo 是浅色，深色主题下需要一圈浅描边勾轮廓；
  // 浅色底衬则相反，用深色细边把头像从同色背景里分出来
  const ring = customSrc || logo?.tile === 'light' || neutralFallback
    ? 'inset 0 0 0 1px var(--agent-logo-tile-ring)'
    : 'inset 0 0 0 1px rgba(255,255,255,0.14)';

  return (
    <span
      className="relative inline-flex shrink-0 select-none"
      data-avatar-frame
      style={{ width: size, height: size }}
      title={showTooltip ? `${name}${meta ? `（${meta.label}）` : ''}` : undefined}
    >
      <span
        className={`block h-full w-full overflow-hidden ${noTile || tileSize ? '' : 'rounded-[var(--tc-avatar-radius)]'}`}
        // 打靶钩子：verify-surface 要能单独认出「这是 Agent 头像」并把它列进
        // 实色块白名单（logo 保留原色是有意为之，不是漏改）
        data-agent-avatar
        style={{
          borderRadius: !noTile && tileSize ? (size >= 48 ? Math.round(size * 0.16) : 2) : undefined,
          backgroundColor: surface,
          boxShadow: tileSize || noTile ? undefined : ring,
          // A26：品牌 logo 只降 15%，不改成淡底。
          //
          // 用户头像那种「淡底 + 同色图标」的做法在这里不适用：WorkBuddy 的绿、
          // Claude 的橙是它们的**身份**，改成淡底会毁掉「一眼认出是谁」。
          // 这类块的性质是内容而不是装饰 —— 不会因为「要透明」就把用户发的
          // 图片调透明，同理也不该把 logo 调没。
          //
          // 0.85 是为了让它跟周围已经虚化的表面协调，不是为了让「看不见它」。
          // 非玻璃模式下 --tc-logo-alpha 是 1，等于没改。
          opacity: 'var(--tc-logo-alpha, 1)',
          // 显式钉死为浅色配色方案：hermes / zcode / qoder 的官方 SVG 用
          // currentColor，而 <img> 里的 SVG 是按**嵌入元素**的 color-scheme
          // 解析 currentColor 的。一旦将来有人给 .dark 加上 color-scheme: dark，
          // 这三个 logo 会悄悄变成白色，在浅色底衬上直接消失。
          colorScheme: 'light',
        }}
      >
        {customSrc ? (
          <img
            src={customSrc}
            alt=""
            aria-hidden="true"
            draggable={false}
            data-agent-avatar-image
            onError={() => setFailedSrc(customSrc)}
            style={{
              display: 'block',
              width: '100%',
              height: '100%',
              // 用户上传的图按方形裁切铺满：头像位是固定方框，留白会让
              // 不同尺寸的原图看起来大小不一
              objectFit: 'cover',
            }}
          />
        ) : logo ? (
          logo.mono && noTile ? (
            <span
              data-brand-avatar
              data-brand-avatar-mono
              aria-hidden="true"
              style={{
                display: 'block',
                width: '100%',
                height: '100%',
                backgroundColor: 'currentColor',
                WebkitMaskImage: `url("${logo.src}")`,
                maskImage: `url("${logo.src}")`,
                WebkitMaskRepeat: 'no-repeat',
                maskRepeat: 'no-repeat',
                WebkitMaskPosition: 'center',
                maskPosition: 'center',
                WebkitMaskSize: 'contain',
                maskSize: 'contain',
              }}
            />
          ) : (
            <img
              src={logo.src}
              alt=""
              aria-hidden="true"
              draggable={false}
              data-brand-avatar
              style={{
                display: 'block',
                width: '100%',
                height: '100%',
                objectFit: logo.fit,
                // padding 落在 img 的 border box 内，object-fit 作用于 content box，
                // 因此「留白 + 居中」一次搞定，不需要额外的 wrapper
                padding: inset,
              }}
            />
          )
        ) : fallback ?? (
          <span
            className="flex h-full w-full items-center justify-center"
            style={{ color: noTile || neutralFallback ? 'var(--td-text-color-secondary)' : '#fff' }}
          >
            <FallbackIcon size={Math.round(size * (noTile ? 0.8 : 0.56))} strokeWidth={1.7} aria-hidden="true" />
          </span>
        )}
      </span>

      {/* 状态点靠近圆角外侧，避免和同色 Logo 重叠。 */}
      {!tileSize && showStatus && meta && (
        <StatusDot
          className="absolute"
          color={meta.dot}
          shape={meta.dotShape}
          size={dotSize}
          statusLabel={meta.label}
          style={{ right: -dotGap, bottom: -dotGap }}
        />
      )}
    </span>
  );
}
