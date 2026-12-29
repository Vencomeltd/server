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
const Booking = require("../models/Booking");
const MembershipDay = require("../models/MembershipDay");
const { londonDate, nextDate, dayRange } = require("../utils/londonDay");
const { getUnitOccupancy } = require("../utils/unitAvailability");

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
let plans = [plan];
MembershipPlan.find = () => chain(plans);

// Picked days, with the same two unique rules as the real collection.
let pickedDays = [];
const asText = (filter) =>
  Object.fromEntries(Object.entries(filter).map(([k, v]) => [k, v instanceof mongoose.Types.ObjectId ? String(v) : v]));
MembershipDay.find = (filter) => chain(pickedDays.filter(sift(asText(filter))));
MembershipDay.create = async (day) => {
  const doc = asText(day);
  const clash = pickedDays.some(
    (d) => d.date === doc.date && ((d.property === doc.property && d.unitIndex === doc.unitIndex) || d.membership === doc.membership)
  );
  if (clash) throw Object.assign(new Error("duplicate"), { code: 11000 });
  pickedDays.push(doc);
};
MembershipDay.deleteMany = async (filter) => {
  const gone = sift(asText(filter));
  pickedDays = pickedDays.filter((d) => !gone(d));
};
let bookings = [];
Booking.find = (filter) => chain(bookings.filter((b) => b.checkIn < filter.checkIn.$lt && b.checkOut > filter.checkOut.$gt));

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
  plans = [plan];
  pickedDays = [];
  bookings = [];
  listing.blockedDates = [];
  emails.length = 0;
  decline = false;
  currentUser = GUEST;
  stripeLog.intents.length = stripeLog.refunds.length = stripeLog.transfers.length = 0;
  intents.clear();
  byKey.clear();
};
const join = (planId) => call("POST", `/join/${LISTING}`, { agreed: true, planId });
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

// ── Picking days ─────────────────────────────────────────────────────────────
// The nth future date (from tomorrow) falling on one of the plan's weekdays.
const openDate = (n) => {
  let key = londonDate(new Date());
  for (let found = 0; found < n; ) {
    key = nextDate(key);
    if ([1, 2, 3].includes(new Date(`${key}T00:00:00Z`).getUTCDay())) found += 1;
  }
  return key;
};
const member = async () => {
  reset();
  await join();
  await pay();
};
const pick = (date) => call("PUT", `/${only()._id}/days/${date}`);
const unitTaken = async (from, to) => (await getUnitOccupancy(listing, from, to)).takenUnits.size;

test("a UK day runs midnight to midnight, in summer time too", () => {
  assert.equal(dayRange("2027-07-05").start.toISOString(), "2027-07-04T23:00:00.000Z");
  assert.equal(dayRange("2027-01-05").start.toISOString(), "2027-01-05T00:00:00.000Z");
  assert.equal(londonDate("2027-07-04T23:30:00Z"), "2027-07-05");
});

test("a picked day closes that day, and only that day, to normal booking", async () => {
  await member();
  const day = "2027-07-05";
  pickedDays.push({ property: LISTING, membership: "x", date: day, unitIndex: 1 });
  const { start, end } = dayRange(day);
  assert.equal(await unitTaken(start, end), 1);
  assert.equal(await unitTaken(new Date(+start + 3600000), new Date(+start + 7200000)), 1);
  assert.equal(await unitTaken(dayRange("2027-07-04").start, start), 0);
  assert.equal(await unitTaken(end, dayRange("2027-07-06").end), 0);
});

test("members pick allowed weekdays, up to their days for the month", async () => {
  await member();
  only().terms.daysPerMonth = 2;
  assert.equal((await pick(openDate(1))).status, 200);
  assert.equal((await pick(openDate(1))).status, 200); // again changes nothing
  assert.equal((await pick(openDate(2))).status, 200);
  assert.match((await pick(openDate(3))).body.error, /all 2 days/);
  assert.equal(pickedDays.length, 2);
  let sunday = londonDate(new Date());
  do sunday = nextDate(sunday);
  while (new Date(`${sunday}T00:00:00Z`).getUTCDay() !== 0);
  assert.equal((await pick(sunday)).status, 400);
  assert.equal((await pick("2020-01-06")).status, 400);
  assert.equal((await pick("nonsense")).status, 400);
});

test("a day already booked, blocked or picked by someone else is refused", async () => {
  await member();
  const [booked, blocked, shared] = [openDate(1), openDate(2), openDate(3)];
  const { start } = dayRange(booked);
  bookings.push({ checkIn: new Date(+start + 36000000), checkOut: new Date(+start + 39600000), unitIndex: 1 });
  listing.blockedDates.push({ start: new Date(blocked), end: new Date(blocked), reason: "maintenance" });
  pickedDays.push({ property: LISTING, membership: "someone-else", date: shared, unitIndex: 1 });
  for (const date of [booked, blocked, shared]) assert.equal((await pick(date)).status, 409, date);

  const res = await call("GET", `/${only()._id}/days`);
  const states = Object.fromEntries(res.body.periods.flatMap((p) => p.days).map((d) => [d.date, d.state]));
  assert.equal(states[booked], "taken");
  assert.equal(states[blocked], "taken");
  assert.equal(states[shared], "taken");
  assert.equal(states[openDate(4)], "open");
});

