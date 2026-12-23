// Run with: node --test test/listingCategories.test.js
// A published listing's categories can be changed from the edit route. DB
// calls are stubbed and the listing is synthetic.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const authId = require.resolve("../middleware/auth");
const auth = (req, _res, next) => {
  req.user = { id: "64b0000000000000000000a2" };
  next();
};
auth.blockDuringImpersonation = (_req, _res, next) => next();
require.cache[authId] = { id: authId, filename: authId, loaded: true, exports: auth };
const { client } = require("../utils/redisClient");
client.del = async () => {};

const Property = require("../models/Property");
const Category = require("../models/Category");
Property.exists = async () => null; // the listing has no slug yet

const FIRST = "64b0000000000000000000c1";
const SECOND = "64b0000000000000000000c2";
const UNKNOWN = "64b0000000000000000000c9";
Category.countDocuments = async ({ _id }) => _id.$in.filter((id) => [FIRST, SECOND].includes(id)).length;

const app = express();
app.use(express.json());
app.use("/properties", require("../routes/properties"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((resolve) => server.on("listening", resolve));
test.after(() => server.close());

const update = async (body) => {
  const doc = {
    _id: "64b0000000000000000000a1",
    title: "Synthetic studio",
    host: "64b0000000000000000000a2",
    category: FIRST,
    categories: [FIRST],
    location: {},
    coordinates: { latitude: 51.5, longitude: -0.1 },
    pricing: {},
    save: async () => doc,
  };
  Property.findById = async () => doc;
  await ready;
  const res = await fetch(`http://127.0.0.1:${server.address().port}/properties/${doc._id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, doc };
};

test("saves every category and makes the first the main one", async () => {
  const { status, doc } = await update({ categories: JSON.stringify([SECOND, FIRST, SECOND]) });
  assert.equal(status, 200);
  assert.deepEqual(doc.categories, [SECOND, FIRST]);
  assert.equal(doc.category, SECOND);
});

test("leaves categories alone when not sent", async () => {
  const { status, doc } = await update({ title: "Renamed" });
  assert.equal(status, 200);
  assert.deepEqual(doc.categories, [FIRST]);
});

test("rejects empty, malformed and unknown categories", async () => {
  for (const categories of ["[]", "not json", JSON.stringify(["abc"]), JSON.stringify([FIRST, UNKNOWN])]) {
    const { status, doc } = await update({ categories });
    assert.equal(status, 400, categories);
    assert.deepEqual(doc.categories, [FIRST]);
  }
});

// Listings made before multiple categories have only `category`, with empty
// category and subcategory lists. Uses the real model so its rules apply.
test("an older listing takes more categories and several subcategories", async () => {
  const doc = new Property({
    title: "Synthetic studio", description: "Synthetic", host: "64b0000000000000000000a2", slug: "synthetic-studio",
    category: FIRST, location: { address: "1 Synthetic Street", city: "Testville", country: "United Kingdom" },
    coordinates: { latitude: 51.5, longitude: -0.1 }, pricing: { hourly: 75 },
  });
  doc.save = async () => { await doc.validate(); return doc; };
  Property.findById = async () => doc;
  await ready;
  const put = (body) => fetch(`http://127.0.0.1:${server.address().port}/properties/${doc._id}`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });

  let res = await put({
    categories: JSON.stringify([FIRST, SECOND]),
    subcategories: JSON.stringify(["Photography Studio", " YouTube/Video Studio ", "Photography Studio", ""]),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(doc.categories.map(String), [FIRST, SECOND]);
  assert.deepEqual([...doc.subcategories], ["Photography Studio", "YouTube/Video Studio"]);
  assert.equal(doc.subcategory, "Photography Studio");

  res = await put({ title: "Renamed" });
  assert.deepEqual([...doc.subcategories], ["Photography Studio", "YouTube/Video Studio"]);

  res = await put({ subcategories: "[]" });
  assert.deepEqual([...doc.subcategories], []);
  assert.equal(doc.subcategory, "");

  res = await put({ subcategories: "not json" });
  assert.equal(res.status, 400);
});

// The edit screen sends only some booking and availability settings.
test("an edit keeps the settings the screen does not send", async () => {
  const doc = new Property({
    title: "Synthetic studio", description: "Synthetic", host: "64b0000000000000000000a2", slug: "synthetic-studio",
    category: FIRST, location: { address: "1 Synthetic Street", city: "Testville", country: "United Kingdom" },
    coordinates: { latitude: 51.5, longitude: -0.1 }, pricing: { hourly: 75 },
    bookingSettings: { approveAllBookings: true, approveFirstFive: false, refundPolicy: "strict", bufferBefore: 15 },
    availability: { maxAdvance: "3 months", weekendAvailable: false, sameDayCutoff: "12:00", openTime: "09:00" },
  });
  doc.save = async () => { await doc.validate(); return doc; };
  Property.findById = async () => doc;
  await ready;
  const res = await fetch(`http://127.0.0.1:${server.address().port}/properties/${doc._id}`, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      bookingSettings: JSON.stringify({ instantBook: true, bufferBefore: 30, bufferAfter: 30, singleDayOnly: false }),
      availability: JSON.stringify({ openDays: ["Monday"], openTime: "10:00" }),
    }),
  });
  assert.equal(res.status, 200);
  const { bookingSettings, availability } = doc.toObject();
  assert.equal(bookingSettings.refundPolicy, "strict");
  assert.equal(bookingSettings.approveAllBookings, true);
  assert.equal(bookingSettings.approveFirstFive, false);
  assert.equal(bookingSettings.instantBook, true);
  assert.equal(bookingSettings.bufferBefore, 30);
  assert.equal(availability.maxAdvance, "3 months");
  assert.equal(availability.weekendAvailable, false);
  assert.equal(availability.sameDayCutoff, "12:00");
  assert.equal(availability.openTime, "10:00");
});
