const express = require("express");
const mongoose = require("mongoose");
const Property = require("../models/Property");
const MembershipPlan = require("../models/MembershipPlan");
const auth = require("../middleware/auth");
const { parsePlan, planView } = require("../utils/membershipPlan");

const router = express.Router();

// Buildings are not booked themselves; their rooms are.
const BOOKABLE = ["single", "unit"];

// The signed-in host's bookable listings, each with its plan or null.
router.get("/listings", auth, async (req, res) => {
  try {
    const listings = await Property.find({ host: req.user.id, listingType: { $ne: "building" } })
      .select("title parentBuildingTitle listingType isActive unitsCount availability")
      .sort({ createdAt: -1 })
      .lean();
    const plans = await MembershipPlan.find({ host: req.user.id }).lean();
    const byProperty = new Map(plans.map((plan) => [String(plan.property), plan]));
    res.json({
      success: true,
      listings: listings.map((listing) => ({
        id: String(listing._id),
        title: listing.title,
        building: listing.parentBuildingTitle || null,
        isActive: listing.isActive,
        units: listing.unitsCount || 1,
        openDays: listing.availability?.openDays || [],
        openTime: listing.availability?.openTime || "",
        closeTime: listing.availability?.closeTime || "",
        plan: planView(byProperty.get(String(listing._id))),
      })),
    });
  } catch (err) {
    console.error("Membership listings error:", err.message);
    res.status(500).json({ error: "Could not load your memberships." });
  }
});

// Create or change the plan of one of the host's own listings.
router.put("/plans/:propertyId", auth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.propertyId)) return res.status(400).json({ error: "Invalid listing" });
    const listing = await Property.findById(req.params.propertyId).select("host listingType unitsCount availability");
    // Same answer for someone else's listing, so ids can't be probed.
    if (!listing || String(listing.host) !== req.user.id) return res.status(404).json({ error: "Listing not found" });
    if (!BOOKABLE.includes(listing.listingType || "single")) {
      return res.status(400).json({ error: "Set the plan on a room, not the whole building." });
    }

    const { error, plan } = parsePlan(req.body, listing);
    if (error) return res.status(400).json({ error });

    const saved = await MembershipPlan.findOneAndUpdate(
      { property: listing._id },
      { $set: { ...plan, host: listing.host }, $setOnInsert: { property: listing._id } },
      { upsert: true, returnDocument: "after", runValidators: true }
    );
    res.json({ success: true, plan: planView(saved) });
  } catch (err) {
    console.error("Membership plan save error:", err.message);
    res.status(500).json({ error: "Could not save the plan." });
  }
});

module.exports = router;
