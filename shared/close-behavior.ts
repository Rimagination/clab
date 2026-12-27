// Older clients may still send these values. They never authorize closing the window.
export type CloseBehavior = 'quit' | 'tray' | 'ask' | 'bar' | 'icon';
export function isCloseBehavior(value: unknown): value is CloseBehavior {
  return value === 'bar' || value === 'icon' || value === 'quit' || value === 'tray' || value === 'ask';
}

export type CloseChoice = 'float' | 'tray' | 'quit' | 'cancel';
export interface ClosePrompt {
  id: string;
  title: string;
  detail: string;
  choices: { action: CloseChoice; label: string; hint?: string }[];
}
