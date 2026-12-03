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
const furtherEn = (p) => p.periodMinutes === 60 ? "for each further started hour" : `for each further ${p.periodMinutes} minutes or part of it`;
const furtherAr = (p) => p.periodMinutes === 60 ? "عن كل ساعة إضافية تبدأ" : `عن كل ${p.periodMinutes} دقيقة إضافية أو جزء منها`;

function publicPricing(cfg) {
  const p = cfg.pricing;
  return {
    currency: cfg.currency,
    firstChargePence: p.firstChargePence,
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
function consentText(cfg) {
  const p = cfg.pricing;
  return `I agree to the rental terms. Procura Charge may charge this card ${money(p.firstChargePence)} now, and later, without me present, ` +
    `${money(p.pricePerPeriodPence)} ${furtherEn(p)} (rent is never more than ${money(p.maxRentPence)}). ` +
    `If I have not returned the power bank within ${cutoffLabel(cfg)}, I will also be charged a ${money(p.nonReturnFeePence)} non-return fee, ` +
    `so the most I can be charged is ${money(maxTotalPence(p))}.`;
}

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

// The same agreement in Arabic, for the Arabic version of the page. Have a native speaker check it.
function consentTextAr(cfg) {
  const p = cfg.pricing;
  // Each amount is wrapped in invisible left-to-right marks so it reads "£3.00" inside the Arabic sentence.
  const money = (pence) => "\u2066" + moneyPlain(pence) + "\u2069";
  return `أوافق على شروط الإيجار. يحق لشركة Procura Charge أن تخصم من هذه البطاقة ${money(p.firstChargePence)} الآن، ولاحقاً دون حضوري ${money(p.pricePerPeriodPence)} ${furtherAr(p)} (لا يتجاوز الإيجار ${money(p.maxRentPence)} أبداً). ` +
    `إذا لم أُعِد الباور بانك خلال ${cutoffLabelAr(cfg)}، فستُخصم مني أيضاً رسوم عدم إعادة قدرها ${money(p.nonReturnFeePence)}، وبذلك لا يتجاوز الحد الأقصى الذي يمكن خصمه مني ${money(maxTotalPence(p))}.`;
}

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
  return {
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
  };
}

module.exports = { cutoffLabel, cutoffLabelAr, publicPricing, consentText, consentTextAr, consentVersion, termsTokens };
