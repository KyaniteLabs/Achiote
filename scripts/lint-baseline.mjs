#!/usr/bin/env node
// Size ratchet for the ESLint size gates (card t_81c865bb, L4#13).
//
//   node scripts/lint-baseline.mjs check   fail on any regression, missing entry or stale entry
//   node scripts/lint-baseline.mjs write   regenerate eslint-size-baseline.json from the current tree
//
// `eslint .` passes a file that is at or under its recorded size. This script keeps the recorded
// sizes honest: a file may only get smaller, and when it does the baseline must be tightened with
// `write`. A file that no longer breaks a rule must have its entry removed the same way.
import fs from 'node:fs';
import { ESLint } from 'eslint';
import { strictConfig, strictRules } from '../eslint.config.js';

const BASELINE_FILE = new URL('../eslint-size-baseline.json', import.meta.url);
const SIZE_RULES = Object.keys(strictRules);
// Every size rule states the measured value first: "File has too many lines (812). Maximum allowed is 800.",
// "Function 'x' has too many lines (590). ...", "This line has a length of 133. ..."
const MEASURED_VALUE = /\b(\d+)\b/;

async function measure() {
  // `overrideConfigFile: true` drops the on-disk config, so no baseline override masks a measurement.
  const eslint = new ESLint({ overrideConfigFile: true, overrideConfig: [strictConfig] });
  const results = await eslint.lintFiles(['src/**/*.ts']);
  const measured = {};
  for (const result of results) {
    const file = result.filePath.slice(process.cwd().length + 1);
    for (const message of result.messages) {
      if (!SIZE_RULES.includes(message.ruleId)) continue;
      // `max-lines` reports "File has too many lines (812). Maximum allowed is 800."
      const value = Number(message.message.match(MEASURED_VALUE)?.[1]);
      if (!Number.isInteger(value)) throw new Error(`unparsed ${message.ruleId} message: ${message.message}`);
      const current = measured[file] ?? {};
      current[message.ruleId] = Math.max(current[message.ruleId] ?? 0, value);
      measured[file] = current;
    }
  }
  return Object.fromEntries(Object.entries(measured).map(([file, sizes]) => [file, Object.fromEntries(SIZE_RULES.filter((r) => sizes[r]).map((r) => [r, sizes[r]]))]).sort(([a], [b]) => a.localeCompare(b)));
}

const readBaseline = () => JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));

async function check() {
  const current = await measure();
  const baseline = readBaseline();
  const problems = [];
  for (const [file, sizes] of Object.entries(current)) {
    const recorded = baseline[file] ?? {};
    for (const [rule, value] of Object.entries(sizes)) {
      if (recorded[rule] === undefined) problems.push(`${file}: ${rule} is ${value}, no baseline entry`);
      else if (value > recorded[rule]) problems.push(`${file}: ${rule} grew ${recorded[rule]} -> ${value}`);
      else if (value < recorded[rule]) problems.push(`${file}: ${rule} shrank ${recorded[rule]} -> ${value}; run npm run lint:baseline:write`);
    }
  }
  for (const [file, sizes] of Object.entries(baseline)) {
    for (const rule of Object.keys(sizes)) {
      if (current[file]?.[rule] === undefined) problems.push(`${file}: ${rule} no longer violated; run npm run lint:baseline:write`);
    }
  }
  if (problems.length > 0) {
    console.error(`lint baseline: ${problems.length} problem(s)\n  ${problems.join('\n  ')}`);
    process.exitCode = 1;
    return;
  }
  const files = Object.keys(current).length;
  console.log(`lint baseline: ${files} file(s) recorded, every size at or below its ratchet`);
}

async function write() {
  const current = await measure();
  fs.writeFileSync(BASELINE_FILE, `${JSON.stringify(current, null, 2)}\n`);
  console.log(`lint baseline: wrote ${Object.keys(current).length} file(s) to ${BASELINE_FILE.pathname}`);
}

if (process.argv[2] === 'write') await write();
else if (process.argv[2] === 'check') await check();
else {
  console.error('usage: node scripts/lint-baseline.mjs <check|write>');
  process.exitCode = 2;
}
