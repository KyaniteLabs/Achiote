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
//   - nothing that carries the visitor's words leaves the page until /health has answered. A send
//     attempted before then waits (Security review, 2026-12-10: the first version let it through).
//
// CI has no browser. The decision table is tested pure (product-app.js), and the page script
// (research-app.js) is run for real in a vm context against a small fake dom, fake timers and a
// fake fetch. The real-browser proof for the card lives on the kanban card; these tests keep the
// behaviour in CI.

const read = (path: string) => fs.readFileSync(path, 'utf8');
const productAppSource = () => read('docs/landing/product-app.js');
const researchAppSource = () => read('docs/landing/research-app.js');
const appHtml = () => read('docs/landing/app.html');

const OPEN_NOTE = 'Free · no signup · your words stay your words';
const FORBIDDEN_FOR_REFUSALS = ['Something interrupted the researcher', 'The public demo should be open'];
/** Fragments of the two sentences for a send that waits, and for a /health that cannot be read. */
const WAITING_WORDS = /checking whether this Achiote needs a key/;
const UNKNOWN_WORDS = /could not find out whether this Achiote needs a key/;

type ProductApp = {
  keyRequirementFromHealth(health: unknown): boolean | null;
  composerNote(keyRequirement: boolean | null): string;
  explainRefusedAsk(status: number, keyRequirement: boolean | null, keySent: boolean): string;
  waitingForKeyRequirement(): string;
  keyRequirementUnknown(): string;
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
    // /health did not answer: the page may not claim "Free" or "no signup" (t_1de97ef2).
    expect(app.composerNote(null)).not.toContain('Free');
    expect(app.composerNote(null)).not.toMatch(/no sign ?up/i);
    for (const note of [app.composerNote(true), app.composerNote(false), app.composerNote(null)]) {
      expect(note.toLowerCase()).toContain('your words stay your words');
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

    // The page sends nothing while /health is unanswered, so a 401 cannot reach it with the answer
    // unknown. If one ever does, it still names the key rather than calling it an interruption.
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

  it('says that nothing is sent, both while the answer is waited for and when it cannot be found out', () => {
    const app = loadProductApp();
    const waiting = app.waitingForKeyRequirement();
    const unknown = app.keyRequirementUnknown();
    expect(waiting).toMatch(WAITING_WORDS);
    expect(unknown).toMatch(UNKNOWN_WORDS);
    expect(unknown).toMatch(/nothing was sent/);
    // Neither sentence may be mistaken for a refusal, a failure of the researcher, or an open demo.
    for (const sentence of [waiting, unknown]) {
      for (const banned of [...FORBIDDEN_FOR_REFUSALS, 'accept that key', 'needs an API key']) {
        expect(sentence).not.toContain(banned);
      }
      expect(sentence).not.toMatch(/demo/i);
      expect(sentence).not.toMatch(/[—–!]/);
    }
  });
});

/* --------------------- fake dom, fake timers, fake fetch --------------------- */

type Handler = (event?: Record<string, unknown>) => void;
type FetchCall = { url: string; method: string; headers: Record<string, string>; cache?: string; body?: string };
type JsonResponse = { ok: boolean; status: number; json: () => Promise<unknown> };
type FakeSignal = { aborted: boolean; addEventListener(type: string, handler: () => void): void };
/** Answers one GET /health. `attempt` starts at 1. `signal` fires when the page stops waiting. */
type HealthHandler = (attempt: number, init: { cache?: string; signal?: FakeSignal }) => JsonResponse | Promise<JsonResponse>;
type Health = 'key' | 'open' | 'fail' | 'not-json' | 'no-field' | 'hang';
type AskReply = number | 'network';

