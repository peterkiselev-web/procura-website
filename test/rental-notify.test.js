"use strict";
// The email to the owner when a staff member takes a free power bank (lib/rental/notify.js and service.js).
// Fakes only: a stand-in for Resend, the fake machine and the in-memory store. No real email is sent.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadConfig, notifySummary } = require("../lib/rental/config");
const { createNotifier } = require("../lib/rental/notify");
const { createService } = require("../lib/rental/service");
const { S } = require("../lib/rental/states");
const { setup, ENV, HOUR } = require("./rental-helpers");

const ON = { STAFF_CODES: "Sara:SARA-7QK4-92ZD, Omar:HX81P2TC9W", RESEND_API_KEY: "re_test_key", STAFF_ALERT_EMAIL: "owner@example.com", STAFF_DAILY_PER_PERSON: "2", STAFF_DAILY_PER_MACHINE: "8" };

function rig(env = ON, reply = { status: 200, body: '{"id":"email_1"}' }) {
  const h = setup(env);
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    if (reply instanceof Error) throw reply;
    return { ok: reply.status < 300, status: reply.status, text: async () => reply.body };
  };
  const logs = [];
  const notifier = createNotifier({ config: h.config, fetchImpl, log: (k, m) => logs.push([k, m]) });
  const service = createService({ store: h.store, supplier: h.supplier, stripe: h.stripe, config: h.config, notifier, now: () => h.clock.t, log: (k, m) => logs.push([k, m]) });
  return { ...h, service, sent, logs };
}

async function staffTakes(h, code = "SARA7QK492ZD") {
  const out = await h.service.startStaffRental({ station: "AJ1", code });
  assert.equal(out.status, 200, JSON.stringify(out.json));
  return h.service.refreshRelease(await h.store.get(out.json.rentalId));
}

test("settings: off unless both the Resend key and an address are set; mistakes are reported, never shown", () => {
  assert.equal(loadConfig({}).notify.on, false);
  assert.deepEqual(loadConfig({}).notify.problems, []);
  assert.match(loadConfig({ RESEND_API_KEY: "re_x" }).notify.problems.join(), /STAFF_ALERT_EMAIL is missing/);
  assert.match(loadConfig({ STAFF_ALERT_EMAIL: "a@b.co" }).notify.problems.join(), /RESEND_API_KEY is missing/);
  const bad = loadConfig({ RESEND_API_KEY: "re_x", STAFF_ALERT_EMAIL: "not-an-email" });
  assert.equal(bad.notify.on, false);
  assert.match(bad.notify.problems.join(), /not an email address/);
  const two = loadConfig({ RESEND_API_KEY: "re_x", STAFF_ALERT_EMAIL: "a@b.co, c@d.co" }).notify;
  assert.deepEqual([two.on, two.to, two.from], [true, ["a@b.co", "c@d.co"], "Procura Charge <onboarding@resend.dev>"]);
  const summary = JSON.stringify(notifySummary(loadConfig({ RESEND_API_KEY: "re_secret", STAFF_ALERT_EMAIL: "owner@example.com" })));
  assert.ok(!summary.includes("owner@example.com") && !summary.includes("re_secret"), summary);
});

test("a staff member takes a free power bank: one email to the owner, with who, when and the day's count", async () => {
  const h = rig();
  const row = await staffTakes(h);
  assert.equal(row.status, S.ACTIVE);
  assert.equal(h.sent.length, 1);
  const [mail] = h.sent;
  assert.equal(mail.url, "https://api.resend.com/emails");
  assert.equal(mail.headers.Authorization, "Bearer re_test_key");
  assert.deepEqual(mail.body.to, ["owner@example.com"]);
  assert.equal(mail.body.from, "Procura Charge <onboarding@resend.dev>");
  assert.equal(mail.body.subject, "Staff power bank: Sara at 10:00 am (AJ1)");
  assert.match(mail.body.text, /^Sara took a free power bank from AJ1 \(AJ1\) at 10:00 am on Fri 20 Nov\./);
  assert.match(mail.body.text, /Free until 1:00 pm\./);
  assert.match(mail.body.text, /Sara: 1 in the last 24 hours \(limit 2\)\./);
  assert.match(mail.body.text, /All staff at AJ1: 1 in the last 24 hours \(limit 8\)\./);
  assert.match(mail.body.text, /https:\/\/procuracharge\.com\/admin/);
  // Checking the same rental again sends nothing more.
  await h.service.refreshRelease(await h.store.get(row.id));
  assert.equal(h.sent.length, 1);
});

test("the counts in the email go up with each use", async () => {
  const h = rig();
  let row = await staffTakes(h);
  h.advance(HOUR);
  h.supplier.simulateReturn(row.trade_no);
  await h.service.pollActive(await h.store.get(row.id));
  h.advance(HOUR);
  await staffTakes(h, "HX81P2TC9W"); // Omar
  h.advance(HOUR);
  row = await staffTakes(h); // Sara's second
  assert.equal(h.sent.length, 3);
  assert.match(h.sent[1].body.subject, /^Staff power bank: Omar at 12:00 pm/);
  assert.match(h.sent[2].body.text, /Sara: 2 in the last 24 hours \(limit 2\)/);
  assert.match(h.sent[2].body.text, /All staff at AJ1: 3 in the last 24 hours/);
});

test("guests never trigger the email", async () => {
  const h = rig();
  const s = await h.service.startRental({ station: "AJ1", email: "sam@example.com", consent: true, consentVersion: h.version });
  const row0 = await h.store.get(s.json.rentalId);
  const d = h.fakeStripe.completePayment(row0.stripe_payment_intent_id);
  await h.service.handleStripeWebhook(d.body, d.signature);
  const row = await h.service.refreshRelease(await h.store.get(s.json.rentalId));
  assert.equal(row.status, S.ACTIVE);
  assert.equal(h.sent.length, 0);
});

test("if the email fails, the staff member still gets the power bank, and the failure is only logged", async () => {
  for (const reply of [{ status: 422, body: '{"message":"You can only send testing emails to your own email address"}' }, new Error("network down")]) {
    const h = rig(ON, reply);
    const row = await staffTakes(h);
    assert.equal(row.status, S.ACTIVE);
    assert.equal(h.sent.length, 1);
    assert.ok(h.logs.some(([k, m]) => k === "notify" && /email not sent/.test(m)), JSON.stringify(h.logs));
  }
});

test("with emails off, nothing is sent and staff rentals work as before", async () => {
  const h = rig({ STAFF_CODES: ON.STAFF_CODES });
  const row = await staffTakes(h);
  assert.equal(row.status, S.ACTIVE);
  assert.equal(h.sent.length, 0);
});

test("the runtime wires the notifier into the service", async () => {
  const { buildRuntime } = require("../lib/rental/runtime");
  const rt = buildRuntime({ ...ENV, STRIPE_FAKE: "yes", ...ON }, { log: () => {} });
  assert.equal(rt.ready, true);
  assert.equal(rt.config.notify.on, true);
});
