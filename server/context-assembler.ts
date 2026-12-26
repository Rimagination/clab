/**
 * S3-2：上下文装配器（v1）。
 *
 * 目标：结束「全员共享同一份 prompt」的状态——给每个成员的 prompt 前面加一段
 * **按角色裁剪的私有上下文**（角色、本轮职责、协作约束），共享材料（黑板/记忆/
 * 历史证据）仍由既有注入链统一提供，不在这里重复。
 *
 * 边界：
 *   - 只改 prompt 前缀，不改编排逻辑与消息落库；
 *   - 内部阶段（route）不装配：那是主控的路由判断，角色提示只会干扰；
 *   - 任何异常都返回 null（调用方按原 prompt 走）；
 *   - `CLAB_CONTEXT_ASSEMBLER=0` 可整体关闭。
 */

export interface AgentContextInput {
  agentId: string;
  name: string;
  mode: string;
  phase: string;
  round?: number;
  memberCount: number;
}

interface RoleSpec {
  role: string;
  modeHint: string;
}

function roleOf(input: AgentContextInput): RoleSpec | null {
  const { mode, phase, round, memberCount } = input;
  if (phase === 'route' || mode === 'research' || mode === 'ai-cross') return null;
  if (mode === 'discussion') return null;
  if (phase === 'summary') {
    return {
      role: '汇总者',
      modeHint: `汇总 ${memberCount} 位成员的产出，给出最终结论；不要引入成员没有说过的内容。`,
    };
  }
  if (phase === 'converge') {
    return {
      role: '收敛裁判',
      modeHint: '只裁决争议点：明确采纳哪一方、理由是什么；不就无关话题展开。',
    };
  }
  if (phase === 'mention') {
    return {
      role: '被点名成员',
      modeHint: '用户点名了你：直接回答，不要替其他成员发言。',
    };
  }
  if (phase === 'relay' || mode === 'relay') {
    // 编排层的 relay round 从 0 开始计数：显示时转成人话（第 1 棒…）
    const n = Math.max(1, (round ?? 0) + 1);
    return {
      role: `接力执行者（第 ${n} 棒）`,
      modeHint: '你的输出会作为交接物传给下一棒：写成可交接的状态（结论 / 未决 / 下一步），不要假设下一棒知道本轮经过。',
    };
  }
  if (phase === 'debate' || mode === 'debate') {
    const n = round ?? 1;
    return n <= 1
      ? { role: '立论者', modeHint: '先给出你的立场与最强论据；不要预设立场以外的内容。' }
      : { role: '反驳/评审者', modeHint: '直接回应对方论据的弱点；不要重复已达成一致的内容。' };
  }
  if (mode === 'broadcast') {
    return {
      role: '独立参谋',
      modeHint: '本轮所有成员并行作答、彼此不可见：给出你自己的独立判断，不要假设其他成员的观点。',
    };
  }
  if (phase === 'work') {
    return {
      role: mode === 'leader' ? '执行成员' : '执行者',
      modeHint: '按当前分工执行；完成后汇报结论与风险，不要重述任务本身。',
    };
  }
  return {
    role: '群成员',
    modeHint: '围绕用户本轮请求给出结论。',
  };
}

/** 装配本成员的私有上下文前缀；内部阶段或异常返回 null。 */
export function assembleAgentContext(input: AgentContextInput): string | null {
  if (process.env.CLAB_CONTEXT_ASSEMBLER === '0') return null;
  try {
    const spec = roleOf(input);
    if (!spec) return null;
    return [
      '【角色｜上下文装配】',
      `你是本群成员「${input.name}」（agent: ${input.agentId}）。本轮角色：${spec.role}。`,
      spec.modeHint,
      '汇报结构（简洁）：结论 / 依据 / 风险 / 下一步。若任务不属于你的专长，明确说明并建议接手人（不参与好过乱答）。',
    ].join('\n');
  } catch {
    return null;
  }
}
