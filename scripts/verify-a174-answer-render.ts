/**
 * A174 闸门：回答内容分级渲染 + 外链两种打开方式。
 *
 * ## 这一层守的是什么
 *
 * 分级渲染里**真正会出事**的不是「卡片好不好看」，而是三件事：
 *
 *   ① **协议白名单**：答案正文来自模型输出，可以出现任意 URL。`javascript:`
 *      / `data:` 只要漏一个，就是一次脚本注入；主进程 `shell.openExternal`
 *      更是把非 http(s) 直接交给操作系统。所以白名单必须**可穷举地**测。
 *   ② **切分不误伤正文**：切分是行级的，一旦判定过宽，普通句子会被吞进
 *      卡片、或代码块被拆散 —— 用户的「原文」就被改写了。这里用「句中链接
 *      仍是行内」「非命令围栏原样保留」「流式期间未闭合不转卡」三条钉住。
 *   ③ **接线**：图标 / 提示 / 两种打开方式都跨了进程与 shadow 边界，纯函数
 *      测不到，只能静态确认「线确实接上了」。
 *
 * 运行：npx tsx scripts/verify-a174-answer-render.ts
 * （DOM 渲染与浅/深截图在 `scripts/verify-a174.mjs`）
 */
// 必须先于所有 server/** import：把 CLAB_DATA_DIR 指向临时目录，绝不触碰真实 data/
import './lib/temp-data-dir.js';
import fs from 'node:fs';
import path from 'node:path';
import postcss from 'postcss';

import {
  MAX_TABLE_ROWS,
  answerImagePath,
  chartOf,
  countHttpLinks,
  isCitationLabel,
  normalizeAnswerMarkdown,
  parseCodeRefLine,
  parseLinkLine,
  parseNumericCell,
  planAnswer,
  readAnswerDocument,
  sanitizeHttpUrl,
  splitTableRow,
} from '../src/answer/renderPlan.js';
import { normalizePrefs, validatePrefsPatch } from '../server/preferences.js';
import { chatVideoFile } from '../shared/chat-video.js';
import { resourceInfo } from '../src/answer/resources.js';
import { validVideoId } from '../shared/video-preview.js';
import { chatDocumentFile, citesChatDocument } from '../shared/chat-media.js';
import { chatImageFile, citesChatImage } from '../shared/markdown-image.js';

let pass = 0;
let fail = 0;

function ok(cond: unknown, msg: string, detail?: unknown): void {
  if (cond) {
    pass += 1;
    console.log('  ✓', msg);
  } else {
    fail += 1;
    console.log('  ✗', msg, detail === undefined ? '' : `[${String(detail)}]`);
  }
}

function section(title: string): void {
  console.log(`\n[${title}]`);
}

const ROOT = process.cwd();
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');

section('技术回复与引用');
{
  const source = [String.raw`行内 \(x^2\)`, String.raw`\[`, String.raw`\frac{a}{b}`, String.raw`\]`,
    '`\\(literal\\)`', '```text', String.raw`\[keep\]`, '```'].join('\n');
  const output = normalizeAnswerMarkdown(source);
  ok(output.includes('$x^2$') && output.includes('$$\n\\frac{a}{b}\n$$'), '聊天常见 LaTeX 定界符能进入数学渲染');
  ok(output.includes('`\\(literal\\)`') && output.includes('```text\n\\[keep\\]\n```'), '行内代码和围栏中的反斜线保留');
  ok(isCitationLabel('S1') && isCitationLabel('A-aral') && !isCitationLabel('原始数据'), '引用编号与普通链接有独立样式');
}

section('粗体与斜体共用边界');
{
  const journal = '***Heliyon*（Elsevier，2024-06）**';
  const expected = '**_Heliyon_（Elsevier，2024-06）**';
  ok(normalizeAnswerMarkdown('2. ' + journal) === '2. ' + expected, '粗体列表项以斜体期刊名开头');
  ok(normalizeAnswerMarkdown('**另见 *Nature***') === '**另见 _Nature_**', '粗体末尾的斜体');
  ok(normalizeAnswerMarkdown('***标题** 出版*') === '*__标题__ 出版*', '斜体中嵌套粗体');
  ok(normalizeAnswerMarkdown('`' + journal + '` 正文' + journal) === '`' + journal + '` 正文' + expected,
    '同行的行内代码保留原文，仅调整正文');
  for (const literal of [
    '***完整粗斜体***', '***', '2 * 3', '\\' + journal, journal.slice(0, -2),
    '~~~md\n' + journal + '\n~~~', '> ```\n> ' + journal + '\n> ```', '    ' + journal,
    '$' + journal + '$', '$$\n' + journal + '\n$$', '[链接](https://example.com/***abc*def**)',
  ]) ok(normalizeAnswerMarkdown(literal) === literal, '保留原文 ' + JSON.stringify(literal));
}

section('行内代码末尾的反斜杠');
{
  const source = '1. **官方 `A\\` 图标**：说明 `24×24` / `\\`。';
  ok(normalizeAnswerMarkdown(source) === '1. **官方 `A\\ ` 图标**：说明 `24×24` / `\\ `。',
    '只填充行内代码的结束分隔符，保留粗体和普通正文');
  const nested = '代码 ``A\\`B\\``，普通文字 \\`。';
  ok(normalizeAnswerMarkdown(nested) === '代码 ``A\\`B\\ ``，普通文字 \\`。',
    '按相同数量的反引号结束，保留正文转义和代码内部的反引号');
  for (const code of ['~~~md\n' + source + '\n~~~', '> ```md\n> ' + source + '\n> ```', '    ' + source]) {
    ok(normalizeAnswerMarkdown(code) === code, '保留围栏和缩进代码中的 Markdown 源文');
  }
}

