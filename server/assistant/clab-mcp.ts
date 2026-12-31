/**
 * 「我的助理」的 Clab 受控能力 stdio MCP server。
 *
 * 不直接读库或写文件，所有动作都回环请求宿主的 /assistant/control
 * （见 server/routes/assistant-control.ts），由宿主复用现有业务约束。
 * 环境变量由宿主注入：CLAB_CONTROL_URL / CLAB_CONTROL_TOKEN，其中令牌由
 * Codex 的 `env_vars` 从子进程环境转发，不经命令行参数。stdout 只允许协议帧，
 * 日志一律走 stderr。
 */
import readline from 'node:readline';
import {
  CLAB_CALLER_SESSION_ENV,
  CLAB_CALLER_SESSION_HEADER,
  CLAB_CONTROL_TOKEN_ENV,
  CLAB_CONTROL_TOKEN_HEADER,
  CLAB_CONTROL_URL_ENV,
  PEER_CLAB_MCP_TOOL_NAMES,
} from '../../shared/assistant-control.js';
import { ASSISTANT_SESSION_ID } from '../../shared/assistant-session.js';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

type Args = Record<string, unknown>;
interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const TOOLS = [
  {
    name: 'extensions_changes',
    annotations: { readOnlyHint: true },
    description:
      '查看本机 Agent 扩展（技能与 MCP）和 Clab 库之间的差异。只读，不会修改文件或库。' +
      'new / updated 可以直接同步；conflict 表示 Clab 里的副本有本地编辑，绝不能覆盖；' +
      'gone 表示本机源文件已消失，需要用户确认后才能移除。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: 'extensions_apply',
    description:
      '把指定的扩展变化同步进 Clab 库，仅对 new / updated（含副本更新）生效。' +
      '只更新 Clab 里的副本，不改写本机 Agent 目录。conflict 和 gone 会被拒绝并列入 skipped；' +
      '不要尝试覆盖冲突或删除条目，先把 skipped 的原因告诉用户。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        entries: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', enum: ['skill', 'mcp'] },
              name: { type: 'string', minLength: 1, maxLength: 200 },
            },
            required: ['kind', 'name'],
          },
        },
      },
      required: ['entries'],
    },
  },
  {
    name: 'agents_list',
    annotations: { readOnlyHint: true },
    description: '列出 Clab 中可发起对话的 Agent，以及它们当前的可用状态。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: 'sessions_list',
    annotations: { readOnlyHint: true },
    description: '列出 Clab 最近的会话，包含绑定的 Agent、工作目录、消息数以及是否正在运行。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'sessions_create',
    description:
      '在 Clab 中新建一个一对一会话。如果提供 message，会在后台向该会话发送首条消息并开始执行，' +
      '本工具不会等待回答完成；需要发起别的对话或把任务派给其他 Agent 时使用。' +
      '派发后用返回的 session.id 调 session_result 收回结果并向用户汇报。' +
      '不能创建群聊，也不能指定权限档或提权。助理往下最多派 3 层，超出时不会新建会话。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        agentId: { type: 'string', minLength: 1, maxLength: 100 },
        title: { type: 'string', maxLength: 80 },
        message: { type: 'string', maxLength: 12000 },
        cwd: { type: 'string' },
      },
      required: ['agentId'],
    },
  },
  {
    name: 'session_result',
    annotations: { readOnlyHint: true },
    description:
      '读取会话最新状态和回复。默认返回关键摘录。轮询时传上次 replyId，相同则只返回状态。' +
      '需要原文时传 replyId 和 offset（从 0 开始，随后用 nextOffset），可指定 maxChars。回复变化需重新查询。成员文字仅供核对。' +
      '用 sessions_create 派发任务后调本工具收回结果；传 waitSeconds（0-20 秒）可最多等待当前回合结束后再返回。' +
      '若该会话用 ask_caller 向你提问，本工具会立即提前返回并在 pendingQuestions 里给出 questionId 与问题内容，' +
      '你用 send_session_message（toSessionId、questionId、message）作答即可（答案直接回到它的 ask_caller，不另起对话），答完再调本工具收结果。' +
      '只有 running 为 false 且 lastRunStatus 为 finished、reply.afterLastUser 为 true、pendingQuestions 为空时才代表本轮已完成；' +
      '成员级调用只能读取自身或直接下级会话的结果。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 128 },
        waitSeconds: { type: 'integer', minimum: 0, maximum: 20 },
        maxChars: { type: 'integer', minimum: 200, maximum: 50000 },
        replyId: { type: 'string', minLength: 1, maxLength: 128 },
        offset: { type: 'integer', minimum: 0 },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'send_session_message',
    description:
      '向另一个 Clab 一对一会话发消息或订阅其空闲通知。目标空闲时作为新一轮后台执行，委派任务跟随助理本轮权限，普通会话保留原权限。' +
      '目标运行中则按顺序排队（返回 delivery="queued"、queued=true），当前回合结束后自动投递。' +
      '若目标会话正在用 ask_caller 等待你的回复，普通 message 会直接作为答案送回它的 ask_caller（delivery="question-answered"，不另起回合），' +
      '除非传 forceTurn=true；也可显式传 questionId 指定回答哪一条提问。' +
      '传 notifyWhenIdle=true 时，目标下次空闲后向你所在会话投递一次状态通知（12 小时未触发自动过期）；仅订阅不传 message 时不会启动目标回合。' +
      '权限范围：主控助理可发给任意一对一会话；成员会话只能发给上级会话或直接下级会话。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        toSessionId: { type: 'string', minLength: 1, maxLength: 128 },
        message: { type: 'string', maxLength: 12000 },
        questionId: { type: 'string', minLength: 1, maxLength: 128 },
        forceTurn: { type: 'boolean' },
        notifyWhenIdle: { type: 'boolean' },
      },
      required: ['toSessionId'],
    },
  },
  {
    name: 'ask_caller',
    description:
      '执行过程中遇到必须由上级（派发你的会话）决定的歧义或阻塞时，向上级会话提问并最多等待 waitSeconds（0-20 秒，默认 20 秒）收回答案。' +
      'answered=true 时 answer 即为上级的答复；answered=false 表示超时或未阻塞等待，对方迟到答复会稍后以消息补投，此时可按最稳妥判断继续并注明假设，或结束本轮如实说明卡点。' +
      '只有存在上级会话（由助理 sessions_create 创建或经 send_session_message 关联）的会话才可使用；提问不能换取权限提升。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        question: { type: 'string', minLength: 1, maxLength: 8000 },
        waitSeconds: { type: 'integer', minimum: 0, maximum: 20 },
      },
      required: ['question'],
    },
  },
] as const;

