// Run with: node --test test/listingCategories.test.js
// A published listing's categories can be changed from the edit route. DB
// calls are stubbed and the listing is synthetic.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const authId = require.resolve("../middleware/auth");
const auth = (req, _res, next) => {
  req.user = { id: "64b0000000000000000000a2" };
  next();
};
auth.blockDuringImpersonation = (_req, _res, next) => next();
require.cache[authId] = { id: authId, filename: authId, loaded: true, exports: auth };
const { client } = require("../utils/redisClient");
client.del = async () => {};

const Property = require("../models/Property");
const Category = require("../models/Category");
Property.exists = async () => null; // the listing has no slug yet

const FIRST = "64b0000000000000000000c1";
const SECOND = "64b0000000000000000000c2";
const UNKNOWN = "64b0000000000000000000c9";
Category.countDocuments = async ({ _id }) => _id.$in.filter((id) => [FIRST, SECOND].includes(id)).length;

const app = express();
app.use(express.json());
app.use("/properties", require("../routes/properties"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((resolve) => server.on("listening", resolve));
test.after(() => server.close());

const update = async (body) => {
  const doc = {
    _id: "64b0000000000000000000a1",
    title: "Synthetic studio",
    host: "64b0000000000000000000a2",
    category: FIRST,
    categories: [FIRST],
    location: {},
    coordinates: { latitude: 51.5, longitude: -0.1 },
    pricing: {},
    save: async () => doc,
  };
  Property.findById = async () => doc;
  await ready;
  const res = await fetch(`http://127.0.0.1:${server.address().port}/properties/${doc._id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, doc };
};

test("saves every category and makes the first the main one", async () => {
  const { status, doc } = await update({ categories: JSON.stringify([SECOND, FIRST, SECOND]) });
  assert.equal(status, 200);
  assert.deepEqual(doc.categories, [SECOND, FIRST]);
  assert.equal(doc.category, SECOND);
});

test("leaves categories alone when not sent", async () => {
  const { status, doc } = await update({ title: "Renamed" });
  assert.equal(status, 200);
  assert.deepEqual(doc.categories, [FIRST]);
});

test("rejects empty, malformed and unknown categories", async () => {
  for (const categories of ["[]", "not json", JSON.stringify(["abc"]), JSON.stringify([FIRST, UNKNOWN])]) {
    const { status, doc } = await update({ categories });
    assert.equal(status, 400, categories);
    assert.deepEqual(doc.categories, [FIRST]);
  }
});
