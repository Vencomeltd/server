// Run with: node --test test/weeklySlots.test.js
// Weekly performance slots: saved from the listing editor, then booked and
// priced in whole weeks. DB calls are stubbed
// and every listing is synthetic.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const express = require("express");

const stub = (relPath, exports) => {
  const resolved = require.resolve(path.join(__dirname, relPath));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
const auth = (req, _res, next) => { req.user = { id: "64b0000000000000000000a2" }; next(); };
auth.blockDuringImpersonation = (_req, _res, next) => next();
stub("../middleware/auth", auth);
stub("../utils/commission", { resolveCommissionRate: async () => 0.1 });
stub("../utils/sendEmail", async () => {});
require("../models/PlatformSettings").getSettings = async () => ({ commissionBase: "core" });
const { client } = require("../utils/redisClient");
client.del = async () => {};

const Booking = require("../models/Booking");
const Property = require("../models/Property");
require("../models/MembershipDay").find = () => ({ select: async () => [] });

let property;
let saved = [];
Property.exists = async () => null;
Property.findOne = () => ({ populate: async () => property });
Property.findById = () => Object.assign(Promise.resolve(property), { select: async () => property });
Property.prototype.save = async function () { await this.validate(); return this; };
Booking.find = () => ({ select: async () => [] });
Booking.deleteMany = async () => {};
Booking.updateMany = async () => {};
Booking.prototype.save = async function () { await this.validate(); saved.push(this); return this; };
Booking.prototype.populate = async function () { return this; };

const app = express();
app.use(express.json());
app.use("/bookings", require("../routes/bookings"));
app.use("/properties", require("../routes/properties"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((resolve) => server.on("listening", resolve));
test.after(() => server.close());

const listing = (pricing, extra = {}) => new Property({
  _id: "64b0000000000000000000a1", title: "Synthetic studio", description: "A studio", slug: "synthetic-studio",
  location: { address: "1 Test St", city: "London", country: "United Kingdom" },
  coordinates: { latitude: 51.5, longitude: -0.1 },
  host: "64b0000000000000000000a2", pricing, ...extra,
});
test.beforeEach(() => { saved = []; });

const send = async (method, route, body) => {
  await ready;
  const res = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};
const save = (pricing) => send("PUT", `/properties/${property._id}`, { pricing: JSON.stringify(pricing) });
const book = (checkIn, checkOut, extra) => send("POST", "/bookings", { propertyId: property._id, checkIn, checkOut, pricingUnit: "hour", ...extra });

const WED = ["2030-03-06T10:00:00Z", "2030-03-06T12:00:00Z"];

// 5 March 2030 is a Tuesday; the clocks go forward on 31 March.
const price = (name, times, pounds) => ({ name, times, enteredPence: pounds * 100 });
const early = price("Early", [{ start: "19:00", end: "20:00" }], 1050);
const double = price("Double", [{ start: "19:00", end: "20:00" }, { start: "21:00", end: "22:00" }], 1950);
const config = { days: [0, 2, 3, 4, 5, 6], slots: [early, double] };
const studio = { daily: 300, weeklySlots: config };
const bookSlot = (body) => send("POST", "/bookings/weekly-slot", { propertyId: property._id, slot: "Early", startDate: "2030-03-05", weeks: 1, ...body });
const total = () => Math.round(saved.reduce((sum, b) => sum + b.totalPrice, 0) * 100) / 100;

const setUp = async (pricing = studio) => {
  property = listing({ daily: 300 });
  const res = await save(pricing);
  assert.equal(res.status, 200, res.body.error);
  saved = [];
};

test("a week of a slot books every date and adds up to the weekly price", async () => {
  await setUp();
  const res = await bookSlot();
  assert.equal(res.status, 201, res.body.error);
  assert.equal(saved.length, 6, "Tuesday to Sunday");
  assert.equal(total(), 1050);
  assert.equal(saved[0].checkIn.toISOString(), "2030-03-05T19:00:00.000Z");
  assert.equal(saved[5].checkOut.toISOString(), "2030-03-10T20:00:00.000Z");
  assert.equal(new Set(saved.map((b) => b.groupId)).size, 1);
  assert.equal(saved[0].pricingUnit, "slot");
  assert.equal(saved[0].slotName, "Early");
});

test("a double slot books both times, over several weeks, in UK summer time", async () => {
  await setUp();
  const res = await bookSlot({ slot: "Double", startDate: "2030-03-26", weeks: 2 });
  assert.equal(res.status, 201, res.body.error);
  assert.equal(saved.length, 24);
  assert.equal(total(), 3900);
  assert.equal(saved.at(-1).checkIn.toISOString(), "2030-04-07T20:00:00.000Z");
});

test("a price that includes VAT comes to what the host typed", async () => {
  await setUp({ daily: 300, weeklySlots: { ...config, vatStatus: "includes", vatRatePct: 20 } });
  assert.equal((await bookSlot()).status, 201);
  assert.equal(total(), 1050);
});

test("VAT on top is added to a slot price", async () => {
  await setUp({ daily: 300, weeklySlots: { ...config, vatStatus: "excludes", vatRatePct: 20 } });
  assert.equal((await bookSlot()).status, 201);
  assert.equal(total(), 1260);
});

test("slots can't be priced by the guest or booked on the wrong day", async () => {
  await setUp();
  assert.equal((await book(...WED, { pricingUnit: "slot", slot: { price: 1 } })).status, 400);
  assert.match((await bookSlot({ startDate: "2030-03-06" })).body.error, /different day/);
  assert.equal((await bookSlot({ slot: "Gone" })).status, 400);
  assert.equal((await bookSlot({ weeks: 13 })).status, 400);
  assert.equal(saved.length, 0);
});

test("bad slots are refused, an older form keeps them and an empty list removes them", async () => {
  property = listing({ daily: 300 });
  const bad = async (slot) => (await save({ daily: 300, weeklySlots: { days: [2], slots: [slot] } })).status;
  assert.equal(await bad(price("Early", [{ start: "20:00", end: "19:00" }], 100)), 400);
  assert.equal(await bad(price("", [{ start: "19:00", end: "20:00" }], 100)), 400);
  assert.equal(await bad(price("Early", [{ start: "19:00", end: "20:00" }], 0)), 400);
  assert.equal((await save(studio)).status, 200);
  assert.equal((await save({ daily: 320 })).status, 200);
  assert.equal(property.pricing.weeklySlots.slots.length, 2);
  assert.equal((await save({ daily: 320, weeklySlots: { days: [], slots: [] } })).status, 200);
  assert.equal(property.pricing.weeklySlots?.slots?.length || 0, 0);
});
