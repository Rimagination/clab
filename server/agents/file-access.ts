/**
 * What files a tool call touches, whether they are outside the workspace, and
 * whether they hold credentials. Pure decisions only: `permission-gate.ts`
 * turns them into a verdict and the adapters ask the user.
 *
 * Shell commands are read as text. Paths built from variables or produced by a
 * script cannot be recognized, so this is a prompt for the user, not a sandbox.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDirPath } from '../paths.js';

export type FileAccess = 'read' | 'write' | 'run' | 'other';

const WINDOWS = process.platform === 'win32';
const DRIVE = /^[a-z]:(?=\/|$)/i;

// ============= Paths =============

function expandHome(value: string): string {
  const variable = /^(?:%(\w+)%|\$env:(\w+)|\$\{(\w+)\}|\$(\w+))(?=$|[\\/])/i.exec(value);
  if (/^~(?=$|[\\/])/.test(value)) return os.homedir() + value.slice(1);
  if (!variable) return value;
  const name = variable.slice(1).find(Boolean)!;
  const known = /^(?:home|userprofile)$/i.test(name) ? os.homedir() : process.env[name];
  return known && path.isAbsolute(known) ? known + value.slice(variable[0].length) : value;
}

/** Absolute, slash-separated and free of `.`/`..`. Lower case where the file system ignores case. */
export function normalizePath(raw: string, cwd?: string): string {
  let value = raw.trim();
  if (!value) return '';
  if (/^file:/i.test(value)) {
    try { value = fileURLToPath(value); } catch { /* Keep the text for the checks below. */ }
  }
  value = expandHome(value).replace(/\\/g, '/').replace(/^\/\/[?.]\/(?=[a-z]:)/i, '');
  const base = cwd === undefined ? '' : normalizePath(cwd);
  // Git Bash, Cygwin and WSL spell C:\ as /c/, /cygdrive/c/ and /mnt/c/.
  if (WINDOWS || DRIVE.test(base)) value = value.replace(/^\/(?:cygdrive\/|mnt\/)?([a-z])(?=\/|$)/i, '$1:');
  const unc = /^\/\/[^/]/.test(value);
  if (!unc && !value.startsWith('/') && !DRIVE.test(value)) value = `${base}/${value}`;
  const windows = unc || DRIVE.test(value);
  const parts: string[] = [];
  for (const part of value.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length > (DRIVE.test(parts[0] ?? '') ? 1 : 0)) parts.pop();
      continue;
    }
    // Windows opens "name.", "name " and "name::$DATA" as the same file.
    parts.push(windows && parts.length ? part.replace(/:.*$/, '').replace(/[. ]+$/, '') || part : part);
  }
  const joined = (unc ? '//' : windows ? '' : '/') + parts.join('/');
  return windows || process.platform === 'darwin' ? joined.toLowerCase() : joined;
}

/** Resolve links and 8.3 names through the nearest existing parent. Never touch network shares. */
export function resolvePath(raw: string, cwd?: string): string {
  const full = normalizePath(raw, cwd);
  if (!full || full.startsWith('//') || DRIVE.test(full) !== WINDOWS) return full;
  const missing: string[] = [];
  for (let current = full; ;) {
    try {
      const real = normalizePath(fs.realpathSync.native(DRIVE.test(current) && current.length === 2 ? `${current}/` : current));
      return missing.length ? `${real.replace(/\/$/, '')}/${missing.join('/')}` : real;
    } catch {
      const slash = current.lastIndexOf('/');
      if (slash <= 0) return full;
      missing.unshift(current.slice(slash + 1));
      current = current.slice(0, slash);
    }
  }
}

export function isWithin(target: string, root: string): boolean {
  return !!root && (target === root || target.startsWith(root.endsWith('/') ? root : `${root}/`));
}

function isDirectory(target: string): boolean {
  if (target.startsWith('//')) return false;
  try { return fs.statSync(target).isDirectory(); } catch { return false; }
}

// ============= Credentials =============