class FakeElement {
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  hidden = false;
  disabled = false;
  styleProps: Record<string, string> = {};
  attrs: Record<string, string> = {};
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
  getAttribute(name: string): string | null { return this.attrs[name] ?? null; }
  setAttribute(name: string, value: string): void { if (name === 'hidden' && value !== 'false') this.hidden = true; }
  addEventListener(type: string, handler: Handler): void { (this.listeners[type] ??= []).push(handler); }
  dispatch(type: string, event: Record<string, unknown> = {}): void {
    for (const handler of this.listeners[type] ?? []) handler({ preventDefault: () => {}, ...event });
  }
  focus(): void {
    // As in a browser: an element that is hidden, or inside something hidden, cannot take the focus.
    for (let node: FakeElement | null = this; node; node = node.parentNode) if (node.hidden) return;
    this.focusCount += 1;
    this.doc.activeElement = this;
  }
  select(): void { this.selectCount += 1; }
  scrollIntoView(): void { /* layout is the browser's job */ }
  getBoundingClientRect(): { height: number } { return { height: 36 }; }
  get style(): { setProperty(name: string, value: string): void } {
    return { setProperty: (name, value) => { this.styleProps[name] = String(value); } };
  }
}

class FakeDocument {
  activeElement: FakeElement | null = null;
  /** Buttons with class `suggestion`, returned to the page's querySelectorAll('.suggestion'). */
  suggestions: FakeElement[] = [];
  private readonly byId = new Map<string, FakeElement>();
  createElement: (tag: string) => FakeElement = () => new FakeElement(this, '');
  getElementById: (id: string) => FakeElement | null = (id) => this.byId.get(id) ?? null;
  querySelectorAll: (selector: string) => FakeElement[] = (selector) => (selector === '.suggestion' ? this.suggestions : []);
  add(ids: string[]): void { for (const id of ids) this.byId.set(id, new FakeElement(this, id)); }
}

/** AbortController as the page uses it: a signal the page can abort a fetch with. */
class FakeAbortController {
  readonly signal: FakeSignal & { handlers: Array<() => void> } = {
    aborted: false,
    handlers: [],
    addEventListener(type: string, handler: () => void) { if (type === 'abort') this.handlers.push(handler); },
  };
  abort(): void {
    this.signal.aborted = true;
    this.signal.handlers.forEach((handler) => handler());
  }
}

type Timer = { id: number; ms: number; fn: () => void };

type Page = {
  el: Record<string, FakeElement>;
  thread: FakeElement;
  doc: FakeDocument;
  calls: FetchCall[];
  telemetry: string[];
  settle(): Promise<void>;
  /** Run the oldest pending timer that has this delay, as the browser would when it fires. */
  fireTimer(ms: number): void;
  /** Delays of the timers the page has pending, oldest first. */
  pendingTimers(): number[];
  /** How many times the page asked for the microphone. */
  mediaRequests(): number;
};

async function settleTurns(): Promise<void> {
  for (let turn = 0; turn < 12; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

function jsonResponse(body: unknown, ok = true, status = 200): JsonResponse {
  return { ok, status, json: () => Promise.resolve(body) };
}

const HEALTH_REPLIES: Record<Health, HealthHandler> = {
  key: () => jsonResponse({ status: 'ok', authEnabled: true }),
  open: () => jsonResponse({ status: 'ok', authEnabled: false }),
  fail: () => Promise.reject(new Error('network down')),
  'not-json': () => ({ ok: true, status: 200, json: () => Promise.reject(new Error('not json')) }),
  'no-field': () => jsonResponse({ status: 'ok' }),
  // The request stays open until the page gives up waiting on it.
  hang: (_attempt, init) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(new Error('The operation was aborted.')));
  }),
};

