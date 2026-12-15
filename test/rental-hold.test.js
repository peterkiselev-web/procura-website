"use strict";
// The card hold (pre-authorisation): the money is held on the card at the start, only the rent is taken from it when
// the power bank comes back, and the rest is released. Also: one card is never charged twice in a row in one run.
// Fakes only: no real Stripe, supplier or database.
const test = require("node:test");
const assert = require("node:assert/strict");
const { setup, HOUR, MIN } = require("./rental-helpers");
const { SupplierError } = require("../lib/rental/supplier");
const { S } = require("../lib/rental/states");
const { loadConfig } = require("../lib/rental/config");
const { createService } = require("../lib/rental/service");

// The live settings: 2.25 per 30 minutes, rent capped at 20.00, a 20.00 hold.
const LIVE = { RENTAL_PERIOD_MINUTES: "30", RENTAL_PRICE_PER_PERIOD_PENCE: "225", RENTAL_HOLD_PENCE: "2000" };
const posts = (h, re) => h.fakeStripe.state.calls.filter((c) => c.method === "POST" && re.test(c.path));
const offSession = (h) => posts(h, /^\/v1\/payment_intents$/).filter((c) => c.params.off_session === "true");
const captures = (h) => posts(h, /\/capture$/);
const cancels = (h) => posts(h, /\/cancel$/);
const createOrders = (h) => h.supplier.log.filter((l) => l[0] === "createOrder");

async function returnAfter(h, r, minutes) {
  h.advance(minutes * MIN);
  h.supplier.simulateReturn(r.row.trade_no, h.clock.t);
  await h.service.pollActive(await h.store.get(r.rentalId));
  return h.store.get(r.rentalId);
}

test("settings: the hold defaults to the rent cap, 0 switches it off, and silly values are refused", () => {
  assert.equal(loadConfig({}).pricing.holdPence, 500, "5.00 by default");
  assert.equal(loadConfig({ RENTAL_MAX_RENT_PENCE: "400" }).pricing.holdPence, 400, "never more than the rent cap");
  assert.equal(loadConfig({ RENTAL_PRICE_PER_HOUR_PENCE: "800" }).pricing.holdPence, 800, "never less than one period");
  assert.equal(loadConfig({}).onePerCard, true, "one power bank per card at a time, by default");
  assert.equal(loadConfig({ RENTAL_ONE_PER_CARD: "no" }).onePerCard, false);
  assert.equal(loadConfig({ RENTAL_HOLD_PENCE: "0" }).pricing.holdPence, 0);
  assert.throws(() => loadConfig({ RENTAL_HOLD_PENCE: "10" }), /at least the price of one period/);
  assert.throws(() => loadConfig({ RENTAL_HOLD_PENCE: "5000" }), /cannot be more than the most/);
});

test("start places a 20.00 card hold (authorise only), saves the card, and records the hold wording", async () => {
  const h = setup(LIVE);
  const s = await h.start();
  assert.equal(s.status, 200);
  const [create] = posts(h, /^\/v1\/payment_intents$/);
  assert.equal(create.params.amount, "2000");
  assert.equal(create.params.capture_method, "manual", "authorised, not taken");
  assert.equal(create.params.setup_future_usage, "off_session", "the card is still saved, for the non-return fee");
  assert.equal(create.params.metadata.kind, "hold");
  const row = await h.store.get(s.json.rentalId);
  assert.equal(row.price_terms.holdPence, 2000, "the hold is saved with the rental's price");
  assert.match(row.consent_text, /We hold £20\.00 on your card now\. It's a hold, not a payment, and what you don't use comes back to you\./);
  const station = await h.service.getStation("AJ1", { check: false });
  assert.equal(station.json.pricing.holdPence, 2000);
  assert.equal(station.json.pricing.upfrontPence, 2000, "Apple Pay shows the hold amount");
});

test("an authorised hold releases the power bank once, and nothing counts as paid yet", async () => {
  const h = setup(LIVE);
  const r = await h.rentUntilActive();
  assert.equal(r.paid.res.status, 200);
  assert.equal(r.row.status, S.ACTIVE);
  assert.equal(r.row.paid_pence, 0, "a hold is not a payment");
  assert.ok(r.row.history.some((x) => /card hold of £20\.00 confirmed by Stripe/.test(x.text)));
  // The webhook comes again, and the capture at the end sends payment_intent.succeeded: neither releases again.
  await h.service.handleStripeWebhook(r.paid.delivery.body, r.paid.delivery.signature);
  const pi = h.fakeStripe.state.intents.get(r.piId);
  const succeeded = h.fakeStripe.deliveryFor({ ...pi, status: "succeeded" }, "payment_intent.succeeded");
  await h.service.handleStripeWebhook(succeeded.body, succeeded.signature);
  assert.equal(createOrders(h).length, 1);
  const view = (await h.service.getStatus({ id: r.rentalId, token: r.token })).json;
  assert.equal(view.holdPence, 2000, "the page knows to talk about a hold");
  // A receipt asked for while the hold is open goes out when the rent is taken from it.
  assert.equal((await h.service.sendReceipt({ id: r.rentalId, token: r.token, email: "kim@example.com" })).status, 200);
  assert.equal(h.fakeStripe.state.intents.get(r.piId).receipt_email, "kim@example.com");
  assert.equal(view.paidPence, 0);
});

