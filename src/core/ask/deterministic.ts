// Available-tool configuration + deterministic planned tool chain + initial provider-failure recovery.
// Split mechanically from ask-engine.ts (card t_81c865bb, L4#13); bodies verbatim.

import type {AskHistoryItem, AskModelResponse, AskSession} from '../../lib/ask-provider.js';
import {buildAskCaseFile, formatAskCaseFileForModel} from '../../lib/ask-case-file.js';
import type {CollectedFoodMemory, DishResearchPlan} from '../../lib/types.js';
import {anthropicTools as TOOLS} from '../../tools/tool-registry.js';
import {inferSafetyConstraints, buildGroundedSearchQuery} from '../../lib/ask-memory-correction.js';
import {
  KNOWN_TOOL_NAMES,
  shouldClarifyBroadUncertainMemory,
  shouldClarifySparseUnanchoredMemory,
  buildClarificationOnlyResponse,
  isExplicitMinimumTestRequest
} from '../../lib/ask-guardrails.js';
import {hasSensorySignal} from '../../lib/ask-response-builder.js';
import {AskRunContext, DISABLE_SEARCH_WEB, DoneSender, SseSender, TOOLS_BY_NAME} from './context.js';
import {maybeSendMemoryReceipt, sourceBackedDossierFacts} from './receipts.js';
import {executeAndStreamTool} from './tool-exec.js';
import {createWithTimeout} from './provider.js';
import {maybeSendForcedMinimumCue} from './cue-flow.js';
import {
  maybeRunMissingResearchPlan,
  maybeRunOriginalSubstitutionBasisCue,
  maybeRunPlannedSourcing,
  maybeRunPlannedSubstitutions,
  maybeSendSubstitutionBasisResponse
} from './stages.js';

export function configureAvailableAskTools(
  askSession: AskSession,
  toolPayloads: Record<string, unknown>,
  calledTools: Set<string>,
): void {
  const toolNames = nextAskToolNames(toolPayloads, calledTools);
  askSession.setAvailableTools(toolNames.map((name) => TOOLS_BY_NAME.get(name)).filter((tool): tool is typeof TOOLS[number] => Boolean(tool)));
}

export function nextAskToolNames(toolPayloads: Record<string, unknown>, calledTools: Set<string>): string[] {
  const plan = toolPayloads.plan_tool_workflow as { workflowSteps?: Array<{ tool?: unknown }>; needsSubstitutions?: boolean } | undefined;
  const plannedToolNames = (plan?.workflowSteps ?? [])
    .map((step) => step.tool)
    .filter((tool): tool is string => typeof tool === 'string' && KNOWN_TOOL_NAMES.has(tool) && tool !== 'plan_tool_workflow' && !(DISABLE_SEARCH_WEB && tool === 'search_web'));

  if (plannedToolNames.length === 0) return calledTools.has('collect_food_memory') ? [] : ['collect_food_memory'];
  if (!calledTools.has('collect_food_memory') && plannedToolNames.includes('collect_food_memory')) return ['collect_food_memory'];

  const remaining = plannedToolNames.filter((name) => !calledTools.has(name));
  // Show up to 3 remaining tools so the model can progress naturally through the workflow
  return [...new Set(remaining)].slice(0, 3);
}

