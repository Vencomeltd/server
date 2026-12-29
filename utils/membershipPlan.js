const { VAT_STATUSES, DEFAULT_VAT_RATE, unitPrice } = require("./vatPricing");

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const poundsToPence = (value) => Math.round(Number(value) * 100);
const whole = (value, min, max) => {
  const n = Number(value);
  return value !== "" && value !== null && Number.isInteger(n) && n >= min && n <= max ? n : null;
};

// Checks what a host entered against their listing. Returns { error } or
// { plan } ready to save.
function parsePlan(input = {}, listing) {
  const enteredPence = poundsToPence(input.monthlyPrice);
  if (!(enteredPence >= 100 && enteredPence <= 10000000)) {
    return { error: "Enter a monthly price between £1 and £100,000." };
  }

  const vatStatus = input.vatStatus || "none";
  if (!VAT_STATUSES.includes(vatStatus)) return { error: "Choose how VAT applies to the price." };
  const vatRatePct = vatStatus === "none" ? 0 : Number(input.vatRatePct ?? DEFAULT_VAT_RATE);
  if (!(vatRatePct >= 0 && vatRatePct <= 100)) return { error: "VAT rate must be between 0 and 100." };

  const weekdays = WEEKDAYS.filter((day) => (input.weekdays || []).includes(day));
  if (!weekdays.length) return { error: "Choose at least one day of the week." };
  const openDays = listing.availability?.openDays || [];
  const closed = openDays.length ? weekdays.filter((day) => !openDays.includes(day)) : [];
  if (closed.length) return { error: `Your listing is closed on ${closed.join(", ")}.` };

  const { openTime, closeTime } = input;
  if (!TIME.test(openTime || "") || !TIME.test(closeTime || "") || closeTime <= openTime) {
    return { error: "Enter a start time and a later end time." };
  }

  // Every month has at least four of each weekday, so this many days can
  // always be honoured.
  const mostDays = weekdays.length * 4;
  const daysPerMonth = whole(input.daysPerMonth, 1, mostDays);
  if (daysPerMonth === null) {
    return { error: `Days per month must be between 1 and ${mostDays} for the weekdays you chose.` };
  }

  // Never sell more member days than the space has in a month.
  const units = Math.max(1, listing.unitsCount || 1);
  const mostPlaces = Math.floor((mostDays * units) / daysPerMonth);
  const places = whole(input.places, 1, mostPlaces);
  if (places === null) {
    return { error: `Member places must be between 1 and ${mostPlaces}, so every member can get their days.` };
  }

  const minimumMonths = whole(input.minimumMonths ?? 1, 1, 24);
  if (minimumMonths === null) return { error: "Minimum months must be between 1 and 24." };

  const depositPence = poundsToPence(input.deposit || 0);
  if (!(depositPence >= 0 && depositPence <= 10000000)) return { error: "Deposit must be £0 or more." };

  return {
    plan: {
      // Pages from before plans had names don't send one: leave it as it is.
      ...(input.name !== undefined && { name: String(input.name || "").trim().slice(0, 60) }),
      active: input.active !== false,
      enteredPence,
      vatStatus,
      vatRatePct,
      daysPerMonth,
      weekdays,
      openTime,
      closeTime,
      places,
      minimumMonths,
      depositPence,
      notes: String(input.notes || "").trim().slice(0, 1000),
    },
  };
}

// The shape the client gets: money in pounds, plus what a member pays a month.
function planView(doc) {
  if (!doc) return null;
  const { netPence, vatPence, grossPence } = unitPrice({
    enteredPence: doc.enteredPence,
    status: doc.vatStatus,
    ratePct: doc.vatRatePct,
  });
  return {
    id: doc._id ? String(doc._id) : undefined,
    name: doc.name || "",
    active: doc.active,
    monthlyPrice: doc.enteredPence / 100,
    vatStatus: doc.vatStatus,
    vatRatePct: doc.vatRatePct,
    monthly: { net: netPence / 100, vat: vatPence / 100, total: grossPence / 100 },
    daysPerMonth: doc.daysPerMonth,
    weekdays: [...doc.weekdays],
    openTime: doc.openTime,
    closeTime: doc.closeTime,
    places: doc.places,
    minimumMonths: doc.minimumMonths,
    deposit: doc.depositPence / 100,
    notes: doc.notes,
  };
}

module.exports = { WEEKDAYS, parsePlan, planView };
