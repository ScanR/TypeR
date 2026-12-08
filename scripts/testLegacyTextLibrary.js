// Reported: "program error" when pasting or applying some styles in the Legacy
// panel. Photoshop 2026 reports some RGB text colors as unit floats (redFloat,
// greenFloat, blueFloat): a style copied from such a layer kept them, and the
// Legacy host wrote them back as a color without a class, which Photoshop
// refuses. The Legacy text library reads and writes them as 0-255 RGB, like
// the UXP one. The real library runs here, with Photoshop's ids simulated.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.resolve(__dirname, "..");
const ids = new Map();
const names = new Map();
const typeId = (name) => { if (!ids.has(name)) { ids.set(name, ids.size + 1000); names.set(ids.get(name), name); } return ids.get(name); };
const box = vm.createContext({ DialogModes: { ERROR: 1, NO: 0, ALL: 2 }, app: { charIDToTypeID: typeId, stringIDToTypeID: typeId, typeIDToStringID: (id) => names.get(id) || "", typeIDToCharID: () => "" } });
for (const file of ["jamEngine", "jamHelpers", "jamText"]) {
  vm.runInContext(fs.readFileSync(path.join(root, "app_src/lib/jam", file + ".jsxinc"), "utf8").replace(/^﻿/, ""), box, { filename: file });
}
const { jamText } = box;
const plain = (value) => JSON.parse(JSON.stringify(value));
const write = (textStyle) => plain(jamText.toLayerTextObject({ typeUnit: "pixelsUnit", layerText: { textStyleRange: [{ from: 0, to: 1, textStyle }] } }))[1][1]
  .textStyleRange[1][0][1][1].textStyle[1][1];
const rgb = (red, green, blue) => ["<object>", ["RGBColor", { red: ["<double>", red], green: ["<double>", green], blue: ["<double>", blue] }]];

// A style saved with float components (also out of bounds) is written as RGB
const written = write({ size: 20, color: { redFloat: 1, greenFloat: 0.5, blueFloat: -0.001 }, strokeColor: { redFloat: 1.2, greenFloat: 0, blueFloat: "x" } });
assert.deepStrictEqual(written.color, rgb(255, 127.5, 0));
assert.deepStrictEqual(written.strokeColor, rgb(255, 0, 0));
// The colors TypeR always wrote are untouched
assert.deepStrictEqual(write({ color: { red: 12, green: 34, blue: 56 } }).color, rgb(12, 34, 56));
assert.strictEqual(write({ color: { cyan: 1, magenta: 2, yellowColor: 3, black: 4 } }).color[1][0], "CMYKColorClass");
assert.strictEqual(write({ color: { gray: 50 } }).color[1][0], "grayscale");
// A color of no known class is left out instead of being written without one
for (const broken of [{}, { red: 1 }, { foo: 1 }]) {
  const style = write({ size: 20, color: broken });
  assert(!("color" in style), "left out: " + JSON.stringify(broken));
  assert.deepStrictEqual(style.size, ["<unitDouble>", ["pixelsUnit", 20]]);
}

// A cleared option (All Caps or an alignment turned off in the style editor
// is stored as null) is no value: it is left out, not written as an empty
// enumeration
const cleared = write({ size: 20, fontCaps: null, underline: undefined, color: null, syntheticBold: false });
assert.deepStrictEqual(Object.keys(cleared).sort(), ["size", "syntheticBold"]);
assert.deepStrictEqual(write({ fontCaps: "allCaps" }).fontCaps, ["<enumerated>", ["fontCaps", "allCaps"]]);
const paragraph = plain(jamText.toLayerTextObject({ layerText: { paragraphStyleRange: [{ from: 0, to: 1, paragraphStyle: { alignment: null, hyphenate: true } }] } }))[1][1]
  .paragraphStyleRange[1][0][1][1].paragraphStyle[1][1];
assert.deepStrictEqual(Object.keys(paragraph), ["hyphenate"]);

// Read from a layer, float components become RGB: the style the panel saves
// from it has the usual keys (the style editor showed such a color black)
// (built in the library's own realm: it tells arrays by their constructor)
const inRealm = (value) => vm.runInContext("(" + JSON.stringify(value) + ")", box);
const read = jamText.fromLayerTextObject(inRealm(["<object>", ["textLayer", {
  textKey: ["<string>", "x"],
  textStyleRange: ["<list>", [["<object>", ["textStyleRange", {
    from: ["<integer>", 0], to: ["<integer>", 1],
    textStyle: ["<object>", ["textStyle", {
      size: ["<unitDouble>", ["pixelsUnit", 20]],
      color: ["<object>", ["RGBColor", { redFloat: ["<double>", 1], greenFloat: ["<double>", 0.5], blueFloat: ["<double>", 0] }]],
      strokeColor: rgb(1, 2, 3),
    }]],
  }]]]],
}]]));
const readStyle = plain(read.layerText.textStyleRange[0].textStyle);
assert.strictEqual(readStyle.size, 20);
assert.deepStrictEqual(readStyle.color, { red: 255, green: 127.5, blue: 0 });
assert.deepStrictEqual(readStyle.strokeColor, { red: 1, green: 2, blue: 3 });

// Both hosts leave an unknown color out
const uxpJamText = fs.readFileSync(path.join(root, "uxp-src/host/jamText.js"), "utf8");
assert(/if \(typed\._obj === undefined\) typed = undefined;/.test(uxpJamText));

console.log("Legacy text library tests passed (float colors, unknown colors, cleared options)");
