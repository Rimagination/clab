/**
 * 从 Agent **自己的配置文件**里读模型清单。
 *
 * ## 为什么需要这一层
 *
 * `modelCatalog.ts` 只能接「CLI 有枚举命令」的 Agent。ZCode 属于另一种：
 * 它没有 `--model`，也没有任何枚举子命令，但模型清单就写在
 * `~/.zcode/v2/provider_config.json` 里。
 *
 * ## 读什么、不读什么
 *
 * | 文件 | 读它做什么 |
 * |---|---|
 * | `~/.zcode/v2/config.json` | 只用来判断本机有没有 ZCode 配置；内置套餐不在菜单里当假选项 |
 * | `~/.zcode/v2/provider_config.json` | 自定义 provider 的 `personalModelIds`（可独立调用的模型） |
 * | `~/.zcode/cli/rollout/model-io-*.jsonl` | 最近一次真正跑过的 provider 与模型 |
 *
 * **不读 `db.sqlite`**，也不输出任何带凭据的字段：本模块只取 provider 名称、
 * 模型名与接口类型，凭据留在 `shared-providers.ts` 的临时 overlay 文件里。
 *
 * ## 切换边界
 *
 * 读配置是只读的，但 ZCode 支持按轮读取临时 personal provider overlay：
 * `shared-providers.ts` 据此构造临时文件，`cli.ts` 只把该文件路径传给子进程，
 * **不改写** `~/.zcode` 下的用户配置。账号套餐与登录仍由 ZCode 自己管理，
 * 所以清单里保留一条「跟随 ZCode 设置」的真实入口。
 */
import fs from 'fs';
import path from 'path';
import type { ModelOption } from './modelCatalog.js';
import { ZCODE_NATIVE_MODEL, encodeZcodeModelId } from '../../shared/zcode-model.js';

export interface AgentConfigModels {
  models: ModelOption[];
  /** 该 Agent 当前默认或最近实际使用、且能在清单里指认出来的条目 */
  currentModel?: string;
  /** 界面上要显示的一句解释（切换范围与不改写配置的边界） */
  note?: string;
  /**
   * 这份清单里的模型能否在**本应用内**切换。
   *
   * 缺省 false。ZCode 通过临时 provider overlay 按轮切换，Kimi Code 的
   * `-m/--model` 直接生效；两者都由配置读取层显式声明。
   */
  selectable?: boolean;
}

/**
 * 套餐状态的中文说明。认不出的状态直接显示原文，不翻译成猜的意思。
 *
 * 导出是因为 `accountProbe.ts` 读同一份 `coding-plan-cache.json` —— 与账号
 * 区块共用同一套标签，避免两处对同一状态给出不同说法。
 */
export const PLAN_STATUS_LABEL: Record<string, string> = {
  available: '可用',
  unavailable: '不可用',
};

export const PLAN_REASON_LABEL: Record<string, string> = {
  coding_plan_not_entitled: '未订阅该套餐',
  coding_plan_not_connected: '未连接',
  coding_plan_not_authenticated: '未登录',
};

/** 套餐状态快照的有效期（与 `accountProbe.ts` 的 `STALE_MS` 同值）。 */
export const PLAN_SNAPSHOT_STALE_MS = 24 * 60 * 60 * 1000;

function readJson(file: string): any | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function homeDir(): string | undefined {
  return process.env.USERPROFILE || process.env.HOME || undefined;
}

/** 最近一次真正跑过的 provider 与模型。 */
function readZcodeLastModel(v2Dir: string): { providerId?: string; modelId: string } | undefined {
  const rolloutDir = path.join(path.dirname(v2Dir), 'cli', 'rollout');
  let newest: { file: string; mtime: number } | undefined;
  try {
    for (const name of fs.readdirSync(rolloutDir)) {
      if (!name.startsWith('model-io-') || !name.endsWith('.jsonl')) continue;
      const file = path.join(rolloutDir, name);
      const mtime = fs.statSync(file).mtimeMs;
      if (!newest || mtime > newest.mtime) newest = { file, mtime };
    }
  } catch {
    return undefined;
  }
  if (!newest) return undefined;

  let fd: number | undefined;
  try {
    fd = fs.openSync(newest.file, 'r');
    const buf = Buffer.alloc(262144);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, n).toString('utf8').replace(/^\uFEFF/, '');
    const firstLine = text.split('\n')[0] ?? '';
    try {
      const obj = JSON.parse(firstLine) as { model?: { modelId?: unknown; providerId?: unknown } };
      const modelId = obj?.model?.modelId;
      if (typeof modelId === 'string' && modelId) {
        const providerId = obj?.model?.providerId;
        return {
          modelId,
          ...(typeof providerId === 'string' && providerId ? { providerId } : {}),
        };
      }
    } catch {
      // 第一条被窗口截断（这些行里有整段错误堆栈，动辄几十 KB）——
      // 退化成只解析第一个 `"model":{…}` 块里的两个字段。
    }
    const block = text.match(/"model"\s*:\s*\{([^{}]*)\}/)?.[1] ?? '';
    const modelId = block.match(/"modelId"\s*:\s*"([^"]+)"/)?.[1];
    if (!modelId) return undefined;
    const providerId = block.match(/"providerId"\s*:\s*"([^"]+)"/)?.[1];
    return { modelId, ...(providerId ? { providerId } : {}) };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** 只有能在临时 personal overlay 里独立调用的 provider 才进菜单。 */
