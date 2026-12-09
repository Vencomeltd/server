// Run with: node --test test/conversationAccess.test.js
// Only a conversation's host and guest can read it or write into it. Synthetic
// data, no database connection.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const authId = require.resolve("../middleware/auth");
let userId;
require.cache[authId] = { id: authId, filename: authId, loaded: true, exports: (req, _res, next) => { req.user = { id: userId }; next(); } };

const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const ID = "a".repeat(24);
const chain = (value) => {
  const q = { select: () => q, populate: () => q, sort: () => q, lean: () => q, then: (ok, no) => Promise.resolve(value).then(ok, no) };
  return q;
};
Conversation.findById = (id) => chain(id === ID ? { _id: ID, host: "host", guest: "guest" } : null);
let writes = 0;
Message.find = () => chain([{ _id: "m1", text: "Private" }]);
Message.create = async (doc) => { writes += 1; return doc; };
Message.updateMany = async () => { writes += 1; };

const app = express();
app.use(express.json());
app.set("io", { to: () => ({ emit: () => {} }) });
app.use("/chat", require("../routes/chat"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((resolve) => server.on("listening", resolve));
test.after(() => server.close());
const call = async (as, method, path, body) => {
  await ready;
  userId = as;
  const res = await fetch(`http://127.0.0.1:${server.address().port}/chat${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  return res.status;
};

test("someone else cannot read, send or mark read", async () => {
  writes = 0;
  assert.equal(await call("stranger", "GET", `/${ID}`), 403);
  assert.equal(await call("stranger", "POST", `/${ID}`, { text: "Hello" }), 403);
  assert.equal(await call("stranger", "POST", `/read/${ID}`), 403);
  assert.equal(await call("host", "GET", `/${"b".repeat(24)}`), 403);
  assert.equal(writes, 0);
});

test("the host and the guest still can", async () => {
  for (const as of ["host", "guest"]) {
    assert.equal(await call(as, "GET", `/${ID}`), 200);
    assert.equal(await call(as, "POST", `/${ID}`, { text: "Hello" }), 201);
  }
});
