// Use Node itself as an offline, executable fixture. No vendor package or global installation.
import './lib/temp-data-dir.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { ACP_REGISTRY_URL, createAcpRegistry, resolveRegistryPlatformTarget } from '../server/agents/acpRegistry.js';
import { classifyFailure } from '../server/agents/recovery.js';
import { createRuntimeManager } from '../server/agents/managedRuntimes.js';
import { activeRuntime, activateRuntime, runtimeForCommand, runtimeRoot } from '../server/agents/runtimeFiles.js';
import { runtimeBusy } from '../shared/agent-runtime.js';

assert.equal(classifyFailure('ACP 错误 -32000: log in to Muse before opening a session'), 'auth');
const id = 'muse-code';
const platform = resolveRegistryPlatformTarget(process.platform, process.arch, undefined)!;
const cmd = process.platform === 'win32' ? './muse.exe' : './muse';
const bytes = fs.readFileSync(process.execPath);
const hash = createHash('sha256').update(bytes).digest('hex');
const origin = 'https://lookaside.facebook.com/lookaside/muse/download/?channel=fixture';
let archive = origin;
let sha256 = hash;
let busy = false;
let probeOK = true;
let version = '1.0.0';
let downloads = 0;
const manager = createRuntimeManager({
  installed: agent => agent === 'pi' || !!activeRuntime(agent),
  busy: () => busy,
  probe: async agent => !!activeRuntime(agent) && probeOK,
  client: (signal, onDownload) => createAcpRegistry({
    dataDir: runtimeRoot, signal, onDownload,
    fetchImpl: async url => {
      if (url === ACP_REGISTRY_URL) {
        return Response.json({ version: '1.0.0', agents: [{ id, name: 'Muse', description: '', version,
          distribution: { binary: { [platform]: { cmd, archive, sha256 } } } }] });
      }
      assert.equal(url, origin);
      downloads++;
      return new Response(bytes);
    },
  }),
});
const state = () => manager.list().find(r => r.id === id)!;
async function settle(phase: string) {
  for (let i = 0; i < 400 && runtimeBusy(state()); i++) await sleep(50);
  assert.equal(state().phase, phase, state().error);
}
assert.throws(() => manager.start('../x', 'install'));
assert.throws(() => manager.start('pi', 'install'));
assert.throws(() => manager.start('pi', 'update'));
manager.start(id, 'install');
assert.throws(() => manager.start(id, 'install'));
manager.start(id, 'cancel');
await settle('cancelled');
assert.equal(activeRuntime(id), undefined);
archive = 'https://invalid.example/test.exe';
manager.start(id, 'install');
await settle('failed');
assert.equal(downloads, 0);
archive = origin;
sha256 = '0'.repeat(64);
manager.start(id, 'install');
await settle('failed');
assert.equal(activeRuntime(id), undefined);
sha256 = hash;
manager.start(id, 'install');
await settle('idle');
assert.equal(state().managed, version);
assert.equal(state().bytes, bytes.length);
const first = activeRuntime(id)!.binary;
assert.equal(runtimeForCommand('muse'), first);
assert.throws(() => activateRuntime(id, { version, executable: process.execPath }));
assert.throws(() => manager.start(id, 'install'));
assert.throws(() => manager.start(id, 'update'));
version = '1.1.0';
manager.start(id, 'check');
await settle('idle');
assert.equal(state().update, version);
busy = true;
assert.throws(() => manager.start(id, 'update'));
busy = false;
probeOK = false;
manager.start(id, 'update');
await settle('failed');
assert.equal(activeRuntime(id)!.binary, first);
probeOK = true;
manager.start(id, 'update');
await settle('idle');
assert.equal(state().managed, version);
assert.equal(state().update, undefined);
console.log('OK: private install, allowlist, checksum, duplicate, cancel, update, busy guard, rollback and retry');
