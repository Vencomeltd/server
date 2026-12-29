// Run with: node --test test/halfDay.test.js
// Half-day bookings: one of two host-set UK-time slots at a flat price.
// DB calls are stubbed and every listing is synthetic.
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

const property = {
  _id: "64b0000000000000000000a1",
  title: "Synthetic studio",
  host: { _id: "64b0000000000000000000a2" },
  pricing: {
    pricingType: "DAILY", daily: 200, halfDay: 110,
    halfDayHours: { amStart: "09:00", amEnd: "13:00", pmStart: "13:00", pmEnd: "18:00" },
  },
  unitsCount: 1, blockedDates: [], bookingSettings: {}, listingTerms: "", extras: [],
};
// No member has picked a day in these tests.
require("../models/MembershipDay").find = () => ({ select: async () => [] });
let existing = [];
Property.findOne = () => ({ populate: async () => property });
Property.findByIdAndUpdate = async () => {};
Booking.find = (query) => ({
  select: async () => existing.filter((b) => !query.guest && query.checkIn && b.checkIn < query.checkIn.$lt && b.checkOut > query.checkOut.$gt),
});
Booking.updateMany = async () => {};
let saved = [];
Booking.prototype.save = async function () { await this.validate(); saved.push(this); return this; };
Booking.prototype.populate = async function () { return this; };

const app = express();
app.use(express.json());
app.use("/bookings", require("../routes/bookings"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((resolve) => server.on("listening", resolve));
test.after(() => server.close());
test.beforeEach(() => { saved = []; existing = []; });

const book = async (checkIn, checkOut) => {
  await ready;
  const res = await fetch(`http://127.0.0.1:${server.address().port}/bookings`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ propertyId: property._id, checkIn, checkOut, pricingUnit: "halfday" }),
  });
  return { status: res.status, body: await res.json() };
};

test("a morning half day is booked at the half-day price", async () => {
  const res = await book("2030-03-06T09:00:00.000Z", "2030-03-06T13:00:00.000Z");
  assert.equal(res.status, 201);
  assert.equal(saved[0].totalPrice, 110);
  assert.equal(saved[0].pricingUnit, "halfday");
  assert.equal(saved[0].totalUnits, 1);
});

test("slot times are UK time in summer", async () => {
  const res = await book("2030-07-03T12:00:00.000Z", "2030-07-03T17:00:00.000Z");
  assert.equal(res.status, 201);
});

test("times that are not one of the two slots are refused", async () => {
  const res = await book("2030-03-06T10:00:00.000Z", "2030-03-06T14:00:00.000Z");
  assert.equal(res.status, 400);
  assert.equal(saved.length, 0);
});

test("the afternoon stays bookable when the morning is taken, the morning does not", async () => {
  existing = [{ unitIndex: 1, checkIn: new Date("2030-03-06T09:00:00Z"), checkOut: new Date("2030-03-06T13:00:00Z") }];
  assert.equal((await book("2030-03-06T13:00:00.000Z", "2030-03-06T18:00:00.000Z")).status, 201);
  assert.equal((await book("2030-03-06T09:00:00.000Z", "2030-03-06T13:00:00.000Z")).status, 409);
});

test("a listing without a half-day price cannot be booked by the half day", async () => {
  const price = property.pricing.halfDay;
  property.pricing.halfDay = 0;
  const res = await book("2030-03-06T09:00:00.000Z", "2030-03-06T13:00:00.000Z");
  property.pricing.halfDay = price;
  assert.equal(res.status, 400);
});
