// Synthetic data only: no database, no client listings.
const test = require("node:test");
const assert = require("node:assert/strict");
const { sitemapEntries, sitemapXml } = require("../utils/sitemap");

const office = { _id: "p1", slug: "office", category: "c1", updatedAt: "2026-11-01T10:00:00Z", listingType: "single" };
const tower = { _id: "p2", slug: "tower", categories: ["c1", "c2"], updatedAt: "2026-10-01T10:00:00Z", listingType: "building" };
const room = { _id: "r1", listingType: "unit", isActive: true, roomSlug: "room-1", parentBuilding: "p2", updatedAt: "2026-12-05T10:00:00Z" };
const find = (entries, path) => entries.find((e) => e.loc === `https://www.vencome.com${path}`);

test("every address is on www.vencome.com and listed once", () => {
  const entries = sitemapEntries({
    properties: [office, tower], rooms: [room], blogs: [{ slug: "post", updatedAt: "2026-09-01" }],
    categories: [{ _id: "c1", slug: "offices" }], landingPages: [{ path: "/uk/london", indexable: true, listingIds: ["p1"] }],
  });
  assert.ok(entries.every((e) => e.loc.startsWith("https://www.vencome.com/")));
  assert.equal(new Set(entries.map((e) => e.loc)).size, entries.length);
  for (const path of ["/", "/property/office", "/property/tower/room-1", "/blog", "/blog/post", "/category/offices", "/uk/london"]) {
    assert.ok(find(entries, path), path);
  }
});

test("lastmod is the newest real change behind the page", () => {
  const entries = sitemapEntries({
    properties: [office, tower], rooms: [room],
    blogs: [{ slug: "old", updatedAt: "2026-08-01" }, { slug: "new", updatedAt: "2026-09-02" }],
    categories: [{ _id: "c1", slug: "offices", updatedAt: "2026-01-01" }],
    landingPages: [{ path: "/uk/leeds", indexable: true, listingIds: ["p1"] }],
  });
  assert.equal(find(entries, "/property/office").lastmod, "2026-11-01");
  assert.equal(find(entries, "/property/tower").lastmod, "2026-12-05");
  assert.equal(find(entries, "/category/offices").lastmod, "2026-12-05");
  assert.equal(find(entries, "/uk/leeds").lastmod, "2026-11-01");
  assert.equal(find(entries, "/blog").lastmod, "2026-09-02");
  assert.equal(find(entries, "/about").lastmod, undefined);
});

test("empty categories, unapproved landing pages and an empty blog are left out", () => {
  const entries = sitemapEntries({
    properties: [office], categories: [{ _id: "c9", slug: "empty" }],
    landingPages: [{ path: "/uk/nowhere", indexable: false, listingIds: ["p1"] }],
  });
  for (const path of ["/category/empty", "/uk/nowhere", "/blog"]) assert.equal(find(entries, path), undefined);
});

test("the XML escapes addresses and omits an unknown lastmod", () => {
  const xml = sitemapXml([{ loc: "https://www.vencome.com/a&b", priority: "0.5", changefreq: "weekly" }]);
  assert.match(xml, /<loc>https:\/\/www\.vencome\.com\/a&amp;b<\/loc>/);
  assert.doesNotMatch(xml, /lastmod/);
});