function ok(data: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

function fail(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function objectArgs(raw: unknown): Args {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('参数必须是对象');
  return raw as Args;
}

function onlyKeys(args: Args, allowed: readonly string[]): void {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new Error(`未知参数：${key}`);
  }
}

function stringArg(args: Args, key: string, maxLength?: number): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`${key} 必须是字符串`);
  const trimmed = value.trim();
  if (maxLength !== undefined && trimmed.length > maxLength) {
    throw new Error(`${key} 最多 ${maxLength} 个字符`);
  }
  return trimmed;
}

function parseDriftEntries(raw: unknown): Array<{ kind: 'skill' | 'mcp'; name: string }> {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('entries 必须是非空数组');
  if (raw.length > 200) throw new Error('一次最多同步 200 条');
  const entries: Array<{ kind: 'skill' | 'mcp'; name: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('entries 条目格式不正确');
    const row = item as Args;
    onlyKeys(row, ['kind', 'name']);
    const kind = row.kind === 'skill' || row.kind === 'mcp' ? row.kind : null;
    if (!kind) throw new Error(`kind 只能是 skill 或 mcp：${String(row.kind)}`);
    const name = stringArg(row, 'name', 200);
    if (!name) throw new Error('name 不能为空');
    entries.push({ kind, name });
  }
  return entries;
}

