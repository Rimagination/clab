export type AssistantModel = { agentId: string; model?: string };
export type AssistantModelOption = AssistantModel & { label: string };
export type AssistantModelSettings = {
  default: AssistantModelOption;
  current?: AssistantModelOption;
  followsDefault: boolean;
  options: AssistantModelOption[];
};

export type WechatConnection = {
  state: 'disconnected' | 'connected' | 'reconnecting' | 'expired' | 'unavailable';
  sessionId?: string;
  sessionTitle?: string;
  target?: 'assistant';
  busy?: boolean;
  replyFailed?: boolean;
};

export type WechatLogin = {
  id: string;
  state: 'loading' | 'waiting' | 'scanned' | 'pin' | 'connected' | 'expired' | 'error';
  qr?: string;
  error?: string;
};
