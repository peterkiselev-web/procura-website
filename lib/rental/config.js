"use strict";
// Every number and switch for the QR rental lives here, read from environment variables.
// Nothing about price, timing or limits is written anywhere else in the code. Defaults are the values
// in the build spec (section 3). Secrets are only ever read on the server and never sent to the browser.

const int = (env, name, dflt, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === "") return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be a whole number between ${min} and ${max}`);
  return n;
};

const AUTH_MODES = ["basic_plain", "basic_sha256", "token"];
const STATION_CODE = /^[A-Z0-9_-]{1,16}$/;

// STATIONS is either JSON ({"AJ1":"DTA59552"} or {"AJ1":{"deviceId":"DTA59552","name":"Al Jawhara"}})
// or a list: AJ1=DTA59552,LB2=DTA10001. Which value the supplier wants as deviceId (the machine number or the
// QR code content) is an open question, so it is simply whatever you put here.
function parseStations(raw) {
  const out = {};
  const text = String(raw || "").trim();
  if (!text) return out;
  let entries;
  if (text.startsWith("{")) {
    let obj;
    try { obj = JSON.parse(text); } catch (e) { throw new Error("STATIONS is not valid JSON"); }
    entries = Object.entries(obj).map(([code, v]) => [code, typeof v === "string" ? { deviceId: v } : v || {}]);
  } else {
    entries = text.split(",").map((s) => s.trim()).filter(Boolean).map((pair) => {
      const i = pair.indexOf("=");
      if (i < 1) throw new Error(`STATIONS entry "${pair}" should look like AJ1=DEVICEID`);
      return [pair.slice(0, i).trim(), { deviceId: pair.slice(i + 1).trim() }];
    });
  }
  for (const [code, v] of entries) {
    const key = String(code).toUpperCase();
    if (!STATION_CODE.test(key)) throw new Error(`Station code "${code}" must be 1 to 16 letters, digits, - or _`);
    if (!v.deviceId || !/^[A-Za-z0-9_.:-]{1,64}$/.test(String(v.deviceId))) throw new Error(`Station ${key} needs a deviceId`);
    // lang: the page opens in this language unless the customer has chosen one ("en" or "ar").
    const lang = v.lang === "ar" || v.lang === "en" ? v.lang : null;
    out[key] = { code: key, deviceId: String(v.deviceId), name: String(v.name || key).slice(0, 80), lang };
  }
  return out;
}

// STAFF_CODES: personal codes that let the venue's staff take a power bank for free, as a thank you.
// A list of name:code pairs, shaped like "Sara:EXAMPLE-92ZD-M3,Omar:EXAMPLE-P2TC-9W" (a code with EXAMPLE in it is refused). Codes are compared without
// spaces or dashes and in capitals, so staff can type them loosely. A code needs at least 8 letters or digits
// with both in it, so it cannot be guessed; a bad entry is left out and reported by the setup check (never by
// value), and it never stops paying customers from renting. Empty means the staff option is off and not shown.
const normaliseCode = (c) => String(c || "").toUpperCase().replace(/[\s-]+/g, "");
function parseStaffCodes(raw) {
  const codes = [], problems = [];
  const seenNames = new Set(), seenCodes = new Set();
  String(raw || "").split(",").map((s) => s.trim()).filter(Boolean).forEach((pair, i) => {
    const at = pair.indexOf(":");
    const name = at > 0 ? pair.slice(0, at).trim() : "";
    const code = normaliseCode(at > 0 ? pair.slice(at + 1) : "");
    if (!/^[A-Za-z0-9 ._'-]{1,30}$/.test(name)) return problems.push(`STAFF_CODES entry ${i + 1} needs a name, a colon, then the code (name: letters and digits, up to 30)`);
    if (!/^[A-Z0-9]{8,64}$/.test(code) || !/[A-Z]/.test(code) || !/[0-9]/.test(code)) return problems.push(`STAFF_CODES entry ${i + 1}: the code must have at least 8 letters and digits, with both`);
    if (code.includes("EXAMPLE")) return problems.push(`STAFF_CODES entry ${i + 1} uses the example code from the instructions: make up a new one`);
    if (seenNames.has(name.toLowerCase())) return problems.push(`STAFF_CODES entry ${i + 1} repeats a name used before it`);
    if (seenCodes.has(code)) return problems.push(`STAFF_CODES entry ${i + 1} repeats a code used before it`);
    seenNames.add(name.toLowerCase()); seenCodes.add(code);
    codes.push({ name, code });
  });
  return { codes, problems };
}

// For the public setup check: how many codes work and what is wrong, never a name or a code.
function staffSummary(cfg) {
  const st = cfg.staff;
  return { on: st.codes.length > 0, codes: st.codes.length, maxOutPerMachine: st.maxOut, dailyPerPerson: st.dailyPerPerson, dailyPerMachine: st.dailyPerMachine, freeHours: st.freeHours, problems: st.problems };
}

// Unlike the other numbers, a mistake in a staff setting must not stop paying customers: it falls back and is reported.
function staffConfig(env) {
  const out = parseStaffCodes(env.STAFF_CODES);
  const num = (name, dflt, max) => { try { return int(env, name, dflt, { min: 1, max }); } catch (e) { out.problems.push(`${e.message}, so ${dflt} is used`); return dflt; } };
  out.maxOut = num("STAFF_MAX_OUT", 2, 20);                 // out at the same time, per machine
  out.dailyPerPerson = num("STAFF_DAILY_PER_PERSON", 1, 20); // in any 24 hours, per code
  out.dailyPerMachine = num("STAFF_DAILY_PER_MACHINE", 2, 50); // in any 24 hours, all codes together, per machine
  out.freeHours = num("STAFF_FREE_HOURS", 3, 24);             // how long a staff power bank is free for: return by then
  return out;
}

// A phone call to the owner when a machine goes offline, through Bland (bland.ai). Off unless BLAND_API_KEY and
// ALERT_PHONE are both set. Like the staff settings, a mistake here never stops paying customers: it is reported.
const BLAND_JARVIS_VOICE = "324fbf1d-3b6d-4e5e-bdaa-c8b369914bc4"; // Bland's public "Jarvis" voice
function alertConfig(env) {
  const out = { problems: [] };
  const num = (name, dflt, min, max) => { try { return int(env, name, dflt, { min, max }); } catch (e) { out.problems.push(`${e.message}, so ${dflt} is used`); return dflt; } };
  out.blandKey = String(env.BLAND_API_KEY || "").trim();
  out.phone = String(env.ALERT_PHONE || "").replace(/[\s().-]/g, "");
  const name = String(env.ALERT_NAME || "").trim();
  out.name = /^[A-Za-z][A-Za-z ' -]{0,29}$/.test(name) ? name : "";
  if (name && !out.name) out.problems.push("ALERT_NAME must be a first name (letters only), so it is left out of the call");
  out.voice = String(env.ALERT_VOICE || "").trim() || BLAND_JARVIS_VOICE;
  out.timeZone = env.ALERT_TIME_ZONE || "Europe/London";
  // Only call in these hours (local time): start-end, where end can be after midnight. 0-24 means all day.
  const hours = String(env.ALERT_HOURS || "16-4").trim();
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(hours);
  if (m && Number(m[1]) <= 23 && Number(m[2]) <= 24 && Number(m[1]) !== Number(m[2])) { out.fromHour = Number(m[1]); out.toHour = Number(m[2]); }
  else { out.fromHour = 16; out.toHour = 4; out.problems.push("ALERT_HOURS must look like 16-4 (from 4 pm to 4 am), so 16-4 is used"); }
  out.everyMinutes = num("ALERT_CHECK_MINUTES", 5, 1, 60);     // how often the machine is checked within those hours
  out.confirmChecks = num("ALERT_CONFIRM_CHECKS", 2, 1, 10);   // offline this many checks in a row before calling
  out.repeatHours = num("ALERT_REPEAT_HOURS", 6, 1, 48);       // at most one call per machine in this many hours
  const phoneOk = /^\+[1-9]\d{7,14}$/.test(out.phone);
  if (out.phone && !phoneOk) out.problems.push("ALERT_PHONE must be in international form, like +447700900123");
  if (out.blandKey && !out.phone) out.problems.push("BLAND_API_KEY is set but ALERT_PHONE is missing");
  if (out.phone && !out.blandKey) out.problems.push("ALERT_PHONE is set but BLAND_API_KEY is missing");
  out.on = Boolean(out.blandKey && phoneOk);
  return out;
}

// Emails to the owner (lib/rental/notify.js), sent through Resend: for now, one each time a staff member takes a free
// power bank. Off unless RESEND_API_KEY and STAFF_ALERT_EMAIL are set. A mistake here never stops paying customers.
const EMAIL_RE = /^[^\s@<>,]+@[^\s@<>,]+\.[^\s@<>,]+$/;
function notifyConfig(env) {
  const out = { problems: [] };
  out.resendKey = String(env.RESEND_API_KEY || "").trim();
  const list = String(env.STAFF_ALERT_EMAIL || "").split(",").map((s) => s.trim()).filter(Boolean);
  out.to = list.filter((e) => EMAIL_RE.test(e)).slice(0, 3);
  if (list.length > out.to.length) out.problems.push("STAFF_ALERT_EMAIL has an address that is not an email address (up to 3, commas between)");
  // Resend's shared test sender works with no domain set up, but only to the email the Resend account was opened with.
  out.from = String(env.NOTIFY_FROM || "").trim() || "Procura Charge <onboarding@resend.dev>";
  if (out.resendKey && !out.to.length) out.problems.push("RESEND_API_KEY is set but STAFF_ALERT_EMAIL is missing");
  if (out.to.length && !out.resendKey) out.problems.push("STAFF_ALERT_EMAIL is set but RESEND_API_KEY is missing");
  out.on = Boolean(out.resendKey && out.to.length);
  return out;
}

// For the public setup check: whether the staff emails are on, never the address or the key.
function notifySummary(cfg) {
  const n = cfg.notify;
  return { staffEmails: n.on, recipients: n.to.length, problems: n.problems };
}

// For the public setup check: whether calls are on and when, never the phone number or the key.
function alertSummary(cfg) {
  const a = cfg.alerts;
  return {
    on: a.on, hours: `${a.fromHour}-${a.toHour}`, timeZone: a.timeZone, everyMinutes: a.everyMinutes, confirmChecks: a.confirmChecks,
    repeatHours: a.repeatHours, voice: a.voice === BLAND_JARVIS_VOICE ? "Jarvis" : "custom", greetsByName: Boolean(a.name), problems: a.problems,
  };
}

// Rent is counted in periods: any started period counts in full. RENTAL_PERIOD_MINUTES (15, 20, 30 or 60, default 60)
// and RENTAL_PRICE_PER_PERIOD_PENCE (default 300). The older RENTAL_PRICE_PER_HOUR_PENCE still works for 60-minute
// periods; with shorter periods it is refused rather than guessed at, so a price is never charged by mistake.
const PERIODS = [15, 20, 30, 60];
const isSet = (env, name) => env[name] !== undefined && String(env[name]).trim() !== "";
function pricePeriod(env) {
  const periodMinutes = int(env, "RENTAL_PERIOD_MINUTES", 60, { min: 15, max: 60 });
  if (!PERIODS.includes(periodMinutes)) throw new Error("RENTAL_PERIOD_MINUTES must be 15, 20, 30 or 60");
  if (!isSet(env, "RENTAL_PRICE_PER_PERIOD_PENCE") && isSet(env, "RENTAL_PRICE_PER_HOUR_PENCE") && periodMinutes !== 60) {
    throw new Error("RENTAL_PRICE_PER_HOUR_PENCE only works with 60-minute periods: set RENTAL_PRICE_PER_PERIOD_PENCE instead");
  }
  const pricePerPeriodPence = isSet(env, "RENTAL_PRICE_PER_PERIOD_PENCE")
    ? int(env, "RENTAL_PRICE_PER_PERIOD_PENCE", 300, { min: 1, max: 100000 })
    : int(env, "RENTAL_PRICE_PER_HOUR_PENCE", 300, { min: 1, max: 100000 });
  return { periodMinutes, pricePerPeriodPence };
}

// 5.00, but never less than one period's price and never more than the rent cap.
function defaultHold(env) {
  const cap = int(env, "RENTAL_MAX_RENT_PENCE", 2000, { min: 1, max: 100000 });
  return Math.min(cap, Math.max(500, pricePeriod(env).pricePerPeriodPence));
}

function loadConfig(env = process.env) {
  const period = pricePeriod(env);
  const cfg = {
    currency: "gbp",
    pricing: {
      periodMinutes: period.periodMinutes,
      pricePerPeriodPence: period.pricePerPeriodPence,
      // What is paid up front: the first period, unless set separately.
      firstChargePence: int(env, "RENTAL_FIRST_CHARGE_PENCE", Math.max(30, period.pricePerPeriodPence), { min: 30, max: 100000 }),
      maxRentPence: int(env, "RENTAL_MAX_RENT_PENCE", 2000, { min: 1, max: 100000 }),
      nonReturnFeePence: int(env, "RENTAL_NON_RETURN_FEE_PENCE", 2000, { min: 0, max: 100000 }),
      // Card hold (pre-authorisation). When above 0, nothing is taken at the start: this amount is held on the card
      // (the bank reserves it, so the customer cannot spend it), and when the power bank comes back the rent is taken
      // from the hold and the rest is released. Rent over the hold, and the non-return fee, go on the saved card then.
      // 5.00 by default: small next to the machine's own 20.00, and it covers about an hour of rent.
      // 0 switches back to taking the first period up front and charging extra time from the saved card later.
      holdPence: int(env, "RENTAL_HOLD_PENCE", defaultHold(env), { min: 0, max: 100000 }),
      cutoffHours: int(env, "RENTAL_CUTOFF_HOURS", 12, { min: 1, max: 72 }),
      // For testing only: a cut-off in minutes replaces the hours value (spec section 11, test 5).
      cutoffMinutesOverride: int(env, "RENTAL_CUTOFF_MINUTES_OVERRIDE", 0, { min: 0, max: 4320 }),
    },
    timing: {
      releaseTimeoutSeconds: int(env, "RENTAL_RELEASE_TIMEOUT_SECONDS", 60, { min: 10, max: 600 }),
      pollIntervalSeconds: int(env, "RENTAL_POLL_INTERVAL_SECONDS", 60, { min: 10, max: 3600 }),
      settleMaxAttempts: int(env, "RENTAL_SETTLE_MAX_ATTEMPTS", 3, { min: 1, max: 10 }),
      // After a declined charge, wait this long before trying again. A day by default: a card that was declined
      // for lack of funds rarely works an hour later, and card schemes limit how often a declined card may be retried.
      settleRetryMinutes: int(env, "RENTAL_SETTLE_RETRY_MINUTES", 1440, { min: 1, max: 4320 }),
      staleUnpaidMinutes: int(env, "RENTAL_STALE_UNPAID_MINUTES", 30, { min: 5, max: 1440 }),
      supplierTimeoutMs: int(env, "BAJIE_TIMEOUT_MS", 8000, { min: 1000, max: 25000 }),
      closeMaxAttempts: int(env, "BAJIE_CLOSE_MAX_ATTEMPTS", 5, { min: 1, max: 20 }),
    },
    // A power bank counts as charged enough to rent at or above this level. The supplier's "vol" field is the
    // charge level; its unit is not documented, so this is a setting to confirm on the real machine.
    minBatteryVol: int(env, "RENTAL_MIN_BATTERY_VOL", 30, { min: 0, max: 100 }),
    rentalsEnabled: String(env.RENTALS_ENABLED || "yes").toLowerCase() !== "no",
    // One power bank per card at a time: a card that already has one out gets its payment or hold handed straight
    // back instead of a second power bank. "no" turns this off.
    onePerCard: String(env.RENTAL_ONE_PER_CARD || "yes").toLowerCase() !== "no",
    stations: parseStations(env.STATIONS),
    siteUrl: String(env.SITE_URL || env.URL || "").replace(/\/+$/, ""),
    deployContext: env.CONTEXT || "",
    // True anywhere that is not a developer's own machine: Netlify builds and functions, previews included.
    // Fakes (supplier, store, Stripe) are refused there, whatever else is set.
    hosted: Boolean(env.CONTEXT || env.NETLIFY || env.AWS_LAMBDA_FUNCTION_NAME || env.LAMBDA_TASK_ROOT),
    receiptTimeZone: env.RENTAL_DISPLAY_TIME_ZONE || "Europe/London",
    stripe: {
      secretKey: env.STRIPE_SECRET_KEY || "",
      publishableKey: env.STRIPE_PUBLISHABLE_KEY || "",
      webhookSecret: env.STRIPE_WEBHOOK_SECRET || "",
      allowLive: String(env.ALLOW_LIVE_PAYMENTS || "").toLowerCase() === "yes",
      apiBase: env.STRIPE_API_BASE || "https://api.stripe.com",
      // Optional JSON passed straight to the Payment Element's applePay option (for Apple's deferred or
      // recurring payment sheet). Left unset until the exact shape is confirmed against the current Stripe docs.
      applePayOptions: env.STRIPE_APPLE_PAY_OPTIONS_JSON || "",
    },
    supplier: {
      mode: env.SUPPLIER_MODE || "bajie", // "bajie" or "fake" (local testing only, refused in production)
      baseUrl: (env.BAJIE_BASE_URL || "https://developer.chargenow.top/cdb-open-api/v1").replace(/\/+$/, ""),
      username: env.BAJIE_USERNAME || "",
      password: env.BAJIE_PASSWORD || "",
      authMode: env.BAJIE_AUTH_MODE || "", // basic_plain | basic_sha256 | token. No default: the supplier has not confirmed it.
      tokenHeader: env.BAJIE_TOKEN_HEADER || "Authorization",
      // A word before the token, always followed by one space. Empty means send the bare token.
      tokenPrefix: env.BAJIE_TOKEN_PREFIX === undefined ? "Bearer " : String(env.BAJIE_TOKEN_PREFIX).trim() ? String(env.BAJIE_TOKEN_PREFIX).trim() + " " : "",
      timeZone: env.BAJIE_TIME_ZONE || "UTC",
      callbackSecretPath: env.BAJIE_CALLBACK_SECRET_PATH || "",
      callbackAck: env.BAJIE_CALLBACK_ACK || "success",
    },
    store: {
      mode: env.RENTAL_STORE || "", // "supabase" or "memory" (tests and local testing only)
      supabaseUrl: String(env.SUPABASE_URL || "").replace(/\/+$/, ""),
      supabaseKey: env.SUPABASE_SERVICE_ROLE_KEY || "",
    },
    admin: {
      username: env.ADMIN_USERNAME || "admin",
      password: env.ADMIN_PASSWORD || "",
    },
    // Free power banks for the venue's staff. Each code may have one out at a time, and at most maxOut staff
    // power banks are out at once across a machine, so paying guests can always rent.
    staff: staffConfig(env),
    // A phone call to the owner when a machine is offline (see alertConfig).
    alerts: alertConfig(env),
    // Emails to the owner, for now when a staff member takes a free power bank (see notifyConfig).
    notify: notifyConfig(env),
  };
  if (cfg.pricing.firstChargePence > cfg.pricing.maxRentPence) throw new Error("RENTAL_FIRST_CHARGE_PENCE cannot be more than RENTAL_MAX_RENT_PENCE");
  const hold = cfg.pricing.holdPence;
  if (hold > 0 && (hold < 30 || hold < Math.min(cfg.pricing.pricePerPeriodPence, cfg.pricing.maxRentPence))) throw new Error("RENTAL_HOLD_PENCE must be 0 (off) or at least the price of one period");
  if (hold > cfg.pricing.maxRentPence + cfg.pricing.nonReturnFeePence) throw new Error("RENTAL_HOLD_PENCE cannot be more than the most a customer can be charged");
  return cfg;
}

// The cut-off in milliseconds. A test override in minutes wins when set.
function cutoffMs(cfg) {
  const p = cfg.pricing;
  return (p.cutoffMinutesOverride ? p.cutoffMinutesOverride * 60 : p.cutoffHours * 3600) * 1000;
}

// Reasons the system must not take payment or run. An empty list means it is safe to start.
// Called at the start of every request, so a missing variable fails closed instead of half working.
function configProblems(cfg, env = process.env) {
  const problems = [];
  const s = cfg.stripe;
  if (!/^(sk|rk)_(test|live)_/.test(s.secretKey)) problems.push("STRIPE_SECRET_KEY is missing or not a Stripe secret or restricted key");
  if (/^(sk|rk)_live_/.test(s.secretKey) && !s.allowLive) problems.push("a live Stripe key is set but ALLOW_LIVE_PAYMENTS is not yes");
  if (!/^pk_(test|live)_/.test(s.publishableKey)) problems.push("STRIPE_PUBLISHABLE_KEY is missing");
  if (/^sk_|^rk_/.test(s.secretKey) && /^pk_/.test(s.publishableKey) && s.secretKey.includes("_live_") !== s.publishableKey.includes("_live_")) problems.push("Stripe test and live keys are mixed");
  if (!/^whsec_/.test(s.webhookSecret)) problems.push("STRIPE_WEBHOOK_SECRET is missing");
  if (!Object.keys(cfg.stations).length) problems.push("STATIONS is empty");
  if (!/^https:\/\//.test(cfg.siteUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(cfg.siteUrl)) problems.push("SITE_URL must be the https address of the site");
  if (String(env.STRIPE_FAKE || "").toLowerCase() === "yes" && cfg.hosted) problems.push("the fake Stripe is refused on the hosted site");
  if (cfg.supplier.mode === "fake") {
    if (cfg.hosted) problems.push("the fake supplier is refused on the hosted site");
  } else {
    if (!cfg.supplier.username || !cfg.supplier.password) problems.push("BAJIE_USERNAME or BAJIE_PASSWORD is missing");
    if (!AUTH_MODES.includes(cfg.supplier.authMode)) problems.push("BAJIE_AUTH_MODE must be basic_plain, basic_sha256 or token (the supplier has not confirmed which)");
    if (cfg.supplier.callbackSecretPath.length < 24) problems.push("BAJIE_CALLBACK_SECRET_PATH must be a random string of at least 24 characters");
  }
  if (cfg.store.mode === "memory") {
    if (cfg.hosted) problems.push("the in-memory store is refused on the hosted site");
  } else if (!cfg.store.supabaseUrl || !cfg.store.supabaseKey) problems.push("SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is missing");
  return problems;
}

module.exports = { loadConfig, configProblems, cutoffMs, parseStations, parseStaffCodes, normaliseCode, staffSummary, alertSummary, notifySummary, AUTH_MODES, BLAND_JARVIS_VOICE, PERIODS };
