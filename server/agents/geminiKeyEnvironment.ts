import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseJsonLoose } from './cliConfiguredModels.js';
import { recoveryHintFor } from './recovery.js';

const GEMINI_KEY_AUTH = 'gemini-api-key';

function systemSettingsPath(env: NodeJS.ProcessEnv): string {
  if (env.GEMINI_CLI_SYSTEM_SETTINGS_PATH) return env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
  if (process.platform === 'win32') return 'C:\\ProgramData\\gemini-cli\\settings.json';
  if (process.platform === 'darwin') return '/Library/Application Support/GeminiCli/settings.json';
  return '/etc/gemini-cli/settings.json';
}

function configuredAuth(file: string): unknown[] {
  try {
    const parsed = parseJsonLoose(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed) throw new Error('Invalid Gemini settings');
    const security = parsed.security as { auth?: { selectedType?: unknown; enforcedType?: unknown } } | undefined;
    return [security?.auth?.selectedType ?? parsed.selectedAuthType, security?.auth?.enforcedType];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`无法读取 Gemini CLI 配置，请检查 ${file}。`);
  }
}

/** The vendor's auth override applies at user scope. System and project settings take precedence. */
export function prepareGeminiKeyEnvironment(env: NodeJS.ProcessEnv, cwd: string) {
  const key = env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim();
  if (!key) throw new Error(`未配置 API 密钥。${recoveryHintFor('gemini')}`);

  const systemPath = path.resolve(cwd, systemSettingsPath(env));
  const defaultsPath = path.resolve(cwd, env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH ||
    path.join(path.dirname(systemPath), 'system-defaults.json'));
  const overridesKey = (type: unknown) => Boolean(type && type !== GEMINI_KEY_AUTH);
  const [defaultType, defaultEnforcedType] = configuredAuth(defaultsPath);
  if (configuredAuth(systemPath).some(overridesKey) || overridesKey(defaultEnforcedType)) {
    throw new Error('Gemini CLI 的系统配置要求使用不同的认证方式，请联系管理员。');
  }
  const userHome = path.resolve(cwd, env.GEMINI_CLI_HOME || os.homedir());
  const userSettings = path.join(userHome, '.gemini', 'settings.json');
  const projectSettings = path.join(cwd, '.gemini', 'settings.json');
  if (path.relative(userSettings, projectSettings) && configuredAuth(projectSettings).some(overridesKey)) {
    throw new Error('该项目的 Gemini CLI 配置指定了其他认证方式。请在项目的 .gemini/settings.json 中选择 API Key。');
  }
  const [userType, userEnforcedType] = configuredAuth(userSettings);
  if (overridesKey(userEnforcedType)) {
    throw new Error('Gemini CLI 的用户配置强制使用其他认证方式。请将 Gemini CLI 的认证方式改为 API Key。');
  }
  return {
    needsAuthOverride: overridesKey(userType ?? defaultType),
    env: {
      ...env,
      GEMINI_API_KEY: key,
      GEMINI_CLI_AUTH_OVERRIDE: GEMINI_KEY_AUTH,
      GOOGLE_GENAI_USE_GCA: 'false',
      GOOGLE_GENAI_USE_VERTEXAI: 'false',
      GEMINI_CLI_USE_COMPUTE_ADC: 'false',
      CLOUD_SHELL: 'false',
    },
  };
}

/** Gemini CLI 0.65.0 supports selecting key auth without changing the user's settings. */
export function supportsGeminiAuthOverride(version: string | undefined): boolean {
  const match = version?.match(/^(\d+)\.(\d+)\.(\d+)/);
  return Boolean(match && (Number(match[1]) > 0 || Number(match[2]) >= 65));
}
