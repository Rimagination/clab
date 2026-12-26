/**
 * Pi headless 配置与凭据闸门。
 *
 * 守住「打开 Pi 不依赖桌面端、不改写配置也能立即回复」所依赖的四条：
 *   - 默认模型从 `~/.pi/agent/settings.json` 实时读取；
 *   - 凭据按默认 provider：auth.json → models.json → 对应环境变量；
 *   - 配置变化后目录指纹失效，旧缓存目录里的陈旧模型回退到默认模型；
 *   - 无关环境变量（例如残留的 OPENAI_API_KEY）不能把 Pi 误报成已登录。
 *
 * 运行：npx tsx scripts/verify-pi-headless.ts
 */
import './lib/temp-data-dir.js';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  PI_AUTH_ENV_KEYS,
  filterPiModelRefsForConfig,
  hasPiConfigFiles,
  inspectPiDefaultCredential,
  piConfigFingerprint,
  readPiConfiguredModels,
  readPiDefaultModel,
  readPiExplicitProviders,
} from '../server/agents/piConfig.js';
import { findDef } from '../server/agents/definitions.js';
import { CliAdapter } from '../server/agents/adapters/cli.js';
import {
  __setCatalogStateForTest,
  getCachedDefaultModelForAgent,
  getDefaultModelForAgent,
  isCatalogModel,
  isStaleCatalogModel,
  parsePiModels,
} from '../server/agents/modelCatalog.js';
import {
  resolveStoredModelForAgent,
  setStaleCatalogModelLookup,
} from '../server/model-routing.js';

let pass = 0;
let fail = 0;
const failures: string[] = [];
function ok(cond: unknown, name: string, extra = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${extra ? `  [${extra}]` : ''}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  ✗ ${name}${extra ? `  [${extra}]` : ''}`);
  }
}
function eq(actual: unknown, expected: unknown, name: string) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  ok(a === b, name, a === b ? '' : `got ${a}, want ${b}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'clab-pi-headless-'));
const HOME = path.join(TMP, 'home');
const agentDir = path.join(HOME, '.pi', 'agent');
fs.mkdirSync(agentDir, { recursive: true });

