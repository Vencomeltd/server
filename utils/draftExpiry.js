// Unpublished drafts are removed 30 days after the host's last edit (updatedAt),
// and never without a warning email at least 7 days earlier. Editing the draft
// after a warning restarts the clock. A draft whose host can't be emailed is kept.
const cron = require("node-cron");
const Draft = require("../models/Draft");
require("../models/User"); // for populate("host")
const sendEmail = require("./sendEmail");
const { renderEmail, blocks } = require("./emailTemplates");

const DAY_MS = 24 * 60 * 60 * 1000;
const REMOVE_AFTER_DAYS = 30;
const GRACE_DAYS = 7;
const WARN_AFTER_DAYS = REMOVE_AFTER_DAYS - GRACE_DAYS;

const daysAgo = (now, days) => new Date(now.getTime() - days * DAY_MS);
const warned = (draft) => Boolean(draft.removalWarnedAt) && draft.removalWarnedAt >= draft.updatedAt;

async function expireDrafts(now = new Date()) {
  const drafts = await Draft.find({ updatedAt: { $lte: daysAgo(now, WARN_AFTER_DAYS) } })
    .select("host title updatedAt removalWarnedAt")
    .populate("host", "email firstName displayName");

  let warnings = 0;
  let removed = 0;
  for (const draft of drafts) {
    try {
      if (warned(draft)) {
        if (draft.removalWarnedAt > daysAgo(now, GRACE_DAYS)) continue;
        // Matching on updatedAt keeps a draft the host saved a moment ago.
        removed += (await Draft.deleteOne({ _id: draft._id, updatedAt: draft.updatedAt })).deletedCount;
        continue;
      }
      if (!draft.host?.email) continue;
      const name = draft.host.firstName || draft.host.displayName || "there";
      const date = new Date(now.getTime() + GRACE_DAYS * DAY_MS).toLocaleDateString("en-GB", {
        day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London",
      });
      const url = `${process.env.CLIENT_URL || "https://www.vencome.com"}/create-space?draft=${draft._id}`;
      await sendEmail({
        to: draft.host.email,
        text: `Hi ${name}, your draft listing "${draft.title}" will be removed on ${date}. To keep it, open it and press Save Draft, or publish it: ${url}`,
        ...(await renderEmail("draft_removal", { firstName: name, spaceName: draft.title, date, button: blocks.button(url, "Open my draft") })),
        category: "reminder",
      });
      // Only after the email went out, so a failed send never leads to removal.
      await Draft.updateOne({ _id: draft._id }, { removalWarnedAt: now }, { timestamps: false });
      warnings += 1;
    } catch (err) {
      console.error(`[Draft expiry] Failed for draft ${draft._id}:`, err.message);
    }
  }
  if (warnings || removed) console.log(`[Draft expiry] Warned ${warnings}, removed ${removed}`);
  return { warnings, removed };
}

function setupDraftExpiry() {
  cron.schedule("20 * * * *", () => expireDrafts().catch((err) => console.error("[Draft expiry] Error:", err.message)));
}

module.exports = setupDraftExpiry;
module.exports.expireDrafts = expireDrafts;
module.exports.WARN_AFTER_DAYS = WARN_AFTER_DAYS;
