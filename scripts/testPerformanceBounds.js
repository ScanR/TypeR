// Regression guards for host call counts, incremental history snapshots,
// Smart Paste cache stability / auto-resize search bounds, and long-script
// panel hot paths.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.resolve(__dirname, "..");
const createLoader = require("./helpers/loadAppModule");
const load = createLoader();
const createUxpLoader = (overrides = {}) => createLoader({ uxp: {}, ...overrides });

/* ---------------- 1. O(1) clean layer lookup (UXP + CEP) ---------------- */

{
  let batchPlayCalls = 0;
  let domReads = 0;
  const mockPs = {
    action: {
      batchPlay(commands) {
        batchPlayCalls++;
        return commands.map((cmd) => {
          if (cmd._obj === "get") {
            const prop = cmd._target[0]._property;
            const ref = cmd._target[1];
            if (ref && ref._name === "TypeR Clean") {
              if (prop === "layerKind") return { layerKind: 1 };
              if (prop === "itemIndex") return { itemIndex: 180 };
              if (prop === "layerID") return { layerID: 999 };
              if (prop === "parentLayerID") return { parentLayerID: -1 };
            }
            if (prop === "group") return { group: false };
            if (prop === "itemIndex") return { itemIndex: 50 };
            return {};
          }
          return {};
        });
      },
    },
    app: {
      documents: [{ id: 1 }],
      activeDocument: {
        id: 1,
        get layers() {
          domReads++;
          throw new Error("DOM doc.layers must not be scanned when TypeR Clean is found by name");
        },
      },
    },
    core: { executeAsModal: async (fn) => fn({ hostControl: { suspendHistory: async () => 1, resumeHistory: async () => {} } }) },
    constants: { LayerKind: {} },
  };
  const port = createUxpLoader({ photoshop: mockPs })("uxp-src/host/photoshop.js");
  port._internals._raiseNewTextLayer();
  assert.strictEqual(domReads, 0, "UXP _raiseNewTextLayer must not scan doc.layers");
  assert.ok(batchPlayCalls <= 2, "UXP _raiseNewTextLayer should take <= 2 batchPlay calls, got " + batchPlayCalls);
}

{
  // Absent TypeR Clean: Photoshop returns error on _name lookup -> 0 DOM reads, 1 batchPlay
  let batchPlayCalls = 0;
  let domReads = 0;
  const mockPs = {
    action: {
      batchPlay(commands) {
        batchPlayCalls++;
        return commands.map((cmd) => {
          const prop = cmd._target && cmd._target[0] && cmd._target[0]._property;
          const ref = cmd._target && cmd._target[1];
          if (ref && ref._name === "TypeR Clean") return { _obj: "error", message: "Not found" };
          if (prop === "group") return { group: false };
          if (prop === "itemIndex") return { itemIndex: 50 };
          return {};
        });
      },
    },
    app: {
      documents: [{ id: 1 }],
      activeDocument: {
        id: 1,
        get layers() {
          domReads++;
          throw new Error("DOM doc.layers must not be scanned when TypeR Clean does not exist");
        },
      },
    },
    core: {},
    constants: { LayerKind: {} },
  };
  const port = createUxpLoader({ photoshop: mockPs })("uxp-src/host/photoshop.js");
  port._internals._raiseNewTextLayer();
  assert.strictEqual(domReads, 0, "UXP _raiseNewTextLayer must not scan doc.layers when TypeR Clean is absent");
  assert.strictEqual(batchPlayCalls, 1, "UXP _raiseNewTextLayer without clean layer should take 1 batchPlay");
}

/* ---------------- 2. Incremental history snapshots (UXP + CEP) ---------------- */

