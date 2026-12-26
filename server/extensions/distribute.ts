/**
 * 扩展的分发（P2）：把 OPC 库里的 MCP 服务汇成一个**临时配置文件**，
 * 由启动参数指给目标 Agent。**绝不写用户自己的配置文件。**
 *
 * ## 为什么必须回读源文件，而不是用库里的 config_json
 *
 * 库里的 `config_json` 是**脱敏后**的（env 的值换成 `***`，见 `import.ts` 的
 * `redactConfig`）—— 那是为了「库不存密钥」。但分发出去的是**要真跑起来的配置**，
 * 拿 `***` 当 API Key 只会让服务启动失败。
 * 所以：**库只决定「分发哪些、叫什么名字」，值一律从各家配置文件重新读原值。**
 * 附带的好处是不新增任何敏感存储：密钥始终只在用户自己的文件里，
 * 我们只在启动那一刻把它们汇进 `data/extensions/` 下的一个临时 JSON。
 *
 * ## 为什么只分发「目标 Agent 自己没有的」
 *
 * 目标 Agent 自己的配置文件（如 `~/.qoder/mcp.json`）它启动时会自己加载。
 * 我们把同名的再塞一遍，轻则重复加载、重则冲突覆盖 —— 而两边值还可能不同
 * （用户改了那边没重新导入）。
 * 所以这里做**差集**：只把「从别的 Agent 共享过来的」写进文件。
 * 代价是「在 OPC 里禁用某条 qoder 自己的 MCP」目前不生效 —— 那条得等
 * 分发层能接管目标 Agent 的整份配置（P4 之后）再说，这里不假装能做到。
 *
 * ## 文件名带 agentId
 *
 * `mcp-<agentId>.json`。多个 Agent 各自一份，互不覆盖；也方便排查
 * 「这条参数到底指到了什么」。
 */

import fs from 'node:fs';
import path from 'node:path';
import { dataDirPath } from '../paths.js';
import { listItems, listSources } from './store.js';
import { scanAllMcp } from './import.js';
import { targetOf } from './targets.js';
import { isNativeKnowledgeExtension, mirrorSkill, safeDirName } from './inject.js';

export interface McpComputeResult {
  /** 真正写进文件的条目名（空数组 = 没有可分发内容） */
  shared: string[];
  /** 库里有、但源文件里已经找不到的（源被删了 / 换了路径） */
  missing: string[];
  /** 源配置里明确禁用（`enabled = false`）而跳过的 */
  skipped: string[];
  /** 目标 Agent 自己配置文件里已有的名字（不重复写） */
  ownCount: number;
  /** 最终要写入的 servers 映射（仅用于写盘；预览接口只读它也不写任何文件） */
  servers: Record<string, Record<string, unknown>>;
}

export interface DistributeResult {
  /** 生成的文件路径；没有可分发的内容时为 null（此时调用方**不加**任何参数） */
  filePath: string | null;
  /** 本次真正写进文件的条目名 */
  shared: string[];
  /** 库里有、但源文件里已经找不到的（源被删了 / 换了路径） */
  missing: string[];
  /** 源配置里明确禁用（`enabled = false`）而跳过的 */
  skipped: string[];
  /** 目标 Agent 自己配置文件里已有的名字（不重复写） */
  ownCount: number;
}

const DIST_DIR = path.join(dataDirPath, 'extensions');

/**
 * agentId 双重校验：必须在 `targetOf` 白名单里，且只含小写字母 / 数字 / `-`。
 *
 * 曾经被拼进文件名 `mcp-${agentId}.json` 而没有任何校验 —— 传入 `../../evil`
 * 就能把文件写出 `dataDir` 甚至覆盖任意 `.json`。现在把文件名收口到这里，
 * 所有分发相关入口（mcpArgsFor / 预览接口）统一走它，非法一律返回 null。
 */
export function safeAgentId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (!/^[a-z0-9-]+$/.test(raw)) return null;
  if (!targetOf(raw)) return null;
  return raw;
}

/**
 * 纯计算：把「别的 Agent 共享过来的 MCP」汇成一份 servers 映射。**不写任何文件**。
 *
 * 每次发消息前都会重新算：内容很小，而「用户在 OPC 里改了列表之后下一次
 * 就生效」比省几毫秒重要。
 */
