const assert = require("assert");
const babel = require("@babel/core");
const fs = require("fs");
const path = require("path");

const rootDir = path.resolve(__dirname, "..");
const source = fs.readFileSync(path.join(rootDir, "app_src", "pageImageMapping.js"), "utf8");
const transformed = babel.transformSync(source, {
  presets: [["@babel/preset-env", { modules: "commonjs" }]],
}).code;
const mappingModule = { exports: {} };
new Function("require", "module", "exports", transformed)(
  require,
  mappingModule,
  mappingModule.exports
);

const {
  createPageImageLookup,
  getImageForPage,
  getImagePageNumber,
  getImageSpreadPages,
} = mappingModule.exports;

assert.strictEqual(getImagePageNumber({ name: "chap016_023.psd" }), 23);
assert.strictEqual(getImagePageNumber({ name: "page-24-final.psd" }), 24);
assert.strictEqual(getImagePageNumber({ name: "cover.psd" }), null);

const pagesWithGap = Array.from({ length: 20 }, (_, index) => ({
  name: `chap016_${String(index + 1).padStart(3, "0")}.psd`,
  path: `C:\\chapter\\page-${index + 1}.psd`,
})).concat([
  { name: "chap016_023.psd", path: "C:\\chapter\\page-23.psd" },
  { name: "chap016_024.psd", path: "C:\\chapter\\page-24.psd" },
]);
const gapLookup = createPageImageLookup(pagesWithGap);
assert.strictEqual(getImageForPage(pagesWithGap, 23, gapLookup).name, "chap016_023.psd");
assert.strictEqual(getImageForPage(pagesWithGap, 24, gapLookup).name, "chap016_024.psd");

const unnamedPages = [
  { name: "cover.psd" },
  { name: "credits.psd" },
];
const unnamedLookup = createPageImageLookup(unnamedPages);
assert.strictEqual(
  getImageForPage(unnamedPages, 2, unnamedLookup),
  unnamedPages[1],
  "Names without numbers must preserve positional matching"
);

const duplicatePages = [
  { name: "page-001.psd" },
  { name: "page-001-final.psd" },
];
const duplicateLookup = createPageImageLookup(duplicatePages);
assert.strictEqual(
  getImageForPage(duplicatePages, 1, duplicateLookup),
  duplicatePages[0],
  "Duplicate page numbers must preserve positional matching"
);

// A spread named after its pages is the page of each of them
assert.deepStrictEqual(getImageSpreadPages({ name: "02-03.psd" }), [2]);
assert.deepStrictEqual(getImageSpreadPages({ name: "ch4_02-ch4_03.psd" }), [2]);
assert.deepStrictEqual(getImageSpreadPages({ name: "02-03-04.psd" }), [2, 3]);
assert.deepStrictEqual(getImageSpreadPages({ name: "chap016_023.psd" }), []);
assert.deepStrictEqual(getImageSpreadPages({ name: "page-24-final.psd" }), [], "every part must end with a number");
assert.deepStrictEqual(getImageSpreadPages({ name: "12-03.psd" }), [], "a chapter and a page don't follow one another");
const withSpreads = ["01.psd", "02-03.psd", "04-05.psd", "06.psd"].map((name) => ({ name }));
const spreadLookup = createPageImageLookup(withSpreads);
assert.deepStrictEqual(
  [1, 2, 3, 4, 5, 6].map((page) => getImageForPage(withSpreads, page, spreadLookup).name),
  ["01.psd", "02-03.psd", "02-03.psd", "04-05.psd", "04-05.psd", "06.psd"]
);
// A page that has its own file stays that file's
const chapterPages = ["2-1.jpg", "2-2.jpg", "2-3.jpg", "2-4.jpg"].map((name) => ({ name }));
const chapterLookup = createPageImageLookup(chapterPages);
assert.deepStrictEqual(
  [1, 2, 3, 4].map((page) => getImageForPage(chapterPages, page, chapterLookup).name),
  ["2-1.jpg", "2-2.jpg", "2-3.jpg", "2-4.jpg"]
);

console.log("page image mapping tests passed");
