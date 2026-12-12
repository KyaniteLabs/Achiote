/**
 * How /app says to ask for a free key, on the hosted site only (card t_9ed17f0a).
 *
 * Product's sentence is decided word for word. It is not in docs/landing/app.html, which the npm
 * package ships to self-hosted installs: the file carries a marker under the key field, and only a
 * server started with ACHIOTE_HOSTED_SITE=true replaces the marker when it serves /app.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  HOSTED_KEY_REQUEST_MARKER,
  HOSTED_KEY_REQUEST_TEXT,
  hostedKeyRequestHtml,
  hostedKeyRequestWarning,
  renderAppPage,
} from '../src/http/static.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const DECIDED_SENTENCE =
  'No key yet? Email support@kyanitelabs.tech and ask for a free key (3 guided memories a month). ' +
  'We answer within 2 working days.';
const ADDRESS = 'support@kyanitelabs.tech';
const appHtml = () => fs.readFileSync(path.join(ROOT, 'docs', 'landing', 'app.html'), 'utf8');
const textContent = (html: string) => html.replace(/<[^>]+>/g, '');
const occurrences = (text: string, part: string) => text.split(part).length - 1;

describe('the hosted key-request sentence (pure)', () => {
  it('is the sentence Product decided, word for word', () => {
    expect(HOSTED_KEY_REQUEST_TEXT).toBe(DECIDED_SENTENCE);
  });

  it('renders as one line whose text is that sentence, with the address as a mailto link', () => {
    const html = hostedKeyRequestHtml();
    expect(html.startsWith('<p class="key-request" id="key-request">')).toBe(true);
    expect(html.endsWith('</p>')).toBe(true);
    expect(textContent(html)).toBe(DECIDED_SENTENCE);
    expect(html).toContain(`<a href="mailto:${ADDRESS}">${ADDRESS}</a>`);
    // Read as text, the address is there once: the link's own text.
    expect(occurrences(textContent(html), ADDRESS)).toBe(1);
  });

  it('leaves /app as the file wrote it unless the server is the hosted site', () => {
    const html = appHtml();
    expect(renderAppPage(html, false)).toBe(html);
    const hosted = renderAppPage(html, true);
    expect(hosted).not.toBe(html);
    expect(hosted).not.toContain(HOSTED_KEY_REQUEST_MARKER);
    expect(hosted).toContain(hostedKeyRequestHtml());
    expect(occurrences(textContent(hosted), DECIDED_SENTENCE)).toBe(1);
    // Only the marker's place changed: put it back and the page is the file again.
    expect(hosted.replace(hostedKeyRequestHtml(), HOSTED_KEY_REQUEST_MARKER)).toBe(html);
    // A file without the marker (edited on the server first) is served untouched.
    const withoutMarker = html.split(HOSTED_KEY_REQUEST_MARKER).join('');
    expect(renderAppPage(withoutMarker, true)).toBe(withoutMarker);
  });

  it('is announced at start when a hosted server has lost the marker, and only then', () => {
    const html = appHtml();
    const withoutMarker = html.split(HOSTED_KEY_REQUEST_MARKER).join('');
    const warning = hostedKeyRequestWarning(withoutMarker, true);
    expect(warning).toContain('ACHIOTE_HOSTED_SITE is on');
    expect(warning).toContain('no key-request marker');
    expect(hostedKeyRequestWarning(html, true)).toBeNull();
    // A server that is not the hosted site has nothing to lose.
    expect(hostedKeyRequestWarning(withoutMarker, false)).toBeNull();
  });
});

describe('docs/landing/app.html as the npm package ships it', () => {
  it('carries the marker once, under the key field inside the key gate', () => {
    const html = appHtml();
    expect(occurrences(html, HOSTED_KEY_REQUEST_MARKER)).toBe(1);
    expect(html).toMatch(
      new RegExp(`<input id="api-key" type="password"[^>]*>\\s*${HOSTED_KEY_REQUEST_MARKER}\\s*</div>\\s*<button class="icon-btn" id="mic-btn"`),
    );
  });

  it('does not contain the sentence or the address, so a self-hosted install never shows it', () => {
    const html = appHtml();
    expect(html).not.toContain('No key yet?');
    expect(html).not.toContain(ADDRESS);
    expect(html).not.toContain('2 working days');
  });

  it('lays the sentence out as one more full row of the gate', () => {
    const html = appHtml();
    expect(html).toContain('.key-request { flex: 1 0 100%; margin: 0;');
    expect(html).toContain('.key-request a { text-decoration: underline;');
  });
});

describe('/app over HTTP', () => {
  const servers: Record<'default' | 'hosted', { child?: ChildProcess; base: string; output: string }> = {
    default: { base: '', output: '' },
    hosted: { base: '', output: '' },
  };
  let home: string;

  async function start(name: 'default' | 'hosted'): Promise<void> {
    const port = await new Promise<number>((resolve, reject) => {
      const probe = net.createServer();
      probe.listen(0, '127.0.0.1', () => {
        const address = probe.address();
        if (!address || typeof address === 'string') return reject(new Error('no port'));
        probe.close(() => resolve(address.port));
      });
    });
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: home,
      TMPDIR: home,
      NODE_ENV: 'test',
      PORT: String(port),
      ACHIOTE_DETERMINISTIC_TOOL_CHAIN: 'false',
    };
    if (name === 'hosted') env.ACHIOTE_HOSTED_SITE = 'true';
    servers[name].base = `http://127.0.0.1:${port}`;
    const child = spawn('node', [path.join(ROOT, 'dist', 'http-server.js')], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    servers[name].child = child;
    for (const stream of [child.stdout!, child.stderr!]) {
      stream.on('data', (chunk: Buffer) => { servers[name].output += chunk.toString(); });
    }
    const deadline = Date.now() + 15_000;
    for (;;) {
      try {
        if ((await fetch(`${servers[name].base}/health`, { signal: AbortSignal.timeout(2000) })).ok) break;
      } catch {
        /* not listening yet */
      }
      if (Date.now() > deadline) throw new Error(`${name} server did not start:\n${servers[name].output}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'achiote-hosted-app-'));
    await start('default');
    await start('hosted');
  }, 40_000);

  afterAll(async () => {
    for (const { child } of Object.values(servers)) {
      child?.kill('SIGINT');
      await new Promise((resolve) => {
        if (!child || child.exitCode !== null || child.signalCode !== null) return resolve(undefined);
        child.once('exit', resolve);
        setTimeout(resolve, 5000).unref();
      });
    }
    if (home) fs.rmSync(home, { recursive: true, force: true });
  });

  it('is the file itself on a server that is not the hosted site', async () => {
    const res = await fetch(`${servers.default.base}/app`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toBe(appHtml());
    expect(body).not.toContain(ADDRESS);
  });

  it('shows the sentence under the key field on the hosted site, and nothing else changes', async () => {
    const res = await fetch(`${servers.hosted.base}/app`);
    expect(res.status).toBe(200);
    const body = await res.text();
    const gate = /<div class="key-gate" id="key-gate" hidden>([\s\S]*?)<\/div>/.exec(body)?.[1] ?? '';
    // The gate reads: the statement, the field, then the sentence.
    expect(gate).toContain('<label class="key-gate-label" for="api-key">This Achiote needs an API key to answer.</label>');
    expect(gate).toContain(hostedKeyRequestHtml());
    expect(gate.trim().split('\n')).toHaveLength(3);
    expect(gate.indexOf('id="api-key"')).toBeLessThan(gate.indexOf('id="key-request"'));
    expect(occurrences(textContent(body), DECIDED_SENTENCE)).toBe(1);
    expect(body).not.toContain(HOSTED_KEY_REQUEST_MARKER);
    expect(body.replace(hostedKeyRequestHtml(), HOSTED_KEY_REQUEST_MARKER)).toBe(appHtml());
  });

  it('answers with the same headers as any other /app', async () => {
    const names = ['content-type', 'content-security-policy', 'cache-control', 'x-content-type-options', 'strict-transport-security'];
    const headers: Record<string, string | null>[] = [];
    for (const name of ['default', 'hosted'] as const) {
      const res = await fetch(`${servers[name].base}/app`);
      headers.push(Object.fromEntries(names.map((header) => [header, res.headers.get(header)])));
    }
    expect(headers[1]).toEqual(headers[0]);
    expect(headers[0]!['content-security-policy']).toContain("script-src 'self'");
  });

  it('changes no other page', async () => {
    for (const route of ['/', '/pricing', '/support']) {
      const [plain, hosted] = await Promise.all(
        ['default', 'hosted'].map((name) => fetch(`${servers[name].base}${route}`).then((res) => res.text())),
      );
      expect(hosted).toBe(plain);
    }
  });

  it('is quiet about the marker while the file has it', () => {
    expect(servers.hosted.output).not.toContain('key-request marker');
  });
});
