// Tool-result payload shaping and sourcing-location clarification.
// Split mechanically from ask-engine.ts (card t_81c865bb, L4#13); bodies verbatim.

import {inferUserLocationFromMessage as inferUserLocation} from '../../lib/user-location.js';
import type {CollectedFoodMemory} from '../../lib/types.js';
import {inferSafetyConstraints, isRecord} from '../../lib/ask-memory-correction.js';
import {sanitizeMinimumCueFallbackBlock} from '../../lib/ask-guardrails.js';
import {isSubstitutionPlan} from '../../lib/ask-response-builder.js';
import {extractSourcingIngredients} from './stages.js';

export function payloadForModelToolResult(toolName: string, payload: unknown, userMessage: string): unknown {
  if (toolName !== 'collect_food_memory') return payload;
  const constraints = inferSafetyConstraints(userMessage);
  if (constraints.length === 0 || !isRecord(payload)) return payload;
  const extractedClues = isRecord(payload.extractedClues) ? payload.extractedClues : {};
  return {
    ...payload,
    extractionMetadata: undefined,
    extractedClues: {
      possibleDishNames: Array.isArray(extractedClues.possibleDishNames) ? extractedClues.possibleDishNames : [],
      culturalOrRegionalHints: Array.isArray(extractedClues.culturalOrRegionalHints) ? extractedClues.culturalOrRegionalHints : [],
      rememberedIngredients: [],
      sensoryClues: Array.isArray(extractedClues.sensoryClues) ? extractedClues.sensoryClues : [],
      occasions: Array.isArray(extractedClues.occasions) ? extractedClues.occasions : [],
    },
  };
}

export function containsRawToolMarkup(text: string): boolean {
  return /<\/?tool_[a-z_?]+>/i.test(text)
    || /<details\b[\s\S]{0,1200}\btool calls?\b/i.test(text)
    || /\btool calls?\s*\(click to expand\)/i.test(text)
    || /\b(?:tool\s+chain|walk\s+through\s+the\s+tools?|run\s+through\s+the\s+tools?|tool\s+outputs?|reasoning\s+trace)\b/i.test(text)
    || /\*\*(?:collect_food_memory|plan_dish_research|resolve_dish_name|search_web|build_reconstruction_dossier|generate_minimum_viable_nostalgia|source_ingredients|find_sensory_substitutes)\*\*/i.test(text);
}

export function shouldReplaceWithSourcingGuidance(text: string, calledTools: Set<string>, toolPayloads: Record<string, unknown>): boolean {
  if (!calledTools.has('source_ingredients')) return false;
  if (!/\bWhere to buy\b/i.test(text)) return true;
  const localSourcingSearch = toolPayloads.local_sourcing_search as { results?: unknown[] } | undefined;
  if ((localSourcingSearch?.results?.length ?? 0) > 0 && !/\b(?:Local search leads|candidate stores|not proof of current stock)\b/i.test(text)) {
    return true;
  }
  return /\b(?:let me|I'll|I will|I can|I'd love to)\s+(?:research|find|track|look up|source)\b/i.test(text);
}

export function shouldAskForSourcingLocation(userMessage: string, toolPayloads: Record<string, unknown>, calledTools: Set<string>): boolean {
  if (calledTools.has('source_ingredients')) return false;
  const plan = toolPayloads.plan_tool_workflow as { needsSourcing?: boolean } | undefined;
  if (plan?.needsSourcing !== true) return false;
  const memory = toolPayloads.collect_food_memory as CollectedFoodMemory | undefined;
  return !memory?.userLocation && !inferUserLocation(userMessage);
}

export function buildSourcingLocationClarificationResponse(toolPayloads: Record<string, unknown>, userMessage: string): string {
  const ingredients = extractSourcingIngredients(userMessage, toolPayloads.collect_food_memory).slice(0, 5);
  const targetLine = ingredients.length > 0
    ? `I have ${ingredients.join(', ')} as sourcing targets.`
    : 'I can help source the remembered ingredients once the target is clear.';
  const substitutionLine = isSubstitutionPlan(toolPayloads)
    ? 'If you also need substitutes, I will match them by sensory role after you give the shopping location.'
    : '';

  return sanitizeMinimumCueFallbackBlock([
    'Where should I source this from?',
    targetLine,
    'I need your current city, metro area, or country before I name markets or area-specific substitutes.',
    'Reply with a location like "Des Moines, Iowa" and whether online ordering is okay.',
    substitutionLine,
  ].filter((line) => line.length > 0).join('\n'));
}