/** Stores in Clab's own data directory that hold tokens or keys, with their backups. */
const CLAB_SECRETS = /^(?:agent-credentials|shared-providers|a2a|notify-channels|wechat[\w-]*|rag-provider|remote-chat|clab-connect-[\w-]+|cdp)\.json/;
const SSH_PUBLIC = /^(?:known_hosts(?:\.old)?|config|authorized_keys|environment)$|\.pub$/;

/** `target` is a path from normalizePath or resolvePath. */
export function isCredentialFile(target: string): boolean {
  const parts = target.toLowerCase().split('/').filter(Boolean);
  const name = parts.at(-1) ?? '';
  const parents = parts.slice(0, -1);
  if (/^\.env(?:\.|$)/.test(name)) return !/\.(?:example|sample|template|dist|defaults?)$/.test(name);
  if (/^(?:harness-token|agent-credentials|\.?credentials|oauth_creds|application_default_credentials)\.json$/.test(name)) return true;
  if (/^(?:\.git-credentials|[._]netrc|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?)$/.test(name)) return true;
  if (/.\.(?:pem|key|ppk|pfx|p12)$/.test(name)) return true;
  if (name === 'auth.json') return parents.some(part => part.startsWith('.') || part === 'opencode');
  const parent = parents.at(-1);
  if (parent === '.ssh') return !SSH_PUBLIC.test(name);
  if (parent === '.aws' && name === 'credentials' || parent === '.kube' && name === 'config') return true;
  return CLAB_SECRETS.test(name) && isWithin(target.toLowerCase(), normalizePath(dataDirPath).toLowerCase());
}

/**
 * Claude Code reads files inside its working directory without asking the
 * host. These rules send credential reads to the host, which then decides.
 * Verified with Claude Code 2.1.316 and 2.1.355. A search over a whole
 * directory is still handled by the client.
 */