section('章节稿：审稿段号、插图及图注');
{
  const input = '[P01] # 一张照片能回答什么\n\n[P02] 正文见 [P01]。\n\n[P03] ![标注示意](../visuals/标注.png)\n\n[P04] *图 4.1 同一张照片。*\n\n```md\n[P05] ![代码](test.png)\n```';
  const manuscript = readAnswerDocument(input);
  const parts = planAnswer(manuscript.text, { figures: true });
  const figure = parts.find(part => part.kind === 'figure');
  ok(manuscript.manuscript && manuscript.text.startsWith('# 一张照片能回答什么'), '章节标题前的审稿段号消失');
  ok(manuscript.text.includes('见 [P01]') && manuscript.text.includes('[P05] ![代码]'), '行内编号与代码原样保留');
  ok(readAnswerDocument('[P01] 优先级说明').text === '[P01] 优先级说明', '单独出现的业务编号保留');
  ok(figure?.caption === '图 4.1 同一张照片。' && parts.length === 3, '独立插图与其图注成组，代码不拆分');
  ok(figure && answerImagePath(figure.source, true) === 'visuals/标注.png', '历史稿件的图件引用按工作区解析');
  ok(answerImagePath('../visuals/%2e%2e/%2e%2e/private.png', true) === null &&
    answerImagePath('C:/private.png', true) === null, '拒绝工作区之外的图片路径');
}


section('文件引用与实际打开使用相同路径');
{
  const encoded = 'file:///d:/%E6%8A%A5%E5%91%8A/100%25%20%E5%AE%8C%E6%88%90.png';
  const raw = 'D:\\报告\\100% 完成.png';
  const body = '[封面](' + encoded + ')，再次查看 ' + '\x60' + raw + '\x60';
  const cards = planAnswer(body, { localFiles: true, imageLinks: true }).flatMap(seg => seg.kind === 'links' ? seg.items : []);
  ok(cards.length === 1 && cards[0].localFile === 'D:/报告/100% 完成.png' && citesChatImage(body, raw),
    '正反斜杠、百分号、盘符和中文转义指向同一个文件');
  ok(chatImageFile('file:///C:/literal%2520name.png') === 'C:/literal%20name.png' &&
    !citesChatImage('![示意](file:///C:/literal%2520name.png)', 'C:/literal%20name.png'),
    '只解码一次，文件名中的字面转义不会误配空格');
  const example = '~~~md title=示例\n![示例](demo.png)\n~~~~\n\x60![示例](demo.png)\x60\n    ![示例](demo.png)';
  ok(!citesChatImage(example, 'demo.png') && citesChatImage(example + '\n![新图](chart 01.png)', 'chart 01.png'),
    '围栏、缩进代码和行内代码中的图片示例不能授权读取，围栏后的图片仍可打开');
  ok(planAnswer('~~~js title=示例\n[示例](test.pdf)\n~~~~', { localFiles: true }).every(s => s.kind === 'md'),
    '带标题的代码围栏保留原文，不生成文件卡');
  ok(citesChatDocument('[文档](./out/a%20b.pdf)', 'out\\a b.pdf') &&
    !citesChatDocument('[文档](./out/a%20b.pdf)', 'other/a b.pdf'), '按完整路径核对文档，不按文件名猜测');
  ok(resourceInfo({ localFile: '图.png', url: '图.png', host: '', label: '图', mediaType: 'audio/wav' }).kind === 'image' &&
    resourceInfo({ localFile: '文档.pdf', url: '文档.pdf', host: '', label: '文档', mediaType: 'audio/wav' }).kind === 'pdf',
    '本地文件类型不受错误的附件媒体类型干扰');
}

section('行内交付文件');
{
  const html = 'file:///D:/work/a%20b/pelican.html';
  const line = '已制作[打开《动画》](' + html + ') · 双击即开。';
  const body = line + '\n[同一份](<D:/work/a b/pelican.html>) 和 [另一份](other/pelican.html)\n截图：[白天](day.png) · [夜晚](night.png)';
  const options = { localFiles: true, imageLinks: true, figures: true };
  const segments = planAnswer(body, options);
  const cards = segments.flatMap(seg => seg.kind === 'links' ? seg.items : []);
  ok(cards.length === 4 && cards[0].url === html && cards[1].localFile === 'other/pelican.html' &&
    cards[2].localFile === 'day.png', '同路径只保留一张卡，同名不同目录和图片分别显示');
  ok(segments[0].kind === 'md' && segments[0].text.includes('打开《动画》') &&
    segments[0].text.includes('双击即开') && !segments[0].text.includes('file:///'), '行内保留原文，文件地址不交给外链路由');
  const sample = '`' + line + '`\n~~~markdown\n' + line + '\n~~~';
  ok(citesChatDocument(body, html) && !citesChatDocument(body, 'pelican.html') && !citesChatDocument(sample, html)
    && planAnswer(sample, options).every(s => s.kind === 'md'), '原始链接精确授权，代码中的文件示例不生成卡片');
  ok(planAnswer(line, { ...options, streaming: true }).every(s => s.kind === 'md') &&
    planAnswer('![预览](day.png)', options)[0].kind === 'figure', '流式不提前打开链接，内嵌图片仍保留预览');
}

{
  const sample = '已生成：pelican-bicycle.html，截图：[白天](day.png) 和 [夜晚](night.png)。\n'
    + '代码 `src/app.ts:42`，也见 [组件](src/app.ts#L8)。音频 test.mp3，视频 [片段](clip.mp4)。';
  const plan = planAnswer(sample, { localFiles: true, imageLinks: true, videos: true });
  const links = plan.flatMap(s => s.kind === 'links' ? s.items : []);
  const body = plan.filter(s => s.kind === 'md').map(s => s.text).join('');
  ok(links.length === 6 && body.includes('[白天](#clab-file-1-png)') && body.includes('[夜晚](#clab-file-2-png)')
    && body.includes('0-html') && body.includes('4-mp3') && body.includes('5-mp4'), '行内文件保留标签，图片和音视频与卡片对应');
  ok(body.includes('3-code-L42') && body.includes('3-code-L8') && citesChatDocument(sample, 'src/app.ts'),
    '同一源文件不同位置共用一张卡片，保留各自行号');
  const excluded = '专用命令 `node app.js`、`echo a.js`、npm run test.js 和 [站点](https://example.org/index.html) 以及 https://example.org/a.pdf\n'
    + '~~~js\nconst sample = "a.pdf"\n~~~\n不可访问 ../a.pdf 和 file://host/share/a.pdf';
  ok(!planAnswer(excluded, { localFiles: true }).some(s => s.kind === 'links' && s.items.some(i => i.localFile))
    && !citesChatDocument(excluded, 'app.js') && !citesChatDocument(excluded, 'a.pdf'), '跳过命令、围栏、网址和越界文件路径');
}

