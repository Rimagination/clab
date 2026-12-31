// Production routes and a disposable database. No real provider or SSH host.
import './test-temp-root.cjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { closeTestDatabases } from './close-test-databases.mjs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { once } from 'node:events';

export async function collaborationHost() {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'clab-collaboration-'));
  const cleanup = async () => {
    // Only this invocation's private profile. SQLite WAL handles on Windows
    // must be released before deleting any of its files.
    if (dirname(directory) !== root || process.env.CLAB_DATA_DIR !== directory) return;
    await closeTestDatabases(directory);
    await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  };
  try { return await startHost(directory, cleanup); }
  catch (error) {
    await cleanup();
    throw error;
  }
}

async function startHost(directory, cleanup) {
  const token = randomUUID();
  Object.assign(process.env, { CLAB_DATA_DIR: directory, CLAB_EXT_HOME: directory, CLAB_HOST: '127.0.0.1',
    CLAB_LOCAL_TOKEN: token, PORT: '0', CLAB_AUTO_REFLECT: '0', CLAB_RELAY_ORIGIN: '', CLAB_RELAY_TOKEN: '' });
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  register('./remote-chat-port.mjs', import.meta.url, { data: {
    url: new URL('../../shared/remote-chat.ts', import.meta.url).href, port } });
  const db = await import('../../server/db.ts');
  const { registry } = await import('../../server/agents/registry.ts');
  const { app } = await import('../../server/index.ts');
  const getAgent = registry.get.bind(registry);
  registry.get = id => {
    const agent = getAgent(id);
    return agent && { ...agent, status: { ...agent.status, availability: 'ready' } };
  };
  registry.prewarm = registry.ensureProbedInBackground = () => {};
  registry.probeAll = async () => [];
  registry.needsProbe = () => false;
  const calls = [];
  registry.stream = async function* (agent, options) {
    calls.push({ agent, session: options.sessionId, prompt: options.prompt, mode: options.permissionMode });
    yield { type: 'text', content: 'Verified reply from fixture' };
    yield { type: 'done' };
  };
  const now = new Date().toISOString();
  for (const id of ['shared', 'isolated']) {
    db.createSession({ id, title: id === 'shared' ? 'Review sample' : 'Private project', kind: 'direct',
      agent_id: 'codex', model: '', system_prompt: 'secret-instructions', created_at: now, updated_at: now });
    db.createMessage({ id: randomUUID(), session_id: id, role: 'assistant', created_at: now,
      content: id === 'shared' ? 'Before sharing. password=private-credential' : 'Never visible to guests' });
  }
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const local = 'http://127.0.0.1:' + server.address().port;
  const headers = { 'x-clab-token': token };
  const admin = (path, body, method = body === undefined ? 'GET' : 'POST') =>
    fetch(local + '/api/remote-access' + path, { method, headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body) });
  async function close() {
    try { await admin('', { enabled: false }, 'PUT'); }
    finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await cleanup();
    }
  }
  return { directory, db, calls, headers, local, port, remote: 'http://127.0.0.1:' + port, admin, close };
}

