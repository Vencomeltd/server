const express = require("express");
const { cleanFaqs } = require("../utils/categoryFaqs");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const { adminAuth, requireAdminRole } = require("../middleware/auth");
const { deleteQualificationsOf } = require("../utils/qualifications");
const User = require("../models/User");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const { emailNewMessage } = require("../utils/messageEmail");
const Booking = require("../models/Booking");
const Property = require("../models/Property");
const Draft = require("../models/Draft");
const EmailTemplate = require("../models/EmailTemplate");
const { TEMPLATES: EMAIL_TEMPLATES, renderEmail, clearTemplateCache, blocks: emailBlocks } = require("../utils/emailTemplates");
const ProspectEmail = require("../models/ProspectEmail");
const Report = require("../models/Report");
const SupportTicket = require("../models/SupportTicket");
const { geocodeAddress } = require("../utils/geocode");
const { NOT_UNIT } = require("../utils/buildingListings");
const { listingName } = require("../utils/listingName");

// A booking or listing as the admin tables show it: a room is "<room> (<building>)".
const withDisplayTitle = (doc) => {
  const plain = doc.toObject ? doc.toObject() : doc;
  if (plain.property?.title) plain.property.displayTitle = listingName(plain.property, "admin");
  return plain;
};
const Payment = require("../models/Payment");
const Payout = require("../models/Payout");
const Review = require("../models/Review");
const Market = require("../models/Market");
const Category = require("../models/Category");
const Broadcast = require("../models/Broadcast");
const BroadcastTemplate = require("../models/BroadcastTemplate");
const PlatformSettings = require("../models/PlatformSettings");
const { generateOTP, storeOTP, verifyOTP } = require("../utils/otp");
const SupportAccessLog = require("../models/SupportAccessLog");
const SupportAccessRequest = require("../models/SupportAccessRequest");
const EmailLog = require("../models/EmailLog");
const { generateInvoicePDF } = require("../utils/generateInvoice");
const sendEmail = require("../utils/sendEmail");
const sendSMS = require("../utils/sendSMS");
const createNotification = require("../utils/notify");
const { client: redisClient } = require("../utils/redisClient");
const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const makeUserHost = require("../utils/stripeConnect");
const router = express.Router();

// signedInAt (seconds) is when the admin entered their password; renewing a
// session keeps it, so renewals can't go on for ever.
const signAdminToken = async (user, signedInAt = Math.floor(Date.now() / 1000)) => {
  const settings = await PlatformSettings.getSettings();
  return jwt.sign(
    { id: user._id, isAdmin: true, signedInAt },
    process.env.JWT_SECRET,
    { expiresIn: `${settings.sessionTimeoutMinutes}m` }
  );
};

// However active they are, an admin signs in again after this long.
const MAX_ADMIN_SESSION_SECONDS = 7 * 24 * 60 * 60;

const adminUserPayload = (user) => ({
  _id: user._id,
  email: user.email,
  firstName: user.firstName,
  lastName: user.lastName,
  isAdmin: user.isAdmin,
});

