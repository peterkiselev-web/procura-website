"use strict";
// The offline phone call (lib/rental/alerts.js): when it checks, when it calls, and that it never calls twice.
// Fakes only: a fake machine, the in-memory store and a stand-in for Bland. No real call is ever placed.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadConfig, alertSummary, BLAND_JARVIS_VOICE } = require("../lib/rental/config");
const { createMemoryStore } = require("../lib/rental/store-memory");
const { createFakeSupplier } = require("../lib/rental/supplier-fake");
const { SupplierError } = require("../lib/rental/supplier");
const { createMachineAlerts } = require("../lib/rental/alerts");
const { ENV } = require("./rental-helpers");

const MIN = 60e3, HOUR = 3600e3;
const ON = { BLAND_API_KEY: "bland-test-key", ALERT_PHONE: "+44 7700 900123", ALERT_NAME: "Sam", STATIONS: '{"AJ1":{"deviceId":"DTA59552","name":"Al Jawhara Garden"}}' };

function rig(env = {}, { start = Date.parse("2026-12-02T18:00:00Z") } = {}) {
  const clock = { t: start };
  const config = loadConfig({ ...ENV, ...ON, ...env });
  const store = createMemoryStore({ now: () => new Date(clock.t) });
  const machine = createFakeSupplier({ now: () => clock.t });
  machine.addMachine("DTA59552");
  let checks = 0, refuse = null;
  const supplier = { async checkCabinet(id) { checks++; if (refuse) throw refuse; return machine.checkCabinet(id); } };
  const calls = [];
  const bland = { reply: { status: 200, json: { status: "success", message: "Call successfully queued.", call_id: "call-1" } } };
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET", headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    const r = typeof bland.reply === "function" ? bland.reply() : bland.reply;
    return { ok: r.status < 300, status: r.status, text: async () => JSON.stringify(r.json) };
  };
  const logs = [];
  const alerts = createMachineAlerts({ store, supplier, config, fetchImpl, now: () => clock.t, log: (k, m) => logs.push([k, m]) });
  const placed = () => calls.filter((c) => c.url.endsWith("/v1/calls") && c.method === "POST");
  return {
    clock, config, store, machine, alerts, calls, placed, bland, logs,
    get checks() { return checks; },
    refuseWith(e) { refuse = e; },
    advance(ms) { clock.t += ms; },
    offline() { machine.setOnline("DTA59552", false); },
    online() { machine.setOnline("DTA59552", true); },
  };
}

test("alerts are off unless both the Bland key and the phone number are set, and mistakes are reported", () => {
  const off = loadConfig({ ...ENV });
  assert.equal(off.alerts.on, false);
  assert.deepEqual(off.alerts.problems, []);
  assert.equal(loadConfig({ ...ENV, BLAND_API_KEY: "k" }).alerts.on, false);
  assert.match(loadConfig({ ...ENV, BLAND_API_KEY: "k" }).alerts.problems.join(), /ALERT_PHONE is missing/);
  assert.match(loadConfig({ ...ENV, ALERT_PHONE: "+447700900123" }).alerts.problems.join(), /BLAND_API_KEY is missing/);
  const badPhone = loadConfig({ ...ENV, BLAND_API_KEY: "k", ALERT_PHONE: "07700 900123" });
  assert.equal(badPhone.alerts.on, false);
  assert.match(badPhone.alerts.problems.join(), /international form/);
  const on = loadConfig({ ...ENV, ...ON });
  assert.equal(on.alerts.on, true);
  assert.equal(on.alerts.phone, "+447700900123", "spaces are taken out");
  assert.equal(on.alerts.voice, BLAND_JARVIS_VOICE);
  assert.deepEqual([on.alerts.fromHour, on.alerts.toHour, on.alerts.everyMinutes, on.alerts.confirmChecks, on.alerts.repeatHours], [16, 4, 5, 2, 6]);
  // A bad number falls back to the default and is reported; it never stops the site.
  const odd = loadConfig({ ...ENV, ...ON, ALERT_HOURS: "late", ALERT_CHECK_MINUTES: "0", ALERT_NAME: "Sam1!" });
  assert.deepEqual([odd.alerts.fromHour, odd.alerts.toHour, odd.alerts.everyMinutes, odd.alerts.name], [16, 4, 5, ""]);
  assert.equal(odd.alerts.problems.length, 3);
  // The public summary never carries the phone number or the key.
  const summary = JSON.stringify(alertSummary(on));
  assert.ok(!summary.includes("900123") && !summary.includes("bland-test-key"), summary);
  assert.equal(alertSummary(on).voice, "Jarvis");
});

