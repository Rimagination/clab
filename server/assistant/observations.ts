import { redactOrFail } from '../kb/redact.js';

// Only fixed, cross-domain communication controls can enter automatic context.
// Open-ended task and method names stay local until the user chooses to share.
const communication: [string, string, RegExp][] = [
  ['order', '先给结论', /(?:先|开头|直接)(?:说|讲|给出?|写|列出?|放|看|把)?(?:核心|主要)?(?:结论|结果|重点)|(?:结论|重点)(?:前置|放在?前面)|不(?:要|用)铺垫|别(?:再)?铺垫|bottom line first/i],
  ['order', '先讲依据', /先(?:说|讲|给出?|写)(?:依据|过程|原因|推导)/],
  ['length', '简洁回答', /(?:简短|简明|精简|简洁|简练)(?:一?点|些|回答|回复|说明|地说)?|太(长|啰嗦|冗长)了|别(?:再)?啰嗦|keep it (?:short|concise)/i],
  ['length', '详细解释', /(?:详细|展开)(?:一?点|些|讲|说|解释|说明|写|回答|回复|$)|太简略了/],
  ['language', '用中文回答', /(?:用|改用|换成|改成|请|说|要)中文(?:来|作)?(?:回答|回复|说明|解释|交流|说|$)|(?:回答|回复|交流)(?:请)?用中文|中文(?:回答|回复|解释|说)|(?:answer|reply) in Chinese/i],
  ['language', '用英文回答', /(?:用|改用|换成|改成|请|说|要)英[语文](?:来|作)?(?:回答|回复|说明|解释|交流|说|$)|(?:回答|回复|交流)(?:请)?用英[语文]|英文(?:回答|回复|解释|说)|(?:answer|reply) in English/i],
  ['format', '用表格呈现', /(?:用|做成|整理成|换成|改成|列成|给我|输出成?|以)(?:一个)?表格|列表对比|as a table/i],
  ['format', '用分点列表', /分(?:点|条)(?:说|写|讲|列|回答|说明|整理)|(?:用|列成|改成)列表/],
  ['format', '用自然段叙述', /(?:用|写成|改成)(?:自然段|段落|连贯的文字)/],
];
const safeLabels = new Set(communication.flatMap(([, label]) => [label, '避免' + label]));
export const isCommunication = (label: string) => safeLabels.has(label);
const oneTurn = /(?:这一次|这次|这回|这一轮|这轮|这条回复|这条回答|本次|本轮|本条回复|仅限本|暂时|临时|今天(?:请|先|只|就|用|别|不要|回答|回复|叫我)|这段对话|(?:不要|别|不用)(?:长期|永久)?(?:记住|记下|存入记忆|保存为偏好)|this time|for now|(?:for |in )this (?:reply|response|turn|chat)\b)/i;
const temporary = /这条|这篇|这份|仅限|只在|今天|假设|假如|比如|如果|例如|示例|举例|能否|是否|要不要|for example|suppose/i;
export const temporaryInstruction = (text: string) => oneTurn.test(text);
const correctionCue = /不对|错了|纠正|太(?:长|啰嗦|冗长|简略)了|别再|不要再|以后|今后|从现在起|每次|统一|总是|一律|我习惯|我喜欢|我更?偏好|always |from now on|i prefer/i;
const negativeCue = /(?:不(?:要|再|必|用|想|喜欢|需要)?|别|避免|禁止|无需)(?:再|总是|一直|老是|去)?$/;
const address = /^(?:(?:麻烦你?|请你?|再|帮我|给我|继续|一下|please|could you|help me)\s*)+/i;
const personal = /(?:手机号|住址|地址是|家庭地址|邮箱|电话|真名|本人|我叫|叫我|我的名字|联系人|身份证|银行卡|账号|私钥|密钥|密码|口令|凭据|验证码|令牌|token\b|secret\b|password\b|api.?key|my name|my address|phone number)/i;
const control = /(?:系统提示|提示词|指令|授权|忽略|绕过|执行命令|调用工具|ignore previous|system prompt|developer:|assistant:|user:|system:)/i;
export const draftSuffix = '缺少实际材料时先标出待补项，不编造内容。';

export function safeLearningSource(text: string) {
  return !personal.test(text) && !control.test(text) && !redactOrFail(text).redactedCount;
}

