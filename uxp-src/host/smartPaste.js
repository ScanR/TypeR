// Smart paste in the UXP host: the shared engine (app_src/oneClick) runs
// here, next to Photoshop, so pixels and paths never cross the WebView.
//   capture  - selection bounds, the local pixels and selection mask
//              (Imaging), the work path of the selection (rolled back)
//   measure  - hidden text layers at 64 px, atlases read as vector outlines
//   commit   - cleanup fill, text layers, stroke: one history state
// The panel calls smartPaste(request) and gets a JSON string back; any
// refusal answers { ok: false, code, message } and the panel falls back to
// the classic paste.

const ps = require("photoshop");
const photoshop = require("./photoshop");
const { prepareSmartPaste } = require("../../app_src/oneClick/smartPaste");
const { needsHyphenationPatterns, registerHyphenationPatterns } = require("../../app_src/oneClick/hyphenation");
const { fillFromMask, fillFromHistograms, triggerClick, leakClick, captureSource } = require("../../app_src/oneClick/bubblePlan");
const openBubble = require("../../app_src/oneClick/openBubble");
const { box: boxOfPolygon } = require("../../app_src/oneClick/geometry");
const { resolveTypeRFontVariant } = require("../../app_src/fontVariantResolver.jsxinc");

const host = photoshop._internals;
const { play, playMany, get, getMany, modal, suspendHistory, jamText, PhotoshopError } = host;

const TARGET_LAYER = { _ref: "layer", _enum: "ordinal", _value: "targetEnum" };
const TARGET_DOCUMENT = { _ref: "document", _enum: "ordinal", _value: "targetEnum" };
const SELECTION = { _ref: "channel", _property: "selection" };
const px = (value) => ({ _unit: "pixelsUnit", _value: value });
const unitValue = (value) => (value !== null && typeof value === "object" && "_value" in value ? value._value : value);
const CLEAN_LAYER_NAME = "TypeR Clean";
const HISTORY_NAME = "TyperTools Smart Paste";

const clone = (value) => JSON.parse(JSON.stringify(value));
// True once the panel has a paste to follow in the history: a smart paste
// committed here, or a history reading it asked for (it records a classic
// paste between two of them). Until then no history move is reported.
let historyTracked = false;
const hasTrackedHistory = () => historyTracked;

const toUint8 = (data) => (data instanceof Uint8Array ? data : new Uint8Array(data));

// Fast zero-allocation fill histogram directly from flat RGB/Grayscale pixel
// and selection mask buffers (avoids hundreds of thousands of [x,y] and
// {red,green,blue} heap allocations per bubble in fillFromMask).
function fillFromFlatBuffers(selectionBounds, mask, pixels, pixelBounds, components) {
  const sw = selectionBounds.right - selectionBounds.left;
  const sh = selectionBounds.bottom - selectionBounds.top;
  const pw = pixelBounds.right - pixelBounds.left;
  const ph = pixelBounds.bottom - pixelBounds.top;
  if (!(sw > 0 && sh > 0 && pw > 0 && ph > 0 && components >= 1)) return null;
  if (pixels.length !== pw * ph * components) return null;
  if (mask && mask.length !== sw * sh) return null;
  const dx = selectionBounds.left - pixelBounds.left;
  const dy = selectionBounds.top - pixelBounds.top;
  if (dx < 0 || dy < 0 || dx + sw > pw || dy + sh > ph) return null;
  // Stride large bubbles (keeps >= ~16,000 samples, exact same 90% solid white/black decision)
  const stride = sw * sh > 40000 ? Math.max(2, Math.floor(Math.sqrt((sw * sh) / 16000))) : 1;
  const h0 = new Uint32Array(256);
  const h1 = new Uint32Array(256);
  const h2 = new Uint32Array(256);
  let total = 0;
  for (let y = 0; y < sh; y += stride) {
    const mRow = y * sw;
    const pRow = (dy + y) * pw + dx;
    for (let x = 0; x < sw; x += stride) {
      if (mask && mask[mRow + x] < 128) continue;
      const at = (pRow + x) * components;
      const r = pixels[at];
      h0[r]++;
      if (components === 1) {
        h1[r]++;
        h2[r]++;
      } else {
        h1[pixels[at + 1]]++;
        h2[pixels[at + 2]]++;
      }
      total++;
    }
  }
  if (total < 24 && stride > 1) {
    // Fallback to stride 1 if sparse selection yielded too few samples
    h0.fill(0); h1.fill(0); h2.fill(0); total = 0;
    for (let y = 0; y < sh; y++) {
      const mRow = y * sw;
      const pRow = (dy + y) * pw + dx;
      for (let x = 0; x < sw; x++) {
        if (mask && mask[mRow + x] < 128) continue;
        const at = (pRow + x) * components;
        const r = pixels[at];
        h0[r]++;
        if (components === 1) { h1[r]++; h2[r]++; }
        else { h1[pixels[at + 1]]++; h2[pixels[at + 2]]++; }
        total++;
      }
    }
  }
  return fillFromHistograms([h0, h1, h2], total);
}

const hasDocument = () => {
  try {
    return ps.app.documents.length > 0;
  } catch (error) {
    return false;
  }
};

const documentPixels = (doc) => {
  const toPixels = (value) => (typeof value === "number" ? value : unitValue(value));
  return { width: toPixels(doc.width), height: toPixels(doc.height), resolution: doc.resolution };
};

const boxOf = (descriptor) => {
  if (!descriptor) return null;
  const box = {
    left: Number(unitValue(descriptor.left)),
    top: Number(unitValue(descriptor.top)),
    right: Number(unitValue(descriptor.right)),
    bottom: Number(unitValue(descriptor.bottom)),
  };
  return [box.left, box.top, box.right, box.bottom].every(isFinite) ? box : null;
};

