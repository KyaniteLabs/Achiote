import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { Tier } from './auth.js';
import {
  CANCELED_SUBSCRIPTION_STATUS,
  CHECKOUT_SESSION_INITIAL,
  CRYPTO_ORDER_INITIAL,
  CheckoutSessionStatus,
  CryptoOrderStatus,
  ENTITLED_SUBSCRIPTION_STATUSES,
  IllegalTransitionError,
  assertCheckoutSessionTransition,
  assertCryptoOrderTransition,
  checkoutKeyPhase,
  parseCheckoutSessionStatus,
  parseCryptoOrderStatus,
  sqlStatusList,
} from './billing-states.js';

export interface BillingCustomer {
  stripeCustomerId: string;
  email: string | null;
  createdAt: string;
}

export interface BillingSubscription {
  stripeSubscriptionId: string;
  stripeCustomerId: string;
  tier: Tier;
  status: string;
  currentPeriodEnd: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface BillingApiKey {
  keyId: string;
  keyHash: string;
  tier: Tier;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  name: string;
  createdAt: string;
}

export interface CreditBalance {
  stripeCustomerId: string;
  mcpCredits: number;
  webCredits: number;
  updatedAt: string;
}

export interface CheckoutSessionRecord {
  stripeSessionId: string;
  stripeCustomerId: string | null;
  keyId: string | null;
  keyPlaintext: string | null;
  tier: Tier | null;
  mode: 'subscription' | 'payment';
  status: CheckoutSessionStatus;
  createdAt: string;
}

export interface CryptoOrderRecord {
  ref: string;
  tier: string;
  mode: 'subscription' | 'payment';
  asset: 'sol' | 'usdc';
  amountUnits: string;
  usdCents: number;
  address: string;
  status: CryptoOrderStatus;
  signature: string | null;
  createdAt: string;
  expiresAt: string;
}

const KEY_PREFIX = 'ach_';
const KEY_ID_PREFIX = 'ak_';
const HASH_PREFIX = 'sha256:';

function hashKey(raw: string): string {
  return `${HASH_PREFIX}${createHash('sha256').update(raw).digest('hex')}`;
}

function generateKey(tier: Tier, name: string): { key: string; keyId: string; keyHash: string } {
  const secret = randomBytes(24).toString('hex');
  const key = `${KEY_PREFIX}${secret}`;
  const keyId = `${KEY_ID_PREFIX}${randomBytes(8).toString('hex')}`;
  return { key, keyId, keyHash: hashKey(key) };
}

const ENCRYPTION_KEY_ENV = 'ACHIOTE_KEY_ENCRYPTION_KEY';

function getEncryptionKey(): Buffer | null {
  const hex = process.env[ENCRYPTION_KEY_ENV]?.trim();
  if (!hex) return null;
  const buf = Buffer.from(hex, 'hex');
  return buf.length === 32 ? buf : null;
}

function encryptKey(plaintext: string): string {
  const key = getEncryptionKey();
  if (!key) throw new Error(`${ENCRYPTION_KEY_ENV} is required for key encryption`);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64');
}

function decryptKey(stored: string): string | null {
  const key = getEncryptionKey();
  if (!key) return stored;
  try {
    const buf = Buffer.from(stored, 'base64');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const encrypted = buf.subarray(28);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return decipher.update(encrypted) + decipher.final('utf8');
  } catch {
    return null;
  }
}

const CHECKOUT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

type CryptoOrderRow = {
  ref: string;
  tier: string;
  mode: 'subscription' | 'payment';
  asset: 'sol' | 'usdc';
  amount_units: string;
  usd_cents: number;
  address: string;
  status: string;
  signature: string | null;
  created_at: string;
  expires_at: string;
};

function cryptoOrderRowToRecord(row: CryptoOrderRow): CryptoOrderRecord {
  return {
    ref: row.ref,
    tier: row.tier,
    mode: row.mode,
    asset: row.asset,
    amountUnits: row.amount_units,
    usdCents: row.usd_cents,
    address: row.address,
    status: parseCryptoOrderStatus(row.status),
    signature: row.signature,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export class BillingDb {
  private db: Database.Database;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS billing_customers (
        stripe_customer_id TEXT PRIMARY KEY,
        email TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS billing_subscriptions (
        stripe_subscription_id TEXT PRIMARY KEY,
        stripe_customer_id TEXT NOT NULL,
        tier TEXT NOT NULL,
        status TEXT NOT NULL,
        current_period_end INTEGER,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS billing_api_keys (
        key_id TEXT PRIMARY KEY,
        key_hash TEXT NOT NULL,
        tier TEXT NOT NULL,
        stripe_customer_id TEXT,
        stripe_subscription_id TEXT,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS credit_balances (
        stripe_customer_id TEXT PRIMARY KEY,
        mcp_credits INTEGER NOT NULL DEFAULT 0,
        web_credits INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS checkout_sessions (
        stripe_session_id TEXT PRIMARY KEY,
        stripe_customer_id TEXT,
        key_id TEXT,
        key_plaintext TEXT,
        tier TEXT,
        mode TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS crypto_orders (
        ref TEXT PRIMARY KEY,
        tier TEXT NOT NULL,
        mode TEXT NOT NULL,
        asset TEXT NOT NULL,
        amount_units TEXT NOT NULL,
        usd_cents INTEGER NOT NULL,
        address TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        signature TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_billing_keys_hash ON billing_api_keys(key_hash);
      CREATE INDEX IF NOT EXISTS idx_billing_keys_customer ON billing_api_keys(stripe_customer_id);
      CREATE INDEX IF NOT EXISTS idx_billing_keys_subscription ON billing_api_keys(stripe_subscription_id);
      CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_customer_status ON billing_subscriptions(stripe_customer_id, status);
      CREATE INDEX IF NOT EXISTS idx_checkout_sessions_customer ON checkout_sessions(stripe_customer_id);
      CREATE INDEX IF NOT EXISTS idx_crypto_orders_pending ON crypto_orders(status, asset);
    `);
    // One on-chain signature may ever credit exactly one order — enforced by the
    // UNIQUE index this migration creates (payments review PR #250, BLOCK-2).
    this.migrateCryptoOrderSignatureUnique();
  }

  /**
   * Deduplicates legacy rows that share a signature (possible before the UNIQUE
   * constraint existed: a restart replay could store one payment on two orders),
   * then creates the unique index. The OLDEST row keeps the claim — it is the
   * legitimate first credit; later duplicates are detached (signature = NULL)
   * so the index can exist. Their already-shipped fulfillments are an ops
   * matter the DB cannot undo.
   */
  private migrateCryptoOrderSignatureUnique(): void {
    const dupes = this.db
      .prepare(
        `SELECT signature FROM crypto_orders WHERE signature IS NOT NULL
         GROUP BY signature HAVING COUNT(*) > 1`
      )
      .all() as Array<{ signature: string }>;
    if (dupes.length > 0) {
      const detachLaterDuplicates = this.db.prepare(
        `UPDATE crypto_orders SET signature = NULL
         WHERE signature = ? AND ref NOT IN (
           SELECT ref FROM crypto_orders WHERE signature = ? ORDER BY created_at ASC, rowid ASC LIMIT 1
         )`
      );
      this.db.transaction(() => {
        for (const { signature } of dupes) detachLaterDuplicates.run(signature, signature);
      })();
    }
    // Multiple NULL signatures are allowed by SQLite, so pending/expired rows coexist.
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_crypto_orders_signature ON crypto_orders(signature)');
  }

  /** Runs fn inside a single better-sqlite3 transaction: commits together or rolls back together. */
  runInTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  // ── Customers ──────────────────────────────────────────────────────────────

  upsertCustomer(stripeCustomerId: string, email: string | null): void {
    this.db.prepare(
      `INSERT INTO billing_customers (stripe_customer_id, email)
       VALUES (?, ?)
       ON CONFLICT(stripe_customer_id) DO UPDATE SET email = excluded.email`
    ).run(stripeCustomerId, email);
  }

  getCustomer(stripeCustomerId: string): BillingCustomer | null {
    const row = this.db.prepare('SELECT * FROM billing_customers WHERE stripe_customer_id = ?').get(stripeCustomerId) as
      | { stripe_customer_id: string; email: string | null; created_at: string }
      | undefined;
    if (!row) return null;
    return { stripeCustomerId: row.stripe_customer_id, email: row.email, createdAt: row.created_at };
  }

  // ── Subscriptions ──────────────────────────────────────────────────────────

  upsertSubscription(sub: BillingSubscription): void {
    this.db.prepare(
      `INSERT INTO billing_subscriptions (stripe_subscription_id, stripe_customer_id, tier, status, current_period_end, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(stripe_subscription_id) DO UPDATE SET
         status = excluded.status,
         tier = excluded.tier,
         current_period_end = excluded.current_period_end,
         updated_at = excluded.updated_at`
    ).run(
      sub.stripeSubscriptionId,
      sub.stripeCustomerId,
      sub.tier,
      sub.status,
      sub.currentPeriodEnd,
      sub.createdAt,
      sub.updatedAt
    );
  }

  getSubscription(stripeSubscriptionId: string): BillingSubscription | null {
    const row = this.db.prepare('SELECT * FROM billing_subscriptions WHERE stripe_subscription_id = ?').get(stripeSubscriptionId) as
      | {
          stripe_subscription_id: string;
          stripe_customer_id: string;
          tier: Tier;
          status: string;
          current_period_end: number | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      stripeSubscriptionId: row.stripe_subscription_id,
      stripeCustomerId: row.stripe_customer_id,
      tier: row.tier,
      status: row.status,
      currentPeriodEnd: row.current_period_end,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getActiveSubscriptionForCustomer(stripeCustomerId: string): BillingSubscription | null {
    const row = this.db
      .prepare(
        `SELECT * FROM billing_subscriptions WHERE stripe_customer_id = ? AND status IN (${sqlStatusList(ENTITLED_SUBSCRIPTION_STATUSES)}) ORDER BY created_at DESC LIMIT 1`
      )
      .get(stripeCustomerId) as
      | {
          stripe_subscription_id: string;
          stripe_customer_id: string;
          tier: Tier;
          status: string;
          current_period_end: number | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      stripeSubscriptionId: row.stripe_subscription_id,
      stripeCustomerId: row.stripe_customer_id,
      tier: row.tier,
      status: row.status,
      currentPeriodEnd: row.current_period_end,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  cancelSubscription(stripeSubscriptionId: string): void {
    this.db.prepare(
      `UPDATE billing_subscriptions SET status = ?, updated_at = datetime('now') WHERE stripe_subscription_id = ?`
    ).run(CANCELED_SUBSCRIPTION_STATUS, stripeSubscriptionId);
    this.db.prepare(
      `UPDATE billing_api_keys SET tier = 'free' WHERE stripe_subscription_id = ?`
    ).run(stripeSubscriptionId);
  }

  // ── API Keys ───────────────────────────────────────────────────────────────

  generateAndStoreApiKey(tier: Tier, name: string, stripeCustomerId?: string, stripeSubscriptionId?: string): {
    key: string;
    keyId: string;
  } {
    const { key, keyId, keyHash } = generateKey(tier, name);
    this.db.prepare(
      `INSERT INTO billing_api_keys (key_id, key_hash, tier, stripe_customer_id, stripe_subscription_id, name)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(keyId, keyHash, tier, stripeCustomerId ?? null, stripeSubscriptionId ?? null, name);
    return { key, keyId };
  }

  authenticateApiKey(rawKey: string): { tier: Tier; name: string; keyId: string } | null {
    const keyHash = hashKey(rawKey);
    const hashBuf = Buffer.from(keyHash);
    const row = this.db.prepare('SELECT key_id, tier, name, key_hash FROM billing_api_keys WHERE key_hash = ?').get(keyHash) as
      | { key_id: string; tier: Tier; name: string; key_hash: string }
      | undefined;
    if (!row) return null;
    const rowBuf = Buffer.from(row.key_hash);
    if (rowBuf.length === hashBuf.length && timingSafeEqual(rowBuf, hashBuf)) {
      return { tier: row.tier, name: row.name, keyId: row.key_id };
    }
    return null;
  }

  getApiKeyById(keyId: string): BillingApiKey | null {
    const row = this.db.prepare('SELECT * FROM billing_api_keys WHERE key_id = ?').get(keyId) as
      | {
          key_id: string;
          key_hash: string;
          tier: Tier;
          stripe_customer_id: string | null;
          stripe_subscription_id: string | null;
          name: string;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      keyId: row.key_id,
      keyHash: row.key_hash,
      tier: row.tier,
      stripeCustomerId: row.stripe_customer_id,
      stripeSubscriptionId: row.stripe_subscription_id,
      name: row.name,
      createdAt: row.created_at,
    };
  }

  updateKeyTier(keyId: string, tier: Tier): void {
    this.db.prepare('UPDATE billing_api_keys SET tier = ? WHERE key_id = ?').run(tier, keyId);
  }

  /**
   * Delete one API key row. From then on `authenticateApiKey` finds no row for that key, so the
   * key answers 401 on the server's next request with no restart: the server reads the table per
   * request. Returns the key as it was, or null when no key has that id. The caller decides which
   * keys may be deleted (see cli-key.ts: not a key that belongs to a billing customer).
   */
  deleteApiKey(keyId: string): BillingApiKey | null {
    const existing = this.getApiKeyById(keyId);
    if (!existing) return null;
    this.db.prepare('DELETE FROM billing_api_keys WHERE key_id = ?').run(keyId);
    return existing;
  }

  getCustomerIdByKeyId(keyId: string): string | null {
    const row = this.db.prepare('SELECT stripe_customer_id FROM billing_api_keys WHERE key_id = ?').get(keyId) as
      | { stripe_customer_id: string | null }
      | undefined;
    return row?.stripe_customer_id ?? null;
  }

  listKeysForCustomer(stripeCustomerId: string): BillingApiKey[] {
    const rows = this.db.prepare('SELECT * FROM billing_api_keys WHERE stripe_customer_id = ? ORDER BY created_at DESC').all(
      stripeCustomerId
    ) as Array<{
      key_id: string;
      key_hash: string;
      tier: Tier;
      stripe_customer_id: string | null;
      stripe_subscription_id: string | null;
      name: string;
      created_at: string;
    }>;
    return rows.map((row) => ({
      keyId: row.key_id,
      keyHash: row.key_hash,
      tier: row.tier,
      stripeCustomerId: row.stripe_customer_id,
      stripeSubscriptionId: row.stripe_subscription_id,
      name: row.name,
      createdAt: row.created_at,
    }));
  }

  // ── Credits ────────────────────────────────────────────────────────────────

  addCredits(stripeCustomerId: string, mcpCredits: number, webCredits: number): void {
    this.db.prepare(
      `INSERT INTO credit_balances (stripe_customer_id, mcp_credits, web_credits, updated_at)
       VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT(stripe_customer_id) DO UPDATE SET
         mcp_credits = mcp_credits + excluded.mcp_credits,
         web_credits = web_credits + excluded.web_credits,
         updated_at = datetime('now')`
    ).run(stripeCustomerId, mcpCredits, webCredits);
  }

  getCredits(stripeCustomerId: string): CreditBalance | null {
    const row = this.db.prepare('SELECT * FROM credit_balances WHERE stripe_customer_id = ?').get(stripeCustomerId) as
      | { stripe_customer_id: string; mcp_credits: number; web_credits: number; updated_at: string }
      | undefined;
    if (!row) return null;
    return {
      stripeCustomerId: row.stripe_customer_id,
      mcpCredits: row.mcp_credits,
      webCredits: row.web_credits,
      updatedAt: row.updated_at,
    };
  }

  deductMcpCredit(stripeCustomerId: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE credit_balances SET mcp_credits = mcp_credits - 1, updated_at = datetime('now')
         WHERE stripe_customer_id = ? AND mcp_credits > 0`
      )
      .run(stripeCustomerId);
    return result.changes > 0;
  }

  deductWebCredit(stripeCustomerId: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE credit_balances SET web_credits = web_credits - 1, updated_at = datetime('now')
         WHERE stripe_customer_id = ? AND web_credits > 0`
      )
      .run(stripeCustomerId);
    return result.changes > 0;
  }

  // ── Checkout Sessions ──────────────────────────────────────────────────────

  createCheckoutSession(
    stripeSessionId: string,
    mode: 'subscription' | 'payment',
    stripeCustomerId?: string,
    tier?: Tier
  ): void {
    this.db.prepare(
      `INSERT INTO checkout_sessions (stripe_session_id, stripe_customer_id, tier, mode, status)
       VALUES (?, ?, ?, ?, ?)`
    ).run(stripeSessionId, stripeCustomerId ?? null, tier ?? null, mode, CHECKOUT_SESSION_INITIAL);
  }

  /**
   * The one `pending -> completed` transition (see billing-states.ts). Refuses
   * with IllegalTransitionError when the session is already completed — a
   * second completion would overwrite key_id and re-arm a consumed key. When
   * no row exists (purged, or never written) the completion is still recorded
   * so the caller's idempotency check sees it; that path needs `mode`.
   */
  completeCheckoutSession(
    stripeSessionId: string,
    stripeCustomerId: string,
    keyId: string,
    keyPlaintext: string,
    tier: Tier,
    mode?: 'subscription' | 'payment'
  ): void {
    const encrypted = encryptKey(keyPlaintext);
    this.db.transaction(() => {
      const current = this.getCheckoutSessionStatus(stripeSessionId);
      assertCheckoutSessionTransition(current, CheckoutSessionStatus.Completed);
      if (current === null) {
        if (!mode) throw new IllegalTransitionError('checkout session', null, CheckoutSessionStatus.Completed);
        this.db.prepare(
          `INSERT INTO checkout_sessions (stripe_session_id, stripe_customer_id, key_id, key_plaintext, tier, mode, status)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(stripeSessionId, stripeCustomerId, keyId, encrypted, tier, mode, CheckoutSessionStatus.Completed);
        return;
      }
      const result = this.db.prepare(
        `UPDATE checkout_sessions
         SET stripe_customer_id = ?, key_id = ?, key_plaintext = ?, tier = ?, status = ?
         WHERE stripe_session_id = ? AND status = ?`
      ).run(stripeCustomerId, keyId, encrypted, tier, CheckoutSessionStatus.Completed, stripeSessionId, current);
      if (result.changes === 0) throw new IllegalTransitionError('checkout session', current, CheckoutSessionStatus.Completed);
    })();
  }

  /** Whether the session has reached its terminal `completed` state (the fulfillment idempotency check). */
  isCheckoutSessionCompleted(stripeSessionId: string): boolean {
    return this.getCheckoutSessionStatus(stripeSessionId) === CheckoutSessionStatus.Completed;
  }

  private getCheckoutSessionStatus(stripeSessionId: string): CheckoutSessionStatus | null {
    const row = this.db.prepare('SELECT status FROM checkout_sessions WHERE stripe_session_id = ?').get(stripeSessionId) as
      | { status: string }
      | undefined;
    return row ? parseCheckoutSessionStatus(row.status) : null;
  }

  getCheckoutSession(stripeSessionId: string): CheckoutSessionRecord | null {
    const row = this.db.prepare('SELECT * FROM checkout_sessions WHERE stripe_session_id = ?').get(stripeSessionId) as
      | {
          stripe_session_id: string;
          stripe_customer_id: string | null;
          key_id: string | null;
          key_plaintext: string | null;
          tier: Tier | null;
          mode: 'subscription' | 'payment';
          status: string;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      stripeSessionId: row.stripe_session_id,
      stripeCustomerId: row.stripe_customer_id,
      keyId: row.key_id,
      keyPlaintext: row.key_plaintext,
      tier: row.tier,
      mode: row.mode,
      status: parseCheckoutSessionStatus(row.status),
      createdAt: row.created_at,
    };
  }

  consumeCheckoutSessionApiKey(stripeSessionId: string): CheckoutSessionRecord | null {
    const session = this.getCheckoutSession(stripeSessionId);
    // Only key_ready -> key_claimed consumes; awaiting_payment / key_claimed are returned as-is.
    if (!session || checkoutKeyPhase(session) !== 'key_ready' || !session.keyPlaintext) return session;
    const decrypted = decryptKey(session.keyPlaintext);
    if (!decrypted) return null;
    this.db
      .prepare('UPDATE checkout_sessions SET key_plaintext = NULL WHERE stripe_session_id = ?')
      .run(stripeSessionId);
    return { ...session, keyPlaintext: decrypted };
  }

  purgeExpiredCheckoutSessions(): number {
    const pendingCutoff = new Date(Date.now() - CHECKOUT_SESSION_TTL_MS).toISOString();
    const completedCutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString(); // 90 days
    const pendingResult = this.db.prepare(
      `DELETE FROM checkout_sessions WHERE created_at < ? AND status = ?`
    ).run(pendingCutoff, CheckoutSessionStatus.Pending);
    this.db.prepare(
      `UPDATE checkout_sessions SET key_plaintext = NULL WHERE created_at < ? AND key_plaintext IS NOT NULL`
    ).run(pendingCutoff);
    const completedResult = this.db.prepare(
      `DELETE FROM checkout_sessions WHERE created_at < ? AND status = ?`
    ).run(completedCutoff, CheckoutSessionStatus.Completed);
    return pendingResult.changes + completedResult.changes;
  }

  // ── Crypto orders (direct-to-wallet Solana checkout) ──────────────────────

  createCryptoOrder(order: {
    ref: string;
    tier: string;
    mode: 'subscription' | 'payment';
    asset: 'sol' | 'usdc';
    amountUnits: string;
    usdCents: number;
    address: string;
    createdAt: string;
    expiresAt: string;
  }): void {
    this.db.prepare(
      `INSERT INTO crypto_orders (ref, tier, mode, asset, amount_units, usd_cents, address, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      order.ref,
      order.tier,
      order.mode,
      order.asset,
      order.amountUnits,
      order.usdCents,
      order.address,
      CRYPTO_ORDER_INITIAL,
      order.createdAt,
      order.expiresAt
    );
  }

  getCryptoOrder(ref: string): CryptoOrderRecord | null {
    const row = this.db.prepare('SELECT * FROM crypto_orders WHERE ref = ?').get(ref) as CryptoOrderRow | undefined;
    return row ? cryptoOrderRowToRecord(row) : null;
  }

  listPendingCryptoOrders(): CryptoOrderRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM crypto_orders WHERE status = ? ORDER BY created_at ASC, ref ASC')
      .all(CryptoOrderStatus.Pending) as CryptoOrderRow[];
    return rows.map(cryptoOrderRowToRecord);
  }

  /**
   * Atomically claims a pending order for one signature. Returns false when the
   * order is no longer pending OR when the signature already credited another
   * order — the claim is signature-scoped, not order-scoped, so a replayed
   * payment (restart, second process) can never double-credit. The UNIQUE
   * signature index backs the check; a cross-process race that slips past the
   * NOT EXISTS guard lands on the constraint and also returns false.
   */
  markCryptoOrderPaid(ref: string, signature: string): boolean {
    assertCryptoOrderTransition(CryptoOrderStatus.Pending, CryptoOrderStatus.Paid);
    try {
      const result = this.db
        .prepare(
          `UPDATE crypto_orders SET status = ?, signature = ?
           WHERE ref = ? AND status = ?
             AND NOT EXISTS (SELECT 1 FROM crypto_orders WHERE signature = ?)`
        )
        .run(CryptoOrderStatus.Paid, signature, ref, CryptoOrderStatus.Pending, signature);
      return result.changes > 0;
    } catch (err) {
      if (err instanceof Error && /UNIQUE constraint/i.test(err.message)) return false;
      throw err;
    }
  }

  /**
   * Orders that reached paid without a completed checkout session — the state a
   * crash between payment-claim and fulfillment used to strand forever. The
   * poller sweeps and re-fulfills these idempotently on every tick.
   */
  listPaidUnfulfilledCryptoOrders(): CryptoOrderRecord[] {
    const rows = this.db
      .prepare(
        // crypto:<ref> is cryptoSessionId() from billing-crypto.ts (not imported
        // here to keep the dependency direction one-way).
        `SELECT o.* FROM crypto_orders o
         LEFT JOIN checkout_sessions s ON s.stripe_session_id = 'crypto:' || o.ref
         WHERE o.status = ? AND (s.status IS NULL OR s.status <> ?)
         ORDER BY o.created_at ASC, o.ref ASC`
      )
      .all(CryptoOrderStatus.Paid, CheckoutSessionStatus.Completed) as CryptoOrderRow[];
    return rows.map(cryptoOrderRowToRecord);
  }

  /** The batch `pending -> expired` transition for orders past their expiry. */
  expireStaleCryptoOrders(nowIso: string): number {
    assertCryptoOrderTransition(CryptoOrderStatus.Pending, CryptoOrderStatus.Expired);
    const result = this.db
      .prepare('UPDATE crypto_orders SET status = ? WHERE status = ? AND expires_at < ?')
      .run(CryptoOrderStatus.Expired, CryptoOrderStatus.Pending, nowIso);
    return result.changes;
  }

  // ── Cleanup ────────────────────────────────────────────────────────────────

  close(): void {
    this.db.close();
  }
}

export function defaultBillingDbPath(): string {
  if (process.env.ACHIOTE_BILLING_DB) {
    return path.resolve(process.env.ACHIOTE_BILLING_DB);
  }
  const cacheRoot = process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache');
  return path.join(cacheRoot, 'achiote', 'billing.db');
}
