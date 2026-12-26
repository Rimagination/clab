import { isStandaloneGreeting } from './greeting.js';

export function isGroupAvailabilityQuestion(text: string): boolean {
  const prompt = text.trim();
  if (!prompt || prompt.length > 160 || prompt.includes('\n')) return false;
  return /(?:为什么|为何|为啥|怎么|是否|还能|能否|能用吗|可用吗|在线吗|连得上吗|好用吗|\bwhy\b|\bis\b|\bcan\b)/iu.test(prompt)
    && /(?:不可用|不能用|用不了|无法使用|可用|在线|离线|掉线|不通|连不上|连得上|连接失败|无法连接|超时|未就绪|未安装|未登录|available|offline|online|connect|respond|timed? out)/iu.test(prompt)
    && !/^(?:请)?(?:修复|修改|实现|写一个|分析代码|fix\b|implement\b)/iu.test(prompt);
}

export function groupAvailabilityTarget<T extends { id: string; name: string }>(text: string, members: T[]): T | undefined {
  if (!isGroupAvailabilityQuestion(text)) return undefined;
  const matches = members.flatMap(member => [member.id, member.name].flatMap(name => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return escaped && new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`, 'iu').test(text) ? [{ member, length: name.length }] : [];
  })).sort((a, b) => b.length - a.length);
  const best = matches[0];
  return best && !matches.some(match => match.length === best.length && match.member.id !== best.member.id) ? best.member : undefined;
}

export function continuesGroupWork(text: string): boolean {
  return /^(?:(?:请|帮我)\s*)?(?:继续|接着|沿用|按刚才|上个任务|这个任务|continue\b|carry on\b|resume\b)/iu.test(text.trim());
}

export function isGroupSmallTalk(text: string): boolean {
  return isStandaloneGreeting(text) || isGroupAvailabilityQuestion(text)
    || /^(?:好(?:的)?|收到|明白了?|知道了|谢谢(?:你们?)?|辛苦了|ok(?:ay)?|thanks|thank you)[\s!?！？。~～]*$/iu.test(text.trim());
}
