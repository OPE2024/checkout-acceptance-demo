# Declines are not dead payments

![Checkout.com acceptance demo](docs/demo.gif)

A working Checkout.com sandbox integration built around one idea: the interesting
part of a payments integration is not the approval, it is the decline.

Most demo integrations stop at `approved: true`. This one treats the decline as
the beginning of the flow. Every declined payment is classified, and the
classification decides whether to re-present it, when, and **how**, because a
soft decline under SCA and a "do not honour" are not the same problem and should
not get the same retry.

Built from the public docs at docs.checkout.com. Sandbox only.

---

## What it does

**1. Tokenize with Frames.** The PAN is entered in an iframe on Checkout's
origin. The backend only ever sees a `tok_`, which is what keeps the integration
in SAQ A rather than SAQ D.

**2. Request a payment.** `POST /payments` with the token, with
`Cko-Idempotency-Key` set on every request. Idempotency is not optional here: a
retried POST during a network timeout is how merchants double-charge customers.

**3. Handle 3DS.** When the response carries a `_links.redirect`, the browser is
sent to the ACS and returns to `/return`, where the payment is re-fetched and the
attempt log is reconciled.

**4. Verify webhooks properly.** `Cko-Signature` is HMAC-SHA256 over the **raw**
body, keyed with the webhook signature key from the dashboard, not the `sk_`
secret key. The route uses a raw body parser mounted before `express.json()` so
the bytes are unmodified, and the comparison is timing-safe. Because the
signature carries no timestamp, there is no replay window to validate, so events
are deduped on event id instead.

**5. Classify the decline and act.** This is the part that matters. See below.

---

## The decline engine

`lib/declines.js` maps response codes to categories, and categories to a
strategy. The strategies encode what a payments person would actually tell a
merchant:

| Category | Example | What we do | Why |
|---|---|---|---|
| Soft issuer | `20005` Do not honour | Retry once after 24h, with richer request data | Generic declines often clear on re-presentation; better data lifts the issuer's score |
| Funds | `20051` Insufficient funds | Retry up to 3 times, 72h apart | A balance problem, not a card problem. Retry windows near payday recover real volume |
| Card data | `20054` Expired card | Stop. Ask the customer | The issuer cannot help. This is also the exact failure Network Tokenisation removes, since the token survives reissue |
| Auth required | `20154` 3DS required, `43401` risk step-up | **Immediately re-present with 3DS** | A soft decline asking for authentication usually authorises on step-up. Not stepping up here is one of the quietest sources of lost revenue |
| Fraud | `20059` Suspected fraud | Never retry | Re-presenting these damages issuer trust and can get BIN traffic throttled |
| Technical | `20068` issuer timeout, `30015` issuer unavailable | Retry immediately, max 2 | Transient. The issuer never rendered a judgement, so there is nothing to wait out |
| Unknown | anything unmapped | No auto retry | An unmapped code is not a licence to guess |

The dashboard then shows acceptance rate, and how much of the decline pile is
theoretically recoverable rather than just how much of it there is.

> The seeded code table is a subset. Before this went anywhere near production
> I would reconcile it against the full response code list in the docs and, more
> usefully, against the merchant's own decline distribution, since the mix varies
> enormously by vertical and geography.

---

## Running it

```bash
npm install
cp .env.example .env     # add your sandbox pk_ and sk_ keys
npm start                # http://localhost:3000
npm test                 # 11 tests, no network needed
```

Sandbox cards. In Checkout's sandbox the card number sets the result, so each
one exercises a different branch of the classifier:

| Card | Result | Classifier decision |
|---|---|---|
| `4242 4242 4242 4242` | Approved `10000` | none |
| `4539 4679 8710 9256` | Do not honour `20005` | retry once after 24h |
| `4544 2491 6767 3670` | Insufficient funds `20051` | retry up to 3x, 72h apart |
| `4095 2548 0264 2505` | Issuer timeout `20068` | retry immediately |

Any future expiry, any CVV. One decline is driven by amount rather than card:
`4242 4242 4242 4242` for `101` minor units.

**Known limitation:** Frames tokens are single use, so clicking "Re-present" in
the demo UI fails at the gateway with a consumed token. The retry decision, the
3DS step-up flag, and the parent/child attempt linking are all exercised
correctly. A production re-presentation uses a stored instrument or a network
token rather than a fresh tokenization, which is the same reason Network
Tokenisation is first on the "what I'd build next" list.

To exercise webhooks locally, expose the port (`ngrok http 3000`), then add
`https://<tunnel>/webhooks/checkout` in Dashboard > Developers > Webhooks,
generate the signature key, and put it in `.env` as
`CHECKOUT_WEBHOOK_SIGNATURE_KEY`.

---

## What I would build next

Three things, roughly in order of what a merchant would feel:

1. **Network Tokenisation**, so stored credentials survive card reissue. For a
   subscription or marketplace book this is usually the single largest
   acceptance win available, and it costs the merchant nothing in UX.
2. **Retry scheduling as a real queue** rather than a button, with per-BIN and
   per-issuer caps so the retry policy cannot turn into a self-inflicted
   throttle.
3. **Decline cohorting by issuer and BIN**, because the aggregate acceptance rate
   hides the problem. The useful question is never "what is our acceptance rate",
   it is "which issuer, which BIN range, which country, and since when".

---

## Notes

Built by Onaopemipo Dimowo. My payments background is building the escrow and
payout flows for Drapeon, a marketplace I co-founded, where money moves across
five countries through Stripe Connect and Paystack and releases only on valid
order-state transitions. The thing that integration taught me, and the reason
this demo is shaped the way it is: the failure cases are the product.
