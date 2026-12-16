// Run with: node --test test/membershipBilling.test.js
// Joining a membership and the monthly money. Stripe, email and the database
// are all stand-ins; every person and listing is synthetic.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const express = require("express");
const mongoose = require("mongoose");
const sift = require("sift").default || require("sift");

const id = () => new mongoose.Types.ObjectId();
const HOST = id().toString();
const GUEST = id().toString();
const LISTING = id().toString();

const stub = (request, exports) => {
  const resolved = require.resolve(request.startsWith(".") ? path.join(__dirname, request) : request);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};

// ── Stripe ───────────────────────────────────────────────────────────────────
const stripeLog = { intents: [], refunds: [], transfers: [] };
const intents = new Map();
const byKey = new Map();
let decline = false;
stub("stripe", () => ({
  paymentIntents: {
    create: async (params, { idempotencyKey }) => {
      if (byKey.has(idempotencyKey)) return byKey.get(idempotencyKey);
      if (params.off_session && decline) {
        stripeLog.intents.push(params);
        throw Object.assign(new Error("declined"), { code: "card_declined" });
      }
      const pi = {
        id: `pi_${stripeLog.intents.push(params)}`,
        ...params,
        client_secret: "secret",
        status: params.off_session ? "succeeded" : "requires_payment_method",
        latest_charge: "ch_1",
        payment_method: params.payment_method || "pm_1",
      };
      intents.set(pi.id, pi);
      byKey.set(idempotencyKey, pi);
      return pi;
    },
    retrieve: async (piId) => intents.get(piId),
    cancel: async (piId) => Object.assign(intents.get(piId), { status: "canceled" }),
  },
  refunds: { create: async (params) => stripeLog.refunds.push(params) },
  transfers: { create: async (params) => ({ id: `tr_${stripeLog.transfers.push(params)}` }) },
}));

// ── Everything around it ─────────────────────────────────────────────────────
let currentUser = GUEST;
const auth = (req, _res, next) => {
  req.user = { id: currentUser };
  next();
};
auth.blockDuringImpersonation = (_req, _res, next) => next();
stub("../middleware/auth", auth);
const emails = [];
stub("../utils/sendEmail", async (mail) => emails.push(mail));
stub("../utils/paymentsV2/depositHold", { getOrCreateCustomer: async () => "cus_1" });
stub("../utils/commission", { resolveCommissionRate: async () => 0.1 });

const Membership = require("../models/Membership");
const MembershipPlan = require("../models/MembershipPlan");
const Property = require("../models/Property");
const User = require("../models/User");

const chain = (value) => {
  const query = {
    select: () => query,
    sort: () => query,
    populate: () => query,
    then: (ok, fail) => Promise.resolve(value).then(ok, fail),
  };
  return query;
};

User.findById = (userId) => chain({ _id: userId, email: "synthetic@example.test", firstName: "Sam", stripeAccountId: "acct_1" });
const listing = { _id: LISTING, host: HOST, title: "Synthetic Room", listingType: "single", isActive: true };
Property.findById = () => chain(listing);
const plan = new MembershipPlan({
  property: LISTING,
  host: HOST,
  enteredPence: 30000,
  vatStatus: "excludes",
  vatRatePct: 20,
  daysPerMonth: 10,
  weekdays: ["Monday", "Tuesday", "Wednesday"],
  openTime: "09:00",
  closeTime: "17:00",
  places: 1,
  minimumMonths: 1,
  depositPence: 5000,
});
MembershipPlan.findOne = () => chain(plan);

// An in-memory collection: sift matches the queries, and the few update
// operators the code uses are applied by hand.
let store = [];
const plain = (doc) => ({
  ...doc,
  _id: String(doc._id),
  property: String(doc.property),
  guest: String(doc.guest),
  host: String(doc.host),
});
const matching = (filter) => store.filter(sift(filter));
const hydrate = (doc) => Membership.hydrate(new Membership(doc).toObject());
Membership.find = (filter) => chain(matching(filter).map(hydrate));
Membership.findOne = (filter) => chain(matching(filter).map(hydrate)[0] || null);
Membership.findById = (memberId) => Membership.findOne({ _id: String(memberId) });
Membership.countDocuments = async (filter) => matching(filter).length;
Membership.prototype.save = async function save() {
  const doc = plain(this.toObject());
  doc.updatedAt = new Date();
  store = [...store.filter((m) => m._id !== doc._id), doc];
  return this;
};
Membership.updateOne = async (filter, update) => {
  const doc = matching({ ...filter, _id: String(filter._id) })[0];
  if (!doc) return { modifiedCount: 0 };
  const wanted = filter.periods?.$elemMatch?.index ?? filter["periods.index"];
  const period = doc.periods.find((p) => p.index === wanted);
  for (const [key, value] of Object.entries(update.$set || {})) {
    if (key.startsWith("periods.$.")) period[key.slice(10)] = value;
    else doc[key] = value;
  }
  for (const key of Object.keys(update.$unset || {})) delete period[key.slice(10)];
  if (update.$push) doc.periods.push({ ...update.$push.periods });
  doc.updatedAt = new Date();
  return { modifiedCount: 1 };
};

const billing = require("../utils/membershipBilling");
const router = require("../routes/memberships");

const call = async (method, url, body) => {
  const app = express();
  app.use(express.json());
  app.use("/", router);
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    server.close();
  }
};

