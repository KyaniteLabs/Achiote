import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Privity scan over every tracked file of this public repository. The same
// leak reached it three times; this test finds the next one at `npm test`.

type Baseline = Record<string, { max: number; reason: string }>;

const ROOT = resolve(import.meta.dirname, '..');
const MAX_FILE_BYTES = 2 * 1024 * 1024;
// The first /24 of the shared-address range (100.64.0.0/10) belongs to nobody; tests use it.
const EXAMPLE_TAILNET = /^100\.64\.0\.\d{1,3}$/;
const PLACEHOLDER_HOMES = new Set([
  'someone', 'foo', 'bar', 'you', 'user', 'alice', 'bob', 'example', 'test', 'username', 'me',
]);

interface Rule {
  id: string;
  find: (line: string) => string[];
  fix: string;
}

const RULES: Rule[] = [
  {
    id: 'tailnet-host',
    find: (line) =>
      [...line.matchAll(/\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g)]
        .map((match) => match[0])
        .filter((hit) => !EXAMPLE_TAILNET.test(hit)),
    fix: [
      'A tailnet address shows where the private inference box listens.',
      'Fix: write `http://127.0.0.1:1234/v1` (the default), read the host from `LOCAL_INFERENCE_BASE_URL`,',
      'or use `<local-inference-host>` in reports. Tests that need an address inside the shared',
      'address range use the example block 100.64.0.x.',
    ].join(' '),
  },
  {
    id: 'personal-home-path',
    find: (line) =>
      [...line.matchAll(/\/Users\/([A-Za-z0-9_.-]+)/g)]
        .filter((match) => !PLACEHOLDER_HOMES.has(match[1]))
        .map((match) => match[0]),
    fix: 'Fix: write `~/` or `<home>` instead of a real home directory.',
  },
  {
    id: 'internal-org-host',
    find: (line) =>
      [...line.matchAll(/git\.kyanitelabs\.tech|\b[A-Z_]*FACTORY_TOKEN\b|\.hermes-org\b/g)].map((match) => match[0]),
    fix: 'Fix: point at the public GitHub repository, or drop the internal reference. A token name tells an attacker what to look for.',
  },
];

function trackedFiles() {
  return execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter(Boolean);
}

function scan(path: string) {
  const bytes = readFileSync(resolve(ROOT, path));
  if (bytes.length > MAX_FILE_BYTES || bytes.subarray(0, 8192).includes(0)) return [];
  const hits: { rule: Rule; line: number; text: string }[] = [];
  const lines = bytes.toString('utf8').split('\n');
  lines.forEach((line, index) => {
    for (const rule of RULES) {
      if (rule.find(line).length > 0) hits.push({ rule, line: index + 1, text: line.trim().slice(0, 120) });
    }
  });
  return hits;
}

const BASELINE_PATH = 'tests/fixtures/privity-baseline.json';

