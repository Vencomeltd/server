// Run with: node --test test/venComeChat.test.js
// Staff replies and the automatic first reply speak as VenCome. Synthetic data,
// no database connection and no email sent.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const gates = [];
const authId = require.resolve("../middleware/auth");
const pass = (req, _res, next) => { req.user = { id: "c".repeat(24) }; next(); };
require.cache[authId] = {
  id: authId, filename: authId, loaded: true,
  exports: Object.assign(pass, { adminAuth: pass, requireAdminRole: (...roles) => (req, _res, next) => { gates.push([req.baseUrl, roles]); next(); } }),
};
const emails = [];
const emailId = require.resolve("../utils/messageEmail");
require.cache[emailId] = { id: emailId, filename: emailId, loaded: true, exports: { emailNewMessage: (...args) => emails.push(args) } };

const Booking = require("../models/Booking");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const Property = require("../models/Property");
const { sendFirstReply, firstReplyText } = require("../utils/venComeReply");

const ID = "a".repeat(24);
const listing = {
  pricing: { hourly: 25, daily: 150, vat: { hourly: { status: "excludes" }, daily: { status: "includes", grossPence: 18000 } } },
  features: { capacity: 6, amenities: ["Wi-Fi", "Kitchen"] },
  availability: { openDays: ["Monday", "Friday"], openTime: "09:00", closeTime: "17:00" },
  location: { neighborhood: "Synthetic Quarter", city: "Testville", address: "1 Hidden Street" },
};
let created = [];
let messageCount = 1;
let booked = null;
Message.countDocuments = async () => messageCount;
Message.create = async (doc) => { created.push(doc); return { _id: "m9", ...doc }; };
Booking.exists = async () => booked;
Property.findById = () => ({ select: async () => listing });
const updates = [];
Conversation.findById = async (id) => (id === ID ? { _id: ID, host: "host-id", guest: "guest-id" } : null);
Conversation.findByIdAndUpdate = async (_id, update) => updates.push(update);

const sent = [];
const io = { to: (room) => ({ emit: (event, payload) => sent.push([room, event, payload]) }) };
const app = express();
app.use(express.json());
app.set("io", io);
app.use("/admin", require("../routes/admin"));
const server = app.listen(0, "127.0.0.1");
const ready = new Promise((resolve) => server.on("listening", resolve));
test.after(() => server.close());
const reply = async (id, body) => {
  await ready;
  const res = await fetch(`http://127.0.0.1:${server.address().port}/admin/conversations/${id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

test("a VenCome message needs no sender; any other message does", () => {
  assert.equal(new Message({ conversation: ID, text: "Hi", fromVenCome: true }).validateSync(), undefined);
  assert.ok(new Message({ conversation: ID, text: "Hi" }).validateSync().errors.sender);
});

test("a staff reply is saved as VenCome and reaches both sides", async () => {
  created = [];
  const res = await reply(ID, { text: "  We can help with that.  " });
  assert.equal(res.status, 201);
  assert.deepEqual([created[0].fromVenCome, created[0].sender, created[0].text], [true, undefined, "We can help with that."]);
  assert.equal(created[0].sentBy, "c".repeat(24));
  assert.equal(res.body.message.sentBy, undefined);
  assert.equal(updates.at(-1).lastMessage, "VenCome: We can help with that.");
  assert.deepEqual(emails.map(([to, , , isHost, fromVenCome]) => [to, isHost, fromVenCome]), [["host-id", true, true], ["guest-id", false, true]]);
  assert.ok(sent.some(([room, event]) => room === ID && event === "message"));
  assert.ok(sent.every(([, , payload]) => !JSON.stringify(payload).includes("sentBy")));
  assert.ok(gates.some(([base, roles]) => base === "/admin/conversations" && roles.includes("support")));
});

test("an empty or over-long reply, or an unknown conversation, is refused", async () => {
  created = [];
  assert.equal((await reply(ID, { text: "   " })).status, 400);
  assert.equal((await reply(ID, { text: "x".repeat(2001) })).status, 400);
  assert.equal((await reply("nope", { text: "Hi" })).status, 400);
  assert.equal((await reply("b".repeat(24), { text: "Hi" })).status, 404);
  assert.equal(created.length, 0);
});

test("the first reply says it is VenCome and repeats only the listing", () => {
  const text = firstReplyText(listing);
  assert.match(text, /automatic reply from VenCome, not from the host/);
  assert.match(text, /Price: £25 per hour plus VAT, £180 per day including VAT/);
  assert.match(text, /Capacity: up to 6 people/);
  assert.match(text, /Open: Monday, Friday, 09:00 to 17:00/);
  assert.match(text, /Area: Synthetic Quarter, Testville/);
  assert.match(text, /Amenities: Wi-Fi, Kitchen/);
  assert.doesNotMatch(text, /Hidden Street/);
  assert.doesNotMatch(firstReplyText({}), /undefined|Price:|Capacity:/);
});

test("it is sent only for a guest's first message with no booking", async () => {
  const send = () => sendFirstReply({ conversationId: ID, propertyId: "p1", guestId: "guest-id", io });
  created = [];
  await send();
  assert.deepEqual([created.length, created[0].fromVenCome, created[0].automated, created[0].read], [1, true, true, true]);

  created = [];
  messageCount = 2;
  await send();
  messageCount = 1;
  booked = { _id: "b1" };
  await send();
  booked = null;
  await sendFirstReply({ conversationId: ID, propertyId: null, guestId: "guest-id", io });
  assert.equal(created.length, 0);
});
