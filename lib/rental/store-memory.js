"use strict";
// In-memory store. For tests and local testing only: a serverless function forgets everything between calls,
// so this must never be used in production (config refuses it when CONTEXT=production).
// It behaves like the Supabase store: reads and writes are copies, updates are compare-and-set, and the
// payment intent and order number must be unique.
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const UNIQUE = ["id", "stripe_payment_intent_id", "trade_no"];
const STAFF_OPEN = ["paid", "releasing", "active"]; // like the database index: one open staff rental per name
const EVENT_LEASE_MS = 5 * 60 * 1000;

function matches(row, expect) {
  return Object.entries(expect || {}).every(([k, v]) => {
    const have = row[k] === undefined ? null : row[k];
    if (Array.isArray(v)) return v.includes(have);
    return have === v;
  });
}

function createMemoryStore({ now = () => new Date() } = {}) {
  const rows = new Map();
  const events = new Map();
  const staffCodes = []; // like the staff_codes table: { name, code_hash, active }
  const alerts = new Map(); // like the machine_alerts table, by station
  const conflict = (what) => Object.assign(new Error(`duplicate ${what}`), { code: "conflict" });

  return {
    kind: "memory",
    async insert(row) {
      for (const col of UNIQUE) {
        if (row[col] != null && [...rows.values()].some((r) => r[col] === row[col])) throw conflict(col);
      }
      if (row.staff_name && STAFF_OPEN.includes(row.status) && [...rows.values()].some((r) => r.staff_name === row.staff_name && STAFF_OPEN.includes(r.status))) throw conflict("staff_name");
      rows.set(row.id, clone(row));
      return clone(row);
    },
    async get(id) { return clone(rows.get(id)) || null; },
    async findByPaymentIntent(piId) { return clone([...rows.values()].find((r) => r.stripe_payment_intent_id === piId)) || null; },
    async findByTradeNo(no) { return clone([...rows.values()].find((r) => r.trade_no === no)) || null; },
    // Compare-and-set: changes the row only if every column in `expect` still has that value.
    // Returns the updated row, or null if the row is missing or has moved on.
    async update(id, patch, expect = {}) {
      const row = rows.get(id);
      if (!row || !matches(row, expect)) return null;
      if (patch.trade_no != null && [...rows.values()].some((r) => r.id !== id && r.trade_no === patch.trade_no)) throw conflict("trade_no");
      Object.assign(row, clone(patch), { updated_at: now().toISOString() });
      return clone(row);
    },
    async list({ statuses, since, limit = 200 } = {}) {
      let out = [...rows.values()];
      if (statuses) out = out.filter((r) => statuses.includes(r.status));
      if (since) out = out.filter((r) => Date.parse(r.created_at) >= Date.parse(since));
      out.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
      return clone(out.slice(0, limit));
    },
    // Webhook idempotency on the Stripe event id: "new" means this caller should process it,
    // "done" means it was already handled, "busy" means another delivery is processing it right now.
    async claimEvent(id, type) {
      const have = events.get(id);
      if (!have) { events.set(id, { id, type, status: "processing", at: now().getTime() }); return "new"; }
      if (have.status === "done") return "done";
      if (now().getTime() - have.at > EVENT_LEASE_MS) { have.at = now().getTime(); return "new"; }
      return "busy";
    },
    async listStaffCodes() { return clone(staffCodes.filter((c) => c.active !== false).map(({ name, code_hash }) => ({ name, code_hash }))); },
    _staffCodes: staffCodes,
    async finishEvent(id) { const e = events.get(id); if (e) e.status = "done"; },
    async abandonEvent(id) { events.delete(id); },
    // Offline alerts, like the machine_alerts table: one row per station, last_call_at never empty (epoch at first).
    async getAlertState(station) { return clone(alerts.get(station)) || null; },
    async saveAlertState(station, patch) {
      const row = alerts.get(station) || { station, offline_checks: 0, last_call_at: new Date(0).toISOString() };
      Object.assign(row, clone(patch), { updated_at: now().toISOString() });
      alerts.set(station, row);
      return clone(row);
    },
    // Takes the call for a station only if the last one was before `before`. Returns the row, or null if not taken.
    async claimAlertCall(station, at, before) {
      const row = alerts.get(station);
      if (!row || !(Date.parse(row.last_call_at) < Date.parse(before))) return null;
      row.last_call_at = at; row.updated_at = now().toISOString();
      return clone(row);
    },
    _rows: rows,
  };
}

module.exports = { createMemoryStore };
