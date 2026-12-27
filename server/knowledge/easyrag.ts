import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { managedPlugin } from './easyrag-runtime.js';
import type { KnowledgeSource } from './source-index.js';

// Use the managed plugin's local API. No MCP command line from the manifest,
// no background server, model service, refresh, register or index operation.
// A missing/empty sources argument would search every plugin library.
const reader = String.raw`
import json, os, sys
from easyrag.index import Index
from easyrag.retrieval import search_interactive

def key(kind, path):
    if kind in ("zotero", "notion") and os.path.isdir(path):
        path = os.path.join(path, "zotero.sqlite" if kind == "zotero" else "notion.db")
    return (kind, os.path.normcase(os.path.normpath(path)))

def read():
    req = json.load(sys.stdin)
    index = Index()
    allowed = {key(s["kind"], s["path"]): s["id"] for s in req["sources"]}
    names = {}
    with index.connect() as db:
        for row in db.execute("SELECT name, kind, path FROM sources"):
            if not row["name"] or not row["path"]:
                continue
            source = allowed.get(key(row["kind"], row["path"]))
            if source:
                names[row["name"]] = source
        if not names:
            return []
        if "id" in req:
            row = db.execute("SELECT d.source FROM evidence e JOIN documents d ON d.id=e.document_id WHERE e.id=?",
                             (req["id"],)).fetchone()
            if not row or row["source"] not in names:
                return []

    def checked(eid):
        item = index.read(eid, context=0)
        source = names.get(item["source"])
        if not source or item.get("historical") or item.get("source_state") not in ("same_version", "indexed_record"):
            return None
        loc = item.get("locator") or {}
        result = dict(sourceId=source, id=eid, title=item["title"], text=item["quote"], page=loc.get("physical_page"))
        if "id" in req and result["page"]:
            result["file"] = loc.get("path")
            result["zoteroKey"] = (item.get("metadata") or {}).get("zotero_key")
        return result

    if "id" in req:
        return [checked(req["id"])]
    found = search_interactive(index, req["query"], sources=list(names), profile="balanced",
                               limit=req["limit"], evidence_per_document=2)
    results = []
    for doc in found["documents"]:
        for candidate in doc["evidence"]:
            if candidate["source"] not in names:
                continue
            try:
                item = checked(candidate["evidence_id"])
            except (KeyError, ValueError, OSError):
                continue
            if item and item["text"].strip():
                results.append(item)
                break
    return results

print(json.dumps(read(), ensure_ascii=False))
`;

export interface EasyRagEvidence {
  sourceId: string;
  id: string;
  title: string;
  text: string;
  page?: number;
  file?: string;
  zoteroKey?: string;
}

type Request = { query: string; limit: number } | { id: string };
const run = promisify(execFile);
let running = 0;

/** A bounded, read-only lookup. Failure is local to this turn and never
 * exposes command lines, paths or plugin errors to agents or clients. */
export async function readEasyRag(sources: KnowledgeSource[], request: Request): Promise<EasyRagEvidence[]> {
  if (!sources.length || running >= 2) return [];
  running++;
  try {
    const plugin = await managedPlugin();
    if (!plugin) return [];
    const child = run(plugin.python, ['-I', '-B', '-X', 'utf8', '-c', reader], {
      env: plugin.env, cwd: plugin.cwd, windowsHide: true, timeout: 12000, maxBuffer: 1024 * 1024,
    });
    child.child.stdin?.on('error', () => { /* early exit is handled below */ });
    child.child.stdin?.end(JSON.stringify({
      ...request, sources: sources.map(({ id, kind, path }) => ({ id, kind, path })),
    }));
    const rows = JSON.parse((await child).stdout);
    if (!Array.isArray(rows)) return [];
    return rows.filter(row => row && sources.some(s => s.id === row.sourceId) &&
      typeof row.id === 'string' && /^[a-f0-9]{32}$/i.test(row.id) &&
      typeof row.title === 'string' && typeof row.text === 'string' && row.text.trim() &&
      (row.page == null || (Number.isSafeInteger(row.page) && row.page > 0)) &&
      (row.file == null || typeof row.file === 'string'));
  } catch { return []; }
  finally { running--; }
}
