export const PROXY_AGENT_IDS = ['antigravity', 'muse-code'] as const;
export type ProxyAgentId = typeof PROXY_AGENT_IDS[number];

export function supportsAgentProxy(id: string): id is ProxyAgentId {
  return PROXY_AGENT_IDS.some(agentId => agentId === id);
}

export function agentProxyApi(id: ProxyAgentId) {
  return `/api/agents/${id}/network-proxy`;
}

export interface AgentProxySettings {
  mode: 'auto' | 'direct' | 'custom';
  address: string;
  bypass: string;
}

export const DEFAULT_AGENT_PROXY: Readonly<AgentProxySettings> = {
  mode: 'auto', address: '', bypass: '',
};

export type AgentProxyTestResult = 'connected' | 'proxy-unreachable' | 'google-unreachable'
  | 'meta-login-unreachable' | 'meta-portal-unreachable' | 'meta-api-unreachable'
  | 'meta-access-denied' | 'meta-region-unavailable' | 'test-unavailable';
