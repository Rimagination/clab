import type { CloseChoice, ClosePrompt } from '../../shared/close-behavior';
import type { MonitorMode, MonitorState, StartupMode, MonitorPreferences } from '../../shared/desktop-monitor';

interface DesktopMonitor {
  assistant?(suggestion: boolean, waiting: boolean): void;
  fold?(): void;
  get(): Promise<boolean>;
  set(enabled: boolean): Promise<boolean>;
  preferences(patch?: Partial<MonitorPreferences>): Promise<MonitorPreferences | null>;
  onClosePrompt?(listener: (prompt: ClosePrompt | null) => void): () => void;
  respondToClose?(id: string, action: CloseChoice | 'shown'): void;
  startupMode(): Promise<StartupMode | null>;
  setStartupMode(mode: StartupMode): Promise<StartupMode | null>;
  createShortcut?: () => Promise<boolean>;
  subscribe(callback: (enabled: boolean) => void): () => void;
}

interface MonitorBridge {
  subscribe(callback: (state: MonitorState) => void): () => void;
  layout(mode: MonitorMode, height: number): void;
  open(sessionId?: string): void;
  disable(): void;
  dragStart(): void;
  dragMove(): void;
  dragEnd(): void;
}

const host = globalThis as typeof globalThis & {
  clab?: { desktopMonitor?: DesktopMonitor };
  clabMonitor?: MonitorBridge;
};
export const desktopMonitor = host.clab?.desktopMonitor;
export const monitorBridge = host.clabMonitor;
