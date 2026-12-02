"use strict";
// Runs every minute (schedule in netlify.toml). Confirms releases, detects returns, settles, applies the cut-off,
// retries refunds and closes, then checks whether a machine is offline and phones the owner if so (lib/rental/alerts.js).
// Netlify runs scheduled functions on the published production deploy only.
const { getRuntime } = require("../../lib/rental/runtime");

exports.handler = async () => {
  const rt = getRuntime();
  if (!rt.ready) { rt.log("config", `scheduled job skipped, not ready: ${rt.problems.join("; ") || "setup incomplete"}`); return { statusCode: 200, body: "not configured" }; }
  const started = Date.now();
  const out = await rt.service.runJobs();
  if (out.errors.length) rt.log("job", `finished with errors: ${out.errors.join(" | ")}`);
  // The offline check needs up to about 20 seconds (supplier, then Bland). After a long rental run it waits for the
  // next minute, so the function stays inside Netlify's time limit.
  if (rt.alerts && Date.now() - started < 10000) { try { out.alerts = await rt.alerts.run(); } catch (e) { rt.log("alerts", `failed: ${String((e && e.message) || e).slice(0, 200)}`); } }
  return { statusCode: 200, body: JSON.stringify({ ...out, errors: out.errors.length }) };
};
