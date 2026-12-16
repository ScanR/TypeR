// UXP port of app_src/host.js. Every public function keeps the name, the
// arguments and the string result of its ExtendScript counterpart, so the
// panel calls it through the same evalScript strings. ActionManager calls
// become synchronous batchPlay calls: inside executeAsModal they run back to
// back on Photoshop's main thread, like a suspendHistory block did.
//
// Keep this file in step with host.js: the sections and helper names follow it.

const ps = require("photoshop");
const uxp = require("uxp");
const jamText = require("./jamText");
const { resolveTypeRFontVariant } = require("../../app_src/fontVariantResolver.jsxinc");
const keyboard = require("./keyboard");

const { batchPlay } = ps.action;

/* ========================================================= */
/* ===================== batchPlay core ==================== */
/* ========================================================= */

// "silent": a failing command returns an error descriptor. "dontDisplay"
// still raises Photoshop's modal alert, which blocks the whole host.
const SILENT = { dialogOptions: "silent" };

class PhotoshopError extends Error {
  constructor(descriptor, result) {
    super((result && result.message) || "Photoshop " + descriptor._obj + " error " + (result && result.result));
    this.name = "PhotoshopError";
    this.code = result && result.result;
  }
}

// Optional timing hook for profiling (tests and development builds)
let trace = null;

const BATCH_OPTIONS = { synchronousExecution: true, immediateRedraw: false };
// Photoshop stops a batch at its first failed command and answers nothing for
// the ones after it. Reads change nothing, so they all run: one layer that is
// gone must not hide every answer that follows.
const GET_BATCH_OPTIONS = { synchronousExecution: true, immediateRedraw: false, continueOnError: true };

// executeAction / executeActionGet: throws when Photoshop refuses the command
function play(descriptor) {
  const started = trace ? Date.now() : 0;
  const result = batchPlay([Object.assign({ _options: SILENT }, descriptor)], BATCH_OPTIONS)[0];
  if (trace) trace(descriptor, Date.now() - started);
  if (result && result._obj === "error") throw new PhotoshopError(descriptor, result);
  return result || {};
}

function playMany(descriptors) {
  if (!descriptors || !descriptors.length) return [];
  const started = trace ? Date.now() : 0;
  const payload = descriptors.map((descriptor) => Object.assign({ _options: SILENT }, descriptor));
  const results = batchPlay(payload, BATCH_OPTIONS) || [];
  if (trace) trace({ _obj: "batch(" + descriptors.length + ")" }, Date.now() - started);
  for (let i = 0; i < descriptors.length; i++) {
    const result = results[i];
    if (result && result._obj === "error") throw new PhotoshopError(descriptors[i], result);
  }
  return results;
}

function get(target) {
  return play({ _obj: "get", _target: target });
}

// One answer per target, in order: an error descriptor for a read Photoshop refused
function getMany(targets) {
  if (!targets || !targets.length) return [];
  const started = trace ? Date.now() : 0;
  const payload = targets.map((target) => ({ _obj: "get", _target: target, _options: SILENT }));
  const results = batchPlay(payload, GET_BATCH_OPTIONS) || [];
  if (trace) trace({ _obj: "getBatch(" + targets.length + ")" }, Date.now() - started);
  return results;
}

const TARGET_LAYER = { _ref: "layer", _enum: "ordinal", _value: "targetEnum" };
const TARGET_TEXT_LAYER = { _ref: "textLayer", _enum: "ordinal", _value: "targetEnum" };
const TARGET_DOCUMENT = { _ref: "document", _enum: "ordinal", _value: "targetEnum" };
const SELECTION = { _ref: "channel", _property: "selection" };
const px = (value) => ({ _unit: "pixelsUnit", _value: value });
const unitValue = (value) => (value !== null && typeof value === "object" && "_value" in value ? value._value : value);
// ActionDescriptor.getInteger on a unit value truncates it
const integerValue = (value) => Math.trunc(Number(unitValue(value)));

function hasDocument() {
  try {
    return ps.app.documents.length > 0;
  } catch (error) {
    return false;
  }
}

// app.activeDocument throws without a document, like ExtendScript's
function activeDocument() {
  const doc = ps.app.activeDocument;
  if (!doc) throw new Error("No document");
  return doc;
}

/* ========================================================= */
/* =================== modal / history ===================== */
/* ========================================================= */

const MODAL_RETRY_MS = 4000;
const isModalBusyError = (error) => /modal|busy/i.test(String((error && error.message) || error));

