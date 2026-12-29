/**
 * 过程流图标映射（2026-11-22，参考页 §4 图标表）。
 *
 * 规则：图标只表达**形状**（类型），颜色只表达**状态**（完成灰 / 运行中品牌 /
 * 失败红 / 等待确认琥珀）。所以这里只做「类型 → 图标」的纯函数，颜色由
 * CSS 的 `.pf-step.is-*` / `.pf-panel-row.is-*` 控制。
 *
 * 没有专用图标的工具使用通用插件图标。
 */
import { mediaTool } from '../../shared/media';
import {
  SquareEqual,
  FileText,
  Search,
  Globe,
  Pencil,
  FilePlus,
  SquareTerminal,
  Bot,
  Plug,
  ShieldAlert,
  MessageSquare,
  Image,
  Video,
  type LucideIcon,
} from 'lucide-react';

export const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set(['bash', 'shell', 'execute', 'exec_command', 'run_command', 'powershell']);

/**
 * @param kind     thinking = 思考，tool = 工具
 * @param toolName 小写工具名
 */
export function flowIcon(kind: 'thinking' | 'tool', toolName: string): LucideIcon {
  if (kind === 'thinking') return SquareEqual;
  const n = toolName;
  if (n === 'task') return Bot;
  if (n === 'read' || n === 'readfile' || n === 'read_file') return FileText;
  if (n === 'grep' || n === 'glob' || n === 'search') return Search;
  if (n === 'websearch' || n === 'webfetch') return Globe;
  if (n === 'edit' || n === 'editfile' || n === 'multiedit' || n === 'str_replace_editor') return Pencil;
  if (n === 'write' || n === 'writefile' || n === 'create_file') return FilePlus;
  if (SHELL_TOOL_NAMES.has(n)) return SquareTerminal;
  const media = mediaTool(n);
  if (media) return media === 'image' ? Image : Video;
  if (/permission|approval|authoriz/i.test(n)) return ShieldAlert;
  return Plug;
}

/** 是否「等待确认」（权限类工具）：图标用盾牌 + 琥珀色 */
export function isWaitingTool(kind: 'thinking' | 'tool', toolName: string): boolean {
  return kind === 'tool' && /permission|approval|authoriz/i.test(toolName);
}

export { MessageSquare };
