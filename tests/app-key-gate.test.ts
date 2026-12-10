import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';

// 2026-12-10, card t_1e3e7c5b. On the hosted demo an anonymous visitor who sent a memory got a 401
// and the sentence "Something interrupted the researcher", while the page said "Free · no signup".
// The demo checks keys (Product, 2026-12-10), so the page has to tell the truth:
//   - before anything is sent, GET /health (public, reports authEnabled) says whether this server
//     checks keys. If it does, the page shows a key field and sends the key as x-api-key.
//   - if it does not, the page reads and behaves exactly as before.
//   - a refused ask is named plainly: key missing, key not accepted, or a server that takes no key.
//
// CI has no browser. The decision table is tested pure (product-app.js), and the page script
// (research-app.js) is run for real in a vm context against a small fake DOM and a fake fetch. The
// real-browser proof for the card lives in its comments; these tests keep the behaviour in CI.

const read = (path: string) => fs.readFileSync(path, 'utf8');
const productAppSource = () => read('docs/landing/product-app.js');
const researchAppSource = () => read('docs/landing/research-app.js');
const appHtml = () => read('docs/landing/app.html');

const OPEN_NOTE = 'Free · no signup · your words stay your words';
const FORBIDDEN_FOR_REFUSALS = ['Something interrupted the researcher', 'The public demo should be open'];

type ProductApp = {
  keyRequirementFromHealth(health: unknown): boolean | null;
  composerNote(keyRequirement: boolean | null): string;
  explainRefusedAsk(status: number, keyRequirement: boolean | null, keySent: boolean): string;
};

function loadProductApp(): ProductApp {
  const context = vm.createContext({ window: {} });
  vm.runInContext(productAppSource(), context);
  return (context.window as { AchioteProductApp: ProductApp }).AchioteProductApp;
}

describe('key gate decisions (product-app.js, pure)', () => {
  it('reads the key requirement from the public /health body and never guesses', () => {
    const app = loadProductApp();
    expect(app.keyRequirementFromHealth({ status: 'ok', authEnabled: true })).toBe(true);
    expect(app.keyRequirementFromHealth({ authEnabled: false })).toBe(false);
    for (const unanswered of [null, undefined, 'authEnabled', 1, [], {}, { status: 'ok' }, { authEnabled: 'true' }, { authEnabled: 'false' }, { authEnabled: 1 }]) {
      expect(app.keyRequirementFromHealth(unanswered), JSON.stringify(unanswered) ?? String(unanswered)).toBeNull();
    }
  });

  it('keeps the line under the composer true for this server', () => {
    const app = loadProductApp();
    // Server checks keys: no "Free", and the line says something about the key.
    expect(app.composerNote(true)).not.toContain('Free');
    expect(app.composerNote(true)).not.toContain('no signup');
    expect(app.composerNote(true)).toMatch(/key/i);
    // Server checks no keys: exactly the sentence the page shipped before this card.
    expect(app.composerNote(false)).toBe(OPEN_NOTE);
    // /health did not answer: the page may not claim "Free".
    expect(app.composerNote(null)).not.toContain('Free');
    for (const note of [app.composerNote(true), app.composerNote(false), app.composerNote(null)]) {
      expect(note).toContain('your words stay your words');
    }
  });

  it('names a refused ask by what the page knows, and leaves other statuses to the caller', () => {
    const app = loadProductApp();
    const missing = app.explainRefusedAsk(401, true, false);
    const rejected = app.explainRefusedAsk(401, true, true);
    const closed = app.explainRefusedAsk(401, false, false);
    const forbidden = app.explainRefusedAsk(403, true, true);

    expect(missing).toMatch(/API key/);
    expect(rejected).toMatch(/did not accept that key/);
    expect(closed).toMatch(/does not ask for a key/);
    expect(forbidden).toMatch(/refused the request/);
    expect(new Set([missing, rejected, closed, forbidden]).size).toBe(4);

    // /health never answered: a 401 still splits on whether a key was entered.
    expect(app.explainRefusedAsk(401, null, false)).toBe(missing);
    expect(app.explainRefusedAsk(401, null, true)).toBe(rejected);
    // A server that said it checks no keys cannot be refusing a key.
    expect(app.explainRefusedAsk(401, false, true)).toBe(closed);
    for (const keyRequirement of [true, false, null]) {
      expect(app.explainRefusedAsk(403, keyRequirement, false)).toBe(forbidden);
      expect(app.explainRefusedAsk(403, keyRequirement, true)).toBe(forbidden);
    }
    for (const status of [400, 402, 404, 408, 413, 415, 429, 500, 502, 503, 0]) {
      expect(app.explainRefusedAsk(status, true, false), String(status)).toBe('');
    }

    const words = [missing, rejected, closed, forbidden].join('\n');
    for (const sentence of FORBIDDEN_FOR_REFUSALS) expect(words).not.toContain(sentence);
    expect(words).not.toMatch(/demo/i);
    // rules.md section 14: website copy uses no em dash, en dash or exclamation point.
    expect(words).not.toMatch(/[—–!]/);
  });
});

