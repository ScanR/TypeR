// Closing script tabs: one, the others, or all of them. The panel always
// keeps one tab to write in, so the last tab closed leaves an empty one.
const assert = require("assert");
const loadContext = require("./helpers/loadContext");

const { reducer, initial } = loadContext({});
const add = (state, id, text) => reducer(state, { type: "addTab", id, data: { text } });

let state = add(add(add(initial, "a", "Hello"), "b", "World"), "c", "");
assert.strictEqual(state.tabs.length, 4);
assert.strictEqual(state.currentTabId, "c");

// Close Other Tabs keeps the one clicked and opens it
let others = reducer(state, { type: "closeTabs", keepId: "a" });
assert.deepStrictEqual(others.tabs.map((tab) => tab.id), ["a"]);
assert.strictEqual(others.currentTabId, "a");
assert.strictEqual(others.text, "Hello");

// Close All Tabs leaves one empty tab, with nothing of the old scripts
let all = reducer(state, { type: "closeTabs", keepId: null });
assert.strictEqual(all.tabs.length, 1);
assert.ok(!["a", "b", "c"].includes(all.currentTabId));
assert.strictEqual(all.tabs[0].id, all.currentTabId);
assert.strictEqual(all.text, "");
assert.deepStrictEqual(all.images, []);
assert.strictEqual(all.currentLineIndex, 0);
assert.strictEqual(all.tabs[0].text, "");

// Closing the last tab empties it the same way
let last = reducer(others, { type: "deleteTab", id: "a" });
assert.strictEqual(last.tabs.length, 1);
assert.notStrictEqual(last.currentTabId, "a");
assert.strictEqual(last.text, "");

// A tab that isn't there changes nothing
assert.strictEqual(reducer(state, { type: "deleteTab", id: "nope" }).tabs.length, 4);

// Closing one of several still opens its neighbour
let one = reducer(reducer(state, { type: "switchTab", id: "a" }), { type: "deleteTab", id: "a" });
assert.strictEqual(one.tabs.length, 3);
assert.strictEqual(one.currentTabId, "b");
assert.strictEqual(one.text, "World");

console.log("tab close tests passed");
