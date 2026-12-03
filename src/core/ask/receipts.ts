// Memory receipt + researched-facts derivation + completion recording.
// Split mechanically from ask-engine.ts (card t_81c865bb, L4#13); bodies verbatim.

import {buildMemoryReceipt} from '../../lib/memory-receipt.js';
import {buildAskQualitySignal, inferAskCacheOutcome, recordQualitySignal} from '../../lib/quality-signals.js';
import {
  filterMemoryResearchFacts,
  filterMemoryResearchSearchResults,
  buildMemoryRelevanceContext
} from '../../lib/research-evidence-filter.js';
import type {CollectedFoodMemory, DishResearchPlan, MinimumViableNostalgiaCue} from '../../lib/types.js';
import {outputSchemas} from '../../tools/tool-registry.js';
import {isRecord} from '../../lib/ask-memory-correction.js';
import {AskRunContext, DataConsent, SseSender} from './context.js';

export function recordAskCompletion(ctx: AskRunContext, toolPayloads: Record<string, unknown>, calledTools: Set<string>, donePayload: Record<string, unknown>, consent: DataConsent): void {
  if (!consent.qualitySignals) return;
  const guarded = typeof donePayload.guarded === 'string' ? donePayload.guarded : 'none';
  recordQualitySignal(ctx.qualitySignalReport, buildAskQualitySignal({
    toolPayloads,
    calledTools: [...calledTools],
    guarded,
    cache: inferAskCacheOutcome({
      toolPayloads,
      calledTools: [...calledTools],
      cacheAvailable: ctx.cacheState.cache !== null,
      cacheFallbackUsed: ctx.cacheState.fallbackUsed,
    }),
  }));
}

export function maybeSendMemoryReceipt(input: {
  toolPayloads: Record<string, unknown>;
  assistantText: string;
  send: SseSender;
}): void {
  const parsedMemory = outputSchemas.collect_food_memory.safeParse(input.toolPayloads.collect_food_memory);
  if (!parsedMemory.success) return;
  const parsedResearchPlan = outputSchemas.plan_dish_research.safeParse(input.toolPayloads.plan_dish_research);
  const parsedCue = outputSchemas.generate_minimum_viable_nostalgia.safeParse(input.toolPayloads.generate_minimum_viable_nostalgia);
  const researchedFacts = deriveResearchedFactsForReceipt(input.toolPayloads);
  if (!parsedCue.success && researchedFacts.length === 0) return;
  input.send('receipt', buildMemoryReceipt({
    memory: parsedMemory.data as CollectedFoodMemory,
    researchPlan: parsedResearchPlan.success ? parsedResearchPlan.data as DishResearchPlan : undefined,
    cue: parsedCue.success ? parsedCue.data as MinimumViableNostalgiaCue : undefined,
    assistantText: input.assistantText,
    researchedFacts,
  }));
}

