import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import asar from '@electron/asar';
import { scanUnpacked } from '../shared/update-codec.js';
import { parseManifest, sha512Base64, verifyManifestSignature } from '../shared/update-manifest.js';
import { downloadInfo, fetchManifest, planUpdate, stageUpdate, stagedSnapshot } from '../electron/updater/transfer.js';
import { sweepStagedFiles } from '../electron/updater/apply-artifacts.js';
import { replaySwap } from './replay-update-swap.js';

const root = mkdtempSync(join(tmpdir(), 'clab unpacked test '));
const originalFetch = globalThis.fetch;
const resources = join(root, 'resources'), source = join(root, 'source'), out = join(root, 'out');
const stage = join(root, 'stage'), bases = join(root, 'bases'), staged = join(stage, 'app.asar.download');
const installed = join(resources, 'app.asar'), next = join(root, 'next.asar');
const files = installed + '.unpacked', target = next + '.unpacked';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const key = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const noop = () => {};
try {
  for (const folder of [resources, source, stage, bases, files]) mkdirSync(folder);
  writeFileSync(join(source, 'static.bin'), randomBytes(300000));
  for (const [path, version] of [[installed, '0.2.2'], [next, '0.2.4']]) {
    writeFileSync(join(source, 'package.json'), JSON.stringify({ version, clabBuild: 1 }));
    await asar.createPackage(source, path);
  }
  copyFileSync(installed, join(bases, 'old.asar'));
  writeFileSync(join(files, 'helper.cjs'), 'const value = 1;');
  writeFileSync(join(files, 'older.txt'), 'obsolete');
  writeFileSync(join(files, 'large.node'), randomBytes(900000));
  await scanUnpacked(files, join(bases, 'old.unpacked'));
  cpSync(files, target, { recursive: true });
  writeFileSync(join(target, 'helper.cjs'), 'const value = 2;');
  rmSync(join(target, 'older.txt'));
  mkdirSync(join(target, '子目录'));
  writeFileSync(join(target, '子目录', 'empty file.bin'), '');
  // Use the actual CLI and disposable keys. The full ZIP is never requested.
  execFileSync(process.execPath, ['--import', 'tsx', 'scripts/build-update.ts', '--version', '0.2.4',
    '--asar', next, '--zip', next, '--base-dir', bases, '--out', out], {
    env: { ...process.env, CLAB_UPDATE_PUBLIC_KEY: key,
      CLAB_UPDATE_PRIVATE_KEY: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64') },
  });
  const manifests = ['latest.json', 'latest-v2.json', 'latest-v3.json'].map(name => {
    const { manifest } = parseManifest(JSON.parse(readFileSync(join(out, name), 'utf8')));
    assert.ok(manifest && verifyManifestSignature(manifest, key).ok);
    return manifest;
  });
  const [, legacy, m] = manifests;
  const info = m.delivery!, external = info.unpacked!;
  assert.equal(legacy.delivery!.unpacked, undefined);
  assert.equal(parseManifest({ ...legacy, delivery: info }).ok, false);
  assert.equal(parseManifest({ ...m, delivery: legacy.delivery }).ok, false);
  assert.equal(parseManifest({ ...m, delivery: { ...info, unpacked: { ...external, target: { size: -1 } } } }).ok, false);
  const forged = structuredClone(m);
  forged.delivery!.unpacked!.target.size++;
  assert.equal(verifyManifestSignature(forged, key).ok, false);
  globalThis.fetch = async url => {
    assert.ok(String(url).endsWith('/latest-v3.json'));
    return Response.json(m);
  };
  assert.deepEqual(await fetchManifest('https://github.com/releases/latest.json'), m);
  const plan = () => planUpdate(m, resources, m.runtimeVersion, 'win32', 'x64');
  assert.equal(await planUpdate(legacy, resources, m.runtimeVersion, 'win32', 'x64'), undefined);
  assert.equal(await planUpdate(m, resources, 'old-runtime', 'win32', 'x64'), undefined);
  assert.equal(await planUpdate(m, resources, m.runtimeVersion, 'win32', 'arm64'), undefined);
  const choice = (await plan())!;
  assert.ok(choice.files && 'base' in choice.files && 'base' in choice.code);
  assert.equal(downloadInfo(choice).size, choice.code.size + choice.files.size);
  assert.ok(choice.files.size < external.compressed.size / 4);
  console.log('PASS signed v1/v2/v3, compatibility and two direct deltas', choice.code.size, choice.files.size);
  const requested: string[] = [];
  let mode = 'normal';
  globalThis.fetch = async url => {
    const name = String(url).split('/').pop()!;
    requested.push(name);
    const bytes = readFileSync(join(out, name));
    if (name === choice.files!.name) {
      if (mode === 'missing') return new Response(null, { status: 404 });
      if (mode === 'corrupt') bytes[0] ^= 1;
    }
    return new Response(new Uint8Array(bytes));
  };
  const prepare = async () => {
    const p = (await plan())!;
    let last = 0;
    await stageUpdate(stage, staged, resources, m, p, noop, (received, total) => {
      assert.ok(received >= last && received <= total);
      last = received;
    });
    assert.equal(last, downloadInfo(p).size);
    sweepStagedFiles(stage, staged, stagedSnapshot(staged));
    return p;
  };
  mode = 'corrupt';
  await assert.rejects(prepare, { code: 'digest' });
  assert.deepEqual(requested, [choice.code.name, choice.files.name]);
  assert.ok(!existsSync(stagedSnapshot(staged)));
  mode = 'missing';
  assert.equal((await prepare()).files, external.compressed);
  assert.equal(requested.at(-1), external.compressed.name);
  await replaySwap(stage, resources, staged, m, 'timeout');
  mode = 'normal';
  for (const test of ['lock', 'corrupt', 'unsafe', 'ok'] as const) {
    requested.length = 0;
    await prepare();
    assert.deepEqual(requested, [choice.code.name, choice.files.name]);
    const spec = structuredClone(m);
    if (test === 'corrupt' || test === 'unsafe') {
      const bytes = readFileSync(stagedSnapshot(staged));
      if (test === 'unsafe') {
        bytes.write('../bad.cjs', 12);
        spec.delivery!.unpacked!.target.sha512 = sha512Base64(bytes);
      } else bytes[bytes.length - 1] ^= 1;
      writeFileSync(stagedSnapshot(staged), bytes);
    }
    await replaySwap(stage, resources, staged, spec, test);
  }
  assert.equal((await plan())!.files, undefined);
  assert.ok(await planUpdate(legacy, resources, m.runtimeVersion, 'win32', 'x64'));
  assert.equal(readFileSync(join(files, 'helper.cjs'), 'utf8'), 'const value = 2;');
  assert.ok(!existsSync(join(files, 'older.txt')) && existsSync(join(files, '子目录', 'empty file.bin')));
  assert.ok(!existsSync(join(resources, 'bad.cjs')));
  console.log('PASS fallback, progress, corruption and unsafe path rejection, swap lock, rollback, additions/deletions and unchanged skip');
} finally {
  globalThis.fetch = originalFetch;
  rmSync(root, { recursive: true, force: true });
}
