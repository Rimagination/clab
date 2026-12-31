/**
 * 主控助理与执行会话之间的「调用方（parent）」委派关系。
 *
 * 记录会话树边（childSessionId -> callerSessionId）及明确派发的任务来源回合，用于：
 *   - `ask_caller` 找到该会话的提问对象；
 *   - 成员级工具面的宿主侧 ACL（只能读写自己的上级与直接下级）；
 *   - 判断一个非主控会话是否该开启受限 `clabTools`。
 *   - 区分普通会话间通信和可由任务树控制的真实委派。
 *
 * 独立 JSON 文件持久化（原子写入），不改 `sessions` 表结构；重启后子会话仍能找回上级。
 */
import fs from 'node:fs';
import path from 'node:path';
import { dataDirPath } from '../paths.js';
import { ASSISTANT_SESSION_ID, isAssistantChat } from '../../shared/assistant-session.js';

const MAX_LINKS = 2000;
const MAX_DEPTH = 32;
/** How many levels of new tasks may be created below the assistant. */
export const MAX_DELEGATION_DEPTH = 3;

let links: Map<string, string> | null = null;
// 发消息也会建立上下级关系，但不能据此接管原有会话。只给明确委派的任务授予
// 任务树操作资格，值记录派发它的上级回合，用于限制「停止本轮」的联动范围。
const tasks = new Map<string, string | null>();
let warnedSave = false;

function filePath(): string {
  return path.join(dataDirPath, 'assistant-delegations.json');
}

function ensureLoaded(): Map<string, string> {
  if (links) return links;
  links = new Map<string, string>();
  try {
    const raw = fs.readFileSync(filePath(), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const entries = (parsed as { links?: unknown }).links;
      const origins = (parsed as { tasks?: Record<string, unknown> }).tasks;
      if (entries && typeof entries === 'object' && !Array.isArray(entries)) {
        for (const [child, parent] of Object.entries(entries as Record<string, unknown>)) {
          if (links.size >= MAX_LINKS) break;
          if (
            typeof parent === 'string' &&
            child.length > 0 && child.length <= 128 &&
            parent.length > 0 && parent.length <= 128 &&
            child !== parent && !isAssistantChat(child)
          ) {
            links.set(child, parent);
            const origin = origins?.[child];
            if (origin === null || typeof origin === 'string') tasks.set(child, origin);
          }
        }
      }
    }
  } catch {
    // 首次运行没有文件属正常情况
  }
  return links;
}

function save(map: Map<string, string>): void {
  try {
    const target = filePath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ links: Object.fromEntries(map), tasks: Object.fromEntries(tasks) }), 'utf8');
    fs.renameSync(tmp, target);
  } catch (error) {
    if (!warnedSave) {
      warnedSave = true;
      console.warn('[AssistantLinks] 保存委派关系失败:', error instanceof Error ? error.message : error);
    }
  }
}

export function setDelegationLink(childSessionId: string, callerSessionId: string, ownerRunId?: string | null): boolean {
  if (!childSessionId || !callerSessionId) return false;
  if (childSessionId === callerSessionId || isAssistantChat(childSessionId)) return false;
  const map = ensureLoaded();

  // 沿候选上级向上走，若撞见 child 会形成环（A 派生 B 后 B 又派生 A），拒绝写入。
  let cursor: string | undefined = callerSessionId;
  for (let depth = 0; cursor && depth < MAX_DEPTH; depth++) {
    if (cursor === childSessionId) return false;
    cursor = map.get(cursor);
  }
  if (cursor) return false;

  if (!map.has(childSessionId) && map.size >= MAX_LINKS) {
    const oldest = map.keys().next().value;
    if (oldest) { map.delete(oldest); tasks.delete(oldest); }
  }
  map.delete(childSessionId);
  map.set(childSessionId, callerSessionId);
  if (ownerRunId === undefined) tasks.delete(childSessionId);
  else tasks.set(childSessionId, ownerRunId);
  save(map);
  return true;
}

/** 从助理开始查找已派发的任务，按父先子后返回；不把任意会话 ID 当作根。 */
export function assistantTaskIds(): string[] {
  const links = ensureLoaded();
  const children = new Map<string, string[]>();
  for (const id of tasks.keys()) {
    const parent = links.get(id);
    if (!parent) continue;
    const list = children.get(parent) ?? [];
    list.push(id);
    children.set(parent, list);
  }
  const roots = [...children.keys()].filter(isAssistantChat);
  const ids = roots.flatMap(root => children.get(root) ?? []);
  for (const parent of ids) ids.push(...children.get(parent) ?? []);
  return ids;
}

export function childTasksOfRun(parent: string, runId: string): string[] {
  const ids = new Set<string>();
  for (const id of assistantTaskIds()) {
    const caller = parentOf(id)!;
    if (ids.has(caller) || (caller === parent && tasks.get(id) === runId)) ids.add(id);
  }
  return [...ids];
}

export function parentOf(sessionId: string): string | undefined {
  return ensureLoaded().get(sessionId);
}

/** Levels between a session and the assistant. 0 is the assistant, undefined means it is not below it. */
export function delegationDepth(sessionId: string): number | undefined {
  let cursor: string | undefined = sessionId;
  for (let depth = 0; cursor && depth <= MAX_DEPTH; depth++) {
    if (isAssistantChat(cursor)) return depth;
    cursor = parentOf(cursor);
  }
}

export function controllerOf(sessionId: string): string | undefined {
  let cursor: string | undefined = sessionId;
  for (let n = 0; cursor && n <= MAX_DEPTH; n++) {
    if (isAssistantChat(cursor)) return cursor;
    cursor = parentOf(cursor);
  }
}

export function rootTask(sessionId: string): string | undefined {
  let task: string | undefined;
  let cursor: string | undefined = sessionId;
  for (let depth=0; cursor && depth<MAX_DEPTH && tasks.has(cursor); depth++) {
    task = tasks.get(cursor) || task;
    cursor = parentOf(cursor);
  }
  return task;
}

export function childrenOf(sessionId: string): string[] {
  const result: string[] = [];
  for (const [child, parent] of ensureLoaded()) {
    if (parent === sessionId) result.push(child);
  }
  return result;
}

export function relatedSessionIds(sessionId: string): string[] {
  const ids = new Set<string>([sessionId]);
  const parent = parentOf(sessionId);
  if (parent) ids.add(parent);
  for (const child of childrenOf(sessionId)) ids.add(child);
  return [...ids];
}

/** 非主控会话若属于某条委派链（有上级或有下级），后续回合开启成员级 clabTools。 */
export function isDelegationMember(sessionId: string): boolean {
  const map = ensureLoaded();
  if (map.has(sessionId)) return true;
  for (const parent of map.values()) {
    if (parent === sessionId) return true;
  }
  return false;
}
