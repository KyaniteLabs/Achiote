import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { retryInvocation, withRetryHint, type AgentErrorCode } from '../src/lib/agent-errors.js';
import { sanitizeAskError } from '../src/core/ask/provider.js';
import { createHttpSolanaRpc } from '../src/lib/billing-crypto.js';

/**
 * Every agent-facing error carries a concrete re-invocation string (card t_81c865bb, L4#24), the
 * kinocut errors.py::retry_message equivalent. This pins the mapping, the two bare throws the finding
 * named, and the payloads an agent actually receives.
 */
const CODES: readonly AgentErrorCode[] = [
  'ask_response_unavailable',
  'model_provider_failed',
  'ask_failed',
  'rate_limited',
  'rpc_http_error',
  'rpc_unavailable',
];

describe('agent error retry invocations', () => {
  it('maps every error code to a concrete re-invocation string', () => {
    for (const code of CODES) {
      const hint = retryInvocation(code);
      expect(hint, code).toMatch(/^Retry: /);
      expect(hint.length, code).toBeGreaterThan(40);
    }
    expect(withRetryHint('rpc_http_error', 'rpc http 502')).toBe('rpc http 502 ' + retryInvocation('rpc_http_error'));
  });

  it('puts the re-invocation on the two bare throws the finding named', () => {
    const workflow = fs.readFileSync('src/core/ask/workflow.ts', 'utf8');
    expect(workflow).toContain("withRetryHint('ask_response_unavailable', 'ask model response unavailable')");
    expect(workflow).not.toMatch(/throw new Error\('ask model response unavailable'\)/);
    const crypto = fs.readFileSync('src/lib/billing-crypto.ts', 'utf8');
    expect(crypto).not.toMatch(/new Error\(`rpc http \$\{res\.status\}`\)/);
    expect(crypto.match(/withRetryHint\('rpc_http_error', `rpc http \$\{res\.status\}`\)/g)?.length).toBe(2);
  });

  it('carries the re-invocation on the sanitized /ask error payload', () => {
    const provider = sanitizeAskError(new Error('OpenAI-compatible provider returned 503'));
    expect(provider.code).toBe('model_provider_failed');
    expect(provider.retry).toBe(retryInvocation('model_provider_failed'));
    const other = sanitizeAskError(new Error('something else'));
    expect(other.message).toBe('something else');
    expect(other.retry).toBe(retryInvocation('ask_failed'));
  });

  it('returns the re-invocation to a caller when the Solana RPC stays down', async () => {
    const rpc = createHttpSolanaRpc('http://rpc.invalid', {
      fetchImpl: (async () => new Response('', { status: 503 })) as typeof fetch,
      sleep: async () => {},
    });
    const failure = await rpc.getTransaction('sig').catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/^rpc http 503 Retry: /);
  });
});