test("returned after 70 minutes: 6.75 is taken from the hold, the rest released, and the card is never charged separately", async () => {
  const h = setup(LIVE);
  const r = await h.rentUntilActive();
  const row = await returnAfter(h, r, 70);
  assert.equal(row.status, S.SETTLED);
  assert.equal(row.paid_pence, 675);
  assert.equal(row.charged_extra_pence, 0);
  assert.ok(row.flags.includes("hold_captured"));
  assert.equal(captures(h).length, 1);
  assert.equal(captures(h)[0].params.amount_to_capture, "675");
  assert.equal(offSession(h).length, 0, "nothing for a bank to decline");
  assert.equal(h.fakeStripe.state.intents.get(r.piId).amount_received, 675);
  const view = (await h.service.getStatus({ id: r.rentalId, token: r.token })).json;
  assert.equal(view.state, "returned");
  assert.equal(view.totalPence, 675);
  // The job runs again: nothing more is taken.
  h.advance(2 * HOUR);
  await h.service.runJobs();
  assert.equal(captures(h).length, 1);
});

test("returned after 9 hours: the rent stops at the 20.00 cap, which the hold covers in full", async () => {
  const h = setup(LIVE);
  const r = await h.rentUntilActive();
  const row = await returnAfter(h, r, 9 * 60);
  assert.equal(row.status, S.SETTLED);
  assert.equal(row.paid_pence, 2000);
  assert.equal(captures(h)[0].params.amount_to_capture, "2000");
  assert.equal(offSession(h).length, 0);
});

test("not back by the cut-off: the rent comes from the hold and only the 20.00 fee is charged to the card", async () => {
  const h = setup(LIVE);
  const r = await h.rentUntilActive();
  h.advance(12 * HOUR + MIN);
  await h.service.pollActive(await h.store.get(r.rentalId));
  const row = await h.store.get(r.rentalId);
  assert.equal(row.status, S.EXPIRED_CHARGED);
  assert.equal(captures(h)[0].params.amount_to_capture, "2000");
  assert.equal(offSession(h).length, 1);
  assert.equal(offSession(h)[0].params.amount, "2000", "only the fee");
  assert.equal(row.paid_pence + row.charged_extra_pence, 4000, "never more than the 40.00 maximum");
});

test("if the machine cannot release, the hold is cancelled: nothing is taken and nothing needs refunding", async () => {
  const h = setup(LIVE);
  h.supplier.control.failNextCreate = new SupplierError("supplier refused: slot jammed", { kind: "api", code: 9, definitive: true });
  const s = await h.start();
  const row = await h.store.get(s.json.rentalId);
  await h.pay(row.stripe_payment_intent_id);
  const after = await h.store.get(row.id);
  assert.equal(after.status, S.RELEASE_FAILED_REFUNDED);
  assert.equal(after.refunded_pence, 0);
  assert.ok(after.flags.includes("hold_released"));
  assert.equal(cancels(h).length, 1);
  assert.equal(h.fakeStripe.state.refunds.size, 0, "a hold is released, never refunded");
  assert.equal(h.fakeStripe.state.intents.get(row.stripe_payment_intent_id).status, "canceled");
  const view = (await h.service.getStatus({ id: row.id, token: s.json.token })).json;
  assert.equal(view.state, "refunded");
  assert.equal(view.holdPence, 2000, "the page shows the hold-released wording");
});

test("a hold that has expired or been cancelled falls back to charging the saved card for what is owed", async () => {
  const h = setup(LIVE);
  const r = await h.rentUntilActive();
  h.fakeStripe.controls.failCapture = true;
  const row = await returnAfter(h, r, 70);
  assert.equal(row.status, S.SETTLED);
  assert.ok(row.flags.includes("hold_released"));
  assert.equal(offSession(h).length, 1);
  assert.equal(offSession(h)[0].params.amount, "675");
  assert.equal(row.charged_extra_pence, 675);
});