export function computeMcpConfig(agentId: string): McpComputeResult {
  const all = scanAllMcp();

  /* 同一个服务名可能出现在多家配置里，值还可能不同（各自的 API Key）。
     口径与 import.ts 的「第一个来源为准」保持一致：按 agentId 字典序取第一个，
     确定性优先，不按「谁先扫到」。 */
  const sorted = [...all].sort((a, b) => a.agentId.localeCompare(b.agentId) || a.name.localeCompare(b.name));
  const rawByName = new Map<string, Record<string, unknown>>();
  for (const m of sorted) {
    if (!rawByName.has(m.name)) rawByName.set(m.name, m.config);
  }

  // 目标 Agent 自己已经有的名字：不重复写（它自己会加载）
  const own = new Set(all.filter(m => m.agentId === agentId).map(m => m.name));

  const servers: Record<string, Record<string, unknown>> = {};
  const shared: string[] = [];
  const missing: string[] = [];
  const skipped: string[] = [];

  for (const item of listItems('mcp')) {
    if (!item.enabled || isNativeKnowledgeExtension(item.name)) continue;
    if (own.has(item.name)) continue;
    const cfg = rawByName.get(item.name);
    if (!cfg) {
      // 源文件里已经没有这条了（用户在客户端里删了 / 改了名）
      missing.push(item.name);
      continue;
    }
    /* 源配置里**明确禁用**的不要推给别人。
       codex 的 `config.toml` 用 `enabled = false` 关掉一条服务 —— 那是用户的
       决定，我们把它导进库只是为了让用户看得见，不代表要替用户重新打开它。
       实测本机 `cua_repl` 就是 `enabled: false`，原样分发等于「用户关掉的东西
       被我们悄悄打开了」。 */
    if (cfg.enabled === false) {
      skipped.push(item.name);
      continue;
    }
    servers[item.name] = cfg;
    shared.push(item.name);
  }

  return { shared, missing, skipped, ownCount: own.size, servers };
}

/**
 * 写盘：把纯计算结果落到 `data/extensions/mcp-<agentId>.json`。
 *
 * 文件结构 `{ "mcpServers": { … } }`：Claude Code 系（qodercli 与它同构）
 * 的 `--mcp-config` 认这个外壳。
 *
 * 只有当 `r.shared.length > 0` 时才生成文件；否则返回 `{ filePath: null, ... }`
 * 让调用方决定「不加参数」—— 保持 Agent 原样。
 */
function writeMcpConfig(agentId: string, r: McpComputeResult): DistributeResult {
  if (r.shared.length === 0) {
    return { filePath: null, shared: r.shared, missing: r.missing, skipped: r.skipped, ownCount: r.ownCount };
  }
  fs.mkdirSync(DIST_DIR, { recursive: true });
  const filePath = path.join(DIST_DIR, `mcp-${agentId}.json`);
  fs.writeFileSync(filePath, JSON.stringify({ mcpServers: r.servers }, null, 2), 'utf8');
  return { filePath, shared: r.shared, missing: r.missing, skipped: r.skipped, ownCount: r.ownCount };
}

/**
 * 生成（覆盖写）目标 Agent 的 MCP 配置文件。只有被 `safeAgentId` 放行的 agentId
 * 才会走到写盘；非法一律返回 `{ filePath: null }`，调用方不加任何参数。
 */
export function buildMcpConfig(agentId: string): DistributeResult {
  const safe = safeAgentId(agentId);
  if (!safe) {
    return { filePath: null, shared: [], missing: [], skipped: [], ownCount: 0 };
  }
  return writeMcpConfig(safe, computeMcpConfig(safe));
}

/**
 * 给某个 Agent 的启动参数里补 MCP 相关项。
 *
 * 目前只有 qoder 实测过（`--mcp-config <file>`）。**不加 `--strict-mcp-config`**：
 * 那个开关会「只用 --mcp-config 里的、忽略其余来源」，于是用户自己配的、
 * 还没在 OPC 里导入的 MCP 会**突然失效** —— 为了一个功能去关掉用户已有的能力，
 * 代价太大。我们只做加法。
 */
export function mcpArgsFor(agentId: string): string[] {
  const safe = safeAgentId(agentId);
  if (!safe || targetOf(safe)?.mcpMount !== 'mcp-config') return [];
  const r = buildMcpConfig(safe);
  if (!r.filePath) return [];
  return ['--mcp-config', r.filePath];
}

