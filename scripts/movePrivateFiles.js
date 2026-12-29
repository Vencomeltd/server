// Moves ID documents and lease agreements that were saved as public links
// into private storage (see utils/privateFiles.js).
//
//   node scripts/movePrivateFiles.js            dry run: lists what would move, changes nothing
//   node scripts/movePrivateFiles.js --apply    copies each file into private storage and
//                                               points the record at the private copy
//
// Safe to run twice (records already private are skipped). The old public
// file is NOT deleted: delete those from the Cloudflare bucket yourself once
// you have checked the new copies open. Every change is written to
// private-files-rollback-<time>.json; to roll back, set each record's field
// back to its "oldUrl" (and delete the "newKey" file).
require("dotenv").config({ path: "config.env" });
const fs = require("fs");
const mongoose = require("mongoose");
const Booking = require("../models/Booking");
const Property = require("../models/Property");
const User = require("../models/User");
const { savePrivate, isPrivate } = require("../utils/privateFiles");

const apply = process.argv.includes("--apply");
const publicBase = (process.env.R2_PUBLIC_URL || "").replace(/\/$/, "");
const isOurs = (value) => typeof value === "string" && publicBase && value.startsWith(`${publicBase}/`) && !isPrivate(value);

async function main() {
  await mongoose.connect(process.env.DATABASE);
  const [bookings, properties, users] = await Promise.all([
    Booking.find({ leaseUrl: { $regex: "^https?://" } }).select("leaseUrl"),
    Property.find({ leaseAgreement: { $regex: "^https?://" } }).select("leaseAgreement"),
    User.find({ "businessVerification.idDocument": { $regex: "^https?://" } }).select("businessVerification.idDocument"),
  ]);
  const jobs = [
    ...bookings.map((doc) => ({ doc, model: "Booking", field: "leaseUrl", folder: "lease-agreements", get: () => doc.leaseUrl, set: (v) => { doc.leaseUrl = v; } })),
    ...properties.map((doc) => ({ doc, model: "Property", field: "leaseAgreement", folder: "listing-leases", get: () => doc.leaseAgreement, set: (v) => { doc.leaseAgreement = v; } })),
    ...users.map((doc) => ({ doc, model: "User", field: "businessVerification.idDocument", folder: "id-documents", get: () => doc.businessVerification.idDocument, set: (v) => { doc.businessVerification.idDocument = v; } })),
  ].filter((job) => isOurs(job.get()));

  console.log(`${apply ? "Moving" : "Would move"} ${jobs.length} file(s): ${bookings.length} booking leases, ${properties.length} listing leases, ${users.length} ID documents checked.`);
  const log = [];
  for (const job of jobs) {
    const oldUrl = job.get();
    console.log(`- ${job.model} ${job.doc._id} ${job.field}: ${oldUrl}`);
    if (!apply) continue;
    try {
      const response = await fetch(oldUrl);
      if (!response.ok) throw new Error(`download failed (${response.status})`);
      const buffer = Buffer.from(await response.arrayBuffer());
      const newKey = await savePrivate(buffer, job.folder, decodeURIComponent(oldUrl.split("/").pop()), response.headers.get("content-type"));
      job.set(newKey);
      await job.doc.save();
      log.push({ model: job.model, id: String(job.doc._id), field: job.field, oldUrl, newKey });
    } catch (err) {
      console.error(`  skipped: ${err.message}`);
    }
  }
  if (apply && log.length) {
    const name = `private-files-rollback-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    fs.writeFileSync(name, JSON.stringify(log, null, 2));
    console.log(`Moved ${log.length}. Rollback file: ${name}`);
  }
  if (!apply) console.log("Dry run only. Nothing was changed. Add --apply to move them.");
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
