import { mediaTool } from '../../shared/media';
import type { ToolBlock } from '../../shared/blocks';
import { baseName, toolPathOf } from '../../shared/trace';
import type { MessageKey, useTranslation } from '../i18n';
import { commandBody } from './rows';

type Translate = ReturnType<typeof useTranslation>['t'];

const FILE_VERBS: Record<string, MessageKey> = {
  read: 'chat.trace.verb.read', readfile: 'chat.trace.verb.read', read_file: 'chat.trace.verb.read',
  edit: 'chat.trace.verb.edit', editfile: 'chat.trace.verb.edit', multiedit: 'chat.trace.verb.edit',
  str_replace_editor: 'chat.trace.verb.edit', apply_patch: 'chat.trace.verb.edit',
  write: 'chat.trace.verb.write', writefile: 'chat.trace.verb.write', create_file: 'chat.trace.verb.write',
  delete: 'chat.trace.verb.delete', deletefile: 'chat.trace.verb.delete',
};
const TOOL_VERBS: Record<string, MessageKey> = {
  websearch: 'chat.trace.verb.search', search: 'chat.trace.verb.search', grep: 'chat.trace.verb.search',
  glob: 'chat.trace.verb.search', webfetch: 'chat.trace.verb.fetch', skill: 'chat.trace.verb.skill',
  listdir: 'chat.trace.verb.view', ls: 'chat.trace.verb.view',
};

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function shortTarget(value: string) {
  const line = value.replace(/\s+/g, ' ').trim();
  return line.length > 30 ? line.slice(0, 29) + '…' : line;
}

const COMMAND_PREFIXES = [
  /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+[\w:.-]+|test|build|install|lint|dev)(?=\s|$)/i,
  /^git\s+(?:diff|status|log|show|fetch|pull|branch|add|commit|push)(?=\s|$)/i,
  /^(?:npx\s+)?(?:pytest|vitest|jest|tsc|eslint)(?=\s|$)/i,
  /^(?:cargo|go)\s+(?:test|check|build|run)(?=\s|$)/i,
  /^(?:node|python3?|tsx)\s+[\w./\\-]+\.(?:py|[cm]?[jt]s)(?=\s|$)/i,
];

/** Keep launchers and command arguments out of the collapsed activity line. */
export function liveToolLabel(block: ToolBlock, t: Translate): string {
  const media = mediaTool(block.name);
  if (media) return t(`chat.status.${media}`);
  const description = text(block.input?.description).replace(/\s+/g, ' ');
  if (description) return description;
  const command = text(block.input?.command ?? block.input?.cmd);
  if (command) {
    const body = commandBody(command).trim();
    // Only show recognizable command prefixes. Full commands remain in the step detail.
    for (const pattern of COMMAND_PREFIXES) {
      const prefix = pattern.exec(body);
      if (prefix) return t('chat.flow.runningCommand', { command: prefix[0] });
    }
  }
  return t('chat.flow.currentStep', { step: describeToolStep(block, command, t) });
}

function describeCommand(command: string, t: Translate): string {
  const script = commandBody(command).replace(/^['"]|['"]$/g, '').trim();
  const operation = (label: MessageKey, target: string) =>
    t('chat.flow.stepTarget', { action: t(label), target: shortTarget(target) });
  if (/^Get-ChildItem\s+Env:/i.test(script)) return t('chat.flow.step.environment');
  if (/(?:^|[;={\r\n])\s*Get-ChildItem\b/i.test(script) || /^(ls|dir)(\s|$)/i.test(script)) {
    if (/\bsessions?\b/i.test(script)) {
      return t(/\s-Filter\b/i.test(script) ? 'chat.flow.step.findSessionLog' : 'chat.flow.step.listSessions');
    }
    return t('chat.flow.step.listFiles');
  }
  if (/^(Get-Content|cat|type)(\s|$)/i.test(script)) {
    const path = /\s(?:'([^']+)'|"([^"]+)")/.exec(script);
    return path ? operation('chat.trace.verb.read', baseName(path[1] ?? path[2])) : t('chat.flow.step.readFile');
  }
  if (/^(rg|grep|findstr)(\s|$)/i.test(script)) {
    if (/\s--files(\s|$)/.test(script)) {
      const glob = /\s(?:-g|--glob)\s+(?:'([^']+)'|"([^"]+)"|(\S+))/.exec(script);
      return glob ? operation('chat.flow.step.findFiles', glob[1] ?? glob[2] ?? glob[3]) : t('chat.flow.step.findFiles');
    }
    if (/kb\\?\.sqlite|知识库|knowledge/i.test(script)) return t('chat.flow.step.findKnowledge');
    if (/dataDir|chat\\?\.db/i.test(script)) return t('chat.flow.step.findDatabase');
    return t('chat.flow.step.searchCode');
  }
  if (/\bsqlite3\b/i.test(script) && /\bexecute\s*\(/i.test(script)) {
    if (/\bpragma\b|\bsqlite_master\b/i.test(script)) return t('chat.flow.step.databaseSchema');
    if (/\bselect\b/i.test(script)) {
      if (/\bfrom\s+messages\b/i.test(script)) return t('chat.flow.step.readMessages');
      if (/kb\.sqlite/i.test(script)) return t('chat.flow.step.readKnowledge');
      return t('chat.flow.step.queryDatabase');
    }
  }
  if (/^git\s+status\b/i.test(script)) return t('chat.flow.step.gitStatus');
  if (/^git\s+diff\b/i.test(script)) return t('chat.flow.step.gitDiff');
  if (/^git\s+log\b/i.test(script)) return t('chat.flow.step.gitLog');
  if (/^(npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|^(pytest|vitest|jest)\b/i.test(script)) return t('chat.flow.step.test');
  if (/^(npm|pnpm|yarn|bun)\s+(?:run\s+)?build\b/i.test(script)) return t('chat.flow.step.build');
  const program = /^[\w.-]+/.exec(script)?.[0];
  return program ? operation('chat.trace.verb.run', program) : t('chat.flow.step.runScript');
}

export function describeToolStep(block: ToolBlock, command: string, t: Translate): string {
  const media = mediaTool(block.name);
  if (media) return t(`chat.trace.verb.${media}`);
  const input = block.input;
  const description = text(input?.description).replace(/\s+/g, ' ');
  if (description) return description;
  if (command) return describeCommand(command, t);
  const name = block.name?.toLowerCase() ?? '';
  const path = toolPathOf(input);
  const action = t(FILE_VERBS[name] ?? TOOL_VERBS[name] ?? 'chat.trace.verb.call');
  let target = path ? baseName(path) : text(input?.skill);
  if (!target && input?.url) {
    try { target = new URL(text(input.url)).hostname; } catch { /* Show only the tool name. */ }
  }
  const label = target || block.name;
  return label ? t('chat.flow.stepTarget', { action, target: shortTarget(label) }) : action;
}