function git(...args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

// Anchor: the pull request's base (PR_BASE_SHA, else origin/master); else the commit that introduced the list.
function anchorBaseline(): { baseline: Baseline; at: string } | null {
  const ref = [process.env.PR_BASE_SHA, 'origin/master', 'master']
    .find((candidate) => candidate && git('rev-parse', '--verify', '--quiet', `${candidate}^{commit}`));
  const onBase = ref ? git('show', `${ref}:${BASELINE_PATH}`) : null;
  const introduced = git('log', '--diff-filter=A', '--format=%H', '-n', '1', 'HEAD', '--', BASELINE_PATH);
  const text = onBase ?? (introduced && git('show', `${introduced}:${BASELINE_PATH}`));
  if (!text) return null;
  return { baseline: JSON.parse(text) as Baseline, at: (onBase ? ref : introduced ?? '').slice(0, 7) };
}

describe('privity scan', () => {
  it('ships no tailnet address, personal home path, or internal org host outside the baseline', () => {
    const baseline = JSON.parse(
      readFileSync(resolve(import.meta.dirname, 'fixtures', 'privity-baseline.json'), 'utf8'),
    ) as Baseline;
    const byFile = new Map<string, ReturnType<typeof scan>>();
    for (const path of trackedFiles().filter((path) => path !== 'tests/privity-scan.test.ts')) {
      const hits = scan(path);
      if (hits.length > 0) byFile.set(path, hits);
    }

    const failing: string[] = [];
    const fixes = new Map<string, string>();
    for (const [path, hits] of [...byFile.entries()].sort()) {
      const allowance = baseline[path]?.max ?? 0;
      if (hits.length <= allowance) continue;
      for (const hit of hits.slice(allowance)) {
        failing.push(`  ${path}:${hit.line} [${hit.rule.id}] ${hit.text}`);
        fixes.set(hit.rule.id, hit.rule.fix);
      }
    }

    const stale = Object.entries(baseline)
      .filter(([path, entry]) => (byFile.get(path)?.length ?? 0) < entry.max)
      .map(([path]) => path);
    for (const path of stale) {
      console.log(`privity baseline: ${path} now has fewer hits than its allowance; lower or remove the entry.`);
    }

    expect(
      failing.length,
      [
        'Private details in a public repository:',
        ...failing.slice(0, 40),
        ...(failing.length > 40 ? [`  ... and ${failing.length - 40} more`] : []),
        ...[...fixes.values()].map((fix) => fix),
        `Files already scheduled for a scrub are listed in tests/fixtures/privity-baseline.json;`,
        'the allowance there can only go down.',
      ].join('\n'),
    ).toBe(0);
  });

  it('keeps every baseline entry pointed at a file that still needs it', () => {
    const baseline = JSON.parse(
      readFileSync(resolve(import.meta.dirname, 'fixtures', 'privity-baseline.json'), 'utf8'),
    ) as Baseline;
    const tracked = new Set(trackedFiles());
    const problems = Object.entries(baseline)
      .filter(([path, entry]) => !tracked.has(path) || !Number.isInteger(entry.max) || entry.max < 1 || !entry.reason.trim())
      .map(([path]) => `  ${path}`);
    expect(
      problems.length,
      [
        'Baseline entries must name a tracked file, an integer allowance of at least 1, and a reason:',
        ...problems,
      ].join('\n'),
    ).toBe(0);
  });

  it('lets a baseline allowance go down only', (ctx) => {
    const anchor = anchorBaseline();
    if (!anchor) {
      const why = 'privity baseline ratchet did not run: no anchor commit in this checkout (PR_BASE_SHA, origin/master, or the commit that introduced the list).';
      if (process.env.CI) throw new Error(`${why} A pull request must compare against its base.`);
      process.stderr.write(`${why}\n`);
      ctx.skip(true, why);
      return;
    }
    const baseline = JSON.parse(
      readFileSync(resolve(import.meta.dirname, 'fixtures', 'privity-baseline.json'), 'utf8'),
    ) as Baseline;
    const tracked = new Set(trackedFiles());
    const problems: string[] = [];
    const fixes = new Set<string>();
    for (const [path, entry] of Object.entries(baseline)) {
      if (!tracked.has(path)) continue; // the shape test above reports it
      const before = anchor.baseline[path]?.max;
      let hits: ReturnType<typeof scan> = [];
      try {
        hits = scan(path);
      } catch {
        hits = [];
      }
      const raised = before === undefined ? hits.length > 0 : entry.max > before;
      if (before === undefined && hits.length === 0) problems.push(`  ${path}: new entry, but the file has nothing to excuse`);
      else if (raised) problems.push(`  ${path}: ${before === undefined ? 'new entry excusing' : `allowance raised ${before} -> ${entry.max}, excusing`} ${hits.length} hit(s)`);
      if (raised) for (const hit of hits) fixes.add(hit.rule.fix);
    }

    expect(
      problems.length,
      [
        'The privity baseline can only go down. Fix a leak by scrubbing its file, never by raising or adding an allowance:',
        `  (compared with ${anchor.at})`,
        ...problems,
        ...fixes,
        'Fix: scrub the file, then lower or remove its entry.',
      ].join('\n'),
    ).toBe(0);
  });
});
