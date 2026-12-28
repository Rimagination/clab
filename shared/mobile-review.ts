import type { PermissionOption } from './permissions.js';
import type { ConnectProjectTask } from './project-task.js';
import type { ResearchAttentionItem } from './research-queue.js';
import type { WorkNotice } from './workbench.js';

export type MobileWork = WorkNotice & { retry?: boolean };
export type DeliveryChange = {
  path: string;
  kind: 'added' | 'edited' | 'deleted';
  reverted: boolean;
  diff?: string;
  preview?: string;
  fileId?: string;
  mime?: string;
  size?: number;
  limited?: boolean;
};
export type DeliveryFile = { mime: string; data: string; name: string };
export type DeliveryVersion = { id: string; number: number; status: ConnectProjectTask['run']['status']; startedAt: number };
export type MobileTask = ConnectProjectTask & {
  changes?: DeliveryChange[];
  versions?: DeliveryVersion[];
  previousRunId?: string;
  note?: string;
  resultTruncated?: boolean;
};
export interface MobileInbox {
  count: number;
  work?: MobileWork[];
  research: ResearchAttentionItem[];
  permissions: Array<{ sessionId: string; sessionTitle: string; requestId: string; agentId: string;
    toolName: string; inputSummary?: string; options: PermissionOption[] }>;
  projectTasks?: Array<{ id: string; title: string; projectName: string; status: ConnectProjectTask['run']['status'] }>;
}
export const mobileWorkLabel = { question: '成员提问', failed: '执行失败', interrupted: '执行中断', queue: '发送队列已暂停' };
export const mobileChangeLabel = { added: '新增', edited: '修改', deleted: '删除' };
export const mobileTaskLabel = { queued: '排队中', running: '正在执行', review: '待验收', failed: '执行失败', accepted: '已验收' };

