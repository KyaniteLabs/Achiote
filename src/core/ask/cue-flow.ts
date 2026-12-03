// Minimum-cue forcing + premature-candidate + clarification flows.
// Split mechanically from ask-engine.ts (card t_81c865bb, L4#13); bodies verbatim.

import {filterMemoryResearchSearchResults, buildMemoryRelevanceContext} from '../../lib/research-evidence-filter.js';
import type {
  CollectedFoodMemory,
  DishResearchPlan,
  MinimumViableNostalgiaCue,
  ReconstructionDossier
} from '../../lib/types.js';
import {inferSafetyConstraints} from '../../lib/ask-memory-correction.js';
import {
  containsConcreteFoodCue,
  containsOverconfidentIdentityClaim,
  shouldClarifyBroadUncertainMemory,
  shouldClarifySparseUnanchoredMemory,
  isExplicitMinimumTestRequest
} from '../../lib/ask-guardrails.js';
import {
  hasSensorySignal,
  buildEvidenceBoundedMinimumCueResponse,
  buildResearchGroundedForcedCueResponse
} from '../../lib/ask-response-builder.js';
import {AskRunContext, DoneSender, SseSender} from './context.js';
import {hasUsableSearchEvidence, maybeSendMemoryReceipt} from './receipts.js';
import {executeAndStreamTool} from './tool-exec.js';
import {isExplicitUnnamedMemory} from './deterministic.js';

export async function maybeSendForcedMinimumCue({
  ctx,
  userMessage,
  toolPayloads,
  calledTools,
  send,
  finish,
}: {
  ctx: AskRunContext;
  userMessage: string;
  toolPayloads: Record<string, unknown>;
  calledTools: Set<string>;
  send: SseSender;
  finish: DoneSender;
}): Promise<boolean> {
  if (calledTools.has('generate_minimum_viable_nostalgia')) return false;
  if (!shouldForceMinimumCue(userMessage, toolPayloads, calledTools)) return false;

  const memory = toolPayloads.collect_food_memory as CollectedFoodMemory | undefined;
  const researchPlan = toolPayloads.plan_dish_research as DishResearchPlan | undefined;
  if (!memory || !researchPlan) return false;

  ctx.logger.warn('[ask] forcing minimum viable cue after explicit test request stalled before cue tool');
  send('status', { stage: 'calling_tools', tools: ['build_reconstruction_dossier', 'generate_minimum_viable_nostalgia'], guarded: 'explicit_minimum_cue_fallback' });

  let dossier = toolPayloads.build_reconstruction_dossier as ReconstructionDossier | undefined;
  if (!dossier) {
    const searchResults = toolPayloads.search_web as { results?: Array<{ title?: string; snippet?: string }> } | undefined;
    const researchedFacts = filterMemoryResearchSearchResults(
      searchResults?.results ?? [],
      buildMemoryRelevanceContext(memory),
    )
      .filter((r) => r.snippet)
      .map((r) => `${r.title}: ${r.snippet}`)
      .slice(0, 5);
    dossier = await executeAndStreamTool(ctx, 'build_reconstruction_dossier', {
      memory,
      researchPlan,
      researchedFacts,
      inferredFacts: [
        'The model stalled before building a dossier, so the server assembled the evidence boundary from available research.',
      ],
    }, userMessage, send, calledTools, toolPayloads) as ReconstructionDossier;
  }

  const cue = await executeAndStreamTool(ctx, 'generate_minimum_viable_nostalgia', {
    dossier,
    userLocation: memory.userLocation,
    constraints: inferSafetyConstraints(userMessage),
    maxEffortMinutes: 10,
  }, userMessage, send, calledTools, toolPayloads) as MinimumViableNostalgiaCue;

  const responseText = hasUsableSearchEvidence(toolPayloads)
    ? buildResearchGroundedForcedCueResponse(toolPayloads, userMessage)
    : buildEvidenceBoundedMinimumCueResponse(toolPayloads, userMessage);
  send('text', responseText);
  maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
  finish({ guarded: 'explicit_minimum_cue_fallback' });
  return true;
}

