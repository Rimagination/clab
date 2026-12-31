export const soundTones = ['wood', 'bird', 'frog', 'lever', 'ratchet', 'valve'] as const;
export type SoundTone = typeof soundTones[number];
export type SoundCue = 'expand' | 'complete' | 'attention';
export type SoundSettings = Record<SoundCue, boolean> & { tone: SoundTone; volume: number };
export const defaultSounds: SoundSettings = {
  tone: 'wood', volume: 25, expand: true, complete: true, attention: true,
};

export function isSoundSettings(value: unknown): value is SoundSettings {
  if (!value || typeof value !== 'object') return false;
  const s = value as SoundSettings;
  return Object.keys(s).length === Object.keys(defaultSounds).length && soundTones.includes(s.tone) &&
    Number.isInteger(s.volume) && s.volume >= 0 && s.volume <= 100 &&
    typeof s.expand === 'boolean' && typeof s.complete === 'boolean' && typeof s.attention === 'boolean';
}
