// A host's new manual block can sit over days a member has already picked. The
// block doesn't take the day from the member (they keep it), so the host is
// told which days to sort out with them.
const MembershipDay = require("../models/MembershipDay");
const { londonDate } = require("./londonDay");

const dayOf = (value) => new Date(value).toISOString().slice(0, 10);
const same = (a) => `${dayOf(a.start)}|${dayOf(a.end)}|${a.unitIndex ?? ""}`;

// Upcoming member days under blocks in `after` that weren't in `before`.
// Bookings and calendar-sync blocks don't count: they aren't the host's choice.
async function memberDaysUnderNewBlocks(propertyId, before, after) {
  const had = new Set((before || []).map(same));
  const added = (after || []).filter((b) => !["booked", "external"].includes(b.reason) && !had.has(same(b)));
  if (!added.length) return [];
  const days = await MembershipDay.find({ property: propertyId, date: { $gte: londonDate(new Date()) } }).lean();
  const hit = days.filter((d) =>
    added.some((b) => (b.unitIndex == null || b.unitIndex === d.unitIndex) && dayOf(b.start) <= d.date && d.date <= dayOf(b.end))
  );
  return [...new Set(hit.map((d) => d.date))].sort();
}

module.exports = { memberDaysUnderNewBlocks };
