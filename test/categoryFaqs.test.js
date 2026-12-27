// Run with: node --test test/categoryFaqs.test.js
// Per-category FAQ lists: cleaned before saving, saved through the admin
// create and update routes. The database is stubbed; the categories are made up.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const authId = require.resolve("../middleware/auth");
const pass = (_req, _res, next) => next();
require.cache[authId] = { id: authId, filename: authId, loaded: true, exports: Object.assign(pass, { adminAuth: pass, requireAdminRole: () => pass }) };
const Category = require("../models/Category");
const { cleanFaqs, MAX_FAQS } = require("../utils/categoryFaqs");

test("empty rows are dropped and text is trimmed and limited", () => {
  const long = "x".repeat(5000);
  const out = cleanFaqs([
    { question: "  How much?  ", answer: " From 20 pounds an hour. " },
    { question: "No answer", answer: "   " },
    { question: "", answer: "No question" },
    { question: long, answer: long },
    null,
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { question: "How much?", answer: "From 20 pounds an hour." });
  assert.equal(out[1].question.length, 200);
  assert.equal(out[1].answer.length, 1500);
});

test("not a list means no FAQs, and the list is capped", () => {
  assert.deepEqual(cleanFaqs(undefined), []);
  assert.deepEqual(cleanFaqs("text"), []);
  const many = Array.from({ length: 40 }, (_, i) => ({ question: `Q${i}`, answer: `A${i}` }));
  assert.equal(cleanFaqs(many).length, MAX_FAQS);
});

const app = express();
app.use(express.json());
app.use("/admin", require("../routes/admin"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((resolve) => server.on("listening", resolve));
test.after(() => server.close());
const send = async (method, url, body) => {
  await ready;
  const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};

test("creating a category saves cleaned FAQs", async () => {
  Category.findOne = async () => null;
  let created;
  Category.create = async (doc) => { created = doc; return doc; };
  const res = await send("POST", "/admin/categories", {
    name: "Synthetic category", description: "Text",
    faqs: [{ question: " Is parking free? ", answer: "Yes." }, { question: "", answer: "dropped" }],
  });
  assert.equal(res.status, 201);
  assert.deepEqual(created.faqs, [{ question: "Is parking free?", answer: "Yes." }]);
});

test("updating a category changes FAQs only when they are sent", async () => {
  let update;
  Category.findByIdAndUpdate = async (_id, doc) => { update = doc; return { _id: "synthetic", ...doc }; };
  await send("PATCH", "/admin/categories/synthetic", { description: "New text" });
  assert.equal("faqs" in update, false);
  await send("PATCH", "/admin/categories/synthetic", { faqs: [{ question: "Q?", answer: "A." }] });
  assert.deepEqual(update.faqs, [{ question: "Q?", answer: "A." }]);
  await send("PATCH", "/admin/categories/synthetic", { faqs: [] });
  assert.deepEqual(update.faqs, []);
});
