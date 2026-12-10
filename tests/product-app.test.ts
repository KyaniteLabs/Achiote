import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';

function loadProductApp() {
  const context = vm.createContext({ window: {} });
  const source = fs.readFileSync('docs/landing/product-app.js', 'utf8');
  vm.runInContext(source, context);
  return (context.window as { AchioteProductApp: {
    parseSseChunk(buffer: string, chunk: string): { pending: string; events: Array<{ type: string; data: string }> };
    explainHttpStatus(status: number, detail: string): string;
    keyRequirementFromHealth(health: unknown): boolean | null;
    composerNote(keyRequirement: boolean | null): string;
    explainRefusedAsk(status: number, keyRequirement: boolean | null, keySent: boolean): string;
    appendChatTurn(history: unknown[], userMessage: string, assistantText: string, maxEntries: number): unknown[];
    summarizeReceiptForHistory(receipt: unknown): string;
    toolLabel(name: unknown): string;
    toolTraceLine(eventType: string, name: unknown): string;
    receiptStatusLabel(status: unknown): string;
  } }).AchioteProductApp;
}

// Same extraction as registryToolNames() in scripts/static-checks.mjs: the registry's `name:`
// fields plus the single-call reconstruction tool.
function registeredToolNames(): string[] {
  const source = fs.readFileSync('src/tools/tool-registry.ts', 'utf8');
  return [...new Set([
    ...[...source.matchAll(/name:\s*'([a-z][a-z0-9_]*)'/g)].map((match) => match[1]!),
    'reconstruct_food_memory',
  ])];
}

describe('ProductApp display labels (2026-11-07 audit, ledger row 1)', () => {
  it('gives every registered tool readable progress copy, so no tool id reaches the trace', () => {
    const app = loadProductApp();
    const names = registeredToolNames();
    expect(names.length).toBeGreaterThan(10);
    for (const name of names) {
      // Words only: a capitalised phrase with spaces, never the snake_case id or an acronym.
      const label = app.toolLabel(name);
      expect(label, name).toMatch(/^[A-Z]/);
      expect(label, name).toMatch(/\s/);
      expect(label, name).not.toMatch(/_|\b[A-Z]{2,}\b/);
      expect(app.toolTraceLine('tool_call', name), name).toBe(label);
      expect(app.toolTraceLine('tool_result', name), name).toBe(`${label} · done`);
    }
    expect(app.toolTraceLine('tool_call', 'build_reconstruction_dossier')).toBe('Separating evidence from inference');
    expect(app.toolTraceLine('tool_result', 'build_reconstruction_dossier')).toBe('Separating evidence from inference · done');
  });

  it('never renders an unknown or provider-invented tool id', () => {
    const app = loadProductApp();
    const unknown: unknown[] = [
      'get_weather', 'build_reconstruction_dossier_v2', 'Constructor', 'constructor', '__proto__',
      'toString', 'hasOwnProperty', '', undefined, null, 7, { name: 'search_web' }, ['search_web'],
    ];
    for (const name of unknown) {
      expect(app.toolLabel(name), String(name)).toBe('');
      expect(app.toolTraceLine('tool_call', name), String(name)).toBe('Working');
      expect(app.toolTraceLine('tool_result', name), String(name)).toBe('Step finished');
    }
  });

  it('labels receipt status tokens in words and rejects anything that is not one', () => {
    const app = loadProductApp();
    expect(app.receiptStatusLabel('first_test_ready')).toBe('Ready for a first tiny taste test');
    expect(app.receiptStatusLabel('needs_more_clues')).toBe('Needs a few more clues');
    expect(app.receiptStatusLabel('recipe_handoff_ready')).toBe('Ready for the full recipe');
    const notTokens: unknown[] = ['FIRST_TEST_READY', 'First_Test_Ready', 'first_test_ready ', 'constructor', '__proto__', '', undefined, null, 1];
    for (const value of notTokens) expect(app.receiptStatusLabel(value), String(value)).toBe('');
  });
});

describe('ProductApp browser helpers', () => {
  it('parses SSE chunks across partial event boundaries', () => {
    const app = loadProductApp();
    const first = app.parseSseChunk('', 'event: status\ndata: {"stage":"routing"}\n\nevent: te');
    const second = app.parseSseChunk(first.pending, 'xt\ndata: "tiny cue"\n\n');

    expect(first.events).toEqual([{ type: 'status', data: '{"stage":"routing"}' }]);
    expect(first.pending).toBe('event: te');
    expect(second.events).toEqual([{ type: 'text', data: '"tiny cue"' }]);
    expect(second.pending).toBe('');
  });

  it('names the key for a 401 and keeps rate-limit error copy actionable', () => {
    const app = loadProductApp();

    expect(app.explainHttpStatus(401, 'missing key')).not.toMatch(/demo password/i);
    // 2026-12-10, card t_1e3e7c5b: a 401 means this server checks keys. The line used to say
    // "The public demo should be open", which is false on every server that checks keys.
    expect(app.explainHttpStatus(401, 'missing key')).toBe('Achiote needs an API key to answer. missing key');
    expect(app.explainHttpStatus(401, '')).toBe('Achiote needs an API key to answer. Enter a valid key, then send again.');
    expect(app.explainHttpStatus(429, 'upgrade')).toBe('Rate limit exceeded. upgrade');
    expect(app.explainHttpStatus(500, '')).toBe('Server error 500. Could not parse server response');
  });

  it('updates chat history without unbounded growth', () => {
    const app = loadProductApp();
    const history = Array.from({ length: 20 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: `m${index}` }));
    const next = app.appendChatTurn(history, 'new user', 'new assistant', 20);

    expect(next).toHaveLength(20);
    expect(next.at(-2)).toEqual({ role: 'user', content: 'new user' });
    expect(next.at(-1)).toEqual({ role: 'assistant', content: 'new assistant' });
    expect(next[0]).toEqual({ role: 'user', content: 'm2' });
  });

  it('summarizes a receipt-only turn so the user message is never dropped from history', () => {
    const app = loadProductApp();
    const summary = app.summarizeReceiptForHistory({
      evidence: {
        userSaid: ['a cake my mom made', 'grated coconut', 'caramel top'],
        researched: [],
        inferred: ['Likely a Latin American coconut cake'],
        unknown: ['exact dish name'],
      },
      firstTinyTasteTest: { cue: 'Toast coconut, then fold into a butter batter.' },
    });

    expect(summary).toContain('coconut');
    expect(summary).toContain('caramel');
    expect(summary).toContain('First taste');

    // The whole point: a receipt-only turn now yields a non-empty assistant entry,
    // so appendChatTurn records the user's message instead of skipping the turn.
    const history = app.appendChatTurn([], 'oven baked, in puerto rico', summary, 20);
    expect(history.at(-2)).toEqual({ role: 'user', content: 'oven baked, in puerto rico' });
    expect(String((history.at(-1) as { content: string }).content)).toContain('coconut');
  });

  it('returns empty string for a missing or empty receipt (caller then skips the turn)', () => {
    const app = loadProductApp();
    expect(app.summarizeReceiptForHistory(null)).toBe('');
    expect(app.summarizeReceiptForHistory({})).toBe('');
    expect(app.summarizeReceiptForHistory({ evidence: { userSaid: [] } })).toBe('');
  });
});
