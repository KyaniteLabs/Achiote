// MCP streamable-HTTP session registry and its stale-session sweep. Moved verbatim from
// http-server.ts (card t_81c865bb, L4#13).
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createAchioteServer } from '../server.js';

export type McpSessionEntry = {
  transport: StreamableHTTPServerTransport;
  mcpServer: ReturnType<typeof createAchioteServer>;
  lastActivity: number;
};

export const transports = new Map<string, McpSessionEntry>();
const SESSION_TTL = 30 * 60 * 1000; // 30 minutes

export async function closeMcpSession(sid: string, entry: McpSessionEntry): Promise<void> {
  transports.delete(sid);
  await Promise.allSettled([entry.transport.close(), entry.mcpServer.close()]);
}

export function sweepStaleSessions(): void {
  const now = Date.now();
  for (const [sid, entry] of [...transports]) {
    if (now - entry.lastActivity > SESSION_TTL) {
      closeMcpSession(sid, entry).catch((err) => {
        console.error('[mcp] session cleanup failed:', err instanceof Error ? err.message : String(err));
      });
    }
  }
}

// Periodic cleanup of stale sessions to prevent memory leak
setInterval(sweepStaleSessions, SESSION_TTL).unref();
