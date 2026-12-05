"use strict";
// Emails the owner about things worth knowing as they happen. For now: each time a staff member takes a free power
// bank, so staff use can be followed without opening /admin. Sent through Resend (resend.com). Off unless
// RESEND_API_KEY and STAFF_ALERT_EMAIL are set. Best effort: a failed email is logged and never touches a rental.

const RESEND = "https://api.resend.com/emails";
const brief = (e) => String((e && e.message) || e || "error").replace(/[^\x20-\x7E]/g, "").slice(0, 200);

function createNotifier({ config, fetchImpl = (...a) => fetch(...a), log = () => {} }) {
  const n = config.notify;

  async function email({ subject, text }) {
    if (!n.on) return { sent: false, why: "off" };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetchImpl(RESEND, {
        method: "POST", signal: ctrl.signal,
        headers: { Authorization: `Bearer ${n.resendKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: n.from, to: n.to, subject: String(subject).slice(0, 200), text: String(text).slice(0, 5000) }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`Resend answered ${res.status}${body ? `: ${body.slice(0, 120)}` : ""}`);
      }
      return { sent: true };
    } catch (e) {
      log("notify", `email not sent: ${brief(e)}`);
      return { sent: false, why: brief(e) };
    } finally { clearTimeout(timer); }
  }

  return { on: n.on, email };
}

module.exports = { createNotifier };
