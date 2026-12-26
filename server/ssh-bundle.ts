import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';

// Recreate the existing wire format locally. Never enumerate a live workspace
// or let a remote peer supply paths. All referenced bytes are pinned at build time.
export async function workspacePayload(build: string): Promise<Buffer> {
  const compressed = await readFile(join(build, 'ssh-workspace-runtime.json.gz'));
  const { files, references } = JSON.parse((await promisify(gunzip)(compressed, { maxOutputLength: 32 * 1024 * 1024 })).toString('utf8'));
  if (!files?.['package.json'] || !references?.['dist/index.html'] || !references['dist-electron/harness.cjs']) {
    throw new Error('SSH 工作区资源清单不完整');
  }
  for (const [name, expected] of Object.entries(references)) {
    if (!/^(?:(?:dist|connect\/dist)\/.+|dist-electron\/(?:harness|kb-mcp|clab-mcp|sdk-settings-shim)\.cjs)$/.test(name) ||
        /[\\:\x00-\x1f]/.test(name) || name.split('/').some(part => !part || part === '.' || part === '..' || /[ .]$/.test(part))) {
      throw new Error('SSH 工作区资源路径无效');
    }
    const content = await readFile(join(dirname(build), name));
    if (createHash('sha256').update(content).digest('hex') !== expected) throw new Error('SSH 工作区资源校验失败');
    files[name] = content.toString('base64');
  }
  return promisify(gzip)(Buffer.from(JSON.stringify(files)));
}
