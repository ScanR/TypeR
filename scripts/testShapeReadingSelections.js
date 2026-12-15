// Reported: with "paste on click" on, learning a text shape from the star
// (click, Ctrl+click or Alt+click) pasted the next lines of the script. The
// readings select layers, convert a copy and scan bubbles with the Magic Wand,
// and Photoshop reports those like selections of the user's: they count as
// actions that change the selection, which paste on click ignores.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.resolve(__dirname, "..");
const source = fs.readFileSync(path.join(root, "app_src/utils.js"), "utf8").replace(/\r\n/g, "\n");
const slice = (from, to) => {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert(start >= 0 && end > start, from);
  return source.slice(start, end);
};
const code = [
  slice("let hostActionsPending = 0;", "// Loads the updated host script"),
  slice("const getActiveLayerRenderedText = ", "// onModeReset"),
].join("\n");

const pending = [];
const box = vm.createContext({
  Date, setTimeout, clearTimeout, JSON,
  notePanelActivity: () => {},
  safeJsonParse: (raw, fallback = {}) => { try { return JSON.parse(raw); } catch (error) { return fallback; } },
  csInterface: { evalScript: (script, callback) => pending.push({ script, callback }) },
});
vm.runInContext(code + "\nthis.api = { msSinceHostAction, isHostActionPending, getActiveLayerRenderedText, getAllLayersRenderedTexts, scanTextShapeRTraining };", box);
const { api } = box;

const load = require("./helpers/loadAppModule")({
  "./utils": { addPhotoshopEventListener: () => () => {}, csInterface: {}, msSinceHostAction: api.msSinceHostAction, safeJsonParse: JSON.parse },
  "./context": { useContext: () => ({}) },
  "./smartPasteClient": { isSmartPasteSettling: () => false, isClassicFallbackSettling: () => false },
  "./shortcutCommands": {},
});
const { shouldPasteOnClick, canQueueClick } = load("app_src/pasteOnClick.jsx");
const state = { pasteOnClick: true, multiBubbleMode: false, smartPaste: true, currentLine: { text: "Next line" } };
const wand = { source: "wand", x: 10, y: 10 };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  await wait(5);
  assert(api.msSinceHostAction() > 400, "nothing has run yet");
  assert.strictEqual(shouldPasteOnClick(state, wand, api.msSinceHostAction()), true, "a click of the user's pastes");

  const readings = [
    ["getRenderedTextLines()", () => api.getActiveLayerRenderedText(() => {}), '{"text":"a"}'],
    ['getAllRenderedTextLines({"scanBubbles":true})', () => api.getAllLayersRenderedTexts(true, () => {}), '{"entries":[]}'],
    ['getAllRenderedTextLines({"scanBubbles":false})', () => api.getAllLayersRenderedTexts(false, () => {}), '{"entries":[]}'],
    ['scanTextShapeRTraining("")', () => api.scanTextShapeRTraining("", () => {}), '{"entries":[]}'],
  ];
  for (const [script, run, answer] of readings) {
    run();
    const call = pending.shift();
    assert.strictEqual(call.script, script);
    // UXP reports the selections while the reading runs
    assert.strictEqual(api.msSinceHostAction(), 0, script + " changes the selection");
    assert.strictEqual(shouldPasteOnClick(state, wand, api.msSinceHostAction()), false, script + ": no paste while it runs");
    assert.strictEqual(canQueueClick(state, wand, api.msSinceHostAction()), false, script + ": no smart paste queued while it runs");
    call.callback(answer);
    assert.strictEqual(api.isHostActionPending(), false);
    // CEP reports them a little after the reading has returned
    assert(api.msSinceHostAction() < 400);
    assert.strictEqual(shouldPasteOnClick(state, wand, api.msSinceHostAction()), false, script + ": no paste right after it");
    assert.strictEqual(canQueueClick(state, wand, api.msSinceHostAction()), false, script + ": no smart paste queued right after it");
  }
  await wait(450);
  assert.strictEqual(shouldPasteOnClick(state, wand, api.msSinceHostAction()), true, "paste on click is back after the reading");
  console.log("Shape reading selection tests passed");
})().catch((error) => { console.error(error); process.exit(1); });
