import { execFile } from 'node:child_process';
import { managedPlugin } from '../server/knowledge/easyrag-runtime.js';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Expose only counts per application, never library names or filesystem paths.
function summarize(sources: { kind: string; documents: number; evidence: number }[]) {
  const rows = new Map<string, { kind: string; documents: number; evidence: number }>();
  for (const source of sources) {
    const kind = ['zotero', 'endnote', 'mendeley', 'citavi', 'obsidian', 'notion', 'folder', 'references'].includes(source.kind)
      ? source.kind : 'other';
    const row = rows.get(kind) ?? { kind, documents: 0, evidence: 0 };
    if (!Number.isSafeInteger(source.documents) || !Number.isSafeInteger(source.evidence)) return [];
    row.documents += source.documents;
    row.evidence += source.evidence;
    rows.set(kind, row);
  }
  return [...rows.values()];
}

// The full CLI status also computes per-evidence vector coverage, which can
// time out on a cold large library. Count only the two indexed fields shown.
const status = `
import json
from easyrag.index import Index

def counts():
    index = Index()
    if not index.db_path.is_file():
        return []
    with index.connect() as db:
        return [dict(row) for row in db.execute("""
            SELECT s.kind, COUNT(d.id) AS documents, COALESCE(SUM(
              (SELECT COUNT(*) FROM evidence e WHERE e.document_id=d.id)
            ), 0) AS evidence
            FROM sources s LEFT JOIN documents d ON d.source=s.name
            GROUP BY s.name,s.kind
        """)]

sources = counts()
print(json.dumps(dict(sources=sources, documents=sum(s["documents"] for s in sources),
                      evidence=sum(s["evidence"] for s in sources))))
`;

// The plugin verifies the workspace identity and reuses the right loopback
// server, even when its usual port is occupied by a different application.
const workspace = [
  'from easyrag.index import Index',
  'from easyrag.workspace_http import workspace_origin',
  'print(workspace_origin(Index()))',
].join('\n');

export async function easyRag(action: 'status' | 'open', open: (url: string) => Promise<void>) {
  const plugin = await managedPlugin().catch(() => undefined);
  if (!plugin) return { state: 'missing' as const };
  try {
    const args = ['-c', action === 'status' ? status : workspace];
    const { stdout } = await run(plugin.python, ['-I', '-B', '-X', 'utf8', ...args], {
      env: plugin.env, cwd: plugin.cwd, windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024,
    });
    if (action === 'open') {
      const url = new URL(stdout.trim());
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.href !== url.origin + '/') {
        throw new Error('Invalid workspace address');
      }
      await open(url.href);
      return { state: 'opened' as const };
    }
    const { sources, documents, evidence } = JSON.parse(stdout);
    if (Array.isArray(sources) && [documents, evidence].every(n => Number.isSafeInteger(n) && n >= 0)) {
      return { state: 'ready' as const, sources: sources.length, documents, evidence, breakdown: summarize(sources) };
    }
  } catch { /* Do not return local paths, logs, or source names to the renderer. */ }
  return { state: 'unavailable' as const };
}
