// Picking days on a membership. A member picks from the month they are in and
// the next one (each has its own allowance), and may change any day that
// hasn't arrived yet. Days not picked are lost.
const Property = require("../models/Property");
const MembershipDay = require("../models/MembershipDay");
const { addMonths } = require("./membershipBilling");
const { londonDate, nextDate, dayRange } = require("./londonDay");
const { getUnitOccupancy, isFullyBooked, pickAvailableUnit } = require("./unitAvailability");

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const weekdayOf = (key) => WEEKDAY_NAMES[new Date(`${key}T00:00:00Z`).getUTCDay()];

// The month the member is in and the one after: each [from, to) in day keys.
function pickPeriods(membership, now = new Date()) {
  const today = londonDate(now);
  const bounds = (index) => ({
    index,
    from: londonDate(addMonths(membership.startDate, index - 1)),
    to: londonDate(addMonths(membership.startDate, index)),
  });
  let current = 1;
  while (bounds(current).to <= today) current += 1;
  return [bounds(current), bounds(current + 1)];
}

// Why this member can't pick at all right now, or null.
function pickingClosed(membership) {
  if (membership.status !== "active") return "This membership isn't active.";
  if (membership.periods[membership.periods.length - 1]?.status === "failed") {
    return "Your last payment didn't go through. Pay it to pick more days.";
  }
  return null;
}

// The dates a member could be offered in one month.
function datesIn(membership, period, today) {
  const end = membership.endsAt ? londonDate(membership.endsAt) : null;
  const dates = [];
  for (let key = period.from > today ? period.from : today; key < period.to && !(end && key >= end); key = nextDate(key)) {
    if (membership.terms.weekdays.includes(weekdayOf(key))) dates.push(key);
  }
  return dates;
}

// The unit the member would get on this day, or null if there is none.
async function freeUnit(property, key) {
  // A host's own blocks cover their end date too.
  const hostBlocks = (property.blockedDates || []).filter(
    (block) =>
      !["booked", "external"].includes(block.reason) &&
      new Date(block.start).toISOString().slice(0, 10) <= key &&
      key <= new Date(block.end).toISOString().slice(0, 10)
  );
  if (hostBlocks.some((block) => block.unitIndex == null)) return null;
  const { start, end } = dayRange(key);
  const occupancy = await getUnitOccupancy(property, start, end);
  hostBlocks.forEach((block) => occupancy.takenUnits.add(block.unitIndex));
  return isFullyBooked(occupancy, property.unitsCount) ? null : pickAvailableUnit(occupancy, property.unitsCount);
}

const spaceOf = (membership) =>
  Property.findById(membership.property).select("_id unitsCount blockedDates isActive");

const inPeriod = (period) => (day) => day.date >= period.from && day.date < period.to;

async function listDays(membership, now = new Date()) {
  const closed = pickingClosed(membership);
  if (membership.status !== "active") return { closed, periods: [] };
  const today = londonDate(now);
  const property = await spaceOf(membership);
  const mine = await MembershipDay.find({ membership: membership._id }).select("date");
  const periods = await Promise.all(
    pickPeriods(membership, now).map(async (period) => {
      const picked = mine.filter(inPeriod(period)).map((day) => day.date);
      const dates = [...new Set([...picked, ...datesIn(membership, period, today)])].sort();
      const days = await Promise.all(
        dates.map(async (date) => {
          if (picked.includes(date)) return { date, state: "picked", canRemove: date > today };
          const open = !closed && property?.isActive && (await freeUnit(property, date));
          return { date, state: open ? "open" : "taken" };
        })
      );
      return { index: period.index, from: period.from, to: period.to, allowance: membership.terms.daysPerMonth, used: picked.length, days };
    })
  );
  return { closed, periods };
}

// { ok: true } or { status, error }.
async function pickDay(membership, date, now = new Date()) {
  const fail = (status, error) => ({ status, error });
  const closed = pickingClosed(membership);
  if (closed) return fail(400, closed);
  const today = londonDate(now);
  const period = pickPeriods(membership, now).find((p) => datesIn(membership, p, today).includes(date));
  if (!period) return fail(400, "That day can't be picked.");

  const mine = await MembershipDay.find({ membership: membership._id }).select("date");
  if (mine.some((day) => day.date === date)) return { ok: true };
  const full = fail(400, `You've picked all ${membership.terms.daysPerMonth} days for that month.`);
  if (mine.filter(inPeriod(period)).length >= membership.terms.daysPerMonth) return full;

  const property = await spaceOf(membership);
  const unitIndex = property?.isActive ? await freeUnit(property, date) : null;
  if (!unitIndex) return fail(409, "That day is already taken.");
  try {
    await MembershipDay.create({ property: property._id, membership: membership._id, date, unitIndex });
  } catch (err) {
    if (err.code !== 11000) throw err;
    return fail(409, "That day was just taken. Please choose another.");
  }
  // Two picks at once could both pass the count above.
  const after = await MembershipDay.find({ membership: membership._id }).select("date");
  if (after.filter(inPeriod(period)).length > membership.terms.daysPerMonth) {
    await MembershipDay.deleteMany({ membership: membership._id, date });
    return full;
  }
  return { ok: true };
}

async function removeDay(membership, date, now = new Date()) {
  if (date <= londonDate(now)) return { status: 400, error: "A day can only be changed before it arrives." };
  await MembershipDay.deleteMany({ membership: membership._id, date });
  return { ok: true };
}

module.exports = { pickPeriods, listDays, pickDay, removeDay };
