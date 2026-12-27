import type { ClosePrompt } from '../shared/close-behavior.js';

interface CloseContext {
  english: boolean;
  tray: boolean;
  monitor: boolean;
  detached: boolean;
  running: number;
}

// A window close always asks. Only offer destinations from which Clab can be restored.
export function buildClosePrompt(id: string, ctx: CloseContext): ClosePrompt {
  const { english, running, detached } = ctx;
  const text = (zh: string, en: string) => english ? en : zh;
  const status = running > 0 ? text('还有 ' + running + ' 个任务在运行。', running === 1
    ? 'One task is running. ' : running + ' tasks are running. ') : '';
  const choices: ClosePrompt['choices'] = [];
  if (ctx.monitor) choices.push({
    action: 'float', label: text('保留桌面悬浮窗', 'Keep floating monitor'),
    hint: text('悬停在小球上查看进度，点击查看任务', 'Hover over the ball for progress. Click for tasks.'),
  });
  if (ctx.tray) choices.push({
    action: 'tray', label: text('最小化到托盘', 'Minimize to tray'),
    hint: text('隐藏窗口，点击托盘图标返回', 'Hide the window. Click the tray icon to return.'),
  });
  choices.push({ action: 'cancel', label: text('取消', 'Cancel') },
    { action: 'quit', label: text('退出应用', 'Quit Clab') });
  return { id, title: text('关闭 Clab 窗口？', 'Close the Clab window?'), choices,
    detail: status + (detached
      ? text('退出应用后，已提交的任务仍会继续运行。', 'Submitted tasks keep running even if you quit Clab.')
      : text('退出应用会停止正在运行的任务。', 'Quitting Clab stops running tasks.')) };
}