section('回答中的聊天图片');
{
  const options = { figures: true, imageLinks: true, localFiles: true };
  const captioned = planAnswer('修复后\n\n![期刊名](D:/demo folder/result (1).png)\n\n- 保留原文', options);
  ok(captioned.length === 3 && captioned[0].kind === 'md' && captioned[1].kind === 'figure' &&
    captioned[1].source === 'D:/demo folder/result (1).png' && captioned[2].kind === 'md',
    '含空格与括号的本地截图保留在文字和列表之间，不重复添加文件卡');
  ok(planAnswer('![A](before.png)![B](after.png)', options).some(part =>
    part.kind === 'image-gallery' && part.layout === 'row' && part.images.length === 2), '相邻插图保留为可切换的双图');
  const rows = planAnswer('![A](first.png)\n![B](second.png) ![C](third.png)\n\n![D](last.png)', options);
  ok(rows.length === 2 && rows[0].kind === 'image-gallery' && rows[0].layout === 'row' &&
    rows[0].images.map(image => image.alt).join() === 'A,B,C' && rows[1].kind === 'figure', '同段图片按序合并，空行分组');
  const compare = '| 前 | 后 |\n| --- | --- |\n| ![A](before.png) | ![B](after.png) |';
  const pair = planAnswer(compare, options)[0];
  ok(pair.kind === 'image-gallery' && pair.layout === 'table' && pair.images.map(image => image.note).join() === '前,后',
    '一行纯图片表格的列标题保留在各自图片上方');
  ok(planAnswer(compare + '\n| 旧 | 新 |', options)[0].kind === 'table' &&
    planAnswer(compare.replace('![A](before.png)', '文字'), options)[0].kind === 'table',
    '混合内容和多行表格保留原有表格操作');
  const samples = '- **抽帧确认**：![final_logo_open.png](file:///D:/clab/previews/final_logo_open.png)（片头 7.2s）、' +
    '![final_logo_close.png](file:///D:/clab/previews/final_logo_close.png)（片尾 74.6s）';
  const gallery = planAnswer(samples, options)[0];
  ok(gallery?.kind === 'image-gallery' && gallery.title === '抽帧确认' &&
    gallery.images.map(image => image.note).join('|') === '片头 7.2s|片尾 74.6s', '同一组本地图片保留标题和图注');
  const mixed = planAnswer('看这张[片头](<out/shot 01.png>)的左上角，再看[参考](https://example.com/ref.png)。', options);
  ok(mixed[0]?.kind === 'md' && mixed[0].text === '看这张[片头](#clab-file-0-png)的左上角，再看[参考](https://example.com/ref.png)。' &&
    mixed[1]?.kind === 'links' && mixed[1].items[0].localFile === 'out/shot 01.png', '含空格的本地图片链接保留原标签和普通外链');
  const report = planAnswer('- **图片报告**：[原图](file:///D:/out/report.png)\n[打开](/D:/out/report.png)', options);
  ok(report[0]?.kind === 'md' && report[0].text === '- **图片报告**：[原图](#clab-file-0-png)\n[打开](#clab-file-0-png)' &&
    report[1]?.kind === 'links' && report[1].items.length === 1, '独占一行或带标题的图片链接都保留正文，共用原图');
  ok(planAnswer('看 `[参考](shot.png)`\n\n~~~md\n' + samples + '\n~~~', options)
    .every(segment => segment.kind === 'md'), '代码中的图片示例维持原样');
  ok(chatImageFile('file:///D:/output/a%20b.png') === 'D:/output/a b.png' &&
    !chatImageFile('file://remote/share/a.png') && !chatImageFile('out/%2e%2e/a.png'), '本地路径支持转义并保持工作区边界');
}

section('回答中的本地视频');
{
  const link = '- **最终可播放视频**：[anthropic-story.mp4](file:///D:/clab/anthropic-story-animation/anthropic-story.mp4)';
  const segments = planAnswer(`渲染完成。\n\n${link}\n- [配乐](soundtrack.wav)`, { videos: true });
  const video = segments.find(segment => segment.kind === 'video');
  ok(video?.label === 'anthropic-story.mp4' && segments.length === 3, '生成的媒体链接显示为单独的视频卡，邻近内容保留');
  const updatedVideo = planAnswer(link + '（已覆盖更新）', { videos: true })[0];
  ok(updatedVideo.kind === 'video' && updatedVideo.note === '已覆盖更新', '视频链接后的补充说明随卡片展示');
  ok(planAnswer(link, { videos: true, streaming: true }).every(segment => segment.kind === 'md') &&
    planAnswer(link).every(segment => segment.kind === 'md'), '流式或无持久消息的回答保留原文，视频卡等待消息落库');
  ok(planAnswer('~~~md\n' + link + '\n~~~', { videos: true }).every(segment => segment.kind === 'md'), '代码围栏中的示例不转播放器');
  ok(planAnswer('![录像](<导出/试播 文件.webm>)', { videos: true, figures: true })[0]?.kind === 'video',
    '支持带空格的本地视频嵌入');
  ok(chatVideoFile('file:///D:/output/a%20b.mp4') === 'D:/output/a b.mp4' &&
    !chatVideoFile('file://remote/share/a.mp4') && !chatVideoFile('out/%2e%2e/a.mp4') &&
    !chatVideoFile('https://remote/video.mp4') && !chatVideoFile('video.mp4:stream'), '本地路径解码，拒绝远程、目录跳转和数据流路径');
}