const NAMED = ['harness-token.json', 'agent-credentials.json', '.credentials.json', 'credentials.json', 'oauth_creds.json',
  '.git-credentials', '.netrc', '_netrc', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', '*.pem', '*.key', '*.ppk', '*.pfx', '*.p12'];
const ENV_FILES = ['.env', '.env.local', '.env.development', '.env.production', '.env.test', '.env.staging', '.env.*.local'];
export const CLAUDE_CREDENTIAL_SETTINGS = {
  permissions: {
    ask: [
      ...[...NAMED, ...ENV_FILES, '.codex/auth.json', 'opencode/auth.json'].map(name => `Read(**/${name})`),
      ...['Bash', 'PowerShell'].flatMap(tool => [
        // "server.key" is a file, "Object.keys" is not: leave broad suffixes to the host's own reading.
        ...NAMED.filter(name => !name.startsWith('*')).map(name => `${tool}(*${name}*)`),
        ...[' ', '/', '\\\\', '"', "'", '<', '='].map(before => `${tool}(*${before}.env*)`),
      ]),
    ],
  },
};

// ============= Tool arguments =============

const READ_TOOLS = new Set(['Read', 'NotebookRead', 'LS', 'Glob', 'Grep']);
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
/** Compared without case, `_` and `-`: clients spell the same argument differently. */
const PATH_KEYS = new Set(['filepath', 'path', 'notebookpath', 'cwd', 'workdir', 'workingdirectory', 'targetfile', 'absolutepath',
  'directorypath', 'searchpath', 'searchdirectory', 'directory', 'oldpath', 'newpath', 'uri', 'paths', 'files']);
const COMMAND_KEYS = new Set(['command', 'commandline', 'cmd']);

const plainKey = (key: string) => key.toLowerCase().replace(/[_-]/g, '');

export function commandOf(input: Record<string, unknown>): string {
  for (const [key, value] of Object.entries(input)) {
    if (!COMMAND_KEYS.has(plainKey(key))) continue;
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.filter(part => typeof part === 'string')
      .map(part => /\s/.test(part) ? JSON.stringify(part) : part).join(' ');
  }
  return '';
}

export function accessOf(toolName: string, input: Record<string, unknown>): FileAccess {
  if (READ_TOOLS.has(toolName)) return 'read';
  if (EDIT_TOOLS.has(toolName)) return 'write';
  return commandOf(input) ? 'run' : 'other';
}

function argumentPaths(toolName: string, input: Record<string, unknown>): string[] {
  const found: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === 'string' && value.trim() && !/^(?!file:)[a-z][\w+.-]+:\/\//i.test(value)) found.push(value);
    else if (value && typeof value === 'object') add((value as { path?: unknown }).path);
  };
  for (const [key, value] of Object.entries(input)) {
    if (!PATH_KEYS.has(plainKey(key))) continue;
    if (Array.isArray(value)) value.forEach(add);
    else add(value);
  }
  if (toolName === 'Glob' && typeof input.pattern === 'string') {
    // Everything before the first wildcard is the directory that is searched.
    const fixed = input.pattern.split(/[*?[{]/, 1)[0];
    if (/[\\/]/.test(fixed)) add(fixed === input.pattern ? fixed : fixed.replace(/[^\\/]*$/, '') || '/');
  }
  return found;
}

const SLASH_OPTIONS = /^(?:cmd|dir|findstr|taskkill|tasklist|reg|robocopy|xcopy|icacls|schtasks|del|erase|rd|rmdir|where|net|sc|attrib|start|type|copy|move|ipconfig|systeminfo|wmic|msiexec|shutdown)(?:\.exe)?$/i;
const DEVICES = /^\/dev\/(?:null|zero|stdin|stdout|stderr|tty|u?random|fd(?:\/\d+)?)$/;
const PROGRAMS = /^(?:\/(?:usr|bin|sbin|opt)\/|[a-z]:\/(?:program files(?: \(x86\))?|windows)\/)/i;

function looksAbsolute(word: string): boolean {
  if (/^(?:[a-z]:[\\/]|\\\\[^\\]|~(?:[\\/]|$)|%\w+%|\$env:\w+|\$\{?(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR)\b)/i.test(word)) return true;
  if (!word.startsWith('/') || word.startsWith('//')) return false;
  // sed expressions, API routes and regular expressions also start with a slash.
  if (WINDOWS) return /^\/(?:[a-z]|cygdrive|mnt|tmp|etc|usr|home|var|proc|root|opt)(?:\/|$)/i.test(word);
  const top = /^\/[^/*?]*/.exec(word)![0];
  return top === '/' ? word === '/' : fs.existsSync(top);
}

/** Split without evaluating anything. Backslashes stay, because Windows paths use them. */
function shellWords(command: string): string[][] {
  const lines: string[][] = [];
  for (const line of command.split(/&&|\|\||[;|&\n\r]/)) {
    const words = line.match(/(?:"[^"]*"|'[^']*'|[^\s"'<>()`]|\$\()+/g) ?? [];
    if (words.length) lines.push(words);
  }
  return lines;
}

const unquote = (word: string) => word.replace(/["'`]/g, '');

/** Paths in a shell command that name a place on their own: absolute, home or `..`. */
export function shellPaths(command: string): string[] {
  const found = new Set<string>();
  const visit = (text: string, depth: number) => {
    for (const words of shellWords(text)) {
      const program = unquote(words[0]);
      words.forEach((quoted, index) => {
        const whole = unquote(quoted);
        const word = /^--?[\w-]+=(.+)$/.exec(whole)?.[1] ?? whole;
        if (!word || DEVICES.test(word) || /^[a-z][\w+.-]+:\/\//i.test(word)) return;
        if (index > 0 && SLASH_OPTIONS.test(path.win32.basename(program)) && /^\/[a-z?][\w:-]*$/i.test(word)) return;
        if (looksAbsolute(word)) {
          if (index || !PROGRAMS.test(normalizePath(word))) found.add(word);
          return;
        }
        if (/\s/.test(word) && depth < 3) return visit(word, depth + 1); // bash -c "...", powershell -Command "..."
        if (word.split(/[\\/]/).includes('..')) { found.add(word); return; }
        for (const [drive] of word.matchAll(/(?<![a-z0-9])[a-z]:[\\/][^\s,;()[\]{}]*/gi)) found.add(drive);
      });
    }
  };
  visit(command, 0);
  return [...found];
}

function matchesCredential(word: string, cwd?: string): boolean {
  if (isCredentialFile(normalizePath(word, cwd))) return true;
  if (/~\d/.test(word) && isCredentialFile(resolvePath(word, cwd))) return true;
  if (!/[*?]/.test(word)) return false;
  // A wildcard can expand to a credential file without naming it.
  const pattern = normalizePath(word, cwd);
  const slash = pattern.lastIndexOf('/');
  const directory = pattern.slice(0, slash) || '/';
  if (/[*?]/.test(directory) || directory.startsWith('//')) return false;
  const name = new RegExp(`^${pattern.slice(slash + 1).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
  try {
    return fs.readdirSync(directory).slice(0, 5000).some(entry => name.test(entry) &&
      (!entry.startsWith('.') || pattern.slice(slash + 1).startsWith('.')) && isCredentialFile(`${directory}/${entry.toLowerCase()}`));
  } catch { return false; }
}

function commandCredential(command: string, cwd?: string): string | undefined {
  return command.split(/[\s"'`;|&<>()=,@{}[\]]+/).find(word => word && matchesCredential(word, cwd));
}

// ============= Result =============

export interface FileTarget {
  /** As the tool wrote it. Shown to the user. */
  raw: string;
  resolved: string;
  /** A search over a directory also reads everything below it. */
  tree: boolean;
}

export interface FileUse {
  access: FileAccess;
  credential?: string;
  outside: FileTarget[];
  /** Reads an attachment of this conversation and nothing else outside the workspace. */
  attached: boolean;
}

export interface FileUseContext {
  toolName: string;
  input: Record<string, unknown>;
  cwd?: string;
  /** Known from the protocol. Otherwise derived from the tool name. */
  access?: FileAccess;
  /** Paths the client reports outside the arguments, such as ACP locations. */
  locations?: readonly string[];
  /** Files the user attached to this conversation. Read only when needed. */
  attachments?: () => readonly string[];
}

function isAttached(target: string, attachments: readonly string[]): boolean {
  const store = resolvePath(path.join(dataDirPath, 'chat-attachments'));
  return attachments.some(file => {
    const allowed = resolvePath(file);
    if (target === allowed) return !isWithin(store, allowed);
    // An attached folder includes its files. The shared attachment store never counts as one.
    return isWithin(target, allowed) && !isWithin(store, allowed) && isDirectory(allowed);
  });
}

export function inspectFileUse(ctx: FileUseContext): FileUse {
  const { toolName, input, cwd } = ctx;
  const command = commandOf(input);
  const access = ctx.access ?? accessOf(toolName, input);
  const named = [...new Set([...argumentPaths(toolName, input), ...ctx.locations ?? []])];
  const filter = typeof input.glob === 'string' ? [input.glob] : [];

  const credential = [...named, ...filter].find(raw => isCredentialFile(normalizePath(raw, cwd)) || isCredentialFile(resolvePath(raw, cwd)))
    ?? (command ? commandCredential(command, cwd) : undefined);

  const outside: FileTarget[] = [];
  let attached = false;
  if (cwd) {
    const root = resolvePath(cwd);
    let attachments: readonly string[] | undefined;
    for (const raw of [...named, ...command ? shellPaths(command) : []]) {
      const resolved = resolvePath(raw, cwd);
      if (!resolved || isWithin(resolved, root)) continue;
      if (access === 'read' && isAttached(resolved, attachments ??= ctx.attachments?.() ?? [])) {
        attached = true;
        continue;
      }
      outside.push({ raw, resolved, tree: isDirectory(resolved) });
    }
  }
  return { access, credential, outside, attached: attached && !outside.length };
}
