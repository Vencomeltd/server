// Run with: node --test test/draftExpiry.test.js
// Real queries against an in-memory stand-in: nothing here touches a database or sends mail.
const test = require("node:test");
const assert = require("node:assert/strict");

const sent = [];
let failSend = false;
const emailPath = require.resolve("../utils/sendEmail");
require.cache[emailPath] = { id: emailPath, filename: emailPath, loaded: true, exports: async (msg) => { if (failSend) throw new Error("down"); sent.push(msg); } };
require("../models/EmailTemplate").find = () => ({ lean: async () => [] });
require("../models/SiteContent").findOne = () => ({ lean: async () => null });

const Draft = require("../models/Draft");
const { expireDrafts } = require("../utils/draftExpiry");

const now = new Date("2027-03-01T12:00:00Z");
const ago = (days) => new Date(now.getTime() - days * 86400000);
const host = { email: "host@example.test", firstName: "Sam" };
let drafts = [];
Draft.find = (filter) => ({ select: () => ({ populate: async () => drafts.filter((d) => d.updatedAt <= filter.updatedAt.$lte).map((d) => ({ ...d })) }) });
Draft.updateOne = async ({ _id }, update, options) => {
  assert.equal(options.timestamps, false); // warning must not count as an edit
  Object.assign(drafts.find((d) => d._id === _id), update);
};
Draft.deleteOne = async ({ _id, updatedAt }) => {
  const before = drafts.length;
  drafts = drafts.filter((d) => !(d._id === _id && d.updatedAt === updatedAt));
  return { deletedCount: before - drafts.length };
};
const ids = () => drafts.map((d) => d._id);

test.beforeEach(() => { sent.length = 0; failSend = false; });

test("a very old draft is warned first, never removed on the first run", async () => {
  drafts = [{ _id: "old", title: "Studio", host, updatedAt: ago(200), removalWarnedAt: null }, { _id: "new", title: "Desk", host, updatedAt: ago(5) }];
  assert.deepEqual(await expireDrafts(now), { warnings: 1, removed: 0 });
  assert.deepEqual(ids(), ["old", "new"]);
  assert.match(sent[0].subject, /removed on 8 March 2027/);
  assert.match(sent[0].html, /create-space\?draft=old/);
});

test("removed only once the 7 days are up, and not warned twice", async () => {
  drafts = [
    { _id: "waiting", host, updatedAt: ago(40), removalWarnedAt: ago(6) },
    { _id: "due", host, updatedAt: ago(40), removalWarnedAt: ago(7) },
  ];
  assert.deepEqual(await expireDrafts(now), { warnings: 0, removed: 1 });
  assert.deepEqual(ids(), ["waiting"]);
  assert.equal(sent.length, 0);
});

test("an edit after the warning restarts the clock", async () => {
  drafts = [{ _id: "edited", host, updatedAt: ago(25), removalWarnedAt: ago(40) }];
  assert.deepEqual(await expireDrafts(now), { warnings: 1, removed: 0 });
});

test("no email address or a failed send means the draft stays", async () => {
  drafts = [{ _id: "nohost", host: null, updatedAt: ago(90) }, { _id: "down", host, updatedAt: ago(90), removalWarnedAt: null }];
  failSend = true;
  assert.deepEqual(await expireDrafts(now), { warnings: 0, removed: 0 });
  assert.equal(drafts[1].removalWarnedAt, null);
});