/* ------------------------- fake DOM and fake fetch ------------------------- */

type Handler = (event?: Record<string, unknown>) => void;
type FetchCall = { url: string; method: string; headers: Record<string, string>; cache?: string };

class FakeElement {
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  hidden = false;
  disabled = false;
  styleProps: Record<string, string> = {};
  focusCount = 0;
  selectCount = 0;
  private classes = new Set<string>();
  private text = '';
  private fieldValue = '';
  private listeners: Record<string, Handler[]> = {};

  constructor(private doc: FakeDocument, public id: string) {}

  get className(): string { return [...this.classes].join(' '); }
  set className(value: string) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)); }
  get classList() {
    const classes = this.classes;
    return {
      add: (...names: string[]) => { names.forEach((name) => classes.add(name)); },
      remove: (...names: string[]) => { names.forEach((name) => classes.delete(name)); },
      contains: (name: string) => classes.has(name),
    };
  }
  get value(): string { return this.fieldValue; }
  set value(value: string) { this.fieldValue = String(value); }
  get textContent(): string { return this.text + this.children.map((child) => child.textContent).join(''); }
  set textContent(value: string) { this.text = String(value); this.children = []; }
  set innerHTML(_markup: string) { this.children = []; this.text = ''; }
  get lastElementChild(): FakeElement | null { return this.children[this.children.length - 1] ?? null; }
  appendChild(child: FakeElement): FakeElement {
    if (child.parentNode) child.parentNode.children = child.parentNode.children.filter((sibling) => sibling !== child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  remove(): void {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((sibling) => sibling !== this);
    this.parentNode = null;
  }
  /** Class selectors only, direct children only: the page asks for `.typing`. */
  querySelector(selector: string): FakeElement | null {
    return this.children.find((child) => child.classList.contains(selector.replace(/^\./, ''))) ?? null;
  }
  setAttribute(name: string, value: string): void { if (name === 'hidden' && value !== 'false') this.hidden = true; }
  addEventListener(type: string, handler: Handler): void { (this.listeners[type] ??= []).push(handler); }
  dispatch(type: string, event: Record<string, unknown> = {}): void { for (const handler of this.listeners[type] ?? []) handler(event); }
  focus(): void { this.focusCount += 1; this.doc.activeElement = this; }
  select(): void { this.selectCount += 1; }
  scrollIntoView(): void { /* layout is the browser's job */ }
  getBoundingClientRect(): { height: number } { return { height: 36 }; }
  get style(): { setProperty(name: string, value: string): void } {
    return { setProperty: (name, value) => { this.styleProps[name] = value; } };
  }
}

class FakeDocument {
  activeElement: FakeElement | null = null;
  private readonly byId = new Map<string, FakeElement>();
  createElement: (tag: string) => FakeElement = () => new FakeElement(this, '');
  getElementById: (id: string) => FakeElement | null = (id) => this.byId.get(id) ?? null;
  querySelectorAll: (selector: string) => FakeElement[] = () => [];
  add(ids: string[]): void { for (const id of ids) this.byId.set(id, new FakeElement(this, id)); }
}

type Health = 'key' | 'open' | 'fail' | 'not-json' | 'no-field';
type AskReply = number | 'network';
type Page = {
  el: Record<string, FakeElement>;
  thread: FakeElement;
  doc: FakeDocument;
  calls: FetchCall[];
  telemetry: string[];
  settle(): Promise<void>;
};

async function settleTurns(): Promise<void> {
  for (let turn = 0; turn < 12; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

function jsonResponse(body: unknown, ok = true, status = 200): Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }> {
  return Promise.resolve({ ok, status, json: () => Promise.resolve(body) });
}

/** Run the real page scripts against a fake DOM and a fake fetch. */
function loadPage(options: { health: Health; ask?: AskReply; productApp?: boolean }): Page {
  const doc = new FakeDocument();
  const ids = ['thread', 'welcome', 'composer-input', 'send-btn', 'mic-btn', 'voice-status', 'key-gate', 'api-key', 'app-note'];
  doc.add(ids);
  // Start from what app.html ships: the gate and the mic carry `hidden`, and the note is the static
  // line (both pinned by the markup tests below).
  doc.getElementById('key-gate')!.hidden = true;
  doc.getElementById('mic-btn')!.hidden = true;
  doc.getElementById('app-note')!.textContent = /<p class="app-note" id="app-note">([^<]*)<\/p>/.exec(appHtml())?.[1] ?? '';
  const gateLabel = /<label class="key-gate-label" for="api-key">([^<]*)<\/label>/.exec(appHtml())?.[1];
  const shippedLabel = doc.createElement('label');
  shippedLabel.textContent = gateLabel ?? '';
  doc.getElementById('key-gate')!.appendChild(shippedLabel);
  const calls: FetchCall[] = [];
  const telemetry: string[] = [];
  const sandbox: Record<string, unknown> = {
    document: doc,
    navigator: {},
    AchioteTelemetry: { track: (event: string) => { telemetry.push(event); } },
    fetch: (url: string, init?: { method?: string; headers?: Record<string, string>; cache?: string }) => {
      calls.push({ url, method: init?.method ?? 'GET', headers: init?.headers ?? {}, cache: init?.cache });
      if (url.startsWith('/health')) {
        if (options.health === 'fail') return Promise.reject(new Error('network down'));
        if (options.health === 'not-json') return Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new Error('not json')) });
        if (options.health === 'no-field') return jsonResponse({ status: 'ok' });
        return jsonResponse({ status: 'ok', authEnabled: options.health === 'key' });
      }
      if (url === '/ask') {
        if (options.ask === 'network') return Promise.reject(new Error('network down'));
        return jsonResponse({ error: 'refused' }, false, typeof options.ask === 'number' ? options.ask : 500);
      }
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    },
  };
  const context = vm.createContext(sandbox);
  // Scripts reach the page through `window`; here that is the context's global object.
  sandbox.window = sandbox;
  if (options.productApp !== false) vm.runInContext(productAppSource(), context);
  vm.runInContext(researchAppSource(), context);
  const el = Object.fromEntries(ids.map((id) => [id, doc.getElementById(id)!]));
  return { el, thread: el.thread!, doc, calls, telemetry, settle: settleTurns };
}