{
  let elementReads = 0;
  const rawStates = Array.from({ length: 60 }, (_, i) => ({ id: 100 + i, name: "Step " + i }));
  let activeState = rawStates[59];
  const makeProxyStates = () =>
    new Proxy(rawStates, {
      get(target, prop) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) elementReads++;
        return target[prop];
      },
    });
  const mockPs = {
    action: { batchPlay: () => [{}] },
    app: {
      documents: [{ id: 7 }],
      activeDocument: {
        id: 7,
        get activeHistoryState() {
          return activeState;
        },
        get historyStates() {
          return makeProxyStates();
        },
      },
    },
    core: {},
    constants: { LayerKind: {} },
  };
  const uxpLoader = createUxpLoader({ photoshop: mockPs });
  const smart = uxpLoader("uxp-src/host/smartPaste.js");

  // Initial snapshot reads all 60
  elementReads = 0;
  const snap1 = smart.getHistorySnapshotObj();
  assert.strictEqual(snap1.states.length, 60);
  assert.strictEqual(elementReads, 60);

  // Unchanged with known: 0 reads
  elementReads = 0;
  const snapSame = smart.getHistorySnapshotObj({ known: { documentId: 7, current: snap1.current, count: snap1.count } });
  assert.strictEqual(snapSame.unchanged, true);
  assert.strictEqual(elementReads, 0, "UXP unchanged history must read 0 elements");

  // Forward push (+1 state): <= 3 reads
  rawStates.push({ id: 160, name: "Magic Wand" });
  activeState = rawStates[60];
  elementReads = 0;
  const snapPush = smart.getHistorySnapshotObj();
  assert.deepStrictEqual(snapPush.states, rawStates.map((s) => s.id));
  assert.ok(elementReads <= 3, "UXP forward history push must read <= 3 elements, got " + elementReads);

  // Undo (same count, active moved back): <= 2 reads
  activeState = rawStates[58];
  elementReads = 0;
  const snapUndo = smart.getHistorySnapshotObj();
  assert.strictEqual(snapUndo.current, 158);
  assert.deepStrictEqual(snapUndo.states, rawStates.map((s) => s.id));
  assert.ok(elementReads <= 2, "UXP undo must read <= 2 elements, got " + elementReads);

  // Ring-buffer eviction at capacity (drop oldest, push newest -> same count): <= 4 reads
  rawStates.shift();
  rawStates.push({ id: 161, name: "TypeR Paste" });
  activeState = rawStates[rawStates.length - 1];
  elementReads = 0;
  const snapEvict = smart.getHistorySnapshotObj();
  assert.deepStrictEqual(snapEvict.states, rawStates.map((s) => s.id));
  assert.ok(elementReads <= 4, "UXP ring-buffer shift must read <= 4 elements, got " + elementReads);
}

