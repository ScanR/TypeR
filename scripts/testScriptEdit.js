// The full setText parse is the reference for edits made through the textarea.
const assert = require("node:assert/strict");
const loadContext = require("./helpers/loadContext");
const styles = [
  { id: "main", prefixes: [] },
  { id: "aside", prefixes: ["(", "AS:"] },
  { id: "sfx", prefixes: ["SFX:"] },
  { id: "other", prefixes: ["AS:"], folder: "other" },
];
const options = {
  styles, currentStyleId: "main", folders: [{ id: "other", name: "Other" }],
  ignoreTags: ["[note]", "(*)"], ignoreLinePrefixes: ["##"],
};
const { reducer, initial } = loadContext({ ...options, images: [{ name: "01.psd", path: "01.psd" }] });
const edit = (state, text, caret) => {
  const full = reducer(state, { type: "setText", text });
  const result = reducer(state, { type: "setText", text, caret });
  assert.deepStrictEqual(result, full, JSON.stringify({ text, caret }));
  return result;
};
let state = reducer(initial, { type: "setText", text: "AS: Bonjour\n// Suite\nPage 2\nFin" });
const replace = (before, after) => {
  const start = state.text.indexOf(before);
  assert.notEqual(start, -1);
  state = edit(state, state.text.replace(before, after), start + after.length);
};
replace("Bonjour", "Bonjour [note] Émilie");
replace("// Suite", "//: Suite 🌱");
assert.equal(state.lines[1].last, true);
replace("AS:", "SFX:");
assert.equal(state.lines[1].style.id, "sfx");
replace("SFX:", "##");
replace("##", "AS:");
replace("Page 2", "Page 3");
replace("Page 3", "Une réplique");
replace("Une réplique", "Page 2");
replace("Fin", "Deux\nTrois");
replace("Deux\nTrois", "Fin");
replace("Fin", "");
replace("\nPage 2\n", "\r\nPage 2\rUne autre ligne");
state = edit(state, "A\nB\nC", 0);
state = edit(state, "Z\nB\nD", 1); // Two edits, only one under the caret
state = edit(state, "Z\nY\nD", 0); // Stale caret
state = edit(state, "Z\nY\nD\n", 6);
state = edit(state, "", 0);

// A style recorded by a paste stops applying on edit and returns on undo.
state = edit(state, "AS: Bonjour\n// Suite", 0);
state = reducer(state, { type: "commitLineBatch", entries: [{ lineIndex: 0, styleId: "sfx" }] });
replace("Bonjour", "Salut");
replace("Salut", "Bonjour");
assert.equal(state.lines[1].style.id, "sfx");

// Switching folders defers its prefix refresh. Typing before that refresh
// must still pick up the new folder on lines outside the edit.
state = reducer(state, { type: "setCurrentStyleId", id: "other" });
replace("Suite", "Encore");
assert.equal(state.lines[0].style.id, "other");

// A temporarily blocked tip still fires on an ordinary edit.
{
  const { initial, reducer } = loadContext(options);
  const blocked = reducer({ ...initial, modalType: "settings" }, { type: "setText", text: "Page 2\nHello" });
  const next = reducer({ ...blocked, modalType: null }, { type: "setText", text: "Page 2\nHello!", caret: 13 });
  assert.equal(next.activeFeatureTip, "pageSync");
}

// A single edit must not parse every row.
{
  let pageReads = 0;
  const { parsePageMarker } = require("./helpers/loadAppModule")()("app_src/pageMarker.js");
  const { initial, reducer } = loadContext(options, {
    "./pageMarker": { parsePageMarker(text) { pageReads++; return parsePageMarker(text); } },
  });
  const text = "Page 1\n" + "AS: Long enough to name the chapter\n".repeat(2000) + "End";
  const before = reducer(initial, { type: "setText", text });
  pageReads = 0;
  const after = reducer(before, { type: "setText", text: text + "!", caret: text.length + 1 });
  assert.equal(after.lines.at(-1).text, "End!");
  assert.equal(before.lines.at(-1).text, "End");
  assert.equal(after.lines[1], before.lines[1]);
  assert.ok(pageReads < 10, "only the edited row and the first lines for tab naming need parsing");
}

// Render only the window in view. Page labels, ignored rows and dialogue
// numbers must use the absolute script index even after scrolling.
{
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const load = require("./helpers/loadAppModule")({
    "./textBlock.scss": {},
    "../../context": {},
    "../../utils": { locale: {} },
    "../../perfDebug": {},
    "../../whatsNewSession": {},
  });
  const { ScriptLines } = load("app_src/components/textBlock/textBlock.jsx", "export { ScriptLines };");
  const { createPageImageLookup } = load("app_src/pageImageMapping.js");
  const { lines, images } = reducer(initial, { type: "setText", text: "Before\nPage 1\n## note\nHello\nAfter" });
  const html = renderToStaticMarkup(React.createElement(ScriptLines, {
    linesRef: { current: null }, lines, images, pageImageLookup: createPageImageLookup(images),
    virtualWindow: { start: 1, end: 4, top: 17, bottom: 17 }, direction: "ltr",
    currentLineIndex: 3, dispatch() {}, renderHighlightedText: text => text,
    findActiveLine: -1, findActiveOrder: -1,
  }));
  assert.deepStrictEqual(Array.from(html.matchAll(/class="text-line-num"[^>]*>([^<]*)</g), m => m[1]), ["01.psd", " ", "1"]);
}

console.log("Incremental script edit tests passed");
