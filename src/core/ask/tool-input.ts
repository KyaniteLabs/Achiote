// Dependent-tool input normalization + latest-correction + research record normalization.
// Split mechanically from ask-engine.ts (card t_81c865bb, L4#13); bodies verbatim.

import type {AskHistoryItem} from '../../lib/ask-provider.js';
import {inferUserLocationFromMessage as inferUserLocation} from '../../lib/user-location.js';
import type {CollectedFoodMemory, DishResearchPlan} from '../../lib/types.js';
import {
  inferSafetyConstraints,
  buildGroundedSearchQuery,
  sanitizeGroundedSearchQuery,
  isLatestCorrectionMessage,
  buildCorrectedMemoryText,
  buildAccumulatedMemoryText,
  isRecord
} from '../../lib/ask-memory-correction.js';
import {escapeRegExp} from '../../lib/food-memory-text.js';
import {sanitizeMinimumCueFallbackBlock} from '../../lib/ask-guardrails.js';
import {sourceBackedDossierFacts, sourceBackedSearchFacts} from './receipts.js';
import {hasUsableCollectedMemory, hasUsableDossier, hasUsableResearchPlan} from './tool-exec.js';
import {shouldPreserveModelProvidedResearchFacts} from './cue-flow.js';

export function normalizeDependentToolInput(toolName: string, input: unknown, userMessage: string, toolPayloads: Record<string, unknown>, history?: AskHistoryItem[]): unknown {
  const record = isRecord(input) ? input : {};
  const collectedMemory = hasUsableCollectedMemory(toolPayloads.collect_food_memory)
    ? toolPayloads.collect_food_memory
    : undefined;
  const researchPlan = hasUsableResearchPlan(toolPayloads.plan_dish_research)
    ? toolPayloads.plan_dish_research
    : undefined;

  if (toolName === 'collect_food_memory') {
    const rawMemoryText = typeof record.memoryText === 'string' && record.memoryText.trim()
      ? record.memoryText
      : userMessage;
    const memoryText = isLatestCorrectionMessage(userMessage)
      ? buildCorrectedMemoryText(rawMemoryText, userMessage, history)
      : buildAccumulatedMemoryText(rawMemoryText, history);
    const normalizedRecord: Record<string, unknown> = { ...record, memoryText };
    delete normalizedRecord.knownRegion;
    delete normalizedRecord.knownLanguage;
    const userLocation = inferUserLocation(userMessage);
    if (userLocation) {
      normalizedRecord.userLocation = userLocation;
    } else {
      delete normalizedRecord.userLocation;
    }
    return normalizedRecord;
  }
  if (toolName === 'build_research_record') {
    return normalizeResearchRecordInput(record, toolPayloads);
  }
  if (toolName === 'plan_dish_research' && collectedMemory) {
    return { ...record, memory: collectedMemory };
  }
  if (toolName === 'resolve_dish_name' && collectedMemory) {
    const normalized: Record<string, unknown> = { ...record, memory: collectedMemory };
    const researchedFacts = sourceBackedSearchFacts(toolPayloads);
    if (researchedFacts.length > 0) {
      normalized.researchedFacts = researchedFacts;
    } else if (!shouldPreserveModelProvidedResearchFacts(collectedMemory as CollectedFoodMemory, userMessage)) {
      delete normalized.researchedFacts;
    }
    return normalized;
  }
  if (toolName === 'build_reconstruction_dossier') {
    const normalized: Record<string, unknown> = {
      ...record,
      ...(collectedMemory ? { memory: collectedMemory } : {}),
      ...(researchPlan ? { researchPlan } : {}),
    };
    const researchedFacts = sourceBackedDossierFacts(toolPayloads);
    if (researchedFacts.length > 0) {
      normalized.researchedFacts = researchedFacts;
    } else if (!shouldPreserveModelProvidedResearchFacts(collectedMemory as CollectedFoodMemory | undefined, userMessage)) {
      delete normalized.researchedFacts;
    }
    if (sourceBackedSearchFacts(toolPayloads).length === 0
      && !shouldPreserveModelProvidedResearchFacts(collectedMemory as CollectedFoodMemory | undefined, userMessage)) {
      delete normalized.inferredFacts;
    }
    return normalized;
  }
  if (toolName === 'search_web'
    && record.purpose === 'local_sourcing'
    && typeof record.query === 'string'
    && record.query.trim()) {
    return { ...record, query: sanitizeGroundedSearchQuery(record.query) };
  }
  if (toolName === 'search_web' && collectedMemory) {
    return { ...record, query: buildGroundedSearchQuery(collectedMemory, toolPayloads.resolve_dish_name) };
  }
  if (toolName === 'generate_minimum_viable_nostalgia' && !hasUsableDossier(record.dossier) && toolPayloads.build_reconstruction_dossier) {
    const memory = toolPayloads.collect_food_memory as CollectedFoodMemory | undefined;
    return {
      ...record,
      dossier: toolPayloads.build_reconstruction_dossier,
      ...(typeof record.userLocation === 'string' || !memory?.userLocation ? {} : { userLocation: memory.userLocation }),
      ...(Array.isArray(record.constraints) ? {} : { constraints: inferSafetyConstraints(userMessage) }),
    };
  }
  if (toolName === 'generate_minimum_viable_nostalgia' && !Array.isArray(record.constraints)) {
    return { ...record, constraints: inferSafetyConstraints(userMessage) };
  }
  return input;
}

export function contradictsLatestCorrection(text: string, userMessage: string): boolean {
  if (!isLatestCorrectionMessage(userMessage)) return false;
  const contradictedDescriptors = latestCorrectionContradictedDescriptors(userMessage);
  return contradictedDescriptors.some((descriptor) => new RegExp(`\\b${descriptor}\\b`, 'i').test(text));
}