/** Extract a compact set of sourced facts from search_web and resolve_dish_name payloads. */
export function deriveResearchedFactsForReceipt(toolPayloads: Record<string, unknown>): string[] {
  const facts: string[] = [];
  const relevance = buildMemoryRelevanceContext(toolPayloads.collect_food_memory);

  // search_web: reference for confidence boosting
  const searched = toolPayloads.search_web as
    | { results?: Array<{ title?: string; snippet?: string }> }
    | undefined;

  // resolve_dish_name: emit canonical name + region when a real match was found
  const resolved = toolPayloads.resolve_dish_name as
    | { dishName?: string; canonicalName?: string; region?: string; confidence?: string; aliases?: string[]; matchType?: string }
    | undefined;
  const sourcing = toolPayloads.source_ingredients as
    | { ingredients?: string[]; location?: string; regionalData?: { region?: string; ethnicCorridors?: unknown; majorStores?: unknown } }
    | undefined;
  // Surface a real dish match (valid name + known matchType). A Low-confidence match is promoted to
  // Medium when search_web produced results (research backed the identity up), and is otherwise left
  // unsurfaced. The promotion gates on the *match*, not on confidence: the old `hasResolvedDishEvidence`
  // guard already excluded Low, which made the Low->Medium branch below unreachable dead code.
  if (hasResolvedDishMatch(resolved)) {
    const hasResearchProduct = (searched?.results?.length ?? 0) > 0;
    const effectiveConfidence = (resolved.confidence === 'Low' && hasResearchProduct) ? 'Medium' : resolved.confidence;
    if (effectiveConfidence !== 'Low') {
      const userRegionHint = (toolPayloads.collect_food_memory as { extractedClues?: { culturalOrRegionalHints?: string[] } } | undefined)?.extractedClues?.culturalOrRegionalHints?.find((h) => Boolean(h));
      const displayRegion = (resolved.region && !/^unknown$/i.test(resolved.region)) ? resolved.region : (userRegionHint ?? 'unknown');
      facts.push(`Dish resolved: "${resolved.canonicalName}" (confidence: ${effectiveConfidence ?? 'unknown'}, region: ${displayRegion})`);
      const aliases = (resolved.aliases ?? []).filter(Boolean).slice(0, 3);
      if (aliases.length) facts.push(`Also known as: ${aliases.join(', ')}`);
    }
  }

  const sourcedIngredients = (sourcing?.ingredients ?? []).filter((ingredient) => typeof ingredient === 'string' && ingredient.trim().length > 0);
  if (sourcedIngredients.length > 0) {
    facts.push(`Sourcing guide: ${sourcedIngredients.slice(0, 5).join(', ')} near ${sourcing?.location?.trim() || 'the requested area'}`);
    if (sourcing?.regionalData?.region) {
      facts.push(`Static regional availability matched: ${sourcing.regionalData.region}`);
    }
    const localHints = [
      ...flattenReceiptSourcingHints(sourcing?.regionalData?.majorStores),
      ...flattenReceiptSourcingHints(sourcing?.regionalData?.ethnicCorridors),
    ].slice(0, 3);
    if (localHints.length > 0) facts.push(`Starting points: ${localHints.join(', ')}`);
  }

  // search_web: emit only source-like cultural/cooking snippets, never shopping noise
  // or flavor-contradicting results (e.g. a savory dish for a remembered dessert).
  for (const result of filterMemoryResearchSearchResults(searched?.results ?? [], relevance).slice(0, 3)) {
    if (result.snippet?.trim()) facts.push(result.snippet.trim().replace(/[\u2014\u2013]/g, ', '));
  }

  return filterMemoryResearchFacts(facts, relevance);
}

export function sourceBackedSearchFacts(toolPayloads: Record<string, unknown>): string[] {
  const searchResults = toolPayloads.search_web as
    | { results?: Array<{ title?: string; snippet?: string }> }
    | undefined;
  return filterMemoryResearchSearchResults(
    searchResults?.results ?? [],
    buildMemoryRelevanceContext(toolPayloads.collect_food_memory),
  )
    .filter((r) => r.snippet?.trim())
    .map((r) => `${r.title}: ${r.snippet}`)
    .slice(0, 5);
}

export function hasUsableSearchEvidence(toolPayloads: Record<string, unknown>): boolean {
  const searchResults = toolPayloads.search_web as
    | { results?: Array<{ title?: string; snippet?: string }> }
    | undefined;
  return filterMemoryResearchSearchResults(searchResults?.results ?? []).length > 0;
}

export function sourceBackedDossierFacts(toolPayloads: Record<string, unknown>): string[] {
  const facts = [...sourceBackedSearchFacts(toolPayloads)];
  const resolved = toolPayloads.resolve_dish_name as
    | { canonicalName?: string; region?: string; confidence?: string; matchType?: string }
    | undefined;
  if (hasResolvedDishEvidence(resolved)) {
    facts.unshift(`Dish resolved: "${resolved.canonicalName}" (confidence: ${resolved.confidence ?? 'unknown'}, region: ${resolved.region ?? 'unknown'})`);
  }
  return [...new Set(facts)].slice(0, 5);
}

/** A real dish match: a valid canonical name plus a non-"unknown" matchType, at any confidence tier. */
export function hasResolvedDishMatch<T extends { canonicalName?: string; matchType?: string }>(
  resolved: T | undefined,
): resolved is T & { canonicalName: string } {
  return Boolean(
    resolved?.canonicalName
    && !/^Unknown$/i.test(resolved.canonicalName)
    && resolved.matchType !== 'unknown',
  );
}

/** A confident dish match: a real match whose own confidence is not Low. */
export function hasResolvedDishEvidence<T extends { canonicalName?: string; matchType?: string; confidence?: string }>(
  resolved: T | undefined,
): resolved is T & { canonicalName: string } {
  return hasResolvedDishMatch(resolved) && resolved.confidence !== 'Low';
}

export function flattenReceiptSourcingHints(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((entry) => {
      if (typeof entry === 'string' && entry.trim()) return [entry.trim()];
      if (!isRecord(entry)) return [];
      const name = typeof entry.name === 'string' ? entry.name.trim() : '';
      const city = typeof entry.city === 'string' ? entry.city.trim() : '';
      return name ? [city ? `${name} in ${city}` : name] : [];
    });
  }
  if (!isRecord(value)) return [];
  return Object.values(value)
    .flatMap((entry) => Array.isArray(entry) ? entry : [])
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}
