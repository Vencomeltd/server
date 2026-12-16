// Calendar days as people in the UK see them ("YYYY-MM-DD"), and the instants
// each one runs between, so a day is right in summer time too.
const HOUR_MS = 60 * 60 * 1000;
const dateFormat = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" });
const hourFormat = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", hourCycle: "h23" });

const londonDate = (date) => dateFormat.format(new Date(date));

const nextDate = (key) => new Date(Date.parse(`${key}T00:00:00Z`) + 24 * HOUR_MS).toISOString().slice(0, 10);

// Clocks change at 01:00 UTC, so the offset at 00:00 UTC is the one in force
// at London midnight.
const londonMidnight = (key) => {
  const utc = new Date(`${key}T00:00:00Z`);
  return new Date(utc.getTime() - Number(hourFormat.format(utc)) * HOUR_MS);
};

const dayRange = (key) => ({ start: londonMidnight(key), end: londonMidnight(nextDate(key)) });

module.exports = { londonDate, nextDate, dayRange };