// ============================================================
// P5-D：技能分发（共享技能库，只保存一份）
// ============================================================

/**
 * Clab 自己管理的共享技能库只有一个：`inject.ts` 的 `MIRROR_ROOT`
 * （`data/extensions/skills`）。所有 Agent 的启动参数都指向这里，不再按
 * Agent 复制整套文件。
 *
 * 为什么 qoder 还需要一个 view 目录：qodercli 只认 `--plugin-dir` 下的
 * `skills/<name>/SKILL.md`，这个外壳目录结构躲不开。但 view 里的文件是
 * 硬链接到共享库的普通文件（不是 junction/symlink，qoder 的 bun 可执行文件
 * 在受限文件系统里读不到链接），不占额外磁盘块；硬链接不可用时才退回拷贝。
 *
 * 为什么不再用 junction（2026-11-02 真机验证）：qodercli 是独立 bun 可执行
 * 文件，本机受限文件系统会把 junction 目标改写成内部路径，Node 自己 `lstat`
 * 都是 ENOENT —— 技能静默消失。硬链接是普通目录项，消费端无需理解链接。
 *
 * 差集仍然保留：目标 Agent 自己目录里已有的技能不再挂给它的 view。
 */

/** 各 Agent 的 plugin view 根目录（`data/extensions/clab-skill-plugin/<agentId>/`）。 */
const SKILL_VIEW_BASE = path.join(dataDirPath, 'extensions', 'clab-skill-plugin');
const SKILL_VIEW_MANIFEST_DIR = '.qoder-plugin';
const SKILL_VIEW_MANIFEST_NAME = 'plugin.json';

/** 旧版把技能整份拷进 `clab-skill-plugin/skills` 与根 manifest；首次同步时清掉。 */
function removeLegacyPluginCopies(): void {
  for (const legacy of [
    path.join(SKILL_VIEW_BASE, 'skills'),
    path.join(SKILL_VIEW_BASE, SKILL_VIEW_MANIFEST_DIR),
  ]) {
    try {
      if (fs.existsSync(legacy)) fs.rmSync(legacy, { recursive: true, force: true });
    } catch {
      /* 派生缓存清不掉不影响使用，下次再试 */
    }
  }
}

interface SharedSkill {
  /** 已经过 safeDirName 的目录名 */
  name: string;
  /** 共享技能库里的目录（唯一内容存储） */
  mirrorDir: string;
  /** 内容签名，用来判断 view 是否需要重建 */
  signature: string;
}

/**
 * 这个 Agent 需要从共享库拿到的技能（差集：排除它自己目录里已有的）。
 * 有需要就同步共享库中的镜像；不写任何 Agent 用户目录。
 */
function neededSharedSkills(agentId: string): SharedSkill[] {
  const needed: SharedSkill[] = [];
  for (const item of listItems('skill')) {
    if (!item.enabled || item.blocked || isNativeKnowledgeExtension(item.name)) continue;

    const sources = listSources(item.id);
    const own = sources.find(s => {
      if (s.agentId !== agentId) return false;
      try {
        return fs.existsSync(path.join(s.path, 'SKILL.md'));
      } catch {
        return false;
      }
    });
    if (own) continue;

    const srcDir = sources.map(s => s.path).find(p => {
      try {
        return fs.existsSync(path.join(p, 'SKILL.md'));
      } catch {
        return false;
      }
    }) ?? null;

    const body = item.body ?? (srcDir ? readSkillBody(srcDir) : null);
    if (!body) continue;
    const safeName = safeDirName(item.name);
    if (!safeName) continue;

    const signature = [item.contentHash, item.bodyHash, item.revision].join('|');
    const mirrorDir = mirrorSkill({
      name: item.name,
      body,
      srcDir,
      signature,
    });
    if (!mirrorDir) continue;

    needed.push({ name: safeName, mirrorDir, signature });
  }
  return needed;
}

/** 把共享库里的目录树链接到 view：每个文件建硬链接，链接不可用时才拷贝。 */
function linkTree(srcDir: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      linkTree(src, dest);
      continue;
    }
    try {
      fs.linkSync(src, dest);
    } catch {
      fs.copyFileSync(src, dest);
    }
  }
}

