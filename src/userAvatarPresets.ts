import catAvatar from './assets/user-avatars/cat.webp';
import crabAvatar from './assets/user-avatars/crab.webp';
import foxAvatar from './assets/user-avatars/fox.webp';
import pandaAvatar from './assets/user-avatars/panda.webp';
import rabbitAvatar from './assets/user-avatars/rabbit.webp';
import seaOtterAvatar from './assets/user-avatars/sea-otter.webp';

export const PROFILE_AVATARS = [
  { id: '', src: crabAvatar, labelKey: 'settings.profile.avatarDefault' },
  { id: 'cat', src: catAvatar, labelKey: 'settings.profile.avatarCat' },
  { id: 'fox', src: foxAvatar, labelKey: 'settings.profile.avatarFox' },
  { id: 'panda', src: pandaAvatar, labelKey: 'settings.profile.avatarPanda' },
  { id: 'rabbit', src: rabbitAvatar, labelKey: 'settings.profile.avatarRabbit' },
  { id: 'sea-otter', src: seaOtterAvatar, labelKey: 'settings.profile.avatarSeaOtter' },
] as const;

/** 头像预设。id 会原样存进服务端的 user-profile.json，**不要改已发不动的 id** */
export interface AvatarPreset {
  id: string;
  /** 直接渲染的字符。用 emoji 而不是图标库：不引依赖、跨主题都是同一张脸 */
  glyph: string;
  /** 底色。中性灰阶为主，两个品牌色只作点缀 —— 头像越小越不能靠颜色区分 */
  color: string;
  label: string;
}

/**
 * 群头像预设，也用于显示已保存的旧版个人头像。
 *
 * 取 emoji 而不是「图标 + 颜色」的组合，原因有三个：
 *   1. 系统渲染，任何 DPI 下都不糊，不需要 @2x/@3x 位图；
 *   2. 表情本身带语义（猫 = 喜欢猫），比一颗色块更好认；
 *   3. 不需要为「用户上传图片」先做一套文件选择 + 裁剪 + 存储。
 *
 * ⚠️ 底色全部走 `color-mix(... var(--tc-*) ...)` 而不是写死 hex ——
 *    否则深色主题下这些圆底会变成一圈刺眼的亮斑。
 */
export const AVATAR_PRESETS: AvatarPreset[] = [
  { id: 'cat', glyph: '🐱', color: 'color-mix(in srgb, var(--td-brand-color) 14%, transparent)', label: '小猫' },
  { id: 'dog', glyph: '🐶', color: 'color-mix(in srgb, var(--td-brand-color) 14%, transparent)', label: '小狗' },
  { id: 'fox', glyph: '🦊', color: 'color-mix(in srgb, var(--td-warning-color) 16%, transparent)', label: '狐狸' },
  { id: 'panda', glyph: '🐼', color: 'color-mix(in srgb, var(--td-text-color-primary) 10%, transparent)', label: '熊猫' },
  { id: 'koala', glyph: '🐨', color: 'color-mix(in srgb, var(--td-text-color-primary) 10%, transparent)', label: '考拉' },
  { id: 'rabbit', glyph: '🐰', color: 'color-mix(in srgb, var(--td-success-color) 16%, transparent)', label: '兔子' },
  { id: 'rocket', glyph: '🚀', color: 'color-mix(in srgb, var(--td-brand-color) 14%, transparent)', label: '火箭' },
  { id: 'star', glyph: '⭐', color: 'color-mix(in srgb, var(--td-warning-color) 16%, transparent)', label: '星星' },
  { id: 'moon', glyph: '🌙', color: 'color-mix(in srgb, var(--td-text-color-primary) 10%, transparent)', label: '月亮' },
  { id: 'coffee', glyph: '☕', color: 'color-mix(in srgb, var(--td-text-color-primary) 10%, transparent)', label: '咖啡' },
  { id: 'leaf', glyph: '🍀', color: 'color-mix(in srgb, var(--td-success-color) 16%, transparent)', label: '四叶草' },
  { id: 'flame', glyph: '🔥', color: 'color-mix(in srgb, var(--td-error-color) 14%, transparent)', label: '火焰' },
];

export function avatarPresetOf(id: string | undefined): AvatarPreset | undefined {
  if (!id) return undefined;
  return AVATAR_PRESETS.find(p => p.id === id);
}
