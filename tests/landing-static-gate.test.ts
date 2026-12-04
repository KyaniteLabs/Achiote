import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Static gate for docs/landing. Replaces the screenshot-review prose that let
// /receipt ship without an icon link (favicon 404) and #composer-input without
// a focus ring (2026-11-28).

const LANDING = resolve(import.meta.dirname, '..', 'docs', 'landing');

function landingPages() {
  return readdirSync(LANDING)
    .filter((name) => name.endsWith('.html'))
    .sort();
}

function iconTargets(html: string) {
  const targets: string[] = [];
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    if (!/\brel\s*=\s*["']?(?:shortcut icon|icon|apple-touch-icon)\b/i.test(tag)) continue;
    const href = /\bhref\s*=\s*["']?([^"'\s>]+)/i.exec(tag)?.[1];
    if (href) targets.push(href);
  }
  return targets;
}

function stripComments(css: string) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

describe('landing static gate', () => {
  it('every landing page declares an icon that resolves, so no browser gets a favicon 404', () => {
    const missing: string[] = [];
    const broken: string[] = [];
    for (const page of landingPages()) {
      const html = readFileSync(resolve(LANDING, page), 'utf8');
      const targets = iconTargets(html);
      if (targets.length === 0) {
        missing.push(page);
        continue;
      }
      for (const target of targets) {
        if (target.startsWith('data:')) continue;
        if (!existsSync(resolve(LANDING, target))) broken.push(`${page} -> ${target}`);
      }
    }
    expect(
      missing.length + broken.length,
      [
        'Landing pages without a working icon link:',
        ...missing.map((page) => `  ${page}: no <link rel="icon"> in <head>`),
        ...broken.map((pair) => `  ${pair}: href does not resolve`),
        'Fix: add `<link rel="icon" href="proof/favicon.svg" />` to the <head> of each page,',
        'or point it at a file that exists under docs/landing. Without it every browser requests',
        '/favicon.ico, which no route serves (the /receipt tastecheck HOLD of 2026-11-28).',
      ].join('\n'),
    ).toBe(0);
  });

  it('every rule that removes an outline pairs with a :focus-visible rule that restores it', () => {
    const css: { selector: string; body: string }[] = [];
    const pages = landingPages();
    for (const page of pages) {
      const html = readFileSync(resolve(LANDING, page), 'utf8');
      for (const block of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
        for (const rule of stripComments(block[1]).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
          css.push({ selector: rule[1].trim(), body: rule[2] });
        }
      }
    }
    const siteCss = resolve(LANDING, 'site.css');
    if (existsSync(siteCss)) {
      for (const rule of stripComments(readFileSync(siteCss, 'utf8')).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        css.push({ selector: rule[1].trim(), body: rule[2] });
      }
    }

    const focusSelectors = new Set<string>();
    for (const { selector, body } of css) {
      if (!/\boutline\s*:/.test(body)) continue;
      for (const part of selector.split(',')) {
        if (/:focus(-visible|-within)?\b/.test(part)) focusSelectors.add(part.trim());
      }
    }

    const offenders: string[] = [];
    for (const { selector, body } of css) {
      if (!/\boutline\s*:\s*(?:none|0)\b/.test(body)) continue;
      for (const part of selector.split(',')) {
        const base = part.trim();
        if (!base || base.startsWith('@')) continue;
        const restored = [...focusSelectors].some(
          (candidate) =>
            candidate === `${base}:focus-visible` ||
            candidate === `${base}:focus` ||
            candidate === `${base}:focus-within`,
        );
        if (!restored) offenders.push(base);
      }
    }

    expect(
      offenders.length,
      [
        'Selectors that remove the outline without restoring a focus indicator:',
        ...offenders.map((selector) => `  ${selector}`),
        'Fix: add a rule for the same selector that draws a visible ring when it has focus,',
        'for example `#field:focus-visible { outline: 2px solid <brand color>; outline-offset: 2px; }`.',
        'A wrapper\'s :focus-within ring does not count: the ring must sit on the focused element',
        '(the #composer-input tastecheck HOLD of 2026-11-28).',
      ].join('\n'),
    ).toBe(0);
  });
});
