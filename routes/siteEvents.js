const express = require("express");
const mongoose = require("mongoose");
const SiteEvent = require("../models/SiteEvent");
const router = express.Router();

const text = (value) => (typeof value === "string" ? value.trim().slice(0, 100) : "");

// POST /api/track-event -- public, no auth. Fire-and-forget from the site;
// it never reports a failure to the visitor.
router.post("/", async (req, res) => {
  try {
    const { type, sessionId, propertyId, q, category, subcategory, results } = req.body || {};
    if (!["search", "listing_view", "book_click"].includes(type) || typeof sessionId !== "string" || !sessionId) {
      return res.status(204).end();
    }
    await SiteEvent.create({
      type,
      sessionId: sessionId.slice(0, 80),
      ...(mongoose.isValidObjectId(propertyId) && { property: propertyId }),
      q: text(q).toLowerCase(),
      category: text(category),
      subcategory: text(subcategory),
      ...(type === "search" && Number.isInteger(results) && results >= 0 && { results }),
    });
  } catch {
    // Tracking must never break the site.
  }
  res.status(204).end();
});

// What the admin panel shows for the last `days` days.
async function searchReport(days) {
  const Booking = require("../models/Booking");
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const searches = { type: "search", createdAt: { $gte: since } };
  const sessions = (type) => SiteEvent.distinct("sessionId", { type, createdAt: { $gte: since } }).then((ids) => ids.length);
  const termGroup = { q: "$q", category: "$category", subcategory: "$subcategory" };

  const [top, nowhere, searchSessions, viewSessions, clickSessions, started, paid] = await Promise.all([
    SiteEvent.aggregate([
      { $match: searches },
      { $group: { _id: termGroup, count: { $sum: 1 }, lastResults: { $last: "$results" } } },
      { $sort: { count: -1 } },
      { $limit: 15 },
    ]),
    SiteEvent.aggregate([
      { $match: { ...searches, results: 0 } },
      { $group: { _id: termGroup, count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 15 },
    ]),
    sessions("search"),
    sessions("listing_view"),
    sessions("book_click"),
    Booking.countDocuments({ createdAt: { $gte: since } }),
    Booking.countDocuments({ createdAt: { $gte: since }, isPaid: true }),
  ]);
  const row = (r) => ({ q: r._id.q, category: r._id.category, subcategory: r._id.subcategory, count: r.count, results: r.lastResults });
  return {
    days,
    topSearches: top.map(row),
    searchesWithNoResults: nowhere.map(row),
    funnel: [
      { step: "Searched", count: searchSessions },
      { step: "Opened a listing", count: viewSessions },
      { step: "Clicked Request to Book", count: clickSessions },
      { step: "Booking started", count: started },
      { step: "Booking paid", count: paid },
    ],
  };
}

module.exports = router;
module.exports.searchReport = searchReport;