export async function runDeterministicPlannedToolChain({
  ctx,
  userMessage,
  history,
  askSession,
  toolPayloads,
  calledTools,
  send,
}: {
  ctx: AskRunContext;
  userMessage: string;
  history?: AskHistoryItem[];
  askSession: AskSession;
  toolPayloads: Record<string, unknown>;
  calledTools: Set<string>;
  send: SseSender;
}): Promise<AskModelResponse | null> {
  const plannedToolNames = deterministicPlannedToolNames(toolPayloads, calledTools);
  if (plannedToolNames.length === 0) return null;
  const safetyConstraints = deterministicSafetyConstraints(userMessage, toolPayloads);
  if (safetyConstraints.length > 0) {
    send('status', { stage: 'deterministic_tool_chain_fallback', reason: 'safety_constraints' });
    return null;
  }

  send('status', { stage: 'deterministic_tool_chain', tools: plannedToolNames });
  let executedTool = false;
  let searchCallCount = 0;
  const maxSearchCalls = deterministicMaxSearchCalls(toolPayloads);

  for (const toolName of plannedToolNames) {
    if (calledTools.has(toolName)) continue;
    if (toolName === 'search_web') {
      if (DISABLE_SEARCH_WEB || maxSearchCalls <= 0 || searchCallCount >= maxSearchCalls) continue;
    }
    if (toolName === 'find_sensory_substitutes' || toolName === 'source_ingredients') continue;
    if (toolName === 'generate_minimum_viable_nostalgia' && shouldStopBeforeDeterministicCue(userMessage, toolPayloads)) break;

    send('status', { stage: 'calling_tools', tools: [toolName], deterministic: true });
    await executeAndStreamTool(
      ctx,
      toolName,
      deterministicPlannedToolInput(toolName, userMessage, toolPayloads),
      userMessage,
      send,
      calledTools,
      toolPayloads,
      history,
    );
    executedTool = true;
    if (toolName === 'search_web') searchCallCount++;
    if (toolName === 'generate_minimum_viable_nostalgia') {
      await maybeRunPlannedSubstitutions({ ctx, userMessage, toolPayloads, calledTools, send });
      await maybeRunPlannedSourcing({ ctx, userMessage, toolPayloads, calledTools, send });
    }
  }

  if (!executedTool || !calledTools.has('collect_food_memory')) return null;

  askSession.compactForSynthesis(formatAskCaseFileForModel(buildAskCaseFile({
    userMessage,
    history,
    toolPayloads,
    calledTools: [...calledTools],
  })));
  send('status', { stage: 'case_file_compacted', deterministic: true });
  send('status', { stage: 'thinking', deterministic: true });

  try {
    return await createWithTimeout(askSession, ctx.finalSynthesisMaxTokens, ctx.finalSynthesisTimeoutMs);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    ctx.logger.warn(`[ask] deterministic planned synthesis unavailable, using guard chain continuation: ${detail}`);
    return { textBlocks: [], toolCalls: [], providerMessage: null };
  }
}

export function deterministicPlannedToolNames(toolPayloads: Record<string, unknown>, calledTools: Set<string>): string[] {
  const plan = toolPayloads.plan_tool_workflow as { workflowSteps?: Array<{ tool?: unknown }> } | undefined;
  const planned = (plan?.workflowSteps ?? [])
    .map((step) => step.tool)
    .filter((tool): tool is string => typeof tool === 'string' && KNOWN_TOOL_NAMES.has(tool) && tool !== 'plan_tool_workflow');
  if (planned.length === 0) return calledTools.has('collect_food_memory') ? [] : ['collect_food_memory'];
  return [...new Set(planned.filter((tool) => !calledTools.has(tool)))];
}

export function deterministicMaxSearchCalls(toolPayloads: Record<string, unknown>): number {
  const plan = toolPayloads.plan_tool_workflow as { maxSearchCalls?: number } | undefined;
  return typeof plan?.maxSearchCalls === 'number' ? plan.maxSearchCalls : 1;
}

export function deterministicSafetyConstraints(userMessage: string, toolPayloads: Record<string, unknown>): string[] {
  const workflowPlan = toolPayloads.plan_tool_workflow as { detectedRestrictions?: unknown[] } | undefined;
  const planRestrictions = (workflowPlan?.detectedRestrictions ?? [])
    .filter((restriction): restriction is string => typeof restriction === 'string' && restriction.trim().length > 0);
  return [...new Set([...inferSafetyConstraints(userMessage), ...planRestrictions])];
}

export function shouldStopBeforeDeterministicCue(userMessage: string, toolPayloads: Record<string, unknown>): boolean {
  const workflowPlan = toolPayloads.plan_tool_workflow as { detectedRestrictions?: unknown[]; needsSubstitutions?: boolean } | undefined;
  if (deterministicSafetyConstraints(userMessage, toolPayloads).length > 0) return true;
  if ((workflowPlan?.detectedRestrictions?.length ?? 0) > 0 && !workflowPlan?.needsSubstitutions) return true;
  if (isExplicitUnnamedMemory(userMessage)) return true;
  if (isExplicitMinimumTestRequest(userMessage)) {
    return !hasSensorySignal(userMessage, toolPayloads.collect_food_memory)
      && !hasStableDeterministicCueAnchor(toolPayloads);
  }
  return shouldClarifyBroadUncertainMemory(userMessage, toolPayloads)
    || shouldClarifySparseUnanchoredMemory(userMessage, toolPayloads);
}

