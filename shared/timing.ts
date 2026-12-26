/**
 * H-04：护栏时序常量的唯一登记处（SOLUTION-PLAN 1.1c④ / DESIGN-CONSTRAINTS C3）。
 *
 * ## 为什么这些常量要放 shared
 *
 * 护栏四件套跨端耦合：server 的 SSE 心跳必须**短于**前端的静默看门狗阈值，
 * 否则前端会在「对方认真思考」时误判断线。探测和普通对话分别计时。
 * 分散在三个层（server/sse-heartbeat、src/lib/sse-watchdog、server/agents/firstTokenGuard）
 * 时，这层关系只活在注释里；集中到这里，耦合变成编译期可见。
 *
 * ## 纪律（H-04 任务定义）
 *
 * - **只搬家、不改值**：这里的每个值与搬家前逐字一致；调参走 env 覆盖口，
 *   不许就地改默认值。
 * - **闸门兼容**：原文件保留 re-export（verify:sse-heartbeat / verify:sse-watchdog
 *   等闸门从原路径 import，不感知搬家）。
 * - 其余 ~60 条超时/TTL 常量（探测族、适配器族、调度族）暂留原处，
 *   搬家清单见 E:\aiapp\clab\.local-notes\H04-timeout-inventory.md，分批搬。
 */

/** 活跃回合最长运行时间。调用方的显式预算和各协议的空闲超时独立生效。 */
export const ACTIVE_TURN_HARD_CAP_MS = 6 * 60 * 60_000;

/** 普通对话等待模型进度的窗口，覆盖首条输出前和工具返回后的静默。 */
export const MODEL_IDLE_TIMEOUT_MS = 15 * 60_000;

/** SSE 心跳间隔：server 每 20s 写注释帧唤醒前端 reader.read()。必须 < SILENCE_TIMEOUT_MS。 */
export const DEFAULT_HEARTBEAT_MS = 20_000;

/** 前端静默看门狗：60s 无任何帧（含心跳）→ abort 走 seq 重连。必须 > DEFAULT_HEARTBEAT_MS。 */
export const SILENCE_TIMEOUT_MS = 60_000;

/** 静默看门狗的周期检查间隔。 */
export const DEFAULT_CHECK_INTERVAL_MS = 5_000;

/** 普通对话首条有效进度。CLAB_SDK_FIRST_TOKEN_TIMEOUT_MS 可单独覆盖。 */
export const FIRST_TOKEN_TIMEOUT_DEFAULT_MS = MODEL_IDLE_TIMEOUT_MS;
/** 自动健康检测不使用普通对话的长等待时间。 */
export const SDK_CANARY_TIMEOUT_MS = 120_000;

/** 首字护栏下限：env 调参不许低于此值（防止把护栏调没）。 */
export const FIRST_TOKEN_TIMEOUT_FLOOR_MS = 15_000;

/**
 * A244 群聊闸门：单棒空闲超时。一棒超过这么久**没有任何事件**就中止它——
 * 没有它，broadcast 里一个挂死的成员会让整轮编排永远不结束（Promise.all 等齐），
 * 群互斥锁也会一直占着。取 15 分钟与全局静默上限（abece2e 放宽值）对齐：
 * CLI 长构建期间也常无事件，卡到这个点才认为是真挂死。
 * env `CLAB_GROUP_IDLE_TIMEOUT_MS` 可覆盖——**读 env 的动作在消费方**
 * （routes/chat.ts）：本文件被客户端watchdog一起打包，浏览器里没有 process，
 * 在这里读 env 等于把前端打死（实测：dev 下 ReferenceError 全页白屏）。
 */
export const GROUP_TURN_IDLE_TIMEOUT_MS = MODEL_IDLE_TIMEOUT_MS;