/** Run the real page scripts against a fake dom, fake timers and a fake fetch. */
function loadPage(options: {
  health: Health | HealthHandler;
  ask?: AskReply;
  productApp?: boolean;
  /**
   * Make the browser's recording APIs exist, and /voice/status report speech-to-text ready.
   * `slow-status` answers /voice/status after /health, the other way round from the usual order.
   */
  voice?: boolean | 'slow-status';
  /** Example prompts on the page, tapped by the visitor before any typing. */
  suggestions?: string[];
}): Page {
  const doc = new FakeDocument();
  for (const text of options.suggestions ?? []) {
    const suggestion = doc.createElement('button');
    suggestion.textContent = text;
    doc.suggestions.push(suggestion);
  }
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
  const gate = doc.getElementById('key-gate')!;
  gate.appendChild(shippedLabel);
  // As in the markup: the field sits inside the gate, so a hidden gate hides the field.
  gate.appendChild(doc.getElementById('api-key')!);
  const calls: FetchCall[] = [];
  const telemetry: string[] = [];
  const timers: Timer[] = [];
  let nextTimerId = 1;
  let mediaRequests = 0;
  const health: HealthHandler = typeof options.health === 'function' ? options.health : HEALTH_REPLIES[options.health];
  const sandbox: Record<string, unknown> = {
    document: doc,
    navigator: options.voice ? {
      mediaDevices: { getUserMedia: () => { mediaRequests += 1; return Promise.resolve({}); } },
    } : {},
    MediaRecorder: options.voice ? class {} : undefined,
    AbortController: FakeAbortController,
    AchioteTelemetry: { track: (event: string) => { telemetry.push(event); } },
    setTimeout: (fn: () => void, ms?: number) => {
      const id = nextTimerId++;
      timers.push({ id, ms: ms ?? 0, fn });
      return id;
    },
    clearTimeout: (id: number) => {
      const at = timers.findIndex((timer) => timer.id === id);
      if (at >= 0) timers.splice(at, 1);
    },
    fetch: (url: string, init?: { method?: string; headers?: Record<string, string>; cache?: string; body?: string; signal?: FakeSignal }) => {
      calls.push({ url, method: init?.method ?? 'GET', headers: init?.headers ?? {}, cache: init?.cache, body: init?.body });
      if (url.startsWith('/health')) {
        const attempt = calls.filter((call) => call.url.startsWith('/health')).length;
        return Promise.resolve(health(attempt, { cache: init?.cache, signal: init?.signal }));
      }
      if (url === '/voice/status' && options.voice) {
        const reply = () => jsonResponse({ stt: { ready: true } });
        return options.voice === 'slow-status'
          ? new Promise((resolve) => setImmediate(() => resolve(reply())))
          : Promise.resolve(reply());
      }
      if (url === '/ask') {
        if (options.ask === 'network') return Promise.reject(new Error('network down'));
        return Promise.resolve(jsonResponse({ error: 'refused' }, false, typeof options.ask === 'number' ? options.ask : 500));
      }
      return Promise.resolve(jsonResponse({}, false, 404));
    },
  };
  const context = vm.createContext(sandbox);
  // Scripts reach the page through `window`; here that is the context's global object.
  sandbox.window = sandbox;
  if (options.productApp !== false) vm.runInContext(productAppSource(), context);
  vm.runInContext(researchAppSource(), context);
  const el = Object.fromEntries(ids.map((id) => [id, doc.getElementById(id)!]));
  return {
    el,
    thread: el['thread']!,
    doc,
    calls,
    telemetry,
    settle: settleTurns,
    fireTimer: (ms) => {
      const at = timers.findIndex((timer) => timer.ms === ms);
      if (at === -1) throw new Error(`no timer of ${ms} ms is pending (pending: ${timers.map((timer) => timer.ms).join(', ') || 'none'})`);
      const [timer] = timers.splice(at, 1);
      timer!.fn();
    },
    pendingTimers: () => timers.map((timer) => timer.ms),
    mediaRequests: () => mediaRequests,
  };
}

