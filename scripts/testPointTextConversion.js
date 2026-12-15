// Point text conversion in both hosts (issue #221: every paste stayed
// paragraph text on Photoshop 28). Photoshop is mocked: a conversion it
// refuses and one it accepts without doing anything must both lead to the
// next way, and a text that stays a box must get its frame fitted.
const assert = require("assert");
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const root = path.resolve(__dirname, "..");

/* ------------------------- CEP: app_src/host.js ------------------------- */

const hostSource = fs.readFileSync(path.join(root, "app_src/host.js"), "utf8");

// dom / action: "works", "ignored" (no error, no change) or "throws"
const makeCepHost = (dom, action) => {
  const layer = { shape: "box" };
  const calls = [];
  const textItem = {};
  Object.defineProperty(textItem, "kind", {
    set(value) {
      calls.push("dom");
      if (dom === "throws") throw new Error("DOM refused");
      if (dom === "works") layer.shape = value === "POINT" ? "point" : "box";
    },
  });
  const doc = { activeLayer: { textItem } };
  class ActionReference {
    putProperty() {}
    putEnumerated() {}
  }
  class ActionDescriptor {
    putReference() {}
    putEnumerated(key, type, value) {
      this.value = value;
    }
  }
  const box = vm.createContext({
    app: { activeDocument: doc, documents: [doc] },
    documents: [doc],
    jamJSON: JSON,
    stringIDToTypeID: (id) => id,
    TextType: { POINTTEXT: "POINT", PARAGRAPHTEXT: "PARAGRAPH" },
    DialogModes: { NO: 0 },
    ActionReference,
    ActionDescriptor,
    executeAction: (id, descriptor) => {
      calls.push("action");
      if (action === "throws") throw new Error("Action refused");
      if (action === "works") layer.shape = descriptor.value === box.charID.Point ? "point" : "box";
    },
    executeActionGet: () => ({
      getObjectValue: () => ({
        getList: () => ({
          getObjectValue: () => ({ getEnumerationValue: () => (layer.shape === "point" ? box.charID.Point : "box") }),
        }),
      }),
    }),
  });
  vm.runInContext(hostSource, box);
  return { box, layer, calls };
};

{
  const { box, layer, calls } = makeCepHost("works", "works");
  assert.strictEqual(box._changeToPointText(), true);
  assert.strictEqual(layer.shape, "point");
  assert.deepStrictEqual(calls, ["dom"], "A conversion that worked is not played twice");
}
for (const dom of ["ignored", "throws"]) {
  const { box, layer, calls } = makeCepHost(dom, "works");
  assert.strictEqual(box._changeToPointText(), true, "The action must take over a DOM setter that " + dom);
  assert.strictEqual(layer.shape, "point");
  assert.deepStrictEqual(calls, ["dom", "action"]);
}
for (const action of ["ignored", "throws"]) {
  const { box, layer, calls } = makeCepHost("ignored", action);
  assert.strictEqual(box._changeToPointText(), false, "A text that stays a box must be reported, never thrown");
  assert.strictEqual(layer.shape, "box");
  assert.deepStrictEqual(calls, ["dom", "action"]);
}
{
  // A layer that cannot be read is not taken for a converted one
  const { box, calls } = makeCepHost("works", "works");
  box.executeActionGet = () => {
    throw new Error("No text layer");
  };
  assert.strictEqual(box._changeToPointText(), false);
  assert.deepStrictEqual(calls, ["dom", "action"]);
}

// The classic paste: point text has no frame to fit, a text left as a box has
const pasteWith = (dom, action, point) => {
  const { box } = makeCepHost(dom, action);
  const fitted = [];
  Object.assign(box, {
    _checkSelection: () => ({ width: 200, height: 100 }),
    _calculateSelectionDimensions: () => ({ width: 200, height: 100 }),
    _punctuationOnlyBoxDimensions: (dimensions) => dimensions,
    _createAndSetLayerText: () => {},
    _getCurrentTextLayerBounds: () => ({ width: 150, height: 40 }),
    _resizeTextBoxToContent: (width) => fitted.push(width),
    _positionLayerWithinSelection: () => {},
    _autoCenterEnabled: () => false,
  });
  box._hostState.createTextLayerInSelection = { data: {}, point, padding: 0, result: "x" };
  box._createTextLayerInSelection();
  assert.strictEqual(box._hostState.createTextLayerInSelection.result, "");
  return fitted;
};
assert.deepStrictEqual(pasteWith("works", "works", true), [], "Point text must not get a frame");
assert.deepStrictEqual(pasteWith("ignored", "works", true), [], "Point text made by the action must not get a frame");
assert.deepStrictEqual(pasteWith("ignored", "ignored", true), [200], "A text left as a box must get its frame fitted");
assert.deepStrictEqual(pasteWith("throws", "throws", true), [200], "A refused conversion must not stop the paste");
assert.deepStrictEqual(pasteWith("works", "works", false), [200], "Paragraph text keeps its fitted frame");

