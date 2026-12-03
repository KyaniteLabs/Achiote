// Event sinks, engine deps, consent, per-call run context, engine-owned configuration.
// Split mechanically from ask-engine.ts (card t_81c865bb, L4#13); bodies verbatim.

import type {AskHistoryItem, AskImage} from '../../lib/ask-provider.js';
import type {ProviderRuntime} from '../../lib/provider-runtime.js';
import type {Logger} from '../logger.js';
import type {CacheInitStatus} from '../../lib/cache-path.js';
import type {QualitySignalReport} from '../../lib/quality-signals.js';
import {anthropicTools as TOOLS, type AchioteToolExecutionContext} from '../../tools/tool-registry.js';

// ── Event sink ────────────────────────────────────────────────────────────────
// The engine speaks in raw (event, data) pairs. The HTTP surface adapts this to an SSE frame; a CLI
// surface writes to stdout; an MCP surface buffers. `emit` REPLACES the former SSE `send` closure.
export type AskEventSink = (event: string, data: unknown) => void;

export type SseSender = (event: string, data: unknown) => void;
export type DoneSender = (data?: Record<string, unknown>) => void;

export type DataConsent = {
  analytics: boolean;
  qualitySignals: boolean;
  savedMemory: boolean;
  familyConfirmation: boolean;
  publicContribution: boolean;
};

/** Runtime objects the engine needs injected (constructed once by the host surface). */
export type AskEngineDeps = {
  providerRuntime: ProviderRuntime;
  toolContext: AchioteToolExecutionContext;
  qualitySignalReport: QualitySignalReport;
  cacheState: CacheInitStatus;
  deterministicToolChain: boolean;
  finalSynthesisMaxTokens: number;
  finalSynthesisTimeoutMs: number;
  /** Returns true once the downstream stream is closed; mid-loop writes short-circuit when set. */
  streamClosed?: () => boolean;
  /**
   * Structured diagnostics sink. Replaces the engine's former bare `console.log`/`console.warn` writes
   * to stdout. Each surface injects the sink it needs (HTTP: JSON-stderr, CLI: text-stderr, MCP: no-op).
   * Optional; defaults to a JSON-stderr logger so behavior is unchanged when a caller omits it.
   */
  logger?: Logger;
};

export type RunAskWorkflowInput = {
  userMessage: string;
  history?: AskHistoryItem[];
  images: AskImage[];
  consent: DataConsent;
};

// ── Engine-owned configuration ──────────────────────────────────────────────────
// Pure config derived deterministically at load (identical to the values the HTTP layer reads). These
// belong to the engine now; nothing else mutates them.
export const DISABLE_SEARCH_WEB = process.env.ACHIOTE_DISABLE_SEARCH_WEB === 'true';
export const ENABLE_LOCAL_SOURCING_SEARCH = process.env.ACHIOTE_ENABLE_LOCAL_SOURCING_SEARCH === 'true';
export const TOOLS_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));
export const DESCRIPTIVE_HYPHEN_DISH_TOKENS = new Set([
  'aroma',
  'broth',
  'cold',
  'crispy',
  'drink',
  'egg',
  'fat',
  'green',
  'gravy',
  'herb',
  'hot',
  'oily',
  'pale',
  'potato',
  'rice',
  'sauce',
  'savory',
  'sour',
  'spice',
  'starch',
  'sweet',
  'tart',
  'thick',
  'thin',
  'warm',
]);

// ── Per-call run context (constructed fresh at the top of every runAskWorkflow) ────────────────────
// The engine holds NO mutable module-scoped per-call state. Everything an invocation needs is bundled
// into this immutable context object and threaded explicitly into every helper that touches it. This
// is what prevents cross-request state bleed when two ask runs (e.g. an HTTP /ask and an in-process MCP
// reconstruct_food_memory) execute concurrently in the same process.
export type AskRunContext = {
  providerRuntime: ProviderRuntime;
  toolContext: AchioteToolExecutionContext;
  qualitySignalReport: QualitySignalReport;
  cacheState: CacheInitStatus;
  deterministicToolChain: boolean;
  finalSynthesisMaxTokens: number;
  finalSynthesisTimeoutMs: number;
  logger: Logger;
};
