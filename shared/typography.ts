export const FONT_SIZES = {
  chat: { min: 12, max: 24, initial: 14 },
  code: { min: 8, max: 24, initial: 12 },
  ui: { min: 12, max: 16, initial: 13 },
} as const;

export const CHAT_LINE_HEIGHTS = { compact: 1.5, normal: 1.625, relaxed: 1.8 } as const;
export type FontRole = keyof typeof FONT_SIZES;
export type Typography = Record<FontRole, { size: number; family: string }> & {
  spacing: keyof typeof CHAT_LINE_HEIGHTS;
};

// Empty family inherits the UI font for chat, or the platform default for UI and code.
export const DEFAULT_TYPOGRAPHY: Typography = {
  chat: { size: FONT_SIZES.chat.initial, family: '' },
  code: { size: FONT_SIZES.code.initial, family: '' },
  ui: { size: FONT_SIZES.ui.initial, family: '' },
  spacing: 'normal',
};

// One local font name only. Never accept a CSS declaration, URL or font stack.
export function isFontName(name: unknown): name is string {
  return typeof name === 'string' && name.length <= 80 && /^[\p{L}\p{M}\p{N} ._-]*$/u.test(name);
}

export function parseTypography(raw: unknown): Typography | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const value = raw as Partial<Typography>;
  const { spacing } = value;
  if (spacing !== 'compact' && spacing !== 'normal' && spacing !== 'relaxed') return;
  const result = { ...DEFAULT_TYPOGRAPHY, spacing };
  for (const role of Object.keys(FONT_SIZES) as FontRole[]) {
    const font = value[role];
    const { min, max } = FONT_SIZES[role];
    if (!font || !Number.isInteger(font.size) || font.size < min || font.size > max || !isFontName(font.family)) return;
    result[role] = { size: font.size, family: font.family.trim() };
  }
  return result;
}
