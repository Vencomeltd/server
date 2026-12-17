// Run with: STRIPE_SECRET_KEY=sk_test_dummy node --test test/membershipAdmin.test.js
// The host's members list and the admin desk: ending a membership, holding a
// deposit, and the audit trail. Everything is synthetic and in memory.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const express = require("express");
const mongoose = require("mongoose");
const sift = require("sift").default || require("sift");

const id = () => new mongoose.Types.ObjectId();
const HOST = id().toString();
const OTHER_HOST = id().toString();
const ADMIN = id().toString();

const stub = (request, exports) => {
  const resolved = require.resolve(request.startsWith(".") ? path.join(__dirname, request) : request);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};

let currentUser = HOST;
const pass = (req, _res, next) => {
  req.user = { id: currentUser };
  next();
};
stub("../middleware/auth", Object.assign(pass, { adminAuth: pass, requireAdminRole: () => pass, blockDuringImpersonation: pass }));
const ended = [];
stub("../utils/membershipBilling", {
  applyPayment: async () => {},
  endDateFor: () => new Date(),
  releaseDays: async () => {},
  PENDING_MINUTES: 60,
  endMembership: async (membership, reason) => {
    ended.push([String(membership._id), reason]);
    await Membership.updateOne({ _id: membership._id }, { $set: { status: "ended", endReason: reason } });
  },
});
stub("stripe", () => ({}));

const Membership = require("../models/Membership");
const MembershipDay = require("../models/MembershipDay");
const { londonDate, nextDate } = require("../utils/londonDay");

const day = (n) => {
  let key = londonDate(new Date());
  for (let i = 0; i < n; i++) key = nextDate(key);
  return key;
};

let store = [];
let picked = [];
const chain = (rows) => ({
  populate: () => chain(rows),
  sort: () => chain(rows),
  limit: () => chain(rows),
  lean: () => chain(rows),
  then: (ok, fail) => Promise.resolve(rows).then(ok, fail),
});
const text = (filter) => JSON.parse(JSON.stringify(filter));
Membership.find = (filter) => chain(store.filter(sift(text(filter))));
Membership.findById = async (key) => {
  const found = store.find((m) => String(m._id) === String(key));
  return found || null;
};
Membership.updateOne = async (filter, update) => {
  const found = store.find((m) => String(m._id) === String(filter._id));
  if (!found) return { modifiedCount: 0 };
  Object.assign(found, update.$set || {});
  if (update.$push) for (const [key, value] of Object.entries(update.$push)) found[key] = [...(found[key] || []), { _id: id(), at: new Date(), ...value }];
  return { modifiedCount: 1 };
};
MembershipDay.find = (filter) => chain(picked.filter(sift(text(filter))).sort((a, b) => a.date.localeCompare(b.date)));

const make = (over = {}) => ({
  _id: id(),
  property: { title: "Synthetic Studio" },
  host: HOST,
  guest: { firstName: "Sam", lastName: "Example", email: "sam@synthetic.test" },
  status: "active",
  terms: { daysPerMonth: 4, weekdays: ["Monday"], minimumMonths: 1 },
  pricePence: 30000,
  depositPence: 10000,
  depositHeld: false,
  startDate: new Date(),
  periods: [{ index: 1, start: new Date("2027-01-01"), end: new Date("2027-02-01"), status: "paid" }],
  audit: [],
  ...over,
});

const app = express();
app.use(express.json());
app.use("/api/memberships", require("../routes/memberships"));
app.use("/api/admin/memberships", require("../routes/adminMemberships"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((resolve) => server.on("listening", resolve));
test.after(() => server.close());
test.beforeEach(() => {
  store = [];
  picked = [];
  ended.length = 0;
  currentUser = HOST;
});
const call = async (method, url, body) => {
  await ready;
  const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};

test("a host sees only their own active members, with upcoming days and no email", async () => {
  const mine = make();
  store.push(mine, make({ host: OTHER_HOST }), make({ status: "ended" }));
  picked.push(
    { membership: String(mine._id), date: day(3) },
    { membership: String(mine._id), date: "2020-01-06" }, // already gone by
    { membership: String(id()), date: day(5) }
  );
  const res = await call("GET", "/api/memberships/host/members");
  assert.equal(res.status, 200);
  assert.equal(res.body.members.length, 1);
  const [member] = res.body.members;
  assert.equal(member.name, "Sam Example");
  assert.deepEqual(member.days, [day(3)]);
  assert.equal(new Date(member.paidUntil).toISOString().slice(0, 10), "2027-02-01");
  assert.ok(!JSON.stringify(res.body).includes("synthetic.test"));
});

test("admin ending needs a confirm and a reason, then ends it and records who did it", async () => {
  const m = make();
  store.push(m);
  currentUser = ADMIN;
  assert.equal((await call("POST", `/api/admin/memberships/${m._id}/end`, { note: "Breach of terms" })).status, 400);
  assert.equal((await call("POST", `/api/admin/memberships/${m._id}/end`, { confirm: "true", note: "x" })).status, 400);
  assert.equal(ended.length, 0);

  assert.equal((await call("POST", `/api/admin/memberships/${m._id}/end`, { confirm: "true", note: "Breach of terms" })).status, 200);
  assert.deepEqual(ended, [[String(m._id), "admin"]]);
  assert.equal(m.audit.length, 1);
  assert.equal(m.audit[0].action, "ended");
  assert.equal(m.audit[0].note, "Breach of terms");
  assert.equal(String(m.audit[0].by), ADMIN);

  const again = await call("POST", `/api/admin/memberships/${m._id}/end`, { confirm: "true", note: "Breach of terms" });
  assert.equal(again.status, 400);
  assert.equal(ended.length, 1);
});

test("admin can hold and release a deposit, but not one that is gone", async () => {
  const m = make();
  const gone = make({ depositRefundedAt: new Date() });
  const none = make({ depositPence: 0 });
  store.push(m, gone, none);
  currentUser = ADMIN;
  const url = (member) => `/api/admin/memberships/${member._id}/deposit`;

  assert.equal((await call("POST", url(m), { confirm: "true", note: "Damage claim", hold: true })).body.depositHeld, true);
  assert.equal(m.depositHeld, true);
  assert.equal((await call("POST", url(m), { confirm: "true", note: "Settled", hold: false })).body.depositHeld, false);
  assert.deepEqual(m.audit.map((entry) => entry.action), ["deposit_held", "deposit_released"]);

  assert.equal((await call("POST", url(m), { confirm: "true", note: "Damage claim" })).status, 400);
  assert.equal((await call("POST", url(gone), { confirm: "true", note: "Late", hold: true })).status, 400);
  assert.equal((await call("POST", url(none), { confirm: "true", note: "None", hold: true })).status, 400);
});

test("the admin list shows who is a member, and hides ended ones unless asked", async () => {
  store.push(make(), make({ status: "ended", endReason: "admin" }));
  currentUser = ADMIN;
  assert.equal((await call("GET", "/api/admin/memberships")).body.memberships.length, 1);
  assert.equal((await call("GET", "/api/admin/memberships?status=all")).body.memberships.length, 2);
  assert.equal((await call("GET", "/api/admin/memberships?status=nonsense")).status, 400);
});
