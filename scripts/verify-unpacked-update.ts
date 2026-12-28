import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import asar from '@electron/asar';
import { scanUnpacked } from '../shared/update-codec.js';
import { parseManifest, sha512Base64, verifyManifestSignature } from '../shared/update-manifest.js';
import { downloadInfo, fetchManifest, planUpdate, stageRelease, stageUpdate, stagedSnapshot, supportsInstaller } from '../electron/updater/transfer.js';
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
  const setup = join(root, 'Clab-0.2.4-x64-setup.exe');
  writeFileSync(setup, Buffer.concat([Buffer.from('MZ'), randomBytes(1500000)]));
  execFileSync(process.execPath, ['--import', 'tsx', 'scripts/build-update.ts', '--version', '0.2.4',
    '--asar', next, '--zip', next, '--installer', setup, '--base-dir', bases, '--out', out], {
    env: { ...process.env, CLAB_UPDATE_PUBLIC_KEY: key,
      CLAB_UPDATE_PRIVATE_KEY: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64') },
  });
  const manifests = ['latest.json', 'latest-v2.json', 'latest-v3.json', 'latest-v4.json'].map(name => {
    const { manifest } = parseManifest(JSON.parse(readFileSync(join(out, name), 'utf8')));
    assert.ok(manifest && verifyManifestSignature(manifest, key).ok);
    return manifest;
  });
  const [, legacy, m, v4] = manifests;
  assert.equal(supportsInstaller(m, 'win32', 'x64'), false);
  assert.equal(supportsInstaller(v4, 'win32', 'arm64'), false);
  assert.equal(supportsInstaller(v4, 'win32', 'x64'), true);
  assert.equal(v4.assets.full.sha512, sha512Base64(readFileSync(setup)));
  assert.equal(parseManifest({ ...v4, assets: m.assets }).ok, false);
  assert.equal(parseManifest({ ...m, assets: v4.assets }).ok, false);
  assert.equal(parseManifest({ ...v4, version: '0.2.5' }).ok, false);
  const altered = structuredClone(v4);
  altered.assets.full.size++;
  assert.equal(verifyManifestSignature(altered, key).ok, false);
  const info = m.delivery!, external = info.unpacked!;
  assert.equal(legacy.delivery!.unpacked, undefined);
  assert.equal(parseManifest({ ...legacy, delivery: info }).ok, false);
  assert.equal(parseManifest({ ...m, delivery: legacy.delivery }).ok, false);
  assert.equal(parseManifest({ ...m, delivery: { ...info, unpacked: { ...external, target: { size: -1 } } } }).ok, false);
  const forged = structuredClone(m);
  forged.delivery!.unpacked!.target.size++;
  assert.equal(verifyManifestSignature(forged, key).ok, false);
  globalThis.fetch = async url => {
    assert.ok(String(url).endsWith('/latest-v4.json'));
    return Response.json(v4);
  };
  assert.deepEqual(await fetchManifest('https://github.com/releases/latest.json'), v4);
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
    const bytes = readFileSync(name === v4.assets.full.name ? setup : join(out, name));
    if (name === v4.assets.full.name && mode === 'bad-setup') bytes[0] ^= 1;
    if (name === choice.code.name && mode === 'offline') return new Response(null, { status: 503 });
    if (name === choice.code.name && mode === 'gone') return new Response(null, { status: 410 });
    if (name === choice.code.name && mode === 'bad-patch') bytes[0] ^= 1;
    if (name === choice.files!.name) {
      if (mode === 'missing') return new Response(null, { status: 404 });
      if (mode === 'corrupt') bytes[0] ^= 1;
    }
    return new Response(new Uint8Array(bytes));
  };
  if (process.platform === 'win32' && process.arch === 'x64') {
    const full = v4.assets.full;
    const getPlan = (runtime = m.runtimeVersion) => planUpdate(v4, resources, runtime, 'win32', 'x64');
    const stageV4 = async (runtime?: string) => {
      requested.length = 0;
      // Each scenario starts with a clean cache. A validated .part from
      // the previous case would otherwise satisfy the next request.
      sweepStagedFiles(stage);
      return stageRelease(stage, resources, v4, await getPlan(runtime), name => join(stage, name + '.download'), noop, noop);
    };
    assert.ok((await stageV4()).plan);
    assert.deepEqual(requested, [choice.code.name, choice.files.name]);
    mode = 'bad-setup';
    await assert.rejects(stageV4('other-runtime'), { code: 'digest' });
    assert.deepEqual(requested, [full.name]);
    mode = 'normal';
    const fallback = await stageV4('other-runtime');
    assert.equal(fallback.plan, undefined);
    assert.deepEqual(readFileSync(fallback.staged), readFileSync(setup));
    assert.deepEqual(requested, [full.name]);
    v4.delivery!.deltas = [];
    v4.delivery!.unpacked!.deltas = [];
    assert.equal(await getPlan(), undefined);
    assert.equal((await stageV4()).asset, full);
    assert.deepEqual(requested, [full.name]);
    v4.delivery!.deltas = info.deltas;
    for (mode of ['bad-patch', 'offline']) {
      await assert.rejects(stageV4(), { code: mode === 'offline' ? 'network' : 'digest' });
      assert.deepEqual(requested, [choice.code.name]);
    }
    mode = 'gone';
    assert.equal((await stageV4()).asset, full);
    assert.deepEqual(requested, [choice.code.name, full.name]);
    sweepStagedFiles(stage);
    requested.length = 0;
    console.log('PASS v4 delta first, no base, runtime mismatch, HTTP 410, no ZIP, tampered installer, corrupt patch and network refusal');
  }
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
