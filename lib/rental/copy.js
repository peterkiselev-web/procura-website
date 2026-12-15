"use strict";
// Customer-facing wording that states the money rules. It is built from the pricing config, so the page, the
// consent record and the terms page can never disagree with what the server actually charges.
const crypto = require("crypto");
const { money, maxTotalPence } = require("./pricing");
const moneyPlain = money;
const { cutoffMs } = require("./config");

function cutoffLabel(cfg) {
  const ms = cutoffMs(cfg);
  const hours = ms / 3600000;
  if (Number.isInteger(hours)) return hours === 1 ? "1 hour" : `${hours} hours`;
  const minutes = Math.round(ms / 60000);
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

// How the billing period reads in a sentence. With 60-minute periods the wording is exactly what it always was.
// A card hold is in use when the settings ask for one.
const holdOn = (p) => (p.holdPence || 0) > 0;

function publicPricing(cfg) {
  const p = cfg.pricing;
  return {
    currency: cfg.currency,
    firstChargePence: p.firstChargePence,
    // With a card hold, this is held when renting and nothing is taken up front. 0 means the first charge is paid up front.
    holdPence: p.holdPence || 0,
    // What the pay button and Apple Pay show: the hold, or the first charge.
    upfrontPence: holdOn(p) ? p.holdPence : p.firstChargePence,
    pricePerPeriodPence: p.pricePerPeriodPence,
    periodMinutes: p.periodMinutes,
    maxRentPence: p.maxRentPence,
    nonReturnFeePence: p.nonReturnFeePence,
    maxTotalPence: maxTotalPence(p),
    cutoffLabel: cutoffLabel(cfg),
    cutoffMs: cutoffMs(cfg),
  };
}

// The sentence the customer agrees to when paying. The exact text is saved against the rental.
// The rental terms in a few short points. Shown as a list right above the button, on the terms page, and stored with
// each rental as the wording the customer agreed to. Charges made later are marked "without you there": the customer
// agrees to them now (needed for charging a saved card).
function consentPoints(cfg) {
  const p = cfg.pricing;
  const pts = [];
  const per = p.periodMinutes === 60 ? "per hour (or part of an hour)" : `per ${p.periodMinutes} minutes (or part of it)`;
  if (holdOn(p)) {
    pts.push(`We hold ${money(p.holdPence)} on your card now. It's a hold, not a payment, and what you don't use comes back to you.`);
    pts.push(`You pay ${money(p.pricePerPeriodPence)} ${per}. It comes out of the hold when you return the power bank.`);
    pts.push(p.holdPence < p.maxRentPence
      ? `If the rent comes to more than ${money(p.holdPence)}, the rest is charged to your card at the same time, without you there. Rent is never more than ${money(p.maxRentPence)}.`
      : `Rent is never more than ${money(p.maxRentPence)}.`);
  } else {
    pts.push(`You pay ${money(p.firstChargePence)} now.`);
    pts.push(`After that it's ${money(p.pricePerPeriodPence)} ${per}, charged to your card when you return the power bank, without you there. Rent is never more than ${money(p.maxRentPence)}.`);
  }
  pts.push(`Not returned within ${cutoffLabel(cfg)}? A ${money(p.nonReturnFeePence)} fee is charged to your card, without you there. The most you can pay is ${money(maxTotalPence(p))}.`);
  if (cfg.onePerCard !== false) pts.push("One card can rent one power bank at a time.");
  return pts;
}
const CONSENT_LEAD = "By continuing, you agree to the rental terms:";
function consentText(cfg) { return `${CONSENT_LEAD} ${consentPoints(cfg).join(" ")}`; }

// Arabic number agreement: 1, 2, 3 to 10, and 11 or more take different forms.
function arCount(n, one, two, few, many) {
  if (n === 1) return one;
  if (n === 2) return two;
  return n >= 3 && n <= 10 ? `${n} ${few}` : `${n} ${many}`;
}
function cutoffLabelAr(cfg) {
  const ms = cutoffMs(cfg);
  const hours = ms / 3600000;
  if (Number.isInteger(hours)) return arCount(hours, "ساعة واحدة", "ساعتين", "ساعات", "ساعة");
  return arCount(Math.round(ms / 60000), "دقيقة واحدة", "دقيقتين", "دقائق", "دقيقة");
}

// The same points in Arabic, for the Arabic version of the page. Have a native speaker check it.
function consentPointsAr(cfg) {
  const p = cfg.pricing;
  // Each amount is wrapped in invisible left-to-right marks so it reads "£3.00" inside the Arabic sentence.
  const m = (pence) => "\u2066" + moneyPlain(pence) + "\u2069";
  const per = p.periodMinutes === 60 ? "عن كل ساعة أو جزء منها" : `عن كل ${p.periodMinutes} دقيقة أو جزء منها`;
  const pts = [];
  if (holdOn(p)) {
    pts.push(`نحجز مبلغ ${m(p.holdPence)} على بطاقتك الآن. هذا حجز مؤقت وليس دفعة، ويُعاد إليك ما لا تستخدمه.`);
    pts.push(`تدفع ${m(p.pricePerPeriodPence)} ${per}، ويُخصم الإيجار من المبلغ المحجوز عند إعادة الباور بانك.`);
    pts.push(p.holdPence < p.maxRentPence
      ? `إذا تجاوز الإيجار ${m(p.holdPence)}، يُخصم الفرق من بطاقتك في الوقت نفسه دون حضورك. لا يتجاوز الإيجار ${m(p.maxRentPence)} أبداً.`
      : `لا يتجاوز الإيجار ${m(p.maxRentPence)} أبداً.`);
  } else {
    pts.push(`تدفع ${m(p.firstChargePence)} الآن.`);
    pts.push(`بعد ذلك يُخصم من بطاقتك ${m(p.pricePerPeriodPence)} ${per} عند إعادة الباور بانك، دون حضورك. لا يتجاوز الإيجار ${m(p.maxRentPence)} أبداً.`);
  }
  pts.push(`إذا لم تُعِد الباور بانك خلال ${cutoffLabelAr(cfg)}، تُخصم من بطاقتك رسوم عدم إعادة قدرها ${m(p.nonReturnFeePence)} دون حضورك. أقصى مبلغ قد تدفعه هو ${m(maxTotalPence(p))}.`);
  if (cfg.onePerCard !== false) pts.push("يمكن استئجار باور بانك واحد فقط بكل بطاقة في الوقت نفسه.");
  return pts;
}
const CONSENT_LEAD_AR = "بالمتابعة، فإنك توافق على شروط الإيجار:";
function consentTextAr(cfg) { return `${CONSENT_LEAD_AR} ${consentPointsAr(cfg).join(" ")}`; }

const consentVersion = (text) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);

