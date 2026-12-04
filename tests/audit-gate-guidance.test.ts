import { describe, expect, it } from 'vitest';
import { evaluateAudit, failureSummary, fixGuidance } from '../scripts/lib/audit-gate.mjs';

// On 2026-12-03 two seats read a red audit gate and proposed to defer the fix to
// its own pull request; Security corrected both. The gate's message had pointed
// at the dev-only acceptance process. These tests pin it to the root-cause fix.

const CROSS_SPAWN_URL = 'https://github.com/advisories/GHSA-ghv9-86vm-4v8m';
const SDK = '@modelcontextprotocol/sdk';
const CROSS_SPAWN = 'cross-spawn';

function report(fixAvailable) {
  return {
    vulnerabilities: {
      [SDK]: { severity: 'high', via: [CROSS_SPAWN], fixAvailable, range: '>=1.3.0' },
      [CROSS_SPAWN]: {
        severity: 'high',
        via: [{ source: 1234, url: CROSS_SPAWN_URL, severity: 'high', title: 'ReDoS in cross-spawn', range: '>=7.0.0 <7.0.5' }],
        fixAvailable,
        range: '>=7.0.0 <7.0.5',
      },
    },
  };
}

function clean() {
  return { vulnerabilities: {} };
}

const IN_RANGE_FIX = { name: CROSS_SPAWN, version: '7.1.2', isSemVerMajor: false };

describe('audit gate fix guidance', () => {
  it('carries the fix npm reports into the blocked production record', () => {
    const result = evaluateAudit({ allAudit: report(IN_RANGE_FIX), prodAudit: report(IN_RANGE_FIX) });
    expect(result.blocked).toHaveLength(1);
    expect(result.blocked[0]).toMatchObject({ scope: 'production', fix: IN_RANGE_FIX, range: '>=7.0.0 <7.0.5' });
  });

  it('names the exact override when the patched release is inside the dependent\'s range', () => {
    const [record] = evaluateAudit({ allAudit: report(IN_RANGE_FIX), prodAudit: report(IN_RANGE_FIX) }).blocked;
    const guidance = fixGuidance(record).join('\n');
    expect(guidance).toContain('overrides."cross-spawn"="^7.1.2"');
    expect(guidance).toContain('npm install');
    expect(guidance).toContain('is not an exemption');
    expect(guidance).toContain('npm view cross-spawn versions --json');
    expect(guidance).toContain('npm explain cross-spawn --omit=dev');
  });

  it('says an override cannot reach a fix that is only a major bump', () => {
    const majorFix = { name: CROSS_SPAWN, version: '8.0.0', isSemVerMajor: true };
    const [record] = evaluateAudit({ allAudit: report(majorFix), prodAudit: report(majorFix) }).blocked;
    const guidance = fixGuidance(record).join('\n');
    expect(guidance).toContain('8.0.0');
    expect(guidance).toContain('an override cannot reach it');
    expect(guidance).not.toContain('overrides."cross-spawn"');
  });

  it('does not mistake "npm cannot fix it itself" for "no patched release exists"', () => {
    const [record] = evaluateAudit({ allAudit: report(false), prodAudit: report(false) }).blocked;
    const guidance = fixGuidance(record).join('\n');
    expect(guidance).toContain('cannot apply a fix itself');
    expect(guidance).toContain('not proof that no patched release exists');
    expect(guidance).toContain('>=7.0.0 <7.0.5');
    expect(guidance).toContain('npm view cross-spawn versions --json');
    expect(guidance).toContain('cannot be accepted');
    expect(guidance).not.toContain('no fixed release');
  });

  it('points a fix npm can apply itself at npm audit fix', () => {
    const [record] = evaluateAudit({ allAudit: report(true), prodAudit: report(true) }).blocked;
    const guidance = fixGuidance(record).join('\n');
    expect(guidance).toContain('npm audit fix');
    expect(guidance).toContain('is not an exemption');
  });

  it('stays silent for dev-scope blocks, where the SECURITY.md acceptance process does apply', () => {
    const result = evaluateAudit({ allAudit: report(IN_RANGE_FIX), prodAudit: clean() });
    expect(result.blocked[0].scope).toBe('development');
    expect(fixGuidance(result.blocked[0])).toEqual([]);
  });

  it('never points a production block at the dev-only acceptance process', () => {
    const production = evaluateAudit({ allAudit: report(IN_RANGE_FIX), prodAudit: report(IN_RANGE_FIX) });
    const summary = failureSummary(production).join('\n');
    expect(summary).toContain('production');
    expect(summary).not.toContain('accepted-dev-advisory process');

    const devOnly = evaluateAudit({ allAudit: report(IN_RANGE_FIX), prodAudit: clean() });
    expect(failureSummary(devOnly).join('\n')).toContain('SECURITY.md');

    expect(failureSummary(evaluateAudit({ allAudit: clean(), prodAudit: clean() }))).toEqual([]);
  });
});
