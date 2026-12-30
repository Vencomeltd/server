// Each provider's reply is faked; nothing leaves the machine.
const test = require("node:test");
const assert = require("node:assert/strict");
const { OAuth2Client } = require("google-auth-library");

const reply = (body) => ({ ok: true, json: async () => body });
const fakeFetch = (t, answer) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    calls.push({ url: String(url), headers: options.headers || {} });
    return reply(answer(String(url)));
  });
  return calls;
};
const times = { start_time: "2027-01-05T10:00:00Z", end_time: "2027-01-05T11:00:00Z" };

test("Google: all-day events block, every page is read, free events do not", async (t) => {
  t.mock.method(OAuth2Client.prototype, "refreshAccessToken", async () => ({ credentials: { access_token: "a" } }));
  const day = { start: { date: "2027-01-05" }, end: { date: "2027-01-06" } };
  fakeFetch(t, (url) =>
    url.includes("pageToken=2")
      ? { items: [{ id: "second-page", ...day }] }
      : { items: [{ id: "all-day", ...day }, { id: "free", transparency: "transparent", ...day }], nextPageToken: "2" }
  );
  const events = await require("../utils/googleCalendar").listEvents("r");
  assert.deepEqual(events.map((e) => e.id), ["all-day", "second-page"]);
});

test("Outlook: keeps the new token, reads every page, times are UTC", async (t) => {
  const when = { start: { dateTime: "2027-01-05T10:00:00.0000000" }, end: { dateTime: "2027-01-05T11:00:00.0000000" } };
  fakeFetch(t, (url) => {
    if (url.includes("/token")) return { access_token: "a", refresh_token: "next" };
    if (url.includes("page2")) return { value: [{ id: "two", ...when }] };
    return { value: [{ id: "one", ...when }, { id: "free", showAs: "free", ...when }], "@odata.nextLink": "https://graph.test/page2" };
  });
  const saved = [];
  const events = await require("../utils/outlookCalendar").listEvents("old", (token) => saved.push(token));
  assert.deepEqual(saved, ["next"]);
  assert.deepEqual(events.map((e) => e.id), ["one", "two"]);
  assert.equal(events[0].start, "2027-01-05T10:00:00.0000000Z");
});

test("Calendly: keeps the single-use token and reads every page", async (t) => {
  fakeFetch(t, (url) => {
    if (url.includes("/oauth/token")) return { access_token: "a", refresh_token: "next" };
    if (url.includes("/users/me")) return { resource: { uri: "https://api.calendly.com/users/u" } };
    if (url.includes("page2")) return { collection: [{ uri: "x/two", ...times }] };
    return { collection: [{ uri: "x/one", ...times }], pagination: { next_page: "https://api.calendly.com/page2" } };
  });
  const saved = [];
  const events = await require("../utils/calendlyCalendar").listEvents("old", (token) => saved.push(token));
  assert.deepEqual(saved, ["next"]);
  assert.deepEqual(events.map((e) => e.id), ["one", "two"]);
});

test("Cal.com: uses API v2 with the key in the header", async (t) => {
  const booking = (uid) => ({ uid, start: times.start_time, end: times.end_time });
  const calls = fakeFetch(t, (url) =>
    url.includes("cursor=n")
      ? { data: [booking("two")], pagination: { hasMore: false, nextCursor: null } }
      : { data: [booking("one")], pagination: { hasMore: true, nextCursor: "n" } }
  );
  const bookings = await require("../utils/calcomCalendar").listBookings("cal_key");
  assert.deepEqual(bookings.map((b) => b.id), ["one", "two"]);
  assert.ok(calls.every((c) => c.url.startsWith("https://api.cal.com/v2/") && !c.url.includes("cal_key")));
  assert.equal(calls[0].headers.Authorization, "Bearer cal_key");
});

test("a calendar link sync leaves connected accounts' blocks alone", () => {
  const { isLinkBlock } = require("../utils/calendarBlocks");
  assert.equal(isLinkBlock({ reason: "external", externalEventId: "outlook:1" }), false);
  assert.equal(isLinkBlock({ reason: "external", externalEventId: "uid@example.test" }), true);
  assert.equal(isLinkBlock({ reason: "personal" }), false);
});