function isSelectableZcodeProvider(rule: any): boolean {
  const providerId = rule?.providerId;
  if (
    typeof providerId !== 'string' || !providerId ||
    providerId.startsWith('account:') || providerId.startsWith('builtin:')
  ) return false;
  const cfg = rule?.config;
  if (!cfg || typeof cfg !== 'object') return false;
  const access = cfg.access;
  const api = cfg.api;
  if (!access || typeof access !== 'object' || typeof access.type !== 'string' || !access.type) return false;
  if (!api || typeof api !== 'object' || typeof api.type !== 'string' || !api.type) return false;
  if (typeof api.baseUrl !== 'string' || !api.baseUrl.trim()) return false;
  return Array.isArray(cfg.personalModelIds) && cfg.personalModelIds.some((id: unknown) => typeof id === 'string' && id);
}

/**
 * ZCode 的模型清单（可切换）。
 *
 * 返回 null 表示「这台机器上没有可读的 ZCode 配置」—— 上层据此维持
 * 「模型由 Agent 决定」的原有文案，而不是显示一个空面板。
 */
export function readZcodeModels(): AgentConfigModels | null {
  const home = homeDir();
  if (!home) return null;
  const v2Dir = path.join(home, '.zcode', 'v2');
  const config = readJson(path.join(v2Dir, 'config.json'));
  const providerConfig = readJson(path.join(v2Dir, 'provider_config.json'));
  if (!config && !providerConfig) return null;

  const models: ModelOption[] = [{
    modelId: ZCODE_NATIVE_MODEL,
    name: '跟随 ZCode 设置',
    description: '使用 ZCode 自己当前选择的模型、账号或 API Key 设置',
    provider: 'native',
    providerName: 'ZCode',
  }];
  const seenKeys = new Set<string>();
  const byProviderModel = new Map<string, string>();
  const byModel = new Map<string, string[]>();

  const rules = providerConfig?.config?.providerConfigRules?.providerRules;
  if (Array.isArray(rules)) {
    for (const rule of rules) {
      if (!isSelectableZcodeProvider(rule)) continue;
      const providerId = rule.providerId as string;
      const providerName = typeof rule.providerName === 'string' && rule.providerName.trim()
        ? rule.providerName.trim()
        : '';
      for (const raw of rule.config.personalModelIds) {
        if (typeof raw !== 'string' || !raw) continue;
        const key = `${providerId}\0${raw}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const encoded = encodeZcodeModelId(providerId, raw);
        models.push({
          modelId: encoded,
          name: raw,
          description: providerName ? `自定义 provider（${providerName}）` : '自定义 provider',
          provider: providerId,
          providerName: providerName || '自定义',
        });
        byProviderModel.set(key, encoded);
        const matches = byModel.get(raw) ?? [];
        matches.push(encoded);
        byModel.set(raw, matches);
      }
    }
  }

  const last = readZcodeLastModel(v2Dir);
  const configured = providerConfig?.config?.defaultModelSelection as
    | { providerId?: unknown; modelId?: unknown }
    | undefined;
  let currentModel = ZCODE_NATIVE_MODEL;
  if (last) {
    const matched = last.providerId
      ? byProviderModel.get(`${last.providerId}\0${last.modelId}`)
      : byModel.get(last.modelId)?.length === 1
        ? byModel.get(last.modelId)![0]
        : undefined;
    if (matched) currentModel = matched;
  } else if (typeof configured?.providerId === 'string' && typeof configured?.modelId === 'string') {
    currentModel = byProviderModel.get(`${configured.providerId}\0${configured.modelId}`) ?? ZCODE_NATIVE_MODEL;
  }

  return {
    models,
    currentModel,
    selectable: true,
    note: '来自 ZCode 配置；在这里切换只用于本应用调用，不改写 ZCode 的设置。账号套餐仍在 ZCode 管理。',
  };
}

/**
 * Kimi Code：只读它自己的 `~/.kimi-code/config.toml` 里的 `default_model`。
 *
 * 与 ZCode 的区别必须说清：Kimi **支持** `-m/--model`（本应用发消息时会把
 * 用户选的模型传过去），所以这里的清单是**可选的**；config.toml 只是它的
 * 默认值。我们不改那个文件 —— 只读，用户在应用里换的模型只影响本应用会话。
 *
 * 不做完整 TOML 解析：只认顶层那一行，认不出就当没读到。
 */
export function readKimiModels(): AgentConfigModels | null {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (!home) return null;
  try {
    const raw = fs.readFileSync(path.join(home, '.kimi-code', 'config.toml'), 'utf8');
    const m = raw.match(/^\s*default_model\s*=\s*["']([^"']+)["']/m);
    const current = m?.[1];
    if (!current) return null;
    return {
      models: [{ modelId: current, name: current, description: '当前默认（来自 config.toml）' }],
      currentModel: current,
      selectable: true,
      note: '默认模型来自 Kimi Code 自己的 config.toml；在这里换只影响本应用会话，不改它的配置。',
    };
  } catch {
    return null;
  }
}

/** 按 agentId 分派：只有这两家有「从配置读取」这条路 */
export function readAgentConfigModels(agentId: string): AgentConfigModels | null {
  if (agentId === 'zcode') return readZcodeModels();
  if (agentId === 'kimicli') return readKimiModels();
  return null;
}