test("an authorised hold whose webhook is lost: the waiting page's check finds it and releases once", async () => {
  const h = setup(LIVE);
  const s = await h.start();
  const row0 = await h.store.get(s.json.rentalId);
  h.fakeStripe.completePayment(row0.stripe_payment_intent_id); // authorised at Stripe; the webhook is lost
  h.advance(2000);
  const view = (await h.service.getStatus({ id: s.json.rentalId, token: s.json.token })).json;
  assert.equal(view.state, "releasing");
  assert.equal(createOrders(h).length, 1);
  assert.equal((await h.store.get(row0.id)).paid_pence, 0);
});

test("an authorised hold nobody heard about is released by the sweep, never kept and never used to release", async () => {
  const h = setup(LIVE);
  const s = await h.start();
  const row = await h.store.get(s.json.rentalId);
  h.fakeStripe.completePayment(row.stripe_payment_intent_id);
  h.advance(31 * MIN);
  await h.service.runJobs();
  const after = await h.store.get(row.id);
  assert.equal(after.status, S.RELEASE_FAILED_REFUNDED);
  assert.ok(after.flags.includes("webhook_missed"));
  assert.equal(h.fakeStripe.state.intents.get(row.stripe_payment_intent_id).status, "canceled");
  assert.equal(createOrders(h).length, 0);
});

test("a rental started before holds existed still settles the old way after the change", async () => {
  const h = setup({ ...LIVE, RENTAL_HOLD_PENCE: "0" });
  const r = await h.rentUntilActive();
  assert.equal(r.row.paid_pence, 225, "paid up front under the old settings");
  // A new deploy turns the hold on while this rental is out.
  const after = createService({ store: h.store, supplier: h.supplier, stripe: h.stripe, config: loadConfig({ ...require("./rental-helpers").ENV, ...LIVE }), now: () => h.clock.t });
  h.advance(70 * MIN);
  h.supplier.simulateReturn(r.row.trade_no, h.clock.t);
  await after.pollActive(await h.store.get(r.rentalId));
  const row = await h.store.get(r.rentalId);
  assert.equal(row.status, S.SETTLED);
  assert.equal(captures(h).length, 0);
  assert.equal(offSession(h).length, 1);
  assert.equal(offSession(h)[0].params.amount, "450", "6.75 less the 2.25 paid");
});

test("two rentals on one declined card: the second is not tried seconds after the first, and retries are a day apart", async () => {
  // Up-front mode, as on 15 Dec 2026: one person rented two power banks, both came back at about the same time, and
  // both later charges went to the same card that had run out of money.
  // (The one-power-bank-per-card rule would stop the second rental today; it is off here to replay that night.)
  const h = setup({ ...LIVE, RENTAL_HOLD_PENCE: "0", RENTAL_ONE_PER_CARD: "no" });
  const a = await h.rentUntilActive();
  const b = await h.rentUntilActive();
  for (const pm of ["pm_card_visa", "pm_card_visa_2"]) h.fakeStripe.fingerprints.set(pm, "fp_same_card"); // both paid with the same card
  h.fakeStripe.controls.decline = "insufficient_funds";
  h.advance(80 * MIN);
  h.supplier.simulateReturn(a.row.trade_no, h.clock.t);
  h.supplier.simulateReturn(b.row.trade_no, h.clock.t);
  await h.service.pollActive(await h.store.get(a.rentalId));
  h.advance(8000); // the second return is seen 8 seconds later
  await h.service.pollActive(await h.store.get(b.rentalId));
  assert.equal(offSession(h).length, 1, "one try on the card, not two back to back");
  const second = await h.store.get(b.rentalId);
  assert.equal(second.status, S.RETURNED);
  assert.equal(second.settle_attempts, 0, "waiting is not counted as a try");
  assert.match(second.last_error, /same card as a charge declined/);

  // A day later each rental gets one try: the first in a run goes ahead, the second on that card waits again.
  h.advance(24 * HOUR + MIN);
  await h.service.runJobs();
  assert.equal(offSession(h).length, 2);
  h.advance(30 * MIN);
  await h.service.runJobs();
  assert.equal(offSession(h).length, 2, "nothing tried within the hour");

  // A different card is never held up by someone else's decline.
  const c = await h.rentUntilActive();
  await h.store.update(c.rentalId, { stripe_payment_method_id: "pm_other_card" });
  h.fakeStripe.controls.decline = null;
  const row = await returnAfter(h, c, 70);
  assert.equal(row.status, S.SETTLED);
});

test("one rental on its own still gets its normal retries", async () => {
  const h = setup({ ...LIVE, RENTAL_HOLD_PENCE: "0" });
  const r = await h.rentUntilActive();
  h.fakeStripe.controls.decline = "insufficient_funds";
  await returnAfter(h, r, 70);
  for (let i = 0; i < 3; i++) { h.advance(24 * HOUR + MIN); await h.service.runJobs(); }
  assert.equal(offSession(h).length, 3);
  assert.equal((await h.store.get(r.rentalId)).status, S.PAYMENT_FAILED);
});

