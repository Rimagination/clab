import { isGroupSmallTalk } from './group-intent.js';

export type AutoMode = 'solo' | 'leader' | 'discussion' | 'review' | 'broadcast';
export type WritingPlan = 'question' | 'review-writing' | 'perspective' | 'paper';
export interface GroupDecision {
  mode: AutoMode; reason: string; writing?: WritingPlan;
  uncertain?: boolean; skill?: 'search' | 'code' | 'write'; single?: boolean;
  followUp?: 'capability' | 'lookup' | 'brief';
  lookupOnline?: boolean;
}

// Don't infer a request from examples, source documents or code.
export function instructionText(source: string) {
  return source.normalize('NFKC')
    .replace(/^\s*>[^\n]*|^\x60{3}[^\n]*\n[\s\S]*?(?:^\x60{3}[^\n]*$|(?![\s\S]))|\x60[^\x60\n]*\x60|“[^”\n]*”|「[^」\n]*」|"[^"\n]*"/gm,' ')
    .split(/\n(?:原文|资料|材料|附件|参考内容|稿件|source|material)\s*:/i,1)[0].trim().slice(0,4000);
}
// One-turn overrides require an explicit instruction, not an example in a document.
export function requestedGroupMethod(source:string) {
  const task = instructionText(source);
  const match = task.match(/^(?:这次|这轮|本轮)?[，,\s]*(?:请|让大家|大家|你们)?(?:用|按|来一场|采用|进行|切换到|改成|改用|以)?(正反(?:方)?辩论|顺序接力|按顺序接力|跨厂商复核|独立作答|各自作答|自由讨论)(?:模式|方式)?(?=$|[\s,:。！!，]|来|一下|核对|分析|处理|检查|审查)/u);
  if (!match || /^(?:\s*[,，:]?\s*)(?:怎么|如何|是什么|是什么意思|有何|为什么|是否)/u.test(task.slice(match[0].length))) return;
  switch (match[1]) {
    case '正反辩论': case '正反方辩论': return 'debate';
    case '按顺序接力': case '顺序接力': return 'relay';
    case '跨厂商复核': return 'ai-cross';
    case '独立作答': case '各自作答': return 'broadcast';
    case '自由讨论': return 'discussion';
  }
}
export function wantsSingle(text: string) {
  return /(?:不用|无需|不要|不必|别|不想|不需要|禁止|停止|取消|不再)(?:再|你们|大家|让大家|进行|启动|多人|团队|一起|任何)*(?:分工|讨论|协作|并行|分头|合作|组队|评审|其他人|找其他|叫其他|团队|多人)|只(?:用|要|需|让|由)?(?:你|一个?人|一位成员|一个成员|一个\s*agent)(?:自己|来|就|单独|回答|回复|处理)|你(?:自己|独自|单独|一个人)(?:来|处理|回答|回复|完成|做)|单人(?:回答|回复|处理|完成)|\b(?:no (?:teamwork|collaboration|delegation)|(?:don't|do not|never) (?:delegate|split|involve|discuss)|(?:answer|do it|work) (?:alone|yourself)|solo only)\b/iu.test(text);
}
export function onlyMember(text:string, members:{id:string;name:string}[]): string | undefined {
  const t=instructionText(text);
  const matches=members.filter(m=>[m.id,m.name].some(n=>{
    const name=n.trim().replace(/[.*+?^$()|[\]{}\\]/g,'\\$&');
    return name && new RegExp('(?:^|[，,。!?！？\\s])(?:请|这次|本次|这轮|本轮|就)*(?:(?:只|仅)(?:请|需要|需|要|让|由|用)?|(?:only|just)\\s+)\\s*'+name+'(?![\\w-])(?:\\s*(?:来|单独|自己|一个人|负责|做|说|回|答|处理|看|分析|写|发言|[，,。!?！？]|$)|\\s+\\w+)', 'iu').test(t);
  }));
  return matches.length===1 ? matches[0].id : undefined;
}

const genres: [WritingPlan,RegExp][] = [
  ['perspective',/观点(?:性)?(?:文|文章|论文|稿)|研究评论|学术评论|评论(?:文|稿|文章)|立场(?:文|稿)|\b(?:position paper|commentary|opinion piece|perspective article)\b/i],
  ['review-writing',/综述|文献回顾|文献梳理|研究进展|\b(?:(?:systematic|literature|scoping|narrative) review|review article)\b/i],
  ['paper',/研究(?:性|型)?(?:文章|论文|短文)|原始论文|学术论文|研究稿|实证论文|论文(?:初稿|全文)|\b(?:research paper|empirical article|manuscript)\b/i],
  ['question',/科学问题|研究假(?:说|设)|竞争性解释|\b(?:scientific question|competing hypotheses)\b/i],
];
const stages = [
  /检索|查找|搜集|收集|调查|调研|查阅|\b(?:research|collect|search)\b/i,
  /分析|比较|归纳|整理|对比|总结|设计|评估|\b(?:analy[sz]e|compare|design|summari[sz]e)\b/i,
  /实现|开发|修改|重构|构建|搭建|修复|编程|\b(?:implement|build|fix|refactor)\b/i,
  /验证|测试|检查|验收|复核|核对|复算|\b(?:verify|test|validate|check)\b/i,
  /输出|交付|导出|提交|报告|绘制|图表|文档|方案|\b(?:report|export|deliver|charts?|documentation)\b/i,
];

// Route explicit follow-ups from the current user only. A capability question
// does not authorize a search, and an ordinary question can still invite debate.
export function discussionFollowUp(text: string): GroupDecision | undefined {
  const t = instructionText(text);
  if (!t || t.length > 240 || /质询|反方|辩论|探讨|讨论|各抒己见|大家怎么看|你们觉得|不同观点|\b(?:brainstorm|discuss|debate)\b/i.test(t)) return;
  const multi = /分工|分头|并行|协作|分别|各自|每人|每位|每个成员|逐一|\beach\b/i.test(t);
  if (!multi) {
    const inquiry = /^(?:请问[, ]*)?(?:那么?|所以)?(?:你们?|大家|咱们|我们|这个群|谁|有人|有谁)?(?:现在|目前|到底|还|都)?(?:是否)?(?:可以|能不能|能否|能|有权限|支持)(?:直接|实际|自己|一起)?(?:帮我)?(?:去|来)?(?:上网|联网)?(?:调查|核实|核查|检索|搜索|搜|查|调研|执行|验证|看图|读图|上网|联网|访问网络|调用工具|查资料)(?:一下|下|这件事|这个)?(?:了吗|吗|么|嘛|呢|不)?[?!。.\s]*$/u;
    if (inquiry.test(t) || /^can you(?: all)? (?:investigate|look (?:it|this) up|search|browse|verify|check)(?: (?:that|it|this|the web))?\s*\??$/i.test(t))
      return {mode:'solo', followUp:'capability', reason:'由一位成员说明当前可用操作'};
    if (t.length <= 80 && /^(?:简单说|一句话|用一句话|总结一下|什么意思|为什么\??$|进展如何|有结果了吗|查到什么了|刚才谁|说清楚点|展开说说|再解释一下|怎么做\??$|简要说明|what does that mean|any updates?\b)/i.test(t))
      return {mode:'solo', followUp:'brief', reason:'由一位成员简答追问'};
  }
  if (/不要|不必|不用|不需要|禁止|别|无需|先不|只(?:问|想知道|解释|说)|不联网|不调用|离线|怎么|如何|有没有办法|为什么|是否应该|要不要|(?:do not|don't|without|offline|how to)\b/iu.test(t)) return;
  if (multi) {
    if (/^(?:请|麻烦|那就)?(?:你们|大家|各位)?(?:分头|分工|并行|协作|分别|各自)(?:去|帮我|联网)?(?:调查|调研|查证|核实|检索|搜集|查一下)/.test(t))
      return {mode:'leader',reason:'按本轮要求分工查证'};
    return;
  }
  const request = t.replace(/^(?:那就|现在|接下来|继续|直接|请|麻烦|你们?|大家|可以帮我|能不能帮我|帮我|帮忙|去|先|马上|开始|着手|进行|上网|联网|网上|在线|再|给我|[, !])+/u, '');
  const lookup = /^(?:调查|调研|搜一下|搜搜|搜索|搜集|检索|查查|查一下|查下|查找|查证|核查|核实|查阅|查一查|验证一下)(?!方案|方法|思路|设计|报告|结果|是什么)/.test(request)
    || (request !== t && /^查(?:吧|一查|清楚|一遍|[!。.]|$)/.test(request))
    || /^(?:please )?(?:investigate|look up|search for|verify online)\b/i.test(request);
  if (!lookup) return;
  // A topic like “无法联网的原因” does not request an online lookup.
  const lookupOnline = /联网|上网|网上|在线/.test(t.slice(0, t.length - request.length)) || /^(?:please )?verify online\b/i.test(request);
  return {mode:'solo',followUp:'lookup',skill:'search',lookupOnline,reason:'由一位成员按当前权限查证并提供来源'};
}

export function decideGroup(text:string, hasPlan=false): GroupDecision {
  const t=instructionText(text);
  if (!t || isGroupSmallTalk(t) || wantsSingle(t))
    return {mode:'solo',single:true,reason:'按本轮要求由一位成员回复'};
  const question = /是什么|怎么写|怎样写|如何写|怎么(?:用|做|分工)|有什么区别|区别是什么|什么意思|如何(?:撰写|分工)|的定义|要不要分工|为什么要分工|需要分工吗|如何组织|what is |how (?:do i|to) /i.test(t);
  const create = /撰写|编写|写(?:一|份|篇|好|出|作|点|综述|研究|论文|评论|观点|学术)|拟(?:写|一份)|起草|帮我写|请写|生成|整理(?:成|一)|完成|制作|出一篇|做(?:个|一|份)|\b(?:write|compose|prepare|draft|produce)\b/i.test(t)
    && !/(?:怎么|如何|怎样|不(?:要|用|需要))(?:去|来)?(?:写|撰写|起草|完成)/.test(t);
  const split = /(?:请|帮我|麻烦|需要|一起|你们|大家|安排|可以|^)(?:来|进行|一起)?(?:分工|分头|协作|合作|共同完成|并行|接力)|分别(?:负责|处理|检查|核对|实现|审阅|找)|各自(?:负责|处理|检查|核对|审阅)|\b(?:divide|split) (?:up )?(?:the )?(?:work|task)\b|\bwork in parallel\b|\beach (?:agent|member)\b/i.test(t);
  if (/(?:各自|独立|每人|分别)(?:给|回复|回答|提交|出|完成)(?:一份|一个|一次)?(?:完整)?(?:方案|答案|建议|$)|多方案对比|\bindependent (?:answers|solutions)\b/i.test(t))
    return {mode:'broadcast',reason:'分别提交完整方案供比较'};
  if (/独立评审|独立审阅|(?:分别|交叉|多[位人]|大家|帮我|请|^)(?:来|进行)?(?:评审|审阅|审稿|审校|检查(?:这篇|这份|一下这篇))|\b(?:peer review|review this (?:paper|manuscript))\b/i.test(t) && !create && !split)
    return {mode:'review',reason:'独立检查原稿的事实、结构与语言'};
  const writing=genres.find(([,re])=>re.test(t))?.[0];
  if (writing && (create || writing==='question' && /探讨|分析|研究设计|比较|讨论|检验|提出|设计|investigate/i.test(t)))
    return {mode:'leader',writing,reason:'按研究目标匹配工作方案'};
  if (/(?:大家|你们|各位)(?:各自|都|分别|一起|来|都来)?(?:怎么|如何|觉得|认为|讨论|谈谈|来说|说说|有何|有什么)|各抒己见|集思广益|头脑风暴|(?:一起|来|请|互相|相互|展开|进行|自由|深入|多角度)(?:讨论|辩论|探讨|质疑|质询)|讨论一下|讨论下|不同(?:的)?(?:立场|意见|角度|看法)|正反(?:方|双方)(?:辩论|讨论)|\b(?:brainstorm|debate|discuss together|what do you (?:all|guys) think|challenge each other)\b/i.test(t))
    return {mode:'discussion',reason:'比较多位成员的观点并相互质询'};
  if (split) return {mode:'leader',reason:'明确要求分工'};
  if (!create && !question && !/^(?:请|帮我)?(?:简述|简单说|用一句话|直接回答)/.test(t) &&
      /(?:是否|是不是|真的会).{0,12}(?:过时|取代|淘汰|仍有必要|值得推广)|\bis .{1,50} (?:obsolete|outdated)\b/i.test(t))
    return {mode:'discussion',reason:'对有争议的问题比较不同观点和依据'};
  const complexity=stages.filter(re=>re.test(t)).length;
  if ((question || /^(?:请|帮我)?(?:解释|介绍|定义|简述|简单说|用一句话|告诉我|你是谁|回报身份|explain |define )/i.test(t)) && !create)
    return {mode:'solo',reason:'简短问答由协调人直接回复'};
  if (hasPlan) return {mode:'leader',reason:'沿用本群已采用的分工'};
  if (complexity>=2 || /(?:开发|构建|实现|搭建)(?:一个|一套|完整的?|一款)|从零开始|逐项解决|端到端|深度调研|完整方案/i.test(t))
    return {mode:'leader',reason:'任务包含多个环节，需要分配工作并核对交付'};
  const skill = /搜索|检索|查一下|帮我查|搜一下|联网|search for/i.test(t) ? 'search'
    : /代码|函数|脚本|编程|报错|debug|bug\b/i.test(t) ? 'code'
    : /润色|改写|翻译|polish|rewrite/i.test(t) ? 'write' : undefined;
  return {mode:'solo',skill,uncertain:!skill && (t.length>=18 || complexity>0 || create),
    reason:skill?'按成员能力匹配本轮请求':'由协调人直接答复'};
}
