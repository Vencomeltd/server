// Run with: node --test test/uploadsPickerDownload.test.js
// The reusable-picture picker and the Website uploads download. Synthetic data,
// no database and no storage: the storage host is faked.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

process.env.R2_PUBLIC_URL = "https://files.synthetic.test";

const gates = [];
const authId = require.resolve("../middleware/auth");
const pass = (req, _res, next) => { req.user = { id: "synthetic-admin" }; next(); };
require.cache[authId] = {
  id: authId, filename: authId, loaded: true,
  exports: Object.assign(pass, { adminAuth: pass, requireAdminRole: (...roles) => { gates.push(roles); return (_req, _res, next) => next(); } }),
};

const chain = (value) => {
  const q = { select: () => q, sort: () => q, populate: () => q, lean: async () => value };
  return q;
};
const F = "https://files.synthetic.test";
const model = (name, docs) => { require(`../models/${name}`).find = () => chain(docs); };
model("Property", [{ title: "Synthetic Studio", coverImage: `${F}/1796000000000-123-front-w1600.webp`, images: [`${F}/1796000000000-123-front-w1600.webp`, `${F}/room.jpg`], video: `${F}/tour.mp4`, leaseAgreement: `${F}/terms.pdf` }]);
model("Blog", [{ title: "Synthetic post", coverImage: `${F}/cover.png`, content: `<p><img src="${F}/inline.jpg"></p>` }]);
model("Category", [{ name: "Studios", image: `${F}/studios.jpg`, subcategories: [{ image: `${F}/sub.jpg` }] }]);
// Not offered by the picker, whatever they hold:
model("User", [{ profileImage: `${F}/face.jpg`, businessVerification: { idDocument: `${F}/id.jpg` } }]);
model("Booking", [{ leaseUrl: `${F}/signed.pdf`, deposit: { claim: { photoUrls: [`${F}/damage.jpg`] } } }]);
model("SupportTicket", [{ subject: "Help", messages: [{ attachments: [`${F}/screenshot.png`] }] }]);
model("Draft", []);

const gatesBefore = gates.length;
const pickerRouter = require("../routes/adminUploadImages");
const pickerGates = gates.length - gatesBefore;

const app = express();
app.use("/images", pickerRouter);
app.use("/documents", require("../routes/adminDocuments"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((resolve) => server.on("listening", resolve));
test.after(() => server.close());

// Only the fake storage host is intercepted; calls to the test server go through.
const realFetch = global.fetch;
const storageCalls = [];
let storageReply = () => new Response("synthetic-image-bytes", { status: 200, headers: { "content-type": "image/png" } });
global.fetch = (url, options) => {
  if (String(url).startsWith("http://127.0.0.1")) return realFetch(url, options);
  storageCalls.push(String(url));
  return Promise.resolve(storageReply());
};
const call = async (path) => {
  await ready;
  return realFetch(`http://127.0.0.1:${server.address().port}${path}`);
};

test("the picker offers only listing, blog and category pictures, to any admin", async () => {
  assert.equal(pickerGates, 0); // adminAuth only: content staff can use it too
  const body = await (await call("/images")).json();
  assert.deepEqual(body.files.map((f) => f.name).sort(), ["cover.png", "front.webp", "inline.jpg", "room.jpg", "studios.jpg", "sub.jpg"]);
  const labels = Object.fromEntries(body.files.map((f) => [f.name, f.label]));
  assert.deepEqual([labels["front.webp"], labels["cover.png"], labels["studios.jpg"]], ["Listing photo", "Blog image", "Category image"]);
});

test("the picker never offers ID documents, profile photos, leases, videos, claim photos or attachments", async () => {
  const names = (await (await call("/images")).json()).files.map((f) => f.name);
  for (const hidden of ["id.jpg", "face.jpg", "terms.pdf", "signed.pdf", "tour.mp4", "damage.jpg", "screenshot.png"]) {
    assert.ok(!names.includes(hidden), `${hidden} must not be offered`);
  }
});

test("the picker searches by name or owner", async () => {
  const found = await (await call("/images?q=synthetic%20post")).json();
  assert.deepEqual(found.files.map((f) => f.name).sort(), ["cover.png", "inline.jpg"]);
});

test("download sends the file as an attachment under its display name", async () => {
  const res = await call(`/documents/uploads/download?url=${encodeURIComponent(`${F}/1796000000000-123-front.png`)}`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-disposition"), /^attachment; filename="front\.png"/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await res.text(), "synthetic-image-bytes");
});

test("download refuses any address that isn't this site's storage, without fetching it", async () => {
  storageCalls.length = 0;
  for (const url of ["https://evil.test/x.png", "http://169.254.169.254/latest/meta-data", `${F}.evil.test/x.png`, "not a url", ""]) {
    assert.equal((await call(`/documents/uploads/download?url=${encodeURIComponent(url)}`)).status, 400, url);
  }
  assert.deepEqual(storageCalls, []);
});

test("download reports a missing file", async () => {
  storageReply = () => new Response("gone", { status: 404 });
  assert.equal((await call(`/documents/uploads/download?url=${encodeURIComponent(`${F}/missing.png`)}`)).status, 404);
});
