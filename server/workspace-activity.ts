import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import type { PermissionMode } from '../shared/types.js';
import { clearFileGrants } from './agents/file-grants.js';
import { getSession } from './db.js';
import { runHub, withSessionWork } from './run-hub.js';

// 同一 checkout 的子目录、大小写别名和符号链接共用保护。Git 工作树各有自己的 .git。
export function checkoutKey(directory: string) {
  let root: string;
  try { root = fs.realpathSync.native(directory); }
  catch { root = path.resolve(directory); }
  for (let dir = root; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) { root = dir; break; }
    if (path.dirname(dir) === dir) break;
  }
  return process.platform === 'win32' ? root.toLowerCase() : root;
}

const requests = new Map<symbol, { root: string; sessionId: string }>();
const writing = new Set<string>();
const moving = new Set<string>();

export function workspaceRunning(directory: string, exceptSession?: string) {
  const root = checkoutKey(directory);
  for (const active of requests.values()) {
    if (active.root === root && active.sessionId !== exceptSession) return true;
  }
  // 从 runHub 注册的后台任务可能没有关联 HTTP 请求。
  return runHub.activeRuns().some(run => {
    if (!run.sessionId || run.sessionId === exceptSession) return false;
    const cwd = getSession(run.sessionId)?.cwd;
    return !!cwd && checkoutKey(cwd) === root;
  });
}

// 检查和占用之间不允许 await，合并同时占用来源和目标。所有调用方在 finally 释放。
export function reserveGitWrite(...directories: string[]) {
  const keys = new Set(directories.map(checkoutKey));
  if ([...keys].some(key => writing.has(key) || workspaceRunning(key))) {
    throw new Error('此工作区有会话正在执行任务或修改 Git，请等操作结束后重试。');
  }
  keys.forEach(key => writing.add(key));
  return () => keys.forEach(key => writing.delete(key));
}

export function reserveSessionMove(sessionId: string) {
  if (moving.has(sessionId)) throw new Error('正在为本会话创建工作树。');
  moving.add(sessionId);
  return () => moving.delete(sessionId);
}

export const sessionMoving = (id: string) => moving.has(id);
export const gitWriting = (cwd: string) => writing.has(checkoutKey(cwd));

export function occupyWorkspace(directory: string, sessionId: string) {
  const root = checkoutKey(directory);
  if (writing.has(root)) throw new Error('此工作区正在修改 Git，请稍后再执行。');
  const token = Symbol();
  requests.set(token, { root, sessionId });
  return () => requests.delete(token);
}

// A request may outlive its SSE subscriber or have no member run while queued.
const controllers = new Map<string, AbortController>();
export function stopWorkspaceRequest(id: string): boolean {
  const controller = controllers.get(id);
  if (!controller) return false;
  controller.abort();
  return true;
}

// Track the whole request, including gaps between group members. Only a successful
// permission PATCH can change a live approval. Never replay already issued requests.
interface LiveApproval { sessionId: string; mode?: PermissionMode }
const liveApprovals = new Set<LiveApproval>();

export function updateLiveApprovals(sessionId: string, mode: PermissionMode) {
  clearFileGrants(sessionId);
  for (const approval of liveApprovals) {
    if (approval.sessionId === sessionId) approval.mode = mode;
  }
}

export function withWorkspaceWork(handler: (req: Request, res: Response, controller: AbortController,
  liveApproval: LiveApproval) => Promise<unknown>) {
  return withSessionWork(async (req, res) => {
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : '';
    const bound = sessionId ? getSession(sessionId)?.cwd : undefined;
    const requested = typeof req.body?.cwd === 'string' ? req.body.cwd : '';
    if (moving.has(sessionId) || (bound && requested && path.relative(bound, requested))) {
      return res.status(409).json({ error: '工作目录正在切换或已变更，请刷新会话后再试。' });
    }
    const directory = requested || bound;
    const key = req.body?.controlId;
    if (key !== undefined && (typeof key !== 'string' || !/^[a-f0-9-]{36}$/i.test(key) || controllers.has(key))) {
      return res.status(409).json({ error: '请求编号无效或已在执行' });
    }
    let release: (() => void) | undefined;
    try { if (directory) release = occupyWorkspace(directory, sessionId); }
    catch (error) { return res.status(409).json({ error: (error as Error).message }); }
    const controller = new AbortController();
    const liveApproval = { sessionId };
    liveApprovals.add(liveApproval);
    if (key) controllers.set(key, controller);
    try { return await handler(req, res, controller, liveApproval); }
    finally {
      liveApprovals.delete(liveApproval);
      if (key) controllers.delete(key);
      release?.();
    }
  });
}
