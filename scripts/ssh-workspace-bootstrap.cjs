// Runs through OpenSSH on the selected host. The desktop sends only the built runtime.
const fs = require('node:fs/promises');
const { openSync, closeSync } = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');
const { createHash, createHmac, randomBytes } = require('node:crypto');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { gunzipSync } = require('node:zlib');
const { setTimeout: wait } = require('node:timers/promises');

const root = join(homedir(), '.clab-ssh');
const stateFile = join(root, 'host.json');
const lockFile = join(root, 'install.lock');
const reply = result => console.log('CLAB_SSH_WORKSPACE ' + JSON.stringify(result));

async function readState() {
  try {
    const info = await fs.lstat(stateFile);
    if (!info.isFile() || info.size > 4096 || (process.getuid && info.uid !== process.getuid())) throw new Error();
    if (process.getuid && (info.mode & 0o077)) await fs.chmod(stateFile, 0o600);
    const state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    if (!Number.isInteger(state.port) || state.port < 1 || state.port > 65535 ||
        typeof state.token !== 'string' || !/^[a-f0-9]{64}$/.test(state.token)) throw new Error();
    return { port: state.port, token: state.token };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('workspace-unverified');
  }
}

async function healthy(state) {
  if (!state) return false;
  // The previous port may now belong to a different process. Never send its bearer token.
  const nonce = randomBytes(24).toString('hex');
  const expected = createHmac('sha256', state.token).update('clab-workspace-v1:' + nonce).digest('hex');
  try {
    const response = await fetch(`http://127.0.0.1:${state.port}/api/ssh-workspace/proof/${nonce}`, {
      redirect: 'error', signal: AbortSignal.timeout(1500),
    });
    if (response.ok && Number(response.headers.get('content-length') ?? Infinity) <= 256 &&
        (await response.json())?.proof === expected) return true;
  } catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') return false;
  }
  throw new Error('workspace-unverified');
}

async function payload() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 32 * 1024 * 1024) throw new Error('Clab 运行包过大。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function unpack(buffer) {
  const digest = createHash('sha256').update(buffer).digest('hex');
  const directory = join(root, 'runtimes', digest);
  const marker = join(directory, 'installed');
  if (await fs.stat(marker).catch(() => null)) return directory;
  const files = JSON.parse(gunzipSync(buffer, { maxOutputLength: 96 * 1024 * 1024 }));
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  for (const [name, content] of Object.entries(files)) {
    if (!/^(?:dist(?:-electron)?\/|connect\/dist\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(name) ||
      name.split('/').some(part => part === '.' || part === '..')) throw new Error('Clab 运行包路径无效。');
    const segments = name.split('/');
    const file = segments.pop();
    const parent = join(directory, ...segments);
    await fs.mkdir(parent, { recursive: true });
    await fs.writeFile(join(parent, file), Buffer.from(content, 'base64'));
  }
  // No root lifecycle scripts are shipped. Native dependencies install for this host's platform.
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const localAgents = process.platform === 'win32'
    ? ['codex', 'claude'].every(name => spawnSync('where.exe', [name], { windowsHide: true, stdio: 'ignore' }).status === 0)
    : spawnSync('sh', ['-c', 'command -v codex >/dev/null && command -v claude >/dev/null'], { stdio: 'ignore' }).status === 0;
  const install = spawnSync(npm, ['ci', '--omit=dev', '--no-audit', '--no-fund', '--prefer-offline', ...(localAgents ? ['--omit=optional'] : [])], {
    cwd: directory, windowsHide: true, shell: process.platform === 'win32',
    timeout: 180_000, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (install.status !== 0) throw new Error('远程运行组件安装失败。请检查 SSH 环境中的 npm、网络和本机编译工具。');
  await fs.writeFile(marker, 'ready');
  return directory;
}

async function start(directory) {
  const token = randomBytes(32).toString('hex');
  const log = join(root, 'host-' + randomBytes(6).toString('hex') + '.log');
  const fd = openSync(log, 'wx', 0o600);
  let child;
  try {
    child = spawn(process.execPath, [join(directory, 'dist-electron', 'harness.cjs')], {
      cwd: directory, detached: true, windowsHide: true, stdio: ['ignore', fd, fd],
      env: { ...process.env, CLAB_SSH_WORKSPACE: '1', CLAB_HARNESS_STDIN_PIPE: '0', CLAB_HOST: '127.0.0.1', PORT: '0',
        CLAB_LOCAL_TOKEN: token, CLAB_DATA_DIR: join(root, 'data'), CLAB_WEB_DIR: join(directory, 'dist') },
    });
  } finally { closeSync(fd); }
  let exited = false;
  child.once('error', () => { exited = true; });
  child.once('exit', () => { exited = true; });
  let saved = false;
  try {
    for (let i = 0; i < 100 && !exited; i++) {
      const text = await fs.readFile(log, 'utf8');
      const ready = text.split(/\r?\n/).find(line => line.startsWith('@@OPC-HARNESS@@'));
      if (ready) {
        const { port } = JSON.parse(ready.slice('@@OPC-HARNESS@@'.length).trim());
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('workspace-unverified');
        const state = { port, token };
        if (await healthy(state)) {
          const next = stateFile + '.' + randomBytes(12).toString('hex') + '.tmp';
          await fs.writeFile(next, JSON.stringify(state), { mode: 0o600, flag: 'wx', flush: true });
          try { await fs.rename(next, stateFile); }
          finally { await fs.unlink(next).catch(() => {}); }
          saved = true;
          child.unref();
          return state;
        }
      }
      await wait(180);
    }
  } finally {
    if (!saved && !exited) child.kill();
  }
  throw new Error('远程 Clab 服务未启动。请检查目标主机的 ~/.clab-ssh/host-*.log。');
}

async function main() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) throw new Error('远程主机需要 Node.js 22.13 或更新版本。');
  if (spawnSync('git', ['--version'], { windowsHide: true, stdio: 'ignore' }).status !== 0) throw new Error('远程主机的 SSH 环境中找不到 Git。');
  const buffer = await payload();
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(root);
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) throw new Error('workspace-unverified');
  if (process.getuid) await fs.chmod(root, 0o700);
  const deadline = Date.now() + 220_000;
  while (Date.now() < deadline) {
    const state = await readState();
    if (await healthy(state)) return state;
    let lock;
    try { lock = await fs.open(lockFile, 'wx', 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const stat = await fs.stat(lockFile).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > 360_000) await fs.unlink(lockFile).catch(() => {});
      await wait(250);
      continue;
    }
    try {
      const state = await readState();
      return await healthy(state) ? state : await start(await unpack(buffer));
    } finally {
      await lock.close();
      await fs.unlink(lockFile).catch(() => {});
    }
  }
  throw new Error('远程 Clab 正在初始化，请稍后重试。');
}

main().then(reply).catch(error => { reply({ error: error.message === 'workspace-unverified' ? error.message : 'workspace-startup' }); process.exitCode = 1; });
