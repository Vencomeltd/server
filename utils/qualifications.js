const Qualification = require("../models/Qualification");
const { deletePrivate } = require("./privateFiles");

// Removes a closed account's qualifications, files included. The record goes
// only once its file is gone, so a storage failure leaves something to retry.
async function deleteQualificationsOf(userId) {
  for (const item of await Qualification.find({ user: userId })) {
    try {
      await deletePrivate(item.file);
      await Qualification.deleteOne({ _id: item._id });
    } catch (err) {
      console.error(`Could not delete qualification ${item._id}:`, err.message);
    }
  }
}

module.exports = { deleteQualificationsOf };