{
  // CEP host.js incremental history + panel snapshot call-count guard
  let actionGets = 0;
  let domLayerReads = 0;
  const rawStates = Array.from({ length: 60 }, (_, i) => ({ id: 200 + i, name: "Step " + i }));
  let activeIdx = 59;

  class ActionReference {
    constructor() { this.ops = []; }
    putProperty(cls, prop) { this.ops.push({ type: "prop", cls, prop }); }
    putEnumerated(cls, enumType, val) { this.ops.push({ type: "enum", cls, enumType, val }); }
    putIndex(cls, index) { this.ops.push({ type: "index", cls, index }); }
    putName(cls, name) { this.ops.push({ type: "name", cls, name }); }
    putIdentifier(cls, id) { this.ops.push({ type: "id", cls, id }); }
  }
  class ActionDescriptor {
    constructor(map = {}) { this.map = map; }
    hasKey(k) { return Object.prototype.hasOwnProperty.call(this.map, k); }
    getInteger(k) { return this.map[k]; }
    getDouble(k) { return this.map[k]; }
    getUnitDoubleValue(k) { return this.map[k]; }
    getString(k) { return this.map[k]; }
    getBoolean(k) { return this.map[k]; }
    getObjectValue(k) { return this.map[k]; }
    getList(k) { return this.map[k]; }
    putReference() {}
    putObject() {}
    putEnumerated() {}
    putUnitDouble() {}
    putDouble() {}
    putInteger() {}
    putBoolean() {}
    putString() {}
  }
  class ActionList {
    constructor(items = []) { this.items = items; this.count = items.length; }
    getReference(i) { return this.items[i]; }
    getObjectValue(i) { return this.items[i]; }
  }
  const idMap = new Map();
  let nextId = 1000;
  const stringIDToTypeID = (s) => {
    if (!idMap.has(s)) idMap.set(s, nextId++);
    return idMap.get(s);
  };
  const charIDToTypeID = (c) =>
    ((c.charCodeAt(0) << 24) | (c.charCodeAt(1) << 16) | (c.charCodeAt(2) << 8) | c.charCodeAt(3)) >>> 0;
  const makeBoundsDesc = (l, t, r, b) => new ActionDescriptor({
    [charIDToTypeID("Left")]: l,
    [charIDToTypeID("Top ")]: t,
    [charIDToTypeID("Rght")]: r,
    [charIDToTypeID("Btom")]: b,
  });

  const doc = {
    id: 42,
    resolution: 72,
    width: 1200,
    height: 1800,
    get layers() {
      domLayerReads++;
      throw new Error("CEP must not scan doc.layers when TypeR Clean is absent");
    },
    get historyStates() { return rawStates; },
    activeLayer: { id: 10 },
  };
  const box = vm.createContext({
    app: { activeDocument: doc, documents: [doc], preferences: { rulerUnits: "px", typeUnits: "px" } },
    activeDocument: doc,
    documents: [doc],
    ActionReference,
    ActionDescriptor,
    ActionList,
    DialogModes: { NO: 3 },
    LayerKind: { NORMAL: 1, TEXT: 3 },
    Units: { PIXELS: "px" },
    TypeUnits: { PIXELS: "px" },
    stringIDToTypeID,
    charIDToTypeID,
    typeIDToStringID: () => "",
    typeIDToCharID: () => "",
    jamJSON: { stringify: JSON.stringify, parse: JSON.parse },
    jamText: {
      getLayerText: () => ({
        layerText: {
          textKey: "Hello",
          antiAlias: "antiAliasSmooth",
          textShape: [{ textType: "box", orientation: "horizontal", bounds: { top: 0, left: 0, bottom: 80, right: 200 } }],
          textStyleRange: [{ from: 0, to: 5, textStyle: { fontPostScriptName: "ArialMT", size: 24 } }],
          paragraphStyleRange: [{ from: 0, to: 5, paragraphStyle: { alignment: "center" } }],
        },
        typeUnit: "pixelsUnit",
      }),
      setLayerText: () => {},
      toLayerTextObject: (x) => x,
    },
    jamEngine: { jsonPlay: () => {} },
    executeAction: () => new ActionDescriptor({}),
    executeActionGet: (ref) => {
      actionGets++;
      const targetOp = ref.ops[ref.ops.length - 1];
      const propOp = ref.ops.find((o) => o.type === "prop");
      const prop = propOp ? propOp.prop : null;
      if (targetOp && targetOp.cls === stringIDToTypeID("historyState")) {
        const idx = targetOp.type === "index" ? targetOp.index - 1 : activeIdx;
        const st = rawStates[idx];
        return new ActionDescriptor({
          [stringIDToTypeID("ID")]: st.id,
          [stringIDToTypeID("itemIndex")]: idx + 1,
          [charIDToTypeID("Nm  ")]: st.name,
        });
      }
      if (targetOp && targetOp.cls === charIDToTypeID("Dcmn")) {
        if (prop === stringIDToTypeID("targetLayers")) {
          return new ActionDescriptor({ [stringIDToTypeID("targetLayers")]: new ActionList([{ getIndex: () => 0 }]) });
        }
        return new ActionDescriptor({});
      }
      if (targetOp && targetOp.cls === charIDToTypeID("Lyr ")) {
        if (targetOp.type === "name") throw new Error("Layer not found");
        return new ActionDescriptor({
          [stringIDToTypeID("group")]: false,
          [stringIDToTypeID("layerKind")]: 3,
          [stringIDToTypeID("layerID")]: 10,
          [stringIDToTypeID("itemIndex")]: 5,
          [stringIDToTypeID("bounds")]: makeBoundsDesc(10, 10, 210, 90),
          [stringIDToTypeID("boundsNoEffects")]: makeBoundsDesc(10, 10, 210, 90),
        });
      }
      return new ActionDescriptor({});
    },
  });
  vm.runInContext(fs.readFileSync(path.join(root, "app_src/host.js"), "utf8"), box);

  // CEP _cleanLayerAbove: 0 DOM reads
  assert.strictEqual(box._cleanLayerAbove(), false);
  assert.strictEqual(domLayerReads, 0, "CEP _cleanLayerAbove must not scan doc.layers when TypeR Clean is absent");

  // CEP incremental history
  actionGets = 0;
  const s1 = JSON.parse(box.getHistorySnapshot({}));
  assert.strictEqual(s1.states.length, 60);

  rawStates.push({ id: 260, name: "Magic Wand" });
  activeIdx = 60;
  actionGets = 0;
  const sPush = JSON.parse(box.getHistorySnapshot({ known: { documentId: 42, current: 259, count: 60 } }));
  assert.deepStrictEqual(sPush.states, rawStates.map((s) => s.id));
  assert.ok(actionGets <= 4, "CEP forward history push must use <= 4 executeActionGet calls, got " + actionGets);

  activeIdx = 58;
  actionGets = 0;
  const sUndo = JSON.parse(box.getHistorySnapshot({ known: { documentId: 42, current: 260, count: 61 } }));
  assert.strictEqual(sUndo.current, 258);
  assert.deepStrictEqual(sUndo.states, rawStates.map((s) => s.id));
  assert.ok(actionGets <= 3, "CEP undo must use <= 3 executeActionGet calls, got " + actionGets);

  rawStates.shift();
  rawStates.push({ id: 261, name: "TypeR Paste" });
  activeIdx = rawStates.length - 1;
  actionGets = 0;
  const sEvict = JSON.parse(box.getHistorySnapshot({ known: { documentId: 42, current: 258, count: 61 } }));
  assert.deepStrictEqual(sEvict.states, rawStates.map((s) => s.id));
  assert.ok(actionGets <= 5, "CEP ring-buffer eviction must use <= 5 executeActionGet calls, got " + actionGets);

  // CEP getTypeRPanelSnapshot call-count bounds
  actionGets = 0;
  const panelChanged = JSON.parse(box.getTypeRPanelSnapshot({}));
  assert.strictEqual(panelChanged.layers.length, 1);
  assert.ok(actionGets <= 8, "CEP panel snapshot (changed) must use <= 8 executeActionGet calls, got " + actionGets);

  actionGets = 0;
  const panelUnchanged = JSON.parse(box.getTypeRPanelSnapshot({ signature: panelChanged.activeLayer.signature }));
  assert.strictEqual(panelUnchanged.activeLayer.unchanged, true);
  assert.ok(actionGets <= 5, "CEP panel snapshot (unchanged) must use <= 5 executeActionGet calls, got " + actionGets);
}

