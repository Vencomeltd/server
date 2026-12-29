// Run with: node --test test/draftMembership.test.js
// A membership set up on an unpublished draft: who may save one, and what
// happens to it on publishing. DB calls are stubbed, every draft is synthetic.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const express = require("express");

const HOST = "64b0000000000000000000a2";
const DRAFT = "64b0000000000000000000d1";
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

const Draft = require("../models/Draft");
const Property = require("../models/Property");
const MembershipPlan = require("../models/MembershipPlan");
const { parsePlan } = require("../utils/membershipPlan");
const { publishDraftPlans } = require("../utils/draftMembership");

const WEEK = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
const input = (extra = {}) => ({
  monthlyPrice: 349, vatStatus: "excludes", daysPerMonth: 10, weekdays: WEEK, openTime: "09:00", closeTime: "17:00", places: 2, ...extra,
});
const draftDoc = (formData = {}, extra = {}) => ({
  _id: DRAFT, host: HOST, title: "Synthetic draft",
  formData: { listingType: "single", unitsCount: "1", availabilityDays: WEEK, startTime: "09:00", endTime: "18:00", ...formData },
  ...extra,
});
const listing = (extra = {}) => ({
  _id: "64b0000000000000000000a1", host: HOST, listingType: "single", unitsCount: 1, availability: { openDays: WEEK }, ...extra,
});
const { plan: storedPlan } = parsePlan(input(), listing());

let draft;
let draftWrites;
let planWrites;
const chain = (value) => ({ select: () => chain(value), sort: () => chain(value), lean: async () => value });
Draft.findOne = (filter) => chain(draft && String(filter._id) === draft._id && String(filter.host) === draft.host ? draft : null);
Draft.find = () => chain(draft ? [draft] : []);
Draft.updateOne = async (filter, update) => {
  draftWrites.push({ filter, update });
  return { matchedCount: 1 };
};
Property.find = () => chain([]);
MembershipPlan.find = () => chain([]);
MembershipPlan.findOneAndUpdate = async (filter, update) => {
  planWrites.push({ filter, update });
};
test.beforeEach(() => {
  draft = draftDoc();
  draftWrites = [];
  planWrites = [];
});

