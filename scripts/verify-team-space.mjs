import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import express from 'express';

const [phase, directory] = process.argv.slice(2);
if (!phase) {
  const dir = mkdtempSync(join(tmpdir(), 'clab-team-space-'));
  try {
    for (const stage of ['roles', 'restart']) {
      const run = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), stage, dir],
        { env: { ...process.env, CLAB_DATA_DIR: dir, NODE_ENV: 'production' }, stdio: 'inherit' });
      assert.equal(run.status, 0, stage);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  console.log('PASS team space: five roles, isolated sessions, invitation and browser revocation, delivery reviews, audit, restart');
} else {
  assert.ok(directory && directory === process.env.CLAB_DATA_DIR && directory.startsWith(join(tmpdir(), 'clab-team-space-')));
  const { default: db } = await import('../server/db.ts');
  const { registerTeamSpaceRoutes } = await import('../server/team-space.ts');
  const app = express(), remote = express();
  app.use(express.json());
  const spaces = registerTeamSpaceRoutes(app);
  let online = false;
  const listen = async server => {
    const listener = server.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    return listener;
  };
  const local = await listen(app), direct = await listen(remote);
  const base = server => 'http://127.0.0.1:' + server.address().port;
  const origin = base(direct);
  spaces.mount(remote, res => res.send('member'), () => online ? origin : undefined);
  const owner = { url: base(local) + '/api/team-spaces/group' };
  async function request(actor, body, status = 200, headers = {}) {
    const response = await fetch(actor.url, {
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: { Origin: new URL(actor.url).origin, ...(body && { 'Content-Type': 'application/json' }),
        ...(actor.cookie && { Cookie: actor.cookie }), ...headers },
    });
    assert.equal(response.status, status, (body?.action ?? 'GET') + ' ' + actor.url + ' returned ' + response.status);
    if (status !== 200) return;
    const data = await response.json();
    if (actor.cookie) assert.doesNotMatch(JSON.stringify(data.view), /private-local|clab_team_|#invite=|session_id|sdk_session_id/);
    return { ...data, cookieHeader: response.headers.get('set-cookie') };
  }
  const get = async actor => (await request(actor)).view;
  const change = async (actor, action, args = {}, status) =>
    request(actor, { action, version: (await get(actor)).version, ...args }, status);
  async function claim(url, status = 200) {
    const link = new URL(url);
    const id = link.pathname.split('/').pop();
    const endpoint = origin + '/api/team-space/' + id;
    const token = new URLSearchParams(link.hash.substring(1)).get('invite');
    const joined = await request({ url: endpoint + '/join' }, { invite: token }, status);
    if (status !== 200) return;
    assert.match(joined.cookieHeader, /HttpOnly/);
    assert.match(joined.cookieHeader, /SameSite=Strict/);
    assert.ok(joined.cookieHeader.includes('Path=/api/team-space/' + id));
    return { id: joined.view.me, url: endpoint, cookie: joined.cookieHeader.split(';')[0] };
  }
  const add = async (name, role, by = owner) => {
    const { inviteUrl } = await change(by, 'invite', { name, role });
    const actor = await claim(inviteUrl);
    await claim(inviteUrl, 401);
    return actor;
  };
  try {
    if (phase === 'roles') {
      for (const id of ['group', 'other', 'direct']) {
        db.prepare("INSERT INTO sessions(id,title,model,kind,created_at,updated_at) VALUES(?,'private-local','model',?,datetime('now'),datetime('now'))")
          .run(id, id === 'direct' ? 'direct' : 'group');
      }
      assert.equal(await get(owner), null);
      await request(owner, undefined, 403, { Origin: 'https://outside.invalid' });
      await request({ url: base(local) + '/api/team-spaces/direct' }, undefined, 404);
      const { view } = await request(owner, { action: 'create', title: 'Shared space', name: 'Owner' });
      assert.equal(view.people[0].role, 'owner');
      assert.equal(view.canInvite, false);
      await change(owner, 'invite', { role: 'guest', name: 'offline' }, 409);
      online = true;
      const remotePath = origin + '/api/team-space/' + view.id;
      await request({ url: remotePath }, undefined, 401);
      await request({ url: remotePath }, { action: 'create' }, 403, { Origin: 'https://outside.invalid' });
      await request({ url: origin + '/api/team-spaces/group' }, undefined, 404);
      await request({ url: origin + '/api/team-space/' + view.id + '/sessions' }, undefined, 404);
      await change(owner, 'invite', { role: 'owner', name: 'owner2' }, 403);
      const admin = await add('Admin', 'admin');
      const lead = await add('Lead', 'lead', admin);
      const member = await add('Member', 'member');
      const guest = await add('Observer', 'guest');
      const second = await request({ url: base(local) + '/api/team-spaces/other' }, { action: 'create', title: 'Other', name: 'O' });
      await request({ ...member, url: origin + '/api/team-space/' + second.view.id }, undefined, 401);
      await change(admin, 'invite', { role: 'admin', name: 'admin2' }, 403);
      await change(admin, 'revoke', { person: 'owner' }, 403);
      await change(admin, 'role', { person: member.id, role: 'admin' }, 403);
      await change(lead, 'invite', { role: 'member', name: 'someone' }, 403);
      await change(guest, 'project', { title: 'X', lead: guest.id }, 403);
      const project = (await change(admin, 'project', { title: 'Bridge', lead: lead.id })).view.projects[0].id;
      await request(admin, { action: 'project', version: view.version, title: 'Stale', lead: lead.id }, 409);
      const other = (await change(owner, 'project', { title: 'Private responsibility', lead: admin.id })).view.projects[1].id;
      const fields = { title: 'Deck', project, acceptance: 'Check both lanes', assignee: member.id };
      await change(lead, 'task', { ...fields, project: other }, 403);
      await change(member, 'task', fields, 403);
      await change(lead, 'task', { ...fields, assignee: guest.id }, 400);
      const task = (await change(lead, 'task', fields)).view.tasks[0].id;
      await change(member, 'assign', { task, assignee: member.id }, 403);
      await change(lead, 'assign', { task, assignee: admin.id });
      await change(member, 'start', { task }, 403);
      await change(admin, 'assign', { task, assignee: member.id });
      await change(guest, 'submit', { task, text: 'spoof' }, 403);
      await change(lead, 'submit', { task, text: 'spoof' }, 403);
      await change(member, 'start', { task });
      await change(member, 'submit', { task, text: 'password=private-local' }, 400);
      const first = (await change(member, 'submit', { task, text: 'Draft 1' })).view.deliveries[0];
      assert.equal((await get(guest)).deliveries.length, 0);
      assert.equal((await get(member)).audit.length, 0);
      await change(guest, 'accept', { task, delivery: first.id, note: 'ok' }, 403);
      await change(member, 'accept', { task, delivery: first.id, note: 'ok' }, 403);
      await change(lead, 'return', { task, delivery: first.id, note: 'Check second lane' });
      const secondDraft = (await change(member, 'submit', { task, text: 'Final report' })).view.deliveries[1];
      await change(lead, 'accept', { task, delivery: first.id, note: 'stale' }, 409);
      await change(lead, 'accept', { task, delivery: secondDraft.id, note: 'Both lanes verified' });
      const publicView = await get(guest);
      assert.equal(publicView.deliveries.length, 1);
      assert.equal(publicView.deliveries[0].text, 'Final report');
      assert.equal(publicView.tasks[0].status, 'accepted');
      await change(lead, 'assign', { task, assignee: admin.id }, 409);
      const ownTask = (await change(lead, 'task', { ...fields, assignee: lead.id })).view.tasks[1].id;
      const ownDraft = (await change(lead, 'submit', { task: ownTask, text: 'Lead draft' })).view.deliveries.at(-1);
      await change(lead, 'accept', { task: ownTask, delivery: ownDraft.id, note: 'self review' }, 403);
      await change(owner, 'role', { person: lead.id, role: 'guest' });
      await change(lead, 'task', fields, 403);
      assert.equal((await get(lead)).deliveries.length, 1);
      await change(owner, 'revoke', { person: member.id });
      await request(member, undefined, 401);
      const pending = await change(owner, 'invite', { name: 'Cancelled', role: 'member' });
      await change(owner, 'revoke', { person: pending.view.people.at(-1).id });
      await claim(pending.inviteUrl, 401);
      const invitation = await change(owner, 'reinvite', { person: admin.id });
      await request(admin, undefined, 401);
      const admin2 = await claim(invitation.inviteUrl);
      await request({ ...admin2, url: admin2.url + '/leave' }, {});
      await request(admin2, undefined, 401);
      const replacement = await add('Second admin', 'admin');
      const delegated = await change(replacement, 'invite', { name: 'New member', role: 'member' });
      await change(owner, 'role', { person: replacement.id, role: 'member' });
      await claim(delegated.inviteUrl, 401);
      const timed = await change(owner, 'invite', { name: 'Timed', role: 'member' });
      const realNow = Date.now;
      try {
        Date.now = () => realNow() + 86400001;
        await request(replacement, undefined, 401);
        await claim(timed.inviteUrl, 401);
      } finally { Date.now = realNow; }
      const last = await change(owner, 'invite', { name: 'Expired', role: 'guest' });
      spaces.reset();
      await claim(last.inviteUrl, 401);
      await request(guest, undefined, 401);
      const expired = await add('Archive', 'guest');
      db.prepare("UPDATE sessions SET archived_at='now' WHERE id='group'").run();
      await request(expired, undefined, 404);
      db.prepare("UPDATE sessions SET archived_at=NULL WHERE id='group'").run();
      await request(expired, undefined, 401);
      const audit = (await get(owner)).audit;
      assert.ok(audit.some(a => a.action === 'return' && a.delivery === first.id));
      assert.ok(audit.some(a => a.action === 'accept' && a.delivery === secondDraft.id));
      assert.ok(audit.some(a => a.action === 'assign' && a.assignee === member.id));
    } else {
      online = true;
      const view = await get(owner);
      assert.equal(view.projects.length, 2);
      assert.equal(view.deliveries[1].review.accepted, true);
      assert.ok(view.audit.some(a => a.action === 'accept'));
      assert.ok(view.people.some(p => p.name === 'Member' && p.revoked));
      assert.ok(view.people.filter(p => !p.revoked && p.id !== 'owner').every(p => p.access === 'inactive'));
      db.prepare("DELETE FROM sessions WHERE kind='group'").run();
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM team_space_audit').get().n, 0);
    }
  } finally {
    local.close();
    direct.close();
    db.close();
  }
}
