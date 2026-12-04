// Workflow stages: research plan, substitution basis, substitutions, sourcing.
// Split mechanically from ask-engine.ts (card t_81c865bb, L4#13); bodies verbatim.

import {inferUserLocationFromMessage as inferUserLocation} from '../../lib/user-location.js';
import type {CollectedFoodMemory, DishResearchPlan, ReconstructionDossier} from '../../lib/types.js';
import {sanitizeGroundedSearchQuery} from '../../lib/ask-memory-correction.js';
import {
  hasSubstitutionBasisReady,
  isSubstitutionPlan,
  buildSubstitutionBasisResponse,
  extractSubstitutionTargets
} from '../../lib/ask-response-builder.js';
import {AskRunContext, DISABLE_SEARCH_WEB, DoneSender, ENABLE_LOCAL_SOURCING_SEARCH, SseSender} from './context.js';
import {maybeSendMemoryReceipt} from './receipts.js';
import {executeAndStreamTool} from './tool-exec.js';

export async function maybeRunMissingResearchPlan({
  ctx,
  userMessage,
  toolPayloads,
  calledTools,
  send,
}: {
  ctx: AskRunContext;
  userMessage: string;
  toolPayloads: Record<string, unknown>;
  calledTools: Set<string>;
  send: SseSender;
}): Promise<void> {
  const memory = toolPayloads.collect_food_memory as CollectedFoodMemory | undefined;
  if (!memory || calledTools.has('plan_dish_research')) return;
  send('status', { stage: 'calling_tools', tools: ['plan_dish_research'], deterministic: true });
  await executeAndStreamTool(ctx, 'plan_dish_research', { memory }, userMessage, send, calledTools, toolPayloads);
}

export async function maybeRunOriginalSubstitutionBasisCue({
  ctx,
  userMessage,
  toolPayloads,
  calledTools,
  send,
}: {
  ctx: AskRunContext;
  userMessage: string;
  toolPayloads: Record<string, unknown>;
  calledTools: Set<string>;
  send: SseSender;
}): Promise<void> {
  if (!isSubstitutionPlan(toolPayloads) || calledTools.has('generate_minimum_viable_nostalgia')) return;

  const memory = toolPayloads.collect_food_memory as CollectedFoodMemory | undefined;
  const researchPlan = toolPayloads.plan_dish_research as DishResearchPlan | undefined;
  if (!memory || !researchPlan) return;

  let dossier = toolPayloads.build_reconstruction_dossier as ReconstructionDossier | undefined;
  if (!dossier) {
    send('status', { stage: 'calling_tools', tools: ['build_reconstruction_dossier'], deterministic: true, reason: 'substitution_original_basis' });
    dossier = await executeAndStreamTool(ctx, 'build_reconstruction_dossier', {
      memory,
      researchPlan,
      inferredFacts: [
        'This is the original nostalgia basis before any dietary substitutions are applied.',
      ],
    }, userMessage, send, calledTools, toolPayloads) as ReconstructionDossier;
  }

  send('status', { stage: 'calling_tools', tools: ['generate_minimum_viable_nostalgia'], deterministic: true, reason: 'substitution_original_basis' });
  await executeAndStreamTool(ctx, 'generate_minimum_viable_nostalgia', {
    dossier,
    userLocation: memory.userLocation,
    maxEffortMinutes: 10,
  }, userMessage, send, calledTools, toolPayloads);
}

export async function maybeRunPlannedSubstitutions({
  ctx,
  userMessage,
  toolPayloads,
  calledTools,
  send,
}: {
  ctx: AskRunContext;
  userMessage: string;
  toolPayloads: Record<string, unknown>;
  calledTools: Set<string>;
  send: SseSender;
}): Promise<void> {
  const plan = toolPayloads.plan_tool_workflow as { needsSubstitutions?: boolean } | undefined;
  if (!plan?.needsSubstitutions || calledTools.has('find_sensory_substitutes')) return;

  const targets = extractSubstitutionTargets(userMessage, toolPayloads.collect_food_memory);
  if (targets.length === 0) return;

  const memory = toolPayloads.collect_food_memory as CollectedFoodMemory | undefined;
  const location = memory?.userLocation ?? inferUserLocation(userMessage) ?? 'unknown';
  send('status', { stage: 'calling_tools', tools: ['find_sensory_substitutes'], deterministic: true });
  for (const ingredient of targets.slice(0, 5)) {
    await executeAndStreamTool(ctx, 'find_sensory_substitutes', { ingredient, location }, userMessage, send, calledTools, toolPayloads);
  }
}