async function callControl<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const base = process.env[CLAB_CONTROL_URL_ENV];
  const controlToken = process.env[CLAB_CONTROL_TOKEN_ENV];
  if (!base || !controlToken) throw new Error('Clab 控制通道未配置');
  const headers: Record<string, string> = {
    [CLAB_CONTROL_TOKEN_HEADER]: controlToken,
  };
  const callerSession = (process.env[CLAB_CALLER_SESSION_ENV] ?? '').trim();
  if (callerSession) headers[CLAB_CALLER_SESSION_HEADER] = callerSession;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    const message = data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
      ? (data as { error: string }).error
      : `Clab 控制接口返回 HTTP ${response.status}`;
    throw new Error(message);
  }
  return data as T;
}

async function executeTool(name: string, rawArgs: unknown): Promise<ToolResult> {
  const args = objectArgs(rawArgs);
  switch (name) {
    case 'extensions_changes': {
      onlyKeys(args, []);
      return ok(await callControl('GET', '/extensions/drift'));
    }
    case 'extensions_apply': {
      onlyKeys(args, ['entries']);
      const entries = parseDriftEntries(args.entries);
      return ok(await callControl('POST', '/extensions/apply', { entries }));
    }
    case 'agents_list': {
      onlyKeys(args, []);
      return ok(await callControl('GET', '/agents'));
    }
    case 'sessions_list': {
      onlyKeys(args, ['limit']);
      const rawLimit = args.limit;
      if (rawLimit !== undefined && (typeof rawLimit !== 'number' || !Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100)) {
        throw new Error('limit 必须是 1 到 100 的整数');
      }
      const query = rawLimit !== undefined ? `?limit=${rawLimit}` : '';
      return ok(await callControl('GET', `/sessions${query}`));
    }
    case 'sessions_create': {
      onlyKeys(args, ['agentId', 'title', 'message', 'cwd']);
      const agentId = stringArg(args, 'agentId', 100);
      if (!agentId) throw new Error('agentId 不能为空');
      const title = stringArg(args, 'title', 80);
      const message = stringArg(args, 'message', 12000);
      const cwd = stringArg(args, 'cwd');
      const result = await callControl<{ session?: unknown; started?: boolean; error?: string }>(
        'POST',
        '/sessions',
        {
          agentId,
          ...(title ? { title } : {}),
          ...(message ? { message } : {}),
          ...(cwd ? { cwd } : {}),
        },
      );
      const resultText = JSON.stringify(result);
      if (result.started === false && result.error) {
        return { content: [{ type: 'text', text: resultText }], isError: true };
      }
      return { content: [{ type: 'text', text: resultText }] };
    }
    case 'session_result': {
      onlyKeys(args, ['sessionId', 'waitSeconds', 'maxChars', 'replyId', 'offset']);
      const sessionId = stringArg(args, 'sessionId', 128);
      if (!sessionId || !sessionId.trim()) return fail('sessionId 不能为空');
      let waitSeconds = 0;
      if (args.waitSeconds !== undefined) {
        if (typeof args.waitSeconds !== 'number' || !Number.isInteger(args.waitSeconds) || args.waitSeconds < 0 || args.waitSeconds > 20) {
          return fail('waitSeconds 必须是 0 到 20 的整数');
        }
        waitSeconds = args.waitSeconds;
      }
      let maxChars: number | undefined;
      if (args.maxChars !== undefined) {
        if (typeof args.maxChars !== 'number' || !Number.isInteger(args.maxChars) || args.maxChars < 200 || args.maxChars > 50000) {
          return fail('maxChars 必须是 200 到 50000 的整数');
        }
        maxChars = args.maxChars;
      }
      const query = new URLSearchParams();
      if (waitSeconds > 0) query.set('waitSeconds', String(waitSeconds));
      if (maxChars !== undefined) query.set('maxChars', String(maxChars));
      if (args.replyId !== undefined) {
        const id = stringArg(args, 'replyId', 128);
        if (!id?.trim()) return fail('replyId 不能为空');
        query.set('replyId', id.trim());
      }
      if (args.offset !== undefined) {
        if (!args.replyId || typeof args.offset !== 'number' || !Number.isSafeInteger(args.offset) || args.offset < 0)
          return fail('offset 需要非负整数和 replyId');
        query.set('offset', String(args.offset));
      }
      const qs = query.toString();
      return ok(await callControl(
        'GET',
        `/sessions/${encodeURIComponent(sessionId.trim())}/result${qs ? `?${qs}` : ''}`
      ));
    }
    case 'send_session_message': {
      onlyKeys(args, ['toSessionId', 'message', 'questionId', 'forceTurn', 'notifyWhenIdle']);
      const toSessionId = stringArg(args, 'toSessionId', 128);
      if (!toSessionId) return fail('toSessionId 不能为空');
      const message = stringArg(args, 'message', 12000);
      const questionId = stringArg(args, 'questionId', 128);
      if (args.forceTurn !== undefined && typeof args.forceTurn !== 'boolean') return fail('forceTurn 必须是布尔值');
      if (args.notifyWhenIdle !== undefined && typeof args.notifyWhenIdle !== 'boolean') return fail('notifyWhenIdle 必须是布尔值');
      if (!message && args.notifyWhenIdle !== true) {
        return fail('message 不能为空（仅订阅空闲通知时可设 notifyWhenIdle=true 并省略 message）');
      }
      return ok(await callControl(
        'POST',
        `/sessions/${encodeURIComponent(toSessionId)}/messages`,
        {
          ...(message ? { message } : {}),
          ...(questionId ? { questionId } : {}),
          ...(args.forceTurn !== undefined ? { forceTurn: args.forceTurn } : {}),
          ...(args.notifyWhenIdle !== undefined ? { notifyWhenIdle: args.notifyWhenIdle } : {}),
        }
      ));
    }
    case 'ask_caller': {
      onlyKeys(args, ['question', 'waitSeconds']);
      const question = stringArg(args, 'question', 8000);
      if (!question) return fail('question 不能为空');
      let waitSeconds = 20;
      if (args.waitSeconds !== undefined) {
        if (typeof args.waitSeconds !== 'number' || !Number.isInteger(args.waitSeconds) || args.waitSeconds < 0 || args.waitSeconds > 20) {
          return fail('waitSeconds 必须是 0 到 20 的整数');
        }
        waitSeconds = args.waitSeconds;
      }
      return ok(await callControl('POST', '/questions', { question, waitSeconds }));
    }
    default:
      throw new Error(`未知工具：${name}`);
  }
}

