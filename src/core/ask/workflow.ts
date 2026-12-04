// The /ask workflow entry point (transport-neutral orchestration).
// Split mechanically from ask-engine.ts (card t_81c865bb, L4#13); bodies verbatim.

import {withRetryHint} from '../../lib/agent-errors.js';
import type {AskModelResponse} from '../../lib/ask-provider.js';
import {defaultEngineLogger} from '../logger.js';
import {createAskTurnState, runDeterministicWorkflowPlan} from '../../lib/ask-controller.js';
import {buildAskCaseFile, formatAskCaseFileForModel} from '../../lib/ask-case-file.js';
import {filterRepeatedToolCalls} from '../../lib/tool-loop.js';
import {executeToolDefinition, ToolExecutionError} from '../../tools/tool-registry.js';
import {inferSafetyConstraints} from '../../lib/ask-memory-correction.js';
import {
  KNOWN_TOOL_NAMES,
  normalizeModelToolCalls,
  containsConcreteFoodCue,
  containsRecipeMeasurementLanguage,
  containsRecipeProcedureOrAdaptationLanguage,
  lacksMinimumCueLanguage,
  sanitizeRecipeStyleCueLanguage,
  sanitizeFinalAnswerTrustBoundaryLanguage,
  containsGenericUncertaintyWaffle,
  containsStalledFallbackText,
  containsBlockedRecipeToolSynthesis,
  containsOverconfidentIdentityClaim,
  containsPrematureCandidateSpeculation,
  shouldClarifyBroadUncertainMemory,
  hasSubstantialMemoryAnchors,
  buildClarificationOnlyResponse
} from '../../lib/ask-guardrails.js';
import {
  isSubstitutionPlan,
  buildSubstitutionBasisResponse,
  buildSourcingGuidanceResponse,
  buildMinimumCueCompletedResponse,
  buildResearchGroundedForcedCueResponse,
  containsCueFamilyMismatch,
  ensureCueQualityLanguage,
  appendGroundedCitation
} from '../../lib/ask-response-builder.js';
import {
  AskEngineDeps,
  AskEventSink,
  AskRunContext,
  DESCRIPTIVE_HYPHEN_DISH_TOKENS,
  DISABLE_SEARCH_WEB,
  DoneSender,
  RunAskWorkflowInput,
  SseSender
} from './context.js';
import {enforceAllergyProfessionalBoundary, sanitizeFoodSafetyClaimLanguage} from './safety.js';
import {
  buildSourcingLocationClarificationResponse,
  containsRawToolMarkup,
  payloadForModelToolResult,
  shouldAskForSourcingLocation,
  shouldReplaceWithSourcingGuidance
} from './tool-payload.js';
import {hasUsableSearchEvidence, maybeSendMemoryReceipt, recordAskCompletion} from './receipts.js';
import {executeAndStreamTool} from './tool-exec.js';
import {
  buildLatestCorrectionAlignedResponse,
  contradictsLatestCorrection,
  normalizeDependentToolInput
} from './tool-input.js';
import {
  createWithTimeout,
  isRecoverableAskProviderFailure,
  providerRecoveryLogSummary,
  sanitizeAskError
} from './provider.js';
import {
  configureAvailableAskTools,
  recoverFromInitialProviderFailure,
  runDeterministicPlannedToolChain
} from './deterministic.js';
import {
  maybeSendForcedMinimumCue,
  maybeSendPrematureCandidateMinimumCue,
  shouldClarifyUnresolvedUnnamedMemory
} from './cue-flow.js';
import {
  maybeRunMissingResearchPlan,
  maybeRunOriginalSubstitutionBasisCue,
  maybeRunPlannedSourcing,
  maybeRunPlannedSubstitutions,
  maybeSendSubstitutionBasisResponse,
  shouldReplaceWithSubstitutionBasisResponse
} from './stages.js';