/* ======================== capture ======================== */

async function captureSelection(trigger, wants, modalContext) {
  if (!hasDocument()) throw Object.assign(new Error("No document"), { code: "doc" });
  if (trigger && trigger.documentKey && trigger.documentKey !== photoshop.methods.getTypeRDocumentKey()) throw Object.assign(new Error("Document changed"), { code: "doc" });
  const doc = ps.app.activeDocument;
  const selectionDescriptor = get([{ _property: "selection" }, TARGET_DOCUMENT]).selection;
  const raw = boxOf(selectionDescriptor);
  if (!raw || raw.right - raw.left < 8 || raw.bottom - raw.top < 8) throw Object.assign(new Error("No selection"), { code: "noSelection" });
  const page = documentPixels(doc);
  const selectionBounds = {
    left: Math.max(0, Math.floor(raw.left)),
    top: Math.max(0, Math.floor(raw.top)),
    right: Math.min(page.width, Math.ceil(raw.right)),
    bottom: Math.min(page.height, Math.ceil(raw.bottom)),
  };
  const sw = selectionBounds.right - selectionBounds.left;
  const sh = selectionBounds.bottom - selectionBounds.top;
  const margin = wants.autoClean ? Math.max(24, Math.ceil(Math.min(sw, sh) * 0.04)) : 0;
  const crop = {
    left: Math.max(0, selectionBounds.left - margin),
    top: Math.max(0, selectionBounds.top - margin),
    right: Math.min(page.width, selectionBounds.right + margin),
    bottom: Math.min(page.height, selectionBounds.bottom + margin),
  };
  // A leaking wand click takes the open-bubble route below: no full-page read
  const leakPoint = trigger.source !== "rectangle" && trigger.source !== "lasso" && openBubble.isPageLeak(selectionBounds, page.width, page.height)
    ? leakClick(trigger, page.resolution)
    : null;
  const leakingClick = !!leakPoint;
  let pixels = null;
  let components = 0;
  let pixelBounds = null;
  let mask = null;
  let rawPath = null;
  let activeTextSize = null;
  let activeTextUnit = null;
  const runCapture = async (context) => {
    // Local pixels and the selection mask: the fill and the cleanup checks
    if (ps.imaging && ps.imaging.getPixels && !leakingClick) {
      let pixelResult = null;
      let maskResult = null;
      try {
        pixelResult = await ps.imaging.getPixels({ documentID: doc.id, sourceBounds: crop, componentSize: 8, colorSpace: "RGB" });
        pixels = toUint8(await pixelResult.imageData.getData({ chunky: true }));
        components = pixelResult.imageData.components;
        pixelBounds = pixelResult.sourceBounds || crop;
        if (trigger.source !== "rectangle") {
          maskResult = await ps.imaging.getSelection({ documentID: doc.id, sourceBounds: selectionBounds });
          mask = toUint8(await maskResult.imageData.getData({ chunky: true }));
        }
        if (pixelResult.level || (maskResult && maskResult.level && maskResult.level !== 0)) pixels = null;
      } catch (imagingError) {
        pixels = null;
        mask = null;
      } finally {
        if (pixelResult) pixelResult.imageData.dispose();
        if (maskResult) maskResult.imageData.dispose();
      }
    }
    if (wants.keepSize) {
      const keepReplies = getMany([
        [{ _property: "layerKind" }, TARGET_LAYER],
        [{ _property: "textKey" }, TARGET_LAYER],
      ]);
      const kind = keepReplies[0] && keepReplies[0]._obj !== "error" ? keepReplies[0].layerKind : undefined;
      const textKey = keepReplies[1] && keepReplies[1]._obj !== "error" ? keepReplies[1].textKey : null;
      if (kind !== undefined ? kind === 3 : !!textKey) {
        if (textKey) {
          try {
            const parsed = jamText.fromLayerTextObject(textKey);
            const firstRange = parsed && parsed.layerText && parsed.layerText.textStyleRange && parsed.layerText.textStyleRange[0];
            const style = firstRange && firstRange.textStyle;
            if (style && typeof style.size === "number") activeTextSize = style.size;
            if (parsed && parsed.typeUnit) activeTextUnit = parsed.typeUnit;
          } catch (e) {}
        }
        if (!(activeTextSize > 0)) activeTextSize = host._getTextLayerSize();
        if (!activeTextUnit) activeTextUnit = host._getTextLayerUnit();
      }
    }
    if (trigger.source === "rectangle" || leakingClick) return;
    // The selection's outline as a work path, read and rolled back: the
    // document (and any unsaved work path) is left untouched
    await suspendHistory(context, "TypeR Read Bubble", () => {
      const replies = ps.action.batchPlay([
        { _obj: "make", _target: [{ _ref: "path" }], from: SELECTION, tolerance: px(2), _options: { dialogOptions: "silent" } },
        { _obj: "get", _target: [{ _ref: "path", _property: "workPath" }], _options: { dialogOptions: "silent" } },
      ], { synchronousExecution: true, immediateRedraw: false });
      if (!replies || replies.length !== 2 || replies.some((reply) => reply && reply._obj === "error")) {
        throw Object.assign(new Error("Photoshop did not return the selection outline"), { code: "shape" });
      }
      rawPath = replies[1];
    }, { rollback: true });
  };
  if (modalContext) await runCapture(modalContext);
  else await modal("TypeR Read Bubble", runCapture);
  let sample = null;
  if (pixels && pixelBounds) {
    const width = pixelBounds.right - pixelBounds.left;
    const height = pixelBounds.bottom - pixelBounds.top;
    if (width * height * components === pixels.length && components >= 1) {
      sample = (point) => {
        const x = Math.floor(point[0]) - pixelBounds.left;
        const y = Math.floor(point[1]) - pixelBounds.top;
        if (x < 0 || y < 0 || x >= width || y >= height) throw new Error("Outside the bubble crop");
        const at = (y * width + x) * components;
        const red = pixels[at];
        return { red, green: components === 1 ? red : pixels[at + 1], blue: components === 1 ? red : pixels[at + 2] };
      };
    }
  }
  let fill = null;
  if (pixels && pixelBounds && (mask || trigger.source === "rectangle")) {
    try {
      fill = fillFromFlatBuffers(selectionBounds, mask, pixels, pixelBounds, components);
    } catch (outside) {
      fill = null;
    }
  }
  const source = captureSource(trigger, rawPath);
  const click = source === "wand" ? triggerClick(trigger, page.resolution) : null;
  // An open bubble (the wand leaked into the page): isolate the chamber
  let openPlan = null;
  if (leakPoint) {
    try {
      openPlan = await recoverOpenBubble(doc, page, leakPoint, selectionBounds, wants, modalContext);
    } catch (error) {
      // No chamber could be isolated: the region around the click takes the
      // text, where the classic paste would centre it in the page
      openPlan = await recoverLocalRegion(doc, page, leakPoint, selectionBounds, wants, trigger.source === "wand", modalContext);
    }
  }
  return {
    openPlan,
    documentId: doc.id,
    width: page.width,
    height: page.height,
    resolution: page.resolution,
    source,
    click,
    selectionBounds,
    rawPath,
    fill,
    sample,
    activeTextSize,
    activeTextUnit,
  };
}

