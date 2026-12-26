export const REMOTE_CHAT_PORT = 43112;
export const REMOTE_CHAT_LOCAL_ORIGIN = `http://127.0.0.1:${REMOTE_CHAT_PORT}`;

export interface RemoteChatDevice {
  id: string;
  name: string;
  pairedAt: number;
  expiresAt: number;
  workspace?: RemoteWorkspaceGrant;
  previewPort?: number;
}

export interface RemoteWorkspaceGrant {
  root: string;
  sessionId: string;
  previewPort?: number;
}

export interface RemoteLanInterface {
  name: string;
  address: string;
  prefix: number;
}

export interface RemotePairingLink {
  id: string;
  url: string;
  expiresAt: number;
}

export interface HostedConnectStatus {
  configured: boolean;
  online: boolean;
  origin: string;
  devices: RemoteChatDevice[];
  lastPairing?: { id: string; deviceName: string };
}

export interface RemoteChatStatus {
  enabled: boolean;
  running: boolean;
  origin: string;
  devices: RemoteChatDevice[];
  lastPairing?: { id: string; deviceName: string };
  relay?: { origin: string; online: boolean };
  lan?: { interfaces: RemoteLanInterface[]; address?: string; fingerprint?: string };
}

export interface SshHost {
  id: string;
  name: string;
  destination: string;
  port?: number;
  url?: string;
  managed?: boolean;
  background?: boolean;
  connecting: boolean;
}
