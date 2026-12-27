import { access, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

// Use only EasyRAG's managed local installation. Never execute a command,
// arguments or arbitrary environment overrides supplied by an MCP manifest.
export async function managedPlugin() {
  if (!process.env.LOCALAPPDATA) return;
  const root = await realpath(path.join(process.env.LOCALAPPDATA, 'EasyRAG-Plugin'));
  const marketplace = path.join(root, 'marketplace');
  await access(path.join(marketplace, '.easyrag-managed'));
  const config = JSON.parse(await readFile(path.join(marketplace, 'plugins', 'easyrag', '.mcp.json'), 'utf8'));
  const server = config?.mcpServers?.easyrag;
  if (typeof server?.command !== 'string' || !path.isAbsolute(server.command)) return;
  const runtime = /^v[\d.]+-[\da-f]+[\\/]runtime[\\/]Scripts[\\/]python\.exe$/i;
  if (!runtime.test(path.relative(root, server.command))) return;
  const python = await realpath(server.command);
  if (!runtime.test(path.relative(root, python))) return;
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(server.env ?? {})) {
    if (/^EASYRAG_[A-Z0-9_]+$/.test(key) && typeof value === 'string') env[key] = value;
  }
  return { python, env, cwd: path.dirname(python) };
}
