// Run with: node --test test/listingLease.test.js
// A listing's lease: opened only by its host or an admin, and never part of
// public listing data. Synthetic records; database, cache and storage are faked.
const test = require("node:test");
process.env.JWT_SECRET = "synthetic-test-secret";
process.env.R2_PUBLIC_URL = "https://files.synthetic.test";
const assert = require("node:assert/strict");
const { Readable } = require("node:stream");
const express = require("express");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");

const stub = (id, exports) => {
  const resolved = require.resolve(id);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
const auth = (req, res, next) => {
  const id = req.header("x-user");
  if (!id) return res.status(401).json({ error: "No token provided" });
  req.user = { id };
  next();
};
auth.blockDuringImpersonation = (_req, _res, next) => next();
auth.adminAuth = auth;
auth.requireAdminRole = () => (_req, _res, next) => next();
stub("../middleware/auth", auth);
stub("../utils/sendEmail", async () => {});
stub("../utils/stripeConnect", async () => {});

const cache = new Map();
const { client } = require("../utils/redisClient");
client.get = async (key) => cache.get(key) ?? null;
client.setEx = async (key, _ttl, value) => { cache.set(key, value); };
client.del = async (key) => { cache.delete(key); };

const storage = require("../utils/documentStorage");
let opened = [];
storage.getFile = async (key) => {
  opened.push(key);
  return { body: Readable.from([Buffer.from("LEASE-BYTES")]), contentType: "application/pdf", length: 11 };
};
let put = [];
storage.putFile = async (key, buffer, type) => { put.push({ key, type, text: buffer.toString() }); };
const realFetch = globalThis.fetch;
let outside = [];
globalThis.fetch = async (url, options) => {
  if (String(url).startsWith("http://127.0.0.1")) return realFetch(url, options);
  outside.push(String(url));
  return new Response("OLD-LEASE", { status: 200, headers: { "content-type": "application/pdf" } });
};

const Property = require("../models/Property");
const User = require("../models/User");
const id = () => String(new mongoose.Types.ObjectId());
const HOST = id(), OTHER_HOST = id(), ADMIN = id();
const KEY = "private/listing-leases/synthetic/lease.pdf";

const store = new Map();
const query = (value) => {
  const q = { select: () => q, populate: () => q, sort: () => q, skip: () => q, limit: () => q, lean: async () => value, then: (ok, fail) => Promise.resolve(value).then(ok, fail) };
  return q;
};
Property.findById = (docId) => query(store.get(String(docId)) || null);
Property.find = () => query([...store.values()]);
Property.countDocuments = async () => store.size;
Property.distinct = async () => [];
Property.exists = async () => null;
Property.prototype.save = async function save() { store.set(String(this._id), this); return this; };
User.findById = (userId) => query({ _id: userId, isAdmin: userId === ADMIN, isVerified: true });

const seed = (fields = {}) => {
  const doc = new Property({
    title: "Synthetic Studio", slug: "synthetic-studio", description: "Synthetic", host: HOST, isActive: true,
    location: { address: "1 Synthetic Street", city: "Testville", country: "UK" }, leaseAgreement: KEY, ...fields,
  });
  store.set(String(doc._id), doc);
  return doc;
};

const app = express();
app.use(express.json());
app.use("/properties", require("../routes/properties"));
app.use("/documents", require("../routes/adminDocuments"));
app.use("/upload", require("../routes/upload"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((resolve) => server.on("listening", resolve));
test.after(() => server.close());
test.beforeEach(() => { store.clear(); cache.clear(); opened = []; outside = []; put = []; });

const call = async (path, { user, token, method = "GET", body } = {}) => {
  await ready;
  return realFetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method,
    headers: {
      ...(body && { "Content-Type": "application/json" }),
      ...(user && { "x-user": user }),
      ...(token && { Authorization: `Bearer ${jwt.sign({ id: token }, process.env.JWT_SECRET)}` }),
    },
    body: body && JSON.stringify(body),
  });
};

test("only the host and admins can open a listing's lease", async () => {
  const listing = seed();
  const url = `/properties/${listing._id}/lease/file`;
  assert.equal((await call(url)).status, 401);
  assert.equal((await call(url, { user: OTHER_HOST })).status, 404);
  assert.deepEqual(opened, []);
  for (const user of [HOST, ADMIN]) {
    const res = await call(url, { user });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/pdf");
    assert.match(res.headers.get("content-disposition"), /attachment; filename="lease-agreement\.pdf"/);
    assert.match(res.headers.get("cache-control"), /no-store/);
    assert.equal(await res.text(), "LEASE-BYTES");
  }
});

test("a room opens its building's lease", async () => {
  const building = seed({ listingType: "building" });
  const room = seed({ listingType: "unit", parentBuilding: building._id, leaseAgreement: null });
  assert.equal(await (await call(`/properties/${room._id}/lease/file`, { user: HOST })).text(), "LEASE-BYTES");
  assert.deepEqual(opened, [KEY]);
});

test("a reference to another kind of file or another website is never opened", async () => {
  for (const ref of [null, "private/id-documents/someone/id.png", "private/qualifications/x/y.pdf", "admin-documents/backup.zip", "http://169.254.169.254/latest", "https://files.synthetic.test.evil.test/x.pdf"]) {
    const listing = seed({ leaseAgreement: ref });
    assert.equal((await call(`/properties/${listing._id}/lease/file`, { user: HOST })).status, 404, String(ref));
  }
  assert.deepEqual([opened, outside], [[], []]);
  assert.equal((await call("/properties/not-an-id/lease/file", { user: HOST })).status, 404);
});

test("a lease still at the site's own older address opens for its host", async () => {
  const listing = seed({ leaseAgreement: "https://files.synthetic.test/old.pdf" });
  assert.equal(await (await call(`/properties/${listing._id}/lease/file`, { user: HOST })).text(), "OLD-LEASE");
});

test("public listing data has no lease reference; the host and admins get it", async () => {
  const listing = seed();
  const path = `/properties/${listing._id}`;
  for (const options of [{}, { token: OTHER_HOST }]) {
    cache.clear();
    const text = await (await call(path, options)).text();
    assert.ok(text.includes("Synthetic Studio") && !text.includes("leaseAgreement") && !text.includes(KEY));
  }
  assert.ok(![...cache.values()].some((value) => value.includes(KEY)));
  for (const token of [HOST, ADMIN]) assert.equal((await (await call(path, { token })).json()).property.leaseAgreement, KEY);
  assert.ok(!(await (await call("/properties")).text()).includes(KEY));
});

test("copies cached before the change are cleaned", async () => {
  const old = { _id: id(), title: "Synthetic Studio", isActive: true, host: { _id: HOST }, leaseAgreement: KEY };
  cache.set(`property:${old._id}`, JSON.stringify(old));
  cache.set("properties:page:1:limit:20", JSON.stringify({ properties: [old, { ...old, host: undefined }] }));
  for (const path of [`/properties/${old._id}`, "/properties"]) {
    const text = await (await call(path)).text();
    assert.ok(text.includes('"cached":true') && !text.includes(KEY), path);
  }
});

test("saving a listing can't point its lease at another file", async () => {
  const listing = seed();
  const save = (value) => call(`/properties/${listing._id}`, { method: "PUT", user: HOST, body: { existingLeaseAgreement: value } });
  for (const value of ["private/id-documents/someone/id.png", "private/listing-leases/other/lease.pdf", "https://elsewhere.test/x.pdf", KEY]) {
    const res = await save(value);
    assert.equal(res.status, 200, await res.text());
    assert.equal(store.get(String(listing._id)).leaseAgreement, KEY);
  }
  await save("");
  assert.equal(store.get(String(listing._id)).leaseAgreement, null);
});

test("admin Website uploads lists and downloads private leases, not other private files", async () => {
  seed();
  for (const name of ["Draft", "Blog", "Booking", "User", "SupportTicket", "Category"]) require(`../models/${name}`).find = () => query([]);
  const { files } = await (await call("/documents/uploads?kind=leases", { user: ADMIN })).json();
  assert.deepEqual(files.map((f) => [f.url, f.name, f.usedFor, f.private]), [[KEY, "lease.pdf", "Synthetic Studio", true]]);
  const download = (ref) => call(`/documents/uploads/download?url=${encodeURIComponent(ref)}`, { user: ADMIN });
  assert.equal(await (await download(KEY)).text(), "LEASE-BYTES");
  assert.equal((await download("private/id-documents/someone/id.png")).status, 400);
});

// ── Leases of listings still in draft ────────────────────────────────────
const uploadLease = async (user, { type = "application/pdf", name = "my lease.pdf", actAs } = {}) => {
  await ready;
  const form = new FormData();
  form.append("file", new Blob(["DRAFT-LEASE"], { type }), name);
  return realFetch(`http://127.0.0.1:${server.address().port}/upload/lease`, { method: "POST", headers: { ...(user && { "x-user": user }), ...(actAs && { "x-act-as-host": actAs }) }, body: form });
};
const publish = (user, lease) => call("/properties", {
  method: "POST", user,
  body: {
    title: "Synthetic Tower", description: "Synthetic", listingType: "building", existingLeaseAgreement: lease,
    location: JSON.stringify({ address: "1 Synthetic Street", city: "Testville", country: "UK" }),
    coordinates: JSON.stringify({ latitude: 51.5, longitude: -0.1 }), features: "{}",
    existingImages: JSON.stringify(["https://files.synthetic.test/a-w1600.webp"]),
  },
});

test("a draft's lease is stored privately under its owner, never as a link", async () => {
  assert.equal((await uploadLease()).status, 401);
  assert.equal((await uploadLease(HOST, { type: "image/png", name: "x.png" })).status, 400);
  assert.equal(put.length, 0);
  const body = await (await uploadLease(HOST)).json();
  assert.match(body.ref, new RegExp(`^private/listing-leases/${HOST}/[0-9a-f-]{36}/my_lease.pdf$`));
  assert.ok(!JSON.stringify(body).includes("http"));
  assert.deepEqual(put.map((f) => [f.key, f.type, f.text]), [[body.ref, "application/pdf", "DRAFT-LEASE"]]);
  // An admin building a listing for a host stores it under the host; a host can't.
  assert.ok((await (await uploadLease(ADMIN, { actAs: HOST })).json()).ref.startsWith(`private/listing-leases/${HOST}/`));
  assert.equal((await uploadLease(OTHER_HOST, { actAs: HOST })).status, 403);
});

test("publishing keeps the owner's own draft lease, and nobody else's", async () => {
  const { ref } = await (await uploadLease(HOST)).json();
  const res = await publish(HOST, ref);
  assert.equal(res.status, 201, await res.clone().text());
  assert.equal([...store.values()][0].leaseAgreement, ref);
  store.clear();
  for (const bad of [ref.replace(HOST, OTHER_HOST), KEY, "private/id-documents/someone/id.png", "https://elsewhere.test/x.pdf"]) {
    assert.equal((await publish(HOST, bad)).status, 400, bad);
  }
  assert.equal(store.size, 0);
});

test("an older draft's public lease is published as a private copy", async () => {
  const res = await publish(HOST, "https://files.synthetic.test/1796000000000-9-old.pdf");
  assert.equal(res.status, 201, await res.clone().text());
  const saved = [...store.values()][0].leaseAgreement;
  assert.match(saved, /^private\/listing-leases\/[0-9a-f-]{36}\/1796000000000-9-old\.pdf$/);
  assert.deepEqual(put.map((f) => [f.key, f.type, f.text]), [[saved, "application/pdf", "OLD-LEASE"]]);
});
