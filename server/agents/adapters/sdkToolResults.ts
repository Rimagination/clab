import path from 'node:path';
import type { ArtifactBlock, Block } from '../../../shared/blocks.js';
import { chatImageFile, localImageReferences } from '../../../shared/markdown-image.js';
import { chatVideoFile, chatVideoLink, chatVideoMime } from '../../../shared/chat-video.js';
import { imageMimeOf } from '../../fs.js';

type SdkGeneratedMedia = ArtifactBlock & { uri: string };

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function sdkToolResults(message: unknown): Record<string, unknown>[] {
  const outer = record(message);
  if (outer?.type === 'tool_result') return [outer];
  if (outer?.type !== 'user') return [];
  const blocks = record(outer.message)?.content;
  if (!Array.isArray(blocks)) return [];
  return blocks.flatMap(block => {
    const result = record(block);
    return result?.type === 'tool_result' ? [result] : [];
  });
}

function mediaResult(value: unknown): Record<string, unknown> | undefined {
  const result = record(value);
  if (result?.status === 'completed' &&
      (result.type === 'image_gen_tool_result' || result.type === 'video_gen_tool_result')) return result;
}

export function sdkGeneratedMedia(result: Record<string, unknown>, toolId: string): SdkGeneratedMedia[] {
  if (result.is_error) return [];
  let payload = mediaResult(record(result._meta)?.rawResponse);
  if (!payload && Array.isArray(result.content)) {
    for (const entry of result.content) {
      if (entry?.type !== 'text' || typeof entry.text !== 'string' || !entry.text.trimStart().startsWith('{')) continue;
      try { payload = mediaResult(JSON.parse(entry.text)); } catch { continue; }
      if (payload) break;
    }
  }
  const video = payload?.type === 'video_gen_tool_result';
  const files = video ? payload?.videos : payload?.images;
  if (!Array.isArray(files)) return [];
  return files.flatMap((entry, index) => {
    const uri = record(entry)?.localPath;
    if (typeof uri !== 'string' || uri.length > 2048) return [];
    const file = video ? chatVideoFile(uri) : chatImageFile(uri);
    const mediaType = file && (video ? chatVideoMime(file) : imageMimeOf(file));
    if (!file || !mediaType) return [];
    const id = `sdk-${video ? 'video' : 'image'}-${toolId}-${index}`;
    return [{ type: 'artifact', id, name: path.basename(file), mediaType, uri }];
  });
}

function mediaKey(uri: string): string | undefined {
  const file = chatImageFile(uri) ?? chatVideoFile(uri);
  return process.platform === 'win32' ? file?.toLowerCase() : file;
}

export function unlinkedSdkMedia(media: Iterable<SdkGeneratedMedia>, content: string): SdkGeneratedMedia[] {
  const seen = new Set<string>();
  for (const line of content.split('\n')) {
    for (const { source } of localImageReferences(line)) {
      const key = mediaKey(source);
      if (key) seen.add(key);
    }
    const video = chatVideoLink(line);
    const key = video && mediaKey(video.source);
    if (key) seen.add(key);
  }
  return [...media].filter(item => {
    const key = mediaKey(item.uri);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function restoreSdkMedia(blocks: unknown, content: string): unknown {
  if (!Array.isArray(blocks)) return blocks;
  const saved = blocks as Block[];
  const media = saved.flatMap(block => block?.type === 'raw' && Array.isArray(block.entries)
    ? block.entries.flatMap(entry => entry?.channel === 'sdk:user' && !entry.truncated
      ? sdkToolResults(entry.payload).flatMap(result => typeof result.tool_use_id === 'string'
        ? sdkGeneratedMedia(result, result.tool_use_id)
        : [])
      : [])
    : []);
  if (!media.length) return blocks;
  const existing = new Set(saved.flatMap(block => block?.type === 'artifact' && block.uri ? [mediaKey(block.uri)] : []));
  const missing = unlinkedSdkMedia(media.filter(item => !existing.has(mediaKey(item.uri))), content);
  return missing.length ? [...blocks, ...missing] : blocks;
}
