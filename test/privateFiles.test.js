// Run with: node --test test/privateFiles.test.js
// ID documents and leases are private: stored under a private key, never
// linked, and streamed only to people allowed to see them. Storage and the
// database are stubbed; nothing here touches real files or listings.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { Readable } = require("node:stream");
const express = require("express");

const stub = (relPath, exports) => {
  const resolved = require.resolve(path.join(__dirname, relPath));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
// Who is calling comes from a test header.
const auth = (req, res, next) => {
  const who = req.header("x-user");
  if (!who) return res.status(401).json({ error: "No token provided" });
  req.user = JSON.parse(who);
  next();
};
auth.blockDuringImpersonation = (_req, _res, next) => next();
stub("../middleware/auth", auth);
stub("../utils/sendEmail", async () => {});

const storage = require("../utils/documentStorage");
const stored = new Map();
storage.putFile = async (key, buffer, type) => { stored.set(key, { buffer, type }); };
storage.getFile = async (key) => {
  const file = stored.get(key);
  if (!file) throw new Error("missing");
  return { body: Readable.from([file.buffer]), contentType: file.type, length: file.buffer.length };
};
storage.deleteFile = async (key) => { stored.delete(key); };

const privateFiles = require("../utils/privateFiles");
const Booking = require("../models/Booking");
const User = require("../models/User");

test.beforeEach(() => stored.clear());

test("a file is stored under a private key and its temp copy removed", async () => {
  const tmp = path.join(os.tmpdir(), `lease-${Date.now()}.pdf`);
  fs.writeFileSync(tmp, "pdf bytes");
  const key = await privateFiles.savePrivate(tmp, "lease-agreements", "my lease (1).pdf", "application/pdf");
  assert.match(key, /^private\/lease-agreements\/[0-9a-f-]{36}\/my_lease_1_.pdf$/);
  assert.equal(privateFiles.isPrivate(key), true);
  assert.equal(privateFiles.isPrivate("https://pub.r2.dev/old.pdf"), false);
  assert.equal(stored.get(key).buffer.toString(), "pdf bytes");
  assert.equal(fs.existsSync(tmp), false);
});

const app = express();
app.use(express.json());
app.use("/bookings", require("../routes/bookings"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((resolve) => server.on("listening", resolve));
test.after(() => server.close());

const get = async (url, user) => {
  await ready;
  return fetch(`http://127.0.0.1:${server.address().port}${url}`, { headers: user ? { "x-user": JSON.stringify(user) } : {} });
};

test("only the guest, the host and admins can read a booking's lease", async () => {
  const key = "private/lease-agreements/abc/lease.pdf";
  stored.set(key, { buffer: Buffer.from("LEASE-BYTES"), type: "application/pdf" });
  Booking.findById = async () => ({ guest: "guest1", host: "host1", leaseUrl: key, leaseSignedAt: null });

  assert.equal((await get("/bookings/b1/lease/file")).status, 401);
  assert.equal((await get("/bookings/b1/lease/file", { id: "stranger" })).status, 404);
  assert.equal((await get("/bookings/b1/lease", { id: "stranger" })).status, 404);

  for (const user of [{ id: "guest1" }, { id: "host1" }, { id: "someone", isAdmin: true }]) {
    const res = await get("/bookings/b1/lease/file", user);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/pdf");
    assert.match(res.headers.get("content-disposition"), /attachment; filename="lease-agreement\.pdf"/);
    assert.equal(await res.text(), "LEASE-BYTES");
  }
  assert.equal((await get("/bookings/b1/lease", { id: "guest1" })).status, 200);
});

test("a booking with no lease has nothing to open", async () => {
  Booking.findById = async () => ({ guest: "guest1", host: "host1", leaseUrl: null });
  assert.equal((await get("/bookings/b1/lease/file", { id: "guest1" })).status, 404);
});

test("an ID document upload is stored privately and never as a public link", async () => {
  const verification = express();
  verification.use("/verification", require("../routes/verification"));
  const vserver = verification.listen(0, "127.0.0.1");
  await new Promise((resolve) => vserver.on("listening", resolve));
  let saved;
  User.findById = async () => ({ save: async function () { saved = this; } });
  try {
    const form = new FormData();
    form.append("companyName", "Synthetic Ltd");
    form.append("websiteURL", "https://example.test");
    form.append("vat", "GB000000000");
    form.append("idDocument", new Blob(["fake png"], { type: "image/png" }), "id.png");
    const res = await fetch(`http://127.0.0.1:${vserver.address().port}/verification/business`, {
      method: "POST", headers: { "x-user": JSON.stringify({ id: "u1" }) }, body: form,
    });
    assert.equal(res.status, 200);
    assert.match(saved.businessVerification.idDocument, /^private\/id-documents\//);
    assert.ok(stored.has(saved.businessVerification.idDocument));
  } finally {
    vserver.close();
  }
});
