// Qualifications a guest keeps on their account (certificates, licences,
// insurance). The guest manages their own; a host can see them only through a
// live booking that guest made with them. VenCome does not check the files.
const express = require("express");
const mongoose = require("mongoose");
const multer = require("multer");
const auth = require("../middleware/auth");
const Booking = require("../models/Booking");
const Qualification = require("../models/Qualification");
const User = require("../models/User");
const { savePrivate, deletePrivate, streamFile } = require("../utils/privateFiles");
const router = express.Router();

const MAX_FILES = 10;
const FILE_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp"];
const VISIBLE_STATUSES = ["pending", "confirmed", "completed"];

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) =>
    FILE_TYPES.includes(file.mimetype) ? cb(null, true) : cb(new Error("Please upload a PDF, JPG, PNG or WebP file.")),
}).single("file");

const receiveFile = (req, res, next) =>
  upload(req, res, (err) => {
    if (!err) return next();
    res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "Please upload a file under 5 MB." : err.message });
  });

const publicFields = ({ _id, title, fileName, createdAt }) => ({ _id, title, fileName, createdAt });
const listFor = async (userId) => (await Qualification.find({ user: userId }).sort({ createdAt: -1 })).map(publicFields);

async function mayView(ownerId, requesterId) {
  if (String(ownerId) === String(requesterId)) return true;
  if (await Booking.exists({ guest: ownerId, host: requesterId, status: { $in: VISIBLE_STATUSES } })) return true;
  const requester = await User.findById(requesterId).select("isAdmin");
  return Boolean(requester?.isAdmin);
}

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    console.error("Qualifications error:", err.message);
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong. Please try again." });
  }
};

router.param("id", (req, res, next, id) =>
  mongoose.isValidObjectId(id) ? next() : res.status(404).json({ error: "Not found" })
);

router.get("/", auth, handle(async (req, res) => res.json(await listFor(req.user.id))));

router.post("/", auth, auth.blockDuringImpersonation, receiveFile, handle(async (req, res) => {
  const title = String(req.body.title || "").trim();
  if (!title || title.length > 100) return res.status(400).json({ error: "Please name this qualification (up to 100 characters)." });
  if (!req.file) return res.status(400).json({ error: "Please choose a file to upload." });
  if ((await Qualification.countDocuments({ user: req.user.id })) >= MAX_FILES) {
    return res.status(400).json({ error: `You can keep up to ${MAX_FILES} qualifications. Remove one to add another.` });
  }
  // multer reads the name as latin1; browsers send UTF-8.
  const fileName = Buffer.from(req.file.originalname, "latin1").toString("utf8");
  const file = await savePrivate(req.file.buffer, "qualifications", fileName, req.file.mimetype);
  try {
    const saved = await Qualification.create({ user: req.user.id, title, file, fileName: fileName.slice(-120) });
    res.status(201).json(publicFields(saved));
  } catch (err) {
    await deletePrivate(file).catch(() => {});
    throw err;
  }
}));

router.delete("/:id", auth, auth.blockDuringImpersonation, handle(async (req, res) => {
  const item = await Qualification.findOne({ _id: req.params.id, user: req.user.id });
  if (!item) return res.status(404).json({ error: "Not found" });
  await deletePrivate(item.file);
  await Qualification.deleteOne({ _id: item._id });
  res.json({ success: true });
}));

// A guest's qualifications, for a host they have a live booking with.
router.get("/guest/:id", auth, handle(async (req, res) => {
  if (!(await mayView(req.params.id, req.user.id))) return res.status(403).json({ error: "Not authorised" });
  res.json(await listFor(req.params.id));
}));

router.get("/:id/file", auth, handle(async (req, res) => {
  const item = await Qualification.findById(req.params.id);
  if (!item || !(await mayView(item.user, req.user.id))) return res.status(404).json({ error: "Not found" });
  // Header values must be plain ASCII.
  await streamFile(res, item.file, item.fileName.replace(/[^\x20-\x7e]/g, "_"));
}));

module.exports = router;