function askCalls(page: Page): FetchCall[] { return page.calls.filter((call) => call.url === '/ask'); }
function healthCalls(page: Page): FetchCall[] { return page.calls.filter((call) => call.url.startsWith('/health')); }
/** Every request the page made, without the cache-busting query or the headers. */
function routes(page: Page): string[] { return page.calls.map((call) => `${call.method} ${call.url.split('?')[0]}`); }
/** What the page asked at load. Neither request carries anything of the visitor's. */
const LOAD_REQUESTS = ['GET /voice/status', 'GET /health'];

/** Every `.ai-text` block in the thread, in order: the page's own words and the streamed answers. */
function textBlocks(el: FakeElement): FakeElement[] {
  const own = el.className.split(/\s+/).includes('ai-text') ? [el] : [];
  return [...own, ...el.children.flatMap(textBlocks)];
}
function lastText(page: Page): string { return textBlocks(page.thread).at(-1)?.textContent ?? ''; }
function pageWords(page: Page): string { return textBlocks(page.thread).map((block) => block.textContent).join('\n'); }

function sendMemory(page: Page, memory: string): void {
  page.el['composer-input']!.value = memory;
  page.el['send-btn']!.dispatch('click');
}

/** A /health that answers only when the test calls `answer`. */
function deferredHealth(): { health: HealthHandler; answer(body: { authEnabled: boolean }): void } {
  let answer!: (body: { authEnabled: boolean }) => void;
  const health: HealthHandler = () => new Promise<JsonResponse>((resolve) => {
    answer = (body) => resolve(jsonResponse({ status: 'ok', ...body }));
  });
  return { health, answer: (body) => answer(body) };
}

