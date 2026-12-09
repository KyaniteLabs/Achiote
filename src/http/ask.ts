// /v1/ask, /ask and the voice routes: request parsing, auth, quota, and the SSE adapter onto the
// transport-neutral ask engine. Moved verbatim from http-server.ts (card t_81c865bb, L4#13).
import { withRetryHint } from '../lib/agent-errors.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthedRequest } from '../lib/account-access.js';
import type { AskHistoryItem, AskImage } from '../lib/ask-provider.js';
import { shouldApplyRateLimit } from '../lib/http-runtime.js';
import { runAskWorkflow, type AskEngineDeps, type AskEventSink } from '../core/ask-engine.js';
import { sendJson, readBody, sendRateLimitHeaders, logSecurityEvent, parseDataConsent } from './respond.js';

const MAX_IMAGES = 4;
const MAX_IMAGE_BASE64_CHARS = 700_000; // ~525KB actual image
const MAX_ASK_BODY_BYTES = (MAX_IMAGES * MAX_IMAGE_BASE64_CHARS) + 100_000;
const ALLOWED_IMAGE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const MAX_HISTORY_ITEMS = 20;
const MAX_HISTORY_CONTENT_CHARS = 4_000;
const MAX_SPEECH_REQUEST_BYTES = 12_500_000;

export function parseHistory(raw: unknown): AskHistoryItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const history = raw
    .filter((h): h is AskHistoryItem =>
      typeof h === 'object' && h !== null &&
      (h.role === 'user' || h.role === 'assistant') &&
      typeof h.content === 'string',
    )
    .map((h) => ({
      role: h.role,
      content: h.content.trim().slice(0, MAX_HISTORY_CONTENT_CHARS),
    }))
    .filter((h) => h.content.length > 0);
  return history.slice(-MAX_HISTORY_ITEMS);
}

export function parseImages(raw: unknown): { value: AskImage[]; error?: string } {
  if (raw === undefined) return { value: [] };
  if (!Array.isArray(raw)) return { value: [], error: 'images must be an array' };
  if (raw.length > MAX_IMAGES) return { value: [], error: `maximum ${MAX_IMAGES} images allowed` };
  const result: AskImage[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== 'string') return { value: [], error: `image[${i}] must be a string` };
    if (item.length > MAX_IMAGE_BASE64_CHARS) return { value: [], error: `image[${i}] exceeds maximum size` };
    const match = item.match(/^data:([a-zA-Z0-9+/-]+);base64,([A-Za-z0-9+/=]+)$/);
    if (!match) return { value: [], error: `image[${i}] must be a data URI (data:image/...;base64,...)` };
    const mediaType = match[1];
    if (!ALLOWED_IMAGE_MIME_TYPES.has(mediaType)) {
      return { value: [], error: `image[${i}] has unsupported MIME type: ${mediaType}` };
    }
    result.push({ base64: match[2], mediaType: mediaType as AskImage['mediaType'] });
  }
  return { value: result };
}

export type AskHandlersContext = {
  authenticate(req: IncomingMessage): AuthedRequest | null;
  accountAccess: ReturnType<typeof import('../lib/account-access.js').createAccountAccess>;
  demoPassword: string | undefined;
  askEngineDeps: AskEngineDeps;
  localSpeechController: ReturnType<typeof import('../lib/local-speech-controller.js').createLocalSpeechController>;
};