test("it only checks within the alert hours, 4 pm to 4 am UK time, summer time included", () => {
  const h = rig();
  const at = (s) => h.alerts.inHours(Date.parse(s));
  assert.equal(at("2026-12-02T15:59:00Z"), false);
  assert.equal(at("2026-12-02T16:00:00Z"), true);
  assert.equal(at("2026-12-02T23:30:00Z"), true);
  assert.equal(at("2026-12-03T03:59:00Z"), true);
  assert.equal(at("2026-12-03T04:00:00Z"), false);
  assert.equal(at("2026-07-01T15:30:00Z"), true, "16:30 in British summer time");
  assert.equal(at("2026-07-01T03:30:00Z"), false, "04:30 in British summer time");
});

test("outside the hours nothing is checked and nobody is called", async () => {
  const h = rig({}, { start: Date.parse("2026-12-02T12:00:00Z") });
  h.offline();
  for (let i = 0; i < 6; i++) { assert.deepEqual(await h.alerts.run(), { on: true, inHours: false }); h.advance(5 * MIN); }
  assert.equal(h.checks, 0);
  assert.equal(h.placed().length, 0);
});

test("an online machine is checked every 5 minutes and nobody is called", async () => {
  const h = rig();
  await h.alerts.run();
  assert.equal(h.checks, 1);
  for (let i = 0; i < 4; i++) { h.advance(MIN); await h.alerts.run(); }
  assert.equal(h.checks, 1, "not again within 5 minutes, though the job runs every minute");
  h.advance(MIN); await h.alerts.run();
  assert.equal(h.checks, 2);
  assert.equal(h.placed().length, 0);
  assert.equal((await h.store.getAlertState("AJ1")).offline_checks, 0);
});

test("offline twice in a row: one call, in the Jarvis voice, with the owner's message", async () => {
  const h = rig();
  h.offline();
  await h.alerts.run();
  assert.equal(h.placed().length, 0, "one offline check is not enough");
  h.advance(5 * MIN);
  const out = await h.alerts.run();
  assert.equal(out.results[0].called, true);
  const [call] = h.placed();
  assert.equal(call.url, "https://api.bland.ai/v1/calls");
  assert.equal(call.headers.Authorization, "bland-test-key");
  assert.equal(call.body.phone_number, "+447700900123");
  assert.equal(call.body.voice, BLAND_JARVIS_VOICE);
  assert.equal(call.body.first_sentence, "Hello Sam, this is Claude calling you, just to let you know that the machine at Al Jawhara Garden has been offline since 6:00 pm.");
  assert.equal(call.body.wait_for_greeting, true);
  assert.ok(call.body.max_duration <= 2);
  const st = await h.store.getAlertState("AJ1");
  assert.equal(st.last_call_id, "call-1");
  assert.equal(st.offline_since, "2026-12-02T18:00:00.000Z");
});

test("still offline: no more calls for 6 hours, then one reminder", async () => {
  const h = rig({}, { start: Date.parse("2026-12-02T16:00:00Z") });
  h.offline();
  for (let i = 0; i < 2; i++) { await h.alerts.run(); h.advance(5 * MIN); }
  assert.equal(h.placed().length, 1);
  // Every minute for the next 5 hours 50 minutes (the job runs each minute).
  for (let m = 0; m < 350; m++) { await h.alerts.run(); h.advance(MIN); }
  assert.equal(h.placed().length, 1, "never called twice within 6 hours");
  for (let m = 0; m < 15; m++) { await h.alerts.run(); h.advance(MIN); }
  assert.equal(h.placed().length, 2, "one reminder once 6 hours have passed (at the 10:10 pm check), still within the hours");
});

test("back online clears the count; going offline again soon after a call does not call again", async () => {
  const h = rig();
  h.offline();
  await h.alerts.run(); h.advance(5 * MIN); await h.alerts.run();
  assert.equal(h.placed().length, 1);
  h.online(); h.advance(5 * MIN); await h.alerts.run();
  const st = await h.store.getAlertState("AJ1");
  assert.equal(st.offline_checks, 0);
  assert.equal(st.offline_since, null);
  h.offline();
  for (let i = 0; i < 4; i++) { h.advance(5 * MIN); await h.alerts.run(); }
  assert.equal(h.placed().length, 1, "within 6 hours of the last call");
  h.advance(6 * HOUR); await h.alerts.run();
  assert.equal(h.placed().length, 2);
});

