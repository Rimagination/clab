import type { Block } from '../shared/blocks.js';
import { toolPathOf } from '../shared/trace.js';
import { evidenceRelativePath, isWriteBlock } from './file-evidence.js';
import { readTurnChange, turnFiles } from './turn-files.js';

type Action = 'write' | 'create' | 'delete';
type Target = { name: string; action: Action };

export const FILE_WORK_PROMPT = [
  'If you change files, check the saved result against the request yourself. Use available tools within the existing permissions and fix any omissions in scope before replying.',
  'Fold the outcome and any remaining limitation into your answer in one plain sentence. Do not ask the user to run routine checks or list process statistics.',
  'Only ask for a specific missing input, permission or decision you actually need. Do not claim checks you could not perform.',
].join(' ');

// Keep the suggestion local. Only repeat a short filename already in the user's own request.
export function fileRecoveryPrompt(request: string, issue: string) {
  const name = /「([\p{L}\p{N}_.-]{1,24})」/u.exec(issue)?.[1];
  const file = name && request.includes(name) ? name : undefined;
  const zh = /[\u4e00-\u9fff]/.test(request);
  if (/无法|不在当前工作区/.test(issue)) {
    return zh ? '先对照原要求检查现有文件，说明哪些结果能确认' :
      'Compare the files with the original request and tell me what you can confirm.';
  }
  return zh ? `先检查${file ? ' ' + file + ' ' : '目标文件'}的现状，按原要求补齐遗漏` :
    `Check ${file ?? 'the target files'} first, then finish only what is missing from my original request.`;
}

const fileOperation = /修改|改好|改成|改为|改了|更改|更新|(?<!可)编辑|写入|保存|追加|替换|新增|新建|创建|删除|移除|\b(?:modif(?:y|ied)|edit(?:ed)?|updat(?:e|ed)|writ(?:e|ten)|wrote|sav(?:e|ed)|append(?:ed)?|creat(?:e|ed)|delet(?:e|ed))\b/i;
const editCompleted = /已(?:经)?.{0,32}(?:修改|更改|编辑|改|更新|写入|保存|追加|替换|创建|新建|删除|移除)|完毕|完成|改好|改了|写好了|写入了|更新了|修改了|\b(?:done|completed|modified|edited|updated|written|wrote|saved|appended|created|deleted)\b/i;
const noClaim = /(?:没有|还没|没改|无需|不用|不必|未能|并未|尚未|没有必要|不需要|未|不要|无法|计划|准备|建议|打算|将会|我会).{0,12}(?:改|写|更新|编辑|创建|保存|删除|追加)|(?:修改|更新|写入|保存|创建|删除)失败|未完成|上轮|上一轮|此前|之前已|并没有|没有变动|没有变化|没有改动|不会修改|\b(?:did not|not|never|no changes|unable to|will|would|could|previously)\b/i;
const pathMention = /(?:[A-Za-z]:)?[\\/]?(?:[\w.-]+[\\/])*[\w.-]+\.[a-z][a-z0-9]{0,11}(?!\w)/gi;

function namesIn(line: string) {
  const names: string[] = [];
  // Prefer explicit quoting for paths with spaces and Chinese names.
  const rest = line.replace(/\[[^\]\n]*\]\(([^)\n]+)\)/g, '「$1」').replace(/[\x60“「"]([^\x60”」"\n]{1,300})[\x60”」"]/g, (match, name: string) => {
    if (!/\.[a-z][a-z0-9]{0,11}$/i.test(name) || /[:=]/.test(name.slice(2))) return match;
    names.push(name);
    return ' ';
  });
  for (const word of rest.split(/[\s,，、：()（）]+/)) {
    if (word.length > 320) continue;
    const bare = word.replace(/^.*?(?:修改|改了|新建|编辑|保存|追加|更新|删除|写入|把|将|在|向|创建)(?:过|好|了)?/, '');
    if (/^[\u4e00-\u9fff][\w\u4e00-\u9fff.-]*\.[a-z][a-z0-9]{0,11}$/i.test(bare)) names.push(bare);
    else names.push(...word.match(pathMention) ?? []);
  }
  return names;
}

function fileStatements(text: string) {
  return text.slice(-16000).replace(/\x60{3}[\s\S]*?\x60{3}/g, '').replace(/https?:\/\/\S+/g, '')
    .split(/[。；！\n;!]/).filter(line => !noClaim.test(line));
}