// ─── Admin login (separate from regular user login) ──────────────────────────
// Second factor (email OTP) is gated by PlatformSettings.requireAdmin2FA —
// Settings -> Security tab. Defaults on: admin accounts are the most
// sensitive tier on the platform and previously had NO 2FA at all, unlike
// every regular user, who already goes through this same OTP step on every
// login (see routes/auth.js /login + /verify-login).
router.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required" });
    }

    const user = await User.findOne({ email: email.toLowerCase() });
    if (!user || !user.isAdmin) {
      return res.status(403).json({ error: "Invalid admin credentials" });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(403).json({ error: "Invalid admin credentials" });
    }

    const settings = await PlatformSettings.getSettings();
    if (!settings.requireAdmin2FA) {
      const token = await signAdminToken(user);
      return res.json({ success: true, token, user: adminUserPayload(user) });
    }

    const otp = generateOTP();
    await storeOTP(`admin:${user.email}`, otp);
    await sendEmail({
      to: user.email,
      subject: "Admin Login Verification Code",
      html: `
        <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;">
          <img src="https://vencome.com/VenCome.jpg" alt="VenCome" style="height:40px;margin-bottom:24px;" />
          <p>An admin login was attempted for this account. Use the code below to complete it:</p>
          <p style="font-size:28px;font-weight:800;letter-spacing:4px;color:#0A1628;">${otp}</p>
          <p style="font-size:13px;color:#9CA3AF;">Expires in 10 minutes. If this wasn't you, ignore this email.</p>
        </div>
      `,
    });

    res.json({ requiresVerification: true, message: "OTP sent to email" });
  } catch (err) {
    console.error("Admin login error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/verify-login", async (req, res) => {
  try {
    const { email, otp } = req.body;
    if (!email || !otp) return res.status(400).json({ error: "Email and OTP are required" });

    const user = await User.findOne({ email: email.toLowerCase() });
    if (!user || !user.isAdmin) return res.status(403).json({ error: "Invalid admin credentials" });

    const valid = await verifyOTP(`admin:${user.email}`, otp);
    if (!valid) return res.status(400).json({ error: "Invalid or expired code" });

    const token = await signAdminToken(user);
    res.json({ success: true, token, user: adminUserPayload(user) });
  } catch (err) {
    console.error("Admin verify-login error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// All admin routes require adminAuth
router.use(adminAuth);

// Who the signed-in admin is, with their effective role. Unlike /auth/me this
// only answers for real admins (adminAuth checks the database), so the admin
// panel can confirm access before it shows anything.
router.get("/me", async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("firstName lastName displayName email profileImage adminTitle");
    if (!user) return res.status(404).json({ error: "User not found" });
    res.json({ ...(user.toObject ? user.toObject() : user), isAdmin: true, adminRole: req.user.adminRole });
  } catch (err) {
    console.error("Admin me error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// A fresh token for an admin who is still working. The session timeout used to
// run from the moment of signing in, so it cut people off in the middle of
// something; the panel now calls this while the admin is active, and the timeout
// only ends a session that has been left alone.
router.post("/session/renew", async (req, res) => {
  try {
    const signedInAt = Number(req.user.signedInAt || req.user.iat) || 0;
    if (Date.now() / 1000 - signedInAt > MAX_ADMIN_SESSION_SECONDS) {
      return res.status(403).json({ error: "Please sign in again", code: "session_too_old" });
    }
    res.json({ token: await signAdminToken({ _id: req.user.id }, signedInAt) });
  } catch (err) {
    console.error("Admin session renew error:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

// Tiered access on top of adminAuth — full_admin always passes every gate.
// /stats and /overview-analytics are intentionally left ungated (every tier
// sees the dashboard home). Team management stays full_admin-only below.
router.use(["/users", "/verifications", "/reports", "/properties", "/bookings", "/support-tickets", "/drafts", "/prospect-emails", "/emails"], requireAdminRole("support"));
router.use(["/payments", "/payouts", "/invoices", "/commission"], requireAdminRole("finance"));
router.use(["/markets", "/categories", "/broadcast"], requireAdminRole("content"));
router.use(["/team", "/settings"], requireAdminRole());

// ─── Host and guest messages ─────────────────────────────────────────────────
// VenCome staff can read any conversation, for support and safety, and reply as
// VenCome. Reading changes nothing: no unread flags, no notifications. Each open
// and each reply is logged.
router.use("/conversations", requireAdminRole("support"));

router.get("/conversations", async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = 30;
    const search = String(req.query.search || "").trim().slice(0, 100);
    let filter = {};
    if (search) {
      const match = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      const [people, listings] = await Promise.all([
        User.find({ $or: [{ email: match }, { firstName: match }, { lastName: match }, { displayName: match }] }).select("_id").limit(200),
        Property.find({ title: match }).select("_id").limit(200),
      ]);
      const peopleIds = people.map((p) => p._id);
      filter = {
        $or: [
          { host: { $in: peopleIds } },
          { guest: { $in: peopleIds } },
          { property: { $in: listings.map((l) => l._id) } },
          { lastMessage: match },
        ],
      };
    }
    const [conversations, total] = await Promise.all([
      Conversation.find(filter)
        .sort({ lastMessageAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate("host", "firstName lastName displayName email")
        .populate("guest", "firstName lastName displayName email")
        .populate("property", "title"),
      Conversation.countDocuments(filter),
    ]);
    res.json({ conversations, total, page, pages: Math.max(1, Math.ceil(total / limit)) });
  } catch (err) {
    console.error("Admin conversations error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/conversations/:id", async (req, res) => {
  try {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.status(400).json({ error: "Invalid conversation ID" });
    const conversation = await Conversation.findById(req.params.id)
      .populate("host", "firstName lastName displayName email")
      .populate("guest", "firstName lastName displayName email")
      .populate("property", "title");
    if (!conversation) return res.status(404).json({ error: "Conversation not found" });
    const messages = await Message.find({ conversation: conversation._id })
      .sort({ createdAt: 1 })
      .populate("sender", "firstName lastName displayName");
    console.log(`[Audit] Admin ${req.user.id} opened conversation ${conversation._id}`);
    res.json({ conversation, messages });
  } catch (err) {
    console.error("Admin conversation error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// A staff reply. Both sides see it as "VenCome", never as the host or guest.
router.post("/conversations/:id/messages", async (req, res) => {
  try {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.status(400).json({ error: "Invalid conversation ID" });
    const text = String(req.body?.text || "").trim();
    if (!text || text.length > 2000) return res.status(400).json({ error: "Write a message of up to 2000 characters" });
    const conversation = await Conversation.findById(req.params.id);
    if (!conversation) return res.status(404).json({ error: "Conversation not found" });

    const created = await Message.create({ conversation: conversation._id, fromVenCome: true, text, sentBy: req.user.id });
    const message = created.toObject ? created.toObject() : { ...created };
    delete message.sentBy;
    await Conversation.findByIdAndUpdate(conversation._id, { lastMessage: `VenCome: ${text}`.slice(0, 100), lastMessageAt: new Date() });
    console.log(`[Audit] Admin ${req.user.id} replied as VenCome in conversation ${conversation._id}`);

    const io = req.app.get("io");
    const conversationId = String(conversation._id);
    io?.to(conversationId).emit("message", message);
    for (const [recipient, isHost] of [[conversation.host, true], [conversation.guest, false]]) {
      io?.to(`user_${recipient}`).emit("newMessage", { conversationId, message });
      emailNewMessage(recipient, text, conversationId, isHost, true);
    }
    res.status(201).json({ message });
  } catch (err) {
    console.error("Admin reply error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// SEO landing-page intros (write + approve) -- see routes/adminLandingPages.js.
router.use("/landing-pages", requireAdminRole("content"), require("./adminLandingPages"));

// ─── Searches and where visitors drop off (see routes/siteEvents.js)
router.get("/analytics/searches", async (req, res) => {
  try {
    const days = Math.min(365, parseInt(req.query.days, 10) || 30);
    res.json({ success: true, ...(await require("./siteEvents").searchReport(days)) });
  } catch (err) {
    console.error("Search analytics error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// ─── Visitor analytics -- country + how they found the site ───────────────────
router.get("/analytics/visitors", async (req, res) => {
  try {
    const VisitorSession = require("../models/VisitorSession");
    const days = Math.min(365, parseInt(req.query.days, 10) || 30);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const [byCountry, bySource, total] = await Promise.all([
      VisitorSession.aggregate([
        { $match: { createdAt: { $gte: since } } },
        { $group: { _id: "$country", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 20 },
      ]),
      VisitorSession.aggregate([
        { $match: { createdAt: { $gte: since } } },
        { $group: { _id: "$source", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      VisitorSession.countDocuments({ createdAt: { $gte: since } }),
    ]);

    res.json({
      success: true,
      total,
      byCountry: byCountry.map((r) => ({ country: r._id, count: r.count })),
      bySource: bySource.map((r) => ({ source: r._id, count: r.count })),
    });
  } catch (err) {
    console.error("Visitor analytics error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// ─── Dashboard stats ──────────────────────────────────────────────────────────
router.get("/stats", async (req, res) => {
  try {
    // QA/throwaway accounts (isTestAccount) skew every count below if left
    // in -- exclude them and anything they host/guest so the dashboard
    // reflects real platform activity, not testing noise.
    const testUserIds = await User.find({ isTestAccount: true }).distinct("_id");
    const notTestUser = { $nin: testUserIds };

    const [users, properties, bookings, reports, pendingVerifications, escrowPending, activeUsers, pendingListings, activeRooms] = await Promise.all([
      User.countDocuments({ isTestAccount: { $ne: true } }),
      Property.countDocuments({ isActive: true, ...NOT_UNIT, host: notTestUser }),
      Booking.countDocuments({ guest: notTestUser, host: notTestUser }),
      Report.countDocuments({ status: "open" }),
      User.countDocuments({ "businessVerification.status": "under_review", isTestAccount: { $ne: true } }),
      Booking.find({ isPaid: true, escrowReleased: false, status: "completed", guest: notTestUser, host: notTestUser }).select("hostAmount"),
      // Platform-wide, unlike the client's old page-scoped filter (which
      // only ever looked at whatever 20 users / 50 listings happened to be
      // on the currently-fetched page, silently under-reporting once there
      // was more than one page of either).
      User.countDocuments({ isBanned: { $ne: true }, isTestAccount: { $ne: true } }),
      Property.countDocuments({ isActive: false, ...NOT_UNIT, host: notTestUser }),
      Property.countDocuments({ isActive: true, listingType: "unit", host: notTestUser }),
    ]);
    const totalEscrow = escrowPending.reduce((s, b) => s + b.hostAmount, 0);
    res.json({
      users,
      properties,
      bookings,
      openReports: reports,
      pendingVerifications,
      totalEscrowPending: totalEscrow,
      activeUsers,
      pendingListings,
      activeRooms,
    });
  } catch { res.status(500).json({ error: "Server error" }); }
});

router.get("/overview-analytics", async (req, res) => {
  try {
    const Booking = require("../models/Booking");
    const Property = require("../models/Property");

    // Same test-account exclusion as GET /stats -- otherwise QA testing
    // activity distorts the revenue/bookings chart and category breakdown.
    const testUserIds = await User.find({ isTestAccount: true }).distinct("_id");

    // Revenue & bookings by month, last 12 months
    const twelveMonthsAgo = new Date();
    twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 11);
    twelveMonthsAgo.setDate(1);
    twelveMonthsAgo.setHours(0, 0, 0, 0);

    const monthlyBookings = await Booking.aggregate([
      {
        $match: {
          createdAt: { $gte: twelveMonthsAgo },
          status: { $in: ["confirmed", "completed"] },
          guest: { $nin: testUserIds },
          host: { $nin: testUserIds },
        },
      },
      {
        $group: {
          _id: { year: { $year: "$createdAt" }, month: { $month: "$createdAt" } },
          revenue: { $sum: "$totalPrice" },
          bookings: { $sum: 1 },
        },
      },
      { $sort: { "_id.year": 1, "_id.month": 1 } },
    ]);

    const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const chartData = monthlyBookings.map((m) => ({
      month: monthNames[m._id.month - 1],
      revenue: m.revenue || 0,
      bookings: m.bookings || 0,
    }));

    // Listings by category
    const categoryBreakdown = await Property.aggregate([
      { $match: { host: { $nin: testUserIds } } },
      { $group: { _id: "$category", count: { $sum: 1 } } },
      {
        $lookup: {
          from: "categories",
          localField: "_id",
          foreignField: "_id",
          as: "categoryInfo",
        },
      },
      { $unwind: { path: "$categoryInfo", preserveNullAndEmptyArrays: true } },
      {
        $project: {
          name: { $ifNull: ["$categoryInfo.name", "Uncategorized"] },
          count: 1,
        },
      },
      { $sort: { count: -1 } },
    ]);

    res.json({
      success: true,
      chartData,
      categoryData: categoryBreakdown.map((c) => ({ name: c.name, count: c.count })),
    });
  } catch (err) {
    console.error("Error fetching overview analytics:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// ─── Users ────────────────────────────────────────────────────────────────────
// The admin Users tabs. Filtered and counted here, across every user --
// the tabs used to count and filter only the 20 users on the current page.
const USER_TABS = {
  all: {},
  customers: { isHost: { $ne: true } },
  hosts: { isHost: true },
  unverified: { isVerified: { $ne: true } },
  suspended: { isBanned: true },
  pending: { isHost: true, "businessVerification.status": "under_review" },
};
const NOT_TEST = { isTestAccount: { $ne: true } };

// Each tab's total, without and with test accounts. "all" without test
// accounts is the same number as GET /stats' users (the Overview total).
router.get("/users/counts", async (req, res) => {
  try {
    const tabs = Object.keys(USER_TABS);
    const count = (extra) => Promise.all(tabs.map((tab) => User.countDocuments({ ...USER_TABS[tab], ...extra })));
    const [real, all, test] = await Promise.all([count(NOT_TEST), count({}), User.countDocuments({ isTestAccount: true })]);
    const byTab = (values) => Object.fromEntries(tabs.map((tab, i) => [tab, values[i]]));
    res.json({ excludingTest: byTab(real), includingTest: byTab(all), testAccounts: test });
  } catch (err) {
    console.error("Admin user counts error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/users", async (req, res) => {
  const { page = 1, limit = 20, q, role, status, excludeTest, tab } = req.query;
  const filter = { ...(USER_TABS[tab] || {}) };
  if (q) {
    const pattern = { $regex: String(q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
    filter.$or = [{ email: pattern }, { firstName: pattern }, { lastName: pattern }, { displayName: pattern }];
  }
  const roleFilters = { host: { isHost: true }, customer: { isHost: { $ne: true } }, admin: { isAdmin: true } };
  const statusFilters = {
    suspended: { isBanned: true },
    unverified: { isBanned: { $ne: true }, isVerified: { $ne: true } },
    "pending verification": { isBanned: { $ne: true }, isVerified: true, isHost: true, "businessVerification.status": "under_review" },
    active: { isBanned: { $ne: true }, isVerified: true, $or: [{ isHost: { $ne: true } }, { "businessVerification.status": { $ne: "under_review" } }] },
  };
  const dropdowns = [roleFilters[role], statusFilters[status]].filter(Boolean);
  if (dropdowns.length) filter.$and = dropdowns;
  // Opt-in only -- the browsable Users list should still surface test
  // accounts so admin can find/manage them, but the dashboard's summary
  // counts (see AdminDashboard.jsx fetchUsers) ask for this explicitly so
  // "Total Users" matches the same real-activity-only number GET /stats
  // already computes.
  if (excludeTest === "true") filter.isTestAccount = { $ne: true };
  const skip = (parseInt(page) - 1) * parseInt(limit);
  const [users, total] = await Promise.all([
    User.find(filter).select("-password -otp -otpExpires").sort({ createdAt: -1 }).skip(skip).limit(parseInt(limit)),
    User.countDocuments(filter),
  ]);
  res.json({ users, total, page: parseInt(page), pages: Math.ceil(total / parseInt(limit)) });
});

// Aggregated drill-down for a single user -- the admin Users tab only ever
// showed name/email/role/status, with no way to see what a host has listed
// or what either side has actually booked without leaving the panel.
router.get("/users/:id/detail", async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select("-password -otp -otpExpires");
    if (!user) return res.status(404).json({ error: "User not found" });

    const [listings, bookingsAsGuest, bookingsAsHost] = await Promise.all([
      user.isHost
        ? Property.find({ host: user._id, ...NOT_UNIT })
            .select("title isActive images createdAt")
            .sort({ createdAt: -1 })
        : Promise.resolve([]),
      Booking.find({ guest: user._id })
        .populate("property", "title")
        .select("property checkIn checkOut totalPrice status createdAt")
        .sort({ createdAt: -1 })
        .limit(20),
      user.isHost
        ? Booking.find({ host: user._id })
            .populate("property", "title")
            .select("property checkIn checkOut totalPrice status createdAt")
            .sort({ createdAt: -1 })
            .limit(20)
        : Promise.resolve([]),
    ]);

    res.json({ user, listings, bookingsAsGuest, bookingsAsHost });
  } catch (err) {
    console.error("Admin user detail error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

router.patch("/users/:id/ban", async (req, res) => {
  const user = await User.findByIdAndUpdate(req.params.id, { isBanned: req.body.ban ?? true }, { new: true }).select("-password");
  if (!user) return res.status(404).json({ error: "User not found" });
  res.json(user);
});

// Full-admin-only even though the broader /users prefix is support-tier —
// granting/revoking admin access is a privilege-escalation-sensitive action.
// Granting needs an explicit role (it used to default to Full Admin, so a bare
// request made someone a Full Admin). Nobody can change their own access, and
// the last Full Admin can never be removed. Every change is audit-logged and
// the grant records who did it and when (adminGrantedBy / adminGrantedAt).
router.patch("/users/:id/admin", requireAdminRole(), async (req, res) => {
  try {
    const { isAdmin, adminRole } = req.body || {};
    if (typeof isAdmin !== "boolean") return res.status(400).json({ error: "isAdmin must be true or false" });
    if (String(req.params.id) === String(req.user.id)) {
      return res.status(400).json({ error: "You can't change your own admin access" });
    }

    let update;
    if (isAdmin) {
      if (!ADMIN_ROLES.includes(adminRole)) {
        return res.status(400).json({ error: `Choose a role: ${ADMIN_ROLES.join(", ")}` });
      }
      update = { $set: { isAdmin: true, adminRole, adminGrantedBy: req.user.id, adminGrantedAt: new Date() } };
    } else {
      if (await isLastFullAdmin(req.params.id)) {
        return res.status(400).json({ error: "You can't remove the last Full Admin" });
      }
      update = { $set: { isAdmin: false }, $unset: { adminRole: "" } };
    }

    const user = await User.findByIdAndUpdate(req.params.id, update, { new: true }).select("-password");
    if (!user) return res.status(404).json({ error: "User not found" });
    console.log(`[Audit] Admin ${req.user.id} ${isAdmin ? `granted admin (${adminRole}) to` : "removed admin access from"} user ${user._id}`);
    res.json(user);
  } catch (err) {
    console.error("Admin access change error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// Admin-triggered password reset — sends the same OTP email used by the
// self-service "forgot password" flow, so the user finishes it themselves
// on /forgot-password. Admin never sees or sets the new password.
// Creates a host account directly, bypassing OTP signup entirely -- hosts
// keep asking staff to build their listing for them, and waiting on OTP
// codes back and forth isn't practical for that workflow. isVerified is set
// true up front so /auth/login logs straight in with the returned password,
// no OTP step (see the isVerified branch in that route). createdByAdmin is
// the audit trail for this account not having gone through normal signup.
router.post("/users/create-host", async (req, res) => {
  try {
    const { email, firstName, lastName, phoneNumber } = req.body;
    if (!email) return res.status(400).json({ error: "Email is required" });

    const normalizedEmail = email.toLowerCase().trim();
    const existing = await User.findOne({ email: normalizedEmail });
    if (existing) return res.status(409).json({ error: "An account with this email already exists" });

    const tempPassword = crypto.randomBytes(9).toString("base64url");
    const hashedPassword = await bcrypt.hash(tempPassword, 12);

    const user = new User({
      email: normalizedEmail,
      password: hashedPassword,
      firstName: firstName || "",
      lastName: lastName || "",
      phoneNumber: phoneNumber || "",
      isHost: true,
      isVerified: true,
      createdByAdmin: req.user.id,
    });
    await user.save();

    res.status(201).json({
      success: true,
      tempPassword,
      user: { id: user._id, email: user.email, firstName: user.firstName, lastName: user.lastName },
    });
  } catch (err) {
    console.error("Admin create-host error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/users/:id/reset-password", async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select("email displayName firstName");
    if (!user) return res.status(404).json({ error: "User not found" });

    const otp = generateOTP();
    await redisClient.setEx(`otp:pwd:${user.email.toLowerCase().trim()}`, 600, otp);

    const name = user.displayName || user.firstName || "there";
    await sendEmail({
      to: user.email,
      subject: "Password Reset OTP",
      html: `
        <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;">
          <h2 style="color:#0A1628;">Password Reset Requested</h2>
          <p>Hi ${name}, a VenCome admin has started a password reset for your account. Use the code below on the password reset page:</p>
          <p style="font-size:28px;font-weight:700;letter-spacing:4px;color:#0A1628;">${otp}</p>
          <p style="color:#6B7280;font-size:13px;">This code expires in 10 minutes. If you didn't expect this, you can ignore it and your password will stay the same.</p>
        </div>
      `,
    });

    res.json({ success: true, message: "Reset code emailed to the user" });
  } catch (err) {
    console.error("Admin reset password error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// ─── Consent-based Account Access (also powers the Technical Support panel
// and the password-reset admin-assist option — one system, three entry
// points; see routes/supportAccess.js for the user-facing grant/deny side).

// POST /users/:id/support-access/request — admin requests access, with an
// optional reason/ticket reference. Emails the user a secure grant/deny
// link, branded as VenCome Support only — JetherVerse never appears here.
router.post("/users/:id/support-access/request", async (req, res) => {
  try {
    const { reason } = req.body;
    const user = await User.findById(req.params.id).select("isAdmin email firstName lastName displayName");
    if (!user) return res.status(404).json({ error: "User not found" });
    if (user.isAdmin) return res.status(403).json({ error: "Cannot request access to an admin account" });

    const existing = await SupportAccessRequest.findOne({ user: user._id, status: "pending" });
    if (existing) return res.status(409).json({ error: "There's already a pending request for this user." });

    const token = crypto.randomBytes(32).toString("hex");
    const request = await SupportAccessRequest.create({
      user: user._id,
      admin: req.user.id,
      reason: reason || "",
      token,
    });

    await SupportAccessLog.create({
      user: user._id,
      admin: req.user.id,
      request: request._id,
      reason: reason || "",
      action: "requested",
    });

    const link = `${process.env.CLIENT_URL}/support-access/${token}`;
    const name = user.firstName || user.displayName || "there";
    await sendEmail({
      to: user.email,
      subject: "VenCome Support is requesting access to your account",
      text: `Hi ${name},\n\nVenCome Support would like to view your account to help with: ${reason || "a support request"}.\n\nYou can review and decide here: ${link}\n\nThis request expires in 24 hours if you don't respond, and you can decline at any time.\n\n— VenCome Support`,
      html: `<p>Hi ${name},</p><p>VenCome Support would like to view your account to help with: <strong>${reason || "a support request"}</strong>.</p><p><a href="${link}">Review this request</a></p><p>This request expires in 24 hours if you don't respond, and you can decline at any time.</p><p>— VenCome Support</p>`,
    }).catch((err) => console.error("Support access request email failed:", err.message));

    res.json({ success: true, requestId: request._id });
  } catch (err) {
    console.error("Support access request error:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

// GET /users/:id/support-access/status — current state for the admin Users
// row action menu: none, pending, granted (active), or expired/denied.
router.get("/users/:id/support-access/status", async (req, res) => {
  try {
    const request = await SupportAccessRequest.findOne({ user: req.params.id }).sort({ createdAt: -1 });
    if (!request) return res.json({ status: "none" });

    const isActiveSession =
      request.status === "granted" &&
      !request.sessionEndedAt &&
      request.sessionExpiresAt &&
      new Date(request.sessionExpiresAt) > new Date();

    res.json({
      status: isActiveSession ? "active" : request.status,
      sessionExpiresAt: request.sessionExpiresAt,
      requestedAt: request.requestedAt,
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Log in as a user with an active, granted, unexpired access session.
// Admins cannot reach this without the user having granted it first.
router.post("/users/:id/impersonate", async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select("isAdmin email firstName lastName displayName isHost");
    if (!user) return res.status(404).json({ error: "User not found" });
    if (user.isAdmin) return res.status(403).json({ error: "Cannot log in as an admin account" });

    const request = await SupportAccessRequest.findOne({
      user: user._id,
      status: "granted",
      sessionEndedAt: { $exists: false },
    }).sort({ createdAt: -1 });

    if (!request || !request.sessionExpiresAt || new Date(request.sessionExpiresAt) < new Date()) {
      return res.status(403).json({ error: "This user has not granted active support access" });
    }

    const token = jwt.sign(
      { id: user._id, impersonatedBy: req.user.id, supportRequestId: request._id.toString() },
      process.env.JWT_SECRET,
      { expiresIn: "1h" }
    );

    await SupportAccessLog.create({
      user: user._id,
      admin: req.user.id,
      request: request._id,
      action: "accessed",
    });

    res.json({
      token,
      sessionExpiresAt: request.sessionExpiresAt,
      userName: user.displayName || [user.firstName, user.lastName].filter(Boolean).join(" ") || user.email,
    });
  } catch (err) {
    console.error("Impersonate error:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

// POST /users/:id/support-access/end-session — admin ends an active session
// early, from the persistent "Viewing as X" banner's Return to Admin button.
router.post("/users/:id/support-access/end-session", async (req, res) => {
  try {
    const request = await SupportAccessRequest.findOne({
      user: req.params.id,
      status: "granted",
      sessionEndedAt: { $exists: false },
    }).sort({ createdAt: -1 });

    if (request) {
      request.sessionEndedAt = new Date();
      await request.save();
      await SupportAccessLog.create({
        user: request.user,
        admin: req.user.id,
        request: request._id,
        action: "ended",
      });
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Audit trail for the flow above — every request/grant/deny/expiry/access/
// end for a given user.
router.get("/users/:id/support-access-logs", async (req, res) => {
  try {
    const logs = await SupportAccessLog.find({ user: req.params.id })
      .populate("admin", "firstName lastName displayName email")
      .sort({ createdAt: -1 })
      .limit(50);
    res.json({ logs });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Delete a user — guarded the same way as self-service account deletion
// (DELETE /auth/account) so admins can't silently orphan live listings,
// pending bookings, or payouts still sitting in escrow.
router.delete("/users/:id", async (req, res) => {
  try {
    const userId = req.params.id;
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ error: "User not found" });
    if (user.isAdmin) return res.status(400).json({ error: "Remove admin access before deleting this user" });

    const [activeListings, unresolvedBookings, unpaidOutBookings] = await Promise.all([
      Property.countDocuments({ host: userId, isActive: true }),
      Booking.countDocuments({
        $or: [{ host: userId }, { guest: userId }],
        status: { $in: ["pending", "confirmed"] },
      }),
      Booking.countDocuments({ host: userId, isPaid: true, escrowReleased: false }),
    ]);

    if (activeListings > 0) {
      return res.status(400).json({ error: `This user has ${activeListings} active listing(s). Deactivate them first.` });
    }
    if (unresolvedBookings > 0) {
      return res.status(400).json({ error: `This user has ${unresolvedBookings} pending or confirmed booking(s). Resolve them first.` });
    }
    if (unpaidOutBookings > 0) {
      return res.status(400).json({ error: `This user has ${unpaidOutBookings} booking(s) with a payout still in escrow.` });
    }

    await User.findByIdAndDelete(userId);
    await deleteQualificationsOf(userId);
    res.json({ success: true, message: "User deleted" });
  } catch (err) {
    console.error("Admin delete user error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// PATCH /users/:id/flag -- { flag: "test" | "internal" | null }. A flagged
// account is left out of every admin total and chart (isTestAccount); the
// flag says why. null unflags it.
router.patch("/users/:id/flag", async (req, res) => {
  try {
    const { flag } = req.body;
    if (![null, "test", "internal"].includes(flag)) return res.status(400).json({ error: "Invalid flag" });
    const update = flag ? { $set: { isTestAccount: true, accountFlag: flag } } : { $set: { isTestAccount: false }, $unset: { accountFlag: "" } };
    const user = await User.findByIdAndUpdate(req.params.id, update, { new: true }).select("email isTestAccount accountFlag");
    if (!user) return res.status(404).json({ error: "User not found" });
    console.log(`[Audit] Admin ${req.user.id} flagged user ${user._id} (${user.email}) as ${flag || "real"}`);
    res.json({ success: true, isTestAccount: user.isTestAccount, accountFlag: user.accountFlag || null });
  } catch (err) {
    console.error("Admin flag user error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// General account-detail editor for admin -- deliberately scoped to plain
// identity fields only. Role/permission changes (isAdmin, isHost, ban)
// already have their own dedicated endpoints above; phoneNumber is
// excluded on purpose since it's only ever meant to be set through the
// OTP-verified change flow (see routes/settings.js) -- letting admin set
// it directly here would create an unverified-looking number with no way
// to tell it apart from a real verified one.
router.patch("/users/:id", async (req, res) => {
  try {
    const { firstName, lastName, displayName, email } = req.body;
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ error: "User not found" });

    if (email && email.trim().toLowerCase() !== user.email) {
      const normalizedEmail = email.trim().toLowerCase();
      const duplicate = await User.exists({ email: normalizedEmail, _id: { $ne: user._id } });
      if (duplicate) return res.status(400).json({ error: "That email is already in use" });
      user.email = normalizedEmail;
    }
    if (firstName !== undefined) user.firstName = firstName.trim();
    if (lastName !== undefined) user.lastName = lastName.trim();
    if (displayName !== undefined) user.displayName = displayName.trim();

    await user.save();
    res.json({
      success: true,
      user: {
        _id: user._id,
        firstName: user.firstName,
        lastName: user.lastName,
        displayName: user.displayName,
        email: user.email,
      },
    });
  } catch (err) {
    console.error("Admin edit user error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// ─── Verifications ────────────────────────────────────────────────────────────
router.get("/verifications", async (req, res) => {
  const users = await User.find({ "businessVerification.status": "under_review" })
    .select("firstName lastName email businessVerification")
    .sort({ "businessVerification.submittedAt": 1 });
  res.json(users);
});

// The ID document an applicant uploaded. Admin only (this router), streamed
// rather than linked, and every look is logged.
router.get("/verifications/:userId/id-document", async (req, res) => {
  try {
    const user = await User.findById(req.params.userId).select("businessVerification.idDocument");
    const ref = user?.businessVerification?.idDocument;
    if (!ref) return res.status(404).json({ error: "No ID document on file" });
    console.log(`[audit] admin ${req.user?.id || "unknown"} opened the ID document of user ${req.params.userId}`);
    await require("../utils/privateFiles").streamFile(res, ref, `id-document-${req.params.userId}${require("path").extname(ref) || ""}`);
  } catch (err) {
    console.error("ID document error:", err.message);
    if (!res.headersSent) res.status(500).json({ error: "Could not open the document" });
  }
});

router.patch("/verifications/:userId", async (req, res) => {
  const { status, notes } = req.body; // status: "verified" | "rejected"
  if (!["verified", "rejected"].includes(status))
    return res.status(400).json({ error: "Status must be verified or rejected" });

  const user = await User.findByIdAndUpdate(
    req.params.userId,
    {
      "businessVerification.status": status,
      businessVerified: status === "verified",
      "businessVerification.resolvedAt": new Date(),
      "businessVerification.notes": notes,
    },
    { new: true }
  ).select("firstName lastName email businessVerification businessVerified");

  if (!user) return res.status(404).json({ error: "User not found" });
  res.json(user);
});

// ─── Reports ─────────────────────────────────────────────────────────────────
router.get("/reports", async (req, res) => {
  const { status = "open", page = 1, limit = 20 } = req.query;
  const filter = status !== "all" ? { status } : {};
  const skip = (parseInt(page) - 1) * parseInt(limit);
  const [reports, total] = await Promise.all([
    Report.find(filter).populate("reporter", "firstName lastName email").sort({ createdAt: -1 }).skip(skip).limit(parseInt(limit)),
    Report.countDocuments(filter),
  ]);

  // Enrich each report with a lightweight "target" summary depending on its type,
  // so the admin UI can show what's actually being disputed without extra round-trips.
  const enriched = await Promise.all(
    reports.map(async (report) => {
      const obj = report.toObject();
      try {
        if (report.type === "booking") {
          const booking = await Booking.findById(report.targetId)
            .populate("property", "title listingType parentBuildingTitle")
            .populate("guest", "firstName lastName displayName")
            .populate("host", "firstName lastName displayName");
          if (booking) {
            obj.target = {
              label: listingName(booking.property, "admin") || "Booking",
              amount: booking.totalPrice,
              customer: booking.guest?.displayName || `${booking.guest?.firstName || ""} ${booking.guest?.lastName || ""}`.trim(),
              host: booking.host?.displayName || `${booking.host?.firstName || ""} ${booking.host?.lastName || ""}`.trim(),
              bookingId: booking._id,
            };
          }
        } else if (report.type === "property") {
          const property = await Property.findById(report.targetId).populate("host", "firstName lastName displayName");
          if (property) {
            obj.target = {
              label: property.title,
              host: property.host?.displayName || `${property.host?.firstName || ""} ${property.host?.lastName || ""}`.trim(),
            };
          }
        } else if (report.type === "user") {
          const user = await User.findById(report.targetId);
          if (user) {
            obj.target = { label: user.displayName || `${user.firstName || ""} ${user.lastName || ""}`.trim() };
          }
        } else if (report.type === "review") {
          const review = await Review.findById(report.targetId).populate("property", "title");
          if (review) {
            obj.target = { label: review.property?.title || "Review", host: undefined };
          }
        }
      } catch {
        // Target may have been deleted since the report was filed — leave obj.target undefined
      }
      return obj;
    })
  );

  res.json({ reports: enriched, total, page: parseInt(page), pages: Math.ceil(total / parseInt(limit)) });
});

router.patch("/reports/:id", async (req, res) => {
  const { status, notes } = req.body;
  const report = await Report.findByIdAndUpdate(
    req.params.id,
    { status, notes, resolvedBy: req.user.id, resolvedAt: new Date() },
    { new: true }
  );
  if (!report) return res.status(404).json({ error: "Report not found" });
  res.json(report);
});

// ─── Support tickets ────────────────────────────────────────────────────────
// GET /support-tickets — all tickets (not scoped to one user), paginated + filtered.
// Sort is lastMessageAt desc with priority used only as a filter, not a sort
// key: Mongo sorts strings lexicographically, so sorting directly by the
// `priority` enum string wouldn't order low/normal/high/urgent correctly. A
// dedicated numeric sort-order field would fix that but is unneeded scope for
// this pass, so priority ordering is left to the `priority` filter param instead.
router.get("/support-tickets", async (req, res) => {
  const { status, category, priority, assignedToMe, page = 1, limit = 20 } = req.query;
  const filter = {};
  if (status) filter.status = status;
  if (category) filter.category = category;
  if (priority) filter.priority = priority;
  if (assignedToMe === "true") filter.assignedAdmin = req.user.id;

  const skip = (parseInt(page) - 1) * parseInt(limit);
  const [tickets, total] = await Promise.all([
    SupportTicket.find(filter)
      .populate("user", "displayName firstName lastName email")
      .populate("assignedAdmin", "displayName firstName lastName")
      .sort({ lastMessageAt: -1 })
      .skip(skip)
      .limit(parseInt(limit)),
    SupportTicket.countDocuments(filter),
  ]);

  res.json({ tickets, total, page: parseInt(page), pages: Math.ceil(total / parseInt(limit)) });
});

// PATCH /support-tickets/:id — update status/priority/assignedAdmin.
router.patch("/support-tickets/:id", async (req, res) => {
  const { status, priority, assignedAdmin } = req.body;
  const update = {};
  if (status !== undefined) update.status = status;
  if (priority !== undefined) update.priority = priority;
  if (assignedAdmin !== undefined) update.assignedAdmin = assignedAdmin;
  if (status === "resolved") {
    update.resolvedAt = new Date();
    update.resolvedBy = req.user.id;
  }

  const ticket = await SupportTicket.findByIdAndUpdate(req.params.id, update, { new: true });
  if (!ticket) return res.status(404).json({ error: "Ticket not found" });

  if (status !== undefined) {
    const io = req.app.get("io");
    io?.to(`ticket_${ticket._id}`).emit("ticket_status_changed", { status: ticket.status });
    await createNotification(io, {
      userId: ticket.user,
      type: "ticket_status_changed",
      title: `Ticket ${ticket.ticketNumber} updated`,
      body: `Status changed to ${ticket.status}`,
      link: `/support/tickets/${ticket._id}`,
      meta: { ticketId: ticket._id },
    }).catch((err) => console.error("Failed to notify ticket status change:", err.message));
  }

  res.json(ticket);
});

// ─── Properties ───────────────────────────────────────────────────────────────
// The admin listings status tabs. Drafts aren't listings yet -- they live in
// the Draft collection (GET /drafts below) -- so they're counted separately.
const LISTING_STATUS = {
  active: { isActive: true },
  inactive: { isActive: { $ne: true }, moderationStatus: { $ne: "pending_review" } },
  pending: { isActive: { $ne: true }, moderationStatus: "pending_review" },
};
// A building is one listing: its units are not counted or listed here (they
// are opened with GET /properties?parentBuilding=<building id>).
const testHostFilter = async () => ({ $nin: await User.find({ isTestAccount: true }).distinct("_id") });

// GET /properties/counts?excludeTest=true -- each status tab's total. "active"
// is the number the Overview shows as listings.
router.get("/properties/counts", async (req, res) => {
  try {
    const hostFilter = req.query.excludeTest === "true" ? { host: await testHostFilter() } : {};
    const [all, active, inactive, pending, draft, buildings, rooms] = await Promise.all([
      Property.countDocuments({ ...NOT_UNIT, ...hostFilter }),
      ...["active", "inactive", "pending"].map((status) => Property.countDocuments({ ...LISTING_STATUS[status], ...NOT_UNIT, ...hostFilter })),
      Draft.countDocuments(hostFilter),
      // Buildings are already inside the counts above; rooms are listed apart.
      Property.countDocuments({ listingType: "building", ...hostFilter }),
      Property.countDocuments({ listingType: "unit", ...hostFilter }),
    ]);
    res.json({ all, active, inactive, pending, draft, buildings, rooms });
  } catch (err) {
    console.error("Admin listing counts error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// How many rooms each building has, whatever their status, drafts included.
// (A draft keeps its building's id as text inside formData.)
async function countRooms(buildingIds) {
  if (!buildingIds.length) return new Map();
  const [rooms, drafts] = await Promise.all([
    Property.aggregate([{ $match: { listingType: "unit", parentBuilding: { $in: buildingIds } } }, { $group: { _id: "$parentBuilding", n: { $sum: 1 } } }]),
    Draft.aggregate([{ $match: { "formData.listingType": "unit", "formData.parentBuilding": { $in: buildingIds.map(String) } } }, { $group: { _id: "$formData.parentBuilding", n: { $sum: 1 } } }]),
  ]);
  const counts = new Map();
  for (const { _id, n } of [...rooms, ...drafts]) counts.set(String(_id), (counts.get(String(_id)) || 0) + n);
  return counts;
}

// GET /properties/:id/rooms -- every room of a building: active, inactive and
// still in draft (the public listing only returns the active ones).
router.get("/properties/:id/rooms", async (req, res) => {
  try {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(400).json({ error: "Invalid building ID" });
    const [rooms, drafts] = await Promise.all([
      Property.find({ parentBuilding: req.params.id, listingType: "unit" })
        .select("title slug isActive moderationStatus pricing unitDetails images coverImage createdAt")
        .sort({ createdAt: 1 }),
      Draft.find({ "formData.listingType": "unit", "formData.parentBuilding": req.params.id })
        .select("title step coverImage createdAt updatedAt")
        .sort({ createdAt: 1 }),
    ]);
    res.json({ rooms, drafts });
  } catch (err) {
    console.error("Admin building rooms error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/properties", async (req, res) => {
  const { page = 1, limit = 20, q, moderationStatus, excludeTest, status, city, noPhotos, vatNotSet, parentBuilding, type } = req.query;
  // type: "building" | "single" | "room" narrows the table (rooms are normally
  // kept out of the main list and opened under their building).
  const TYPE_FILTERS = { building: { listingType: "building" }, single: { listingType: { $nin: ["building", "unit"] } }, room: { listingType: "unit" } };
  const filter = { ...(LISTING_STATUS[status] || {}), ...(parentBuilding ? { parentBuilding: String(parentBuilding) } : type === "room" ? {} : NOT_UNIT), ...(TYPE_FILTERS[type] || {}) };
  const conditions = [];
  if (q) {
    const pattern = { $regex: String(q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
    const hosts = await User.find({ $or: ["firstName", "lastName", "displayName", "email", "businessVerification.companyName"].map((key) => ({ [key]: pattern })) }).distinct("_id");
    // A room's name finds the building it is in (rooms aren't rows of their own).
    const buildingIds = type || parentBuilding ? [] : await Property.distinct("parentBuilding", { listingType: "unit", title: pattern });
    conditions.push({ $or: ["title", "location.city", "location.neighborhood", "location.address"].map((key) => ({ [key]: pattern })).concat({ host: { $in: hosts } }, { _id: { $in: buildingIds } }) });
  }
  if (city) filter["location.city"] = city;
  if (noPhotos === "true") conditions.push({ "images.0": { $exists: false }, $or: [{ coverImage: { $exists: false } }, { coverImage: { $in: [null, ""] } }] });
  if (vatNotSet === "true") {
    const keys = { hourly: ["hourly", "hourlyPrice"], daily: ["daily", "weekdayPrice"], weekly: ["weekly"], monthly: ["monthly"] };
    conditions.push({ $or: Object.entries(keys).map(([unit, fields]) => ({ $and: [{ $or: fields.map((key) => ({ [`pricing.${key}`]: { $gt: 0 } })) }, { [`pricing.vat.${unit}`]: null }] })) });
  }
  if (conditions.length) filter.$and = conditions;
  // Lets the moderation queue query platform-wide regardless of whatever
  // page the main "all listings" browser happens to be on, instead of the
  // queue being derived by filtering just the current page's 50 results.
  if (moderationStatus) filter.moderationStatus = moderationStatus;
  // Opt-in only, same reasoning as GET /users's excludeTest -- the
  // browsable listings table should still show test hosts' listings, but
  // the "Total Listings" summary count asks for this explicitly.
  if (excludeTest === "true") filter.host = await testHostFilter();
  const skip = (parseInt(page) - 1) * parseInt(limit);
  const [properties, total, locations] = await Promise.all([
    Property.find(filter)
      .populate("host", "firstName lastName email displayName businessVerification.companyName isTestAccount accountFlag")
      .populate("createdBy", "firstName lastName email displayName")
      .populate("category", "name").sort({ order: 1, createdAt: -1 }).skip(skip).limit(parseInt(limit)),
    Property.countDocuments(filter),
    Property.distinct("location.city", excludeTest === "true" ? { host: filter.host } : {}),
  ]);
  const roomCounts = await countRooms(properties.filter((p) => p.listingType === "building").map((p) => p._id));
  res.json({ properties: properties.map((p) => ({ ...(p.toObject ? p.toObject() : p), displayTitle: listingName(p, "admin"), ...(p.listingType === "building" && { roomCount: roomCounts.get(String(p._id)) || 0 }) })), total, locations: locations.filter(Boolean).sort(), page: parseInt(page), pages: Math.ceil(total / parseInt(limit)) });
});

// Lists saved-but-unpublished listing drafts across all hosts, oldest
// first -- these are what the hourly reminder cron (server.js) emails
// hosts about. A draft that's stuck here despite the host having already
// published the listing (see the draftId fix in POST /properties) can be
// removed with DELETE below.
router.get("/drafts", async (req, res) => {
  const { page = 1, limit = 20, excludeTest, q } = req.query;
  const filter = excludeTest === "true" ? { host: await testHostFilter() } : {};
  if (q) {
    const pattern = { $regex: String(q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
    const hosts = await User.find({ $or: ["firstName", "lastName", "displayName", "email", "businessVerification.companyName"].map((key) => ({ [key]: pattern })) }).distinct("_id");
    filter.$or = [{ title: pattern }, { host: { $in: hosts } }];
  }
  const skip = (parseInt(page) - 1) * parseInt(limit);
  const [drafts, total] = await Promise.all([
    Draft.find(filter)
      .select("-formData")
      .populate("host", "firstName lastName email displayName businessVerification.companyName isTestAccount accountFlag")
      .populate("createdBy", "firstName lastName email displayName")
      .sort({ createdAt: 1 })
      .skip(skip)
      .limit(parseInt(limit)),
    Draft.countDocuments(filter),
  ]);
  res.json({ drafts, total, page: parseInt(page), pages: Math.ceil(total / parseInt(limit)) });
});

// GET /drafts/:id -- one draft in full (everything the host has entered so
// far, photos included), so admin can see it without a public page.
router.get("/drafts/:id", async (req, res) => {
  try {
    const draft = await Draft.findById(req.params.id)
      .populate("host", "firstName lastName email displayName businessVerification.companyName")
      .populate("createdBy", "firstName lastName email displayName");
    if (!draft) return res.status(404).json({ error: "Draft not found" });
    res.json({ draft });
  } catch (err) {
    console.error("Admin draft detail error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// PUT /drafts/:id -- admin corrects a host's unpublished draft. Only the
// fields below can change (everything else in the draft is kept as the host
// saved it), photos must be http(s) URLs, and every change is audit-logged.
// Nothing here publishes the draft; the host still finishes it in the wizard.
const DRAFT_TEXT_FIELDS = { title: 150, description: 5000, address: 300, city: 100, postcode: 20 };
router.put("/drafts/:id", async (req, res) => {
  try {
    const body = req.body || {};
    const changes = {};
    for (const [key, max] of Object.entries(DRAFT_TEXT_FIELDS)) {
      if (body[key] === undefined) continue;
      if (typeof body[key] !== "string") return res.status(400).json({ error: `${key} must be text` });
      const value = body[key].trim();
      if (value.length > max) return res.status(400).json({ error: `${key} is too long (max ${max} characters)` });
      if (key === "title" && !value) return res.status(400).json({ error: "title can't be empty" });
      changes[key] = value;
    }
    if (body.capacity !== undefined) {
      const capacity = Number(body.capacity);
      if (!Number.isFinite(capacity) || capacity < 0 || capacity > 100000) return res.status(400).json({ error: "capacity must be a number from 0 to 100000" });
      changes.capacity = Math.floor(capacity);
    }
    if (body.images !== undefined) {
      const images = body.images;
      if (!Array.isArray(images) || images.length > 30 || images.some((url) => typeof url !== "string" || url.length > 2000 || !/^https?:\/\//i.test(url))) {
        return res.status(400).json({ error: "images must be a list of up to 30 http(s) photo links" });
      }
      changes.images = [...new Set(images)];
    }
    if (!Object.keys(changes).length) return res.status(400).json({ error: "Nothing to change" });

    const draft = await Draft.findById(req.params.id);
    if (!draft) return res.status(404).json({ error: "Draft not found" });

    const formData = { ...(draft.formData || {}), ...changes };
    const update = { formData };
    if (changes.title !== undefined) update.title = changes.title;
    if (changes.images !== undefined) update.coverImage = changes.images[0] || "";
    const saved = await Draft.findByIdAndUpdate(req.params.id, update, { new: true });
    console.log(`[Audit] Admin ${req.user?.id} edited draft ${draft._id} "${draft.title}" (host ${draft.host}): ${Object.keys(changes).join(", ")}`);
    res.json({ draft: saved });
  } catch (err) {
    console.error("Admin draft edit error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

router.delete("/drafts/:id", async (req, res) => {
  const draft = await Draft.findByIdAndDelete(req.params.id);
  if (!draft) return res.status(404).json({ error: "Draft not found" });
  console.log(`[Audit] Admin ${req.user.id} deleted draft ${draft._id} "${draft.title}" (host ${draft.host})`);
  res.json({ success: true });
});

// GET /emails — the Communications tab: every email the platform has sent
// since this feature was added, newest first. "search" matches the
// recipient address or, if it resolves to a platform user, their name too.
router.get("/emails", async (req, res) => {
  const filter = await emailLogFilter(req.query);
  const { page = 1, limit = 25 } = req.query;
  const skip = (parseInt(page) - 1) * parseInt(limit);
  const [emails, total] = await Promise.all([
    EmailLog.find(filter)
      .populate("toUser", "firstName lastName displayName email isHost")
      .sort({ sentAt: -1 })
      .skip(skip)
      .limit(parseInt(limit)),
    EmailLog.countDocuments(filter),
  ]);
  res.json({ emails, total, page: parseInt(page), pages: Math.ceil(total / parseInt(limit)) });
});

// GET /emails/calendar?month=2026-11 (+ the same filters) -- emails sent per
// day of that month (UK days), for the Communications calendar view.
router.get("/emails/calendar", async (req, res) => {
  try {
    const [year, month] = String(req.query.month || "").split("-").map(Number);
    if (!year || !month) return res.status(400).json({ error: "month=YYYY-MM is required" });
    const filter = await emailLogFilter({ ...req.query, from: undefined, to: undefined });
    filter.sentAt = { $gte: new Date(Date.UTC(year, month - 1, 1) - 3600000), $lt: new Date(Date.UTC(year, month, 1) + 3600000) };
    const days = await EmailLog.aggregate([
      { $match: filter },
      { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$sentAt", timezone: "Europe/London" } }, count: { $sum: 1 } } },
    ]);
    const prefix = `${year}-${String(month).padStart(2, "0")}`;
    res.json({ days: Object.fromEntries(days.filter((d) => d._id.startsWith(prefix)).map((d) => [d._id, d.count])) });
  } catch (err) {
    console.error("Email calendar error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// Filters for the Communications log: search (recipient), status,
// audience (hosts | customers), type (transactional | reminder | broadcast),
// from / to (YYYY-MM-DD, UK days, inclusive).
async function emailLogFilter({ search, status, audience, type, from, to }) {
  const filter = {};
  if (status) filter.status = status;
  if (type === "transactional") filter.category = { $in: ["transactional", null] };
  else if (["reminder", "broadcast"].includes(type)) filter.category = type;
  if (audience === "hosts" || audience === "customers") {
    const ids = await User.distinct("_id", audience === "hosts" ? { isHost: true } : { isHost: { $ne: true } });
    filter.toUser = { $in: ids };
  }
  const ukMidnight = (day) => {
    const utc = new Date(`${day}T00:00:00Z`);
    const offset = new Date(utc.toLocaleString("en-US", { timeZone: "Europe/London" })) - new Date(utc.toLocaleString("en-US", { timeZone: "UTC" }));
    return new Date(utc.getTime() - offset);
  };
  if (from || to) {
    filter.sentAt = {};
    if (from) filter.sentAt.$gte = ukMidnight(from);
    if (to) {
      const nextDay = new Date(new Date(`${to}T00:00:00Z`).getTime() + 24 * 3600000).toISOString().slice(0, 10);
      filter.sentAt.$lt = ukMidnight(nextDay);
    }
  }
  if (search) {
    const pattern = { $regex: String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
    const matchingUsers = await User.find({
      $or: [
        { firstName: pattern },
        { lastName: pattern },
        { displayName: pattern },
        { email: pattern },
      ],
    }).select("_id");
    filter.$or = [
      { to: pattern },
      { subject: pattern },
      { toUser: { $in: matchingUsers.map((u) => u._id) } },
    ];
  }
  return filter;
}

// Prospect emails left on ServiceLocationPage.jsx's "coming soon" state,
// grouped by territory (location + subcategory) so admin can see at a
// glance which territories have enough interest to prioritize opening,
// and pull the email list for outreach once one does.
router.get("/prospect-emails", async (req, res) => {
  const prospects = await ProspectEmail.find({}).sort({ location: 1, createdAt: -1 });

  const grouped = {};
  for (const p of prospects) {
    const key = `${p.location}${p.subcategory ? ` — ${p.subcategory}` : ""}`;
    if (!grouped[key]) grouped[key] = [];
    grouped[key].push({ email: p.email, category: p.category, createdAt: p.createdAt });
  }

  res.json({ total: prospects.length, territories: grouped });
});

// One-off fix for listings created before coordinates were reliably
// captured (or before the create/update routes gained their own
// geocoding fallback) -- finds every property still missing coordinates
// and geocodes it from its saved address, so a host never has to
// manually re-save just to get a map pin.
router.post("/properties/backfill-coordinates", async (req, res) => {
  try {
    const properties = await Property.find({
      $or: [
        { "coordinates.latitude": { $exists: false } },
        { "coordinates.latitude": null },
        { "coordinates.latitude": 0 },
      ],
    });

    const results = [];
    for (const property of properties) {
      const geocoded = await geocodeAddress(property.location || {});
      if (geocoded) {
        property.coordinates = geocoded;
        await property.save();
        results.push({ id: property._id, title: property.title, status: "updated", coordinates: geocoded });
      } else {
        results.push({ id: property._id, title: property.title, status: "failed" });
      }
    }

    res.json({ success: true, count: results.length, results });
  } catch (err) {
    res.status(500).json({ error: "Backfill failed", details: err.message });
  }
});

// Bulk-sets Property.order from a drag-reordered list -- must be registered
// before the /:id route below, or Express would match "reorder" as an :id.
router.patch("/properties/reorder", async (req, res) => {
  try {
    const { order } = req.body;
    if (!Array.isArray(order) || order.length === 0) {
      return res.status(400).json({ error: "order must be a non-empty array of property IDs" });
    }
    await Promise.all(
      order.map((id, index) => Property.updateOne({ _id: id }, { $set: { order: index } }))
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: "Server error", details: err.message });
  }
});

// Approve/reject (isActive) is the original purpose of this route; the
// other fields below were added so admin can also correct or backfill a
// listing's core details directly -- most importantly location.neighborhood
// and subcategory, which power the /:subcategorySlug/:locationSlug SEO
// pages and are otherwise only ever set by the host themselves.
router.patch("/properties/:id", async (req, res) => {
 try {
  const {
    isActive, rejectionReason, title, subcategory, address, city, country, neighborhood,
    description, whatsIncluded, capacity, unitsCount, pricing, discounts, availability,
    instantBook, rules, listingTerms, roomCapacity,
  } = req.body;

  const update = {};
  if (isActive !== undefined) {
    update.isActive = isActive;
    // Mirrors the same isActive/rejectionReason distinction the email
    // notification below already uses. Approving always marks it reviewed;
    // deactivating only counts as a moderation-queue rejection when it
    // comes with a reason (matching handleApprove/handleReject in
    // AdminDashboard.jsx) -- an admin deactivating an already-approved
    // listing for some other reason shouldn't relabel it as "rejected".
    if (isActive === true) update.moderationStatus = "approved";
    else if (rejectionReason) update.moderationStatus = "rejected";
  }
  if (title !== undefined) update.title = title.trim();
  if (subcategory !== undefined) update.subcategory = subcategory.trim();
  if (address !== undefined) update["location.address"] = address.trim();
  if (city !== undefined) update["location.city"] = city.trim();
  if (country !== undefined) update["location.country"] = country.trim();
  if (neighborhood !== undefined) update["location.neighborhood"] = neighborhood.trim();
  if (description !== undefined) update.description = description;
  if (whatsIncluded !== undefined) update.whatsIncluded = whatsIncluded;
  if (capacity !== undefined) update["features.capacity"] = Number(capacity) || 0;
  if (Number(roomCapacity) > 0) update["unitDetails.capacity"] = Math.floor(Number(roomCapacity));
  if (unitsCount !== undefined) update.unitsCount = Math.max(1, Number(unitsCount) || 1);
  if (pricing) {
    for (const tier of ["hourly", "daily", "weekly", "monthly", "annual"]) {
      if (pricing[tier] !== undefined) update[`pricing.${tier}`] = Number(pricing[tier]) || 0;
    }
  }
  if (discounts) {
    for (const key of ["newListing", "lastMinute", "weekly", "monthly"]) {
      if (discounts[key] !== undefined) update[`pricing.discounts.${key}`] = Boolean(discounts[key]);
    }
    if (discounts.extendedHours !== undefined) {
      update["pricing.discounts.extendedHours"] = Math.min(100, Math.max(0, Number(discounts.extendedHours) || 0));
    }
  }
  if (availability) {
    if (availability.openDays !== undefined) update["availability.openDays"] = availability.openDays;
    if (availability.openTime !== undefined) update["availability.openTime"] = availability.openTime;
    if (availability.closeTime !== undefined) update["availability.closeTime"] = availability.closeTime;
  }
  if (instantBook !== undefined) update["bookingSettings.instantBook"] = Boolean(instantBook);
  if (rules !== undefined) update["features.houseRules"] = rules;
  if (listingTerms !== undefined) update.listingTerms = listingTerms;

  const filter = mongoose.isObjectIdOrHexString(req.params.id)
    ? { _id: req.params.id }
    : { slug: req.params.id };
  const property = await Property.findOneAndUpdate(filter, update, { new: true })
    .populate("host", "email displayName firstName");
  if (!property) return res.status(404).json({ error: "Property not found" });

  // A building's rooms carry copies of its title and location (same as the
  // host's own editor, PUT /properties/:id).
  if (property.listingType === "building" && [title, address, city, country, neighborhood].some((value) => value !== undefined)) {
    await Property.updateMany(
      { parentBuilding: property._id, listingType: "unit" },
      { $set: { parentBuildingTitle: property.title, location: property.toObject().location } }
    );
  }
  // The public page is cached for an hour: without this an edit looked unsaved.
  for (const key of [property._id, property.slug].filter(Boolean)) {
    Promise.resolve(redisClient.del(`property:${key}`)).catch((err) => console.error("Listing cache clear failed:", err.message));
  }

  // Rejecting a pending listing (isActive explicitly set to false with a
  // reason) — let the host know why, since the listing otherwise just sits
  // silently inactive with no other signal.
  if (isActive === false && rejectionReason && property.host?.email) {
    const name = property.host.displayName || property.host.firstName || "there";
    sendEmail({
      to: property.host.email,
      subject: `Your listing "${property.title}" needs changes`,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;">
          <h2 style="color:#0A1628;">Listing not approved yet</h2>
          <p>Hi ${name}, your listing <strong>${property.title}</strong> wasn't approved during review:</p>
          <p style="background:#F8F6F0;border-radius:8px;padding:16px;color:#111827;">${rejectionReason}</p>
          <p>Make the changes and resubmit from your host dashboard.</p>
        </div>
      `,
    }).catch(console.error);
  }

  res.json(property);
 } catch (err) {
  console.error("Admin update listing error:", err.message);
  res.status(400).json({ error: err.message || "Failed to save listing" });
 }
});

// ─── Payouts (escrow) ─────────────────────────────────────────────────────────
router.get("/payouts/pending", async (req, res) => {
  const bookings = await Booking.find({ isPaid: true, escrowReleased: false, status: "completed" })
    .populate("host", "firstName lastName email stripeAccountId")
    .populate("property", "title listingType parentBuildingTitle")
    .sort({ checkOut: 1 });
  res.json(bookings);
});

// GET /admin/bookings — all bookings across the platform
router.get("/bookings", async (req, res) => {
  try {
    const Booking = require("../models/Booking");
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, parseInt(req.query.limit) || 20);
    const status = req.query.status;

    const query = status && status !== "all" ? { status } : {};
    // Same opt-in as GET /users and /properties: the dashboard's totals ask
    // to leave test and internal accounts' bookings out.
    if (req.query.excludeTest === "true") {
      const testUserIds = await User.find({ isTestAccount: true }).distinct("_id");
      query.guest = { $nin: testUserIds };
      query.host = { $nin: testUserIds };
    }

    const [bookings, total] = await Promise.all([
      Booking.find(query)
        .populate("property", "title location coverImage listingType parentBuildingTitle")
        .populate("guest", "firstName lastName displayName email")
        .populate("host", "firstName lastName displayName email")
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      Booking.countDocuments(query),
    ]);

    res.json({ success: true, bookings: bookings.map(withDisplayTitle), total, page, totalPages: Math.ceil(total / limit) });
  } catch (err) {
    console.error("Admin bookings error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// GET /admin/bookings/deposit-claims — damage claims needing (or awaiting)
// resolution. Default to disputed-only (what actually needs a human); pass
// ?status=all to see claimed/partially_claimed too, for visibility.
router.get("/bookings/deposit-claims", async (req, res) => {
  try {
    const disputedOnly = req.query.status !== "all";
    const query = disputedOnly
      ? { "deposit.claim.disputeStatus": "disputed", "deposit.claim.resolvedAt": { $exists: false } }
      : { "deposit.status": { $in: ["claimed", "partially_claimed"] } };

    const bookings = await Booking.find(query)
      .populate("property", "title coverImage listingType parentBuildingTitle")
      .populate("guest", "firstName lastName displayName email")
      .populate("host", "firstName lastName displayName email")
      .sort({ "deposit.claim.filedAt": -1 })
      .limit(100);

    res.json({ success: true, bookings: bookings.map(withDisplayTitle) });
  } catch (err) {
    console.error("Admin deposit claims error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// POST /admin/bookings/:id/deposit/resolve — settles a disputed damage
// claim. approvedAmount may be less than the originally-filed claim.amount
// if the admin reduces it after reviewing evidence; the remainder (if any)
// refunds to the guest.
router.post("/bookings/:id/deposit/resolve", async (req, res) => {
  try {
    const { settleClaim } = require("../utils/wallet");
    const { approvedAmount } = req.body;
    const booking = await Booking.findById(req.params.id);
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (!["claimed", "partially_claimed"].includes(booking.deposit?.status)) {
      return res.status(400).json({ error: "No unresolved claim on this booking" });
    }
    if (booking.deposit.claim?.resolvedAt) {
      return res.status(400).json({ error: "Claim already resolved" });
    }
    const amount = Number(approvedAmount);
    if (isNaN(amount) || amount < 0 || amount > booking.deposit.amount) {
      return res.status(400).json({ error: `approvedAmount must be between 0 and £${booking.deposit.amount}` });
    }

    await settleClaim(booking, amount, req.user?.id);
    booking.deposit.claim.disputeStatus = "resolved";
    await booking.save();

    res.json({ success: true, deposit: booking.deposit });
  } catch (err) {
    console.error("Admin deposit claim resolve error:", err);
    res.status(500).json({ error: "Server error", detail: err.message });
  }
});

// GET /admin/payments — payment overview from bookings
router.get("/payments", async (req, res) => {
  try {
    const range = req.query.range || "30";
    const days = parseInt(range) || 30;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const bookings = await Booking.find({ isPaid: true, createdAt: { $gte: since } })
      .populate("property", "title location listingType parentBuildingTitle")
      .populate("guest", "firstName lastName displayName email")
      .populate("host", "firstName lastName displayName email")
      .sort({ createdAt: -1 })
      .limit(100);

    const allPaid = await Booking.find({ isPaid: true });
    const gmv = allPaid.reduce((sum, b) => sum + (b.totalPrice || 0), 0);
    const platformRevenue = allPaid.reduce((sum, b) => sum + (b.platformFee || 0), 0);
    const inEscrow = await Booking.find({ isPaid: true, escrowReleased: false, status: { $in: ["confirmed", "pending"] } });
    const escrowTotal = inEscrow.reduce((sum, b) => sum + (b.hostAmount || 0), 0);
    const awaitingPayout = await Booking.find({ isPaid: true, escrowReleased: false, status: "completed" });
    const awaitingTotal = awaitingPayout.reduce((sum, b) => sum + (b.hostAmount || 0), 0);

    res.json({
      success: true,
      stats: { gmv, platformRevenue, inEscrow: escrowTotal, awaitingPayout: awaitingTotal },
      transactions: bookings.map((b) => ({
        id: b._id.toString().slice(-8).toUpperCase(),
        bookingId: b._id.toString(),
        bookingRef: b._id.toString().slice(-8).toUpperCase(),
        customer: b.guest?.displayName || [b.guest?.firstName, b.guest?.lastName].filter(Boolean).join(" ") || b.guest?.email || "—",
        host: b.host?.displayName || [b.host?.firstName, b.host?.lastName].filter(Boolean).join(" ") || b.host?.email || "—",
        space: listingName(b.property, "admin") || "—",
        amount: b.totalPrice || 0,
        commission: b.platformFee || 0,
        hostPayout: b.hostAmount || 0,
        status: b.escrowReleased ? "completed" : b.status === "cancelled" ? "refunded" : "escrow_held",
        bookingStatus: b.status,
        disputeFrozen: !!b.disputeFrozen,
        date: b.createdAt,
        currency: "GBP",
      })),
    });
  } catch (err) {
    console.error("Admin payments error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// POST /admin/payments/:bookingId/release — manually release escrow to host,
// bypassing the automated 24h-post-checkout cron (utils/releaseEscrow.js).
// Same eligibility rules as the cron, minus the time wait, so this can't
// release a booking that isn't actually checked out or is dispute-frozen.
router.post("/payments/:bookingId/release", async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.bookingId).populate("host");
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (!booking.isPaid) return res.status(400).json({ error: "Booking was never paid" });
    if (booking.escrowReleased) return res.status(400).json({ error: "Funds already released for this booking" });
    if (booking.disputeFrozen) return res.status(400).json({ error: "Booking is frozen pending dispute review" });
    if (booking.status !== "completed") return res.status(400).json({ error: "Booking hasn't checked out yet" });
    if (!booking.host?.stripeAccountId) return res.status(400).json({ error: "Host has no connected Stripe account" });

    const amountToHost = Math.round((booking.hostAmount || 0) * 100);
    if (amountToHost <= 0) return res.status(400).json({ error: "Nothing to release for this booking" });

    let transfer;
    try {
      transfer = await stripe.transfers.create({
        amount: amountToHost,
        currency: "gbp",
        destination: booking.host.stripeAccountId,
        transfer_group: booking._id.toString(),
        description: `Manual admin payout release for booking ${booking._id}`,
      });
    } catch (err) {
      if (makeUserHost.isStaleAccountError(err)) {
        await makeUserHost.clearStaleStripeAccount(booking.host._id);
        return res.status(400).json({
          error: "This host's payout account predates a platform update and needs to reconnect via Payouts before this can be released.",
        });
      }
      throw err;
    }

    booking.escrowReleased = true;
    booking.stripeTransferId = transfer.id;
    await booking.save();

    const payment = await Payment.findOne({ booking: booking._id });
    await Payout.create({
      host: booking.host._id,
      booking: booking._id,
      payment: payment?._id,
      amount: booking.hostAmount,
      platformFee: booking.platformFee,
      totalReceived: booking.totalPrice,
      stripeTransferId: transfer.id,
      payoutMethod: "bank_account",
      status: "paid",
      releasedAt: new Date(),
    });

    if (booking.host.phoneNumber && booking.host.isPhoneVerified) {
      sendSMS({
        to: booking.host.phoneNumber,
        body: `VenCome: You've been paid £${(amountToHost / 100).toFixed(2)} for booking ${booking._id.toString().slice(-8).toUpperCase()}.`,
      }).catch((err) => {
        if (err.code !== "SMS_NOT_CONFIGURED") console.error("Admin-release payout SMS to host failed:", err.message);
      });
    }

    res.json({ success: true, transferId: transfer.id });
  } catch (err) {
    console.error("Admin release funds error:", err);
    res.status(500).json({ error: err.message || "Server error" });
  }
});

// Shared by the immediate-send path here and the scheduled-broadcast cron
// (utils/sendScheduledBroadcasts.js) — resolves recipients, emails them, and
// stamps the Broadcast doc as sent/failed.
// Who a broadcast target means. Hosts can also be grouped by what they have
// listed, so admin can e.g. nudge every host who left a draft unfinished.
async function audienceUserFilter(target) {
  if (target === "hostsWithDrafts") return { _id: { $in: await Draft.distinct("host") } };
  if (target === "hostsWithListings") return { _id: { $in: await Property.distinct("host", { ...NOT_UNIT, isActive: true }) } };
  if (target === "hostsNoListings") {
    const [withDrafts, withListings] = await Promise.all([Draft.distinct("host"), Property.distinct("host", NOT_UNIT)]);
    return { isHost: true, _id: { $nin: [...withDrafts, ...withListings] } };
  }
  return target === "hosts" ? USER_TABS.hosts : target === "customers" ? USER_TABS.customers : {};
}

async function sendBroadcastNow(broadcast) {
  // Same groups (and test-account exclusion) as the Users tab counts, so the
  // number the admin sees before sending is who actually gets it. Specific
  // users are sent to exactly as picked.
  const query =
    broadcast.target === "specific" ? { _id: { $in: broadcast.recipientUsers } } :
    {
      ...(await audienceUserFilter(broadcast.target)),
      ...NOT_TEST,
    };
  const users = await User.find(query).select("email firstName displayName").lean();

  if (!users.length) {
    broadcast.status = "failed";
    await broadcast.save();
    throw new Error("No users found for this target");
  }

  const emailPromises = users.map(async (user) => {
    const email = await renderEmail(
      "broadcast",
      { firstName: user.displayName || user.firstName || "there", message: broadcast.message, subject: broadcast.subject },
      { footer: "You received this email because you are a registered VenCome user." }
    );
    return sendEmail({ to: user.email, ...email, category: "broadcast" }).catch((err) => console.error(`Failed to send to ${user.email}:`, err.message));
  });

  await Promise.allSettled(emailPromises);

  broadcast.status = "sent";
  broadcast.sentAt = new Date();
  broadcast.recipientCount = users.length;
  await broadcast.save();
  return users.length;
}
// Attached to the router (not module.exports directly) since module.exports
// gets reassigned to `router` at the bottom of this file — see
// utils/sendScheduledBroadcasts.js for the consumer.
router.sendBroadcastNow = sendBroadcastNow;

// POST /admin/broadcast — send (or schedule) an email to all/hosts/customers/specific users
router.post("/broadcast", async (req, res) => {
  try {
    const { subject, message, target, userIds, scheduledFor } = req.body;
    if (!subject || !message) return res.status(400).json({ error: "Subject and message are required" });
    if (target === "specific" && (!Array.isArray(userIds) || !userIds.length)) {
      return res.status(400).json({ error: "Select at least one recipient" });
    }

    const scheduledDate = scheduledFor ? new Date(scheduledFor) : null;
    const isFutureSend = scheduledDate && scheduledDate.getTime() > Date.now();

    const broadcast = new Broadcast({
      subject,
      message,
      target: target || "all",
      recipientUsers: target === "specific" ? userIds : [],
      status: isFutureSend ? "scheduled" : "sent",
      scheduledFor: scheduledDate || null,
      sentBy: req.user.id,
    });

    if (isFutureSend) {
      await broadcast.save();
      return res.json({ success: true, scheduled: true, scheduledFor: broadcast.scheduledFor });
    }

    await broadcast.save();
    const sent = await sendBroadcastNow(broadcast);
    res.json({ success: true, sent });
  } catch (err) {
    console.error("Broadcast error:", err);
    res.status(500).json({ error: err.message || "Server error" });
  }
});

// GET /admin/broadcast/audiences — how many people each listing-based group
// would reach (test accounts excluded, as when sending).
router.get("/broadcast/audiences", async (req, res) => {
  try {
    const targets = ["hostsWithDrafts", "hostsWithListings", "hostsNoListings"];
    const counts = await Promise.all(targets.map(async (target) => User.countDocuments({ ...(await audienceUserFilter(target)), ...NOT_TEST })));
    res.json(Object.fromEntries(targets.map((target, i) => [target, counts[i]])));
  } catch (err) {
    console.error("Broadcast audiences error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// GET /admin/broadcast/history — past + scheduled broadcasts, newest first
router.get("/broadcast/history", async (req, res) => {
  try {
    const filter = req.query.status === "scheduled" ? { status: "scheduled" } : {};
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 100));
    const [broadcasts, total] = await Promise.all([
      Broadcast.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit)
        .populate("sentBy", "displayName firstName lastName email"),
      Broadcast.countDocuments(filter),
    ]);
    res.json({ broadcasts, total, page, pages: Math.ceil(total / limit) });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// DELETE /admin/broadcast/:id — cancel a not-yet-sent scheduled broadcast
router.delete("/broadcast/:id", async (req, res) => {
  try {
    const broadcast = await Broadcast.findById(req.params.id);
    if (!broadcast) return res.status(404).json({ error: "Broadcast not found" });
    if (broadcast.status !== "scheduled") {
      return res.status(400).json({ error: "Only scheduled broadcasts that haven't sent yet can be cancelled" });
    }
    broadcast.status = "cancelled";
    await broadcast.save();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// ─── System email templates (utils/emailTemplates.js) ───────────────────────
// GET -- every template with its default and current wording.
router.get("/email-templates", async (req, res) => {
  try {
    const saved = Object.fromEntries((await EmailTemplate.find().populate("updatedBy", "firstName lastName email")).map((t) => [t.key, t]));
    res.json({
      templates: Object.entries(EMAIL_TEMPLATES).map(([key, def]) => ({
        key,
        name: def.name,
        description: def.description,
        variables: Object.keys(def.variables),
        default: { subject: def.subject, heading: def.heading, body: def.body },
        current: saved[key] ? { subject: saved[key].subject, heading: saved[key].heading, body: saved[key].body } : null,
        updatedAt: saved[key]?.updatedAt,
        updatedBy: saved[key]?.updatedBy,
      })),
    });
  } catch (err) {
    console.error("List email templates error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

const templateDraft = (body) => ({
  subject: String(body.subject || "").trim(),
  heading: String(body.heading ?? ""),
  body: String(body.body || "").trim(),
});

// PUT /:key -- save an edited version.
router.put("/email-templates/:key", async (req, res) => {
  try {
    if (!EMAIL_TEMPLATES[req.params.key]) return res.status(404).json({ error: "Unknown template" });
    const draft = templateDraft(req.body);
    if (!draft.subject || !draft.body) return res.status(400).json({ error: "Subject and body are required" });
    await EmailTemplate.findOneAndUpdate({ key: req.params.key }, { ...draft, updatedBy: req.user.id }, { upsert: true });
    clearTemplateCache();
    console.log(`[Audit] Admin ${req.user.id} edited email template ${req.params.key}`);
    res.json({ success: true });
  } catch (err) {
    console.error("Save email template error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// DELETE /:key -- reset to the default wording.
router.delete("/email-templates/:key", async (req, res) => {
  try {
    await EmailTemplate.deleteOne({ key: req.params.key });
    clearTemplateCache();
    console.log(`[Audit] Admin ${req.user.id} reset email template ${req.params.key} to default`);
    res.json({ success: true });
  } catch (err) {
    console.error("Reset email template error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// Sample values for preview / test: each variable's example, with the
// layout blocks (details table, buttons, code) filled in.
function sampleVars(key) {
  const vars = { ...EMAIL_TEMPLATES[key].variables };
  if ("code" in vars) vars.code = emailBlocks.code("123456");
  if ("details" in vars) vars.details = emailBlocks.details([["Space", "Private two desk office"], ["Dates", "Wed 4 Nov 2026, 09:00–17:00"], ["Total", "£120.00"]]);
  if ("button" in vars) vars.button = emailBlocks.button("https://www.vencome.com", "View on VenCome");
  if ("actionButtons" in vars) vars.actionButtons = emailBlocks.button("https://www.vencome.com/dashboard/bookings", "Approve or decline");
  return vars;
}

// POST /:key/preview -- { subject, heading, body } (unsaved edits) -> the email.
router.post("/email-templates/:key/preview", async (req, res) => {
  try {
    if (!EMAIL_TEMPLATES[req.params.key]) return res.status(404).json({ error: "Unknown template" });
    res.json(await renderEmail(req.params.key, sampleVars(req.params.key), { draft: templateDraft(req.body) }));
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// POST /:key/test -- send the (unsaved) version to the signed-in admin.
router.post("/email-templates/:key/test", async (req, res) => {
  try {
    if (!EMAIL_TEMPLATES[req.params.key]) return res.status(404).json({ error: "Unknown template" });
    const admin = await User.findById(req.user.id).select("email");
    const email = await renderEmail(req.params.key, sampleVars(req.params.key), { draft: templateDraft(req.body) });
    await sendEmail({ to: admin.email, subject: `[Test] ${email.subject}`, html: email.html });
    res.json({ success: true, sentTo: admin.email });
  } catch (err) {
    console.error("Test email error:", err);
    res.status(500).json({ error: "Couldn't send the test email" });
  }
});

// POST /broadcast/test -- a broadcast (unsent) to the signed-in admin first.
router.post("/broadcast/test", async (req, res) => {
  try {
    const { subject, message } = req.body;
    if (!subject || !message) return res.status(400).json({ error: "Subject and message are required" });
    const admin = await User.findById(req.user.id).select("email firstName displayName");
    const email = await renderEmail(
      "broadcast",
      { firstName: admin.displayName || admin.firstName || "there", message, subject },
      { footer: "You received this email because you are a registered VenCome user." }
    );
    await sendEmail({ to: admin.email, ...email, subject: `[Test] ${email.subject}` });
    res.json({ success: true, sentTo: admin.email });
  } catch (err) {
    console.error("Broadcast test error:", err);
    res.status(500).json({ error: "Couldn't send the test email" });
  }
});

// ─── Broadcast templates ────────────────────────────────────────────────────
router.get("/broadcast/templates", async (req, res) => {
  try {
    const templates = await BroadcastTemplate.find().sort({ createdAt: -1 });
    res.json({ templates });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/broadcast/templates", async (req, res) => {
  try {
    const { name, subject, message } = req.body;
    if (!name || !subject || !message) return res.status(400).json({ error: "Name, subject and message are required" });
    const template = await BroadcastTemplate.create({ name, subject, message });
    res.status(201).json({ success: true, template });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.delete("/broadcast/templates/:id", async (req, res) => {
  try {
    await BroadcastTemplate.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// POST /admin/users/:id/verify — grant or revoke VenCome Verified
router.post("/users/:id/verify", async (req, res) => {
  try {
    const { action } = req.body; // "grant" or "revoke"
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ error: "User not found" });

    if (action === "grant") {
      user.venComeVerified = true;
      user.venComeVerifiedAt = new Date();
    } else {
      user.venComeVerified = false;
      user.venComeVerifiedAt = null;
    }
    await user.save();

    const sendEmail = require("../utils/sendEmail");
    const name = user.displayName || user.firstName || "there";
    if (action === "grant") {
      sendEmail({
        to: user.email,
        subject: "You are now VenCome Verified ✓",
        html: `
          <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;">
            <img src="https://vencome.com/VenCome.jpg" alt="VenCome" style="height:40px;margin-bottom:24px;" />
            <h2 style="color:#0A1628;">Congratulations, ${name}! 🎉</h2>
            <p>Your VenCome account has been officially verified. You will now display the <strong>VenCome Verified ✓</strong> badge on your profile and listings.</p>
            <p>This badge shows customers that you are a trusted, professional host on the platform.</p>
            <a href="https://www.vencome.com/profile" style="display:inline-block;padding:14px 28px;background:#305CDE;color:#fff;text-decoration:none;border-radius:10px;font-weight:700;">View Your Profile</a>
            <p style="color:#6B7280;font-size:13px;margin-top:24px;">The VenCome Team</p>
          </div>
        `,
      }).catch(console.error);
    }

    res.json({ success: true, user: { _id: user._id, venComeVerified: user.venComeVerified } });
  } catch (err) {
    console.error("Verify user error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// POST /admin/users/:id/apply-verified — host applies for verified status
router.post("/users/:id/apply-verified", async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ error: "User not found" });
    user.venComeVerifiedAppliedAt = new Date();
    await user.save();
    res.json({ success: true, message: "Application submitted" });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// ─── Markets ──────────────────────────────────────────────────────────────────
// Live and planned city lists, trimmed and de-duplicated; a city that's live
// can't also be listed as planned.
function marketCityLists(cities, plannedCities) {
  const clean = (list) => [...new Set((Array.isArray(list) ? list : []).map((c) => String(c).trim()).filter(Boolean))];
  const live = clean(cities);
  const liveKeys = new Set(live.map((c) => c.toLowerCase()));
  return { cities: live, plannedCities: clean(plannedCities).filter((c) => !liveKeys.has(c.toLowerCase())) };
}

router.get("/markets", async (req, res) => {
  try {
    const markets = await Market.find().sort({ order: 1, createdAt: 1 });
    res.json({ markets });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/markets", async (req, res) => {
  try {
    const { name, flag, cities, plannedCities, status, phase, order, currency, primaryLanguage } = req.body;
    if (!name) return res.status(400).json({ error: "Market name is required" });

    const existing = await Market.findOne({ name });
    if (existing) return res.status(400).json({ error: "A market with that name already exists" });

    const market = await Market.create({
      name,
      flag: flag || "🌍",
      ...marketCityLists(cities, plannedCities),
      status: status || "planned",
      phase: phase || "",
      order: Number.isFinite(order) ? order : 0,
      currency: currency || "GBP",
      primaryLanguage: primaryLanguage || "English",
    });
    res.status(201).json({ success: true, market });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.patch("/markets/:id", async (req, res) => {
  try {
    const { name, flag, cities, plannedCities, status, phase, order, currency, primaryLanguage } = req.body;
    const update = {};
    if (name !== undefined) update.name = name;
    if (flag !== undefined) update.flag = flag;
    if (cities !== undefined || plannedCities !== undefined) {
      const current = await Market.findById(req.params.id).select("cities plannedCities");
      if (!current) return res.status(404).json({ error: "Market not found" });
      Object.assign(
        update,
        marketCityLists(cities !== undefined ? cities : current.cities, plannedCities !== undefined ? plannedCities : current.plannedCities)
      );
    }
    if (status !== undefined) update.status = status;
    if (phase !== undefined) update.phase = phase;
    if (order !== undefined) update.order = order;
    if (currency !== undefined) update.currency = currency;
    if (primaryLanguage !== undefined) update.primaryLanguage = primaryLanguage;

    const market = await Market.findByIdAndUpdate(req.params.id, update, { new: true, runValidators: true });
    if (!market) return res.status(404).json({ error: "Market not found" });
    res.json({ success: true, market });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.delete("/markets/:id", async (req, res) => {
  try {
    const market = await Market.findByIdAndDelete(req.params.id);
    if (!market) return res.status(404).json({ error: "Market not found" });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// ─── Commission ─────────────────────────────────────────────────────────────────
// Finance-tier, unlike /markets (content-tier) — commission math is real-money-
// adjacent, so per-market rate overrides live here even though the markets
// themselves are managed on the Markets page.
router.get("/commission", async (req, res) => {
  try {
    const [settings, markets] = await Promise.all([
      PlatformSettings.getSettings(),
      Market.find().sort({ order: 1, createdAt: 1 }).select("name flag cities commissionRate commissionOverrideActive"),
    ]);
    res.json({ defaultCommissionRate: settings.defaultCommissionRate, markets });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.patch("/commission", async (req, res) => {
  try {
    const { defaultCommissionRate } = req.body;
    if (defaultCommissionRate === undefined) return res.status(400).json({ error: "defaultCommissionRate is required" });
    const rate = Number(defaultCommissionRate);
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
      return res.status(400).json({ error: "defaultCommissionRate must be between 0 and 100" });
    }
    const settings = await PlatformSettings.getSettings();
    settings.defaultCommissionRate = rate;
    await settings.save();
    res.json({ success: true, defaultCommissionRate: settings.defaultCommissionRate });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.patch("/commission/markets/:id", async (req, res) => {
  try {
    const { commissionRate, commissionOverrideActive } = req.body;
    const update = {};
    if (commissionRate !== undefined) {
      const rate = commissionRate === null ? null : Number(commissionRate);
      if (rate !== null && (!Number.isFinite(rate) || rate < 0 || rate > 100)) {
        return res.status(400).json({ error: "commissionRate must be between 0 and 100" });
      }
      update.commissionRate = rate;
    }
    if (commissionOverrideActive !== undefined) update.commissionOverrideActive = !!commissionOverrideActive;

    const market = await Market.findByIdAndUpdate(req.params.id, update, { new: true, runValidators: true })
      .select("name flag cities commissionRate commissionOverrideActive");
    if (!market) return res.status(404).json({ error: "Market not found" });
    res.json({ success: true, market });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// ─── Invoices ─────────────────────────────────────────────────────────────────
// Invoices aren't stored separately — every paid booking has everything needed
// to regenerate its invoice PDF on demand, so we build the list/download/resend
// endpoints straight off the Booking data instead of duplicating it.
router.get("/invoices", async (req, res) => {
  try {
    const { page = 1, limit = 20, q } = req.query;
    const filter = { isPaid: true };
    const skip = (parseInt(page) - 1) * parseInt(limit);

    let bookings = await Booking.find(filter)
      .populate("property", "title location listingType parentBuildingTitle")
      .populate("guest", "firstName lastName displayName email")
      .populate("host", "firstName lastName displayName email")
      .sort({ createdAt: -1 });

    if (q) {
      const needle = q.toLowerCase();
      bookings = bookings.filter((b) => {
        const invoiceNumber = `VC-${b._id.toString().slice(-8).toUpperCase()}`;
        const guestName = b.guest?.displayName || `${b.guest?.firstName || ""} ${b.guest?.lastName || ""}`.trim();
        const hostName = b.host?.displayName || `${b.host?.firstName || ""} ${b.host?.lastName || ""}`.trim();
        return (
          invoiceNumber.toLowerCase().includes(needle) ||
          guestName.toLowerCase().includes(needle) ||
          hostName.toLowerCase().includes(needle) ||
          (listingName(b.property, "admin") || "").toLowerCase().includes(needle)
        );
      });
    }

    const total = bookings.length;
    const page_ = bookings.slice(skip, skip + parseInt(limit));

    const invoices = page_.map((b) => ({
      bookingId: b._id,
      invoiceNumber: `VC-${b._id.toString().slice(-8).toUpperCase()}`,
      issuedAt: b.createdAt,
      guestName: b.guest?.displayName || `${b.guest?.firstName || ""} ${b.guest?.lastName || ""}`.trim() || b.guest?.email,
      hostName: b.host?.displayName || `${b.host?.firstName || ""} ${b.host?.lastName || ""}`.trim() || b.host?.email,
      propertyTitle: listingName(b.property, "admin") || "Deleted listing",
      amount: b.totalPrice,
      status: b.status === "cancelled" ? "refunded" : "paid",
    }));

    res.json({ invoices, total, page: parseInt(page), pages: Math.ceil(total / parseInt(limit)) });
  } catch (err) {
    console.error("List invoices error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/invoices/:bookingId/download", async (req, res) => {
  try {
    const booking = await Booking.findOne({ _id: req.params.bookingId, isPaid: true }).populate("property");
    if (!booking) return res.status(404).json({ error: "Invoice not found" });

    const [guest, host] = await Promise.all([
      User.findById(booking.guest),
      User.findById(booking.host),
    ]);
    if (!guest || !host) return res.status(404).json({ error: "Guest or host no longer exists" });

    const pdfBuffer = await generateInvoicePDF(booking, booking.property, guest, host);
    const invoiceNumber = `VC-${booking._id.toString().slice(-8).toUpperCase()}`;

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="VenCome-Invoice-${invoiceNumber}.pdf"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error("Download invoice error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/invoices/:bookingId/resend", async (req, res) => {
  try {
    const booking = await Booking.findOne({ _id: req.params.bookingId, isPaid: true }).populate("property");
    if (!booking) return res.status(404).json({ error: "Invoice not found" });

    const [guest, host] = await Promise.all([
      User.findById(booking.guest),
      User.findById(booking.host),
    ]);
    if (!guest || !host) return res.status(404).json({ error: "Guest or host no longer exists" });

    const pdfBuffer = await generateInvoicePDF(booking, booking.property, guest, host);
    const invoiceNumber = `VC-${booking._id.toString().slice(-8).toUpperCase()}`;

    await sendEmail({
      to: guest.email,
      subject: `Your VenCome invoice ${invoiceNumber}`,
      attachments: [
        {
          filename: `VenCome-Invoice-${invoiceNumber}.pdf`,
          content: pdfBuffer,
          contentType: "application/pdf",
        },
      ],
      html: `
        <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;">
          <img src="https://vencome.com/VenCome.jpg" alt="VenCome" style="height:40px;margin-bottom:24px;" />
          <h2 style="color:#0A1628;">Your invoice, resent</h2>
          <p>Hi ${guest.displayName || guest.firstName || "there"},</p>
          <p>Attached is your invoice <strong>${invoiceNumber}</strong> for ${listingName(booking.property) || "your booking"}.</p>
          <p style="color:#6B7280;font-size:13px;margin-top:24px;">The VenCome Team</p>
        </div>
      `,
    });

    res.json({ success: true, message: "Invoice resent" });
  } catch (err) {
    console.error("Resend invoice error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

const ADMIN_ROLES = ["full_admin", "finance", "support", "content"];

// Older admin records may have no stored role, and those count as Full Admin
// (that is what adminAuth treats them as), so the "last Full Admin" check
// has to count them too.
const FULL_ADMIN_FILTER = { isAdmin: true, $or: [{ adminRole: "full_admin" }, { adminRole: { $exists: false } }, { adminRole: null }] };
const isLastFullAdmin = async (userId) => {
  const target = await User.findOne({ _id: userId, ...FULL_ADMIN_FILTER }).select("_id");
  if (!target) return false;
  return (await User.countDocuments(FULL_ADMIN_FILTER)) <= 1;
};

// ─── Team ─────────────────────────────────────────────────────────────────────
router.get("/team", async (req, res) => {
  try {
    const team = await User.find({ isAdmin: true })
      .select("firstName lastName displayName email profileImage adminTitle adminRole adminGrantedBy adminGrantedAt createdAt")
      .populate("adminGrantedBy", "firstName lastName displayName email")
      .sort({ createdAt: 1 });
    res.json({ team });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.patch("/team/:id/title", async (req, res) => {
  try {
    const { adminTitle } = req.body;
    const user = await User.findOneAndUpdate(
      { _id: req.params.id, isAdmin: true },
      { adminTitle: adminTitle || "" },
      { new: true }
    ).select("firstName lastName displayName email profileImage adminTitle adminRole createdAt");
    if (!user) return res.status(404).json({ error: "Admin user not found" });
    res.json({ success: true, user });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.patch("/team/:id/role", async (req, res) => {
  try {
    const { adminRole } = req.body;
    if (!ADMIN_ROLES.includes(adminRole)) {
      return res.status(400).json({ error: `adminRole must be one of: ${ADMIN_ROLES.join(", ")}` });
    }
    if (String(req.params.id) === String(req.user.id)) {
      return res.status(400).json({ error: "You can't change your own role" });
    }
    if (adminRole !== "full_admin" && (await isLastFullAdmin(req.params.id))) {
      return res.status(400).json({ error: "You can't demote the last Full Admin" });
    }
    const user = await User.findOneAndUpdate(
      { _id: req.params.id, isAdmin: true },
      { adminRole },
      { new: true }
    ).select("firstName lastName displayName email profileImage adminTitle adminRole createdAt");
    if (!user) return res.status(404).json({ error: "Admin user not found" });
    console.log(`[Audit] Admin ${req.user.id} changed the role of admin ${user._id} to ${adminRole}`);
    res.json({ success: true, user });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Grant admin access to an existing user by email (adds them to the team)
router.post("/team/invite", async (req, res) => {
  try {
    const { email, adminTitle, adminRole } = req.body;
    if (!email) return res.status(400).json({ error: "Email is required" });
    // The role must be chosen: it used to default to Full Admin when left out.
    if (!ADMIN_ROLES.includes(adminRole)) {
      return res.status(400).json({ error: `Choose a role: ${ADMIN_ROLES.join(", ")}` });
    }

    const user = await User.findOne({ email: email.toLowerCase().trim() });
    if (!user) return res.status(404).json({ error: "No VenCome user found with that email — they need an account first" });
    if (user.isAdmin) return res.status(400).json({ error: "This user is already a team member" });

    user.isAdmin = true;
    user.adminTitle = adminTitle || "";
    user.adminRole = adminRole;
    user.adminGrantedBy = req.user.id;
    user.adminGrantedAt = new Date();
    await user.save();
    console.log(`[Audit] Admin ${req.user.id} added ${user._id} to the admin team as ${adminRole}`);

    res.json({ success: true, user: { _id: user._id, email: user.email, displayName: user.displayName, adminTitle: user.adminTitle, adminRole: user.adminRole } });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// ─── Categories ───────────────────────────────────────────────────────────────
router.get("/categories", async (req, res) => {
  try {
    const categories = await Category.find().sort({ order: 1 });
    const withCounts = await Promise.all(
      categories.map(async (cat) => {
        const listingCount = await Property.countDocuments({
          $or: [{ category: cat._id }, { categories: cat._id }],
        });
        return { ...cat.toObject(), listingCount };
      })
    );
    res.json({ categories: withCounts });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/categories", async (req, res) => {
  try {
    const { name, description, image, status, subcategories, faqs } = req.body;
    if (!name || !description) return res.status(400).json({ error: "Name and description are required" });

    const existing = await Category.findOne({ name });
    if (existing) return res.status(400).json({ error: "A category with that name already exists" });

    const cleanSubcategories = Array.isArray(subcategories)
      ? subcategories
          .filter((s) => s?.name && s?.description)
          .map((s) => ({ name: s.name, description: s.description, image: s.image || image || undefined }))
      : [];

    const category = await Category.create({
      name,
      description,
      image: image || undefined,
      status: status === "draft" ? "draft" : "published",
      subcategories: cleanSubcategories,
      faqs: cleanFaqs(faqs),
    });
    res.status(201).json({ success: true, category });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Bulk-sets Category.order from a drag-reordered list -- must be registered
// before the /:id route below, or Express would match "reorder" as an :id.
router.patch("/categories/reorder", async (req, res) => {
  try {
    const { order } = req.body;
    if (!Array.isArray(order) || order.length === 0) {
      return res.status(400).json({ error: "order must be a non-empty array of category IDs" });
    }
    await Promise.all(
      order.map((id, index) => Category.updateOne({ _id: id }, { $set: { order: index } }))
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: "Server error", details: err.message });
  }
});

router.patch("/categories/:id", async (req, res) => {
  try {
    const { name, description, image, status, faqs } = req.body;
    const update = {};
    if (name !== undefined) update.name = name;
    if (description !== undefined) update.description = description;
    if (image !== undefined) update.image = image;
    if (status !== undefined) update.status = status;
    if (faqs !== undefined) update.faqs = cleanFaqs(faqs);

    const category = await Category.findByIdAndUpdate(req.params.id, update, { new: true, runValidators: true });
    if (!category) return res.status(404).json({ error: "Category not found" });
    res.json({ success: true, category });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.delete("/categories/:id", async (req, res) => {
  try {
    const listingCount = await Property.countDocuments({
      $or: [{ category: req.params.id }, { categories: req.params.id }],
    });
    if (listingCount > 0) {
      return res.status(400).json({
        error: `${listingCount} listing(s) use this category. Reassign or remove them before deleting it.`,
      });
    }
    const category = await Category.findByIdAndDelete(req.params.id);
    if (!category) return res.status(404).json({ error: "Category not found" });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// ─── Subcategories (embedded on Category) ──────────────────────────────────────
router.post("/categories/:id/subcategories", async (req, res) => {
  try {
    const { name, description, image } = req.body;
    if (!name || !description) return res.status(400).json({ error: "Name and description are required" });

    const category = await Category.findById(req.params.id);
    if (!category) return res.status(404).json({ error: "Category not found" });

    category.subcategories.push({ name, description, image: image || category.image });
    await category.save();
    res.status(201).json({ success: true, category });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.patch("/categories/:id/subcategories/:subId", async (req, res) => {
  try {
    const { name, description, image } = req.body;
    const category = await Category.findById(req.params.id);
    if (!category) return res.status(404).json({ error: "Category not found" });

    const sub = category.subcategories.id(req.params.subId);
    if (!sub) return res.status(404).json({ error: "Subcategory not found" });

    if (name !== undefined) sub.name = name;
    if (description !== undefined) sub.description = description;
    if (image !== undefined) sub.image = image;
    await category.save();
    res.json({ success: true, category });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.delete("/categories/:id/subcategories/:subId", async (req, res) => {
  try {
    const category = await Category.findById(req.params.id);
    if (!category) return res.status(404).json({ error: "Category not found" });

    const sub = category.subcategories.id(req.params.subId);
    if (!sub) return res.status(404).json({ error: "Subcategory not found" });

    sub.deleteOne();
    await category.save();
    res.json({ success: true, category });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// ─── Platform Settings ──────────────────────────────────────────────────────────
router.get("/settings", async (req, res) => {
  try {
    const settings = await PlatformSettings.getSettings();
    res.json({ settings });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.patch("/settings", async (req, res) => {
  try {
    const fields = [
      "platformName", "supportEmail", "currency", "maintenanceMode",
      "registrationsEnabled", "hostApplicationsEnabled", "requireAdmin2FA",
      "sessionTimeoutMinutes",
    ];
    const update = {};
    for (const field of fields) {
      if (req.body[field] !== undefined) update[field] = req.body[field];
    }
    if (update.sessionTimeoutMinutes !== undefined) {
      const minutes = Number(update.sessionTimeoutMinutes);
      if (!Number.isFinite(minutes) || minutes < 5) {
        return res.status(400).json({ error: "Session timeout must be at least 5 minutes" });
      }
      update.sessionTimeoutMinutes = minutes;
    }

    const settings = await PlatformSettings.getSettings();
    Object.assign(settings, update);
    await settings.save();
    res.json({ success: true, settings });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

module.exports = router;
