import { describe, expect, it } from 'vitest';
import { buildMemoryReceipt, formatMemoryReceiptMarkdown, memoryReceiptStatusLabel } from '../src/lib/memory-receipt.js';
import type { MemoryReceipt } from '../src/lib/types.js';

describe('memory receipt', () => {
  it('writes readable status copy into the receipt text and keeps the token only in the data', () => {
    // 2026-11-07 audit, ledger row 1: the status token is internal. The markdown is display
    // text for whoever reads the tool's output, so it says the status in words; `status`
    // itself stays the enum because structured data is the contract.
    const receipt: MemoryReceipt = {
      title: 'Achiote Memory Receipt',
      createdAt: '2026-04-27T12:00:00.000Z',
      status: 'first_test_ready',
      evidence: { userSaid: ['a cake my mom made'], ruledOut: [], inferred: [], researched: [], unknown: [] },
      hypotheses: [],
      nextBestQuestions: [],
      firstTinyTasteTest: { title: 'Toast the coconut', cue: 'Toast coconut, then fold it in.', estimatedTime: '5 minutes' },
      assistantSummary: 'Likely a coconut cake.',
    };

    const markdown = formatMemoryReceiptMarkdown(receipt);
    expect(markdown).toContain('Status: Ready for a first tiny taste test');
    expect(markdown).not.toContain('first_test_ready');
    expect(receipt.status).toBe('first_test_ready');
    expect(memoryReceiptStatusLabel('needs_more_clues')).toBe('Needs a few more clues');
    expect(memoryReceiptStatusLabel(undefined)).toBe('Status not recorded');
    expect(memoryReceiptStatusLabel('not_a_status')).toBe('Status not recorded');
  });

  // Security review SE07-F001: the label table is a plain object, so an invalid status that names
  // an inherited property (`constructor`, `__proto__`, `toString`) used to return that property
  // instead of the fallback. It must read exactly like any other unknown status.
  it('falls back for invalid statuses that name inherited object properties', () => {
    for (const status of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
      expect(memoryReceiptStatusLabel(status)).toBe('Status not recorded');
    }
    // Known and ordinary unknown statuses keep their existing labels.
    expect(memoryReceiptStatusLabel('first_test_ready')).toBe('Ready for a first tiny taste test');
    expect(memoryReceiptStatusLabel('recipe_handoff_ready')).toBe('Ready for the full recipe');
    expect(memoryReceiptStatusLabel('')).toBe('Status not recorded');
  });

  it('writes only the fallback into the receipt text for inherited-property statuses', () => {
    const receipt: MemoryReceipt = {
      title: 'Achiote Memory Receipt',
      createdAt: '2026-04-27T12:00:00.000Z',
      status: 'needs_more_clues',
      evidence: { userSaid: ['a cake my mom made'], ruledOut: [], inferred: [], researched: [], unknown: [] },
      hypotheses: [],
      nextBestQuestions: ['Where was it from?'],
      assistantSummary: 'Likely a coconut cake.',
    };

    for (const status of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
      const markdown = formatMemoryReceiptMarkdown({ ...receipt, status: status as MemoryReceipt['status'] });
      expect(markdown).toContain('Status: Status not recorded');
      expect(markdown).not.toContain('native code');
      expect(markdown).not.toContain('[object Object]');
      expect(markdown).not.toContain(status);
    }
  });

  it('renders a portable evidence-bounded receipt', () => {
    const receipt = buildMemoryReceipt({
      memory: {
        rawMemory: 'My abuela made something sour and herby.',
        normalizedMemory: 'My abuela made something sour and herby.',
        extractedClues: {
          possibleDishNames: [],
          culturalOrRegionalHints: [],
          rememberedIngredients: [],
          sensoryClues: ['sour/tangy'],
          occasions: ['grandmother/family context'],
        },
        inferredContext: {
          culturalOrRegional: [{
            label: 'Spanish-speaking family context',
            basis: 'User used the family word "abuela".',
            confidence: 'Low',
            evidenceKind: 'model_inferred',
            canSeedQuestions: true,
            canSeedCandidateDishes: false,
          }],
          language: [],
        },
        missingInformation: ['country, island, region, town, or community'],
        nextQuestions: ['Where was your abuela from?'],
        reassurance: "You don't need to spell it correctly or know the original language; sound-alikes and tiny clues are enough to start.",
      },
      researchPlan: {
        researchRequired: true,
        hypotheses: [{
          name: 'Unidentified traditional dish',
          whyPossible: ['You mentioned: sour/tangy; grandmother/family context'],
          whatWouldConfirm: ['exact dish name or local nickname'],
          confidence: 'Low',
          researchRequired: true,
        }],
        searchQueries: [],
        preferredSourceTypes: ['family/community recipe sources'],
        factsToVerify: ['region'],
        questionsForUser: ['Where was your abuela from?'],
      },
      assistantText: 'Before I give you a tasting cue, I need one or two details.',
      createdAt: '2026-04-27T12:00:00.000Z',
    });

    expect(receipt.title).toBe('Achiote Memory Receipt');
    expect(receipt.evidence.userSaid).toContain('My abuela made something sour and herby.');
    expect(receipt.evidence.userSaid).toContain('Sensory cues: sour/tangy');
    expect(receipt.evidence.userSaid).toContain('Occasion or person: grandmother/family context');
    expect(receipt.evidence.ruledOut).toEqual([]);
    expect(receipt.evidence.inferred[0]).toContain('Spanish-speaking family context');
    expect(receipt.status).toBe('needs_more_clues');
    expect(receipt.nextBestQuestions).toContain('Where was your abuela from?');

    const markdown = formatMemoryReceiptMarkdown(receipt);
    expect(markdown).toContain('# Achiote Memory Receipt');
    expect(markdown).toContain('## User-Said Evidence');
    expect(markdown).toContain('## Ruled-Out Evidence');
    expect(markdown).toContain('## Inferred Context');
    expect(markdown).toContain('## Unknowns');
    expect(markdown).toContain('## Family Questions');
    expect(markdown).not.toContain('undefined');
  });

  it('keeps allergy-constrained terms out of receipt questions and research sections', () => {
    const receipt = buildMemoryReceipt({
      memory: {
        rawMemory: 'I am allergic to peanuts. I remember a sauce.',
        normalizedMemory: 'I am allergic to peanuts. I remember a sauce.',
        extractedClues: {
          possibleDishNames: [],
          culturalOrRegionalHints: [],
          rememberedIngredients: ['peanuts'],
          sensoryClues: ['sauce/gravy'],
          occasions: [],
        },
        inferredContext: {
          culturalOrRegional: [],
          language: [],
        },
        missingInformation: ['core ingredients'],
        nextQuestions: ['How were the peanuts served?', 'Where did you eat this?'],
        reassurance: "You don't need to spell it correctly or know the original language; sound-alikes and tiny clues are enough to start.",
      },
      researchPlan: {
        researchRequired: true,
        hypotheses: [{
          name: 'Peanut chikki',
          whyPossible: ['peanuts set in jaggery'],
          whatWouldConfirm: ['peanuts set in jaggery', 'hard brittle texture'],
          confidence: 'Low',
          researchRequired: true,
        }],
        searchQueries: [],
        preferredSourceTypes: ['family/community recipe sources'],
        factsToVerify: ['peanut texture'],
        questionsForUser: ['Was it peanuts set in jaggery?', 'Where did you eat this?'],
      },
      assistantText: 'Food boundaries: nut allergy.',
      researchedFacts: ['Dish resolved: "Peanut chikki"'],
      createdAt: '2026-04-27T12:00:00.000Z',
    });

    expect(receipt.nextBestQuestions).toEqual(['Where did you eat this?']);
    expect(receipt.hypotheses).toEqual([]);
    expect(receipt.evidence.researched).toEqual([]);
    expect(receipt.evidence.userSaid.join(' ')).not.toMatch(/\bRemembered ingredients: peanuts\b/i);
    expect(receipt.evidence.unknown.join(' ')).not.toMatch(/\bpeanuts?\b/i);
  });

  it('keeps model-extracted allergy terms visible as ruled-out evidence', () => {
    const receipt = buildMemoryReceipt({
      memory: {
        rawMemory: 'my dad made a seafood rice dish, but shrimp and crab make me swell up. help me recreate it.',
        normalizedMemory: 'my dad made a seafood rice dish, but shrimp and crab make me swell up. help me recreate it.',
        extractedClues: {
          possibleDishNames: ['seafood'],
          culturalOrRegionalHints: [],
          rememberedIngredients: ['rice'],
          ruledOutIngredients: ['shrimp', 'crab'],
          cookingMethods: ['rice dish'],
          sensoryClues: [],
          occasions: ['father/grandfather context'],
        },
        inferredContext: {
          culturalOrRegional: [],
          language: [],
        },
        missingInformation: ['country, island, region, town, or community'],
        nextQuestions: ['Where was this rice dish from?'],
        reassurance: "You don't need to spell it correctly or know the original language; sound-alikes and tiny clues are enough to start.",
        extractionMetadata: {
          source: 'model',
          ruledOutIngredients: ['shrimp', 'crab'],
          cookingMethod: ['rice dish'],
        },
      },
      createdAt: '2026-04-27T12:00:00.000Z',
    });

    expect(receipt.evidence.ruledOut).toEqual(['shrimp', 'crab']);
    expect(receipt.evidence.userSaid).toContain('Ruled out: shrimp, crab');
    expect(formatMemoryReceiptMarkdown(receipt)).toContain('Ruled out: shrimp, crab');
  });

  it('surfaces negated clues as ruled-out receipt evidence', () => {
    const receipt = buildMemoryReceipt({
      memory: {
        rawMemory: 'something like goyura in panama. savory, thick cut fried, not potatoes, sweet syrup on top.',
        normalizedMemory: 'something like goyura in panama. savory, thick cut fried, not potatoes, sweet syrup on top.',
        extractedClues: {
          possibleDishNames: ['goyura'],
          culturalOrRegionalHints: ['Panamanian'],
          rememberedIngredients: [],
          cookingMethods: ['thick cut fried'],
          sensoryClues: ['savory', 'thick cut fried', 'sweet syrup on top'],
          occasions: [],
        },
        inferredContext: {
          culturalOrRegional: [],
          language: [],
        },
        missingInformation: ['exact dish family'],
        nextQuestions: ['Where in Panama did you have it?'],
        reassurance: "You don't need to spell it correctly or know the original language; sound-alikes and tiny clues are enough to start.",
      },
      createdAt: '2026-04-27T12:00:00.000Z',
    });

    expect(receipt.evidence.ruledOut).toEqual(['potatoes']);
    expect(receipt.evidence.userSaid).toContain('Possible name or sound-alike: goyura');
    expect(receipt.evidence.userSaid).toContain('Region or community: Panamanian');
    expect(receipt.evidence.userSaid).toContain('Cooking or serving method: thick cut fried');
    expect(receipt.evidence.userSaid).toContain('Ruled out: potatoes');
    expect(formatMemoryReceiptMarkdown(receipt)).toContain('Ruled out: potatoes');
  });

  it('lists only empty extracted clue fields as unknowns', () => {
    const receipt = buildMemoryReceipt({
      memory: {
        rawMemory: 'my mom made arepas con queso, my family is from Venezuela.',
        normalizedMemory: 'my mom made arepas con queso, my family is from Venezuela.',
        extractedClues: {
          possibleDishNames: ['arepas con queso'],
          culturalOrRegionalHints: ['Venezuela'],
          rememberedIngredients: ['cheese', 'corn'],
          cookingMethods: ['griddled'],
          sensoryClues: ['toasted corn aroma'],
          occasions: ['mother/family context'],
        },
        inferredContext: {
          culturalOrRegional: [],
          language: [],
        },
        missingInformation: [
          'cooking method or serving format',
          'core ingredients',
          'taste, texture, aroma, sauce, or heat level',
        ],
        nextQuestions: [],
        reassurance: "You don't need to spell it correctly or know the original language; sound-alikes and tiny clues are enough to start.",
      },
      researchPlan: {
        researchRequired: true,
        hypotheses: [],
        searchQueries: [],
        preferredSourceTypes: [],
        factsToVerify: [
          'base ingredient, beverage base, or starch',
          'cooking, extraction, mixing, or serving method',
          'sensory cues: aroma, texture, flavor, appearance, temperature, or dilution',
        ],
        questionsForUser: [],
      },
      createdAt: '2026-04-27T12:00:00.000Z',
    });

    expect(receipt.evidence.unknown).toEqual([]);
  });

  it('does not let shopping snippets or overconfident guesses pollute unresolved receipts', () => {
    const receipt = buildMemoryReceipt({
      memory: {
        rawMemory: 'Goyitos Panama green plantain sweet syrup',
        normalizedMemory: 'Goyitos Panama green plantain sweet syrup',
        extractedClues: {
          possibleDishNames: ['Goyitos'],
          culturalOrRegionalHints: ['Panama'],
          rememberedIngredients: ['green plantain', 'sweet syrup'],
          cookingMethods: [],
          sensoryClues: ['sweet', 'green aroma'],
          occasions: [],
        },
        inferredContext: {
          culturalOrRegional: [],
          language: [],
        },
        missingInformation: [],
        nextQuestions: ['Was this home cooking or street food?'],
        reassurance: "You don't need to spell it correctly or know the original language; sound-alikes and tiny clues are enough to start.",
      },
      researchedFacts: [
        'Get Goya Maduros Sweet Plantain products you love delivered to you in as fast as 1 hour via Instacart.',
      ],
      assistantText: 'Your "Goyitos" is almost certainly platanos en miel from Panama.',
      cue: {
        title: 'Minimum viable plantain-syrup bite',
        goal: 'Test one tiny bite of plantain with a light sweet syrup.',
        effortMinutes: 10,
        format: 'bite',
        ingredients: [],
        steps: [],
        preserves: [],
        doesNotPreserve: [],
        accessibilityPrinciples: [],
        substituteLogic: [],
        whyThisIsMinimum: 'It tests plantain chew and syrup cling.',
        confidence: 'Medium',
        safetyNotes: [],
        followUpIfItWorks: [],
        components: [],
      },
      createdAt: '2026-04-27T12:00:00.000Z',
    });

    expect(receipt.evidence.researched).toEqual([]);
    expect(receipt.assistantSummary).toMatch(/still unresolved/i);
    expect(receipt.assistantSummary).toMatch(/first-pass memory test/i);
    expect(receipt.assistantSummary).not.toMatch(/almost certainly|Instacart/i);
  });

  it('does not copy guardrail preamble prose into unresolved receipt summaries', () => {
    const receipt = buildMemoryReceipt({
      memory: {
        rawMemory: 'Goyitos Panama green plantain sweet syrup',
        normalizedMemory: 'Goyitos Panama green plantain sweet syrup',
        extractedClues: {
          possibleDishNames: ['Goyitos'],
          culturalOrRegionalHints: ['Panama'],
          rememberedIngredients: ['green plantain', 'sweet syrup'],
          cookingMethods: [],
          sensoryClues: ['sweet', 'green aroma'],
          occasions: [],
        },
        inferredContext: {
          culturalOrRegional: [],
          language: [],
        },
        missingInformation: [],
        nextQuestions: ['Was this home cooking or street food?'],
        reassurance: "You don't need to spell it correctly or know the original language; sound-alikes and tiny clues are enough to start.",
      },
      assistantText: 'What I heard: Panama, Goyitos, green plantain, sweet syrup.\nStill uncertain: family version and exact proportions.',
      createdAt: '2026-04-27T12:00:00.000Z',
    });

    expect(receipt.assistantSummary).toMatch(/still unresolved/i);
    expect(receipt.assistantSummary).not.toMatch(/^What I heard:/i);
  });
});
