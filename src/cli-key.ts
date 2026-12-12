/**
 * `npm run key:issue` and `npm run key:revoke`: hand out one free key, and take it back, while the
 * server keeps running (card t_9ed17f0a).
 *
 * The server reads the billing database on every request, so a key stored there is accepted on the
 * next request and a deleted one is refused on the next. Neither command restarts anything.
 *
 *   npm run key:issue -- --label "who asked"          prints the raw key once, on stdout
 *   npm run key:revoke -- --key ak_0123456789abcdef   deletes that key
 *
 * - Only the hash of the key is stored. The raw key exists once, in that line of output.
 * - `revoke` refuses a key that belongs to a billing customer: a paid key is not this command's.
 * - The Docker runtime image ships `dist/` but neither `src/` nor `scripts/`, so this file is the
 *   entry both npm scripts run (`node dist/cli-key.js`).
 * - Exit codes: 0 done, 1 nothing done (the reason is on stderr), 2 wrong arguments.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { BillingDb, defaultBillingDbPath } from './lib/billing-db.js';
import { loadPackageEnv } from './lib/load-env.js';

/** A label is a short line for the operator's register (who asked). Longer text is refused. */
export const KEY_LABEL_MAX_CHARS = 120;
/** Key ids as `generateAndStoreApiKey` makes them. A raw key never has this shape. */
const KEY_ID_PATTERN = /^ak_[0-9a-f]{16}$/;
const USAGE = [
  'Usage:',
  '  npm run key:issue -- --label <text>      create one free key and print it once',
  '  npm run key:revoke -- --key <keyId>      delete that key; it answers 401 on the next request',
].join('\n');

export type KeyCommandIo = {
  /** The result. Defaults to process.stdout. */
  out?: NodeJS.WritableStream;
  /** Failures. Defaults to process.stderr. */
  err?: NodeJS.WritableStream;
};

type Streams = { out: NodeJS.WritableStream; err: NodeJS.WritableStream };

