/**
 * 权限模式选项呈现闸门（UI 审查 P1）。
 *
 * 权限模式现由 ChatInput 选择。核对显示名、风险说明、实际写入的枚举和图标颜色。
 * 设置页管理规则和授权。若它重新提供模式选择，继续检查下述约束。
 *
 * 设置页「Agent 权限模式」下拉里，危险档 bypassPermissions
 * 曾显示成英文原词 + 绿色字——绿色暗示「安全」，把「完全访问」显示成绿色
 * 是会让人放松警惕的误导。诊断指出后修法：
 *   ① 选项名走 i18n key（ChatInput 同一组文案，中英一致），不再显示英文原词；
 *   ② 危险档 label + desc 都用危险色 --tc-status-danger，不再用 success 绿；
 *   ③ 每个选项带 data-permission-mode 标记，便于运行时定位。
 *
 * 为什么用静态源码契约：这是纯渲染呈现，真浏览器截图要起 dist，成本高且
 * 颜色值在 CSS 变量层；用剥注释 + 锚行首的静态判据即可钉住「实现没退回」。
 * 反向探针 --probe=revert 把选项退回英文 label + 绿色，判据必须变红。
 *
 * 运行：node scripts/verify-permission-mode-display.mjs
 *       node scripts/verify-permission-mode-display.mjs --probe=revert
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILE = path.join(ROOT, 'src/components/SettingsPage.tsx');
const ENUM = fs.readFileSync(path.join(ROOT, 'src/components/EnumSelect.tsx'), 'utf8');
const STYLES = fs.readFileSync(path.join(ROOT, 'src/settings-select.css'), 'utf8');

const PROBE = process.argv.includes('--probe=revert');

/** 剥掉 /* *\/ 块注释与 // 行注释，避免注释里的示例字串造成假绿。 */
function stripComments(s) {
  return s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}
const line = (s, re) => s.split('\n').some(l => re.test(l));

