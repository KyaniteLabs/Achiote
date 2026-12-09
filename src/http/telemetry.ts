// Anonymous telemetry identity, PostHog forwarding and the /events admin gate. Moved verbatim from
// http-server.ts (card t_81c865bb, L4#13); proxy trust and the collector are injected by the entry.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { getRequestRateLimitIdentity } from '../lib/http-runtime.js';
import { extractBearer } from './respond.js';

const EVENTS_ADMIN_TOKEN = process.env.ACHIOTE_EVENTS_ADMIN_TOKEN?.trim();
const POSTHOG_PROJECT_API_KEY = process.env.POSTHOG_PROJECT_API_KEY?.trim();
const POSTHOG_HOST = (process.env.POSTHOG_HOST?.trim() || 'https://us.i.posthog.com').replace(/\/+$/, '');
const POSTHOG_DISABLED = process.env.POSTHOG_DISABLED === 'true';

export function createTelemetryHandlers(deps: {
  trustProxy: boolean;
  trustedProxyIps: string[];
}): {
  telemetryClientKey(req: IncomingMessage): string;
  forwardTelemetryToPostHog(eventName: string, properties: Record<string, string>, req: IncomingMessage): Promise<void>;
  hasEventsAdminAccess(req: IncomingMessage): boolean;
} {
  const { trustProxy, trustedProxyIps } = deps;
  function telemetryClientKey(req: IncomingMessage): string {
    const identity = getRequestRateLimitIdentity({
      authEnabled: false,
      headers: req.headers,
      remoteAddress: req.socket.remoteAddress,
      trustProxy: trustProxy,
      trustedProxyIps: trustedProxyIps,
    });
    return identity?.keyId ?? 'anon:ip:unknown';
  }

  function telemetryDistinctId(req: IncomingMessage): string {
    return `anon_${createHash('sha256').update(telemetryClientKey(req)).digest('hex').slice(0, 24)}`;
  }

  async function forwardTelemetryToPostHog(eventName: string, properties: Record<string, string>, req: IncomingMessage): Promise<void> {
    if (POSTHOG_DISABLED || !POSTHOG_PROJECT_API_KEY) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1500);
    try {
      await fetch(`${POSTHOG_HOST}/capture/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: POSTHOG_PROJECT_API_KEY,
          event: eventName,
          properties: {
            ...properties,
            distinct_id: telemetryDistinctId(req),
            $process_person_profile: false,
            $lib: 'achiote-server',
          },
        }),
        signal: controller.signal,
      });
    } catch (err) {
      console.warn('[telemetry] posthog capture failed:', err instanceof Error ? err.message : String(err));
    } finally {
      clearTimeout(timeout);
    }
  }

  function hasEventsAdminAccess(req: IncomingMessage): boolean {
    if (!EVENTS_ADMIN_TOKEN) return false;
    const token = extractBearer(req);
    if (!token) return false;
    const tokenBuf = Buffer.from(token);
    const adminBuf = Buffer.from(EVENTS_ADMIN_TOKEN);
    return tokenBuf.length === adminBuf.length && timingSafeEqual(tokenBuf, adminBuf);
  }
  return { telemetryClientKey, forwardTelemetryToPostHog, hasEventsAdminAccess };
}
