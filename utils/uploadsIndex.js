// Every file uploaded through the website, for admin -> Documents -> Website
// uploads. Built from the records that use the files, so each one can say what
// it belongs to. Read only.
const Property = require("../models/Property");
const Draft = require("../models/Draft");
const Blog = require("../models/Blog");
const Booking = require("../models/Booking");
const User = require("../models/User");
const SupportTicket = require("../models/SupportTicket");
const Category = require("../models/Category");

const { isPrivate, isLeaseRef } = require("./privateFiles");

const KINDS = ["listings", "blogs", "leases", "other"];

// Not uploads: default avatars, sign-in provider photos and stock placeholders.
const NOT_OURS = /gravatar\.com|googleusercontent\.com|images\.(pexels|unsplash)\.com/i;
const FILE_URL = /^https?:\/\/\S+\.(jpe?g|png|webp|gif|avif|heic|svg|pdf|docx?|mp4|mov|webm|m4v)(\?\S*)?$/i;

function fileName(url) {
  let last = url.split("?")[0].split("/").pop();
  try {
    last = decodeURIComponent(last);
  } catch {
    // keep the raw name
  }
  // Drop the "<time>-<random>-" prefix and the photo size suffix added on upload.
  return last.replace(/^\d{10,}-\d+-?/, "").replace(/-w1600(?=\.webp$)/, "") || last;
}

function fileType(url) {
  const ext = url.split("?")[0].split(".").pop().toLowerCase();
  if (["pdf", "doc", "docx"].includes(ext)) return "document";
  if (["mp4", "mov", "webm", "m4v"].includes(ext)) return "video";
  return "image";
}

// File links anywhere inside free-form data (listing drafts, categories).
function linksIn(value, found = [], depth = 0) {
  if (depth > 8 || !value) return found;
  if (typeof value === "string") {
    if (FILE_URL.test(value)) found.push(value);
  } else if (typeof value === "object") {
    for (const child of Object.values(value)) linksIn(child, found, depth + 1);
  }
  return found;
}

const personName = (u) => u?.displayName || [u?.firstName, u?.lastName].filter(Boolean).join(" ") || u?.email || "Deleted account";

async function listUploads() {
  const newest = { createdAt: -1 };
  const [properties, drafts, blogs, bookings, users, tickets, categories] = await Promise.all([
    Property.find().select("title images coverImage video leaseAgreement cqcDocuments").sort(newest).lean(),
    Draft.find().select("title coverImage formData").sort(newest).lean(),
    Blog.find().select("title coverImage ogImage content").sort(newest).lean(),
    Booking.find({ $or: [{ leaseUrl: { $ne: null } }, { licensePdfUrl: { $ne: null } }, { "deposit.claim.photoUrls.0": { $exists: true } }] })
      .select("leaseUrl licensePdfUrl deposit.claim.photoUrls property guest")
      .populate("property", "title")
      .populate("guest", "firstName lastName displayName email")
      .sort(newest)
      .lean(),
    User.find().select("firstName lastName displayName email profileImage businessVerification.idDocument").sort(newest).lean(),
    SupportTicket.find().select("subject messages.attachments").sort(newest).lean(),
    Category.find().select("name image subcategories").lean(),
  ]);

  // A file shared by several records (a duplicated listing) is listed once.
  const files = new Map();
  const add = (kind, url, label, usedFor) => {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url) || NOT_OURS.test(url) || files.has(url)) return;
    files.set(url, { url, name: fileName(url), type: fileType(url), kind, label, usedFor });
  };

  // A lease in private storage has no link: "url" is its key, which only the
  // admin download route can open.
  const addLease = (ref, label, usedFor) => {
    if (!isPrivate(ref)) return add("leases", ref, label, usedFor);
    if (isLeaseRef(ref) && !files.has(ref)) files.set(ref, { url: ref, name: fileName(ref), type: fileType(ref), kind: "leases", label, usedFor, private: true });
  };

  // Leases first, so a lease file is never filed under anything else.
  for (const p of properties) addLease(p.leaseAgreement, "Lease agreement", p.title);
  for (const b of bookings) addLease(b.leaseUrl, "Booking lease", `${b.property?.title || "Deleted listing"} · ${personName(b.guest)}`);

  for (const p of properties) {
    for (const url of [p.coverImage, ...(p.images || [])]) add("listings", url, "Listing photo", p.title);
    add("listings", p.video, "Listing video", p.title);
    for (const url of p.cqcDocuments || []) add("listings", url, "CQC document", p.title);
  }
  for (const d of drafts) {
    for (const url of [d.coverImage, ...linksIn(d.formData)]) add("listings", url, "Draft listing", d.title);
  }

  for (const blog of blogs) {
    const inText = String(blog.content || "").match(/https?:\/\/[^\s"'()<>]+\.(?:jpe?g|png|webp|gif|avif)/gi) || [];
    for (const url of [blog.coverImage, blog.ogImage, ...inText]) add("blogs", url, "Blog image", blog.title);
  }

  for (const b of bookings) {
    add("other", b.licensePdfUrl, "Licence document", b.property?.title || "Deleted listing");
    for (const url of b.deposit?.claim?.photoUrls || []) add("other", url, "Damage claim photo", b.property?.title || "Deleted listing");
  }
  for (const u of users) {
    add("other", u.businessVerification?.idDocument, "ID document", personName(u));
    add("other", u.profileImage, "Profile photo", personName(u));
  }
  for (const t of tickets) {
    for (const message of t.messages || []) for (const url of message.attachments || []) add("other", url, "Support attachment", t.subject);
  }
  for (const c of categories) {
    for (const url of linksIn([c.image, (c.subcategories || []).map((s) => s.image)])) add("other", url, "Category image", c.name);
  }

  return [...files.values()];
}

// Pictures an admin may reuse on a blog, category or listing: the site's own
// listing, blog and category images. Never ID documents, profile photos,
// support attachments or damage-claim photos. Lighter than listUploads (three
// collections, not seven) because the picker opens often.
async function listReusableImages() {
  const newest = { createdAt: -1 };
  const [properties, blogs, categories] = await Promise.all([
    Property.find().select("title images coverImage").sort(newest).lean(),
    Blog.find().select("title coverImage ogImage content").sort(newest).lean(),
    Category.find().select("name image subcategories").lean(),
  ]);
  const images = new Map();
  const add = (url, label, usedFor) => {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url) || NOT_OURS.test(url) || images.has(url) || fileType(url) !== "image") return;
    images.set(url, { url, name: fileName(url), type: "image", label, usedFor });
  };
  for (const p of properties) for (const url of [p.coverImage, ...(p.images || [])]) add(url, "Listing photo", p.title);
  for (const b of blogs) {
    const inText = String(b.content || "").match(/https?:\/\/[^\s"'()<>]+\.(?:jpe?g|png|webp|gif|avif)/gi) || [];
    for (const url of [b.coverImage, b.ogImage, ...inText]) add(url, "Blog image", b.title);
  }
  for (const c of categories) {
    for (const url of linksIn([c.image, (c.subcategories || []).map((s) => s.image)])) add(url, "Category image", c.name);
  }
  return [...images.values()];
}

module.exports = { listUploads, listReusableImages, fileName, fileType, linksIn, KINDS };
