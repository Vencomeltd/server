// Run with: node --test test/siteEvents.test.js
// Search and drop-off tracking. DB calls are stubbed; nothing is synthetic-listing specific.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const SiteEvent = require("../models/SiteEvent");
const Booking = require("../models/Booking");

let created = [];
SiteEvent.create = async (doc) => { created.push(doc); };
test.beforeEach(() => { created = []; });

const app = express();
app.use(express.json());
app.use("/track-event", require("../routes/siteEvents"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((r) => server.on("listening", r));
test.after(() => server.close());
const post = async (body) => {
  await ready;
  return fetch(`http://127.0.0.1:${server.address().port}/track-event`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
};

test("a search is stored with its terms and result count", async () => {
  const res = await post({ type: "search", sessionId: "s1", q: "  Croydon  ", category: "Therapy", results: 0 });
  assert.equal(res.status, 204);
  assert.deepEqual(created[0], { type: "search", sessionId: "s1", q: "croydon", category: "Therapy", subcategory: "", results: 0 });
});

test("unknown event types and missing sessions are ignored, never an error", async () => {
  assert.equal((await post({ type: "other", sessionId: "s1" })).status, 204);
  assert.equal((await post({ type: "search" })).status, 204);
  assert.equal(created.length, 0);
});

test("a listing view keeps only a real listing id", async () => {
  await post({ type: "listing_view", sessionId: "s1", propertyId: "not-an-id" });
  await post({ type: "listing_view", sessionId: "s1", propertyId: "64b0000000000000000000a1" });
  assert.equal(created[0].property, undefined);
  assert.equal(created[1].property, "64b0000000000000000000a1");
});

test("the report counts visitors per step and lists searches with no results", async () => {
  SiteEvent.aggregate = async (pipeline) => {
    const zero = pipeline[0].$match.results === 0;
    return [{ _id: { q: "croydon", category: "", subcategory: "" }, count: zero ? 3 : 9, lastResults: zero ? 0 : 4 }];
  };
  SiteEvent.distinct = async (_f, filter) => (filter.type === "search" ? ["a", "b", "c"] : filter.type === "listing_view" ? ["a", "b"] : ["a"]);
  Booking.countDocuments = async (filter) => (filter.isPaid ? 1 : 2);
  const report = await require("../routes/siteEvents").searchReport(30);
  assert.deepEqual(report.funnel.map((s) => s.count), [3, 2, 1, 2, 1]);
  assert.equal(report.searchesWithNoResults[0].count, 3);
  assert.equal(report.topSearches[0].q, "croydon");
});
