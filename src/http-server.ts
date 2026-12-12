import { loadPackageEnv } from './lib/load-env.js';
loadPackageEnv();

import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuthenticator, loadKeysFromEnv } from './lib/auth.js';
import { createRateLimiter } from './lib/rate-limit.js';
import { createAccountAccess, type AuthedRequest } from './lib/account-access.js';
import { BillingDb, defaultBillingDbPath } from './lib/billing-db.js';
import { BillingStripe, loadBillingConfigFromEnv } from './lib/billing-stripe.js';
import { CryptoCheckout, loadCryptoConfigFromEnv } from './lib/billing-crypto.js';
import { getHttpReadiness } from './lib/http-runtime.js';
import { resolveLocalSpeechConfig } from './lib/local-speech.js';
import { createLocalSpeechController } from './lib/local-speech-controller.js';
import { buildReferenceSeedOperatorReport } from './lib/reference-seed-operator.js';
import { createTelemetryCollector, sanitizeTelemetryProperties as sanitizeTelemetryProps } from './lib/telemetry-collector.js';
import { createAskEngineDeps, parsePositiveInteger } from './core/ask-engine-deps.js';
import { createJsonLogger } from './core/logger.js';
import {
  extractApiKey, extractBearer, extractDemoPassword, isSameHostOrigin, logSecurityEvent, parseDataConsent,
  readBody, sendJson, sendMethodNotAllowed, sendRateLimitHeaders,
} from './http/respond.js';
import { createStaticHandlers, hostedKeyRequestWarning } from './http/static.js';
import { createTelemetryHandlers } from './http/telemetry.js';
import { createAskHandlers } from './http/ask.js';
import { handleMcpRoute } from './http/mcp-route.js';
import { closeMcpSession, transports } from './http/mcp-sessions.js';
import { handleBillingRoute } from './http/billing.js';
import { withRetryHint } from './lib/agent-errors.js';