export function latestCorrectionContradictedDescriptors(userMessage: string): string[] {
  return ['milky', 'creamy', 'cream', 'milk', 'milk-forward', 'thick', 'warm', 'hot', 'sweet']
    .filter((descriptor) => {
      const negatedDescriptor = new RegExp(`\\b(?:not|no|wasn['’]?t|was\\s+not|isn['’]?t|is\\s+not)\\s+(?:\\w+\\s+){0,4}${descriptor}\\b`, 'i');
      return negatedDescriptor.test(userMessage) || /\b(?:remembered\s+wrong|correction)\b/i.test(userMessage);
    });
}

export function sanitizeLatestCorrectionResponse(text: string, userMessage: string): string {
  const contradictedDescriptors = latestCorrectionContradictedDescriptors(userMessage);
  if (contradictedDescriptors.length === 0) return text;
  const contradictedPattern = new RegExp(`\\b(?:${contradictedDescriptors.map(escapeRegExp).join('|')})\\b`, 'i');
  return text
    .split('\n')
    .filter((line) => !contradictedPattern.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function buildLatestCorrectionAlignedResponse(text: string, userMessage: string, toolPayloads: Record<string, unknown>): string {
  const sanitized = sanitizeLatestCorrectionResponse(text, userMessage);
  if (!latestCorrectionNeedsMechanismFallback(sanitized, userMessage)) return sanitized;

  const memory = toolPayloads.collect_food_memory as CollectedFoodMemory | undefined;
  const localLine = memory?.userLocation
    ? `\n\nUse ordinary grocery or pantry items near ${memory.userLocation}; do not buy the exact suspected dish for this first test.`
    : '';
  return sanitizeMinimumCueFallbackBlock([
    'Minimum viable corrected-memory cue',
    '',
    'First-pass verification bite: a tiny amount of a safe neutral carrier plus one tiny corrected sensory cue from the latest message.',
    '',
    'Keep it to one sip, smell, or bite that tests only the corrected aroma, acid, texture, temperature, or mouthfeel.',
    'Do not buy the exact suspected dish yet; this is only the first check.',
    '',
    'Why this is minimum: The latest correction is the highest-trust evidence, so the first cue should test that corrected mechanism before reusing older assumptions.',
    localLine.trim(),
    'If it works, next ask: Ask which corrected detail hit first: smell, texture, acid, fat, starch, temperature, or serving ritual.',
  ].filter((line) => line.length > 0).join('\n'));
}

export function latestCorrectionNeedsMechanismFallback(text: string, userMessage: string): boolean {
  if (!isLatestCorrectionMessage(userMessage)) return false;
  if (text.length < 80 || !/\bminimum viable|first[-\s]?pass verification bite\b/i.test(text)) return true;
  if (/\b(?:soup|broth|stew)\b/i.test(userMessage) && /\b(?:beverage-memory|carbonation|foamy|iced|over ice|exact drink)\b/i.test(text)) {
    return true;
  }
  return false;
}

export function normalizeResearchRecordInput(record: Record<string, unknown>, toolPayloads: Record<string, unknown>): unknown {
  const researchPlan = toolPayloads.plan_dish_research as DishResearchPlan | undefined;
  const searchResult = toolPayloads.search_web as { query?: string; results?: unknown[] } | undefined;
  const topHypothesis = researchPlan?.hypotheses?.[0]?.name;
  const sources = Array.isArray(record.sources) ? record.sources : searchResult?.results;

  return {
    ...record,
    dishName: typeof record.dishName === 'string' ? record.dishName : topHypothesis ?? 'unknown food memory',
    query: typeof record.query === 'string' ? record.query : searchResult?.query ?? researchPlan?.searchQueries?.[0] ?? 'unknown food memory research',
    sources: Array.isArray(sources) ? sources.map(normalizeResearchSource) : [],
  };
}

export function normalizeResearchSource(source: unknown): Record<string, unknown> {
  const record = isRecord(source) ? source : {};
  const title = typeof record.title === 'string' && record.title.trim() ? record.title : 'Untitled source';
  const url = typeof record.url === 'string'
    ? record.url
    : typeof record.link === 'string'
      ? record.link
      : '';
  const extractedFacts = Array.isArray(record.extractedFacts)
    ? record.extractedFacts.filter((fact): fact is string => typeof fact === 'string' && fact.trim().length > 0)
    : typeof record.snippet === 'string' && record.snippet.trim()
      ? [record.snippet.replace(/[\u2014\u2013]/g, ', ')]
      : [];

  return {
    title,
    url,
    sourceType: normalizeSourceType(record.sourceType, title, url),
    accessedAt: typeof record.accessedAt === 'string' && record.accessedAt.trim() ? record.accessedAt : new Date().toISOString(),
    reliability: normalizeConfidence(record.reliability),
    author: typeof record.author === 'string' ? record.author : undefined,
    extractedFacts,
  };
}

export function normalizeSourceType(value: unknown, title: string, url: string): string {
  const normalized = typeof value === 'string' ? value.toLowerCase().replace(/[-_\s]+/g, '_') : '';
  if (['recipe', 'video', 'article', 'book', 'oral_history', 'market', 'other'].includes(normalized)) return normalized;
  const combined = `${title} ${url}`.toLowerCase();
  if (combined.includes('youtube') || combined.includes('video')) return 'video';
  if (combined.includes('recipe')) return 'recipe';
  if (combined.includes('market') || combined.includes('shop') || combined.includes('store')) return 'market';
  return 'article';
}

export function normalizeConfidence(value: unknown): 'High' | 'Medium' | 'Low' {
  return value === 'High' || value === 'Medium' || value === 'Low' ? value : 'Medium';
}
