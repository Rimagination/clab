/**
 * 「主题色预设」偏好 —— 前端、服务端共用的唯一一份枚举。
 *
 *   graphite  石墨（默认，界面骨架与现行完全一致，品牌按钮走原 --td-brand-color）
 *   tsinghua  紫藤
 *   wechat    竹青
 *   claude    赤陶
 *   ocean     深海
 *
 * 用户消息气泡、主按钮/发送键、键盘焦点环与开关、左轨当前激活图标和活动地图等跟随主题色。
 * 侧栏底色、选中灰底、聊天底色、边框等骨架色不随预设改变。
 */

export type AccentPreset = 'graphite' | 'tsinghua' | 'wechat' | 'claude' | 'ocean';

export const ACCENT_PRESET_DEFAULT: AccentPreset = 'graphite';

export const ACCENT_PRESETS: readonly AccentPreset[] = [
  'graphite',
  'tsinghua',
  'wechat',
  'claude',
  'ocean',
];

export function isAccentPreset(value: unknown): value is AccentPreset {
  return typeof value === 'string' && (ACCENT_PRESETS as readonly string[]).includes(value);
}
