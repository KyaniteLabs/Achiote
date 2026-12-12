/**
 * `npm run key:issue` and `npm run key:revoke` (src/cli-key.ts). Pins the operator contract of
 * card t_9ed17f0a:
 *   - issue creates one tier-`free` key with its label recorded and prints the raw key exactly once,
 *     on stdout, never on stderr;
 *   - neither command creates a billing database (a key stored where the server has none is dead);
 *   - revoke deletes the key so it no longer authenticates, refuses a key that belongs to a billing
 *     customer, and never repeats a value that is not a key id (it may be a raw key);
 *   - wrong arguments exit 2, a refused action exits 1, and nothing is done in either case.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { BillingDb } from '../src/lib/billing-db.js';
import { KEY_LABEL_MAX_CHARS, normalizeKeyLabel, runKeyCommand } from '../src/cli-key.js';

function collector(): { stream: Writable; text: () => string } {
  let buf = '';
  const stream = new Writable({ write(chunk, _enc, cb) { buf += chunk.toString(); cb(); } });
  return { stream, text: () => buf };
}

const RAW_KEY = /^ach_[a-f0-9]{48}$/;
const KEY_ID = /^ak_[a-f0-9]{16}$/;

const SAVED = process.env.ACHIOTE_BILLING_DB;

/** Reads the `name: value` lines of a command's output. */
function facts(text: string): Record<string, string> {
  return Object.fromEntries(text.split('\n').filter((line) => /^[a-zA-Z]+: /.test(line)).map((line) => {
    const at = line.indexOf(': ');
    return [line.slice(0, at), line.slice(at + 2)];
  }));
}