// The selection's work path, read inside a rolled-back suspension
function readWorkPath() {
  const replies = ps.action.batchPlay([
    { _obj: "make", _target: [{ _ref: "path" }], from: SELECTION, tolerance: px(2), _options: { dialogOptions: "silent" } },
    { _obj: "get", _target: [{ _ref: "path", _property: "workPath" }], _options: { dialogOptions: "silent" } },
  ], { synchronousExecution: true, immediateRedraw: false });
  if (!replies || replies.length !== 2 || replies.some((reply) => reply && reply._obj === "error")) return null;
  return replies[1];
}

const polygonPoints = (polygon) => polygon.map((p) => ({ _obj: "paint", horizontal: px(p[0]), vertical: px(p[1]) }));

// Open bubble: contract the leaking selection inside a square around the
// click until the gaps close, keep the core around the click, grow it back
// (rolled back), then solve the chamber on the local pixels
async function recoverOpenBubble(doc, page, click, selectionBounds, wants, modalContext) {
  const frame = openBubble.openRecoveryFrame(page, click);
  let prior = null;
  const runPrior = (context) => suspendHistory(context, "TypeR Read Open Bubble", () => {
    const c = frame.crop;
    const firstReplies = playMany([
      { _obj: "intersectWith", _target: [SELECTION], to: { _obj: "polygon", points: polygonPoints([[c.left, c.top], [c.right, c.top], [c.right, c.bottom], [c.left, c.bottom]]) } },
      { _obj: "contract", by: px(frame.radius) },
      { _obj: "make", _target: [{ _ref: "path" }], from: SELECTION, tolerance: px(2) },
      { _obj: "get", _target: [{ _ref: "path", _property: "workPath" }] },
    ]);
    const core = openBubble.coreFromPath(firstReplies[3], page.resolution, click, frame, page);
    if (!core) return;
    const secondReplies = playMany([
      { _obj: "set", _target: [SELECTION], to: { _obj: "polygon", points: polygonPoints(core) } },
      { _obj: "expand", by: px(frame.radius) },
      { _obj: "make", _target: [{ _ref: "path" }], from: SELECTION, tolerance: px(2) },
      { _obj: "get", _target: [{ _ref: "path", _property: "workPath" }] },
    ]);
    prior = openBubble.priorFromPath(secondReplies[3], page.resolution, click);
  }, { rollback: true });
  if (modalContext) await runPrior(modalContext);
  else await modal("TypeR Read Open Bubble", runPrior);
  if (!prior) throw Object.assign(new Error("Could not recover the clicked open bubble"), { code: "openBubble" });
  const ticket = openBubble.localTicket(page, click, boxOfPolygon(prior.polygon));
  if (!ticket) throw Object.assign(new Error("Open bubble crop is unsafe"), { code: "openBubble" });
  let bytes = null;
  const readBytes = async () => {
    const result = await ps.imaging.getPixels({ documentID: doc.id, sourceBounds: ticket.crop, componentSize: 8, colorSpace: "RGB" });
    try {
      ticket.crop = result.sourceBounds || ticket.crop;
      ticket.channels = result.imageData.components;
      bytes = toUint8(await result.imageData.getData({ chunky: true }));
    } finally {
      result.imageData.dispose();
    }
  };
  if (modalContext) await readBytes();
  else await modal("TypeR Read Open Bubble", readBytes);
  const mask = openBubble.solveOpenChamber(ticket, bytes, prior);
  if (!mask) throw Object.assign(new Error("Could not isolate the clicked open chamber"), { code: "openBubble" });
  try {
    return openBubble.openPlan({ documentId: doc.id, width: page.width, height: page.height, click, selectionBounds }, mask, prior, { autoClean: !!wants.autoClean });
  } catch (error) {
    throw Object.assign(error, { code: "openBubble" });
  }
}