export async function maybeSendPrematureCandidateMinimumCue({
  ctx,
  userMessage,
  toolPayloads,
  calledTools,
  send,
  finish,
}: {
  ctx: AskRunContext;
  userMessage: string;
  toolPayloads: Record<string, unknown>;
  calledTools: Set<string>;
  send: SseSender;
  finish: DoneSender;
}): Promise<boolean> {
  if (calledTools.has('generate_minimum_viable_nostalgia')) return false;
  if (!shouldForceMinimumCueAfterPrematureCandidate(userMessage, toolPayloads)) return false;

  const memory = toolPayloads.collect_food_memory as CollectedFoodMemory | undefined;
  const researchPlan = toolPayloads.plan_dish_research as DishResearchPlan | undefined;
  if (!memory || !researchPlan) return false;

  ctx.logger.warn('[ask] converting premature candidate list into deterministic minimum cue');
  send('status', { stage: 'calling_tools', tools: ['build_reconstruction_dossier', 'generate_minimum_viable_nostalgia'], guarded: 'premature_candidate_minimum_cue' });

  let dossier = toolPayloads.build_reconstruction_dossier as ReconstructionDossier | undefined;
  if (!dossier) {
    dossier = await executeAndStreamTool(ctx, 'build_reconstruction_dossier', {
      memory,
      researchPlan,
      inferredFacts: [
        'The model produced candidate speculation before the minimum cue, so the server preserved the sensory anchors and withheld identity claims.',
      ],
    }, userMessage, send, calledTools, toolPayloads) as ReconstructionDossier;
  }

  await executeAndStreamTool(ctx, 'generate_minimum_viable_nostalgia', {
    dossier,
    userLocation: memory.userLocation,
    constraints: inferSafetyConstraints(userMessage),
    maxEffortMinutes: 10,
  }, userMessage, send, calledTools, toolPayloads);

  const responseText = buildEvidenceBoundedMinimumCueResponse(toolPayloads, userMessage);
  send('text', responseText);
  maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
  finish({ guarded: 'premature_candidate_minimum_cue' });
  return true;
}

export function shouldForceMinimumCueAfterPrematureCandidate(userMessage: string, toolPayloads: Record<string, unknown>): boolean {
  const memory = toolPayloads.collect_food_memory as CollectedFoodMemory | undefined;
  const researchPlan = toolPayloads.plan_dish_research as DishResearchPlan | undefined;
  if (!memory || !researchPlan) return false;
  if (isExplicitUnnamedMemory(userMessage)) return false;
  if (shouldClarifyBroadUncertainMemory(userMessage, toolPayloads)) return false;

  const clues = memory.extractedClues;
  return hasSensorySignal(userMessage, memory)
    || (clues.rememberedIngredients?.length ?? 0) > 0
    || (clues.cookingMethods?.length ?? 0) > 0
    || (clues.possibleDishNames?.length ?? 0) > 0
    || (clues.culturalOrRegionalHints?.length ?? 0) > 0;
}

