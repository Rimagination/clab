import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { AgentDefinition } from './definitions.js';
import { resolveAuthFilePath } from './credentialSources.js';
import { piConfigFiles } from './piConfig.js';
import { mimoGatewayPath, mimoSettingsPath } from './mimoDesktop.js';
import { effectiveWorkbuddyConfigRoot, snapshotFiles } from './wbProductProfile.js';

// 只补充定义表之外的登录和模型配置。不要监视整个目录、会话、日志或运行时缓存。
export function discoveryFiles(def: AgentDefinition): string[] {
  if (def.http || def.unsupportedReason) return [];
  const home = homedir();
  const files = new Set((def.authFiles ?? []).map(file => resolveAuthFilePath(def, file).absPath));
  const add = (dir: string, ...names: string[]) => {
    const root = dir.replace(/^~(?=[/\\])/, () => home);
    for (const name of names) files.add(path.join(root, name));
  };
  const config = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  switch (def.descriptor.id) {
    case 'mimo-desktop': {
      const gateway = mimoGatewayPath();
      if (gateway) files.add(gateway);
      files.add(mimoSettingsPath);
      break;
    }
    case 'codex':
      if (process.env.CODEX_HOME?.trim()) files.clear();
      add(process.env.CODEX_HOME?.trim() || path.join(home, '.codex'), 'auth.json', 'config.toml');
      break;
    case 'claude':
      add(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), '.credentials.json', 'settings.json');
      add(home, '.claude.json');
      break;
    case 'opencode':
      add(path.join(config, 'opencode'), 'opencode.json', 'opencode.jsonc');
      if (process.env.OPENCODE_CONFIG) files.add(process.env.OPENCODE_CONFIG);
      break;
    case 'pi':
      for (const file of piConfigFiles(home)) files.add(file);
      break;
    case 'qoder':
      if (process.env.QODER_CONFIG_DIR?.trim()) files.clear();
      add(process.env.QODER_CONFIG_DIR?.trim() || path.join(home, '.qoder'), '.auth/user', 'settings.json');
      break;
    case 'qoder-cn':
      add(home, '.qoder-cn/settings.json');
      break;
    case 'zcode':
      add(home, '.zcode/v2/config.json', '.zcode/v2/setting.json', '.zcode/v2/provider_config.json');
      break;
    case 'kimicli':
      add(home, '.kimi-code/config.toml');
      break;
    case 'gemini':
      add(home, '.gemini/settings.json', '.gemini/.env');
      break;
    case 'antigravity':
      add(home, '.gemini/antigravity-cli/settings.json');
      break;
    case 'codebuddy-code':
      add(home, '.codebuddy/keyblob', '.codebuddy/models.json', '.codebuddy/settings.json');
      break;
    case 'workbuddy': {
      const root = effectiveWorkbuddyConfigRoot();
      add(root, 'keyblob', 'models.json', 'settings.json');
      for (const file of snapshotFiles(root)) files.add(file);
      break;
    }
    case 'deepseek-harness':
      add(home, '.dsh/.credentials.yaml', '.dsh/profiles/desktop/cordis.patch.yml');
      break;
    case 'github-copilot':
      add(process.env.COPILOT_HOME || path.join(home, '.copilot'), 'config.json');
      break;
    case 'qwen-code':
      add(process.env.QWEN_HOME || path.join(home, '.qwen'), 'settings.json', 'oauth_creds.json', '.env');
      break;
  }
  return [...files];
}

/** 只比对本机文件属性，不读取密钥，不向界面传递路径和时间戳。 */
export function fileStamp(file?: string): string {
  if (!file || !path.isAbsolute(file) || /^[\\/]{2}/.test(file)) return '';
  try {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat?.isFile() ? [stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size].join(':') : '';
  } catch {
    return '';
  }
}

export function configStamp(def: AgentDefinition): string {
  return discoveryFiles(def).map(file => fileStamp(file)).join('|');
}