/* ══════════════ ① 协议白名单 ══════════════ */

section('协议白名单：只有 http/https 能出网');

const ALLOW: Array<[string, string]> = [
  ['https://example.com/a?b=1#c', 'https 带查询与锚点'],
  ['http://example.com', 'http 明文'],
  ['  https://example.com/x  ', '首尾空白会被 trim'],
  ['HTTPS://EXAMPLE.COM/Path', '协议大小写不敏感 + 请求侧规范化'],
  ['https://example.com/a%20b', '百分号编码的空格保留'],
];

for (const [raw, label] of ALLOW) {
  ok(sanitizeHttpUrl(raw) !== null, `放行：${label}`, raw);
}

const DENY: Array<[string, string]> = [
  ['javascript:alert(1)', 'javascript: 伪协议'],
  ['JaVaScRiPt:alert(1)', '伪协议大小写绕过'],
  ['data:text/html,<script>alert(1)</script>', 'data: URI'],
  ['file:///C:/Windows/System32/cmd.exe', 'file: 本地文件'],
  ['mailto:a@b.com', 'mailto'],
  ['//example.com/x', '协议相对地址（无 scheme）'],
  ['example.com', '裸域名（不是链接）'],
  ['https://exa mple.com/a', '含空格，URL 与显示不符'],
  ['https://example.com/\n<script>', '含换行，防止属性注入'],
  ['', '空串'],
];

for (const [raw, label] of DENY) {
  ok(sanitizeHttpUrl(raw) === null, `拒绝：${label}`, raw);
}

{
  const hostile = sanitizeHttpUrl('https://example.com/<img>');
  ok(!!hostile && !hostile.includes('<') && !hostile.includes('>'), '尖括号被编码，不会拼进 HTML', hostile);
  // 带空格/换行的「链接」一律拒 —— 显示文本与实际目标会对不上
  ok(sanitizeHttpUrl('https://example.com/<img src=x onerror=alert(1)>') === null, '带空格的注入串直接拒');
  ok(sanitizeHttpUrl('x'.repeat(3000)) === null, '超长输入直接拒（长度上限 2048）');
}

/* ══════════════ ② 链接行解析 ══════════════ */

section('链接行：整行只认一个链接');

{
  ok(parseLinkLine('[标题](https://example.com)')?.host === 'example.com', 'markdown 链接');
  ok(parseLinkLine('- [标题](https://example.com/a)')?.label === '标题', '列表项前缀可识别');
  ok(parseLinkLine('1. <https://example.com>')?.host === 'example.com', '有序列表 + 尖括号');
  ok(parseLinkLine('https://example.com')?.label === 'https://example.com/', '裸 URL 用规范化后的 URL 当标题');
  ok(parseLinkLine('正文里带 https://example.com 的句子') === null, '句中出现链接不算整行链接');
  ok(parseLinkLine('[bad](javascript:alert(1))') === null, '伪协议链接行不认');
  ok(parseLinkLine('**粗体** 不是链接') === null, '普通文本不认');
}

/* ══════════════ ③ 代码改动行 ══════════════ */

section('代码改动卡：路径 + 区间 + 增删');

{
  const ref = parseCodeRefLine('`src/components/AnswerCards.tsx` L128–L176 +42 −7');
  ok(planAnswer('`src/components/AnswerCards.tsx` L128–L176 +42 −7', { localFiles: true }).length === 1,
    '已有代码改动卡时不再追加重复文件卡片');
  ok(ref?.path === 'src/components/AnswerCards.tsx', '反引号路径解析');
  ok(ref?.from === 128 && ref?.to === 176, '区间解析');
  ok(ref?.added === 42 && ref?.removed === 7, '增删行数（含 U+2212 减号）');
  ok(parseCodeRefLine('src/a.ts L5-L9 +3 -1')?.to === 9, 'ASCII 连字符与减号也接受');
  ok(parseCodeRefLine('src/a.ts L9–L5 +3 −1') === null, '区间倒置拒收');
  ok(parseCodeRefLine('这一行只是提到了 src/a.ts') === null, '不是整行匹配就不转卡');
  ok(parseCodeRefLine('README') === null, '没有扩展名不算路径');
}

/* ══════════════ ④ planAnswer 切分 ══════════════ */

section('切分：独立资源成卡，正文和引用编号保持行内');

