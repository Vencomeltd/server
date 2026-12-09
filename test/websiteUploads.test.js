// Run with: node --test test/websiteUploads.test.js
// Admin -> Documents -> Website uploads. Synthetic data, no database or storage.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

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
model("Property", [
  { title: "Synthetic Studio", coverImage: `${F}/1796000000000-123-front-w1600.webp`, images: [`${F}/1796000000000-123-front-w1600.webp`], leaseAgreement: `${F}/1796000000000-9-terms.pdf` },
]);
model("Draft", [{ title: "Half done", formData: { photos: [`${F}/draft.jpg`], note: "not a file" } }]);
model("Blog", [{ title: "Synthetic post", coverImage: `${F}/cover.png`, content: `<p><img src="${F}/inline.jpg"></p>` }]);
model("Booking", [{ property: { title: "Synthetic Studio" }, guest: { firstName: "Syn" }, leaseUrl: `${F}/signed.pdf` }]);
model("User", [
  { firstName: "Syn", profileImage: "https://www.gravatar.com/avatar/0?d=mp", businessVerification: { idDocument: `${F}/id.jpg` } },
]);
model("SupportTicket", [{ subject: "Help", messages: [{ attachments: [`${F}/screenshot.png`] }] }]);
model("Category", []);

const app = express();
app.use("/documents", require("../routes/adminDocuments"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((resolve) => server.on("listening", resolve));
test.after(() => server.close());
const get = async (query) => {
  await ready;
  const res = await fetch(`http://127.0.0.1:${server.address().port}/documents/uploads${query}`);
  return { status: res.status, body: await res.json() };
};

test("lists each upload once, with what it belongs to, for full admins only", async () => {
  const { status, body } = await get("");
  assert.equal(status, 200);
  assert.deepEqual(body.counts, { all: 8, listings: 2, blogs: 2, leases: 2, other: 2 });
  const photo = body.files.find((f) => f.name === "front.webp");
  assert.deepEqual([photo.kind, photo.type, photo.usedFor], ["listings", "image", "Synthetic Studio"]);
  assert.ok(!body.files.some((f) => f.url.includes("gravatar")));
  assert.deepEqual(gates, [[]]); // no extra roles: full admin only
});

test("filters by kind and searches by name or owner", async () => {
  const leases = await get("?kind=leases");
  assert.deepEqual(leases.body.files.map((f) => f.name).sort(), ["signed.pdf", "terms.pdf"]);
  const found = await get("?q=half%20done");
  assert.deepEqual(found.body.files.map((f) => f.name), ["draft.jpg"]);
  assert.equal((await get("?page=99")).body.page, 1);
});
