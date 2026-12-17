const assert = require('assert');
const stub = {};
const load = require('./helpers/loadAppModule')({
  './main.scss': stub,
  react: { memo: (fn) => fn, useRef: () => ({}), useEffect: () => {}, Fragment: 'Fragment', createElement: () => null },
  '../../utils': { readStorage: () => undefined, writeToStorage: () => {}, resizeTextArea: () => {} },
  '../../context': { useContext: () => ({}) },
  '../modal/modal': stub,
  '../textBlock/textBlock': stub,
  '../tabBar/tabBar': stub,
  '../previewBlock/previewBlock': stub,
  '../stylesBlock/stylesBlock': stub,
  '../footer/footer': stub,
  '../../pasteOnClick': stub,
});
const { resolveBottomHeight } = load('app_src/components/main/main.jsx');

assert.strictEqual(resolveBottomHeight(200, 500, 400), 200);
assert.strictEqual(resolveBottomHeight(10, 500, 400), 70);
assert.strictEqual(resolveBottomHeight(900, undefined, 400), 400);
// A stored height from a taller window must be clamped on startup and resize.
assert.strictEqual(resolveBottomHeight(undefined, 900, 400), 400);
assert.strictEqual(resolveBottomHeight(undefined, 20, 400), 70);
assert.strictEqual(resolveBottomHeight(undefined, undefined, 400), 70);
assert.strictEqual(resolveBottomHeight(undefined, 'garbage', 400), 70);
console.log('Main layout height tests passed');

// A two-line performance tip adds an extra row above the navigation arrows.
// The initial render and the resize handler must both allow the preview to
// grow, and the styles block must give back the extra room while it is open.
const React = require('react');
const effects = [];
let saved;
const layout = require('./helpers/loadAppModule')()('app_src/uiLayout.js').normalizeUiLayout(null);
const component = require('./helpers/loadAppModule')({
  react: { ...React, memo: fn => fn, useRef: current => ({ current }), useLayoutEffect: fn => effects.push(fn), useEffect() {} },
  './main.scss': stub,
  '../../utils': { readStorage: () => 600, resizeTextArea() {} },
  '../../context': { useContext: () => ({ state: { uiLayout: layout }, dispatch: action => { saved = action.layout; } }) },
  '../../panelParts': { usePartHosts: () => ({}) },
  '../modal/modal': 'modal', '../textBlock/textBlock': 'text', '../tabBar/tabBar': 'tabs',
  '../previewBlock/previewBlock': 'preview', '../stylesBlock/stylesBlock': 'styles',
  '../footer/footer': 'footer', '../../pasteOnClick': 'paste',
})('app_src/components/main/main.jsx').default;
const body = component();
const [preview, , styles] = body.props.children[2].props.children;
const top = preview.props.children[0];
const bottom = styles.props.children[1];
assert.deepStrictEqual(top.props.style, { minHeight: 130 });
body.ref.current = { clientHeight: 670, style: {}, classList: { add() {}, remove() {} } };
const actions = { rowGap: '5px' };
let tip = { offsetHeight: 42, offsetTop: 34, parentElement: actions };
top.ref.current = {
  style: {},
  querySelector: selector => selector === '.preview-top' ? actions : tip,
  get offsetHeight() { return parseInt(this.style.minHeight, 10); },
};
bottom.ref.current = { style: {}, offsetHeight: 70 };
global.document = { documentElement: { clientHeight: 670 } };
let onResize;
global.window = { innerHeight: 670, addEventListener(name, callback) { if (name === "resize") onResize = callback; }, removeEventListener() {}, getComputedStyle: node => node };
let resize;
global.ResizeObserver = class {
  constructor(callback) { resize = callback; }
  observe(element) { assert.ok(element === top.ref.current || element === actions); }
  disconnect() {}
};
const cleanup = effects[0]();
assert.strictEqual(top.ref.current.style.minHeight, '177px');
assert.strictEqual(bottom.ref.current.style.height, '393px');
// Legacy CEP implements gap with margins. A narrower panel wraps to three lines.
delete actions.rowGap;
tip = { offsetHeight: 56, offsetTop: 34, parentElement: actions, marginBottom: '5px' };
resize([{ target: actions }]);
assert.strictEqual(top.ref.current.style.minHeight, '191px');
preview.props.children[1].props.onMouseDown({ pageY: 191, preventDefault() {} });
body.props.onMouseMove({ pageY: 211, preventDefault() {} });
body.props.onMouseUp();
assert.strictEqual(top.ref.current.style.minHeight, '211px');
assert.strictEqual(saved.sizes.previewHeight, 150);
tip = null;
resize([{ target: actions }]);
assert.strictEqual(top.ref.current.style.minHeight, '150px');
assert.strictEqual(bottom.ref.current.style.height, '420px');
// A 150% viewport still reserves space for the footer in layout pixels.
body.ref.current.clientHeight = 450;
global.window.innerHeight = 675;
onResize();
assert.strictEqual(body.ref.current.style.height, undefined);
assert.strictEqual(bottom.ref.current.style.height, '220px');
preview.props.children[1].props.onMouseDown({ pageY: 150, preventDefault() {} });
body.props.onMouseMove({ pageY: 180, preventDefault() {} });
body.props.onMouseUp();
assert.strictEqual(saved.sizes.previewHeight, 150);
cleanup();
delete global.ResizeObserver;
delete global.window;
delete global.document;
console.log('Preview grows with tips and releases the space on dismissal');
