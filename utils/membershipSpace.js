// How many more members a listing can take. Its memberships share the space's
// days, so a place is only free when every member can still get their days.
const { WEEKDAYS } = require("./membershipPlan");

const PER_MONTH = 4; // every month has at least four of each weekday

const bits = (days) => days.reduce((mask, day) => mask | (1 << WEEKDAYS.indexOf(day)), 0);
const size = (mask) => WEEKDAYS.filter((_, i) => mask & (1 << i)).length;

// The days this member can only take inside `set`: what is left after four of
// each of their weekdays outside it.
const needs = ({ daysPerMonth, weekdays }, set) =>
  Math.max(0, daysPerMonth - PER_MONTH * size(bits(weekdays) & ~set));

// How many more members on `plan` fit beside `members` (each with daysPerMonth
// and weekdays). Checking every set of weekdays makes this exact (max-flow min-cut).
function roomFor(plan, members, units) {
  let room = Infinity;
  for (let set = 1; set < 1 << WEEKDAYS.length; set += 1) {
    const need = needs(plan, set);
    if (!need) continue;
    const used = members.reduce((sum, member) => sum + needs(member, set), 0);
    room = Math.min(room, Math.floor((PER_MONTH * size(set) * Math.max(1, units || 1) - used) / need));
  }
  return Math.max(0, room);
}

// The plan a membership is on. Ones from before a listing could have several
// don't say: they are on its first plan.
const planIdOf = (membership, plans) => String(membership.plan || plans[0]?._id || "");

// Places left on `plan`, given all the listing's plans (oldest first) and
// everyone holding a place on any of them.
function placesLeft(plan, { plans, holders, units }) {
  const own = holders.filter((holder) => planIdOf(holder, plans) === String(plan._id)).length;
  return Math.max(0, Math.min(plan.places - own, roomFor(plan, holders.map((holder) => holder.terms), units)));
}

module.exports = { roomFor, planIdOf, placesLeft };
