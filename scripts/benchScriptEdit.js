// node scripts/benchScriptEdit.js
// Measure reducer and mirror bookkeeping for typing in the script. The fake
// mirror excludes browser layout/paint, React and the Photoshop bridge.
const { performance } = require("node:perf_hooks");
const loadContext = require("./helpers/loadContext");
const { measureRows, sameRowHeights } = require("./helpers/loadAppModule")()("app_src/components/textBlock/rowLayout.js");

const mirror = {
  clientWidth: 350,
  getBoundingClientRect: () => ({ width: 350 }),
  children: [],
  appendChild(node) { this.children.push(node); },
  removeChild() { this.children.pop(); },
  ownerDocument: {
    createElement() { return { ownerDocument: this }; },
    defaultView: {
      getComputedStyle: (node) => {
        const text = node.textContent || "";
        const rows = text.includes("\n") ? 64 : Math.max(1, Math.ceil(text.length / 45));
        return { height: 17 * rows + "px" };
      },
    },
  },
};

const median = (samples) => samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)];
const run = (count, styleCount) => {
  const styles = Array.from({ length: styleCount }, (_, i) => ({ id: "s" + i, prefixes: ["S" + i + ":"] }));
  const { initial, reducer, writes } = loadContext({ styles, currentStyleId: "s0", ignoreTags: ["[note]"] });
  const lines = Array.from({ length: count }, (_, i) => {
    if (i % 20 === 0) return "Page " + (i / 20 + 1);
    const prefix = i % 5 === 0 ? "//" : i % 3 === 0 ? "S" + (i % styleCount) + ":" : "";
    return prefix + " Tu te souviens de la promesse " + i + " ?";
  });
  const target = Math.floor(count / 2) + 1;
  const start = lines.slice(0, target + 1).join("\n").length;
  const script = lines.join("\n");
  const actionsForRound = (round) => Array.from({ length: 64 }, (_, i) => {
    const insert = String.fromCharCode(97 + round).repeat(i + 1);
    const text = script.slice(0, start) + insert + script.slice(start);
    text.indexOf("\r"); // Flatten input strings outside the timer.
    return { type: "setText", text, caret: start + insert.length };
  });
  let state = reducer(initial, { type: "setText", text: script });
  const measure = (previous) => measureRows(mirror, state.lines.map((line) => line.rawText), previous);
  let layout = measure(null);
  const reduceTimes = [], layoutTimes = [], totals = [];
  for (let round = 0; round < 12; round++) {
    const actions = actionsForRound(round);
    let reduceTime = 0, layoutTime = 0;
    for (const action of actions) {
      const t0 = performance.now();
      state = reducer(state, action);
      const t1 = performance.now();
      const next = measure(layout);
      sameRowHeights(layout, next);
      layout = next;
      const t2 = performance.now();
      reduceTime += t1 - t0;
      layoutTime += t2 - t1;
      writes.length = 0;
    }
    if (round >= 5) {
      totals.push((reduceTime + layoutTime) / actions.length);
      reduceTimes.push(reduceTime / actions.length);
      layoutTimes.push(layoutTime / actions.length);
    }
  }
  console.log(count, styleCount, median(reduceTimes).toFixed(4), median(layoutTimes).toFixed(4), median(totals).toFixed(4));
};
console.log("lines styles reducer_ms mirror_ms combined_ms (median per edit)");
for (const count of [200, 1000, 5000, 10000]) run(count, 20);
run(1000, 500);
