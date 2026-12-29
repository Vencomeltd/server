const mongoose = require("mongoose");

// A host's own membership plan for one bookable listing (a single listing or a
// room): a member pays monthly and picks up to daysPerMonth days.
const membershipPlanSchema = new mongoose.Schema(
  {
    property: { type: mongoose.Schema.Types.ObjectId, ref: "Property", required: true, unique: true },
    host: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    // False = the host has paused it: no new members.
    active: { type: Boolean, default: true },
    // As the host entered it, in pence, per month.
    enteredPence: { type: Number, required: true, min: 100 },
    vatStatus: { type: String, enum: ["none", "includes", "excludes"], default: "none" },
    vatRatePct: { type: Number, default: 0, min: 0, max: 100 },
    daysPerMonth: { type: Number, required: true, min: 1, max: 28 },
    weekdays: {
      type: [String],
      enum: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"],
      required: true,
    },
    openTime: { type: String, required: true },
    closeTime: { type: String, required: true },
    // Most members the plan takes at once.
    places: { type: Number, required: true, min: 1 },
    minimumMonths: { type: Number, default: 1, min: 1, max: 24 },
    depositPence: { type: Number, default: 0, min: 0 },
    notes: { type: String, default: "", maxlength: 1000 },
  },
  { timestamps: true }
);

module.exports = mongoose.model("MembershipPlan", membershipPlanSchema);
