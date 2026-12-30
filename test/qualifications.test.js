// Run with: node --test test/qualifications.test.js
// A guest's own qualification files: who can add, see and remove them. All
// data is synthetic; the database and file storage are stubbed.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Readable } = require("node:stream");
const express = require("express");

const GUEST = "64c0000000000000000000b1";
const HOST = "64c0000000000000000000b2";
const STRANGER = "64c0000000000000000000b3";
const ADMIN = "64c0000000000000000000b4";

const stub = (file, exports) => {
  const id = require.resolve(path.join(__dirname, file));
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
const auth = (req, _res, next) => {
  req.user = { id: req.header("x-test-user") };
  next();
};
auth.blockDuringImpersonation = (_req, _res, next) => next();
stub("../middleware/auth", auth);
const stored = new Map();
stub("../utils/documentStorage", {
  putFile: async (key, buffer, type) => stored.set(key, { buffer, type }),
  getFile: async (key) => ({ body: Readable.from(stored.get(key).buffer), contentType: stored.get(key).type, length: stored.get(key).buffer.length }),
  deleteFile: async (key) => stored.delete(key),
});

const Booking = require("../models/Booking");
const Qualification = require("../models/Qualification");
const User = require("../models/User");
let bookingStatus = "pending";
Booking.exists = async (q) => String(q.guest) === GUEST && String(q.host) === HOST && q.status.$in.includes(bookingStatus);
User.findById = (id) => ({ select: async () => ({ isAdmin: id === ADMIN }) });
let rows = [];
const owned = (q) => rows.filter((r) => (!q.user || String(r.user) === String(q.user)) && (!q._id || String(r._id) === String(q._id)));
Qualification.find = (q) => Object.assign(Promise.resolve(owned(q)), { sort: async () => owned(q) });
Qualification.findOne = async (q) => owned(q)[0] || null;
Qualification.findById = async (id) => owned({ _id: id })[0] || null;
Qualification.countDocuments = async (q) => owned(q).length;
Qualification.deleteOne = async (q) => { rows = rows.filter((r) => String(r._id) !== String(q._id)); };
Qualification.create = async (doc) => {
  const row = new Qualification(doc);
  await row.validate();
  rows.push(row);
  return row;
};
const { deleteQualificationsOf } = require("../utils/qualifications");

const app = express();
app.use("/qualifications", require("../routes/qualifications"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((resolve) => server.on("listening", resolve));
test.after(() => server.close());
test.beforeEach(() => { rows = []; stored.clear(); bookingStatus = "pending"; });

const call = async (user, url, options = {}) => {
  await ready;
  return fetch(`http://127.0.0.1:${server.address().port}/qualifications${url}`, { ...options, headers: { "x-test-user": user } });
};
const add = (user, { title = "Massage diploma", name = "diplôme.pdf", type = "application/pdf", size = 4 } = {}) => {
  const body = new FormData();
  body.append("title", title);
  body.append("file", new Blob([Buffer.alloc(size, 1)], { type }), name);
  return call(user, "/", { method: "POST", body });
};

test("a guest adds, lists, downloads and removes a qualification", async () => {
  const res = await add(GUEST);
  assert.equal(res.status, 201);
  const saved = await res.json();
  assert.equal(saved.title, "Massage diploma");
  assert.equal(saved.fileName, "diplôme.pdf", "accented names stay readable");
  assert.equal(saved.file, undefined, "the storage key is never returned");
  assert.equal((await (await call(GUEST, "/")).json()).length, 1);
  const file = await call(GUEST, `/${saved._id}/file`);
  assert.equal(file.status, 200);
  assert.match(file.headers.get("content-disposition"), /^attachment/);
  assert.equal((await file.arrayBuffer()).byteLength, 4);
  assert.equal((await call(GUEST, `/${saved._id}`, { method: "DELETE" })).status, 200);
  assert.equal(stored.size, 0);
  assert.equal(rows.length, 0);
});

test("a host sees them only through a live booking", async () => {
  const { _id } = await (await add(GUEST)).json();
  assert.equal((await (await call(HOST, `/guest/${GUEST}`)).json()).length, 1);
  assert.equal((await call(HOST, `/${_id}/file`)).status, 200);
  assert.equal((await call(HOST, `/${_id}`, { method: "DELETE" })).status, 404);
  assert.equal(rows.length, 1);
  bookingStatus = "declined";
  assert.equal((await call(HOST, `/guest/${GUEST}`)).status, 403);
  assert.equal((await call(HOST, `/${_id}/file`)).status, 404);
});

test("a stranger sees nothing, an admin can look", async () => {
  const { _id } = await (await add(GUEST)).json();
  assert.equal((await call(STRANGER, `/guest/${GUEST}`)).status, 403);
  assert.equal((await call(STRANGER, `/${_id}/file`)).status, 404);
  assert.equal((await call(ADMIN, `/guest/${GUEST}`)).status, 200);
});

test("wrong type, too big, unnamed and too many are refused", async () => {
  assert.equal((await add(GUEST, { type: "text/html", name: "a.html" })).status, 400);
  assert.equal((await add(GUEST, { size: 5 * 1024 * 1024 + 1 })).status, 400);
  assert.equal((await add(GUEST, { title: " " })).status, 400);
  assert.equal((await call(GUEST, "/not-an-id/file")).status, 404);
  for (let i = 0; i < 10; i += 1) assert.equal((await add(GUEST)).status, 201);
  assert.equal((await add(GUEST)).status, 400);
});

test("closing an account removes its files", async () => {
  await add(GUEST);
  await deleteQualificationsOf(GUEST);
  assert.equal(rows.length, 0);
  assert.equal(stored.size, 0);
});
