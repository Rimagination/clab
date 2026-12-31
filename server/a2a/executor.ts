/**
 * A2A AgentExecutor：把远端 Task 映射到 Clab 现有 TurnRunner。
 *
 * 只回传最终文本/产物，不把思维链、工具内部日志、项目路径回给对端。
 * 一个 A2A task = 本机一个 direct 会话；会话仍可在 Clab 里查看。
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type {
  AgentExecutor,
  ExecutionEventBus,
  RequestContext,
} from '@a2a-js/sdk/server';
import { AgentEvent } from '@a2a-js/sdk/server';
import {
  Role,
  TaskState,
  type Artifact,
  type Message,
  type Part,
  type Task,
  type TaskArtifactUpdateEvent,
  type TaskStatusUpdateEvent,
} from '@a2a-js/sdk';
import * as db from '../db.js';
import { findDef, type PermissionMode } from '../agents/definitions.js';
import { GROUP_TURN_IDLE_TIMEOUT_MS } from '../../shared/timing.js';
import { createTurnRunner } from '../turn-runner.js';
import { queryKnowledge, type KnowledgeQueryResult, type KnowledgeScope } from '../knowledge/gateway.js';
import { getA2AConfig } from './config.js';

const PERMISSION_MODES = new Set<PermissionMode>([
  'default',
  'acceptEdits',
  'plan',
  'bypassPermissions',
]);

function textOf(message: Message): string {
  return message.parts
    .map(part => (part.content?.$case === 'text' ? part.content.value : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

function textPart(value: string): Part {
  return {
    content: { $case: 'text', value },
    metadata: undefined,
    filename: '',
    mediaType: 'text/plain',
  };
}

function agentMessage(text: string, taskId: string, contextId: string): Message {
  return {
    messageId: randomUUID(),
    role: Role.ROLE_AGENT,
    parts: [textPart(text)],
    taskId,
    contextId,
    metadata: {},
    extensions: [],
    referenceTaskIds: [],
  };
}

function statusUpdate(
  taskId: string,
  contextId: string,
  state: TaskState,
  message?: string
): TaskStatusUpdateEvent {
  return {
    taskId,
    contextId,
    status: {
      state,
      timestamp: new Date().toISOString(),
      message: message ? agentMessage(message, taskId, contextId) : undefined,
    },
    metadata: {},
  };
}

function metaString(meta: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = meta?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

const KNOWLEDGE_SCOPES = new Set<KnowledgeScope>(['all', 'paper', 'session', 'memory']);

function knowledgeText(result: KnowledgeQueryResult): string {
  const lines = [
    '【Clab 本地知识检索】',
    `查询：${result.query}`,
    `论文库 revision：${result.revision || '未发布'}`,
    `命中：${result.counts.total} 条（论文 ${result.counts.paper} / 会话 ${result.counts.session} / 记忆 ${result.counts.memory}）`,
  ];
  if (result.warnings.length > 0) lines.push(`警告：${result.warnings.join('；')}`);
  if (result.hits.length === 0) {
    lines.push('没有找到匹配的知识片段。');
    return lines.join('\n');
  }
  result.hits.forEach((hit, index) => {
    const label =
      hit.source === 'paper' ? '论文' : hit.source === 'session' ? '会话' : '记忆';
    const body = (hit.text || hit.snippet || '').trim().slice(0, 800);
    lines.push(`${index + 1}. [${label}] ${hit.citation}${hit.score == null ? '' : `（score ${hit.score}）`}`);
    if (body) lines.push(body);
    const citationMeta = Array.isArray(hit.metadata.citations)
      ? (hit.metadata.citations as Array<{ references?: Array<{ raw?: string }> }>)
      : [];
    const rawRefs = citationMeta
      .flatMap(c => (Array.isArray(c.references) ? c.references : []))
      .map(r => (typeof r.raw === 'string' ? r.raw.trim() : ''))
      .filter(Boolean)
      .slice(0, 3);
    if (rawRefs.length) lines.push(`   文末条目：${rawRefs.join('；')}`);
  });
  return lines.join('\n');
}

export class ClabA2AExecutor implements AgentExecutor {
  private readonly running = new Map<string, AbortController>();

  cancelTask = async (taskId: string, _eventBus: ExecutionEventBus): Promise<void> => {
    this.running.get(taskId)?.abort();
  };

  /** 本机管理接口用的取消入口：只中止仍在跑的 task，已结束的返回 false。 */
  abort(taskId: string): boolean {
    const controller = this.running.get(taskId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  async execute(requestContext: RequestContext, eventBus: ExecutionEventBus): Promise<void> {
    const userMessage = requestContext.userMessage;
    const existingTask = requestContext.task;
    const taskId = requestContext.taskId;
    const contextId = requestContext.contextId;
    const prompt = textOf(userMessage);
    const metadata = (userMessage.metadata ?? {}) as Record<string, unknown>;

    // 每条流必须以 Task（或 Message）开始
    eventBus.publish(
      AgentEvent.task(
        existingTask ?? {
          id: taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_SUBMITTED,
            timestamp: new Date().toISOString(),
            message: undefined,
          },
          artifacts: [],
          history: [userMessage],
          metadata,
        }
      )
    );

    const fail = (message: string) => {
      eventBus.publish(
        AgentEvent.statusUpdate(
          statusUpdate(taskId, contextId, TaskState.TASK_STATE_FAILED, message)
        )
      );
    };

    if (!prompt) {
      fail('消息正文为空；请在 text part 中提供任务描述。');
      return;
    }

    const config = getA2AConfig();
    const skill = metaString(metadata, 'skill') || 'run_agent';

    // 只读知识查询不创建本机聊天会话，也不启动 Agent：
    // 它走统一知识网关，返回带引用/来源的片段。
    if (skill === 'knowledge_query') {
      eventBus.publish(
        AgentEvent.statusUpdate(
          statusUpdate(taskId, contextId, TaskState.TASK_STATE_WORKING, 'Clab 正在检索本地知识库')
        )
      );
      try {
        const rawScope = metaString(metadata, 'scope');
        const scope: KnowledgeScope =
          rawScope && KNOWLEDGE_SCOPES.has(rawScope as KnowledgeScope)
            ? (rawScope as KnowledgeScope)
            : 'all';
        const limitRaw = Number(metaString(metadata, 'limit') ?? '');
        const revisionRaw = Number(metaString(metadata, 'revision') ?? '');
        const result = await queryKnowledge({
          query: prompt,
          scope,
          limit: Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 8,
          revision:
            Number.isFinite(revisionRaw) && revisionRaw > 0
              ? Math.floor(revisionRaw)
              : undefined,
        });
        const text = knowledgeText(result);
        const artifact: Artifact = {
          artifactId: randomUUID(),
          name: 'knowledge-result',
          description: 'Read-only knowledge query result from this Clab node.',
          parts: [textPart(text)],
          metadata: {
            skill: 'knowledge_query',
            revision: result.revision,
            counts: result.counts,
          },
          extensions: [],
        };
        eventBus.publish(
          AgentEvent.artifactUpdate({
            taskId,
            contextId,
            artifact,
            append: false,
            lastChunk: true,
            metadata: artifact.metadata,
          })
        );
        eventBus.publish(
          AgentEvent.statusUpdate(
            statusUpdate(taskId, contextId, TaskState.TASK_STATE_COMPLETED)
          )
        );
      } catch (err) {
        fail(`知识检索失败：${(err as Error).message}`);
      }
      return;
    }

    if (skill !== 'run_agent') {
      fail(`不支持的 skill：${skill}（可用：run_agent / knowledge_query）。`);
      return;
    }

    const agentId = metaString(metadata, 'agentId');
    if (!agentId) {
      fail('metadata.agentId 必填（例如 "opencode" / "zcode" / "workbuddy"）。');
      return;
    }
    if (config.allowAgents.length > 0 && !config.allowAgents.includes(agentId)) {
      fail(`Agent ${agentId} 不在本节点的 allowAgents 白名单内。`);
      return;
    }
    const def = findDef(agentId);
    if (!def) {
      fail(`本机没有 Agent：${agentId}`);
      return;
    }

    const cwd = metaString(metadata, 'cwd') || process.cwd();
    try {
      if (!fs.statSync(cwd).isDirectory()) throw new Error('not a directory');
    } catch {
      fail(`工作目录不存在或不可用：${cwd}`);
      return;
    }

    const model = metaString(metadata, 'model');
    const rawPermission = metaString(metadata, 'permissionMode');
    const permissionMode: PermissionMode =
      rawPermission && PERMISSION_MODES.has(rawPermission as PermissionMode)
        ? (rawPermission as PermissionMode)
        : 'default';
    const requestedTitle = metaString(metadata, 'title') || prompt.slice(0, 60);
    const sessionId = randomUUID();
    const now = new Date().toISOString();

    eventBus.publish(
      AgentEvent.statusUpdate(
        statusUpdate(
          taskId,
          contextId,
          TaskState.TASK_STATE_WORKING,
          `Clab 正在本机运行 ${def.descriptor.name}`
        )
      )
    );

    const controller = new AbortController();
    this.running.set(taskId, controller);
    try {
      db.createSession({
        id: sessionId,
        title: `[A2A] ${requestedTitle}`,
        model: model ?? '',
        agent_id: agentId,
        sdk_session_id: null,
        kind: 'direct',
        agent_ids: null,
        orchestration: null,
        cwd,
        reasoning_effort: null,
        scenario_id: null,
        system_prompt: null,
        permission_mode: permissionMode,
        pinned: 0,
        project_id: null,
        created_at: now,
        updated_at: now,
      });
      db.sessionChanges.record(sessionId, 'A2A', 'create');
      const input = db.createMessage({
        id: randomUUID(),
        session_id: sessionId,
        role: 'user',
        content: prompt,
        model: model ?? null,
        author_agent_id: null,
        created_at: now,
        tool_calls: null,
      });

      db.sessionChanges.record(sessionId, 'A2A', 'message', input.id);
      const runner = createTurnRunner({
        remoteTask: true,
        session: { id: sessionId, model: model ?? null, scenario_id: null, cwd },
        model,
        cwd,
        permissionMode,
        triggerPrompt: prompt,
        signal: controller.signal,
        idleTimeoutMs: GROUP_TURN_IDLE_TIMEOUT_MS,
        emitBlocks: () => {
          /* A2A 只回传最终产物；过程事件留在本机 runHub */
        },
        emitFrame: () => {},
        abortTurn: () => controller.abort(),
      });
      const result = await runner.runAgent(agentId, prompt, 'work');

      if (controller.signal.aborted) {
        eventBus.publish(
          AgentEvent.statusUpdate(
            statusUpdate(taskId, contextId, TaskState.TASK_STATE_CANCELED, '任务已取消')
          )
        );
        return;
      }
      if (result.status !== 'ok' || result.error) {
        fail(result.error || `Agent 执行失败（status=${result.status}）`);
        return;
      }

      const finalText = result.text?.trim() || '（Agent 没有输出正文）';
      const artifact: Artifact = {
        artifactId: randomUUID(),
        name: 'agent-reply',
        description: 'Final visible reply from the local Clab agent.',
        parts: [textPart(finalText)],
        metadata: { agentId, sessionId, model: model ?? null },
        extensions: [],
      };
      const artifactUpdate: TaskArtifactUpdateEvent = {
        taskId,
        contextId,
        artifact,
        append: false,
        lastChunk: true,
        metadata: artifact.metadata,
      };
      eventBus.publish(AgentEvent.artifactUpdate(artifactUpdate));
      eventBus.publish(
        AgentEvent.statusUpdate(
          statusUpdate(taskId, contextId, TaskState.TASK_STATE_COMPLETED)
        )
      );
    } catch (err) {
      if (controller.signal.aborted) {
        eventBus.publish(
          AgentEvent.statusUpdate(
            statusUpdate(taskId, contextId, TaskState.TASK_STATE_CANCELED, '任务已取消')
          )
        );
      } else {
        fail(`执行失败：${(err as Error).message}`);
      }
    } finally {
      this.running.delete(taskId);
    }
  }
}