test("the supplier saying 'Device not online' counts as offline; the supplier being unreachable counts for nothing", async () => {
  const h = rig();
  h.refuseWith(new SupplierError("supplier refused: Device not online.", { kind: "api", code: 2004 }));
  await h.alerts.run(); h.advance(5 * MIN); await h.alerts.run();
  assert.equal(h.placed().length, 1);

  const g = rig();
  g.refuseWith(new SupplierError("supplier unreachable", { kind: "network" }));
  for (let i = 0; i < 5; i++) { await g.alerts.run(); g.advance(5 * MIN); }
  assert.equal(g.placed().length, 0);
  const st = await g.store.getAlertState("AJ1");
  assert.equal(st.offline_checks, 0);
  assert.match(st.last_error, /could not check/);
  // One offline check, then an unreachable one, then offline again: the unreachable check neither counts nor clears.
  g.refuseWith(new SupplierError("supplier refused: Device not online.", { kind: "api", code: 2004 }));
  await g.alerts.run(); g.advance(5 * MIN);
  g.refuseWith(new SupplierError("supplier timed out", { kind: "network" }));
  await g.alerts.run(); g.advance(5 * MIN);
  assert.equal(g.placed().length, 0);
  g.refuseWith(new SupplierError("supplier refused: Device not online.", { kind: "api", code: 2004 }));
  await g.alerts.run();
  assert.equal(g.placed().length, 1);
});

test("if Bland refuses the call, the next check tries again", async () => {
  const h = rig();
  h.bland.reply = { status: 402, json: { status: "error", message: "Insufficient balance" } };
  h.offline();
  await h.alerts.run(); h.advance(5 * MIN);
  const out = await h.alerts.run();
  assert.equal(out.results[0].called, false);
  assert.match(out.results[0].callError, /Insufficient balance/);
  assert.match((await h.store.getAlertState("AJ1")).last_error, /call failed/);
  h.bland.reply = { status: 200, json: { status: "success", call_id: "call-2" } };
  h.advance(5 * MIN); await h.alerts.run();
  assert.equal(h.placed().length, 2, "tried again");
  assert.equal((await h.store.getAlertState("AJ1")).last_call_id, "call-2");
  h.advance(5 * MIN); await h.alerts.run();
  assert.equal(h.placed().length, 2, "and once it went through, no more");
});

test("two runs at the same moment place one call, not two", async () => {
  const h = rig();
  h.offline();
  await h.alerts.run(); h.advance(5 * MIN);
  await Promise.all([h.alerts.run(), h.alerts.run(), h.alerts.run()]);
  assert.equal(h.placed().length, 1);
});

test("the setup check shows the latest state without the phone number, and can test the key without calling", async () => {
  const h = rig();
  h.offline();
  await h.alerts.run(); h.advance(5 * MIN); await h.alerts.run();
  const s = await h.alerts.status();
  assert.equal(s.inHoursNow, true);
  assert.equal(s.machines.AJ1.offlineChecks, 2);
  assert.equal(s.machines.AJ1.lastCallAt, "2026-12-02T18:05:00.000Z");
  assert.ok(!JSON.stringify(s).includes("900123"));
  const before = h.placed().length;
  assert.deepEqual(await h.alerts.checkKey(), { keyWorks: true });
  assert.equal(h.calls.at(-1).url, "https://api.bland.ai/v1/me");
  assert.equal(h.placed().length, before, "checking the key never places a call");
  h.bland.reply = { status: 401, json: { status: "error" } };
  assert.equal((await h.alerts.checkKey()).keyWorks, false);
  const fresh = rig();
  const s2 = await fresh.alerts.status();
  assert.equal(s2.machines.AJ1.lastCallAt, null, "no call yet");
});

test("alerts off: the job does nothing at all", async () => {
  const h = rig({ BLAND_API_KEY: "", ALERT_PHONE: "" });
  h.offline();
  for (let i = 0; i < 4; i++) { assert.deepEqual(await h.alerts.run(), { on: false }); h.advance(5 * MIN); }
  assert.equal(h.checks, 0);
  assert.equal(h.calls.length, 0);
});

test("the runtime builds the alert check for the scheduled job, using the same store and machine as rentals", async () => {
  const { buildRuntime } = require("../lib/rental/runtime");
  const env = { ...ENV, STRIPE_FAKE: "yes", ...ON };
  const rt = buildRuntime(env, { log: () => {} });
  assert.equal(rt.ready, true);
  assert.ok(rt.alerts && typeof rt.alerts.run === "function");
  const off = buildRuntime({ ...ENV, STRIPE_FAKE: "yes" }, { log: () => {} });
  assert.deepEqual(await off.alerts.run(), { on: false });
});
