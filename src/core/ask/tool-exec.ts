// Tool output validation + streamed tool execution + payload normalization.
// Split mechanically from ask-engine.ts (card t_81c865bb, L4#13); bodies verbatim.

import type {AskHistoryItem} from '../../lib/ask-provider.js';
import {filterMemoryResearchSearchResults, buildMemoryRelevanceContext} from '../../lib/research-evidence-filter.js';
import {executeToolDefinition, outputSchemas} from '../../tools/tool-registry.js';
import {isRecord} from '../../lib/ask-memory-correction.js';
import {AskRunContext, SseSender} from './context.js';
import {normalizeDependentToolInput} from './tool-input.js';

export function validateToolOutput(toolName: string, result: unknown): void {
  const schema = outputSchemas[toolName];
  if (!schema) return;
  const parsed = schema.safeParse(result);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`[validation] ${toolName} output schema mismatch: ${issues}`);
  }
}

export async function executeAndStreamTool(
  ctx: AskRunContext,
  toolName: string,
  input: unknown,
  userMessage: string,
  send: SseSender,
  calledTools: Set<string>,
  toolPayloads: Record<string, unknown>,
  history?: AskHistoryItem[],
): Promise<unknown> {
  if (toolName === 'generate_minimum_viable_nostalgia' && shouldBuildMissingDossier(input, toolPayloads)) {
    const searchResults = toolPayloads.search_web as { results?: Array<{ title?: string; snippet?: string }> } | undefined;
    const researchedFacts = filterMemoryResearchSearchResults(
      searchResults?.results ?? [],
      buildMemoryRelevanceContext(toolPayloads.collect_food_memory),
    )
      .filter((r) => r.snippet)
      .map((r) => `${r.title}: ${r.snippet}`)
      .slice(0, 5);
    await executeAndStreamTool(ctx, 'build_reconstruction_dossier', {
      memory: toolPayloads.collect_food_memory,
      researchPlan: toolPayloads.plan_dish_research,
      researchedFacts,
      inferredFacts: [
        'The model requested a minimum viable cue before building a dossier, so the server built the evidence boundary from available research.',
      ],
    }, userMessage, send, calledTools, toolPayloads, history);
  }
  const normalizedInput = normalizeDependentToolInput(toolName, input, userMessage, toolPayloads, history);
  send('tool_call', { name: toolName, input: normalizedInput });
  const result = await executeToolDefinition(toolName, normalizedInput, ctx.toolContext);
  const payload = normalizeAskToolPayload(toolName, normalizedInput, result.payload);
  validateToolOutput(toolName, payload);
  calledTools.add(toolName);
  const payloadKey = toolName === 'search_web'
    && isRecord(normalizedInput)
    && normalizedInput.purpose === 'local_sourcing'
    ? 'local_sourcing_search'
    : toolName;
  toolPayloads[payloadKey] = payload;
  if (toolName === 'find_sensory_substitutes') {
    const existing = Array.isArray(toolPayloads.find_sensory_substitutes_all)
      ? toolPayloads.find_sensory_substitutes_all
      : [];
    toolPayloads.find_sensory_substitutes_all = [...existing, result.payload];
  }
  send('tool_result', { name: toolName, result: payload });
  return payload;
}

export function normalizeAskToolPayload(toolName: string, input: unknown, payload: unknown): unknown {
  if (toolName !== 'search_web' || !isRecord(payload)) return payload;
  if (isRecord(input) && input.purpose === 'local_sourcing') return payload;
  const rawResults = Array.isArray(payload.results)
    ? payload.results.filter((result): result is { title?: string; link?: string; snippet?: string } => isRecord(result))
    : [];
  const filteredResults = filterMemoryResearchSearchResults(rawResults)
    .map((result) => ({
      title: typeof result.title === 'string' ? result.title : '',
      link: typeof result.link === 'string' ? result.link : '',
      snippet: typeof result.snippet === 'string' ? result.snippet : '',
    }));
  return { ...payload, results: filteredResults };
}

export function shouldBuildMissingDossier(toolInput: unknown, toolPayloads: Record<string, unknown>): boolean {
  const record = isRecord(toolInput) ? toolInput : {};
  return !hasUsableDossier(record.dossier)
    && !toolPayloads.build_reconstruction_dossier
    && Boolean(toolPayloads.collect_food_memory)
    && Boolean(toolPayloads.plan_dish_research);
}

export function hasUsableDossier(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const ledger = value.evidenceLedger;
  if (!isRecord(ledger)) return false;
  return Array.isArray(ledger.userSaid) && ledger.userSaid.some((entry) => typeof entry === 'string' && entry.trim().length > 0);
}

export function hasUsableCollectedMemory(value: unknown): boolean {
  return outputSchemas.collect_food_memory.safeParse(value).success;
}

export function hasUsableResearchPlan(value: unknown): boolean {
  return outputSchemas.plan_dish_research.safeParse(value).success;
}