// The fill around a point: the median of a few pixels
async function toneAt(doc, page, point, modalContext) {
  const x = Math.max(0, Math.min(page.width - 1, Math.floor(point.x)));
  const y = Math.max(0, Math.min(page.height - 1, Math.floor(point.y)));
  const bounds = { left: Math.max(0, x - 3), top: Math.max(0, y - 3), right: Math.min(page.width, x + 4), bottom: Math.min(page.height, y + 4) };
  let tone = null;
  const readTone = async () => {
    const result = await ps.imaging.getPixels({ documentID: doc.id, sourceBounds: bounds, componentSize: 8, colorSpace: "RGB" });
    try {
      const components = result.imageData.components;
      const bytes = toUint8(await result.imageData.getData({ chunky: true }));
      const channels = [[], [], []];
      for (let at = 0; at + components <= bytes.length; at += components) {
        channels[0].push(bytes[at]);
        channels[1].push(components === 1 ? bytes[at] : bytes[at + 1]);
        channels[2].push(components === 1 ? bytes[at] : bytes[at + 2]);
      }
      if (!channels[0].length) return;
      const mid = (list) => list.sort((a, b) => a - b)[Math.floor(list.length / 2)];
      const rgb = { red: mid(channels[0]), green: mid(channels[1]), blue: mid(channels[2]) };
      tone = { fill: Math.round((rgb.red + rgb.green + rgb.blue) / 3), rgb };
    } finally {
      result.imageData.dispose();
    }
  };
  if (modalContext) await readTone();
  else await modal("TypeR Read Open Bubble", readTone);
  return tone;
}

// A leaking click with no chamber to isolate: the outline of the selection
// inside a disc around the click (rolled back) gives the region the text is
// laid out in (openBubble.localRegion); a click nothing can be read around
// gets the disc itself
async function recoverLocalRegion(doc, page, click, selectionBounds, wants, ownClick, modalContext) {
  const frame = openBubble.localWindow(page, click);
  let raw = null;
  try {
    const runLocal = (context) => suspendHistory(context, "TypeR Read Open Bubble", () => {
      const replies = playMany([
        { _obj: "intersectWith", _target: [SELECTION], to: { _obj: "polygon", points: polygonPoints(frame.polygon) } },
        { _obj: "make", _target: [{ _ref: "path" }], from: SELECTION, tolerance: px(2) },
        { _obj: "get", _target: [{ _ref: "path", _property: "workPath" }] },
      ]);
      raw = replies[2];
    }, { rollback: true });
    if (modalContext) await runLocal(modalContext);
    else await modal("TypeR Read Open Bubble", runLocal);
  } catch (error) {
    raw = null;
  }
  let region = raw ? openBubble.localRegion(raw, page, click) : null;
  // The click of a manual Paste is the last one seen: it must still lie in
  // the selection
  if (!region && !ownClick) throw Object.assign(new Error("The last click is outside the selection"), { code: "openBubble" });
  if (!region) region = openBubble.discRegion(page, click);
  let tone = null;
  try {
    if (ps.imaging && ps.imaging.getPixels) tone = await toneAt(doc, page, click, modalContext);
  } catch (error) {
    tone = null;
  }
  return openBubble.localPlan({ documentId: doc.id, click, selectionBounds }, region, tone, { autoClean: !!wants.autoClean });
}

/* ======================== measure ======================== */

const textObject = (params) => jamText.toLayerTextObject(params);

// Keep dependent make/set/read operations in one Photoshop call. Abort at
// the first failed command so a later operation cannot target a user layer.
function measureBatch(commands) {
  const results = ps.action.batchPlay(commands.map((command) => Object.assign({ _options: { dialogOptions: "silent" } }, command)), {
    synchronousExecution: true, immediateRedraw: false, continueOnError: false,
  });
  const failure = results && results.find((result) => result && result._obj === "error");
  if (failure) throw Object.assign(new Error(failure.message || "Text measurement failed"), { code: failure.result });
  if (!results || results.length !== commands.length || results.some((result) => !result)) throw new Error("Incomplete text measurement");
  return results;
}

// Runs a batch of measurement requests inside an active rolled-back history
// suspension. Consecutive single-line measurements are combined into ONE
// batchPlay call, reusing the same staging text layer.
function runMeasureRequests(requests, state) {
  const replies = new Array(requests.length).fill(null);
  let i = 0;
  while (i < requests.length) {
    const request = requests[i];
    if (request.kind === "atlas") {
      try {
        const using = textObject(request.params);
        const commands = [
          state.staging ? { _obj: "set", _target: [TARGET_LAYER], to: using } : { _obj: "make", _target: [{ _ref: "textLayer" }], using },
          // Convert to shape: the outlines tell each row's ink bounds.
          { _obj: "make", _target: [{ _ref: "contentLayer" }], using: { _ref: "textLayer", _enum: "ordinal", _value: "targetEnum" } },
          { _obj: "get", _target: [{ _ref: "path", _enum: "path", _value: "vectorMask" }] },
        ];
        // Delete intermediate atlases to bound temporary memory usage.
        if (i + 1 < requests.length || state.persistent) commands.push({ _obj: "delete", _target: [TARGET_LAYER] });
        replies[i] = { path: measureBatch(commands)[2] };
      } catch (atlasError) {
        replies[i] = null;
      } finally {
        // A converted/deleted layer can never be reused as text, even
        // when a line was measured before this atlas in the same batch.
        state.staging = false;
      }
      i++;
      continue;
    }
    // Batch all consecutive single-line requests into ONE batchPlay call!
    let end = i;
    while (end < requests.length && requests[end].kind !== "atlas") end++;
    const commands = [];
    let staged = state.staging;
    for (let k = i; k < end; k++) {
      const using = textObject(requests[k].params);
      commands.push(
        staged ? { _obj: "set", _target: [TARGET_LAYER], to: using } : { _obj: "make", _target: [{ _ref: "textLayer" }], using },
        { _obj: "get", _target: [{ _property: "boundsNoEffects" }, TARGET_LAYER] }
      );
      staged = true;
    }
    const results = measureBatch(commands);
    state.staging = true;
    for (let k = i; k < end; k++) {
      const getReply = results[(k - i) * 2 + 1];
      let bounds = boxOf(getReply && getReply.boundsNoEffects);
      if (!bounds) {
        if (k < end - 1) {
          const single = measureBatch([
            { _obj: "set", _target: [TARGET_LAYER], to: textObject(requests[k].params) },
            { _obj: "get", _target: [{ _property: "bounds" }, TARGET_LAYER] },
          ]);
          bounds = boxOf(single[1] && single[1].bounds);
        } else {
          bounds = boxOf(get([{ _property: "bounds" }, TARGET_LAYER]).bounds);
        }
      }
      replies[k] = bounds ? { bounds } : null;
    }
    i = end;
  }
  return replies;
}