export function createAskHandlers(ctx: AskHandlersContext): {
  handleAsk(req: IncomingMessage, res: ServerResponse): Promise<void>;
  handleVoiceTranscribe(req: IncomingMessage, res: ServerResponse): Promise<void>;
  handleVoiceSynthesize(req: IncomingMessage, res: ServerResponse): Promise<void>;
} {
  const { authenticate: authenticateRequest, accountAccess, demoPassword: DEMO_PASSWORD, askEngineDeps, localSpeechController } = ctx;
  function checkCreditsForAuthed(authed: AuthedRequest, scope: 'mcp' | 'web'): boolean {
    return accountAccess.spendCredit(authed, scope);
  }
  async function handleAsk(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Validate content-type
    const contentType = req.headers['content-type'];
    if (!contentType || !contentType.includes('application/json')) {
      sendJson(res, 415, { error: 'Unsupported Media Type: Content-Type must be application/json' });
      return;
    }

    const authed = authenticateRequest(req);
    if (!authed) { logSecurityEvent('auth_failure', { path: '/ask' }); sendJson(res, 401, { error: DEMO_PASSWORD ? 'Unauthorized. Provide the demo password via x-demo-password header.' : 'Unauthorized. Provide a valid API key via x-api-key header or Authorization bearer token.' }); return; }
    if (!accountAccess.anonymousProductAccessAllowed()) {
      sendJson(res, 401, { error: 'Anonymous /ask access is disabled. Enable ACHIOTE_ALLOW_ANON_ASK=true only for local demos, or provide a valid API key.' });
      return;
    }

    let raw: string;
    try {
      raw = await readBody(req, MAX_ASK_BODY_BYTES);
    } catch (err) {
      if (err instanceof Error && err.message === 'Body too large') {
        sendJson(res, 413, { error: 'Body too large' });
        req.resume();
      }
      return;
    }
    let parsed: { message?: string; history?: AskHistoryItem[]; images?: unknown; consent?: unknown };
    try { parsed = JSON.parse(raw); } catch { sendJson(res, 400, { error: 'Invalid JSON' }); return; }

    const images = parseImages(parsed.images);
    if (images.error) { sendJson(res, 400, { error: images.error }); return; }

    const userMessage = parsed.message?.trim() ?? '';
    if (!userMessage && images.value.length === 0) { sendJson(res, 400, { error: 'message or images is required' }); return; }

    const history = parseHistory(parsed.history);
    const consent = parseDataConsent(parsed.consent);

    if (shouldApplyRateLimit({ contentType, parsedBody: parsed })) {
      const limitResult = accountAccess.webLimit(authed);
      sendRateLimitHeaders(res, limitResult);
      if (!limitResult.allowed && !checkCreditsForAuthed(authed, 'web')) {
        logSecurityEvent('rate_limit', { keyId: authed.keyId, path: '/ask' });
        sendJson(res, 429, {
          error: withRetryHint('rate_limited', 'Rate limit exceeded. Upgrade your plan for more reconstructions.'),
          retryAfter: Math.ceil((limitResult.resetAt - Date.now()) / 1000),
        });
        return;
      }
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });

    // Adapt the transport-neutral engine event sink to an SSE frame. The engine already performs the
    // `text`-event boundary sanitization the old `send` closure did, so this writer stays byte-identical.
    const sseAdapter: AskEventSink = (event, data) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
      await runAskWorkflow({
        input: { userMessage, history, images: images.value, consent },
        // Reuse the shared engine deps (createAskEngineDeps) and only override the per-request stream guard.
        deps: { ...askEngineDeps, streamClosed: () => res.writableEnded },
        emit: sseAdapter,
      });
    } finally {
      res.end();
    }
  }

  function authenticateVoiceRequest(req: IncomingMessage, res: ServerResponse): AuthedRequest {
    const authed = authenticateRequest(req);
    if (!authed) {
      sendJson(res, 401, { error: DEMO_PASSWORD ? 'Unauthorized. Provide the demo password via x-demo-password header.' : 'Unauthorized. Provide a valid API key via x-api-key header or Authorization bearer token.' });
      return null;
    }
    if (!accountAccess.anonymousProductAccessAllowed()) {
      sendJson(res, 401, { error: 'Anonymous voice access is disabled. Enable ACHIOTE_ALLOW_ANON_ASK=true only for local demos, or provide a valid API key.' });
      return null;
    }
    return authed;
  }

  async function readJsonBody(req: IncomingMessage, res: ServerResponse, maxBytes = 1_000_000): Promise<unknown | null> {
    const contentType = req.headers['content-type'];
    if (!contentType || !contentType.includes('application/json')) {
      sendJson(res, 415, { error: 'Unsupported Media Type: Content-Type must be application/json' });
      return null;
    }

    try {
      return JSON.parse(await readBody(req, maxBytes));
    } catch (err) {
      sendJson(res, err instanceof Error && err.message === 'Body too large' ? 413 : 400, { error: err instanceof Error && err.message === 'Body too large' ? 'Body too large' : 'Invalid JSON' });
      return null;
    }
  }

  async function handleVoiceTranscribe(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!authenticateVoiceRequest(req, res)) return;
    const parsed = await readJsonBody(req, res, MAX_SPEECH_REQUEST_BYTES);
    if (parsed === null) return;
    const response = await localSpeechController.transcribe(parsed);
    sendJson(res, response.status, response.body);
  }

  async function handleVoiceSynthesize(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!authenticateVoiceRequest(req, res)) return;
    const parsed = await readJsonBody(req, res, 32_000);
    if (parsed === null) return;
    const response = await localSpeechController.synthesize(parsed);
    sendJson(res, response.status, response.body);
  }
  return { handleAsk, handleVoiceTranscribe, handleVoiceSynthesize };
}
