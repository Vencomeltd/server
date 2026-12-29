// The XML sitemap, from plain data (no database here, so it can be tested).
// Only addresses that answer 200, are indexable and are their own canonical
// belong in it: published listings, rooms, posts, categories with a listing,
// and approved landing pages. lastmod is always the content's own update date;
// a page without one (the static pages) carries none rather than a made-up one.
const { roomSitemapEntries } = require("./roomSitemap");

// The one host search engines should index. Every other domain redirects here
// or points its canonical here, so the sitemap never lists another.
const SITE_URL = "https://www.vencome.com";

const STATIC_PATHS = [
  "/about", "/contact", "/faq", "/privacy", "/terms-and-conditions", "/cancellation-options",
  "/careers", "/press", "/partners", "/safety", "/accessibility", "/help-center",
];

const day = (time) => (time ? new Date(time).toISOString().split("T")[0] : undefined);
const newest = (dates) => day(Math.max(0, ...dates.filter(Boolean).map((d) => new Date(d).getTime())));

function sitemapEntries({ properties = [], rooms = [], blogs = [], categories = [], landingPages = [], baseUrl = SITE_URL }) {
  const roomsByBuilding = new Map();
  for (const room of rooms) {
    const key = String(room.parentBuilding);
    roomsByBuilding.set(key, [...(roomsByBuilding.get(key) || []), room.updatedAt]);
  }
  // A building page shows its rooms, so a changed room changes the page.
  const updated = new Map(
    properties.map((p) => [String(p._id), [p.updatedAt, ...(roomsByBuilding.get(String(p._id)) || [])]])
  );

  // Same match as GET /categories/:id: singular category or categories array.
  // A category without listings has no page to index.
  const datesByCategory = new Map();
  for (const p of properties) {
    for (const id of new Set([p.category, ...(p.categories || [])].filter(Boolean).map(String))) {
      datesByCategory.set(id, [...(datesByCategory.get(id) || []), ...updated.get(String(p._id))]);
    }
  }

  return [
    { loc: `${baseUrl}/`, priority: "1.0", changefreq: "daily" },
    ...STATIC_PATHS.map((path) => ({ loc: `${baseUrl}${path}`, priority: "0.6", changefreq: "monthly" })),
    ...properties.map((p) => ({
      loc: `${baseUrl}/property/${p.slug || p._id}`,
      priority: "0.8",
      changefreq: "weekly",
      lastmod: newest(updated.get(String(p._id))),
    })),
    ...roomSitemapEntries({ buildings: properties, rooms, baseUrl }),
    ...(blogs.length
      ? [{ loc: `${baseUrl}/blog`, priority: "0.7", changefreq: "weekly", lastmod: newest(blogs.map((b) => b.updatedAt)) }]
      : []),
    ...blogs.map((b) => ({ loc: `${baseUrl}/blog/${b.slug}`, priority: "0.7", changefreq: "monthly", lastmod: newest([b.updatedAt]) })),
    ...categories
      .filter((c) => datesByCategory.has(String(c._id)))
      .map((c) => ({
        loc: `${baseUrl}/category/${c.slug || c._id}`,
        priority: "0.7",
        changefreq: "weekly",
        lastmod: newest([c.updatedAt, ...datesByCategory.get(String(c._id))]),
      })),
    ...landingPages
      .filter((p) => p.indexable)
      .map((p) => ({
        loc: `${baseUrl}${p.path}`,
        priority: "0.7",
        changefreq: "weekly",
        lastmod: newest((p.listingIds || []).flatMap((id) => updated.get(String(id)) || [])),
      })),
  ];
}

const escapeXml = (value) =>
  String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

function sitemapXml(entries) {
  const urls = entries.map(
    (e) => `  <url>
    <loc>${escapeXml(e.loc)}</loc>
${e.lastmod ? `    <lastmod>${e.lastmod}</lastmod>\n` : ""}    <changefreq>${e.changefreq}</changefreq>
    <priority>${e.priority}</priority>
  </url>`
  );
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join("\n")}
</urlset>`;
}

module.exports = { sitemapEntries, sitemapXml, SITE_URL };