export function shouldForceMinimumCue(userMessage: string, toolPayloads: Record<string, unknown>, calledTools: Set<string>): boolean {
  if (!toolPayloads.collect_food_memory || !toolPayloads.plan_dish_research) return false;
  const memory = toolPayloads.collect_food_memory as CollectedFoodMemory | undefined;
  if (isExplicitUnnamedMemory(userMessage)) {
    const hasRegionAnchor = Boolean(memory?.userLocation)
      || (memory?.extractedClues?.culturalOrRegionalHints ?? []).some((hint) => hint.trim().length > 0);
    if (!isExplicitMinimumTestRequest(userMessage) || !hasRegionAnchor) return false;
  }
  if (shouldClarifyBroadUncertainMemory(userMessage, toolPayloads)) return false;
  if (shouldClarifySparseUnanchoredMemory(userMessage, toolPayloads)) return false;

  const workflowPlan = toolPayloads.plan_tool_workflow as { needsSubstitutions?: boolean; workflowSteps?: Array<{ tool?: string }> } | undefined;
  const plannedTools = workflowPlan?.workflowSteps?.map((step) => step.tool) ?? [];
  if (plannedTools.includes('source_ingredients') && !plannedTools.includes('generate_minimum_viable_nostalgia')) return false;
  if (workflowPlan?.needsSubstitutions && calledTools.has('find_sensory_substitutes')) return true;

  // Explicit minimum-cue request, force whenever we have memory + plan + any sensory signal.
  if (isExplicitMinimumTestRequest(userMessage)) {
    return hasSensorySignal(userMessage, toolPayloads.collect_food_memory);
  }

  // Full research pipeline ran but model stalled without calling generate_minimum_viable_nostalgia.
  // Once plan_dish_research + any search-type tool have run we have enough to produce a cue.
  const didSearch = calledTools.has('search_web') || calledTools.has('resolve_dish_name');
  if (didSearch) {
    // Only force when the research produced something usable (a canonical match or result snippets).
    const resolved = toolPayloads.resolve_dish_name as
      | { canonicalName?: string; confidence?: string }
      | undefined;
    const searched = toolPayloads.search_web as { results?: unknown[] } | undefined;
    const hasResearchProduct =
      (resolved?.canonicalName && !/^Unknown$/i.test(resolved.canonicalName)) ||
      (searched?.results?.length ?? 0) > 0 ||
      ((toolPayloads.plan_dish_research as { hypotheses?: unknown[] } | undefined)?.hypotheses?.length ?? 0) > 0;
    if (hasResearchProduct) return true;
  }

  return false;
}

export function shouldClarifyUnresolvedUnnamedMemory(
  userMessage: string,
  toolPayloads: Record<string, unknown>,
  calledTools: Set<string>,
  responseText: string,
): boolean {
  if (!/\b(?:never knew the name|do not know the name|don['’]?t know the name|did not know the name|didn['’]?t know the name|no name|unnamed)\b/i.test(userMessage)) return false;
  const memory = toolPayloads.collect_food_memory as CollectedFoodMemory | undefined;
  const hasNameAnchor = (memory?.extractedClues?.possibleDishNames ?? []).some((name) => name.trim().length > 0);
  const hasRegionAnchor = (memory?.extractedClues?.culturalOrRegionalHints ?? []).some((hint) => hint.trim().length > 0);
  if (calledTools.has('search_web') && hasRegionAnchor) return false;
  const cueBeforeIdentity = containsConcreteFoodCue(responseText)
    || /\b(?:first[-\s]?pass verification bite|first\s+tiny\s+check|tiny\s+check|minimum viable|sensory test|buy one|pan[-\s]?fry|simmer|recipe)\b/i.test(responseText);
  const identityOverclaim = containsOverconfidentIdentityClaim(responseText);
  if (!hasRegionAnchor && (cueBeforeIdentity || identityOverclaim)) return true;

  const resolved = toolPayloads.resolve_dish_name as
    | { confidence?: string; matchType?: string; region?: string; needsClarification?: boolean }
    | undefined;
  const unresolved = !resolved
    || resolved.needsClarification === true
    || resolved.matchType === 'unknown'
    || resolved.confidence === 'Low'
    || !resolved.region
    || /^unknown$/i.test(resolved.region);
  if (!unresolved) return false;

  const questionCount = (responseText.match(/\?/g) ?? []).length;
  return questionCount === 0 || questionCount > 3 || cueBeforeIdentity || identityOverclaim;
}

export function shouldPreserveModelProvidedResearchFacts(memory: CollectedFoodMemory | undefined, userMessage: string): boolean {
  if (!memory) return false;
  const explicitlyUnnamed = /\b(?:never knew the name|do not know the name|don['’]?t know the name|did not know the name|didn['’]?t know the name|no name|unnamed)\b/i.test(userMessage);
  const hasNameAnchor = (memory.extractedClues.possibleDishNames ?? []).some((name) => name.trim().length > 0);
  const hasRegionAnchor = (memory.extractedClues.culturalOrRegionalHints ?? []).some((hint) => hint.trim().length > 0);
  if (explicitlyUnnamed && !hasRegionAnchor) return false;
  return hasNameAnchor || hasRegionAnchor;
}