{
  const two = [
    '参考这两篇：',
    '- [一](https://a.example.com)',
    '- [二](https://b.example.com)',
    '共两条。',
  ].join('\n');
  const segs = planAnswer(two);
  ok(segs[1]?.kind === 'links' && segs[1].items.length === 2, '两条链接合并到同一网格');
  ok(segs[0]?.kind === 'md' && segs[2]?.kind === 'md' && countHttpLinks(segs) === 2, '保留前后正文和计数');
  ok(planAnswer('详见[网页](https://example.org/)。\n[1](https://a.org)\n[S1](https://a.org)\n    https://example.org')
    .every(s => s.kind === 'md'), '行内链接、引用编号和缩进代码不转卡');
  const card = (url: string) => resourceInfo(parseLinkLine(url)!);
  ok(card('https://x.org/a.PDF?download=1').kind === 'pdf' && card('https://x.org/q1.xlsx#t').kind === 'sheet'
    && card('https://x.org/deck.pptx').kind === 'slides', '按路径识别文档类型');
  ok(card('https://arxiv.org/abs/2601.01885').brand === 'arXiv' && !card('https://arxiv.org.example.com/').brand,
    '站点识别匹配域名边界');
  ok(card('https://youtu.be/abcde123456?t=1').video?.id === 'abcde123456'
    && card('https://www.bilibili.com/video/BV1234567890/').video?.provider === 'bilibili'
    && !card('https://www.youtube.com/').video && !card('https://notyoutube.com/watch?v=abcde123456').video
    && !validVideoId('youtube', 'example.com') && !validVideoId('bilibili', '../foo'), '只给明确的视频链接匹配封面');
  const doc = '[表格](<file:///D:/output/数据 表.xlsx>)';
  const group = planAnswer(doc + '\n\nhttps://x.org/q1.pdf', { localFiles: true });
  ok(group[0].kind === 'links' && group[0].items[0].localFile === 'D:/output/数据 表.xlsx' &&
    group[0].items.length === 2 && countHttpLinks(group) === 1, '本地文档和外链合并，不把本地路径计为外链');
  const song = '- **音频**：[播客](<out/episode 1.mp3>)';
  const clip = planAnswer(song, { localFiles: true })[0];
  ok(clip.kind === 'audio' && clip.label === '播客' && clip.source === 'out/episode 1.mp3', '本地音频显示播放条');
  ok(planAnswer(song, { localFiles: true, streaming: true })[0].kind === 'md' &&
    planAnswer('~~~md\n' + song + '\n~~~', { localFiles: true })[0].kind === 'md', '流式和代码示例不触发媒体加载');
  ok(planAnswer(doc)[0].kind === 'md' && planAnswer(doc, { streaming: true, localFiles: true })[0].kind === 'md'
    && !chatDocumentFile('file://remote/share/a.pdf') && !chatDocumentFile('a/%2e%2e/a.xlsx') &&
    !chatDocumentFile('a.pdf.exe') && !chatDocumentFile('a.exe:foo.pdf'), '仅为已保存消息中的受支持文档提供下载');
}

{
  const three = ['- [一](https://a.example.com)', '- [二](https://b.example.com)', '- [三](https://c.example.com)'].join('\n');
  const segs = planAnswer(three);
  const links = segs.find(s => s.kind === 'links');
  ok(!!links && links.kind === 'links' && links.items.length === 3, '三条连续链接转成卡网格');
  ok(!segs.some(s => s.kind === 'md' && s.text.includes('https://a.example.com')), '转卡后链接不再留在正文里');
  ok(segs.filter(s => s.kind === 'links').length === 1, '只产生一个网格（不是三张卡）');
}

{
  const mixed = [
    '- [一](https://a.example.com)',
    '- [二](https://b.example.com)',
    '- [坏](javascript:alert(1))',
    '- [四](https://d.example.com)',
  ].join('\n');
  const segs = planAnswer(mixed);
  ok(segs.some(s => s.kind === 'md' && s.text.includes('javascript:')) && countHttpLinks(segs) === 3, '伪协议保留为原文，独立的有效链接正常显示');
  // 伪协议那一行仍留在 markdown 原文里（不能改用户原文），但**卡片里绝不会有**
  ok(
    segs.every(s => s.kind !== 'links' || s.items.every(it => sanitizeHttpUrl(it.url) !== null)),
    '没有任何卡片项指向伪协议',
  );
}

section('切分：流式期间只转「已经闭合」的块');

{
  const partial = ['- [一](https://a.example.com)', '- [二](https://b.example.com)', '- [三](https://c.example.com)'].join('\n');
  ok(!planAnswer(partial, { streaming: true }).some(s => s.kind === 'links'), '链接组在流式末尾（未确定结束）暂不转卡');
  ok(planAnswer(partial, { streaming: false }).some(s => s.kind === 'links'), '同一段在历史消息里转卡');
}

{
  const followed = ['- [一](https://a.example.com)', '- [二](https://b.example.com)', '- [三](https://c.example.com)', '以上三条。'].join('\n');
  ok(planAnswer(followed, { streaming: true }).some(s => s.kind === 'links'), '链接组后面出现非链接行 → 视为闭合，流式也转卡');
}

/* ══════════════ ⑤ 证据块 ══════════════ */

section('证据块：只有「$ 命令 + 输出」形态才折');

{
  const text = ['```bash', '$ npm run verify:a174', 'PASS 1/1', 'ok 12:04:11', '```'].join('\n');
  const segs = planAnswer(text);
  const ev = segs.find(s => s.kind === 'evidence');
  ok(ev?.kind === 'evidence' && ev.command === 'npm run verify:a174', '命令从首行 $ 前缀抽出');
  ok(ev?.kind === 'evidence' && ev.lines === 2, '行数只算输出行');
  ok(!segs.some(s => s.kind === 'md' && s.text.includes('npm run verify')), '折进证据块后不再重复出现在正文');
}

{
  const noDollar = ['```bash', 'npm test', 'ok', '```'].join('\n');
  ok(!planAnswer(noDollar).some(s => s.kind === 'evidence'), '没有 $ 前缀的 shell 围栏不当证据');
  const python = ['```python', '$ print(1)', '1', '```'].join('\n');
  ok(!planAnswer(python).some(s => s.kind === 'evidence'), '非终端语言的围栏不当证据');
  const unclosed = ['```bash', '$ npm test', 'running...'].join('\n');
  ok(!planAnswer(unclosed, { streaming: true }).some(s => s.kind === 'evidence'), '流式未闭合围栏保持原样（避免代码块被吃掉）');
  ok(planAnswer(unclosed).every(s => s.kind === 'md'), '历史消息里未闭合围栏也只是 markdown');
}

/* ══════════════ ⑥ 不误伤：普通正文原样保留 ══════════════ */

section('不误伤：表格 / 普通代码块 / 中文标点');

/* 原期望（A174 P1）：表格整块留在 markdown，`segs.length === 1 && kind === 'md'`。
 * 新期望（本次）：标准 GFM 表转成 `table` 片段 —— 这是本需求明确要的形态变化，
 * 不是放宽。原「逐字保留」改为「行列内容逐字保留」，因为表格现在由 React
 * 渲染，不再经过 Cherry。 */
{
  const text = ['| 名称 | 链接 |', '| --- | --- |', '| 一 | https://a.example.com |', '', '> 引用里的一句话。'].join('\n');
  const segs = planAnswer(text);
  const table = segs.find(s => s.kind === 'table');
  ok(!!table, '标准 GFM 表转成表格片段');
  ok(table?.kind === 'table' && table.header.join('|') === '名称|链接', '表头逐字保留');
  ok(table?.kind === 'table' && table.rows[0].join('|') === '一|https://a.example.com', '单元格逐字保留（URL 原样）');
  ok(segs.some(s => s.kind === 'md' && s.text.includes('> 引用里的一句话。')), '表格之后的普通正文仍走 markdown');
  ok(countHttpLinks(segs) === 1, '单元格里的 http(s) 链接计入链接数');
}

