const Property = require("../models/Property");
const { client } = require("./redisClient");
const { cleanCountry, FLAG_PREFIX } = require("./cleanCountry");

// Cleans listings saved with a flag prefix on the country. Safe to run on every
// start: once cleaned, nothing matches. The old value is logged for rollback.
module.exports = async function fixGarbledCountries() {
  const bad = await Property.find({ "location.country": FLAG_PREFIX }).select("location.country slug").lean();
  for (const { _id, slug, location } of bad) {
    await Property.updateOne({ _id }, { $set: { "location.country": cleanCountry(location.country) } });
    console.log(`[Countries] ${_id}: ${JSON.stringify(location.country)} -> ${JSON.stringify(cleanCountry(location.country))}`);
    await client.del(`property:${_id}`);
    if (slug) await client.del(`property:${slug}`);
  }
  return bad.length;
};
