const mongoose = require("mongoose");
const Draft = require("../models/Draft");
const MembershipPlan = require("../models/MembershipPlan");
const { parsePlan, planView } = require("./membershipPlan");

// What a draft's memberships need, without the rest of the wizard's form.
const DRAFT_FIELDS =
  "title membershipPlan membershipPlans formData.listingType formData.parentBuildingTitle formData.unitsCount formData.availabilityDays formData.startTime formData.endTime";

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

// The draft's plans. One saved before a draft could have several is a single
// object without an id, so it goes by the draft's own.
const draftPlans = (draft) =>
  draft.membershipPlans || (draft.membershipPlan ? [{ ...draft.membershipPlan, _id: String(draft._id) }] : []);

// Why a saved plan no longer fits its listing, e.g. a member day the host has
// since closed. Null when it fits.
const planProblem = (plan, listing) => parsePlan(planView(plan), listing).error || null;

// Turns the plans on `owner`'s draft into the published listing's plans. One that no longer
// fits is saved paused, so nobody can join it until the host fixes it.
// Returns "live", "paused" (at least one is), "failed" (at least one wasn't saved)
// or null (no plans). Never throws: the listing is already published by now.
async function publishDraftPlans(draftId, owner, listing) {
  try {
    if (!mongoose.isValidObjectId(draftId) || listing.listingType === "building") return null;
    const draft = await Draft.findOne({ _id: draftId, host: owner }).select("membershipPlan membershipPlans").lean();
    const plans = draft ? draftPlans(draft) : [];
    if (!plans.length) return null;
    let result = "live";
    // One at a time, so they keep the host's order.
    for (const { _id, ...plan } of plans) {
      const active = plan.active !== false && !planProblem(plan, listing);
      await MembershipPlan.findOneAndUpdate(
        { _id, property: listing._id },
        { $set: { ...plan, active, host: listing.host } },
        { upsert: true, runValidators: true }
      );
      if (!active) result = "paused";
    }
    return result;
  } catch (err) {
    console.error(`[Memberships] Plans of draft ${draftId} were not all published:`, err.message);
    return "failed";
  }
}

module.exports = { DRAFT_FIELDS, draftListing, draftPlans, planProblem, publishDraftPlans };
