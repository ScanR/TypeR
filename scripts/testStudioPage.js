// In TypeR Studio, the page in front leads the script: the panel goes to the
// line it was at on that page, or to the page's first line
const assert = require("assert");

const load = require("./helpers/loadAppModule")({ "./utils": { csInterface: {} } });
const { imagesOfLines, lineForPage } = load("app_src/studioScript.js");

const image = (name) => ({ name, baseName: name.replace(/\.[^.]+$/, ""), path: "web-file://" + name });
const images = [image("01.psd"), image("02.psd"), image("03.psd")];
const raw = ["Intro", "Page 1", "One A", "One B", "", "Page 2", "Two A", "## note", "Two B", "Page 3", "Page 4", "Four A"];
const lines = raw.map((rawText, rawIndex) => ({ rawText, rawIndex, ignore: /^Page \d+$/.test(rawText) || !rawText || rawText.startsWith("##") }));

// The page of each line: the first page until a heading names another, and a
// heading without a page keeps the page before it
assert.deepStrictEqual(imagesOfLines(lines, images).map((one) => one.name), ["01.psd", "01.psd", "01.psd", "01.psd", "01.psd", "02.psd", "02.psd", "02.psd", "02.psd", "03.psd", "03.psd", "03.psd"]);

const ask = (currentLineIndex, name, kept) => lineForPage({ lines, images, currentLineIndex, path: "web-file://" + name, kept });

// A page seen for the first time: its first line, and the line left is remembered
assert.deepStrictEqual(ask(3, "02.psd", {}), { index: 6, left: { path: "web-file://01.psd", index: 3 } });
// A page come back to: the line it was left at
assert.deepStrictEqual(ask(8, "01.psd", { "web-file://01.psd": 3 }), { index: 3, left: { path: "web-file://02.psd", index: 8 } });
// The current line is already on the page: nothing moves, whichever line it is
assert.deepStrictEqual(ask(8, "02.psd", { "web-file://02.psd": 6 }), { index: null, left: null });
// A line remembered that isn't the page's any more (the script changed): the first line
assert.strictEqual(ask(3, "02.psd", { "web-file://02.psd": 2 }).index, 6);
assert.strictEqual(ask(3, "02.psd", { "web-file://02.psd": 7 }).index, 6, "a line to skip is no line to go to");
// Headings one after the other: the lines are the last page's
assert.strictEqual(ask(0, "03.psd", {}).index, 11);
// Not a page of the script, or no pages at all
assert.deepStrictEqual(ask(3, "09.psd", {}), { index: null, left: null });
assert.deepStrictEqual(lineForPage({ lines, images: [], currentLineIndex: 3, path: "web-file://02.psd", kept: {} }), { index: null, left: null });
// A page with no line of its own
assert.deepStrictEqual(lineForPage({ lines: lines.slice(0, 6), images, currentLineIndex: 2, path: "web-file://02.psd", kept: {} }), { index: null, left: null });
// Found by its name when the path differs
assert.strictEqual(lineForPage({ lines, images, currentLineIndex: 3, path: "/Users/me/chapter/02.PSD", kept: {} }).index, 6);

console.log("studioPage: ok");
