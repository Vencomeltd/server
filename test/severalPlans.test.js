// Run with: node --test test/severalPlans.test.js
// Several membership plans on one listing: how many members fit, the host's
// add/edit/delete, and dropping the old one-plan index. All data is synthetic.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const express = require("express");

const HOST = "64b0000000000000000000a2";
const LISTING = "64b0000000000000000000a1";
const P1 = "64b0000000000000000000e1";
const P2 = "64b0000000000000000000e2";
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
const Membership = require("../models/Membership");
const MembershipPlan = require("../models/MembershipPlan");
const { WEEKDAYS } = require("../utils/membershipPlan");
const { roomFor } = require("../utils/membershipSpace");
const { dropOnePlanIndex } = require("../utils/severalPlans");

// ── How many fit ─────────────────────────────────────────────────────────────
const member = (daysPerMonth, ...weekdays) => ({ daysPerMonth, weekdays });

test("members on different plans use up the same days", () => {
  assert.equal(roomFor(member(4, "Monday"), [], 1), 1);
  assert.equal(roomFor(member(4, "Monday"), [member(4, "Monday")], 1), 0);
  assert.equal(roomFor(member(4, "Tuesday"), [member(4, "Monday")], 1), 1);
  assert.equal(roomFor(member(4, "Monday"), [member(4, "Monday")], 3), 2);
  // Tuesdays are free, but this one needs Mondays too.
  assert.equal(roomFor(member(8, "Monday", "Tuesday"), [member(1, "Monday")], 1), 0);
  // One person can't use two units on the same day: 4 + 4 of the 8 Mondays go here.
  const both = member(8, "Monday", "Tuesday");
  assert.equal(roomFor(member(1, "Monday"), [both, member(4, "Monday")], 2), 0);
});

test("the count matches handing the days out for real", () => {
  // Max flow: each member takes at most 4 of a weekday, each weekday has 4 per unit.
  const everyoneFits = (members, units) => {
    const given = members.map(() => Array(7).fill(0));
    const free = Array(7).fill(4 * units);
    const place = (m, seen) => {
      for (const day of members[m].weekdays.map((d) => WEEKDAYS.indexOf(d))) {
        if (seen.has(day) || given[m][day] >= 4) continue;
        seen.add(day);
        const moved = free[day] > 0 ? (free[day]--, true) : members.some((_, other) => {
          if (other === m || !given[other][day]) return false;
          given[other][day]--;
          if (place(other, seen)) return true;
          given[other][day]++;
          return false;
        });
        if (moved) return ++given[m][day], true;
      }
      return false;
    };
    return members.every((m, i) => Array.from({ length: m.daysPerMonth }).every(() => place(i, new Set())));
  };
  let seed = 7;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const randomMember = () => {
    const weekdays = WEEKDAYS.slice(0, 4).filter(() => random(2));
    if (!weekdays.length) weekdays.push("Monday");
    return member(1 + random(weekdays.length * 4), ...weekdays);
  };
  for (let round = 0; round < 1500; round += 1) {
    const units = 1 + random(3);
    const members = [];
    for (let i = 0; i < 6; i += 1) {
      const next = randomMember();
      const fits = everyoneFits([...members, next], units);
      assert.equal(roomFor(next, members, units) > 0, fits, JSON.stringify({ units, members, next }));
      if (fits) members.push(next);
    }
  }
});

// ── The host's add, edit and delete ──────────────────────────────────────────
const WEEK = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
const input = (extra = {}) => ({
  monthlyPrice: 300, daysPerMonth: 10, weekdays: WEEK, openTime: "09:00", closeTime: "17:00", places: 2, ...extra,
});
const chain = (value) => ({ select: () => chain(value), sort: () => chain(value), lean: async () => value, then: (ok, fail) => Promise.resolve(value).then(ok, fail) });
let host;
let plans;
let members;
let writes;
let deleted;
Property.findById = () => chain({ _id: LISTING, host, listingType: "single", unitsCount: 1, availability: { openDays: WEEK } });
MembershipPlan.countDocuments = async () => plans.length;
MembershipPlan.find = () => chain(plans);
MembershipPlan.create = async (doc) => {
  writes.push(doc);
  return { ...doc, _id: P2 };
};
MembershipPlan.findOneAndUpdate = async (filter, update, options) => {
  writes.push({ filter, update, options });
  return options.upsert || plans.some((p) => p._id === filter._id) ? { ...update.$set, _id: filter._id || P1 } : null;
};
MembershipPlan.deleteOne = async ({ _id }) => deleted.push(_id);
Membership.find = () => chain(members);
test.beforeEach(() => {
  host = HOST;
  plans = [{ _id: P1 }, { _id: P2 }];
  members = [];
  writes = [];
  deleted = [];
});