const FIVE = { ...LIVE, RENTAL_HOLD_PENCE: "500" };

test("a 5.00 hold: 30 minutes takes 2.25 and releases 2.75, and an hour and a half takes the 5.00 plus 1.75 on the card", async () => {
  let h = setup(FIVE);
  let r = await h.rentUntilActive();
  let row = await returnAfter(h, r, 25);
  assert.equal(row.status, S.SETTLED);
  assert.equal(captures(h)[0].params.amount_to_capture, "225");
  assert.equal(offSession(h).length, 0);

  h = setup(FIVE);
  r = await h.rentUntilActive();
  row = await returnAfter(h, r, 85);
  assert.equal(row.status, S.SETTLED);
  assert.equal(captures(h)[0].params.amount_to_capture, "500", "the whole hold");
  assert.equal(offSession(h).length, 1);
  assert.equal(offSession(h)[0].params.amount, "175", "only what the hold did not cover");
  assert.equal(row.paid_pence + row.charged_extra_pence, 675);
  assert.match(row.consent_text, /We hold £5\.00 on your card now/);
  assert.match(row.consent_text, /If the rent comes to more than £5\.00, the rest is charged to your card at the same time, without you there\./);
  assert.match(row.consent_text, /One card can rent one power bank at a time\.$/);
});

test("a 5.00 hold on an empty card: the hold still pays 5.00 even when the rest is declined", async () => {
  const h = setup(FIVE);
  const r = await h.rentUntilActive();
  h.fakeStripe.controls.decline = "insufficient_funds";
  const row = await returnAfter(h, r, 85);
  assert.equal(row.paid_pence, 500, "the 5.00 is safe");
  assert.equal(row.status, S.RETURNED, "the last 1.75 is tried again later");
  assert.equal(row.due_pence, 175);
});

test("one power bank per card: the same card cannot take a second one while the first is out", async () => {
  const h = setup(FIVE);
  const first = await h.rentUntilActive();
  // The same person scans again two minutes later and pays with the same card.
  h.advance(2 * MIN);
  const s = await h.start();
  const row0 = await h.store.get(s.json.rentalId);
  h.fakeStripe.fingerprints.set("pm_card_visa_2", h.fakeStripe.fingerprints.get("pm_card_visa") || "fp_pm_card_visa");
  await h.pay(row0.stripe_payment_intent_id);
  const second = await h.store.get(row0.id);
  assert.equal(second.status, S.RELEASE_FAILED_REFUNDED);
  assert.ok(second.flags.includes("card_has_one"));
  assert.equal(createOrders(h).length, 1, "no second power bank");
  assert.equal(h.fakeStripe.state.intents.get(row0.stripe_payment_intent_id).status, "canceled", "the hold is handed straight back");
  const view = (await h.service.getStatus({ id: row0.id, token: s.json.token })).json;
  assert.equal(view.state, "refunded");
  assert.equal(view.cardHasOne, true, "the page explains why");

  // Once the first is back, the same card can rent again.
  await returnAfter(h, first, 30);
  const again = await h.start();
  const row1 = await h.store.get(again.json.rentalId);
  h.fakeStripe.fingerprints.set("pm_card_visa_3", h.fakeStripe.fingerprints.get("pm_card_visa_2"));
  await h.pay(row1.stripe_payment_intent_id);
  assert.equal((await h.store.get(row1.id)).status, S.RELEASING);
  assert.equal(createOrders(h).length, 2);
});

test("one power bank per card: a different card is never held up, and paying up front gets a full refund", async () => {
  const h = setup({ ...LIVE, RENTAL_HOLD_PENCE: "0" });
  await h.rentUntilActive();
  const other = await h.rentUntilActive(); // a different card (its own fingerprint)
  assert.equal(other.row.status, S.ACTIVE);
  const s = await h.start();
  const row0 = await h.store.get(s.json.rentalId);
  h.fakeStripe.fingerprints.set("pm_card_visa_3", "fp_pm_card_visa");
  await h.pay(row0.stripe_payment_intent_id);
  const after = await h.store.get(row0.id);
  assert.equal(after.status, S.RELEASE_FAILED_REFUNDED);
  assert.equal(after.refunded_pence, 225, "the 2.25 is refunded in full");
  assert.equal(createOrders(h).length, 2);
});

test("one power bank per card: if the card cannot be looked up, the customer still gets their power bank", async () => {
  const h = setup(FIVE);
  await h.rentUntilActive();
  h.stripe.cardFingerprint = async () => { throw new Error("Stripe unreachable"); };
  const r = await h.rentUntilActive();
  assert.equal(r.row.status, S.ACTIVE);
});