const DAY = 24 * 60 * 60 * 1000;
const days = (date, n) => new Date(new Date(date).getTime() + n * DAY);
const only = () => store[0];
const reset = () => {
  store = [];
  emails.length = 0;
  decline = false;
  currentUser = GUEST;
  stripeLog.intents.length = stripeLog.refunds.length = stripeLog.transfers.length = 0;
  intents.clear();
  byKey.clear();
};
const join = () => call("POST", `/join/${LISTING}`, { agreed: true });
const pay = () => {
  const pi = intents.get(only().periods[0].paymentIntentId);
  pi.status = "succeeded";
  return billing.applyPayment(pi);
};

test("month arithmetic keeps the day, or uses the month's last day", () => {
  const start = new Date("2027-01-31T10:00:00Z");
  assert.equal(billing.addMonths(start, 1).toISOString(), "2027-02-28T10:00:00.000Z");
  assert.equal(billing.addMonths(start, 2).toISOString(), "2027-03-31T10:00:00.000Z");
});

test("joining needs agreement and charges the first month plus the deposit", async () => {
  reset();
  assert.equal((await call("POST", `/join/${LISTING}`, {})).status, 400);
  const res = await join();
  assert.equal(res.status, 200);
  assert.equal(res.body.amount, 410); // £300 + VAT + £50 deposit
  assert.equal(stripeLog.intents[0].setup_future_usage, "off_session");
  assert.equal(only().status, "pending");
  assert.equal(only().pricePence, 36000);
  assert.equal(only().commissionPence, 3000); // on the price before VAT
  assert.equal(only().hostPence, 33000);
  assert.match(only().agreement, /£360\.00 a month.*Unused days are lost.*£50\.00/);

  // Coming back resumes the same payment rather than starting another.
  assert.equal((await join()).status, 200);
  assert.equal(stripeLog.intents.length, 1);
});

test("a full membership and the host's own space are refused", async () => {
  reset();
  await join();
  await pay();
  currentUser = id().toString();
  assert.equal((await join()).status, 409);
  const offer = await call("GET", `/public/${LISTING}`);
  assert.equal(offer.body.offer.placesLeft, 0);
  currentUser = HOST;
  assert.equal((await join()).status, 400);
});

test("paying once activates; a second payment for the same month is refunded", async () => {
  reset();
  await join();
  await pay();
  assert.equal(only().status, "active");
  assert.equal(only().periods[0].status, "paid");
  const sent = emails.length;
  await pay();
  assert.equal(emails.length, sent);
  assert.equal(stripeLog.refunds.length, 0);
  await billing.applyPayment({ id: "pi_other", metadata: { membershipId: only()._id, period: "1" } });
  assert.equal(stripeLog.refunds[0].payment_intent, "pi_other");
});

test("the next month is charged once, three days early, and the host is paid once", async () => {
  reset();
  await join();
  await pay();
  const { startDate } = only();
  const second = billing.addMonths(startDate, 1);

  await billing.runMembershipBilling(days(startDate, 1));
  assert.equal(stripeLog.transfers.length, 0); // not yet 48 hours
  await billing.runMembershipBilling(days(second, -4));
  assert.equal(only().periods.length, 1);
  assert.equal(stripeLog.transfers.length, 1);
  assert.equal(stripeLog.transfers[0].amount, 33000);

  await billing.runMembershipBilling(days(second, -2));
  await billing.runMembershipBilling(days(second, -2));
  assert.equal(only().periods.length, 2);
  assert.equal(only().periods[1].status, "paid");
  assert.equal(stripeLog.intents.filter((i) => i.off_session).length, 1);
  assert.equal(stripeLog.intents[1].amount, 36000); // no deposit again
});

test("a card that keeps failing is retried three times, then the membership ends", async () => {
  reset();
  await join();
  await pay();
  const due = days(billing.addMonths(only().startDate, 1), -2);
  decline = true;
  for (let day = 0; day < 4; day += 1) await billing.runMembershipBilling(days(due, day * 1.1));
  assert.equal(only().periods[1].attempts, 4);
  assert.equal(only().status, "ended");
  assert.equal(only().endReason, "payment_failed");
  await billing.runMembershipBilling(days(due, 10));
  assert.equal(stripeLog.intents.filter((i) => i.off_session).length, 4);
});

test("cancelling stops the next charge and returns the deposit once, after the claim window", async () => {
  reset();
  await join();
  await pay();
  const res = await call("POST", `/${only()._id}/cancel`);
  assert.equal(res.status, 200);
  const endsAt = new Date(res.body.endsAt);
  assert.equal(endsAt.getTime(), new Date(only().periods[0].end).getTime());

  await billing.runMembershipBilling(days(endsAt, -2));
  assert.equal(only().periods.length, 1);
  await billing.runMembershipBilling(days(endsAt, 0.1));
  assert.equal(only().status, "ended");
  assert.equal(stripeLog.refunds.length, 0);
  await billing.runMembershipBilling(days(endsAt, 2));
  await billing.runMembershipBilling(days(endsAt, 3));
  assert.deepEqual(stripeLog.refunds.map((r) => r.amount), [5000]);
});

test("someone else cannot cancel a membership", async () => {
  reset();
  await join();
  await pay();
  currentUser = id().toString();
  assert.equal((await call("POST", `/${only()._id}/cancel`)).status, 404);
});

test("a join that is never paid is dropped and frees the place", async () => {
  reset();
  await join();
  await billing.runMembershipBilling(days(new Date(), 1));
  assert.equal(only().status, "ended");
  assert.equal(only().endReason, "not_paid");
  assert.equal(intents.get(only().periods[0].paymentIntentId).status, "canceled");
  assert.equal(stripeLog.refunds.length, 0);
});