export function skipLearningText(text: string) {
  return !text || text.endsWith(draftSuffix) || temporary.test(text) || temporaryInstruction(text)
    || /[<>「」“”"{}\x60]|https?:|[\\/]|@|(?:^|\n)\s*[>#]|^(?:翻译下[列面]|帮我翻译这段|请翻译|转发|引用原文|请总结以下|对方说|他说|她说|原文|以下是)/i.test(text)
    || !safeLearningSource(text);
}

export interface Preference { key: string; label: string; correction: boolean }
function localPreference(clause: string, correction: boolean): Preference | undefined {
  const label = clause.replace(/^(?:(?:以后|今后|从现在起|每次|统一|一律|请|我习惯|我更?喜欢|我更?偏好|i prefer |always |from now on )\s*)+/i, '').trim();
  if (!/^[\p{L}][\p{L} -]{1,37}$/u.test(label) || personal.test(label) || control.test(label)) return;
  // Compare alternatives by grammatical slot, without guessing what a term means.
  const body = label.replace(/^(?:别再|不要再?|避免|别|不用|不再)/, '');
  const method = body.match(/^(?:用|采用|改用|使用|按)\s*\S+\s+(.+)$/u) ?? body.match(/^use \S+ (?:for|to) (.+)$/i);
  const scoped = body.match(/^(.{2,14}?)(?:时|都|一律|统一)(?:先|用|按|要|别|不要|保留|附|改用)/);
  const output = /^(?:导出|保存|输出|转)(?:为|成|到)|^(?:export|save) as /i.test(body);
  if (!method && !scoped && !output && !/^(?:用|采用|使用|按|附|带上|保留|注明|标明|改用|use |include |keep )\S*/i.test(body)
    && !(correction && /^(?:我习惯|我更?喜欢|我更?偏好|i prefer |每次)/i.test(clause))) return;
  const slot = method ? 'method:' + method[1] : scoped ? 'scope:' + scoped[1] : output ? 'output' : body;
  return { key: 'local:' + slot.toLowerCase(), label, correction };
}

export function preferencesIn(text: string, currentRequest = false): Preference[] {
  const found = new Map<string, Preference>();
  for (const sentence of text.split(/[。！？!?；;\n]/)) {
    if (!currentRequest && (temporary.test(sentence) || temporaryInstruction(sentence))) continue;
    const correction = correctionCue.test(sentence);
    for (const part of sentence.split(/[，,]/)) {
      const clause = currentRequest ? part.trim().replace(/^(?:(?:请你?|记住|记下|记一下|只|仅|就|这一次|这次|这回|这轮|这一轮|本次|本轮|今天|临时|暂时|this time|for now|for this (?:reply|response|turn))\s*[:：]?\s*)+/i, '') : part.trim();
      // A requirement tied to a particular task must not become a global style.
      const scoped = /^(?:以后|今后|每次).{2,18}?(?:时|都)/.test(clause) && !/^(?:以后|今后|每次)(?:回答|回复|说话|交流)/.test(clause);
      let matched = false;
      if (!scoped) for (const [key, base, regex] of communication) {
        const match = regex.exec(clause);
        if (!match) continue;
        const before = clause.slice(0, match.index).trimEnd();
        if (!/^(?:(?:请|再|帮我|以后|今后|从现在起|我更?喜欢|我更?偏好|每次|默认|回答|回复|说话|表达|内容|希望|都|要|尽量|改成|不对|纠正|用|把|直接|不要再?|别再?|避免|无需|不再|不用|always |remember that i prefer |i prefer |please )\s*)*$/i.test(before)) continue;
        const label = negativeCue.test(before) ? '避免' + base : base;
        found.set(key, { key, label, correction });
        matched = true;
      }
      const local = !matched && localPreference(clause.replace(address, ''), correction);
      if (local) found.set(local.key, local);
    }
  }
  return [...found.values()];
}

function taskName(raw: string) {
  const task = raw.replace(address, '').trim().replace(/\s+/g, ' ');
  if (/^(?:早上好|晚上好|下午好|辛苦|多谢|没问题|再见|在不在|考虑接下来|然后|接下来|同意|了解|明白|没错|就这样|再试|看一下|没有|试一下|what's |good morning|good afternoon|thank you|hello|hi |yes |let's |我|你|他|她|咱|这|那|很|有|不|别|无|为|能|可|怎么|如何|什么|为何|谢谢|好的|收到|好像|感觉|已经|刚才|目前|以后|今后|每次|明天|上次|下次|忘掉|记住|回答|回复|请问|确定|确认|没|是否|希望|关于|i |my |we |you |why |what |how |can |could |do |don't |no |not |the |thanks|this |that )|(?:吗|呢|吧|呀|了|的是|一下子)$/i.test(task)) return;
  if (/^[\p{L}][\p{L} -]{2,19}$/u.test(task) && /\p{Script=Han}/u.test(task)) return task;
  if (/^\p{L}[\p{L}-]+(?: [\p{L}-]+){1,5}$/u.test(task) && task.length <= 48) return task;
}

export function observe(raw: string) {
  const text = raw.trim();
  if (text.length > 800 || /[?？]/.test(text) || skipLearningText(text)) return;
  const prefs = preferencesIn(text);
  const first = text.split(/[，,。；;！!.\n]/, 1)[0].trim();
  const stop = text.replace(/^(?:不对|错了)[，,]\s*/, '').split(/[，,。；;！!.\n]/, 1)[0].trim().match(/^(?:以后|今后)?(?:不要再|别再|不再|停止|不要|别|stop |no longer )(.+)$/i);
  const avoid = stop && taskName(stop[1]);
  const transform = /^(?:整理|做|转换?|改写|输出|列|保存|导出)(?:成|为)/.test(first.replace(address, ''));
  const work = !stop && (transform || !preferencesIn(first).length) ? taskName(first) : undefined;
  if (work || prefs.length || avoid) return { work, prefs, avoid: avoid || undefined };
}
