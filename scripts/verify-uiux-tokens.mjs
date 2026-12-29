/**
 * A133 验证：设计系统写法审计（源码级静态扫描）
 *
 * ## 为什么需要这道闸门
 *
 * 仓库里已有 8 条设计闸门（tokens / surface / overlay / a124-button-spec /
 * responsive / native-theme / window-glass / theme），但它们**全是运行时**的 ——
 * 在浏览器里量渲染值：边线 alpha 有没有超 0.21、浮层够不够不透明、
 * 按钮是不是 32px、全 DOM 里有没有蓝色。
 *
 * 运行时闸门能证明「现在长这样」，但拦不住「下次有人写个 text-[13.5px]」。
 * 而「每改一页就冒出一套新字号」正是这么发生的：不是一次大改，
 * 是一次次看起来无害的小例外 —— 差半像素、临时大一号、这个标签特殊。
 * 攒够三五个，界面上就有两套层级了，而任何一条运行时闸门都不会红。
 *
 * 这道闸门把「例外」本身变成红灯。
 *
 * ## 检查项
 *
 *   A 字号任意值        text-[13.5px]
 *   B 未映射的档位      text-xl / text-2xl / text-3xl …（tailwind.config 没接令牌的那些）
 *   C 颜色任意值        bg-[#3a3a3a] / text-[#fff] / border-[#000]
 *   D 内联字号裸数字    fontSize: 12（白名单见下）
 *   E 令牌接线          index.css 八档齐全 + 每档都被 tailwind.config 引用 + 值没被偷改
 *   F 紧凑控件          紧凑操作沿用 CompactButton
 *   G 枚举菜单          桌面界面的原生下拉统一替换为 EnumSelect
 *
 * E 是反向保护：前四组防「绕过令牌」，E 防「令牌本身被改散」。
 * 改任何一档字号都必须同时改这里 —— 强迫改的人说明为什么八档不够用。
 *
 * ## 白名单为什么是这几个
 *
 * 白名单只收「值必须是数字、且数字由尺寸算出来」的地方：
 *   · AgentAvatar / UserAvatar —— 头像里文字按头像直径缩放（Math.round(size*0.42)），
 *     不是排版层级，套令牌会让大头像的字比小头像还小；
 *   · WorkspaceTerminal —— xterm 的 `fontSize` 选项只接受 number，
 *     传 'var(--text-body)' 会被它当成 NaN 静默吞掉。
 *
 * 通用白名单按文件登记。ModelAvatar 只允许带 data-model-initial 的那一枚原生 SVG。
 *
 * 运行：node scripts/verify-uiux-tokens.mjs
 *      node scripts/verify-uiux-tokens.mjs --dump    # 列出全部命中（含白名单放行的）
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import postcss from 'postcss';

const ROOT = process.cwd();
const SRC = path.join(ROOT, 'src');
const DUMP = process.argv.includes('--dump');

const failures = [];
let total = 0;

function ok(cond, label, detail) {
  total++;
  if (!cond) failures.push(detail ? `${label}\n      ${detail}` : label);
  return cond;
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(tsx|ts)$/.test(e.name)) out.push(p);
  }
  return out;
}

/**
 * 注释不参与审计 —— 文档里举例说明「不要写 text-[15px]」不该被判违规。
 *
 * 为什么不能按行首判断：JSX 的 `{/* … *\/}` 是**跨行**的，
 * 续行不以 `*` 开头（`{/* 标题栏统一…` 换行后是 `  此前这里写 text-2xl…`），
 * 按行首判断会把这种说明文字当成违规。所以先把注释整体抹成等长空白
 * （保留换行），再逐行扫 —— 行号与列位置都不变，报错定位仍然准确。
 */
function blankComments(src) {
  return src
    // 块注释（含 JSX 的 {/* … *\/}，因为里面也含 /* … *\/）
    .replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '))
    // 行注释。`[^:]` 排除 `https://` 里的 `//`
    .replace(/(^|[^:])\/\/[^\n]*/g, (m, p1) => p1 + ' '.repeat(m.length - p1.length));
}

// ── 白名单：文件 → 允许的规则集 ──────────────────────────────────────
const WHITELIST = new Map([
  ['AgentAvatar.tsx', new Set(['D'])],
  ['UserAvatar.tsx', new Set(['D'])],
  ['WorkspaceTerminal.tsx', new Set(['D'])],
  // 裸 SVG 白名单：窗口按钮 / 品牌标志 / 扩展图标块 / 回答内联标记 / Shadow DOM 装饰
  ['TitleBar.tsx', new Set(['H'])],
  ['ClabCrabOutline.tsx', new Set(['H'])],
  ['ExtensionLogoTile.tsx', new Set(['H'])],
  ['AnswerMarkdown.tsx', new Set(['H'])],
  ['cherryCodeIcon.ts', new Set(['H'])],
  ['linkDecor.ts', new Set(['H'])],
]);

