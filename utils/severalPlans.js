const MembershipPlan = require("../models/MembershipPlan");

// A listing used to have one plan at most, enforced by a unique index that
// Mongoose never removes by itself. Drops it at start-up; safe to repeat.
async function dropOnePlanIndex() {
  try {
    const indexes = await MembershipPlan.collection.indexes();
    const old = indexes.find(({ unique, key }) => unique && Object.keys(key).join() === "property");
    if (!old) return false;
    await MembershipPlan.collection.dropIndex(old.name);
    console.log(`[Memberships] Dropped the old one-plan-per-listing index (${old.name})`);
    return true;
  } catch (err) {
    // No plans saved yet, or another instance has just dropped it.
    if (["NamespaceNotFound", "IndexNotFound"].includes(err.codeName)) return false;
    throw err;
  }
}

module.exports = { dropOnePlanIndex };
