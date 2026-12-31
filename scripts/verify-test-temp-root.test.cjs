'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const project = path.resolve(__dirname, '..');
const preload = path.join(project, 'scripts/lib/test-temp-root.cjs');
const target = path.join(project, '.tmp/tests');
const original = path.join(process.env.LOCALAPPDATA, 'Temp');
function probe(event, code = 'console.log(JSON.stringify({tmp:require("node:os").tmpdir(),options:process.env.NODE_OPTIONS||""}))') {
  const env = { ...process.env, npm_lifecycle_event: event, TEMP: original, TMP: original, TMPDIR: original };
  delete env.CLAB_TEST_TMPDIR;
  env.NODE_OPTIONS = '--require=./scripts/lib/test-temp-root.cjs --no-warnings';
  return JSON.parse(execFileSync(process.execPath, ['--require', preload, '-e', code], { cwd: project, env, encoding: 'utf8' }).trim());
}

test('npm verification uses the project temporary directory', () => {
  assert.equal(path.resolve(os.tmpdir()), target);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'clab-temp-check-'));
  try { fs.writeFileSync(path.join(directory, 'check.txt'), 'ok'); }
  finally { fs.rmSync(directory, { recursive: true }); }
});

test('temporary workspaces do not inherit the checkout, but can have their own Git repository', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'clab-git-check-'));
  try {
    const probe = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
    assert.ifError(probe.error);
    assert.equal(probe.status, 128, 'Unexpected parent repository: ' + probe.stdout.trim());
    execFileSync('git', ['init', '--quiet'], { cwd });
    const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' }).trim();
    assert.equal(fs.realpathSync(root), fs.realpathSync(cwd));
  } finally { fs.rmSync(cwd, { recursive: true }); }
});

test('verification children inherit the D drive directory after changing cwd', () => {
  const code = 'console.log(require("node:child_process").execFileSync(process.execPath,["-e",\'console.log(JSON.stringify({tmp:require("node:os").tmpdir(),options:process.env.NODE_OPTIONS||""}))\'],{cwd:require("node:path").parse(process.cwd()).root,encoding:"utf8"}).trim())';
  const actual = probe('verify:temp-root', code);
  assert.equal(path.resolve(actual.tmp), target);
  assert.equal(actual.options, '--no-warnings');
});

test('development and build processes retain their original temporary directory', () => {
  for (const event of ['dev:server', 'build']) {
    const actual = probe(event);
    assert.equal(path.resolve(actual.tmp), path.resolve(original));
    assert.equal(actual.options, '--no-warnings');
  }
});

test('direct verification scripts can initialize the common helper', () => {
  const script = path.join(project, 'scripts/verify-workspace.ts');
  const actual = probe('', 'process.argv[1]=' + JSON.stringify(script) + ';delete require.cache[require.resolve(' + JSON.stringify(preload) + ')];require(' + JSON.stringify(preload) + ');console.log(JSON.stringify({tmp:require("node:os").tmpdir()}))');
  assert.equal(path.resolve(actual.tmp), target);
});