// Plain facts for the terms page (filled in by build.js).
function termsTokens(cfg) {
  const p = cfg.pricing, n = p.periodMinutes;
  const hourly = n === 60;
  // Two worked examples for "How the time is counted", from the real settings.
  const shortMin = hourly ? 40 : n - 10, longMin = hourly ? 130 : 70;
  const longPeriods = Math.ceil(longMin / n);
  const timeRule = hourly
    ? "Any started hour counts as a full hour. If you return it after 40 minutes you pay only the first hour. If you return it after 2 hours and 10 minutes you pay for three hours."
    : `Each ${n} minutes you start counts in full. If you return it after ${shortMin} minutes you pay only the first ${n} minutes (${money(Math.min(p.maxRentPence, p.pricePerPeriodPence))}). ` +
      `If you return it after 1 hour and 10 minutes you pay for ${longPeriods} lots of ${n} minutes (${money(Math.min(p.maxRentPence, longPeriods * p.pricePerPeriodPence))}).`;
  const hold = holdOn(p);
  const over = hold && p.holdPence < p.maxRentPence; // rent can come to more than the hold
  return {
    // How a rental starts and ends, which depends on whether a card hold is used.
    "@@START_RULE@@": hold
      ? `When you rent, we place a hold of <strong>${money(p.holdPence)}</strong> on your card. A hold is not a payment: your bank sets the money aside, and nothing is taken until you return the power bank. Then we take the rent from the hold and release what is left${over ? `. If the rent comes to more than ${money(p.holdPence)}, the difference is charged to your card at the same time` : ""}. Your bank decides how quickly the released part shows as available again, usually straight away, sometimes a few days. One card can have one power bank out at a time.`
      : `You pay <strong>${money(p.firstChargePence)}</strong> when you rent. That covers ${hourly ? "the first hour" : `the first ${n} minutes`}.`,
    "@@RENT_RULE@@": hold
      ? `Rent is <strong>${money(p.pricePerPeriodPence)}</strong> for ${hourly ? "each hour or part of an hour" : `each ${n} minutes or part of it`}, the first included. Rent for one rental is never more than <strong>${money(p.maxRentPence)}</strong>.`
      : `After that, ${hourly ? "each further hour or part of an hour" : `each further ${n} minutes or part of it`} is <strong>${money(p.pricePerPeriodPence)}</strong>. Rent for one rental is never more than <strong>${money(p.maxRentPence)}</strong>.`,
    "@@CARD_RULE@@": "Your card or wallet is saved securely with our payment provider, Stripe, so we can take what you owe without you being there, as set out above. We never see or store your full card number.",
    "@@SETTLE_RULE@@": hold
      ? `We take the rent once, when you return the power bank: from the hold first${over ? ", and anything over the hold from your card" : ""}, and we release the rest of the hold at the same moment. If it hasn't come back by the cut-off, we take the rent owed${over ? " (from the hold first)" : " from the hold"} and charge the non-return fee once, then close the rental. We don't charge every hour, and nothing more is charged after that, even if the power bank is returned later. Stripe emails you a receipt for each charge.`
      : "We take any extra rent once, when you return the power bank. If it hasn't come back by the cut-off, we take the rent still owed and the non-return fee once, then close the rental. We don't charge every hour, and nothing more is charged after that, even if the power bank is returned later. Stripe emails you a receipt for each charge.",
    "@@ONE_CARD_RULE@@": cfg.onePerCard !== false
      ? `<li>If your card already has a power bank out, a second one won't come out. ${hold ? "The hold is released straight away." : "Your payment is refunded in full."} Return the first one, or use a different card.</li>`
      : "",
    "@@NO_RELEASE_RULE@@": hold
      ? "If the machine can't release a power bank, we release the hold on your card straight away and take nothing."
      : "If you pay and the machine can't release a power bank, we refund your payment in full automatically. It can take 5 to 10 working days to appear on your statement.",
    "@@PRICE_PER_PERIOD@@": money(p.pricePerPeriodPence),
    "@@FIRST_PERIOD@@": hourly ? "the first hour" : `the first ${n} minutes`,
    "@@FURTHER_PERIOD@@": hourly ? "each further hour or part of an hour" : `each further ${n} minutes or part of it`,
    "@@TIME_RULE@@": timeRule,
    "@@FIRST_CHARGE@@": money(p.firstChargePence),
    "@@MAX_RENT@@": money(p.maxRentPence),
    "@@NON_RETURN_FEE@@": money(p.nonReturnFeePence),
    "@@MAX_TOTAL@@": money(maxTotalPence(p)),
    "@@CUTOFF@@": cutoffLabel(cfg),
    "@@CONSENT_TEXT@@": consentText(cfg),
    // The simple version at the top of the terms page: the same points the customer agrees to above the button.
    "@@SUMMARY_LIST@@": consentPoints(cfg).map((x) => `<li>${x}</li>`).join("\n      "),
    // When money moves, step by step.
    "@@WHEN_LIST@@": (hold ? [
      `<strong>When you rent:</strong> we place the ${money(p.holdPence)} hold. Nothing is taken.`,
      `<strong>When you return it:</strong> we take the rent from the hold${over ? " (and anything over it from your card)" : ""} and give back the rest straight away. Most banks show it at once, some take a few days.`,
      `<strong>If it's not back after ${cutoffLabel(cfg)}:</strong> we take the rent and the ${money(p.nonReturnFeePence)} fee, then close the rental. Nothing more is charged after that, even if you return it later.`,
    ] : [
      `<strong>When you rent:</strong> you pay ${money(p.firstChargePence)}.`,
      `<strong>When you return it:</strong> we charge any extra rent to your card, once.`,
      `<strong>If it's not back after ${cutoffLabel(cfg)}:</strong> we charge the rent still owed and the ${money(p.nonReturnFeePence)} fee, then close the rental. Nothing more is charged after that, even if you return it later.`,
    ]).concat(["We never charge every hour. You can get a receipt by email from the rental page."]).map((x) => `<li>${x}</li>`).join("\n      "),
  };
}

module.exports = { cutoffLabel, cutoffLabelAr, publicPricing, consentText, consentTextAr, consentVersion, termsTokens, consentPoints, consentPointsAr };
