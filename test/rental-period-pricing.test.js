"use strict";
// Pricing by billing period (RENTAL_PERIOD_MINUTES), for example 2.25 GBP per 30 minutes, and the rule that a rental
// keeps the price it was taken at, whatever the settings say later. Fakes only: no real Stripe, supplier or database.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadConfig } = require("../lib/rental/config");
const { createService } = require("../lib/rental/service");
const { consentTextAr } = require("../lib/rental/copy");
const { S } = require("../lib/rental/states");
const { setup, ENV, HOUR, MIN } = require("./rental-helpers");

const HALF = { RENTAL_PERIOD_MINUTES: "30", RENTAL_PRICE_PER_PERIOD_PENCE: "225" };

async function rentFor(h, minutes) {
  const r = await h.rentUntilActive();
  h.advance(minutes * MIN);
  h.supplier.simulateReturn(r.row.trade_no, h.clock.t);
  await h.service.pollActive(await h.store.get(r.rentalId));
  return { r, row: await h.store.get(r.rentalId) };
}

test("settings: periods of 15, 20, 30 or 60 minutes; the old hourly setting still works for hours and is refused otherwise", () => {
  assert.deepEqual([loadConfig({}).pricing.periodMinutes, loadConfig({}).pricing.pricePerPeriodPence], [60, 300]);
  const half = loadConfig(HALF).pricing;
  assert.deepEqual([half.periodMinutes, half.pricePerPeriodPence, half.firstChargePence], [30, 225, 225], "the first charge follows the period price");
  assert.equal(loadConfig({ ...HALF, RENTAL_FIRST_CHARGE_PENCE: "450" }).pricing.firstChargePence, 450, "unless set");
  assert.equal(loadConfig({ RENTAL_PRICE_PER_HOUR_PENCE: "250" }).pricing.pricePerPeriodPence, 250);
  assert.throws(() => loadConfig({ RENTAL_PERIOD_MINUTES: "45" }), /15, 20, 30 or 60/);
  assert.throws(() => loadConfig({ RENTAL_PERIOD_MINUTES: "30", RENTAL_PRICE_PER_HOUR_PENCE: "300" }), /RENTAL_PRICE_PER_PERIOD_PENCE/, "never guesses what an hourly price means for half hours");
});

test("the page and the agreement show the price per 30 minutes, in English and Arabic", async () => {
  const h = setup(HALF);
  const out = await h.service.getStation("AJ1", { check: false });
  assert.equal(out.json.pricing.pricePerPeriodPence, 225);
  assert.equal(out.json.pricing.periodMinutes, 30);
  assert.equal(out.json.pricing.firstChargePence, 225);
  assert.match(out.json.consent.text, /You pay £2\.25 now\. After that it's £2\.25 per 30 minutes \(or part of it\), charged to your card when you return the power bank, without you there\. Rent is never more than £20\.00\./);
  assert.match(consentTextAr(h.config), /عن كل 30 دقيقة أو جزء منها/);
  assert.deepEqual(out.json.consent.points.join(" "), out.json.consent.text.replace(/^By continuing, you agree to the rental terms: /, ""), "the list on the page is the agreement, word for word");
  const hourly = await setup().service.getStation("AJ1", { check: false });
  assert.match(hourly.json.consent.text, /£3\.00 per hour \(or part of an hour\)/);
});

test("2.25 per 30 minutes: 2.25 up front, then each started 30 minutes, capped at 20.00", async () => {
  for (const [minutes, extra] of [[20, 0], [30, 0], [31, 225], [70, 450], [119, 675], [5 * 60, 1775]]) {
    const h = setup(HALF);
    const { r, row } = await rentFor(h, minutes);
    assert.equal(h.fakeStripe.state.intents.get(r.piId).amount, 225, "first payment");
    assert.equal(row.status, S.SETTLED, `${minutes} minutes`);
    assert.equal(row.charged_extra_pence, extra, `${minutes} minutes`);
    assert.ok(row.paid_pence + row.charged_extra_pence <= 2000, "never past the rent cap");
  }
});

test("2.25 per 30 minutes: not back by the cut-off means the 20.00 cap plus the 20.00 fee, never more than 40.00", async () => {
  const h = setup(HALF);
  const r = await h.rentUntilActive();
  h.advance(13 * HOUR);
  await h.service.pollActive(await h.store.get(r.rentalId));
  const row = await h.store.get(r.rentalId);
  assert.equal(row.status, S.EXPIRED_CHARGED);
  assert.equal(row.rent_pence, 2000);
  assert.equal(row.fee_pence, 2000);
  assert.equal(row.paid_pence + row.charged_extra_pence, 4000);
});

test("a rental keeps the price it was taken at: a price change never touches rentals already out", async () => {
  const h = setup(); // taken at 3.00 per hour
  const r = await h.rentUntilActive();
  assert.deepEqual((await h.store.get(r.rentalId)).price_terms, { periodMinutes: 60, pricePerPeriodPence: 300, firstChargePence: 300, maxRentPence: 2000, nonReturnFeePence: 2000, holdPence: 0 });
  // The price changes to 2.25 per 30 minutes while it is out (a new deploy with new settings).
  const after = createService({ store: h.store, supplier: h.supplier, stripe: h.stripe, config: loadConfig({ ...ENV, ...HALF }), now: () => h.clock.t });
  h.advance(70 * MIN);
  const view = after.publicView(await h.store.get(r.rentalId));
  assert.deepEqual([view.pricePerPeriodPence, view.periodMinutes], [300, 60], "the page shows the price it was taken at");
  h.supplier.simulateReturn(r.row.trade_no, h.clock.t);
  await after.pollActive(await h.store.get(r.rentalId));
  const row = await h.store.get(r.rentalId);
  assert.equal(row.status, S.SETTLED);
  assert.equal(row.charged_extra_pence, 300, "2 started hours at 3.00, not 3 half hours at 2.25");
  // A rental taken after the change pays the new price.
  const next = await after.startRental({ station: "AJ1", email: "sam@example.com", consent: true, consentVersion: (await after.getStation("AJ1", { check: false })).json.consent.version });
  assert.equal((await h.store.get(next.json.rentalId)).price_terms.pricePerPeriodPence, 225);
});

test("saved prices can only lower the caps, never raise them", async () => {
  const h = setup();
  const r = await h.rentUntilActive();
  const row0 = await h.store.get(r.rentalId);
  await h.store.update(r.rentalId, { price_terms: { ...row0.price_terms, maxRentPence: 5000, nonReturnFeePence: 9000 } });
  h.advance(11 * HOUR);
  h.supplier.simulateReturn(r.row.trade_no, h.clock.t);
  await h.service.pollActive(await h.store.get(r.rentalId));
  const row = await h.store.get(r.rentalId);
  assert.equal(row.rent_pence, 2000, "today's 20.00 cap still applies");
  assert.equal(row.charged_extra_pence, 1700);
});

test("a rental with no saved price, or a damaged one, uses today's settings", async () => {
  for (const terms of [null, { periodMinutes: 45, pricePerPeriodPence: 1 }, "junk"]) {
    const h = setup(HALF);
    const r = await h.rentUntilActive();
    await h.store.update(r.rentalId, { price_terms: terms });
    h.advance(70 * MIN);
    h.supplier.simulateReturn(r.row.trade_no, h.clock.t);
    await h.service.pollActive(await h.store.get(r.rentalId));
    assert.equal((await h.store.get(r.rentalId)).charged_extra_pence, 450, JSON.stringify(terms));
  }
});