{
  const text = ['```tsx', 'const x = [1, 2];', '```', '', '以上。'].join('\n');
  const segs = planAnswer(text);
  ok(segs.every(s => s.kind === 'md'), '普通代码块留在 markdown（由 Cherry 高亮）');
  ok(segs.map(s => (s.kind === 'md' ? s.text : '')).join('\n').includes('```tsx'), '围栏标记没有被吞');
}

{
  const text = '第 1 段中文。\n\n第 2 段里的链接保持行内：见 [文档](https://example.com)。';
  const segs = planAnswer(text);
  ok(countHttpLinks(segs) === 1, '段落内行内链接计数 1');
  ok(segs.every(s => s.kind === 'md'), '零散链接不触发卡片');
}

/* ══════════════ ⑦ 表格卡 ══════════════ */

type TableSeg = Extract<ReturnType<typeof planAnswer>[number], { kind: 'table' }>;

function tableOf(text: string): TableSeg | null {
  const seg = planAnswer(text).find(s => s.kind === 'table');
  return seg && seg.kind === 'table' ? seg : null;
}

section('表格卡：解析、对齐、数值列、折叠阈值');

{
  const t = tableOf(
    ['| 阶段 | 说明 | 耗时 |', '| :--- | --- | ---: |', '| 解析 | 行级切分 | 12 |', '| 渲染 | 卡片组件 | 8 |'].join('\n'),
  );
  ok(t?.header.length === 3, '表头 3 列');
  ok(t?.rows.length === 2, '数据行 2 行');
  ok(t?.align.join(',') === 'left,left,right', '显式对齐被采纳（左/左/右）', t?.align.join(','));
  ok(t?.numeric.join(',') === 'false,false,true', '数值列识别到第三列', t?.numeric.join(','));
}

{
  const t = tableOf(['| 名称 | 数量 |', '| --- | --- |', '| 甲 | 1,200 |', '| 乙 | 3.5 |'].join('\n'));
  ok(t?.align[1] === 'right', '未写对齐时数值列自动右对齐', t?.align[1]);
  ok(t?.align[0] === 'left', '文本列保持左对齐', t?.align[0]);
  ok(
    parseNumericCell('1,200') === 1200 && parseNumericCell('¥3.50') === 3.5 && parseNumericCell('42%') === 42,
    '千分位 / 货币前缀 / 百分号都能解析',
  );
  ok(parseNumericCell('12ms') === null && parseNumericCell('约 12') === null, '带单位或含糊文本不算数值');
}

{
  const t = tableOf(['| 项 | 值 |', '| :---: | --- |', '| 甲 | 1 |'].join('\n'));
  ok(t?.align[0] === 'center', '显式居中被采纳', t?.align[0]);
  // 显式写 `:---` 的数值列也按左对齐 —— 作者意图优先于启发式，避免静默改版式
  const leftExplicit = tableOf(['| 项 | 值 |', '| :--- | :--- |', '| 甲 | 120 |'].join('\n'));
  ok(leftExplicit?.align[1] === 'left', '显式左对齐覆盖数值推断', leftExplicit?.align[1]);
}

{
  const cells = splitTableRow('| 含 \\| 的文本 | 尾列 |');
  ok(cells?.length === 2 && cells[0] === '含 | 的文本', '\\| 转义还原成一个竖线');
  const t = tableOf(['| A | B | C |', '| --- | --- | --- |', '| 含 \\| 的文本 | 只有一列 |'].join('\n'));
  ok(t?.rows[0].length === 3 && t?.rows[0][2] === '', '少列的行走位补空（渲染层不用管列数）');
}

section('表格卡：日期区间表注');

{
  const statement = '日期筛选采用左闭右开区间，采集日等于起始日时纳入，等于结束日时排除。';
  const text = [statement + '区间内没有观测记录。', '', '| 起始日（含） | 结束日（不含） | 命中的采集日 |',
    '| --- | --- | --- |', '| 2020-01-01 | 2021-01-01 | 无 |'].join('\n');
  const table = tableOf(text);
  ok(table?.header.join(',') === '起始日,结束日,采集日' && table.note === '起始日计入，结束日不计入。', '明确的日期区间缩短表头并保留表注');
  ok(planAnswer(text).some(s => s.kind === 'md' && s.text.trim() === '区间内没有观测记录。'), '移走重复日期规则，保留相邻解释');
  const unpaired = tableOf(text.replace('结束日（不含）', '结束日（含）'));
  ok(unpaired?.header[0] === '起始日（含）' && !unpaired.note, '不改写其他区间边界');
}

section('表格卡：不合格的 `|` 文本不误判');

{
  ok(tableOf('| A | B |\n| --- | --- |') === null, '只有表头没有数据行不转卡');
  ok(tableOf('| A |\n| --- |\n| 1 |') === null, '单列表格不认（那是带竖线的段落）');
  ok(tableOf('| A | B |\n| --- |\n| 1 | 2 |') === null, '分隔行列数与表头不一致不认');
  ok(tableOf('| A | B |\n| 一 | 二 |\n| 1 | 2 |') === null, '第二行不是分隔行不认');
  ok(!planAnswer('第一行 a | b\n第二行 c | d').some(s => s.kind === 'table'), '普通带竖线文本不误判');
  const mdOnly = planAnswer('第一行 a | b\n第二行 c | d');
  ok(mdOnly.every(s => s.kind === 'md'), '误判失败时原文完整留在 markdown');
}

