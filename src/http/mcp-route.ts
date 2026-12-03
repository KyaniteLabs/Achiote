// The /mcp streamable-HTTP route: auth, quota, session lookup, initialize handshake. Moved verbatim
// from http-server.ts (card t_81c865bb, L4#13); auth, quota and the session registry are injected.
import { withRetryHint } from '../lib/agent-errors.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createAchioteServer } from '../server.js';
import { randomUUID } from 'node:crypto';
import type { AuthedRequest } from '../lib/account-access.js';
import { logSecurityEvent, readBody, sendJson, sendMethodNotAllowed, sendRateLimitHeaders } from './respond.js';
import { closeMcpSession, sweepStaleSessions, transports } from './mcp-sessions.js';

export type McpRouteContext = {
  authenticate(req: IncomingMessage): AuthedRequest | null;
  accountAccess: ReturnType<typeof import('../lib/account-access.js').createAccountAccess>;
  demoPassword: string | undefined;
};

export async function handleMcpRoute(ctx: McpRouteContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { authenticate: authenticateRequest, accountAccess, demoPassword: DEMO_PASSWORD } = ctx;
  function checkCreditsForAuthed(authed: AuthedRequest, scope: 'mcp' | 'web'): boolean {
    return accountAccess.spendCredit(authed, scope);
  }
  const authed = authenticateRequest(req);
  if (!authed) { logSecurityEvent('auth_failure', { path: '/mcp' }); sendJson(res, 401, { jsonrpc: '2.0', error: { code: -32001, message: DEMO_PASSWORD ? 'Unauthorized: provide the demo password via x-demo-password header' : 'Unauthorized: valid API key required' }, id: null }); return; }

  const limitResult = accountAccess.mcpLimit(authed);
  sendRateLimitHeaders(res, limitResult);
  if (!limitResult.allowed && !checkCreditsForAuthed(authed, 'mcp')) {
    logSecurityEvent('rate_limit', { keyId: authed.keyId, path: '/mcp' });
    sendJson(res, 429, {
      jsonrpc: '2.0',
      error: { code: -32002, message: withRetryHint('rate_limited', 'Rate limit exceeded') },
      retryAfter: Math.ceil((limitResult.resetAt - Date.now()) / 1000),
      id: null,
    });
    return;
  }

  try {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    let transport: StreamableHTTPServerTransport | undefined;

    if (sessionId && transports.has(sessionId)) {
      transport = transports.get(sessionId)!.transport;
      transports.get(sessionId)!.lastActivity = Date.now();
    }
    sweepStaleSessions();

    if (!transport) {
      const raw = await readBody(req);
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch {
        sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
        return;
      }

      if (req.method === 'POST' && isInitializeRequest(parsed)) {
        const mcpServer = createAchioteServer();
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => { transports.set(sid, { transport: transport!, mcpServer, lastActivity: Date.now() }); },
        });
        transport.onclose = () => {
          const sid = transport!.sessionId;
          if (sid) {
            const entry = transports.get(sid);
            if (entry) void closeMcpSession(sid, entry);
          }
        };
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, parsed);
        return;
      }

      sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: initialize first' }, id: null });
      return;
    }

    const raw = await readBody(req);
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch {
      sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
      return;
    }
    await transport.handleRequest(req, res, parsed);
  } catch (error) {
    if (error instanceof Error && error.message === 'Body too large') {
      sendJson(res, 413, { jsonrpc: '2.0', error: { code: -32603, message: 'Body too large' }, id: null });
      req.resume();
    } else {
      console.error('Request error:', error);
      if (!res.headersSent) {
        sendJson(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
      }
    }
  }
}
