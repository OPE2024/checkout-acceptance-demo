/**
 * Thin Checkout.com Unified Payments API client.
 *
 * Base URLs are account-specific and take the form:
 *   sandbox     https://{prefix}.api.sandbox.checkout.com
 *   production  https://{prefix}.api.checkout.com
 *
 * Older accounts use the prefix-less https://api.sandbox.checkout.com. Set
 * CHECKOUT_API_BASE in .env to whichever your dashboard shows.
 */

const crypto = require('crypto');

const API_BASE = (process.env.CHECKOUT_API_BASE || 'https://api.sandbox.checkout.com').replace(/\/$/, '');
const SECRET_KEY = process.env.CHECKOUT_SECRET_KEY;

async function call(path, { method = 'POST', body, idempotencyKey, auth = SECRET_KEY } = {}) {
  const headers = {
    Authorization: auth,
    'Content-Type': 'application/json',
  };
  // Idempotency matters more than people think: a retried POST /payments without
  // a key is how merchants double-charge customers during a timeout.
  if (idempotencyKey) headers['Cko-Idempotency-Key'] = idempotencyKey;

  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }

  return { status: res.status, ok: res.ok, body: json };
}

/**
 * Request a payment using a card token from Frames.
 * Setting `three_ds.enabled` lets us force authentication on the step-up retry.
 */
async function createPayment({
  token,
  amount,
  currency,
  reference,
  threeDs = false,
  successUrl,
  failureUrl,
  customer,
  idempotencyKey,
}) {
  return call('/payments', {
    body: {
      source: { type: 'token', token },
      amount, // minor units: 1000 = 10.00
      currency,
      reference,
      processing_channel_id: process.env.CHECKOUT_PROCESSING_CHANNEL_ID || undefined,
      customer: customer ? { email: customer.email, name: customer.name } : undefined,
      '3ds': { enabled: threeDs, attempt_n3d: !threeDs },
      success_url: successUrl,
      failure_url: failureUrl,
    },
    idempotencyKey,
  });
}

async function getPayment(paymentId) {
  return call(`/payments/${paymentId}`, { method: 'GET' });
}

/**
 * Verify a webhook. Checkout signs the raw request body with HMAC-SHA256 (hex)
 * using the signature key generated for that webhook configuration, NOT your
 * sk_ secret key, and sends it in the Cko-Signature header.
 *
 * Note there is no timestamp in the signature, so there is no replay window to
 * check. We dedupe on event id instead.
 */
function verifyWebhook(rawBody, signatureHeader, signatureKey) {
  if (!signatureHeader || !signatureKey) return false;
  const expected = crypto
    .createHmac('sha256', signatureKey)
    .update(rawBody, 'utf8')
    .digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signatureHeader), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

module.exports = { createPayment, getPayment, verifyWebhook, API_BASE };
