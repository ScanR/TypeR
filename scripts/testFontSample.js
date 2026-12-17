const assert = require("assert");
const load = require("./helpers/loadAppModule")();
const { normalizeUiLayout, previewSize } = load("app_src/uiLayout.js");
const { sampleMetrics } = load("app_src/components/fontSample.jsx");

const defaults = normalizeUiLayout({ sizes: { uiScale: 110 } });
assert.deepStrictEqual(defaults.fontPreviews, { picker: 16, styles: 14, normalize: true });
const custom = normalizeUiLayout({ fontPreviews: { picker: 100, styles: "9", normalize: false } });
assert.deepStrictEqual(custom.fontPreviews, { picker: 36, styles: 12, normalize: false });
assert.deepStrictEqual(normalizeUiLayout(JSON.parse(JSON.stringify(custom))), custom);
assert.strictEqual(previewSize("finder", null), 32);
assert.strictEqual(previewSize("finder", 8), 16);
assert.strictEqual(previewSize("finder", 100), 72);
assert.strictEqual(previewSize("finder", "55"), 55);

const measure = (height, extent = height, baseline = 35) => sampleMetrics({
  measureText: text => ({
    actualBoundingBoxAscent: text === "HIO" ? height : extent,
    actualBoundingBoxDescent: 0,
    fontBoundingBoxAscent: baseline * 2,
    fontBoundingBoxDescent: 0,
  }),
}, "100px Test");
assert.strictEqual(measure(0), null);
assert.strictEqual(measure(48).scale * 48, measure(90).scale * 90);
assert.strictEqual(measure(10).scale, 2);
assert.strictEqual(measure(200).scale, 0.5);
assert.strictEqual(measure(50, 135).scale, 1);
assert.strictEqual(measure(72, 80, 50).shift, -0.1);

// Width-only TextMetrics on older CEP.
const pixels = new Uint8ClampedArray(512 * 300 * 4);
pixels[128 * 512 * 4 + 3] = 255;
pixels[199 * 512 * 4 + 3] = 255;
const legacy = sampleMetrics({
  measureText: () => ({}), clearRect() {}, fillText() {}, getImageData: () => ({ data: pixels }),
}, "100px Test");
assert.deepStrictEqual(legacy, { scale: 1, shift: 0 });
console.log("Font preview sizes and optical normalization passed");

// Studio rewrites local() rules in a microtask. Loading before it runs
// rejects the promise even though the row later displays the right face.
(async () => {
  let rewritten = false;
  let loads = 0;
  let result;
  const doc = {
    fonts: { load: async () => {
      loads++;
      if (!rewritten) throw new Error("local face unavailable");
      return [{}];
    } },
    createElement: () => ({ getContext: () => ({
      measureText: () => ({ actualBoundingBoxAscent: 48, actualBoundingBoxDescent: 0 }),
    }) }),
  };
  let cleanup;
  const react = {
    createElement() {},
    useState: () => [null, value => { result = value; }],
    useRef: () => ({ current: { ownerDocument: doc } }),
    useEffect: effect => { cleanup = effect(); },
  };
  const sample = require("./helpers/loadAppModule")({ react })("app_src/components/fontSample.jsx").default;
  const props = { family: "Test", size: 20, normalize: true };
  Promise.resolve().then(() => { rewritten = true; });
  sample(props);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepStrictEqual(result, { family: "Test", scale: 1.5, shift: 0 });
  sample({ ...props, family: "Stale" });
  cleanup();
  sample({ ...props, normalize: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(loads, 1);
  assert.strictEqual(result.family, "Test");
})().catch(error => { console.error(error); process.exitCode = 1; });