// ExtendScript calls queue behind whatever Photoshop is doing; executeAsModal
// refuses to start while another modal scope runs, so wait for it instead.
async function modal(name, fn) {
  const started = Date.now();
  for (;;) {
    try {
      return await ps.core.executeAsModal((context) => fn(context), { commandName: name });
    } catch (error) {
      if (!isModalBusyError(error) || Date.now() - started > MODAL_RETRY_MS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

// doc.suspendHistory(name, fn): one history state for the whole run. With
// rollback, the run leaves no history state and no document change at all.
// A run that throws is rolled back too: a smart paste commit that failed
// halfway left its clean fill and a deselected document, and the classic
// paste that followed found "No selected area".
async function suspendHistory(context, name, fn, options = {}) {
  const documentID = activeDocument().id;
  const suspensionID = await context.hostControl.suspendHistory({ documentID, name });
  let commit = !options.rollback;
  let result;
  try {
    result = await fn();
    if (options.shouldCommit) commit = options.shouldCommit(result);
  } catch (error) {
    commit = false;
    throw error;
  } finally {
    await context.hostControl.resumeHistory(suspensionID, commit);
  }
  return result;
}

/* ========================================================= */
/* ======================= constants ======================= */
/* ========================================================= */

const _SAFE_PARAGRAPH_PROPS = [
  "align",
  "alignment",
  "firstLineIndent",
  "startIndent",
  "endIndent",
  "spaceBefore",
  "spaceAfter",
  "autoLeadingPercentage",
  "leadingType",
  "hyphenate",
  "hyphenateWordSize",
  "hyphenatePreLength",
  "hyphenatePostLength",
  "hyphenateLimit",
  "hyphenationZone",
  "hyphenateCapitalized",
  "hangingRoman",
  "burasagari",
  "textEveryLineComposer",
  "textComposerEngine",
];

const _DEFAULT_SELECTION_SCALE = 0.9;
const _MIN_TEXTBOX_WIDTH = 10;
const _TEMP_SELECTION_CHANNEL = "__TyperSelectionTemp__";
const _SELECTION_OPEN_RATIO = 0.1;
const _MIN_SELECTION_OPEN_RADIUS = 4;

const _hostState = {
  fallbackTextSize: 20,
  selectionMonitor: {
    lastBoundsKey: null,
    lastBounds: null,
    multiWarnBounds: null,
    documentKey: undefined,
  },
  hiddenCleaningLayerIdsByDocument: {},
  documentSession: String(new Date().getTime()) + ":" + String(Math.random()),
  lastOpenedDocId: null,
};

function _clone(obj) {
  if (!obj || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map(_clone);
  const result = {};
  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) result[key] = _clone(obj[key]);
  }
  return result;
}

function _normalizeTextKey(text) {
  return String(text || "").replace(/\r\n/g, "\r").replace(/\n/g, "\r");
}

function _getHostDefaultStyle() {
  return {
    layerText: {
      textGridding: "none",
      orientation: "horizontal",
      antiAlias: "antiAliasSmooth",
      textStyleRange: [
        {
          from: 0,
          to: 100,
          textStyle: {
            fontPostScriptName: "Tahoma",
            fontName: "Tahoma",
            fontStyleName: "Regular",
            fontScript: 0,
            fontTechnology: 1,
            fontAvailable: true,
            size: 14,
            impliedFontSize: 14,
            horizontalScale: 100,
            verticalScale: 100,
            autoLeading: true,
            tracking: 0,
            baselineShift: 0,
            impliedBaselineShift: 0,
            autoKern: "metricsKern",
            fontCaps: "normal",
            digitSet: "defaultDigits",
            diacXOffset: 0,
            markYDistFromBaseline: 100,
            otbaseline: "normal",
            ligature: true,
            altligature: false,
            connectionForms: false,
            contextualLigatures: true,
            baselineDirection: "withStream",
            color: { red: 0, green: 0, blue: 0 },
          },
        },
      ],
      paragraphStyleRange: [
        {
          from: 0,
          to: 100,
          paragraphStyle: {
            burasagari: "burasagariNone",
            singleWordJustification: "justifyAll",
            justificationMethodType: "justifMethodAutomatic",
            textEveryLineComposer: false,
            alignment: "center",
            hangingRoman: true,
            hyphenate: true,
          },
        },
      ],
    },
    typeUnit: "pixelsUnit",
  };
}

function _getHostDefaultStroke() {
  return {
    enabled: false,
    size: 0,
    opacity: 100,
    position: "outer",
    color: { r: 255, g: 255, b: 255 },
  };
}

function _ensureStyle(style) {
  const normalized = style ? _clone(style) : {};
  if (!normalized.textProps || !normalized.textProps.layerText) {
    normalized.textProps = _getHostDefaultStyle();
  }
  if (typeof normalized.stroke === "undefined") {
    normalized.stroke = _getHostDefaultStroke();
  }
  return normalized;
}

function _overrideStyleTextSize(style, size) {
  if (!style || !(size > 0)) return style;
  const ranges = style.textProps && style.textProps.layerText && style.textProps.layerText.textStyleRange;
  if (!ranges || !ranges.length) return style;
  for (let i = 0; i < ranges.length; i++) {
    if (!ranges[i] || !ranges[i].textStyle) continue;
    ranges[i].textStyle.size = size;
    if (ranges[i].textStyle.impliedFontSize != null) {
      ranges[i].textStyle.impliedFontSize = size;
    }
  }
  return style;
}

function _documentDimensionPixels(value, resolution) {
  if (value && typeof value === "object" && value._unit === "pixelsUnit") return value._value;
  return (unitValue(value) * resolution) / 72;
}

function _getDocumentMetrics() {
  const replies = getMany([
    [{ _property: "width" }, TARGET_DOCUMENT],
    [{ _property: "height" }, TARGET_DOCUMENT],
    [{ _property: "resolution" }, TARGET_DOCUMENT],
  ]);
  for (let i = 0; i < replies.length; i++) {
    if (replies[i] && replies[i]._obj === "error") throw new PhotoshopError({ _obj: "get" }, replies[i]);
  }
  const resolution = unitValue(replies[2] && replies[2].resolution);
  // Document width/height come back in points (distance units at 72 dpi)
  return {
    width: _documentDimensionPixels(replies[0] && replies[0].width, resolution),
    height: _documentDimensionPixels(replies[1] && replies[1].height, resolution),
    resolution,
  };
}

function _getDocumentPixelSize() {
  const metrics = _getDocumentMetrics();
  return { width: metrics.width, height: metrics.height };
}

function _isPunctuationOnlyText(text) {
  return typeof text === "string" && /^[!?.,;:'"()\[\]~\-\u00A1\u00AB\u00BB\u00BF\u060C\u061B\u061F\u2013\u2014\u2018\u2019\u201C\u201D\u2026\u203C\u203D\u2047\u2048\u2049\u3001\u3002\u301C\uFF01\uFF1F\uFF5E]+$/.test(text.replace(/[\s\u00A0\u202F]+/g, ""));
}

// Style option: a line made only of punctuation ("?!", "!!") is set larger.
// Returns a copy, since one style can serve several selected layers
function _scaleStyleForPunctuationOnlyText(style, text) {
  if (!style) return style;
  const scale = parseFloat(style.punctuationOnlyScale);
  if (!(scale > 1) || !_isPunctuationOnlyText(text)) return style;
  const scaled = _clone(style);
  const ranges = scaled.textProps && scaled.textProps.layerText && scaled.textProps.layerText.textStyleRange;
  if (!ranges) return scaled;
  const fields = ["size", "impliedFontSize", "leading", "impliedLeading"];
  for (let i = 0; i < ranges.length; i++) {
    const textStyle = ranges[i] && ranges[i].textStyle;
    if (!textStyle) continue;
    for (let j = 0; j < fields.length; j++) {
      if (typeof textStyle[fields[j]] === "number") textStyle[fields[j]] *= scale;
    }
  }
  return scaled;
}

// The enlarged text must not wrap or lose a mark in a box sized for the selection
function _punctuationOnlyBoxDimensions(dimensions, data) {
  if (data.textSizeOverride > 0 || !data.style) return dimensions;
  const scale = parseFloat(data.style.punctuationOnlyScale);
  if (!(scale > 1) || !_isPunctuationOnlyText(data.text)) return dimensions;
  return { width: dimensions.width * scale, height: dimensions.height * scale };
}

function _resolveStyleSizeForDocument(style, knownPageWidth) {
  if (!style || style.autoSizeByPageWidth !== true || !hasDocument()) return style;
  const presets = style.sizePresets;
  if (!presets || presets.length < 2) return style;

  let pageWidth = knownPageWidth;
  if (!(pageWidth > 0)) {
    try {
      pageWidth = _getDocumentPixelSize().width;
    } catch (widthError) {
      return style;
    }
  }
  if (isNaN(pageWidth) || pageWidth <= 0) return style;

  let defaultIndex = parseInt(style.sizePresetDefaultIndex, 10);
  if (isNaN(defaultIndex) || defaultIndex < 0 || defaultIndex >= presets.length) defaultIndex = 0;
  let selectedSize = parseFloat(presets[defaultIndex]);
  let selectedThreshold = -1;
  const minWidths = style.sizePresetMinWidths || [];
  for (let i = 0; i < presets.length; i++) {
    if (i === defaultIndex) continue;
    const threshold = parseFloat(minWidths[i]);
    const presetSize = parseFloat(presets[i]);
    if (!isNaN(threshold) && threshold > 0 && !isNaN(presetSize) && presetSize > 0 &&
        pageWidth >= threshold && threshold > selectedThreshold) {
      selectedThreshold = threshold;
      selectedSize = presetSize;
    }
  }
  if (isNaN(selectedSize) || selectedSize <= 0) return style;

  const ranges = style.textProps && style.textProps.layerText && style.textProps.layerText.textStyleRange;
  if (!ranges || !ranges[0] || !ranges[0].textStyle) return style;
  _scaleTextStyleRanges(ranges, selectedSize);
  return style;
}

// The preset is the size of the style's first run: every run, its leading
// and its baseline shift follow it in proportion
function _scaleTextStyleRanges(ranges, size) {
  const base = parseFloat(ranges[0].textStyle.size);
  const scale = base > 0 ? size / base : 1;
  const fields = ["size", "impliedFontSize", "leading", "impliedLeading", "baselineShift", "impliedBaselineShift"];
  for (let i = 0; i < ranges.length; i++) {
    const textStyle = ranges[i] && ranges[i].textStyle;
    if (!textStyle) continue;
    for (let j = 0; j < fields.length; j++) {
      if (typeof textStyle[fields[j]] === "number") textStyle[fields[j]] *= scale;
    }
  }
  // The first run gets the preset itself, not a product off by a rounding
  ranges[0].textStyle.size = size;
  if (ranges[0].textStyle.impliedFontSize != null) {
    ranges[0].textStyle.impliedFontSize = size;
  }
}

/* ========================================================= */
/* ================== layer / text helpers ================= */
/* ========================================================= */

function _setTextShapeType(type) {
  play({
    _obj: "set",
    _target: [{ _ref: "property", _property: "textType" }, TARGET_TEXT_LAYER],
    to: { _enum: "textType", _value: type },
  });
}

// Each way of converting, until the layer reads as converted: a way that
// throws and one Photoshop accepts without doing anything both leave the
// layer as it was, so only the layer itself tells (issue #221)
function _convertUntil(ways, converted) {
  for (let i = 0; i < ways.length; i++) {
    try {
      ways[i]();
    } catch (wayError) {}
    try {
      if (converted()) return true;
    } catch (readError) {}
  }
  return false;
}

// "paint" is the name Photoshop itself gives point text when it is read.
// Remember which enum name worked on this Photoshop version so later calls
// succeed on the first try instead of paying a wasted round-trip every time.
let _preferredPointTextType = "point";

function _changeToPointText() {
  const first = _preferredPointTextType;
  const second = first === "point" ? "paint" : "point";
  const order = [first, second];
  for (let i = 0; i < order.length; i++) {
    try {
      _setTextShapeType(order[i]);
    } catch (wayError) {}
    try {
      if (_textLayerIsPointText()) {
        _preferredPointTextType = order[i];
        return true;
      }
    } catch (readError) {}
  }
  return false;
}

function _changeToBoxText() {
  _setTextShapeType("box");
}

function _getLayerTextKey() {
  const result = get([{ _property: "textKey" }, TARGET_LAYER]);
  return result.textKey || null;
}

function _layerIsTextLayer() {
  const result = get([{ _property: "layerKind" }, TARGET_LAYER]);
  if (result && result.layerKind !== undefined) return result.layerKind === 3;
  return !!_getLayerTextKey();
}

function _getActiveLayerId() {
  return integerValue(get([{ _property: "layerID" }, TARGET_LAYER]).layerID);
}

function _duplicateActiveLayer() {
  play({ _obj: "duplicate", _target: [TARGET_LAYER] });
}

function _deleteActiveLayer() {
  play({ _obj: "delete", _target: [TARGET_LAYER] });
}

function _selectLayerById(layerId) {
  play({ _obj: "select", _target: [{ _ref: "layer", _id: layerId }] });
}

function _selectLayersById(layerIds) {
  if (!layerIds || !layerIds.length) return;
  if (layerIds.length === 1) {
    play({ _obj: "select", _target: [{ _ref: "layer", _id: layerIds[0] }], makeVisible: false });
    return;
  }
  play({
    _obj: "select",
    _target: layerIds.map((id) => ({ _ref: "layer", _id: id })),
    makeVisible: false,
  });
}

function _textKeyIsPointText(textKey) {
  const shape = textKey && textKey.textShape && textKey.textShape[0];
  const type = shape && (shape.char || shape.textType);
  return !!type && type._value === "paint";
}

function _textLayerIsPointText() {
  return _textKeyIsPointText(_getLayerTextKey());
}

function _resolveStylePointText(style, fallbackPointText) {
  if (style && style.textType === "point") return true;
  if (style && style.textType === "paragraph") return false;
  return !!fallbackPointText;
}

// jamText.getLayerText / setLayerText on the target layer
function _getLayerText() {
  try {
    const textKey = _getLayerTextKey();
    return textKey ? jamText.fromLayerTextObject(textKey) : null;
  } catch (error) {
    return null;
  }
}

function _setLayerText(layerText, knownTextLayer) {
  let isTextLayer = !!knownTextLayer;
  if (!isTextLayer) {
    try {
      isTextLayer = _layerIsTextLayer();
    } catch (error) {}
  }
  if (isTextLayer) {
    play({ _obj: "set", _target: [TARGET_LAYER], to: jamText.toLayerTextObject(layerText) });
  } else {
    play({ _obj: "make", _target: [{ _ref: "textLayer" }], using: jamText.toLayerTextObject(layerText) });
  }
}

// The editor and +/- need all runs. Style application and size reads only
// inspect the first, so skip decoding the other nested styles.
function _firstTextRun(textKey) {
  if (!textKey) textKey = _getLayerTextKey();
  if (!textKey) return null;
  const first = { ...textKey };
  for (const key of ["textStyleRange", "paragraphStyleRange"]) {
    if (Array.isArray(first[key])) first[key] = first[key].slice(0, 1);
  }
  return jamText.fromLayerTextObject(first);
}

function _getTextLayerSize() {
  try {
    const size = _liveTextSize(_firstTextRun());
    if (size) return size;
  } catch (e) {}
  return _hostState.fallbackTextSize || 20;
}

// The unit that size is in: Photoshop's own type unit, not a style's
function _getTextLayerUnit() {
  try {
    const unit = _firstTextRun().typeUnit;
    if (_KNOWN_TYPE_UNITS[unit]) return unit;
  } catch (e) {}
  return "pointsUnit";
}

function _getDocumentResolution() {
  return unitValue(get([{ _property: "resolution" }, TARGET_DOCUMENT]).resolution);
}

function _convertPixelToPoint(value, resolution) {
  const res = resolution > 0 ? resolution : _getDocumentResolution();
  return (parseInt(value, 10) / res) * 72;
}

function _convertPixelToPointExact(value, resolution) {
  const res = resolution > 0 ? resolution : _getDocumentResolution();
  return (value / res) * 72;
}

// Span (in points) for the temporary measuring box used while re-flowing
// box text: derived from the document size and capped in pixels, so the type
// engine never lays out a huge box (see host.js).
function _getMeasureBoxSpanPoints(metrics) {
  let spanPx = 20000;
  let resolution = metrics && metrics.resolution > 0 ? metrics.resolution : 0;
  try {
    const doc = metrics || _getDocumentMetrics();
    resolution = doc.resolution;
    const docSpanPx = 2 * Math.max(doc.width, doc.height);
    if (docSpanPx > 0 && docSpanPx < spanPx) spanPx = docSpanPx;
  } catch (spanError) {}
  return _convertPixelToPointExact(spanPx, resolution);
}

function _getCurrentDocumentId() {
  return integerValue(get([{ _property: "documentID" }, TARGET_DOCUMENT]).documentID);
}

function _documentHasBackgroundLayer() {
  try {
    return !!get([{ _property: "hasBackgroundLayer" }, TARGET_DOCUMENT]).hasBackgroundLayer;
  } catch (error) {
    return false;
  }
}

function _layerExistsById(id) {
  try {
    get([{ _property: "layerID" }, { _ref: "layer", _id: id }]);
    return true;
  } catch (e) {
    return false;
  }
}

function _setLayerVisibilityByIds(ids, visible, skipExistenceCheck) {
  if (!ids || !ids.length) return 0;
  const references = [];
  if (visible && !skipExistenceCheck) {
    // Batch existence checks in one call instead of one round-trip per layer
    const replies = getMany(ids.map((id) => [{ _property: "layerID" }, { _ref: "layer", _id: id }]));
    for (let i = 0; i < ids.length; i++) {
      if (replies[i] && replies[i]._obj !== "error" && replies[i].layerID !== undefined) {
        references.push({ _ref: "layer", _id: ids[i] });
      }
    }
  } else {
    for (let i = 0; i < ids.length; i++) {
      references.push({ _ref: "layer", _id: ids[i] });
    }
  }
  if (!references.length) return 0;
  play({ _obj: visible ? "show" : "hide", null: references });
  return references.length;
}

function _getLayerPropertyByIndex(property, index) {
  return get([{ _property: property }, { _ref: "layer", _index: index }])[property];
}

// Reads a fixed list of lightweight properties for a contiguous range of layers
// in one batchPlay call, avoiding full-layer descriptors (which drag full
// textKey, layerEffects, smart object data, etc. for every layer).
function _getLayerPropsBatch(indices, properties) {
  const targets = [];
  for (let i = 0; i < indices.length; i++) {
    const ref = { _ref: "layer", _index: indices[i] };
    for (let p = 0; p < properties.length; p++) {
      targets.push([{ _property: properties[p] }, ref]);
    }
  }
  return getMany(targets);
}

function _collectVisibleCleaningLayerIds() {
  const docInfo = getMany([
    [{ _property: "numberOfLayers" }, TARGET_DOCUMENT],
    [{ _property: "hasBackgroundLayer" }, TARGET_DOCUMENT],
  ]);
  const totalLayers = integerValue(docInfo[0] && docInfo[0].numberOfLayers);
  // Preserve the real background, or the bottom-most layer when the document
  // has no formal background layer, exactly as Typesetterer did.
  const stopIndex = docInfo[1] && docInfo[1].hasBackgroundLayer ? 0 : 1;
  const parentVisibility = [];
  const ids = [];
  const PROPS = ["layerSection", "visible", "layerKind", "background", "adjustment", "layerID"];
  const CHUNK = 32;

  for (let start = totalLayers; start > stopIndex; start -= CHUNK) {
    const indices = [];
    for (let idx = start; idx > Math.max(stopIndex, start - CHUNK); idx--) indices.push(idx);
    const replies = _getLayerPropsBatch(indices, PROPS);
    for (let k = 0; k < indices.length; k++) {
      const base = k * PROPS.length;
      const secObj = replies[base] && replies[base].layerSection;
      const section = secObj && secObj._value;
      const visible = !!(replies[base + 1] && replies[base + 1].visible);
      if (section === "layerSectionStart") {
        parentVisibility.push(visible);
        continue;
      }
      if (section === "layerSectionEnd") {
        parentVisibility.pop();
        continue;
      }
      let parentsVisible = true;
      for (let i = 0; i < parentVisibility.length; i++) {
        parentsVisible = parentsVisible && parentVisibility[i];
      }
      const kind = replies[base + 2] && replies[base + 2].layerKind;
      const isBackground = !!(replies[base + 3] && replies[base + 3].background);
      const isAdjustment = !!(replies[base + 4] && replies[base + 4].adjustment);
      if (parentsVisible && visible && !isBackground && !isAdjustment && kind !== 3 && kind !== 2) {
        const idReply = replies[base + 5];
        if (idReply && idReply._obj !== "error" && idReply.layerID !== undefined) {
          ids.push(integerValue(idReply.layerID));
        }
      }
    }
  }
  return ids;
}

function _deselect() {
  play({ _obj: "set", _target: [SELECTION], to: { _enum: "ordinal", _value: "none" } });
}

function _getBoundsFromDescriptor(bounds) {
  const top = integerValue(bounds.top);
  const left = integerValue(bounds.left);
  const right = integerValue(bounds.right);
  const bottom = integerValue(bounds.bottom);
  return {
    top,
    left,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    xMid: (left + right) / 2,
    yMid: (top + bottom) / 2,
  };
}

// Photoshop returns "solid" beside the bounds for a filled rectangle.
// Only trust an explicit true, never infer it from the bounding box.
function _getCurrentSelectionBounds(info) {
  const doc = get([{ _property: "selection" }, TARGET_DOCUMENT]);
  if (info) info.solid = !!doc.selection && doc.solid === true;
  if (doc.selection) return _getBoundsFromDescriptor(doc.selection);
  return undefined;
}

function _getCurrentTextLayerBounds() {
  return _getBoundsFromDescriptor(get([{ _property: "bounds" }, TARGET_LAYER]).bounds);
}

function _modifySelectionBounds(amount) {
  if (amount == 0) return;
  play({ _obj: amount > 0 ? "expand" : "contract", by: px(Math.abs(amount)) });
}

function _modifySelectionBoundsAndRead(amount) {
  if (amount == 0) return _getCurrentSelectionBounds();
  const replies = playMany([
    { _obj: amount > 0 ? "expand" : "contract", by: px(Math.abs(amount)) },
    { _obj: "get", _target: [{ _property: "selection" }, TARGET_DOCUMENT] },
  ]);
  const doc = replies && replies[1];
  if (doc && doc.selection) return _getBoundsFromDescriptor(doc.selection);
  return undefined;
}

function _restoreAndDeleteTempSelectionChannel() {
  try {
    playMany([
      { _obj: "set", _target: [SELECTION], to: { _ref: "channel", _name: _TEMP_SELECTION_CHANNEL } },
      { _obj: "delete", _target: [{ _ref: "channel", _name: _TEMP_SELECTION_CHANNEL }] },
    ]);
  } catch (restoreError) {
    _deleteTempSelectionChannel();
  }
}

function _deleteTempSelectionChannel() {
  try {
    play({ _obj: "delete", _target: [{ _ref: "channel", _name: _TEMP_SELECTION_CHANNEL }] });
  } catch (removeError) {}
}

function _tempSelectionChannelExists() {
  try {
    get([{ _property: "channelName" }, { _ref: "channel", _name: _TEMP_SELECTION_CHANNEL }]);
    return true;
  } catch (error) {
    return false;
  }
}

// doc.selection.store(channel): the selection is parked in a named channel.
// A leftover channel is only looked up first: deleting a channel that does
// not exist costs Photoshop more than 20 ms, a lookup 2 ms.
function _createTempSelectionChannel() {
  if (_tempSelectionChannelExists()) _deleteTempSelectionChannel();
  try {
    play({ _obj: "duplicate", _target: [SELECTION], name: _TEMP_SELECTION_CHANNEL });
    return true;
  } catch (error) {
    _deleteTempSelectionChannel();
    return false;
  }
}

function _loadTempSelectionChannel() {
  play({ _obj: "set", _target: [SELECTION], to: { _ref: "channel", _name: _TEMP_SELECTION_CHANNEL } });
}

function _getAdjustedSelectionBounds(bounds, amount) {
  if (!bounds || amount === 0) return bounds;
  if (!hasDocument()) return _getAdjustedSelectionBoundsFallback(bounds, amount);
  if (!_createTempSelectionChannel()) return _getAdjustedSelectionBoundsFallback(bounds, amount);

  let adjusted = null;
  try {
    adjusted = _modifySelectionBoundsAndRead(amount);
  } catch (error2) {
    adjusted = null;
  } finally {
    _restoreAndDeleteTempSelectionChannel();
  }

  if (!adjusted) return _getAdjustedSelectionBoundsFallback(bounds, amount);
  return adjusted;
}

function _getAdjustedSelectionBoundsFallback(bounds, amount) {
  if (!bounds || amount === 0) return bounds;
  const delta = Math.abs(amount);
  if (amount < 0) {
    if (bounds.width <= delta * 2 || bounds.height <= delta * 2) return null;
    const contracted = {
      top: bounds.top + delta,
      left: bounds.left + delta,
      right: bounds.right - delta,
      bottom: bounds.bottom - delta,
    };
    contracted.width = contracted.right - contracted.left;
    contracted.height = contracted.bottom - contracted.top;
    contracted.xMid = (contracted.left + contracted.right) / 2;
    contracted.yMid = (contracted.top + contracted.bottom) / 2;
    return contracted;
  }
  const expanded = {
    top: Math.max(bounds.top - delta, 0),
    left: Math.max(bounds.left - delta, 0),
    right: bounds.right + delta,
    bottom: bounds.bottom + delta,
  };
  expanded.width = expanded.right - expanded.left;
  expanded.height = expanded.bottom - expanded.top;
  expanded.xMid = (expanded.left + expanded.right) / 2;
  expanded.yMid = (expanded.top + expanded.bottom) / 2;
  return expanded;
}

function _clampAdjustAmount(bounds, amount) {
  if (!bounds || amount >= 0) return amount;
  // Avoid over-contracting small selections: keep at least 2px margin per side
  const maxContract = Math.floor(Math.min(bounds.width, bounds.height) / 2 - 1);
  if (maxContract <= 0) return 0;
  return -Math.min(Math.abs(amount), maxContract);
}

function _getAdaptiveSelectionOpenRadius(bounds) {
  if (!bounds) return 0;
  const shortestSide = Math.min(bounds.width, bounds.height);
  const maxRadius = Math.floor(shortestSide / 2 - 1);
  if (maxRadius <= 0) return 0;
  const radius = Math.max(_MIN_SELECTION_OPEN_RADIUS, Math.round(shortestSide * _SELECTION_OPEN_RATIO));
  return Math.min(radius, maxRadius);
}

// Morphological opening of the selection (contract then expand by the same
// radius): cuts the bubble's tail. It wipes everything thinner than the radius,
// and a marquee taken around a text has holes on its letters: the strip between
// the text and the outline goes, and the bounds shrink towards the far side of
// the bubble. `holes` lists the text boxes to fill for the measure.
function _getAdaptiveOpenedSelectionBounds(bounds, holes) {
  if (!bounds) return bounds;

  const radius = _getAdaptiveSelectionOpenRadius(bounds);
  if (radius <= 0) return bounds;
  if (!hasDocument()) return bounds;
  if (!_createTempSelectionChannel()) return bounds;

  let opened = null;
  let attemptRadius = radius;
  try {
    while (attemptRadius >= 1 && !opened) {
      if (attemptRadius !== radius) {
        try {
          _loadTempSelectionChannel();
        } catch (retryRestoreError) {
          break;
        }
      }

      let candidate = null;
      _fillSelectionHoles(holes, bounds);
      try {
        const contracted = _modifySelectionBoundsAndRead(-attemptRadius);
        if (contracted && contracted.width > 1 && contracted.height > 1) {
          candidate = _modifySelectionBoundsAndRead(attemptRadius);
        }
      } catch (openError) {
        candidate = null;
      }

      if (candidate && candidate.width * candidate.height >= 200) {
        opened = candidate;
      } else {
        attemptRadius = Math.floor(attemptRadius / 2);
      }
    }
  } finally {
    _restoreAndDeleteTempSelectionChannel();
  }

  return opened || bounds;
}

// The part of each box inside `bounds`: a text beside the marquee fills nothing
function _fillSelectionHoles(holes, bounds) {
  for (let i = 0; holes && i < holes.length; i++) {
    const inside = _rectOverlap(holes[i], bounds);
    if (!inside) continue;
    try {
      _addRectToSelection(inside);
    } catch (fillError) {}
  }
}

function _selectionBoundsKey(bounds) {
  if (!bounds) return "";
  return bounds.xMid + "_" + bounds.yMid + "_" + bounds.width + "_" + bounds.height;
}

// A vertical text: its lines wrap at the frame's height and stack along its
// width. The frame functions take the two the way the text reads them (see
// host.js).
function _styleIsVertical(style) {
  return !!(style && style.textProps && style.textProps.layerText && style.textProps.layerText.orientation === "vertical");
}

function _textKeyIsVertical(textKey) {
  const shape = textKey && textKey.textShape && textKey.textShape[0];
  const orientation = (shape && shape.orientation) || (textKey && textKey.orientation);
  return !!orientation && orientation._value === "vertical";
}

function _activeTextIsVertical() {
  try {
    return _textKeyIsVertical(_getLayerTextKey());
  } catch (error) {
    return false;
  }
}

function _calculateSelectionDimensions(selection, padding, vertical) {
  if (!selection) return { width: 0, height: 0 };
  let width = (vertical ? selection.height : selection.width) * _DEFAULT_SELECTION_SCALE;
  if (padding > 0) {
    width = Math.max(width - padding * 2, _MIN_TEXTBOX_WIDTH);
  }
  return {
    width,
    height: vertical ? selection.width : selection.height,
  };
}

function _resizeTextBoxToContent(width, currentBounds, knownSize, knownVertical, resolution, returnBounds) {
  let textSize = knownSize;
  let vertical = knownVertical;
  if (!(textSize > 0) || vertical === undefined) {
    const textKey = _getLayerTextKey();
    if (vertical === undefined) vertical = _textKeyIsVertical(textKey);
    if (!(textSize > 0)) {
      const textParams = textKey ? jamText.fromLayerTextObject(textKey) : null;
      textSize = textParams && textParams.layerText && textParams.layerText.textStyleRange &&
        textParams.layerText.textStyleRange[0] && textParams.layerText.textStyleRange[0].textStyle &&
        textParams.layerText.textStyleRange[0].textStyle.size;
      if (!(textSize > 0)) textSize = 12;
    }
  }
  return _setTextBoxSize(width, (vertical ? currentBounds.width : currentBounds.height) + textSize + 2, vertical, resolution, returnBounds);
}

function _positionLayerWithinSelection(selection, bounds) {
  if (!selection || !bounds) return;
  const offsetX = selection.xMid - bounds.xMid;
  const offsetY = selection.yMid - bounds.yMid;
  if (offsetX || offsetY) _moveLayer(offsetX, offsetY);
}

function _createMagicWandSelection(tolerance) {
  try {
    const bounds = _getCurrentTextLayerBounds();
    const x = Math.max(bounds.left - 5, 0);
    const y = Math.max(bounds.yMid, 0);
    _checkWandPointOnCanvas(x, y);
    play({
      _obj: "set",
      _target: [SELECTION],
      to: { _obj: "paint", horizontal: px(x), vertical: px(y) },
      tolerance: tolerance || 20,
      contiguous: true,
      merged: true,
      antiAlias: true,
    });
  } catch (e) {}
}

function _moveLayer(offsetX, offsetY) {
  play({
    _obj: "move",
    _target: [TARGET_LAYER],
    to: { _obj: "offset", horizontal: px(offsetX), vertical: px(offsetY) },
  });
}

/* ========================================================= */
/* ===== bubble detection: auto-centre and double bubble ==== */
/* ========================================================= */
// Port of the same section of host.js: auto-centre after a paste (off /
// single / multi) and "centre double bubble". scripts/testUxpHost.js compares
// the pure helpers with host.js.
// Every wand probe replaces the live selection: the callers park the user's
// selection in a channel first (_saveSelectionState) and put it back after.
// The optional double-bubble wand mode may override
// _getAdaptiveOpenedSelectionBounds and answer {error}: _openedBubble checks
// every answer and falls back on the probed bubble itself.

const _AUTO_CENTER_MODES = { single: true, multi: true };
const _BUBBLE_WAND_TOLERANCE = 20;
const _MAX_BUBBLE_RATIO = 40;
const _MIN_BUBBLE_AREA = 200;
// A probe that lands on a glyph straddling the text centre selects that
// glyph: a bubble covers at least half the area of its text
const _MIN_BUBBLE_TEXT_COVER = 0.5;
const _MIN_DISPLAYED_TEXT_SIZE = 1;
const _SAVED_SELECTION_CHANNEL = "__TyperSavedSelection__";

/* ----------------------- pure helpers ----------------------- */

function _rectFrom(left, top, right, bottom) {
  left = Number(left);
  top = Number(top);
  right = Number(right);
  bottom = Number(bottom);
  if (!isFinite(left) || !isFinite(top) || !isFinite(right) || !isFinite(bottom)) return null;
  if (right <= left || bottom <= top) return null;
  return {
    top,
    left,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    xMid: (left + right) / 2,
    yMid: (top + bottom) / 2,
  };
}

function _unionRect(rects) {
  if (!rects || !rects.length) return null;
  let left = rects[0].left, top = rects[0].top, right = rects[0].right, bottom = rects[0].bottom;
  for (let i = 1; i < rects.length; i++) {
    if (rects[i].left < left) left = rects[i].left;
    if (rects[i].top < top) top = rects[i].top;
    if (rects[i].right > right) right = rects[i].right;
    if (rects[i].bottom > bottom) bottom = rects[i].bottom;
  }
  return _rectFrom(left, top, right, bottom);
}

function _sameRect(a, b) {
  return !!(a && b && a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom);
}

// A bubble is neither a speck nor most of the page
function _usableBubble(rect, docSize) {
  if (!rect) return null;
  const area = rect.width * rect.height;
  if (docSize && docSize.width && docSize.height && area > docSize.width * docSize.height * 0.45) return null;
  if (area < _MIN_BUBBLE_AREA) return null;
  return rect;
}

function _rectOverlap(a, b) {
  if (!a || !b) return null;
  return _rectFrom(Math.max(a.left, b.left), Math.max(a.top, b.top), Math.min(a.right, b.right), Math.min(a.bottom, b.bottom));
}

function _containsPoint(rect, x, y, tolerance) {
  const t = tolerance || 0;
  return x >= rect.left - t && x <= rect.right + t && y >= rect.top - t && y <= rect.bottom + t;
}

function _containsBox(rect, box, tolerance) {
  const t = tolerance === undefined ? 2 : tolerance;
  return box.left >= rect.left - t && box.right <= rect.right + t && box.top >= rect.top - t && box.bottom <= rect.bottom + t;
}

// A candidate is the bubble of a text only when it holds the text centre, is
// not absurdly larger than the text and holds no centre that must stay out
function _bubbleCandidateValid(rect, box, docSize, exclude, sizePixels) {
  if (!_usableBubble(rect, docSize) || !box) return false;
  if (!_containsPoint(rect, box.xMid, box.yMid, 1)) return false;
  if (rect.width * rect.height < box.width * box.height * _MIN_BUBBLE_TEXT_COVER) return false;
  const pad = 4 * (sizePixels > 0 ? sizePixels : 20);
  const reference = (box.width + pad) * (box.height + pad);
  if (rect.width * rect.height > reference * _MAX_BUBBLE_RATIO) return false;
  const others = exclude || [];
  for (let i = 0; i < others.length; i++) {
    if (_containsPoint(rect, others[i].xMid, others[i].yMid)) return false;
  }
  return true;
}

// Left, right, above, below the text, then its centre
function _probePoints(box, margin) {
  return [
    [box.left - margin, box.yMid],
    [box.right + margin, box.yMid],
    [box.xMid, box.top - margin],
    [box.xMid, box.bottom + margin],
    [box.xMid, box.yMid],
  ];
}

function _probeMargin(size) {
  let value = Number(size);
  if (!isFinite(value) || !value) value = 20;
  return Math.max(5, Math.min(40, Math.round(value * 0.25)));
}

// A candidate holding the whole text wins at once; otherwise the smallest
function _pickBubble(current, candidate, box) {
  if (current && current.whole) return current;
  if (_containsBox(candidate, box)) {
    candidate.whole = true;
    return candidate;
  }
  return !current || candidate.width * candidate.height < current.width * current.height ? candidate : current;
}

function _copyProbe(found, x, y) {
  const copy = _rectFrom(found.left, found.top, found.right, found.bottom);
  copy.probeX = x;
  copy.probeY = y;
  return copy;
}

function _sortByKey(entries, key) {
  // Insertion sort, stable like host.js
  for (let i = 1; i < entries.length; i++) {
    const current = entries[i];
    let j = i - 1;
    while (j >= 0 && entries[j][key] > current[key]) {
      entries[j + 1] = entries[j];
      j--;
    }
    entries[j + 1] = current;
  }
  return entries;
}

function _separatedOrder(boxes, lo, hi) {
  const order = boxes.map((box, index) => ({ box, index, sum: box[lo] + box[hi] }));
  _sortByKey(order, "sum");
  for (let k = 1; k < order.length; k++) {
    if (order[k].box[lo] < order[k - 1].box[hi]) return null;
  }
  return order;
}

function _cutLimits(rect, boxes, order, lo, hi, loValue, hiValue) {
  const limits = boxes.map(() => [rect[lo], rect[hi]]);
  for (let k = 1; k < order.length; k++) {
    const cut = (loValue(order[k - 1]) + hiValue(order[k])) / 2;
    limits[order[k - 1].index][1] = cut;
    limits[order[k].index][0] = cut;
  }
  return limits;
}

// Cuts a merged bubble into one part per text (see host.js). Parts come back
// in the order of `boxes`.
function _splitBubble(rect, boxes) {
  const byX = _separatedOrder(boxes, "left", "right");
  const byY = _separatedOrder(boxes, "top", "bottom");
  if (!byX && !byY) {
    let minX = boxes[0].xMid, maxX = boxes[0].xMid, minY = boxes[0].yMid, maxY = boxes[0].yMid;
    for (let i = 1; i < boxes.length; i++) {
      minX = Math.min(minX, boxes[i].xMid);
      maxX = Math.max(maxX, boxes[i].xMid);
      minY = Math.min(minY, boxes[i].yMid);
      maxY = Math.max(maxY, boxes[i].yMid);
    }
    const horizontal = maxX - minX >= maxY - minY;
    const mid = horizontal ? "xMid" : "yMid";
    const centres = _sortByKey(boxes.map((box, index) => ({ box, index, centre: box[mid] })), "centre");
    const centreOf = (entry) => entry.centre;
    const limits = horizontal
      ? _cutLimits(rect, boxes, centres, "left", "right", centreOf, centreOf)
      : _cutLimits(rect, boxes, centres, "top", "bottom", centreOf, centreOf);
    return boxes.map((box, i) => (horizontal
      ? _rectFrom(limits[i][0], rect.top, limits[i][1], rect.bottom)
      : _rectFrom(rect.left, limits[i][0], rect.right, limits[i][1])) || rect);
  }
  const xs = byX ? _cutLimits(rect, boxes, byX, "left", "right", (entry) => entry.box.right, (entry) => entry.box.left) : null;
  const ys = byY ? _cutLimits(rect, boxes, byY, "top", "bottom", (entry) => entry.box.bottom, (entry) => entry.box.top) : null;
  return boxes.map((box, i) => _rectFrom(
    xs ? xs[i][0] : rect.left,
    ys ? ys[i][0] : rect.top,
    xs ? xs[i][1] : rect.right,
    ys ? ys[i][1] : rect.bottom
  ) || rect);
}

function _autoCenterEnabled(data) {
  return !!(data && _AUTO_CENTER_MODES[data.autoCenter] === true);
}

// "Centre double bubble" needs at least two layers, all of them text
function _doubleBubbleEntriesValid(entries) {
  if (!entries || entries.length < 2) return false;
  return entries.every((entry) => !!(entry && entry.text));
}

function _transformScale(layerText) {
  const t = layerText && layerText.transform;
  if (!t) return 1;
  const xx = Number(t.xx) || 0, xy = Number(t.xy) || 0, yx = Number(t.yx) || 0, yy = Number(t.yy) || 0;
  const sx = Math.sqrt(xx * xx + xy * xy);
  const sy = Math.sqrt(yx * yx + yy * yy);
  const scale = sy || sx;
  return isFinite(scale) && scale > 0 ? scale : 1;
}

function _typeValueToPixels(value, unit, resolution) {
  if (unit === "pixelsUnit") return value;
  if (unit === "millimetersUnit") return value * resolution / 25.4;
  return value * resolution / 72;
}

function _typeValueToPoints(value, unit, resolution) {
  if (unit === "pixelsUnit") return value * 72 / (resolution || 72);
  if (unit === "millimetersUnit") return value * 72 / 25.4;
  return value;
}

function _pointsToTypeUnit(value, unit, resolution) {
  if (unit === "pixelsUnit") return value * (resolution || 72) / 72;
  if (unit === "millimetersUnit") return value * 25.4 / 72;
  return value;
}

// The size Photoshop shows is the stored size times the layer transform
function _displayedTextSize(textParams, resolution) {
  const result = { value: NaN, unit: "pointsUnit", pixels: NaN };
  const layerText = textParams && textParams.layerText;
  const range = layerText && layerText.textStyleRange && layerText.textStyleRange[0];
  const style = range && range.textStyle;
  if (!style) return result;
  result.unit = textParams.typeUnit || "pointsUnit";
  const base = Number(style.size);
  const implied = Number(style.impliedFontSize);
  const value = isFinite(implied) && implied > 0 ? implied : (isFinite(base) ? base * _transformScale(layerText) : NaN);
  if (!isFinite(value) || value <= 0) return result;
  result.value = value;
  result.pixels = _typeValueToPixels(value, result.unit, resolution || 72);
  return result;
}

// Photoshop reads `size`, `leading` and `baselineShift` before the layer
// transform but takes a written value as a displayed one: a stored value
// written back on a scaled layer would change the text by the transform.
function _displayedStyleValue(style, key, impliedKey, scale) {
  const implied = style[impliedKey];
  if (implied !== undefined && implied !== null && isFinite(Number(implied))) return Number(implied);
  return Number(style[key]) * scale;
}

// The size a layer shows, the one to write back to keep it (a layer scaled
// with Free Transform stores the size it had before). Null without a size.
function _liveTextSize(textParams) {
  const layerText = textParams && textParams.layerText;
  const range = layerText && layerText.textStyleRange && layerText.textStyleRange[0];
  const style = range && range.textStyle;
  if (!style) return null;
  if (style.size === undefined || style.size === null) return null;
  const shown = _displayedStyleValue(style, "size", "impliedFontSize", _transformScale(layerText));
  if (isFinite(shown) && shown > 0) return shown;
  return style.size;
}

// A layer's own style run as values to write back: the size, leading and
// baseline shift it shows, not the ones stored before its transform
function _displayedTextRange(range, layerText) {
  const copy = _clone(range);
  const style = copy.textStyle;
  if (!style) return copy;
  const scale = _transformScale(layerText);
  const pairs = [["size", "impliedFontSize"], ["leading", "impliedLeading"], ["baselineShift", "impliedBaselineShift"]];
  for (let i = 0; i < pairs.length; i++) {
    const value = style[pairs[i][0]];
    if (value === undefined || value === null) continue;
    style[pairs[i][0]] = _displayedStyleValue(style, pairs[i][0], pairs[i][1], scale);
    delete style[pairs[i][1]];
  }
  return copy;
}

// A box frame scaled with its text. Point text has no frame: null.
function _scaleTextShape(shape, ratio) {
  if (!shape || shape.textType !== "box" || !shape.bounds) return null;
  const scaled = _clone(shape);
  ["top", "left", "right", "bottom"].forEach((key) => {
    const value = Number(scaled.bounds[key]);
    if (isFinite(value)) scaled.bounds[key] = value * ratio;
  });
  return scaled;
}

// Size +/- arithmetic (see host.js): the step applies to the displayed size,
// the stored size changes by the same ratio
function _textResizePlan(textParams, delta, resolution) {
  const layerText = textParams && textParams.layerText;
  const ranges = layerText && layerText.textStyleRange;
  if (!ranges || !ranges.length) return null;
  const sized = ranges
    .filter((range) => range && range.textStyle && Number(range.textStyle.size) > 0)
    .map((range) => range.textStyle);
  if (!sized.length) return null;
  const first = sized[0];
  const base = Number(first.size);
  const shown = _displayedTextSize(textParams, resolution).value;
  if (!(base > 0) || !(shown > 0) || !isFinite(delta)) return null;
  const nextShown = Math.max(_MIN_DISPLAYED_TEXT_SIZE, shown + delta);
  let uniform = true;
  let scaleLeading = !first.autoLeading && first.leading !== undefined && first.leading !== null;
  for (let k = 0; k < sized.length; k++) {
    if (Number(sized[k].size) !== base) uniform = false;
    if (sized[k].autoLeading || sized[k].leading === undefined || Number(sized[k].leading) !== Number(first.leading)) scaleLeading = false;
  }
  const shape = layerText.textShape && layerText.textShape[0];
  const ratio = nextShown / shown;
  return {
    ratio,
    nextShown,
    base,
    unit: textParams.typeUnit || "pointsUnit",
    uniform,
    scaleLeading,
    nextLeading: scaleLeading ? _displayedStyleValue(first, "leading", "impliedLeading", _transformScale(layerText)) * ratio : NaN,
    frame: shape && shape.textType === "box" && shape.bounds ? _clone(shape) : null,
  };
}

// The frame follows the size Photoshop really applied (see host.js)
function _appliedSizeRatio(before, after, fallback) {
  if (before && after && before.unit === after.unit && before.value > 0 && after.value > 0) {
    return after.value / before.value;
  }
  return fallback;
}

const _KNOWN_TYPE_UNITS = { pointsUnit: true, pixelsUnit: true, millimetersUnit: true };

// TextShapeR only changes line breaks: the size, leading and auto-leading the
// layer has right now win over the snapshot (which may be stale or in another
// unit)
function _keepLiveTextSize(newTextParams, liveParams, resolution) {
  const liveRange = liveParams && liveParams.layerText && liveParams.layerText.textStyleRange && liveParams.layerText.textStyleRange[0];
  const live = liveRange && liveRange.textStyle;
  const ranges = newTextParams && newTextParams.layerText && newTextParams.layerText.textStyleRange;
  if (!live || !ranges) return newTextParams;
  const liveUnit = liveParams.typeUnit;
  const targetUnit = newTextParams.typeUnit;
  let convert = false;
  if (!targetUnit && liveUnit) {
    newTextParams.typeUnit = liveUnit;
  } else if (liveUnit && targetUnit && liveUnit !== targetUnit) {
    if (!_KNOWN_TYPE_UNITS[liveUnit] || !_KNOWN_TYPE_UNITS[targetUnit]) return newTextParams;
    convert = true;
  }
  const keys = ["size", "leading", "autoLeading"];
  const scale = _transformScale(liveParams.layerText);
  for (let i = 0; i < ranges.length; i++) {
    const style = ranges[i] && ranges[i].textStyle;
    if (!style) continue;
    for (let k = 0; k < keys.length; k++) {
      let value = live[keys[k]];
      if (value === undefined) continue;
      // Written values are displayed ones: a scaled layer keeps what it shows
      if (keys[k] === "size") value = _displayedStyleValue(live, "size", "impliedFontSize", scale);
      if (keys[k] === "leading" && value !== null) value = _displayedStyleValue(live, "leading", "impliedLeading", scale);
      if (convert && keys[k] !== "autoLeading") {
        value = _pointsToTypeUnit(_typeValueToPoints(Number(value), liveUnit, resolution), targetUnit, resolution);
      }
      style[keys[k]] = _clone(value);
    }
    if (live.autoLeading === true) delete style.leading;
    delete style.impliedFontSize;
    delete style.impliedLeading;
  }
  return newTextParams;
}

/* --------------------- Photoshop helpers --------------------- */

// _getDocumentPixelSize / _getDocumentResolution that never throw, like
// their host.js counterparts
function _bubbleDocumentSize() {
  try {
    const size = _getDocumentPixelSize();
    return { width: isFinite(size.width) ? size.width : 0, height: isFinite(size.height) ? size.height : 0 };
  } catch (sizeError) {
    return { width: 0, height: 0 };
  }
}

function _bubbleDocumentResolution() {
  try {
    const resolution = Number(_getDocumentResolution());
    if (resolution > 0) return resolution;
  } catch (resolutionError) {}
  return 72;
}

// Photoshop 27.11 on Windows crashes on a wand click past the right or
// bottom edge of the canvas (see host.js)
function _checkWandPointOnCanvas(x, y, docSize) {
  const size = docSize && docSize.width > 0 && docSize.height > 0 ? docSize : _bubbleDocumentSize();
  if (size.width > 0 && x >= size.width) throw new Error("wand point off canvas");
  if (size.height > 0 && y >= size.height) throw new Error("wand point off canvas");
}

function _magicWandAt(x, y, tolerance, docSize) {
  const wandX = Math.max(x, 0);
  const wandY = Math.max(y, 0);
  _checkWandPointOnCanvas(wandX, wandY, docSize);
  play({
    _obj: "set",
    _target: [SELECTION],
    to: { _obj: "paint", horizontal: px(wandX), vertical: px(wandY) },
    tolerance: tolerance || _BUBBLE_WAND_TOLERANCE,
    contiguous: true,
    merged: true,
    antiAlias: true,
  });
}

function _liveSelectionBounds() {
  try {
    const bounds = _getCurrentSelectionBounds();
    return bounds ? _rectFrom(bounds.left, bounds.top, bounds.right, bounds.bottom) : null;
  } catch (selectionError) {
    return null;
  }
}

function _intersectSelectionWithRect(rect) {
  play({
    _obj: "intersectWith",
    _target: [SELECTION],
    to: { _obj: "rectangle", top: px(rect.top), left: px(rect.left), bottom: px(rect.bottom), right: px(rect.right) },
  });
}

function _addRectToSelection(rect) {
  play({
    _obj: "addTo",
    _target: [SELECTION],
    to: { _obj: "rectangle", top: px(rect.top), left: px(rect.left), bottom: px(rect.bottom), right: px(rect.right) },
  });
}

function _channelExists(name) {
  try {
    get([{ _property: "channelName" }, { _ref: "channel", _name: name }]);
    return true;
  } catch (missingError) {
    return false;
  }
}

function _deleteChannelByName(name) {
  if (!_channelExists(name)) return;
  try {
    play({ _obj: "delete", _target: [{ _ref: "channel", _name: name }] });
  } catch (deleteError) {}
}

// Select > Save Selection: an alpha channel that does not become the target
// channel, so the wand keeps sampling the image
function _storeSelectionChannel(name) {
  _deleteChannelByName(name);
  play({ _obj: "duplicate", _target: [SELECTION], name });
}

function _loadSelectionChannel(name) {
  play({ _obj: "set", _target: [SELECTION], to: { _ref: "channel", _name: name } });
}

function _saveSelectionState() {
  const saved = { had: false, stored: false };
  try {
    saved.had = !!_getCurrentSelectionBounds();
  } catch (readError) {
    saved.had = false;
  }
  if (saved.had) {
    try {
      _storeSelectionChannel(_SAVED_SELECTION_CHANNEL);
      saved.stored = true;
    } catch (storeError) {
      _deleteChannelByName(_SAVED_SELECTION_CHANNEL);
    }
  }
  return saved;
}

// The user's selection comes back as it was (none stays none). With
// `consumed`, the selection was used like Align uses it: it is dropped.
function _restoreSelectionState(saved, consumed) {
  let restored = false;
  if (saved && saved.stored) {
    if (!consumed) {
      try {
        _loadSelectionChannel(_SAVED_SELECTION_CHANNEL);
        restored = true;
      } catch (loadError) {}
    }
    _deleteChannelByName(_SAVED_SELECTION_CHANNEL);
  }
  if (!restored) {
    try {
      _deselect();
    } catch (deselectError) {}
  }
}

// Bounds without the layer style (a stroke would widen the box), falling back
// on the plain bounds
function _layerBoxFromDescriptor(descriptor) {
  const keys = ["boundsNoEffects", "bounds"];
  for (let i = 0; i < keys.length; i++) {
    if (descriptor && descriptor[keys[i]]) {
      const b = _getBoundsFromDescriptor(descriptor[keys[i]]);
      return _rectFrom(b.left, b.top, b.right, b.bottom);
    }
  }
  return null;
}

function _currentLayerBox() {
  try {
    const descriptor = get([{ _property: "boundsNoEffects" }, TARGET_LAYER]);
    if (descriptor.boundsNoEffects) return _layerBoxFromDescriptor(descriptor);
  } catch (noEffectsError) {}
  const b = _getCurrentTextLayerBounds();
  return b ? _rectFrom(b.left, b.top, b.right, b.bottom) : null;
}

function _currentDisplayedTextPixels() {
  try {
    return _displayedTextSize(_firstTextRun(), _bubbleDocumentResolution()).pixels;
  } catch (sizeError) {
    return NaN;
  }
}

function _safeActiveLayerId() {
  try {
    return _getActiveLayerId();
  } catch (idError) {
    return null;
  }
}

// Five wand probes around the text (see host.js). `best` is left as the live
// marquee; `loose` has to be wanded again before use.
function _probeBubble(box, sizePixels, exclude, docSize) {
  const found = { best: null, loose: null };
  if (!box) return found;
  const others = exclude || [];
  const points = _probePoints(box, _probeMargin(isFinite(sizePixels) ? sizePixels : 20));
  let lastLive = null;
  for (let i = 0; i < points.length; i++) {
    try {
      _magicWandAt(points[i][0], points[i][1], _BUBBLE_WAND_TOLERANCE, docSize);
      const live = _liveSelectionBounds();
      lastLive = live;
      if (!live || !_bubbleCandidateValid(live, box, docSize, [], sizePixels)) continue;
      found.loose = _pickBubble(found.loose, _copyProbe(live, points[i][0], points[i][1]), box);
      if (others.some((other) => _containsPoint(live, other.xMid, other.yMid))) continue;
      found.best = _pickBubble(found.best, _copyProbe(live, points[i][0], points[i][1]), box);
      if (found.best.whole) break;
    } catch (wandError) {}
  }
  if (found.best && !_sameRect(found.best, lastLive)) {
    try {
      _magicWandAt(found.best.probeX, found.best.probeY, _BUBBLE_WAND_TOLERANCE, docSize);
    } catch (rearmError) {}
  }
  return found;
}

// Opens the live marquee, which must be `rect`; `holes` are the texts in the
// marquee, `box` alone by default; any answer that is not a plausible part of
// `rect` holding the text keeps `rect` (see host.js)
function _openedBubble(rect, box, holes) {
  let opened = null;
  try {
    opened = _getAdaptiveOpenedSelectionBounds(rect, holes || (box ? [box] : null));
  } catch (openError) {
    opened = null;
  }
  if (!opened || opened.error) return rect;
  const candidate = _rectFrom(opened.left, opened.top, opened.right, opened.bottom);
  if (!candidate || candidate.width * candidate.height < _MIN_BUBBLE_AREA) return rect;
  if (!_containsBox(rect, candidate, 2)) return rect;
  if (box && !_containsPoint(candidate, box.xMid, box.yMid, 1)) return rect;
  return candidate;
}

// The wand marquee itself must run under the text, not only its bounding
// rectangle (see host.js). Leaves the live selection changed.
function _wandCoversBox(probe, box, docSize) {
  try {
    _magicWandAt(probe.probeX, probe.probeY, _BUBBLE_WAND_TOLERANCE, docSize);
    _intersectSelectionWithRect(box);
    const inside = _liveSelectionBounds();
    return !!(inside && inside.width >= box.width * 0.5 && inside.height >= box.height * 0.5);
  } catch (coverError) {
    return false;
  }
}

// The wand marquee intersected with the cut gives a round lobe's real extent
function _tightLobe(probe, lobe, box, docSize) {
  if (!lobe || !probe) return null;
  try {
    _magicWandAt(probe.probeX, probe.probeY, _BUBBLE_WAND_TOLERANCE, docSize);
    _intersectSelectionWithRect(lobe);
    const tight = _liveSelectionBounds();
    if (tight && _usableBubble(tight, docSize) && _containsPoint(tight, box.xMid, box.yMid, 1)) return tight;
  } catch (lobeError) {}
  return null;
}

function _layerLockedByDescriptor(layer) {
  const locking = layer && layer.layerLocking;
  return !!(locking && (locking.protectAll || locking.protectPosition));
}

// Visible text layers other than `skipIds`, with their bounds (see host.js).
// Reads only lightweight properties in batched chunks instead of pulling full
// layer descriptors (with textKey/effects/etc.) for every layer in the PSD.
function _textNeighbours(skipIds, includeBoxes) {
  const found = [];
  const needBoxes = includeBoxes !== false;
  try {
    const totalLayers = integerValue(get([{ _property: "numberOfLayers" }, TARGET_DOCUMENT]).numberOfLayers);
    if (!(totalLayers > 0)) return found;
    const parents = [];
    const PROPS = ["layerSection", "visible", "layerKind", "layerID", "layerLocking"];
    const CHUNK = 32;
    const matched = [];
    for (let start = totalLayers; start >= 1; start -= CHUNK) {
      const indices = [];
      for (let idx = start; idx >= Math.max(1, start - CHUNK + 1); idx--) indices.push(idx);
      const replies = _getLayerPropsBatch(indices, PROPS);
      for (let k = 0; k < indices.length; k++) {
        const base = k * PROPS.length;
        const secObj = replies[base] && replies[base].layerSection;
        const section = secObj && secObj._value;
        const visReply = replies[base + 1];
        const kindReply = replies[base + 2];
        const idReply = replies[base + 3];
        const lockReply = replies[base + 4];
        const visible = !!(visReply && visReply.visible);
        const locked = _layerLockedByDescriptor(lockReply);
        if (section === "layerSectionStart") {
          parents.push({ visible, locked });
          continue;
        }
        if (section === "layerSectionEnd") {
          parents.pop();
          continue;
        }
        let shown = visible;
        let effectiveLocked = locked;
        for (let i = 0; i < parents.length; i++) {
          shown = shown && parents[i].visible;
          effectiveLocked = effectiveLocked || parents[i].locked;
        }
        if (!shown) continue;
        // layerKind === 3 is Type layer; fall back to full descriptor only if a stub omits layerKind
        const kind = kindReply && kindReply.layerKind;
        if (kind !== undefined ? kind !== 3 : true) {
          if (kind !== undefined) continue;
          const full = get([{ _ref: "layer", _index: indices[k] }]);
          if (!full || !full.textKey) continue;
          const id = integerValue(full.layerID);
          if (skipIds.indexOf(id) !== -1) continue;
          const box = needBoxes ? _layerBoxFromDescriptor(full) : true;
          if (box) found.push({ id, box: needBoxes ? box : null, neighbour: true, locked: effectiveLocked || _layerLockedByDescriptor(full), rect: null });
          continue;
        }
        if (!idReply || idReply._obj === "error" || idReply.layerID === undefined) continue;
        const id = integerValue(idReply.layerID);
        if (skipIds.indexOf(id) !== -1) continue;
        matched.push({ id, index: indices[k], locked: effectiveLocked });
      }
    }
    if (matched.length) {
      if (!needBoxes) {
        for (let i = 0; i < matched.length; i++) {
          found.push({ id: matched[i].id, box: null, neighbour: true, locked: matched[i].locked, rect: null });
        }
      } else {
        // Fetch boundsNoEffects only for the visible text layers, in one batch
        const boxReplies = getMany(matched.map((entry) => [{ _property: "boundsNoEffects" }, { _ref: "layer", _id: entry.id }]));
        for (let i = 0; i < matched.length; i++) {
          let box = boxReplies[i] && boxReplies[i]._obj !== "error" ? _layerBoxFromDescriptor(boxReplies[i]) : null;
          if (!box) {
            try {
              const fallback = get([{ _property: "bounds" }, { _ref: "layer", _id: matched[i].id }]);
              box = _layerBoxFromDescriptor(fallback);
            } catch (e) {}
          }
          if (box) found.push({ id: matched[i].id, box, neighbour: true, locked: matched[i].locked, rect: null });
        }
      }
    }
  } catch (walkError) {}
  return found;
}

// Runs fn on the page without its lettering, as the wand must read it: a text
// in the bubble leaves holes in the marquee and, touching the outline, cuts the
// bubble in two.
function _withoutLettering(fn) {
  const ids = _textNeighbours([], false).map((text) => text.id);
  try {
    _setLayerVisibilityByIds(ids, false, true);
  } catch (hideError) {}
  try {
    return fn();
  } finally {
    try {
      // Layers were hidden synchronously inside this scope: skip per-layer existence checks
      _setLayerVisibilityByIds(ids, true, true);
    } catch (showError) {}
  }
}

// Centres the active text layer on `rect`, fitting a box frame to it first
// when asked (see host.js). False when the text has no visible pixels.
function _placeLayerInRect(rect, resize, padding, resolution) {
  if (resize) {
    const textKey = _getLayerTextKey();
    if (!_textKeyIsPointText(textKey)) {
      const vertical = _textKeyIsVertical(textKey);
      const res = resolution > 0 ? resolution : _bubbleDocumentResolution();
      const width = _calculateSelectionDimensions(rect, padding, vertical).width;
      _setTextBoxSize(width, (vertical ? rect.width : rect.height) * 3, vertical, res);
      const measured = _currentLayerBox();
      if (measured) {
        let size = NaN;
        try {
          size = _displayedTextSize(textKey ? jamText.fromLayerTextObject(textKey) : null, res).pixels;
        } catch (sizeError) {}
        if (!(size > 0)) size = 20;
        _setTextBoxSize(width, (vertical ? measured.width : measured.height) + size + 2, vertical, res);
      }
    }
  }
  const current = _currentLayerBox();
  if (!current) return false;
  const offsetX = rect.xMid - current.xMid;
  const offsetY = rect.yMid - current.yMid;
  if (offsetX || offsetY) _moveLayer(offsetX, offsetY);
  return true;
}

// Finds the bubble of each new text and centres it (see host.js)
function _autoCenterLayers(created, data) {
  const mode = data.autoCenter;
  const resize = !!data.resizeTextBox;
  const padding = data.padding || 0;
  let docSize = { width: 0, height: 0 };
  let resolution = 72;
  try {
    const metrics = _getDocumentMetrics();
    docSize = { width: metrics.width, height: metrics.height };
    if (metrics.resolution > 0) resolution = metrics.resolution;
  } catch (sizeError) {}
  const items = [];
  // Read each created layer's box and textKey by id in one batch (no layer switching)
  const itemTargets = [];
  for (let i = 0; i < created.length; i++) {
    const ref = { _ref: "layer", _id: created[i] };
    itemTargets.push([{ _property: "boundsNoEffects" }, ref], [{ _property: "textKey" }, ref]);
  }
  const itemReplies = getMany(itemTargets);
  for (let i = 0; i < created.length; i++) {
    try {
      const boxReply = itemReplies[i * 2];
      const textReply = itemReplies[i * 2 + 1];
      const box = boxReply && boxReply._obj !== "error" ? _layerBoxFromDescriptor(boxReply) : null;
      if (box) {
        let sizePixels = NaN;
        try {
          const textKey = textReply && textReply.textKey;
          if (textKey) sizePixels = _displayedTextSize(jamText.fromLayerTextObject(textKey), resolution).pixels;
        } catch (sizeError) {}
        items.push({ id: created[i], box, sizePixels, rect: null, merged: null });
      }
    } catch (readError) {}
  }
  if (!items.length) return;
  const neighbours = _textNeighbours(created);
  items.forEach((item, i) => {
    const exclude = items.filter((other, j) => j !== i).map((other) => other.box).concat(neighbours.map((other) => other.box));
    try {
      const probed = _probeBubble(item.box, item.sizePixels, exclude, docSize);
      if (probed.best) item.rect = _openedBubble(probed.best, item.box);
      else item.merged = probed.loose;
    } catch (probeError) {}
  });
  const moves = [];
  if (mode === "multi") {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.rect || !item.merged) continue;
      const merged = item.merged;
      const candidates = items.filter((other, j) => j !== i && !other.rect).concat(neighbours.filter((other) => !other.rect));
      const group = [item];
      candidates.forEach((other) => {
        if (_containsPoint(merged, other.box.xMid, other.box.yMid, 1) && _wandCoversBox(merged, other.box, docSize)) group.push(other);
      });
      try {
        _magicWandAt(merged.probeX, merged.probeY, _BUBBLE_WAND_TOLERANCE, docSize);
      } catch (rearmError) {
        continue;
      }
      const groupBoxes = group.map((member) => member.box);
      const rect = _openedBubble(merged, item.box, groupBoxes);
      if (group.length === 1) {
        item.rect = rect;
        continue;
      }
      const lobes = _splitBubble(rect, groupBoxes);
      group.forEach((member, j) => {
        member.rect = _tightLobe(merged, lobes[j], member.box, docSize) || lobes[j];
        if (member.neighbour && !member.locked) moves.push(member);
      });
    }
  }
  try {
    _deselect();
  } catch (deselectError) {}
  items.concat(moves).forEach((target) => {
    if (!target.rect) return;
    try {
      _selectLayerById(target.id);
      if (target.neighbour) _placeLayerInRect(target.rect, false, 0, resolution);
      else _placeLayerInRect(target.rect, resize, padding, resolution);
    } catch (placeError) {}
  });
}

// Centring right after a paste, inside the paste's own history state; the
// selection and active layer end as the paste left them (see host.js)
function _autoCenterCreated(ids, data) {
  if (!_autoCenterEnabled(data)) return;
  const created = (ids || []).filter((id) => id !== null && id !== undefined);
  if (!created.length) return;
  const active = _safeActiveLayerId();
  const saved = _saveSelectionState();
  try {
    _autoCenterLayers(created, data);
  } catch (autoCenterError) {}
  _restoreSelectionState(saved, false);
  try {
    _selectLayerById(active !== null ? active : created[created.length - 1]);
  } catch (reselectError) {}
}

// Selected layers as {id, text}; the active layer when nothing is reported
function _targetLayerEntries() {
  const targetIds = _getTargetLayerIds();
  const ids = targetIds && targetIds.length ? targetIds : [_getActiveLayerId()];
  if (!ids.length) return [];
  const replies = getMany(ids.map((id) => [{ _property: "layerKind" }, { _ref: "layer", _id: id }]));
  return ids.map((id, i) => {
    const reply = replies[i];
    if (reply && reply._obj !== "error" && reply.layerKind !== undefined) {
      return { id, text: reply.layerKind === 3 };
    }
    let text = false;
    try {
      text = !!get([{ _property: "textKey" }, { _ref: "layer", _id: id }]).textKey;
    } catch (textError) {
      text = false;
    }
    return { id, text };
  });
}

// Double (or chained) bubble: one selected text per lobe (see host.js).
// Answers an error code for the panel, "" when done.
function _splitDoubleBubble(entries, resize, padding) {
  const outcome = { result: "", consumed: false };
  const docSize = _bubbleDocumentSize();
  const user = _usableBubble(_liveSelectionBounds(), docSize);
  const items = [];
  for (let i = 0; i < entries.length; i++) {
    _selectLayerById(entries[i].id);
    const box = _currentLayerBox();
    if (!box) {
      outcome.result = "doubleBubbleEmpty";
      return outcome;
    }
    items.push({ id: entries[i].id, box, sizePixels: _currentDisplayedTextPixels(), rect: null });
  }
  const boxes = items.map((item) => item.box);
  let merged = null;
  const userHoldsAll = !!user && items.every((item) => _containsPoint(user, item.box.xMid, item.box.yMid, 1));
  if (userHoldsAll) {
    merged = { rect: _openedBubble(user, null, boxes), probe: null };
    outcome.consumed = true;
  } else {
    let missing = false;
    items.forEach((item, i) => {
      const exclude = items.filter((other, j) => j !== i).map((other) => other.box);
      const own = _probeBubble(item.box, item.sizePixels, exclude, docSize).best;
      if (own) item.rect = _openedBubble(own, item.box);
      else missing = true;
    });
    if (missing) {
      let whole = _probeBubble(_unionRect(boxes), items[0].sizePixels, [], docSize).best;
      if (whole && !items.every((item) => _containsPoint(whole, item.box.xMid, item.box.yMid, 1))) whole = null;
      if (!whole) {
        outcome.result = "doubleBubbleNotFound";
        return outcome;
      }
      merged = { rect: _openedBubble(whole, null, boxes), probe: whole };
    }
  }
  if (merged) {
    const lobes = _splitBubble(merged.rect, boxes);
    items.forEach((item, i) => {
      item.rect = (merged.probe && _tightLobe(merged.probe, lobes[i], item.box, docSize)) || lobes[i];
    });
  }
  try {
    _deselect();
  } catch (deselectError) {}
  for (let i = 0; i < items.length; i++) {
    _selectLayerById(items[i].id);
    if (!_placeLayerInRect(items[i].rect, resize, padding)) {
      outcome.result = "doubleBubbleEmpty";
      return outcome;
    }
  }
  _selectLayersById(items.map((item) => item.id));
  return outcome;
}

function _alignTextLayersToDoubleBubble(state) {
  const saved = _saveSelectionState();
  let outcome = { result: "", consumed: false };
  try {
    outcome = _splitDoubleBubble(state.entries || [], state.resize, state.padding);
  } catch (splitError) {
    outcome.result = "scriptError: " + (splitError && splitError.message ? splitError.message : splitError);
  }
  _restoreSelectionState(saved, outcome.consumed && !outcome.result);
  return outcome.result;
}

// Stroke of the active layer (or of the layer at layerIndex, so FontScanR
// never changes the active layer). Never throws.
function _getLayerStroke(layerIndex) {
  try {
    const reference = typeof layerIndex === "number" ? { _ref: "layer", _index: layerIndex } : TARGET_LAYER;
    return _strokeFromLayerEffects(get([{ _property: "layerEffects" }, reference]).layerEffects);
  } catch (strokeError) {
    return null;
  }
}

// The stroke in a layerEffects descriptor already read, as host.js answers
// it. Never throws.
function _strokeFromLayerEffects(fx) {
  try {
    if (!fx) return null;

    let fr = fx.frameFX || null;
    if (!fr) {
      // Newer Photoshop versions store duplicated strokes in a list
      const multi = fx.frameFXMulti;
      if (Array.isArray(multi) && multi.length > 0) fr = multi[0];
    }
    if (!fr) return null;

    // Gradient/pattern strokes have no solid color, and grayscale documents
    // store the color as gray instead of RGB
    let color = { r: 0, g: 0, b: 0 };
    try {
      const col = fr.color;
      if (col && "red" in col) {
        color = { r: unitValue(col.red), g: unitValue("grain" in col ? col.grain : col.green), b: unitValue(col.blue) };
      } else if (col && "gray" in col) {
        const grayValue = Math.round(255 * (1 - unitValue(col.gray) / 100));
        color = { r: grayValue, g: grayValue, b: grayValue };
      }
    } catch (colorError) {}

    const enabled = typeof fr.enabled === "boolean" ? fr.enabled : true;
    let position = "other";
    try {
      position = fr.style && fr.style._value === "outsetFrame" ? "outer" : "other";
    } catch (positionError) {}
    let size = 0;
    if (fr.size != null) size = unitValue(fr.size);
    let opacity = 100;
    if (fr.opacity != null) opacity = unitValue(fr.opacity);

    return { enabled, position, size, opacity, color };
  } catch (strokeError) {
    return null;
  }
}

// Apply or update a stroke on the active layer; position is forced to outer
function _strokeDescriptor(stroke) {
  if (!stroke || stroke.enabled === false || (stroke.size <= 0 && stroke.enabled !== true)) return null;
  return {
    _obj: "set",
    _target: [{ _ref: "property", _property: "layerEffects" }, TARGET_LAYER],
    to: {
      _obj: "layerEffects",
      scale: { _unit: "percentUnit", _value: 100 },
      frameFX: {
        _obj: "frameFX",
        enabled: true,
        present: true,
        showInDialog: true,
        style: { _enum: "frameStyle", _value: "outsetFrame" },
        paintType: { _enum: "frameFill", _value: "solidColor" },
        mode: { _enum: "blendMode", _value: "normal" },
        size: px(stroke.size || 3),
        opacity: { _unit: "percentUnit", _value: stroke.opacity || 100 },
        color: { _obj: "RGBColor", red: stroke.color.r, grain: stroke.color.g, blue: stroke.color.b },
      },
    },
  };
}

function _setLayerStroke(stroke) {
  const desc = _strokeDescriptor(stroke);
  if (desc) play(desc);
}

function _setTextStyleOverride(featureName, key, value) {
  play({
    _obj: "set",
    _target: [{ _ref: "property", _property: "textStyle" }, TARGET_TEXT_LAYER],
    to: { _obj: "textStyle", textOverrideFeatureName: featureName, typeStyleOperationType: 3, [key]: px(value) },
  });
}

function _setDiacXOffset(val) {
  _setTextStyleOverride(808466486, "diacXOffset", val);
}

function _setMarkYOffset(val) {
  _setTextStyleOverride(808466488, "markYDistFromBaseline", val);
}

// True when every style range of `textKey` already has this value (in pixels):
// setting it again would only cost another full text relayout.
function _textKeyStyleAlready(textKey, key, value) {
  const ranges = textKey && textKey.textStyleRange;
  if (!Array.isArray(ranges) || !ranges.length) return false;
  return ranges.every((range) => {
    const current = range.textStyle && range.textStyle[key];
    return current && current._unit === "pixelsUnit" && Math.abs(current._value - value) < 1e-6;
  });
}

// A text make/set resets diacritic offsets to Photoshop's defaults (0 and 100),
// so skip defaults entirely (saving 2 full textKey reads and 2 relayouts on
// virtually every paste/apply). When non-default values are requested, read
// textKey at most once.
function _applyMiddleEast(textStyle) {
  if (!textStyle) return;
  const needDiac = textStyle.diacXOffset != null && textStyle.diacXOffset !== 0;
  const needMark = textStyle.markYDistFromBaseline != null && textStyle.markYDistFromBaseline !== 100;
  if (!needDiac && !needMark) return;
  let textKey = null;
  try {
    textKey = _getLayerTextKey();
  } catch (error) {}
  if (needDiac && !_textKeyStyleAlready(textKey, "diacXOffset", textStyle.diacXOffset)) {
    _setDiacXOffset(textStyle.diacXOffset);
  }
  if (needMark && !_textKeyStyleAlready(textKey, "markYDistFromBaseline", textStyle.markYDistFromBaseline)) {
    _setMarkYOffset(textStyle.markYDistFromBaseline);
  }
}

// Right-to-left text only lays out with the World-Ready (Optyca) composer;
// left-to-right keeps the composer of the style
function _setParagraphDirection(paragraphStyle, direction) {
  paragraphStyle.directionType = direction === "rtl" ? "dirRightToLeft" : "dirLeftToRight";
  if (direction === "rtl") paragraphStyle.textComposerEngine = "textOptycaComposer";
}

// Sets the direction of every paragraph of the active text layer, like the
// Paragraph panel: fonts, sizes, diacritic offsets and the box stay as they are
// A text set resets the diacritic offsets jamText cannot write: put back the
// ones that differ from Photoshop's defaults (0 and 100)
function _restoreMiddleEastOffsets(textStyle) {
  if (!textStyle) return;
  const diacOffset = textStyle.diacXOffset != null && textStyle.diacXOffset !== 0;
  const markOffset = textStyle.markYDistFromBaseline != null && textStyle.markYDistFromBaseline !== 100;
  if (diacOffset || markOffset) _applyMiddleEast(textStyle);
}

function _applyTextDirection(direction) {
  if (!direction) return;
  try {
    const paragraphStyle = {
      _obj: "paragraphStyle",
      directionType: { _enum: "directionType", _value: direction === "rtl" ? "dirRightToLeft" : "dirLeftToRight" },
    };
    if (direction === "rtl") paragraphStyle.textComposerEngine = { _enum: "textComposerEngine", _value: "textOptycaComposer" };
    play({
      _obj: "set",
      _target: [{ _ref: "property", _property: "paragraphStyle" }, TARGET_TEXT_LAYER],
      to: paragraphStyle,
    });
  } catch (e) {
    // Ignore errors if directionType is not supported on this PS version
  }
}

let fontListCache = null;

// app.fonts, as plain records. The application's fontList property returns
// the same list in one call; reading it through the DOM costs a native round
// trip per property and font (about a minute for a thousand fonts).
function _getFontList() {
  if (fontListCache) return fontListCache;
  const fontList = get([{ _property: "fontList" }, { _ref: "application", _enum: "ordinal", _value: "targetEnum" }]).fontList || {};
  const names = fontList.fontName || [];
  const list = [];
  for (let i = 0; i < names.length; i++) {
    list.push({
      name: names[i],
      postScriptName: fontList.fontPostScriptName[i],
      family: fontList.fontFamilyName[i],
      style: fontList.fontStyleName[i],
    });
  }
  fontListCache = list;
  return list;
}

function _buildRichTextRanges(baseRange, textRuns, textLength) {
  if (!baseRange || !baseRange.textStyle || !textRuns || !textRuns.length) return null;
  const ranges = [];
  let fonts = null;
  let offset = 0;
  for (let i = 0; i < textRuns.length; i++) {
    const run = textRuns[i] || {};
    const runText = run.text || "";
    const runLength = runText.length;
    if (!runLength) continue;
    const textStyle = _clone(baseRange.textStyle);
    if (run.bold || run.italic) {
      if (!fonts) fonts = _getFontList();
      resolveTypeRFontVariant(textStyle, run, fonts);
    }
    ranges.push({
      from: offset,
      to: offset + runLength,
      textStyle,
    });
    offset += runLength;
  }
  if (offset < textLength) {
    ranges.push({
      from: offset,
      to: textLength,
      textStyle: _clone(baseRange.textStyle),
    });
  }
  return ranges.length ? ranges : null;
}

function _applyRichTextRanges(textParams, textRuns, textLength) {
  if (!textParams || !textParams.layerText || !textRuns || !textRuns.length) return false;
  const baseRange = textParams.layerText.textStyleRange && textParams.layerText.textStyleRange[0];
  const ranges = _buildRichTextRanges(baseRange, textRuns, textLength);
  if (!ranges) return false;
  textParams.layerText.textStyleRange = ranges;
  return true;
}

function _bakeDirection(paragraphRanges, direction) {
  for (let p = 0; p < paragraphRanges.length; p++) {
    const paragraphRange = paragraphRanges[p] || {};
    const bakedStyle = paragraphRange.paragraphStyle || {};
    _setParagraphDirection(bakedStyle, direction);
    paragraphRange.paragraphStyle = bakedStyle;
    paragraphRanges[p] = paragraphRange;
  }
}

function _stripDirection(paragraphRanges) {
  for (let q = 0; q < paragraphRanges.length; q++) {
    const retryStyle = paragraphRanges[q].paragraphStyle || {};
    delete retryStyle.directionType;
    delete retryStyle.textComposerEngine;
  }
}

// Photoshop makes a layer right above the active one: a new text stays
// there, as before 3.0, so the active layer decides where it goes in the
// stack. Two cases move it: a text clipped by the active layer's clipping
// mask is released from it, and a text made under the document's "TypeR
// Clean" layer (the user on the page layer, the clean fill above it) is
// brought to the front, which Photoshop keeps inside the layer's folder
// (Layer > Arrange > Bring to Front): the fill would hide it (3.0.1 moved
// every text to the front, and 3.0.0 by a computed index, which misplaced
// texts under the clean layer). It only decides where the text sits, so a
// refusal must not fail the paste; Photoshop refuses the move when the
// layer is already in front.
const CLEAN_LAYER_NAME = "TypeR Clean";
const CLEAN_LAYER_REF = { _ref: "layer", _name: CLEAN_LAYER_NAME };

// Fallback when a non-pixel or nested layer shares the "TypeR Clean" name
function _cleanLayerAboveByDom(knownTextIndex) {
  try {
    const doc = ps.app && ps.app.activeDocument;
    const layers = Array.from((doc && doc.layers) || []);
    const clean = layers.find((layer) => layer.name === CLEAN_LAYER_NAME && layer.kind === "pixel");
    if (!clean) return false;
    const textIndex = typeof knownTextIndex === "number"
      ? knownTextIndex
      : integerValue(get([{ _property: "itemIndex" }, TARGET_LAYER]).itemIndex);
    const cleanIndex = integerValue(get([{ _property: "itemIndex" }, { _ref: "layer", _id: clean.id }]).itemIndex);
    return cleanIndex > textIndex;
  } catch (error) {
    return false;
  }
}

// The clean layer is a top-level pixel layer (smartPaste.js ensureCleanLayer).
// Lookup by name via ActionManager is O(1) instead of scanning every DOM layer.
function _cleanLayerAbove() {
  try {
    const replies = getMany([
      [{ _property: "itemIndex" }, TARGET_LAYER],
      [{ _property: "layerKind" }, CLEAN_LAYER_REF],
      [{ _property: "itemIndex" }, CLEAN_LAYER_REF],
      [{ _property: "parentLayerID" }, CLEAN_LAYER_REF],
    ]);
    const textIndex = replies[0] && replies[0]._obj !== "error" && replies[0].itemIndex !== undefined
      ? integerValue(replies[0].itemIndex)
      : null;
    const kindReply = replies[1];
    if (kindReply && kindReply._obj === "error") return false;
    if (kindReply && kindReply.layerKind === 1 && replies[2] && replies[2]._obj !== "error" && replies[2].itemIndex !== undefined) {
      const parentReply = replies[3];
      const nested = parentReply && parentReply._obj !== "error" && typeof parentReply.parentLayerID === "number" && parentReply.parentLayerID > 0;
      if (!nested && textIndex !== null) return integerValue(replies[2].itemIndex) > textIndex;
    }
    return _cleanLayerAboveByDom(textIndex);
  } catch (error) {
    return _cleanLayerAboveByDom(null);
  }
}

function _raiseNewTextLayer(skipCleanCheck) {
  let clipped = false;
  let cleanAbove = false;
  let needDomFallback = false;
  let knownTextIndex = null;
  if (skipCleanCheck) {
    try {
      clipped = !!get([{ _property: "group" }, TARGET_LAYER]).group;
    } catch (releaseError) {
      if (!(releaseError instanceof PhotoshopError)) console.warn("TypeR: clipping release", (releaseError && releaseError.message) || releaseError);
    }
  } else {
    try {
      const replies = getMany([
        [{ _property: "group" }, TARGET_LAYER],
        [{ _property: "itemIndex" }, TARGET_LAYER],
        [{ _property: "layerKind" }, CLEAN_LAYER_REF],
        [{ _property: "itemIndex" }, CLEAN_LAYER_REF],
        [{ _property: "parentLayerID" }, CLEAN_LAYER_REF],
      ]);
      clipped = !!(replies[0] && replies[0]._obj !== "error" && replies[0].group);
      knownTextIndex = replies[1] && replies[1]._obj !== "error" && replies[1].itemIndex !== undefined
        ? integerValue(replies[1].itemIndex)
        : null;
      const kindReply = replies[2];
      if (kindReply && kindReply._obj === "error") {
        cleanAbove = false;
      } else if (kindReply && kindReply.layerKind === 1 && replies[3] && replies[3]._obj !== "error" && replies[3].itemIndex !== undefined) {
        const parentReply = replies[4];
        const nested = parentReply && parentReply._obj !== "error" && typeof parentReply.parentLayerID === "number" && parentReply.parentLayerID > 0;
        if (nested || knownTextIndex === null) {
          needDomFallback = true;
        } else {
          cleanAbove = integerValue(replies[3].itemIndex) > knownTextIndex;
        }
      } else {
        needDomFallback = true;
      }
    } catch (checkError) {
      if (!(checkError instanceof PhotoshopError)) console.warn("TypeR: stack check", (checkError && checkError.message) || checkError);
    }
  }
  if (clipped) {
    try {
      play({ _obj: "ungroup", _target: [TARGET_LAYER] });
    } catch (releaseError) {
      if (!(releaseError instanceof PhotoshopError)) console.warn("TypeR: clipping release", (releaseError && releaseError.message) || releaseError);
    }
  }
  if (needDomFallback) {
    cleanAbove = _cleanLayerAboveByDom(knownTextIndex);
  }
  if (!cleanAbove) return;
  try {
    play({ _obj: "move", _target: [TARGET_LAYER], to: { _ref: "layer", _enum: "ordinal", _value: "front" } });
  } catch (moveError) {
    if (!(moveError instanceof PhotoshopError)) console.warn("TypeR: raise", (moveError && moveError.message) || moveError);
  }
}

function _makeTextLayer(textProps, skipRaise, skipCleanCheck) {
  const result = play({ _obj: "make", _target: [{ _ref: "textLayer" }], using: jamText.toLayerTextObject(textProps) });
  if (!skipRaise) _raiseNewTextLayer(skipCleanCheck);
  return result;
}

function _createAndSetLayerText(data, width, height, resolution) {
  const res = resolution > 0 ? resolution : _getDocumentResolution();
  const style = _scaleStyleForPunctuationOnlyText(_resolveStyleSizeForDocument(_ensureStyle(data.style)), data.text);
  if (data.textSizeOverride > 0) {
    _overrideStyleTextSize(style, data.textSizeOverride);
  }
  style.textProps.layerText.textKey = _normalizeTextKey(data.text);
  style.textProps.layerText.textStyleRange[0].to = data.text.length;
  style.textProps.layerText.paragraphStyleRange[0].to = data.text.length;
  _applyRichTextRanges(style.textProps, data.richTextRuns, data.text.length);
  const sizeProp = style.textProps.layerText.textStyleRange[0].textStyle.size;
  if (typeof sizeProp !== "number") {
    try {
      const textParams = _getLayerText();
      _hostState.fallbackTextSize = _liveTextSize(textParams);
    } catch (error) {}
    style.textProps.layerText.textStyleRange[0].textStyle.size = _hostState.fallbackTextSize;
  }
  // A style taken from a vertical text makes vertical text (see host.js)
  const vertical = _styleIsVertical(style);
  style.textProps.layerText.orientation = vertical ? "vertical" : "horizontal";
  style.textProps.layerText.textShape = [
    {
      textType: "box",
      orientation: vertical ? "vertical" : "horizontal",
      bounds: {
        top: 0,
        left: 0,
        right: _convertPixelToPoint(vertical ? height : width, res),
        bottom: _convertPixelToPoint(vertical ? width : height, res),
      },
    },
  ];
  // Direction baked into the make call (see host.js)
  let directionBaked = false;
  if (data.direction && style.textProps.layerText.paragraphStyleRange) {
    _bakeDirection(style.textProps.layerText.paragraphStyleRange, data.direction);
    directionBaked = true;
  }
  try {
    _makeTextLayer(style.textProps);
  } catch (makeError) {
    if (!directionBaked) throw makeError;
    _stripDirection(style.textProps.layerText.paragraphStyleRange);
    _makeTextLayer(style.textProps);
    directionBaked = false;
  }
  _applyMiddleEast(style.textProps.layerText.textStyleRange[0].textStyle);
  if (style.stroke) {
    _setLayerStroke(style.stroke);
  }
  if (data.direction && !directionBaked) {
    _applyTextDirection(data.direction);
  }
  return {
    vertical,
    size: style.textProps.layerText.textStyleRange[0].textStyle.size,
    resolution: res,
  };
}

// Keep the requested paragraph type even when Photoshop's automatic box
// clips or rewraps the already composed lines. Size in displayed pixels,
// including glyph bearings/leading, then restore the original ink position.
function _smartConvertToParagraph(opts) {
  var before = _currentLayerBox();
  var size = opts && opts.sizePx > 0 ? opts.sizePx : _currentDisplayedTextPixels();
  if (!(size > 0)) size = 24;
  var resolution = opts && opts.resolution > 0 ? opts.resolution : 0;
  _changeToBoxText();
  var after = _currentLayerBox();
  var enlarged = false;
  var vertical = opts && opts.vertical !== undefined ? !!opts.vertical : false;
  if (before && after) {
    // The side the lines wrap at grows: the height of a vertical text
    if (!opts || opts.vertical === undefined) vertical = _activeTextIsVertical();
    var width = (vertical ? before.height : before.width) + size * 2;
    for (var attempt = 0; attempt < 3 &&
        (Math.abs(before.width - after.width) > 1.5 || Math.abs(before.height - after.height) > 1.5); attempt++) {
      _setTextBoxSize(width, (vertical ? before.width : before.height) + size * 2, vertical, resolution);
      after = _currentLayerBox();
      if (!after) break;
      enlarged = true;
      width *= 1.5;
    }

  }
  // In a frame large enough for every line, a paragraph text may still be a
  // little wider than the point text with the same lines: "Roman Hanging
  // Punctuation", on in many styles, lets a hyphen, a comma or a period at
  // the end of a line hang out of the frame, which moves that line by part of
  // the mark. That is no re-wrap: a line that wraps adds a line, and the
  // height changes.
  // (A vertical text: its columns stack along the width, and the mark hangs
  // below the frame.)
  var stacked = !!(before && after) && Math.abs(vertical ? before.width - after.width : before.height - after.height);
  var along = !!(before && after) && Math.abs(vertical ? before.height - after.height : before.width - after.width);
  var hanging = !!(enlarged && before && after && stacked <= 1.5 && along <= Math.max(1.5, size * 0.5));
  // A failed fit must roll the smart commit back and use its classic
  // fallback, never leave clipped text or silently switch to point text.
  if (before && !hanging && (!after || Math.abs(before.width - after.width) > 1.5 || Math.abs(before.height - after.height) > 1.5)) {
    throw new Error("Paragraph text could not preserve the composed lines");
  }
  if (!(opts && opts.skipRestoreMove) && before && after && (Math.abs(before.left - after.left) > 0.01 || Math.abs(before.top - after.top) > 0.01)) {
    _moveLayer(before.left - after.left, before.top - after.top);
  }
  return after;
}

function _setTextBoxSize(width, height, knownVertical, resolution, returnBounds) {
  // The layer keeps the way it runs (see host.js)
  const vertical = knownVertical !== undefined ? !!knownVertical : _activeTextIsVertical();
  const res = resolution > 0 ? resolution : _getDocumentResolution();
  const box = [
    {
      textType: "box",
      orientation: vertical ? "vertical" : "horizontal",
      bounds: {
        top: 0,
        left: 0,
        right: _convertPixelToPoint(vertical ? height : width, res),
        bottom: _convertPixelToPoint(vertical ? width : height, res),
      },
    },
  ];
  if (returnBounds) {
    const replies = playMany([
      { _obj: "set", _target: [TARGET_LAYER], to: jamText.toLayerTextObject({ layerText: { textShape: box } }) },
      { _obj: "get", _target: [{ _property: "bounds" }, TARGET_LAYER] },
    ]);
    return replies && replies[1] && replies[1].bounds
      ? _getBoundsFromDescriptor(replies[1].bounds)
      : _getCurrentTextLayerBounds();
  }
  _setLayerText({ layerText: { textShape: box } }, true);
  return null;
}

function _checkSelection(options, info = {}) {
  const selection = info.bounds || _getCurrentSelectionBounds(info);
  if (selection === undefined) {
    return { error: "noSelection" };
  }

  let adjustAmount = 0;
  let adaptiveOpen = false;
  if (options && options.adjustAmount !== undefined) adjustAmount = options.adjustAmount;
  if (options && options.adaptiveOpen) adaptiveOpen = true;

  let adjustedSelection = selection;
  if (adaptiveOpen) {
    if (!info.solid) adjustedSelection = _getAdaptiveOpenedSelectionBounds(selection, options.holes);
  } else if (adjustAmount !== 0) {
    adjustedSelection = _getAdjustedSelectionBounds(selection, adjustAmount);
  }
  if (!adjustedSelection || adjustedSelection.width * adjustedSelection.height < 200) {
    return { error: "smallSelection" };
  }

  return adjustedSelection;
}

function _getTargetLayerIds() {
  const doc = get([{ _property: "targetLayersIDs" }, TARGET_DOCUMENT]);
  if (!Array.isArray(doc.targetLayersIDs)) return null;
  return doc.targetLayersIDs.map((reference) => reference._id);
}

function _forEachSelectedLayer(action, preloadedIds) {
  const selectedLayers = preloadedIds !== undefined ? (preloadedIds || []) : (_getTargetLayerIds() || []);
  if (selectedLayers.length > 1) {
    for (let j = 0; j < selectedLayers.length; j++) {
      _selectLayerById(selectedLayers[j]);
      action(selectedLayers[j]);
    }
    play({ _obj: "select", _target: selectedLayers.map((id) => ({ _ref: "layer", _id: id })) });
  } else if (selectedLayers.length === 1) {
    action(selectedLayers[0]);
  }
  return selectedLayers.length;
}

/* ========================================================= */
/* =================== full apply methods ================== */
/* ========================================================= */

function _setActiveLayerText(payload) {
  if (!payload) return "";
  if (!hasDocument()) return "doc";
  const dataText = payload.text;
  const dataRuns = payload.richTextRuns;

  // "Paste text to the current layer" is deliberately content-only: only the
  // contents change, never a font, size, paragraph, box or position. Only a
  // right-to-left panel also sets the direction, so Arabic text never stays in
  // a left-to-right layer.
  if (payload.contentOnly && (!dataRuns || !dataRuns.length)) {
    if (!_layerIsTextLayer()) return "layer";
    _forEachSelectedLayer(() => {
      _setTextContentsOnly(_normalizeTextKey(dataText));
      if (payload.direction === "rtl") _applyTextDirection("rtl");
    });
    return "";
  }

  // Batch layer kind, document metrics, target layers, and active layer bounds/textKey
  // into one batchPlay round-trip (eliminates 4 separate calls on the common single-layer apply).
  const initReplies = getMany([
    [{ _property: "layerKind" }, TARGET_LAYER],
    [{ _property: "resolution" }, TARGET_DOCUMENT],
    [{ _property: "width" }, TARGET_DOCUMENT],
    [{ _property: "height" }, TARGET_DOCUMENT],
    [{ _property: "targetLayersIDs" }, TARGET_DOCUMENT],
    [{ _property: "bounds" }, TARGET_LAYER],
    [{ _property: "textKey" }, TARGET_LAYER],
  ]);
  const initKind = initReplies[0] && initReplies[0]._obj !== "error" ? initReplies[0].layerKind : undefined;
  const initTextKey = initReplies[6] && initReplies[6]._obj !== "error" ? initReplies[6].textKey : null;
  if (initKind !== undefined ? initKind !== 3 : !initTextKey) return "layer";
  const resolution = (initReplies[1] && initReplies[1]._obj !== "error" && unitValue(initReplies[1].resolution)) || 72;
  const docWidth = _documentDimensionPixels(initReplies[2] && initReplies[2].width, resolution);
  const docHeight = _documentDimensionPixels(initReplies[3] && initReplies[3].height, resolution);
  const docMetrics = (docWidth > 0 && docHeight > 0)
    ? { resolution, width: docWidth, height: docHeight }
    : _getDocumentMetrics();
  const targetIds = _parseTargetLayerIdsFromReply(initReplies[4]);
  const singleLayerPreload = !targetIds || targetIds.length <= 1;

  const baseStyle = payload.style
    ? _resolveStyleSizeForDocument(_clone(payload.style), docMetrics.width)
    : payload.style;
  let dataStyle = baseStyle;
  let targetTextLength = 0;

  let usedPreload = false;
  _forEachSelectedLayer(() => {
    let oldBounds;
    let initialTextKey;
    if (singleLayerPreload && !usedPreload && (initReplies[5] && initReplies[5].bounds) && initTextKey) {
      usedPreload = true;
      oldBounds = _getBoundsFromDescriptor(initReplies[5].bounds);
      initialTextKey = initTextKey;
    } else {
      const initial = getMany([
        [{ _property: "bounds" }, TARGET_LAYER],
        [{ _property: "textKey" }, TARGET_LAYER],
      ]);
      oldBounds = (initial[0] && initial[0].bounds) ? _getBoundsFromDescriptor(initial[0].bounds) : _getCurrentTextLayerBounds();
      initialTextKey = initial[1] && initial[1].textKey;
    }
    const isPoint = _textKeyIsPointText(initialTextKey);
    const targetPoint = _resolveStylePointText(dataStyle, isPoint);
    // Stay in point mode when no frame was requested (see host.js).
    const keepPoint = isPoint && targetPoint;
    const convertToBox = isPoint && !keepPoint;
    if (convertToBox) _changeToBoxText();
    const oldTextParams = _firstTextRun(convertToBox ? null : initialTextKey);
    // A style-only apply has no text of its own: each layer keeps its text.
    // Each layer works on its own copy: the text ranges, the size and the
    // anti-aliasing written below must not reach the next selected layer
    dataStyle = _scaleStyleForPunctuationOnlyText(baseStyle ? _clone(baseStyle) : baseStyle, dataText || oldTextParams.layerText.textKey);
    if (payload.preserveActiveTextSize && dataStyle && oldTextParams.layerText.textStyleRange &&
        oldTextParams.layerText.textStyleRange[0] && oldTextParams.layerText.textStyleRange[0].textStyle) {
      _overrideStyleTextSize(dataStyle, _liveTextSize(oldTextParams));
    }
    let newTextParams;
    if (dataText && dataStyle) {
      newTextParams = dataStyle.textProps;
      if (newTextParams.layerText.textStyleRange[0].textStyle.size == null &&
          oldTextParams.layerText.textStyleRange &&
          oldTextParams.layerText.textStyleRange[0] &&
          oldTextParams.layerText.textStyleRange[0].textStyle.size != null) {
        newTextParams.layerText.textStyleRange[0].textStyle.size = _liveTextSize(oldTextParams);
      }
      newTextParams.layerText.textKey = _normalizeTextKey(dataText);
      newTextParams.layerText.textStyleRange[0].to = dataText.length;
      newTextParams.layerText.paragraphStyleRange[0].to = dataText.length;
      targetTextLength = dataText.length;
      _applyRichTextRanges(newTextParams, dataRuns, targetTextLength);
    } else if (dataText) {
      newTextParams = {
        layerText: {
          textKey: _normalizeTextKey(dataText),
        },
      };
      if (oldTextParams.layerText.textStyleRange && oldTextParams.layerText.textStyleRange[0]) {
        newTextParams.layerText.textStyleRange = [_displayedTextRange(oldTextParams.layerText.textStyleRange[0], oldTextParams.layerText)];
        newTextParams.layerText.textStyleRange[0].to = dataText.length;
      }
      if (oldTextParams.layerText.paragraphStyleRange && oldTextParams.layerText.paragraphStyleRange[0]) {
        // Minimal paragraph style without directionType to avoid RTL issues
        const oldParagraphStyle = oldTextParams.layerText.paragraphStyleRange[0].paragraphStyle || {};
        const newParagraphStyle = {};
        for (let i = 0; i < _SAFE_PARAGRAPH_PROPS.length; i++) {
          const prop = _SAFE_PARAGRAPH_PROPS[i];
          if (oldParagraphStyle[prop] !== undefined) newParagraphStyle[prop] = oldParagraphStyle[prop];
        }
        newTextParams.layerText.paragraphStyleRange = [{
          from: 0,
          to: dataText.length,
          paragraphStyle: newParagraphStyle,
        }];
      }
      targetTextLength = dataText.length;
      _applyRichTextRanges(newTextParams, dataRuns, targetTextLength);
    } else if (dataStyle) {
      const text = oldTextParams.layerText.textKey || "";
      newTextParams = dataStyle.textProps;
      newTextParams.layerText.textStyleRange[0].to = text.length;
      newTextParams.layerText.paragraphStyleRange[0].to = text.length;
      targetTextLength = text.length;
    }
    const retainedShape = oldTextParams.layerText.textShape && oldTextParams.layerText.textShape[0];
    if (isPoint && !keepPoint && retainedShape && retainedShape.bounds) {
      const oldTextStyle = oldTextParams.layerText.textStyleRange &&
        oldTextParams.layerText.textStyleRange[0] &&
        oldTextParams.layerText.textStyleRange[0].textStyle;
      const styleTextStyle = dataStyle &&
        dataStyle.textProps &&
        dataStyle.textProps.layerText &&
        dataStyle.textProps.layerText.textStyleRange &&
        dataStyle.textProps.layerText.textStyleRange[0] &&
        dataStyle.textProps.layerText.textStyleRange[0].textStyle;
      const oldSize = oldTextStyle && oldTextStyle.size;
      const newSize = styleTextStyle && styleTextStyle.size != null ? styleTextStyle.size : oldSize;
      let widthScale = oldSize && newSize ? newSize / oldSize : 1;
      if (!(widthScale > 0)) widthScale = 1;
      if (widthScale < 1) widthScale = 1;
      const bounds = retainedShape.bounds;
      const currentWidth = bounds.right - bounds.left;
      const currentHeight = bounds.bottom - bounds.top;
      const oldWidthPoints = typeof oldBounds.width === "number" ? _convertPixelToPoint(oldBounds.width, resolution) : currentWidth;
      const oldHeightPoints = typeof oldBounds.height === "number" ? _convertPixelToPoint(oldBounds.height, resolution) : currentHeight;
      let targetWidth = currentWidth * widthScale;
      let targetHeight = currentHeight * widthScale;
      if (targetWidth < oldWidthPoints * widthScale) targetWidth = oldWidthPoints * widthScale;
      const minWidthPadding = (newSize || oldSize || 12) * 0.5;
      if (targetWidth < oldWidthPoints + minWidthPadding) targetWidth = oldWidthPoints + minWidthPadding;
      const minHeightPadding = (newSize || oldSize || 12) * 0.75;
      if (targetHeight < oldHeightPoints * widthScale) targetHeight = oldHeightPoints * widthScale;
      if (targetHeight < oldHeightPoints + minHeightPadding) targetHeight = oldHeightPoints + minHeightPadding;
      bounds.right = bounds.left + targetWidth;
      bounds.bottom = bounds.top + targetHeight;
    }
    // Applying a style carries its anti-aliasing mode to the layer; legacy
    // styles without one keep the layer's
    const styleAntiAlias = dataStyle && dataStyle.textProps && dataStyle.textProps.layerText &&
      dataStyle.textProps.layerText.antiAlias;
    newTextParams.layerText.antiAlias = styleAntiAlias || oldTextParams.layerText.antiAlias || "antiAliasSmooth";
    if (retainedShape) {
      if (keepPoint) delete newTextParams.layerText.textShape;
      else newTextParams.layerText.textShape = [retainedShape];
      // The layer keeps the way it runs, whatever the style says: a style
      // changes a text's look, not its orientation
      if (retainedShape.orientation) newTextParams.layerText.orientation = retainedShape.orientation;
    }
    newTextParams.typeUnit = oldTextParams.typeUnit;

    let userDirection = payload.direction;
    if (userDirection === "") userDirection = null;
    let directionBaked = false;
    if (userDirection && newTextParams.layerText.paragraphStyleRange) {
      _bakeDirection(newTextParams.layerText.paragraphStyleRange, userDirection);
      directionBaked = true;
    }

    // Non-point layers are measured in an oversized box set in the same call
    // when the text itself changes (see host.js)
    const boxShapeRef = newTextParams.layerText.textShape && newTextParams.layerText.textShape[0];
    let measureBoxBounds = null;
    if (!isPoint && boxShapeRef && boxShapeRef.bounds && dataText) {
      const measureSpan = _getMeasureBoxSpanPoints(docMetrics);
      measureBoxBounds = {
        top: boxShapeRef.bounds.top || 0,
        left: boxShapeRef.bounds.left || 0,
        right: boxShapeRef.bounds.right,
        bottom: boxShapeRef.bounds.bottom,
      };
      boxShapeRef.bounds.right = measureBoxBounds.left + measureSpan;
      boxShapeRef.bounds.bottom = measureBoxBounds.top + measureSpan;
    }

    // On a style-only edit, try the new frame height in the first layout.
    // Never shrink before measuring: that could hide a line. The measured
    // ink below remains authoritative if the font or wrapping changed.
    const styleBox = !isPoint && !targetPoint && !dataText && boxShapeRef && boxShapeRef.bounds;
    if (styleBox && !styleBox.top && boxShapeRef.orientation !== "vertical") {
      const beforeSize = _liveTextSize(oldTextParams);
      const afterSize = newTextParams.layerText.textStyleRange[0].textStyle.size;
      if (beforeSize > 0 && afterSize > beforeSize && afterSize <= beforeSize * 2) {
        const estimate = Math.round(oldBounds.height * afterSize / beforeSize);
        const proposed = _convertPixelToPoint(estimate + afterSize + 2, resolution);
        if (proposed > styleBox.bottom) styleBox.bottom = proposed;
      }
    }

    try {
      _setLayerText(newTextParams, true);
    } catch (setError) {
      if (!directionBaked) throw setError;
      _stripDirection(newTextParams.layerText.paragraphStyleRange);
      _setLayerText(newTextParams, true);
      _applyTextDirection(userDirection);
    }
    _applyMiddleEast(newTextParams.layerText.textStyleRange[0].textStyle);
    if (dataStyle && dataStyle.stroke) {
      _setLayerStroke(dataStyle.stroke);
    }
    // A text Photoshop kept as a box gets its frame fitted like any box text
    let fittedNewBounds = null;
    if (!keepPoint && (!targetPoint || !_changeToPointText())) {
      let textSize = 12;
      const styleSize = dataStyle && dataStyle.textProps.layerText.textStyleRange[0].textStyle.size;
      if (styleSize != null) {
        textSize = styleSize;
      } else if (oldTextParams.layerText.textStyleRange && oldTextParams.layerText.textStyleRange[0] && oldTextParams.layerText.textStyleRange[0].textStyle.size != null) {
        textSize = oldTextParams.layerText.textStyleRange[0].textStyle.size;
      }
      const boxShape = newTextParams.layerText.textShape && newTextParams.layerText.textShape[0];
      let boxFitted = false;
      if (boxShape && boxShape.bounds && measureBoxBounds) {
        // Shrink the oversized measuring box around the real text extent
        try {
          const textExtent = _getCurrentTextLayerBounds();
          if (textExtent.width > 0 && textExtent.height > 0) {
            const widthPadding = Math.max(2, textSize * 0.4);
            boxShape.bounds.right = measureBoxBounds.left + _convertPixelToPointExact(textExtent.width, resolution) + widthPadding;
            boxShape.bounds.bottom = measureBoxBounds.top + _convertPixelToPointExact(textExtent.height, resolution) + textSize + 2;
            const fitReplies = playMany([
              { _obj: "set", _target: [TARGET_LAYER], to: jamText.toLayerTextObject({ layerText: { textShape: [boxShape] } }) },
              { _obj: "get", _target: [{ _property: "bounds" }, TARGET_LAYER] },
            ]);
            if (fitReplies && fitReplies[1] && fitReplies[1].bounds) {
              fittedNewBounds = _getBoundsFromDescriptor(fitReplies[1].bounds);
            }
            boxFitted = true;
          }
        } catch (fitError) {}
      }
      if (!boxFitted && boxShape) {
        // Fallback: restore the retained box and only grow its height
        if (measureBoxBounds) {
          boxShape.bounds.right = measureBoxBounds.right;
          boxShape.bounds.bottom = measureBoxBounds.bottom;
          _setLayerText({ layerText: { textShape: newTextParams.layerText.textShape } }, true);
        }
        const fallbackBounds = _getCurrentTextLayerBounds();
        const fittedBottom = _convertPixelToPoint(fallbackBounds.height + textSize + 2, resolution);
        if (styleBox && fittedBottom === boxShape.bounds.bottom) {
          fittedNewBounds = fallbackBounds;
        } else {
          boxShape.bounds.bottom = fittedBottom;
          const fitReplies = playMany([
            { _obj: "set", _target: [TARGET_LAYER], to: jamText.toLayerTextObject({ layerText: { textShape: newTextParams.layerText.textShape } }) },
            { _obj: "get", _target: [{ _property: "bounds" }, TARGET_LAYER] },
          ]);
          if (fitReplies && fitReplies[1] && fitReplies[1].bounds) {
            fittedNewBounds = _getBoundsFromDescriptor(fitReplies[1].bounds);
          }
        }
      }
    }
    const newBounds = fittedNewBounds || _getCurrentTextLayerBounds();
    if (!oldBounds.bottom) oldBounds = newBounds;
    // Photoshop rounds half-pixel moves in the same direction on each edit.
    // Anchor both centres to the same grid so size changes reverse.
    const snapCentre = keepPoint || styleBox;
    const offsetX = snapCentre ? Math.round(oldBounds.xMid) - Math.round(newBounds.xMid) : oldBounds.xMid - newBounds.xMid;
    const offsetY = snapCentre ? Math.round(oldBounds.yMid) - Math.round(newBounds.yMid) : oldBounds.yMid - newBounds.yMid;
    if (offsetX || offsetY) _moveLayer(offsetX, offsetY);
  }, targetIds !== null ? targetIds : undefined);

  return "";
}

// textItem.contents = text: the text changes, the first character's style is
// kept for all of it, nothing else is touched
function _setTextContentsOnly(text) {
  const textKey = _getLayerTextKey();
  if (!textKey) return;
  const textStyleRange = Array.isArray(textKey.textStyleRange) && textKey.textStyleRange[0]
    ? [Object.assign({}, textKey.textStyleRange[0], { from: 0, to: text.length })]
    : undefined;
  const paragraphStyleRange = Array.isArray(textKey.paragraphStyleRange) && textKey.paragraphStyleRange[0]
    ? [Object.assign({}, textKey.paragraphStyleRange[0], { from: 0, to: text.length })]
    : undefined;
  const to = { _obj: "textLayer", textKey: text };
  if (textStyleRange) to.textStyleRange = textStyleRange;
  if (paragraphStyleRange) to.paragraphStyleRange = paragraphStyleRange;
  // A set without antiAlias resets the layer to Sharp
  if (textKey.antiAlias) to.antiAlias = textKey.antiAlias;
  play({ _obj: "set", _target: [TARGET_LAYER], to });
}

// Lean text-only apply for TextShapeR (see host.js): the panel holds a full
// style snapshot, only the line breaking changes. The Middle-East override
// actions only run for offsets the set call resets.
function _setTextShapeRText(payload) {
  if (!payload) return "";
  if (!hasDocument()) return "doc";
  const initReplies = getMany([
    [{ _property: "layerKind" }, TARGET_LAYER],
    [{ _property: "resolution" }, TARGET_DOCUMENT],
    [{ _property: "width" }, TARGET_DOCUMENT],
    [{ _property: "bounds" }, TARGET_LAYER],
    [{ _property: "textKey" }, TARGET_LAYER],
  ]);
  const initKind = initReplies[0] && initReplies[0]._obj !== "error" ? initReplies[0].layerKind : undefined;
  const initTextKey = initReplies[4] && initReplies[4]._obj !== "error" ? initReplies[4].textKey : null;
  if (initKind !== undefined ? initKind !== 3 : !initTextKey) return "layer";
  let convertedToPoint = false;
  try {
    const resolution = (initReplies[1] && initReplies[1]._obj !== "error" && unitValue(initReplies[1].resolution)) || 72;
    const docWidth = _documentDimensionPixels(initReplies[2] && initReplies[2].width, resolution);
    const resolvedStyle = _resolveStyleSizeForDocument(_clone(payload.style), docWidth);
    const snapshot = resolvedStyle.textProps;
    const dataText = payload.text;
    let oldBounds = (initReplies[3] && initReplies[3].bounds) ? _getBoundsFromDescriptor(initReplies[3].bounds) : _getCurrentTextLayerBounds();
    const isPoint = _textKeyIsPointText(initTextKey);
    // Size, leading and auto-leading are read on the layer right before the
    // write: applying a shape must never change the text size
    const liveParams = _firstTextRun(initTextKey);

    const newTextParams = { layerText: { textKey: _normalizeTextKey(dataText) } };
    const baseRange = _clone(snapshot.layerText.textStyleRange[0]);
    baseRange.from = 0;
    baseRange.to = dataText.length;
    newTextParams.layerText.textStyleRange = [baseRange];

    const snapshotParagraph = snapshot.layerText.paragraphStyleRange && snapshot.layerText.paragraphStyleRange[0];
    const oldParagraphStyle = (snapshotParagraph && snapshotParagraph.paragraphStyle) || {};
    const newParagraphStyle = {};
    for (let propIndex = 0; propIndex < _SAFE_PARAGRAPH_PROPS.length; propIndex++) {
      const prop = _SAFE_PARAGRAPH_PROPS[propIndex];
      if (oldParagraphStyle[prop] !== undefined) newParagraphStyle[prop] = oldParagraphStyle[prop];
    }
    newTextParams.layerText.paragraphStyleRange = [{ from: 0, to: dataText.length, paragraphStyle: newParagraphStyle }];

    _applyRichTextRanges(newTextParams, payload.richTextRuns, dataText.length);

    // Carried over verbatim: dropping these made Photoshop reinterpret the
    // size unit and reset the anti-aliasing mode
    newTextParams.layerText.antiAlias = snapshot.layerText.antiAlias || "antiAliasSmooth";
    newTextParams.typeUnit = snapshot.typeUnit;
    _keepLiveTextSize(newTextParams, liveParams, resolution);

    let userDirection = payload.direction;
    if (userDirection === "") userDirection = null;
    let directionBaked = false;
    if (userDirection) {
      _bakeDirection(newTextParams.layerText.paragraphStyleRange, userDirection);
      directionBaked = true;
    }

    // Box layers hop through point text for the swap (see host.js)
    if (!isPoint) {
      _changeToPointText();
      convertedToPoint = true;
    }

    try {
      _setLayerText(newTextParams, true);
    } catch (setError) {
      if (!directionBaked) throw setError;
      _stripDirection(newTextParams.layerText.paragraphStyleRange);
      _setLayerText(newTextParams, true);
      _applyTextDirection(userDirection);
    }
    _restoreMiddleEastOffsets(baseRange.textStyle);

    if (convertedToPoint) {
      _changeToBoxText();
      convertedToPoint = false;
    }

    const newBounds = _getCurrentTextLayerBounds();
    if (!oldBounds.bottom) oldBounds = newBounds;
    const offsetX = oldBounds.xMid - newBounds.xMid;
    const offsetY = oldBounds.yMid - newBounds.yMid;
    if (offsetX || offsetY) _moveLayer(offsetX, offsetY);
    return "";
  } catch (leanError) {
    if (convertedToPoint) {
      try {
        _changeToBoxText();
      } catch (revertError) {}
    }
    // Any surprise falls back to the full apply path within the same state,
    // which still keeps the layer's current size
    payload.preserveActiveTextSize = true;
    return _setActiveLayerText(payload);
  }
}

// A successful paste consumes the selection. For a solid oval, keep the
// actual Photoshop contraction (its rounding affects line breaks), but
// expand the four extrema arithmetically. No temporary channel is needed.
const RETRY_PASTE = {};
async function _pasteBounds() {
  const info = {};
  const b = info.bounds = _getCurrentSelectionBounds(info);
  if (!b) return { error: "noSelection" };
  if (!info.solid && await _selectionIsEllipse(b)) {
    const r = _getAdaptiveSelectionOpenRadius(b);
    try {
      const inner = _modifySelectionBoundsAndRead(-r);
      if (inner && inner.width > 1 && inner.height > 1 &&
          inner.left - r >= b.left && inner.top - r >= b.top &&
          inner.right + r <= b.right && inner.bottom + r <= b.bottom) {
        return _getAdjustedSelectionBoundsFallback(inner, r);
      }
    } catch (unavailable) {}
    // Roll back before retrying with the original marquee.
    return RETRY_PASTE;
  }
  return _checkSelection({ adaptiveOpen: true }, info);
}

async function _createTextLayerInSelection(state, retry) {
  if (!hasDocument()) return "doc";
  if (state.data.preserveActiveTextSize) {
    if (!_layerIsTextLayer()) return "sizeSource";
    state.data.textSizeOverride = _getTextLayerSize();
  }

  const selection = retry ? _checkSelection({ adaptiveOpen: true }) : await _pasteBounds();
  if (selection === RETRY_PASTE) return RETRY_PASTE;
  if (selection.error) return selection.error;
  const dimensions = _punctuationOnlyBoxDimensions(_calculateSelectionDimensions(selection, state.padding, _styleIsVertical(state.data.style)), state.data);
  const created = _createAndSetLayerText(state.data, dimensions.width, dimensions.height);
  // A text Photoshop kept as a box gets its frame fitted like any box text
  let bounds;
  if (!state.point || !_changeToPointText()) {
    bounds = _getCurrentTextLayerBounds();
    bounds = _resizeTextBoxToContent(dimensions.width, bounds, created.size, created.vertical, created.resolution, true);
  } else {
    bounds = _getCurrentTextLayerBounds();
  }
  _positionLayerWithinSelection(selection, bounds);
  if (_autoCenterEnabled(state.data)) {
    _autoCenterCreated([_safeActiveLayerId()], {
      autoCenter: state.data.autoCenter,
      resizeTextBox: state.data.resizeTextBox,
      padding: state.padding,
    });
  }
  return "";
}

// With the lettering hidden, the text's centre has no glyph left to land on
function _wandBubbleOfActiveText(docSize) {
  const box = _currentLayerBox();
  if (!box) return;
  _withoutLettering(() => {
    try {
      _magicWandAt(box.xMid, box.yMid, _BUBBLE_WAND_TOLERANCE, docSize);
    } catch (wandError) {}
  });
}

function _alignCurrentTextLayerToSelection(state) {
  const initReplies = getMany([
    [{ _property: "layerKind" }, TARGET_LAYER],
    [{ _property: "layerID" }, TARGET_LAYER],
    [{ _property: "textKey" }, TARGET_LAYER],
    [{ _property: "boundsNoEffects" }, TARGET_LAYER],
    [{ _property: "bounds" }, TARGET_LAYER],
  ]);
  const kind = initReplies[0] && initReplies[0].layerKind;
  const textKey = initReplies[2] && initReplies[2].textKey;
  if (kind !== undefined ? kind !== 3 : !textKey) return "layer";
  const activeId = initReplies[1] && initReplies[1].layerID !== undefined ? integerValue(initReplies[1].layerID) : _safeActiveLayerId();
  const currentBox = _layerBoxFromDescriptor(initReplies[3]) || _layerBoxFromDescriptor(initReplies[4]);

  // The chamber of a double or triple bubble the panel found for this text
  let selection = (state.placements && state.placements["id" + activeId]) || _checkSelection({ adaptiveOpen: true, holes: [currentBox] });
  if (selection.error) {
    if (selection.error === "noSelection") {
      _wandBubbleOfActiveText();
      selection = _checkSelection({ adaptiveOpen: true });
    }
    if (selection.error) return selection.error;
  }
  const wasPoint = _textKeyIsPointText(textKey);
  let bounds = (initReplies[4] && initReplies[4].bounds) ? _getBoundsFromDescriptor(initReplies[4].bounds) : _getCurrentTextLayerBounds();

  if (state.resize && !wasPoint) {
    const vertical = _textKeyIsVertical(textKey);
    const resolution = _getDocumentResolution();
    const dimensions = _calculateSelectionDimensions(selection, state.padding, vertical);
    const textBounds = _setTextBoxSize(dimensions.width, dimensions.height, vertical, resolution, true);
    const textParams = textKey ? jamText.fromLayerTextObject(textKey) : null;
    const textSize = textParams && textParams.layerText && textParams.layerText.textStyleRange &&
      textParams.layerText.textStyleRange[0] && textParams.layerText.textStyleRange[0].textStyle &&
      textParams.layerText.textStyleRange[0].textStyle.size;
    bounds = _resizeTextBoxToContent(dimensions.width, textBounds, textSize, vertical, resolution, true);
  }

  try {
    _deselect();
  } catch (deselectError) {}
  _positionLayerWithinSelection(selection, bounds);
  return "";
}

function _alignTextLayerToSelection(state) {
  if (!hasDocument()) return "doc";

  let alignedCount = 0;
  let firstError = "";
  const selectedCount = _forEachSelectedLayer(() => {
    const result = _alignCurrentTextLayerToSelection(state);
    if (result) {
      if (!firstError) firstError = result;
      return;
    }
    alignedCount++;
  });

  if (!selectedCount) {
    firstError = _alignCurrentTextLayerToSelection(state);
    if (!firstError) alignedCount++;
  }

  return alignedCount > 0 ? "" : firstError;
}

function _changeActiveLayerTextSize(value) {
  if (!hasDocument()) return "doc";
  if (!_layerIsTextLayer()) return "layer";
  if (!value) return "";

  const resolution = _bubbleDocumentResolution();
  let resized = 0;
  let failure = "";
  _forEachSelectedLayer(() => {
    // Batch box + textKey + textStyle reads into one round-trip
    const initial = getMany([
      [{ _property: "boundsNoEffects" }, TARGET_LAYER],
      [{ _property: "textKey" }, TARGET_LAYER],
      [{ _property: "textStyle" }, TARGET_TEXT_LAYER],
    ]);
    let oldBox = null;
    try {
      oldBox = (initial[0] && initial[0].boundsNoEffects) ? _layerBoxFromDescriptor(initial[0]) : _currentLayerBox();
    } catch (boxError) {}
    let textParams = null;
    try {
      const tk = initial[1] && initial[1].textKey;
      textParams = tk ? jamText.fromLayerTextObject(tk) : null;
    } catch (tkError) {}
    // No readable displayed size: keep the historical raw delta on the stored size
    const plan = textParams ? _textResizePlan(textParams, value, resolution) : null;
    const rawStyle = initial[2] && initial[2]._obj !== "error" ? initial[2].textStyle : null;
    const sizeBefore = (rawStyle && rawStyle.size !== undefined && rawStyle.size !== null)
      ? { value: Number(unitValue(rawStyle.size)), unit: rawStyle.size && rawStyle.size._unit ? rawStyle.size._unit : "pointsUnit" }
      : _readTextStyleSize();
    let fast = false;
    if (!plan || plan.uniform) {
      try {
        _resizeTextStyleFast(plan, value, sizeBefore);
        fast = true;
      } catch (fastError) {}
    }
    if (!fast) {
      if (!textParams) textParams = _getLayerText();
      if (!_resizeTextRebuild(textParams, plan, value)) {
        failure = "layer";
        return;
      }
    }
    if (plan && plan.frame) {
      // The fast path leaves the frame as it was; the rebuild wrote it with
      // the planned ratio
      try {
        _fitFrameToTextSize(plan, sizeBefore, fast ? null : plan.ratio, textParams.typeUnit);
      } catch (frameError) {}
    }
    _recentreOnBox(oldBox);
    resized++;
  });

  return resized > 0 ? "" : failure;
}

// Size of the layer's text style, as the fast path reads and writes it
function _readTextStyleSize() {
  try {
    const textStyle = get([{ _property: "textStyle" }, TARGET_TEXT_LAYER]).textStyle;
    if (!textStyle || textStyle.size === undefined || textStyle.size === null) return null;
    const size = textStyle.size;
    return { value: Number(unitValue(size)), unit: size && size._unit ? size._unit : "pointsUnit" };
  } catch (sizeError) {
    return null;
  }
}

// Fast path: one "set textStyle" on the whole layer, with the plan's displayed
// values (see host.js)
function _resizeTextStyleFast(plan, delta, knownCurrent) {
  const current = knownCurrent || _readTextStyleSize();
  if (!current) throw new Error("no textStyle");
  const newSize = plan ? plan.nextShown : current.value + delta;
  if (!(newSize > 0)) throw new Error("bad size");
  const unit = plan ? plan.unit : current.unit;
  const to = { _obj: "textStyle", size: { _unit: unit, _value: newSize } };
  if (plan && plan.scaleLeading && plan.nextLeading > 0) {
    to.leading = { _unit: unit, _value: plan.nextLeading };
  }
  play({ _obj: "set", _target: [{ _ref: "property", _property: "textStyle" }, TARGET_TEXT_LAYER], to });
}

// Fallback: rewrite the layer. Every run keeps its own style and scales by
// the same ratio, and so does a box frame (see host.js).
function _resizeTextRebuild(oldTextParams, plan, delta) {
  const oldLayerText = oldTextParams && oldTextParams.layerText;
  const text = oldLayerText ? _normalizeTextKey(oldLayerText.textKey) : "";
  if (!text || !oldLayerText.textStyleRange || !oldLayerText.textStyleRange.length) return false;
  const firstSize = Number(oldLayerText.textStyleRange[0].textStyle && oldLayerText.textStyleRange[0].textStyle.size);
  let ratio = 1;
  if (plan) {
    ratio = plan.ratio;
  } else if (firstSize > 0) {
    ratio = Math.max(0.1, firstSize + delta) / firstSize;
  }
  const scale = _transformScale(oldLayerText);
  const newTextParams = {
    typeUnit: oldTextParams.typeUnit,
    layerText: {
      textKey: text,
      textGridding: oldLayerText.textGridding || "none",
      orientation: oldLayerText.orientation || "horizontal",
      antiAlias: oldLayerText.antiAlias || "antiAliasSmooth",
      textStyleRange: oldLayerText.textStyleRange.map((oldRange) => {
        const range = _clone(oldRange);
        const style = range.textStyle || {};
        const size = Number(style.size);
        if (size > 0) style.size = Math.max(0.1, _displayedStyleValue(style, "size", "impliedFontSize", scale) * ratio);
        if (style.autoLeading || style.leading === undefined) {
          style.autoLeading = true;
          delete style.leading;
        } else {
          style.leading = Math.max(0.1, _displayedStyleValue(style, "leading", "impliedLeading", scale) * ratio);
          style.autoLeading = false;
        }
        if (style.baselineShift !== undefined) {
          style.baselineShift = _displayedStyleValue(style, "baselineShift", "impliedBaselineShift", scale);
        }
        delete style.impliedFontSize;
        delete style.impliedLeading;
        delete style.impliedBaselineShift;
        range.textStyle = style;
        if (range.to > text.length) range.to = text.length;
        return range;
      }),
    },
  };
  const ranges = newTextParams.layerText.textStyleRange;
  ranges[ranges.length - 1].to = text.length;
  if (oldLayerText.paragraphStyleRange && oldLayerText.paragraphStyleRange[0]) {
    const paragraphRange = _clone(oldLayerText.paragraphStyleRange[0]);
    const oldParStyle = paragraphRange.paragraphStyle || {};
    oldParStyle.textEveryLineComposer = oldParStyle.textEveryLineComposer || false;
    oldParStyle.burasagari = oldParStyle.burasagari || "burasagariNone";
    paragraphRange.paragraphStyle = oldParStyle;
    paragraphRange.to = text.length;
    newTextParams.layerText.paragraphStyleRange = [paragraphRange];
  }
  const frame = _scaleTextShape(plan ? plan.frame : (oldLayerText.textShape && oldLayerText.textShape[0]), ratio);
  if (frame) newTextParams.layerText.textShape = [frame];
  _setLayerText(newTextParams, true);
  _applyMiddleEast(ranges[0].textStyle);
  return true;
}

// A box frame keeps its proportion to the text, never padded (see host.js)
function _fitFrameToTextSize(plan, sizeBefore, writtenRatio, typeUnit) {
  const ratio = _appliedSizeRatio(sizeBefore, _readTextStyleSize(), plan.ratio);
  if (writtenRatio !== null && Math.abs(ratio - writtenRatio) < 1e-9) return;
  const frame = _scaleTextShape(plan.frame, ratio);
  if (!frame) return;
  const params = { layerText: { textShape: [frame] } };
  if (typeUnit) params.typeUnit = typeUnit;
  _setLayerText(params, true);
}

// Put the layer's centre back where it was before the resize
function _recentreOnBox(oldBox) {
  if (!oldBox) return;
  let newBox = null;
  try {
    newBox = _currentLayerBox();
  } catch (boxError) {}
  if (!newBox) return;
  const offsetX = oldBox.xMid - newBox.xMid;
  const offsetY = oldBox.yMid - newBox.yMid;
  if (offsetX || offsetY) _moveLayer(offsetX, offsetY);
}

/* ======================================================== */
/* ==================== public methods ==================== */
/* ======================================================== */

// nativeAlert / nativeConfirm are answered by the plugin entry, which owns
// the dialogs (uxp-src/host/main.js)

function getUserFonts() {
  return JSON.stringify({ fonts: _getFontList().map((font) => Object.assign({}, font)) });
}

function invalidateFontList() {
  fontListCache = null;
}

function _getActiveLayerTextObj(knownLayerId) {
  if (!hasDocument()) return null;
  // ActionManager only: batch textKey, layerID, bounds, and layerEffects into one call
  const replies = getMany([
    [{ _property: "textKey" }, TARGET_LAYER],
    [{ _property: "layerID" }, TARGET_LAYER],
    [{ _property: "bounds" }, TARGET_LAYER],
    [{ _property: "layerEffects" }, TARGET_LAYER],
  ]);
  const textKey = replies[0] && replies[0]._obj !== "error" ? replies[0].textKey : null;
  if (!textKey) return null;
  let layerId = knownLayerId !== undefined ? knownLayerId : null;
  if (layerId === null && replies[1] && replies[1]._obj !== "error" && replies[1].layerID !== undefined) {
    layerId = integerValue(replies[1].layerID);
  }
  let bounds = null;
  if (replies[2] && replies[2]._obj !== "error" && replies[2].bounds) {
    try {
      bounds = _getBoundsFromDescriptor(replies[2].bounds);
    } catch (boundsError) {}
  }
  // The same reading as _getLayerStroke, on the effects this batch brought back
  const stroke = replies[3] && replies[3]._obj !== "error" ? _strokeFromLayerEffects(replies[3].layerEffects) : null;
  return {
    layerId,
    bounds,
    textType: _textKeyIsPointText(textKey) ? "point" : "paragraph",
    textProps: jamText.fromLayerTextObject(textKey),
    stroke,
  };
}

function getActiveLayerText() {
  const obj = _getActiveLayerTextObj();
  return obj ? JSON.stringify(obj) : "";
}

// Converting box text to point text makes Photoshop materialize its
// automatic wraps as hard returns: done on a throwaway duplicate
function _readRenderedTextLines() {
  let originalId = null;
  try {
    originalId = _getActiveLayerId();
  } catch (idError) {}
  let duplicated = false;
  let text = "";
  try {
    _duplicateActiveLayer();
    duplicated = true;
    _changeToPointText();
    const textParams = _getLayerText();
    if (textParams && textParams.layerText && typeof textParams.layerText.textKey === "string") {
      text = textParams.layerText.textKey;
    }
  } catch (readError) {}
  if (duplicated) {
    try {
      _deleteActiveLayer();
    } catch (deleteError) {}
  }
  if (originalId !== null) {
    try {
      _selectLayerById(originalId);
    } catch (selectError) {}
  }
  return text;
}

async function getRenderedTextLines() {
  if (!hasDocument() || !_layerIsTextLayer()) {
    return JSON.stringify({ error: "layer" });
  }
  if (_textLayerIsPointText()) {
    const textParams = _getLayerText();
    const text = textParams && textParams.layerText ? textParams.layerText.textKey : "";
    return JSON.stringify({ text: text || "" });
  }
  // The duplicate never reaches the history: the read is rolled back
  const text = await modal("TypeR", (context) => suspendHistory(context, "TyperTools Read Shape", _readRenderedTextLines, { rollback: true }));
  return JSON.stringify({ text });
}

function _collectTextLayerIds(container, ids, limit) {
  const layers = container.layers || [];
  for (let index = 0; index < layers.length; index++) {
    if (ids.length >= limit) return;
    const layer = layers[index];
    if (layer.kind === ps.constants.LayerKind.GROUP) {
      _collectTextLayerIds(layer, ids, limit);
    } else if (layer.kind === ps.constants.LayerKind.TEXT && layer.visible) {
      ids.push(layer.id);
    }
  }
}

async function _getAllRenderedTextLines(scanBubbles) {
  let originalId = null;
  try {
    originalId = _getActiveLayerId();
  } catch (idError) {}
  // Bubble scans destroy the current selection: never sacrifice one the user
  // drew
  let canScanBubbles = false;
  if (scanBubbles) {
    try {
      canScanBubbles = !_getCurrentSelectionBounds();
    } catch (selectionError) {}
  }
  const ids = [];
  try {
    _collectTextLayerIds(activeDocument(), ids, 80);
  } catch (collectError) {}
  const entries = [];
  for (let index = 0; index < ids.length; index++) {
    try {
      _selectLayerById(ids[index]);
      if (!_layerIsTextLayer()) continue;
      let bubble = null;
      if (canScanBubbles) {
        try {
          const scan = await _scanActiveLayerBubble(20, 17);
          if (scan && !scan.error && scan.bounds && scan.rows && scan.rows.length) {
            bubble = { rows: scan.rows, width: scan.bounds.width, height: scan.bounds.height };
          }
        } catch (bubbleScanError) {}
      }
      let text = "";
      if (_textLayerIsPointText()) {
        const textParams = _getLayerText();
        text = textParams && textParams.layerText ? textParams.layerText.textKey : "";
      } else {
        let duplicated = false;
        try {
          _duplicateActiveLayer();
          duplicated = true;
          _changeToPointText();
          const dupParams = _getLayerText();
          if (dupParams && dupParams.layerText && typeof dupParams.layerText.textKey === "string") {
            text = dupParams.layerText.textKey;
          }
        } catch (readError) {}
        if (duplicated) {
          try {
            _deleteActiveLayer();
          } catch (deleteError) {}
        }
      }
      if (text) entries.push({ text, bubble });
    } catch (layerError) {}
  }
  if (originalId !== null) {
    try {
      _selectLayerById(originalId);
    } catch (selectError) {}
  }
  return entries;
}

async function getAllRenderedTextLines(data) {
  if (!hasDocument()) return JSON.stringify({ error: "document" });
  const scanBubbles = !!(data && data.scanBubbles);
  const entries = await modal("TypeR", (context) =>
    suspendHistory(context, "TyperTools Read Shapes", () => _getAllRenderedTextLines(scanBubbles), { rollback: true }));
  return JSON.stringify({ entries: entries || [] });
}

function _collectTrainingTextLayers(container, entries, parentPath, parentVisible) {
  const layers = container.layers || [];
  for (let index = 0; index < layers.length; index++) {
    const layer = layers[index];
    const layerPath = parentPath ? parentPath + " / " + layer.name : layer.name;
    const visible = parentVisible && layer.visible;
    if (layer.kind === ps.constants.LayerKind.GROUP) {
      _collectTrainingTextLayers(layer, entries, layerPath, visible);
    } else if (layer.kind === ps.constants.LayerKind.TEXT) {
      entries.push({ layerId: layer.id, name: layer.name, layerPath, visible });
    }
  }
}

function _readTextShapeRTrainingLayers(doc) {
  const entries = [];
  _collectTrainingTextLayers(doc, entries, "", true);
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    entry.text = "";
    try {
      _selectLayerById(entry.layerId);
      if (_textLayerIsPointText()) {
        const params = _getLayerText();
        entry.text = params && params.layerText ? params.layerText.textKey || "" : "";
      } else {
        entry.text = _readRenderedTextLines() || "";
        if (!entry.text) entry.error = "readFailed";
      }
    } catch (readError) {
      entry.error = "readFailed";
    }
  }
  return entries;
}

function _findOpenDocumentByPath(path) {
  const target = normalizeFsPath(path);
  const documents = ps.app.documents;
  for (let index = 0; index < documents.length; index++) {
    try {
      const docPath = documents[index].path;
      if (docPath && normalizeFsPath(docPath) === target) return documents[index];
    } catch (unsavedDocument) {}
  }
  return null;
}

// The open documents' ids. Photoshop answers the opening of a file it already
// has with that document, however its path is written (symbolic link, Unicode
// form): such a document is the user's and is never closed.
function _openDocumentIds() {
  const ids = [];
  const documents = ps.app.documents;
  for (let index = 0; index < documents.length; index++) {
    try { ids.push(documents[index].id); } catch (idError) {}
  }
  return ids;
}

function normalizeFsPath(path) {
  let value = String(path || "").replace(/^file:\/\//, "").replace(/^file:/, "");
  if (/^[A-Za-z]:[\\/]/.test(value) || value.indexOf("\\") !== -1) value = value.replace(/\//g, "\\").toLowerCase();
  return value;
}

async function _fileEntry(path) {
  const fs = uxp.storage.localFileSystem;
  const url = /^file:/.test(path) ? path : "file:" + path;
  return fs.getEntryWithUrl(url);
}

async function _fileExists(path) {
  try {
    const entry = await _fileEntry(path);
    return !!entry && entry.isFile;
  } catch (error) {
    return false;
  }
}

// app.open(file) with dialogs suppressed: missing-font and text-update
// prompts would block the host
async function _openDocument(path) {
  const entry = await _fileEntry(path);
  const token = uxp.storage.localFileSystem.createSessionToken(entry);
  play({ _obj: "open", null: { _path: token, _kind: "local" } });
  return ps.app.activeDocument;
}

async function _closeWithoutSaving(doc) {
  await doc.closeWithoutSaving();
}

// An empty path means the current page, including unsaved edits. A supplied
// path reuses the open document when present, otherwise opens it without
// saving. Training reads run on a disposable document.
async function scanTextShapeRTraining(path) {
  try {
    if (path) {
      if (!/\.psd$/i.test(path)) return JSON.stringify({ error: "badPath" });
      if (!(await _fileExists(path))) return JSON.stringify({ error: "notFound" });
    } else if (!hasDocument()) {
      return JSON.stringify({ error: "document" });
    }
    return await modal("TypeR", async (context) => {
      let previousDoc = null;
      let workDoc = null;
      try { previousDoc = ps.app.activeDocument; } catch (noDocument) {}
      try {
        let source = path ? _findOpenDocumentByPath(path) : previousDoc;
        if (!source) {
          const openBefore = _openDocumentIds();
          const opened = await _openDocument(path);
          if (openBefore.includes(opened.id)) source = opened;
          else workDoc = opened;
        }
        if (source) {
          ps.app.activeDocument = source;
          workDoc = await source.duplicate("TypeR Training Preview", false);
        }
        ps.app.activeDocument = workDoc;
        const entries = await suspendHistory(context, "TypeR Read Training", () => _readTextShapeRTrainingLayers(workDoc));
        return JSON.stringify({ entries });
      } finally {
        if (workDoc) {
          try { await _closeWithoutSaving(workDoc); } catch (closeError) {}
        }
        if (previousDoc) {
          try { ps.app.activeDocument = previousDoc; } catch (restoreError) {}
        }
      }
    });
  } catch (scanError) {
    return JSON.stringify({ error: "scanFailed" });
  }
}

async function setActiveLayerText(data) {
  return modal("TypeR", (context) => suspendHistory(context, "TyperTools Change", () => _setActiveLayerText(data)));
}

function _setSelectedTextLayers(data) {
  const items = data && data.items ? data.items : [];
  const requestedRestoreIds = data && data.restoreLayerIds ? data.restoreLayerIds : [];
  const restoreIds = [];
  let result = "";

  if (!hasDocument()) return "doc";
  if (items.length < 2) return "layer";

  const restoreSource = requestedRestoreIds.length ? requestedRestoreIds : items;
  for (let restoreIndex = 0; restoreIndex < restoreSource.length; restoreIndex++) {
    const restoreValue = requestedRestoreIds.length ? restoreSource[restoreIndex] : restoreSource[restoreIndex].layerId;
    const restoreId = parseInt(restoreValue, 10);
    if (!isNaN(restoreId)) restoreIds.push(restoreId);
  }

  // Validate every target in one batched batchPlay by layer id (no layer switching)
  const validTargets = [];
  const parsedIds = [];
  for (let validateIndex = 0; validateIndex < items.length; validateIndex++) {
    const validateId = parseInt(items[validateIndex].layerId, 10);
    if (isNaN(validateId)) {
      result = "layer";
      break;
    }
    parsedIds.push(validateId);
    const ref = { _ref: "layer", _id: validateId };
    validTargets.push([{ _property: "layerKind" }, ref], [{ _property: "layerLocking" }, ref]);
  }
  if (!result) {
    const replies = getMany(validTargets);
    for (let i = 0; i < parsedIds.length; i++) {
      const kindReply = replies[i * 2];
      const lockReply = replies[i * 2 + 1];
      if (!kindReply || kindReply._obj === "error") {
        result = "scriptError: " + ((kindReply && kindReply.message) || "layer not found");
        break;
      }
      const locking = lockReply && lockReply._obj !== "error" ? lockReply.layerLocking : null;
      if (kindReply.layerKind !== 3 || (locking && locking.protectAll)) {
        result = "layer";
        break;
      }
    }
  }

  if (result) {
    if (restoreIds.length) {
      try {
        _selectLayersById(restoreIds);
      } catch (validateRestoreError) {}
    }
    return result;
  }

  for (let i = 0; i < items.length; i++) {
    const layerId = parsedIds[i];
    try {
      _selectLayerById(layerId);
      const applyResult = _setActiveLayerText(items[i]);
      if (applyResult) {
        result = applyResult;
        break;
      }
    } catch (applyError) {
      result = "scriptError: " + (applyError && applyError.message ? applyError.message : applyError);
      break;
    }
  }

  if (restoreIds.length) {
    try {
      _selectLayersById(restoreIds);
    } catch (restoreError) {}
  }
  return result;
}

function _activeLayerAllLocked() {
  const locking = get([{ _property: "layerLocking" }, TARGET_LAYER]).layerLocking;
  return !!(locking && locking.protectAll);
}

async function setSelectedTextLayers(data) {
  if (!hasDocument()) return "doc";
  return modal("TypeR", async (context) => {
    // A failed batch is rolled back whole, then the panel's layer selection
    // is restored
    const result = await suspendHistory(context, "TyperTools Multiple Paste", () => _setSelectedTextLayers(data), {
      shouldCommit: (value) => !value,
    });
    if (result) {
      const restoreIds = data && data.restoreLayerIds ? data.restoreLayerIds : [];
      if (restoreIds.length) {
        try {
          _selectLayersById(restoreIds);
        } catch (rollbackRestoreError) {}
      }
    }
    return result;
  });
}

async function setTextShapeRLayerText(data) {
  const valid = data && data.text && data.style && data.style.textProps && data.style.textProps.layerText &&
    data.style.textProps.layerText.textStyleRange && data.style.textProps.layerText.textStyleRange[0];
  if (!valid) return setActiveLayerText(data);
  if (!hasDocument()) return "doc";
  // Same history state name as the classic apply so undoLastTyperChange works
  return modal("TypeR", (context) => suspendHistory(context, "TyperTools Change", () => _setTextShapeRText(data)));
}

async function createTextLayerInSelection(data, point) {
  const state = { data, point, padding: data.padding || 0 };
  return modal("TypeR", async (context) => {
    const result = await suspendHistory(context, "TyperTools Paste", () => _createTextLayerInSelection(state), {
      shouldCommit: (value) => value !== RETRY_PASTE,
    });
    if (result !== RETRY_PASTE) return result;
    return suspendHistory(context, "TyperTools Paste", () => _createTextLayerInSelection(state, true));
  });
}

// data.placements (from alignCapture and app_src/oneClick/alignPlan.js) send
// texts of a double or triple bubble to their chamber (see host.js)
async function alignTextLayerToSelection(data) {
  const state = { resize: !!data.resizeTextBox, padding: data.padding || 0, placements: {} };
  try {
    if (data.placements && hasDocument() && String(activeDocument().id) === String(data.documentId)) {
      state.placements = _alignPlacementMap(data.placements);
    }
  } catch (placementError) {}
  return modal("TypeR", (context) => suspendHistory(context, "TyperTools Align", () => _alignTextLayerToSelection(state)));
}

// Placement rectangles by layer id ("id" + id); the chamber's optical centre
// is kept when it lies inside the rectangle
function _alignPlacementMap(list) {
  const map = {};
  for (let i = 0; list && i < list.length; i++) {
    const placement = list[i];
    const r = placement && placement.rect;
    const rect = r ? _rectFrom(r.left, r.top, r.right, r.bottom) : null;
    if (!rect || placement.id === undefined || placement.id === null) continue;
    const x = Number(r.xMid);
    const y = Number(r.yMid);
    if (isFinite(x) && isFinite(y) && _containsPoint(rect, x, y)) {
      rect.xMid = x;
      rect.yMid = y;
    }
    map["id" + placement.id] = rect;
  }
  return map;
}

// The selected texts and the outline of the bubble around them, read in a
// rolled-back history (see host.js)
async function alignCapture(hint) {
  if (!hasDocument()) return JSON.stringify({ error: "doc" });
  // planAlignment discards rectangular paths. In that case Align reads
  // the marquee directly, without creating a work path or an undo state.
  try {
    const info = {};
    const selection = _getCurrentSelectionBounds(info);
    if (info.solid) return JSON.stringify({ texts: [], bubbles: [] });
    // For a single text still on its paste centre, keepPastedTexts will
    // use that centre regardless of the wand outline. Never skip a marquee.
    if (!selection && hint && String(hint.documentId) === String(activeDocument().id)) {
      const entries = _targetLayerEntries();
      if (entries.length === 1 && entries[0].text && entries[0].id === hint.layerId) {
        const box = _currentLayerBox();
        if (box && Math.abs(box.xMid - hint.x) <= hint.tolerance && Math.abs(box.yMid - hint.y) <= hint.tolerance) {
          return JSON.stringify({ documentId: hint.documentId, texts: [{ id: hint.layerId, box: box }], bubbles: [] });
        }
      }
    }
  } catch (selectionError) {}
  try {
    const read = await modal("TypeR", async (context) => {
      const bounds = _liveSelectionBounds();
      if (bounds && await _selectionIsEllipse(bounds)) return _alignCaptureRun(bounds, true);
      return suspendHistory(context, "TypeR Read Bubble", () => _alignCaptureRun(bounds, false), { rollback: true });
    });
    return JSON.stringify(read || { error: "capture" });
  } catch (error) {
    return JSON.stringify({ error: "capture" });
  }
}

// Position in the layer stack: a text pasted later sits higher
function _layerStackIndex(id) {
  try {
    return integerValue(get([{ _property: "itemIndex" }, { _ref: "layer", _id: id }]).itemIndex);
  } catch (indexError) {
    return 0;
  }
}

function _alignReadOutline(probed, bounds) {
  if (!bounds) bounds = _liveSelectionBounds();
  if (!bounds) return null;
  const replies = playMany([
    { _obj: "make", _target: [{ _ref: "path" }], from: SELECTION, tolerance: px(2) },
    { _obj: "get", _target: [{ _ref: "path", _property: "workPath" }] },
  ]);
  const path = replies[1];
  if (!path || !path.pathContents) return null;
  return { selectionBounds: { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom }, rawPath: path, textIds: [], probed: !!probed };
}

function _alignCaptureRun(selection, ellipse) {
  const metrics = _getDocumentMetrics();
  const docSize = { width: metrics.width, height: metrics.height };
  const resolution = metrics.resolution > 0 ? metrics.resolution : 72;
  const entries = _targetLayerEntries();
  const textEntries = entries.filter((entry) => entry.text);
  const texts = [];
  if (textEntries.length) {
    // Batch all selected text layer metadata reads by id (no layer switching)
    const targets = [];
    for (let i = 0; i < textEntries.length; i++) {
      const ref = { _ref: "layer", _id: textEntries[i].id };
      targets.push([{ _property: "boundsNoEffects" }, ref], [{ _property: "itemIndex" }, ref]);
      if (!selection) targets.push([{ _property: "textKey" }, ref]);
    }
    const replies = getMany(targets);
    const stride = selection ? 2 : 3;
    for (let i = 0; i < textEntries.length; i++) {
      const boxReply = replies[i * stride];
      const idxReply = replies[i * stride + 1];
      const tkReply = selection ? null : replies[i * stride + 2];
      const box = boxReply && boxReply._obj !== "error" ? _layerBoxFromDescriptor(boxReply) : null;
      if (!box) continue;
      const index = idxReply && idxReply._obj !== "error" && idxReply.itemIndex !== undefined ? integerValue(idxReply.itemIndex) : 0;
      let sizePixels = NaN;
      try {
        if (tkReply && tkReply.textKey) sizePixels = _displayedTextSize(_firstTextRun(tkReply.textKey), resolution).pixels;
      } catch (sizeError) {}
      texts.push({ id: textEntries[i].id, index, box, sizePixels });
    }
  }
  const bubbles = [];
  if (selection) {
    const outline = ellipse ? { selectionBounds: selection, ellipse: true } : _alignReadOutline(false, selection);
    if (outline) {
      outline.textIds = texts.map((text) => text.id);
      bubbles.push(outline);
    }
  } else {
    _withoutLettering(() => {
      texts.forEach((text) => {
        const found = _probeBubble(text.box, text.sizePixels, [], docSize).best;
        const live = found ? _liveSelectionBounds() : null;
        if (!live) return;
        let known = bubbles.find((bubble) => {
          const b = bubble.selectionBounds;
          return b.left === live.left && b.top === live.top && b.right === live.right && b.bottom === live.bottom;
        });
        if (!known) {
          known = _alignReadOutline(true, live);
          if (!known) return;
          bubbles.push(known);
        }
        known.textIds.push(text.id);
      });
    });
  }
  return {
    documentId: activeDocument().id,
    width: docSize.width,
    height: docSize.height,
    resolution,
    texts,
    bubbles,
  };
}

// Answers "" or an error code the panel translates (see host.js). A failed
// split is rolled back whole.
async function alignTextLayersToDoubleBubble(data) {
  const state = { resize: !!(data && data.resizeTextBox), padding: (data && data.padding) || 0, entries: null };
  if (!hasDocument()) return "doc";
  let entries = null;
  try {
    entries = _targetLayerEntries();
  } catch (entriesError) {
    entries = null;
  }
  if (!_doubleBubbleEntriesValid(entries)) return "doubleBubbleLayers";
  state.entries = entries;
  try {
    return await modal("TypeR", (context) => suspendHistory(context, "TyperTools Align Double", () => _alignTextLayersToDoubleBubble(state), {
      shouldCommit: (value) => !value,
    }));
  } catch (error) {
    return "scriptError: " + (error && error.message ? error.message : error);
  }
}

async function changeActiveLayerTextSize(val) {
  return modal("TypeR", (context) => suspendHistory(context, "TyperTools Resize", () => _changeActiveLayerTextSize(val)));
}

async function toggleCleaningLayers() {
  if (!hasDocument()) return "doc";
  return modal("TypeR", () => {
    const documentKey = String(_getCurrentDocumentId());
    const hiddenByDocument = _hostState.hiddenCleaningLayerIdsByDocument;
    if (Object.prototype.hasOwnProperty.call(hiddenByDocument, documentKey)) {
      const idsToRestore = hiddenByDocument[documentKey];
      _setLayerVisibilityByIds(idsToRestore, true);
      delete hiddenByDocument[documentKey];
      return "shown:" + idsToRestore.length;
    }
    const idsToHide = _collectVisibleCleaningLayerIds();
    _setLayerVisibilityByIds(idsToHide, false);
    const storedKeys = Object.keys(hiddenByDocument);
    if (storedKeys.length >= 32) delete hiddenByDocument[storedKeys[0]];
    hiddenByDocument[documentKey] = idsToHide;
    return "hidden:" + idsToHide.length;
  });
}

function getCurrentSelection() {
  if (!hasDocument()) return JSON.stringify({ error: "doc" });
  const selection = _checkSelection({ adjustAmount: 0 });
  if (selection.error) return JSON.stringify({ error: selection.error });
  return JSON.stringify(selection);
}

function _buildBoundsShapeRows(bounds, sampleCount) {
  const rows = [];
  for (let i = 0; i < sampleCount; i++) {
    const y = sampleCount <= 1 ? 0.5 : i / (sampleCount - 1);
    rows.push({ y, left: 0, right: 1, width: 1 });
  }
  return { bounds, rows, fallback: true };
}

function _normalizeShapeSampleCount(value, fallback) {
  let sampleCount = value ? parseInt(value, 10) : fallback;
  if (isNaN(sampleCount)) sampleCount = fallback;
  if (sampleCount < 5) sampleCount = 5;
  if (sampleCount > 31) sampleCount = 31;
  return sampleCount;
}

// The selection mask, read straight from Photoshop: it replaces both the
// work-path conversion and the legacy slice-and-intersect sampler of the CEP
// host, with no temporary channel, path or history state.
async function _readSelectionMask(bounds) {
  const doc = activeDocument();
  const selection = await ps.imaging.getSelection({
    documentID: doc.id,
    sourceBounds: { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom },
  });
  const imageData = selection.imageData;
  try {
    const data = await imageData.getData();
    return {
      data,
      width: imageData.width,
      height: imageData.height,
      left: selection.sourceBounds.left,
      top: selection.sourceBounds.top,
    };
  } finally {
    imageData.dispose();
  }
}

// Test the whole mask, including its interior. Row extrema alone miss
// holes, detached islands and lettering. Allow antialiasing only at the rim.
function _ellipseMask(mask, bounds) {
  const { width, height, data } = mask;
  if (width !== bounds.width || height !== bounds.height || mask.left !== bounds.left ||
      mask.top !== bounds.top || data.length !== width * height || data.BYTES_PER_ELEMENT !== 1) return false;
  const rim = 2 / Math.min(width, height);
  const inner = (1 - rim) ** 2;
  const outer = (1 + rim) ** 2;
  for (let y = 0; y < height; y++) {
    const dy = (2 * y + 1 - height) / height;
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const dx = (2 * x + 1 - width) / width;
      const distance = dx * dx + dy * dy;
      const value = data[row + x];
      if ((distance < inner && value !== 255) || (distance > outer && value !== 0)) return false;
    }
  }
  return true;
}

async function _selectionIsEllipse(bounds) {
  const short = Math.min(bounds.width, bounds.height);
  if (short < 32 || Math.max(bounds.width, bounds.height) > 2 * short ||
      bounds.width * bounds.height > 1000000 || !ps.imaging || !ps.imaging.getSelection) return false;
  try {
    return _ellipseMask(await _readSelectionMask(bounds), bounds);
  } catch (unavailable) {
    return false;
  }
}

// Leftmost/rightmost selected pixel edge on one pixel row of the mask
function _maskRowSpan(mask, row) {
  if (row < 0 || row >= mask.height) return null;
  const offset = row * mask.width;
  let left = -1;
  let right = -1;
  for (let x = 0; x < mask.width; x++) {
    if (mask.data[offset + x] >= 128) {
      left = x;
      break;
    }
  }
  if (left < 0) return null;
  for (let x = mask.width - 1; x >= left; x--) {
    if (mask.data[offset + x] >= 128) {
      right = x + 1;
      break;
    }
  }
  return { left: mask.left + left, right: mask.left + right };
}

// Same sampling as host.js _buildPathShapeRows: the widest extent of three
// scanlines per band, normalized against the outline's own bounding box
function _buildMaskShapeRows(mask, bounds, sampleCount) {
  const minY = bounds.top;
  const height = bounds.height;
  const width = bounds.width;
  if (!(width > 0) || !(height > 0)) return null;
  const sliceHeight = height / sampleCount;
  const rows = [];
  let covered = 0;
  for (let r = 0; r < sampleCount; r++) {
    const yRatio = sampleCount <= 1 ? 0.5 : r / (sampleCount - 1);
    const yMid = minY + height * yRatio;
    let left = null;
    let right = null;
    const offsets = [-sliceHeight / 2, 0, sliceHeight / 2];
    for (let k = 0; k < offsets.length; k++) {
      let y = yMid + offsets[k];
      if (y <= minY) y = minY + height * 0.002;
      if (y >= minY + height) y = minY + height - height * 0.002;
      const span = _maskRowSpan(mask, Math.floor(y) - mask.top);
      if (span) {
        if (left === null || span.left < left) left = span.left;
        if (right === null || span.right > right) right = span.right;
      }
    }
    if (left !== null && right > left) {
      covered++;
      rows.push({
        y: yRatio,
        left: Math.max(0, Math.min(1, (left - bounds.left) / width)),
        right: Math.max(0, Math.min(1, (right - bounds.left) / width)),
        width: Math.max(0, Math.min(1, (right - left) / width)),
      });
    } else {
      rows.push({ y: yRatio, left: 0.5, right: 0.5, width: 0 });
    }
  }
  if (!covered) return null;
  return rows;
}

async function _sampleSelectionShape(bounds, sampleCount) {
  try {
    const mask = await _readSelectionMask(bounds);
    const rows = _buildMaskShapeRows(mask, bounds, sampleCount);
    if (rows) return { scan: "mask", bounds, rows, fallback: false };
  } catch (maskError) {}
  return null;
}

// _withTemporaryHistory: the scan runs in a rolled back suspension, so no
// history state, channel or selection change survives it. Starting a new
// operation after an Undo would still discard the redo branch.
async function _withTemporaryHistory(name, fn) {
  return modal("TypeR", async (context) => {
    let busy = false;
    try {
      const doc = activeDocument();
      const states = doc.historyStates;
      if (states.length < 2 || _getActiveHistoryIndex() !== states.length - 1) busy = true;
    } catch (historyError) {
      busy = true;
    }
    if (busy) return { error: "historyBusy" };
    const documentID = activeDocument().id;
    const suspensionID = await context.hostControl.suspendHistory({ documentID, name });
    try {
      return await fn();
    } catch (scanError) {
      return null;
    } finally {
      await context.hostControl.resumeHistory(suspensionID, false);
    }
  });
}

async function getCurrentSelectionShape(data) {
  if (!hasDocument()) return JSON.stringify({ error: "doc" });
  const bounds = _getCurrentSelectionBounds();
  if (!bounds) return JSON.stringify({ error: "noSelection" });
  const sampleCount = _normalizeShapeSampleCount(data && data.samples, 17);
  // Reading the mask changes nothing: no history suspension or guard, but
  // the imaging API only runs inside a modal scope
  let shape = await modal("TypeR", () => _sampleSelectionShape(bounds, sampleCount));
  shape = shape || _buildBoundsShapeRows(bounds, sampleCount);
  return JSON.stringify({ scan: shape.scan || "legacy", bounds: shape.bounds, rows: shape.rows, fallback: shape.fallback });
}

// Core wand scan around the active text layer. Destroys any selection:
// callers run it inside a rolled back suspension.
async function _scanActiveLayerBubble(tolerance, sampleCount) {
  let scanResult = null;
  try {
    const textBounds = _getCurrentTextLayerBounds();
    _createMagicWandSelection(tolerance);
    let bounds = _getCurrentSelectionBounds();
    if (!bounds || bounds.width * bounds.height < 200) {
      _deselect();
      return { error: "noBubble" };
    }
    // A wand escaping the bubble grabs a huge area: reject implausible bubbles
    if (textBounds && textBounds.width > 0 && textBounds.height > 0) {
      const areaRatio = (bounds.width * bounds.height) / (textBounds.width * textBounds.height);
      if (areaRatio > 60) {
        _deselect();
        return { error: "noBubble" };
      }
    }
    // Close the text holes and smooth the outline before sampling
    const smoothAmount = Math.max(4, Math.round(_getTextLayerSize() / 2));
    _modifySelectionBounds(smoothAmount);
    const expanded = _getCurrentSelectionBounds();
    const contractAmount = _clampAdjustAmount(expanded, -smoothAmount);
    if (contractAmount !== 0) _modifySelectionBounds(contractAmount);
    bounds = _getCurrentSelectionBounds() || bounds;
    scanResult = (await _sampleSelectionShape(bounds, sampleCount)) || _buildBoundsShapeRows(bounds, sampleCount);
  } catch (bubbleError) {
    scanResult = null;
  }
  try {
    _deselect();
  } catch (deselectError) {}
  return scanResult;
}

async function getActiveLayerBubbleShape(data) {
  if (!hasDocument()) return JSON.stringify({ error: "doc" });
  if (!_layerIsTextLayer()) return JSON.stringify({ error: "layer" });
  if (_getCurrentSelectionBounds()) return JSON.stringify({ error: "hasSelection" });
  // With several layers targeted the wand origin is ambiguous
  if (_getTargetLayerCount() > 1) return JSON.stringify({ error: "multi" });

  let tolerance = data && data.tolerance ? parseInt(data.tolerance, 10) : 20;
  if (isNaN(tolerance)) tolerance = 20;
  const sampleCount = _normalizeShapeSampleCount(data && data.samples, 21);

  const result = await _withTemporaryHistory("TypeR Bubble Scan", () => _scanActiveLayerBubble(tolerance, sampleCount));
  if (!result) return JSON.stringify({ error: "shape" });
  if (result.error) return JSON.stringify({ error: result.error });
  return JSON.stringify({ scan: result.scan || "legacy", bounds: result.bounds, rows: result.rows, fallback: result.fallback });
}

function _getSelectedTextLayersObj(knownIds) {
  if (!hasDocument()) return { error: "doc" };
  const layers = [];
  const ids = knownIds !== undefined ? knownIds : _getTargetLayerIds();
  if (ids && ids.length) {
    const replies = getMany(ids.map((id) => [{ _property: "layerKind" }, { _ref: "layer", _id: id }]));
    for (let j = 0; j < ids.length; j++) {
      if (replies[j] && replies[j]._obj !== "error" && replies[j].layerKind === 3) {
        layers.push({ id: ids[j] });
      }
    }
  } else if (!ids) {
    const replies = getMany([
      [{ _property: "layerKind" }, TARGET_LAYER],
      [{ _property: "layerID" }, TARGET_LAYER],
    ]);
    if (replies[0] && replies[0]._obj !== "error" && replies[0].layerKind === 3 &&
        replies[1] && replies[1]._obj !== "error" && replies[1].layerID !== undefined) {
      layers.push({ id: integerValue(replies[1].layerID) });
    }
  }
  return { layers };
}

function getSelectedTextLayers() {
  return JSON.stringify(_getSelectedTextLayersObj());
}

function _getActiveLayerTextIfChangedObj(data, preloaded) {
  if (!hasDocument()) {
    return { error: "layer", signature: "" };
  }
  let kind;
  let layerId = null;
  let historyIndex = null;
  if (preloaded) {
    kind = preloaded.kind;
    layerId = preloaded.layerId;
    historyIndex = preloaded.historyIndex;
  } else {
    const replies = getMany([
      [{ _property: "layerKind" }, TARGET_LAYER],
      [{ _property: "layerID" }, TARGET_LAYER],
      [{ _property: "itemIndex" }, { _ref: "historyState", _enum: "ordinal", _value: "targetEnum" }],
    ]);
    kind = replies[0] && replies[0]._obj !== "error" ? replies[0].layerKind : undefined;
    if (replies[1] && replies[1]._obj !== "error" && replies[1].layerID !== undefined) {
      layerId = integerValue(replies[1].layerID);
    }
    if (replies[2] && replies[2]._obj !== "error" && replies[2].itemIndex !== undefined) {
      historyIndex = integerValue(replies[2].itemIndex) - 1;
    }
  }
  const isText = kind !== undefined ? kind === 3 : _layerIsTextLayer();
  if (!isText) {
    return { error: "layer", signature: "" };
  }
  const signature = String(layerId) + ":" + String(historyIndex);
  if (layerId !== null && historyIndex !== null && data && data.signature === signature) {
    return { unchanged: true, signature };
  }
  const snapshot = _getActiveLayerTextObj(layerId);
  if (!snapshot) return { error: "layer", signature };
  snapshot.signature = signature;
  return snapshot;
}

function getActiveLayerTextIfChanged(data) {
  return JSON.stringify(_getActiveLayerTextIfChangedObj(data));
}

// Geometry-only acknowledgement for Photoshop 'move' events: no text read
function getActiveTextLayerGeometry() {
  if (!hasDocument()) return JSON.stringify({ error: "layer", signature: "" });
  const replies = getMany([
    [{ _property: "layerID" }, TARGET_LAYER],
    [{ _property: "itemIndex" }, { _ref: "historyState", _enum: "ordinal", _value: "targetEnum" }],
    [{ _property: "bounds" }, TARGET_LAYER],
  ]);
  const layerId = replies[0] && replies[0]._obj !== "error" && replies[0].layerID !== undefined ? integerValue(replies[0].layerID) : null;
  const historyIndex = replies[1] && replies[1]._obj !== "error" && replies[1].itemIndex !== undefined ? integerValue(replies[1].itemIndex) - 1 : null;
  let bounds = null;
  if (replies[2] && replies[2]._obj !== "error" && replies[2].bounds) {
    try {
      bounds = _getBoundsFromDescriptor(replies[2].bounds);
    } catch (boundsError) {}
  }
  if (layerId === null || !bounds) return JSON.stringify({ error: "layer", signature: "" });
  return JSON.stringify({ layerId, bounds, signature: String(layerId) + ":" + String(historyIndex) });
}

function _parseTargetLayerIdsFromReply(reply) {
  if (!reply || reply._obj === "error" || !Array.isArray(reply.targetLayersIDs)) return null;
  const ids = [];
  for (let i = 0; i < reply.targetLayersIDs.length; i++) {
    const item = reply.targetLayersIDs[i];
    const id = typeof item === "number" ? item : (item && item._id);
    if (typeof id === "number") ids.push(id);
  }
  return ids;
}

function _getTypeRSelectionSnapshotObj() {
  if (!hasDocument()) return { selection: null, layers: [] };
  const replies = getMany([
    [{ _property: "selection" }, TARGET_DOCUMENT],
    [{ _property: "targetLayersIDs" }, TARGET_DOCUMENT],
  ]);
  let selection = null;
  if (replies[0] && replies[0]._obj !== "error" && replies[0].selection) {
    try {
      selection = _getBoundsFromDescriptor(replies[0].selection);
    } catch (e) {}
  }
  const targetIds = _parseTargetLayerIdsFromReply(replies[1]);
  const selectedLayers = _getSelectedTextLayersObj(targetIds);
  return {
    selection,
    layers: selectedLayers.layers || [],
  };
}

function getTypeRSelectionSnapshot() {
  return JSON.stringify(_getTypeRSelectionSnapshotObj());
}

function getTypeRPanelSnapshot(data) {
  if (!hasDocument()) {
    return JSON.stringify({ activeLayer: { error: "layer", signature: "" }, selection: null, layers: [] });
  }
  // Batch all lightweight header queries in a single batchPlay call
  const replies = getMany([
    [{ _property: "layerKind" }, TARGET_LAYER],
    [{ _property: "layerID" }, TARGET_LAYER],
    [{ _property: "itemIndex" }, { _ref: "historyState", _enum: "ordinal", _value: "targetEnum" }],
    [{ _property: "selection" }, TARGET_DOCUMENT],
    [{ _property: "targetLayersIDs" }, TARGET_DOCUMENT],
  ]);
  const preloaded = {
    kind: replies[0] && replies[0]._obj !== "error" ? replies[0].layerKind : undefined,
    layerId: replies[1] && replies[1]._obj !== "error" && replies[1].layerID !== undefined ? integerValue(replies[1].layerID) : null,
    historyIndex: replies[2] && replies[2]._obj !== "error" && replies[2].itemIndex !== undefined ? integerValue(replies[2].itemIndex) - 1 : null,
  };
  let activeLayer = null;
  try {
    activeLayer = _getActiveLayerTextIfChangedObj(data || {}, preloaded);
  } catch (activeLayerError) {}
  let selection = null;
  if (replies[3] && replies[3]._obj !== "error" && replies[3].selection) {
    try {
      selection = _getBoundsFromDescriptor(replies[3].selection);
    } catch (e) {}
  }
  let layers = [];
  try {
    const targetIds = _parseTargetLayerIdsFromReply(replies[4]);
    // Common single-layer case: we already have active layer's kind and ID
    if (targetIds && targetIds.length === 1 && preloaded.layerId !== null && targetIds[0] === preloaded.layerId && preloaded.kind !== undefined) {
      layers = preloaded.kind === 3 ? [{ id: preloaded.layerId }] : [];
    } else if (!targetIds && preloaded.layerId !== null && preloaded.kind !== undefined) {
      layers = preloaded.kind === 3 ? [{ id: preloaded.layerId }] : [];
    } else {
      layers = _getSelectedTextLayersObj(targetIds).layers || [];
    }
  } catch (layersError) {}
  return JSON.stringify({
    activeLayer,
    selection,
    layers,
  });
}

function _getTargetLayerCount() {
  const ids = _getTargetLayerIds();
  return ids ? ids.length : 1;
}

async function selectLayerById(id) {
  try {
    const layerId = parseInt(id, 10);
    if (isNaN(layerId)) return "error";
    await modal("TypeR", () => {
      play({ _obj: "select", _target: [{ _ref: "layer", _id: layerId }], makeVisible: false });
    });
    return "";
  } catch (selectError) {
    return "error";
  }
}

function _resetSelectionMonitor() {
  const monitor = _hostState.selectionMonitor;
  monitor.lastBoundsKey = null;
  monitor.lastBounds = null;
  monitor.multiWarnBounds = null;
}

function startSelectionMonitoring() {
  return "";
}

function stopSelectionMonitoring() {
  _resetSelectionMonitor();
  return "";
}

async function deselectDocumentSelection() {
  try {
    if (!hasDocument()) return "doc";
    try {
      await modal("TypeR", () => _deselect());
    } catch (deselectError) {}
    _resetSelectionMonitor();
    return "";
  } catch (e) {
    return "error";
  }
}

function _getActiveHistoryIndex() {
  const descriptor = get([{ _property: "itemIndex" }, { _ref: "historyState", _enum: "ordinal", _value: "targetEnum" }]);
  return integerValue(descriptor.itemIndex) - 1;
}

// Jumps back to just before the most recent "TyperTools Change" history
// state, searched by name (see host.js)
async function undoLastTyperChange() {
  try {
    if (!hasDocument()) return "doc";
    const doc = activeDocument();
    const states = doc.historyStates;
    if (!states.length) return "none";
    let activeIndex;
    try {
      activeIndex = _getActiveHistoryIndex();
    } catch (indexError) {
      activeIndex = states.length - 1;
    }
    if (activeIndex < 0) activeIndex = 0;
    if (activeIndex > states.length - 1) activeIndex = states.length - 1;
    for (let search = activeIndex; search > 0; search--) {
      if (states[search].name === "TyperTools Change") {
        const target = states[search - 1];
        await modal("TypeR", () => {
          doc.activeHistoryState = target;
        });
        return "";
      }
    }
    return "none";
  } catch (e) {
    return "error";
  }
}

function getTypeRDocumentKey() {
  return hasDocument() ? _hostState.documentSession + ":" + String(activeDocument().id) : "";
}

async function getSelectionChanged() {
  const monitor = _hostState.selectionMonitor;
  const documentKey = getTypeRDocumentKey();
  if (monitor.documentKey !== documentKey) {
    monitor.documentKey = documentKey;
    _resetSelectionMonitor();
    return JSON.stringify({ documentChanged: true, documentKey });
  }
  const modeReset = await _ensureNewSelectionMode();
  const result = JSON.parse(await _getSelectionChanged(modeReset));
  result.documentKey = documentKey;
  if (modeReset) result.selectionModeReset = true;
  const selections = result.multiSelection || [];
  for (let i = 0; i < selections.length; i++) selections[i].documentKey = documentKey;
  return JSON.stringify(result);
}

// Turns off Photoshop's "Auto-Collapse Iconic Panels", which closes a panel
// opened from an icon dock at every click on the document, and answers
// whether it was on (see host.js)
async function disableAutoCollapsePanels() {
  try {
    const target = [{ _property: "workspacePreferences" }, { _ref: "application", _enum: "ordinal", _value: "targetEnum" }];
    const current = get(target).workspacePreferences;
    if (!current || current.autoCollapseDrawers !== true) return JSON.stringify({ wasOn: false });
    await modal("TypeR", () => play({ _obj: "set", _target: target, to: { _obj: "workspacePreferences", autoCollapseDrawers: false } }));
    return JSON.stringify({ wasOn: true });
  } catch (error) {
    return JSON.stringify({ error: "autoCollapse" });
  }
}

// Sets a selection tool left on "Add to selection" (or Subtract, Intersect)
// back to "New selection" for multi-bubble, and answers whether it had to (see
// host.js)
async function _ensureNewSelectionMode() {
  try {
    const application = { _ref: "application", _enum: "ordinal", _value: "targetEnum" };
    const current = get([{ _property: "currentToolOptions" }, application]).currentToolOptions;
    if (!current || typeof current.selectionEnum !== "number" || current.selectionEnum === 0) return false;
    const tool = get([{ _property: "tool" }, application]).tool;
    const toolClass = tool && (tool._enum || tool._value);
    if (!toolClass) return false;
    await modal("TypeR", () => play({ _obj: "set", _target: [{ _ref: toolClass }], to: { _obj: "currentToolOptions", selectionEnum: 0 } }));
    return true;
  } catch (error) {
    return false;
  }
}

async function _getSelectionChanged(modeReset) {
  try {
    const monitor = _hostState.selectionMonitor;
    const shiftPressed = keyboard.isShiftDown();

    const info = {};
    const rawSelection = hasDocument() ? _getCurrentSelectionBounds(info) : undefined;
    if (!rawSelection) {
      monitor.multiWarnBounds = null;
      return JSON.stringify({ noChange: true, shiftKey: shiftPressed });
    }

    const selectionArray = Array.isArray(rawSelection) ? rawSelection : [rawSelection];
    const groups = [];

    for (let i = 0; i < selectionArray.length; i++) {
      if (selectionArray[i].width < 2 && selectionArray[i].height < 2) continue;
      groups.push([selectionArray[i]]);
    }

    let changed = true;
    const margin = 30;
    while (changed) {
      changed = false;
      for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
        for (let compareIndex = groupIndex + 1; compareIndex < groups.length; compareIndex++) {
          let overlap = false;
          for (let a = 0; a < groups[groupIndex].length; a++) {
            for (let b = 0; b < groups[compareIndex].length; b++) {
              const firstBounds = groups[groupIndex][a];
              const secondBounds = groups[compareIndex][b];
              if (!(firstBounds.right + margin < secondBounds.left - margin ||
                firstBounds.left - margin > secondBounds.right + margin ||
                firstBounds.bottom + margin < secondBounds.top - margin ||
                firstBounds.top - margin > secondBounds.bottom + margin)) {
                overlap = true;
                break;
              }
            }
            if (overlap) break;
          }

          if (overlap) {
            groups[groupIndex] = groups[groupIndex].concat(groups[compareIndex]);
            groups.splice(compareIndex, 1);
            changed = true;
            break;
          }
        }
        if (changed) break;
      }
    }

    const merged = [];
    for (let mergedIndex = 0; mergedIndex < groups.length; mergedIndex++) {
      const group = groups[mergedIndex];
      let minLeft = 99999;
      let minTop = 99999;
      let maxRight = -99999;
      let maxBottom = -99999;
      for (let boundIndex = 0; boundIndex < group.length; boundIndex++) {
        if (group[boundIndex].left < minLeft) minLeft = group[boundIndex].left;
        if (group[boundIndex].top < minTop) minTop = group[boundIndex].top;
        if (group[boundIndex].right > maxRight) maxRight = group[boundIndex].right;
        if (group[boundIndex].bottom > maxBottom) maxBottom = group[boundIndex].bottom;
      }

      const width = maxRight - minLeft;
      const height = maxBottom - minTop;
      if (width > 2 && height > 2) {
        merged.push({
          top: minTop,
          left: minLeft,
          right: maxRight,
          bottom: maxBottom,
          width,
          height,
          xMid: (minLeft + maxRight) / 2,
          yMid: (minTop + maxBottom) / 2,
        });
      }
    }

    if (merged.length === 0) {
      return JSON.stringify({ noChange: true, shiftKey: shiftPressed });
    }

    let isSame = false;
    if (monitor.lastBounds && merged.length === 1) {
      const diffTop = Math.abs(merged[0].top - monitor.lastBounds.top);
      const diffLeft = Math.abs(merged[0].left - monitor.lastBounds.left);
      const diffRight = Math.abs(merged[0].right - monitor.lastBounds.right);
      const diffBottom = Math.abs(merged[0].bottom - monitor.lastBounds.bottom);
      if (diffTop <= 5 && diffLeft <= 5 && diffRight <= 5 && diffBottom <= 5) isSame = true;
    }

    if (isSame && !shiftPressed) {
      return JSON.stringify({ noChange: true, shiftKey: shiftPressed });
    }

    // The union of a flagged Shift-add stays suppressed until a fresh selection
    if (monitor.multiWarnBounds && merged.length === 1 &&
      Math.abs(merged[0].top - monitor.multiWarnBounds.top) <= 5 &&
      Math.abs(merged[0].left - monitor.multiWarnBounds.left) <= 5 &&
      Math.abs(merged[0].right - monitor.multiWarnBounds.right) <= 5 &&
      Math.abs(merged[0].bottom - monitor.multiWarnBounds.bottom) <= 5) {
      return JSON.stringify({ noChange: true, shiftKey: shiftPressed });
    }

    // Shift-adding a second outline reports a single union rectangle that
    // still contains the previous bounds: warn instead of capturing it. The
    // same union comes from a tool that was on "Add to selection" (modeReset)
    if ((shiftPressed || modeReset) && !isSame && monitor.lastBounds && merged.length === 1 &&
      merged[0].top <= monitor.lastBounds.top + 5 &&
      merged[0].left <= monitor.lastBounds.left + 5 &&
      merged[0].right >= monitor.lastBounds.right - 5 &&
      merged[0].bottom >= monitor.lastBounds.bottom - 5) {
      monitor.multiWarnBounds = merged[0];
      return JSON.stringify({ multipleSelections: true, shiftKey: shiftPressed });
    }
    monitor.multiWarnBounds = null;

    // Stored multi-bubble selections only keep bounds: clean a newly captured
    // selection while its real outline is still available
    let payloadBounds = merged;
    if (merged.length === 1 && !info.solid) {
      const openedBounds = await _withTemporaryHistory("TypeR Selection Capture", () => _getAdaptiveOpenedSelectionBounds(merged[0]));
      payloadBounds = [openedBounds && !openedBounds.error ? openedBounds : merged[0]];
    }

    monitor.lastBounds = merged[0];
    monitor.lastBoundsKey = _selectionBoundsKey(merged[0]);

    const multiResults = [];
    for (let payloadIndex = 0; payloadIndex < payloadBounds.length; payloadIndex++) {
      multiResults.push({
        shiftKey: shiftPressed,
        top: payloadBounds[payloadIndex].top,
        left: payloadBounds[payloadIndex].left,
        right: payloadBounds[payloadIndex].right,
        bottom: payloadBounds[payloadIndex].bottom,
        width: payloadBounds[payloadIndex].width,
        height: payloadBounds[payloadIndex].height,
        xMid: payloadBounds[payloadIndex].xMid,
        yMid: payloadBounds[payloadIndex].yMid,
      });
    }

    return JSON.stringify({
      multiSelection: multiResults,
      shiftKey: shiftPressed,
      top: payloadBounds[0].top,
      left: payloadBounds[0].left,
      right: payloadBounds[0].right,
      bottom: payloadBounds[0].bottom,
      width: payloadBounds[0].width,
      height: payloadBounds[0].height,
      xMid: payloadBounds[0].xMid,
      yMid: payloadBounds[0].yMid,
    });
  } catch (e) {
    return JSON.stringify({ error: true, message: "getSelectionChanged inner error: " + (e && e.message), shiftKey: false });
  }
}

function _createTextLayersInStoredSelections(state) {
  if (!hasDocument()) return "doc";
  let textSizeOverride = null;
  if (state.data.preserveActiveTextSize) {
    if (!_layerIsTextLayer()) return "sizeSource";
    textSizeOverride = _getTextLayerSize();
  }

  const texts = state.data.texts || [];
  const styles = state.data.styles || [];

  if (texts.length === 0 || state.selections.length === 0) return "noSelection";

  const maxCount = Math.min(texts.length, state.selections.length);
  const autoCenter = _autoCenterEnabled(state.data);
  const createdIds = [];

  for (let i = 0; i < maxCount; i++) {
    try {
      const text = texts[i] || texts[texts.length - 1] || "";
      const textRuns = state.data.richTextRuns
        ? (state.data.richTextRuns[i] || state.data.richTextRuns[state.data.richTextRuns.length - 1])
        : null;
      const baseStyle = styles[i] || styles[styles.length - 1] || null;
      const style = _ensureStyle(baseStyle);
      const selection = state.selections[i];

      if (!selection || typeof selection.width !== "number" || typeof selection.height !== "number") {
        return "invalidSelection";
      }

      if (!text) continue;

      let dimensions = _calculateSelectionDimensions(selection, state.padding, _styleIsVertical(style));
      if (!dimensions || isNaN(dimensions.width) || isNaN(dimensions.height) || dimensions.width <= 0 || dimensions.height <= 0) {
        return "invalidSelection";
      }

      const data = { text, style, direction: state.data.direction, richTextRuns: textRuns, textSizeOverride };
      dimensions = _punctuationOnlyBoxDimensions(dimensions, data);
      const created = _createAndSetLayerText(data, dimensions.width, dimensions.height);

      let bounds;
      const pointModes = state.data.pointModes || [];
      const pointText = pointModes[i] === undefined ? state.point : !!pointModes[i];
      // A text Photoshop kept as a box gets its frame fitted like any box text
      if (!pointText || !_changeToPointText()) {
        bounds = _getCurrentTextLayerBounds();
        bounds = _resizeTextBoxToContent(
          dimensions.width,
          bounds,
          created ? created.size : undefined,
          created ? created.vertical : undefined,
          created ? created.resolution : undefined,
          true
        );
      } else {
        bounds = _getCurrentTextLayerBounds();
      }
      _positionLayerWithinSelection(selection, bounds);
      if (autoCenter) createdIds.push(_safeActiveLayerId());
    } catch (e) {
      return "scriptError: " + (e && e.message ? e.message : e);
    }
  }

  if (autoCenter) {
    _autoCenterCreated(createdIds, {
      autoCenter: state.data.autoCenter,
      resizeTextBox: state.data.resizeTextBox,
      padding: state.padding,
    });
  }
  return "";
}

async function createTextLayersInStoredSelections(data, point) {
  const state = {
    data,
    point,
    padding: data.padding || 0,
    selections: data && data.selections ? data.selections : [],
  };

  if (!hasDocument()) return "doc";
  const documentKey = getTypeRDocumentKey();
  const count = state.selections.length;
  if (!count || !data.texts || data.texts.length !== count) return "noSelection";
  for (let index = 0; index < count; index++) {
    const selection = state.selections[index];
    if (!selection || !selection.documentKey || selection.documentKey !== documentKey) return "wrongDocument";
    if (!data.texts[index]) return "noText";
    const dimensions = _calculateSelectionDimensions(selection, state.padding);
    if (!dimensions || !isFinite(dimensions.width) || !isFinite(dimensions.height) || dimensions.width <= 0 || dimensions.height <= 0) return "invalidSelection";
  }
  try {
    // A failed batch leaves the document exactly as it was
    return await modal("TypeR", (context) => suspendHistory(context, "TyperTools Multiple Paste", () => _createTextLayersInStoredSelections(state), {
      shouldCommit: (value) => !value,
    }));
  } catch (error) {
    return "scriptError: " + (error && error.message ? error.message : error);
  }
}

async function openFile(path, autoClose) {
  try {
    if (!(await _fileExists(path))) throw new Error("File not found");
    const previousId = _hostState.lastOpenedDocId;
    let newDocId = null;
    await modal("TypeR", async () => {
      const newDoc = await _openDocument(path);
      newDocId = newDoc.id;
      if (autoClose && previousId !== null && previousId !== newDoc.id) {
        const documents = ps.app.documents;
        for (let i = 0; i < documents.length; i++) {
          const doc = documents[i];
          if (doc.id === previousId) {
            try {
              await doc.close(ps.constants.SaveOptions.SAVECHANGES);
            } catch (saveError) {
              ps.app.activeDocument = doc;
              throw saveError;
            }
            break;
          }
        }
      }
      ps.app.activeDocument = newDoc;
    });
    _hostState.lastOpenedDocId = newDocId;
    return JSON.stringify({ ok: true, path, documentKey: getTypeRDocumentKey() });
  } catch (error) {
    return JSON.stringify({ ok: false, path, error: String((error && error.message) || error) });
  }
}

// Font data of every text layer of the active document. Flat iteration over
// layer indexes: no tree walk and no active layer switching.
function _collectDocumentFontData() {
  const results = [];
  let layerCount = 0;
  try {
    layerCount = integerValue(get([{ _property: "numberOfLayers" }, TARGET_DOCUMENT]).numberOfLayers);
  } catch (countError) {
    return results;
  }
  const hasBackground = _documentHasBackgroundLayer();
  // numberOfLayers leaves the background out: index 0 is the background when
  // there is one, the other layers are 1..numberOfLayers either way
  const firstIndex = hasBackground ? 0 : 1;
  const lastIndex = layerCount;

  for (let i = firstIndex; i <= lastIndex; i++) {
    try {
      if (_getLayerPropertyByIndex("layerKind", i) !== 3) continue;
      const textKey = _getLayerPropertyByIndex("textKey", i);
      if (!textKey) continue;
      const textParams = jamText.fromLayerTextObject(textKey);
      if (!textParams || !textParams.layerText) continue;
      const layerText = textParams.layerText;
      const ranges = layerText.textStyleRange || [];
      const runs = [];
      for (let r = 0; r < ranges.length; r++) {
        if (ranges[r] && ranges[r].textStyle) runs.push(ranges[r].textStyle);
      }
      if (!runs.length) continue;
      let paragraphStyle = null;
      if (layerText.paragraphStyleRange && layerText.paragraphStyleRange[0]) {
        paragraphStyle = layerText.paragraphStyleRange[0].paragraphStyle || null;
      }
      let stroke = null;
      try {
        stroke = _getLayerStroke(i);
      } catch (strokeError) {}
      let layerName = "";
      try {
        layerName = _getLayerPropertyByIndex("name", i) || "";
      } catch (nameError) {}
      results.push({
        layerName,
        antiAlias: layerText.antiAlias || "antiAliasSmooth",
        typeUnit: textParams.typeUnit || "pixelsUnit",
        paragraphStyle,
        stroke,
        runs,
      });
    } catch (layerError) {}
  }
  return results;
}

// FontScanR: open a .psd file, extract font/style data from all its text
// layers, then close it (unless it was already open in Photoshop)
async function scanPsdFonts(path) {
  if (!path) return JSON.stringify({ error: "badPath" });
  if (!(await _fileExists(path))) return JSON.stringify({ error: "notFound", file: path });
  try {
    return await modal("TypeR", async () => {
      let doc = _findOpenDocumentByPath(path);
      let wasOpen = !!doc;
      let previousDoc = null;
      try {
        previousDoc = ps.app.activeDocument;
      } catch (noDocError) {}
      try {
        if (doc) {
          ps.app.activeDocument = doc;
        } else {
          const openBefore = _openDocumentIds();
          doc = await _openDocument(path);
          if (openBefore.includes(doc.id)) wasOpen = true;
        }
        const layers = _collectDocumentFontData();
        if (!wasOpen) {
          await _closeWithoutSaving(doc);
          doc = null;
          if (previousDoc) {
            try {
              ps.app.activeDocument = previousDoc;
            } catch (restoreError) {}
          }
        } else if (previousDoc && previousDoc.id !== doc.id) {
          try {
            ps.app.activeDocument = previousDoc;
          } catch (restoreError) {}
        }
        return JSON.stringify({ file: path, layers });
      } catch (scanError) {
        if (doc && !wasOpen) {
          try {
            await _closeWithoutSaving(doc);
          } catch (closeError) {}
        }
        return JSON.stringify({ error: "scanFailed", file: path, message: scanError && scanError.message ? scanError.message : String(scanError) });
      }
    });
  } catch (error) {
    return JSON.stringify({ error: "scanFailed", file: path, message: String((error && error.message) || error) });
  }
}

/* ================== Open in TypeR Studio ================== */

// The open documents: [{ id, name, path, saved, active }]. An unsaved
// document has no path.
async function getStudioDocuments() {
  const list = [];
  let active = null;
  try { active = ps.app.activeDocument; } catch (noDocument) {}
  const documents = ps.app.documents;
  for (let index = 0; index < documents.length; index++) {
    const doc = documents[index];
    let path = "";
    try { path = doc.path || ""; } catch (unsavedDocument) {}
    let saved = false;
    try { saved = !!doc.saved; } catch (savedError) {}
    list.push({ id: doc.id, name: doc.name, path, saved, active: !!active && doc.id === active.id });
  }
  return JSON.stringify(list);
}

// A free name for the new PSD in that folder: "name (2).psd" if taken
async function _studioFile(folderPath, name) {
  const folder = await _fileEntry(folderPath);
  const base = String(name || "Untitled").replace(/[\\/:*?"<>|]/g, "_");
  for (let copy = 1; ; copy++) {
    const fileName = copy === 1 ? base + ".psd" : base + " (" + copy + ").psd";
    let taken = true;
    try { await folder.getEntry(fileName); } catch (missing) { taken = false; }
    if (!taken) return folder.createFile(fileName, { overwrite: false });
  }
}

// Saves documents before TypeR Studio opens them: { id } in place, { id,
// folder, name } as a new PSD in that folder, which the document is from then
// on. [{ id, path } or { id, error }]
async function saveStudioDocuments(items) {
  return modal("TypeR", async () => {
    const results = [];
    for (const item of Array.isArray(items) ? items : []) {
      let doc = null;
      const documents = ps.app.documents;
      for (let index = 0; index < documents.length; index++) {
        if (documents[index].id === item.id) { doc = documents[index]; break; }
      }
      if (!doc) {
        results.push({ id: item.id, error: "closed" });
        continue;
      }
      try {
        if (item.folder) {
          const file = await _studioFile(item.folder, item.name);
          await doc.saveAs.psd(file, { embedColorProfile: true, alphaChannels: true, layers: true }, false);
        } else {
          await doc.save();
        }
        results.push({ id: item.id, path: doc.path });
      } catch (error) {
        results.push({ id: item.id, error: String((error && error.message) || error) });
      }
    }
    return JSON.stringify(results);
  });
}

// Context menu commands. Keep the adapters in sync with _quickRun in host.js.
async function quickCopy(doc, data) {
  const folder = await _fileEntry(data.folder);
  const base = doc.name.replace(/\.[^.]+$/, "").replace(/[\\\/:*?"<>|]/g, "_") || "TypeR";
  const format = data.format;
  if (!["psd", "jpg", "png"].includes(format)) throw new Error("format");
  let name = base + "." + format;
  for (let n = 2; ; n++) {
    try { await folder.getEntry(name); } catch (missing) { break; }
    name = base + " (" + n + ")." + format;
  }
  const file = await folder.createFile(name, { overwrite: false });
  if (format === "jpg") await doc.saveAs.jpg(file, { quality: data.quality }, true);
  else if (format === "png") await doc.saveAs.png(file, {}, true);
  else await doc.saveAs.psd(file, { layers: true }, true);
  return { count: 1 };
}

async function quickRun(context, doc, data) {
  const tools = {
    docId: doc.id, id: _getActiveLayerId, read: _getLayerText, write: _setLayerText,
    isText: _layerIsTextLayer, point: _textLayerIsPointText, convert: _changeToPointText, toBox: _changeToBoxText,
    duplicate: _duplicateActiveLayer, remove: _deleteActiveLayer, move: _moveLayer, box: _currentLayerBox,
    rename: (name) => play({ _obj: "set", _target: [TARGET_LAYER], to: { _obj: "layer", name } }),
    select: _selectLayerById, selectAll: _selectLayersById, targets: _targetLayerEntries,
    neighbours: _textNeighbours, resolution: _getDocumentResolution, page: _getDocumentPixelSize,
    marks: _isPunctuationOnlyText, size: _displayedTextSize, withoutText: _withoutLettering,
    probe: _probeBubble, outline: _alignReadOutline, plan: _textResizePlan, resize: _resizeTextRebuild, centre: _recentreOnBox,
    selection: _liveSelectionBounds,
    clean: (v) => require("./smartPaste").paintCleanup(doc, { currentSelection: true, fillRGB: { red: v, green: v, blue: v } }),
  };
  if (data.kind === "copy") return quickCopy(doc, data);
  if (data.kind === "read") {
    if (!_layerIsTextLayer()) throw new Error("layer");
    const source = _getLayerText().layerText.textKey;
    const lines = _textLayerIsPointText() ? source : await suspendHistory(context, "TypeR Read Shape", _readRenderedTextLines, { rollback: true });
    return { docId: doc.id, layerId: _getActiveLayerId(), source, lines: lines || source };
  }
  const run = () => require("../../app_src/quickTools.jsxinc").run(tools, data);
  return suspendHistory(context, "TypeR " + data.label, run, { rollback: data.kind === "scan" });
}

async function quickTool(data) {
  return modal("TypeR", async (context) => {
    const previous = hasDocument() ? activeDocument() : null;
    let doc, opened = false, keep = false;
    try {
      if (data.path) {
        const before = _openDocumentIds();
        doc = _findOpenDocumentByPath(data.path) || await _openDocument(data.path);
        opened = !before.includes(doc.id);
      } else if (data.id) doc = Array.from(ps.app.documents).find((item) => item.id === data.id);
      else doc = previous;
      if (!doc) throw new Error("doc");
      ps.app.activeDocument = doc;
      const result = await quickRun(context, doc, data);
      keep = data.kind === "sizes" && result.count;
      return JSON.stringify(result);
    } catch (error) {
      return JSON.stringify({ error: String(error.message || error) });
    } finally {
      if (opened && !keep) {
        try { await _closeWithoutSaving(doc); } catch (closeError) {}
      }
      if (previous) {
        try { ps.app.activeDocument = previous; } catch (restoreError) {}
      }
    }
  });
}

module.exports = {
  // evalScript surface, same names as host.js
  methods: {
    quickTool,
    getUserFonts,
    reloadUserFonts: null, // provided by main.js (needs the ExtendScript bridge)
    getActiveLayerText,
    getRenderedTextLines,
    getAllRenderedTextLines,
    scanTextShapeRTraining,
    setActiveLayerText,
    setSelectedTextLayers,
    setTextShapeRLayerText,
    createTextLayerInSelection,
    alignTextLayerToSelection,
    alignCapture,
    alignTextLayersToDoubleBubble,
    changeActiveLayerTextSize,
    toggleCleaningLayers,
    getCurrentSelection,
    getCurrentSelectionShape,
    getActiveLayerBubbleShape,
    getSelectedTextLayers,
    getActiveLayerTextIfChanged,
    getActiveTextLayerGeometry,
    getTypeRSelectionSnapshot,
    getTypeRPanelSnapshot,
    selectLayerById,
    startSelectionMonitoring,
    stopSelectionMonitoring,
    deselectDocumentSelection,
    undoLastTyperChange,
    getTypeRDocumentKey,
    getSelectionChanged,
    disableAutoCollapsePanels,
    createTextLayersInStoredSelections,
    openFile,
    scanPsdFonts,
    getStudioDocuments,
    saveStudioDocuments,
  },
  invalidateFontList,
  // internals, for tests
  setTrace: (fn) => { trace = fn || null; },
  _internals: {
    play, playMany, get, getMany, modal, suspendHistory, jamText, PhotoshopError, _hostState, _getLayerStroke, _getLayerText, _setTextContentsOnly, _getDocumentMetrics,
    // smart paste (uxp-src/host/smartPaste.js)
    _smartConvertToParagraph, _makeTextLayer, _applyMiddleEast, _restoreMiddleEastOffsets, _changeToBoxText, _changeToPointText, _setLayerStroke, _strokeDescriptor, _getActiveLayerId,
    _layerIsTextLayer, _getLayerTextKey, _getTextLayerSize, _getTextLayerUnit, _getFontList,
    _getCurrentTextLayerBounds, _getCurrentSelectionBounds, _getActiveHistoryIndex,
    // pure helpers, compared with host.js by scripts/testUxpHost.js
    _getHostDefaultStyle, _getHostDefaultStroke, _ensureStyle, _overrideStyleTextSize, _scaleTextStyleRanges, _resolveStylePointText,
    _isPunctuationOnlyText, _scaleStyleForPunctuationOnlyText, _punctuationOnlyBoxDimensions,
    _ellipseMask, _getAdaptiveSelectionOpenRadius, _calculateSelectionDimensions, _clampAdjustAmount,
    _getAdjustedSelectionBoundsFallback, _buildBoundsShapeRows, _normalizeShapeSampleCount, _buildMaskShapeRows,
    _selectionBoundsKey, _normalizeTextKey,
    // auto-centre, double bubble, size +/- and TextShapeR live size
    _rectFrom, _rectOverlap, _unionRect, _usableBubble, _bubbleCandidateValid, _probePoints, _probeMargin, _pickBubble,
    _splitBubble, _autoCenterEnabled, _doubleBubbleEntriesValid, _transformScale, _displayedTextSize, _displayedStyleValue,
    _scaleTextShape, _textResizePlan, _appliedSizeRatio, _keepLiveTextSize, _alignPlacementMap,
    // where a new text goes in the layer stack
    _raiseNewTextLayer,
    // cleaning layers
    _setLayerVisibilityByIds,
    // multi-bubble: the selection tool goes back to "New selection"
    _ensureNewSelectionMode,
    // the auto-centre entry point, run against a simulated Photoshop
    _autoCenterCreated,
  },
};
