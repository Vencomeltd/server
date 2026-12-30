const mongoose = require("mongoose");

// A certificate or licence a guest added to their account. Kept apart from
// User so no route that returns a user can include it by accident. `file` is a
// private storage key (utils/privateFiles.js), never a link.
const qualificationSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    title: { type: String, required: true, trim: true, maxlength: 100 },
    file: { type: String, required: true },
    fileName: { type: String, required: true },
  },
  { timestamps: true }
);

module.exports = mongoose.model("Qualification", qualificationSchema);
