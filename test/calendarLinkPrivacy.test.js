// The ways a listing reaches the public without going through its own toJSON.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const stub = (id, exports) => {
  const resolved = require.resolve(id);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
stub("../utils/landing", { loadLandingIndex: async () => ({}), resolveLandingPath: () => ({}) });
stub("../utils/landing/response", { buildLandingResponse: () => ({ status: 200, listingIds: [], body: {} }) });

const Property = require("../models/Property");

test("landing pages do not ask the database for the calendar link", async (t) => {
  let selected;
  const query = { populate: () => query, select: (fields) => { selected = fields; return query; }, lean: async () => [] };
  t.mock.method(Property, "find", () => query);
  t.mock.method(Property, "distinct", async () => []);
  t.mock.method(Property, "exists", async () => null);

  const app = express();
  app.use(require("../routes/landing"));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  t.after(() => server.close());

  const res = await fetch(`http://127.0.0.1:${server.address().port}/?path=/uk`);
  assert.equal(res.status, 200, await res.text());
  assert.match(selected, /-icalUrl/);
  assert.match(selected, /-icalLastSyncError/);
  assert.match(selected, /-leaseAgreement/);
});

test("a building's card does not carry its calendar link", async (t) => {
  const units = { select: () => units, lean: async () => [] };
  t.mock.method(Property, "find", () => units);
  const { attachBuildingStats } = require("../utils/buildingListings");

  const building = new Property({ title: "Synthetic Tower", listingType: "building", icalUrl: "https://example.test/private.ics" });
  const [card] = await attachBuildingStats([building]);
  assert.equal(card.icalUrl, undefined);
  assert.equal(card.title, "Synthetic Tower");
});
