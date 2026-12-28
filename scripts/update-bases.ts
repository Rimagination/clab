// Run only in the release job, before injecting the signing secret. Historical
// releases without a trusted manifest cannot become delta bases.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { reconstructCode } from '../shared/update-codec.js';
import { windowsVersion } from '../shared/windows-version.mjs';
import { join } from 'node:path';
import { UPDATE_PUBLIC_KEY_BASE64 } from '../electron/updater/config.js';
import { parseManifest, verifyManifestSignature, verifyAssetDigest } from '../shared/update-manifest.js';
import { MAX_CODE_BYTES, MAX_UPDATE_BASES, UPDATE_REPO_SLUG } from '../shared/update.js';

const repo = process.env.GITHUB_REPOSITORY || UPDATE_REPO_SLUG;
if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Invalid repository');
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const output = 'release/update-bases';
mkdirSync(output, { recursive: true });
function get(resource: string, limit: number, binary = false) {
  return execFileSync('gh', ['api', 'repos/' + repo + '/releases' + resource,
    ...(binary ? ['-H', 'Accept: application/octet-stream'] : [])], { maxBuffer: limit, timeout: 180_000 });
}
type Asset = { id: number; name: string; size: number };
type Release = { tag_name: string; draft: boolean; prerelease: boolean; assets: Asset[] };
const list: Release[] = JSON.parse(get('?per_page=30', 4 * 1024 * 1024).toString('utf8'));
const tag = 'v' + windowsVersion(pkg.version);
const recent = list.filter(r => !r.draft && !r.prerelease && /^v[0-9]/.test(r.tag_name));
recent.sort((a, b) => Number(b.tag_name === tag) - Number(a.tag_name === tag));
let count = 0;
const snapshots = new Set<string>();
for (const release of recent) {
  const asset = (name: string) => release.assets.find(a => a.name === name && Number.isSafeInteger(a.id));
  const meta = asset('latest-v4.json') ?? asset('latest-v3.json') ?? asset('latest-v2.json') ?? asset('latest.json');
  if (!meta) continue;
  const { manifest } = parseManifest(JSON.parse(get('/assets/' + meta.id, 512 * 1024, true).toString('utf8')));
  if (!manifest || !verifyManifestSignature(manifest, UPDATE_PUBLIC_KEY_BASE64).ok ||
      manifest.channel !== 'stable' || 'v' + windowsVersion(manifest.version) !== release.tag_name) {
    if (release.tag_name === tag) throw new Error('Cannot verify the previous release at this tag');
    continue;
  }
  if (release.tag_name === tag && (manifest.delivery?.build ?? 0) >= pkg.clabBuild) {
    throw new Error('Increase clabBuild before replacing a published build');
  }
  const expected = manifest.assets.asar;
  const code = asset(expected.name);
  if (!code || code.size !== expected.size || code.size > MAX_CODE_BYTES) continue;
  const data = get('/assets/' + code.id, MAX_CODE_BYTES, true);
  if (verifyAssetDigest(data, expected)) throw new Error('Historical ASAR verification failed');
  writeFileSync(join(output, code.id + '.asar'), data, { flag: 'wx' });
  const files = manifest.delivery?.unpacked;
  if (files && !snapshots.has(files.target.sha512)) {
    const archive = asset(files.compressed.name);
    if (!archive || archive.size !== files.compressed.size) throw new Error('Missing historical unpacked snapshot');
    const bytes = get('/assets/' + archive.id, MAX_CODE_BYTES, true);
    if (verifyAssetDigest(bytes, files.compressed)) throw new Error('Historical unpacked snapshot verification failed');
    const input = join(output, archive.id + '.br');
    writeFileSync(input, bytes, { flag: 'wx' });
    try {
      await reconstructCode(input, join(output, archive.id + '.unpacked'), files.target);
      snapshots.add(files.target.sha512);
    } finally { rmSync(input, { force: true }); }
  }
  if (++count >= MAX_UPDATE_BASES) break;
}
console.log('Verified update bases:', count, 'distinct unpacked snapshots:', snapshots.size);
