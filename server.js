require('dotenv').config();

const express = require('express');
const crypto = require('crypto');
const path = require('path');

const { createPayment, getPayment, verifyWebhook } = require('./lib/checkout');
const { decide, acceptanceStats } = require('./lib/declines');

const app = express();
const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;

// Webhooks must verify against the RAW body, so this route gets the raw parser
// before express.json() touches anything.
app.use('/webhooks/checkout', express.raw({ type: '*/*' }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

/**
 * In-memory attempt log. A real integration persists this; the point here is to
 * show the shape of what you would store, which is more than "did it work".
 */
const attempts = [];
const seenEvents = new Set(); // webhook dedupe, since Cko-Signature has no timestamp

function record(entry) {
  const row = { id: crypto.randomUUID(), at: new Date().toISOString(), ...entry };
  attempts.unshift(row);
  return row;
}

/** Normalise a Checkout payment response into one attempt row. */
function toAttempt({ apiResult, amount, currency, reference, threeDs, parentId }) {
  const b = apiResult.body || {};
  const approved = b.approved === true;
  const pending = b.status === 'Pending'; // 3DS redirect in flight

  return {
    paymentId: b.id || null,
    reference,
    amount,
    currency,
    threeDs,
    parentId: parentId || null,
    httpStatus: apiResult.status,
    status: b.status || (apiResult.ok ? 'Unknown' : 'Error'),
    approved,
    pending,
    scheme: b.source?.scheme || null,
    last4: b.source?.last4 || null,
    redirectUrl: b._links?.redirect?.href || null,
    decision: pending ? null : decide(b.response_code, b.response_summary),
  };
}

// ---------------------------------------------------------------------------
// Take a payment
// ---------------------------------------------------------------------------
app.post('/api/pay', async (req, res) => {
  const { token, amount = 2500, currency = 'GBP', threeDs = false, email } = req.body || {};
  if (!token) return res.status(400).json({ error: 'Missing card token' });

  const reference = `DEMO-${Date.now()}`;
  const apiResult = await createPayment({
    token,
    amount,
    currency,
    reference,
    threeDs,
    customer: email ? { email } : undefined,
    // We append our own reference rather than relying on the gateway to echo a
    // payment id back on the redirect. Our identifier, our guarantee.
    successUrl: `${BASE_URL}/return?outcome=success&ref=${encodeURIComponent(reference)}`,
    failureUrl: `${BASE_URL}/return?outcome=failure&ref=${encodeURIComponent(reference)}`,
    idempotencyKey: reference,
  });

  const row = record(toAttempt({ apiResult, amount, currency, reference, threeDs }));
  res.json({ attempt: row, stats: acceptanceStats(attempts) });
});

// ---------------------------------------------------------------------------
// Act on the retry decision
//
// This is the part a merchant actually cares about. We do not re-present blindly:
// we only retry what the classifier says is worth retrying, and a soft decline
// under SCA gets re-presented WITH 3DS rather than identically.
// ---------------------------------------------------------------------------
app.post('/api/retry/:id', async (req, res) => {
  const original = attempts.find((a) => a.id === req.params.id);
  if (!original) return res.status(404).json({ error: 'Unknown attempt' });
  if (!original.decision?.retry) {
    return res.status(400).json({ error: 'This decline is not retryable', decision: original.decision });
  }
  const { token } = req.body || {};
  if (!token) return res.status(400).json({ error: 'Need a fresh token to re-present' });

  const stepUp = original.decision.action === 'step_up_3ds';
  const reference = `${original.reference}-R`;

  const apiResult = await createPayment({
    token,
    amount: original.amount,
    currency: original.currency,
    reference,
    threeDs: stepUp ? true : original.threeDs,
    successUrl: `${BASE_URL}/return?outcome=success&ref=${encodeURIComponent(reference)}`,
    failureUrl: `${BASE_URL}/return?outcome=failure&ref=${encodeURIComponent(reference)}`,
    idempotencyKey: reference,
  });

  const row = record(
    toAttempt({
      apiResult,
      amount: original.amount,
      currency: original.currency,
      reference,
      threeDs: stepUp ? true : original.threeDs,
      parentId: original.id,
    })
  );
  res.json({ attempt: row, steppedUp: stepUp, stats: acceptanceStats(attempts) });
});

// ---------------------------------------------------------------------------
// 3DS return
// ---------------------------------------------------------------------------
/**
 * Resolve which attempt this redirect belongs to, in order of how much we trust
 * the source. Checkout may or may not echo a payment id on the redirect
 * depending on configuration, so our own `ref` is the reliable path and the
 * most-recent-pending fallback keeps a manual browser poke from dead-ending.
 */
function resolveReturningAttempt({ ckoPaymentId, ref }) {
  if (ckoPaymentId) {
    const byId = attempts.find((a) => a.paymentId === ckoPaymentId);
    if (byId) return byId;
  }
  if (ref) {
    const byRef = attempts.find((a) => a.reference === ref);
    if (byRef) return byRef;
  }
  return attempts.find((a) => a.pending && a.paymentId) || null;
}

app.get('/return', async (req, res) => {
  const { outcome, ref } = req.query;
  const ckoPaymentId = req.query['cko-payment-id'] || req.query['cko-session-id'];

  const attempt = resolveReturningAttempt({ ckoPaymentId, ref });

  if (attempt?.paymentId) {
    // Never trust the redirect itself as proof of outcome. The browser just
    // came back from a page we do not control; the gateway is the authority.
    const result = await getPayment(attempt.paymentId);
    const b = result.body || {};
    attempt.status = b.status || attempt.status;
    attempt.approved = b.approved === true;
    attempt.pending = b.status === 'Pending';

    // Get payment details does not always echo a response_code. Classifying an
    // absent code would stamp a perfectly good payment "unknown / manual
    // review", so only overwrite the decision when we actually learned
    // something, and fall back to the approval outcome when we did not.
    if (b.response_code) {
      attempt.decision = decide(b.response_code, b.response_summary);
    } else if (attempt.approved) {
      attempt.decision = decide('10000', b.status || 'Approved');
    }
    attempt.reconciledVia = ckoPaymentId ? 'gateway_param' : ref ? 'own_reference' : 'pending_fallback';
    console.log(`[3ds] ${attempt.reference} -> ${attempt.status} (${attempt.reconciledVia})`);
  } else {
    console.warn('[3ds] returned with no resolvable attempt', req.query);
  }

  res.redirect(`/?outcome=${outcome || 'unknown'}`);
});

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------
app.post('/webhooks/checkout', (req, res) => {
  const raw = req.body.toString('utf8');
  const ok = verifyWebhook(raw, req.get('cko-signature'), process.env.CHECKOUT_WEBHOOK_SIGNATURE_KEY);

  // Reject before parsing. An unverified webhook is untrusted input.
  if (!ok) return res.status(401).send('Bad signature');

  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return res.status(400).send('Bad payload');
  }

  // No timestamp in the signature means no replay window, so dedupe on event id.
  if (seenEvents.has(event.id)) return res.status(200).send('Duplicate ignored');
  seenEvents.add(event.id);

  const paymentId = event.data?.id;
  const existing = attempts.find((a) => a.paymentId === paymentId);
  if (existing) {
    existing.webhookType = event.type;
    if (event.type === 'payment_approved') {
      existing.approved = true;
      existing.status = 'Authorized';
      existing.pending = false;
    }
    if (event.type === 'payment_declined') {
      existing.approved = false;
      existing.status = 'Declined';
      existing.pending = false;
      existing.decision = decide(event.data?.response_code, event.data?.response_summary);
    }
  }

  console.log(`[webhook] ${event.type} ${paymentId} verified`);
  res.status(200).send('OK');
});

// ---------------------------------------------------------------------------
app.get('/api/attempts', (_req, res) => {
  res.json({ attempts, stats: acceptanceStats(attempts) });
});

app.get('/api/config', (_req, res) => {
  res.json({
    publicKey: process.env.CHECKOUT_PUBLIC_KEY || null,
    configured: Boolean(process.env.CHECKOUT_PUBLIC_KEY && process.env.CHECKOUT_SECRET_KEY),
  });
});

app.listen(PORT, () => {
  console.log(`Checkout.com demo on ${BASE_URL}`);
  if (!process.env.CHECKOUT_SECRET_KEY) {
    console.log('No CHECKOUT_SECRET_KEY set. Copy .env.example to .env and add your sandbox keys.');
  }
});
