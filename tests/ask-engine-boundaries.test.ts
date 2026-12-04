import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { askEngineStagePaths } from './helpers/ask-engine-source.js';

/** The ceiling every src module is held to (card t_81c865bb, L4#13; mirrors eslint `max-lines`). */
export const MAX_MODULE_LINES = 800;
/** A module that has been slimmed below the ceiling may not grow back over its own tighter line. */
export const SLIM_CEILINGS: Readonly<Record<string, number>> = {
  'src/http-server.ts': 500,
};

const ASK_DIR = path.join('src', 'core', 'ask');
const FACADE = path.join('src', 'core', 'ask-engine.ts');

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return full.endsWith('.ts') ? [full] : [];
  });
}

const lineCount = (file: string): number => {
  const text = fs.readFileSync(file, 'utf8');
  return text.length === 0 ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
};

describe('ask engine module boundaries', () => {
  const baseline = JSON.parse(fs.readFileSync('eslint-size-baseline.json', 'utf8')) as Record<string, Record<string, number>>;

  it('keeps every src module under the ceiling or its recorded ratchet', () => {
    const over = walk('src')
      .map((file) => ({ file, lines: lineCount(file) }))
      .filter(({ file, lines }) => lines > (SLIM_CEILINGS[file] ?? baseline[file]?.['max-lines'] ?? MAX_MODULE_LINES));
    expect(over).toEqual([]);
  });

  it('holds the split files to the ceiling with no size-baseline entry', () => {
    for (const file of [FACADE, ...askEngineStagePaths(), 'src/http-server.ts']) {
      expect(baseline[file]?.['max-lines'], file).toBeUndefined();
      expect(lineCount(file), file).toBeLessThanOrEqual(SLIM_CEILINGS[file] ?? MAX_MODULE_LINES);
    }
  });

  it('splits the engine into focused stage modules behind a facade', () => {
    expect(askEngineStagePaths().length).toBeGreaterThanOrEqual(10);
    const facade = fs.readFileSync(FACADE, 'utf8');
    expect(facade).not.toMatch(/\b(function|const|let)\s+\w+/);
    expect(facade).toContain("from './ask/workflow.js'");
  });

  it('imports the ask stage modules only through the facade', () => {
    const offenders = walk('src')
      .filter((file) => file !== FACADE && !file.startsWith(`${ASK_DIR}${path.sep}`))
      .filter((file) => /from\s+'[^']*\/ask\/[^']+\.js'/.test(fs.readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
