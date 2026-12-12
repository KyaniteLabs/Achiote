/**
 * One free key on a running server (card t_9ed17f0a). The commands run as separate processes against
 * the same billing database the server has open, which is what `docker exec` does on the hosted
 * server, and the server process is never restarted:
 *   - `key:issue` prints a key that /ask accepts at once, with the free allowance of 3 a month;
 *   - the 4th /ask in the month is refused with the limit answer;
 *   - `key:revoke` makes that key answer 401 on the next request;
 *   - the raw key never appears in what the server prints.
 * No model provider is configured here (the environment is an allowlist), so nothing is called.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { BillingDb } from '../src/lib/billing-db.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli-key.js');
const MESSAGE = 'A soup my grandmother made on Sundays';

let dir: string;
let billingPath: string;
let server: ChildProcess;
let serverOutput = '';
let base: string;
let env: Record<string, string>;

/** What one /ask answered: the status, the rate-limit headers, and the body if it is JSON. */
async function ask(apiKey: string): Promise<{ status: number; limit: string | null; remaining: string | null; error?: string }> {
  const res = await fetch(`${base}/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify({ message: MESSAGE }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let error: string | undefined;
  try {
    error = (JSON.parse(text) as { error?: string }).error;
  } catch {
    /* a streamed answer is not JSON */
  }
  return {
    status: res.status,
    limit: res.headers.get('x-ratelimit-limit'),
    remaining: res.headers.get('x-ratelimit-remaining'),
    ...(error === undefined ? {} : { error }),
  };
}

/** `node dist/cli-key.js <args>` with the server's environment, as `npm run key:…` runs it. */
function cli(args: string[]): { code: number | null; stdout: string; stderr: string } {
  const run = spawnSync('node', [CLI, ...args], { env, encoding: 'utf8', timeout: 20_000 });
  return { code: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
}

/** `npm run --silent <script> -- <args>` from the package directory: the documented invocation. */
function npm(script: string, args: string[]): { code: number | null; stdout: string; stderr: string } {
  const run = spawnSync('npm', ['run', '--silent', script, '--', ...args], {
    cwd: ROOT,
    // The server's environment, as `docker exec` gives it.
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { code: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
}

function fact(text: string, name: string): string {
  const value = new RegExp(`^${name}: (.*)$`, 'm').exec(text)?.[1];
  if (value === undefined) throw new Error(`no "${name}:" line in:\n${text}`);
  return value;
}

async function uptime(): Promise<number> {
  const health = (await (await fetch(`${base}/health`, { signal: AbortSignal.timeout(5000) })).json()) as { uptime: number };
  return health.uptime;
}

function webCredits(keyId: string): number | null {
  const db = new BillingDb(billingPath);
  try {
    const customerId = db.getCustomerIdByKeyId(keyId);
    return customerId ? db.getCredits(customerId)?.webCredits ?? null : null;
  } finally {
    db.close();
  }
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'achiote-free-key-'));
  billingPath = path.join(dir, 'billing.db');
  const port = await new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (!address || typeof address === 'string') return reject(new Error('no port'));
      probe.close(() => resolve(address.port));
    });
  });
  base = `http://127.0.0.1:${port}`;
  // An allowlist, not process.env: no provider credential reaches the server, so no model is called.
  env = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: dir,
    TMPDIR: dir,
    NODE_ENV: 'test',
    PORT: String(port),
    ACHIOTE_BILLING_DB: billingPath,
    ACHIOTE_RATE_LIMIT_DB: path.join(dir, 'rate.db'),
    ACHIOTE_DETERMINISTIC_TOOL_CHAIN: 'false',
    STRIPE_SECRET_KEY: 'sk_test_free_key',
    STRIPE_WEBHOOK_SECRET: 'whsec_free_key',
    STRIPE_PERSONAL_PRICE_ID: 'price_free_key',
    ACHIOTE_KEY_ENCRYPTION_KEY: '0'.repeat(64),
  };
  server = spawn('node', [path.join(ROOT, 'dist', 'http-server.js')], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  for (const stream of [server.stdout!, server.stderr!]) {
    stream.on('data', (chunk: Buffer) => { serverOutput += chunk.toString(); });
  }
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) break;
    } catch {
      /* not listening yet */
    }
    if (Date.now() > deadline) throw new Error(`server did not start:\n${serverOutput}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}, 30_000);

afterAll(async () => {
  server?.kill('SIGINT');
  await new Promise((resolve) => {
    if (!server || server.exitCode !== null || server.signalCode !== null) return resolve(undefined);
    server.once('exit', resolve);
    setTimeout(resolve, 5000).unref();
  });
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

describe('a free key on a running server', () => {
  let key: string;
  let keyId: string;
  let uptimeBefore: number;
  let wallBefore = 0;
  const results: Array<{ status: number; limit: string | null; remaining: string | null; error?: string }> = [];

  it('is issued by key:issue and accepted by /ask with an allowance of 3 a month', async () => {
    uptimeBefore = await uptime();
    wallBefore = Date.now();
    const issued = cli(['issue', '--label', 'Jane Doe']);
    expect(issued.code).toBe(0);
    key = fact(issued.stdout, 'key');
    keyId = fact(issued.stdout, 'keyId');
    expect(fact(issued.stdout, 'tier')).toBe('free');
    expect(fact(issued.stdout, 'label')).toBe('Jane Doe');
    expect(key).toMatch(/^ach_[a-f0-9]{48}$/);
    // Printed once, on stdout; nothing on stderr.
    expect(issued.stdout.split(key).length - 1).toBe(1);
    expect(issued.stderr).not.toContain(key);

    for (let call = 1; call <= 3; call++) {
      const answer = await ask(key);
      results.push(answer);
      expect(answer.status, `call ${call}`).toBe(200);
      expect(answer.limit, `call ${call}`).toBe('3');
      expect(answer.remaining, `call ${call}`).toBe(String(3 - call));
    }
  }, 60_000);

  it('gets the limit answer on the 4th /ask of the month', async () => {
    const answer = await ask(key);
    expect(answer.status).toBe(429);
    expect(answer.limit).toBe('3');
    expect(answer.remaining).toBe('0');
    expect(answer.error).toContain('Rate limit exceeded');
    // The refusal names the key by id only.
    expect(serverOutput).toContain(`"keyId":"${keyId}"`);
  });

  it('answers 401 after key:revoke, with no restart', async () => {
    const revoked = cli(['revoke', '--key', keyId]);
    expect(revoked.code).toBe(0);
    expect(revoked.stdout).toContain(`revoked: ${keyId}`);
    expect(revoked.stdout).not.toContain(key);
    expect(revoked.stderr).toBe('');

    const answer = await ask(key);
    expect(answer.status).toBe(401);
    expect(answer.error).toContain('valid API key');

    // The same process served both states: between the two /health reads its uptime grew by the time
    // that passed (to within 250 ms). A restarted process starts again from zero and cannot.
    const wallAfter = Date.now();
    const uptimeAfter = await uptime();
    const wallSeconds = (wallAfter - wallBefore) / 1000;
    expect(uptimeAfter - uptimeBefore).toBeGreaterThanOrEqual(wallSeconds - 0.25);
    expect(uptimeAfter - uptimeBefore).toBeLessThanOrEqual(wallSeconds + 0.25);
  });

  it('keeps its raw key out of everything the server printed', () => {
    expect(serverOutput).not.toContain(key);
  });

  it('works through the npm scripts an operator types', async () => {
    const issued = npm('key:issue', ['--label', 'Second person']);
    expect(issued.code).toBe(0);
    const secondKey = fact(issued.stdout, 'key');
    const secondId = fact(issued.stdout, 'keyId');
    // --silent leaves the script's own lines only.
    expect(issued.stdout.trim().split('\n')).toHaveLength(6);
    expect((await ask(secondKey)).status).toBe(200);

    const revoked = npm('key:revoke', ['--key', secondId]);
    expect(revoked.code).toBe(0);
    expect((await ask(secondKey)).status).toBe(401);
    expect(serverOutput).not.toContain(secondKey);
  }, 60_000);

  it('lets a one-time-offer key spend a credit only after the free allowance', async () => {
    // A Memory Pack buyer's key sits on tier `free` with 25 web credits, as the webhook stores it.
    const db = new BillingDb(billingPath);
    const pack = db.generateAndStoreApiKey('free', 'Memory Pack', 'cus_memory_pack');
    db.addCredits('cus_memory_pack', 0, 25);
    db.close();
    expect(webCredits(pack.keyId)).toBe(25);

    for (let call = 1; call <= 3; call++) {
      expect((await ask(pack.key)).status, `call ${call}`).toBe(200);
    }
    // The free allowance charges no credit.
    expect(webCredits(pack.keyId)).toBe(25);

    // The 4th reconstruction is allowed, and paid from the pack.
    expect((await ask(pack.key)).status).toBe(200);
    expect(webCredits(pack.keyId)).toBe(24);

    // Nothing was refused along the way for the first key either.
    expect(results.map((answer) => answer.status)).toEqual([200, 200, 200]);
  }, 60_000);
});
