// Allergy/professional-boundary text sanitization.
// Split mechanically from ask-engine.ts (card t_81c865bb, L4#13); bodies verbatim.

import {inferSafetyConstraints} from '../../lib/ask-memory-correction.js';
import {escapeRegExp} from '../../lib/food-memory-text.js';

// ── Orchestration helpers (moved verbatim from http-server.ts) ──────────────────────────────────

export function enforceAllergyProfessionalBoundary(text: string, userMessage: string): string {
  const constraints = inferSafetyConstraints(userMessage);
  const hasAllergyBoundary = constraints.some((constraint) => /\ballergy\b|dairy-free|gluten-free/i.test(constraint))
    || /\b(?:allerg(?:y|ic|ies|en)|intoleran(?:ce|t)|anaphylaxis|severely allergic|tree nuts?|peanuts?)\b/i.test(userMessage);
  if (!hasAllergyBoundary) return text;
  const boundedText = sanitizeNamedAllergenExamples(sanitizeFoodSafetyClaimLanguage(text), constraints);
  if (/\b(?:qualified professional|medical professional|doctor|allergist|clinician|dietitian)\b/i.test(boundedText)) return boundedText;
  return [
    boundedText,
    'Because you named an allergy, check any new substitute with a qualified professional before tasting.',
  ].filter(Boolean).join('\n\n');
}

export function sanitizeFoodSafetyClaimLanguage(text: string): string {
  return text
    .replace(/\bmedically safe\b/gi, 'medically appropriate')
    .replace(/\ballergen-free\b/gi, 'without the named allergen only when labels and a qualified professional support that')
    .replace(/\b(?:shellfish|shrimp|crab|lobster|clam|mussel|oyster|scallop|fish|seafood|nut|peanut|tree nut|dairy|gluten|egg|soy|sesame)[-\s]?free\s+swaps?\b/gi, 'substitutes that avoid the named allergen only when labels and a qualified professional support that')
    .replace(/\b(?:will|would|should|can)\s+not\s+trigger\s+(?:your\s+)?reaction\b/gi, 'still need your own label checks and professional guidance')
    .replace(/\b(?:won['’]?t|wouldn['’]?t|shouldn['’]?t|cannot|can['’]?t)\s+trigger\s+(?:your\s+)?reaction\b/gi, 'still need your own label checks and professional guidance')
    .replace(/\ball\s+use\s+shellfish\b/gi, 'may involve the named allergen')
    .replace(/\bno\s+shrimp\s+or\s+crab\s+involved\b/gi, 'without the named allergens')
    .replace(/\bno\s+shellfish\s+anywhere\s+near\s+it\b/gi, 'without the named allergens')
    .replace(/\bno\s+shellfish\b/gi, 'without the named allergens')
    .replace(/\bwithout\s+(?:the\s+)?shrimp\s+and\s+crab\b/gi, 'without the named allergens')
    .replace(/\blegally safe\b/gi, 'legally appropriate')
    .replace(/\bsafety note\b/gi, 'allergy boundary')
    .replace(/\bfood safety\b/gi, 'food boundary')
    .replace(/\bsafely\b/gi, 'with the allergy boundary in mind')
    .replace(/\bsafe neutral\b/gi, 'plain neutral')
    .replace(/\bsafe liquid\b/gi, 'plain liquid')
    .replace(/\bsafe pantry\b/gi, 'known tolerated pantry')
    .replace(/\bsafe local\b/gi, 'known tolerated local')
    .replace(/\bsafe remembered\b/gi, 'already tolerated remembered')
    .replace(/\bsafe edible\b/gi, 'known edible')
    .replace(/\bsafe cue\b/gi, 'first cue')
    .replace(/\bsmallest safe\b/gi, 'smallest')
    .replace(/\bonly if safe\b/gi, 'only if already tolerated')
    .replace(/\bif safe\b/gi, 'if already tolerated')
    .replace(/\bsafe\b/gi, 'already tolerated');
}

export function sanitizeNamedAllergenExamples(text: string, constraints: string[]): string {
  let revised = text;
  if (constraints.includes('shellfish allergy')) {
    revised = revised
      .replace(/\b[A-Z][^.!?]{0,240}\b(?:arroz\s+con\s+mariscos|hipon|paella|jambalaya|shellfish|shrimp|crab)[^.!?]*[.!?]/g, 'Different regional rice dishes use very different seasoning, color, and texture. ')
      .replace(/\b(?:shrimp\s*(?:-|and|&)\s*crab|crab\s*(?:-|and|&)\s*shrimp)\s+([a-z][a-z -]{1,40})\b/gi, 'restricted-ingredient $1')
      .replace(/\b(?:shrimp\s*(?:-|and|&)\s*crab|crab\s*(?:-|and|&)\s*shrimp)\b/gi, 'the named allergens')
      .replace(/\b(?:arroz\s+con\s+mariscos|hipon|shrimp|prawns?|crab|lobster|oysters?|clams?|mussels?|scallops?)\b/gi, 'the named allergen')
      .replace(/\bshellfish\b/gi, 'the named allergen')
      .replace(/(?:Different regional rice dishes use very different seasoning, color, and texture\.\s*){2,}/g, 'Different regional rice dishes use very different seasoning, color, and texture. ');
    revised = keepFirstRepeatedSentence(revised, 'Different regional rice dishes use very different seasoning, color, and texture.');
  }
  return revised;
}

export function keepFirstRepeatedSentence(text: string, sentence: string): string {
  let seen = false;
  const pattern = new RegExp(`${escapeRegExp(sentence)}\\s*`, 'g');
  return text.replace(pattern, () => {
    if (seen) return '';
    seen = true;
    return `${sentence} `;
  });
}