/* ---------------- 3. Smart Paste cache stability (no 32k cliff) ---------------- */

{
  const { compileGraph } = load("app_src/oneClick/textGraph.js");
  const { rememberMetric, cachedMetric, clearMetricCache } = load("app_src/oneClick/measureSpec.js");

  clearMetricCache();
  const baseStyle = {
    textProps: {
      layerText: {
        antiAlias: "antiAliasSmooth",
        textStyleRange: [{ from: 0, to: 1, textStyle: { fontPostScriptName: "ArialMT", size: 24, autoLeading: true } }],
        paragraphStyleRange: [{ from: 0, to: 1, paragraphStyle: { alignment: "center" } }],
      },
      typeUnit: "pixelsUnit",
    },
  };
  const firstGraph = compileGraph({ text: "hello world test", style: baseStyle }, { dpi: 72 });
  const helloEdge = firstGraph.variants[0].edges.find((e) => e.text === "hello");
  assert.ok(helloEdge, "expected hello edge");
  const metric = { left: -1, right: 1, top: -0.7, bottom: 0.2 };
  rememberMetric(helloEdge.key, metric);

  // Generate > 35,000 unique candidate edges across 500 distinct bubbles
  let totalEdges = 0;
  for (let i = 0; i < 500; i++) {
    const words = [];
    for (let w = 0; w < 12; w++) words.push("w" + i + "_" + w);
    const g = compileGraph({ text: words.join(" "), style: baseStyle }, { dpi: 72 });
    totalEdges += g.variants[0].edges.length;
  }
  assert.ok(totalEdges > 35000, "test must exceed old 32,768 identityMap limit, generated " + totalEdges);

  const afterGraph = compileGraph({ text: "hello again friend", style: baseStyle }, { dpi: 72 });
  const helloAfter = afterGraph.variants[0].edges.find((e) => e.text === "hello");
  assert.strictEqual(helloAfter.key, helloEdge.key, "edge key must stay deterministic past 35k compiled edges");
  assert.deepStrictEqual(cachedMetric(helloAfter.key), metric, "sharedCache must not be invalidated past 35k compiled edges");
}

