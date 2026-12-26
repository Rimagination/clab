/**
 * CLI 凭据入口解析（纯函数，不发起任何网络/子进程调用）。
 *
 * `checkAuth()` 把「环境变量」和「凭据文件」分开判定；凭据文件默认相对 home
 * 拼路径。像 MiniMax Code 这类支持 `MINIMAX_DATA_DIR` 改写数据根的 CLI，
 * 只认 `~` 会把自定义目录下的真实登录态判成未登录。
 *
 * 优先级：默认 env-first；声明了 `authFileFirst` 的条目改为 file-first。
 * 命中顺序只影响先报哪个来源。
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AgentDefinition } from './definitions.js';

export type CredentialDecl = Pick<
  AgentDefinition,
  'authEnvs' | 'authFiles' | 'authFileBaseEnv' | 'authFileBaseDir' | 'authFileFirst'
>;

export interface CredentialSourceOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** 文件存在性判定（默认 statSync().isFile()）；测试可注入避免碰真实磁盘 */
  isFile?: (absPath: string) => boolean;
}

export interface ResolvedEnvSource {
  kind: 'env';
  name: string;
  set: boolean;
}

export interface ResolvedFileSource {
  kind: 'file';
  declared: string;
  absPath: string;
  label: string;
  exists: boolean;
}

export type ResolvedCredentialSource = ResolvedEnvSource | ResolvedFileSource;

export interface CliCredentialSources {
  sources: ResolvedCredentialSource[];
  hit: ResolvedCredentialSource | null;
  ok: boolean;
  declared: boolean;
}

function defaultIsFile(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function resolveAuthFilePath(
  decl: Pick<AgentDefinition, 'authFileBaseEnv' | 'authFileBaseDir'>,
  rel: string,
  opts: Pick<CredentialSourceOptions, 'env' | 'home'> = {}
): { absPath: string; label: string; fromEnvBase: boolean } {
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  const baseEnv = decl.authFileBaseEnv;
  const baseDir = decl.authFileBaseDir?.replace(/\\/g, '/').replace(/\/+$/, '');
  if (baseEnv && baseDir) {
    const rawRoot = env[baseEnv];
    const normalizedRel = rel.replace(/\\/g, '/');
    const prefix = `${baseDir}/`;
    if (isNonEmpty(rawRoot) && normalizedRel.startsWith(prefix)) {
      const rest = normalizedRel.slice(prefix.length);
      return {
        absPath: path.resolve(rawRoot.trim(), rest),
        label: `$${baseEnv}/${rest}`,
        fromEnvBase: true,
      };
    }
  }
  return { absPath: path.join(home, rel), label: `~/${rel}`, fromEnvBase: false };
}

export function resolveCliCredentialSources(
  decl: CredentialDecl,
  opts: CredentialSourceOptions = {}
): CliCredentialSources {
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  const isFile = opts.isFile ?? defaultIsFile;

  const envSources: ResolvedEnvSource[] = (decl.authEnvs ?? []).map(name => ({
    kind: 'env',
    name,
    set: isNonEmpty(env[name]),
  }));

  const fileSources: ResolvedFileSource[] = (decl.authFiles ?? []).map(rel => {
    const resolved = resolveAuthFilePath(decl, rel, { env, home });
    return {
      kind: 'file',
      declared: rel,
      absPath: resolved.absPath,
      label: resolved.label,
      exists: isFile(resolved.absPath),
    };
  });

  const sources: ResolvedCredentialSource[] = decl.authFileFirst
    ? [...fileSources, ...envSources]
    : [...envSources, ...fileSources];

  const hit = sources.find(s => (s.kind === 'env' ? s.set : s.exists)) ?? null;

  return {
    sources,
    hit,
    ok: hit !== null,
    declared: sources.length > 0,
  };
}