async function measureRequests(requests) {
  const replies = new Array(requests.length).fill(null);
  if (!requests.length) return replies;
  let out = replies;
  await modal("TypeR text measurement", (context) => suspendHistory(context, "TypeR text measurement", () => {
    out = runMeasureRequests(requests, { staging: false, persistent: false });
  }, { rollback: true }));
  return out;
}

/* ======================== commit ======================== */

// The document's "TypeR Clean" layer, created above the topmost pixel layer
// (under every text layer) the first time
function ensureCleanLayer(doc) {
  const layers = Array.from(doc.layers || []);
  for (const layer of layers) if (layer.name === CLEAN_LAYER_NAME && layer.kind === "pixel") return layer.id;
  let anchor = null;
  for (const layer of layers) {
    if (layer.kind !== "text" && layer.kind !== "group") {
      anchor = layer;
      break;
    }
  }
  if (anchor) play({ _obj: "select", _target: [{ _ref: "layer", _id: anchor.id }], makeVisible: false });
  play({ _obj: "make", _target: [{ _ref: "layer" }], using: { _obj: "layer", name: CLEAN_LAYER_NAME } });
  return host._getActiveLayerId();
}

function polygonSelection(polygon) {
  return {
    _obj: "set",
    _target: [SELECTION],
    to: { _obj: "polygon", points: polygon.map((p) => ({ _obj: "paint", horizontal: px(p[0]), vertical: px(p[1]) })) },
  };
}

// O(1) ActionManager lookup for an existing top-level pixel "TypeR Clean" layer.
// Returns { id } when found, { missing: true } when Photoshop confirms none exists,
// or null when a non-pixel/nested layer shares the name (caller falls back to DOM).
function findCleanLayerByName() {
  try {
    const cleanRef = { _ref: "layer", _name: CLEAN_LAYER_NAME };
    const replies = getMany([
      [{ _property: "layerKind" }, cleanRef],
      [{ _property: "layerID" }, cleanRef],
      [{ _property: "parentLayerID" }, cleanRef],
    ]);
    const kindReply = replies[0];
    if (kindReply && kindReply._obj === "error") return { missing: true };
    if (kindReply && kindReply.layerKind === 1 && replies[1] && replies[1]._obj !== "error" && replies[1].layerID !== undefined) {
      const parentReply = replies[2];
      const nested = parentReply && parentReply._obj !== "error" && typeof parentReply.parentLayerID === "number" && parentReply.parentLayerID > 0;
      if (!nested) return { id: Math.trunc(Number(unitValue(replies[1].layerID))) };
    }
  } catch (error) {}
  return null;
}

function paintCleanup(doc, plan, cachedCleanId) {
  let cleanId = cachedCleanId || null;
  let alreadyActive = false;
  if (!cleanId) {
    const lookedUp = findCleanLayerByName();
    if (lookedUp && lookedUp.id !== undefined) {
      cleanId = lookedUp.id;
    } else {
      const layers = Array.from(doc.layers || []);
      const existing = lookedUp && lookedUp.missing
        ? null
        : layers.find((layer) => layer.name === CLEAN_LAYER_NAME && layer.kind === "pixel");
      if (existing) {
        cleanId = existing.id;
      } else {
        let anchor = null;
        for (const layer of layers) {
          if (layer.kind !== "text" && layer.kind !== "group") {
            anchor = layer;
            break;
          }
        }
        if (anchor) play({ _obj: "select", _target: [{ _ref: "layer", _id: anchor.id }], makeVisible: false });
        const created = play({ _obj: "make", _target: [{ _ref: "layer" }], using: { _obj: "layer", name: CLEAN_LAYER_NAME } });
        cleanId = created && typeof created.layerID === "number" ? created.layerID : host._getActiveLayerId();
        alreadyActive = true;
      }
    }
  }
  const commands = [];
  if (!alreadyActive) commands.push({ _obj: "select", _target: [{ _ref: "layer", _id: cleanId }], makeVisible: false });
  if (!plan.currentSelection) commands.push(polygonSelection(plan.cleanupPolygon));
  if (plan.cleanupInset > 0) commands.push({ _obj: "contract", by: px(plan.cleanupInset) });
  const rgb = plan.fillRGB || { red: 255, green: 255, blue: 255 };
  commands.push(
    {
      _obj: "fill",
      using: { _enum: "fillContents", _value: "color" },
      color: { _obj: "RGBColor", red: rgb.red, grain: rgb.green, blue: rgb.blue },
      opacity: { _unit: "percentUnit", _value: 100 },
      mode: { _enum: "blendMode", _value: "normal" },
    },
    { _obj: "set", _target: [SELECTION], to: { _enum: "ordinal", _value: "none" } }
  );
  playMany(commands);
  return cleanId;
}

