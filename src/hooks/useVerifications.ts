/**
 * 验证结果的数据层（A97）。
 *
 * 结果落库在 `verifications` 表，按会话取全部、前端按 `message_id` 分组。
 * 为什么不是「每条消息各拉一次」：一条会话里可能有几十条回答，
 * 那样就是几十个请求；而这张表本身很小（一次验证一行）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';

export type VerifyStatus = 'pass' | 'fail' | 'timeout' | 'error';

export interface VerificationRow {
  id: string;
  session_id: string;
  message_id: string | null;
  command_id: string;
  command: string;
  kind: string;
  label: string | null;
  status: VerifyStatus;
  exit_code: number | null;
  duration_ms: number | null;
  output: string | null;
  output_truncated: number;
  workspace_version?: string | null;
  created_at: string;
}

const emptyRows: VerificationRow[] = [];
const emptyIds = new Set<string>();
const emptyRounds = new Map<string, string>();

export function useVerifications(sessionId: string | null | undefined, pending?: boolean) {
  const [data, setData] = useState<{ sessionId: string; rows: VerificationRow[]; reviewIds: ReadonlySet<string>;
    reviewRounds: ReadonlyMap<string, string> }>();
  const request = useRef<AbortController | undefined>(undefined);
  const requestedSession = useRef<string | null | undefined>(undefined);

  const refresh = useCallback(async () => {
    if (!sessionId) return;
    requestedSession.current = sessionId;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    try {
      const res = await api.get(`/api/verify/results?sessionId=${encodeURIComponent(sessionId)}`, { signal: controller.signal });
      if (!res.ok) return;
      const result = (await res.json()) as { verifications?: VerificationRow[]; reviewableMessageIds?: string[];
        reviewRounds?: { id: string; roundId: string }[] };
      if (!controller.signal.aborted) setData({ sessionId, rows: result.verifications ?? emptyRows,
        reviewIds: new Set(result.reviewableMessageIds),
        reviewRounds: new Map(result.reviewRounds?.map(({ id, roundId }) => [id, roundId])) });
    } catch {
      // 拿不到就保持现状：验证结果不是主链路，不该因为它让聊天页报错
    }
  }, [sessionId]);

  useEffect(() => {
    if (!pending || requestedSession.current !== sessionId) void refresh();
  }, [pending, refresh, sessionId]);
  useEffect(() => () => {
    requestedSession.current = undefined;
    request.current?.abort();
  }, [sessionId]);

  return { rows: data?.sessionId === sessionId ? data?.rows ?? emptyRows : emptyRows,
    reviewRounds: data?.sessionId === sessionId ? data?.reviewRounds ?? emptyRounds : emptyRounds,
    reviewIds: data?.sessionId === sessionId ? data?.reviewIds ?? emptyIds : emptyIds, refresh };
}
