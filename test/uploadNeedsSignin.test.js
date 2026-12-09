// Run with: node --test test/uploadNeedsSignin.test.js
// POST /api/upload only takes files from signed-in users, and refuses before any
// file is read. Synthetic data, no storage.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

process.env.JWT_SECRET = "synthetic-secret";
const r2Id = require.resolve("../utils/uploadService");
const stored = [];
require.cache[r2Id] = { id: r2Id, filename: r2Id, loaded: true, exports: Object.assign(async (path, name) => { stored.push(name); return { location: `https://files.synthetic.test/${name}`, key: name }; }, { deleteFromR2: async () => {} }) };

require("../models/User").findById = () => ({ select: async () => ({ _id: "a".repeat(24) }) });

const app = express();
app.use("/upload", require("../routes/upload"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((resolve) => server.on("listening", resolve));
test.after(() => server.close());

const upload = async (headers = {}) => {
  await ready;
  const form = new FormData();
  form.append("file", new Blob(["synthetic"], { type: "image/png" }), "photo.png");
  const res = await fetch(`http://127.0.0.1:${server.address().port}/upload`, { method: "POST", headers, body: form });
  return res.status;
};

test("no sign-in, or a bad token, is refused and nothing is stored", async () => {
  assert.equal(await upload(), 401);
  assert.equal(await upload({ Authorization: "Bearer not-a-token" }), 401);
  assert.deepEqual(stored, []);
});

test("a signed-in user can still upload", async () => {
  const token = jwt.sign({ id: "a".repeat(24) }, process.env.JWT_SECRET);
  assert.equal(await upload({ Authorization: `Bearer ${token}` }), 200);
  assert.equal(stored.length, 1);
});
