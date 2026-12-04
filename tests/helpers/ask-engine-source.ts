import fs from 'node:fs';
import path from 'node:path';

const ENGINE_DIR = 'src/core/ask';
const FACADE = 'src/core/ask-engine.ts';

/** Every stage module under src/core/ask/, sorted by name. */
export function askEngineStagePaths(): string[] {
  return fs.readdirSync(ENGINE_DIR)
    .filter((name) => name.endsWith('.ts'))
    .sort()
    .map((name) => path.join(ENGINE_DIR, name));
}

/**
 * The full engine source: the facade plus every stage module. Source-level guardrail assertions
 * read this, so they keep holding wherever in the engine a guarded string lives.
 */
export function askEngineSource(): string {
  return [FACADE, ...askEngineStagePaths()]
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n');
}