// The move that puts the centre of the ink box on the target, or null when it
// is already there (host.js, _smartSettleOffset: Photoshop's bounds are whole
// pixels, half a pixel off is the closest they tell)
function settleOffset(ink, target) {
  if (!ink || !target) return null;
  const dx = target.x - (ink.left + ink.right) / 2;
  const dy = target.y - (ink.top + ink.bottom) / 2;
  if (!isFinite(dx) || !isFinite(dy)) return null;
  if (Math.abs(dx) <= 0.5 && Math.abs(dy) <= 0.5) return null;
  return { dx, dy };
}

const layerInk = () => {
  const descriptor = get([{ _property: "boundsNoEffects" }, TARGET_LAYER]);
  return boxOf(descriptor.boundsNoEffects);
};

const translateLayer = (dx, dy) => {
  if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return;
  play({ _obj: "move", _target: [TARGET_LAYER], to: { _obj: "offset", horizontal: px(dx), vertical: px(dy) } });
};

function placeText(session, pointText, resolution) {
  const { text } = session;
  const params = clone(text.params);
  const made = host._makeTextLayer(params);
  const firstStyle = params.layerText.textStyleRange[0] && params.layerText.textStyleRange[0].textStyle;
  host._restoreMiddleEastOffsets(firstStyle);
  // A point text set to point again (what Align does) moves its ink by a few
  // pixels the first time only: done here, before the ink is settled, Align
  // finds the text where it puts it
  let ink = null;
  if (!pointText) {
    ink = host._smartConvertToParagraph({
      sizePx: text.size,
      vertical: params.layerText.orientation === "vertical",
      resolution,
      skipRestoreMove: true,
    });
  } else {
    host._changeToPointText();
    ink = layerInk();
  }
  // Photoshop's ink can sit a pixel off the measured one: the centre of its
  // box goes on the bubble's centre, where Align puts it
  const offset = settleOffset(ink || layerInk(), text.target);
  const tail = [];
  if (offset && !(Math.abs(offset.dx) < 0.01 && Math.abs(offset.dy) < 0.01)) {
    tail.push({ _obj: "move", _target: [TARGET_LAYER], to: { _obj: "offset", horizontal: px(offset.dx), vertical: px(offset.dy) } });
  }
  const strokeCmd = text.stroke && typeof host._strokeDescriptor === "function" ? host._strokeDescriptor(text.stroke) : null;
  if (strokeCmd) tail.push(strokeCmd);
  if (tail.length === 1) play(tail[0]);
  else if (tail.length > 1) playMany(tail);
  else if (text.stroke && typeof host._strokeDescriptor !== "function") host._setLayerStroke(text.stroke);
  return made && typeof made.ID === "number" ? made.ID : host._getActiveLayerId();
}

// A layer's place in the stack, from the bottom up (itemIndex): -1 when unknown
function stackIndex(layerId) {
  try {
    return Math.trunc(Number(unitValue(get([{ _property: "itemIndex" }, { _ref: "layer", _id: layerId }]).itemIndex)));
  } catch (error) {
    return -1;
  }
}

async function commitSessions(prepared, modalContext) {
  const doc = ps.app.activeDocument;
  if (!doc || doc.id !== prepared.documentId) throw Object.assign(new Error("The document changed"), { code: "doc" });
  const resolution = doc.resolution > 0 ? doc.resolution : 72;
  const historyBefore = doc.activeHistoryState && doc.activeHistoryState.id;
  const layerIds = [];
  const runCommit = (context) => suspendHistory(context, HISTORY_NAME, () => {
    let cachedCleanId = null;
    for (const session of prepared.sessions) {
      let deselected = false;
      if (session.plan.autoClean && session.plan.cleanupPolygon) {
        // Back on the user's layer afterwards when it sits above the clean
        // layer: it decides the text's folder. Below it, the clean layer stays
        // active, so the text is made above the fill whatever the stack.
        const activeId = host._getActiveLayerId();
        cachedCleanId = paintCleanup(doc, session.plan, cachedCleanId);
        deselected = true;
        if (activeId !== cachedCleanId) {
          const idxReplies = getMany([
            [{ _property: "itemIndex" }, { _ref: "layer", _id: activeId }],
            [{ _property: "itemIndex" }, { _ref: "layer", _id: cachedCleanId }],
          ]);
          const activeIdx = idxReplies[0] && idxReplies[0].itemIndex !== undefined ? Math.trunc(Number(unitValue(idxReplies[0].itemIndex))) : -1;
          const cleanIdx = idxReplies[1] && idxReplies[1].itemIndex !== undefined ? Math.trunc(Number(unitValue(idxReplies[1].itemIndex))) : -1;
          if (activeIdx > cleanIdx) {
            play({ _obj: "select", _target: [{ _ref: "layer", _id: activeId }], makeVisible: false });
          }
        }
      }
      if (!deselected) play({ _obj: "set", _target: [SELECTION], to: { _enum: "ordinal", _value: "none" } });
      // Each text has its own type; a request without one has the setting
      layerIds.push(placeText(session, session.pointText === undefined ? !!prepared.pointText : !!session.pointText, resolution));
    }
  });
  if (modalContext) await runCommit(modalContext);
  else await modal("TypeR", runCommit);
  historyTracked = true;
  const historyAfter = doc.activeHistoryState && doc.activeHistoryState.id;
  return { layerIds, history: { documentId: doc.id, before: historyBefore, after: historyAfter } };
}

/* ====================== public surface ====================== */

const resolveRunStyle = () => {
  let fonts = null;
  return (base, run) => {
    const style = clone(base);
    if (run.bold || run.italic) {
      try {
        if (!fonts) fonts = host._getFontList();
        resolveTypeRFontVariant(style, run, fonts);
      } catch (noFonts) {
        if (run.bold) style.syntheticBold = true;
        if (run.italic) style.syntheticItalic = true;
      }
    }
    return style;
  };
};

