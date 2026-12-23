const test = require("node:test");
const assert = require("node:assert");
const Property = require("../models/Property");
const { cleanCountry } = require("../utils/cleanCountry");

test("strips a garbled or real flag from a country, and leaves names alone", () => {
  assert.strictEqual(cleanCountry("ðŸ‡¬ðŸ‡§ United Kingdom"), "United Kingdom");
  assert.strictEqual(cleanCountry("🇬🇧 United Kingdom"), "United Kingdom");
  assert.strictEqual(cleanCountry("United Kingdom"), "United Kingdom");
  assert.strictEqual(cleanCountry("Côte d'Ivoire"), "Côte d'Ivoire");
});

test("a listing never stores the flag prefix", () => {
  const p = new Property({ location: { city: "Croydon", country: "ðŸ‡¬ðŸ‡§ United Kingdom" } });
  assert.strictEqual(p.location.country, "United Kingdom");
});