describe('/app page: the key requirement shows before send (research-app.js run in a fake dom)', () => {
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
    // The give-up timer for /health is gone once it answered: nothing fires later.
    expect(page.pendingTimers()).toEqual([]);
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
    expect(pageWords(page)).not.toContain('Something interrupted the researcher');
    expect(page.thread.textContent).not.toContain('The public demo should be open');
    expect(page.el['send-btn']!.disabled).toBe(false);
    // The refused words come back, so "send again" is possible without retyping.
    expect(page.el['composer-input']!.value).toBe('A cold drink from childhood');
    // Focus stays on the key field after the turn ends.
    expect(page.doc.activeElement).toBe(page.el['api-key']);
    expect(page.telemetry).toContain('ask_failed');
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
    expect(pageWords(page)).not.toContain('Something interrupted the researcher');
  });

  it('a 403 is described as a refusal that no key changes', async () => {
    // 'fail' here is a /health that fails every time: the page gives up, so the send is never made
    // and no 403 exists to describe. The two readable answers cover the sentence.
    for (const health of ['key', 'open'] as const) {
      const page = loadPage({ health, ask: 403 });
      await page.settle();
      page.el['api-key']!.value = 'sk-some-key';
      sendMemory(page, 'A cold drink from childhood');
      await page.settle();
      expect(lastText(page), health).toMatch(/refused the request/);
      expect(pageWords(page), health).not.toContain('Something interrupted the researcher');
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
});

describe('/app page: nothing that carries the visitor\'s words leaves before /health has answered', () => {
  it('a send attempted before /health answers makes zero /ask calls, then goes out once the answer is "no key needed"', async () => {
    const gate = deferredHealth();
    const page = loadPage({ health: gate.health, ask: 500 });
    sendMemory(page, 'A soup my grandmother made');
    // Pressing Enter again while the answer is pending changes nothing.
    page.el['composer-input']!.dispatch('keydown', { key: 'Enter' });
    await page.settle();

    // The only requests that left the page are the two public ones it makes at load.
    expect(routes(page)).toEqual(LOAD_REQUESTS);
    expect(page.telemetry).not.toContain('ask_started');
    // The words are still in the composer, and the page has said nothing yet.
    expect(page.el['composer-input']!.value).toBe('A soup my grandmother made');
    expect(textBlocks(page.thread)).toHaveLength(0);
    expect(page.el.welcome!.classList.contains('hide')).toBe(false);
    // One message timer, however many presses. Pending: the give-up timer on /health, and it.
    expect(page.pendingTimers()).toEqual([5000, 600]);

    gate.answer({ authEnabled: false });
    await page.settle();
    // After the answer the waiting send takes the ordinary path: out, with no key header.
    expect(askCalls(page)).toHaveLength(1);
    expect(JSON.parse(askCalls(page)[0]!.body ?? '{}')).toMatchObject({ message: 'A soup my grandmother made' });
    expect(askCalls(page)[0]!.headers['x-api-key']).toBeUndefined();
    expect(page.el['composer-input']!.value).toBe('');
    expect(page.el['key-gate']!.hidden).toBe(true);
    expect(page.el['app-note']!.textContent).toBe(OPEN_NOTE);
    expect(healthCalls(page)).toHaveLength(1);
    // Nothing is left to fire later.
    expect(page.pendingTimers()).toEqual([]);
  });

  it('a send attempted before /health answers is refused by name, never sent, once the answer is "key needed"', async () => {
    const gate = deferredHealth();
    const page = loadPage({ health: gate.health, ask: 401 });
    sendMemory(page, 'A leaf-wrapped thing we lost');
    await page.settle();
    expect(routes(page)).toEqual(LOAD_REQUESTS);

    gate.answer({ authEnabled: true });
    await page.settle();
    // The statement and the field are on the page before the page says anything about a key.
    expect(page.el['key-gate']!.hidden).toBe(false);
    expect(page.el['app-note']!.textContent).not.toContain('Free');
    // The server was never asked, so there was no 401 to read: the page knew.
    expect(askCalls(page)).toHaveLength(0);
    expect(page.telemetry).not.toContain('ask_started');
    expect(lastText(page)).toMatch(/needs an API key/);
    expect(lastText(page)).toMatch(/key field/);
    for (const banned of [...FORBIDDEN_FOR_REFUSALS, 'One moment']) {
      expect(page.thread.textContent).not.toContain(banned);
    }
    expect(page.el['composer-input']!.value).toBe('A leaf-wrapped thing we lost');
    expect(page.doc.activeElement).toBe(page.el['api-key']);
  });

  it('a waiting send goes out with the key when the answer is "key needed" and a key is in the field', async () => {
    const gate = deferredHealth();
    const page = loadPage({ health: gate.health, ask: 401 });
    sendMemory(page, 'A cold drink from childhood');
    await page.settle();
    page.el['api-key']!.value = 'sk-some-key';
    gate.answer({ authEnabled: true });
    await page.settle();

    expect(askCalls(page)).toHaveLength(1);
    expect(askCalls(page)[0]!.headers['x-api-key']).toBe('sk-some-key');
    expect(lastText(page)).toMatch(/did not accept that key/);
  });

  it('the words in the composer when the answer lands are the words that go out', async () => {
    // Typed more while waiting: the edit is what goes out, not the words at the first press.
    const edited = deferredHealth();
    const page = loadPage({ health: edited.health, ask: 500 });
    sendMemory(page, 'A soup  ');
    await page.settle();
    // While it waits, the page leaves the typed words exactly as they were typed.
    expect(page.el['composer-input']!.value).toBe('A soup  ');
    page.el['composer-input']!.value = 'A soup my grandmother made on Sundays';
    edited.answer({ authEnabled: false });
    await page.settle();
    expect(askCalls(page)).toHaveLength(1);
    expect(JSON.parse(askCalls(page)[0]!.body ?? '{}')).toMatchObject({ message: 'A soup my grandmother made on Sundays' });

    // Deleted while waiting: the visitor took the send back, so nothing goes out.
    const deleted = deferredHealth();
    const second = loadPage({ health: deleted.health, ask: 500 });
    sendMemory(second, 'A soup my grandmother made');
    await second.settle();
    second.el['composer-input']!.value = '';
    deleted.answer({ authEnabled: false });
    await second.settle();
    expect(askCalls(second)).toHaveLength(0);
    expect(textBlocks(second.thread)).toHaveLength(0);
  });

  it('a suggestion tapped before /health answers waits in the composer like typed words', async () => {
    const gate = deferredHealth();
    const page = loadPage({ health: gate.health, ask: 500, suggestions: ['A stew my aunt made on Sundays'] });
    page.doc.suggestions[0]!.dispatch('click');
    await page.settle();

    // The tapped example is in the composer, where the visitor sees what is about to go out.
    expect(routes(page)).toEqual(LOAD_REQUESTS);
    expect(page.el['composer-input']!.value).toBe('A stew my aunt made on Sundays');

    gate.answer({ authEnabled: true });
    await page.settle();
    expect(askCalls(page)).toHaveLength(0);
    expect(lastText(page)).toMatch(/needs an API key/);
    expect(page.el['composer-input']!.value).toBe('A stew my aunt made on Sundays');
    expect(page.el['key-gate']!.hidden).toBe(false);
  });

  it('a slow /health gets one waiting message after a moment, gone when the answer lands', async () => {
    const gate = deferredHealth();
    const page = loadPage({ health: gate.health, ask: 500 });
    sendMemory(page, 'A soup my grandmother made');
    await page.settle();
    // Nothing flashes for a quick answer. Pending: the give-up timer on /health, and the message.
    expect(page.pendingTimers()).toEqual([5000, 600]);
    expect(textBlocks(page.thread)).toHaveLength(0);

    page.fireTimer(600);
    await page.settle();
    expect(textBlocks(page.thread)).toHaveLength(1);
    expect(lastText(page)).toMatch(WAITING_WORDS);
    expect(page.el.welcome!.classList.contains('hide')).toBe(true);
    expect(routes(page)).toEqual(LOAD_REQUESTS);

    gate.answer({ authEnabled: true });
    await page.settle();
    // The waiting message is replaced by what actually happened.
    expect(pageWords(page)).not.toMatch(WAITING_WORDS);
    expect(lastText(page)).toMatch(/needs an API key/);
    expect(page.pendingTimers()).toEqual([]);
  });

  it('a /health that fails is asked again after a pause, and nothing is sent until it answers', async () => {
    const page = loadPage({
      health: (attempt) => (attempt < 3 ? Promise.reject(new Error('network down')) : jsonResponse({ status: 'ok', authEnabled: false })),
      ask: 500,
    });
    await page.settle();
    // No tight loop: the next attempt is scheduled, a second later.
    expect(healthCalls(page)).toHaveLength(1);
    expect(page.pendingTimers()).toEqual([1000]);

    sendMemory(page, 'A soup my grandmother made');
    await page.settle();
    expect(askCalls(page)).toHaveLength(0);

    page.fireTimer(1000); // the retry, scheduled before the waiting message
    await page.settle();
    expect(healthCalls(page)).toHaveLength(2);
    expect(askCalls(page)).toHaveLength(0);
    expect(page.pendingTimers()).toEqual([600, 3000]);

    page.fireTimer(3000);
    await page.settle();
    expect(healthCalls(page)).toHaveLength(3);
    expect(askCalls(page)).toHaveLength(1);
    expect(askCalls(page)[0]!.headers['x-api-key']).toBeUndefined();
    expect(pageWords(page)).not.toMatch(WAITING_WORDS);
    expect(page.pendingTimers()).toEqual([]);
  });

  it('a /health that cannot be read, again and again, sends nothing, says so, keeps the words, and is asked again on the next send', async () => {
    for (const health of ['fail', 'not-json', 'no-field'] as const) {
      let readable = false;
      const page = loadPage({
        health: (attempt) => (readable ? jsonResponse({ status: 'ok', authEnabled: false }) : HEALTH_REPLIES[health](attempt, {})),
        ask: 401,
      });
      await page.settle();
      // Nothing was tried yet, so the page claims nothing and shows nothing.
      expect(page.el['key-gate']!.hidden, health).toBe(true);
      expect(page.el['app-note']!.textContent, health).not.toMatch(/Free|key/);
      expect(textBlocks(page.thread), health).toHaveLength(0);

      sendMemory(page, 'A soup my grandmother made');
      await page.settle();
      page.fireTimer(1000);
      await page.settle();
      page.fireTimer(3000);
      await page.settle();

      expect(healthCalls(page), health).toHaveLength(3); // the first ask and two retries
      expect(askCalls(page), health).toHaveLength(0);
      expect(page.pendingTimers(), health).toEqual([]);
      expect(lastText(page), health).toMatch(UNKNOWN_WORDS);
      expect(lastText(page), health).toMatch(/nothing was sent/);
      for (const banned of [...FORBIDDEN_FOR_REFUSALS, 'One moment', 'needs an API key']) {
        expect(page.thread.textContent, `${health}: ${banned}`).not.toContain(banned);
      }
      // The page still claims nothing, because it still does not know.
      expect(page.el['key-gate']!.hidden, health).toBe(true);
      expect(page.el['app-note']!.textContent, health).not.toMatch(/Free|key/);
      expect(page.el['composer-input']!.value, health).toBe('A soup my grandmother made');

      // The next send asks /health again instead of repeating the failure.
      readable = true;
      sendMemory(page, 'A soup my grandmother made');
      await page.settle();
      expect(healthCalls(page), health).toHaveLength(4);
      expect(askCalls(page), health).toHaveLength(1);
      expect(page.el['app-note']!.textContent, health).toBe(OPEN_NOTE);
    }
  });

  it('a /health that never answers is given up on after five seconds and asked again', async () => {
    const page = loadPage({ health: 'hang', ask: 401 });
    await page.settle();
    expect(healthCalls(page)).toHaveLength(1);
    expect(page.pendingTimers()).toEqual([5000]);

    sendMemory(page, 'A soup my grandmother made');
    await page.settle();
    page.fireTimer(600); // the wait is now long enough to be seen
    await page.settle();
    expect(lastText(page)).toMatch(WAITING_WORDS);
    expect(routes(page)).toEqual(LOAD_REQUESTS);

    // Each hung request is abandoned after five seconds; the next one is asked after a pause.
    page.fireTimer(5000);
    await page.settle();
    expect(healthCalls(page)).toHaveLength(1);
    expect(page.pendingTimers()).toEqual([1000]);
    page.fireTimer(1000);
    await page.settle();
    expect(healthCalls(page)).toHaveLength(2);
    expect(page.pendingTimers()).toEqual([5000]);
    page.fireTimer(5000);
    await page.settle();
    expect(page.pendingTimers()).toEqual([3000]);
    page.fireTimer(3000);
    await page.settle();
    expect(healthCalls(page)).toHaveLength(3);
    expect(page.pendingTimers()).toEqual([5000]);
    page.fireTimer(5000);
    await page.settle();

    expect(healthCalls(page)).toHaveLength(3);
    expect(askCalls(page)).toHaveLength(0);
    expect(page.pendingTimers()).toEqual([]);
    // The waiting message does not sit next to the sentence that says nothing was sent.
    expect(pageWords(page)).not.toMatch(WAITING_WORDS);
    expect(lastText(page)).toMatch(UNKNOWN_WORDS);
    expect(page.el['composer-input']!.value).toBe('A soup my grandmother made');
  });

  it('the mic waits for the same answer, so no voice leaves the page before it either', async () => {
    const gate = deferredHealth();
    const page = loadPage({ health: gate.health, voice: true });
    await page.settle();
    expect(routes(page)).toEqual(LOAD_REQUESTS);
    expect(page.el['mic-btn']!.hidden).toBe(true);
    // Speech-to-text is ready, but a tap on a hidden mic must not reach the microphone.
    page.el['mic-btn']!.dispatch('click');
    await page.settle();
    expect(page.mediaRequests()).toBe(0);

    gate.answer({ authEnabled: true });
    await page.settle();
    // The key field is on the page before the mic is.
    expect(page.el['key-gate']!.hidden).toBe(false);
    expect(page.el['mic-btn']!.hidden).toBe(false);

    // /voice/status answering after /health is the other order: the answer is already known.
    const lateStatus = loadPage({ health: 'open', voice: 'slow-status' });
    await lateStatus.settle();
    expect(lateStatus.el['mic-btn']!.hidden).toBe(false);
    expect(lateStatus.el['key-gate']!.hidden).toBe(true);

    // A /health that cannot be read leaves the mic hidden for good: nothing can be sent.
    const silent = loadPage({ health: 'fail', voice: true });
    await silent.settle();
    silent.fireTimer(1000);
    await silent.settle();
    silent.fireTimer(3000);
    await silent.settle();
    expect(silent.el['mic-btn']!.hidden).toBe(true);
    // Nothing was tried on this page, so the failed /health is not announced either.
    expect(textBlocks(silent.thread)).toHaveLength(0);
  });

  it('without product-app.js the page still waits for /health, and still sends or names the key once it answers', async () => {
    const gate = deferredHealth();
    const page = loadPage({ health: gate.health, ask: 401, productApp: false });
    sendMemory(page, 'A soup my grandmother made');
    await page.settle();
    expect(routes(page)).toEqual(LOAD_REQUESTS);
    page.fireTimer(600);
    await page.settle();
    // The page's own copy of the waiting sentence.
    expect(lastText(page)).toMatch(WAITING_WORDS);

    gate.answer({ authEnabled: true });
    await page.settle();
    expect(askCalls(page)).toHaveLength(0);
    expect(lastText(page)).toMatch(/needs an API key/);
    expect(lastText(page)).toMatch(/key field/);
    expect(page.thread.textContent).not.toContain('Something interrupted the researcher');
    expect(page.el['key-gate']!.hidden).toBe(false);

    // A server that needs no key: the waiting send goes out.
    const open = deferredHealth();
    const second = loadPage({ health: open.health, ask: 500, productApp: false });
    sendMemory(second, 'A soup my grandmother made');
    await second.settle();
    expect(askCalls(second)).toHaveLength(0);
    open.answer({ authEnabled: false });
    await second.settle();
    expect(askCalls(second)).toHaveLength(1);
    expect(askCalls(second)[0]!.headers['x-api-key']).toBeUndefined();

    // A /health that cannot be read: nothing goes out, and the page says so.
    const third = loadPage({ health: 'fail', ask: 401, productApp: false });
    await third.settle();
    sendMemory(third, 'A soup my grandmother made');
    await third.settle();
    third.fireTimer(1000);
    await third.settle();
    third.fireTimer(3000);
    await third.settle();
    expect(askCalls(third)).toHaveLength(0);
    expect(lastText(third)).toMatch(UNKNOWN_WORDS);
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
    // The static line is true on every server (updated per t_1de97ef2 to drop "No signup").
    expect(html).toContain('Your words stay your words');
    expect(html).not.toContain('No signup');
    // While /health is unanswered the script writes the sentence the page shipped as static text.
    expect(html).toContain(`id="app-note">${loadProductApp().composerNote(null)}</p>`);
    // The old sentence comes back, word for word, only when the server says it checks no keys.
    expect(productAppSource()).toContain(`noteOpen: '${OPEN_NOTE}'`);
  });

  it('never writes the key to browser storage', () => {
    expect(researchAppSource()).not.toMatch(/localStorage|sessionStorage|document\.cookie/);
    expect(researchAppSource()).toContain("if (key) h['x-api-key'] = key;");
  });

  it('loads the changed scripts under new cache-busters', () => {
    expect(appHtml()).toContain('product-app.js?v=4');
    expect(appHtml()).toContain('research-app.js?v=16');
  });
});
