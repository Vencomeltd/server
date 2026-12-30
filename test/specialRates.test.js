// Run with: node --test test/specialRates.test.js
// Weekend and activity hourly prices, and a half day with no fixed start time:
// saved from the listing editor, then charged on bookings. DB calls are stubbed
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

// 6 March 2030 is a Wednesday, 9 March a Saturday.
const WED = ["2030-03-06T10:00:00Z", "2030-03-06T12:00:00Z"];
const SAT = ["2030-03-09T10:00:00Z", "2030-03-09T12:00:00Z"];
const studio = {
  hourly: 35,
  hourlyDayPricing: [{ day: 0, enteredPence: 4500 }, { day: 6, enteredPence: 4500 }],
  activityRates: [{ name: "Filming", enteredPence: 6000, weekendEnteredPence: 8000 }, { name: "Rehearsal", enteredPence: 2500 }],
};

test("weekend and activity prices set while editing are what guests are charged", async () => {
  property = listing({ hourly: 35 });
  assert.equal((await save(studio)).status, 200);

  const price = async (range, activity) => {
    const res = await book(...range, activity && { activity });
    assert.equal(res.status, 201, res.body.error);
    return saved.at(-1).totalPrice;
  };
  assert.equal(await price(WED), 70);
  assert.equal(await price(SAT), 90);
  assert.equal(await price(WED, "Filming"), 120);
  assert.equal(await price(SAT, "Filming"), 160);
  assert.equal(await price(SAT, "Rehearsal"), 50, "no weekend price: the same every day");
  assert.equal(saved.at(-1).activity, "Rehearsal");
  assert.equal(saved[0].activity, undefined);
});

test("a price that includes VAT is not charged VAT twice", async () => {
  property = listing({});
  await save({ ...studio, hourly: 36, vat: { hourly: { enteredPence: 3600, status: "includes", ratePct: 20 } } });
  await book(...SAT);
  await book(...SAT, { activity: "filming" });
  assert.deepEqual(saved.map((b) => b.totalPrice), [90, 160]);
});

test("a price that excludes VAT has VAT added", async () => {
  property = listing({});
  await save({ ...studio, vat: { hourly: { enteredPence: 3500, status: "excludes", ratePct: 20 } } });
  await book(...SAT);
  assert.equal(saved[0].totalPrice, 108);
});

test("daily and hourly day prices are separate", async () => {
  property = listing({});
  await save({ hourly: 35, daily: 200, hourlyDayPricing: [], customDayPricing: [{ day: 6, enteredPence: 26000 }] });
  await book(...SAT);
  assert.equal(saved[0].totalPrice, 70);
  await book("2030-03-09T09:00:00Z", "2030-03-10T18:00:00Z", { pricingUnit: "day" });
  assert.equal(saved[1].totalPrice, 260);
});

test("a listing saved before hourly day prices existed keeps its rates", async () => {
  property = listing({ hourly: 35, customDayPricing: [{ day: 6, rate: 50 }] });
  await book(...SAT);
  assert.equal(saved[0].totalPrice, 100);
});

test("the weekend is the UK's: 00:30 on a Saturday in summer", async () => {
  property = listing({ hourly: 35, hourlyDayPricing: [{ day: 6, rate: 45 }] });
  await book("2030-07-05T23:30:00Z", "2030-07-06T01:30:00Z");
  assert.equal(saved[0].totalPrice, 90);
});

test("an older editor page that doesn't know these prices leaves them alone", async () => {
  property = listing({});
  await save(studio);
  await save({ hourly: 40 });
  assert.equal(property.pricing.hourly, 40);
  assert.equal(property.pricing.activityRates.length, 2);
  assert.equal(property.pricing.hourlyDayPricing.length, 2);
  await save({ hourly: 40, hourlyDayPricing: [], activityRates: [] });
  assert.equal(property.pricing.activityRates.length, 0);
});