function askCalls(page: Page): FetchCall[] { return page.calls.filter((call) => call.url === '/ask'); }
function healthCalls(page: Page): FetchCall[] { return page.calls.filter((call) => call.url.startsWith('/health')); }

/** Every `.ai-text` block in the thread, in order: the page's own words and the streamed answers. */
function textBlocks(el: FakeElement): FakeElement[] {
  const own = el.className.split(/\s+/).includes('ai-text') ? [el] : [];
  return [...own, ...el.children.flatMap(textBlocks)];
}
function lastText(page: Page): string { return textBlocks(page.thread).at(-1)?.textContent ?? ''; }

function sendMemory(page: Page, memory: string): void {
  page.el['composer-input']!.value = memory;
  page.el['send-btn']!.dispatch('click');
}

describe('/app page: the key requirement shows before send (research-app.js run in a fake DOM)', () => {
  it('ACCEPTANCE 1: on a server that requires a key, a fresh page shows the statement and the field before send, and never says "Free · no signup"', async () => {
    const page = loadPage({ health: 'key' });
    // Before /health answers the page shows the shipped state: field hidden, no claim either way.
    expect(page.el['key-gate']!.hidden).toBe(true);
    expect(page.el['app-note']!.textContent).not.toContain('Free');
    await page.settle();

    expect(page.el['key-gate']!.hidden).toBe(false);
    expect(page.el['key-gate']!.textContent).toMatch(/API key/);
    expect(page.el['api-key']!.id).toBe('api-key');
    expect(page.el['app-note']!.textContent).not.toContain('Free · no signup');
    expect(page.el['app-note']!.textContent).toMatch(/key/i);
    // Nothing was sent to /ask to learn this.
    expect(askCalls(page)).toHaveLength(0);
    expect(healthCalls(page)).toHaveLength(1);
    expect(healthCalls(page)[0]!.cache).toBe('no-store');
    // The gate makes the sticky composer taller, so the thread reserves the same height (36 + 8 gap).
    expect(page.thread.styleProps['--key-gate-height']).toBe('44px');
  });

  it('ACCEPTANCE 2: on a server that does not require a key, the note is the old sentence and there is no key field', async () => {
    const page = loadPage({ health: 'open', ask: 500 });
    await page.settle();

    expect(page.el['key-gate']!.hidden).toBe(true);
    expect(page.el['app-note']!.textContent).toBe(OPEN_NOTE);
    expect(page.thread.styleProps['--key-gate-height']).toBeUndefined();

    // A send goes out as before: no x-api-key header, and a non-refusal failure keeps the old sentence.
    sendMemory(page, 'A soup my grandmother made');
    await page.settle();
    expect(askCalls(page)).toHaveLength(1);
    expect(askCalls(page)[0]!.headers['x-api-key']).toBeUndefined();
    expect(lastText(page)).toBe('Something interrupted the researcher. Give it another try in a moment.');
    expect(page.el['send-btn']!.disabled).toBe(false);
  });

  it('ACCEPTANCE 3: a 401 from /ask is named on the page; neither forbidden sentence appears', async () => {
    const page = loadPage({ health: 'key', ask: 401 });
    await page.settle();
    page.el['api-key']!.value = '  sk-wrong-key  ';
    sendMemory(page, 'A cold drink from childhood');
    await page.settle();

    // The typed key travels as x-api-key, trimmed.
    expect(askCalls(page)).toHaveLength(1);
    expect(askCalls(page)[0]!.headers['x-api-key']).toBe('sk-wrong-key');
    // The page says the key was not accepted.
    expect(lastText(page)).toMatch(/did not accept that key/);
    expect(textBlocks(page.thread).map((block) => block.textContent).join('\n')).not.toContain('Something interrupted the researcher');
    expect(page.thread.textContent).not.toContain('The public demo should be open');
    expect(page.el['send-btn']!.disabled).toBe(false);
    // The refused words come back, so "send again" is possible without retyping.
    expect(page.el['composer-input']!.value).toBe('A cold drink from childhood');
    // Focus stays on the key field after the turn ends.
    expect(page.doc.activeElement).toBe(page.el['api-key']);
    expect(page.telemetry).toContain('ask_failed');
  });

  it('a send that goes out before /health answers is refused with 401 and then named as a missing key', async () => {
    // A visitor can type faster than /health answers. That request travels without a key.
    const page = loadPage({ health: 'key', ask: 401 });
    page.el['app-note']!.textContent = 'No signup · your words stay your words';
    sendMemory(page, 'A leaf-wrapped thing we lost');
    expect(askCalls(page)).toHaveLength(1);
    expect(askCalls(page)[0]!.headers['x-api-key']).toBeUndefined();
    await page.settle();

    expect(lastText(page)).toMatch(/needs an API key/);
    expect(lastText(page)).toMatch(/key field/);
    expect(textBlocks(page.thread).map((block) => block.textContent).join('\n')).not.toContain('Something interrupted the researcher');
    expect(page.el['key-gate']!.hidden).toBe(false);
    expect(page.el['composer-input']!.value).toBe('A leaf-wrapped thing we lost');
  });

  it('when /health cannot be read, the page claims nothing, and a 401 then reveals the key field', async () => {
    for (const health of ['fail', 'not-json', 'no-field'] as const) {
      const page = loadPage({ health, ask: 401 });
      await page.settle();
      expect(page.el['key-gate']!.hidden, health).toBe(true);
      expect(page.el['app-note']!.textContent, health).not.toContain('Free');
      expect(page.el['app-note']!.textContent, health).not.toMatch(/key/i);

      sendMemory(page, 'A soup my grandmother made');
      await page.settle();
      expect(askCalls(page), health).toHaveLength(1);
      expect(askCalls(page)[0]!.headers['x-api-key'], health).toBeUndefined();
      expect(page.el['key-gate']!.hidden, health).toBe(false);
      expect(lastText(page), health).toMatch(/needs an API key/);
      expect(page.el['app-note']!.textContent, health).not.toContain('Free');
      expect(page.el['composer-input']!.value, health).toBe('A soup my grandmother made');
      expect(page.el['api-key']!.focusCount, health).toBe(1);
    }
  });

  it('on a server that checks keys, a send with no key entered never reaches /ask and keeps the words', async () => {
    const page = loadPage({ health: 'key', ask: 401 });
    await page.settle();
    sendMemory(page, 'A soup my grandmother made');
    await page.settle();

    expect(askCalls(page)).toHaveLength(0);
    expect(page.telemetry).not.toContain('ask_started');
    expect(lastText(page)).toMatch(/needs an API key/);
    expect(page.thread.textContent).not.toContain('A soup my grandmother made'); // no unanswered user bubble
    expect(page.el['composer-input']!.value).toBe('A soup my grandmother made');
    expect(page.el.welcome!.classList.contains('hide')).toBe(true);
    expect(page.doc.activeElement).toBe(page.el['api-key']);
    expect(page.el['send-btn']!.disabled).toBe(false);

    // Pressing send again does not stack a second notice.
    sendMemory(page, 'A soup my grandmother made');
    await page.settle();
    expect(textBlocks(page.thread)).toHaveLength(1);

    // Once the key is in the field, the same words go out with it.
    page.el['api-key']!.value = 'sk-good-key';
    sendMemory(page, 'A soup my grandmother made');
    await page.settle();
    expect(askCalls(page)).toHaveLength(1);
    expect(askCalls(page)[0]!.headers['x-api-key']).toBe('sk-good-key');
    expect(textBlocks(page.thread).at(-1)?.textContent).toMatch(/did not accept that key/);
  });

  it('a 401 from a server that said it checks no keys is not described as a key problem', async () => {
    const page = loadPage({ health: 'open', ask: 401 });
    await page.settle();
    page.el['api-key']!.value = 'sk-any-key';
    sendMemory(page, 'A cold drink from childhood');
    await page.settle();

    expect(lastText(page)).toMatch(/not open to visitors/);
    expect(lastText(page)).not.toMatch(/needs an API key|accept that key/);
    expect(page.el['key-gate']!.hidden).toBe(true);
    expect(page.el['app-note']!.textContent).toBe(OPEN_NOTE);
    expect(textBlocks(page.thread).map((block) => block.textContent).join('\n')).not.toContain('Something interrupted the researcher');
  });

  it('a 403 is described as a refusal that no key changes', async () => {
    for (const health of ['key', 'open', 'fail'] as const) {
      const page = loadPage({ health, ask: 403 });
      await page.settle();
      page.el['api-key']!.value = 'sk-some-key';
      sendMemory(page, 'A cold drink from childhood');
      await page.settle();
      expect(lastText(page), health).toMatch(/refused the request/);
      expect(textBlocks(page.thread).map((block) => block.textContent).join('\n'), health).not.toContain('Something interrupted the researcher');
    }
  });

  it('keeps the old sentence for failures that are not refusals', async () => {
    for (const ask of [429, 500, 'network'] as const) {
      const page = loadPage({ health: 'key', ask });
      await page.settle();
      page.el['api-key']!.value = 'sk-good-key';
      sendMemory(page, 'A soup my grandmother made');
      await page.settle();
      expect(lastText(page), String(ask)).toBe('Something interrupted the researcher. Give it another try in a moment.');
      expect(page.el['composer-input']!.value, String(ask)).toBe('');
      expect(page.doc.activeElement, String(ask)).toBe(page.el['composer-input']);
    }
  });

  it('still names the key for a 401 when product-app.js did not load', async () => {
    const page = loadPage({ health: 'fail', ask: 401, productApp: false });
    await page.settle();
    sendMemory(page, 'A soup my grandmother made');
    await page.settle();
    expect(lastText(page)).toMatch(/needs an API key/);
    expect(lastText(page)).not.toContain('Something interrupted the researcher');
  });
});