section('表格卡：折叠阈值与流式松手');

{
  ok(MAX_TABLE_ROWS === 8, '折叠阈值是 8 行');
  const mk = (n: number): string =>
    ['| 项 | 值 |', '| --- | ---: |', ...Array.from({ length: n }, (_, i) => `| 行 ${i + 1} | ${i + 1} |`)].join('\n');
  ok(tableOf(mk(MAX_TABLE_ROWS))?.rows.length === MAX_TABLE_ROWS, '正好 8 行：不触发折叠（UI 判 > MAX）');
  ok((tableOf(mk(MAX_TABLE_ROWS + 1))?.rows.length ?? 0) > MAX_TABLE_ROWS, '9 行：触发折叠');
}

{
  const growing = ['| 项 | 值 |', '| --- | ---: |', '| 甲 | 1 |', '| 乙 | 2 |'].join('\n');
  ok(!planAnswer(growing, { streaming: true }).some(s => s.kind === 'table'), '流式末尾表格还在长：先留 markdown');
  ok(planAnswer(growing, { streaming: false }).some(s => s.kind === 'table'), '历史消息里直接转表格卡');
  const followed = `${growing}\n\n后续正文。`;
  ok(planAnswer(followed, { streaming: true }).some(s => s.kind === 'table'), '表格后出现非表格行 → 视为结束，流式也转卡');
  ok(
    planAnswer(followed, { streaming: true }).some(s => s.kind === 'md' && s.text.includes('后续正文。')),
    '表格之后的正文没有被吞',
  );
}

/* ══════════════ ⑧ 图表卡 ══════════════ */

section('图表卡：两列数值 ≥3 行才画，其余回退表格');

{
  const chartable = tableOf(
    ['| 渠道 | 访问量 |', '| --- | ---: |', '| 直接访问 | 1820 |', '| 搜索引擎 | 940 |', '| 社交媒体 | 460 |'].join('\n'),
  );
  ok(!!chartable, '图表候选仍先解析成表格片段');
  const chart = chartable ? chartOf(chartable) : null;
  ok(!!chart && chart.rows.length === 3, '三行条形全部产出', chart?.rows.length);
  ok(!!chart && chart.max === 1820, 'max 取最大数值', chart?.max);
  ok(!!chart && chart.rows[0].label === '直接访问' && chart.rows[0].value === 1820, '标签与数值正确');
  ok(!!chart && chart.labelHeader === '渠道' && chart.valueHeader === '访问量', '表头带到图卡标题');
}

{
  const threeCols = tableOf(['| 渠道 | 占比 | 备注 |', '| --- | ---: | --- |', '| 甲 | 10 | ok |', '| 乙 | 20 | ok |', '| 丙 | 30 | ok |'].join('\n'));
  ok(threeCols && chartOf(threeCols) === null, '三列表格回退为表格卡（不画图）');

  const twoRows = tableOf(['| 渠道 | 数量 |', '| --- | ---: |', '| 甲 | 10 |', '| 乙 | 20 |'].join('\n'));
  ok(twoRows && chartOf(twoRows) === null, '只有 2 行不画（条形对比没有信息量）');

  const negative = tableOf(['| 项目 | 增减 |', '| --- | ---: |', '| 新增 | 12 |', '| 删除 | -7 |', '| 净增 | 5 |'].join('\n'));
  ok(negative && chartOf(negative) === null, '出现负值回退表格（条形长度无法表达负值）');

  const textCol = tableOf(['| 项目 | 状态 |', '| --- | --- |', '| 甲 | 已完成 |', '| 乙 | 进行中 |', '| 丙 | 待开始 |'].join('\n'));
  ok(textCol && chartOf(textCol) === null, '第二列不是数值 → 回退表格');

  const zeros = tableOf(['| 项目 | 数量 |', '| --- | ---: |', '| 甲 | 0 |', '| 乙 | 0 |', '| 丙 | 0 |'].join('\n'));
  ok(zeros && chartOf(zeros) === null, '全为 0 回退表格（max=0 时条形没有比例）');

  const unitCol = tableOf(['| 项目 | 耗时 |', '| --- | --- |', '| 甲 | 12ms |', '| 乙 | 30ms |', '| 丙 | 8ms |'].join('\n'));
  ok(unitCol && chartOf(unitCol) === null, '带单位数值不画（单位不同不可横向比较）');
}

/* ══════════════ ⑨ 偏好：linkOpenMode ══════════════ */

section('偏好：链接默认打开方式能落盘、脏值被忽略');

{
  ok(
    normalizePrefs({ linkOpenMode: 'in-app' } as unknown).linkOpenMode === 'in-app',
    'normalizePrefs 保留合法值',
  );
  ok(
    normalizePrefs({ linkOpenMode: 'nonsense' } as unknown).linkOpenMode === undefined,
    'normalizePrefs 丢弃脏值（回落默认）',
  );
  const good = validatePrefsPatch({ linkOpenMode: 'system' });
  ok(good.ok === true && good.patch.linkOpenMode === 'system', 'PATCH 接受 system');
  const bad = validatePrefsPatch({ linkOpenMode: 'systeme' });
  ok(bad.ok === false, 'PATCH 拒绝拼错的值（不静默吞掉）');
  const reset = validatePrefsPatch({ linkOpenMode: null });
  ok(reset.ok === true && reset.patch.linkOpenMode === null, 'PATCH 用 null 清空（回到默认）');
}

/* ══════════════ ⑩ 接线（静态断言） ══════════════ */

section('接线：主进程 / preload / 装饰 / 设置项');

