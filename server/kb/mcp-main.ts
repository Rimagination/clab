/**
 * `kb.search` 的 stdio 入口（由各 Agent 的 MCP 配置拉起）。
 *
 * 单独成一个文件是为了让 esbuild 打出一份 `dist-electron/kb-mcp.cjs`，
 * 与主服务进程解耦：CLI / ACP / SDK 都按「起一个子进程」的方式消费它。
 */
import { runWebReadServer, WEB_READ_ENV } from '../web-read.js';

// 网页工具与检索共用这份独立脚本，但不加载数据库。
if (process.env[WEB_READ_ENV]) runWebReadServer();
else void import('./tool.js').then(({ runKbMcpStdioServer }) => runKbMcpStdioServer());
