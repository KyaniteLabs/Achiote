/**
 * Transport-neutral /ask orchestration engine.
 *
 * Extracted verbatim from http-server.ts handleAsk (the SSE `send` closure is replaced by an injected
 * `emit` sink). This module is free of HTTP, auth, billing, and SSE-frame specifics so the CLI (stdout
 * sink) and MCP (buffering sink) surfaces can drive the same orchestration. The emitted event NAMES,
 * ORDER, and DATA are byte-identical to the original HTTP path — see
 * tests/ask-orchestration-characterization.test.ts.
 *
 * The engine is split by workflow stage under src/core/ask/ (card t_81c865bb, L4#13). This module is
 * the stable public surface: the entry point, the receipt helper and the engine's types. HTTP
 * (http-server.ts), the CLI and MCP surfaces import from here; nothing outside src/core/ask/
 * imports the stage modules directly (tests/ask-engine-boundaries.test.ts).
 */
export { runAskWorkflow } from './ask/workflow.js';
export { deriveResearchedFactsForReceipt } from './ask/receipts.js';
export type {
  AskEventSink,
  DataConsent,
  AskEngineDeps,
  RunAskWorkflowInput,
} from './ask/context.js';
