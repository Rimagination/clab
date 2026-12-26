import type { AgentEvent } from './types.js';
import { peekPendingPermissionMeta } from './permissionMeta.js';

// A tool can be a nested agent. One result must not release another tool's hold.
export class ActiveWork {
  private tools = new Set<string>();
  private approvals = new Set<string>();

  accept(event: AgentEvent) {
    if (event.type === 'tool' && event.id) this.tools.add(event.id);
    if (event.type === 'tool_result') this.tools.delete(event.toolId);
    if (event.type === 'permission_request') this.approvals.add(event.requestId);
    if (event.type === 'done' || event.type === 'error') {
      this.tools.clear();
      this.approvals.clear();
    }
  }

  get pending() {
    for (const id of this.approvals) {
      if (!peekPendingPermissionMeta(id)) this.approvals.delete(id);
    }
    return this.tools.size > 0 || this.approvals.size > 0;
  }
}
