// Run with: node --test test/addOnVat.test.js
// Add-ons carry their own VAT. Synthetic listing; DB calls are stubbed.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const express = require("express");
const { addExtras, quote } = require("../utils/vatPricing");

test("a booking without add-ons is unchanged", () => {
  const base = quote({ corePence: 10000, tax: { status: "excludes", ratePct: 20 }, commissionRate: 0.1 });
  assert.deepEqual(addExtras(base, [], 0.1), base);
});

test("add-ons add their own VAT, whatever way the price was typed", () => {
  const base = quote({ corePence: 10000, tax: { status: "excludes", ratePct: 20 }, commissionRate: 0.1 });
  const out = addExtras(base, [
    { name: "Projector", price: 10, vatStatus: "excludes", vatRatePct: 20 },
    { name: "Catering", price: 12, vatStatus: "includes", vatRatePct: 20 },
    { name: "Tea", price: 5, vatStatus: "none" },
  ]);
  assert.equal(out.extrasPence, 1000 + 1000 + 500);
  assert.equal(out.extrasVatPence, 200 + 200);
  assert.equal(out.vatPence, 2000 + 400);
  assert.equal(out.totalPence, 12000 + 2500 + 400);
  assert.equal(out.commissionPence, 1000, "add-ons carry no commission");
  assert.equal(out.hostPayoutPence, out.totalPence - out.commissionPence);
});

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
const Booking = require("../models/Booking");
const Property = require("../models/Property");
// No member has picked a day in these tests (models/MembershipDay, once it is on this branch).
require("mongoose").Model.find = () => ({ select: async () => [] });

test("a booking charges the ticked add-ons with their VAT", async () => {
  const property = {
    _id: "64b0000000000000000000a1", title: "Synthetic room", host: { _id: "64b0000000000000000000a2" },
    pricing: { pricingType: "DAILY", daily: 100, vat: { daily: { status: "excludes", ratePct: 20 } } },
    unitsCount: 1, blockedDates: [], bookingSettings: {}, listingTerms: "",
    extras: [{ name: "Projector", price: 10, vatStatus: "excludes", vatRatePct: 20 }, { name: "Tea", price: 5, vatStatus: "none" }],
  };
  Property.findOne = () => ({ populate: async () => property });
  Property.findByIdAndUpdate = async () => {};
  Booking.find = () => ({ select: async () => [] });
  Booking.updateMany = async () => {};
  const saved = [];
  Booking.prototype.save = async function () { await this.validate(); saved.push(this); return this; };
  Booking.prototype.populate = async function () { return this; };
  const app = express();
  app.use(express.json());
  app.use("/bookings", require("../routes/bookings"));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.on("listening", r));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/bookings`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ propertyId: property._id, checkIn: "2030-03-06T09:00:00.000Z", checkOut: "2030-03-07T18:00:00.000Z", pricingUnit: "day", extras: JSON.stringify(["Projector"]) }),
  });
  server.close();
  assert.equal(res.status, 201);
  const bd = saved[0].pricingBreakdown;
  assert.equal(bd.corePence, 10000);
  assert.equal(bd.extrasPence, 1000);
  assert.equal(bd.totalPence, 10000 + 2000 + 1000 + 200);
  assert.equal(saved[0].totalPrice, 132);
});
