"use strict";
// Phones the owner when a machine goes offline, through Bland (bland.ai). Run from the scheduled job every minute.
//
// Within the alert hours (ALERT_HOURS, 16-4 by default: 4 pm to 4 am, UK time), each machine is checked every
// ALERT_CHECK_MINUTES (5). It counts as offline when the supplier says so (offline, or "Device not online").
// If the supplier itself cannot be reached, that check counts for nothing either way, so a supplier blip does not
// ring anyone. After ALERT_CONFIRM_CHECKS offline checks in a row (2, so about 10 minutes) the owner gets one
// call, and no more than one per machine every ALERT_REPEAT_HOURS (6), however long it stays offline.
// The call is claimed in the database before it is placed (compare-and-set on last_call_at), so two runs at once
// cannot both call. If Bland refuses the call, the claim is given back and the next check tries again.
// State per machine lives in the table machine_alerts. Nothing here touches rentals or money.

const BLAND_CALLS = "https://api.bland.ai/v1/calls";
const BLAND_ME = "https://api.bland.ai/v1/me";
const EPOCH = new Date(0).toISOString();
const brief = (e) => String((e && e.message) || e || "error").replace(/[^\x20-\x7E]/g, "").slice(0, 200);

function createMachineAlerts({ store, supplier, config, fetchImpl = (...a) => fetch(...a), now = Date.now, log = () => {} }) {
  const a = config.alerts;
  const iso = (t = now()) => new Date(t).toISOString();
  const ms = (v) => (v ? Date.parse(v) : NaN);

  const localHour = (t) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: a.timeZone, hour: "numeric", hourCycle: "h23" }).formatToParts(new Date(t)).find((p) => p.type === "hour").value) % 24;
  const localTime = (t) => new Intl.DateTimeFormat("en-GB", { timeZone: a.timeZone, hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(t)).replace(/ /g, " ");
  function inHours(t) {
    const h = localHour(t);
    return a.fromHour < a.toHour ? h >= a.fromHour && h < a.toHour : h >= a.fromHour || h < a.toHour;
  }

  async function bland(url, { method = "GET", body } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const res = await fetchImpl(url, {
        method, signal: ctrl.signal,
        headers: { Authorization: a.blandKey, "Content-Type": "application/json", Accept: "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch (e) { /* not JSON */ }
      return { status: res.status, ok: res.ok, json };
    } finally { clearTimeout(timer); }
  }

  // What the call says. The first sentence is the message; the task tells Bland's agent what to do after it.
  function callScript(station, offlineSince) {
    const since = localTime(ms(offlineSince) || now());
    const hello = a.name ? `Hello ${a.name}` : "Hello";
    return {
      first_sentence: `${hello}, this is Claude calling you, just to let you know that the machine at ${station.name} has been offline since ${since}.`,
      task: `You are Claude, calling the owner of a power bank rental machine with an automatic alert. You have already told them, in your first sentence, that the machine at ${station.name} (station ${station.code}) has been offline since ${since}. If they ask, explain that the website checks the machine every ${a.everyMinutes} minutes, that guests cannot rent from it while it is offline, and that restarting the machine or contacting the supplier usually fixes it. Do not ask questions. Then say goodbye and end the call. Keep the whole call under one minute.`,
    };
  }

  async function placeCall(station, offlineSince) {
    const out = await bland(BLAND_CALLS, {
      method: "POST",
      body: { phone_number: a.phone, ...callScript(station, offlineSince), voice: a.voice, wait_for_greeting: true, max_duration: 2, record: false, language: "en" },
    });
    if (!out.ok || !out.json || out.json.status !== "success" || !out.json.call_id) {
      throw new Error(`Bland refused the call (${out.status}${out.json && out.json.message ? `: ${String(out.json.message).slice(0, 120)}` : ""})`);
    }
    return String(out.json.call_id).slice(0, 64);
  }

  // One machine: check it if a check is due, and call if it has been offline long enough.
  async function checkStation(station, t) {
    const st = (await store.getAlertState(station.code)) || {};
    if (st.last_checked_at && t - ms(st.last_checked_at) < a.everyMinutes * 60000 - 20000) return { station: station.code, checked: false };
    let state, why = null;
    try {
      const cab = await supplier.checkCabinet(station.deviceId);
      state = cab.online ? "online" : "offline";
      if (!cab.online) why = "the supplier says it is offline";
    } catch (e) {
      // "api": the supplier answered and refused (for example 2004 "Device not online"). Anything else means the
      // supplier could not be reached or did not answer properly, which says nothing about the machine.
      state = e.kind === "api" ? "offline" : "unknown";
      why = brief(e);
    }
    const patch = { last_checked_at: iso(t) };
    if (state === "online") Object.assign(patch, { offline_checks: 0, offline_since: null, last_online_at: iso(t), last_error: null });
    else if (state === "offline") Object.assign(patch, { offline_checks: (st.offline_checks || 0) + 1, offline_since: st.offline_since || iso(t), last_error: why });
    else patch.last_error = `could not check: ${why}`;
    await store.saveAlertState(station.code, patch);
    const result = { station: station.code, checked: true, state, offlineChecks: patch.offline_checks === undefined ? (st.offline_checks || 0) : patch.offline_checks };
    if (state !== "offline" || patch.offline_checks < a.confirmChecks) return result;

    // Offline long enough. Claim the call, so only one run places it and not more than one per repeat window.
    const before = st.last_call_at || EPOCH;
    const claimed = await store.claimAlertCall(station.code, iso(t), iso(t - a.repeatHours * 3600000));
    if (!claimed) return result;
    try {
      const callId = await placeCall(station, patch.offline_since);
      await store.saveAlertState(station.code, { last_call_id: callId });
      log("alerts", `${station.code} offline since ${patch.offline_since}: called the owner (Bland call ${callId})`);
      return { ...result, called: true };
    } catch (e) {
      // Give the claim back, so the next check tries again.
      await store.saveAlertState(station.code, { last_call_at: before, last_error: `call failed: ${brief(e)}` });
      log("alerts", `${station.code} offline, but the call failed: ${brief(e)}`);
      return { ...result, called: false, callError: brief(e) };
    }
  }

  async function run() {
    if (!a.on) return { on: false };
    const t = now();
    if (!inHours(t)) return { on: true, inHours: false };
    const results = [];
    for (const station of Object.values(config.stations)) {
      try { results.push(await checkStation(station, t)); } catch (e) { log("alerts", `${station.code}: ${brief(e)}`); results.push({ station: station.code, error: brief(e) }); }
    }
    return { on: true, inHours: true, results };
  }

  // For the setup check: the latest state of each machine's alert. No phone number, no call script.
  async function status() {
    const out = { inHoursNow: inHours(now()), machines: {} };
    for (const station of Object.values(config.stations)) {
      try {
        const st = (await store.getAlertState(station.code)) || {};
        out.machines[station.code] = {
          lastCheckedAt: st.last_checked_at || null, offlineChecks: st.offline_checks || 0, offlineSince: st.offline_since || null,
          lastCallAt: st.last_call_at && st.last_call_at !== EPOCH && ms(st.last_call_at) > 0 ? st.last_call_at : null, lastError: st.last_error || null,
        };
      } catch (e) { out.machines[station.code] = { error: "could not read the alert state" }; }
    }
    return out;
  }

  // For the setup check with &alerts=1: does Bland accept the key? Reads the account only, never places a call.
  async function checkKey() {
    if (!a.blandKey) return { keyWorks: false, why: "BLAND_API_KEY is not set" };
    try {
      const out = await bland(BLAND_ME);
      return out.ok ? { keyWorks: true } : { keyWorks: false, why: `Bland answered ${out.status}` };
    } catch (e) { return { keyWorks: false, why: "Bland could not be reached" }; }
  }

  return { run, status, checkKey, inHours, callScript };
}

module.exports = { createMachineAlerts, EPOCH };