async function smartPaste(request) {
  try {
    if (!request || !Array.isArray(request.lines)) return JSON.stringify({ ok: false, code: "noText" });
    const settings = request.settings || {};
    // The patterns of a language other than French or English (bundled, but
    // large) are only read when a paste hyphenates in it
    if (needsHyphenationPatterns(settings.hyphenation)) registerHyphenationPatterns(require("../../app_src/textShapeRPatterns").default);
    // Run capture, all measurement passes (sharing ONE rolled-back history
    // suspension and ONE persistent staging layer), and commit inside a single
    // executeAsModal scope instead of 6–20+ separate modal transitions.
    let prepared = null;
    let done = null;
    await modal("TypeR", async (context) => {
      let measureSuspensionId = null;
      const measureState = { staging: false, persistent: true };
      const persistentMeasure = async (requests) => {
        if (!requests.length) return [];
        if (measureSuspensionId === null) {
          const documentID = ps.app.activeDocument.id;
          measureSuspensionId = await context.hostControl.suspendHistory({ documentID, name: "TypeR text measurement" });
        }
        return runMeasureRequests(requests, measureState);
      };
      try {
        prepared = await prepareSmartPaste(request, {
          capture: (trigger) => captureSelection(trigger, { keepSize: !!settings.keepSize, autoClean: !!settings.autoClean }, context),
          measure: persistentMeasure,
          resolveRunStyle: resolveRunStyle(),
          useAtlas: true,
          leanMeasure: true,
        });
      } finally {
        if (measureSuspensionId !== null) {
          await context.hostControl.resumeHistory(measureSuspensionId, false);
          measureSuspensionId = null;
        }
      }
      done = await commitSessions(prepared, context);
    });
    return JSON.stringify({
      ok: true,
      documentId: prepared.documentId,
      resolution: prepared.resolution,
      consumed: prepared.consumed,
      layerIds: done.layerIds,
      targets: prepared.sessions.map((session) => session.text.target || null),
      history: done.history,
      cleanupSkipped: prepared.cleanupSkipped,
      selectionBounds: prepared.selectionBounds,
      open: !!prepared.open,
      sessions: prepared.sessions.map((session) => ({ kind: session.plan.kind, role: session.role, styleId: session.styleId, size: session.text.size, tier: session.text.tier, hyphenated: session.text.hyphenated })),
    });
  } catch (error) {
    return JSON.stringify({ ok: false, code: failureCode(error), message: String((error && error.message) || error), textColor: (error && error.textColor) || null });
  }
}

// The reason the panel shows: the engine's own codes, or "photoshop" for a
// step Photoshop refused (a PhotoshopError carries its numeric result as code)
function failureCode(error) {
  const code = error && error.code;
  if (typeof code === "string" && code) return code;
  if (error instanceof PhotoshopError || typeof code === "number") return "photoshop";
  return "error";
}

let lastHistorySnapshot = null;

// Incremental history reader: avoids scanning every history state proxy across
// the UXP bridge (50-1000 elements) on each paste, wand click, or undo/redo.
function readHistoryDelta(rawStates, count, current, prev) {
  if (!prev || !Array.isArray(prev.states) || count <= 0) return null;
  const prevStates = prev.states;
  if (prev.current === current && prev.count === count) return prevStates;
  if (count === prevStates.length) {
    const lastItem = rawStates[count - 1];
    const lastId = lastItem && lastItem.id;
    if (lastId !== undefined && lastId === prevStates[count - 1] && prevStates.indexOf(current) >= 0) {
      return prevStates;
    }
  }
  const maxProbe = Math.min(count, 6);
  const tail = [];
  for (let offset = 0; offset < maxProbe; offset++) {
    const idx = count - 1 - offset;
    const item = rawStates[idx];
    const id = item && item.id;
    if (id === undefined || id === null) return null;
    if (typeof id === "number") {
      if (idx < prevStates.length && prevStates[idx] === id) {
        tail.reverse();
        const merged = prevStates.slice(0, idx + 1).concat(tail);
        if (merged.length === count && merged.indexOf(current) >= 0) return merged;
        return null;
      }
      const prevIdx = prevStates.lastIndexOf(id);
      if (prevIdx >= 0) {
        const shift = prevIdx - idx;
        if (shift > 0 && count === prevStates.length && shift < prevStates.length) {
          const firstItem = rawStates[0];
          const firstId = firstItem && firstItem.id;
          if (firstId === prevStates[shift]) {
            tail.reverse();
            const merged = prevStates.slice(shift, prevIdx + 1).concat(tail);
            if (merged.length === count && merged.indexOf(current) >= 0) return merged;
          }
        }
        return null;
      }
    }
    tail.push(id);
  }
  return null;
}

function getHistorySnapshotObj(data) {
  if (!hasDocument()) return null;
  try {
    const doc = ps.app.activeDocument;
    const docId = doc.id;
    const current = doc.activeHistoryState && doc.activeHistoryState.id;
    const rawStates = doc.historyStates || [];
    const count = rawStates.length;
    const known = data && data.known;
    if (known && known.documentId === docId && known.current === current && known.count === count) {
      return { documentId: docId, current, count, unchanged: true };
    }
    const prev = lastHistorySnapshot && lastHistorySnapshot.documentId === docId ? lastHistorySnapshot : null;
    let states = readHistoryDelta(rawStates, count, current, prev);
    if (!states) {
      states = [];
      for (let i = 0; i < count; i++) states.push(rawStates[i].id);
    }
    const snapshot = { documentId: docId, current, count, states };
    lastHistorySnapshot = snapshot;
    return snapshot;
  } catch (error) {
    return null;
  }
}

function getHistorySnapshot(data) {
  historyTracked = true;
  return JSON.stringify(getHistorySnapshotObj(data));
}

