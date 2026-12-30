const ical = require("node-ical");
const Property = require("../models/Property");
const { isLinkBlock } = require("./calendarBlocks");

const DAY = 24 * 60 * 60 * 1000;

const NOT_A_FEED =
  "That link is not a calendar feed. Use the link ending in .ics (in Outlook: Publish a calendar, then copy the ICS link).";

// The busy times in an .ics feed. A repeating event becomes one block per
// occurrence, from yesterday to two years ahead.
function blocksFromIcs(text, now = new Date()) {
  if (!text.includes("BEGIN:VCALENDAR")) throw new Error(NOT_A_FEED);

  const from = new Date(now.getTime() - DAY);
  const to = new Date(now.getTime() + 730 * DAY);

  return Object.values(ical.sync.parseICS(text))
    .filter((event) => event.type === "VEVENT" && event.start)
    .flatMap((event) =>
      event.rrule
        ? ical.expandRecurringEvent(event, { from, to, expandOngoing: true })
        : [{ start: event.start, end: event.end, event }]
    )
    .filter(({ end, event }) => end && event.status !== "CANCELLED" && event.transparency !== "TRANSPARENT")
    .map(({ start, end, event }) => ({
      start,
      end,
      reason: "external",
      externalEventId: event.uid,
    }));
}

// Apple hands out shared calendars as webcal:// links, which are https feeds.
const feedUrl = (url) => String(url || "").trim().replace(/^webcal:\/\//i, "https://");

// One-way sync: pulls events from a host's external calendar (Google Calendar,
// Outlook, Apple iCal, Calendly, Cal.com — anything that exposes an .ics feed)
// and blocks those dates on the VenCome listing. Safe to run repeatedly:
// existing externally-synced blocks are replaced rather than duplicated.
async function syncExternalCalendar(propertyId) {
  const property = await Property.findById(propertyId);
  if (!property || !property.icalUrl) return { synced: 0 };

  try {
    const response = await fetch(feedUrl(property.icalUrl), { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`The calendar link answered with error ${response.status}`);
    const externalBlocks = blocksFromIcs(await response.text());

    // Drop old externally-synced blocks and replace with the fresh set —
    // keeps the list accurate if events were moved/deleted on the source calendar.
    property.blockedDates = [
      ...property.blockedDates.filter((b) => !isLinkBlock(b)),
      ...externalBlocks,
    ];
    property.icalLastSyncedAt = new Date();
    property.icalLastSyncError = undefined;
    await property.save();

    return { synced: externalBlocks.length };
  } catch (err) {
    property.icalLastSyncError = err.message;
    await property.save().catch(() => {});
    throw err;
  }
}

module.exports = syncExternalCalendar;
module.exports.blocksFromIcs = blocksFromIcs;
module.exports.NOT_A_FEED = NOT_A_FEED;
module.exports.feedUrl = feedUrl;
