const mongoose = require("mongoose");

// One day a member has picked. It closes that unit of the space to normal
// bookings (utils/unitAvailability.js). Kept apart from Property.blockedDates,
// which the listing editors rewrite wholesale.
const membershipDaySchema = new mongoose.Schema(
  {
    property: { type: mongoose.Schema.Types.ObjectId, ref: "Property", required: true },
    membership: { type: mongoose.Schema.Types.ObjectId, ref: "Membership", required: true },
    date: { type: String, required: true }, // "YYYY-MM-DD", UK calendar day
    unitIndex: { type: Number, required: true },
  },
  { timestamps: true }
);

// Two members can't get the same unit on a day, nor one member a day twice.
membershipDaySchema.index({ property: 1, date: 1, unitIndex: 1 }, { unique: true });
membershipDaySchema.index({ membership: 1, date: 1 }, { unique: true });

module.exports = mongoose.model("MembershipDay", membershipDaySchema);
