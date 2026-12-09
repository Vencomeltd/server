// Mounted at /api/admin/upload-images. The picture picker used by blog, category
// and similar forms: site photos an admin can reuse instead of uploading again.
// Open to every admin (not just full admins) because blogs and categories are
// edited by content staff. Only listing, blog and category pictures are offered
// -- never ID documents, profile photos, support attachments or claim photos
// (utils/uploadsIndex.js listReusableImages). Read only.
const express = require("express");
const { adminAuth } = require("../middleware/auth");
const { listReusableImages } = require("../utils/uploadsIndex");

const router = express.Router();
router.use(adminAuth);

const PER_PAGE = 60;

// GET /?q=studio&page=2
router.get("/", async (req, res) => {
  try {
    const all = await listReusableImages();
    const q = String(req.query.q || "").trim().toLowerCase().slice(0, 100);
    const matching = q ? all.filter((f) => `${f.name} ${f.usedFor} ${f.label}`.toLowerCase().includes(q)) : all;
    const pages = Math.max(1, Math.ceil(matching.length / PER_PAGE));
    const page = Math.min(pages, Math.max(1, parseInt(req.query.page, 10) || 1));
    res.json({ files: matching.slice((page - 1) * PER_PAGE, page * PER_PAGE), page, pages });
  } catch (err) {
    console.error("List reusable images error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

module.exports = router;
