import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

// Regression for issue #335: index.js assumed the landing page always has a
// #theme-toggle element and threw an uncaught TypeError on load when it was
// missing. Load the real script against a minimal DOM instead of grepping it.

const SCRIPT = resolve(import.meta.dirname, '..', 'docs', 'landing', 'index.js');

type Listener = () => void;

function runLandingScript(options: { withThemeToggle?: boolean } = {}) {
  const attributes = new Map<string, string>();
  const storedWrites: Array<[string, string]> = [];
  const themeListeners: Listener[] = [];

  const html = {
    classList: { add: () => {} },
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => { attributes.set(name, value); },
  };
  const themeToggle = options.withThemeToggle
    ? { addEventListener: (_type: string, handler: Listener) => { themeListeners.push(handler); } }
    : null;
  const document = {
    documentElement: html,
    getElementById: (id: string) => (id === 'theme-toggle' ? themeToggle : null),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const localStorage = {
    getItem: () => null,
    setItem: (key: string, value: string) => { storedWrites.push([key, value]); },
  };

  const context = vm.createContext({
    document,
    window: { matchMedia: () => ({ matches: false }), location: { href: '' } },
    localStorage,
    navigator: {},
    fetch: async () => ({ ok: false, json: async () => ({}) }),
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    performance,
    Blob,
  });
  new vm.Script(readFileSync(SCRIPT, 'utf8'), { filename: SCRIPT }).runInContext(context);
  return { attributes, themeListeners, storedWrites };
}

describe('landing theme toggle guard', () => {
  it('does not throw when the page has no #theme-toggle element', () => {
    expect(() => runLandingScript()).not.toThrow();
  });

  it('still toggles the theme when #theme-toggle exists', () => {
    const run = runLandingScript({ withThemeToggle: true });
    expect(run.themeListeners).toHaveLength(1);
    run.themeListeners[0]();
    expect(run.attributes.get('data-theme')).toBe('dark');
    expect(run.storedWrites).toEqual([['achiote-theme', 'dark']]);
  });
});
