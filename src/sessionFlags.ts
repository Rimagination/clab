/** 本机偏好和手动未读标记。真实未读由服务端按回复记账。 */
import { useSyncExternalStore } from 'react';

const KEY = 'clab:sessionFlags';

export interface SessionFlags {
  /** 手动标记未读（打开会话即清除） */
  unread?: boolean;
  /** 我在本群的昵称（群聊设置里改；空 = 用不着，不显示） */
  nickname?: string;
  /** 群聊备注：自己给这个群写的一行说明 */
  remark?: string;
  /**
   * 群头像（A115）：头像预设 id，空 = 用「多人群」图标兜底。
   *
   * 为什么和 nickname / remark 一样只存本地：这三项都是「我这台机器上
   * 这个群长什么样」，不是群本身的数据（群的数据是成员与编排模式，
   * 它们在服务端）。落库要给 sessions 表加一列 + 迁移 + PATCH 接口，
   * 收益只是「换台机器也记得」—— 单机桌面应用上没有这个场景。
   * 真要多端同步的那天，把它挪进 sessions 表即可，前端只改读写处。
   */
  avatar?: string;
  /**
   * 群自定义头像图片（A160 同款覆盖层）：`/api/avatars/<file>` 的 URL，空 = 没上传。
   *
   * 渲染优先级：avatarImage > avatar（预设）> 成员拼贴（GroupAvatar 的默认）。
   * 与 avatar 一样是「我这台机器上这个群长什么样」的本地标记，不落 sessions 表；
   * 图片文件本体走 A160 的 data/avatars/ 仓库，服务端按 sessionId 登记引用、
   * 移除时自动回收无人引用的文件。
   */
  avatarImage?: string;
  /**
   * A225/A244：群聊并行隔离（git worktree），三态：
   *   true = 明确开；false = 明确关（占位，不再被 patch 清掉）；
   *   undefined（字段不存在）= 用户没动过 → 请求里不发这个字段，
   *   服务端走自动策略（并行模式 + git 仓库 → 开）。
   * 与同文件其他标记同理：「我这台机器上这个群怎么跑」的偏好，不落 sessions 表。
   */
  groupWorktree?: boolean;
}

type FlagMap = Record<string, SessionFlags>;

function read(): FlagMap {
  try {
    const raw = localStorage.getItem(KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? (parsed as FlagMap) : {};
  } catch {
    // localStorage 被禁用 / 内容损坏：当作没有标记，不要让列表挂掉
    return {};
  }
}

/** 当前快照。每次写入都换一个新对象 —— useSyncExternalStore 靠引用比较 */
let snapshot: FlagMap = read();

const listeners = new Set<() => void>();

function write(next: FlagMap): void {
  snapshot = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* 存不下就算了：本次会话内仍然生效，只是重启后丢 */
  }
}

/** 改一个会话的标记；空值字段会被顺手清掉，避免 localStorage 里堆积空壳 */
function patch(sessionId: string, next: SessionFlags): void {
  const merged: FlagMap = { ...snapshot };
  const flags: SessionFlags = { ...snapshot[sessionId], ...next };
  if (!flags.unread) delete flags.unread;
  if (!flags.nickname) delete flags.nickname;
  if (!flags.remark) delete flags.remark;
  // A115：群头像同理 —— 空串不占位
  if (!flags.avatar) delete flags.avatar;
  // 自定义图片头像同款：空串 = 没上传，不留空壳
  if (!flags.avatarImage) delete flags.avatarImage;
  // A244：groupWorktree 的 false 不再清掉——false 现在是「明确关闭」，
  // 与「没动过」（undefined = 服务端自动策略）是两种语义，必须能存下 false。
  if (flags.groupWorktree === undefined) delete flags.groupWorktree;

  if (Object.keys(flags).length === 0) delete merged[sessionId];
  else merged[sessionId] = flags;

  write(merged);
  // A115（反馈）：「右键菜单改完标记后列表必须立刻重画」这句话只在
  // **右键菜单**那条路上成立 —— `patch()` 原先只写文件、不通知订阅者，
  // 于是会话行点击里的 `setManuallyUnread(id, false)` 是**静默**的：
  // 红点要等下一次无关重渲染才消失（有时一直挂着）。
  // 现在每次写入都通知一次，谁写谁生效，不再依赖「碰巧有个别的 state 变了」。
  for (const fn of listeners) fn();
}

