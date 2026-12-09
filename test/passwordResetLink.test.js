// Run with: node --test test/passwordResetLink.test.js
// The emailed password reset link: single use, newest only, never kept in the
// email log. Redis, email and the database are stubbed; the account is synthetic.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const express = require("express");

const stub = (relPath, exports) => {
  const resolved = require.resolve(path.join(__dirname, relPath));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
let sent = [];
stub("../utils/sendEmail", async (message) => sent.push(message));
const pass = (_req, _res, next) => next();
stub("../middleware/rateLimiter", { authLimiter: pass, otpLimiter: pass });

const { client } = require("../utils/redisClient");
const store = new Map();
client.setEx = async (key, _ttl, value) => store.set(key, value);
client.get = async (key) => store.get(key) ?? null;
client.del = async (key) => (store.delete(key) ? 1 : 0);

const User = require("../models/User");
const user = { email: "host@synthetic.test", password: "old", save: async () => {} };
User.findOne = async ({ email }) => (email === user.email ? user : null);

const app = express();
app.use(express.json());
app.use("/auth", require("../routes/auth"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((resolve) => server.on("listening", resolve));
test.after(() => server.close());
test.beforeEach(() => {
  sent = [];
  store.clear();
  user.password = "old";
});

const post = async (route, body) => {
  await ready;
  const res = await fetch(`http://127.0.0.1:${server.address().port}/auth/${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};
const requestLink = async () => {
  await post("forgot-password", { email: user.email });
  return sent.at(-1).html.match(/forgot-password#token=([a-f0-9]{64})/)[1];
};
const reset = (linkToken, password = "synthetic-new-value") =>
  post("reset-password", { linkToken, password, confirmPassword: password });

test("the link sets a new password once", async () => {
  const token = await requestLink();
  assert.equal((await reset(token)).status, 200);
  assert.notEqual(user.password, "old");
  assert.equal((await reset(token)).status, 400);
});

test("only the newest link works", async () => {
  const first = await requestLink();
  const second = await requestLink();
  assert.equal((await reset(first)).status, 400);
  assert.equal(user.password, "old");
  assert.equal((await reset(second)).status, 200);
});

test("a made-up token is refused, and a short password does not use the link up", async () => {
  const token = await requestLink();
  assert.equal((await reset("0".repeat(64))).status, 400);
  assert.equal((await reset(token, "short")).status, 400);
  assert.equal((await reset(token)).status, 200);
});

test("neither the link, its token nor the code is kept in the email log or Redis", async () => {
  const token = await requestLink();
  const { logHtml, html } = sent[0];
  const code = html.match(/letter-spacing:6px;">(\d{6})</)[1];
  assert.ok(!logHtml.includes(token) && !logHtml.includes(code));
  assert.ok([...store].every(([key, value]) => !key.includes(token) && value !== token));
});

test("an unknown email gets the same answer and no email", async () => {
  const known = await post("forgot-password", { email: user.email });
  sent = [];
  const unknown = await post("forgot-password", { email: "nobody@synthetic.test" });
  assert.deepEqual(unknown.body, known.body);
  assert.equal(sent.length, 0);
});
