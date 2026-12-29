// Admin memberships desk (utils/membershipBilling.js), mounted at
// /api/admin/memberships. Lists memberships, ends one, or holds back / releases
// a member's deposit. Every action is written to the membership's audit trail.
const express = require("express");
const { body, param, query, validationResult } = require("express-validator");
const { adminAuth, requireAdminRole } = require("../middleware/auth");
const Membership = require("../models/Membership");
const { endMembership } = require("../utils/membershipBilling");

const router = express.Router();
router.use(adminAuth, requireAdminRole("support"));

const validate = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ error: errors.array()[0].msg });
  next();
};

const idParam = param("id").isMongoId().withMessage("Invalid membership id");
const confirmed = body("confirm").equals("true").withMessage("Confirm this action");
const note = body("note").isString().trim().isLength({ min: 3, max: 500 }).withMessage("Add a short reason");

async function audit(id, by, action, text) {
  await Membership.updateOne({ _id: id }, { $push: { audit: { by, action, note: text } } });
  console.log(`[Audit] Admin ${by} ${action} membership ${id}${text ? ` (${text})` : ""}`);
}

// GET / -- ?status=active (default) or all, newest first.
router.get("/", [query("status").optional().isIn(["active", "all"])], validate, async (req, res) => {
  try {
    const filter = req.query.status === "all" ? {} : { status: { $in: ["pending", "active"] } };
    const memberships = await Membership.find(filter)
      .populate("property", "title listingType parentBuildingTitle")
      .populate("guest", "firstName lastName displayName email")
      .populate("host", "firstName lastName displayName email")
      .populate("audit.by", "firstName lastName email")
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    res.json({
      memberships: memberships.map((m) => ({
        id: String(m._id),
        status: m.status,
        endReason: m.endReason || null,
        property: m.property,
        guest: m.guest,
        host: m.host,
        pricePence: m.pricePence,
        depositPence: m.depositPence,
        depositHeld: !!m.depositHeld,
        depositRefundedAt: m.depositRefundedAt || null,
        startDate: m.startDate,
        endsAt: m.endsAt || null,
        endedAt: m.endedAt || null,
        periods: m.periods.map((p) => ({ index: p.index, start: p.start, status: p.status, attempts: p.attempts, lastError: p.lastError || null })),
        audit: m.audit || [],
      })),
    });
  } catch (err) {
    console.error("List memberships error:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

// POST /:id/end -- { confirm: "true", note } ends the membership now. Months
// already paid, payouts and invoices are left as they are.
router.post("/:id/end", [idParam, confirmed, note], validate, async (req, res) => {
  try {
    const membership = await Membership.findById(req.params.id);
    if (!membership) return res.status(404).json({ error: "Membership not found" });
    if (membership.status === "ended") return res.status(400).json({ error: "This membership has already ended." });
    await endMembership(membership, "admin");
    await audit(membership._id, req.user.id, "ended", req.body.note);
    res.json({ success: true });
  } catch (err) {
    console.error("End membership error:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

// POST /:id/deposit -- { confirm: "true", hold: true|false, note } stops the
// automatic deposit refund, or lets it go ahead again.
router.post("/:id/deposit", [idParam, confirmed, note, body("hold").isBoolean().withMessage("Say whether to hold the deposit").toBoolean()], validate, async (req, res) => {
  try {
    const membership = await Membership.findById(req.params.id);
    if (!membership) return res.status(404).json({ error: "Membership not found" });
    if (!membership.depositPence) return res.status(400).json({ error: "This membership has no deposit." });
    if (membership.depositRefundedAt) return res.status(400).json({ error: "The deposit has already been returned." });
    await Membership.updateOne({ _id: membership._id }, { $set: { depositHeld: req.body.hold } });
    await audit(membership._id, req.user.id, req.body.hold ? "deposit_held" : "deposit_released", req.body.note);
    res.json({ success: true, depositHeld: req.body.hold });
  } catch (err) {
    console.error("Membership deposit error:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

module.exports = router;