const TRUST_PROXY = process.env.ACHIOTE_TRUST_PROXY === 'true';
const TRUSTED_PROXY_IPS = (process.env.ACHIOTE_TRUSTED_PROXY_IPS || '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);
const ALLOW_ANON_ASK = process.env.ACHIOTE_ALLOW_ANON_ASK === 'true';
const ANON_WEB_RECONSTRUCTIONS = parsePositiveInteger(process.env.ACHIOTE_ANON_WEB_RECONSTRUCTIONS);

const PORT = parseInt(process.env.PORT || '3000', 10);
// Provider timeouts and synthesis budgets now live in createAskEngineDeps (src/core/ask-engine-deps.ts).
const __dirname = dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = resolve(__dirname, '..', 'docs', 'landing');
const ALLOWED_ORIGINS = (process.env.ACHIOTE_ALLOWED_ORIGINS || 'http://localhost:3000,http://127.0.0.1:3000,https://achiote.kyanitelabs.tech')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
const TELEMETRY_LIMIT_PER_MINUTE = parseInt(process.env.ACHIOTE_TELEMETRY_LIMIT_PER_MINUTE || '120', 10);
const DOCS_DIR = resolve(__dirname, '..', 'docs');
// The hosted site (ACHIOTE_HOSTED_SITE=true) is the one deployment that hands out free keys by
// mail, so its /app is the only page that says how to ask. Off everywhere else, self-hosted too.
const HOSTED_SITE = process.env.ACHIOTE_HOSTED_SITE === 'true';

// Single deps-construction path shared by every ask surface (HTTP, MCP tool, CLI). The HTTP server keeps
// references to cache/toolContext/providerRuntime/qualitySignalReport for /health, billing, and the MCP
// transport; the engine reads them through `askEngineDeps`.
// The HTTP server logs engine diagnostics as structured JSON to STDERR, keeping the SSE response stream
// (stdout/the socket) free of diagnostic noise.
const serverLogger = createJsonLogger({ component: 'http' });
const askEngine = createAskEngineDeps({ logger: serverLogger });
const { deps: askEngineDeps, providerRuntime, toolContext, qualitySignalReport, cacheState, cache } = askEngine;
const configuredApiKeys = loadKeysFromEnv(process.env.ACHIOTE_API_KEYS);
const authenticator = createAuthenticator(configuredApiKeys, process.env.ACHIOTE_ENABLE_DEV_AUTH_KEY === 'true');
const rateLimiter = createRateLimiter(process.env.ACHIOTE_RATE_LIMIT_DB);

const billingConfig = loadBillingConfigFromEnv();
const cryptoConfig = loadCryptoConfigFromEnv();
// Crypto checkout carries its own billing rail: the DB (sessions, keys, credits) must exist
// even when Stripe is unconfigured, so the condition is either-or.
const billingDb = billingConfig || cryptoConfig
  ? new BillingDb(process.env.ACHIOTE_BILLING_DB ? resolve(process.env.ACHIOTE_BILLING_DB) : defaultBillingDbPath())
  : null;
const billingStripe = billingConfig ? new BillingStripe(billingConfig) : null;
const cryptoCheckout = cryptoConfig && billingDb ? new CryptoCheckout(cryptoConfig, billingDb) : null;
cryptoCheckout?.start();
const localSpeechConfig = resolveLocalSpeechConfig();
const localSpeechController = createLocalSpeechController(localSpeechConfig);

const AUTH_ENABLED = process.env.ACHIOTE_AUTH_ENABLED !== 'false';
const DEMO_PASSWORD = process.env.ACHIOTE_DEMO_PASSWORD?.trim();
const accountAccess = createAccountAccess({
  authEnabled: AUTH_ENABLED,
  allowAnonymousAsk: ALLOW_ANON_ASK,
  demoPassword: DEMO_PASSWORD,
  trustProxy: TRUST_PROXY,
  trustedProxyIps: TRUSTED_PROXY_IPS,
  anonymousWebLimitOverride: ANON_WEB_RECONSTRUCTIONS,
  authenticator,
  rateLimiter,
  billingDb,
});
const telemetryCollector = createTelemetryCollector({ limitPerMinute: TELEMETRY_LIMIT_PER_MINUTE });

function authenticateRequest(req: IncomingMessage): AuthedRequest {
  return accountAccess.authenticate({
    apiKey: extractApiKey(req),
    bearer: extractBearer(req),
    demoPassword: extractDemoPassword(req),
    headers: req.headers,
    remoteAddress: req.socket.remoteAddress,
  });
}

// ── Route handlers ──────────────────────────────────────────────────────────
// Each handler module under src/http/ receives exactly the bindings it needs; route order below is
// unchanged from the pre-split server.
const staticDirs = { staticDir: STATIC_DIR, docsDir: DOCS_DIR, hostedSite: HOSTED_SITE };
const { serveStatic, serveOpenApiSpec } = createStaticHandlers(staticDirs);
// Landing files are sometimes edited on the server before they reach master. A hosted /app that
// lost its marker would leave visitors no way to ask for a key, so the server says so at start.
if (HOSTED_SITE) {
  void readFile(resolve(STATIC_DIR, 'app.html'), 'utf8')
    .then((html) => {
      const warning = hostedKeyRequestWarning(html, true);
      if (warning) serverLogger.warn(warning);
    })
    .catch(() => undefined);
}
const { telemetryClientKey, forwardTelemetryToPostHog, hasEventsAdminAccess } = createTelemetryHandlers({
  trustProxy: TRUST_PROXY,
  trustedProxyIps: TRUSTED_PROXY_IPS,
});
const { handleAsk, handleVoiceTranscribe, handleVoiceSynthesize } = createAskHandlers({
  authenticate: authenticateRequest,
  accountAccess,
  demoPassword: DEMO_PASSWORD,
  askEngineDeps,
  localSpeechController,
});

const server = createServer(async (req, res) => {
  const origin = req.headers.origin;
  const isOriginAllowed = !origin || ALLOWED_ORIGINS.includes(origin);
  const allowedOrigin = isOriginAllowed ? (origin || ALLOWED_ORIGINS[0]) : null;
  const originalWriteHead = res.writeHead.bind(res) as typeof res.writeHead;
  // writeHead mirrors Node's overloaded (status, ...headers) signature; typed loosely on purpose.
  (res as any).writeHead = (statusCode: number, ...rest: any[]) => {
    const extra = (typeof rest[rest.length - 1] === 'object' && rest[rest.length - 1] !== null)
      ? rest.pop() : {};
    const corsHeaders = allowedOrigin ? {
      'Access-Control-Allow-Origin': allowedOrigin,
      'Access-Control-Allow-Methods': 'GET, HEAD, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, mcp-session-id, Accept, x-api-key, x-demo-password, authorization, stripe-signature',
      'Access-Control-Expose-Headers': 'mcp-session-id, X-RateLimit-Remaining, X-RateLimit-Limit, X-RateLimit-Reset',
      Vary: 'Origin',
    } : { Vary: 'Origin' };
    const merged = { ...corsHeaders, ...extra };
    return originalWriteHead(statusCode, merged);
  };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {});
    res.end();
    return;
  }

  const pathname = req.url?.split('?')[0].replace(/\/$/, '') ?? '';

  if (pathname === '/events' && req.method === 'POST') {
    if (!origin || (!isOriginAllowed && !isSameHostOrigin(req, origin))) {
      sendJson(res, 403, { error: 'Forbidden origin' });
      return;
    }

    const telemetryLimit = telemetryCollector.checkRateLimit(telemetryClientKey(req));
    sendRateLimitHeaders(res, telemetryLimit);
    if (!telemetryLimit.allowed) {
      sendJson(res, 429, { error: withRetryHint('rate_limited', 'Telemetry rate limit exceeded') });
      return;
    }

    try {
      const raw = await readBody(req, 1_024);
      const parsed = JSON.parse(raw) as { event?: unknown; properties?: unknown; consent?: unknown };
      const eventName = typeof parsed.event === 'string' ? parsed.event : '';
      if (!telemetryCollector.isEventAllowed(eventName)) {
        sendJson(res, 400, { error: 'Unsupported telemetry event' });
        return;
      }
      const consent = parseDataConsent(parsed.consent);
      if (!consent.analytics) {
        sendJson(res, 202, { ok: true, skipped: 'analytics_consent_required' });
        return;
      }
      const properties = sanitizeTelemetryProps(parsed.properties);
      telemetryCollector.record(eventName, properties);
      void forwardTelemetryToPostHog(eventName, properties, req);
      sendJson(res, 202, { ok: true });
    } catch (err) {
      sendJson(res, err instanceof Error && err.message === 'Body too large' ? 413 : 400, { error: 'Invalid telemetry event' });
    }
    return;
  }

  if (pathname === '/events' && req.method === 'GET') {
    if (!hasEventsAdminAccess(req)) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    sendJson(res, 200, {
      counters: telemetryCollector.serialize().counters,
      breakdowns: telemetryCollector.serialize().breakdowns,
      quality: qualitySignalReport,
      referenceSeeds: buildReferenceSeedOperatorReport(qualitySignalReport),
    });
    return;
  }

  // OpenAI plugin submission: domain verification. The token is issued in the
  // OpenAI platform submission flow and supplied via env; the route stays 404
  // until it is set, so nothing is exposed by default.
  if (pathname === '/.well-known/openai-apps-challenge') {
    const challengeToken = process.env.OPENAI_APPS_CHALLENGE_TOKEN?.trim();
    if (!challengeToken) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendMethodNotAllowed(res, ['GET', 'HEAD']);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : challengeToken);
    return;
  }

  if ((pathname === '/health' || pathname === '/ready') && req.method !== 'GET' && req.method !== 'HEAD') {
    sendMethodNotAllowed(res, ['GET', 'HEAD']);
    return;
  }

  if (pathname === '/health' || pathname === '/ready') {
    const providerReadiness = providerRuntime.readinessCredentials();
    const readiness = getHttpReadiness({
      authEnabled: AUTH_ENABLED,
      apiKeyCount: configuredApiKeys.length,
      demoPasswordConfigured: Boolean(DEMO_PASSWORD),
      billingEnabled: Boolean(billingConfig),
      anthropicApiKey: providerReadiness.anthropicApiKey,
      anthropicAuthToken: providerReadiness.anthropicAuthToken,
      openaiProviderReady: providerReadiness.openaiProviderReady,
      cacheAvailable: cache !== null && !cacheState.fallbackUsed,
      rateLimitPersistenceConfigured: Boolean(process.env.ACHIOTE_RATE_LIMIT_DB),
    });
    sendJson(res, pathname === '/ready' && !readiness.ready ? 503 : 200, {
      status: pathname === '/health' ? 'ok' : readiness.status,
      version: '0.2.3',
      authEnabled: AUTH_ENABLED,
      billingEnabled: Boolean(billingConfig),
      cryptoEnabled: Boolean(cryptoCheckout),
      readiness,
      uptime: process.uptime(),
      provider: {
        kind: providerRuntime.profile.providerKind,
        provider: providerRuntime.profile.provider,
        model: providerRuntime.profile.model,
        endpointStyle: providerRuntime.profile.endpointStyle,
        nativeTools: providerRuntime.profile.nativeTools,
        rateLimitSensitive: providerRuntime.profile.rateLimitSensitive,
        compatibilitySource: providerRuntime.profile.compatibilitySource,
        fallback: providerRuntime.fallbackConfig.enabled
          ? {
              enabled: true,
              baseUrl: providerRuntime.fallbackConfig.baseUrl,
              model: providerRuntime.fallbackConfig.model,
            }
          : { enabled: false },
      },
    });
    return;
  }

  // Canonical versioned endpoint. `/ask` (below) stays as a backward-compatible alias for the live site.
  if (pathname === '/v1/ask' && req.method !== 'POST') {
    sendMethodNotAllowed(res, ['POST']);
    return;
  }

  if (pathname === '/v1/ask' && req.method === 'POST') {
    await handleAsk(req, res);
    return;
  }

  if (pathname === '/ask' && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(303, { Location: '/app' });
    res.end();
    return;
  }

  if (pathname === '/ask' && req.method !== 'POST') {
    sendMethodNotAllowed(res, ['POST']);
    return;
  }

  if (pathname === '/ask' && req.method === 'POST') {
    await handleAsk(req, res);
    return;
  }

  if (pathname === '/openapi.json' || pathname === '/openapi.yaml') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendMethodNotAllowed(res, ['GET', 'HEAD']);
      return;
    }
    await serveOpenApiSpec(req, res, pathname === '/openapi.json' ? 'json' : 'yaml');
    return;
  }

  if (pathname === '/voice/status' && req.method !== 'GET' && req.method !== 'HEAD') {
    sendMethodNotAllowed(res, ['GET', 'HEAD']);
    return;
  }

  if (pathname === '/voice/status') {
    sendJson(res, 200, localSpeechController.status());
    return;
  }

  if (pathname === '/voice/transcribe' && req.method !== 'POST') {
    sendMethodNotAllowed(res, ['POST']);
    return;
  }

  if (pathname === '/voice/transcribe') {
    await handleVoiceTranscribe(req, res);
    return;
  }

  if (pathname === '/voice/synthesize' && req.method !== 'POST') {
    sendMethodNotAllowed(res, ['POST']);
    return;
  }

  if (pathname === '/voice/synthesize') {
    await handleVoiceSynthesize(req, res);
    return;
  }

  if (pathname === '/mcp' && !['GET', 'POST', 'DELETE'].includes(req.method ?? '')) {
    sendMethodNotAllowed(res, ['GET', 'POST', 'DELETE']);
    return;
  }

  if (pathname === '/mcp') {
    await handleMcpRoute({ authenticate: authenticateRequest, accountAccess, demoPassword: DEMO_PASSWORD }, req, res);
    return;
  }

  // ── Billing endpoints ─────────────────────────────────────────────────────

  if (await handleBillingRoute({ billingStripe, billingDb, cryptoCheckout, port: PORT, staticDir: STATIC_DIR }, pathname, req, res)) {
    return;
  }

  // ── Static files ──────────────────────────────────────────────────────────

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendMethodNotAllowed(res, ['GET', 'HEAD']);
    return;
  }

  const served = await serveStatic(req, res);
  if (!served) {
    sendJson(res, 404, { error: 'Not found' });
  }
});

server.requestTimeout = 120_000;
server.headersTimeout = 125_000;

server.listen(PORT, () => {
  console.log(`Achiote - http://localhost:${PORT}`);
});

async function shutdown(): Promise<void> {
  await Promise.allSettled([...transports].map(([sid, entry]) => closeMcpSession(sid, entry)));
  cryptoCheckout?.stop();
  cache?.close();
  rateLimiter.close();
  billingDb?.close();
  server.close();
}

process.on('SIGINT', () => {
  void shutdown().finally(() => process.exit(0));
});

process.on('SIGTERM', () => {
  void shutdown().finally(() => process.exit(0));
});