test("future days can be changed; today's cannot", async () => {
  await member();
  await pick(openDate(1));
  assert.equal((await call("DELETE", `/${only()._id}/days/${londonDate(new Date())}`)).status, 400);
  assert.equal((await call("DELETE", `/${only()._id}/days/${openDate(1)}`)).status, 200);
  assert.equal(pickedDays.length, 0);
});

test("days after the membership stops are given back", async () => {
  await member();
  const next = openDate(16); // about five weeks out: the following month
  assert.equal((await pick(openDate(1))).status, 200);
  assert.equal((await pick(next)).status, 200);
  await call("POST", `/${only()._id}/cancel`);
  assert.deepEqual(pickedDays.map((d) => d.date), [openDate(1)]);
  assert.equal((await pick(next)).status, 400);
  await billing.endMembership({ _id: only()._id, property: LISTING, guest: GUEST, host: HOST }, "admin");
  assert.equal(pickedDays.length, 0);
});

test("a failed payment stops new picks", async () => {
  await member();
  only().periods.push({ index: 2, start: new Date(), end: new Date(), status: "failed" });
  assert.match((await pick(openDate(1))).body.error, /payment/);
});

test("two joins at once cannot both take the last place", async () => {
  reset();
  await join();
  const { find } = Membership;
  let calls = 0;
  Membership.find = (filter) => (calls++ === 0 ? chain([]) : find(filter));
  currentUser = id().toString();
  const res = await join();
  Membership.find = find;
  assert.equal(res.status, 409);
  assert.equal(store.filter((m) => m.status === "pending").length, 1);
});

// ── Several plans on one listing ─────────────────────────────────────────────
// Beside `plan` (10 of the 12 days Monday to Wednesday have): 2 days, 5 places.
const small = new MembershipPlan({ ...plan.toObject(), _id: id(), name: "Part-time", daysPerMonth: 2, places: 5, depositPence: 0 });
const paused = new MembershipPlan({ ...plan.toObject(), _id: id(), active: false });
const left = async () => (await call("GET", `/public/${LISTING}`)).body.offers.map((o) => o.placesLeft);

test("plans share the space's days, whichever one is joined", async () => {
  reset();
  plans = [plan, small, paused];
  const { offer, offers } = (await call("GET", `/public/${LISTING}`)).body;
  assert.deepEqual(offers.map((o) => o.name), ["", "Part-time"]);
  assert.equal(offer.id, String(plan._id));
  assert.deepEqual(await left(), [1, 5]);

  assert.equal((await join(String(small._id))).status, 200);
  assert.equal(only().plan.toString(), String(small._id));
  assert.equal(only().terms.planName, "Part-time");
  assert.match(only().agreement, /^Part-time membership of Synthetic Room: 2 days/);
  assert.deepEqual(await left(), [1, 4]); // 2 of 12 days gone: ten still fit
  currentUser = id().toString();
  assert.equal((await join()).status, 200); // no planId: the first plan
  assert.equal(store[1].plan.toString(), String(plan._id));
  assert.deepEqual(await left(), [0, 0]); // all 12 days sold, though 4 places are unused
  currentUser = id().toString();
  assert.equal((await join(String(small._id))).status, 409);
  assert.equal((await join(String(paused._id))).status, 404);
});

test("a member from before plans had ids counts on the first plan", async () => {
  reset();
  plans = [plan, small];
  await join();
  await pay();
  delete only().plan;
  assert.deepEqual(await left(), [0, 1]);
});

test("changing plan before paying cancels the first payment", async () => {
  reset();
  plans = [plan, small];
  await join(String(plan._id));
  const first = only();
  const res = await join(String(small._id));
  assert.equal(res.status, 200);
  assert.equal(res.body.amount, 360);
  assert.equal(intents.get(first.periods[0].paymentIntentId).status, "canceled");
  assert.deepEqual(store.map((m) => [m.status, m.endReason]).sort(), [["ended", "not_paid"], ["pending", undefined]]);
  // Asking again for the same plan resumes it.
  assert.equal((await join(String(small._id))).body.membershipId, res.body.membershipId);
  assert.equal(stripeLog.intents.length, 2);
});

test("someone who can't get the other plan keeps the payment they started", async () => {
  reset();
  plans = [plan, small];
  currentUser = id().toString();
  await join(String(plan._id));
  currentUser = GUEST;
  await join(String(small._id));
  assert.equal((await join(String(plan._id))).status, 409);
  assert.deepEqual(store.map((m) => m.status), ["pending", "pending"]);
});