let pass = 0;
let fail = 0;
const failures = [];
function ok(cond, name) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}`); }
}

let src = stripComments(fs.readFileSync(FILE, 'utf8'));
if (PROBE) {
  // 把实现退回坏版本：labelKey → 英文原词 label、danger → 普通色
  src = src
    .replace(/labelKey: 'chat\.permission\.default', descKey: 'chat\.permission\.defaultDesc'/, "label: 'default', descKey: 'chat.permission.defaultDesc'")
    .replace(/labelKey: 'chat\.permission\.bypass',\n\s*descKey: 'chat\.permission\.bypassDesc',\n\s*danger: true,/, "label: 'bypassPermissions', descKey: 'chat.permission.bypassDesc',")
    .replace(/label: t\(mode\.labelKey\)/g, 'label: mode.label')
    .replace(/tone: mode\.danger \? 'danger' : undefined/g, 'tone: undefined');
}

/** 只取「权限模式下拉」这一段渲染代码，避免别处的 success 绿造成假红。 */
function dropdownBody(s) {
  const start = s.indexOf('PERMISSION_MODES.map');
  if (start < 0) return '';
  const end = s.indexOf('/>', start);
  return s.slice(start, end > start ? end : start + 1200);
}

function contract(s) {
  const dd = dropdownBody(s);
  return {
    // 常量用 labelKey（i18n）而非英文原词 label
    labelKeyUsed: /labelKey:\s*'chat\.permission\.default'/.test(s) &&
      /labelKey:\s*'chat\.permission\.bypass'/.test(s),
    noRawEnglishLabel:
      !/label:\s*'bypassPermissions'/.test(s) &&
      !/label:\s*'default'/.test(s),
    bypassMarkedDanger: /value:\s*'bypassPermissions'[\s\S]{0,160}danger:\s*true/.test(s),
    // 渲染用 t(labelKey) 出中文，而非 mode.label 英文
    renderUsesI18n: /label: t\(mode\.labelKey\), hint: t\(mode\.descKey\)/.test(dd),
    noSuccessGreen: dd.length > 0 && !/var\(--td-success-color\)/.test(dd),
    dangerColorApplied: /tone: mode\.danger \? 'danger' : undefined/.test(dd) &&
      /data-tone=\{option\.tone\}/.test(ENUM) &&
      /\.clab-select__option\[data-tone='danger'\][^{}]+\.clab-select__option-hint\s*\{\s*color: var\(--tc-status-danger\)/.test(STYLES),
    dataMarker: /optionAttrs=\{value => \(\{ 'data-permission-mode': value \}\)\}/.test(dd),
  };
}

const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
// Isolate the selector before stripping comments. File accept patterns such as image/* are not comments.
const input = read('src/components/ChatInput.tsx');
let chat = stripComments(input.slice(0, input.indexOf('export function ChatInput')) +
  input.slice(input.indexOf('<div data-permission-mode-select>')));
const zh = read('src/i18n/zh.ts');
const en = read('src/i18n/en.ts');
const styles = stripComments(read('src/index.css'));
if (PROBE) {
  chat = chat.replace("shortKey: 'chat.permission.bypass'", "shortKey: 'bypassPermissions'")
    .replaceAll('t(config.shortKey)', 'mode').replace('--tc-perm-bypass', '--td-success-color');
}
const option = chat.match(/'bypassPermissions':\s*\{([\s\S]*?)\n\s*\},/)?.[1] || '';
const composer = chat.slice(chat.indexOf('<div data-permission-mode-select>')).split('</Select>')[0];
console.log('— 对话框权限模式 —');
const c = {
  labelKeyUsed: option.includes("shortKey: 'chat.permission.bypass'"),
  renderUsesI18n: composer.includes('label={t(config.shortKey)}') && composer.includes('>{t(config.shortKey)}</span>'),
  bypassWarning: option.includes("descKey: 'chat.permission.bypassDesc'") &&
    /content=\{continuation \? <>\{t\(currentModeConfig\.descKey\)\}.*: t\(currentModeConfig\.descKey\)\}/.test(composer) &&
    /'chat.permission.bypassDesc': '[^']*危险/.test(zh) && /'chat.permission.bypassDesc': '[^']*dangerous/.test(en),
  fullAccess: zh.includes("'chat.permission.bypass': '完全访问'") &&
    en.includes("'chat.permission.bypass': 'Full access'") &&
    read('shared/scenarios.ts').includes("bypassPermissions: '完全访问'"),
  neutralIcon: option.includes('var(--tc-perm-bypass)') && /--tc-perm-bypass:\s*var\(--td-text-color-primary\)/.test(styles)
    && !/--tc-perm-bypass:[^;]*success/.test(styles) && !/success-color/.test(composer),
  modeValue: composer.includes('value={permissionMode}') && composer.includes('value={mode}')
    && composer.includes('onPermissionModeChange(value as PermissionMode)'),
};
if (/PERMISSION_MODES|bypassPermissions|chat\.permission\.bypass/.test(src)) {
  for (const [k, v] of Object.entries(contract(src))) ok(v, '设置页 ' + k);
} else {
  ok(src.includes('<PermissionRulesPanel') && src.includes('<PermissionGrantsSection'), '设置页保留权限规则与授权管理');
}
for (const [k, v] of Object.entries(c)) ok(v, `契约：${k}`);

if (PROBE) {
  const red = Object.entries(c).filter(([, v]) => !v).map(([k]) => k);
  ok(red.length > 0 && !c.labelKeyUsed && !c.renderUsesI18n,
    `[probe=revert] 退回英文 label + 绿色后，labelKeyUsed/renderUsesI18n 判红`, `红=${red.join(',')}`);
}

console.log(`\n=== 权限模式选项呈现：${pass}/${pass + fail} 通过 ===`);
if (fail) {
  console.log('失败项：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exitCode = 1;
}
