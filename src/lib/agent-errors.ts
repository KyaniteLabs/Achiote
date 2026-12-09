/**
 * kinocut errors.py::retry_message equivalent (card t_81c865bb, L4#24).
 *
 * Every error an agent can see (the /v1/ask SSE `error` event, an HTTP 4xx/5xx JSON body, a thrown
 * Error that a route echoes back) carries the exact call to make again. Keys are the stable error
 * codes the API emits; a code must name the request to repeat, when, and what to change if the
 * repeat fails too.
 */
export type AgentErrorCode =
  | 'ask_response_unavailable'
  | 'model_provider_failed'
  | 'ask_failed'
  | 'rate_limited'
  | 'rpc_http_error'
  | 'rpc_unavailable';

const RETRY_INVOCATION: Record<AgentErrorCode, string> = {
  ask_response_unavailable:
    'Retry: POST the same JSON body to /v1/ask again, or call the `ask` MCP tool with the same message. '
    + 'If it fails 3 times in a row, retry with a shorter message and no images.',
  model_provider_failed:
    'Retry: re-send the same /v1/ask request with backoff (wait 2 s, then 4 s, then 8 s; 3 attempts). '
    + 'If every attempt fails, ask support to check provider configuration.',
  ask_failed:
    'Retry: re-send the same /v1/ask request once. If this exact error returns again it is deterministic; '
    + 'report it to support with the message above.',
  rate_limited:
    'Retry: re-send the same request at the time in the X-RateLimit-Reset response header (epoch seconds), '
    + 'or with an API key that has quota left.',
  rpc_http_error:
    'Retry: wait a few seconds and POST the same JSON body to this route again. If the same status returns '
    + '3 times, the Solana RPC endpoint is down or rate-limiting; set ACHIOTE_CRYPTO_RPC_URL to another '
    + 'endpoint and retry.',
  rpc_unavailable:
    'Retry: wait a few seconds and POST the same JSON body to this route again. If the RPC stays '
    + 'unreachable, set ACHIOTE_CRYPTO_RPC_URL to another endpoint and retry.',
};

/** The concrete re-invocation string for a stable error code. */
export function retryInvocation(code: AgentErrorCode): string {
  return RETRY_INVOCATION[code];
}

/** `detail` followed by its re-invocation string, for Error messages a route echoes to the caller. */
export function withRetryHint(code: AgentErrorCode, detail: string): string {
  return `${detail} ${RETRY_INVOCATION[code]}`;
}