const RULES = [
  {
    id: 'A',
    re: /\btext-\[[0-9.]+px\]/g,
    label: '字号任意值',
    hint: '改用 text-caption / text-secondary / text-body / text-body-lg / text-title / text-title-lg / text-page / text-display',
  },
  {
    id: 'B',
    // tailwind.config.js 只把 xs/sm/base/lg 接到了令牌；xl 以上仍是 Tailwind 默认值
    // （xl=20、2xl=24…），写它们等于绕过整套字号体系。
    re: /\btext-(?:xl|[2-9]xl)\b/g,
    label: '未接入令牌的字号档位',
    hint: 'xl 及以上没有映射到 --text-*，改用 text-page(17) 或 text-display(22)',
  },
  {
    id: 'C',
    re: /\b(?:bg|text|border|ring|fill|stroke|from|via|to|outline|decoration)-\[#[0-9a-fA-F]{3,8}\]/g,
    label: '颜色任意值',
    hint: '改用 var(--tc-*) / var(--td-*) 令牌；身份色（头像）走 style 而不是 Tailwind 类',
  },
  {
    id: 'D',
    re: /fontSize:\s*[0-9]+\b/g,
    label: '内联字号裸数字',
    hint: "改用 var(--text-*)；xterm / 头像这类必须是数字的见文件白名单",
  },
  {
    id: 'G',
    re: /<select\b/g,
    label: '桌面界面使用原生下拉',
    hint: '改用 EnumSelect，统一菜单样式、键盘操作和弹窗内定位。',
  },
  {
    id: 'H',
    re: /<svg\b/g,
    label: '业务组件手写裸 SVG',
    hint: '通用图标使用 lucide-react。保留设计系统列明的 SVG 例外，包括模型首字母闪电。',
  },
];

// ── 源码扫描 ───────────────────────────────────────────────────────
const files = walk(SRC);
const hits = [];
const themeImporters = [];
const modelAvatarFile = 'components/ModelAvatar.tsx';

for (const file of files) {
  const rel = path.relative(SRC, file).split(path.sep).join('/');
  const base = path.basename(file);
  const allowed = WHITELIST.get(base) ?? new Set();
  const source = blankComments(fs.readFileSync(file, 'utf8'));
  // 多个 JS 入口引用同一份主题时，Vite 会把它提前到组件库之前。
  for (const [, specifier] of source.matchAll(/\bimport\s*(?:\(\s*)?['"]([^'"]*\/index\.css)['"]/g)) {
    if (path.resolve(path.dirname(file), specifier) === path.join(SRC, 'index.css')) themeImporters.push(rel);
  }
  // 只放行指定组件内第一个带此标记的 SVG。重复标记和同文件的其他图形仍走规则 H。
  const initialOffset = rel === modelAvatarFile
    ? source.search(/<svg\b[^<>]*\bdata-model-initial\s*=\s*\{\s*initial\s*\}/)
    : -1;
  const lines = source.split('\n');
  let lineStart = 0;

  lines.forEach((line, i) => {
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(line)) !== null) {
        const passed = allowed.has(rule.id) || (rule.id === 'H' && lineStart + m.index === initialOffset);
        const hit = { rule, rel, passed, line: i + 1, text: m[0], snippet: line.trim().slice(0, 120) };
        hits.push(hit);
        if (!passed) {
          failures.push(`${rel}:${i + 1}  ${rule.label}「${m[0]}」\n      ${rule.hint}`);
        }
      }
    }
    lineStart += line.length + 1;
  });
}

ok(hits.some(h => h.rel === modelAvatarFile && h.rule.id === 'H' && h.passed),
  'ModelAvatar 保留自绘开口闪电和内嵌首字母', '缺少 data-model-initial 原生 SVG，见设计系统的模型图形规范');

ok(themeImporters.length === 1 && themeImporters[0] === 'main.tsx',
  '仅主窗口入口直接导入 src/index.css，其他窗口在自己的 CSS 中使用 @import',
  '当前导入位置：' + (themeImporters.join(', ') || '无'));

// 规则本身的自证：每条规则都要能在夹具上命中，否则「0 处命中」可能只是正则写错了。
const FIXTURES = [
  ['A', 'className="text-[13.5px]"'],
  ['B', 'className="text-2xl font-semibold"'],
  ['C', 'className="bg-[#3a3a3a] p-2"'],
  ['D', 'style={{ fontSize: 12 }}'],
  ['G', '<select aria-label="协作模式">'],
  ['H', '<svg viewBox="0 0 24 24"><path d="M0 0" /></svg>'],
];
for (const [id, sample] of FIXTURES) {
  const rule = RULES.find(r => r.id === id);
  rule.re.lastIndex = 0;
  ok(rule.re.test(sample), `[自检] 规则 ${id} 能命中夹具「${sample}」`, '正则写错了，下面的 0 处命中不可信');
}

// 反向自检：正常写法不该被误伤。
const CLEAN = ['className="text-body"', 'className="text-secondary"', 'className="rounded-lg"', 'className="bg-white"'];
for (const sample of CLEAN) {
  const bad = RULES.filter(r => {
    r.re.lastIndex = 0;
    return r.re.test(sample);
  });
  ok(bad.length === 0, `[自检] 合规写法「${sample}」不该被误伤`, `被规则 ${bad.map(b => b.id).join(',')} 命中`);
}

const violations = hits.filter(h => !h.passed);
ok(violations.length === 0, `源码里没有绕过令牌的写法（扫了 ${files.length} 个文件）`,
  violations.length ? `共 ${violations.length} 处` : undefined);

