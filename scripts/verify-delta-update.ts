import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import { encodePatch, reconstructCode, selectPayload } from '../shared/update-codec.js';
import { canonicalManifestBody, evaluateManifest, sha512Base64 } from '../shared/update-manifest.js';
import type { UpdateManifest } from '../shared/update.js';
import { decideBootOutcome } from '../electron/updater/boot-outcome.js';
import { updateVersion, windowsVersion } from '../shared/windows-version.mjs';
import { fetchManifest, stagePayload, downloadAsset } from '../electron/updater/transfer.js';

const dir = await mkdtemp(join(tmpdir(), 'clab-delta-test-'));
const file = (name: string) => join(dir, name);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const opts = { currentVersion: '0.2.0', currentBuild: 1, runtimeVersion: '44.7.2',
  publicKeyBase64: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') };
const original = randomBytes(750_003);
const changed = Buffer.concat([original.subarray(0, 27), randomBytes(9_030), original.subarray(27), Buffer.from('新版本')]);
const bytes = brotliCompressSync(Buffer.concat([...encodePatch(original, changed)]));
const packed = brotliCompressSync(changed);
const host = 'https://github.com/Rimagination/clab/releases/download/v0.2.0/';
const asset = (name: string, b: Buffer) => ({ name, size: b.length, sha512: sha512Base64(b), url: host + name });
const asar = asset('app.asar', changed);
const patch = { ...asset('update.delta.br', bytes), base: { size: original.length, sha512: sha512Base64(original) } };
const compressed = asset('update.asar.br', packed);
const delivery = { build: 2, arch: 'x64', platform: 'win32', unpackedSha512: sha512Base64(original), compressed, deltas: [patch] } as const;
function signed(update: Partial<UpdateManifest> = {}) {
  const manifest: UpdateManifest = {
    schemaVersion: 2, delivery: { ...delivery, deltas: [patch] }, version: '0.2.0', runtimeVersion: opts.runtimeVersion,
    notes: '', channel: 'stable', releasedAt: new Date().toISOString(), assets: { asar, full: asset('app.zip', packed) },
    signature: '', ...update,
  };
  manifest.signature = sign(null, Buffer.from(canonicalManifestBody(manifest)), privateKey).toString('base64');
  return manifest;
}
const current = signed();
const originalFetch = globalThis.fetch;
const empty = () => {};
const base = file('base.asar');
const target = file('ready.download');
const run = () => stagePayload(dir, target, base, current.assets.asar, current.delivery!, patch, empty, empty);
const ok = (buffer: Buffer) => new Response(new Uint8Array(buffer));
const failure = (code: string) => (e: unknown) => (e as { code?: string }).code === code;
try {
  const revision = signed({ version: updateVersion('0.2.2.1') });
  assert.equal(revision.version, '0.2.2+win.1');
  assert.equal(windowsVersion(revision.version), '0.2.2.1');
  assert.equal(windowsVersion('0.2.3-beta.1'), '0.2.3-beta.1');
  assert.equal(evaluateManifest(revision, { ...opts, currentVersion: '0.2.2' }).status, 'available');
  assert.equal(evaluateManifest(revision, { ...opts, currentVersion: updateVersion('0.2.2.1'), currentBuild: 2 }).status, 'latest');
  assert.equal(evaluateManifest(current, opts).status, 'available');
  assert.equal(evaluateManifest(current, { ...opts, currentBuild: 2 }).status, 'latest');
  assert.equal(evaluateManifest(current, { ...opts, currentBuild: 3 }).status, 'latest');
  assert.equal(evaluateManifest(signed({ version: '0.1.9' }), opts).status, 'latest');
  assert.equal(evaluateManifest(signed({ version: '0.3.0' }), { ...opts, currentBuild: 55 }).status, 'available');
  assert.equal(evaluateManifest(signed({ schemaVersion: 1, delivery: undefined }), opts).status, 'latest');
  assert.equal(evaluateManifest({ ...current, delivery: { ...delivery, build: 9 } }, opts).status, 'invalid');
  assert.equal(evaluateManifest(signed({ delivery: { ...current.delivery!, build: -2 } }), opts).status, 'invalid');
  const incompatible = evaluateManifest(current, { ...opts, runtimeVersion: '40.0.0' });
  assert.ok(incompatible.status === 'available' && incompatible.requiresFull);
  assert.equal(decideBootOutcome({ state: 'rolled-back', version: '0.2.0', build: 2 }, '0.2.0', 1).kind, 'rolled-back');
  assert.equal(selectPayload(current.delivery!, patch.base), patch);
  assert.equal(selectPayload(current.delivery!, asar), compressed);
  assert.equal(selectPayload({ ...current.delivery!, deltas: [{ ...patch, size: compressed.size }] }, patch.base), compressed);
  console.log('PASS signed metadata, build ordering, compatibility, skip versions, rollback and smaller payload');
  await writeFile(base, original);
  let calls = 0;
  globalThis.fetch = async () => { calls++; return Response.redirect('https://example.invalid/file'); };
  await assert.rejects(run, failure('manifest-invalid'));
  assert.equal(calls, 1);
  globalThis.fetch = async () => ok(Buffer.alloc(512 * 1024 + 1));
  await assert.rejects(fetchManifest(host + 'latest.json'), failure('manifest-invalid'));
  const urls: string[] = [];
  globalThis.fetch = async url => {
    urls.push(String(url));
    return String(url).endsWith('latest.json') ? Response.json(current) : new Response(null, { status: 404 });
  };
  assert.deepEqual(await fetchManifest(host + 'latest.json'), current);
  assert.deepEqual(urls, ['latest-v4.json', 'latest-v3.json', 'latest-v2.json', 'latest.json'].map(name => host + name));
  const split = Math.floor(bytes.length / 3);
  globalThis.fetch = async () => ok(bytes.subarray(0, split));
  await assert.rejects(run, failure('network'));
  globalThis.fetch = async (_, init) => {
    assert.equal(new Headers(init?.headers).get('Range'), 'bytes=' + split + '-');
    return new Response(new Uint8Array(bytes.subarray(split)), { status: 206, headers: { 'Content-Range': 'bytes 0-3/4' } });
  };
  await assert.rejects(run, failure('digest'));
  globalThis.fetch = async (_, init) => {
    assert.equal(new Headers(init?.headers).get('Range'), 'bytes=' + split + '-');
    return new Response(new Uint8Array(bytes.subarray(split)), { status: 206, headers: { 'Content-Range': 'bytes ' + split + '-' + (bytes.length - 1) + '/' + bytes.length } });
  };
  await run();
  assert.ok((await readFile(target)).equals(changed));
  console.log('PASS rejected redirect, bounded manifest, legacy 404, interrupted HTTP, invalid Range, 206 resume, exact reconstruction');
  await rm(target);
  const cached = await downloadAsset(dir, patch, empty);
  await writeFile(cached, bytes.subarray(0, split));
  globalThis.fetch = async () => ok(bytes);
  await run();
  assert.ok((await readFile(target)).equals(changed));
  await rm(cached);
  await rm(target);
  const corrupt = Buffer.from(bytes);
  corrupt[0] ^= 1;
  calls = 0;
  globalThis.fetch = async () => { calls++; return ok(corrupt); };
  await assert.rejects(run, failure('digest'));
  assert.equal(calls, 1);
  assert.ok(!(await readdir(dir)).includes('ready.download'));
  globalThis.fetch = async url => String(url) === patch.url ? new Response(null, { status: 404 }) : ok(packed);
  await run();
  assert.ok((await readFile(target)).equals(changed));
  await rm(target);
  await writeFile(base, Buffer.alloc(original.length));
  globalThis.fetch = async url => { assert.equal(String(url), compressed.url); return ok(packed); };
  await run();
  assert.ok((await readFile(target)).equals(changed));
  console.log('PASS ignored Range, corrupt patch fails closed, missing patch and changed old bytes select compressed archive');
  await writeFile(base, original);
  const ops = Buffer.alloc(12);
  ops.write('CLD1');
  ops.writeUInt32LE(original.length - 2, 4);
  ops.writeUInt32LE(4096, 8);
  await writeFile(file('bad'), brotliCompressSync(ops));
  await assert.rejects(reconstructCode(file('bad'), file('tmp1'), asar, { path: base, digest: patch.base }), /越界/);
  await writeFile(file('bad'), packed);
  await assert.rejects(reconstructCode(file('bad'), file('tmp2'), { ...asar, size: 250 }), /超出/);
  await assert.rejects(reconstructCode(file('bad'), file('tmp3'), { ...asar, sha512: patch.sha512 }), /不符/);
  assert.ok((await readFile(base)).equals(original));
  console.log('PASS invalid copy offset, decompression limit, target digest and original preservation');
} finally {
  globalThis.fetch = originalFetch;
  await rm(dir, { recursive: true, force: true });
}
