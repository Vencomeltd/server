// Admin read access to host/guest conversations: list, open, and nothing is changed.
// Synthetic data, no database connection.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const gates = [];
const authId = require.resolve("../middleware/auth");
const pass = (req, _res, next) => { req.user = { id: "synthetic-admin" }; next(); };
require.cache[authId] = {
  id: authId, filename: authId, loaded: true,
  exports: Object.assign(pass, { adminAuth: pass, requireAdminRole: (...roles) => (req, res, next) => { gates.push([req.baseUrl, roles]); next(); } }),
};

const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const ID = "a".repeat(24);
const seen = { filter: null, writes: 0 };
const chain = (value) => {
  const q = { sort: () => q, skip: () => q, limit: () => q, populate: () => q, select: () => q, then: (ok, no) => Promise.resolve(value).then(ok, no) };
  return q;
};
const conversation = { _id: ID, lastMessage: "Is it free on Friday?", host: { email: "host@synthetic.test" }, guest: { email: "guest@synthetic.test" } };
Conversation.find = (filter) => { seen.filter = filter; return chain([conversation]); };
Conversation.countDocuments = async () => 31;
Conversation.findById = (id) => chain(id === ID ? conversation : null);
Message.find = () => chain([{ _id: "m1", text: "Is it free on Friday?" }]);
Message.updateMany = async () => { seen.writes += 1; };

const app = express();
app.use(express.json());
app.use("/admin", require("../routes/admin"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((resolve) => server.on("listening", resolve));
test.after(() => server.close());
const get = async (path) => {
  await ready;
  const res = await fetch(`http://127.0.0.1:${server.address().port}/admin${path}`);
  return { status: res.status, body: await res.json() };
};

test("lists conversations with pages, behind the support role", async () => {
  const res = await get("/conversations");
  assert.equal(res.status, 200);
  assert.equal(res.body.conversations.length, 1);
  assert.deepEqual([res.body.total, res.body.pages, res.body.page], [31, 2, 1]);
  assert.deepEqual(seen.filter, {});
  assert.ok(gates.some(([base, roles]) => base === "/admin/conversations" && roles.includes("support")));
});

test("opens one conversation without marking anything read", async () => {
  const res = await get(`/conversations/${ID}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.messages[0].text, "Is it free on Friday?");
  assert.equal(seen.writes, 0);
});

test("bad or unknown ids are refused", async () => {
  assert.equal((await get("/conversations/nope")).status, 400);
  assert.equal((await get(`/conversations/${"b".repeat(24)}`)).status, 404);
});
