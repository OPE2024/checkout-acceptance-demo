/**
 * Decline classification and retry strategy.
 *
 * The point of this file: a declined payment is not a dead payment. Roughly a
 * fifth of card declines are recoverable, but only if you retry the right ones,
 * the right way, at the right time. Blind retries burn issuer trust and can get
 * a merchant's BIN traffic throttled.
 *
 * Codes below are seeded from Checkout.com's response code list. Verify the full
 * table against docs before shipping anything real:
 * https://www.checkout.com/docs/resources/codes/response-codes
 */

const CATEGORY = {
  APPROVED: 'approved',
  SOFT_ISSUER: 'soft_issuer',   // issuer said no for a transient reason
  FUNDS: 'funds',               // no money right now, may be money later
  CARD_DATA: 'card_data',       // wrong/expired details, needs the customer
  AUTH_REQUIRED: 'auth_required', // step up to 3DS and try again
  FRAUD: 'fraud',               // do not retry, do not pass go
  TECHNICAL: 'technical',       // our side or the network, safe to retry fast
  UNKNOWN: 'unknown',
};

/**
 * code -> category
 * Keep this table small and honest. Anything not listed falls through to
 * UNKNOWN, which is treated conservatively (no auto retry).
 */
const CODE_MAP = {
  '10000': CATEGORY.APPROVED,
  '10100': CATEGORY.APPROVED,

  '20005': CATEGORY.SOFT_ISSUER,   // Do not honour
  '20012': CATEGORY.SOFT_ISSUER,   // Invalid transaction

  '20051': CATEGORY.FUNDS,         // Insufficient funds
  '20061': CATEGORY.FUNDS,         // Withdrawal limit exceeded
  '20065': CATEGORY.FUNDS,         // Withdrawal count limit exceeded

  '20054': CATEGORY.CARD_DATA,     // Expired card
  '20014': CATEGORY.CARD_DATA,     // Invalid card number
  '20055': CATEGORY.CARD_DATA,     // Incorrect PIN
  '20087': CATEGORY.CARD_DATA,     // Bad track data (invalid CVV and/or expiry)

  // Two different paths ask for authentication, and both want the same handling:
  // re-present with 3DS rather than re-present identically.
  '20154': CATEGORY.AUTH_REQUIRED, // 3DS authentication required (issuer soft decline)
  '43401': CATEGORY.AUTH_REQUIRED, // Risk response: additional authentication required

  '20059': CATEGORY.FRAUD,         // Suspected fraud
  '20093': CATEGORY.FRAUD,         // Pick up card
  '30033': CATEGORY.FRAUD,         // Restricted card

  '20068': CATEGORY.TECHNICAL,     // Response received too late (issuer timeout)
  '30015': CATEGORY.TECHNICAL,     // Issuer unavailable
  '30046': CATEGORY.TECHNICAL,     // Format error
};

/**
 * What to do about it. Returns a machine-readable decision plus the one-line
 * reason you would actually put in front of a merchant.
 */
const STRATEGY = {
  [CATEGORY.APPROVED]: {
    retry: false,
    action: 'none',
    customerMessage: null,
    merchantNote: 'Approved.',
  },
  [CATEGORY.SOFT_ISSUER]: {
    retry: true,
    action: 'retry_with_backoff',
    delayHours: 24,
    maxAttempts: 2,
    customerMessage: "Your bank declined this one. We'll try again shortly.",
    merchantNote:
      'Generic issuer decline. Often recovers on a retry a day later, ideally with richer request data (billing address, phone, descriptor) to lift the issuer score.',
  },
  [CATEGORY.FUNDS]: {
    retry: true,
    action: 'retry_scheduled',
    delayHours: 72,
    maxAttempts: 3,
    customerMessage: 'That card was declined. Try another card, or we can retry in a few days.',
    merchantNote:
      'Balance problem, not a card problem. Retry windows aligned to likely payday (3 to 5 days) recover a meaningful share. Do not hammer it.',
  },
  [CATEGORY.CARD_DATA]: {
    retry: false,
    action: 'request_new_credentials',
    customerMessage: 'Those card details did not work. Please check them or use another card.',
    merchantNote:
      'Needs the customer. For stored cards, this is exactly what Network Tokenisation prevents: the token survives card reissue, so expiry churn stops costing you volume.',
  },
  [CATEGORY.AUTH_REQUIRED]: {
    retry: true,
    action: 'step_up_3ds',
    delayHours: 0,
    maxAttempts: 1,
    customerMessage: 'Your bank needs to verify this payment.',
    merchantNote:
      'Soft decline under SCA. Immediately re-present the payment with 3DS and it usually authorises. Failing to step up here is one of the most common sources of silent lost revenue.',
  },
  [CATEGORY.FRAUD]: {
    retry: false,
    action: 'block',
    customerMessage: 'We could not process this payment. Please contact your bank.',
    merchantNote: 'Do not retry. Retrying suspected-fraud declines damages issuer trust.',
  },
  [CATEGORY.TECHNICAL]: {
    retry: true,
    action: 'retry_immediate',
    delayHours: 0,
    maxAttempts: 2,
    customerMessage: 'Something went wrong on our side. Trying again.',
    merchantNote: 'Transient. Retry quickly with the same idempotency key discipline.',
  },
  [CATEGORY.UNKNOWN]: {
    retry: false,
    action: 'manual_review',
    customerMessage: 'That payment did not go through. Please try another card.',
    merchantNote:
      'Unmapped response code. Default is no auto-retry: an unknown decline is not a licence to guess.',
  },
};

function classify(responseCode) {
  return CODE_MAP[String(responseCode)] || CATEGORY.UNKNOWN;
}

function decide(responseCode, responseSummary) {
  const category = classify(responseCode);
  const strategy = STRATEGY[category];
  return {
    responseCode: String(responseCode ?? ''),
    responseSummary: responseSummary || '',
    category,
    ...strategy,
  };
}

/** Acceptance rate plus how much of the decline pile is theoretically winnable. */
function acceptanceStats(attempts) {
  const total = attempts.length;
  if (total === 0) {
    return { total: 0, approved: 0, declined: 0, acceptanceRate: 0, recoverable: 0 };
  }
  const approved = attempts.filter((a) => a.approved).length;
  const declined = total - approved;
  const recoverable = attempts.filter((a) => !a.approved && a.decision?.retry).length;
  return {
    total,
    approved,
    declined,
    acceptanceRate: Number(((approved / total) * 100).toFixed(1)),
    recoverable,
    recoverableRate: declined ? Number(((recoverable / declined) * 100).toFixed(1)) : 0,
  };
}

module.exports = { CATEGORY, classify, decide, acceptanceStats };