// ── I：交互标签上的 11px 文字（ui-craft 硬规则）───────────────────────
// <button>/<a>/<summary> 开标签自身挂 text-caption 时，交互文字只有 11px。
// 只查开标签，不查子节点，避免把按钮旁边的被动元信息误判进交互文字。
const INTERACTIVE_CAPTION = /<(button|a|summary)\b[^>]*\bclassName="[^"]*\btext-caption\b[^"]*"[^>]*>/gs;
const interactiveCaptionHits = [];
for (const file of files) {
  if (!/\.tsx$/.test(file)) continue;
  const rel = path.relative(SRC, file).split(path.sep).join('/');
  const src = blankComments(fs.readFileSync(file, 'utf8'));
  for (const m of src.matchAll(INTERACTIVE_CAPTION)) {
    const line = src.slice(0, m.index).split(/\r?\n/).length;
    interactiveCaptionHits.push(`${rel}:${line}  <${m[1]}> 使用 text-caption`);
  }
}
ok(
  INTERACTIVE_CAPTION.test('<button type="button" className="text-caption">好</button>'),
  '[自检] 规则 I 能命中交互标签上的 text-caption',
  '正则写错了'
);
INTERACTIVE_CAPTION.lastIndex = 0;
ok(
  !INTERACTIVE_CAPTION.test('<button type="button" className="text-secondary">好</button>'),
  '[自检] 规则 I 不误伤 12px 交互文字'
);
INTERACTIVE_CAPTION.lastIndex = 0;
ok(
  interactiveCaptionHits.length === 0,
  '按钮/链接/summary 的交互文字不小于 12px（无 text-caption）',
  interactiveCaptionHits.slice(0, 6).join(' | ')
);

// ── M：装饰性中点 / 圆点（PRODUCT.md「界面与文案」）────────────────────
// 只查字符串字面量、JSX 文本圆点和 CSS content；正则里的 locator 分隔符
// （如 `(?=$| · )`）与 `••••` 掩码不会命中。
const M_STRING_DOT = /(?:'(?:\\.|[^'\\\n])*·(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*·(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\\n])*·(?:\\.|[^`\\\n])*`|<span[^>]*>\s*·\s*<\/span>|(?:^|>)\s*·\s*\{)/;
const M_CSS_DOT = /content\s*:\s*['"]·['"]/;
ok(M_STRING_DOT.test("title: 'A · B'"), '[自检] 规则 M 命中字符串里的中点', '正则写错了');
ok(M_STRING_DOT.test('`${a} · ${b}`'), '[自检] 规则 M 命中模板串里的中点');
ok(M_STRING_DOT.test('<span aria-hidden="true">·</span>'), '[自检] 规则 M 命中 JSX 圆点 span');
ok(M_STRING_DOT.test('  · {agent.vendor}'), '[自检] 规则 M 命中 JSX 文本圆点');
ok(!M_STRING_DOT.test("title: 'A：B'"), '[自检] 规则 M 不误伤正常文案');
ok(!M_STRING_DOT.test('const notion = /(?=$| · )/i.exec(locator);'), '[自检] 规则 M 不误伤 locator 正则');
ok(!M_STRING_DOT.test("placeholder: '••••••••'"), '[自检] 规则 M 不误伤密码掩码');
ok(M_CSS_DOT.test(".x::before { content: '·'; }") && !M_CSS_DOT.test('.x { display: flex; }'), '[自检] 规则 M CSS 判定正确');

const mHits = [];
function walkCss(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkCss(p, out);
    else if (e.name.endsWith('.css')) out.push(p);
  }
  return out;
}
for (const file of [...files, ...walkCss(SRC)]) {
  const rel = path.relative(SRC, file).split(path.sep).join('/');
  const src = blankComments(fs.readFileSync(file, 'utf8'));
  src.split(/\r?\n/).forEach((line, i) => {
    if (M_STRING_DOT.test(line) || M_CSS_DOT.test(line)) {
      mHits.push(`${rel}:${i + 1} ${line.trim().slice(0, 120)}`);
    }
  });
}
ok(mHits.length === 0, `界面源码无装饰性中点 A·B 拼接（规则 M，${files.length} 个 TS/TSX + CSS）`,
  mHits.length ? `${mHits.length} 处：${mHits.slice(0, 8).join(' | ')}` : undefined);

// ── E：令牌接线 ─────────────────────────────────────────────────────
const css = fs.readFileSync(path.join(SRC, 'index.css'), 'utf8');
const tw = fs.readFileSync(path.join(ROOT, 'tailwind.config.js'), 'utf8');

// 页面组件必须包住对应的主区，不能仅导入组件或复制它的 CSS 类名。
const pages = new Map([
  ['data-attention-inbox', ['PageInner', 'PageTitle', 'PageScroll']],
  ['data-ext-panel', ['PageInner', 'PageTitle', 'PageScroll', 'SearchField']],
  ['data-insights-detail', ['PageInner', 'PageTitle', 'PageScroll']],
  ['data-memory-detail', ['PageInner', 'PageTitle', 'PageBack', 'PageScroll']],
  ['data-ext-detail', ['PageInner', 'PageTitle', 'PageBack', 'PageScroll']],
  ['data-agent-detail-page', ['PageInner', 'PageTitle', 'PageBack', 'PageScroll']],
  ['data-library-detail', ['PageInner', 'PageTitle', 'PageBack']],
  ['data-paper-detail', ['PageInner', 'PageTitle', 'PageBack', 'PageScroll']],
]);
const pageHits = [];
function checkMarkup(file, source, expected, report) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const labelHelpers = new Set();
  function visit(node, parts) {
    // 识别返回 { title, 'aria-label' } 的本地辅助函数。普通 {...props} 仍需显式标注。
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isArrowFunction(node.initializer)) {
      const body = ts.skipParentheses(node.initializer.body);
      if (ts.isObjectLiteralExpression(body) &&
          ['title', 'aria-label'].every(key => body.properties.some(p => p.name?.text === key))) {
        labelHelpers.add(node.name.getText(tree));
      }
    }
    if (ts.isJsxText(node) && node.text.includes('·')) report(node, '去掉 JSX 文本中的装饰性中点');
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.openingElement ?? node;
      const name = tag.tagName.getText(tree);
      const attrs = tag.attributes.properties;
      const attr = key => attrs.find(a => a.name?.text === key);
      const classes = attr('className')?.initializer?.getText(tree) ?? '';
      if (/\btc-page-(shell|inner|title)\b/.test(classes) && !file.endsWith('/PageShell.tsx')) {
        report(node, '请复用 PageShell、PageInner、PageTitle');
      }
      if (name === 'button' && /\btc-icon-btn\b/.test(classes) && (!attr('title') || !attr('aria-label'))) {
        const labeled = attrs.some(a => ts.isJsxSpreadAttribute(a) && ts.isCallExpression(a.expression) &&
          labelHelpers.has(a.expression.expression.getText(tree)));
        if (!labeled) report(node, '图标按钮需同时提供 title 和 aria-label');
      }
      parts?.add(name);
      const marker = attrs.find(a => expected.has(a.name?.text))?.name.text;
      if (marker) {
        const children = new Set();
        ts.forEachChild(node, child => visit(child, children));
        const required = expected.get(marker);
        if (name !== 'PageShell' || required.some(key => !children.has(key))) {
          report(node, [marker, '需使用', 'PageShell', ...required].join(' '));
        }
        expected.delete(marker);
        return;
      }
    }
    ts.forEachChild(node, child => visit(child, parts));
  }
  visit(tree);
}
const probes = [];
checkMarkup('sample.tsx', '<div data-test><button className="tc-icon-btn" />{n} · {info}</div>',
  new Map([['data-test', ['PageTitle']]]), (_, reason) => probes.push(reason));
