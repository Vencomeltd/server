const Property = require("../models/Property");

const PROVIDERS = ["google", "outlook", "apple", "calcom", "calendly"];
const ACCOUNT_BLOCK = new RegExp(`^(${PROVIDERS.join("|")}):`);

// A block that came from a listing's own calendar link (not from a connected
// account, and not one the host or a booking made).
const isLinkBlock = (b) => b.reason === "external" && !ACCOUNT_BLOCK.test(b.externalEventId || "");

// Disconnecting an account frees the dates it had blocked.
async function removeAccountBlocks(hostId, provider) {
  await Property.updateMany(
    { host: hostId },
    { $pull: { blockedDates: { externalEventId: { $regex: `^${provider}:` } } } }
  );
}

module.exports = { isLinkBlock, removeAccountBlocks, PROVIDERS };
