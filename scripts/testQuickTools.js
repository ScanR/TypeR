const assert = require('assert');
const load = require('./helpers/loadAppModule')({ './utils': {} });
const { pieces, reflow, run } = load('app_src/quickTools.jsxinc');
const { harmonizePlan } = load('app_src/harmonize.js');
const { wordScript, importScript } = load('app_src/scriptImport.js');

const parts = (text, letters) => pieces(text, letters).map(([a, b]) => text.slice(a, b));
assert.deepStrictEqual(parts('Un deux\rtrois', false), ['Un', 'deux', 'trois']);
assert.deepStrictEqual(parts('A e\u0301👩‍💻', true), ['A', 'e\u0301', '👩‍💻']);
assert.throws(() => parts('عربي', true), /split/);

const params = { layerText: {
  textKey: 'Un deux',
  textStyleRange: [{ from: 0, to: 3, textStyle: 'plain' }, { from: 3, to: 7, textStyle: 'bold' }],
  paragraphStyleRange: [{ from: 0, to: 7, paragraphStyle: 'center' }],
} };
const changed = reflow(params, 'Un\r\rdeux').layerText;
assert.deepStrictEqual(changed.textStyleRange, [{ from: 0, to: 4, textStyle: 'plain' }, { from: 4, to: 8, textStyle: 'bold' }]);
assert.strictEqual(changed.paragraphStyleRange[0].to, 8);
assert.throws(() => reflow(params, 'Un autre'), /breaks/);
assert.throws(() => run({ isText: () => true, id: () => 1, docId: 2 }, { kind: 'breaks', layerId: 1, docId: 1 }), /changed/);
assert.throws(() => run({ selection: () => null }, { kind: 'clean' }), /selection/);
let duplicate = false;
assert.throws(() => run({
  isText: () => true, id: () => 1, duplicate: () => { duplicate = true; }, point: () => duplicate,
  read: () => ({ layerText: { textKey: duplicate ? 'Un deux' : 'Un deux trois' } }),
}, { kind: 'words' }), /split/, 'Do not discard overset text');
const calls = [];
run({ selection: () => ({}), targets: () => [{ id: 8 }], clean: (v) => calls.push(v), selectAll: (ids) => calls.push(ids) }, { kind: 'clean', black: true });
assert.deepStrictEqual(calls, [0, [8]]);

// Layer ids are local to a document. Measure all the texts, change only the requested ones.
function item(id, pixels, selected) {
  const y = id * 150;
  const px = (value) => ({ _unit: 'pixelsUnit', _value: value });
  const points = [[0, y], [300, y], [300, y + 130], [0, y + 130]].map(([x, y]) => ({ anchor: { horizontal: px(x), vertical: px(y) } }));
  return { id, pixels, selected, resolution: 72, width: 800, font: 'Test', text: 'Hello',
    box: { width: 120, height: 28, xMid: 150, yMid: y + 65 },
    room: { top: y, left: 0, right: 300, bottom: y + 130 },
    path: { pathContents: { pathComponents: [{ subpathListKey: [{ closedSubpath: true, points }] }] } },
  };
}
const pages = [{ items: [item(1, 30), item(2, 30)] }, { items: [item(1, 27, false)] }];
assert.deepStrictEqual(harmonizePlan(pages, true), [[], []]);
assert.deepStrictEqual(harmonizePlan(pages, false), [[], [{ id: 1, pixels: 27, text: 'Hello', font: 'Test', target: 30 }]]);
pages[1].items[0].selected = true;
assert.strictEqual(harmonizePlan(pages, true)[1].length, 1);
delete pages[1].items[0].path;
assert.deepStrictEqual(harmonizePlan(pages, false), [[], []]);

const xml = (localName, childNodes = [], textContent = '') => ({
  localName, childNodes, textContent, namespaceURI: 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  getAttributeNS: () => null, getElementsByTagNameNS: (_, name) => childNodes.filter((node) => node.localName === name),
});
const body = xml('body', [
  xml('p', [xml('r', [xml('rPr', [xml('b')]), xml('t', [], 'Un ')]), xml('r', [xml('t', [], 'deux'), xml('br'), xml('t', [], 'trois')])]),
  xml('p', [xml('r', [xml('t', [], 'Suite')])]),
]);
assert.strictEqual(wordScript(body, true), '**Un** deux\ntrois\nSuite');
assert.strictEqual(wordScript(body, false), 'Un deux\ntrois\nSuite');

// Topcoat hides the native checkbox. Its visible mark must immediately follow it.
{
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const loadUi = require('./helpers/loadAppModule')({
    '../utils': { locale: { studioAllDocuments: 'All ({count})' } },
    '../openInStudio': {},
    'react-dom': { createPortal: (element) => element },
  });
  const { QuickDialog } = loadUi('app_src/components/quickActions.jsx', 'export { QuickDialog };');
  global.document = { body: {} };
  const html = renderToStaticMarkup(React.createElement(QuickDialog, { dialog: { docs: [{}], pages: [] } }));
  delete global.document;
  const boxes = [...html.matchAll(/<input type="checkbox"([^>]*)><span class="topcoat-checkbox__checkmark"[^>]*><\/span>(PSD|JPG|PNG)/g)];
  assert.deepStrictEqual(boxes.map(([, attrs, format]) => [format, attrs.includes('checked')]),
    [['PSD', true], ['JPG', false], ['PNG', false]]);
}

(async () => {
  const actions = [];
  global.window = { cep: { fs: {
    showOpenDialogEx: () => ({ data: ['/chapitre.txt'] }),
    readFile: () => ({ data: '\uFEFFUn\r\nDeux' }),
  } } };
  const ctx = { getState: () => ({ tabs: [] }), dispatch: (action) => actions.push(action) };
  await importScript(ctx);
  assert.strictEqual(actions[0].data.text, 'Un\nDeux');
  window.cep.fs.showOpenDialogEx = () => ({ data: [] });
  await importScript(ctx);
  assert.strictEqual(actions.length, 1);
  console.log('Context command tests passed');
})().catch((error) => { console.error(error); process.exitCode = 1; });