ok(probes.length === 3, '[自检] 识别缺失页面外壳、无标签图标按钮与 JSX 装饰中点');
for (const file of files.filter(f => f.endsWith('.tsx'))) {
  const rel = path.relative(ROOT, file).replaceAll('\\', '/');
  checkMarkup(rel, fs.readFileSync(file, 'utf8'), pages, (node, reason) => {
    const line = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;
    pageHits.push(rel + ':' + line + ' ' + reason);
  });
}
for (const key of pages.keys()) pageHits.push('找不到页面 ' + key);
ok(pageHits.length === 0, '主区复用公共页面组件，检查图标按钮名称和 JSX 文案', pageHits.join('\n      '));

const styles = postcss.parse(css);
for (const [selector, prop, token] of [
  ['.tc-page-shell', 'background-color', '--tc-surface-content'],
  ['.tc-page-shell', 'border-radius', '--tc-column-radius'],
  ['.tc-page-title', 'font-size', '--text-page'],
  ['.tc-page-inner', 'padding-inline', '--space-6'],
]) {
  const rule = styles.nodes.find(node => node.selector === selector);
  ok(rule?.nodes.some(d => d.prop === prop && d.value === 'var(' + token + ')'),
    selector + ' 的 ' + prop + ' 使用 ' + token);
}
for (const prop of ['min-width', 'min-height']) {
  const rule = styles.nodes.find(node => node.selector === '.tc-icon-btn');
  ok(rule?.nodes.some(d => d.prop === prop && d.value === '32px'), '图标按钮默认 ' + prop + ' 为 32px');
}
const sizeHits = [];
for (const file of walkCss(SRC)) {
  if (file === path.join(SRC, 'index.css')) continue; // 全局主题在此定义字号
  const rel = path.relative(SRC, file).replaceAll('\\', '/');
  postcss.parse(fs.readFileSync(file, 'utf8')).walkDecls('font-size', d => {
    if (rel === 'pages/remote-chat.css' && d.parent.selector === '.remote-search input, .remote-composer textarea'
        && d.value === '16px') return; // 移动端输入防止聚焦缩放
    const smallAction = d.value === 'var(--text-caption)' &&
      /(?:^|[ >+~,(])(?:button|a|summary|\.tc-btn-compact)\b/.test(d.parent.selector);
    if (/^[\d.]+px$/.test(d.value) || d.value === 'var(--text-display)' || smallAction) {
      sizeHits.push(rel + ':' + d.source.start.line + ' ' + d.parent.selector + ' ' + d.value);
    }
  });
}
ok(!sizeHits.length, '业务样式字号跟随排版令牌', sizeHits.join('\n      '));

const EXPECTED = {
  'caption': 11,
  'secondary': 12,
  'body': 13,
  'body-lg': 14,
  'title': 15,
  'title-lg': 16,
  'page': 17,
  'display': 22,
};

const declared = new Map();
for (const m of css.matchAll(/--text-([a-z-]+):\s*([0-9.]+)px/g)) {
  declared.set(m[1], Number(m[2]));
}

for (const [name, px] of Object.entries(EXPECTED)) {
  ok(declared.has(name), `index.css 定义了 --text-${name}`, '缺档');
  if (declared.has(name)) {
    ok(declared.get(name) === px, `--text-${name} = ${px}px（没被偷改）`, `实际 ${declared.get(name)}px`);
  }
}

const mapped = new Set();
for (const m of tw.matchAll(/'([a-z-]+)':\s*\['var\(--text-([a-z-]+)\)'/g)) {
  mapped.add(m[2]);
}
for (const name of Object.keys(EXPECTED)) {
  ok(mapped.has(name), `tailwind.config 的 fontSize 引用了 --text-${name}`, '令牌存在但没有任何 Tailwind 类指向它（死令牌）');
}

// fontSize 块里不许出现字面量 px —— 一旦有人写 'huge': ['19px']，整套映射就漏了。
const fontSizeBlock = tw.slice(tw.indexOf('fontSize:'), tw.indexOf('spacing:'));
const literalPx = [...fontSizeBlock.matchAll(/\[[^,\]]*?([0-9.]+px)/g)].map(m => m[0]);
ok(literalPx.length === 0, 'tailwind.config 的 fontSize 块里没有字面量 px', literalPx.join(' | '));

// ── F：状态词色阶（A134）─────────────────────────────────────────────
/**
 * 状态词是 11px 小字，靠「文字 + 颜色」两条线索。颜色若不到 4.5:1，
 * 等于把两条线索都削弱了 —— 而这类失败在任何运行时闸门里都不会红
 * （没人会去量一个 11px 灰字的对比度）。所以在这里从令牌值直接算。
 *
 * 背景取 `--tc-surface-chrome`（通讯录列表所在的面），**从 CSS 里读**，
 * 不写死 #f5f5f5 —— 表面色改了这条断言跟着走，不会变成一条过期的绿。
 */
const relLum = hex => {
  const n = parseInt(hex.replace('#', ''), 16);
  const ch = [n >> 16 & 255, n >> 8 & 255, n & 255].map(c => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
};
const contrast = (a, b) => {
  const x = relLum(a);
  const y = relLum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

const STATUS_TOKENS = ['ok', 'warn', 'danger', 'muted'];
/** 每个令牌应当出现两次：`:root` 一次（浅色）、`:root.dark` 一次（深色） */
const statusDecl = new Map();
for (const m of css.matchAll(/--tc-status-([a-z]+):\s*(#[0-9a-fA-F]{3,8})/g)) {
  if (!statusDecl.has(m[1])) statusDecl.set(m[1], []);
  statusDecl.get(m[1]).push(m[2]);
}
const chromeDecl = [...css.matchAll(/--tc-surface-chrome:\s*(#[0-9a-fA-F]{3,8})/g)].map(m => m[1]);

ok(chromeDecl.length >= 2, '--tc-surface-chrome 浅深两份都在（下面要拿它算对比度）', `找到 ${chromeDecl.length} 份`);

for (const name of STATUS_TOKENS) {
  const vals = statusDecl.get(name) ?? [];
  ok(vals.length === 2, `--tc-status-${name} 浅色与深色各定义一次`, `实际 ${vals.length} 次：${vals.join(',') || '无'}`);
}

if (chromeDecl.length >= 2) {
  STATUS_TOKENS.forEach((name, i) => {
    const vals = statusDecl.get(name) ?? [];
    if (vals.length < 2) return;
    for (const [theme, idx] of [['浅色', 0], ['深色', 1]]) {
      const ratio = contrast(vals[idx], chromeDecl[idx]);
      ok(
        ratio >= 4.5,
        `--tc-status-${name} ${theme}对 chrome 面 ≥4.5:1`,
        `${vals[idx]} on ${chromeDecl[idx]} = ${ratio.toFixed(2)}:1（11px 小字必须达标）`
      );
    }
  });
}

// 状态词必须走令牌：裸 hex 在深色下必挂一条（实测 ready #0E7A5F 只有 3.25:1）
const typesSrc = fs.readFileSync(path.join(SRC, 'types.ts'), 'utf8');
const availBlock = typesSrc.slice(typesSrc.indexOf('AVAILABILITY_META'), typesSrc.indexOf('availabilityLabelOf'));
ok(
  !/color:\s*'#/.test(availBlock),
  'AVAILABILITY_META 的 color 全部走 --tc-status-* 令牌',
  '出现裸 hex：深色主题下会不达标，且改主题时没人会想起来改这里'
);
ok(/color:\s*'var\(--tc-status-/.test(availBlock), 'AVAILABILITY_META 确实引用了 --tc-status-*', '一个都没引用');

// 每一行都要有状态词，不许只写异常行（审查报告 P0-3 的原话：
// 「三个 Agent 只有绿点，没有任何文字」）
const contactsSrc = fs.readFileSync(path.join(SRC, 'components', 'ContactsPanel.tsx'), 'utf8');
ok(
  !/availability !== 'ready'/.test(contactsSrc),
  '通讯录每一行都渲染状态词（不再只写非 ready 行）',
  '又出现了 `availability !== \'ready\'` 的判断 —— 那就退回「两种表达方式并存」'
);
ok(/data-agent-status=/.test(contactsSrc), '状态词带 data-agent-status 锚点（运行时按状态定位）', '缺锚点');

// ── H：能力 / 场景标签的文字色（A159）─────────────────────────────────
/**
 * 这两组色是**文字**（11~12px chip），不是图标。原先写死裸 hex：
 *   · CAPABILITY_META.chat #1F1F1F 在深色主题下几乎等于背景色；
 *   · SCENARIOS 六个场景色深色下只有 2.2~3.5:1。
 *
 * chip 的实际底色是「同色 10% / 12% 叠在表面色上」，所以这里**按那个底**
 * 算对比度，而不是拿白底算 —— 拿白底算会给出一个偏乐观的数，深色主题
 * 下正好漏判。表面色从 CSS 读，不写死。
 */
const mixHex = (fg, bg, p) => {
  const f = fg.replace('#', '');
  const b = bg.replace('#', '');
  const ch = i =>
    Math.round(parseInt(f.slice(i, i + 2), 16) * p + parseInt(b.slice(i, i + 2), 16) * (1 - p));
  return '#' + [0, 2, 4].map(i => ch(i).toString(16).padStart(2, '0')).join('');
};

const surfaces = new Map();
for (const name of ['chrome', 'content', 'raised']) {
  surfaces.set(
    name,
    [...css.matchAll(new RegExp(`--tc-surface-${name}:\\s*(#[0-9a-fA-F]{6})`, 'g'))].map(m => m[1])
  );
  ok(surfaces.get(name).length >= 2, `--tc-surface-${name} 浅深两份都在（下面要拿它算对比度）`, `找到 ${surfaces.get(name).length} 份`);
}

const chipBases = ['chrome', 'content', 'raised'];

function checkChipTokens(prefix, names, tintPct) {
  for (const name of names) {
    const vals = [...css.matchAll(new RegExp(`--${prefix}-${name}:\\s*(#[0-9a-fA-F]{6})`, 'g'))].map(m => m[1]);
    ok(vals.length === 2, `--${prefix}-${name} 浅色与深色各定义一次`, `实际 ${vals.length} 次：${vals.join(',') || '无'}`);
    if (vals.length < 2) continue;
    for (const [theme, idx] of [['浅色', 0], ['深色', 1]]) {
      let worst = null;
      for (const base of chipBases) {
        const bg = surfaces.get(base)?.[idx];
        if (!bg) continue;
        const tinted = mixHex(vals[idx], bg, tintPct);
        const r = contrast(vals[idx], tinted);
        if (!worst || r < worst.r) worst = { r, base, bg, tinted };
      }
      ok(
        !!worst && worst.r >= 4.5,
        `--${prefix}-${name} ${theme}在 ${Math.round(tintPct * 100)}% 同色底上 ≥4.5:1`,
        worst ? `最差 ${worst.r.toFixed(2)}:1（${worst.base} ${worst.bg} → ${worst.tinted}）` : '缺表面色'
      );
    }
  }
}

checkChipTokens('tc-cap', ['chat', 'code', 'write', 'tools', 'image', 'search'], 0.10);
checkChipTokens('tc-scn', ['work', 'qa', 'dev', 'code', 'write', 'image'], 0.12);

/**
 * 反向保护：调用方必须走令牌，且**不许**再拼十六进制后缀。
 * 令牌是 `var(...)`，`` `${color}18` `` 会变成 `var(--tc-cap-chat)18` ——
 * 浏览器直接丢弃整条声明，chip 退回透明底 + 令牌文字色，比原样更难查。
 */
const capBlock = typesSrc.slice(typesSrc.indexOf('CAPABILITY_META'), typesSrc.indexOf('EVENT_CAPABILITY_META'));
ok(!/color:\s*'#/.test(capBlock), 'CAPABILITY_META 的 color 全部走 --tc-cap-* 令牌', '出现裸 hex：深色主题下会消失');
ok(/color:\s*'var\(--tc-cap-/.test(capBlock), 'CAPABILITY_META 确实引用了 --tc-cap-*', '一个都没引用');

const scnSrc = fs.readFileSync(path.join(ROOT, 'shared', 'scenarios.ts'), 'utf8');
ok(!/color:\s*'#/.test(scnSrc), 'SCENARIOS 的 color 全部走 --tc-scn-* 令牌', '出现裸 hex：深色下场景 chip 只有 2.2~3.5:1');
ok(/color:\s*'var\(--tc-scn-/.test(scnSrc), 'SCENARIOS 确实引用了 --tc-scn-*', '一个都没引用');

const suffixHits = [];
for (const file of files) {
  const rel = path.relative(SRC, file).split(path.sep).join('/');
  const lines = blankComments(fs.readFileSync(file, 'utf8')).split(/\r?\n/);
  lines.forEach((line, i) => {
    const m = line.match(/\$\{[^}]*\.color\}[0-9a-fA-F]{2}/);
    if (m) suffixHits.push(`${rel}:${i + 1} ${m[0]}`);
  });
}
ok(
  suffixHits.length === 0,
  '没有调用方再把十六进制后缀拼到 color 上（令牌是 var()，拼了就非法）',
  suffixHits.join(' | ')
);

// ── G：可滚动内容区的「还有更多」信号（A134）──────────────────────────
/**
 * 这一节的由来：Windows 的 Chrome 用 overlay 滚动条，静止时不画。获取 Agent
 * 弹窗的内容 890px 装进 712px 的容器，用户看到的不是「可以往下滚」，而是
 * 第 4 组的分组标题被硬切在 16.73/34px 处 —— 读起来像渲染坏了。
 *
 * 三条不许退化的点：
 *   ① 渐隐只在真的溢出时挂（`[data-fade='1']`）—— 装得下时把最后一行淡掉，
 *      等于在没有更多的地方说「还有更多」，是另一种假话；
 *   ② `padding-bottom` 与渐隐同高、**引用同一个变量**，且挂在基础类上恒定
 *      不变 —— 若只在 `[data-fade='1']` 里改 padding-bottom，切换渐隐会改变
 *      `scrollHeight`，`useOverflowY` 在临界高度下振荡或留下错配；
 *   ③ 用 mask 而不是盖一层渐变 div —— 弹窗是半透明玻璃面，渐变层要跟它
 *      配平颜色（浅色/深色/玻璃态各一套），mask 只需要把自己淡成透明。
 */
const fadeBaseStart = css.indexOf('.tc-scroll-fade {');
const fadeBaseBlock = fadeBaseStart >= 0 ? css.slice(fadeBaseStart, css.indexOf('}', fadeBaseStart)) : '';
const fadeRule = css.slice(css.indexOf(".tc-scroll-fade[data-fade='1']"));
const fadeBlock = fadeRule.slice(0, fadeRule.indexOf('}'));
const fadeHasConstantPadding = (baseBlock, stateBlock) =>
  /padding-bottom:\s*var\(--tc-fade-h\)/.test(baseBlock) && !/padding-bottom\s*:/.test(stateBlock);
/**
 * 按 `;` 切成一条条声明再逐条看。
 *
 * **不能**在整块文本上跑 `/mask-image:.*var\(--tc-fade-h\)/` ——
 * `-webkit-mask-image` 里也含 `mask-image:` 这个子串，只要前缀那条是对的，
 * 标准那条写死成别的值也照样绿。而 Chromium 里**后写的标准属性赢**，
 * 于是「闸门绿、界面却不是你以为的那样」。（本闸门第一版就是这样，
 * 反向探针当场抓出来的。）
 */
const fadeDecls = fadeBlock
  .split(';')
  .map(d => d.trim())
  .filter(Boolean);
const maskDecls = fadeDecls.filter(d => /(^|-)mask-image\s*:/.test(d));
ok(fadeRule.startsWith(".tc-scroll-fade[data-fade='1']"), '存在 .tc-scroll-fade 的溢出态规则', '没找到选择器');
ok(/--tc-fade-h:\s*\d+px/.test(fadeBlock), '渐隐高度是一个变量（--tc-fade-h）', '写死了数字就没人能同步改');
ok(
  fadeBaseStart >= 0 && fadeBaseStart < css.indexOf(".tc-scroll-fade[data-fade='1']") &&
    fadeHasConstantPadding(fadeBaseBlock, fadeBlock),
  'padding-bottom 在基础类上引用 --tc-fade-h 且恒定，溢出态不改它',
  `base=${fadeBaseStart >= 0} / 溢出态仍改 padding-bottom 会让 scrollHeight 随渐隐回写变化`
);
ok(
  !fadeHasConstantPadding(fadeBaseBlock, fadeBlock + '\n  padding-bottom: var(--tc-fade-h);') &&
    !fadeHasConstantPadding(fadeBaseBlock.replace(/padding-bottom:[^;]+;/, ''), fadeBlock),
  '反向探针：溢出态改 padding 或基础类缺 padding 都必须判红',
  '探针仍然绿 = 上一条断言没钉住恒定底留白'
);
ok(maskDecls.length === 2, '两条 mask 声明都在（-webkit- 前缀 + 标准）', `实际 ${maskDecls.length} 条：${maskDecls.join(' | ')}`);
ok(
  maskDecls.length === 2 && maskDecls.every(d => /var\(--tc-fade-h\)/.test(d)),
  '两条 mask 都引用同一个变量',
  '只改一条 = 闸门绿但浏览器用另一条，等于没改'
);
ok(
  !/background[^:]*:\s*linear-gradient/.test(fadeBlock),
  '用 mask 淡出，不盖渐变层',
  '玻璃面上盖不透明渐变层，深色/玻璃态会露馅'
);

const dialogSrc = fs.readFileSync(path.join(SRC, 'components', 'GetAgentsDialog.tsx'), 'utf8');
ok(/useOverflowY/.test(dialogSrc), '获取 Agent 弹窗接了 useOverflowY（真的判断有没有溢出）', '没接 = 遮罩要么不出现要么乱出现');
ok(
  /className="tc-scroll-fade[^"]*overflow-y-auto"/.test(dialogSrc),
  '滚动区挂了 tc-scroll-fade',
  '类没挂上，规则再对也不生效'
);
ok(/data-fade=\{overflowing \? '1' : undefined\}/.test(dialogSrc), '滚动区按溢出状态挂 data-fade', '缺这条，渐隐永远不开');

const traceSrc = fs.readFileSync(path.join(SRC, 'components', 'AgentTrace.tsx'), 'utf8');

/**
 * 轨迹滚动区的判据只钉「类清单里同时有 tc-scroll-fade 和 tc-trace-scroll」，
 * 不钉类的顺序与数量 —— 11-22 的 v2 行容器在后面追加了 `tcv2-rows`，
 * 旧断言写死整串 className 就把「多加一个布局类」误判成「换了第二套写法」。
 * 先在 `data-trace-scroll` 所在的那个 <div> 标签内取 className，避免整文件正则
 * 撞到别处的同类名。
 */
function traceScrollTag(src) {
  // 文件头注释里也会提到 `[data-trace-scroll]`，必须跳过没有 <div/className 的那次命中。
  for (const m of src.matchAll(/data-trace-scroll/g)) {
    const start = src.lastIndexOf('<div', m.index);
    const end = src.indexOf('>', m.index);
    if (start < 0 || end <= start) continue;
    const tag = src.slice(start, end);
    if (/className="[^"]*"/.test(tag)) return tag;
  }
  return '';
}

function traceScrollTagUsesSharedFade(tag) {
  const classes = (tag.match(/className="([^"]*)"/)?.[1] ?? '').split(/\s+/).filter(Boolean);
  return classes.includes('tc-trace-scroll') &&
    classes.includes('tc-scroll-fade') &&
    /data-fade=\{overflowing \? '1' : undefined\}/.test(tag);
}

const traceTag = traceScrollTag(traceSrc);
ok(
  traceScrollTagUsesSharedFade(traceTag),
  '轨迹滚动区复用同一个 tc-scroll-fade（不是第二套写法）',
  '类清单里缺 tc-trace-scroll / tc-scroll-fade，或缺 data-fade 溢出态绑定'
);

// 反向探针：判据必须在「去掉共享类」与「去掉溢出态绑定」两种变异下变红，
// 否则这条断言可能因为别处的同名文本而假绿。
ok(
  !traceScrollTagUsesSharedFade(traceTag.replace(/\btc-scroll-fade\b/, '')),
  '反向探针：去掉 tc-scroll-fade 必须判红',
  '探针仍然绿 = 上一条断言没真正钉住共享类'
);
ok(
  !traceScrollTagUsesSharedFade(traceTag.replace(/data-fade=\{[^}]*\}/, '')),
  '反向探针：去掉 data-fade 必须判红',
  '探针仍然绿 = 上一条断言没真正钉住溢出态'
);

// 清单页里不许再逐张卡画「重新检测」：它是全局动作（全量 probe），
// 画在每张卡上等于伪装成行级动作，且底栏那颗常驻可见、不需要第二入口。
const installSrc = fs.readFileSync(path.join(SRC, 'components', 'InstallCard.tsx'), 'utf8');
ok(
  /const canReprobe = !!onReprobe && !bare;/.test(installSrc),
  '清单页（bare）不再逐张卡画「重新检测」',
  '同一个全局动作在一屏里出现 5 次，主次被稀释'
);
ok(/const hasActions = canCopy \|\| canOpen \|\| docsUrl \|\| canFillKey \|\| canReprobe;/.test(installSrc) &&
  /\{hasActions && \(/.test(installSrc), '至少有一个可用操作才渲染安装卡按钮行');

// F：紧凑动作走 CompactButton，表单采用常规规格。
const SIZE_BASELINE = { Button: 0, Input: 0, Select: 0 };
const sizeSmall = { Button: 0, Input: 0, Select: 0 };
const sizeSmallByFile = new Map();

for (const file of files) {
  if (!/\.tsx$/.test(file)) continue;
  const rel = path.relative(SRC, file).split(path.sep).join('/');
  const lines = blankComments(fs.readFileSync(file, 'utf8')).split(/\r?\n/);
  lines.forEach((line, i) => {
    if (!/size="small"/.test(line)) return;
    // 向上找最近的开标签：JSX 里 `size` 与组件名常常隔好几行
    let kind = null;
    for (let k = i; k >= Math.max(0, i - 8); k--) {
      const m = lines[k].match(/<(Button|Input|Select|Tag|Loading|Link|Textarea)\b/);
      if (m) {
        kind = m[1];
        break;
      }
    }
    if (!kind || !(kind in sizeSmall)) return;
    sizeSmall[kind]++;
    const key = `${kind} @ ${rel}`;
    sizeSmallByFile.set(key, (sizeSmallByFile.get(key) ?? 0) + 1);
  });
}

for (const [kind, base] of Object.entries(SIZE_BASELINE)) {
  const now = sizeSmall[kind];
  /**
   * 变多时把分布一起打出来。
   *
   * 只报「多了 1 处」的话，得自己去翻 8 个文件找是哪一处 —— 上一轮我就是在
   * 这一步靠 `--dump` 反复来回。按 kind 过滤一下就有了。
   */
  const byFile =
    now > base
      ? [...sizeSmallByFile.entries()]
          .filter(([k]) => k.startsWith(`${kind} @ `))
          .sort((a, b) => b[1] - a[1])
          .map(([k, n]) => `${k.slice(kind.length + 3)}×${n}`)
          .join(' · ')
      : '';
  ok(
    now <= base,
    `[F] 裸 <${kind} size="small"> 只许减不许增（基线 ${base}，当前 ${now}）`,
    now > base
      ? `多了 ${now - base} 处 —— 新控件请走 .tc-btn-* 或默认尺寸，别加第三套；` +
        `现分布：${byFile}`
      : now < base
        ? `已降到 ${now}，可以把 SIZE_BASELINE 下调到 ${now}`
        : undefined
  );
}

if (DUMP) {
  console.log('\nsize="small" 欠账分布（Button / Input / Select）：');
  const rows = [...sizeSmallByFile.entries()].sort((a, b) => b[1] - a[1]);
  if (rows.length === 0) console.log('  （无）');
  for (const [k, v] of rows) console.log(`  ${String(v).padStart(2)}  ${k}`);
  console.log('');
}

// ── 输出 ────────────────────────────────────────────────────────────
if (DUMP) {
  console.log(`\n命中明细（含白名单放行，共 ${hits.length} 处）：`);
  if (hits.length === 0) console.log('  （无）');
  for (const h of hits) {
    console.log(`  ${h.passed ? '⊘ 白名单' : '✗ 违规'}  ${h.rel}:${h.line}  [${h.rule.id}] ${h.text}`);
    console.log(`           ${h.snippet}`);
  }
  console.log('');
}

console.log(`\n设计系统写法审计：${total - failures.length}/${total} 通过`);
if (failures.length) {
  console.log('\n失败项：');
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exit(1);
}
console.log('✓ 全部通过\n');
