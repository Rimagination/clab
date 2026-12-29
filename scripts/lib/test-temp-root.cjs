'use strict';

// npm loads this before verification scripts, including their child processes.
const fs = require('node:fs');
const path = require('node:path');

const project = path.resolve(__dirname, '../..');
const script = path.resolve(process.argv[1] || '');
const relative = path.relative(path.join(project, 'scripts'), script);
const insideScripts = relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
const event = process.env.npm_lifecycle_event || '';
const verification = /^(?:verify|test|capture|screenshot)(?::|$)/.test(event)
  || (insideScripts && /^(?:verify|test|capture|audit)[-.]|^make-screenshots\./.test(path.basename(script)));

if (verification) {
  const directory = path.resolve(process.env.CLAB_TEST_TMPDIR || path.join(project, '.tmp', 'tests'));
  fs.mkdirSync(directory, { recursive: true });
  process.env.CLAB_TEST_TMPDIR = directory;
  process.env.TEMP = directory;
  process.env.TMP = directory;
  process.env.TMPDIR = directory;
}

// Children inherit TEMP. Remove this project's preload before changing cwd or
// starting Electron, while retaining any other NODE_OPTIONS supplied by npm.
const option = '--require=./scripts/lib/test-temp-root.cjs';
if (process.env.NODE_OPTIONS?.includes(option)) {
  const remaining = process.env.NODE_OPTIONS.replaceAll(option, '').trim();
  if (remaining) process.env.NODE_OPTIONS = remaining;
  else delete process.env.NODE_OPTIONS;
}
