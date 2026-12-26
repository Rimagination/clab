/**
 * Clab 受控能力的 stdio 入口（由我的助理的 Codex 进程按轮拉起）。
 *
 * 单独打一份 `dist-electron/clab-mcp.cjs`：MCP 子进程只需要一根
 * stdin/stdout，不能和主服务共用入口。
 */
import { runClabMcpStdioServer } from './clab-mcp.js';

runClabMcpStdioServer();
