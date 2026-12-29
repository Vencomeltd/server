const mongoose = require("mongoose");
const Draft = require("../models/Draft");
const MembershipPlan = require("../models/MembershipPlan");
const { parsePlan, planView } = require("./membershipPlan");

// What a draft's membership needs, without the rest of the wizard's form.
const DRAFT_FIELDS =
  "title membershipPlan formData.listingType formData.parentBuildingTitle formData.unitsCount formData.availabilityDays formData.startTime formData.endTime";

// A draft seen as the listing it will become (same mapping as the wizard's
// publish step), so a plan is checked by the same rules either way.
function draftListing({ formData = {} }) {
  const listingType = ["unit", "building"].includes(formData.listingType) ? formData.listingType : "single";
  return {
    listingType,
    unitsCount: listingType === "unit" ? 1 : parseInt(formData.unitsCount, 10) || 1,
    availability: {
      openDays: formData.availabilityDays || [],
      openTime: formData.startTime || "",
      closeTime: formData.endTime || "",
    },
  };
}

// Why a saved plan no longer fits its listing, e.g. a member day the host has
// since closed. Null when it fits.
const planProblem = (plan, listing) => parsePlan(planView(plan), listing).error || null;
const draftPlanProblem = (draft) =>
  draft.membershipPlan ? planProblem(draft.membershipPlan, draftListing(draft)) : null;

// Turns the plan on `owner`'s draft into the published listing's plan. One that no longer
// fits is saved paused, so nobody can join it until the host fixes it.
// Returns "live", "paused", "failed" or null (no plan). Never throws: the listing
// is already published by now.
async function publishDraftPlan(draftId, owner, listing) {
  try {
    if (!mongoose.isValidObjectId(draftId) || listing.listingType === "building") return null;
    const draft = await Draft.findOne({ _id: draftId, host: owner }).select("membershipPlan").lean();
    if (!draft?.membershipPlan) return null;
    const plan = draft.membershipPlan;
    const active = plan.active !== false && !planProblem(plan, listing);
    await MembershipPlan.findOneAndUpdate(
      { property: listing._id },
      { $set: { ...plan, active, host: listing.host }, $setOnInsert: { property: listing._id } },
      { upsert: true, runValidators: true }
    );
    return active ? "live" : "paused";
  } catch (err) {
    console.error(`[Memberships] Plan of draft ${draftId} was not published:`, err.message);
    return "failed";
  }
}

module.exports = { DRAFT_FIELDS, draftListing, draftPlanProblem, publishDraftPlan };
