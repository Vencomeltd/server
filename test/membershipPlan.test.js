// Run with: node --test test/membershipPlan.test.js
// Host membership plans: what is accepted, and who may save one. DB calls are
// stubbed and every listing is synthetic.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const express = require("express");

const HOST = "64b0000000000000000000a2";
const stub = (relPath, exports) => {
  const resolved = require.resolve(path.join(__dirname, relPath));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
const auth = (req, _res, next) => {
  req.user = { id: HOST };
  next();
};
auth.blockDuringImpersonation = (_req, _res, next) => next();
stub("../middleware/auth", auth);

const Property = require("../models/Property");
const MembershipPlan = require("../models/MembershipPlan");
const { parsePlan, planView } = require("../utils/membershipPlan");

const listing = (extra = {}) => ({
  _id: "64b0000000000000000000a1",
  host: HOST,
  listingType: "single",
  unitsCount: 1,
  availability: { openDays: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"] },
  ...extra,
});
const input = (extra = {}) => ({
  monthlyPrice: 300,
  daysPerMonth: 10,
  weekdays: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"],
  openTime: "09:00",
  closeTime: "17:00",
  places: 2,
  ...extra,
});

test("a sensible plan is accepted", () => {
  const { plan, error } = parsePlan(input(), listing());
  assert.equal(error, undefined);
  assert.equal(plan.enteredPence, 30000);
  assert.equal(plan.minimumMonths, 1);
  assert.equal(plan.depositPence, 0);
  assert.equal(plan.active, true);
});

test("VAT on top is added to what a member pays", () => {
  const { plan } = parsePlan(input({ vatStatus: "excludes" }), listing());
  assert.deepEqual(planView({ ...plan }).monthly, { net: 300, vat: 60, total: 360 });
});

test("rejects plans that could not be honoured", () => {
  const rejects = (extra, pattern, on = listing()) => assert.match(parsePlan(input(extra), on).error, pattern);
  rejects({ monthlyPrice: 0 }, /price/);
  rejects({ weekdays: [] }, /at least one day/);
  rejects({ weekdays: ["Saturday"] }, /closed on Saturday/);
  rejects({ closeTime: "09:00" }, /later end time/);
  rejects({ daysPerMonth: 21 }, /between 1 and 20/);
  rejects({ places: 3 }, /between 1 and 2/);
  rejects({ minimumMonths: 0 }, /Minimum months/);
  rejects({ deposit: -5 }, /Deposit/);
  rejects({ vatStatus: "maybe" }, /VAT/);
});

test("several identical units take more members", () => {
  assert.equal(parsePlan(input({ places: 6 }), listing({ unitsCount: 3 })).plan.places, 6);
});

let found = listing();
Property.findById = () => ({ select: async () => found });
let writes = [];
MembershipPlan.findOneAndUpdate = async (filter, update) => {
  writes.push({ filter, update });
  return update.$set;
};

const app = express();
app.use(express.json());
app.use("/memberships", require("../routes/memberships"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((resolve) => server.on("listening", resolve));
const save = async (body, id = "64b0000000000000000000a1") => {
  await ready;
  const res = await fetch(`http://127.0.0.1:${server.address().port}/memberships/plans/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};
test.after(() => server.close());

test("a host saves a plan on their own listing", async () => {
  writes = [];
  found = listing();
  const res = await save(input({ host: "64b0000000000000000000ff" }));
  assert.equal(res.status, 200);
  assert.equal(res.body.plan.monthlyPrice, 300);
  assert.equal(writes[0].update.$set.host, HOST);
});

test("not on someone else's listing, a building, or a bad id", async () => {
  writes = [];
  found = listing({ host: "64b0000000000000000000ff" });
  assert.equal((await save(input())).status, 404);
  found = listing({ listingType: "building" });
  assert.equal((await save(input())).status, 400);
  assert.equal((await save(input(), "nope")).status, 400);
  assert.equal(writes.length, 0);
});
