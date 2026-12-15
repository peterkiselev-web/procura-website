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
// With a card hold every period is paid for at the end, the first included.
const eachEn = (p) => p.periodMinutes === 60 ? "for each started hour" : `for each ${p.periodMinutes} minutes or part of it`;
const eachAr = (p) => p.periodMinutes === 60 ? "عن كل ساعة أو جزء منها" : `عن كل ${p.periodMinutes} دقيقة أو جزء منها`;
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
function consentText(cfg) {
  const p = cfg.pricing;
  if (holdOn(p)) {
    const over = p.holdPence < p.maxRentPence ? `, and any rent over the hold from this card without me present` : "";
    return `I agree to the rental terms. Procura Charge will hold ${money(p.holdPence)} on this card now. This is not a payment. ` +
      `When I return the power bank, only the rent is taken from the hold: ${money(p.pricePerPeriodPence)} ${eachEn(p)}, never more than ${money(p.maxRentPence)}${over}. ` +
      `The rest of the hold is released. If I have not returned the power bank within ${cutoffLabel(cfg)}, I will also be charged a ${money(p.nonReturnFeePence)} non-return fee ` +
      `on this card without me present, so the most I can be charged is ${money(maxTotalPence(p))}.`;
  }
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
  if (holdOn(p)) {
    const over = p.holdPence < p.maxRentPence ? `، ويُخصم أي إيجار يزيد على المبلغ المحجوز من هذه البطاقة دون حضوري` : "";
    return `أوافق على شروط الإيجار. ستحجز شركة Procura Charge مبلغ ${money(p.holdPence)} على هذه البطاقة الآن، وهذا ليس دفعاً. ` +
      `عند إعادة الباور بانك، يُخصم الإيجار فقط من المبلغ المحجوز: ${money(p.pricePerPeriodPence)} ${eachAr(p)}، ولا يتجاوز ${money(p.maxRentPence)} أبداً${over}. ` +
      `ويُفرج عن باقي المبلغ المحجوز. إذا لم أُعِد الباور بانك خلال ${cutoffLabelAr(cfg)}، فستُخصم مني أيضاً من هذه البطاقة ودون حضوري رسوم عدم إعادة قدرها ${money(p.nonReturnFeePence)}، ` +
      `وبذلك لا يتجاوز الحد الأقصى الذي يمكن خصمه مني ${money(maxTotalPence(p))}.`;
  }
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
    "@@CARD_RULE@@": hold
      ? `When you rent, your card or wallet is saved with our payment provider, Stripe, so we can take the rent from the hold${over ? ", charge any rent over the hold" : ""} and, only if the power bank is not returned in time, charge the non-return fee without you being there. We never see or store your full card number.`
      : "When you pay, your card or wallet is saved with our payment provider, Stripe, so we can take the charges described on this page without you being there. We never see or store your full card number.",
    "@@SETTLE_RULE@@": hold
      ? `We take the rent once, when you return the power bank: from the hold first${over ? ", and anything over the hold from your card" : ""}, and we release the rest of the hold at the same moment. If it hasn't come back by the cut-off, we take the rent owed${over ? " (from the hold first)" : " from the hold"} and charge the non-return fee once, then close the rental. We don't charge every hour, and nothing more is charged after that, even if the power bank is returned later. Stripe emails you a receipt for each charge.`
      : "We take any extra rent once, when you return the power bank. If it hasn't come back by the cut-off, we take the rent still owed and the non-return fee once, then close the rental. We don't charge every hour, and nothing more is charged after that, even if the power bank is returned later. Stripe emails you a receipt for each charge.",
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
  };
}

module.exports = { cutoffLabel, cutoffLabelAr, publicPricing, consentText, consentTextAr, consentVersion, termsTokens };