export async function maybeRunPlannedSourcing({
  ctx,
  userMessage,
  toolPayloads,
  calledTools,
  send,
}: {
  ctx: AskRunContext;
  userMessage: string;
  toolPayloads: Record<string, unknown>;
  calledTools: Set<string>;
  send: SseSender;
}): Promise<void> {
  const plan = toolPayloads.plan_tool_workflow as { workflowSteps?: Array<{ tool?: string }> } | undefined;
  const plannedTools = plan?.workflowSteps?.map((step) => step.tool) ?? [];
  if (!plannedTools.includes('source_ingredients')) return;

  const memory = toolPayloads.collect_food_memory as CollectedFoodMemory | undefined;
  const location = memory?.userLocation ?? inferUserLocation(userMessage);
  const ingredients = extractSourcingIngredients(userMessage, toolPayloads.collect_food_memory);
  if (!location || ingredients.length === 0) return;

  if (!calledTools.has('source_ingredients')) {
    send('status', { stage: 'calling_tools', tools: ['source_ingredients'], deterministic: true });
    await executeAndStreamTool(ctx, 'source_ingredients', { ingredients: ingredients.slice(0, 10), location }, userMessage, send, calledTools, toolPayloads);
  }
  await maybeRunLocalSourcingSearch({ ctx, userMessage, toolPayloads, calledTools, send, ingredients, location });
}

export async function maybeRunLocalSourcingSearch({
  ctx,
  userMessage,
  toolPayloads,
  calledTools,
  send,
  ingredients,
  location,
}: {
  ctx: AskRunContext;
  userMessage: string;
  toolPayloads: Record<string, unknown>;
  calledTools: Set<string>;
  send: SseSender;
  ingredients: string[];
  location: string;
}): Promise<void> {
  if (DISABLE_SEARCH_WEB || toolPayloads.local_sourcing_search) return;
  if (!ENABLE_LOCAL_SOURCING_SEARCH && !isExplicitLocalSourcingSearchRequest(userMessage)) return;
  const plan = toolPayloads.plan_tool_workflow as { maxSearchCalls?: number } | undefined;
  if (typeof plan?.maxSearchCalls === 'number' && plan.maxSearchCalls <= 0) return;
  const query = buildLocalSourcingSearchQuery(ingredients, location);
  if (!query) return;
  send('status', { stage: 'calling_tools', tools: ['search_web'], deterministic: true, reason: 'local_sourcing' });
  await executeAndStreamTool(ctx, 'search_web', { query, purpose: 'local_sourcing' }, userMessage, send, calledTools, toolPayloads);
}

export function isExplicitLocalSourcingSearchRequest(userMessage: string): boolean {
  return /\b(?:where\s+(?:can|could|should)\s+i\s+(?:buy|find|get|source)|where\s+to\s+(?:buy|find|get|source)|near\s+me|nearby|local\s+(?:store|market|grocery|shop|source|supplier)|grocery\s+(?:store|market)|source\s+(?:ingredients?|this)|buy\s+(?:ingredients?|it)|find\s+(?:ingredients?|it))\b/i.test(userMessage);
}

export function buildLocalSourcingSearchQuery(ingredients: string[], location: string): string {
  const ingredientQuery = ingredients
    .map((ingredient) => ingredient.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(' ');
  if (!ingredientQuery || !location.trim()) return '';
  const specialtyTerms = /\b(?:chilhuacle|chile|chiles|mole|masa|maiz|maize|achiote|annatto|epazote|quesillo|oaxac)/i.test(ingredientQuery)
    ? 'Mexican Oaxacan grocery dried chiles spice shop'
    : 'specialty grocery market store shop';
  return sanitizeGroundedSearchQuery(`${ingredientQuery} ${location.trim()} ${specialtyTerms}`);
}

export function extractSourcingIngredients(userMessage: string, collectedMemory: unknown): string[] {
  const memory = collectedMemory as CollectedFoodMemory | undefined;
  const remembered = memory?.extractedClues?.rememberedIngredients ?? [];
  return [...new Set([
    ...remembered,
    ...extractSubstitutionTargets(userMessage, collectedMemory),
  ].map((ingredient) => ingredient.trim()).filter(Boolean))];
}

export function maybeSendSubstitutionBasisResponse({
  userMessage,
  toolPayloads,
  calledTools,
  send,
  finish,
}: {
  userMessage: string;
  toolPayloads: Record<string, unknown>;
  calledTools: Set<string>;
  send: SseSender;
  finish: DoneSender;
}): boolean {
  if (!hasSubstitutionBasisReady(toolPayloads, calledTools)) return false;
  const responseText = buildSubstitutionBasisResponse(toolPayloads, userMessage);
  send('text', responseText);
  maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
  finish({ guarded: 'substitution_basis_deterministic_completion' });
  return true;
}

export function shouldReplaceWithSubstitutionBasisResponse(text: string, toolPayloads: Record<string, unknown>, calledTools: Set<string>): boolean {
  if (!hasSubstitutionBasisReady(toolPayloads, calledTools)) return false;
  const plan = toolPayloads.plan_tool_workflow as { workflowSteps?: Array<{ tool?: string }> } | undefined;
  const needsSourcing = (plan?.workflowSteps ?? []).some((step) => step.tool === 'source_ingredients');
  const hasFirstCue = /\b(?:what to test first|minimum viable|first[-\s]?pass|first tiny check)\b/i.test(text);
  const hasSubstitutes = /\bSubstitutes to try\b/i.test(text);
  const hasSourcing = /\bWhere to (?:buy|find)\b/i.test(text);
  return !(hasFirstCue && hasSubstitutes && (!needsSourcing || hasSourcing));
}
