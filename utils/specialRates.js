// Checks and tidies the optional rates a host can set on top of the base
// prices: day-of-week rates (separate lists for hourly and daily), hourly rates
// per activity (filming, rehearsal...) and a half day with no fixed start time.
//
// `enteredPence` is what the host typed; the stored `rate` is the core price ex
// VAT, worked out with the same VAT setting as the base price it varies.
const { DEFAULT_VAT_RATE } = require("./vatPricing");

const MAX_ACTIVITIES = 10;
const MAX_ACTIVITY_NAME = 40;
const MIN_BLOCK_HOURS = 1;
const MAX_BLOCK_HOURS = 12;
const DEFAULT_BLOCK_HOURS = 4;

const plain = (value) => (value?.toObject ? value.toObject() : value);
const positive = (value) => Number.isFinite(Number(value)) && Number(value) > 0;

// Kept to a fraction of a penny: rounding each hour's ex-VAT price first would
// make 2 hours at £80 including VAT come to £160.01.
const coreRate = (enteredPence, tax) => {
  const vatPct = tax?.status === "includes" ? Number(tax.ratePct ?? DEFAULT_VAT_RATE) || 0 : 0;
  return Math.round((Number(enteredPence) * 1e4 * 100) / (100 + vatPct)) / 1e6;
};

function dayRates(list, tax) {
  if (!Array.isArray(list)) return { error: "Day prices must be a list" };
  const byDay = new Map();
  for (const entry of list) {
    const day = Number(entry?.day);
    // Older forms send the rate only: keep it exactly as before.
    const entered = entry?.enteredPence === undefined || entry.enteredPence === null ? null : Number(entry.enteredPence);
    const rate = entered === null ? Number(entry?.rate) : entered;
    if (!Number.isInteger(day) || day < 0 || day > 6 || !Number.isFinite(rate) || rate < 0) {
      return { error: "Each day price needs a day and a price of 0 or more" };
    }
    byDay.set(day, entered === null ? { day, rate } : { day, rate: coreRate(entered, tax), enteredPence: Math.round(entered) });
  }
  return { value: [...byDay.values()] };
}

function activityRates(list, tax) {
  if (!Array.isArray(list)) return { error: "Activity prices must be a list" };
  if (list.length > MAX_ACTIVITIES) return { error: `A listing can have at most ${MAX_ACTIVITIES} activity prices` };
  const names = new Set();
  const value = [];
  for (const entry of list) {
    const name = typeof entry?.name === "string" ? entry.name.trim() : "";
    if (!name || name.length > MAX_ACTIVITY_NAME) return { error: `Each activity needs a name of up to ${MAX_ACTIVITY_NAME} characters` };
    if (names.has(name.toLowerCase())) return { error: `"${name}" is listed twice in your activity prices` };
    names.add(name.toLowerCase());
    if (!positive(entry.enteredPence)) return { error: `Enter an hourly price for "${name}"` };
    const clean = { name, enteredPence: Math.round(entry.enteredPence), rate: coreRate(entry.enteredPence, tax) };
    if (entry.weekendEnteredPence) {
      if (!positive(entry.weekendEnteredPence)) return { error: `Check the weekend price for "${name}"` };
      clean.weekendEnteredPence = Math.round(entry.weekendEnteredPence);
      clean.weekendRate = coreRate(entry.weekendEnteredPence, tax);
    }
    value.push(clean);
  }
  return { value };
}

// Updates `pricing` in place; call it after the VAT settings are applied.
// `existing` is the listing's saved pricing: a rate the form doesn't mention (an
// older page still open in a browser) is kept, not wiped. Returns an error
// message, or null.
function applySpecialRates(pricing, existing) {
  if (!pricing) return null;
  const saved = plain(existing) || {};

  for (const key of ["hourlyDayPricing", "activityRates"]) {
    if (pricing[key] === undefined && saved[key]) pricing[key] = saved[key];
  }
  if (pricing.hourlyDayPricing) {
    const { error, value } = dayRates(pricing.hourlyDayPricing, pricing.vat?.hourly);
    if (error) return error;
    pricing.hourlyDayPricing = value;
  }
  if (pricing.customDayPricing) {
    const { error, value } = dayRates(pricing.customDayPricing, pricing.vat?.daily);
    if (error) return error;
    pricing.customDayPricing = value;
  }
  if (pricing.activityRates) {
    const { error, value } = activityRates(pricing.activityRates, pricing.vat?.hourly);
    if (error) return error;
    pricing.activityRates = value;
  }

  if (Number(pricing.halfDay) > 0) {
    if (pricing.halfDayMode === undefined) {
      pricing.halfDayMode = saved.halfDayMode;
      pricing.halfDayLength = saved.halfDayLength;
    }
    if (pricing.halfDayMode === "flexible") {
      const hours = Number(pricing.halfDayLength ?? DEFAULT_BLOCK_HOURS);
      if (!Number.isInteger(hours) || hours < MIN_BLOCK_HOURS || hours > MAX_BLOCK_HOURS) {
        return `The half day must be a whole number of hours from ${MIN_BLOCK_HOURS} to ${MAX_BLOCK_HOURS}`;
      }
      pricing.halfDayLength = hours;
    } else {
      pricing.halfDayMode = "slots";
      delete pricing.halfDayLength;
    }
  }
  return null;
}

module.exports = { applySpecialRates, DEFAULT_BLOCK_HOURS };