const app = express();
app.use(express.json());
app.use("/memberships", require("../routes/memberships"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((resolve) => server.on("listening", resolve));
test.after(() => server.close());
const call = async (method, url, body) => {
  await ready;
  const res = await fetch(`http://127.0.0.1:${server.address().port}/memberships${url}`, {
    method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

test("a host saves a plan on their draft, and it is not a real plan yet", async () => {
  const res = await call("PUT", `/draft-plans/${DRAFT}`, input());
  assert.equal(res.status, 200);
  assert.equal(res.body.plan.monthly.total, 418.8);
  assert.equal(draftWrites[0].filter.host, HOST);
  assert.equal(draftWrites[0].update.$set.membershipPlans[0].enteredPence, 34900);
  assert.equal(planWrites.length, 0);
});

test("the draft's own opening days are respected", async () => {
  const res = await call("PUT", `/draft-plans/${DRAFT}`, input({ weekdays: ["Saturday"], daysPerMonth: 2 }));
  assert.equal(res.status, 400);
  assert.match(res.body.error, /closed on Saturday/);
});

test("not on someone else's draft, a building, or a bad id", async () => {
  draft = draftDoc({}, { host: "64b0000000000000000000ff" });
  assert.equal((await call("PUT", `/draft-plans/${DRAFT}`, input())).status, 404);
  draft = draftDoc({ listingType: "building" });
  assert.equal((await call("PUT", `/draft-plans/${DRAFT}`, input())).status, 400);
  assert.equal((await call("PUT", "/draft-plans/nope", input())).status, 400);
  assert.equal(draftWrites.length, 0);
});

test("the host's list shows drafts with their plan and any problem with it", async () => {
  draft = draftDoc({ availabilityDays: ["Monday"] }, { membershipPlan: storedPlan });
  const { body } = await call("GET", "/listings");
  assert.equal(body.drafts[0].plan.daysPerMonth, 10);
  assert.match(body.drafts[0].problem, /closed on Tuesday/);
  draft = draftDoc();
  const empty = (await call("GET", "/listings")).body.drafts[0];
  assert.equal(empty.plan, null);
  assert.equal(empty.problem, null);
  assert.deepEqual(empty.openDays, WEEK);
});

test("publishing makes the plan live on the new listing", async () => {
  draft.membershipPlan = storedPlan;
  assert.equal(await publishDraftPlans(DRAFT, HOST, listing()), "live");
  const [{ filter, update }] = planWrites;
  assert.deepEqual(filter, { _id: DRAFT, property: listing()._id }); // publishing twice changes the same plan
  assert.equal(update.$set.active, true);
  assert.equal(update.$set.host, HOST);
  assert.equal(update.$set.enteredPence, 34900);
});

test("a plan that no longer fits, or that the host paused, is published paused", async () => {
  draft.membershipPlan = storedPlan;
  assert.equal(await publishDraftPlans(DRAFT, HOST, listing({ availability: { openDays: ["Monday"] } })), "paused");
  draft.membershipPlan = { ...storedPlan, active: false };
  assert.equal(await publishDraftPlans(DRAFT, HOST, listing()), "paused");
  assert.deepEqual(planWrites.map((w) => w.update.$set.active), [false, false]);
});

test("nothing is published without a plan, or from someone else's draft", async () => {
  assert.equal(await publishDraftPlans(DRAFT, HOST, listing()), null);
  draft.membershipPlan = storedPlan;
  assert.equal(await publishDraftPlans(DRAFT, "64b0000000000000000000ff", listing()), null);
  assert.equal(await publishDraftPlans("nope", HOST, listing()), null);
  assert.equal(planWrites.length, 0);
});

test("a failed save never breaks publishing", async (t) => {
  draft.membershipPlan = storedPlan;
  t.mock.method(MembershipPlan, "findOneAndUpdate", async () => {
    throw new Error("synthetic");
  });
  t.mock.method(console, "error", () => {});
  assert.equal(await publishDraftPlans(DRAFT, HOST, listing()), "failed");
});

// ── Several plans on one draft ───────────────────────────────────────────────
const P1 = "64b0000000000000000000e1";
const P2 = "64b0000000000000000000e2";
const two = () => [{ ...storedPlan, _id: P1, name: "Full" }, { ...storedPlan, _id: P2, name: "Part-time" }];

test("a second plan is added beside one saved before there could be several", async () => {
  draft.membershipPlan = storedPlan;
  const res = await call("POST", `/draft-plans/${DRAFT}`, input({ name: " Part-time " }));
  assert.equal(res.status, 200);
  assert.equal(res.body.plan.name, "Part-time");
  const { $set, $unset } = draftWrites[0].update;
  assert.deepEqual($set.membershipPlans.map((p) => p._id), [DRAFT, res.body.plan.id]);
  assert.ok("membershipPlan" in $unset);
});

test("one plan is edited or deleted without touching the other; six is the most", async () => {
  draft.membershipPlans = two();
  await call("PUT", `/draft-plans/${DRAFT}/${P2}`, input({ monthlyPrice: 99 }));
  await call("DELETE", `/draft-plans/${DRAFT}/${P1}`);
  const [edited, deleted] = draftWrites.map((w) => w.update.$set.membershipPlans);
  assert.deepEqual(edited.map((p) => [p._id, p.name, p.enteredPence]), [[P1, "Full", 34900], [P2, "Part-time", 9900]]);
  assert.deepEqual(deleted.map((p) => p._id), [P2]);
  assert.equal((await call("PUT", `/draft-plans/${DRAFT}/nope`, input())).status, 404);
  assert.equal((await call("DELETE", `/draft-plans/${DRAFT}/nope`)).status, 404);
  draft.membershipPlans = Array.from({ length: 6 }, (_, i) => ({ ...storedPlan, _id: `p${i}` }));
  assert.match((await call("POST", `/draft-plans/${DRAFT}`, input())).body.error, /up to 6/);
  assert.equal(draftWrites.length, 2);
});

test("each draft plan carries its own problem", async () => {
  draft = draftDoc({ availabilityDays: ["Monday"] }, {
    membershipPlans: [{ ...storedPlan, _id: P1 }, { ...storedPlan, _id: P2, weekdays: ["Monday"], daysPerMonth: 2 }],
  });
  const [shown] = (await call("GET", "/listings")).body.drafts;
  assert.match(shown.plans[0].problem, /closed on Tuesday/);
  assert.equal(shown.plans[1].problem, null);
  assert.equal(shown.plan.id, P1);
});

test("publishing creates every plan, and says paused if any of them is", async () => {
  draft.membershipPlans = two();
  assert.equal(await publishDraftPlans(DRAFT, HOST, listing()), "live");
  assert.deepEqual(planWrites.map((w) => [w.filter._id, w.update.$set.name]), [[P1, "Full"], [P2, "Part-time"]]);
  draft.membershipPlans[0].active = false;
  assert.equal(await publishDraftPlans(DRAFT, HOST, listing()), "paused");
  assert.deepEqual(planWrites.slice(2).map((w) => w.update.$set.active), [false, true]);
});