function fileTargets(line: string): Target[] {
  const operation = fileOperation.exec(line);
  if (!operation) return [];
  const verb = operation[0];
  const rest = line.slice(operation.index + verb.length);
  const subject = /(?:读取|查看|参考|根据|基于|\bread\b|\bfrom\b)/i.test(line.slice(0, operation.index)) && namesIn(rest).length
    ? rest : line;
  const action = /删除|移除|\bdeleted?\b/i.test(verb) && !/行|字段|内容|段落|注释|代码|\b(?:from|line|field)\b/i.test(rest) ? 'delete' :
    /新建|创建|\bcreated?\b/i.test(verb) && !/函数|变量|字段|段落/.test(rest) ? 'create' : 'write';
  return namesIn(subject).map(name => ({ name, action }));
}

// A quoted, literal edit has a stronger test than a changed path alone.
function expectedText(line: string) {
  return /(?:改成|改为|替换为|写入|追加(?:一行)?|append|replace .{1,120} with)\s*[\x60“「"]([^\x60”」"\n]{1,300})[\x60”」"]/i.exec(line)?.[1];
}

// Match only against the current round's trusted snapshot. Never open an
// agent-supplied path, follow a link or accept a previous round's change.
export function fileAcceptanceIssue(session: string, round: string, request: string, blocks: readonly Block[], pausedPaths: string[]) {
  const last = blocks.findLast(b => b.type === 'text' && b.text.trim().length > 0);
  if (last?.type !== 'text') return;
  const replies = fileStatements(last.text).filter(line => editCompleted.test(line) && !/[?？]/.test(line));
  if (!replies.length) return;

  const instructions = fileStatements(request).filter(line => fileOperation.test(line) && !/如何|怎么|是否|能否|示例|举例|\bhow to\b/i.test(line));
  const asked = instructions.flatMap(fileTargets);
  const reported = replies.filter(line => fileOperation.test(line)).flatMap(fileTargets);
  const fileClaim = replies.some(line => fileOperation.test(line) && /文件|文档|\bfiles?\b/i.test(line));
  const tools: Target[] = [];
  for (const block of blocks) {
    if (!isWriteBlock(block) || block.isError || block.status !== 'completed') continue;
    const name = toolPathOf(block.input);
    if (name) tools.push({ name, action: 'write' });
    if (Array.isArray(block.input?.changes)) {
      for (const change of block.input.changes) {
        if (typeof change?.path === 'string') tools.push({ name: change.path, action: change.kind === 'delete' ? 'delete' : 'write' });
      }
    }
  }
  const requested = asked.length ? asked : reported.length ? reported : tools;
  if (!requested.length && !fileClaim && !(pausedPaths.length === 1 && instructions.length && replies.some(line => fileOperation.test(line)))) return;
  if (!requested.length && pausedPaths.length === 1) requested.push({ name: pausedPaths[0], action: 'write' });

  const review = turnFiles(session, round);
  if (!review.root || !['ready', 'partial'].includes(review.status)) {
    return review.status === 'overlap' ? '其他任务也在修改这个目录，暂时无法确认哪些改动来自这项任务。' : '无法读取文件的前后版本，暂时无法确认改动是否已保存。';
  }
  const changes = review.changes.filter(c => !c.revertedAt);
  if (!requested.length) return changes.length ? undefined : '工作目录中没有文件改动，任务尚未完成。';
  const key = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
  const byPath = new Map(changes.map(c => [key(c.path), c]));
  const expected = asked.length === 1 && instructions.length === 1 ? expectedText(instructions[0]) : undefined;
  for (const { name, action } of requested) {
    const rel = evidenceRelativePath(name, review.root);
    if (!rel) return '目标不在当前工作区内，无法核实文件改动。';
    const change = byPath.get(key(rel));
    const label = rel.slice(0, 160);
    if (!change) return '没有检测到「' + label + '」的改动，任务尚未完成。';
    if (action === 'delete' ? change.kind !== 'deleted' : change.kind === 'deleted' || (action === 'create' && change.kind !== 'added')) {
      return '「' + label + '」的实际变更与要求不符。';
    }
    if (expected && expected !== name && action !== 'delete') {
      const detail = readTurnChange(session, change.id);
      if (!detail?.after?.includes(expected)) return '「' + label + '」已改动，但未找到要求写入的内容。';
      if (/追加|append/i.test(instructions[0]) &&
          detail.after.split(expected).length <= (detail.before ?? '').split(expected).length) {
        return '「' + label + '」中没有新增要求追加的内容。';
      }
    }
  }
}