const runAsyncChecks = async () => {
  /* ---------------- 3b. UXP setActiveLayerText call-count bound ---------------- */
  let point = false;
  const nextEdges = [];
  let selection = {};
  const actions = [];
  let batchPlayCalls = 0;
  const mockPs = {
    action: {
      batchPlay(commands) {
        batchPlayCalls++;
        actions.push(...commands);
        return commands.map((cmd) => {
          if (cmd._obj === "get") {
            const prop = cmd._target[0]._property;
            if (prop === "selection") return selection;
            if (prop === "layerKind") return { layerKind: 3 };
            if (prop === "resolution") return { resolution: { _unit: "densityUnit", _value: 72 } };
            if (prop === "width") return { width: { _unit: "pixelsUnit", _value: 1200 } };
            if (prop === "height") return { height: { _unit: "pixelsUnit", _value: 1800 } };
            if (prop === "targetLayersIDs") return { targetLayersIDs: [{ _ref: "layer", _id: 10 }] };
            if (prop === "bounds") {
              const [right, bottom] = nextEdges.shift() || [300, 180];
              return {
                bounds: {
                  left: { _unit: "pixelsUnit", _value: 100 },
                  top: { _unit: "pixelsUnit", _value: 100 },
                  right: { _unit: "pixelsUnit", _value: right },
                  bottom: { _unit: "pixelsUnit", _value: bottom },
                },
              };
            }
            if (prop === "textKey") {
              return {
                textKey: {
                  _obj: "textLayer",
                  textKey: "Old text",
                  antiAlias: { _enum: "antiAliasType", _value: "antiAliasSmooth" },
                  textShape: [{ _obj: "textShape", char: { _enum: "char", _value: point ? "paint" : "box" }, orientation: { _enum: "orientation", _value: "horizontal" }, bounds: { _obj: "rectangle", top: 0, left: 0, bottom: 80, right: 200 } }],
                  textStyleRange: [{ _obj: "textStyleRange", from: 0, to: 8, textStyle: { _obj: "textStyle", fontPostScriptName: "ArialMT", size: { _unit: "pixelsUnit", _value: 24 } } }],
                  paragraphStyleRange: [{ _obj: "paragraphStyleRange", from: 0, to: 8, paragraphStyle: { _obj: "paragraphStyle", alignment: { _enum: "alignmentType", _value: "center" } } }],
                },
              };
            }
          }
          return {};
        });
      },
    },
    app: { documents: [{ id: 1 }], activeDocument: { id: 1 } },
    core: { executeAsModal: async (fn) => fn({ hostControl: { suspendHistory: async () => 1, resumeHistory: async () => {} } }) },
    constants: { LayerKind: {} },
  };
  const port = createUxpLoader({ photoshop: mockPs })("uxp-src/host/photoshop.js");
  const style = {
    textProps: {
      layerText: {
        antiAlias: "antiAliasSmooth",
        textStyleRange: [{ from: 0, to: 1, textStyle: { fontPostScriptName: "ArialMT", size: 22 } }],
        paragraphStyleRange: [{ from: 0, to: 1, paragraphStyle: { alignment: "center" } }],
      },
      typeUnit: "pixelsUnit",
    },
  };
  const res = await port.methods.setActiveLayerText({ text: "New dialogue line", style });
  assert.strictEqual(res, "");
  assert.ok(batchPlayCalls <= 6, "UXP setActiveLayerText should take <= 6 batchPlay calls, got " + batchPlayCalls);

  // A size change from 24 to 27 predicts 90 px of ink for the 80 px original.
  // A wrapped line must still trigger the second fit when the prediction misses.
  const larger = JSON.parse(JSON.stringify(style));
  larger.textProps.layerText.textStyleRange[0].textStyle.size = 27;
  for (const height of [90, 114]) {
    actions.length = 0;
    nextEdges.push([300, 180], [300, 100 + height]);
    assert.strictEqual(await port.methods.setActiveLayerText({ style: larger }), "");
    const sets = actions.filter((cmd) => cmd._obj === "set");
    assert.strictEqual(sets.length, height === 90 ? 1 : 2);
    assert.strictEqual(sets[sets.length - 1].to.textShape[0].bounds.bottom, height + 29);
  }

  point = true;
  for (const text of [undefined, "A long replacement\nwith a hard break"]) {
    actions.length = 0;
    const saved = { ...style, textType: "point", textProps: {
      ...style.textProps, layerText: { ...style.textProps.layerText, textShape: [{ textType: "box" }] },
    } };
    assert.strictEqual(await port.methods.setActiveLayerText({ text, style: saved }), "");
    const writes = actions.filter((action) => action._obj !== "get");
    assert.deepStrictEqual(writes.map((action) => action._obj), ["set"], "point text needs just one layout");
    assert.strictEqual(writes[0].to.textShape, undefined, "a stored frame cannot replace the point layer");
    if (text) assert.strictEqual(writes[0].to.textKey, text.replace("\n", "\r"));
    assert.strictEqual(actions.filter((cmd) => cmd._target[0]._property === "textKey").length, 1);
  }

  // Switching between odd and even ink bounds must not accumulate half-pixel moves.
  for (const sign of [1, -1]) {
    actions.length = 0;
    const odd = [303, 185], even = [300, 180];
    nextEdges.push(...(sign === 1 ? [odd, even] : [even, odd]));
    assert.strictEqual(await port.methods.setActiveLayerText({ style: { ...style, textType: "point" } }), "");
    const moves = actions.filter((cmd) => cmd._obj === "move");
    assert.strictEqual(moves.length, 1);
    assert.strictEqual(moves[0].to.horizontal._value, sign * 2);
    assert.strictEqual(moves[0].to.vertical._value, sign * 3);
  }

  selection = { solid: true, selection: { left: 20, top: 20, right: 180, bottom: 160 } };
  actions.length = 0;
  assert.deepStrictEqual(JSON.parse(await port.methods.alignCapture()).bubbles, []);
  assert.strictEqual(actions.length, 1, "a solid rectangle needs no temporary work path");
  assert.strictEqual(await port.methods.alignTextLayerToSelection({}), "");
  assert(!actions.some((cmd) => ["duplicate", "contract", "expand"].includes(cmd._obj)));
  selection = {};
  actions.length = 0;
  const hint = { documentId: 1, layerId: 10, x: 200, y: 140.5, tolerance: 1 };
  const still = JSON.parse(await port.methods.alignCapture(hint));
  assert.strictEqual(still.texts[0].id, 10);
  assert(actions.every((cmd) => cmd._obj === "get"), "an unchanged paste needs no wand");

  // A failed contraction must roll back before the channel-based paste starts.
  const commits = [];
  let disposed = 0;
  const oval = { left: 20, top: 20, right: 100, bottom: 80 };
  selection = { selection: oval };
  const pixels = Uint8Array.from({ length: 80 * 60 }, (_, i) =>
    ((i % 80 + 0.5 - 40) / 40) ** 2 + ((Math.floor(i / 80) + 0.5 - 30) / 30) ** 2 <= 1 ? 255 : 0);
  mockPs.imaging = { getSelection: async () => ({
    sourceBounds: oval,
    imageData: { width: 80, height: 60, getData: async () => pixels, dispose: () => disposed++ },
  }) };
  mockPs.core.executeAsModal = async (fn) => fn({ hostControl: {
    suspendHistory: async () => 1,
    resumeHistory: async (id, commit) => commits.push(commit),
  } });
  actions.length = 0;
  assert.strictEqual(JSON.parse(await port.methods.alignCapture()).bubbles[0].ellipse, true);
  assert(actions.every((cmd) => cmd._obj === "get"), "an ellipse capture needs no work path");
  assert.strictEqual(commits.length, 0);
  // The mock returns the unmodified selection, an invalid contraction.
  assert.strictEqual(await port.methods.createTextLayerInSelection({ style, text: "OK" }, true), "");
  assert.deepStrictEqual(commits, [false, true]);
  assert.strictEqual(disposed, 2);
  assert.strictEqual(actions.filter((cmd) => cmd._obj === "duplicate").length, 1);
  assert.strictEqual(actions.filter((cmd) => cmd._obj === "make").length, 1);
};

