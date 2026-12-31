// ID documents and lease agreements: files that must never have a public link.
// They are stored under a "private/" key in the private bucket
// (R2_DOCUMENTS_BUCKET, see documentStorage.js) and the database keeps only
// that key. Nothing returns a link to them: the API streams the file to a
// person it has checked (see streamFile below). Older files stored as public
// URLs keep working until scripts/movePrivateFiles.js moves them.
const fs = require("fs");
const { randomUUID } = require("crypto");
const { Readable } = require("stream");
const storage = require("./documentStorage");

const PREFIX = "private/";

const isPrivate = (value) => typeof value === "string" && value.startsWith(PREFIX);

// Stores a file (a temp file path or a Buffer) and returns its private key.
async function savePrivate(source, folder, originalName, contentType) {
  if (!process.env.R2_DOCUMENTS_BUCKET) {
    console.warn("R2_DOCUMENTS_BUCKET is not set: private files are going into the main bucket. Set it to a private bucket.");
  }
  const buffer = Buffer.isBuffer(source) ? source : fs.readFileSync(source);
  const safeName = String(originalName || "file").replace(/[^\w.-]+/g, "_").slice(-80);
  const key = `${PREFIX}${folder}/${randomUUID()}/${safeName}`;
  await storage.putFile(key, buffer, contentType);
  if (!Buffer.isBuffer(source)) {
    try { fs.unlinkSync(source); } catch { /* temp file already gone */ }
  }
  return key;
}

async function deletePrivate(ref) {
  if (isPrivate(ref)) await storage.deleteFile(ref);
}

// The file's bytes: from private storage, or (an older file) its public URL.
async function readBuffer(ref) {
  if (isPrivate(ref)) {
    const { body } = await storage.getFile(ref);
    const chunks = [];
    for await (const chunk of body) chunks.push(chunk);
    return Buffer.concat(chunks);
  }
  const response = await fetch(ref);
  if (!response.ok) throw new Error(`File not available (${response.status})`);
  return Buffer.from(await response.arrayBuffer());
}

// Sends the file to the response as a download. The caller has already checked
// that this person may see it.
async function streamFile(res, ref, downloadName) {
  let body;
  let contentType;
  let length;
  if (isPrivate(ref)) {
    ({ body, contentType, length } = await storage.getFile(ref));
  } else {
    const response = await fetch(ref);
    if (!response.ok) throw new Error(`File not available (${response.status})`);
    contentType = response.headers.get("content-type");
    length = Number(response.headers.get("content-length")) || undefined;
    body = Readable.fromWeb(response.body);
  }
  res.setHeader("Content-Type", contentType || "application/octet-stream");
  if (length) res.setHeader("Content-Length", String(length));
  res.setHeader("Content-Disposition", `attachment; filename="${String(downloadName).replace(/["\\\r\n]/g, "")}"`);
  res.setHeader("Cache-Control", "private, no-store");
  body.pipe(res);
}

// Where a person's leases for unpublished drafts go. The owner is in the key so
// that publishing can check the lease is theirs.
const draftLeaseFolder = (userId) => `listing-leases/${userId}`;
const isOwnDraftLease = (ref, userId) => isPrivate(ref) && ref.startsWith(`${PREFIX}${draftLeaseFolder(userId)}/`);

// A lease reference the site stored itself: a private lease key, or an older
// file at the site's own public address. Anything else is never opened, so a
// saved reference can't be pointed at another kind of file or another website.
function isLeaseRef(ref) {
  if (typeof ref !== "string") return false;
  if (/^private\/(listing-leases|lease-agreements)\//.test(ref)) return true;
  return isPublicUpload(ref);
}

function isPublicUpload(ref) {
  try {
    return new URL(ref).origin === new URL(process.env.R2_PUBLIC_URL).origin;
  } catch {
    return false;
  }
}

module.exports = { PREFIX, isPrivate, isLeaseRef, isPublicUpload, draftLeaseFolder, isOwnDraftLease, savePrivate, deletePrivate, readBuffer, streamFile };
