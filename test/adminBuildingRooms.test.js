// Admin session renewal, and a building's rooms in the admin panel.
// Synthetic ids and secret; every model call is faked, no database.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
process.env.JWT_SECRET = 'synthetic-test-secret';
process.env.STRIPE_SECRET_KEY ||= 'sk_test_placeholder';
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Property = require('../models/Property');
const Draft = require('../models/Draft');
const PlatformSettings = require('../models/PlatformSettings');
const { client: redis } = require('../utils/redisClient');

const ADMIN = 'a'.repeat(24);
const HOST = 'b'.repeat(24);
const BUILDING = 'c'.repeat(24);
let timeout = 30;
PlatformSettings.getSettings = async () => ({ sessionTimeoutMinutes: timeout });
User.findById = (id) => ({ select: async () => ({ _id: id, isAdmin: id === ADMIN, adminRole: 'full_admin' }) });
const cleared = [];
redis.del = async (key) => { cleared.push(key); };

const app = express();
app.use(express.json());
app.use('/admin', require('../routes/admin'));
const server = app.listen(0, '127.0.0.1');
const ready = new Promise((resolve) => server.on('listening', resolve));
test.after(() => server.close());
const now = () => Math.floor(Date.now() / 1000);
const sign = (claims, options = { expiresIn: '10m' }) => jwt.sign(claims, process.env.JWT_SECRET, options);
const call = async (method, path, { token = sign({ id: ADMIN, isAdmin: true }), body } = {}) => {
  await ready;
  const res = await fetch(`http://127.0.0.1:${server.address().port}/admin${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body && { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() };
};
const list = (values) => { const q = { select: () => q, sort: () => q, populate: () => q, skip: () => q, limit: () => q, then: (ok, no) => Promise.resolve(values).then(ok, no) }; return q; };

test('renewing gives a full new timeout and keeps the original sign-in time', async () => {
  const signedInAt = now() - 3600;
  const { status, body } = await call('POST', '/session/renew', { token: sign({ id: ADMIN, isAdmin: true, signedInAt }, { expiresIn: '1m' }) });
  assert.equal(status, 200);
  const renewed = jwt.verify(body.token, process.env.JWT_SECRET);
  assert.equal(renewed.id, ADMIN);
  assert.equal(renewed.signedInAt, signedInAt);
  assert.ok(renewed.exp - now() > 29 * 60);
});

test('no renewal for an expired token, a non-admin, or a sign-in older than 7 days', async () => {
  assert.equal((await call('POST', '/session/renew', { token: sign({ id: ADMIN }, { expiresIn: -5 }) })).status, 401);
  assert.equal((await call('POST', '/session/renew', { token: sign({ id: HOST, impersonatedBy: ADMIN }) })).status, 403);
  const old = await call('POST', '/session/renew', { token: sign({ id: ADMIN, signedInAt: now() - 8 * 86400 }) });
  assert.equal(old.status, 403);
  assert.equal(old.body.code, 'session_too_old');
});

test("a building's rooms include inactive ones and drafts", async () => {
  const seen = {};
  Property.find = (filter) => { seen.rooms = filter; return list([{ _id: 'r1', isActive: true }, { _id: 'r2', isActive: false }]); };
  Draft.find = (filter) => { seen.drafts = filter; return list([{ _id: 'd1' }]); };
  const { status, body } = await call('GET', `/properties/${BUILDING}/rooms`);
  assert.equal(status, 200);
  assert.deepEqual(body.rooms.map((r) => r._id), ['r1', 'r2']);
  assert.deepEqual(body.drafts.map((d) => d._id), ['d1']);
  assert.deepEqual(seen.rooms, { parentBuilding: BUILDING, listingType: 'unit' });
  assert.deepEqual(seen.drafts, { 'formData.listingType': 'unit', 'formData.parentBuilding': BUILDING });
  assert.equal((await call('GET', '/properties/not-an-id/rooms')).status, 400);
});

test('the listings table says how many rooms a building has, and finds it by a room name', async () => {
  let filter;
  User.find = () => ({ distinct: async () => [] });
  Property.find = (f) => { filter = f; return list([{ _id: BUILDING, title: 'House', listingType: 'building' }, { _id: 's1', title: 'Single' }]); };
  Property.countDocuments = async () => 2;
  Property.distinct = async (field) => (field === 'parentBuilding' ? [BUILDING] : []);
  Property.aggregate = async () => [{ _id: BUILDING, n: 3 }];
  Draft.aggregate = async () => [{ _id: BUILDING, n: 1 }];
  const { body } = await call('GET', '/properties?q=studio');
  assert.equal(body.properties[0].roomCount, 4);
  assert.equal('roomCount' in body.properties[1], false);
  assert.deepEqual(filter.$and[0].$or.at(-1), { _id: { $in: [BUILDING] } });
});

test("draft search covers the title and the host's email", async () => {
  let filter;
  User.find = () => ({ distinct: async () => [HOST] });
  Draft.find = (f) => { filter = f; return list([]); };
  Draft.countDocuments = async () => 0;
  assert.equal((await call('GET', '/drafts?q=' + encodeURIComponent('a.b@example.test'))).status, 200);
  assert.deepEqual(filter.$or, [{ title: { $regex: 'a\\.b@example\\.test', $options: 'i' } }, { host: { $in: [HOST] } }]);
});

test("renaming a building renames it on its rooms and clears the cached page", async () => {
  let update;
  const doc = { _id: BUILDING, slug: 'house', title: 'New name', listingType: 'building', location: { city: 'London' } };
  doc.toObject = () => ({ ...doc });
  Property.findOneAndUpdate = () => ({ populate: async () => doc });
  Property.updateMany = async (filter, change) => { update = { filter, change }; };
  assert.equal((await call('PATCH', `/properties/${BUILDING}`, { body: { title: 'New name' } })).status, 200);
  assert.deepEqual(update.filter, { parentBuilding: BUILDING, listingType: 'unit' });
  assert.deepEqual(update.change.$set, { parentBuildingTitle: 'New name', location: { city: 'London' } });
  assert.deepEqual(cleared, [`property:${BUILDING}`, 'property:house']);
  update = undefined;
  await call('PATCH', `/properties/${BUILDING}`, { body: { isActive: true } });
  assert.equal(update, undefined);
});

test("a room's capacity is saved as a whole number, and a blank one changes nothing", async () => {
  let saved;
  const doc = { _id: 'e'.repeat(24), listingType: 'unit' };
  doc.toObject = () => ({ ...doc });
  Property.findOneAndUpdate = (filter, change) => { saved = change.$set || change; return { populate: async () => doc }; };
  await call('PATCH', `/properties/${doc._id}`, { body: { roomCapacity: '6.7' } });
  assert.equal(saved['unitDetails.capacity'], 6);
  await call('PATCH', `/properties/${doc._id}`, { body: { title: 'Studio', roomCapacity: '' } });
  assert.equal('unitDetails.capacity' in saved, false);
});
