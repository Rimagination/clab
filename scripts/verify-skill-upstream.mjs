/** node --import tsx scripts/verify-skill-upstream.mjs — 临时主目录和内存 GitHub 响应。 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const tmp = fs.mkdtempSync(path.resolve('.tmp/skill-update-'));
process.env.CLAB_DATA_DIR = path.join(tmp, 'data');
process.env.CLAB_EXT_HOME = tmp;
const root = path.join(tmp, '.agents', 'skills');
const dir = path.join(root, 'demo');
const link = path.join(tmp, '.zcode', 'skills', 'demo');
const lock = path.join(tmp, '.agents', '.skill-lock.json');
const old = '1'.repeat(40);
const latest = '2'.repeat(40);
const text = version => '---\nname: demo\nversion: ' + version + '\n---\nA local test.';
const other = { source: 'local', sourceType: 'local', updatedAt: 'unchanged' };
fs.mkdirSync(dir, { recursive: true });
fs.mkdirSync(path.dirname(link), { recursive: true });
fs.symlinkSync(dir, link, process.platform === 'win32' ? 'junction' : 'dir');
fs.writeFileSync(lock, JSON.stringify({ version: 3, skills: {
  demo: { sourceType: 'github', source: 'example/demo', skillPath: 'skills/demo/SKILL.md', skillFolderHash: old },
  other,
} }));
const file = path.join(dir, 'SKILL.md');
fs.writeFileSync(file, text(1));
fs.writeFileSync(path.join(dir, 'ref.txt'), 'original');
const blobs = new Map();
function blob(name, body) {
  const size = Buffer.byteLength(body);
  const sha = createHash('sha1').update('blob ' + size + '\0').update(body).digest('hex');
  blobs.set(sha, body);
  return { type: 'blob', mode: '100644', path: name, sha, size };
}
let mode = '';
const log = [];
globalThis.fetch = async (input, options) => {
  const url = new URL(input);
  assert.equal(url.origin, 'https://api.github.com');
  assert.equal(options.redirect, 'error');
  assert(!options.headers.authorization);
  log.push(url.pathname);
  const id = url.pathname.split('/').at(-1);
  if (url.pathname.includes('/blobs/')) return new Response(mode === 'tamper' ? 'tamper' : blobs.get(id));
  if (id === 'HEAD') return Response.json({ sha: old, tree: [{ type: 'tree', path: 'skills/demo', sha: latest }] });
  const files = id === old ? [blob('SKILL.md', text(1)), blob('ref.txt', 'original')]
    : [blob('SKILL.md', text(mode === 'downgrade' ? 0 : 2)), blob(mode === 'unsafe' ? '../outside' : 'ref.txt', 'new')];
  return Response.json({ sha: id, tree: files });
};

const { runImport } = await import('../server/extensions/import.ts');
const { checkUpstream, updateUpstream } = await import('../server/extensions/skill-upstream.ts');
const { findItem, listSources } = await import('../server/extensions/store.ts');
runImport();
assert.equal(log.length, 0);
await assert.rejects(updateUpstream('demo', latest));
const checked = await checkUpstream();
assert.equal(checked.length, 1);
assert.deepEqual(checked[0].agents, ['zcode']);
assert.equal(checked[0].latest, latest);
fs.writeFileSync(path.join(dir, 'ref.txt'), 'edited');
await assert.rejects(updateUpstream('demo', latest), /本地修改/);
fs.writeFileSync(path.join(dir, 'ref.txt'), 'original');
mode = 'unsafe';
await assert.rejects(updateUpstream('demo', latest), /特殊路径/);
mode = 'tamper';
await assert.rejects(updateUpstream('demo', latest), /校验/);
mode = 'downgrade';
await assert.rejects(updateUpstream('demo', latest), /较新版本/);
assert.equal(fs.readFileSync(file, 'utf8'), text(1));
mode = '';
const report = await updateUpstream('demo', latest);
assert.equal(fs.readFileSync(path.join(report.backup, 'SKILL.md'), 'utf8'), text(1));
assert.equal(fs.readFileSync(path.join(link, 'SKILL.md'), 'utf8'), text(2));
assert.equal(fs.readFileSync(path.join(link, 'ref.txt'), 'utf8'), 'new');
const updated = JSON.parse(fs.readFileSync(lock, 'utf8'));
assert.deepEqual(updated.skills.other, other);
assert.equal(updated.skills.demo.skillFolderHash, latest);
const sources = listSources(findItem('skill', 'demo').id);
assert.equal(sources.length, 2);
assert.equal(new Set(sources.map(s => s.contentHash)).size, 1);
await assert.rejects(updateUpstream('demo', latest));
console.log('PASS GitHub 来源检查、共享更新、备份、去重、本地改动与异常响应保护');