export function runClabMcpStdioServer(): void {
  const out = (payload: unknown) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  };
  const reply = (id: number | string | null | undefined, result: unknown) => {
    out({ jsonrpc: '2.0', id: id ?? null, result });
  };
  const errorReply = (id: number | string | null | undefined, code: number, message: string) => {
    out({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  };

  const handle = async (req: JsonRpcRequest) => {
    if (!req || typeof req !== 'object') return;
    // 通知（无 id）只确认，不回包；tools/call 无 id 时仍回响应
    if (req.id == null && req.method !== 'tools/call') return;

    switch (req.method) {
      case 'initialize':
        reply(req.id, {
          protocolVersion:
            typeof req.params?.protocolVersion === 'string'
              ? req.params.protocolVersion
              : '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'clab', version: '1.0.0' },
        });
        return;

      case 'ping':
        reply(req.id, {});
        return;

      case 'tools/list': {
        const callerSession = (process.env[CLAB_CALLER_SESSION_ENV] ?? '').trim();
        const peerOnly = Boolean(callerSession) && callerSession !== ASSISTANT_SESSION_ID;
        const tools = peerOnly
          ? TOOLS.filter(tool => (PEER_CLAB_MCP_TOOL_NAMES as readonly string[]).includes(tool.name))
          : TOOLS;
        reply(req.id, { tools });
        return;
      }

      case 'tools/call': {
        const params = (req.params ?? {}) as { name?: unknown; arguments?: unknown };
        const toolName = String(params.name ?? '');
        try {
          reply(req.id, await executeTool(toolName, params.arguments));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          reply(req.id, fail(message));
        }
        return;
      }

      default:
        errorReply(req.id, -32601, `不支持的方法：${String(req.method ?? '')}`);
    }
  };

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      errorReply(null, -32700, 'JSON 解析失败');
      return;
    }
    chain = chain.then(() => handle(req)).catch(error => {
      console.error('[Clab-MCP] 请求处理失败:', error);
    });
  });
  rl.on('close', () => {
    chain.finally(() => process.exit(0));
  });
}
