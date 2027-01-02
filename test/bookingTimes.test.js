// Run with: node --test test/bookingTimes.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const { dayBlocks, hoursProblem } = require("../utils/openingHours");
const { pickExtras, addExtras } = require("../utils/vatPricing");

const split = { openTime: "08:00", closeTime: "20:00", extraBlocks: [{ openTime: "20:00", closeTime: "00:00" }] };
const at = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
const ask = (availability, from, hours, fixed = true) =>
  hoursProblem({ weekday: 3, start: at(from), length: hours * 60, availability, fixed });

test("a day can have several blocks, and midnight closes the last one", () => {
  assert.equal(dayBlocks(3, split).length, 2);
  assert.equal(ask(split, "09:00", 2), "");
  assert.equal(ask(split, "21:00", 3), "");
  assert.match(ask(split, "19:00", 2), /08:00 to 20:00, 20:00 to 00:00/);
  assert.match(ask(split, "07:00", 2), /only available/);
});

test("custom days keep one entry per block", () => {
  const custom = { hoursMode: "custom", dayHours: [
    { day: "Wednesday", openTime: "18:00", closeTime: "22:00" },
    { day: "Wednesday", openTime: "08:00", closeTime: "12:00" },
  ] };
  assert.equal(ask(custom, "19:00", 2), "");
  assert.equal(ask(custom, "08:00", 4), "");
  assert.match(ask(custom, "13:00", 1), /08:00 to 12:00/);
});

test("fixed slots must be booked exactly", () => {
  const fixed = { ...split, fixedSlots: true };
  assert.equal(ask(fixed, "08:00", 12), "");
  assert.equal(ask(fixed, "20:00", 4), "");
  assert.match(ask(fixed, "09:00", 2), /choose one of the time slots/);
  assert.equal(ask(fixed, "09:00", 2, false), "", "a half day only has to fit inside one");
});

test("24 hours or no hours set means any time", () => {
  assert.equal(ask({ is24Hours: true }, "23:00", 3), "");
  assert.equal(ask({}, "03:00", 1), "");
});

test("add-ons are charged once, by the hour or by the day, with no commission", () => {
  const listed = [
    { name: "Setup", price: 100 },
    { name: "Technician", price: 50, per: "hour" },
    { name: "Kit", price: 20, per: "day" },
  ];
  const dates = { checkInDate: new Date("2030-03-06T10:00:00Z"), checkOutDate: new Date("2030-03-06T14:00:00Z") };
  const all = pickExtras(listed, ["Setup", "Technician", "Kit"], dates);
  assert.deepEqual(all.map((e) => e.quantity), [1, 4, 1]);
  const some = pickExtras(listed, [{ name: "Technician", quantity: 2 }, { name: "Setup", quantity: 9 }], dates);
  assert.deepEqual(some.map((e) => e.quantity), [1, 2]);
  assert.equal(pickExtras(listed, [{ name: "Technician", quantity: 99 }], dates)[0].quantity, 4);
  const priced = addExtras({ totalPence: 10000, vatPence: 0, commissionPence: 1000 }, some);
  assert.equal(priced.extrasPence, 20000);
  assert.equal(priced.totalPence, 30000);
  assert.equal(priced.commissionPence, 1000);
  assert.equal(priced.hostPayoutPence, 29000);
});
