const test = require("node:test");
const assert = require("node:assert");
const { blocksFromIcs, NOT_A_FEED } = require("../utils/syncIcal");
const Property = require("../models/Property");

const now = new Date("2027-01-01T00:00:00Z");
const feed = (...events) =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", ...events.flat(), "END:VCALENDAR"].join("\r\n");
const event = (uid, ...lines) => ["BEGIN:VEVENT", `UID:${uid}`, ...lines, "END:VEVENT"];

test("a web page is reported as not a calendar feed", () => {
  assert.throws(() => blocksFromIcs("<!DOCTYPE html><html></html>", now), { message: NOT_A_FEED });
});

test("a repeating event blocks every occurrence, not just the first", () => {
  const blocks = blocksFromIcs(
    feed(event("weekly", "DTSTART:20261201T100000Z", "DTEND:20261201T110000Z", "RRULE:FREQ=WEEKLY;COUNT=8")),
    now
  );
  assert.deepEqual(
    blocks.map((b) => b.start.toISOString().slice(0, 10)),
    ["2027-01-05", "2027-01-12", "2027-01-19"]
  );
});

test("cancelled and free events do not block", () => {
  const times = ["DTSTART:20270105T100000Z", "DTEND:20270105T110000Z"];
  const blocks = blocksFromIcs(
    feed(event("busy", ...times), event("off", ...times, "STATUS:CANCELLED"), event("free", ...times, "TRANSP:TRANSPARENT")),
    now
  );
  assert.deepEqual(blocks.map((b) => b.externalEventId), ["busy"]);
});

test("the calendar link is left out of a listing's JSON", () => {
  const property = new Property({ title: "Synthetic room", icalUrl: "https://example.test/cal.ics" });
  assert.equal(property.toJSON().icalUrl, undefined);
  assert.equal(property.icalUrl, "https://example.test/cal.ics");
});