/* ---------------- 4. Panel long-script hot paths ---------------- */

{
  const { applyAutoTabNames } = load("app_src/tabNames.js");
  const { parsePageMarker } = load("app_src/pageMarker.js");
  global.window = global.window || {
    CSInterface: function () {
      this.getSystemPath = () => "";
      this.evalScript = () => {};
      this.addEventListener = () => {};
      this.removeEventListener = () => {};
      this.initResourceBundle = () => ({});
      this.getHostEnvironment = () => ({ appUILocale: "en_US", appVersion: "25.0" });
    },
    SystemPath: { USER_DATA: "userData", EXTENSION: "extension" },
    cep: {
      util: { openURLInDefaultBrowser: () => {} },
      fs: { readFile: () => ({ err: 1 }), writeFile: () => ({ err: 0 }), makedir: () => ({ err: 0 }) },
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const utilsLoader = createLoader({
    "./lib/CSInterface": {},
    "./config": { __esModule: true, default: { languages: { auto: "Auto", en_US: "English" }, appVersion: "3.0.0" } },
    "./storageIO": { readJsonStorage: () => ({ ok: true, data: {} }), writeJsonStorage: () => ({ ok: true }), flushStorageWrite: () => {}, retryStorageSave: () => {}, deleteStorageFile: () => {}, backupStorage: () => {} },
    "./profiles": { getActiveProfileStoragePath: () => "/tmp/typer_test_storage" },
  });
  const { parseMarkdownRuns } = utilsLoader("app_src/utils.js");

  // Long script tab naming
  const body = Array.from({ length: 1000 }, (_, i) => (i === 2 ? "First real dialogue line here." : "Line " + i)).join("\n");
  const tabs = Array.from({ length: 5 }, (_, t) => ({ id: "t" + t, name: "Tab " + (t + 1), autoName: true, text: body, images: [] }));
  const prefixes = Array.from({ length: 150 }, (_, i) => "P" + i + ":");
  const named = applyAutoTabNames(tabs, { label: "Tab", ignorePrefixes: ["//NOTE:"], stylePrefixes: prefixes });
  assert.strictEqual(named[0].name, "First real dialogue…");
  assert.strictEqual(named[1].name, "First real dialogue… (2)");

  // parseMarkdownRuns parity on fast path + edge cases
  const plain = parseMarkdownRuns("Plain manga dialogue line");
  assert.strictEqual(plain.text, "Plain manga dialogue line");
  assert.strictEqual(plain.hasFormatting, false);
  assert.deepStrictEqual(plain.runs, [{ text: "Plain manga dialogue line", bold: false, italic: false }]);

  const escaped = parseMarkdownRuns("\\**hello* and ***both*** and *unclosed");
  assert.strictEqual(escaped.text, "*hello and both and *unclosed");
  assert.strictEqual(escaped.hasFormatting, true);
  assert.ok(escaped.runs.some((r) => r.text === "hello" && r.italic && !r.bold));
  assert.ok(escaped.runs.some((r) => r.text === "both" && r.bold && r.italic));

  // parsePageMarker fast path
  assert.strictEqual(parsePageMarker("Page 12"), 12);
  assert.strictEqual(parsePageMarker("## **Page 4** - Intro"), 4);
  assert.strictEqual(parsePageMarker("[Page 7]"), 7);
  assert.strictEqual(parsePageMarker("Turn the page now"), null);
  assert.strictEqual(parsePageMarker("Short"), null);
}

runAsyncChecks()
  .then(() => {
    console.log("performance bounds regression tests passed");
    process.exit(0);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
