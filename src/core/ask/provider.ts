// Provider failure classification, recovery logging, error sanitization, timeouts.
// Split mechanically from ask-engine.ts (card t_81c865bb, L4#13); bodies verbatim.

import {retryInvocation} from '../../lib/agent-errors.js';
import type {AskModelResponse, AskSession} from '../../lib/ask-provider.js';
import {AskRunContext} from './context.js';

export async function createWithTimeout(
  askSession: AskSession,
  maxTokens: number,
  timeoutMs: number,
): Promise<AskModelResponse> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      askSession.create(maxTokens),
      new Promise<AskModelResponse>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(`final synthesis timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export function isProviderContextLimitError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  if (/\bn_keep\b[\s\S]{0,80}\bn_ctx\b/i.test(message)) return true;
  return /\b(?:context size|context length|maximum context|token limit|too many tokens)\b/i.test(message)
    && /\b(?:exceeded|limit|too large|too many)\b/i.test(message);
}

export function isRecoverableAskProviderFailure(ctx: AskRunContext, err: unknown): boolean {
  if (isProviderContextLimitError(err)) return true;
  const message = err instanceof Error ? err.message : String(err);
  if (isDownstreamProviderWrappedFailure(message)) return true;
  if (/\b(?:401|402|403|api[_ -]?key|invalid key|authorization|bearer|token|credential|secret|moderation|flagged|insufficient credits)\b/i.test(message)) {
    return false;
  }

  if (/\b(?:Failed to parse tool arguments|no assistant message|finish_reason: length|fetch failed|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|AbortError|timed out)\b/i.test(message)) {
    return true;
  }

  if (ctx.providerRuntime.providerKind === 'openai') {
    return /\bOpenAI-compatible provider returned (?:400|404|408|429|5\d\d)\b/i.test(message)
      || /\b(?:No endpoints found that support tool use|unsupported.*tool|tool use|provider returned error|model provider failed|rate limit)\b/i.test(message);
  }

  return /\b(?:429|5\d\d|rate limit|overloaded|temporarily unavailable|timeout|model provider failed)\b/i.test(message);
}

export function isDownstreamProviderWrappedFailure(message: string): boolean {
  return /\bProvider returned error\b/i.test(message)
    && /\b(?:metadata|provider_name|is_byok|googleapis\.com|temporarily rate-limited upstream|google\.rpc\.ErrorInfo)\b/i.test(message);
}

export function providerRecoveryLogSummary(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const statusMatch = message.match(/\b(?:returned|status)\s+(\d{3})\b/i) ?? message.match(/\b(4\d\d|5\d\d)\b/);
  if (statusMatch?.[1]) return `status=${statusMatch[1]}`;
  if (isProviderContextLimitError(err)) return 'context_limit';
  if (/\brate limit|429\b/i.test(message)) return 'rate_limited';
  if (/\btool use|tools?\b/i.test(message)) return 'tool_capability';
  if (/\bFailed to parse tool arguments\b/i.test(message)) return 'malformed_tool_arguments';
  if (/\btimeout|timed out|AbortError\b/i.test(message)) return 'timeout';
  return 'provider_unavailable';
}

export function sanitizeAskError(err: unknown): { message: string; code?: string; retry: string } {
  const message = err instanceof Error ? err.message : String(err);
  if (isModelProviderErrorMessage(message)) {
    return {
      message: 'The model provider failed while processing this request. Try again shortly, or ask support to check provider configuration.',
      code: 'model_provider_failed',
      retry: retryInvocation('model_provider_failed'),
    };
  }
  return { message: message || 'Unknown error', retry: retryInvocation('ask_failed') };
}

export function isModelProviderErrorMessage(message: string): boolean {
  return /\b(?:OpenAI-compatible provider|Anthropic|model provider|provider returned|finish_reason|fetch failed|ECONNREFUSED|ETIMEDOUT|ENOTFOUND)\b/i.test(message)
    || /\b(?:api[_ -]?key|authorization|bearer|token|credential|secret)\b/i.test(message)
    || /\b(?:sk|ach|ak|whsec)_[A-Za-z0-9_-]{8,}\b/.test(message);
}
