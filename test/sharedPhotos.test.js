// A photo file shared by two listings (a duplicate keeps the original's links)
// must survive when it is removed from one of them. No database, no network.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "../routes/properties.js"), "utf8");
const start = source.indexOf("const deleteFilesFromR2");
const body = source.slice(start, source.indexOf("// ======", start));

function setup(listings) {
  const deleted = [];
  const Property = {
    exists: async ({ _id, images }) => listings.some((l) => l.id !== _id.$ne && l.images.includes(images)) || null,
  };
  const deleteFromR2 = async (name) => deleted.push(name);
  const deleteFilesFromR2 = new Function("Property", "deleteFromR2", `${body}; return deleteFilesFromR2;`)(Property, deleteFromR2);
  return { deleteFilesFromR2, deleted };
}

test("a photo another listing uses is kept; an unshared one is deleted", async () => {
  const shared = "https://synthetic.example.test/shared.webp";
  const own = "https://synthetic.example.test/own.webp";
  const { deleteFilesFromR2, deleted } = setup([
    { id: "original", images: [shared, own] },
    { id: "copy", images: [shared] },
  ]);
  await deleteFilesFromR2([shared, own], "original");
  assert.deepStrictEqual(deleted, ["own.webp"]);
});

test("the last listing using a photo deletes the file", async () => {
  const url = "https://synthetic.example.test/last.webp";
  const { deleteFilesFromR2, deleted } = setup([{ id: "only", images: [url] }]);
  await deleteFilesFromR2([url], "only");
  assert.deepStrictEqual(deleted, ["last.webp"]);
});
