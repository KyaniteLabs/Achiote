// /billing/* routes: Stripe checkout + portal + webhook, crypto orders, checkout-session key
// delivery. Moved verbatim from http-server.ts (card t_81c865bb, L4#13; `return;` became `return true;`
// so the dispatcher knows the route answered). Nothing here is reachable unless the caller configured it.
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { BillingStripe, type CheckoutTier } from '../lib/billing-stripe.js';
import type { BillingDb } from '../lib/billing-db.js';
import { CryptoOrderError, type CryptoCheckout } from '../lib/billing-crypto.js';
import { extractApiKey, extractBearer, logSecurityEvent, readBody, sendJson } from './respond.js';
import type { Tier } from '../lib/auth.js';

export function isSubscriptionCheckoutTier(tier: string): tier is Extract<Tier, 'personal' | 'family'> {
  return tier === 'personal' || tier === 'family';
}

export function isPaymentCheckoutTier(tier: string): tier is Extract<CheckoutTier, 'memory-pack' | 'family-sprint'> {
  return tier === 'memory-pack' || tier === 'family-sprint';
}

export type BillingContext = {
  billingStripe: BillingStripe | null;
  billingDb: BillingDb | null;
  cryptoCheckout: CryptoCheckout | null;
  port: number;
  staticDir: string;
};

/** Returns true when a /billing route answered; false means the method/path pair is not a route. */
export async function handleBillingRoute(ctx: BillingContext, pathname: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const { billingStripe, billingDb, cryptoCheckout, port: PORT, staticDir: STATIC_DIR } = ctx;
if (pathname === '/billing/checkout' && req.method === 'POST') {
  if (!billingStripe || !billingDb) {
    sendJson(res, 503, { error: 'Billing is not configured' });
    return true;
  }
  let raw: string;
  try { raw = await readBody(req, 10_000); } catch { sendJson(res, 413, { error: 'Body too large' }); return true; }
  let parsed: { tier?: string; mode?: string; billing?: string; email?: string };
  try { parsed = JSON.parse(raw); } catch { sendJson(res, 400, { error: 'Invalid JSON' }); return true; }
  if (parsed.mode && parsed.mode !== 'subscription' && parsed.mode !== 'payment') {
    sendJson(res, 400, { error: 'Invalid checkout mode. Use subscription or payment.' });
    return true;
  }
  const mode: 'subscription' | 'payment' = parsed.mode === 'payment' ? 'payment' : 'subscription';
  const billing = parsed.billing === 'annual' ? 'annual' : 'monthly';
  const requestedTier = parsed.tier ?? (mode === 'payment' ? 'memory-pack' : 'personal');
  try {
    if (mode === 'subscription') {
      if (!isSubscriptionCheckoutTier(requestedTier)) {
        sendJson(res, 400, { error: 'Invalid tier for subscription. Use personal or family.' });
        return true;
      }
      if (billing === 'annual' && requestedTier !== 'personal') {
        sendJson(res, 400, { error: 'Annual billing is available for personal only.' });
        return true;
      }
      const session = await billingStripe.createCheckoutSession({ tier: requestedTier, mode, billingCycle: billing, customerEmail: parsed.email });
      billingDb.createCheckoutSession(session.sessionId, mode, undefined, requestedTier);
      sendJson(res, 200, { url: session.url });
      return true;
    }

    if (!isPaymentCheckoutTier(requestedTier)) {
      sendJson(res, 400, { error: 'Invalid tier for one-time payment. Use memory-pack or family-sprint.' });
      return true;
    }
    const tier: CheckoutTier = requestedTier;
    const session = await billingStripe.createCheckoutSession({ tier, mode, billingCycle: billing, customerEmail: parsed.email });
    billingDb.createCheckoutSession(session.sessionId, mode);
    sendJson(res, 200, { url: session.url });
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : 'Checkout failed' });
  }
  return true;
}

if (pathname === '/billing/crypto-order' && req.method === 'POST') {
  if (!cryptoCheckout) {
    sendJson(res, 503, { error: 'Crypto payments not configured' });
    return true;
  }
  let raw: string;
  try { raw = await readBody(req, 10_000); } catch { sendJson(res, 413, { error: 'Body too large' }); return true; }
  let parsed: { tier?: string; mode?: string; asset?: string; billing?: string };
  try { parsed = JSON.parse(raw); } catch { sendJson(res, 400, { error: 'Invalid JSON' }); return true; }
  if (parsed.mode && parsed.mode !== 'subscription' && parsed.mode !== 'payment') {
    sendJson(res, 400, { error: 'Invalid checkout mode. Use subscription or payment.' });
    return true;
  }
  if (parsed.asset && parsed.asset !== 'sol' && parsed.asset !== 'usdc') {
    sendJson(res, 400, { error: 'Invalid asset. Use sol or usdc.' });
    return true;
  }
  if (parsed.billing === 'annual') {
    sendJson(res, 400, { error: 'Annual billing is not supported for crypto checkout.' });
    return true;
  }
  const mode: 'subscription' | 'payment' = parsed.mode === 'payment' ? 'payment' : 'subscription';
  const asset: 'sol' | 'usdc' = parsed.asset === 'usdc' ? 'usdc' : 'sol';
  const requestedTier = parsed.tier ?? (mode === 'payment' ? 'memory-pack' : 'personal');
  try {
    const order = await cryptoCheckout.createOrder({ tier: requestedTier, mode, asset });
    sendJson(res, 200, {
      ref: order.ref,
      asset: order.asset,
      address: order.address,
      amount: order.amount,
      uri: order.uri,
      expiresAtMs: order.expiresAtMs,
    });
  } catch (err) {
    if (err instanceof CryptoOrderError) {
      sendJson(res, err.status, { error: err.message });
    } else {
      sendJson(res, 500, { error: err instanceof Error ? err.message : 'Crypto checkout failed' });
    }
  }
  return true;
}

