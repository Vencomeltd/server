// Run with: node --test test/bookingReason.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const { readBookingReason } = require("../utils/bookingReason");
const Booking = require("../models/Booking");

test("a plain sentence is kept, tidied to one line", () => {
  assert.deepEqual(readBookingReason("  Filming a short\n podcast episode "), { reason: "Filming a short podcast episode" });
});

test("a missing reason is allowed", () => {
  for (const value of [undefined, "", "   ", 5, ["x"]]) assert.deepEqual(readBookingReason(value), { reason: undefined });
});

test("contact details and very long text are refused", () => {
  assert.ok(readBookingReason("Call me on 07700 900123").error);
  assert.ok(readBookingReason("x".repeat(201)).error);
  assert.ok(readBookingReason("x".repeat(200)).reason);
});

test("the booking model stores the reason", () => {
  assert.equal(new Booking({ reason: "Actor rehearsal" }).reason, "Actor rehearsal");
});