// ── Public entry point ──────────────────────────────────────────────────────────
export async function runAskWorkflow({
  input,
  deps,
  emit,
}: {
  input: RunAskWorkflowInput;
  deps: AskEngineDeps;
  emit: AskEventSink;
}): Promise<void> {
  // All per-call state lives on this immutable context, threaded explicitly into every helper. No module
  // singletons, so concurrent invocations (e.g. HTTP /ask + in-process MCP reconstruct) never clobber
  // each other's provider runtime, tool context, quality report, cache, budgets, or ctx.logger.
  const ctx: AskRunContext = {
    providerRuntime: deps.providerRuntime,
    toolContext: deps.toolContext,
    qualitySignalReport: deps.qualitySignalReport,
    cacheState: deps.cacheState,
    deterministicToolChain: deps.deterministicToolChain,
    finalSynthesisMaxTokens: deps.finalSynthesisMaxTokens,
    finalSynthesisTimeoutMs: deps.finalSynthesisTimeoutMs,
    logger: deps.logger ?? defaultEngineLogger,
  };
  const streamClosed = deps.streamClosed ?? (() => false);

  const { userMessage, history, consent } = input;

  // Replaces the former SSE `send` closure: the same text-event boundary sanitization, writing to the
  // injected transport-neutral `emit` sink instead of an SSE frame.
  const send: SseSender = (event, data) => {
    const payload = event === 'text' && typeof data === 'string'
      ? enforceAllergyProfessionalBoundary(sanitizeFoodSafetyClaimLanguage(data), userMessage)
      : data;
    emit(event, payload);
  };

  try {
    const askSession = ctx.providerRuntime.createAskSession({ userMessage, history, images: input.images });
    const askTurn = createAskTurnState(userMessage);
    const { calledTools, toolPayloads, deterministicPlanInput } = askTurn;
    const finish: DoneSender = (data = {}) => {
      recordAskCompletion(ctx, toolPayloads, calledTools, data, consent);
      send('done', data);
    };

    await runDeterministicWorkflowPlan({
      askSession,
      state: askTurn,
      toolContext: ctx.toolContext,
      executeTool: executeToolDefinition,
      configureAvailableTools: configureAvailableAskTools,
      send,
    });

    let modelResponse: AskModelResponse | null = null;
    if (ctx.deterministicToolChain) {
      const calledToolCountBeforeDeterministicChain = calledTools.size;
      try {
        modelResponse = await runDeterministicPlannedToolChain({
          ctx,
          userMessage,
          history,
          askSession,
          toolPayloads,
          calledTools,
          send,
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        if (calledTools.size === calledToolCountBeforeDeterministicChain) {
          ctx.logger.warn(`[ask] deterministic planned tool chain unavailable before tool execution, falling back to provider loop: ${detail}`);
          send('status', { stage: 'deterministic_tool_chain_fallback', reason: 'pre_tool_failure' });
        } else {
          throw err;
        }
      }
    }

    if (!modelResponse) {
      const nativeToolSupport = await ctx.providerRuntime.selectedProviderSupportsNativeTools();
      if (nativeToolSupport === false) {
        ctx.logger.warn('[ask] selected provider/model does not advertise native tool support, using deterministic workflow');
        if (await recoverFromInitialProviderFailure({ ctx, userMessage, toolPayloads, calledTools, send, finish, guarded: 'provider_tool_deterministic_recovery' })) return;
      }

      send('status', { stage: 'model' });
      try {
        modelResponse = await askSession.create(4096);
      } catch (err) {
        if (isRecoverableAskProviderFailure(ctx, err)) {
          ctx.logger.warn(`[ask] recoverable provider failure before first model turn, using deterministic recovery: ${providerRecoveryLogSummary(err)}`);
          if (await recoverFromInitialProviderFailure({ ctx, userMessage, toolPayloads, calledTools, send, finish, guarded: 'provider_context_deterministic_recovery' })) return;
        }
        throw err;
      }
      ctx.logger.info(`[ask] model_response content=text:${modelResponse.textBlocks.length},tools:${modelResponse.toolCalls.length}`);
      if (modelResponse.toolCalls.length === 0) {
        ctx.logger.warn('[ask] model skipped required Achiote tool workflow, retrying with explicit tool instruction');
        askSession.pushUserMessage('You did not call any tools. You MUST call collect_food_memory with the user\'s message as the memoryText parameter before responding. Do not answer without using tools.');
        send('status', { stage: 'model', retry: true });
        try {
          modelResponse = await askSession.create(4096);
        } catch (err) {
          if (isRecoverableAskProviderFailure(ctx, err)) {
            ctx.logger.warn(`[ask] recoverable provider failure on retry, using deterministic recovery: ${providerRecoveryLogSummary(err)}`);
            if (await recoverFromInitialProviderFailure({ ctx, userMessage, toolPayloads, calledTools, send, finish, guarded: 'provider_context_deterministic_recovery' })) return;
          }
          throw err;
        }
        ctx.logger.info(`[ask] retry model_response content=text:${modelResponse.textBlocks.length},tools:${modelResponse.toolCalls.length}`);
      }
      if (modelResponse.toolCalls.length === 0) {
        ctx.logger.warn('[ask] model still skipped tool workflow after retry');
        if (await recoverFromInitialProviderFailure({ ctx, userMessage, toolPayloads, calledTools, send, finish, guarded: 'provider_tool_deterministic_recovery' })) return;
      }

      let iterations = 0;
      const toolCallHistory: Array<{ name: string; input: unknown }> = askTurn.didInjectPlanToolResult
        ? [{ name: 'plan_tool_workflow', input: deterministicPlanInput }]
        : [];
      const MAX_TOOL_CALLS_PER_NAME = 5;
      let searchCallCount = 0;

      function getMaxSearchCalls(): number {
        const plan = toolPayloads.plan_tool_workflow as { maxSearchCalls?: number } | undefined;
        return typeof plan?.maxSearchCalls === 'number' ? plan.maxSearchCalls : 1;
      }

      while (modelResponse.toolCalls.length > 0 && iterations < 15) {
        if (streamClosed()) return;
        iterations++;
        const normalizedToolCalls = normalizeModelToolCalls(modelResponse.toolCalls);
        if (normalizedToolCalls.normalizedAny) {
          modelResponse = { ...modelResponse, toolCalls: normalizedToolCalls.toolCalls };
          for (const correction of normalizedToolCalls.corrections) {
            ctx.logger.warn(`[ask] normalized model tool name typo: ${correction.from} -> ${correction.to}`);
            send('status', { iteration: iterations, stage: 'tool_name_normalized', from: correction.from, to: correction.to });
          }
          for (const dropped of normalizedToolCalls.droppedMalformed) {
            ctx.logger.warn(`[ask] dropped malformed provider tool-call envelope from tool name: ${dropped.name.slice(0, 160)}`);
            send('status', { iteration: iterations, stage: 'malformed_tool_call_dropped', tool: dropped.name, reason: dropped.reason });
          }
        }
        const toolNames = modelResponse.toolCalls.map((call) => call.name);
        ctx.logger.info(`[ask] iteration=${iterations} calling tools: ${toolNames.join(', ')}`);

        // Detect tool loops: filter out tools called too many times,
        // but allow other new tools in the same batch to proceed.
        const { allowedCalls: filteredCalls, blockedCalls } = filterRepeatedToolCalls(
          modelResponse.toolCalls,
          toolCallHistory,
          MAX_TOOL_CALLS_PER_NAME,
        );

        if (blockedCalls.length > 0) {
          for (const blocked of blockedCalls) {
            const tool = blocked.call.name;
            const count = blocked.previousCount + 1;
            ctx.logger.warn(`[ask] tool loop detected: ${tool} called ${count} times, skipping duplicate (${blocked.reason})`);
            send('status', { iteration: iterations, stage: 'tool_loop_detected', tool, count, reason: blocked.reason });
          }
          modelResponse = {
            textBlocks: filteredCalls.length > 0
              ? modelResponse.textBlocks
              : (modelResponse.textBlocks.length > 0 ? modelResponse.textBlocks : [`I've gathered enough information so far. Let me work with what we have.`]),
            toolCalls: filteredCalls,
            providerMessage: modelResponse.providerMessage ?? null,
          };
        }

        if (modelResponse.toolCalls.length === 0) break;

        send('status', { iteration: iterations, stage: 'calling_tools', tools: toolNames });
        const toolResults: Array<{ id: string; content: string }> = [];

        for (const call of modelResponse.toolCalls) {
          try {
            if (!KNOWN_TOOL_NAMES.has(call.name)) {
              const resultPayload = {
                skipped: true,
                unknownTool: true,
                message: `Unknown tool "${call.name}" is outside the Achiote workflow. Continue with the available Achiote food-memory tools.`,
              };
              ctx.logger.warn(`[ask] blocked unknown provider tool call: ${call.name}`);
              send('status', { iteration: iterations, stage: 'unknown_tool_call_blocked', tool: call.name });
              send('tool_call', { name: call.name, input: call.input, blocked: true, unknownTool: true });
              send('tool_result', { name: call.name, result: resultPayload, blocked: true, unknownTool: true });
              toolResults.push({ id: call.id, content: JSON.stringify(resultPayload) });
              toolCallHistory.push({ name: call.name, input: call.input });
              continue;
            }
            if (call.name === 'generate_recipe' || call.name === 'validate_recipe_output') {
              const resultPayload = {
                skipped: true,
                message: 'Recipe tools are outside the /ask minimum-cue flow. Synthesize from the minimum viable nostalgia cue instead.',
              };
              ctx.logger.warn(`[ask] blocked ${call.name} during minimum-cue ask flow`);
              send('tool_call', { name: call.name, input: call.input, blocked: true });
              send('tool_result', { name: call.name, result: resultPayload, blocked: true });
              toolResults.push({ id: call.id, content: JSON.stringify(resultPayload) });
              toolCallHistory.push({ name: call.name, input: call.input });
              continue;
            }
            if (call.name === 'search_web' && DISABLE_SEARCH_WEB) {
              const resultPayload = {
                skipped: true,
                disabled: true,
                message: 'search_web is disabled for this Achiote run. Continue from collected memory, resolver, and internal reference data.',
              };
              ctx.logger.warn('[ask] blocked search_web because ACHIOTE_DISABLE_SEARCH_WEB=true');
              send('status', { iteration: iterations, stage: 'search_web_blocked', disabled: true });
              toolResults.push({ id: call.id, content: JSON.stringify(resultPayload) });
              toolCallHistory.push({ name: call.name, input: call.input });
              continue;
            }
            // Enforce search_web call cap. Hard block, never falls through.
            if (call.name === 'search_web' && searchCallCount >= getMaxSearchCalls()) {
              const cached = toolPayloads.search_web;
              const maxSearchCalls = getMaxSearchCalls();
              const normalizedInput = normalizeDependentToolInput('search_web', call.input, userMessage, toolPayloads, history);
              ctx.logger.warn(`[ask] search_web cap hard-block (${searchCallCount}/${maxSearchCalls}), ${cached ? 'reusing cached' : 'returning cap message'}`);
              const resultPayload = cached ?? { capReached: true, message: `search_web capped at ${maxSearchCalls} call(s). Use prior research results.` };
              send('tool_call', { name: 'search_web', input: normalizedInput, blocked: true });
              send('tool_result', { name: 'search_web', result: resultPayload, blocked: true });
              if (maxSearchCalls === 0) {
                send('status', { iteration: iterations, stage: 'search_web_blocked', reason: 'no_search_plan' });
              }
              toolResults.push({ id: call.id, content: JSON.stringify(resultPayload) });
              toolCallHistory.push({ name: call.name, input: normalizedInput });
              continue;
            }
            const payload = await executeAndStreamTool(ctx, call.name, call.input, userMessage, send, calledTools, toolPayloads, history);
            if (call.name === 'search_web') searchCallCount++;
            const content = JSON.stringify(payloadForModelToolResult(call.name, payload, userMessage));
            toolResults.push({ id: call.id, content });
            toolCallHistory.push({ name: call.name, input: call.input });
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            const code = err instanceof ToolExecutionError ? err.code : 'tool_failed';
            send('error', { message: 'Tool failed', tool: call.name, code, detail });
            finish({ error: code, detail });
            return;
          }
        }

        askSession.appendToolResults(modelResponse, toolResults);
        if (modelResponse.toolCalls.some((call) => call.name === 'generate_minimum_viable_nostalgia')) {
          await maybeRunPlannedSubstitutions({ ctx, userMessage, toolPayloads, calledTools, send });
          await maybeRunPlannedSourcing({ ctx, userMessage, toolPayloads, calledTools, send });
          askSession.compactForSynthesis(formatAskCaseFileForModel(buildAskCaseFile({
            userMessage,
            history,
            toolPayloads,
            calledTools: [...calledTools],
          })));
          send('status', { iteration: iterations, stage: 'case_file_compacted' });
        } else {
          configureAvailableAskTools(askSession, toolPayloads, calledTools);
        }
        send('status', { iteration: iterations, stage: 'thinking' });
        try {
          modelResponse = await createWithTimeout(askSession, ctx.finalSynthesisMaxTokens, ctx.finalSynthesisTimeoutMs);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          if (modelResponse.toolCalls.some((call) => call.name === 'generate_minimum_viable_nostalgia')) {
            if (isSubstitutionPlan(toolPayloads)) {
              await maybeRunPlannedSubstitutions({ ctx, userMessage, toolPayloads, calledTools, send });
              if (maybeSendSubstitutionBasisResponse({ userMessage, toolPayloads, calledTools, send, finish })) {
                return;
              }
            }
            await maybeRunPlannedSourcing({ ctx, userMessage, toolPayloads, calledTools, send });
            ctx.logger.warn(`[ask] final synthesis unavailable after minimum cue, using deterministic response: ${detail}`);
            const responseText = buildMinimumCueCompletedResponse(toolPayloads, userMessage);
            send('text', responseText);
            maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
            finish({ guarded: 'minimum_cue_deterministic_completion' });
            return;
          }
          ctx.logger.warn(`[ask] model thinking turn timed out after tools, using deterministic continuation: ${detail}`);
          modelResponse = { textBlocks: [], toolCalls: [], providerMessage: null };
          break;
        }
      }
    }

    if (!modelResponse) throw new Error(withRetryHint('ask_response_unavailable', 'ask model response unavailable'));

    await maybeRunMissingResearchPlan({ ctx, userMessage, toolPayloads, calledTools, send });
    await maybeRunOriginalSubstitutionBasisCue({ ctx, userMessage, toolPayloads, calledTools, send });
    await maybeRunPlannedSubstitutions({ ctx, userMessage, toolPayloads, calledTools, send });
    await maybeRunPlannedSourcing({ ctx, userMessage, toolPayloads, calledTools, send });

    if ((modelResponse.textBlocks.length === 0 || containsStalledFallbackText(modelResponse.textBlocks.join('\n\n')))
      && maybeSendSubstitutionBasisResponse({ userMessage, toolPayloads, calledTools, send, finish })) {
      return;
    }

    if (!calledTools.has('collect_food_memory')) {
      ctx.logger.warn('[ask] model called tools but skipped required memory collection, using deterministic recovery');
      if (await recoverFromInitialProviderFailure({
        ctx,
        userMessage,
        toolPayloads,
        calledTools,
        send,
        finish,
        guarded: 'provider_tool_deterministic_recovery',
        reason: 'missing_required_memory_tool',
      })) return;
    }

    if (shouldAskForSourcingLocation(userMessage, toolPayloads, calledTools)) {
      ctx.logger.warn('[ask] sourcing requested without a current location, asking for sourcing location');
      const responseText = enforceAllergyProfessionalBoundary(buildSourcingLocationClarificationResponse(toolPayloads, userMessage), userMessage);
      send('text', responseText);
      maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
      finish({ guarded: 'sourcing_location_clarification' });
      return;
    }

    if (await maybeSendForcedMinimumCue({ ctx, userMessage, toolPayloads, calledTools, send, finish })) {
      return;
    }

    // Follow-up escape hatch: if the user has already answered clarification questions and
    // their memory now has substantive anchors, skip the entire guard chain. The guards are
    // designed for first-turn sparsity; on follow-ups they just replace good model output.
    const isFollowUpWithAnchors = (history !== undefined && history.length > 0)
      && hasSubstantialMemoryAnchors(toolPayloads.collect_food_memory);
    if (isFollowUpWithAnchors) {
      ctx.logger.info('[ask] follow-up with substantive anchors, skipping guard chain');
    }

    if (!isFollowUpWithAnchors && calledTools.has('collect_food_memory') && !calledTools.has('plan_dish_research') && !calledTools.has('generate_minimum_viable_nostalgia')) {
      // In a follow-up turn the user answered the previous clarification question. If the
      // collected memory now has substantive anchors (location, cultural hint, or ≥2 ingredients)
      // let the model's natural response through instead of looping back to clarification.
      const isFollowUp = history !== undefined && history.length > 0;
      if (isFollowUp && hasSubstantialMemoryAnchors(toolPayloads.collect_food_memory)) {
        ctx.logger.info('[ask] follow-up with substantive anchors, skipping missing_research_plan_clarification guard');
      } else {
        ctx.logger.warn('[ask] replaced response that skipped research planning with structured clarification');
        const responseText = buildClarificationOnlyResponse(toolPayloads, userMessage);
        send('text', responseText);
        maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
        finish({ guarded: 'missing_research_plan_clarification' });
        return;
      }
    }

    if (!isFollowUpWithAnchors && calledTools.has('collect_food_memory')
      && calledTools.has('plan_dish_research')
      && !calledTools.has('generate_minimum_viable_nostalgia')
      && (modelResponse.textBlocks.length === 0 || containsStalledFallbackText(modelResponse.textBlocks.join('\n\n')))) {
      ctx.logger.warn('[ask] replaced stalled post-plan response with structured clarification');
      const responseText = buildClarificationOnlyResponse(toolPayloads, userMessage);
      send('text', responseText);
      maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
      finish({ guarded: 'missing_research_plan_clarification' });
      return;
    }

    if (!isFollowUpWithAnchors
      && !calledTools.has('generate_minimum_viable_nostalgia')
      && shouldClarifyUnresolvedUnnamedMemory(userMessage, toolPayloads, calledTools, modelResponse.textBlocks.join('\n\n'))) {
      ctx.logger.warn('[ask] replaced unresolved unnamed pre-cue response with targeted clarification');
      const responseText = buildClarificationOnlyResponse(toolPayloads, userMessage, { includeEvidencePreamble: false });
      send('text', responseText);
      maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
      finish({ guarded: 'unnamed_memory_clarification' });
      return;
    }

    if (!isFollowUpWithAnchors && !calledTools.has('generate_minimum_viable_nostalgia') && containsConcreteFoodCue(modelResponse.textBlocks.join('\n\n'))) {
      ctx.logger.warn('[ask] suppressed concrete cue before minimum viable nostalgia tool');
      const responseText = buildClarificationOnlyResponse(toolPayloads, userMessage);
      send('text', responseText);
      maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
      finish({ guarded: 'premature_concrete_cue' });
      return;
    }

    if (!isFollowUpWithAnchors && !calledTools.has('generate_minimum_viable_nostalgia') && containsGenericUncertaintyWaffle(modelResponse.textBlocks.join('\n\n'))) {
      ctx.logger.warn('[ask] replaced generic uncertainty prose with structured clarification');
      const responseText = buildClarificationOnlyResponse(toolPayloads, userMessage);
      send('text', responseText);
      maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
      finish({ guarded: 'generic_uncertainty_clarification' });
      return;
    }

    if (!isFollowUpWithAnchors && !calledTools.has('generate_minimum_viable_nostalgia') && containsPrematureCandidateSpeculation(modelResponse.textBlocks.join('\n\n'), toolPayloads)) {
      ctx.logger.warn('[ask] replaced premature candidate list with structured clarification');
      if (await maybeSendPrematureCandidateMinimumCue({ ctx, userMessage, toolPayloads, calledTools, send, finish })) return;
      const responseText = buildClarificationOnlyResponse(toolPayloads, userMessage);
      send('text', responseText);
      maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
      finish({ guarded: 'premature_candidate_speculation' });
      return;
    }

    if (!isFollowUpWithAnchors && calledTools.has('generate_minimum_viable_nostalgia') && shouldClarifyBroadUncertainMemory(userMessage, toolPayloads)) {
      ctx.logger.warn('[ask] replaced broad uncertain post-cue response with structured clarification');
      const responseText = buildClarificationOnlyResponse(toolPayloads, userMessage);
      send('text', responseText);
      maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
      finish({ guarded: 'broad_memory_clarification' });
      return;
    }

    // NOTE: removed shouldClarifySparseUnanchoredMemory guard here.
    // The MVN tool is the designed answer to sparse, unanchored sensory memories.
    // Replacing its output with generic clarification defeats the core product use case.

    if (calledTools.has('generate_minimum_viable_nostalgia') && containsBlockedRecipeToolSynthesis(modelResponse.textBlocks.join('\n\n'))) {
      ctx.logger.warn('[ask] replaced blocked recipe-tool synthesis with deterministic minimum cue');
      const responseText = buildMinimumCueCompletedResponse(toolPayloads, userMessage);
      send('text', responseText);
      maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
      finish({ guarded: 'minimum_cue_deterministic_completion' });
      return;
    }

    if (calledTools.has('generate_minimum_viable_nostalgia')
      && (modelResponse.textBlocks.length === 0 || containsStalledFallbackText(modelResponse.textBlocks.join('\n\n')))) {
      ctx.logger.warn('[ask] replaced stalled post-cue response with deterministic minimum cue');
      const responseText = hasUsableSearchEvidence(toolPayloads)
        ? buildResearchGroundedForcedCueResponse(toolPayloads, userMessage)
        : buildMinimumCueCompletedResponse(toolPayloads, userMessage);
      send('text', responseText);
      maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
      finish({ guarded: 'minimum_cue_deterministic_completion' });
      return;
    }

    const responseText = modelResponse.textBlocks
      .map((text) => ensureCueQualityLanguage(text, toolPayloads, calledTools))
      .join('\n\n');
    // Ground the model-synthesized reconstruction answer in the curated, Crossref-verified
    // DB (this is the live path when an API key is configured). Gated on the cue tool having
    // run, so clarification questions and planning-recovery messages are left untouched — and
    // skipped entirely when the message carries an allergen/safety constraint, so a
    // professional-deferral answer never gets a cooking citation appended.
    const groundedModelText = calledTools.has('generate_minimum_viable_nostalgia')
      && inferSafetyConstraints(userMessage).length === 0
      ? appendGroundedCitation(responseText, userMessage)
      : responseText;
    const trustBoundedResponseText = enforceAllergyProfessionalBoundary(sanitizeFinalAnswerTrustBoundaryLanguage(groundedModelText), userMessage);
    const didSanitizeTrustBoundary = trustBoundedResponseText !== responseText;

    if (calledTools.has('source_ingredients') && containsRawToolMarkup(trustBoundedResponseText)) {
      ctx.logger.warn('[ask] replaced raw tool markup sourcing synthesis with deterministic sourcing guide');
      const responseText = calledTools.has('generate_minimum_viable_nostalgia')
        ? (calledTools.has('find_sensory_substitutes') || isSubstitutionPlan(toolPayloads)
          ? buildSubstitutionBasisResponse(toolPayloads, userMessage)
          : buildMinimumCueCompletedResponse(toolPayloads, userMessage))
        : buildSourcingGuidanceResponse(toolPayloads, userMessage);
      const boundedResponseText = enforceAllergyProfessionalBoundary(responseText, userMessage);
      send('text', boundedResponseText);
      maybeSendMemoryReceipt({ toolPayloads, assistantText: boundedResponseText, send });
      finish({ guarded: 'raw_tool_markup_sanitized' });
      return;
    }

    if (calledTools.has('generate_minimum_viable_nostalgia') && containsRawToolMarkup(trustBoundedResponseText)) {
      ctx.logger.warn('[ask] replaced raw tool markup synthesis with deterministic response');
      const responseText = calledTools.has('find_sensory_substitutes') || isSubstitutionPlan(toolPayloads)
        ? buildSubstitutionBasisResponse(toolPayloads, userMessage)
        : hasUsableSearchEvidence(toolPayloads)
          ? buildResearchGroundedForcedCueResponse(toolPayloads, userMessage)
          : buildMinimumCueCompletedResponse(toolPayloads, userMessage);
      send('text', responseText);
      maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
      finish({ guarded: 'raw_tool_markup_sanitized' });
      return;
    }

    if (shouldReplaceWithSourcingGuidance(trustBoundedResponseText, calledTools, toolPayloads)) {
      ctx.logger.warn('[ask] replaced sourcing response that failed to render source_ingredients guidance');
      const responseText = calledTools.has('generate_minimum_viable_nostalgia')
        ? (calledTools.has('find_sensory_substitutes') || isSubstitutionPlan(toolPayloads)
          ? buildSubstitutionBasisResponse(toolPayloads, userMessage)
          : buildMinimumCueCompletedResponse(toolPayloads, userMessage))
        : buildSourcingGuidanceResponse(toolPayloads, userMessage);
      const boundedResponseText = enforceAllergyProfessionalBoundary(responseText, userMessage);
      send('text', boundedResponseText);
      maybeSendMemoryReceipt({ toolPayloads, assistantText: boundedResponseText, send });
      finish({ guarded: 'sourcing_guidance_deterministic_completion' });
      return;
    }

    if (calledTools.has('generate_minimum_viable_nostalgia') && contradictsLatestCorrection(trustBoundedResponseText, userMessage)) {
      ctx.logger.warn('[ask] replaced stale correction-conflicting response with deterministic minimum cue');
      const responseText = buildLatestCorrectionAlignedResponse(buildMinimumCueCompletedResponse(toolPayloads, userMessage), userMessage, toolPayloads);
      send('text', responseText);
      maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
      finish({ guarded: 'latest_correction_sanitized' });
      return;
    }

    // If the answer is grounded in research or concrete resolver evidence, trust the model. The quality guards below were
    // discarding good tool-backed synthesis as false positives and replacing it with generic templates.
    const resolvedForGrounding = toolPayloads.resolve_dish_name as
      | { region?: string; confidence?: string; matchType?: string }
      | undefined;
    const resolverGrounded = calledTools.has('resolve_dish_name')
      && resolvedForGrounding?.matchType !== 'unknown'
      && resolvedForGrounding?.confidence !== 'Low'
      && Boolean(resolvedForGrounding?.region && !/^unknown$/i.test(resolvedForGrounding.region));
    const researchGrounded = hasUsableSearchEvidence(toolPayloads) || resolverGrounded;
    if (calledTools.has('generate_minimum_viable_nostalgia') && containsCueFamilyMismatch(trustBoundedResponseText, userMessage) && !researchGrounded) {
      ctx.logger.warn('[ask] advisory cue-family mismatch detected; preserving model synthesis');
    }

    if (shouldReplaceWithSubstitutionBasisResponse(trustBoundedResponseText, toolPayloads, calledTools)) {
      ctx.logger.warn('[ask] replaced substitution response with explicit original-basis adaptation frame');
      const responseText = buildSubstitutionBasisResponse(toolPayloads, userMessage);
      send('text', responseText);
      maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
      finish({ guarded: 'substitution_basis_deterministic_completion' });
      return;
    }

    const collectedMemoryForIdentity = toolPayloads.collect_food_memory as { rawMemory?: string; extractedClues?: { possibleDishNames?: unknown[] } } | undefined;
    const possibleDishNames = collectedMemoryForIdentity?.extractedClues?.possibleDishNames ?? [];
    const dishNameIsExplicitlyApproximate = /\b(?:something\s+like|sounds?\s+like|sounded\s+like|kind\s+of\s+like|sort\s+of\s+like|like\s+[\p{L}\p{M}'-]+(?:\s+[\p{L}\p{M}'-]+){0,4}\s+but|rough(?:ly)?|phonetic(?:ally)?|maybe\s+called)\b/iu.test(collectedMemoryForIdentity?.rawMemory ?? userMessage);
    const userNamedDishAnchor = possibleDishNames.some((name) => {
      if (typeof name !== 'string') return false;
      const normalized = name.toLowerCase().trim();
      if (!normalized) return false;
      if (normalized.includes('-')) {
        const tokens = normalized.split(/[\s-]+/).filter(Boolean);
        if (tokens.length > 0 && tokens.every((token) => DESCRIPTIVE_HYPHEN_DISH_TOKENS.has(token))) return false;
      }
      return true;
    }) && !dishNameIsExplicitlyApproximate && researchGrounded;
    if (calledTools.has('generate_minimum_viable_nostalgia') && containsOverconfidentIdentityClaim(trustBoundedResponseText) && !userNamedDishAnchor && !researchGrounded) {
      ctx.logger.warn('[ask] advisory overconfident identity claim detected; preserving model synthesis');
    }

    if (calledTools.has('generate_minimum_viable_nostalgia') && containsRecipeProcedureOrAdaptationLanguage(trustBoundedResponseText) && !researchGrounded) {
      ctx.logger.warn('[ask] advisory recipe procedure drift detected; preserving model synthesis');
    }

    if (calledTools.has('generate_minimum_viable_nostalgia')
      && shouldClarifyUnresolvedUnnamedMemory(userMessage, toolPayloads, calledTools, trustBoundedResponseText)) {
      ctx.logger.warn('[ask] replaced unresolved unnamed cue with targeted clarification');
      const responseText = buildClarificationOnlyResponse(toolPayloads, userMessage, { includeEvidencePreamble: false });
      send('text', responseText);
      maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
      finish({ guarded: 'unnamed_memory_clarification' });
      return;
    }

    if (calledTools.has('generate_minimum_viable_nostalgia') && containsRecipeMeasurementLanguage(trustBoundedResponseText)) {
      ctx.logger.warn('[ask] suppressed recipe-style measurements in cue response');
      const sanitized = sanitizeRecipeStyleCueLanguage(trustBoundedResponseText);
      if (lacksMinimumCueLanguage(sanitized)) {
        ctx.logger.warn('[ask] sanitized measurement text still lacks minimum cue language; falling back to deterministic minimum cue');
        const responseText = hasUsableSearchEvidence(toolPayloads)
          ? buildResearchGroundedForcedCueResponse(toolPayloads, userMessage)
          : buildMinimumCueCompletedResponse(toolPayloads, userMessage);
        send('text', responseText);
        maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
        finish({ guarded: 'minimum_cue_language_sanitized' });
        return;
      }
      send('text', sanitized);
      maybeSendMemoryReceipt({ toolPayloads, assistantText: sanitized, send });
      finish({ guarded: 'recipe_measurement_sanitized' });
      return;
    }

    if (calledTools.has('generate_minimum_viable_nostalgia') && lacksMinimumCueLanguage(trustBoundedResponseText)) {
      ctx.logger.warn('[ask] replaced missing-minimum-cue response with deterministic minimum cue');
      const responseText = hasUsableSearchEvidence(toolPayloads)
        ? buildResearchGroundedForcedCueResponse(toolPayloads, userMessage)
        : buildMinimumCueCompletedResponse(toolPayloads, userMessage);
      send('text', responseText);
      maybeSendMemoryReceipt({ toolPayloads, assistantText: responseText, send });
      finish({ guarded: 'minimum_cue_language_sanitized' });
      return;
    }

    if (trustBoundedResponseText) send('text', trustBoundedResponseText);
    maybeSendMemoryReceipt({ toolPayloads, assistantText: trustBoundedResponseText, send });
    finish(didSanitizeTrustBoundary ? { guarded: 'trust_boundary_sanitized' } : {});
  } catch (err) {
    send('error', sanitizeAskError(err));
  }
}
