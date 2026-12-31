import type { Block, ToolBlock } from './blocks';
import { splitChatAttachmentPaths } from './pasted-image';

export type MediaKind = 'image' | 'video';
export type MediaAction = MediaKind | 'retrieve';

// Protocols tested with the built-in integrations. This says nothing about
// whether a particular account has credits or has enabled the required tools.
export const nativeMedia = {
  'jimeng-canvas': ['image', 'video'],
  'jimeng-drama': ['image', 'video'],
  workbuddy: ['image', 'video'],
  qoder: ['image', 'video'],
  codex: ['image'],
  antigravity: ['image'],
} as const;

export function isJimeng(id: string): id is 'jimeng-canvas' | 'jimeng-drama' {
  return id === 'jimeng-canvas' || id === 'jimeng-drama';
}

export function supportsNativeMedia(agent: string, kind: MediaKind) {
  if (!Object.prototype.hasOwnProperty.call(nativeMedia, agent)) return false;
  const kinds: readonly MediaKind[] = nativeMedia[agent as keyof typeof nativeMedia];
  return kinds.includes(kind);
}

export function mediaTool(name: string): MediaAction | undefined {
  if (typeof name !== 'string') return;
  switch (name.toLowerCase()) {
    case 'imagegen':
    case 'imagegeneration': return 'image';
    case 'videogen': return 'video';
    case 'videogenretrieve': return 'retrieve';
  }
}

export function hasMediaAttachments(text: string) {
  // Also recognize a missing prompt, CRLF and a truncated/malformed path list.
  return /^\[附件\][ \t]*\r?$/m.test(text);
}

export function mediaCommand(message: string) {
  const match = /^\s*\/(生图|image|视频|生成视频|video|cogview|取回视频)(?=\s|$)/iu.exec(message);
  if (!match) return;
  const command = match[1].toLowerCase();
  const action = command === 'cogview' ? 'cogview' : command === '取回视频' ? 'retrieve'
    : command === 'image' || command === '生图' ? 'image' : 'video';
  const body = message.slice(match[0].length).replace(/\r\n/g, '\n');
  const attachments = splitChatAttachmentPaths(body);
  const prompt = (attachments?.text ?? body).trim();
  return { action, prompt, attached: hasMediaAttachments(body), body: body.trim() } as const;
}
export type MediaCommand = NonNullable<ReturnType<typeof mediaCommand>>;

export function mediaProblem(cmd: MediaCommand, agentId: string, options?: {
  directOnly?: boolean; plan?: boolean; externalModel?: boolean;
}) {
  if (options?.directOnly) return 'media.directOnly';
  if (cmd.action === 'cogview' && cmd.attached) return 'media.textOnly';
  if (cmd.action === 'retrieve') {
    if (cmd.attached || (isJimeng(agentId) ? !!cmd.prompt : agentId !== 'qoder' || !validVideoId(cmd.prompt))) return 'media.invalidTask';
  } else if (!cmd.prompt) return 'media.missingPrompt';
  else if (cmd.action !== 'cogview' && !supportsNativeMedia(agentId, cmd.action)) return 'media.unverified';
  if (cmd.action !== 'cogview' && options?.externalModel) return 'media.external';
  if (cmd.action !== 'cogview' && options?.plan) return 'media.plan';
}

export function nativeMediaPrompt(cmd: MediaCommand) {
  if (cmd.action === 'retrieve') {
    return `仅调用一次 VideoGenRetrieve 查询已有任务，video_id 为 ${cmd.prompt}。不要生成、重试或取消任务。返回状态，已完成时请给出下载后的本地文件路径。`;
  }
  const kind = cmd.action === 'image' ? '图片' : '视频';
  return `请使用当前 Agent 自带的${kind}生成工具，优先用免费或已有订阅额度。只提交一次。不要购买额度、改用外部付费服务或调用其他 API。需要额外付费、工具不可用或无法使用所附参考文件时请停下说明。完成后请给出本地文件路径，异步提交后请保留任务编号。\n\n${cmd.body}`;
}

function validVideoId(value: string) {
  return /^video_[a-zA-Z0-9_-]{1,120}$/.test(value);
}

// Only native tool results are authoritative. Local runner shutdown, assistant
// prose and expiring download URLs are not evidence of a failed or new job.
export function qoderVideoEvent(tool: ToolBlock) {
  const action = mediaTool(tool.name);
  if (action !== 'video' && action !== 'retrieve') return;
  const output = tool.output ?? '';
  const id = /(?:^|submitted!\s+)Video ID:\s*(video_[\w-]+)\s*$/im.exec(output)?.[1];
  const requested = tool.input?.video_id;
  if (action === 'retrieve' && typeof requested === 'string' && validVideoId(requested)) {
    if (tool.status === 'running' || tool.status === 'pending') return { id: requested, state: 'checking' } as const;
    if (tool.status !== 'completed' || tool.isError || (id && requested !== id)) return { id: requested, state: 'retry' } as const;
    if (/^Video generation completed!/im.test(output)) return { id: requested, state: 'completed' } as const;
    if (/^Video (?:generation failed|task status:\s*failed)/im.test(output)) return { id: requested, state: 'failed' } as const;
    return { id: requested, state: 'pending' } as const;
  }
  if (action === 'video' && id && validVideoId(id) && tool.status === 'completed' &&
      !tool.isError && /^Video generation submitted!/im.test(output)) return { id, state: 'pending' } as const;
}

export type VideoTask = NonNullable<ReturnType<typeof qoderVideoEvent>>;

/** Derive progress from persisted tool blocks too, even after a reload. */
export function qoderVideoTasks(messages: readonly {
  id: string; role: string; agentId?: string | null; author_agent_id?: string | null;
  blocks?: readonly Block[] | string | null;
}[]) {
  const tasks = new Map<string, VideoTask & { messageId: string }>();
  for (const message of messages) {
    if (message.role !== 'assistant' || (message.agentId ?? message.author_agent_id) !== 'qoder') continue;
    let blocks = message.blocks;
    if (typeof blocks === 'string') {
      if (!/videogen/i.test(blocks)) continue;
      try { blocks = JSON.parse(blocks); } catch { continue; }
    }
    if (!Array.isArray(blocks)) continue;
    for (const block of blocks) {
      if (block?.type !== 'tool') continue;
      const event = qoderVideoEvent(block);
      if (!event || (!tasks.has(event.id) && mediaTool(block.name) !== 'video')) continue;
      tasks.set(event.id, { ...event, messageId: message.id });
    }
  }
  return tasks;
}