/** Trims the label and collapses its whitespace. Null when it cannot be recorded. */
export function normalizeKeyLabel(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  // A control or format character (a line break, a bidi override, a zero-width mark) would change how
  // the one-fact-per-line output of a later `key:revoke` reads, so it is refused here.
  if (/[\u0000-\u0008\u000e-\u001f\u007f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/.test(raw)) return null;
  const label = raw.trim().replace(/\s+/g, ' ');
  if (!label || label.length > KEY_LABEL_MAX_CHARS) return null;
  return label;
}

type OpenedBillingDb = { db: BillingDb; path: string } | { error: string };

/**
 * The billing database the server reads. It is not created here: the server opens one only when
 * Stripe or crypto billing is configured, and a key stored where the server has no database would
 * never be honoured.
 */
function openExistingBillingDb(): OpenedBillingDb {
  const dbPath = defaultBillingDbPath();
  if (!fs.existsSync(dbPath)) {
    return {
      error:
        `No billing database at ${dbPath}. The server creates it only when billing is configured, ` +
        'and only then does it read keys from it.',
    };
  }
  try {
    return { db: new BillingDb(dbPath), path: dbPath };
  } catch (err) {
    return { error: `Could not open the billing database at ${dbPath}: ${errText(err)}` };
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function issueFreeKey(label: string, io: Streams): number {
  const opened = openExistingBillingDb();
  if ('error' in opened) {
    io.err.write(`${opened.error}\n`);
    return 1;
  }
  let key: string;
  let keyId: string;
  try {
    ({ key, keyId } = opened.db.generateAndStoreApiKey('free', label));
  } catch (err) {
    io.err.write(`No key was issued: ${errText(err)}\n`);
    return 1;
  } finally {
    opened.db.close();
  }
  io.out.write(
    `keyId: ${keyId}\n` +
    `tier: free\n` +
    `label: ${label}\n` +
    `billingDb: ${opened.path}\n` +
    `key: ${key}\n` +
    'Shown once: the key cannot be printed again. Record the keyId, give the key to the person, ' +
    'keep it out of logs.\n',
  );
  return 0;
}

function revokeKey(keyId: string, io: Streams): number {
  // The format is checked before any lookup, and the value is never echoed: an operator who passed a
  // raw key by mistake must not have that key repeated into a log.
  if (!KEY_ID_PATTERN.test(keyId)) {
    io.err.write('--key takes a key id (ak_ and 16 hex characters, as key:issue printed it), never the key itself.\n');
    return 2;
  }
  const opened = openExistingBillingDb();
  if ('error' in opened) {
    io.err.write(`${opened.error}\n`);
    return 1;
  }
  let failure: string | null = null;
  let tier = '';
  let label = '';
  try {
    const existing = opened.db.getApiKeyById(keyId);
    if (!existing) {
      failure = `No key has the id ${keyId}.`;
    } else if (existing.stripeCustomerId || existing.stripeSubscriptionId) {
      failure = `Key ${keyId} belongs to a billing customer ("${existing.name}"). ` +
        'This command takes back only free keys issued by hand.';
    } else {
      opened.db.deleteApiKey(keyId);
      tier = existing.tier;
      label = existing.name;
    }
  } catch (err) {
    failure = `Key ${keyId} was not revoked: ${errText(err)}`;
  } finally {
    opened.db.close();
  }
  if (failure) {
    io.err.write(`${failure}\n`);
    return 1;
  }
  io.out.write(
    `revoked: ${keyId}\n` +
    `tier: ${tier}\n` +
    `label: ${label}\n` +
    `billingDb: ${opened.path}\n` +
    'The key answers 401 on the next request. Nothing needs a restart.\n',
  );
  return 0;
}

/**
 * `parseArgs` throws on a malformed argument list, with a message that can quote what was typed,
 * so a failure becomes null, and the caller answers with a fixed sentence and exit code 2.
 */
function parseOptions<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

/**
 * Runs one key command. `argv` holds the arguments after the program (`process.argv.slice(2)`).
 * Returns the process exit code.
 */
export function runKeyCommand(argv: string[], io: KeyCommandIo = {}): number {
  const streams: Streams = { out: io.out ?? process.stdout, err: io.err ?? process.stderr };
  const [command, ...rest] = argv;

  if (command === '--help' || command === '-h' || command === 'help') {
    streams.out.write(`${USAGE}\n`);
    return 0;
  }

  if (command === 'issue') {
    const values = parseOptions(() =>
      parseArgs({
        args: rest,
        options: { label: { type: 'string' }, help: { type: 'boolean', short: 'h', default: false } },
        allowPositionals: false,
      }).values,
    );
    if (values === null) {
      streams.err.write(`key:issue: wrong arguments.\n${USAGE}\n`);
      return 2;
    }
    if (values.help) {
      streams.out.write(`${USAGE}\n`);
      return 0;
    }
    const label = normalizeKeyLabel(values.label);
    if (!label) {
      streams.err.write(
        `key:issue needs --label <text>: a short line, up to ${KEY_LABEL_MAX_CHARS} characters.\n${USAGE}\n`,
      );
      return 2;
    }
    return issueFreeKey(label, streams);
  }

  if (command === 'revoke') {
    const values = parseOptions(() =>
      parseArgs({
        args: rest,
        options: { key: { type: 'string' }, help: { type: 'boolean', short: 'h', default: false } },
        allowPositionals: false,
      }).values,
    );
    if (values === null) {
      streams.err.write(`key:revoke: wrong arguments.\n${USAGE}\n`);
      return 2;
    }
    if (values.help) {
      streams.out.write(`${USAGE}\n`);
      return 0;
    }
    const keyId = values.key?.trim() ?? '';
    if (!keyId) {
      streams.err.write(`key:revoke needs --key <keyId>: the id key:issue printed.\n${USAGE}\n`);
      return 2;
    }
    return revokeKey(keyId, streams);
  }

  streams.err.write(`${command === undefined ? '' : `Unknown command: ${String(command)}.\n`}${USAGE}\n`);
  return 2;
}

// Only when run as a program (`node dist/cli-key.js`), never when a test imports this module.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loadPackageEnv();
  process.exitCode = runKeyCommand(process.argv.slice(2));
}
