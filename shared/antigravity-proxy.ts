export const ANTIGRAVITY_PROXY_API = '/api/agents/antigravity/network-proxy';

export interface AntigravityProxySettings {
  mode: 'auto' | 'direct' | 'custom';
  address: string;
  bypass: string;
}

export const DEFAULT_ANTIGRAVITY_PROXY: Readonly<AntigravityProxySettings> = {
  mode: 'auto', address: '', bypass: '',
};

export type AntigravityProxyTestResult = 'connected' | 'proxy-unreachable' | 'google-unreachable' | 'test-unavailable';
