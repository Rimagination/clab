import type { PermissionMode } from '../types';

// Keep writes ordered within a conversation. Other conversations can still send immediately.
type SavedMode = PermissionMode | undefined;
const pending = new Map<string, Promise<SavedMode>>();

export async function saveSessionPermission(
  id: string, previous: SavedMode, mode: PermissionMode, save: () => Promise<void>,
  rollback: (confirmed: SavedMode) => void
) {
  const before = pending.get(id) ?? Promise.resolve(previous);
  const write = before.then(async confirmed => {
    try {
      await save();
      return mode;
    } catch (error) {
      console.warn('[Sessions] 权限模式保存失败', error);
      if (pending.get(id) === write) rollback(confirmed);
      return confirmed;
    }
  });
  pending.set(id, write);
  await write;
  if (pending.get(id) === write) pending.delete(id);
}

export async function waitForSessionPermission(id: string, requested: SavedMode) {
  const write = pending.get(id);
  if (write && (await write ?? 'default') !== (requested ?? 'default')) {
    throw new Error('会话权限未保存或已变更，请核对后重新发送。');
  }
}
