import type { PermissionMode } from '../types';

// Keep writes ordered within a conversation. Other conversations can still send immediately.
type SavedMode = PermissionMode | undefined;
const pending = new Map<string, Promise<SavedMode>>();
const creating = new Map<string, Promise<boolean>>();

// A draft gets its database row during the first send. Queue changes made
// between clicking Send and receiving run_start behind that creation.
export function trackFirstSend(id: string) {
  let finish!: (created: boolean) => void;
  const ready = new Promise<boolean>(resolve => { finish = resolve; });
  creating.set(id, ready);
  return (created: boolean) => {
    if (creating.get(id) === ready) creating.delete(id);
    finish(created);
  };
}

export async function saveSessionPermission(
  id: string, previous: SavedMode, mode: PermissionMode, save: () => Promise<void>,
  rollback: (confirmed: SavedMode) => void, local = false
) {
  const ready = creating.get(id);
  if (local && !ready) return;
  const before = pending.get(id) ?? Promise.resolve(previous);
  const write = before.then(async confirmed => {
    try {
      if (ready && !await ready) throw new Error('会话未创建');
      await save();
      return mode;
    } catch (error) {
      console.warn('[Sessions] 权限模式保存失败', error);
      if (pending.get(id) === write) rollback(confirmed);
      return confirmed;
    }
  });
  pending.set(id, write);
  const saved = await write;
  if (pending.get(id) !== write) return;
  pending.delete(id);
  return saved === mode;
}

// A reply can immediately unblock another tool in the same turn.
export async function waitForApprovalChange(id: string) {
  while (pending.has(id)) await pending.get(id);
}

export async function waitForSessionPermission(id: string, requested: SavedMode) {
  const write = pending.get(id);
  if (write && (await write ?? 'default') !== (requested ?? 'default')) {
    throw new Error('会话权限未保存或已变更，请核对后重新发送。');
  }
}
