// VAT, utilities and commission. The one pricing function the listing
// calculator, booking quote, checkout, host payout, emails and invoices all
// use -- vencome-client/src/utils/vatPricing.js is the same code, keep the
// two in step so frontend and backend totals match to the penny.
//
// All money is integer pence. A listing's price fields (pricing.hourly,
// .daily, ...) hold the CORE price ex VAT; pricing.vat[unit] holds how the
// host entered it and the VAT/utilities settings for that unit.
//
// Commission is taken from the core price only (VAT and utilities never),
// unless the admin setting says core plus utilities.

const VAT_STATUSES = ["excludes", "includes", "none"];
const DEFAULT_VAT_RATE = 20;

const pence = (value) => Math.round(Number(value) || 0);

// One price as the host entered it -> core (net), VAT and gross, per unit.
function unitPrice({ enteredPence, status, ratePct = DEFAULT_VAT_RATE }) {
  const entered = pence(enteredPence);
  const rate = Number(ratePct) || 0;
  if (status === "includes") {
    const netPence = Math.round((entered * 100) / (100 + rate));
    return { netPence, vatPence: entered - netPence, grossPence: entered };
  }
  if (status === "excludes") {
    const vatPence = Math.round((entered * rate) / 100);
    return { netPence: entered, vatPence, grossPence: entered + vatPence };
  }
  return { netPence: entered, vatPence: 0, grossPence: entered };
}

// A booking's breakdown. corePence: the booking's core price (ex VAT, after
// any discounts); quantity: how many units it covers (hours, days, ...), for
// per-unit utilities; tax: the listing's pricing.vat[unit] (or nothing for a
// listing with no VAT status -- priced exactly as before).
function quote({ corePence, quantity = 1, tax, commissionRate = 0, commissionBase = "core" }) {
  const core = pence(corePence);
  const utilities = tax?.utilities?.amountPence > 0
    ? pence(tax.utilities.amountPence) * (tax.utilities.per === "booking" ? 1 : Math.max(1, Math.ceil(Number(quantity) || 1)))
    : 0;
  const status = VAT_STATUSES.includes(tax?.status) ? tax.status : "none";
  const ratePct = status === "none" ? 0 : Number(tax?.ratePct ?? DEFAULT_VAT_RATE) || 0;
  const vatable = core + (utilities && tax?.utilities?.vatable !== false ? utilities : 0);
  const vatPence = Math.round((vatable * ratePct) / 100);
  const totalPence = core + utilities + vatPence;
  const commissionPence = Math.round(
    (commissionBase === "core_plus_utilities" ? core + utilities : core) * (Number(commissionRate) || 0)
  );
  return {
    corePence: core,
    utilitiesPence: utilities,
    vatStatus: status,
    vatRatePct: ratePct,
    vatPence,
    totalPence,
    commissionPence,
    hostPayoutPence: totalPence - commissionPence,
  };
}

// The pricing.vat entry to save for one unit, from what the host entered.
function buildUnitTax({ enteredPence, status, ratePct, utilities }) {
  const cleanStatus = VAT_STATUSES.includes(status) ? status : "none";
  const rate = cleanStatus === "none" ? 0 : Number(ratePct ?? DEFAULT_VAT_RATE) || 0;
  return {
    status: cleanStatus,
    ratePct: rate,
    enteredPence: pence(enteredPence),
    ...unitPrice({ enteredPence, status: cleanStatus, ratePct: rate }),
    utilities: {
      amountPence: Math.max(0, pence(utilities?.amountPence)),
      per: utilities?.per === "booking" ? "booking" : "unit",
      vatable: utilities?.vatable !== false,
    },
  };
}

// The add-ons a guest ticked, with how many of each they pay for. `chosen` is
// names, or { name, quantity }. A per-booking add-on is bought once; per hour
// or per day, the guest may ask for part of the booking, up to all of it.
function pickExtras(listed, chosen, { checkInDate, checkOutDate, nights }) {
  const wanted = new Map((chosen || []).map((c) => (typeof c === "string" ? [c, undefined] : [c?.name, c?.quantity])));
  const hours = Math.max(1, Math.ceil((checkOutDate - checkInDate) / 36e5));
  const days = Math.max(1, nights || Math.ceil(hours / 24));
  return (listed || [])
    .filter((extra) => wanted.has(extra.name))
    .map((extra) => {
      const per = extra.per || "booking";
      const most = per === "hour" ? hours : per === "day" ? days : 1;
      const asked = Math.floor(Number(wanted.get(extra.name)));
      const quantity = asked >= 1 ? Math.min(asked, most) : most;
      return { name: extra.name, price: extra.price, vatStatus: extra.vatStatus, vatRatePct: extra.vatRatePct, per, quantity };
    });
}

// Add-ons (a listing's extras) each carry their own VAT: { name, price,
// vatStatus, vatRatePct, quantity }, price as the host typed it. Returns pence
// net and VAT, and sets the totals on `breakdown` (a result of quote()): the
// add-ons' VAT joins vatPence, there is no commission on them, and a booking
// without add-ons comes out unchanged.
function addExtras(breakdown, extras) {
  let extrasPence = 0;
  let extrasVatPence = 0;
  for (const extra of extras || []) {
    const { netPence, vatPence } = unitPrice({
      enteredPence: Math.round((Number(extra.price) || 0) * 100) * (extra.quantity || 1),
      status: VAT_STATUSES.includes(extra.vatStatus) ? extra.vatStatus : "none",
      ratePct: extra.vatRatePct ?? DEFAULT_VAT_RATE,
    });
    extrasPence += netPence;
    extrasVatPence += vatPence;
  }
  if (!extrasPence && !extrasVatPence) return breakdown;
  const totalPence = breakdown.totalPence + extrasPence + extrasVatPence;
  return {
    ...breakdown,
    extrasPence,
    extrasVatPence,
    vatPence: breakdown.vatPence + extrasVatPence,
    totalPence,
    hostPayoutPence: totalPence - breakdown.commissionPence,
  };
}

// pricing.vat key for a booking's pricing type (annual has no VAT settings).
const TAX_KEY = { HOURLY: "hourly", HALFDAY: "halfDay", DAILY: "daily", WEEKLY: "weekly", MONTHLY: "monthly" };

module.exports = { addExtras, pickExtras, VAT_STATUSES, DEFAULT_VAT_RATE, unitPrice, quote, buildUnitTax, TAX_KEY };
