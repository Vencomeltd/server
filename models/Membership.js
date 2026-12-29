const mongoose = require("mongoose");

// A guest's membership of a host's plan (models/MembershipPlan.js). The terms
// are copied in at joining, so a later plan change never alters what an
// existing member pays or gets.
const periodSchema = new mongoose.Schema(
  {
    index: { type: Number, required: true }, // 1 = the first month
    start: { type: Date, required: true },
    end: { type: Date, required: true },
    status: { type: String, enum: ["due", "paid", "failed"], default: "due" },
    paymentIntentId: String,
    chargeId: String,
    paidAt: Date,
    attempts: { type: Number, default: 0 },
    nextRetryAt: Date,
    lastError: String,
    transferId: String,
    transferredAt: Date,
  },
  { _id: false }
);

// What VenCome staff did to a membership, kept on it.
const auditSchema = new mongoose.Schema({
  by: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  action: String,
  note: String,
  at: { type: Date, default: Date.now },
});

const membershipSchema = new mongoose.Schema(
  {
    property: { type: mongoose.Schema.Types.ObjectId, ref: "Property", required: true, index: true },
    host: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    guest: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    // The plan joined. Missing on older memberships: they are on the listing's first.
    plan: { type: mongoose.Schema.Types.ObjectId, ref: "MembershipPlan" },
    // pending: first payment not made yet. active: a member. ended: over.
    status: { type: String, enum: ["pending", "active", "ended"], default: "pending", index: true },
    terms: {
      planName: String,
      daysPerMonth: Number,
      weekdays: [String],
      openTime: String,
      closeTime: String,
      minimumMonths: Number,
    },
    pricePence: { type: Number, required: true }, // what the member pays each month
    commissionPence: { type: Number, required: true },
    hostPence: { type: Number, required: true },
    depositPence: { type: Number, default: 0 },
    depositRefundedAt: Date,
    depositHeld: { type: Boolean, default: false }, // set by VenCome to stop the automatic refund
    agreement: { type: String, required: true },
    agreedAt: { type: Date, required: true },
    customerId: String,
    paymentMethodId: String,
    startDate: Date,
    cancelRequestedAt: Date,
    endsAt: Date,
    endedAt: Date,
    endReason: { type: String, enum: ["cancelled", "payment_failed", "not_paid", "admin"] },
    periods: [periodSchema],
    audit: [auditSchema],
  },
  { timestamps: true }
);

module.exports = mongoose.model("Membership", membershipSchema);