/** 让 view 里的这个技能目录与共享库保持一致；签名没变就不动文件。 */
function syncSkillView(destPath: string, mirrorDir: string, signature: string): void {
  const marker = path.join(destPath, '.clab-view.json');
  try {
    const prev = JSON.parse(fs.readFileSync(marker, 'utf8')) as { signature?: string };
    if (prev.signature === signature && fs.existsSync(path.join(destPath, 'SKILL.md'))) return;
  } catch {
    /* 首次或旧格式：重建 */
  }
  try {
    fs.rmSync(destPath, { recursive: true, force: true });
  } catch {
    /* 删不掉就让后面的链接/拷贝报错 */
  }
  linkTree(mirrorDir, destPath);
  fs.writeFileSync(marker, JSON.stringify({ signature, at: Date.now() }), 'utf8');
}

/**
 * 为 plugin-dir 型 Agent（qoder / qoder-cn）准备 view 壳。
 *
 * ```
 * clab-skill-plugin/
 * └── qoder/                          ← --plugin-dir 指向这里
 *     ├── .qoder-plugin/plugin.json
 *     └── skills/<name>/...          ← 硬链接到共享库，不复制内容
 * ```
 */
function ensureSkillPlugin(agentId: string): { pluginRoot: string | null; count: number } {
  removeLegacyPluginCopies();
  const pluginRoot = path.join(SKILL_VIEW_BASE, agentId);
  const skillsDir = path.join(pluginRoot, 'skills');
  const manifestDir = path.join(pluginRoot, SKILL_VIEW_MANIFEST_DIR);
  const manifestPath = path.join(manifestDir, SKILL_VIEW_MANIFEST_NAME);

  try {
    fs.mkdirSync(skillsDir, { recursive: true });
    fs.mkdirSync(manifestDir, { recursive: true });
    if (!fs.existsSync(manifestPath)) {
      fs.writeFileSync(
        manifestPath,
        JSON.stringify(
          {
            name: 'clab-skill-plugin',
            version: '0.0.1',
            description: 'Shared skills managed by Clab',
          },
          null,
          2
        ),
        'utf8'
      );
    }
  } catch (e) {
    console.error('[extensions] 准备技能 plugin view 失败:', (e as Error).message);
    return { pluginRoot: null, count: 0 };
  }

  const needed = neededSharedSkills(agentId);

  try {
    const keep = new Set(needed.map(n => n.name));
    for (const name of fs.readdirSync(skillsDir)) {
      if (keep.has(name)) continue;
      try {
        fs.rmSync(path.join(skillsDir, name), { recursive: true, force: true });
      } catch {
        /* 删不掉就下次再试 */
      }
    }
  } catch {
    /* 目录已被上面 mkdir 建过，这里只是兜底 */
  }

  const writable: SharedSkill[] = [];
  for (const skill of needed) {
    try {
      syncSkillView(path.join(skillsDir, skill.name), skill.mirrorDir, skill.signature);
      writable.push(skill);
    } catch (e) {
      console.error('[extensions] 同步技能 view 失败，跳过:', skill.name, (e as Error).message);
    }
  }

  return { pluginRoot, count: writable.length };
}

function readSkillBody(srcDir: string): string | null {
  try {
    return fs.readFileSync(path.join(srcDir, 'SKILL.md'), 'utf8');
  } catch {
    return null;
  }
}

/**
 * 给 Agent 的启动参数里补技能挂载项。
 *
 * 规则由 `TARGETS[].skillMount` 声明：
 *  - `plugin-dir`：qoder / qoder-cn，`--plugin-dir <viewRoot>`；
 *  - `skill-flag`：pi，`--skill <共享库目录>`（可重复，直接指向共享库）。
 * 没有挂载声明的 Agent 返回空数组，如实承认边界。
 */
export function skillArgsFor(agentId: string): string[] {
  const safe = safeAgentId(agentId);
  if (!safe) return [];
  const target = targetOf(safe);
  if (!target?.skillMount) return [];
  if (target.skillMount === 'plugin-dir') {
    const { pluginRoot, count } = ensureSkillPlugin(safe);
    if (!pluginRoot || count === 0) return [];
    return ['--plugin-dir', pluginRoot];
  }
  if (target.skillMount === 'skill-flag') {
    const dirs = neededSharedSkills(safe).map(s => s.mirrorDir);
    return dirs.flatMap(dir => ['--skill', dir]);
  }
  return [];
}
