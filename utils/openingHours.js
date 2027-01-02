// When an hourly booking may run. A day can have several blocks of opening
// hours (say 08:00-20:00 and 20:00-24:00). "Same hours every day" keeps the
// first in openTime/closeTime and the rest in extraBlocks; "different hours per
// day" keeps one dayHours entry per block. With availability.fixedSlots on, the
// blocks are the slots themselves: a guest books one of them exactly.
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// "00:00" as a closing time means midnight at the end of the day.
const minutes = (time) => {
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
};
const closingMinutes = (time) => minutes(time) || 24 * 60;

// The day's blocks in minutes after midnight, earliest first; null when the day
// is open 24 hours or the host set no hours (nothing to check).
function dayBlocks(weekday, availability) {
  if (!availability) return null;
  let entries;
  if (availability.hoursMode === "custom") {
    entries = (availability.dayHours || []).filter((d) => d.day === DAY_NAMES[weekday]);
  } else {
    entries = availability.is24Hours ? [{ is24Hours: true }] : [availability, ...(availability.extraBlocks || [])];
  }
  if (entries.some((e) => e.is24Hours)) return null;
  const blocks = entries
    .filter((e) => e.openTime && e.closeTime)
    .map((e) => ({ open: minutes(e.openTime), close: closingMinutes(e.closeTime), openTime: e.openTime, closeTime: e.closeTime }))
    .sort((a, b) => a.open - b.open);
  return blocks.length ? blocks : null;
}

// Why a booking from `start` minutes, `length` minutes long, isn't allowed on
// that weekday, or "" when it is. `fixed` applies the fixed-slot rule.
function hoursProblem({ weekday, start, length, availability, fixed }) {
  const blocks = dayBlocks(weekday, availability);
  if (!blocks) return "";
  const end = start + length;
  const list = blocks.map((b) => `${b.openTime} to ${b.closeTime}`).join(", ");
  if (fixed && availability.fixedSlots) {
    return blocks.some((b) => b.open === start && b.close === end) ? "" : `Please choose one of the time slots: ${list}`;
  }
  return blocks.some((b) => start >= b.open && end <= b.close) ? "" : `This space is only available between ${list}`;
}

module.exports = { dayBlocks, hoursProblem };