const app = express();
app.use(express.json());
app.use("/memberships", require("../routes/memberships"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((resolve) => server.on("listening", resolve));
test.after(() => server.close());
const call = async (method, url, body) => {
  await ready;
  const res = await fetch(`http://127.0.0.1:${server.address().port}/memberships/plans/${LISTING}${url}`, {
    method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

test("a host adds a named plan, up to six", async () => {
  const res = await call("POST", "", input({ name: `  ${"n".repeat(70)}`, host: "64b0000000000000000000ff" }));
  assert.equal(res.status, 200);
  assert.equal(res.body.plan.id, P2);
  assert.equal(res.body.plan.name, "n".repeat(60));
  assert.equal(writes[0].host, HOST);
  plans = Array.from({ length: 6 }, (_, i) => ({ _id: String(i) }));
  assert.match((await call("POST", "", input())).body.error, /up to 6/);
  assert.equal(writes.length, 1);
});

test("a host edits one plan; older pages edit the first or create it", async () => {
  assert.equal((await call("PUT", `/${P2}`, input({ name: "Part-time" }))).body.plan.id, P2);
  assert.equal((await call("PUT", "/64b0000000000000000000ee", input())).status, 404);
  assert.equal((await call("PUT", "/nope", input())).status, 400);
  assert.equal((await call("PUT", "", input())).status, 200);
  const old = writes.at(-1);
  assert.deepEqual(old.filter, { property: LISTING });
  assert.deepEqual([old.options.upsert, old.options.sort], [true, { createdAt: 1, _id: 1 }]);
  assert.ok(!("name" in old.update.$set)); // they don't know about names, so they keep it
});

test("a plan is deleted only when nobody is on it", async () => {
  members = [{ plan: P2 }];
  const refused = await call("DELETE", `/${P2}`);
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /Taking new members/);
  assert.equal((await call("DELETE", `/${P1}`)).status, 200);
  members = [{}]; // joined before memberships said which plan: the first
  assert.equal((await call("DELETE", `/${P1}`)).status, 409);
  assert.equal((await call("DELETE", "/64b0000000000000000000ee")).status, 404);
  assert.deepEqual(deleted, [P1]);
});

test("nothing on someone else's listing", async () => {
  host = "64b0000000000000000000ff";
  for (const [method, url] of [["POST", ""], ["PUT", ""], ["PUT", `/${P1}`], ["DELETE", `/${P1}`]]) {
    assert.equal((await call(method, url, input())).status, 404);
  }
  assert.equal(writes.length + deleted.length, 0);
});

// ── The old index ────────────────────────────────────────────────────────────
test("only the old unique index is dropped, and running it again is harmless", async (t) => {
  t.mock.method(console, "log", () => {});
  const dropped = [];
  let indexes = [
    { name: "_id_", key: { _id: 1 } },
    { name: "property_1", key: { property: 1 }, unique: true },
    { name: "property_1_createdAt_1", key: { property: 1, createdAt: 1 } },
  ];
  t.mock.method(MembershipPlan.collection, "indexes", async () => indexes);
  t.mock.method(MembershipPlan.collection, "dropIndex", async (name) => {
    dropped.push(name);
    indexes = indexes.filter((index) => index.name !== name);
  });
  assert.equal(await dropOnePlanIndex(), true);
  assert.equal(await dropOnePlanIndex(), false);
  assert.deepEqual(dropped, ["property_1"]);
  t.mock.method(MembershipPlan.collection, "indexes", async () => {
    throw Object.assign(new Error("ns does not exist"), { codeName: "NamespaceNotFound" });
  });
  assert.equal(await dropOnePlanIndex(), false);
});