if (pathname === '/billing/crypto-status' && req.method === 'GET') {
  if (!cryptoCheckout) {
    sendJson(res, 503, { error: 'Crypto payments not configured' });
    return true;
  }
  const query = new URL(req.url || '', `http://localhost:${PORT}`).searchParams;
  const ref = query.get('ref')?.trim() ?? '';
  if (!/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/.test(ref)) {
    sendJson(res, 400, { error: 'Invalid order reference' });
    return true;
  }
  try {
    const { status, sessionId } = await cryptoCheckout.getOrderStatus(ref);
    sendJson(res, 200, status === 'paid' ? { status, sessionId } : { status });
  } catch (err) {
    if (err instanceof CryptoOrderError) {
      sendJson(res, err.status, { error: err.message });
    } else {
      sendJson(res, 500, { error: err instanceof Error ? err.message : 'Status lookup failed' });
    }
  }
  return true;
}

if (pathname === '/billing/portal' && req.method === 'POST') {
  if (!billingStripe || !billingDb) {
    sendJson(res, 503, { error: 'Billing is not configured' });
    return true;
  }
  const rawBillingKey = extractApiKey(req) ?? extractBearer(req);
  if (!rawBillingKey) {
    sendJson(res, 401, { error: 'Billing API key is required.' });
    return true;
  }
  const billingAuth = billingDb.authenticateApiKey(rawBillingKey);
  if (!billingAuth) {
    sendJson(res, 401, { error: 'Invalid billing API key.' });
    return true;
  }
  const customerId = billingDb.getCustomerIdByKeyId(billingAuth.keyId);
  if (!customerId) {
    sendJson(res, 403, { error: 'No Stripe billing customer is attached to this API key.' });
    return true;
  }
  try {
    const portal = await billingStripe.createCustomerPortalSession(customerId);
    sendJson(res, 200, { url: portal.url });
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : 'Portal creation failed' });
  }
  return true;
}

if (pathname === '/billing/webhook' && req.method === 'POST') {
  if (!billingStripe || !billingDb) {
    sendJson(res, 503, { error: 'Billing is not configured' });
    return true;
  }
  const signature = req.headers['stripe-signature'];
  if (typeof signature !== 'string') {
    sendJson(res, 400, { error: 'Missing stripe-signature header' });
    return true;
  }
  let raw: Buffer;
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    raw = Buffer.concat(chunks);
  } catch {
    sendJson(res, 400, { error: 'Failed to read body' });
    return true;
  }
  try {
    const event = billingStripe.constructEvent(raw, signature);
    await billingStripe.handleWebhookEvent(event, billingDb);
    sendJson(res, 200, { received: true });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : 'Webhook processing failed' });
  }
  return true;
}

if (pathname === '/billing/session' && req.method === 'GET') {
  if (!billingDb) {
    sendJson(res, 503, { error: 'Billing is not configured' });
    return true;
  }
  const query = new URL(req.url || '', `http://localhost:${PORT}`).searchParams;
  const sessionId = query.get('session_id');
  if (!sessionId) {
    sendJson(res, 400, { error: 'session_id is required' });
    return true;
  }
  const email = query.get('email')?.trim().toLowerCase();
  const session = billingDb.getCheckoutSession(sessionId);
  if (!session) {
    sendJson(res, 404, { error: 'Session not found' });
    return true;
  }
  // Crypto orders carry no email: the order ref is the buyer's proof of purchase.
  const isCryptoSession = session.stripeCustomerId?.startsWith('crypto:') === true;
  if (session.stripeCustomerId && !isCryptoSession) {
    if (!email) {
      sendJson(res, 400, { error: 'Email verification required. Include your checkout email as the ?email= parameter.' });
      return true;
    }
    const customer = billingDb.getCustomer(session.stripeCustomerId);
    if (!customer?.email || customer.email.toLowerCase() !== email) {
      logSecurityEvent('billing_session_email_mismatch', { sessionId: sessionId.slice(0, 20), path: pathname });
      sendJson(res, 403, { error: 'Email verification required. Include your checkout email as the ?email= parameter.' });
      return true;
    }
  }
  const consumed = billingDb.consumeCheckoutSessionApiKey(sessionId);
  if (!consumed) {
    sendJson(res, 404, { error: 'Session not found or key already consumed' });
    return true;
  }
  if (consumed.status === 'pending') {
    sendJson(res, 202, { status: 'pending', message: 'Payment is being processed. Please wait.' });
    return true;
  }
  sendJson(res, 200, {
    status: 'completed',
    tier: consumed.tier,
    apiKey: consumed.keyPlaintext,
    keyId: consumed.keyId,
    apiKeyAvailable: Boolean(consumed.keyPlaintext),
  });
  return true;
}

if (pathname === '/billing/success') {
  try {
    const data = await readFile(resolve(STATIC_DIR, 'billing-success.html'));
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self';" });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: 'Not found' });
  }
  return true;
}
  return false;
}
