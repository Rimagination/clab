import { defaultSounds, isSoundSettings, type SoundCue, type SoundSettings, type SoundTone } from '../shared/sounds';
import { bootPref, pushPrefs } from './prefs';

const storageKey = 'clab.sounds';
const lastPlayed = new Map<SoundCue, number>();
let current: { tone: SoundTone; audio: HTMLAudioElement } | undefined;

export function readSounds(): SoundSettings {
  const saved = bootPref('sounds');
  if (isSoundSettings(saved)) return saved;
  try {
    const local = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (isSoundSettings(local)) return local;
  } catch { /* Storage can be unavailable in a private window. */ }
  return defaultSounds;
}

export function saveSounds(settings: SoundSettings) {
  pushPrefs({ sounds: settings });
  try { localStorage.setItem(storageKey, JSON.stringify(settings)); } catch { /* Server preference still applies. */ }
  if (current) current.audio.volume = settings.volume / 100;
}

export function playSound(cue: SoundCue | 'preview') {
  const settings = readSounds();
  if (!settings.volume || typeof Audio === 'undefined') return;
  const now = performance.now();
  if (cue !== 'preview') {
    if (!settings[cue] || now - (lastPlayed.get(cue) ?? -Infinity) < (cue === 'expand' ? 1000 : 2000)) return;
    if (current && !current.audio.paused) return;
    lastPlayed.set(cue, now);
  }
  current?.audio.pause();
  if (current?.tone !== settings.tone) {
    current = { tone: settings.tone, audio: new Audio('/sounds/' + settings.tone + '.wav') };
  }
  const player = current.audio;
  player.currentTime = 0;
  player.volume = settings.volume / 100;
  // Browsers can decline playback before the first user gesture. Never replay stale cues.
  void player.play().catch(() => {});
}
