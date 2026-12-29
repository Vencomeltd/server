const express = require("express");
const mongoose = require("mongoose");
const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const Property = require("../models/Property");
const MembershipPlan = require("../models/MembershipPlan");
const Membership = require("../models/Membership");
const User = require("../models/User");
const auth = require("../middleware/auth");
const { blockDuringImpersonation } = require("../middleware/auth");
const Draft = require("../models/Draft");
const { parsePlan, planView } = require("../utils/membershipPlan");
const { DRAFT_FIELDS, draftListing, draftPlanProblem } = require("../utils/draftMembership");
const { applyPayment, endDateFor, releaseDays, PENDING_MINUTES } = require("../utils/membershipBilling");
const { listDays, pickDay, removeDay } = require("../utils/membershipDays");
const MembershipDay = require("../models/MembershipDay");
const { londonDate } = require("../utils/londonDay");
const { getOrCreateCustomer } = require("../utils/paymentsV2/depositHold");
const { resolveCommissionRate } = require("../utils/commission");
const { listingName } = require("../utils/listingName");
const { PAYMENTS_CONFIG } = require("../config/payments");

const router = express.Router();

// Buildings are not booked themselves; their rooms are.
const BOOKABLE = ["single", "unit"];

// The signed-in host's bookable listings and unpublished drafts, each with its
// plan or null.
router.get("/listings", auth, async (req, res) => {
  try {
    const listings = await Property.find({ host: req.user.id, listingType: { $ne: "building" } })
      .select("title parentBuildingTitle listingType isActive unitsCount availability")
      .sort({ createdAt: -1 })
      .lean();
    const plans = await MembershipPlan.find({ host: req.user.id }).lean();
    const byProperty = new Map(plans.map((plan) => [String(plan.property), plan]));
    const drafts = await Draft.find({ host: req.user.id, "formData.listingType": { $ne: "building" } })
      .select(DRAFT_FIELDS)
      .sort({ updatedAt: -1 })
      .lean();
    res.json({
      success: true,
      drafts: drafts.map((draft) => {
        const listing = draftListing(draft);
        return {
          id: String(draft._id),
          title: draft.title,
          building: draft.formData?.parentBuildingTitle || null,
          units: listing.unitsCount,
          ...listing.availability,
          plan: planView(draft.membershipPlan),
          problem: draftPlanProblem(draft),
        };
      }),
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

// The host's members and the days each has picked ahead. Names only: a host
// doesn't get a member's email address from this.
router.get("/host/members", auth, async (req, res) => {
  try {
    const members = await Membership.find({ host: req.user.id, status: "active" })
      .populate("guest", "firstName lastName displayName")
      .populate("property", "title parentBuildingTitle listingType")
      .sort({ startDate: 1 })
      .lean();
    const days = await MembershipDay.find({
      membership: { $in: members.map((m) => m._id) },
      date: { $gte: londonDate(new Date()) },
    })
      .sort({ date: 1 })
      .lean();
    const daysOf = (membership) => days.filter((d) => String(d.membership) === String(membership._id)).map((d) => d.date);
    const paidTo = (membership) =>
      membership.periods.filter((p) => p.status === "paid").reduce((latest, p) => (!latest || p.end > latest ? p.end : latest), null);

    res.json({
      success: true,
      members: members.map((m) => ({
        id: String(m._id),
        listing: listingName(m.property) || "Listing",
        name: m.guest?.displayName || [m.guest?.firstName, m.guest?.lastName].filter(Boolean).join(" ") || "Member",
        since: m.startDate,
        paidUntil: paidTo(m),
        endsAt: m.endsAt || null,
        daysPerMonth: m.terms.daysPerMonth,
        weekdays: m.terms.weekdays,
        days: daysOf(m),
      })),
    });
  } catch (err) {
    console.error("Host members error:", err.message);
    res.status(500).json({ error: "Could not load your members." });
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

// The same for a draft. Nobody can join it: the plan becomes a real one when
// the draft is published (utils/draftMembership.js).
router.put("/draft-plans/:draftId", auth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.draftId)) return res.status(400).json({ error: "Invalid draft" });
    const mine = { _id: req.params.draftId, host: req.user.id };
    const draft = await Draft.findOne(mine).select(DRAFT_FIELDS).lean();
    if (!draft) return res.status(404).json({ error: "Draft not found" });
    const listing = draftListing(draft);
    if (!BOOKABLE.includes(listing.listingType)) {
      return res.status(400).json({ error: "Set the plan on a room, not the whole building." });
    }

    const { error, plan } = parsePlan(req.body, listing);
    if (error) return res.status(400).json({ error });

    const saved = await Draft.updateOne(mine, { $set: { membershipPlan: plan } });
    if (!saved.matchedCount) return res.status(404).json({ error: "Draft not found" });
    res.json({ success: true, plan: planView(plan) });
  } catch (err) {
    console.error("Draft membership plan save error:", err.message);
    res.status(500).json({ error: "Could not save the plan." });
  }
});

// ── Members ────────────────────────────────────────────────────────────────

const OPEN_INTENT = ["requires_payment_method", "requires_confirmation", "requires_action"];
const pounds = (pence) => pence / 100;

// The listing and its plan, only when someone could join it today.
async function joinable(propertyId) {
  if (!mongoose.isValidObjectId(propertyId)) return null;
  const plan = await MembershipPlan.findOne({ property: propertyId, active: true });
  if (!plan) return null;
  const listing = await Property.findById(propertyId).select(
    "title host isActive listingType parentBuilding parentBuildingTitle location unitDetails"
  );
  if (!listing?.isActive || listing.unitDetails?.availability?.status === "let") return null;
  if (listing.listingType === "unit") {
    const building = await Property.findById(listing.parentBuilding).select("isActive");
    if (!building?.isActive) return null;
  }
  return { plan, listing };
}

// Places held: members, plus joins started in the last hour. `before` counts
// only those that got in ahead of that membership.
const placesTaken = (propertyId, exceptGuest, before) =>
  Membership.countDocuments({
    property: propertyId,
    ...(before && { _id: { $lt: before } }),
    ...(exceptGuest && { guest: { $ne: exceptGuest } }),
    $or: [
      { status: "active" },
      { status: "pending", updatedAt: { $gt: new Date(Date.now() - PENDING_MINUTES * 60 * 1000) } },
    ],
  });

// What a member agrees to, stored word for word on the membership.
function agreementText({ view, name }) {
  const deposit = view.deposit ? ` A refundable deposit of £${view.deposit.toFixed(2)} is taken with the first payment and returned after the membership ends.` : "";
  const minimum = view.minimumMonths > 1 ? ` The minimum term is ${view.minimumMonths} months.` : "";
  return `Membership of ${name}: ${view.daysPerMonth} days a month for £${view.monthly.total.toFixed(2)} a month, charged to my card automatically each month until I cancel.${minimum} Unused days are lost. Cancelling stops the next payment after the minimum term; months already paid are not refunded.${deposit}`;
}

router.get("/public/:propertyId", async (req, res) => {
  try {
    const found = await joinable(req.params.propertyId);
    if (!found) return res.json({ success: true, offer: null });
    const view = planView(found.plan);
    const name = listingName(found.listing);
    res.json({
      success: true,
      offer: {
        ...view,
        places: undefined,
        spaceName: name,
        placesLeft: Math.max(0, view.places - (await placesTaken(found.listing._id))),
        agreement: agreementText({ view, name }),
      },
    });
  } catch (err) {
    console.error("Membership offer error:", err.message);
    res.status(500).json({ error: "Could not load the membership." });
  }
});

// Starts (or resumes) joining: returns the card payment for the first month.
router.post("/join/:propertyId", auth, blockDuringImpersonation, async (req, res) => {
  try {
    if (req.body.agreed !== true) return res.status(400).json({ error: "Please agree to the monthly payment terms." });
    const found = await joinable(req.params.propertyId);
    if (!found) return res.status(404).json({ error: "This membership isn't available." });
    const { plan, listing } = found;
    if (String(listing.host) === req.user.id) return res.status(400).json({ error: "You can't join your own space." });

    const existing = await Membership.findOne({ property: listing._id, guest: req.user.id, status: { $ne: "ended" } });
    if (existing?.status === "active") return res.status(400).json({ error: "You're already a member of this space." });
    if (existing) {
      const pi = await stripe.paymentIntents.retrieve(existing.periods[0].paymentIntentId);
      if (OPEN_INTENT.includes(pi.status)) {
        return res.json({ success: true, membershipId: existing._id, clientSecret: pi.client_secret, amount: pounds(pi.amount) });
      }
      if (pi.status === "succeeded") {
        await applyPayment(pi);
        return res.status(400).json({ error: "You're already a member of this space." });
      }
      return res.status(409).json({ error: "Your payment is still being processed. Please check back shortly." });
    }
    if ((await placesTaken(listing._id, req.user.id)) >= plan.places) {
      return res.status(409).json({ error: "This membership is full." });
    }

    const view = planView(plan);
    const rate = await resolveCommissionRate("MONTHLY", listing, { termMonths: plan.minimumMonths });
    const pricePence = Math.round(view.monthly.total * 100);
    const commissionPence = Math.round(view.monthly.net * 100 * rate);
    const guest = await User.findById(req.user.id);
    const membership = new Membership({
      property: listing._id,
      host: listing.host,
      guest: req.user.id,
      terms: {
        daysPerMonth: plan.daysPerMonth,
        weekdays: [...plan.weekdays],
        openTime: plan.openTime,
        closeTime: plan.closeTime,
        minimumMonths: plan.minimumMonths,
      },
      pricePence,
      commissionPence,
      hostPence: pricePence - commissionPence,
      depositPence: plan.depositPence,
      agreement: agreementText({ view, name: listingName(listing) }),
      agreedAt: new Date(),
      customerId: await getOrCreateCustomer(guest),
      periods: [{ index: 1, start: new Date(), end: new Date(), status: "due" }],
    });

    const amount = pricePence + plan.depositPence;
    const pi = await stripe.paymentIntents.create(
      {
        amount,
        currency: PAYMENTS_CONFIG.currency,
        customer: membership.customerId,
        setup_future_usage: "off_session",
        payment_method_types: ["card"],
        transfer_group: `membership_${membership._id}`,
        description: `Membership — ${listingName(listing)}`,
        metadata: { membershipId: String(membership._id), period: "1", type: "membership" },
      },
      { idempotencyKey: `membership-join:${membership._id}` }
    );
    membership.periods[0].paymentIntentId = pi.id;
    await membership.save();
    // Two people joining at once could both have passed the check above.
    if ((await placesTaken(listing._id, req.user.id, membership._id)) >= plan.places) {
      await stripe.paymentIntents.cancel(pi.id);
      await Membership.updateOne({ _id: membership._id }, { $set: { status: "ended", endedAt: new Date(), endReason: "not_paid" } });
      return res.status(409).json({ error: "This membership is full." });
    }
    res.json({ success: true, membershipId: membership._id, clientSecret: pi.client_secret, amount: pounds(amount) });
  } catch (err) {
    console.error("Membership join error:", err.message);
    res.status(500).json({ error: "Could not start the membership." });
  }
});

const ownMembership = (req) =>
  mongoose.isValidObjectId(req.params.id) ? Membership.findOne({ _id: req.params.id, guest: req.user.id }) : null;

// Called after the card step, so the member doesn't wait on the webhook.
router.post("/:id/confirm", auth, async (req, res) => {
  try {
    const membership = await ownMembership(req);
    if (!membership) return res.status(404).json({ error: "Membership not found" });
    for (const period of membership.periods) {
      if (period.status === "paid" || !period.paymentIntentId) continue;
      const pi = await stripe.paymentIntents.retrieve(period.paymentIntentId);
      if (pi.status === "succeeded") await applyPayment(pi);
    }
    const fresh = await Membership.findById(membership._id).select("status");
    res.json({ success: true, status: fresh.status });
  } catch (err) {
    console.error("Membership confirm error:", err.message);
    res.status(500).json({ error: "Could not check the payment." });
  }
});

router.get("/mine", auth, async (req, res) => {
  try {
    const memberships = await Membership.find({ guest: req.user.id, status: { $ne: "pending" }, endReason: { $ne: "not_paid" } })
      .populate("property", "title listingType parentBuildingTitle")
      .sort({ createdAt: -1 });
    res.json({
      success: true,
      memberships: memberships.map((m) => {
        const last = m.periods[m.periods.length - 1];
        return {
          id: String(m._id),
          spaceName: listingName(m.property) || "Space",
          status: m.status,
          monthly: pounds(m.pricePence),
          daysPerMonth: m.terms.daysPerMonth,
          startDate: m.startDate,
          paidUntil: m.periods.filter((p) => p.status === "paid").pop()?.end || null,
          paymentFailed: m.status === "active" && last?.status === "failed",
          endsAt: m.endsAt || null,
          endedAt: m.endedAt || null,
          earliestEnd: m.status === "active" ? endDateFor(m) : null,
        };
      }),
    });
  } catch (err) {
    console.error("My memberships error:", err.message);
    res.status(500).json({ error: "Could not load your memberships." });
  }
});

router.post("/:id/cancel", auth, blockDuringImpersonation, async (req, res) => {
  try {
    const membership = await ownMembership(req);
    if (!membership || membership.status !== "active") return res.status(404).json({ error: "Membership not found" });
    if (!membership.endsAt) {
      membership.cancelRequestedAt = new Date();
      membership.endsAt = endDateFor(membership);
      await membership.save();
      await releaseDays(membership._id, membership.endsAt);
    }
    res.json({ success: true, endsAt: membership.endsAt });
  } catch (err) {
    console.error("Membership cancel error:", err.message);
    res.status(500).json({ error: "Could not cancel the membership." });
  }
});

// ── Picking days ───────────────────────────────────────────────────────────
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

router.get("/:id/days", auth, async (req, res) => {
  try {
    const membership = await ownMembership(req);
    if (!membership) return res.status(404).json({ error: "Membership not found" });
    res.json({ success: true, ...(await listDays(membership)) });
  } catch (err) {
    console.error("Membership days error:", err.message);
    res.status(500).json({ error: "Could not load your days." });
  }
});

const changeDay = (change) => async (req, res) => {
  try {
    const membership = await ownMembership(req);
    if (!membership) return res.status(404).json({ error: "Membership not found" });
    if (!DAY_KEY.test(req.params.date)) return res.status(400).json({ error: "That day can't be picked." });
    const result = await change(membership, req.params.date);
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json({ success: true });
  } catch (err) {
    console.error("Membership day error:", err.message);
    res.status(500).json({ error: "Could not save that day." });
  }
};
router.put("/:id/days/:date", auth, blockDuringImpersonation, changeDay(pickDay));
router.delete("/:id/days/:date", auth, blockDuringImpersonation, changeDay(removeDay));

// Pay a failed month with another card, which is then used from here on.
router.post("/:id/card", auth, blockDuringImpersonation, async (req, res) => {
  try {
    const membership = await ownMembership(req);
    const period = membership?.status === "active" && membership.periods[membership.periods.length - 1];
    if (!period || period.status !== "failed") return res.status(400).json({ error: "There is no failed payment to make." });
    const pi = await stripe.paymentIntents.create(
      {
        amount: membership.pricePence,
        currency: PAYMENTS_CONFIG.currency,
        customer: membership.customerId,
        setup_future_usage: "off_session",
        payment_method_types: ["card"],
        transfer_group: `membership_${membership._id}`,
        description: `Membership month ${period.index}`,
        metadata: { membershipId: String(membership._id), period: String(period.index), type: "membership" },
      },
      { idempotencyKey: `membership-card:${membership._id}:${period.index}:${period.attempts}` }
    );
    // Hold the automatic retry back while the member is paying.
    period.paymentIntentId = pi.id;
    period.nextRetryAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await membership.save();
    res.json({ success: true, clientSecret: pi.client_secret, amount: pounds(membership.pricePence) });
  } catch (err) {
    console.error("Membership card error:", err.message);
    res.status(500).json({ error: "Could not start the payment." });
  }
});

module.exports = router;
