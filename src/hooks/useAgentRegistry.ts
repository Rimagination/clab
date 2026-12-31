import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ComingSoonAgent, RegisteredAgent } from '../types';
import { createSingleProbeRunner } from '../agentProbe';
import { api } from '../api';

/**
 * Agent 注册表 hook。
 *
 * 数据来自后端 /api/agents。后端在进程内缓存探测结果（TTL 5 分钟），
 * 挂载时读取缓存，通讯录的「刷新列表」可强制刷新。安装 Agent 后只刷新对应条目。
 */
export function useAgentRegistry(contactsOpen = false) {
  const [agents, setAgents] = useState<RegisteredAgent[]>([]);
  /**
   * 用户从列表移除的内置 Agent。
   *
   * 与 agents 同源但**分开保存**：它们不出现在通讯录、新建会话等任何正常
   * 消费方里，只给「获取 Agent」弹窗的「已从列表移除」分组用。
   */
  const [hiddenAgents, setHiddenAgents] = useState<RegisteredAgent[]>([]);
  const [loading, setLoading] = useState(false);
  const [probing, setProbing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /**
   * A210「即将接入」占位清单。**与 agents 完全隔离的独立 state**：
   * 它不参与 grouped / readyCount / getAgent / 轮询判定，因此不可能被
   * 当成可选 Agent，也不可能被画出一个装不上的安装按钮。
   */
  const [comingSoon, setComingSoon] = useState<ComingSoonAgent[]>([]);
  /** 避免 StrictMode 下重复请求 */
  const fetchedRef = useRef(false);
  const rosterVersion = useRef(0);
  const pendingDiscovery = useRef(0);

  const readRoster = useCallback(async (discover: boolean) => {
    const version = ++rosterVersion.current;
    if (discover) pendingDiscovery.current++;
    else setLoading(true);
    setError(null);
    try {
      const res = await api.get(discover ? '/api/agents?discover=1' : '/api/agents');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (version !== rosterVersion.current) return;
      setAgents(Array.isArray(data.agents) ? data.agents : []);
      setHiddenAgents(Array.isArray(data.hiddenAgents) ? data.hiddenAgents : []);
      setComingSoon(Array.isArray(data.comingSoon) ? data.comingSoon : []);
    } catch (err) {
      if (!discover && version === rosterVersion.current) setError((err as Error).message || '获取 Agent 列表失败');
    } finally {
      if (discover) pendingDiscovery.current--;
      if (version === rosterVersion.current) setLoading(false);
    }
  }, []);
  const load = useCallback(() => readRoster(false), [readRoster]);

  useEffect(() => {
    const refresh = () => { void load(); };
    window.addEventListener('clab:agent-runtime-settled', refresh);
    return () => window.removeEventListener('clab:agent-runtime-settled', refresh);
  }, [load]);

  const rememberAgent = useCallback((agent: RegisteredAgent) => {
    ++rosterVersion.current;
    const hidden = hiddenAgents.some(entry => entry.id === agent.id);
    const update = hidden ? setHiddenAgents : setAgents;
    update(previous => previous.some(entry => entry.id === agent.id)
      ? previous.map(entry => entry.id === agent.id ? { ...entry, ...agent } : entry)
      : [...previous, agent]);
    setLoading(false);
  }, [hiddenAgents]);

  /**
   * 单 Agent 探测协调器。
   *
   * `onSuccess` 只改一个条目（按 agentId 精确匹配），因此其他 Agent 的
   * 状态、探测时间戳、顺序全部原样保留 —— 这是「单探测隔离性」的 UI 侧保证。
   */
  const singleProbeRunner = useMemo(
    () =>
      createSingleProbeRunner({
        onSuccess: (agentId, data) => {
          setAgents(prev =>
            prev.map(agent => (agent.id === agentId ? { ...agent, ...(data.health ?? { status: data.status }) } : agent))
          );
        },
      }),
    []
  );

  /** 只重新探测指定的一个 Agent（同一 Agent 并发点击复用同一个请求） */
  const probeOne = useCallback(
    (agentId: string) => singleProbeRunner(agentId),
    [singleProbeRunner]
  );

  /** 强制重新探测（会真的去跑 ACP 握手 / 鉴权，耗时约 20 秒） */
  const probe = useCallback(async (): Promise<RegisteredAgent[] | undefined> => {
    setProbing(true);
    setError(null);
    try {
      const res = await api.post('/api/agents/probe');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const refreshed = Array.isArray(data.agents) ? data.agents : [];
      ++rosterVersion.current;
      setAgents(refreshed);
      setHiddenAgents(Array.isArray(data.hiddenAgents) ? data.hiddenAgents : []);
      setComingSoon(Array.isArray(data.comingSoon) ? data.comingSoon : []);
      return refreshed;
    } catch (err) {
      setError((err as Error).message || '探测失败');
    } finally {
      setProbing(false);
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (fetchedRef.current) return;
    fetchedRef.current = true;
    void load();
  }, [load]);

  /**
   * 探测在后端是**后台**跑的（ACP 握手 20 秒以上，不能把首次请求挂住），
   * 所以第一次拉到的状态可能还是 unknown。这里轮询补齐，避免通讯录一直
   * 停在「未探测」——那会让用户以为所有 Agent 都没接上。
   */
  const pollCount = useRef(0);
  useEffect(() => {
    const hasUnknown = agents.some(a => a.status.availability === 'unknown' && !a.status.onDemand);
    // P1：canary「检测中」同样驱动轮询——SDK 冷启动预算 120s，给足 50 拍（约 2.5 分钟）
    const hasChecking = agents.some(a => a.status.lastCanary?.state === 'checking');
    if (!hasUnknown && !hasChecking) {
      pollCount.current = 0;
      return;
    }
    if (pollCount.current >= (hasUnknown ? 20 : 50)) return;
    const poll = () => {
      // ACP 握手可能超过 3 秒。此时轮询会读到旧缓存，并让更新的发现结果因版本号失效。
      if (pendingDiscovery.current) {
        timer = window.setTimeout(poll, 3000);
        return;
      }
      pollCount.current += 1;
      void load();
    };
    let timer = window.setTimeout(poll, 3000);
    return () => window.clearTimeout(timer);
  }, [agents, load]);

  /**
   * 把内置 Agent 移出 / 放回列表。
   *
   * 成功后必须重拉名册：隐藏状态是服务端下发的分区结果，本地直接挪数组
   * 会和「已移除」分组各存一份，容易漏同步。失败返回 false，由调用方提示。
   */
  const hideAgent = useCallback(
    async (agentId: string): Promise<boolean> => {
      try {
        const res = await api.post(`/api/agents/${encodeURIComponent(agentId)}/hide`);
        if (!res.ok) return false;
        await load();
        return true;
      } catch {
        return false;
      }
    },
    [load]
  );

  const showAgent = useCallback(
    async (agentId: string): Promise<boolean> => {
      try {
        const res = await api.post(`/api/agents/${encodeURIComponent(agentId)}/show`);
        if (!res.ok) return false;
        await load();
        return true;
      } catch {
        return false;
      }
    },
    [load]
  );

  const getAgent = useCallback(
    (id: string | undefined) =>
      id ? agents.find(a => a.id === id) ?? hiddenAgents.find(a => a.id === id) : undefined,
    [agents, hiddenAgents]
  );

  // 打开通讯录或回到窗口时立即检查。合并 focus 和 visibilitychange，
  // 服务端只复检新装的助手和本地程序、登录或模型配置有变化的空闲助手。
  useEffect(() => {
    let pending: number | undefined;
    const onVisible = () => {
      window.clearTimeout(pending);
      if (!document.hidden) pending = window.setTimeout(() => void readRoster(true), 180);
    };
    if (contactsOpen) onVisible();
    const timer = window.setInterval(onVisible, 60_000);
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(pending);
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [readRoster, contactsOpen]);

  /** 按状态分组，供通讯录展示 */
  const grouped = useMemo(() => {
    const ready: RegisteredAgent[] = [];
    const actionNeeded: RegisteredAgent[] = [];
    const unavailable: RegisteredAgent[] = [];
    for (const a of agents) {
      const s = a.status.availability;
      if (s === 'ready') ready.push(a);
      // unreachable 也归入「待处理」：它已安装、凭据也可能齐全，
      // 用户要做的动作是查网络/代理 —— 属于「可处理」，不是「本机没这个东西」
      else if (s === 'needs-auth' || s === 'needs-setup' || s === 'unreachable') {
        actionNeeded.push(a);
      } else unavailable.push(a);
    }
    return { ready, actionNeeded, unavailable };
  }, [agents]);

  const readyCount = grouped.ready.length;

  return {
    agents,
    hiddenAgents,
    comingSoon,
    grouped,
    readyCount,
    loading,
    probing,
    error,
    load,
    probe,
    probeOne,
    hideAgent,
    showAgent,
    getAgent,
    rememberAgent,
  };
}

export type AgentRegistry = ReturnType<typeof useAgentRegistry>;