export function isExplicitUnnamedMemory(userMessage: string): boolean {
  return /\b(?:never knew the name|never learned the name|do not know the name|don['’]?t know the name|did not know the name|didn['’]?t know the name|no name|unnamed)\b/i.test(userMessage);
}

export function hasStableDeterministicCueAnchor(toolPayloads: Record<string, unknown>): boolean {
  const memory = toolPayloads.collect_food_memory as CollectedFoodMemory | undefined;
  const researchPlan = toolPayloads.plan_dish_research as DishResearchPlan | undefined;
  return Boolean(
    memory?.extractedClues?.possibleDishNames?.some((name) => name.trim())
    || memory?.extractedClues?.culturalOrRegionalHints?.some((hint) => hint.trim())
    || researchPlan?.hypotheses?.some((hypothesis) => hypothesis.name?.trim()),
  );
}

export function deterministicPlannedToolInput(
  toolName: string,
  userMessage: string,
  toolPayloads: Record<string, unknown>,
): unknown {
  const memory = toolPayloads.collect_food_memory as CollectedFoodMemory | undefined;
  const researchPlan = toolPayloads.plan_dish_research as DishResearchPlan | undefined;
  if (toolName === 'collect_food_memory') return { memoryText: userMessage };
  if (toolName === 'plan_dish_research') return { memory };
  if (toolName === 'resolve_dish_name') {
    return {
      input: deterministicResolveInput(memory, researchPlan, userMessage),
      ...(memory ? { memory } : {}),
    };
  }
  if (toolName === 'search_web') {
    return { query: memory ? buildGroundedSearchQuery(memory, toolPayloads.resolve_dish_name) : userMessage };
  }
  if (toolName === 'build_reconstruction_dossier') {
    return {
      memory,
      researchPlan,
      researchedFacts: sourceBackedDossierFacts(toolPayloads),
    };
  }
  if (toolName === 'generate_minimum_viable_nostalgia') {
    return {
      dossier: toolPayloads.build_reconstruction_dossier,
      ...(memory?.userLocation ? { userLocation: memory.userLocation } : {}),
      constraints: inferSafetyConstraints(userMessage),
      maxEffortMinutes: 10,
    };
  }
  return {};
}

export function deterministicResolveInput(
  memory: CollectedFoodMemory | undefined,
  researchPlan: DishResearchPlan | undefined,
  userMessage: string,
): string {
  const hypothesisName = researchPlan?.hypotheses?.find((hypothesis) => hypothesis.name?.trim())?.name;
  if (hypothesisName) return hypothesisName;
  const possibleName = memory?.extractedClues?.possibleDishNames?.find((name) => name.trim());
  if (possibleName) return possibleName;
  return userMessage.slice(0, 200);
}

export async function recoverFromInitialProviderFailure({
  ctx,
  userMessage,
  toolPayloads,
  calledTools,
  send,
  finish,
  guarded,
  reason = 'provider_context_limit',
}: {
  ctx: AskRunContext;
  userMessage: string;
  toolPayloads: Record<string, unknown>;
  calledTools: Set<string>;
  send: SseSender;
  finish: DoneSender;
  guarded: string;
  reason?: string;
}): Promise<boolean> {
  send('status', { stage: 'deterministic_recovery', reason });

  if (!calledTools.has('collect_food_memory')) {
    send('status', { stage: 'calling_tools', tools: ['collect_food_memory'], deterministic: true });
    await executeAndStreamTool(ctx, 'collect_food_memory', { memoryText: userMessage }, userMessage, send, calledTools, toolPayloads);
  }

  await maybeRunMissingResearchPlan({ ctx, userMessage, toolPayloads, calledTools, send });
  await maybeRunOriginalSubstitutionBasisCue({ ctx, userMessage, toolPayloads, calledTools, send });
  await maybeRunPlannedSubstitutions({ ctx, userMessage, toolPayloads, calledTools, send });
  await maybeRunPlannedSourcing({ ctx, userMessage, toolPayloads, calledTools, send });

  if (maybeSendSubstitutionBasisResponse({ userMessage, toolPayloads, calledTools, send, finish })) {
    return true;
  }

  if (await maybeSendForcedMinimumCue({ ctx, userMessage, toolPayloads, calledTools, send, finish })) {
    return true;
  }

  const responseText = buildClarificationOnlyResponse(toolPayloads, userMessage);
  send('text', responseText);
  maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
  finish({ guarded });
  return true;
}