// ExtendScript: ES3 only, and never && with || in one expression
for (const name of ["_pointTextByDom", "_pointTextByAction", "_convertUntil", "_changeToPointText"]) {
  const text = makeCepHost("works", "works").box[name].toString();
  assert(!/=>|\blet\s|\bconst\s|`|\.\.\./.test(text), name + " uses ES6 syntax");
  assert(!(/&&/.test(text) && /\|\|/.test(text)), name + " mixes && and ||");
}

// Smart Paste gives each text its own type (the style it is pasted with,
// else the setting): the commit converts each one accordingly
{
  const { box } = makeCepHost("works", "works");
  const placed = [];
  box._smartPlaceText = (session, pointText) => { placed.push([session.name, pointText]); return placed.length; };
  const run = (data) => {
    placed.length = 0;
    box._hostState.smartCommit = { data, layerIds: [], error: null };
    box._smartPasteCommitRun();
    assert.strictEqual(box._hostState.smartCommit.error, null);
    return placed.slice();
  };
  const plan = {};
  assert.deepStrictEqual(run({ pointText: false, sessions: [{ name: "a", plan, pointText: true }, { name: "b", plan, pointText: false }, { name: "c", plan }] }),
    [["a", true], ["b", false], ["c", false]]);
  assert.deepStrictEqual(run({ pointText: true, sessions: [{ name: "a", plan, pointText: false }, { name: "b", plan }] }),
    [["a", false], ["b", true]], "a session without a type has the request's");
}
{
  const smartPasteHost = fs.readFileSync(path.join(root, "uxp-src/host/smartPaste.js"), "utf8");
  assert(/placeText\(session, session\.pointText === undefined \? !!prepared\.pointText : !!session\.pointText, resolution\)/.test(smartPasteHost),
    "UXP: the commit places each text with its own type");
  assert(/\} else \{\s*host\._changeToPointText\(\);/.test(smartPasteHost), "UXP: a point text goes through the checked conversion");
}

/* ------------------- UXP: uxp-src/host/photoshop.js ------------------- */

// set: what Photoshop does with each value of the textType enumeration:
// "works", "ignored" (no error, no change) or "error" (an error descriptor)
const makeUxpHost = (set) => {
  const layer = { shape: "box" };
  const calls = [];
  const batchPlay = (commands) => commands.map((command) => {
    if (command._obj === "get") {
      const shape = { _obj: "textShape", char: { _enum: "char", _value: layer.shape === "point" ? "paint" : "box" } };
      return { textKey: { _obj: "textLayer", textShape: [shape] } };
    }
    if (command._obj === "set" && command._target[0]._property === "textType") {
      const value = command.to._value;
      calls.push(value);
      const mode = set[value] || "ignored";
      if (mode === "error") return { _obj: "error", result: -1, message: "Refused" };
      if (mode === "works") layer.shape = value === "box" ? "box" : "point";
    }
    return {};
  });
  const filename = path.join(root, "uxp-src/host/photoshop.js");
  const stubs = {
    photoshop: { action: { batchPlay }, app: {}, core: {}, constants: { LayerKind: {} } },
    uxp: { storage: { localFileSystem: {} } },
  };
  const mod = { exports: {} };
  const localRequire = (name) => stubs[name] || require(path.resolve(path.dirname(filename), name));
  new Function("require", "module", "exports", fs.readFileSync(filename, "utf8"))(localRequire, mod, mod.exports);
  return { port: mod.exports._internals, layer, calls };
};

{
  const { port, layer, calls } = makeUxpHost({ point: "works", paint: "works" });
  assert.strictEqual(port._changeToPointText(), true);
  assert.strictEqual(layer.shape, "point");
  assert.deepStrictEqual(calls, ["point"], "A conversion that worked is not played twice");
}
for (const first of ["ignored", "error"]) {
  const { port, layer, calls } = makeUxpHost({ point: first, paint: "works" });
  assert.strictEqual(port._changeToPointText(), true, "The second name must take over a conversion that is " + first);
  assert.strictEqual(layer.shape, "point");
  assert.deepStrictEqual(calls, ["point", "paint"]);
}
for (const second of ["ignored", "error"]) {
  const { port, layer, calls } = makeUxpHost({ point: "ignored", paint: second });
  assert.strictEqual(port._changeToPointText(), false, "A text that stays a box must be reported, never thrown");
  assert.strictEqual(layer.shape, "box");
  assert.deepStrictEqual(calls, ["point", "paint"]);
}
{
  // Back to a box: one command, as before
  const { port, layer, calls } = makeUxpHost({ point: "works", box: "works" });
  port._changeToPointText();
  port._changeToBoxText();
  assert.strictEqual(layer.shape, "box");
  assert.deepStrictEqual(calls, ["point", "box"]);
}

console.log("Point text conversion tests passed");