test("bad activity prices are refused and nothing is saved", async () => {
  for (const activityRates of [
    [{ name: "", enteredPence: 100 }], [{ name: "Filming" }], [{ name: "Filming", enteredPence: -5 }],
    [{ name: "Filming", enteredPence: 100 }, { name: "filming ", enteredPence: 200 }], "Filming",
  ]) {
    property = listing({ hourly: 35 });
    assert.equal((await save({ hourly: 99, activityRates })).status, 400, JSON.stringify(activityRates));
    assert.equal(property.pricing.hourly, 35);
  }
});

test("an activity the listing doesn't offer is refused, not charged at the base price", async () => {
  property = listing({ hourly: 35 });
  assert.equal((await book(...WED, { activity: "Filming" })).status, 400);
  assert.equal(saved.length, 0);
});

test("a series charges each date its own weekday or weekend price", async () => {
  property = listing({ hourly: 35, activityRates: [{ name: "Filming", rate: 60, weekendRate: 80 }] });
  const res = await send("POST", "/bookings/group", {
    propertyId: property._id, pricingUnit: "hour", activity: "Filming",
    dates: [WED, SAT].map(([checkIn, checkOut]) => ({ checkIn, checkOut })),
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.deepEqual(saved.map((b) => [b.totalPrice, b.activity]), [[120, "Filming"], [160, "Filming"]]);
});

const block = (from, to) => book(`2030-03-06T${from}:00Z`, `2030-03-06T${to}:00Z`, { pricingUnit: "halfday" });

test("a flexible half day can start at any time but must be its full length", async () => {
  property = listing({ daily: 500 });
  assert.equal((await save({ daily: 500, halfDay: 300, halfDayMode: "flexible", halfDayLength: 4 })).status, 200);
  assert.equal((await block("10:30", "14:30")).status, 201);
  assert.equal(saved[0].totalPrice, 300);
  assert.equal((await block("10:00", "13:00")).status, 400);
  assert.equal((await block("10:00", "15:00")).status, 400);
});

test("a flexible half day stays inside the opening hours", async () => {
  property = listing(
    { daily: 500, halfDay: 300, halfDayMode: "flexible", halfDayLength: 4 },
    { availability: { openTime: "09:00", closeTime: "18:00" } }
  );
  assert.equal((await block("14:00", "18:00")).status, 201);
  assert.equal((await block("15:00", "19:00")).status, 409);
  assert.equal((await block("08:00", "12:00")).status, 409);
  const overnight = await book("2030-03-06T22:00:00Z", "2030-03-07T02:00:00Z", { pricingUnit: "halfday" });
  assert.equal(overnight.status, 409);
});

test("a half day's length is checked, and an older page keeps it flexible", async () => {
  property = listing({ daily: 500 });
  assert.equal((await save({ daily: 500, halfDay: 300, halfDayMode: "flexible", halfDayLength: 30 })).status, 400);
  await save({ daily: 500, halfDay: 300, halfDayMode: "flexible", halfDayLength: 6 });
  await save({ daily: 500, halfDay: 320 });
  assert.equal(property.pricing.halfDayMode, "flexible");
  assert.equal(property.pricing.halfDayLength, 6);
});

test("the details from the create form can be edited, and the cover must be one of the photos", async () => {
  property = listing({ hourly: 35 }, { images: ["a.jpg", "b.jpg"], coverImage: "a.jpg", features: { mirror: true } });
  const put = (body) => send("PUT", `/properties/${property._id}`, body);
  await put({ features: JSON.stringify({ wifi: true, restrooms: 2, sizeSQM: 40, seatCapacity: 12 }), coverImage: "b.jpg" });
  assert.deepEqual([property.features.wifi, property.features.restrooms, property.features.sizeSQM, property.features.seatCapacity, property.features.mirror], [true, 2, 40, 12, true]);
  assert.equal(property.coverImage, "b.jpg");
  await put({ coverImage: "https://elsewhere.test/x.jpg" });
  assert.equal(property.coverImage, "b.jpg");
});
