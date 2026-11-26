let lastToken = null;

const $ = (s) => document.querySelector(s);
const statusEl = $('#status');
const payBtn = $('#pay');

function setStatus(msg, kind = '') {
  statusEl.textContent = msg;
  statusEl.className = `status ${kind}`;
}

async function boot() {
  const cfg = await fetch('/api/config').then((r) => r.json());
  if (!cfg.publicKey) {
    setStatus('No public key configured. Add CHECKOUT_PUBLIC_KEY to .env and restart.', 'bad');
    return;
  }

  Frames.init({
    publicKey: cfg.publicKey,
    // Frames renders the PAN field inside an iframe on Checkout's origin, which
    // is what keeps this integration out of PCI scope beyond SAQ A.
    style: {
      base: { fontSize: '15px', color: '#1a1a1a' },
      invalid: { color: '#c0392b' },
    },
  });

  Frames.addEventHandler(Frames.Events.CARD_VALIDATION_CHANGED, (e) => {
    payBtn.disabled = !Frames.isCardValid();
  });

  Frames.addEventHandler(Frames.Events.CARD_TOKENIZED, async (event) => {
    lastToken = event.token;
    await pay(event.token);
    Frames.enableSubmitForm();
  });

  Frames.addEventHandler(Frames.Events.CARD_TOKENIZATION_FAILED, () => {
    setStatus('Tokenization failed.', 'bad');
    payBtn.disabled = false;
  });

  render();
}

$('#payment-form').addEventListener('submit', (e) => {
  e.preventDefault();
  payBtn.disabled = true;
  setStatus('Tokenizing…');
  Frames.submitCard();
});

document.querySelectorAll('.chip').forEach((b) =>
  b.addEventListener('click', () => {
    navigator.clipboard?.writeText(b.dataset.card);
    setStatus(`Copied ${b.dataset.card} to clipboard.`);
  })
);

async function pay(token) {
  setStatus('Authorizing…');
  const res = await fetch('/api/pay', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token,
      amount: Number($('#amount').value),
      currency: $('#currency').value,
      threeDs: $('#threeDs').checked,
    }),
  }).then((r) => r.json());

  const a = res.attempt;
  if (a.redirectUrl) {
    setStatus('Redirecting to 3DS…');
    window.location = a.redirectUrl;
    return;
  }
  setStatus(a.approved ? 'Approved.' : `Declined: ${a.decision?.responseSummary || a.status}`, a.approved ? 'good' : 'bad');
  render(res);
}

async function retry(id) {
  if (!lastToken) {
    // A token is single use, so a real re-present uses a stored instrument or a
    // fresh token. In the demo we ask for the card again.
    setStatus('Re-enter the card to re-present this payment.', 'bad');
    return;
  }
  const res = await fetch(`/api/retry/${id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: lastToken }),
  }).then((r) => r.json());

  if (res.error) return setStatus(res.error, 'bad');
  if (res.attempt.redirectUrl) {
    setStatus('Stepping up to 3DS…');
    window.location = res.attempt.redirectUrl;
    return;
  }
  setStatus(res.steppedUp ? 'Re-presented with 3DS.' : 'Re-presented.', res.attempt.approved ? 'good' : 'bad');
  render(res);
}

async function render(data) {
  const payload = data || (await fetch('/api/attempts').then((r) => r.json()));
  const { attempts, stats } = payload.stats ? payload : { attempts: payload.attempts, stats: payload.stats };
  const all = payload.attempts || (await fetch('/api/attempts').then((r) => r.json())).attempts;

  $('#stats').innerHTML = stats && stats.total
    ? `
      <div class="stat"><span class="n">${stats.acceptanceRate}%</span><span class="l">acceptance rate</span></div>
      <div class="stat"><span class="n">${stats.approved}/${stats.total}</span><span class="l">approved</span></div>
      <div class="stat"><span class="n">${stats.recoverable}</span><span class="l">declines worth retrying</span></div>
      <div class="stat"><span class="n">${stats.recoverableRate}%</span><span class="l">of declines recoverable</span></div>`
    : '';

  const rows = (all || []).map((a) => {
    const d = a.decision;
    const badge = a.approved
      ? '<span class="badge ok">Approved</span>'
      : a.pending
      ? '<span class="badge pend">Pending 3DS</span>'
      : '<span class="badge no">Declined</span>';

    const retryBtn =
      d?.retry && !a.approved
        ? `<button class="retry" data-id="${a.id}">${d.action === 'step_up_3ds' ? 'Re-present with 3DS' : 'Re-present'}</button>`
        : '';

    return `
      <article class="attempt ${a.approved ? 'is-ok' : ''}">
        <div class="head">
          ${badge}
          <code>${a.reference}</code>
          <span class="muted">${(a.amount / 100).toFixed(2)} ${a.currency}${a.threeDs ? ' · 3DS' : ''}${a.parentId ? ' · retry' : ''}</span>
        </div>
        ${d && !a.approved ? `
          <div class="detail">
            <div><strong>${d.responseCode}</strong> ${d.responseSummary} <span class="cat">${d.category}</span></div>
            <div class="note">${d.merchantNote}</div>
            <div class="customer">Customer sees: ${d.customerMessage || '—'}</div>
            ${d.retry ? `<div class="plan">Plan: ${d.action.replace(/_/g, ' ')}${d.delayHours ? `, wait ${d.delayHours}h` : ''}, max ${d.maxAttempts} attempt(s)</div>` : '<div class="plan">Plan: do not retry</div>'}
          </div>` : ''}
        ${retryBtn}
      </article>`;
  });

  $('#attempts').innerHTML = rows.length ? rows.join('') : '<p class="muted">No attempts yet.</p>';
  document.querySelectorAll('.retry').forEach((b) => b.addEventListener('click', () => retry(b.dataset.id)));
}

boot();
