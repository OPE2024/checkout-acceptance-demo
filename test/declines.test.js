const assert = require('assert');
const crypto = require('crypto');
const { decide, acceptanceStats, CATEGORY } = require('../lib/declines');
const { verifyWebhook } = require('../lib/checkout');

let pass = 0;
function it(name, fn) {
  fn();
  pass++;
  console.log(`  ok  ${name}`);
}

console.log('\ndecline classifier');

it('approves 10000 and never retries it', () => {
  const d = decide('10000', 'Approved');
  assert.strictEqual(d.category, CATEGORY.APPROVED);
  assert.strictEqual(d.retry, false);
});

it('steps up a 3DS-required soft decline instead of re-presenting identically', () => {
  const d = decide('20154', '3DS authentication required');
  assert.strictEqual(d.action, 'step_up_3ds');
  assert.strictEqual(d.retry, true);
  assert.strictEqual(d.delayHours, 0);
});

it('treats a risk-engine auth request the same way', () => {
  const d = decide('43401', 'Additional authentication required');
  assert.strictEqual(d.action, 'step_up_3ds');
});

it('sends bad track data back to the customer, not to 3DS', () => {
  // 20087 is invalid CVV/expiry, not an authentication problem.
  const d = decide('20087', 'Bad track data');
  assert.strictEqual(d.category, CATEGORY.CARD_DATA);
  assert.strictEqual(d.retry, false);
});

it('retries an issuer timeout immediately rather than waiting a day', () => {
  const d = decide('20068', 'Response received too late');
  assert.strictEqual(d.category, CATEGORY.TECHNICAL);
  assert.strictEqual(d.action, 'retry_immediate');
  assert.strictEqual(d.delayHours, 0);
});

it('schedules insufficient funds rather than hammering it', () => {
  const d = decide('20051', 'Insufficient funds');
  assert.strictEqual(d.action, 'retry_scheduled');
  assert.ok(d.delayHours >= 72);
});

it('never retries suspected fraud', () => {
  const d = decide('20059', 'Suspected fraud');
  assert.strictEqual(d.retry, false);
  assert.strictEqual(d.action, 'block');
});

it('sends expired cards back to the customer, not to the issuer', () => {
  const d = decide('20054', 'Expired card');
  assert.strictEqual(d.action, 'request_new_credentials');
  assert.strictEqual(d.retry, false);
});

it('treats an unmapped code conservatively', () => {
  const d = decide('99999', 'Who knows');
  assert.strictEqual(d.category, CATEGORY.UNKNOWN);
  assert.strictEqual(d.retry, false);
});

console.log('\nacceptance stats');

it('computes rate and recoverable share', () => {
  const rows = [
    { approved: true },
    { approved: false, decision: decide('20051') },  // retryable
    { approved: false, decision: decide('20059') },  // not
    { approved: true },
  ];
  const s = acceptanceStats(rows);
  assert.strictEqual(s.total, 4);
  assert.strictEqual(s.approved, 2);
  assert.strictEqual(s.acceptanceRate, 50);
  assert.strictEqual(s.recoverable, 1);
  assert.strictEqual(s.recoverableRate, 50);
});

it('handles an empty log without dividing by zero', () => {
  assert.strictEqual(acceptanceStats([]).acceptanceRate, 0);
});

console.log('\nwebhook signature');

it('accepts a correctly signed body', () => {
  const key = 'whsec_demo';
  const body = JSON.stringify({ id: 'evt_1', type: 'payment_approved' });
  const sig = crypto.createHmac('sha256', key).update(body, 'utf8').digest('hex');
  assert.strictEqual(verifyWebhook(body, sig, key), true);
});

it('rejects a tampered body', () => {
  const key = 'whsec_demo';
  const sig = crypto.createHmac('sha256', key).update('{"id":"evt_1"}', 'utf8').digest('hex');
  assert.strictEqual(verifyWebhook('{"id":"evt_2"}', sig, key), false);
});

it('rejects a missing signature', () => {
  assert.strictEqual(verifyWebhook('{}', undefined, 'whsec_demo'), false);
});

console.log(`\n${pass} passing\n`);
