const containsBlockedContent = require("./messageFilter");

const MAX_REASON_LENGTH = 200;

// The guest's one sentence on what they are booking the space for. The host
// reads it before payment, so it follows the same no-contact-details rule as
// messages. Returns { reason } or { error }. Optional here (the website asks
// for it) so a page opened before this shipped can still book.
function readBookingReason(value) {
  const reason = (typeof value === "string" ? value : "").replace(/\s+/g, " ").trim();
  if (!reason) return { reason: undefined };
  if (reason.length > MAX_REASON_LENGTH) {
    return { error: `Please keep your reason for booking under ${MAX_REASON_LENGTH} characters.` };
  }
  if (containsBlockedContent(reason)) {
    return { error: "Please leave contact details, links and addresses out of your reason for booking." };
  }
  return { reason };
}

module.exports = { readBookingReason, MAX_REASON_LENGTH };
