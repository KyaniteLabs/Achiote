// ESLint size gates for src/ (card t_81c865bb, L4#13). Typescript-eslint has no parser for TypeScript 7
// (typescript-eslint#10940), so files are parsed by @babel/eslint-parser with its TypeScript plugin.
// Rules are size-only; static-checks.mjs (npm run lint) keeps the hygiene checks.
import fs from 'node:fs';
import babelParser from '@babel/eslint-parser';

const BASELINE_FILE = new URL('./eslint-size-baseline.json', import.meta.url);

/** The limit every new or touched file must meet. */
export const LIMITS = Object.freeze({
  'max-lines': 800,
  'max-lines-per-function': 150,
  'max-len': 120,
});

/** Files are linted in strict mode here; `node scripts/lint-baseline.mjs check` is the ratchet. */
export const strictRules = Object.freeze({
  'max-lines': ['error', { max: LIMITS['max-lines'] }],
  'max-lines-per-function': ['error', { max: LIMITS['max-lines-per-function'] }],
  'max-len': ['error', { code: LIMITS['max-len'] }],
});

const baseline = fs.existsSync(BASELINE_FILE)
  ? JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'))
  : {};

// One override per file recorded in the baseline: the file may keep exactly its recorded size, no more.
const baselineOverrides = Object.entries(baseline).map(([file, sizes]) => ({
  files: [file],
  rules: Object.fromEntries(Object.entries(sizes).map(([rule, value]) => {
    const option = { 'max-lines': 'max', 'max-lines-per-function': 'max', 'max-len': 'code' }[rule];
    return [rule, ['error', { [option]: value }]];
  })),
}));

export const strictConfig = {
  files: ['src/**/*.ts'],
  languageOptions: {
    parser: babelParser,
    parserOptions: {
      requireConfigFile: false,
      sourceType: 'module',
      babelOptions: { babelrc: false, configFile: false, parserOpts: { plugins: ['typescript'] } },
    },
  },
  rules: { ...strictRules },
};

export default [{ ignores: ['dist/**', 'coverage/**'] }, strictConfig, ...baselineOverrides];
