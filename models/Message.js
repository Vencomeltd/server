const mongoose = require("mongoose");

const messageSchema = new mongoose.Schema({
  conversation: { type: mongoose.Schema.Types.ObjectId, ref: "Conversation", required: true },
  // A VenCome message (staff reply or automatic first reply) has no sender, so
  // it can never show as the host or guest, or reveal which staff member wrote it.
  sender: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: function () { return !this.fromVenCome; } },
  fromVenCome: { type: Boolean, default: false },
  automated: { type: Boolean, default: false },
  sentBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", select: false },
  text: { type: String, required: true, maxLength: 5000 },
  read: { type: Boolean, default: false },
  blocked: { type: Boolean, default: false },
  blockReason: String,
}, { timestamps: true });

messageSchema.index({ conversation: 1, createdAt: -1 });
messageSchema.index({ sender: 1 });

module.exports = mongoose.model("Message", messageSchema);