describe('key:issue and key:revoke', () => {
  let dir: string;
  let billingPath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'achiote-key-'));
    billingPath = path.join(dir, 'billing.db');
    process.env.ACHIOTE_BILLING_DB = billingPath;
  });

  afterEach(() => {
    if (SAVED === undefined) delete process.env.ACHIOTE_BILLING_DB;
    else process.env.ACHIOTE_BILLING_DB = SAVED;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** The server's own step: opening the database with billing configured. */
  function serverCreatedDb(): BillingDb {
    return new BillingDb(billingPath);
  }

  describe('key:issue', () => {
    it('creates one tier-free key with the label recorded and prints the raw key exactly once', () => {
      const db = serverCreatedDb();
      db.close();
      const out = collector();
      const err = collector();

      const code = runKeyCommand(['issue', '--label', '  Jane Doe,   asked by mail '], { out: out.stream, err: err.stream });

      expect(code).toBe(0);
      expect(err.text()).toBe('');
      const printed = facts(out.text());
      expect(printed.keyId).toMatch(KEY_ID);
      expect(printed.tier).toBe('free');
      expect(printed.label).toBe('Jane Doe, asked by mail');
      expect(printed.billingDb).toBe(billingPath);
      expect(printed.key).toMatch(RAW_KEY);
      // The whole of stdout and stderr, not only the `key:` line: the key is printed once, nowhere else.
      const occurrences = (out.text().match(/ach_[a-f0-9]{48}/g) ?? []).length;
      expect(occurrences).toBe(1);

      const reopened = new BillingDb(billingPath);
      try {
        const auth = reopened.authenticateApiKey(printed.key);
        expect(auth).toMatchObject({ tier: 'free', name: 'Jane Doe, asked by mail', keyId: printed.keyId });
        expect(reopened.getApiKeyById(printed.keyId)).toMatchObject({
          tier: 'free',
          stripeCustomerId: null,
          stripeSubscriptionId: null,
        });
      } finally {
        reopened.close();
      }
    });

    it('refuses a label that cannot be recorded, changes nothing, and says why', () => {
      const db = serverCreatedDb();
      db.close();
      const bytesBefore = fs.readFileSync(billingPath);
      for (const label of ['', '   ', 'x'.repeat(KEY_LABEL_MAX_CHARS + 1), 'two\u0001lines', 'line\nbreak\u001f']) {
        const out = collector();
        const err = collector();
        const code = runKeyCommand(['issue', '--label', label], { out: out.stream, err: err.stream });
        expect(code, JSON.stringify(label)).toBe(2);
        expect(out.text()).toBe('');
        expect(err.text()).toContain('key:issue needs --label');
      }
      const out = collector();
      expect(runKeyCommand(['issue'], { out: out.stream, err: out.stream })).toBe(2);
      expect(out.text()).toContain('key:issue needs --label');
      // A refused command does not touch the database: the file is what the server left.
      expect(fs.readFileSync(billingPath).equals(bytesBefore)).toBe(true);
    });

    it('refuses when there is no billing database, and creates none', () => {
      const out = collector();
      const err = collector();

      const code = runKeyCommand(['issue', '--label', 'Jane'], { out: out.stream, err: err.stream });

      expect(code).toBe(1);
      expect(out.text()).toBe('');
      expect(err.text()).toContain(`No billing database at ${billingPath}`);
      expect(fs.existsSync(billingPath)).toBe(false);
    });
  });

  describe('key:revoke', () => {
    it('deletes the key, so it no longer authenticates', () => {
      const db = serverCreatedDb();
      const { key, keyId } = db.generateAndStoreApiKey('free', 'Jane Doe');
      db.close();
      const out = collector();
      const err = collector();

      const code = runKeyCommand(['revoke', '--key', keyId], { out: out.stream, err: err.stream });

      expect(code).toBe(0);
      expect(err.text()).toBe('');
      expect(facts(out.text())).toMatchObject({ revoked: keyId, tier: 'free', label: 'Jane Doe' });
      expect(out.text()).toContain('401');
      expect(out.text()).not.toContain(key);

      const reopened = new BillingDb(billingPath);
      try {
        expect(reopened.authenticateApiKey(key)).toBeNull();
        expect(reopened.getApiKeyById(keyId)).toBeNull();
      } finally {
        reopened.close();
      }
    });

    it('refuses an unknown id, and a second revoke of the same id is that case', () => {
      serverCreatedDb().close();
      const out = collector();
      const err = collector();
      const unknownId = 'ak_0123456789abcdef';

      expect(runKeyCommand(['revoke', '--key', unknownId], { out: out.stream, err: err.stream })).toBe(1);
      expect(out.text()).toBe('');
      expect(err.text()).toContain(`No key has the id ${unknownId}.`);
    });

    it('refuses a value that is not a key id without repeating it', () => {
      serverCreatedDb().close();
      const pastedKey = 'ach_' + 'ab'.repeat(24);
      for (const value of [pastedKey, 'ak_123', 'AK_0123456789ABCDEF', 'ak_0123456789abcde' + 'g']) {
        const out = collector();
        const err = collector();
        const code = runKeyCommand(['revoke', '--key', value], { out: out.stream, err: err.stream });
        expect(code).toBe(2);
        expect(out.text()).toBe('');
        expect(err.text()).toContain('--key takes a key id');
        expect(err.text()).not.toContain(value);
      }
    });

    it('refuses a key that belongs to a billing customer, and that key keeps working', () => {
      const db = serverCreatedDb();
      const pack = db.generateAndStoreApiKey('free', 'Memory Pack', 'cus_pack');
      const subscribed = db.generateAndStoreApiKey('personal', 'Personal', 'cus_sub', 'sub_1');
      db.close();
      for (const [key, keyId] of [[pack.key, pack.keyId], [subscribed.key, subscribed.keyId]] as const) {
        const out = collector();
        const err = collector();
        const code = runKeyCommand(['revoke', '--key', keyId], { out: out.stream, err: err.stream });
        expect(code).toBe(1);
        expect(out.text()).toBe('');
        expect(err.text()).toContain(`Key ${keyId} belongs to a billing customer`);
      }

      const reopened = new BillingDb(billingPath);
      try {
        expect(reopened.authenticateApiKey(pack.key)).toMatchObject({ keyId: pack.keyId });
        expect(reopened.authenticateApiKey(subscribed.key)).toMatchObject({ keyId: subscribed.keyId });
      } finally {
        reopened.close();
      }
    });
  });

  describe('arguments', () => {
    it('prints usage for --help and exit 0', () => {
      for (const argv of [['--help'], ['-h'], ['help'], ['issue', '--help'], ['revoke', '--help']]) {
        const out = collector();
        const err = collector();
        expect(runKeyCommand(argv, { out: out.stream, err: err.stream }), argv.join(' ')).toBe(0);
        expect(out.text()).toContain('npm run key:issue -- --label <text>');
        expect(err.text()).toBe('');
      }
    });

    it('answers a missing command, an unknown command and wrong arguments with usage and exit 2', () => {
      const cases = [[], ['keys'], ['issue', '--label'], ['revoke'], ['revoke', '--key'], ['issue', 'extra'], ['revoke', '--unknown']];
      for (const argv of cases) {
        const out = collector();
        const err = collector();
        expect(runKeyCommand(argv, { out: out.stream, err: err.stream }), JSON.stringify(argv)).toBe(2);
        expect(err.text()).toContain('Usage:');
      }
    });
  });

  describe('normalizeKeyLabel', () => {
    it('trims and collapses whitespace, and refuses what cannot be one recorded line', () => {
      expect(normalizeKeyLabel(undefined)).toBeNull();
      expect(normalizeKeyLabel('  ')).toBeNull();
      expect(normalizeKeyLabel(' Jane\n  Doe ')).toBe('Jane Doe');
      expect(normalizeKeyLabel('x'.repeat(KEY_LABEL_MAX_CHARS))).toHaveLength(KEY_LABEL_MAX_CHARS);
      expect(normalizeKeyLabel('x'.repeat(KEY_LABEL_MAX_CHARS + 1))).toBeNull();
      expect(normalizeKeyLabel('tab\there')).toBe('tab here');
      expect(normalizeKeyLabel('bell\u0007')).toBeNull();
      expect(normalizeKeyLabel('delete\u007f')).toBeNull();
      // Format characters: invisible, or they reorder what follows.
      expect(normalizeKeyLabel('Jane\u200bDoe')).toBeNull();
      expect(normalizeKeyLabel('Jane\u202eDoe')).toBeNull();
      expect(normalizeKeyLabel('Jane\u00adDoe')).toBeNull();
      // A line or paragraph separator is whitespace to JavaScript: collapsed like any other.
      expect(normalizeKeyLabel('Jane\u2028Doe')).toBe('Jane Doe');
    });
  });
});