function writeAgent(name: string, content: unknown): void {
  fs.writeFileSync(
    path.join(agentDir, name),
    typeof content === 'string' ? content : JSON.stringify(content, null, 2),
    'utf8'
  );
}
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of PI_AUTH_ENV_KEYS) delete env[key];
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY']) delete env[key];
  return { ...env, ...extra };
}
function setProcessEnv(next: NodeJS.ProcessEnv): () => void {
  const keys = new Set([...Object.keys(next), ...PI_AUTH_ENV_KEYS, 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'USERPROFILE', 'HOME']);
  const saved = new Map<string, string | undefined>();
  for (const key of keys) saved.set(key, process.env[key]);
  for (const key of PI_AUTH_ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(next)) {
    if (value !== undefined) process.env[key] = value;
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

const DEFAULT_MODEL = 'paratera/DeepSeek-V4.1-Flash-1017';
const LITERAL_KEY = `sk-${randomUUID()}`;

try {
  console.log('\n[1] 默认模型与 models.json');
  writeAgent('settings.json', { defaultProvider: 'paratera', defaultModel: 'DeepSeek-V4.1-Flash-1017' });
  writeAgent('models.json', {
    providers: {
      paratera: {
        baseUrl: 'https://example.invalid/v1',
        api: 'openai-completions',
        models: ['DeepSeek-V4.1-Flash-1017', { id: 'DeepSeek-V4-Pro-0813' }],
      },
      other: { models: ['other/x', 'y'] },
    },
  });
  writeAgent('auth.json', {});

  eq(readPiDefaultModel(HOME), DEFAULT_MODEL, '默认模型拼成 provider/model');
  writeAgent('settings.json', { defaultProvider: 'paratera', defaultModel: DEFAULT_MODEL });
  eq(readPiDefaultModel(HOME), DEFAULT_MODEL, '已带 provider 前缀时不重复拼接');
  writeAgent('settings.json', { defaultModel: 'solo-model' });
  eq(readPiDefaultModel(HOME), 'solo-model', '缺 defaultProvider 时保留模型名');
  writeAgent('settings.json', '{broken json');
  eq(readPiDefaultModel(HOME), undefined, '坏 JSON 不臆造默认模型');
  writeAgent('models.json', '{broken json');
  eq(readPiConfiguredModels(HOME), [], '坏 models.json 静默降级');
  writeAgent('models.json', {
    providers: {
      paratera: { models: ['DeepSeek-V4.1-Flash-1017', { id: 'DeepSeek-V4-Pro-0813' }] },
      other: { models: ['other/x', 'y'] },
    },
  });
  eq(
    readPiConfiguredModels(HOME),
    [DEFAULT_MODEL, 'paratera/DeepSeek-V4-Pro-0813', 'other/x', 'other/y'],
    'models.json 字符串与对象模型都归一成 provider/model'
  );
  eq(
    [...readPiExplicitProviders(HOME)].sort(),
    ['other', 'paratera'],
    '显式 provider 来自 models.json 与默认 provider'
  );
  eq(
    filterPiModelRefsForConfig(
      [DEFAULT_MODEL, 'openai/gpt-5-mini', 'other/x', 'env-only/model'],
      HOME
    ),
    [DEFAULT_MODEL, 'other/x'],
    '有显式配置时剔除仅靠环境变量出现的 provider 模型'
  );
  writeAgent('settings.json', { defaultProvider: 'openai', defaultModel: 'gpt-5-mini' });
  writeAgent('models.json', { providers: {} });
  writeAgent('auth.json', {});
  eq(
    filterPiModelRefsForConfig(['openai/gpt-5-mini', 'paratera/other'], HOME),
    ['openai/gpt-5-mini'],
    '默认 provider 走环境变量凭据时保留该 provider 的模型'
  );
  writeAgent('settings.json', {});
  writeAgent('models.json', { providers: {} });
  writeAgent('auth.json', {});
  eq(
    filterPiModelRefsForConfig(['openai/gpt-5-mini'], HOME),
    ['openai/gpt-5-mini'],
    '完全无显式配置时保留环境驱动的模型清单'
  );
  writeAgent('settings.json', { defaultProvider: 'paratera', defaultModel: 'DeepSeek-V4.1-Flash-1017' });
  writeAgent('models.json', {
    providers: {
      paratera: { models: ['DeepSeek-V4.1-Flash-1017', { id: 'DeepSeek-V4-Pro-0813' }] },
      other: { models: ['other/x', 'y'] },
    },
  });
  ok(hasPiConfigFiles(HOME), '检测到 Pi 配置文件');

  console.log('\n[2] 默认 provider 凭据解析');
  writeAgent('settings.json', { defaultProvider: 'paratera', defaultModel: 'DeepSeek-V4.1-Flash-1017' });
  writeAgent('auth.json', {});
  writeAgent('models.json', {
    providers: { paratera: { apiKey: LITERAL_KEY, models: ['DeepSeek-V4.1-Flash-1017'] } },
  });
  const lit = inspectPiDefaultCredential(HOME, cleanEnv());
  ok(lit.configured && lit.source === 'models.json', 'models.json 字面量 apiKey 视为已配置', String(lit.source));
  ok(!JSON.stringify(lit).includes(LITERAL_KEY), '返回结果不泄漏 apiKey');

  writeAgent('models.json', {
    providers: { paratera: { apiKey: '$PARATERA_KEY', models: ['DeepSeek-V4.1-Flash-1017'] } },
  });
  ok(!inspectPiDefaultCredential(HOME, cleanEnv()).configured, '环境变量引用缺失时不假装已配置');
  ok(
    inspectPiDefaultCredential(HOME, cleanEnv({ PARATERA_KEY: 'fixture-key' })).configured,
    '环境变量引用存在时视为已配置'
  );

  writeAgent('auth.json', { paratera: { type: 'api_key', key: LITERAL_KEY } });
  writeAgent('models.json', { providers: { paratera: { models: ['DeepSeek-V4.1-Flash-1017'] } } });
  const fromAuth = inspectPiDefaultCredential(HOME, cleanEnv());
  ok(fromAuth.configured && fromAuth.source === 'auth.json', 'auth.json 优先于 models.json', String(fromAuth.source));
  ok(!JSON.stringify(fromAuth).includes(LITERAL_KEY), 'auth.json 凭据值不外泄');

  writeAgent('auth.json', { paratera: '' });
  writeAgent('models.json', { providers: { paratera: { models: ['DeepSeek-V4.1-Flash-1017'] } } });
  ok(!inspectPiDefaultCredential(HOME, cleanEnv()).configured, '空字符串 auth.json 条目不算已登录');

  writeAgent('settings.json', { defaultProvider: 'openai', defaultModel: 'gpt-5-mini' });
  writeAgent('auth.json', {});
  writeAgent('models.json', { providers: {} });
  const builtin = inspectPiDefaultCredential(HOME, cleanEnv({ OPENAI_API_KEY: 'fixture-env-key' }));
  ok(builtin.configured && builtin.source === 'env' && builtin.envKey === 'OPENAI_API_KEY',
    '内置 provider 走对应环境变量', String(builtin.envKey));

  console.log('\n[3] 目录指纹与旧模型回退');
  writeAgent('settings.json', { defaultProvider: 'paratera', defaultModel: 'DeepSeek-V4.1-Flash-1017' });
  writeAgent('auth.json', {});
  writeAgent('models.json', {
    providers: {
      paratera: {
        apiKey: LITERAL_KEY,
        models: ['DeepSeek-V4.1-Flash-1017', 'DeepSeek-V4-Pro-0813'],
      },
    },
  });
  const fpBase = piConfigFingerprint(HOME, cleanEnv());
  ok(piConfigFingerprint(HOME, cleanEnv()) === fpBase, '相同配置指纹稳定');
  ok(piConfigFingerprint(HOME, cleanEnv({ OPENAI_API_KEY: 'present' })) !== fpBase,
    '相关环境变量出现会改变指纹');
  writeAgent('settings.json', { defaultProvider: 'paratera', defaultModel: 'DeepSeek-V4.1-Flash-1017', extra: 1 });
  ok(piConfigFingerprint(HOME, cleanEnv()) !== fpBase, '配置文件变化会改变指纹');
  writeAgent('settings.json', { defaultProvider: 'paratera', defaultModel: 'DeepSeek-V4.1-Flash-1017' });

  // 让 os.homedir() 指向夹具，验证无参调用与检查逻辑接到同一份配置。
  const restoreEnv = setProcessEnv(cleanEnv({ USERPROFILE: HOME, HOME }));
  try {
    eq(piConfigFingerprint(), piConfigFingerprint(HOME, process.env), '无参指纹与显式夹具一致');

    const def = findDef('pi');
    ok(Boolean(def), '定义表里能定位 pi');
    if (def) {
      const adapter = new CliAdapter(def);
      const auth = (adapter as unknown as { checkAuth(): { ok: boolean; hint: string; declared: boolean } }).checkAuth();
      ok(auth.ok && auth.hint.includes('DeepSeek-V4.1-Flash-1017') && auth.hint.includes('未校验'),
        'checkAuth 以 Pi 默认 provider 的凭据为准', auth.hint);
      ok(!auth.hint.includes(LITERAL_KEY), 'checkAuth 文案不泄漏 Key');

      writeAgent('models.json', {
        providers: { paratera: { models: ['DeepSeek-V4.1-Flash-1017'] } },
      });
      process.env.OPENAI_API_KEY = 'stale-unrelated-key';
      const missing = (adapter as unknown as { checkAuth(): { ok: boolean; hint: string } }).checkAuth();
      ok(!missing.ok && missing.hint.includes('缺少可用凭据'),
        '无关 OPENAI_API_KEY 不能把默认 provider 误报为已配置', missing.hint);
      delete process.env.OPENAI_API_KEY;

      writeAgent('models.json', {
        providers: {
          paratera: {
            apiKey: LITERAL_KEY,
            models: ['DeepSeek-V4.1-Flash-1017', 'DeepSeek-V4-Pro-0813'],
          },
        },
      });
      const fp = piConfigFingerprint();
      __setCatalogStateForTest({
        version: 4,
        fetchedAt: Date.now(),
        agents: { pi: [DEFAULT_MODEL, 'openai/gpt-5-mini'] },
        providers: {},
        details: {},
        defaults: { pi: DEFAULT_MODEL },
        fingerprints: { pi: fp },
      } as never);
      const freshDefault = await getDefaultModelForAgent('pi');
      eq(freshDefault, DEFAULT_MODEL, 'getDefaultModelForAgent 实时读取 settings');
      eq(getCachedDefaultModelForAgent('pi'), DEFAULT_MODEL, 'getCachedDefaultModelForAgent 同样实时读取');
      ok(!isStaleCatalogModel('pi', DEFAULT_MODEL), '当前默认模型永不判旧');
      ok(isStaleCatalogModel('pi', 'openai/gpt-5-mini'),
        '仅靠环境变量出现在旧缓存里的 openai 模型判旧');
      ok(isStaleCatalogModel('pi', 'gone/model'), '不在目录与配置里的模型判旧');
      ok(!isStaleCatalogModel('pi', 'paratera/DeepSeek-V4-Pro-0813'),
        'models.json 声明但 Enum 未列出的模型不判旧（用户可手动指定）');
      ok(!isCatalogModel('pi', 'openai/gpt-5-mini') && isCatalogModel('pi', DEFAULT_MODEL),
        '动态目录校验按显式 provider 过滤环境残留模型');

      setStaleCatalogModelLookup(isStaleCatalogModel);
      eq(resolveStoredModelForAgent('pi', 'gone/model'), undefined,
        '失效旧模型路由时回退 undefined（交给 Pi 默认模型）');
      eq(resolveStoredModelForAgent('pi', 'openai/gpt-5-mini'), undefined,
        '旧会话保存的环境残留模型回退到 Pi 默认模型');
      eq(resolveStoredModelForAgent('pi', DEFAULT_MODEL), DEFAULT_MODEL,
        '有效模型原样透传');

      __setCatalogStateForTest({
        version: 4,
        fetchedAt: Date.now(),
        agents: { pi: [DEFAULT_MODEL, 'openai/gpt-5-mini'] },
        providers: {},
        details: {},
        defaults: { pi: DEFAULT_MODEL },
      } as never);
      ok(isStaleCatalogModel('pi', 'openai/gpt-5-mini'),
        '旧版缓存（无指纹）里除默认外的模型先回退，触发重新枚举');
      eq(resolveStoredModelForAgent('pi', 'openai/gpt-5-mini'), undefined,
        '旧版 Pi 会话的陈旧选择回退到默认模型');

      eq(parsePiModels(
        'provider   model   context  max-out  thinking  images\n' +
        'paratera   DeepSeek-V4.1-Flash-1017  128K  8K  yes  no\n' +
        'warning: startup lookup failed\n' +
        'openai  gpt-5-mini\n'
      ).map(e => e.id), [DEFAULT_MODEL, 'openai/gpt-5-mini'], 'Pi 表格解析保留 provider/model 并跳过警告');
    }
  } finally {
    setStaleCatalogModelLookup(null);
    __setCatalogStateForTest(null);
    restoreEnv();
  }
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n=== ${pass}/${pass + fail} 通过 ===`);
if (fail > 0) {
  console.log('失败项：\n  - ' + failures.join('\n  - '));
  process.exit(1);
}
console.log('✓ Pi 默认模型、凭据、配置指纹与旧模型回退符合预期');