describe('/app markup: the gate ships hidden and the static page claims nothing false', () => {
  it('ships the key gate hidden, with a visible statement as the label of the field', () => {
    const html = appHtml();
    expect(html).toMatch(/<div class="key-gate" id="key-gate" hidden>/);
    expect(html).toMatch(/<label class="key-gate-label" for="api-key">[^<]*API key[^<]*<\/label>/);
    expect(html).toMatch(/<input id="api-key" type="password" autocomplete="off"[^>]*>/);
    // One row of the composer bar, first in it, so the statement and the field are on screen with
    // the send button and the composer grows by one row rather than by a second card.
    expect(html).toMatch(/<div class="composer-bar">\s*<div class="key-gate" id="key-gate" hidden>/);
    // `hidden` must win over the display value on .key-gate (the #mic-btn lesson).
    expect(html).toContain('#key-gate[hidden] { display: none; }');
  });

  it('never ships "Free · no signup" as static text: that claim waits for /health', () => {
    const html = appHtml();
    expect(html).not.toContain('Free · no signup');
    expect(html).not.toContain('The public demo should be open');
    // The static line is true on every server.
    expect(html).toContain('No signup · your words stay your words');
    // The old sentence comes back, word for word, only when the server says it checks no keys.
    expect(productAppSource()).toContain(`noteOpen: '${OPEN_NOTE}'`);
  });

  it('never writes the key to browser storage', () => {
    expect(researchAppSource()).not.toMatch(/localStorage|sessionStorage|document\.cookie/);
    expect(researchAppSource()).toContain("if (key) h['x-api-key'] = key;");
  });

  it('loads the changed scripts under new cache-busters', () => {
    expect(appHtml()).toContain('product-app.js?v=2');
    expect(appHtml()).toContain('research-app.js?v=15');
  });
});
