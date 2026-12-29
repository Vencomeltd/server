// Run with: node --test test/memberDayConflicts.test.js
// Which member days a host's new blocks sit over. Synthetic data, no database.
const test = require("node:test");
const assert = require("node:assert/strict");
const MembershipDay = require("../models/MembershipDay");
const { londonDate, nextDate } = require("../utils/londonDay");
const { memberDaysUnderNewBlocks } = require("../utils/memberDayConflicts");

const day = (n) => {
  let key = londonDate(new Date());
  for (let i = 0; i < n; i++) key = nextDate(key);
  return key;
};
const block = (from, to, extra = {}) => ({ start: new Date(`${day(from)}T00:00:00Z`), end: new Date(`${day(to)}T00:00:00Z`), reason: "personal", ...extra });

let picked;
MembershipDay.find = (filter) => ({
  lean: async () => picked.filter((d) => d.date >= filter.date.$gte),
});
test.beforeEach(() => {
  picked = [
    { date: day(3), unitIndex: 1 },
    { date: day(5), unitIndex: 2 },
    { date: day(20), unitIndex: 1 },
    { date: "2020-01-06", unitIndex: 1 }, // already past
  ];
});

test("a new block over picked days lists them, once each and in order", async () => {
  assert.deepEqual(await memberDaysUnderNewBlocks("p", [], [block(2, 6)]), [day(3), day(5)]);
});

test("a block that was already there is not warned about again", async () => {
  const old = block(2, 6);
  assert.deepEqual(await memberDaysUnderNewBlocks("p", [old], [old, block(19, 21)]), [day(20)]);
  assert.deepEqual(await memberDaysUnderNewBlocks("p", [old], [old]), []);
});

test("bookings and synced calendar blocks are not the host's choice", async () => {
  const synced = [block(2, 6, { reason: "booked" }), block(2, 6, { reason: "external" })];
  assert.deepEqual(await memberDaysUnderNewBlocks("p", [], synced), []);
});

test("a block on one unit only matters to members on that unit", async () => {
  assert.deepEqual(await memberDaysUnderNewBlocks("p", [], [block(2, 6, { unitIndex: 2 })]), [day(5)]);
});

test("a block with no picked days under it gives no warning", async () => {
  assert.deepEqual(await memberDaysUnderNewBlocks("p", [], [block(8, 10)]), []);
});
