export const jimengKinds = ['text', 'image', 'video', 'audio', 'model3d'] as const;
export type JimengKind = typeof jimengKinds[number];
export const jimengAuto = 'jm.auto';

export type JimengAgent = 'jimeng-canvas' | 'jimeng-drama';
export type JimengProject = { id: string; name: string; url?: string };
export type JimengProjects = { current?: string; items: JimengProject[]; nextCursor?: string };
export type JimengNode = {
  id: string; title: string; type: string; prompt: string; resource?: string;
  upstream?: string[];
  model?: string; ratio?: string; resolution?: string; seconds?: number;
  x: number; y: number; width: number; height: number;
};
export type JimengBoard = { nodes: JimengNode[]; hasMore: boolean };
export type JimengCredits = { available: number; details: { available: number; expiresAt: number }[] };

export function jimengContacts(session: {kind?: string; agentId?: string; agentIds?: string[]}) {
  const ids = session.kind === 'group' ? session.agentIds : [session.agentId];
  return (['jimeng-canvas', 'jimeng-drama'] as const).filter(id => ids?.includes(id));
}

export function jimengWebUrl(input: unknown) {
  if (typeof input !== 'string') return;
  try {
    const url = new URL(input);
    if (url.origin === 'https://jimeng.jianying.com' && !url.username && !url.password &&
        url.protocol === 'https:' && url.pathname !== '/') return url.href;
  } catch { /* Never construct a project link from the ID. */ }
}

// Keep the modality with the native ID across sessions, group mentions and defaults.
// Treat IDs as opaque, including case, punctuation and version numbers.
export function jimengChoice(value?: string) {
  if (!value) return;
  for (const kind of jimengKinds) {
    const prefix = 'jm.' + kind + '.';
    if (value.startsWith(prefix) && value.length > prefix.length) return {kind, id:value.slice(prefix.length)};
  }
}

export const jimengLabels: Record<JimengKind, string> = {
  text: '剧本', video: '视频', image: '图片', audio: '音频', model3d: '3D',
};
