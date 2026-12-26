export interface PreviewTab {
  id: string;
  title: string;
  url: string;
}

export type TabAction = 'new' | 'select' | 'close' | 'link';
export const PREVIEW_TAB_LIMIT = 12;
export const STREAM_TAB_LIMIT = 5;

export interface StreamState {
  tab: string;
  tabs: Pick<PreviewTab, 'id' | 'title'>[];
  path: string;
}

export interface PreviewFrame {
  jpeg: Uint8Array;
  click?: { x: number; y: number };
  shortcut?: string;
}