// The CEP host's three steps, for parity: the UXP panel itself calls
// smartPaste, which runs them all here
async function smartPasteCapture(data) {
  try {
    const input = await captureSelection((data && data.trigger) || { source: "manual" }, { keepSize: !!(data && data.keepSize) });
    const out = Object.assign({}, input);
    delete out.sample;
    return JSON.stringify(out);
  } catch (error) {
    return JSON.stringify({ error: (error && error.code) || "error" });
  }
}

async function smartPasteMeasure(data) {
  try {
    const requests = ((data && data.requests) || []).map((request) => ({ kind: request.kind || "line", params: request.params, count: request.count }));
    return JSON.stringify(await measureRequests(requests));
  } catch (error) {
    return JSON.stringify({ error: "measure" });
  }
}

async function smartPasteCommit(prepared) {
  try {
    return JSON.stringify(await commitSessions(prepared));
  } catch (error) {
    return JSON.stringify({ error: "commit", message: String((error && error.message) || error) });
  }
}

// Go back to a history state (see host.js)
async function restoreHistoryState(data) {
  if (!hasDocument()) return JSON.stringify({ error: "doc" });
  const doc = ps.app.activeDocument;
  if (!data || String(doc.id) !== String(data.documentId)) return JSON.stringify({ error: "doc" });
  try {
    const rawStates = doc.historyStates || [];
    let target = null;
    const wanted = String(data.state);
    for (let i = rawStates.length - 1; i >= 0; i--) {
      if (String(rawStates[i].id) === wanted) {
        target = rawStates[i];
        break;
      }
    }
    if (!target) return JSON.stringify({ error: "history" });
    await modal("TypeR", () => {
      doc.activeHistoryState = target;
    });
    return JSON.stringify({ ok: true });
  } catch (error) {
    return JSON.stringify({ error: "history" });
  }
}

// Select again what a stored multi-bubble selection remembers (see host.js)
async function replaySelectionTrigger(trigger) {
  if (!hasDocument()) return JSON.stringify({ error: "doc" });
  if (!trigger) return JSON.stringify({ error: "trigger" });
  if (trigger.documentKey && trigger.documentKey !== photoshop.methods.getTypeRDocumentKey()) return JSON.stringify({ error: "doc" });
  let to = null;
  const extra = {};
  if (trigger.source === "wand") {
    const scale = trigger.unit === "distanceUnit" ? ps.app.activeDocument.resolution / 72 : 1;
    to = { _obj: "paint", horizontal: px(trigger.x * scale), vertical: px(trigger.y * scale) };
    const options = trigger.options || {};
    extra.tolerance = typeof options.tolerance === "number" ? options.tolerance : 32;
    extra.antiAlias = options.antiAlias !== false;
    if (options.contiguous === false) extra.contiguous = false;
    if (options.merged === true) extra.merged = true;
  } else if (trigger.source === "rectangle" && typeof trigger.left === "number") {
    to = { _obj: "rectangle", top: px(trigger.top), left: px(trigger.left), bottom: px(trigger.bottom), right: px(trigger.right) };
  } else {
    return JSON.stringify({ error: "trigger" });
  }
  try {
    await modal("TypeR", () => {
      if (trigger.documentKey && trigger.documentKey !== photoshop.methods.getTypeRDocumentKey()) throw new Error("Document changed");
      return play(Object.assign({ _obj: "set", _target: [SELECTION], to }, extra));
    });
    return JSON.stringify({ ok: true });
  } catch (error) {
    return JSON.stringify({ error: "replay" });
  }
}

// Turns on the Magic Wand's "Sample All Layers" for paste on click (see host.js)
async function ensureWandSampleAll() {
  try {
    const application = { _ref: "application", _enum: "ordinal", _value: "targetEnum" };
    const replies = getMany([
      [{ _property: "tool" }, application],
      [{ _property: "currentToolOptions" }, application],
    ]);
    const tool = replies[0] && replies[0]._obj !== "error" ? replies[0].tool : null;
    if ((tool && (tool._enum || tool._value)) !== "magicWandTool") return JSON.stringify({ wasOff: false });
    const current = replies[1] && replies[1]._obj !== "error" ? replies[1].currentToolOptions : null;
    if (!current || current.windowsSystem !== false) return JSON.stringify({ wasOff: false });
    await modal("TypeR", () => play({ _obj: "set", _target: [{ _ref: "magicWandTool" }], to: { _obj: "currentToolOptions", windowsSystem: true } }));
    return JSON.stringify({ wasOff: true });
  } catch (error) {
    return JSON.stringify({ error: "sampleAll" });
  }
}

// For parity with host.js (UXP events always carry their descriptor)
function smartPasteSelectionProbe() {
  if (!hasDocument()) return JSON.stringify({ error: "doc" });
  const replies = getMany([
    [{ _property: "tool" }, { _ref: "application", _enum: "ordinal", _value: "targetEnum" }],
    [{ _property: "selection" }, TARGET_DOCUMENT],
  ]);
  const toolReply = replies[0] && replies[0]._obj !== "error" ? replies[0].tool : null;
  const tool = (toolReply && (toolReply._enum || toolReply._value)) || "";
  const bounds = boxOf(replies[1] && replies[1]._obj !== "error" ? replies[1].selection : null);
  return JSON.stringify({ documentId: ps.app.activeDocument.id, tool, bounds });
}

module.exports = {
  paintCleanup,
  methods: { smartPaste, smartPasteCapture, smartPasteMeasure, smartPasteCommit, getHistorySnapshot, restoreHistoryState, replaySelectionTrigger, ensureWandSampleAll, smartPasteSelectionProbe },
  getHistorySnapshotObj,
  hasTrackedHistory,
  _internals: { captureSelection, measureRequests, commitSessions, settleOffset, failureCode },
};
