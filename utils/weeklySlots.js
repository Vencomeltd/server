// Weekly performance slots, e.g. "Early 19:00-20:00, Tuesday to Sunday,
// £1050 a week". The guest books whole weeks of one slot: one booking per
// date and time, paid together as a series.
//
// pricing.weeklySlots = { days: [0-6, Sunday = 0], slots: [{ name, times:
// [{ start, end }] (two for a double slot), enteredPence, price }] }.
// `enteredPence` is what the host typed; `price` is per week, ex VAT. Slots
// carry their own VAT setting (vatStatus, vatRatePct).
const { DEFAULT_VAT_RATE, VAT_STATUSES } = require("./vatPricing");
const { nextDate } = require("./londonDay");

const MAX_SLOTS = 8;
const MAX_TIMES = 3;
const MAX_WEEKS = 12;
const MAX_NAME = 40;

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
// Monday first, so "Tuesday to Sunday" starts on the Tuesday.
const weekOrder = (day) => (day + 6) % 7;

const plain = (value) => (value?.toObject ? value.toObject() : value);

const includedVatPct = (config) => (config.vatStatus === "includes" ? Number(config.vatRatePct) || 0 : 0);
const netPence = (pence, vatPct) => Math.round((pence * 100) / (100 + vatPct));

// Checks and tidies pricing.weeklySlots in place. A form that doesn't send it
// keeps what was saved; an empty list removes it. Returns an error or null.
function applyWeeklySlots(pricing, existing) {
  if (!pricing) return null;
  const saved = plain(existing) || {};
  if (pricing.weeklySlots === undefined) {
    if (saved.weeklySlots?.slots?.length) pricing.weeklySlots = saved.weeklySlots;
    return null;
  }
  const { days, slots } = pricing.weeklySlots || {};
  if (!Array.isArray(slots) || !slots.length) {
    pricing.weeklySlots = undefined;
    return null;
  }
  if (slots.length > MAX_SLOTS) return `A listing can have at most ${MAX_SLOTS} weekly slots`;
  const weekDays = [...new Set((Array.isArray(days) ? days : []).map(Number))];
  if (!weekDays.length || weekDays.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
    return "Choose the days your weekly slots run";
  }
  const { vatStatus: rawStatus, vatRatePct: rawRate } = pricing.weeklySlots;
  const vatStatus = VAT_STATUSES.includes(rawStatus) ? rawStatus : "none";
  const vatRatePct = vatStatus === "none" ? 0 : Number(rawRate ?? DEFAULT_VAT_RATE);
  if (!(vatRatePct >= 0 && vatRatePct <= 100)) return "Check the VAT rate for your weekly slots";

  const names = new Set();
  const clean = [];
  for (const slot of slots) {
    const name = typeof slot?.name === "string" ? slot.name.trim() : "";
    if (!name || name.length > MAX_NAME) return `Each weekly slot needs a name of up to ${MAX_NAME} characters`;
    if (names.has(name.toLowerCase())) return `"${name}" is listed twice in your weekly slots`;
    names.add(name.toLowerCase());
    const times = (Array.isArray(slot.times) ? slot.times : [])
      .map(({ start, end } = {}) => ({ start, end }))
      .sort((a, b) => String(a.start).localeCompare(String(b.start)));
    if (!times.length || times.length > MAX_TIMES || times.some((t) => !TIME.test(t.start) || !TIME.test(t.end) || t.start >= t.end)) {
      return `Check the times for "${name}": each needs an end after its start`;
    }
    if (times.some((t, i) => i && t.start < times[i - 1].end)) return `The times for "${name}" overlap`;
    const enteredPence = Math.round(Number(slot.enteredPence));
    if (!(enteredPence >= 100)) return `Enter a weekly price for "${name}"`;
    clean.push({ name, times, enteredPence, price: netPence(enteredPence, includedVatPct({ vatStatus, vatRatePct })) / 100 });
  }
  pricing.weeklySlots = { days: weekDays.sort((a, b) => weekOrder(a) - weekOrder(b)), slots: clean, vatStatus, vatRatePct };
  return null;
}

// A UK wall-clock time as an instant. Clocks change at 01:00 UTC, before any
// bookable time on the day, so the offset at the guess is the right one.
const hourMinute = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hourCycle: "h23", hour: "2-digit", minute: "2-digit" });
const ukInstant = (ymd, time) => {
  const guess = new Date(`${ymd}T${time}:00Z`);
  const [h, m] = hourMinute.format(guess).split(":").map(Number);
  const offset = (h * 60 + m - guess.getUTCHours() * 60 - guess.getUTCMinutes() + 1440) % 1440;
  return new Date(guess.getTime() - offset * 60000);
};

const weekdayOf = (ymd) => new Date(`${ymd}T12:00:00Z`).getUTCDay();

// Every booking `weeks` weeks of the named slot make, starting on `startDate`
// ("YYYY-MM-DD", the first day of the run). The week's price is split across
// its dates to the penny. Returns { ranges, prices } or { error }.
function slotBookings(pricing, { slot: slotName, startDate, weeks }) {
  const config = plain(pricing?.weeklySlots);
  const slot = config?.slots?.find((s) => s.name === slotName);
  if (!slot) return { error: "This space no longer offers that weekly slot. Please refresh the page and choose again." };
  const count = Number(weeks);
  if (!Number.isInteger(count) || count < 1 || count > MAX_WEEKS) return { error: `Choose from 1 to ${MAX_WEEKS} weeks` };
  if (typeof startDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(startDate) || Number.isNaN(Date.parse(startDate))) {
    return { error: "Choose a start date" };
  }
  if (weekdayOf(startDate) !== config.days[0]) return { error: "That week starts on a different day" };

  const perWeek = config.days.length * slot.times.length;
  // Split what the host typed, so a price that includes VAT adds back up to it.
  const weekPence = slot.enteredPence;
  const vatPct = includedVatPct(config);
  const share = Math.floor(weekPence / perWeek);
  const ranges = [];
  const prices = [];
  let date = startDate;
  for (let day = 0; day < count * 7; day += 1, date = nextDate(date)) {
    if (!config.days.includes(weekdayOf(date))) continue;
    for (const time of slot.times) {
      const first = prices.length % perWeek === 0;
      prices.push(netPence(first ? weekPence - share * (perWeek - 1) : share, vatPct) / 100);
      ranges.push({ checkIn: ukInstant(date, time.start), checkOut: ukInstant(date, time.end) });
    }
  }
  return { ranges, prices, tax: { status: config.vatStatus || "none", ratePct: config.vatRatePct || 0 } };
}

module.exports = { applyWeeklySlots, slotBookings, MAX_WEEKS };