{
  const main = read('electron/main.ts');
  ok(main.includes("ipcMain.handle('clab:open-external'"), '主进程注册 clab:open-external');
  ok(/normalizeBrowserUrl\(raw\)/.test(main), '主进程侧再过一遍 URL 白名单');
  ok(/shell\.openExternal\(url\)/.test(main), '主进程用 shell.openExternal 交给系统');
  ok(/if \(!url\) return false;/.test(main), '非法 URL 返回 false，不尝试打开');

  const preload = read('electron/preload.cjs');
  ok(/externalOpen\(url\)/.test(preload), 'preload 暴露 externalOpen');
  ok(preload.includes("ipcRenderer.invoke('clab:open-external', url)"), 'preload 转发到正确通道');

  const decor = read('src/answer/linkDecor.ts');
  ok(decor.includes('sanitizeHttpUrl'), '装饰层先过白名单再写 href');
  ok(decor.includes('data-clab-extlink'), '外链锚点有 data- 锚点');
  ok(decor.includes('data-answer-link-tip'), '悬浮提示有 data- 锚点');
  ok(decor.includes('data-guess-tag'), '推测标签有 data- 锚点');
  ok(!/a\.setAttribute\('href', raw\)/.test(decor), '不会把原始 href 直接写回');

  const router = read('src/answer/linkRouter.ts');
  ok(router.includes("'in-app'") && router.includes("'system'"), '两条打开方式都在');
  ok(/hasInAppBrowser\(\).*requestOpenInWorkspace/m.test(router), '应用内不可用时退回系统浏览器');
  ok(router.includes('noopener,noreferrer'), '浏览器开发态的新标签页带 noopener');

  const chat = read('src/components/ChatMessages.tsx');
  ok(chat.includes('installAnswerLinkDecor'), '消息容器安装了行内装饰');
  ok(/cwd=\{sessionCwd\}/.test(chat), '代码改动卡拿到会话 cwd');
  ok(chat.includes('messageClock'), '证据块拿到消息时间');

  const settings = read('src/components/SettingsPage.tsx');
  ok(settings.includes('data-link-open-setting'), '设置项有 data-link-open-setting');
  ok(settings.includes("'data-link-open-option': value"), '两个选项都有 data- 锚点');
  ok(settings.includes('saveLinkOpenMode'), '点击会落盘');

  const css = read('src/index.css');
  const cssStart = css.indexOf('A174：回答内容分级渲染');
  // Later sections include the theme token definitions themselves. Keep checking the
  // complete answer section plus any answer overrides (e.g. touch target sizes).
  const end = css.indexOf('/* ===== D3：', cssStart);
  const cssEnd = end < 0 ? css.length : end;
  const answerRules = [cssStart >= 0 ? css.slice(cssStart, cssEnd) : ''];
  postcss.parse(css).walkRules(rule => {
    if ((rule.source?.start?.offset ?? 0) >= cssEnd &&
        /\.tc-answer-|\.chat-markdown|\[data-answer-|::part\(md_a\)/.test(rule.selector)) {
      answerRules.push(rule.toString());
    }
  });
  const cssBlock = answerRules.join('\n');
  ok(cssBlock.includes('::part(md_a)'), '行内链接走 ::part(md_a)，不改 Cherry 内部');
  const mdARule = cssBlock.slice(cssBlock.indexOf('::part(md_a)'), cssBlock.indexOf('::part(md_a):hover'));
  ok(/text-decoration:\s*underline/.test(mdARule), '行内链接保留下划线（没有把可点性抹掉）');
  ok(/text-underline-offset:\s*3px/.test(mdARule), '下划线 offset 3px');
  ok(/text-decoration-thickness:\s*1px/.test(mdARule), '下划线 1px');
  ok(!/#[0-9a-fA-F]{3,8}/.test(cssBlock), '分级渲染样式里没有硬编码十六进制颜色（只用令牌）');
  ok(/var\(--tc-|var\(--td-/.test(cssBlock), '用的是既有令牌');
  ok(cssBlock.includes('repeat(2, minmax(0, 1fr))'), '链接卡是 2 列等宽网格');

  /* 表格卡 / 图表卡接线 */
  const cards = read('src/components/AnswerCards.tsx');
  ok(cards.includes('data-answer-table'), '表格卡有 data-answer-table');
  ok(cards.includes('data-answer-table-scroll'), '横向滚动容器有 data 锚点');
  ok(cards.includes('data-answer-table-head'), '表头有 data 锚点（用于吸顶断言）');
  ok(cards.includes('data-answer-table-fold'), '折叠按钮有 data 锚点');
  ok(cards.includes('data-answer-chart'), '图表卡有 data-answer-chart');
  ok(cards.includes('data-answer-chart-toggle'), '图表卡保留「查看表格」回退入口');
  ok(cards.includes('sanitizeHttpUrl'), '单元格链接同样过白名单');
  ok(!cards.includes('dangerouslySetInnerHTML') && !/\.innerHTML\s*=/.test(cards), '没有直接把 HTML 注入 DOM');

  const answerMd = read('src/components/AnswerMarkdown.tsx');
  ok(answerMd.includes("case 'table'"), 'AnswerMarkdown 分派 table 片段');
  ok(answerMd.includes('chartOf(seg)'), '表格 → 图表升级判定在渲染层');

  ok(cssBlock.includes('position: sticky'), '表头用 sticky 吸顶');
  ok(/\.tc-answer-table-scroll[\s\S]*?max-height: 360px/.test(cssBlock), '滚动容器有纵向上限（吸顶才有意义）');
  ok(/\.tc-answer-table-scroll[\s\S]*?overflow: auto/.test(cssBlock), '滚动容器双向可滚');
  ok(/data-align='right'/.test(cssBlock), '数值列右对齐有样式落点');
  ok(/\.tc-answer-table :is\(th, td\)\s*\{[^}]*overflow-wrap: anywhere/.test(cssBlock), '所有列允许长文字在单元格内换行');
  ok(/rgb\(var\(--color-/.test(cssBlock), '表格/图表卡颜色全部走 --color-* 令牌');
  ok(!/#[0-9a-fA-F]{3,8}/.test(cssBlock), '新增样式没有硬编码十六进制颜色');
}

/* ══════════════ 汇总 ══════════════ */

console.log(`\n${fail === 0 ? '全部通过' : '存在失败'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
