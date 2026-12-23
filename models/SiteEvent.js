// A visitor step on the way to a booking, for the admin "searches and
// drop-off" panel: what they searched for (and how many results they got),
// which listing they opened, and when they clicked Request to Book. Only a
// random browser-session id and the terms typed; kept for 180 days.
const mongoose = require("mongoose");

const siteEventSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ["search", "listing_view", "book_click"], required: true, index: true },
    sessionId: { type: String, required: true, maxlength: 80 },
    property: { type: mongoose.Schema.Types.ObjectId, ref: "Property" },
    q: { type: String, default: "", maxlength: 100 },
    category: { type: String, default: "", maxlength: 100 },
    subcategory: { type: String, default: "", maxlength: 100 },
    results: { type: Number },
    createdAt: { type: Date, default: Date.now, expires: 180 * 24 * 60 * 60 },
  },
  { versionKey: false }
);

module.exports = mongoose.model("SiteEvent", siteEventSchema);
