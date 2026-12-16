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
const layout = require('./helpers/loadAppModule')()('app_src/uiLayout.js').normalizeUiLayout(null);
const component = require('./helpers/loadAppModule')({
  react: { ...React, memo: fn => fn, useRef: current => ({ current }), useEffect: fn => effects.push(fn) },
  './main.scss': stub,
  '../../utils': { readStorage: () => 600, resizeTextArea() {} },
  '../../context': { useContext: () => ({ state: { uiLayout: layout } }) },
  '../../panelParts': { usePartHosts: () => ({}) },
  '../modal/modal': 'modal', '../textBlock/textBlock': 'text', '../tabBar/tabBar': 'tabs',
  '../previewBlock/previewBlock': 'preview', '../stylesBlock/stylesBlock': 'styles',
  '../footer/footer': 'footer', '../../pasteOnClick': 'paste',
})('app_src/components/main/main.jsx').default;
const body = component();
const [preview, , styles] = body.props.children[2];
const top = preview.props.children[0];
const bottom = styles.props.children[1];
assert.deepStrictEqual(top.props.style, { minHeight: 130 });
body.ref.current = { style: {} };
top.ref.current = { style: {}, offsetHeight: 155 };
bottom.ref.current = { style: {}, offsetHeight: 70 };
global.document = { documentElement: { clientHeight: 670 } };
global.window = { addEventListener() {}, removeEventListener() {} };
let resize;
global.ResizeObserver = class {
  constructor(callback) { resize = callback; }
  observe(element) { assert.strictEqual(element, top.ref.current); }
  disconnect() {}
};
const cleanup = effects[0]();
assert.deepStrictEqual(top.ref.current.style, { minHeight: '130px' });
assert.strictEqual(bottom.ref.current.style.height, '415px');
top.ref.current.offsetHeight = 130;
resize();
assert.strictEqual(bottom.ref.current.style.height, '440px');
cleanup();
delete global.ResizeObserver;
delete global.window;
delete global.document;
console.log('Preview grows with tips and releases the space on dismissal');
