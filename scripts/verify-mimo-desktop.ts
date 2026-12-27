// Run with node --import tsx scripts/verify-mimo-desktop.ts. No desktop or model access.
import './lib/temp-data-dir.js';
import assert from 'node:assert/strict';
import { findDef } from '../server/agents/definitions.js';
import { createProvider } from '../server/agents/adapters/index.js';
import { MiMoDesktopAdapter } from '../server/agents/adapters/mimo-desktop.js';
import { AcpAdapter } from '../server/agents/adapters/acp.js';
import { desktopSessions, loadMiMoTargets, saveMiMoTarget, talkToMiMo } from '../server/agents/mimoDesktop.js';
import { groupReplyTargets } from '../shared/group-addressing.js';

const desktop = findDef('mimo-desktop')!;
const code = findDef('mimo-code')!;
assert.equal(desktop.descriptor.name, 'MiMo');
assert.equal(desktop.descriptor.icon, 'mimo-desktop');
assert.ok(createProvider(desktop) instanceof MiMoDesktopAdapter);
assert.ok(createProvider(code) instanceof AcpAdapter);
assert.notEqual(desktop.descriptor.authScope, code.descriptor.authScope);
assert.deepEqual(groupReplyTargets('@MiMo 你好 @MiMo Code 请检查', [code.descriptor, desktop.descriptor]).map(m => m.id),
  ['mimo-desktop', 'mimo-code']);

const roles = [
  { id: 'ses_a', title: 'Clab' }, { id: 'ses_b', title: 'Clab' },
  { id: 'ses_busy', title: 'other', busy: true }, { id: 'ext:cli', title: 'MiMo', default: true },
];
const contacts = async () => ({ ok: true, roles });
const sessions = await desktopSessions(contacts);
assert.deepEqual(sessions.map(s => s.id), ['ses_a', 'ses_b', 'ses_busy']);
assert.throws(() => saveMiMoTarget('group', 'ext:cli', sessions));
assert.throws(() => saveMiMoTarget('direct', 'ses_missing', sessions));
saveMiMoTarget('direct', 'ses_a', sessions);
assert.throws(() => saveMiMoTarget('group', 'ses_a', sessions));
saveMiMoTarget('group', 'ses_b', sessions);
assert.deepEqual(loadMiMoTargets(), { direct: 'ses_a', group: 'ses_b' });

const ac = new AbortController();
const calls: string[] = [];
const call = async (name: string, args: Record<string, unknown>) => {
  calls.push(name);
  if (name === 'contacts') return contacts();
  if (name === 'talk_to_session') {
    assert.equal(args.contact_id, 'ses_b');
    assert.equal(args.mode, 'async');
    assert.equal(args.message, '普通消息');
    assert.ok(args.request_id);
    return { status: 'queued', request_id: 'gateway-id' };
  }
  assert.equal(args.request_id, 'gateway-id');
  return { status: 'replied', request_id: 'gateway-id', reply: '普通回复' };
};
for (const id of ['ses_missing', 'ses_busy', 'ext:cli']) {
  await assert.rejects(talkToMiMo(call, id, 'do not send', ac.signal), /不可用|处理另一条/);
}
assert.deepEqual(calls.splice(0), ['contacts', 'contacts', 'contacts']);
assert.equal(await talkToMiMo(call, 'ses_b', '普通消息', ac.signal), '普通回复');
assert.deepEqual(calls.splice(0), ['contacts', 'talk_to_session', 'get_session_reply']);
await assert.rejects(talkToMiMo(async (name, args) => {
  const result = await call(name, args);
  if (name === 'talk_to_session') ac.abort();
  return result;
}, 'ses_b', '普通消息', ac.signal), { name: 'AbortError' });
assert.deepEqual(calls, ['contacts', 'talk_to_session']);
saveMiMoTarget('direct', '', sessions);
assert.deepEqual(loadMiMoTargets(), { direct: '', group: 'ses_b' });
console.log('MiMo desktop routing, isolation, polling and cancellation passed.');
