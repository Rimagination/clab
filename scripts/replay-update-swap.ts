import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SWAP_HELPER_SOURCE } from '../electron/updater/swap-helper-source.js';
import { stagedSnapshot } from '../electron/updater/transfer.js';
import { digestFile, unpackedFingerprint } from '../shared/update-codec.js';
import type { UpdateManifest } from '../shared/update.js';

// Run the shipping standalone helper on disk with a simulated application,
// monotonic clock and install lock. No Electron processes or real installs.
export async function replaySwap(dir: string, resources: string, staged: string, manifest: UpdateManifest,
  mode: 'ok' | 'timeout' | 'lock' | 'corrupt' | 'unsafe') {
  const targetAsar = join(resources, 'app.asar');
  const markerPath = join(dir, 'apply-state.json'), healthPath = join(dir, 'health.json');
  const helperPath = join(dir, 'swap.cjs'), jobPath = join(dir, 'job.json');
  const delivery = manifest.delivery!;
  const snapshot = delivery.unpacked!.target;
  const original = await digestFile(targetAsar);
  const fingerprint = await unpackedFingerprint(targetAsar + '.unpacked');
  const job = {
    mode, helperPath, jobPath, targetAsar, markerPath, healthPath, backupPath: targetAsar + '.bak',
    parentPid: 1, stagedAsar: staged, stagedSize: manifest.assets.asar.size, stagedSha512: manifest.assets.asar.sha512,
    unpacked: { ...snapshot, fingerprint: delivery.unpackedSha512 }, version: manifest.version,
    build: delivery.build, nonce: 'test', healthTimeoutMs: 500, lockTimeoutMs: 500,
  };
  writeFileSync(jobPath, JSON.stringify(job));
  writeFileSync(helperPath, SWAP_HELPER_SOURCE);
  const harness = join(dir, 'simulate.cjs');
  writeFileSync(harness, String.raw`
    const fs = require('node:fs');
    const job = JSON.parse(fs.readFileSync(process.argv[2]));
    let clock = 0;
    globalThis.__CLAB_SWAP_HOOKS__ = {
      now: () => clock, sleep: async ms => { clock += ms; },
      kill: () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); },
      processes: () => [], holders: () => [],
      rename: (from, to) => {
        if (job.mode === 'lock' && from === job.targetAsar + '.new') {
          throw Object.assign(new Error('locked'), { code: 'EBUSY' });
        }
        fs.renameSync(from, to);
      },
    };
    require('node:child_process').spawn = () => {
      if (job.mode === 'ok' || job.mode === 'timeout') {
        fs.writeFileSync(job.healthPath, JSON.stringify({
          version: job.version, build: job.build, nonce: job.mode === 'ok' ? job.nonce : 'wrong',
        }));
      }
      return { pid: 100, unref() {} };
    };
    require(require('node:path').resolve(job.helperPath));
  `);
  execFileSync(process.execPath, [harness, jobPath], { timeout: 60000 });
  const state = existsSync(markerPath) ? JSON.parse(readFileSync(markerPath, 'utf8')) : undefined;
  assert.equal(state?.state, mode === 'ok' ? undefined : mode === 'timeout' ? 'rolled-back' : 'failed', state?.error);
  if (mode === 'unsafe') assert.match(state.error, /路径/);
  if (mode === 'corrupt') assert.match(state.error, /校验/);
  if (mode === 'lock') assert.match(state.error, /占用/);
  assert.equal((await digestFile(targetAsar)).sha512, mode === 'ok' ? manifest.assets.asar.sha512 : original.sha512);
  assert.equal(await unpackedFingerprint(targetAsar + '.unpacked'), mode === 'ok' ? delivery.unpackedSha512 : fingerprint);
  assert.deepEqual(readdirSync(resources).sort(), ['app.asar', 'app.asar.unpacked']);
  for (const p of [staged, stagedSnapshot(staged), jobPath, helperPath, healthPath]) assert.ok(!existsSync(p), p);
}