export function subscribeSessionFlags(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const getSnapshot = (): FlagMap => snapshot;

/** 列表组件订阅用 */
export function useSessionFlags(): FlagMap {
  return useSyncExternalStore(subscribeSessionFlags, getSnapshot, getSnapshot);
}

export function isManuallyUnread(sessionId: string): boolean {
  return !!snapshot[sessionId]?.unread;
}

export function groupNickname(sessionId: string): string {
  return snapshot[sessionId]?.nickname ?? '';
}

export function groupRemark(sessionId: string): string {
  return snapshot[sessionId]?.remark ?? '';
}

export function setGroupNickname(sessionId: string, nickname: string): void {
  patch(sessionId, { nickname: nickname.trim() });
}

export function setGroupRemark(sessionId: string, remark: string): void {
  patch(sessionId, { remark: remark.trim() });
}

/** A115：换群头像（群聊设置里改）。空串 = 回到「多人群」图标兜底 */
export function setGroupAvatar(sessionId: string, avatar: string): void {
  patch(sessionId, { avatar: avatar.trim() });
}

/** A115：读群头像预设 id，没有时返回空串（非 Hook，供事件回调里读） */
export function groupAvatar(sessionId: string): string {
  return snapshot[sessionId]?.avatar ?? '';
}

/**
 * A115：同上，但**订阅式** —— 组件用它才能在「换头像」后立刻重画。
 *
 * 为什么不直接 `useSessionFlags()[id]?.avatar`：那个 Hook 返回整张表，
 * 任何一个会话的任何标记变化都会让所有消费者重渲染。这里只订一个键，
 * 语义也更直白（「我要的是这个群的头像」）。
 */
export function useGroupAvatar(sessionId: string | null | undefined): string {
  return useSyncExternalStore(
    subscribeSessionFlags,
    () => (sessionId ? snapshot[sessionId]?.avatar ?? '' : ''),
    () => ''
  );
}

/** 自定义图片头像（URL）。空串 = 没上传；非 Hook，供事件回调里读 */
export function groupAvatarImage(sessionId: string): string {
  return snapshot[sessionId]?.avatarImage ?? '';
}

/** 设置自定义图片头像。空串 = 移除，渲染自动落回下一优先级（预设 / 拼贴） */
export function setGroupAvatarImage(sessionId: string, url: string): void {
  patch(sessionId, { avatarImage: url.trim() });
}

/** 同 useGroupAvatar，但订的是自定义图片这一个键 */
export function useGroupAvatarImage(sessionId: string | null | undefined): string {
  return useSyncExternalStore(
    subscribeSessionFlags,
    () => (sessionId ? snapshot[sessionId]?.avatarImage ?? '' : ''),
    () => ''
  );
}

/**
 * A244：读群并行隔离开关的**三态**（非 Hook，供发请求的事件回调里读）。
 *
 *   true      = 用户明确要开；
 *   false     = 用户明确要关（会原样随请求下发，服务端不启用隔离）；
 *   undefined = 用户没动过开关 → 随请求**不发这个字段**（JSON.stringify 丢弃），
 *               服务端走自动策略（并行模式 + git 仓库 → 开）。
 */
export function groupWorktreeState(sessionId: string | null | undefined): boolean | undefined {
  return sessionId ? snapshot[sessionId]?.groupWorktree : undefined;
}

/** A225：设置群并行隔离开关（A244 起为三态存储：true 开 / false 明确关） */
export function setGroupWorktree(sessionId: string, on: boolean | undefined): void {
  patch(sessionId, { groupWorktree: on });
}

/** A225：订群并行隔离开关（开关按钮用）。A244 起返回三态 */
export function useGroupWorktree(sessionId: string | null | undefined): boolean | undefined {
  return useSyncExternalStore(
    subscribeSessionFlags,
    () => (sessionId ? snapshot[sessionId]?.groupWorktree : undefined),
    () => undefined
  );
}

export function setManuallyUnread(sessionId: string, unread: boolean): void {
  patch(sessionId, { unread });
}
