/* globals app, documents, activeDocument, ScriptUI, DialogModes, LayerKind, ActionReference, ActionDescriptor, ActionList, executeAction, executeActionGet, charIDToTypeID, stringIDToTypeID, jamEngine, jamJSON, jamText */

var charID = {
  AdjustmentLayer: 1097099891, // 'AdjL'
  Back: 1113678699, // 'Back'
  Background: 1113811815, // 'Bckg'
  Bottom: 1114926957, // 'Btom'
  By: 1115234336, // 'By  '
  Channel: 1130917484, // 'Chnl'
  Contract: 1131312227, // 'Cntc'
  Delete: 1147958304, // 'Dlt '
  Document: 1147366766, // 'Dcmn'
  Expand: 1165521006, // 'Expn'
  FrameSelect: 1718838636, // 'fsel'
  From: 1181904749, // 'From'
  Hide: 1214521376, // 'Hd  '
  Horizontal: 1215461998, // 'Hrzn'
  Layer: 1283027488, // 'Lyr '
  LayerID: 1283027529, // 'LyrI'
  Left: 1281713780, // 'Left'
  Make: 1298866208, // 'Mk  '
  Move: 1836021349, // 'move'
  None: 1315925605, // 'None'
  Null: 1853189228, // 'null'
  Offset: 1332114292, // 'Ofst'
  Ordinal: 1332896878, // 'Ordn'
  Path: 1348564072, // 'Path'
  PixelUnit: 592476268, // '#Pxl'
  Point: 1349415968, // 'Pnt '
  Property: 1349677170, // 'Prpr'
  Right: 1382508660, // 'Rght'
  Select: 1936483188, // 'slct'
  SelectionClass: 1668506988, // 'csel'
  Set: 1936028772, // 'setd'
  Show: 1399355168, // 'Shw '
  Size: 1400512544, // 'Sz  '
  Target: 1416783732, // 'Trgt'
  Text: 1417180192, // 'Txt '
  TextLayer: 1417170034, // 'TxLr'
  TextShapeType: 1413830740, // 'TEXT'
  TextStyle: 1417180243, // 'TxtS'
  TextStyleRange: 1417180276, // 'Txtt'
  To: 1411391520, // 'T   '
  Tolerance: 1416393326, // 'Tlrn'
  Top: 1416589344, // 'Top '
  Vertical: 1450341475, // 'Vrtc'
  Visible: 1450402412, // 'Vsbl'
  WorkPath: 1467116368, // 'WrkP'
};

var _SAFE_PARAGRAPH_PROPS = [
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

var _DEFAULT_SELECTION_SCALE = 0.9;
var _MIN_TEXTBOX_WIDTH = 10;
var _TEMP_SELECTION_CHANNEL = "__TyperSelectionTemp__";
var _SELECTION_OPEN_RATIO = 0.1;
var _MIN_SELECTION_OPEN_RADIUS = 4;

var _hostState = {
  fallbackTextSize: 20,
  setActiveLayerText: {
    data: null,
    result: "",
  },
  setSelectedTextLayers: {
    data: null,
    result: "",
  },
  setTextShapeRText: {
    data: null,
    result: "",
  },
  getRenderedTextLines: {
    result: "",
  },
  getAllRenderedTextLines: {
    result: "",
    scanBubbles: false,
  },
  createTextLayerInSelection: {
    data: null,
    result: "",
    point: false,
    padding: 0,
  },
  alignTextLayerToSelection: {
    result: "",
    resize: false,
    padding: 0,
    placements: {},
  },
  alignTextLayersToDoubleBubble: {
    result: "",
    resize: false,
    padding: 0,
    entries: null,
  },
  changeActiveLayerTextSize: {
    value: 0,
    result: "",
  },
  selectionMonitor: {
    lastBoundsKey: null,
    lastBounds: null,
    multiWarnBounds: null,
    callback: null,
  },
  createTextLayersInStoredSelections: {
    data: null,
    result: "",
    point: false,
    padding: 0,
    selections: [],
  },
  hiddenCleaningLayerIdsByDocument: {},
  documentSession: String(new Date().getTime()) + ":" + String(Math.random()),
  lastOpenedDocId: null,
  suspendedRun: null,
  pathScanFails: 0,
  pathScanBackoffAt: 0,
};

// How long the fast path-based shape scan stays disabled after 3 failures
var _PATH_SCAN_RETRY_MS = 3 * 60 * 1000;

// Older CEP hosts can expose the pre-suspension history until Photoshop
// refreshes. Selecting the saved state through Action Manager also publishes
// that pending history, without repainting the whole document. Refresh is a
// fallback for hosts where this does not publish the expected state.
function _suspendedHistoryIndex(doc, name, previousIndex, restored) {
  var index = doc.historyStates.length - 1;
  if ((index < 0 || doc.historyStates[index].name !== name) && previousIndex >= 0) {
    try {
      var reference = new ActionReference();
      reference.putIndex(stringIDToTypeID("historyState"), previousIndex + 1);
      var descriptor = new ActionDescriptor();
      descriptor.putReference(charID.Null, reference);
      executeAction(charID.Select, descriptor, DialogModes.NO);
      index = doc.historyStates.length - 1;
      if (restored && index >= 0 && doc.historyStates[index].name === name) restored.selected = true;
    } catch (selectError) {}
  }
  if (index < 0 || doc.historyStates[index].name !== name) {
    app.refresh();
    index = doc.historyStates.length - 1;
  }
  return index >= 0 && doc.historyStates[index].name === name ? index : -1;
}

// Shape detection reads pixels through temporary channels, paths and selections.
// Grouping those operations still retains a full scan in Photoshop history.
// Roll back and delete only that new state, never the user's undo/redo states.
function _withTemporaryHistory(name, fn, options) {
  var doc = app.activeDocument;
  var scanName = name;
  var historyLimit = null;
  var previousHistoryIndex = null;
  var reservedHistorySlot = false;
  // The smart paste reads right before a paste: that paste discards the redo
  // branch anyway, so its reads may run after an Undo (discardRedo)
  var discardRedo = !!(options && options.discardRedo);
  try {
    var count = doc.historyStates.length;
    previousHistoryIndex = _getActiveHistoryIndex();
    // Starting a new operation after Undo would discard the redo branch.
    if (_hostState.temporaryHistoryFailed || count < (discardRedo ? 1 : 2) ||
        (!discardRedo && previousHistoryIndex !== count - 1)) {
      return { error: "historyBusy" };
    }
    // A no-op or failed suspension must never match an existing user state.
    if (doc.historyStates[count - 1].name === scanName) scanName += " (temporary)";
    // Reserve room only when needed, then restore the preference in finally.
    // Otherwise the scan itself could evict a real undo state at capacity.
    historyLimit = app.preferences.numberOfHistoryStates;
    if (!(historyLimit > 0)) return { error: "historyBusy" };
    if (count >= historyLimit) {
      reservedHistorySlot = true;
      app.preferences.numberOfHistoryStates = count + 1;
      if (app.preferences.numberOfHistoryStates <= count) throw new Error("historyCapacity");
    }
  } catch (historyError) {
    if (reservedHistorySlot) {
      try { app.preferences.numberOfHistoryStates = historyLimit; } catch (limitError) {}
    }
    return { error: "historyBusy" };
  }

  // A history state remembers the layers that were selected when it was
  // made, and going back to it selects them again. A click on a layer makes
  // no state, so after "wand on the clean layer, click on a text layer" the
  // state before the scan still holds the clean layer: the revert below
  // would take the text layer away from the user (and from Align, and from
  // the TextShapeR read that runs by itself on every such click).
  var targetLayerIds = null;
  try {
    targetLayerIds = _getTargetLayerIds();
  } catch (targetError) {}

  var result = null;
  var previousRun = _hostState.suspendedRun;
  _hostState.suspendedRun = function () {
    try {
      result = fn();
    } catch (scanError) {
      result = null;
    }
  };
  try {
    // Never retry unsuspended: one failed scan could otherwise leave dozens
    // of history entries and evict the user's work before cleanup runs.
    doc.suspendHistory(scanName, "_hostState.suspendedRun()");
  } catch (suspendError) {
    result = null;
  } finally {
    _hostState.suspendedRun = previousRun;
    try {
      var restored = { selected: false };
      var scanIndex = _suspendedHistoryIndex(doc, scanName, previousHistoryIndex, restored);
      if (scanIndex > 0) {
        // The Action Manager fallback already restored this exact state.
        // Setting it again adds another synchronous Photoshop operation.
        if (!restored.selected || scanIndex - 1 !== previousHistoryIndex) doc.activeHistoryState = doc.historyStates[scanIndex - 1];
        var reference = new ActionReference();
        reference.putIndex(stringIDToTypeID("historyState"), scanIndex + 1);
        var descriptor = new ActionDescriptor();
        descriptor.putReference(charID.Null, reference);
        executeAction(charID.Delete, descriptor, DialogModes.NO);
      }
    } catch (restoreError) {
      // A host that cannot clean up must not accumulate more scan states.
      _hostState.temporaryHistoryFailed = true;
      result = { error: "historyBusy" };
    } finally {
      // Give the user's layers back (selecting layers makes no history state)
      if (targetLayerIds && targetLayerIds.length) {
        try {
          if (!_sameIds(_getTargetLayerIds(), targetLayerIds)) _selectLayersById(targetLayerIds);
        } catch (reselectError) {}
      }
      if (reservedHistorySlot) {
        try {
          app.preferences.numberOfHistoryStates = historyLimit;
        } catch (limitError) {
          _hostState.temporaryHistoryFailed = true;
          result = { error: "historyBusy" };
        }
      }
    }
  }
  return result;
}

function _clone(obj) {
  if (!obj || typeof obj !== "object") return obj;
  if (obj instanceof Array) {
    var arr = [];
    for (var i = 0; i < obj.length; i++) {
      arr[i] = _clone(obj[i]);
    }
    return arr;
  }
  var result = {};
  for (var key in obj) {
    if (obj.hasOwnProperty(key)) {
      result[key] = _clone(obj[key]);
    }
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
            color: { red: 0, green: 0, blue: 0 }
          }
        }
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
            hyphenate: true
          }
        }
      ]
    },
    typeUnit: "pixelsUnit"
  };
}

function _getHostDefaultStroke() {
  return {
    enabled: false,
    size: 0,
    opacity: 100,
    position: "outer",
    color: { r: 255, g: 255, b: 255 }
  };
}

function _ensureStyle(style) {
  var normalized = style ? _clone(style) : {};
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
  var ranges = style.textProps && style.textProps.layerText && style.textProps.layerText.textStyleRange;
  if (!ranges || !ranges.length) return style;
  for (var i = 0; i < ranges.length; i++) {
    if (!ranges[i] || !ranges[i].textStyle) continue;
    ranges[i].textStyle.size = size;
    if (ranges[i].textStyle.impliedFontSize != null) {
      ranges[i].textStyle.impliedFontSize = size;
    }
  }
  return style;
}

function _isPunctuationOnlyText(text) {
  return typeof text === "string" && /^[!?.,;:'"()\[\]~\-\u00A1\u00AB\u00BB\u00BF\u060C\u061B\u061F\u2013\u2014\u2018\u2019\u201C\u201D\u2026\u203C\u203D\u2047\u2048\u2049\u3001\u3002\u301C\uFF01\uFF1F\uFF5E]+$/.test(text.replace(/[\s\u00A0\u202F]+/g, ""));
}

// Style option: a line made only of punctuation ("?!", "!!") is set larger.
// Returns a copy, since one style can serve several selected layers
function _scaleStyleForPunctuationOnlyText(style, text) {
  if (!style) return style;
  var scale = parseFloat(style.punctuationOnlyScale);
  if (!(scale > 1) || !_isPunctuationOnlyText(text)) return style;
  var scaled = _clone(style);
  var ranges = scaled.textProps && scaled.textProps.layerText && scaled.textProps.layerText.textStyleRange;
  if (!ranges) return scaled;
  var fields = ["size", "impliedFontSize", "leading", "impliedLeading"];
  for (var i = 0; i < ranges.length; i++) {
    var textStyle = ranges[i] && ranges[i].textStyle;
    if (!textStyle) continue;
    for (var j = 0; j < fields.length; j++) {
      if (typeof textStyle[fields[j]] === "number") textStyle[fields[j]] *= scale;
    }
  }
  return scaled;
}

// The enlarged text must not wrap or lose a mark in a box sized for the selection
function _punctuationOnlyBoxDimensions(dimensions, data) {
  if (data.textSizeOverride > 0 || !data.style) return dimensions;
  var scale = parseFloat(data.style.punctuationOnlyScale);
  if (!(scale > 1) || !_isPunctuationOnlyText(data.text)) return dimensions;
  return { width: dimensions.width * scale, height: dimensions.height * scale };
}

function _resolveStyleSizeForDocument(style) {
  if (!style || style.autoSizeByPageWidth !== true || !documents.length) return style;
  var presets = style.sizePresets;
  if (!presets || presets.length < 2) return style;

  var pageWidth;
  try {
    pageWidth = activeDocument.width && activeDocument.width.as
      ? activeDocument.width.as("px")
      : parseFloat(activeDocument.width);
  } catch (widthError) {
    return style;
  }
  if (isNaN(pageWidth) || pageWidth <= 0) return style;

  var defaultIndex = parseInt(style.sizePresetDefaultIndex, 10);
  if (isNaN(defaultIndex) || defaultIndex < 0 || defaultIndex >= presets.length) defaultIndex = 0;
  var selectedSize = parseFloat(presets[defaultIndex]);
  var selectedThreshold = -1;
  var minWidths = style.sizePresetMinWidths || [];
  for (var i = 0; i < presets.length; i++) {
    if (i === defaultIndex) continue;
    var threshold = parseFloat(minWidths[i]);
    var presetSize = parseFloat(presets[i]);
    if (!isNaN(threshold) && threshold > 0 && !isNaN(presetSize) && presetSize > 0 &&
        pageWidth >= threshold && threshold > selectedThreshold) {
      selectedThreshold = threshold;
      selectedSize = presetSize;
    }
  }
  if (isNaN(selectedSize) || selectedSize <= 0) return style;

  var ranges = style.textProps && style.textProps.layerText && style.textProps.layerText.textStyleRange;
  if (!ranges || !ranges[0] || !ranges[0].textStyle) return style;
  _scaleTextStyleRanges(ranges, selectedSize);
  return style;
}

// The preset is the size of the style's first run: every run, its leading
// and its baseline shift follow it in proportion
function _scaleTextStyleRanges(ranges, size) {
  var base = parseFloat(ranges[0].textStyle.size);
  var scale = base > 0 ? size / base : 1;
  var fields = ["size", "impliedFontSize", "leading", "impliedLeading", "baselineShift", "impliedBaselineShift"];
  for (var i = 0; i < ranges.length; i++) {
    var textStyle = ranges[i] && ranges[i].textStyle;
    if (!textStyle) continue;
    for (var j = 0; j < fields.length; j++) {
      if (typeof textStyle[fields[j]] === "number") textStyle[fields[j]] *= scale;
    }
  }
  // The first run gets the preset itself, not a product off by a rounding
  ranges[0].textStyle.size = size;
  if (ranges[0].textStyle.impliedFontSize != null) {
    ranges[0].textStyle.impliedFontSize = size;
  }
}

function _pointTextByDom() {
  app.activeDocument.activeLayer.textItem.kind = TextType.POINTTEXT;
}

function _pointTextByAction() {
  var reference = new ActionReference();
  reference.putProperty(charID.Property, charID.TextShapeType);
  reference.putEnumerated(charID.TextLayer, charID.Ordinal, charID.Target);
  var descriptor = new ActionDescriptor();
  descriptor.putReference(charID.Null, reference);
  descriptor.putEnumerated(charID.To, charID.TextShapeType, charID.Point);
  executeAction(charID.Set, descriptor, DialogModes.NO);
}

// Each way of converting, until the layer reads as converted: a way that
// throws and one Photoshop accepts without doing anything both leave the
// layer as it was, so only the layer itself tells (issue #221)
function _convertUntil(ways, converted) {
  for (var i = 0; i < ways.length; i++) {
    try {
      ways[i]();
    } catch (wayError) {}
    try {
      if (converted()) return true;
    } catch (readError) {}
  }
  return false;
}

// False when the layer is still a box text after every way: the caller then
// treats it as the paragraph text it is
function _changeToPointText() {
  return _convertUntil([_pointTextByDom, _pointTextByAction], _textLayerIsPointText);
}

function _changeToBoxText() {
  var reference = new ActionReference();
  reference.putProperty(charID.Property, charID.TextShapeType);
  reference.putEnumerated(charID.TextLayer, charID.Ordinal, charID.Target);
  var descriptor = new ActionDescriptor();
  descriptor.putReference(charID.Null, reference);
  descriptor.putEnumerated(charID.To, charID.TextShapeType, stringIDToTypeID("box"));
  executeAction(charID.Set, descriptor, DialogModes.NO);
}

function _layerIsTextLayer() {
  var kindProp = stringIDToTypeID("layerKind");
  var layer = _getCurrent(charID.Layer, kindProp);
  if (layer.hasKey(kindProp)) {
    return layer.getInteger(kindProp) === 3;
  }
  return _getCurrent(charID.Layer, charID.Text).hasKey(charID.Text);
}

function _getActiveLayerId() {
  var layerIdProp = stringIDToTypeID("layerID");
  var reference = new ActionReference();
  reference.putProperty(charID.Property, layerIdProp);
  reference.putEnumerated(charID.Layer, charID.Ordinal, charID.Target);
  return executeActionGet(reference).getInteger(layerIdProp);
}

// IDs of the selected layers, in stack order; the active layer when the
// document reports none
function _getTargetLayerIds() {
  var targetLayers = stringIDToTypeID("targetLayers");
  var layerIdProp = stringIDToTypeID("layerID");
  var reference = new ActionReference();
  reference.putProperty(charID.Property, targetLayers);
  reference.putEnumerated(charID.Document, charID.Ordinal, charID.Target);
  var doc = executeActionGet(reference);
  if (!doc.hasKey(targetLayers)) return [_getActiveLayerId()];
  var list = doc.getList(targetLayers);
  var offset = _documentHasBackgroundLayer() ? 0 : 1;
  var ids = [];
  for (var i = 0; i < list.count; i++) {
    var idRef = new ActionReference();
    idRef.putProperty(charID.Property, layerIdProp);
    idRef.putIndex(charID.Layer, list.getReference(i).getIndex() + offset);
    ids.push(executeActionGet(idRef).getInteger(layerIdProp));
  }
  return ids;
}

function _sameIds(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (var i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function _duplicateActiveLayer() {
  var reference = new ActionReference();
  reference.putEnumerated(charID.Layer, charID.Ordinal, charID.Target);
  var descriptor = new ActionDescriptor();
  descriptor.putReference(charID.Null, reference);
  executeAction(stringIDToTypeID("duplicate"), descriptor, DialogModes.NO);
}

function _deleteActiveLayer() {
  var reference = new ActionReference();
  reference.putEnumerated(charID.Layer, charID.Ordinal, charID.Target);
  var descriptor = new ActionDescriptor();
  descriptor.putReference(charID.Null, reference);
  executeAction(charID.Delete, descriptor, DialogModes.NO);
}

function _selectLayerById(layerId) {
  var reference = new ActionReference();
  reference.putIdentifier(charID.Layer, layerId);
  var descriptor = new ActionDescriptor();
  descriptor.putReference(charID.Null, reference);
  executeAction(charID.Select, descriptor, DialogModes.NO);
}

function _selectLayersById(layerIds) {
  if (!layerIds || !layerIds.length) return;
  var reference = new ActionReference();
  for (var i = 0; i < layerIds.length; i++) {
    reference.putIdentifier(charID.Layer, layerIds[i]);
  }
  var descriptor = new ActionDescriptor();
  descriptor.putReference(charID.Null, reference);
  descriptor.putBoolean(stringIDToTypeID("makeVisible"), false);
  executeAction(charID.Select, descriptor, DialogModes.NO);
}

function _textLayerIsPointText() {
  var textKey = _getCurrent(charID.Layer, charID.Text).getObjectValue(charID.Text);
  var textType = textKey.getList(stringIDToTypeID("textShape")).getObjectValue(0).getEnumerationValue(charID.TextShapeType);
  return textType === charID.Point;
}

function _resolveStylePointText(style, fallbackPointText) {
  if (style && style.textType === "point") return true;
  if (style && style.textType === "paragraph") return false;
  return !!fallbackPointText;
}

// Style application and size reads only use the first run. Trim the local
// descriptor before JAM walks every style, including nested default styles.
// Reads for the editor and +/- still request the complete layer.
function _firstTextRun() {
  try {
    var text = _getCurrent(charID.Layer, charID.Text).getObjectValue(charID.Text);
    var keys = [charID.TextStyleRange, stringIDToTypeID("paragraphStyleRange")];
    for (var i = 0; i < keys.length; i++) {
      if (!text.hasKey(keys[i])) continue;
      var ranges = text.getList(keys[i]);
      if (ranges.count <= 1) continue;
      var first = new ActionList();
      first.putObject(ranges.getObjectType(0), ranges.getObjectValue(0));
      text.putList(keys[i], first);
    }
    var meaningful = jamEngine.meaningfulIds;
    var friendly = jamEngine.parseFriendly;
    try {
      jamEngine.meaningfulIds = true;
      jamEngine.parseFriendly = true;
      var json = jamEngine.classIdAndActionDescriptorToJson(charID.TextLayer, text);
      return jamText.fromLayerTextObject(["<object>", [json["<class>"], json["<descriptor>"]]], true);
    } finally {
      jamEngine.meaningfulIds = meaningful;
      jamEngine.parseFriendly = friendly;
    }
  } catch (readError) {
    return jamText.getLayerText();
  }
}

function _getTextLayerSize() {
  try {
    var size = _liveTextSize(_firstTextRun());
    if (size) return size;
  } catch (e) {}
  return _hostState.fallbackTextSize || 20;
}

// The unit that size is in: Photoshop's own type unit, not a style's
function _getTextLayerUnit() {
  try {
    var unit = _firstTextRun().typeUnit;
    if (_KNOWN_TYPE_UNITS[unit]) return unit;
  } catch (e) {}
  return "pointsUnit";
}

function _convertPixelToPoint(value, resolution) {
  var res = resolution > 0 ? resolution : activeDocument.resolution;
  return (parseInt(value) / res) * 72;
}

function _convertPixelToPointExact(value, resolution) {
  var res = resolution > 0 ? resolution : activeDocument.resolution;
  return (value / res) * 72;
}

// Span (in points) for the temporary measuring box used while re-flowing
// box text. The type engine's cost scales with the box's PIXEL size, and an
// oversized box makes Photoshop pop its "Processing text" progress dialog
// on every relayout — so derive the span from the document size and cap it
// in pixels instead of using a huge fixed point value.
function _getMeasureBoxSpanPoints() {
  var size = _getDocumentPixelSize();
  var docSpanPx = 2 * Math.max(size.width, size.height);
  var spanPx = docSpanPx > 0 ? Math.min(docSpanPx, 20000) : 20000;
  return _convertPixelToPointExact(spanPx);
}

function _createCurrent(target, id) {
  var reference = new ActionReference();
  if (id > 0) reference.putProperty(charID.Property, id);
  reference.putEnumerated(target, charID.Ordinal, charID.Target);
  return reference;
}

function _getCurrent(target, id) {
  return executeActionGet(_createCurrent(target, id));
}

function _getCurrentDocumentId() {
  var documentId = stringIDToTypeID("documentID");
  return _getCurrent(charID.Document, documentId).getInteger(documentId);
}

function _documentHasBackgroundLayer() {
  var reference = new ActionReference();
  reference.putProperty(charID.Property, charID.Background);
  reference.putEnumerated(charID.Layer, charID.Ordinal, charID.Back);
  return executeActionGet(reference).getBoolean(charID.Background);
}

function _getLayerByIndex(index) {
  var reference = new ActionReference();
  reference.putIndex(charID.Layer, index);
  return executeActionGet(reference);
}

function _getLayerPropertyByIndex(property, index) {
  var reference = new ActionReference();
  reference.putProperty(charID.Property, property);
  reference.putIndex(charID.Layer, index);
  return executeActionGet(reference);
}

function _layerExistsById(id) {
  try {
    var reference = new ActionReference();
    reference.putProperty(charID.Property, charID.LayerID);
    reference.putIdentifier(charID.Layer, id);
    executeActionGet(reference);
    return true;
  } catch (e) {
    return false;
  }
}

function _setLayerVisibilityByIds(ids, visible, skipExistenceCheck) {
  if (!ids || !ids.length) return 0;
  var references = new ActionList();
  var added = 0;
  for (var i = 0; i < ids.length; i++) {
    // A cleaning layer may have been deleted while hidden. Typesetterer
    // silently skipped those stale IDs when restoring them.
    if (visible && !skipExistenceCheck && !_layerExistsById(ids[i])) continue;
    var reference = new ActionReference();
    reference.putIdentifier(charID.Layer, ids[i]);
    references.putReference(reference);
    added++;
  }
  if (!added) return 0;
  var descriptor = new ActionDescriptor();
  descriptor.putList(charID.Null, references);
  executeAction(visible ? charID.Show : charID.Hide, descriptor, DialogModes.NO);
  return added;
}

function _collectVisibleCleaningLayerIds() {
  var numberOfLayers = stringIDToTypeID("numberOfLayers");
  var layerSection = stringIDToTypeID("layerSection");
  var layerSectionStart = stringIDToTypeID("layerSectionStart");
  var layerSectionEnd = stringIDToTypeID("layerSectionEnd");
  var layerKindProp = stringIDToTypeID("layerKind");
  var index = _getCurrent(charID.Document, numberOfLayers).getInteger(numberOfLayers);
  // Preserve the real background, or the bottom-most layer when the document
  // has no formal background layer, exactly as Typesetterer did.
  var stopIndex = _documentHasBackgroundLayer() ? 0 : 1;
  var parentVisibility = [];
  var ids = [];

  while (index > stopIndex) {
    var secDesc = _getLayerPropertyByIndex(layerSection, index);
    var section = secDesc.getEnumerationValue(layerSection);
    if (section === layerSectionStart) {
      parentVisibility.push(_getLayerPropertyByIndex(charID.Visible, index).getBoolean(charID.Visible));
    } else if (section === layerSectionEnd) {
      parentVisibility.pop();
    } else {
      var parentsVisible = true;
      for (var i = 0; i < parentVisibility.length; i++) {
        parentsVisible = parentsVisible && parentVisibility[i];
      }
      if (parentsVisible) {
        var visible = _getLayerPropertyByIndex(charID.Visible, index).getBoolean(charID.Visible);
        if (visible) {
          var kindDesc = _getLayerPropertyByIndex(layerKindProp, index);
          var isText = kindDesc.hasKey(layerKindProp) ? kindDesc.getInteger(layerKindProp) === 3 : _getLayerPropertyByIndex(charID.Text, index).hasKey(charID.Text);
          var isAdjKind = kindDesc.hasKey(layerKindProp) ? kindDesc.getInteger(layerKindProp) === 2 : false;
          if (!isText && !isAdjKind) {
            var isBg = _getLayerPropertyByIndex(charID.Background, index).getBoolean(charID.Background);
            if (!isBg && !_getLayerPropertyByIndex(charID.AdjustmentLayer, index).hasKey(charID.AdjustmentLayer)) {
              ids.push(_getLayerPropertyByIndex(charID.LayerID, index).getInteger(charID.LayerID));
            }
          }
        }
      }
    }
    index--;
  }
  return ids;
}

function toggleCleaningLayers() {
  if (!documents.length) return "doc";
  var documentKey = String(_getCurrentDocumentId());
  var hiddenByDocument = _hostState.hiddenCleaningLayerIdsByDocument;
  if (hiddenByDocument.hasOwnProperty(documentKey)) {
    var idsToRestore = hiddenByDocument[documentKey];
    _setLayerVisibilityByIds(idsToRestore, true);
    delete hiddenByDocument[documentKey];
    return "shown:" + idsToRestore.length;
  }
  var idsToHide = _collectVisibleCleaningLayerIds();
  _setLayerVisibilityByIds(idsToHide, false);
  var storedKeys = [];
  for (var k in hiddenByDocument) {
    if (hiddenByDocument.hasOwnProperty(k)) storedKeys.push(k);
  }
  if (storedKeys.length >= 32) delete hiddenByDocument[storedKeys[0]];
  hiddenByDocument[documentKey] = idsToHide;
  return "hidden:" + idsToHide.length;
}

function _deselect() {
  var reference = new ActionReference();
  reference.putProperty(charID.Channel, charID.FrameSelect);
  var descriptor = new ActionDescriptor();
  descriptor.putReference(charID.Null, reference);
  descriptor.putEnumerated(charID.To, charID.Ordinal, charID.None);
  executeAction(charID.Set, descriptor, DialogModes.NO);
}

function _getBoundsFromDescriptor(bounds) {
  var top = bounds.getInteger(charID.Top);
  var left = bounds.getInteger(charID.Left);
  var right = bounds.getInteger(charID.Right);
  var bottom = bounds.getInteger(charID.Bottom);
  return {
    top: top,
    left: left,
    right: right,
    bottom: bottom,
    width: right - left,
    height: bottom - top,
    xMid: (left + right) / 2,
    yMid: (top + bottom) / 2,
  };
}

// Photoshop returns "solid" beside the bounds for a filled rectangle.
// Only trust an explicit true, never infer it from the bounding box.
function _getCurrentSelectionBounds(info) {
  var doc = _getCurrent(charID.Document, charID.FrameSelect);
  if (doc.hasKey(charID.FrameSelect)) {
    if (info) {
      var solid = stringIDToTypeID("solid");
      info.solid = doc.hasKey(solid) && doc.getBoolean(solid);
    }
    var bounds = doc.getObjectValue(charID.FrameSelect);
    return _getBoundsFromDescriptor(bounds);
  }
}

function _getCurrentTextLayerBounds() {
  var boundsTypeId = stringIDToTypeID("bounds");
  var bounds = _getCurrent(charID.Layer, boundsTypeId).getObjectValue(boundsTypeId);
  return _getBoundsFromDescriptor(bounds);
}

function _modifySelectionBounds(amount) {
  if (amount == 0) return;
  var size = new ActionDescriptor();
  size.putUnitDouble(charID.By, charID.PixelUnit, Math.abs(amount));
  executeAction(amount > 0 ? charID.Expand : charID.Contract, size, DialogModes.NO);
}


function _getAdjustedSelectionBounds(bounds, amount) {
  if (!bounds || amount === 0) return bounds;

  var doc;
  try {
    doc = app.activeDocument;
  } catch (error) {
    doc = null;
  }

  if (!doc || !doc.selection) {
    return _getAdjustedSelectionBoundsFallback(bounds, amount);
  }

  var tempChannel = _createTempSelectionChannel(doc);
  if (!tempChannel) {
    return _getAdjustedSelectionBoundsFallback(bounds, amount);
  }

  var adjusted = null;
  try {
    _modifySelectionBounds(amount);
    adjusted = _getCurrentSelectionBounds();
  } catch (error2) {
    adjusted = null;
  } finally {
    try {
      doc.selection.load(tempChannel);
    } catch (restoreError) {}
    try {
      tempChannel.remove();
    } catch (removeError) {}
  }

  if (!adjusted) {
    return _getAdjustedSelectionBoundsFallback(bounds, amount);
  }
  return adjusted;
}

function _createTempSelectionChannel(doc) {
  // One duplicate saves the live mask without activating the alpha channel.
  // Keep the DOM route on older hosts that refuse this action.
  try {
    _storeSelectionChannel(_TEMP_SELECTION_CHANNEL);
    return doc.channels.getByName(_TEMP_SELECTION_CHANNEL);
  } catch (duplicateError) {}
  var channel = null;
  try {
    channel = doc.channels.getByName(_TEMP_SELECTION_CHANNEL);
    channel.remove();
  } catch (e) {}

  try {
    channel = doc.channels.add();
    channel.name = _TEMP_SELECTION_CHANNEL;
    doc.selection.store(channel);
    return channel;
  } catch (error) {
    if (channel) {
      try {
        channel.remove();
      } catch (removeError) {}
    }
    return null;
  }
}

function _getAdjustedSelectionBoundsFallback(bounds, amount) {
  if (!bounds || amount === 0) return bounds;
  var delta = Math.abs(amount);
  if (amount < 0) {
    if (bounds.width <= delta * 2 || bounds.height <= delta * 2) {
      return null;
    }
    var contracted = {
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
  } else {
    var expanded = {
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
}

function _clampAdjustAmount(bounds, amount) {
  if (!bounds || amount >= 0) return amount;
  // Avoid over-contracting small selections: keep at least 2px margin per side
  var maxContract = Math.floor(Math.min(bounds.width, bounds.height) / 2 - 1);
  if (maxContract <= 0) return 0;
  return -Math.min(Math.abs(amount), maxContract);
}

function _getAdaptiveSelectionOpenRadius(bounds) {
  if (!bounds) return 0;
  var shortestSide = Math.min(bounds.width, bounds.height);
  var maxRadius = Math.floor(shortestSide / 2 - 1);
  if (maxRadius <= 0) return 0;
  var radius = Math.max(_MIN_SELECTION_OPEN_RADIUS, Math.round(shortestSide * _SELECTION_OPEN_RATIO));
  return Math.min(radius, maxRadius);
}

// Morphological opening of the selection (contract then expand by the same
// radius): cuts the bubble's tail. It wipes everything thinner than the radius,
// and a marquee taken around a text has holes on its letters: the strip between
// the text and the outline goes, and the bounds shrink towards the far side of
// the bubble. `holes` lists the text boxes to fill for the measure.
function _getAdaptiveOpenedSelectionBounds(bounds, holes) {
  if (!bounds) return bounds;

  var radius = _getAdaptiveSelectionOpenRadius(bounds);
  if (radius <= 0) return bounds;

  var doc;
  try {
    doc = app.activeDocument;
  } catch (error) {
    doc = null;
  }

  if (!doc || !doc.selection) {
    return bounds;
  }

  var tempChannel = _createTempSelectionChannel(doc);
  if (!tempChannel) {
    return bounds;
  }

  var opened = null;
  var attemptRadius = radius;
  try {
    while (attemptRadius >= 1 && !opened) {
      if (attemptRadius !== radius) {
        try {
          doc.selection.load(tempChannel);
        } catch (retryRestoreError) {
          break;
        }
      }

      var candidate = null;
      _fillSelectionHoles(holes, bounds);
      try {
        _modifySelectionBounds(-attemptRadius);
        var contracted = _getCurrentSelectionBounds();
        if (contracted && contracted.width > 1 && contracted.height > 1) {
          _modifySelectionBounds(attemptRadius);
          candidate = _getCurrentSelectionBounds();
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
    try {
      doc.selection.load(tempChannel);
    } catch (restoreError) {}
    try {
      tempChannel.remove();
    } catch (removeError) {}
  }

  return opened || bounds;
}

// The part of each box inside `bounds`: a text beside the marquee fills nothing
function _fillSelectionHoles(holes, bounds) {
  for (var i = 0; holes && i < holes.length; i++) {
    var inside = _rectOverlap(holes[i], bounds);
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

// A vertical text (Chinese, Japanese) runs down its columns and the columns
// follow each other from right to left: its lines wrap at the frame's height
// and stack along its width. The frame functions below take the two the way
// the text reads them, "width" the side the lines wrap at and "height" the
// side they stack along, and _setTextBoxSize turns them for a vertical layer.
function _styleIsVertical(style) {
  return !!(style && style.textProps && style.textProps.layerText && style.textProps.layerText.orientation === "vertical");
}

function _activeTextIsVertical() {
  try {
    var textKey = _getCurrent(charID.Layer, charID.Text).getObjectValue(charID.Text);
    var orientation = stringIDToTypeID("orientation");
    var shape = textKey.getList(stringIDToTypeID("textShape")).getObjectValue(0);
    // The shape says it; an older file may only say it on the text itself
    var holder = shape.hasKey(orientation) ? shape : textKey;
    return typeIDToStringID(holder.getEnumerationValue(orientation)) === "vertical";
  } catch (error) {
    return false;
  }
}

function _calculateSelectionDimensions(selection, padding, vertical) {
  if (!selection) return { width: 0, height: 0 };
  var width = (vertical ? selection.height : selection.width) * _DEFAULT_SELECTION_SCALE;
  if (padding > 0) {
    width = Math.max(width - padding * 2, _MIN_TEXTBOX_WIDTH);
  }
  return {
    width: width,
    height: vertical ? selection.width : selection.height,
  };
}

function _resizeTextBoxToContent(width, currentBounds, knownSize, knownVertical, resolution) {
  var textSize = knownSize;
  var vertical = knownVertical;
  if (!(textSize > 0) || vertical === undefined) {
    var textParams = jamText.getLayerText();
    if (!(textSize > 0)) {
      textSize = textParams && textParams.layerText && textParams.layerText.textStyleRange &&
        textParams.layerText.textStyleRange[0] && textParams.layerText.textStyleRange[0].textStyle &&
        textParams.layerText.textStyleRange[0].textStyle.size;
      if (!(textSize > 0)) textSize = 12;
    }
    if (vertical === undefined) {
      var shape = textParams && textParams.layerText && textParams.layerText.textShape && textParams.layerText.textShape[0];
      var orientation = shape && shape.orientation ? shape.orientation : null;
      if (!orientation && textParams && textParams.layerText) orientation = textParams.layerText.orientation;
      vertical = orientation === "vertical";
    }
  }
  _setTextBoxSize(width, (vertical ? currentBounds.width : currentBounds.height) + textSize + 2, vertical, resolution);
}

function _positionLayerWithinSelection(selection, bounds) {
  if (!selection || !bounds) return;
  var offsetX = selection.xMid - bounds.xMid;
  var offsetY = selection.yMid - bounds.yMid;
  if (offsetX || offsetY) _moveLayer(offsetX, offsetY);
}

function _createMagicWandSelection(tolerance) {
  try {
    var bounds = _getCurrentTextLayerBounds();
    var x = Math.max(bounds.left - 5, 0);
    var y = Math.max(bounds.yMid, 0);
    _checkWandPointOnCanvas(x, y);
    var desc = new ActionDescriptor();
    var ref = new ActionReference();
    ref.putProperty(charID.Channel, charID.FrameSelect);
    desc.putReference(charID.Null, ref);

    var pos = new ActionDescriptor();
    pos.putUnitDouble(charID.Horizontal, charID.PixelUnit, x);
    pos.putUnitDouble(charID.Vertical, charID.PixelUnit, y);
  desc.putObject(charID.To, stringIDToTypeID("paint"), pos);

  desc.putInteger(stringIDToTypeID("tolerance"), tolerance || 20);
  desc.putBoolean(stringIDToTypeID("contiguous"), true);
  desc.putBoolean(stringIDToTypeID("merged"), true);
  desc.putBoolean(stringIDToTypeID("antiAlias"), true);
  executeAction(charID.Set, desc, DialogModes.NO);
  } catch (e) {}
}

function _moveLayer(offsetX, offsetY) {
  var amount = new ActionDescriptor();
  amount.putUnitDouble(charID.Horizontal, charID.PixelUnit, offsetX);
  amount.putUnitDouble(charID.Vertical, charID.PixelUnit, offsetY);
  var target = new ActionDescriptor();
  target.putReference(charID.Null, _createCurrent(charID.Layer));
  target.putObject(charID.To, charID.Offset, amount);
  executeAction(charID.Move, target, DialogModes.NO);
}

/* ========================================================= */
/* ===== bubble detection: auto-centre and double bubble ==== */
/* ========================================================= */
// Auto-centre after a paste (off / single / multi) and "centre double
// bubble". uxp-src/host/photoshop.js mirrors this section function for
// function; scripts/testUxpHost.js compares the pure helpers.
// Every wand probe replaces the live selection: the callers park the user's
// selection in a channel first (_saveSelectionState) and put it back after.
// The optional double-bubble wand mode may override
// _getAdaptiveOpenedSelectionBounds and answer {error}: _openedBubble checks
// every answer and falls back on the probed bubble itself.

var _AUTO_CENTER_MODES = { single: true, multi: true };
var _BUBBLE_WAND_TOLERANCE = 20;
var _MAX_BUBBLE_RATIO = 40;
var _MIN_BUBBLE_AREA = 200;
// A probe that lands on a glyph straddling the text centre selects that
// glyph: a bubble covers at least half the area of its text
var _MIN_BUBBLE_TEXT_COVER = 0.5;
var _MIN_DISPLAYED_TEXT_SIZE = 1;
var _SAVED_SELECTION_CHANNEL = "__TyperSavedSelection__";

/* ----------------------- pure helpers ----------------------- */

function _rectFrom(left, top, right, bottom) {
  left = Number(left);
  top = Number(top);
  right = Number(right);
  bottom = Number(bottom);
  if (!isFinite(left) || !isFinite(top) || !isFinite(right) || !isFinite(bottom)) return null;
  if (right <= left || bottom <= top) return null;
  return {
    top: top,
    left: left,
    right: right,
    bottom: bottom,
    width: right - left,
    height: bottom - top,
    xMid: (left + right) / 2,
    yMid: (top + bottom) / 2,
  };
}

function _unionRect(rects) {
  if (!rects || !rects.length) return null;
  var left = rects[0].left, top = rects[0].top, right = rects[0].right, bottom = rects[0].bottom;
  for (var i = 1; i < rects.length; i++) {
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
  var area = rect.width * rect.height;
  if (docSize && docSize.width && docSize.height && area > docSize.width * docSize.height * 0.45) return null;
  if (area < _MIN_BUBBLE_AREA) return null;
  return rect;
}

function _rectOverlap(a, b) {
  if (!a || !b) return null;
  return _rectFrom(Math.max(a.left, b.left), Math.max(a.top, b.top), Math.min(a.right, b.right), Math.min(a.bottom, b.bottom));
}

function _containsPoint(rect, x, y, tolerance) {
  var t = tolerance || 0;
  return x >= rect.left - t && x <= rect.right + t && y >= rect.top - t && y <= rect.bottom + t;
}

function _containsBox(rect, box, tolerance) {
  var t = tolerance === undefined ? 2 : tolerance;
  return box.left >= rect.left - t && box.right <= rect.right + t && box.top >= rect.top - t && box.bottom <= rect.bottom + t;
}

// A wand probe can leak into a neighbouring bubble, a merged double bubble or
// the page background: a candidate is the bubble of a text only when it holds
// the text centre, is not absurdly larger than the text and holds no centre
// that must stay out (the other half of a double bubble).
function _bubbleCandidateValid(rect, box, docSize, exclude, sizePixels) {
  if (!_usableBubble(rect, docSize) || !box) return false;
  if (!_containsPoint(rect, box.xMid, box.yMid, 1)) return false;
  if (rect.width * rect.height < box.width * box.height * _MIN_BUBBLE_TEXT_COVER) return false;
  var pad = 4 * (sizePixels > 0 ? sizePixels : 20);
  var reference = (box.width + pad) * (box.height + pad);
  if (rect.width * rect.height > reference * _MAX_BUBBLE_RATIO) return false;
  var others = exclude || [];
  for (var i = 0; i < others.length; i++) {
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
  var value = Number(size);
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
  var copy = _rectFrom(found.left, found.top, found.right, found.bottom);
  copy.probeX = x;
  copy.probeY = y;
  return copy;
}

function _sortByKey(entries, key) {
  // Insertion sort: stable, and clearer than a comparator over a few items
  for (var i = 1; i < entries.length; i++) {
    var current = entries[i];
    var j = i - 1;
    while (j >= 0 && entries[j][key] > current[key]) {
      entries[j + 1] = entries[j];
      j--;
    }
    entries[j + 1] = current;
  }
  return entries;
}

function _separatedOrder(boxes, lo, hi) {
  var order = [];
  for (var i = 0; i < boxes.length; i++) {
    order.push({ box: boxes[i], index: i, sum: boxes[i][lo] + boxes[i][hi] });
  }
  _sortByKey(order, "sum");
  for (var k = 1; k < order.length; k++) {
    if (order[k].box[lo] < order[k - 1].box[hi]) return null;
  }
  return order;
}

function _cutLimits(rect, boxes, order, lo, hi, loValue, hiValue) {
  var limits = [];
  for (var i = 0; i < boxes.length; i++) limits.push([rect[lo], rect[hi]]);
  for (var k = 1; k < order.length; k++) {
    var cut = (loValue(order[k - 1]) + hiValue(order[k])) / 2;
    limits[order[k - 1].index][1] = cut;
    limits[order[k].index][0] = cut;
  }
  return limits;
}

function _boxRight(entry) {
  return entry.box.right;
}

function _boxLeft(entry) {
  return entry.box.left;
}

function _boxBottom(entry) {
  return entry.box.bottom;
}

function _boxTop(entry) {
  return entry.box.top;
}

function _entryCentre(entry) {
  return entry.centre;
}

// Cuts a merged bubble into one part per text, only along the axes where the
// texts are apart, in the middle of the gap between neighbouring texts.
// Overlapping texts are cut between their centres, on the axis they are
// furthest apart. Parts come back in the order of `boxes`.
function _splitBubble(rect, boxes) {
  var parts = [];
  var i;
  var byX = _separatedOrder(boxes, "left", "right");
  var byY = _separatedOrder(boxes, "top", "bottom");
  if (!byX && !byY) {
    var minX = boxes[0].xMid, maxX = boxes[0].xMid, minY = boxes[0].yMid, maxY = boxes[0].yMid;
    for (i = 1; i < boxes.length; i++) {
      minX = Math.min(minX, boxes[i].xMid);
      maxX = Math.max(maxX, boxes[i].xMid);
      minY = Math.min(minY, boxes[i].yMid);
      maxY = Math.max(maxY, boxes[i].yMid);
    }
    var horizontal = maxX - minX >= maxY - minY;
    var mid = horizontal ? "xMid" : "yMid";
    var centres = [];
    for (i = 0; i < boxes.length; i++) centres.push({ box: boxes[i], index: i, centre: boxes[i][mid] });
    _sortByKey(centres, "centre");
    var limits = horizontal
      ? _cutLimits(rect, boxes, centres, "left", "right", _entryCentre, _entryCentre)
      : _cutLimits(rect, boxes, centres, "top", "bottom", _entryCentre, _entryCentre);
    for (i = 0; i < boxes.length; i++) {
      parts.push((horizontal
        ? _rectFrom(limits[i][0], rect.top, limits[i][1], rect.bottom)
        : _rectFrom(rect.left, limits[i][0], rect.right, limits[i][1])) || rect);
    }
    return parts;
  }
  var xs = byX ? _cutLimits(rect, boxes, byX, "left", "right", _boxRight, _boxLeft) : null;
  var ys = byY ? _cutLimits(rect, boxes, byY, "top", "bottom", _boxBottom, _boxTop) : null;
  for (i = 0; i < boxes.length; i++) {
    var left = xs ? xs[i][0] : rect.left;
    var right = xs ? xs[i][1] : rect.right;
    var top = ys ? ys[i][0] : rect.top;
    var bottom = ys ? ys[i][1] : rect.bottom;
    parts.push(_rectFrom(left, top, right, bottom) || rect);
  }
  return parts;
}

function _idInList(id, ids) {
  for (var i = 0; i < ids.length; i++) {
    if (ids[i] === id) return true;
  }
  return false;
}

function _autoCenterEnabled(data) {
  return !!(data && _AUTO_CENTER_MODES[data.autoCenter] === true);
}

// "Centre double bubble" needs at least two layers, all of them text
function _doubleBubbleEntriesValid(entries) {
  if (!entries || entries.length < 2) return false;
  for (var i = 0; i < entries.length; i++) {
    if (!entries[i] || !entries[i].text) return false;
  }
  return true;
}

function _transformScale(layerText) {
  var t = layerText && layerText.transform;
  if (!t) return 1;
  var xx = Number(t.xx) || 0, xy = Number(t.xy) || 0, yx = Number(t.yx) || 0, yy = Number(t.yy) || 0;
  var sx = Math.sqrt(xx * xx + xy * xy);
  var sy = Math.sqrt(yx * yx + yy * yy);
  var scale = sy || sx;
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
  var result = { value: NaN, unit: "pointsUnit", pixels: NaN };
  var layerText = textParams && textParams.layerText;
  var range = layerText && layerText.textStyleRange && layerText.textStyleRange[0];
  var style = range && range.textStyle;
  if (!style) return result;
  result.unit = textParams.typeUnit || "pointsUnit";
  var base = Number(style.size);
  var implied = Number(style.impliedFontSize);
  // No nested ternary here: once minified ExtendScript misreads it
  var value = NaN;
  if (isFinite(implied) && implied > 0) {
    value = implied;
  } else if (isFinite(base)) {
    value = base * _transformScale(layerText);
  }
  if (!isFinite(value) || value <= 0) return result;
  result.value = value;
  result.pixels = _typeValueToPixels(value, result.unit, resolution || 72);
  return result;
}

// Photoshop reads `size`, `leading` and `baselineShift` before the layer
// transform but takes a written value as a displayed one: a stored value
// written back on a scaled layer would change the text by the transform.
function _displayedStyleValue(style, key, impliedKey, scale) {
  var implied = style[impliedKey];
  if (implied !== undefined && implied !== null && isFinite(Number(implied))) return Number(implied);
  return Number(style[key]) * scale;
}

// The size a layer shows, the one to write back to keep it (a layer scaled
// with Free Transform stores the size it had before). Null without a size.
function _liveTextSize(textParams) {
  var layerText = textParams && textParams.layerText;
  var range = layerText && layerText.textStyleRange && layerText.textStyleRange[0];
  var style = range && range.textStyle;
  if (!style) return null;
  if (style.size === undefined || style.size === null) return null;
  var shown = _displayedStyleValue(style, "size", "impliedFontSize", _transformScale(layerText));
  if (isFinite(shown) && shown > 0) return shown;
  return style.size;
}

// A layer's own style run as values to write back: the size, leading and
// baseline shift it shows, not the ones stored before its transform
function _displayedTextRange(range, layerText) {
  var copy = _clone(range);
  var style = copy.textStyle;
  if (!style) return copy;
  var scale = _transformScale(layerText);
  var pairs = [["size", "impliedFontSize"], ["leading", "impliedLeading"], ["baselineShift", "impliedBaselineShift"]];
  for (var i = 0; i < pairs.length; i++) {
    var value = style[pairs[i][0]];
    if (value === undefined || value === null) continue;
    style[pairs[i][0]] = _displayedStyleValue(style, pairs[i][0], pairs[i][1], scale);
    delete style[pairs[i][1]];
  }
  return copy;
}

// A box frame scaled with its text. Point text has no frame: null.
function _scaleTextShape(shape, ratio) {
  if (!shape || shape.textType !== "box" || !shape.bounds) return null;
  var scaled = _clone(shape);
  var keys = ["top", "left", "right", "bottom"];
  for (var i = 0; i < keys.length; i++) {
    var value = Number(scaled.bounds[keys[i]]);
    if (isFinite(value)) scaled.bounds[keys[i]] = value * ratio;
  }
  return scaled;
}

// Size +/-: the step applies to the displayed size (stored size x layer
// transform), so a scaled layer moves by what the user sees; the stored size
// changes by the same ratio. The fast path is only safe when every run has
// the same size, and a fixed leading only scales when it is shared too.
// `frame` is the box frame before the change: the caller scales it by the
// ratio Photoshop really applied (see _fitFrameToTextSize).
function _textResizePlan(textParams, delta, resolution) {
  var layerText = textParams && textParams.layerText;
  var ranges = layerText && layerText.textStyleRange;
  if (!ranges || !ranges.length) return null;
  var sized = [];
  for (var i = 0; i < ranges.length; i++) {
    if (ranges[i] && ranges[i].textStyle && Number(ranges[i].textStyle.size) > 0) sized.push(ranges[i].textStyle);
  }
  if (!sized.length) return null;
  var first = sized[0];
  var base = Number(first.size);
  var shown = _displayedTextSize(textParams, resolution).value;
  if (!(base > 0) || !(shown > 0) || !isFinite(delta)) return null;
  var nextShown = Math.max(_MIN_DISPLAYED_TEXT_SIZE, shown + delta);
  var uniform = true;
  var scaleLeading = !first.autoLeading && first.leading !== undefined && first.leading !== null;
  for (var k = 0; k < sized.length; k++) {
    if (Number(sized[k].size) !== base) uniform = false;
    if (sized[k].autoLeading || sized[k].leading === undefined || Number(sized[k].leading) !== Number(first.leading)) scaleLeading = false;
  }
  var shape = layerText.textShape && layerText.textShape[0];
  var ratio = nextShown / shown;
  return {
    ratio: ratio,
    nextShown: nextShown,
    base: base,
    unit: textParams.typeUnit || "pointsUnit",
    uniform: uniform,
    scaleLeading: scaleLeading,
    nextLeading: scaleLeading ? _displayedStyleValue(first, "leading", "impliedLeading", _transformScale(layerText)) * ratio : NaN,
    frame: shape && shape.textType === "box" && shape.bounds ? _clone(shape) : null,
  };
}

// Photoshop may round the size it stores: the frame follows the size it
// really applied, read back before and after the change. Frame and size then
// keep the same proportion whatever the series of +/- presses.
function _appliedSizeRatio(before, after, fallback) {
  if (before && after && before.unit === after.unit && before.value > 0 && after.value > 0) {
    return after.value / before.value;
  }
  return fallback;
}

var _KNOWN_TYPE_UNITS = { pointsUnit: true, pixelsUnit: true, millimetersUnit: true };

// TextShapeR only changes line breaks: the size, leading and auto-leading the
// layer has right now win over the snapshot (which may be stale or in another
// unit).
function _keepLiveTextSize(newTextParams, liveParams, resolution) {
  var liveRange = liveParams && liveParams.layerText && liveParams.layerText.textStyleRange && liveParams.layerText.textStyleRange[0];
  var live = liveRange && liveRange.textStyle;
  var ranges = newTextParams && newTextParams.layerText && newTextParams.layerText.textStyleRange;
  if (!live || !ranges) return newTextParams;
  var liveUnit = liveParams.typeUnit;
  var targetUnit = newTextParams.typeUnit;
  var convert = false;
  if (!targetUnit && liveUnit) {
    newTextParams.typeUnit = liveUnit;
  } else if (liveUnit && targetUnit && liveUnit !== targetUnit) {
    if (!_KNOWN_TYPE_UNITS[liveUnit] || !_KNOWN_TYPE_UNITS[targetUnit]) return newTextParams;
    convert = true;
  }
  var keys = ["size", "leading", "autoLeading"];
  var scale = _transformScale(liveParams.layerText);
  for (var i = 0; i < ranges.length; i++) {
    var style = ranges[i] && ranges[i].textStyle;
    if (!style) continue;
    for (var k = 0; k < keys.length; k++) {
      var value = live[keys[k]];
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

function _getDocumentPixelSize() {
  var size = { width: 0, height: 0 };
  try {
    var doc = app.activeDocument;
    size.width = doc.width && doc.width.as ? doc.width.as("px") : parseFloat(doc.width);
    size.height = doc.height && doc.height.as ? doc.height.as("px") : parseFloat(doc.height);
  } catch (sizeError) {}
  if (!isFinite(size.width)) size.width = 0;
  if (!isFinite(size.height)) size.height = 0;
  return size;
}

function _getDocumentResolution() {
  try {
    var resolution = Number(app.activeDocument.resolution);
    if (resolution > 0) return resolution;
  } catch (resolutionError) {}
  return 72;
}

// Photoshop 27.11 on Windows crashes on a wand click past the right or
// bottom edge of the canvas (macOS only throws "the selected area is empty"):
// such a click throws here instead of reaching Photoshop. Two tests: the
// minified build drops the parentheses of `(a && b) || (c && d)`, which
// ExtendScript then reads as `((a && b) || c) && d`.
function _checkWandPointOnCanvas(x, y, docSize) {
  var size = docSize && docSize.width > 0 && docSize.height > 0 ? docSize : _getDocumentPixelSize();
  if (size.width > 0 && x >= size.width) throw new Error("wand point off canvas");
  if (size.height > 0 && y >= size.height) throw new Error("wand point off canvas");
}

function _magicWandAt(x, y, tolerance, docSize) {
  var wandX = Math.max(x, 0);
  var wandY = Math.max(y, 0);
  _checkWandPointOnCanvas(wandX, wandY, docSize);
  var desc = new ActionDescriptor();
  var ref = new ActionReference();
  ref.putProperty(charID.Channel, charID.FrameSelect);
  desc.putReference(charID.Null, ref);
  var pos = new ActionDescriptor();
  pos.putUnitDouble(charID.Horizontal, charID.PixelUnit, wandX);
  pos.putUnitDouble(charID.Vertical, charID.PixelUnit, wandY);
  desc.putObject(charID.To, stringIDToTypeID("paint"), pos);
  desc.putInteger(stringIDToTypeID("tolerance"), tolerance || _BUBBLE_WAND_TOLERANCE);
  desc.putBoolean(stringIDToTypeID("contiguous"), true);
  desc.putBoolean(stringIDToTypeID("merged"), true);
  desc.putBoolean(stringIDToTypeID("antiAlias"), true);
  executeAction(charID.Set, desc, DialogModes.NO);
}

function _liveSelectionBounds() {
  try {
    var bounds = _getCurrentSelectionBounds();
    return bounds ? _rectFrom(bounds.left, bounds.top, bounds.right, bounds.bottom) : null;
  } catch (selectionError) {
    return null;
  }
}

function _intersectSelectionWithRect(rect) {
  var desc = new ActionDescriptor();
  var ref = new ActionReference();
  ref.putProperty(charID.Channel, charID.FrameSelect);
  desc.putReference(charID.Null, ref);
  var area = new ActionDescriptor();
  area.putUnitDouble(charID.Top, charID.PixelUnit, rect.top);
  area.putUnitDouble(charID.Left, charID.PixelUnit, rect.left);
  area.putUnitDouble(charID.Bottom, charID.PixelUnit, rect.bottom);
  area.putUnitDouble(charID.Right, charID.PixelUnit, rect.right);
  desc.putObject(charID.To, stringIDToTypeID("rectangle"), area);
  executeAction(stringIDToTypeID("intersectWith"), desc, DialogModes.NO);
}

function _addRectToSelection(rect) {
  var desc = new ActionDescriptor();
  var ref = new ActionReference();
  ref.putProperty(charID.Channel, charID.FrameSelect);
  desc.putReference(charID.Null, ref);
  var area = new ActionDescriptor();
  area.putUnitDouble(charID.Top, charID.PixelUnit, rect.top);
  area.putUnitDouble(charID.Left, charID.PixelUnit, rect.left);
  area.putUnitDouble(charID.Bottom, charID.PixelUnit, rect.bottom);
  area.putUnitDouble(charID.Right, charID.PixelUnit, rect.right);
  desc.putObject(charID.To, stringIDToTypeID("rectangle"), area);
  executeAction(stringIDToTypeID("addTo"), desc, DialogModes.NO);
}

function _channelExists(name) {
  try {
    var reference = new ActionReference();
    reference.putName(charID.Channel, name);
    executeActionGet(reference);
    return true;
  } catch (missingError) {
    return false;
  }
}

function _deleteChannelByName(name) {
  if (!_channelExists(name)) return;
  try {
    var reference = new ActionReference();
    reference.putName(charID.Channel, name);
    var descriptor = new ActionDescriptor();
    descriptor.putReference(charID.Null, reference);
    executeAction(charID.Delete, descriptor, DialogModes.NO);
  } catch (deleteError) {}
}

// Select > Save Selection: an alpha channel that does not become the target
// channel, so the wand keeps sampling the image
function _storeSelectionChannel(name) {
  _deleteChannelByName(name);
  var reference = new ActionReference();
  reference.putProperty(charID.Channel, charID.FrameSelect);
  var descriptor = new ActionDescriptor();
  descriptor.putReference(charID.Null, reference);
  descriptor.putString(stringIDToTypeID("name"), name);
  executeAction(stringIDToTypeID("duplicate"), descriptor, DialogModes.NO);
}

function _loadSelectionChannel(name) {
  var reference = new ActionReference();
  reference.putProperty(charID.Channel, charID.FrameSelect);
  var source = new ActionReference();
  source.putName(charID.Channel, name);
  var descriptor = new ActionDescriptor();
  descriptor.putReference(charID.Null, reference);
  descriptor.putReference(charID.To, source);
  executeAction(charID.Set, descriptor, DialogModes.NO);
}

function _saveSelectionState() {
  var saved = { had: false, stored: false };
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
  var restored = false;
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
// on the plain bounds where Photoshop has no such key
function _layerBoxFromDescriptor(descriptor) {
  var keys = ["boundsNoEffects", "bounds"];
  for (var i = 0; i < keys.length; i++) {
    var key = stringIDToTypeID(keys[i]);
    if (descriptor && descriptor.hasKey && descriptor.hasKey(key)) {
      var b = _getBoundsFromDescriptor(descriptor.getObjectValue(key));
      return _rectFrom(b.left, b.top, b.right, b.bottom);
    }
  }
  return null;
}

function _currentLayerBox() {
  var key = stringIDToTypeID("boundsNoEffects");
  try {
    var descriptor = _getCurrent(charID.Layer, key);
    if (descriptor.hasKey(key)) return _layerBoxFromDescriptor(descriptor);
  } catch (noEffectsError) {}
  var b = _getCurrentTextLayerBounds();
  return b ? _rectFrom(b.left, b.top, b.right, b.bottom) : null;
}

function _currentDisplayedTextPixels() {
  try {
    return _displayedTextSize(_firstTextRun(), _getDocumentResolution()).pixels;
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

// Five wand probes around the text. `best` is the bubble (left as the live
// marquee); `loose` is what the probes chose with nothing excluded, i.e. the
// merged double bubble, and has to be wanded again before use.
function _probeBubble(box, sizePixels, exclude, docSize) {
  var found = { best: null, loose: null };
  if (!box) return found;
  var others = exclude || [];
  var points = _probePoints(box, _probeMargin(isFinite(sizePixels) ? sizePixels : 20));
  var lastLive = null;
  for (var i = 0; i < points.length; i++) {
    try {
      _magicWandAt(points[i][0], points[i][1], _BUBBLE_WAND_TOLERANCE, docSize);
      var live = _liveSelectionBounds();
      lastLive = live;
      if (!live || !_bubbleCandidateValid(live, box, docSize, [], sizePixels)) continue;
      found.loose = _pickBubble(found.loose, _copyProbe(live, points[i][0], points[i][1]), box);
      var excluded = false;
      for (var j = 0; j < others.length; j++) {
        if (_containsPoint(live, others[j].xMid, others[j].yMid)) {
          excluded = true;
          break;
        }
      }
      if (excluded) continue;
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

// Opens the live marquee, which must be `rect` (cuts a tail): the text is
// centred on the opened bounds. `holes` are the texts in the marquee, `box`
// alone by default. Any answer that is not a plausible part of `rect` holding
// the text keeps `rect`.
function _openedBubble(rect, box, holes) {
  var opened = null;
  try {
    opened = _getAdaptiveOpenedSelectionBounds(rect, holes || (box ? [box] : null));
  } catch (openError) {
    opened = null;
  }
  if (!opened || opened.error) return rect;
  var candidate = _rectFrom(opened.left, opened.top, opened.right, opened.bottom);
  if (!candidate || candidate.width * candidate.height < _MIN_BUBBLE_AREA) return rect;
  if (!_containsBox(rect, candidate, 2)) return rect;
  if (box && !_containsPoint(candidate, box.xMid, box.yMid, 1)) return rect;
  return candidate;
}

// The bounding rectangle of a wand marquee can hold a text that sits outside
// the shape (an L-shaped merge, a neighbouring panel): the marquee itself must
// run under the text, i.e. keep most of its box once intersected with it.
// Leaves the live selection changed.
function _wandCoversBox(probe, box) {
  try {
    _magicWandAt(probe.probeX, probe.probeY, _BUBBLE_WAND_TOLERANCE);
    _intersectSelectionWithRect(box);
    var inside = _liveSelectionBounds();
    return !!(inside && inside.width >= box.width * 0.5 && inside.height >= box.height * 0.5);
  } catch (coverError) {
    return false;
  }
}

// A round lobe is narrower than the merged shape across the cut: the wand
// marquee intersected with the cut gives its real extent. Any failure keeps
// the rectangular cut.
function _tightLobe(probe, lobe, box, docSize) {
  if (!lobe || !probe) return null;
  try {
    _magicWandAt(probe.probeX, probe.probeY, _BUBBLE_WAND_TOLERANCE);
    _intersectSelectionWithRect(lobe);
    var tight = _liveSelectionBounds();
    if (tight && _usableBubble(tight, docSize) && _containsPoint(tight, box.xMid, box.yMid, 1)) return tight;
  } catch (lobeError) {}
  return null;
}

function _layerLockedByDescriptor(layer) {
  try {
    var lockingKey = stringIDToTypeID("layerLocking");
    if (!layer.hasKey(lockingKey)) return false;
    var locking = layer.getObjectValue(lockingKey);
    var keys = ["protectAll", "protectPosition"];
    for (var i = 0; i < keys.length; i++) {
      var key = stringIDToTypeID(keys[i]);
      if (locking.hasKey(key) && locking.getBoolean(key)) return true;
    }
  } catch (lockError) {}
  return false;
}

// Visible text layers other than `skipIds`, with their bounds. A hidden one
// (or one in a hidden group) is ignored; a locked one (or one in a locked
// group) still counts as the other half of a bubble but is never moved.
function _textNeighbours(skipIds, includeBoxes) {
  var found = [];
  var needBoxes = includeBoxes !== false;
  try {
    var numberOfLayers = stringIDToTypeID("numberOfLayers");
    var layerSection = stringIDToTypeID("layerSection");
    var layerSectionStart = stringIDToTypeID("layerSectionStart");
    var layerSectionEnd = stringIDToTypeID("layerSectionEnd");
    var layerKindProp = stringIDToTypeID("layerKind");
    var lockingProp = stringIDToTypeID("layerLocking");
    var boundsNoEffectsProp = stringIDToTypeID("boundsNoEffects");
    var index = _getCurrent(charID.Document, numberOfLayers).getInteger(numberOfLayers);
    var parents = [];
    for (; index >= 1; index--) {
      try {
        var section = _getLayerPropertyByIndex(layerSection, index).getEnumerationValue(layerSection);
        if (section === layerSectionStart) {
          var groupVis = _getLayerPropertyByIndex(charID.Visible, index).getBoolean(charID.Visible);
          var groupLocked = _layerLockedByDescriptor(_getLayerPropertyByIndex(lockingProp, index));
          parents.push({ visible: groupVis, locked: groupLocked });
          continue;
        }
        if (section === layerSectionEnd) {
          parents.pop();
          continue;
        }
        var shown = true;
        var parentLocked = false;
        for (var i = 0; i < parents.length; i++) {
          shown = shown && parents[i].visible;
          parentLocked = parentLocked || parents[i].locked;
        }
        if (!shown) continue;
        if (!_getLayerPropertyByIndex(charID.Visible, index).getBoolean(charID.Visible)) continue;
        var kindDesc = _getLayerPropertyByIndex(layerKindProp, index);
        var isText = kindDesc.hasKey(layerKindProp) ? kindDesc.getInteger(layerKindProp) === 3 : _getLayerPropertyByIndex(charID.Text, index).hasKey(charID.Text);
        if (!isText) continue;
        var id = _getLayerPropertyByIndex(charID.LayerID, index).getInteger(charID.LayerID);
        if (_idInList(id, skipIds)) continue;
        var locked = parentLocked || _layerLockedByDescriptor(_getLayerPropertyByIndex(lockingProp, index));
        var box = null;
        if (needBoxes) {
          var boxDesc = _getLayerPropertyByIndex(boundsNoEffectsProp, index);
          box = _layerBoxFromDescriptor(boxDesc);
          if (!box) box = _layerBoxFromDescriptor(_getLayerPropertyByIndex(charID.Bounds, index));
          if (!box) continue;
        }
        found.push({ id: id, box: box, neighbour: true, locked: locked, rect: null });
      } catch (layerError) {}
    }
  } catch (walkError) {}
  return found;
}

// Runs fn on the page without its lettering, as the wand must read it: a text
// in the bubble leaves holes in the marquee and, touching the outline, cuts the
// bubble in two.
function _withoutLettering(fn) {
  var ids = [];
  var shown = _textNeighbours([], false);
  for (var i = 0; i < shown.length; i++) ids.push(shown[i].id);
  try {
    _setLayerVisibilityByIds(ids, false, true);
  } catch (hideError) {}
  try {
    return fn();
  } finally {
    try {
      _setLayerVisibilityByIds(ids, true, true);
    } catch (showError) {}
  }
}

// Centres the active text layer on `rect`, fitting a box frame to it first
// when asked. Point text has no frame: it is only moved. False when the text
// has no visible pixels to centre.
function _placeLayerInRect(rect, resize, padding) {
  if (resize && !_textLayerIsPointText()) {
    var vertical = _activeTextIsVertical();
    var width = _calculateSelectionDimensions(rect, padding, vertical).width;
    // Laid out in a frame taller than the bubble so no line is hidden, then
    // the frame hugs the text: box text sits at the top of its frame, so a
    // frame taller than the text would stick out of the bubble
    _setTextBoxSize(width, (vertical ? rect.width : rect.height) * 3);
    var measured = _currentLayerBox();
    if (measured) {
      var size = _currentDisplayedTextPixels();
      if (!(size > 0)) size = 20;
      _setTextBoxSize(width, (vertical ? measured.width : measured.height) + size + 2);
    }
  }
  var current = _currentLayerBox();
  if (!current) return false;
  var offsetX = rect.xMid - current.xMid;
  var offsetY = rect.yMid - current.yMid;
  if (offsetX || offsetY) _moveLayer(offsetX, offsetY);
  return true;
}

// Finds the bubble of each new text and centres it. "single": the bubble
// around the text, only when it holds no other text (pasted with it or
// already on the page, if visible): a text in one lobe of a double bubble
// keeps its paste position. "multi": a shared bubble is cut between its
// texts, and that neighbour is moved into its part unless it is locked; its
// frame is left as the user set it.
function _autoCenterLayers(created, data) {
  var mode = data.autoCenter;
  var resize = !!data.resizeTextBox;
  var padding = data.padding || 0;
  var docSize = _getDocumentPixelSize();
  var items = [];
  var i, j;
  for (i = 0; i < created.length; i++) {
    try {
      _selectLayerById(created[i]);
      var box = _currentLayerBox();
      if (box) items.push({ id: created[i], box: box, sizePixels: _currentDisplayedTextPixels(), rect: null, merged: null });
    } catch (readError) {}
  }
  if (!items.length) return;
  var neighbours = _textNeighbours(created);
  for (i = 0; i < items.length; i++) {
    var exclude = [];
    for (j = 0; j < items.length; j++) if (j !== i) exclude.push(items[j].box);
    for (j = 0; j < neighbours.length; j++) exclude.push(neighbours[j].box);
    try {
      var probed = _probeBubble(items[i].box, items[i].sizePixels, exclude, docSize);
      if (probed.best) items[i].rect = _openedBubble(probed.best, items[i].box);
      else items[i].merged = probed.loose;
    } catch (probeError) {}
  }
  var moves = [];
  if (mode === "multi") {
    for (i = 0; i < items.length; i++) {
      var item = items[i];
      if (item.rect || !item.merged) continue;
      var merged = item.merged;
      var candidates = [];
      for (j = 0; j < items.length; j++) if (j !== i && !items[j].rect) candidates.push(items[j]);
      for (j = 0; j < neighbours.length; j++) if (!neighbours[j].rect) candidates.push(neighbours[j]);
      var group = [item];
      for (j = 0; j < candidates.length; j++) {
        var other = candidates[j];
        if (_containsPoint(merged, other.box.xMid, other.box.yMid, 1) && _wandCoversBox(merged, other.box)) group.push(other);
      }
      try {
        _magicWandAt(merged.probeX, merged.probeY, _BUBBLE_WAND_TOLERANCE);
      } catch (rearmError) {
        continue;
      }
      var groupBoxes = [];
      for (j = 0; j < group.length; j++) groupBoxes.push(group[j].box);
      var rect = _openedBubble(merged, item.box, groupBoxes);
      if (group.length === 1) {
        item.rect = rect;
        continue;
      }
      var lobes = _splitBubble(rect, groupBoxes);
      for (j = 0; j < group.length; j++) {
        group[j].rect = _tightLobe(merged, lobes[j], group[j].box, docSize) || lobes[j];
        if (group[j].neighbour && !group[j].locked) moves.push(group[j]);
      }
    }
  }
  try {
    _deselect();
  } catch (deselectError) {}
  var targets = items.concat(moves);
  for (i = 0; i < targets.length; i++) {
    if (!targets[i].rect) continue;
    try {
      _selectLayerById(targets[i].id);
      if (targets[i].neighbour) _placeLayerInRect(targets[i].rect, false, 0);
      else _placeLayerInRect(targets[i].rect, resize, padding);
    } catch (placeError) {}
  }
}

// Centring right after a paste, inside the paste's own history state. A text
// whose bubble is not found keeps its paste position, one failure never stops
// the rest, and the selection and active layer end as the paste left them.
function _autoCenterCreated(ids, data) {
  if (!_autoCenterEnabled(data)) return;
  var created = [];
  for (var i = 0; i < (ids || []).length; i++) {
    if (ids[i] !== null && ids[i] !== undefined) created.push(ids[i]);
  }
  if (!created.length) return;
  var active = _safeActiveLayerId();
  var saved = _saveSelectionState();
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
  var entries = [];
  var targetLayers = stringIDToTypeID("targetLayers");
  var layerIdProp = stringIDToTypeID("layerID");
  var indexes = [];
  var reference = new ActionReference();
  reference.putProperty(charID.Property, targetLayers);
  reference.putEnumerated(charID.Document, charID.Ordinal, charID.Target);
  var doc = executeActionGet(reference);
  if (doc.hasKey(targetLayers)) {
    var list = doc.getList(targetLayers);
    var offset = _documentHasBackgroundLayer() ? 0 : 1;
    for (var i = 0; i < list.count; i++) indexes.push(list.getReference(i).getIndex() + offset);
  } else {
    indexes.push(-1);
  }
  for (var j = 0; j < indexes.length; j++) {
    var textRef = new ActionReference();
    textRef.putProperty(charID.Property, charID.Text);
    var idRef = new ActionReference();
    idRef.putProperty(charID.Property, layerIdProp);
    if (indexes[j] === -1) {
      textRef.putEnumerated(charID.Layer, charID.Ordinal, charID.Target);
      idRef.putEnumerated(charID.Layer, charID.Ordinal, charID.Target);
    } else {
      textRef.putIndex(charID.Layer, indexes[j]);
      idRef.putIndex(charID.Layer, indexes[j]);
    }
    var isText = false;
    try {
      isText = executeActionGet(textRef).hasKey(charID.Text);
    } catch (textError) {
      isText = false;
    }
    entries.push({ id: executeActionGet(idRef).getInteger(layerIdProp), text: isText });
  }
  return entries;
}

// Double (or chained) bubble: one selected text per lobe. A user selection
// holding every text centre is the whole bubble (and is used up, as Align
// uses it); otherwise each text gets its own probe that must not reach
// another text's centre, and when the lobes are merged that shape is cut
// between the texts. Answers an error code for the panel, "" when done.
function _splitDoubleBubble(entries, resize, padding) {
  var outcome = { result: "", consumed: false };
  var docSize = _getDocumentPixelSize();
  var user = _usableBubble(_liveSelectionBounds(), docSize);
  var items = [];
  var i, j;
  for (i = 0; i < entries.length; i++) {
    _selectLayerById(entries[i].id);
    var box = _currentLayerBox();
    if (!box) {
      outcome.result = "doubleBubbleEmpty";
      return outcome;
    }
    items.push({ id: entries[i].id, box: box, sizePixels: _currentDisplayedTextPixels(), rect: null });
  }
  var boxes = [];
  for (i = 0; i < items.length; i++) boxes.push(items[i].box);
  var merged = null;
  var userHoldsAll = !!user;
  for (i = 0; userHoldsAll && i < items.length; i++) {
    userHoldsAll = _containsPoint(user, items[i].box.xMid, items[i].box.yMid, 1);
  }
  if (userHoldsAll) {
    merged = { rect: _openedBubble(user, null, boxes), probe: null };
    outcome.consumed = true;
  } else {
    var missing = false;
    for (i = 0; i < items.length; i++) {
      var exclude = [];
      for (j = 0; j < items.length; j++) if (j !== i) exclude.push(items[j].box);
      var own = _probeBubble(items[i].box, items[i].sizePixels, exclude, docSize).best;
      if (own) items[i].rect = _openedBubble(own, items[i].box);
      else missing = true;
    }
    if (missing) {
      var whole = _probeBubble(_unionRect(boxes), items[0].sizePixels, [], docSize).best;
      for (i = 0; whole && i < items.length; i++) {
        if (!_containsPoint(whole, items[i].box.xMid, items[i].box.yMid, 1)) whole = null;
      }
      if (!whole) {
        outcome.result = "doubleBubbleNotFound";
        return outcome;
      }
      merged = { rect: _openedBubble(whole, null, boxes), probe: whole };
    }
  }
  if (merged) {
    var lobes = _splitBubble(merged.rect, boxes);
    for (i = 0; i < items.length; i++) {
      items[i].rect = (merged.probe && _tightLobe(merged.probe, lobes[i], items[i].box, docSize)) || lobes[i];
    }
  }
  try {
    _deselect();
  } catch (deselectError) {}
  var ids = [];
  for (i = 0; i < items.length; i++) {
    _selectLayerById(items[i].id);
    if (!_placeLayerInRect(items[i].rect, resize, padding)) {
      outcome.result = "doubleBubbleEmpty";
      return outcome;
    }
    ids.push(items[i].id);
  }
  _selectLayersById(ids);
  return outcome;
}

function _alignTextLayersToDoubleBubble() {
  var state = _hostState.alignTextLayersToDoubleBubble;
  var saved = _saveSelectionState();
  var outcome = { result: "", consumed: false };
  try {
    outcome = _splitDoubleBubble(state.entries || [], state.resize, state.padding);
  } catch (splitError) {
    outcome.result = "scriptError: " + (splitError && splitError.message ? splitError.message : splitError);
  }
  _restoreSelectionState(saved, outcome.consumed && !outcome.result);
  state.result = outcome.result;
}

/**
 * Retrieve stroke information from the active layer.
 * Returns null if no stroke is found.
 */
function _getLayerStroke(layerIndex) {
  // Must never throw: getActiveLayerText() serializes its result straight to
  // the panel, and an exception here would make the whole call fail and show
  // "select a text layer" even though a text layer is active.
  // When layerIndex is provided, the layer is addressed by index so callers
  // (FontScanR) never have to change the active layer.
  try {
    var ref = new ActionReference();
    ref.putProperty(charIDToTypeID("Prpr"), charIDToTypeID("Lefx"));
    if (typeof layerIndex === "number") {
      ref.putIndex(charIDToTypeID("Lyr "), layerIndex);
    } else {
      ref.putEnumerated(charIDToTypeID("Lyr "), charIDToTypeID("Ordn"), charIDToTypeID("Trgt"));
    }
    var desc = executeActionGet(ref);
    if (!desc.hasKey(charIDToTypeID("Lefx"))) return null;

    var fx = desc.getObjectValue(charIDToTypeID("Lefx"));
    var fr = null;
    if (fx.hasKey(charIDToTypeID("FrFX"))) {
      try {
        fr = fx.getObjectValue(charIDToTypeID("FrFX"));
      } catch (frError) {
        fr = null;
      }
    }
    if (!fr) {
      // Newer Photoshop versions store duplicated strokes in a
      // "frameFXMulti" list instead of a single FrFX object
      var multiId = stringIDToTypeID("frameFXMulti");
      if (fx.hasKey(multiId)) {
        var frList = fx.getList(multiId);
        if (frList.count > 0) fr = frList.getObjectValue(0);
      }
    }
    if (!fr) return null;

    // Gradient/pattern strokes have no solid "Clr " descriptor, and
    // grayscale documents store the color as "Gry " instead of RGB
    var color = { r: 0, g: 0, b: 0 };
    try {
      var col = fr.getObjectValue(charIDToTypeID("Clr "));
      if (col.hasKey(charIDToTypeID("Rd  "))) {
        color = {
          r: col.getDouble(charIDToTypeID("Rd  ")),
          g: col.getDouble(charIDToTypeID("Grn ")),
          b: col.getDouble(charIDToTypeID("Bl  ")),
        };
      } else if (col.hasKey(charIDToTypeID("Gry "))) {
        var grayValue = Math.round(255 * (1 - col.getDouble(charIDToTypeID("Gry ")) / 100));
        color = { r: grayValue, g: grayValue, b: grayValue };
      }
    } catch (colorError) {}

    var enabled = true;
    try {
      enabled = fr.getBoolean(charIDToTypeID("enab"));
    } catch (enabledError) {}
    var position = "other";
    try {
      position = fr.getEnumerationValue(charIDToTypeID("Styl")) == charIDToTypeID("OutF") ? "outer" : "other";
    } catch (positionError) {}
    var size = 0;
    try {
      size = fr.getUnitDoubleValue(charIDToTypeID("Sz  "));
    } catch (sizeError) {}
    var opacity = 100;
    try {
      opacity = fr.getUnitDoubleValue(charIDToTypeID("Opct"));
    } catch (opacityError) {}

    return {
      enabled: enabled,
      position: position,
      size: size,
      opacity: opacity,
      color: color,
    };
  } catch (strokeError) {
    return null;
  }
}

/**
 * Apply or update a stroke on the active layer.
 * @param {Object} stroke - {size, color:{r,g,b}, opacity, enabled}
 *                          position is forced to "outer".
 */
function _setLayerStroke(stroke) {
  // One test a statement: ExtendScript gives && and || the same precedence
  if (!stroke || stroke.enabled === false) return;
  if (stroke.size <= 0 && stroke.enabled !== true) return;

  var d = new ActionDescriptor();
  var r = new ActionReference();
  r.putProperty(charIDToTypeID("Prpr"), charIDToTypeID("Lefx"));
  r.putEnumerated(charIDToTypeID("Lyr "), charIDToTypeID("Ordn"), charIDToTypeID("Trgt"));
  d.putReference(charIDToTypeID("null"), r);

  var fx = new ActionDescriptor();
  fx.putUnitDouble(charIDToTypeID("Scl "), charIDToTypeID("#Prc"), 100);

  var fr = new ActionDescriptor();
  fr.putBoolean(charIDToTypeID("enab"), true);
  fr.putBoolean(stringIDToTypeID("present"), true);
  fr.putBoolean(stringIDToTypeID("showInDialog"), true);

  fr.putEnumerated(charIDToTypeID("Styl"), charIDToTypeID("FStl"), charIDToTypeID("OutF"));
  fr.putEnumerated(charIDToTypeID("PntT"), charIDToTypeID("FrFl"), charIDToTypeID("SClr"));
  fr.putEnumerated(charIDToTypeID("Md  "), charIDToTypeID("BlnM"), charIDToTypeID("Nrml"));

  fr.putUnitDouble(charIDToTypeID("Sz  "), charIDToTypeID("#Pxl"), stroke.size || 3);
  fr.putUnitDouble(charIDToTypeID("Opct"), charIDToTypeID("#Prc"), stroke.opacity || 100);

  var c = new ActionDescriptor();
  c.putDouble(charIDToTypeID("Rd  "), stroke.color.r);
  c.putDouble(charIDToTypeID("Grn "), stroke.color.g);
  c.putDouble(charIDToTypeID("Bl  "), stroke.color.b);
  fr.putObject(charIDToTypeID("Clr "), charIDToTypeID("RGBC"), c);

  fx.putObject(charIDToTypeID("FrFX"), charIDToTypeID("FrFX"), fr);
  d.putObject(charIDToTypeID("T   "), charIDToTypeID("Lefx"), fx);

  executeAction(charIDToTypeID("setd"), d, DialogModes.NO);
}

function _setDiacXOffset(val) {
  var d = new ActionDescriptor();
  var r = new ActionReference();
  r.putProperty(charIDToTypeID("Prpr"), charIDToTypeID("TxtS"));
  r.putEnumerated(charIDToTypeID("TxLr"), charIDToTypeID("Ordn"), charIDToTypeID("Trgt"));
  d.putReference(charIDToTypeID("null"), r);

  var t = new ActionDescriptor();
  t.putInteger(stringIDToTypeID("textOverrideFeatureName"), 808466486);
  t.putInteger(stringIDToTypeID("typeStyleOperationType"), 3);
  t.putUnitDouble(stringIDToTypeID("diacXOffset"), charIDToTypeID("#Pxl"), val);
  d.putObject(charIDToTypeID("T   "), charIDToTypeID("TxtS"), t);

  executeAction(charIDToTypeID("setd"), d, DialogModes.NO);
}

function _setMarkYOffset(val) {
  var d = new ActionDescriptor();
  var r = new ActionReference();
  r.putProperty(charIDToTypeID("Prpr"), charIDToTypeID("TxtS"));
  r.putEnumerated(charIDToTypeID("TxLr"), charIDToTypeID("Ordn"), charIDToTypeID("Trgt"));
  d.putReference(charIDToTypeID("null"), r);

  var t = new ActionDescriptor();
  t.putInteger(stringIDToTypeID("textOverrideFeatureName"), 808466488);
  t.putInteger(stringIDToTypeID("typeStyleOperationType"), 3);
  t.putUnitDouble(stringIDToTypeID("markYDistFromBaseline"), charIDToTypeID("#Pxl"), val);
  d.putObject(charIDToTypeID("T   "), charIDToTypeID("TxtS"), t);

  executeAction(charIDToTypeID("setd"), d, DialogModes.NO);
}

function _applyMiddleEast(textStyle) {
  if (!textStyle) return;
  if (textStyle.diacXOffset != null && textStyle.diacXOffset !== 0) _setDiacXOffset(textStyle.diacXOffset);
  if (textStyle.markYDistFromBaseline != null && textStyle.markYDistFromBaseline !== 100) _setMarkYOffset(textStyle.markYDistFromBaseline);
}

// A text set resets the diacritic offsets jamText cannot write: put back the
// ones that differ from Photoshop's defaults (0 and 100)
function _restoreMiddleEastOffsets(textStyle) {
  if (!textStyle) return;
  var diacOffset = textStyle.diacXOffset != null && textStyle.diacXOffset !== 0;
  var markOffset = textStyle.markYDistFromBaseline != null && textStyle.markYDistFromBaseline !== 100;
  if (diacOffset || markOffset) _applyMiddleEast(textStyle);
}

// Right-to-left text only lays out with the World-Ready (Optyca) composer;
// left-to-right keeps the composer of the style
function _setParagraphDirection(paragraphStyle, direction) {
  paragraphStyle.directionType = direction === "rtl" ? "dirRightToLeft" : "dirLeftToRight";
  if (direction === "rtl") paragraphStyle.textComposerEngine = "textOptycaComposer";
}

function _bakeDirection(paragraphRanges, direction) {
  for (var p = 0; p < paragraphRanges.length; p++) {
    var paragraphRange = paragraphRanges[p] || {};
    var bakedStyle = paragraphRange.paragraphStyle || {};
    _setParagraphDirection(bakedStyle, direction);
    paragraphRange.paragraphStyle = bakedStyle;
    paragraphRanges[p] = paragraphRange;
  }
}

function _stripDirection(paragraphRanges) {
  for (var q = 0; q < paragraphRanges.length; q++) {
    var retryStyle = paragraphRanges[q].paragraphStyle || {};
    delete retryStyle.directionType;
    delete retryStyle.textComposerEngine;
  }
}

// Sets the direction of every paragraph of the active text layer, like the
// Paragraph panel: fonts, sizes, diacritic offsets and the box stay as they are
function _applyTextDirection(direction) {
  if (!direction) return;
  try {
    var paragraphStyle = new ActionDescriptor();
    paragraphStyle.putEnumerated(
      stringIDToTypeID("directionType"),
      stringIDToTypeID("directionType"),
      stringIDToTypeID(direction === "rtl" ? "dirRightToLeft" : "dirLeftToRight")
    );
    if (direction === "rtl") {
      paragraphStyle.putEnumerated(
        stringIDToTypeID("textComposerEngine"),
        stringIDToTypeID("textComposerEngine"),
        stringIDToTypeID("textOptycaComposer")
      );
    }
    var reference = new ActionReference();
    reference.putProperty(charID.Property, stringIDToTypeID("paragraphStyle"));
    reference.putEnumerated(charID.TextLayer, charID.Ordinal, charID.Target);
    var descriptor = new ActionDescriptor();
    descriptor.putReference(charID.Null, reference);
    descriptor.putObject(charID.To, stringIDToTypeID("paragraphStyle"), paragraphStyle);
    executeAction(charID.Set, descriptor, DialogModes.NO);
  } catch (e) {
    // Ignore errors if directionType is not supported on this PS version
  }
}

function _buildRichTextRanges(baseRange, textRuns, textLength) {
  if (!baseRange || !baseRange.textStyle || !textRuns || !textRuns.length) return null;
  var ranges = [];
  var fonts = null;
  var offset = 0;
  for (var i = 0; i < textRuns.length; i++) {
    var run = textRuns[i] || {};
    var runText = run.text || "";
    var runLength = runText.length;
    if (!runLength) continue;
    var textStyle = _clone(baseRange.textStyle);
    if (run.bold || run.italic) {
      if (!fonts) fonts = app.fonts;
      resolveTypeRFontVariant(textStyle, run, fonts);
    }
    ranges.push({
      from: offset,
      to: offset + runLength,
      textStyle: textStyle,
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
  var baseRange = textParams.layerText.textStyleRange && textParams.layerText.textStyleRange[0];
  var ranges = _buildRichTextRanges(baseRange, textRuns, textLength);
  if (!ranges) return false;
  textParams.layerText.textStyleRange = ranges;
  return true;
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
// O(1) ActionManager lookup for the top-level pixel "TypeR Clean" layer.
// Avoids iterating doc.layers[i] (O(N^2) in Photoshop DOM on older versions).
function _findCleanLayerInfo() {
  var missing = false;
  try {
    var ref = new ActionReference();
    ref.putName(charID.Layer, _SMART_CLEAN_LAYER);
    var desc = executeActionGet(ref);
    var kindKey = stringIDToTypeID("layerKind");
    var parentKey = stringIDToTypeID("parentLayerID");
    var isPixel = desc.hasKey(kindKey) && desc.getInteger(kindKey) === 1;
    var nested = desc.hasKey(parentKey) && desc.getInteger(parentKey) > 0;
    if (isPixel && !nested) {
      var indexKey = stringIDToTypeID("itemIndex");
      var idKey = stringIDToTypeID("layerID");
      return {
        id: desc.hasKey(idKey) ? desc.getInteger(idKey) : null,
        itemIndex: desc.hasKey(indexKey) ? desc.getInteger(indexKey) : null
      };
    }
  } catch (nameError) {
    missing = true;
  }
  if (missing) return null;
  try {
    var doc = app.activeDocument;
    var layers = doc.layers;
    for (var i = 0; i < layers.length; i++) {
      var layer = layers[i];
      if (layer.typename === "ArtLayer" && layer.name === _SMART_CLEAN_LAYER && layer.kind === LayerKind.NORMAL) {
        return { id: layer.id, itemIndex: layer.itemIndex };
      }
    }
  } catch (domError) {}
  return null;
}

function _cleanLayerAbove() {
  try {
    var clean = _findCleanLayerInfo();
    if (!clean || clean.itemIndex === null) return false;
    var indexKey = stringIDToTypeID("itemIndex");
    var textIndex = _getCurrent(charID.Layer, indexKey).getInteger(indexKey);
    return clean.itemIndex > textIndex;
  } catch (e) {
    return false;
  }
}

function _raiseNewTextLayer(skipCleanCheck) {
  var target = new ActionReference();
  target.putEnumerated(charID.Layer, charID.Ordinal, charID.Target);
  try {
    var group = stringIDToTypeID("group");
    if (_getCurrent(charID.Layer, group).getBoolean(group)) {
      var release = new ActionDescriptor();
      release.putReference(charID.Null, target);
      executeAction(charIDToTypeID("Ungr"), release, DialogModes.NO);
    }
  } catch (releaseError) {}
  if (skipCleanCheck || !_cleanLayerAbove()) return;
  try {
    var destination = new ActionReference();
    destination.putEnumerated(charID.Layer, charID.Ordinal, charIDToTypeID("Frnt"));
    var move = new ActionDescriptor();
    move.putReference(charID.Null, target);
    move.putReference(charID.To, destination);
    executeAction(charID.Move, move, DialogModes.NO);
  } catch (moveError) {}
}

function _createAndSetLayerText(data, width, height, resolution) {
  var res = resolution > 0 ? resolution : activeDocument.resolution;
  var style = _scaleStyleForPunctuationOnlyText(_resolveStyleSizeForDocument(_ensureStyle(data.style)), data.text);
  if (data.textSizeOverride > 0) {
    _overrideStyleTextSize(style, data.textSizeOverride);
  }
  style.textProps.layerText.textKey = _normalizeTextKey(data.text);
  style.textProps.layerText.textStyleRange[0].to = data.text.length;
  style.textProps.layerText.paragraphStyleRange[0].to = data.text.length;
  _applyRichTextRanges(style.textProps, data.richTextRuns, data.text.length);
  var sizeProp = style.textProps.layerText.textStyleRange[0].textStyle.size;
  if (typeof sizeProp !== "number") {
    try {
      var textParams = jamText.getLayerText();
      _hostState.fallbackTextSize = _liveTextSize(textParams);
    } catch (error) {}
    style.textProps.layerText.textStyleRange[0].textStyle.size = _hostState.fallbackTextSize;
  }
  // A style taken from a vertical text makes vertical text: its lines wrap at
  // the frame's height
  var vertical = _styleIsVertical(style);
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
  // Bake the direction into the make call: the legacy post-make
  // _applyTextDirection pass costs a second complete relayout
  var directionBaked = false;
  if (data.direction && style.textProps.layerText.paragraphStyleRange) {
    _bakeDirection(style.textProps.layerText.paragraphStyleRange, data.direction);
    directionBaked = true;
  }
  try {
    jamEngine.jsonPlay("make", {
      target: ["<reference>", [["textLayer", ["<class>", null]]]],
      using: jamText.toLayerTextObject(style.textProps),
    }, undefined, true);
  } catch (makeError) {
    if (!directionBaked) throw makeError;
    // Some Photoshop versions reject directionType/textComposerEngine in a
    // make: strip them, retry, then use the legacy post-make pass
    _stripDirection(style.textProps.layerText.paragraphStyleRange);
    jamEngine.jsonPlay("make", {
      target: ["<reference>", [["textLayer", ["<class>", null]]]],
      using: jamText.toLayerTextObject(style.textProps),
    }, undefined, true);
    directionBaked = false;
  }
  _raiseNewTextLayer();
  _applyMiddleEast(style.textProps.layerText.textStyleRange[0].textStyle);
  if (style.stroke) {
    _setLayerStroke(style.stroke);
  }
  // Apply text direction if it could not be baked into the make call
  if (data.direction && !directionBaked) {
    _applyTextDirection(data.direction);
  }
  return {
    size: style.textProps.layerText.textStyleRange[0].textStyle.size,
    vertical: vertical,
    resolution: res,
  };
}

function _setTextBoxSize(width, height, knownVertical, resolution) {
  // The layer keeps the way it runs: a frame set horizontal would lay a
  // vertical text on its side
  var vertical = knownVertical !== undefined ? !!knownVertical : _activeTextIsVertical();
  var res = resolution > 0 ? resolution : activeDocument.resolution;
  var box = [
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
  jamText.setLayerText({ layerText: { textShape: box } }, true);
}

function _checkSelection(options) {
  var info = {};
  var selection = _getCurrentSelectionBounds(info);
  if (selection === undefined) {
    return { error: "noSelection" };
  }

  var adjustAmount = 0;
  var adaptiveOpen = false;
  if (options && options.adjustAmount !== undefined) {
    adjustAmount = options.adjustAmount;
  }
  if (options && options.adaptiveOpen) {
    adaptiveOpen = true;
  }

  var adjustedSelection = selection;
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

function _forEachSelectedLayer(action) {
  var selectedLayers = [];
  var reference = new ActionReference();
  var targetLayers = stringIDToTypeID("targetLayers");
  reference.putProperty(charID.Property, targetLayers);
  reference.putEnumerated(charID.Document, charID.Ordinal, charID.Target);
  var doc = executeActionGet(reference);
  if (doc.hasKey(targetLayers)) {
    doc = doc.getList(targetLayers);
    var ref2 = new ActionReference();
    ref2.putProperty(charID.Property, charID.Background);
    ref2.putEnumerated(charID.Layer, charID.Ordinal, charID.Back);
    var offset = executeActionGet(ref2).getBoolean(charID.Background) ? 0 : 1;
    for (var i = 0; i < doc.count; i++) {
      selectedLayers.push(doc.getReference(i).getIndex() + offset);
    }
  }
  if (selectedLayers.length > 1) {
    for (var j = 0; j < selectedLayers.length; j++) {
      var descr = new ActionDescriptor();
      var ref3 = new ActionReference();
      ref3.putIndex(charID.Layer, selectedLayers[j]);
      descr.putReference(charID.Null, ref3);
      executeAction(charID.Select, descr, DialogModes.NO);
      action(selectedLayers[j]);
    }
    var ref4 = new ActionReference();
    for (var k = 0; k < selectedLayers.length; k++) {
      ref4.putIndex(charID.Layer, selectedLayers[k]);
    }
    var descr2 = new ActionDescriptor();
    descr2.putReference(charID.Null, ref4);
    executeAction(charID.Select, descr2, DialogModes.NO);
  } else if (selectedLayers.length === 1) {
    action(selectedLayers[0]);
  }
  return selectedLayers.length;
}

/* ========================================================= */
/* ============ full methods for suspendHistory ============ */
/* ========================================================= */

function _setActiveLayerText() {
  var state = _hostState.setActiveLayerText;
  var payload = state.data;
  state.result = "";
  if (!payload) {
    return;
  } else if (!documents.length) {
    state.result = "doc";
    return;
  } else if (!_layerIsTextLayer()) {
    state.result = "layer";
    return;
  }
  var dataText = payload.text;
  var baseStyle = payload.style
    ? _resolveStyleSizeForDocument(_clone(payload.style))
    : payload.style;
  var dataStyle = baseStyle;
  var dataRuns = payload.richTextRuns;
  var targetTextLength = 0;

  // "Paste text to the current layer" is deliberately content-only. Assigning
  // contents directly avoids writing any font, size, paragraph, text-box or
  // position property. Only a right-to-left panel also sets the direction,
  // so Arabic text never stays in a left-to-right layer.
  if (payload.contentOnly && (!dataRuns || !dataRuns.length)) {
    _forEachSelectedLayer(function () {
      app.activeDocument.activeLayer.textItem.contents = _normalizeTextKey(dataText);
      if (payload.direction === "rtl") _applyTextDirection("rtl");
    });
    state.result = "";
    return;
  }

  _forEachSelectedLayer(function () {
    var oldBounds = _getCurrentTextLayerBounds();
    var oldTextParams = _firstTextRun();
    var initialShape = oldTextParams && oldTextParams.layerText && oldTextParams.layerText.textShape && oldTextParams.layerText.textShape[0];
    var isPoint = initialShape ? initialShape.textType === "point" : _textLayerIsPointText();
    var targetPoint = _resolveStylePointText(dataStyle, isPoint);
    // A point layer already has the requested line breaks. A round trip
    // through a frame can wrap them and forces two extra layouts.
    var keepPoint = isPoint && targetPoint;
    if (isPoint && !keepPoint) {
      _changeToBoxText();
      oldTextParams = _firstTextRun();
    }
    // A style-only apply has no text of its own: each layer keeps its text.
    // Each layer works on its own copy: the text ranges, the size and the
    // anti-aliasing written below must not reach the next selected layer
    dataStyle = _scaleStyleForPunctuationOnlyText(baseStyle ? _clone(baseStyle) : baseStyle, dataText || oldTextParams.layerText.textKey);
    if (payload.preserveActiveTextSize && dataStyle && oldTextParams.layerText.textStyleRange &&
        oldTextParams.layerText.textStyleRange[0] && oldTextParams.layerText.textStyleRange[0].textStyle) {
      _overrideStyleTextSize(dataStyle, _liveTextSize(oldTextParams));
    }
    var newTextParams;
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
        // Create a minimal paragraphStyleRange without directionType to avoid RTL issues
        var oldParagraphStyle = oldTextParams.layerText.paragraphStyleRange[0].paragraphStyle || {};
        var newParagraphStyle = {};

        // Copy only safe properties, explicitly excluding directionType
        for (var i = 0; i < _SAFE_PARAGRAPH_PROPS.length; i++) {
          var prop = _SAFE_PARAGRAPH_PROPS[i];
          if (oldParagraphStyle[prop] !== undefined) {
            newParagraphStyle[prop] = oldParagraphStyle[prop];
          }
        }

        newTextParams.layerText.paragraphStyleRange = [{
          from: 0,
          to: dataText.length,
          paragraphStyle: newParagraphStyle
        }];
      }
      targetTextLength = dataText.length;
      _applyRichTextRanges(newTextParams, dataRuns, targetTextLength);
    } else if (dataStyle) {
      var text = oldTextParams.layerText.textKey || "";
      newTextParams = dataStyle.textProps;
      newTextParams.layerText.textStyleRange[0].to = text.length;
      newTextParams.layerText.paragraphStyleRange[0].to = text.length;
      targetTextLength = text.length;
    }
    var retainedShape = oldTextParams.layerText.textShape && oldTextParams.layerText.textShape[0];
    if (isPoint && !keepPoint && retainedShape && retainedShape.bounds) {
      var oldTextStyle = oldTextParams.layerText.textStyleRange &&
        oldTextParams.layerText.textStyleRange[0] &&
        oldTextParams.layerText.textStyleRange[0].textStyle;
      var styleTextStyle = dataStyle &&
        dataStyle.textProps &&
        dataStyle.textProps.layerText &&
        dataStyle.textProps.layerText.textStyleRange &&
        dataStyle.textProps.layerText.textStyleRange[0] &&
        dataStyle.textProps.layerText.textStyleRange[0].textStyle;
      var oldSize = oldTextStyle && oldTextStyle.size;
      var newSize = styleTextStyle && styleTextStyle.size != null ? styleTextStyle.size : oldSize;
      var widthScale = oldSize && newSize ? newSize / oldSize : 1;
      if (!(widthScale > 0)) widthScale = 1;
      if (widthScale < 1) widthScale = 1;
      var bounds = retainedShape.bounds;
      var currentWidth = bounds.right - bounds.left;
      var currentHeight = bounds.bottom - bounds.top;
      var oldWidthPoints = typeof oldBounds.width === "number" ? _convertPixelToPoint(oldBounds.width) : currentWidth;
      var oldHeightPoints = typeof oldBounds.height === "number" ? _convertPixelToPoint(oldBounds.height) : currentHeight;
      var targetWidth = currentWidth * widthScale;
      var targetHeight = currentHeight * widthScale;
      if (targetWidth < oldWidthPoints * widthScale) targetWidth = oldWidthPoints * widthScale;
      var minWidthPadding = (newSize || oldSize || 12) * 0.5;
      if (targetWidth < oldWidthPoints + minWidthPadding) targetWidth = oldWidthPoints + minWidthPadding;
      var minHeightPadding = (newSize || oldSize || 12) * 0.75;
      if (targetHeight < oldHeightPoints * widthScale) targetHeight = oldHeightPoints * widthScale;
      if (targetHeight < oldHeightPoints + minHeightPadding) targetHeight = oldHeightPoints + minHeightPadding;
      bounds.right = bounds.left + targetWidth;
      bounds.bottom = bounds.top + targetHeight;
    }
    // Applying a style must carry its configured anti-aliasing mode to the
    // layer. Keep the current value only for legacy styles that do not store
    // an antiAlias setting.
    var styleAntiAlias = dataStyle && dataStyle.textProps && dataStyle.textProps.layerText &&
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

    var userDirection = payload.direction;
    if (userDirection === "") userDirection = null;
    // Bake the direction into the ranges of the main set call: the legacy
    // post-set _applyTextDirection pass costs a second complete relayout on
    // every apply
    var directionBaked = false;
    if (userDirection && newTextParams.layerText.paragraphStyleRange) {
      _bakeDirection(newTextParams.layerText.paragraphStyleRange, userDirection);
      directionBaked = true;
    }

    // Non-point layers are measured in an oversized box right after the text
    // lands; putting that box in the same set call skips one relayout with
    // the stale retained bounds in between. Only needed when the text itself
    // changes — a style-only apply keeps the same line breaks, and skipping
    // the measure pass there keeps it as fast as the legacy path.
    var boxShapeRef = newTextParams.layerText.textShape && newTextParams.layerText.textShape[0];
    var measureBoxBounds = null;
    if (!isPoint && boxShapeRef && boxShapeRef.bounds && dataText) {
      var measureSpan = _getMeasureBoxSpanPoints();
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
    var styleBox = !isPoint && !targetPoint && !dataText && boxShapeRef && boxShapeRef.bounds;
    if (styleBox && !styleBox.top && boxShapeRef.orientation !== "vertical") {
      var beforeSize = _liveTextSize(oldTextParams);
      var afterSize = newTextParams.layerText.textStyleRange[0].textStyle.size;
      if (beforeSize > 0 && afterSize > beforeSize && afterSize <= beforeSize * 2) {
        var estimate = Math.round(oldBounds.height * afterSize / beforeSize);
        var proposed = _convertPixelToPoint(estimate + afterSize + 2, activeDocument.resolution);
        if (proposed > styleBox.bottom) styleBox.bottom = proposed;
      }
    }

    try {
      jamText.setLayerText(newTextParams, true);
    } catch (setError) {
      if (!directionBaked) throw setError;
      // Some Photoshop versions reject directionType/textComposerEngine in a
      // plain set: strip them, retry, then use the legacy post-set pass
      _stripDirection(newTextParams.layerText.paragraphStyleRange);
      jamText.setLayerText(newTextParams, true);
      _applyTextDirection(userDirection);
    }
    _applyMiddleEast(newTextParams.layerText.textStyleRange[0].textStyle);
    if (dataStyle && dataStyle.stroke) {
      _setLayerStroke(dataStyle.stroke);
    }
    // A text Photoshop kept as a box gets its frame fitted like any box text
    var fittedNewBounds = null;
    if (!keepPoint && (!targetPoint || !_changeToPointText())) {
      var textSize = 12;
      var styleSize = dataStyle && dataStyle.textProps.layerText.textStyleRange[0].textStyle.size;
      if (styleSize != null) {
        textSize = styleSize;
      } else if (oldTextParams.layerText.textStyleRange && oldTextParams.layerText.textStyleRange[0] && oldTextParams.layerText.textStyleRange[0].textStyle.size != null) {
        textSize = oldTextParams.layerText.textStyleRange[0].textStyle.size;
      }
      var boxShape = newTextParams.layerText.textShape && newTextParams.layerText.textShape[0];
      var boxFitted = false;
      if (boxShape && boxShape.bounds && measureBoxBounds) {
        // The retained box can be narrower than the new longest line, which
        // makes Photoshop soft-wrap it and break the intended line shape.
        // The layer already sits in the oversized measuring box from the main
        // set call: read the real text extent and shrink the box around it.
        try {
          var textExtent = _getCurrentTextLayerBounds();
          if (textExtent.width > 0 && textExtent.height > 0) {
            var widthPadding = Math.max(2, textSize * 0.4);
            boxShape.bounds.right = measureBoxBounds.left + _convertPixelToPointExact(textExtent.width) + widthPadding;
            boxShape.bounds.bottom = measureBoxBounds.top + _convertPixelToPointExact(textExtent.height) + textSize + 2;
            jamText.setLayerText({ layerText: { textShape: [boxShape] } }, true);
            boxFitted = true;
          }
        } catch (fitError) {}
      }
      if (!boxFitted && boxShape) {
        // Fallback: restore the retained box and only grow its height. The
        // restore set is only needed when a measure box was actually applied;
        // on a style-only apply the layer still holds the retained box.
        if (measureBoxBounds) {
          boxShape.bounds.right = measureBoxBounds.right;
          boxShape.bounds.bottom = measureBoxBounds.bottom;
          jamText.setLayerText({ layerText: { textShape: newTextParams.layerText.textShape } }, true);
        }
        var fallbackBounds = _getCurrentTextLayerBounds();
        var fittedBottom = _convertPixelToPoint(fallbackBounds.height + textSize + 2, activeDocument.resolution);
        if (styleBox && fittedBottom === boxShape.bounds.bottom) {
          fittedNewBounds = fallbackBounds;
        } else {
          boxShape.bounds.bottom = fittedBottom;
          jamText.setLayerText({ layerText: { textShape: newTextParams.layerText.textShape } }, true);
        }
      }
    }
    var newBounds = fittedNewBounds || _getCurrentTextLayerBounds();
    if (!oldBounds.bottom) oldBounds = newBounds;
    // Photoshop rounds half-pixel moves in the same direction on each edit.
    // Anchor both centres to the same grid so size changes reverse.
    var snapCentre = keepPoint || styleBox;
    var offsetX = snapCentre ? Math.round(oldBounds.xMid) - Math.round(newBounds.xMid) : oldBounds.xMid - newBounds.xMid;
    var offsetY = snapCentre ? Math.round(oldBounds.yMid) - Math.round(newBounds.yMid) : oldBounds.yMid - newBounds.yMid;
    if (offsetX || offsetY) _moveLayer(offsetX, offsetY);
  });

  state.result = "";
}

// Lean text-only apply for TextShapeR: the panel already holds a full style
// snapshot of the layer (read when it was selected), so this path skips the
// expensive jamText.getLayerText() re-read and the stroke re-apply — none of
// them can have changed since only the line breaking changes. The
// Middle-East override actions only run for offsets the set call resets.
// Point text also skips both box conversions since it can never soft-wrap:
// one relayout instead of four.
function _setTextShapeRText() {
  var state = _hostState.setTextShapeRText;
  var payload = state.data;
  state.result = "";
  if (!payload) {
    return;
  } else if (!documents.length) {
    state.result = "doc";
    return;
  } else if (!_layerIsTextLayer()) {
    state.result = "layer";
    return;
  }
  var convertedToPoint = false;
  try {
    var resolvedStyle = _resolveStyleSizeForDocument(_clone(payload.style));
    var snapshot = resolvedStyle.textProps;
    var dataText = payload.text;
    var oldBounds = _getCurrentTextLayerBounds();
    // Size, leading and auto-leading are read on the layer right before the
    // write: applying a shape must never change the text size
    var liveParams = null;
    try {
      liveParams = _firstTextRun();
    } catch (liveReadError) {}
    var liveShape = liveParams && liveParams.layerText && liveParams.layerText.textShape && liveParams.layerText.textShape[0];
    var isPoint = liveShape ? liveShape.textType === "point" : _textLayerIsPointText();

    var newTextParams = { layerText: { textKey: _normalizeTextKey(dataText) } };
    var baseRange = _clone(snapshot.layerText.textStyleRange[0]);
    baseRange.from = 0;
    baseRange.to = dataText.length;
    newTextParams.layerText.textStyleRange = [baseRange];

    var snapshotParagraph = snapshot.layerText.paragraphStyleRange && snapshot.layerText.paragraphStyleRange[0];
    var oldParagraphStyle = (snapshotParagraph && snapshotParagraph.paragraphStyle) || {};
    var newParagraphStyle = {};
    for (var propIndex = 0; propIndex < _SAFE_PARAGRAPH_PROPS.length; propIndex++) {
      var prop = _SAFE_PARAGRAPH_PROPS[propIndex];
      if (oldParagraphStyle[prop] !== undefined) {
        newParagraphStyle[prop] = oldParagraphStyle[prop];
      }
    }
    newTextParams.layerText.paragraphStyleRange = [{ from: 0, to: dataText.length, paragraphStyle: newParagraphStyle }];

    _applyRichTextRanges(newTextParams, payload.richTextRuns, dataText.length);

    // Carried over verbatim: dropping these made Photoshop reinterpret the
    // size unit (text size jumps) and reset the anti-aliasing mode
    newTextParams.layerText.antiAlias = snapshot.layerText.antiAlias || "antiAliasSmooth";
    newTextParams.typeUnit = snapshot.typeUnit;
    _keepLiveTextSize(newTextParams, liveParams, _getDocumentResolution());

    var userDirection = payload.direction;
    if (userDirection === "") userDirection = null;
    var directionBaked = false;
    if (userDirection) {
      _bakeDirection(newTextParams.layerText.paragraphStyleRange, userDirection);
      directionBaked = true;
    }

    // Box layers hop through point text for the swap: point text never
    // soft-wraps so no measuring box is needed, and converting back to box
    // rebuilds a box fitted around the new text automatically — that kills
    // both the giant measure box and the second fitting relayout
    if (!isPoint) {
      _changeToPointText();
      convertedToPoint = true;
    }

    try {
      jamText.setLayerText(newTextParams, true);
    } catch (setError) {
      if (!directionBaked) throw setError;
      _stripDirection(newTextParams.layerText.paragraphStyleRange);
      jamText.setLayerText(newTextParams, true);
      _applyTextDirection(userDirection);
    }
    _restoreMiddleEastOffsets(baseRange.textStyle);

    if (convertedToPoint) {
      _changeToBoxText();
      convertedToPoint = false;
    }

    var newBounds = _getCurrentTextLayerBounds();
    if (!oldBounds.bottom) oldBounds = newBounds;
    var offsetX = oldBounds.xMid - newBounds.xMid;
    var offsetY = oldBounds.yMid - newBounds.yMid;
    if (offsetX || offsetY) _moveLayer(offsetX, offsetY);
    state.result = "";
  } catch (leanError) {
    // Restore the layer kind first so the fallback sees the original state
    if (convertedToPoint) {
      try {
        _changeToBoxText();
      } catch (revertError) {}
    }
    // Any surprise (stale snapshot, unexpected layer state) falls back to
    // the battle-tested full apply path within the same history state
    // and still keeps the layer's current size
    payload.preserveActiveTextSize = true;
    _hostState.setActiveLayerText.data = payload;
    _setActiveLayerText();
    state.result = _hostState.setActiveLayerText.result;
  }
}

function setTextShapeRLayerText(data) {
  var valid = data && data.text && data.style && data.style.textProps && data.style.textProps.layerText &&
    data.style.textProps.layerText.textStyleRange && data.style.textProps.layerText.textStyleRange[0];
  if (!valid) return setActiveLayerText(data);
  if (!documents.length) return "doc";
  var state = _hostState.setTextShapeRText;
  state.data = data;
  state.result = "";
  // Same history state name as the classic apply so undoLastTyperChange works
  app.activeDocument.suspendHistory("TyperTools Change", "_setTextShapeRText()");
  return state.result;
}

function _createTextLayerInSelection() {
  var state = _hostState.createTextLayerInSelection;
  if (!documents.length) {
    state.result = "doc";
    return;
  }
  if (state.data.preserveActiveTextSize) {
    if (!_layerIsTextLayer()) {
      state.result = "sizeSource";
      return;
    }
    state.data.textSizeOverride = _getTextLayerSize();
  }
  
  var selection = _checkSelection({ adaptiveOpen: true });
  if (selection.error) {
    state.result = selection.error;
    return;
  }
  var dimensions = _punctuationOnlyBoxDimensions(_calculateSelectionDimensions(selection, state.padding, _styleIsVertical(state.data.style)), state.data);
  var created = _createAndSetLayerText(state.data, dimensions.width, dimensions.height);
  var bounds;
  // A text Photoshop kept as a box gets its frame fitted like any box text
  if (!state.point || !_changeToPointText()) {
    bounds = _getCurrentTextLayerBounds();
    _resizeTextBoxToContent(
      dimensions.width,
      bounds,
      created ? created.size : undefined,
      created ? created.vertical : undefined,
      created ? created.resolution : undefined
    );
    bounds = _getCurrentTextLayerBounds();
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
  state.result = "";
}

// With the lettering hidden, the text's centre has no glyph left to land on
function _wandBubbleOfActiveText() {
  var box = _currentLayerBox();
  if (!box) return;
  _withoutLettering(function () {
    try {
      _magicWandAt(box.xMid, box.yMid, _BUBBLE_WAND_TOLERANCE);
    } catch (wandError) {}
  });
}

function _alignCurrentTextLayerToSelection() {
  var state = _hostState.alignTextLayerToSelection;
  if (!_layerIsTextLayer()) {
    return "layer";
  }

  // The chamber of a double or triple bubble the panel found for this text
  var selection = state.placements["id" + _safeActiveLayerId()] || _checkSelection({ adaptiveOpen: true, holes: [_currentLayerBox()] });
  if (selection.error) {
    if (selection.error === "noSelection") {
      _wandBubbleOfActiveText();
      selection = _checkSelection({ adaptiveOpen: true });
    }
    if (selection.error) {
      return selection.error;
    }
  }
  var wasPoint = state.resize && _textLayerIsPointText();
  var bounds = _getCurrentTextLayerBounds();

  if (state.resize && !wasPoint) {
    var dimensions = _calculateSelectionDimensions(selection, state.padding, _activeTextIsVertical());
    _setTextBoxSize(dimensions.width, dimensions.height);
    var textBounds = _getCurrentTextLayerBounds();
    _resizeTextBoxToContent(dimensions.width, textBounds);
    bounds = _getCurrentTextLayerBounds();
  }
  
  try {
    _deselect();
  } catch (deselectError) {}
  _positionLayerWithinSelection(selection, bounds);
  return "";
}

function _alignTextLayerToSelection() {
  var state = _hostState.alignTextLayerToSelection;
  if (!documents.length) {
    state.result = "doc";
    return;
  }

  var alignedCount = 0;
  var firstError = "";
  var selectedCount = _forEachSelectedLayer(function () {
    var result = _alignCurrentTextLayerToSelection();
    if (result) {
      if (!firstError) firstError = result;
      return;
    }
    alignedCount++;
  });

  if (!selectedCount) {
    firstError = _alignCurrentTextLayerToSelection();
    if (!firstError) alignedCount++;
  }

  state.result = alignedCount > 0 ? "" : firstError;
}

function _changeActiveLayerTextSize() {
  var state = _hostState.changeActiveLayerTextSize;
  if (!documents.length) {
    state.result = "doc";
    return;
  } else if (!_layerIsTextLayer()) {
    state.result = "layer";
    return;
  } else if (!state.value) {
    state.result = "";
    return;
  }

  var resolution = _getDocumentResolution();
  var resized = 0;
  var failure = "";
  _forEachSelectedLayer(function () {
    var oldBox = null;
    try {
      oldBox = _currentLayerBox();
    } catch (boxError) {}
    var textParams = null;
    try {
      textParams = jamText.getLayerText();
    } catch (readError) {}
    // No readable displayed size: keep the historical raw delta on the stored size
    var plan = textParams ? _textResizePlan(textParams, state.value, resolution) : null;
    var sizeBefore = _readTextStyleSize();
    var fast = false;
    if (!plan || plan.uniform) {
      try {
        _resizeTextStyleFast(plan, state.value, sizeBefore);
        fast = true;
      } catch (fastError) {}
    }
    if (!fast) {
      try {
        if (!textParams) textParams = jamText.getLayerText();
      } catch (rereadError) {
        failure = "layer";
        return;
      }
      if (!_resizeTextRebuild(textParams, plan, state.value)) {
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

  state.result = resized > 0 ? "" : failure;
}

// Size of the layer's text style, as the fast path reads and writes it
function _readTextStyleSize() {
  try {
    var ref = new ActionReference();
    ref.putProperty(charID.Property, charID.TextStyle);
    ref.putEnumerated(charID.TextLayer, charID.Ordinal, charID.Target);
    var descriptor = executeActionGet(ref);
    if (!descriptor.hasKey(charID.TextStyle)) return null;
    var textStyle = descriptor.getObjectValue(charID.TextStyle);
    if (!textStyle.hasKey(charID.Size)) return null;
    return { value: textStyle.getUnitDoubleValue(charID.Size), unit: textStyle.getUnitDoubleType(charID.Size) };
  } catch (sizeError) {
    return null;
  }
}

// Fast path: one "set textStyle" action on the whole layer. With a plan the
// displayed size (and a shared fixed leading) of the plan are written, in the
// plan's unit; without one the raw delta is added as before.
function _resizeTextStyleFast(plan, delta, knownCurrent) {
  var current = knownCurrent || _readTextStyleSize();
  if (!current) throw new Error("no textStyle");
  var newSize = plan ? plan.nextShown : current.value + delta;
  if (!(newSize > 0)) throw new Error("bad size");
  var unit = plan ? stringIDToTypeID(plan.unit) : current.unit;

  var newTextStyle = new ActionDescriptor();
  newTextStyle.putUnitDouble(charID.Size, unit, newSize);
  if (plan && plan.scaleLeading && plan.nextLeading > 0) {
    newTextStyle.putUnitDouble(stringIDToTypeID("leading"), unit, plan.nextLeading);
  }

  var descriptor = new ActionDescriptor();
  var reference = new ActionReference();
  reference.putProperty(charID.Property, charID.TextStyle);
  reference.putEnumerated(charID.TextLayer, charID.Ordinal, charID.Target);
  descriptor.putReference(charID.Null, reference);
  descriptor.putObject(charID.To, charID.TextStyle, newTextStyle);
  executeAction(charID.Set, descriptor, DialogModes.NO);
}

// Fallback: rewrite the layer through jamText. Every run keeps its own style
// and scales by the same ratio, and so does a box frame. Returns false when
// the layer has no text to rebuild.
function _resizeTextRebuild(oldTextParams, plan, delta) {
  var oldLayerText = oldTextParams && oldTextParams.layerText;
  var text = oldLayerText ? _normalizeTextKey(oldLayerText.textKey) : "";
  if (!text || !oldLayerText.textStyleRange || !oldLayerText.textStyleRange.length) return false;
  var firstSize = Number(oldLayerText.textStyleRange[0].textStyle && oldLayerText.textStyleRange[0].textStyle.size);
  // No nested ternary here: once minified ExtendScript misreads it
  var ratio = 1;
  if (plan) {
    ratio = plan.ratio;
  } else if (firstSize > 0) {
    ratio = Math.max(0.1, firstSize + delta) / firstSize;
  }
  var scale = _transformScale(oldLayerText);
  var newTextParams = {
    typeUnit: oldTextParams.typeUnit,
    layerText: {
      textKey: text,
      textGridding: oldLayerText.textGridding || "none",
      orientation: oldLayerText.orientation || "horizontal",
      antiAlias: oldLayerText.antiAlias || "antiAliasSmooth",
      textStyleRange: [],
    },
  };
  for (var i = 0; i < oldLayerText.textStyleRange.length; i++) {
    var range = _clone(oldLayerText.textStyleRange[i]);
    var style = range.textStyle || {};
    var size = Number(style.size);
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
    newTextParams.layerText.textStyleRange.push(range);
  }
  newTextParams.layerText.textStyleRange[newTextParams.layerText.textStyleRange.length - 1].to = text.length;
  if (oldLayerText.paragraphStyleRange && oldLayerText.paragraphStyleRange[0]) {
    var paragraphRange = _clone(oldLayerText.paragraphStyleRange[0]);
    var oldParStyle = paragraphRange.paragraphStyle || {};
    oldParStyle.textEveryLineComposer = oldParStyle.textEveryLineComposer || false;
    oldParStyle.burasagari = oldParStyle.burasagari || "burasagariNone";
    paragraphRange.paragraphStyle = oldParStyle;
    paragraphRange.to = text.length;
    newTextParams.layerText.paragraphStyleRange = [paragraphRange];
  }
  var frame = _scaleTextShape(plan ? plan.frame : (oldLayerText.textShape && oldLayerText.textShape[0]), ratio);
  if (frame) newTextParams.layerText.textShape = [frame];
  jamText.setLayerText(newTextParams, true);
  _applyMiddleEast(newTextParams.layerText.textStyleRange[0].textStyle);
  return true;
}

// A box frame keeps its proportion to the text: the frame from before the
// change times the size ratio Photoshop really applied. No padding is added,
// so a + then a - puts the frame back where it was, and a full line does not
// re-wrap since text and frame scale together. `writtenRatio`: the ratio the
// frame was already written with (null when it was not written).
function _fitFrameToTextSize(plan, sizeBefore, writtenRatio, typeUnit) {
  var ratio = _appliedSizeRatio(sizeBefore, _readTextStyleSize(), plan.ratio);
  if (writtenRatio !== null && Math.abs(ratio - writtenRatio) < 1e-9) return;
  var frame = _scaleTextShape(plan.frame, ratio);
  if (!frame) return;
  var params = { layerText: { textShape: [frame] } };
  if (typeUnit) params.typeUnit = typeUnit;
  jamText.setLayerText(params, true);
}

// Put the layer's centre back where it was before the resize
function _recentreOnBox(oldBox) {
  if (!oldBox) return;
  var newBox = null;
  try {
    newBox = _currentLayerBox();
  } catch (boxError) {}
  if (!newBox) return;
  var offsetX = oldBox.xMid - newBox.xMid;
  var offsetY = oldBox.yMid - newBox.yMid;
  if (offsetX || offsetY) _moveLayer(offsetX, offsetY);
}

/* ======================================================== */
/* ==================== public methods ==================== */
/* ======================================================== */

function nativeAlert(data) {
  if (!data) return "";
  alert(data.text, data.title, data.isError);
}

function nativeConfirm(data) {
  if (!data) return "";
  var result = confirm(data.text, false, data.title);
  return result ? "1" : "";
}

function getUserFonts() {
  var fontsArr = [];
  for (var i = 0; i < app.fonts.length; i++) {
    var font = app.fonts[i];
    fontsArr.push({
      name: font.name,
      postScriptName: font.postScriptName,
      family: font.family,
      style: font.style,
    });
  }
  return jamJSON.stringify({
    fonts: fontsArr,
  });
}

function reloadUserFonts() {
  // app.fonts is built once at startup; refreshFonts() (CC 2015+) makes
  // Photoshop rescan the system so freshly installed fonts appear without a
  // restart. Only called after an explicit install action — the rescan
  // briefly blocks the host.
  try {
    app.refreshFonts();
  } catch (e) {
    // Older hosts without refreshFonts still return the current list.
  }
  return getUserFonts();
}

var frontmostCheckCache = { time: 0, front: true };

function isHostAppFrontmost() {
  // ScriptUI.environment.keyboardState reports the system-wide keyboard
  // state, so hotkeys would fire even while another app is focused. There is
  // no ExtendScript API for the foreground app, so shell out on macOS.
  if ($.os && $.os.indexOf("Windows") === 0) return true;
  var now = new Date().getTime();
  // Use a longer TTL while Photoshop is frontmost so app.system() does not
  // freeze the main thread 3x/sec during normal keyboard work.
  var ttl = frontmostCheckCache.front ? 1500 : 300;
  if (now - frontmostCheckCache.time < ttl) return frontmostCheckCache.front;
  var front = true;
  try {
    front = app.system('lsappinfo info -only name `lsappinfo front` 2>/dev/null | grep -qi photoshop') === 0;
  } catch (e) {
    front = true;
  }
  frontmostCheckCache.time = now;
  frontmostCheckCache.front = front;
  return front;
}

function getHotkeyPressed() {
  var state = ScriptUI.environment.keyboardState;
  var string = "a";

  if (state.metaKey) {
    string += "WINa";
  }
  if (state.ctrlKey) {
    string += "CTRLa";
  }
  if (state.altKey) {
    string += "ALTa";
  }
  if (state.shiftKey) {
    string += "SHIFTa";
  }
  if (state.keyName) {
    string += state.keyName.toUpperCase() + "a";
  }
  if (string !== "a" && !isHostAppFrontmost()) {
    return "a";
  }
  return string;
}

function _getActiveLayerTextObj(knownLayerId, knownIsText) {
  if (!documents.length) {
    return null;
  }
  // ActionManager only: touching activeDocument.activeLayer through the DOM
  // collapses a multi-layer selection down to a single layer
  if (!knownIsText && !_layerIsTextLayer()) {
    return null;
  }
  var layerId = knownLayerId !== undefined ? knownLayerId : null;
  if (layerId === null) {
    try {
      layerId = _getActiveLayerId();
    } catch (idError) {}
  }
  // Rendered pixel bounds let the panel calibrate its text measurements
  // against real pixels (TextShapeR bubble-fit)
  var bounds = null;
  try {
    bounds = _getCurrentTextLayerBounds();
  } catch (boundsError) {}
  var stroke = null;
  try {
    stroke = _getLayerStroke();
  } catch (strokeError) {}
  var textProps = jamText.getLayerText();
  var textType = "paragraph";
  if (textProps && textProps.layerText && textProps.layerText.textShape && textProps.layerText.textShape[0]) {
    if (textProps.layerText.textShape[0].textType === "point") textType = "point";
  } else {
    try {
      if (_textLayerIsPointText()) textType = "point";
    } catch (typeError) {}
  }
  return {
    layerId: layerId,
    bounds: bounds,
    textType: textType,
    textProps: textProps,
    stroke: stroke,
  };
}

function getActiveLayerText() {
  var obj = _getActiveLayerTextObj();
  return obj ? jamJSON.stringify(obj) : "";
}

function _getRenderedTextLines() {
  var state = _hostState.getRenderedTextLines;
  var originalId = null;
  try {
    originalId = _getActiveLayerId();
  } catch (idError) {}
  var duplicated = false;
  try {
    // Converting box text to point text makes Photoshop materialize its
    // automatic wraps as hard returns — the only scriptable way to read the
    // rendered line breaks. Done on a throwaway duplicate so the original
    // layer is never modified.
    _duplicateActiveLayer();
    duplicated = true;
    _changeToPointText();
    var textParams = jamText.getLayerText();
    if (textParams && textParams.layerText && typeof textParams.layerText.textKey === "string") {
      state.result = textParams.layerText.textKey;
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
}

// Text of the active layer with the line breaks it actually renders with:
// point text already holds every break in textKey, while box (paragraph)
// text needs the duplicate-and-convert pass above to expose its wraps
function getRenderedTextLines() {
  if (!documents.length || !_layerIsTextLayer()) {
    return jamJSON.stringify({ error: "layer" });
  }
  if (_textLayerIsPointText()) {
    var textParams = jamText.getLayerText();
    var text = textParams && textParams.layerText ? textParams.layerText.textKey : "";
    return jamJSON.stringify({ text: text || "" });
  }
  var state = _hostState.getRenderedTextLines;
  state.result = "";
  app.activeDocument.suspendHistory("TyperTools Read Shape", "_getRenderedTextLines()");
  return jamJSON.stringify({ text: state.result });
}

function _collectTextLayerIds(container, ids, limit) {
  for (var index = 0; index < container.layers.length; index++) {
    if (ids.length >= limit) return;
    var layer = container.layers[index];
    if (layer.typename === "LayerSet") {
      _collectTextLayerIds(layer, ids, limit);
    } else if (layer.kind === LayerKind.TEXT && layer.visible) {
      ids.push(layer.id);
    }
  }
}

function _getAllRenderedTextLines() {
  var state = _hostState.getAllRenderedTextLines;
  var originalId = null;
  try {
    originalId = _getActiveLayerId();
  } catch (idError) {}
  // Bubble scans only run in the precise mode, and they destroy the current
  // selection: never sacrifice one the user drew — without a selection at
  // batch start, scans are free to run
  var canScanBubbles = false;
  if (state.scanBubbles) {
    try {
      canScanBubbles = !_getCurrentSelectionBounds();
    } catch (selectionError) {}
  }
  var ids = [];
  try {
    _collectTextLayerIds(app.activeDocument, ids, 80);
  } catch (collectError) {}
  var entries = [];
  for (var index = 0; index < ids.length; index++) {
    try {
      _selectLayerById(ids[index]);
      if (!_layerIsTextLayer()) continue;
      // Re-detect the bubble around this layer (same wand scan as the
      // bubble-aware mode) so each learned exemplar keeps its outline context
      var bubble = null;
      if (canScanBubbles) {
        try {
          var scan = _scanActiveLayerBubble(20, 17);
          if (scan && !scan.error && scan.bounds && scan.rows && scan.rows.length) {
            bubble = { rows: scan.rows, width: scan.bounds.width, height: scan.bounds.height };
          }
        } catch (bubbleScanError) {}
      }
      var text = "";
      if (_textLayerIsPointText()) {
        var textParams = jamText.getLayerText();
        text = textParams && textParams.layerText ? textParams.layerText.textKey : "";
      } else {
        // Same duplicate-and-convert trick as the single-layer read: box
        // text only exposes its automatic wraps once converted to point text
        var duplicated = false;
        try {
          _duplicateActiveLayer();
          duplicated = true;
          _changeToPointText();
          var dupParams = jamText.getLayerText();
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
      if (text) entries.push({ text: text, bubble: bubble });
    } catch (layerError) {}
  }
  if (originalId !== null) {
    try {
      _selectLayerById(originalId);
    } catch (selectError) {}
  }
  state.result = jamJSON.stringify({ entries: entries });
}

// Rendered text of every visible text layer in the document, automatic box
// wraps included: fuels the "learn from the whole page" batch feedback.
// data.scanBubbles re-detects each layer's bubble outline (slower, precise).
function getAllRenderedTextLines(data) {
  if (!documents.length) {
    return jamJSON.stringify({ error: "document" });
  }
  var state = _hostState.getAllRenderedTextLines;
  state.scanBubbles = !!(data && data.scanBubbles);
  state.result = jamJSON.stringify({ entries: [] });
  app.activeDocument.suspendHistory("TyperTools Read Shapes", "_getAllRenderedTextLines()");
  return state.result;
}

// Training reads run on a disposable document. Existing PSDs, their layer
// selections, pixel selections and history must remain untouched.
function _collectTrainingTextLayers(container, entries, parentPath, parentVisible) {
  for (var index = 0; index < container.layers.length; index++) {
    var layer = container.layers[index];
    var layerPath = parentPath ? parentPath + " / " + layer.name : layer.name;
    var visible = parentVisible && layer.visible;
    if (layer.typename === "LayerSet") {
      _collectTrainingTextLayers(layer, entries, layerPath, visible);
    } else if (layer.kind === LayerKind.TEXT) {
      entries.push({ layerId: layer.id, name: layer.name, layerPath: layerPath, visible: visible });
    }
  }
}

function _readTextShapeRTrainingLayers() {
  var state = _hostState.textShapeRTraining;
  var entries = [];
  _collectTrainingTextLayers(app.activeDocument, entries, "", true);
  for (var index = 0; index < entries.length; index++) {
    var entry = entries[index];
    entry.text = "";
    try {
      _selectLayerById(entry.layerId);
      if (_textLayerIsPointText()) {
        var params = jamText.getLayerText();
        entry.text = params && params.layerText ? params.layerText.textKey || "" : "";
      } else {
        _hostState.getRenderedTextLines.result = "";
        _getRenderedTextLines();
        entry.text = _hostState.getRenderedTextLines.result || "";
        if (!entry.text) entry.error = "readFailed";
      }
    } catch (readError) {
      entry.error = "readFailed";
    }
  }
  state.entries = entries;
}

// An empty path means the current page, including unsaved edits. A supplied
// path reuses the open document when present, otherwise opens it without saving.
// The open documents, by id. Photoshop answers the opening of a file it
// already has with that document, however its path is written (symbolic
// link, Unicode form): such a document is the user's and is never closed.
function _openDocumentIds() {
  var ids = {};
  for (var i = 0; i < app.documents.length; i++) {
    try { ids["id" + app.documents[i].id] = true; } catch (idError) {}
  }
  return ids;
}

function _wasAlreadyOpen(doc, openBefore) {
  var id = null;
  try { id = doc.id; } catch (idError) {}
  if (id === undefined || id === null) return false;
  return openBefore["id" + id] === true;
}

function scanTextShapeRTraining(path) {
  var previousDoc = null;
  var source = null;
  var workDoc = null;
  var file = null;
  var saveDialogs = app.displayDialogs;
  try { previousDoc = app.activeDocument; } catch (noDocument) {}
  try {
    if (path) {
      if (!/\.psd$/i.test(path)) return jamJSON.stringify({ error: "badPath" });
      file = new File(path);
      if (!file.exists) return jamJSON.stringify({ error: "notFound" });
      for (var index = 0; index < app.documents.length; index++) {
        try {
          if (app.documents[index].fullName.fsName === file.fsName) {
            source = app.documents[index];
            break;
          }
        } catch (unsavedDocument) {}
      }
    } else {
      source = previousDoc;
      if (!source) return jamJSON.stringify({ error: "document" });
    }
    app.displayDialogs = DialogModes.NO;
    if (!source) {
      var openBefore = _openDocumentIds();
      var opened = app.open(file);
      if (_wasAlreadyOpen(opened, openBefore)) source = opened;
      else workDoc = opened;
    }
    if (source) {
      app.activeDocument = source;
      workDoc = source.duplicate("TypeR Training Preview", false);
    }
    app.activeDocument = workDoc;
    _hostState.textShapeRTraining = { entries: [] };
    workDoc.suspendHistory("TypeR Read Training", "_readTextShapeRTrainingLayers()");
    return jamJSON.stringify({ entries: _hostState.textShapeRTraining.entries });
  } catch (scanError) {
    return jamJSON.stringify({ error: "scanFailed" });
  } finally {
    if (workDoc) {
      try { workDoc.close(SaveOptions.DONOTSAVECHANGES); } catch (closeError) {}
    }
    if (previousDoc) {
      try { app.activeDocument = previousDoc; } catch (restoreError) {}
    }
    app.displayDialogs = saveDialogs;
    _hostState.textShapeRTraining = null;
  }
}

function setActiveLayerText(data) {
  var state = _hostState.setActiveLayerText;
  state.data = data;
  state.result = "";
  app.activeDocument.suspendHistory("TyperTools Change", "_setActiveLayerText()");
  return state.result;
}

function _setSelectedTextLayers() {
  var state = _hostState.setSelectedTextLayers;
  var items = state.data && state.data.items ? state.data.items : [];
  var requestedRestoreIds = state.data && state.data.restoreLayerIds
    ? state.data.restoreLayerIds
    : [];
  var restoreIds = [];
  state.result = "";

  if (!documents.length) {
    state.result = "doc";
    return;
  }
  if (items.length < 2) {
    state.result = "layer";
    return;
  }

  var restoreSource = requestedRestoreIds.length ? requestedRestoreIds : items;
  for (var restoreIndex = 0; restoreIndex < restoreSource.length; restoreIndex++) {
    var restoreValue = requestedRestoreIds.length
      ? restoreSource[restoreIndex]
      : restoreSource[restoreIndex].layerId;
    var restoreId = parseInt(restoreValue, 10);
    if (!isNaN(restoreId)) restoreIds.push(restoreId);
  }

  // Validate every target before changing any layer. The history rollback in
  // setSelectedTextLayers remains the safety net for errors raised while the
  // text/style is actually being applied.
  for (var validateIndex = 0; validateIndex < items.length; validateIndex++) {
    var validateId = parseInt(items[validateIndex].layerId, 10);
    if (isNaN(validateId)) {
      state.result = "layer";
      break;
    }
    try {
      _selectLayerById(validateId);
      if (!_layerIsTextLayer() || app.activeDocument.activeLayer.allLocked) {
        state.result = "layer";
        break;
      }
    } catch (validateError) {
      state.result = "scriptError: " +
        (validateError && validateError.message ? validateError.message : validateError);
      break;
    }
  }

  if (state.result) {
    if (restoreIds.length) {
      try {
        _selectLayersById(restoreIds);
      } catch (validateRestoreError) {}
    }
    return;
  }

  for (var i = 0; i < items.length; i++) {
    var layerId = parseInt(items[i].layerId, 10);
    if (isNaN(layerId)) {
      state.result = "layer";
      break;
    }
    try {
      _selectLayerById(layerId);
      if (!_layerIsTextLayer()) {
        state.result = "layer";
        break;
      }
      _hostState.setActiveLayerText.data = items[i];
      _hostState.setActiveLayerText.result = "";
      _setActiveLayerText();
      if (_hostState.setActiveLayerText.result) {
        state.result = _hostState.setActiveLayerText.result;
        break;
      }
    } catch (applyError) {
      state.result = "scriptError: " + (applyError && applyError.message ? applyError.message : applyError);
      break;
    }
  }

  if (restoreIds.length) {
    try {
      _selectLayersById(restoreIds);
    } catch (restoreError) {}
  }
}

function setSelectedTextLayers(data) {
  var state = _hostState.setSelectedTextLayers;
  state.data = data;
  state.result = "";
  if (!documents.length) return "doc";
  var originalHistoryState = null;
  try {
    originalHistoryState = app.activeDocument.activeHistoryState;
  } catch (historyReadError) {}
  app.activeDocument.suspendHistory("TyperTools Multiple Paste", "_setSelectedTextLayers()");
  if (state.result && originalHistoryState) {
    try {
      app.activeDocument.activeHistoryState = originalHistoryState;
    } catch (historyRollbackError) {}
    var restoreIds = data && data.restoreLayerIds ? data.restoreLayerIds : [];
    if (restoreIds.length) {
      try {
        _selectLayersById(restoreIds);
      } catch (rollbackRestoreError) {}
    }
  }
  return state.result;
}

function createTextLayerInSelection(data, point) {
  var state = _hostState.createTextLayerInSelection;
  state.data = data;
  state.point = point;
  state.padding = data.padding || 0;
  state.result = "";
  app.activeDocument.suspendHistory("TyperTools Paste", "_createTextLayerInSelection()");
  return state.result;
}

// data.placements (from alignCapture and app_src/oneClick/alignPlan.js) send
// texts of a double or triple bubble to their chamber; the others use the
// selection, or the wand around them.
function alignTextLayerToSelection(data) {
  var state = _hostState.alignTextLayerToSelection;
  state.resize = !!data.resizeTextBox;
  state.padding = data.padding || 0;
  state.result = "";
  state.placements = {};
  try {
    if (data.placements && String(app.activeDocument.id) === String(data.documentId)) {
      state.placements = _alignPlacementMap(data.placements);
    }
  } catch (placementError) {}
  app.activeDocument.suspendHistory("TyperTools Align", "_alignTextLayerToSelection()");
  state.placements = {};
  return state.result;
}

// Placement rectangles by layer id ("id" + id). The centre may be the
// chamber's optical centre: kept when it lies inside the rectangle.
function _alignPlacementMap(list) {
  var map = {};
  for (var i = 0; list && i < list.length; i++) {
    var placement = list[i];
    var r = placement && placement.rect;
    var rect = r ? _rectFrom(r.left, r.top, r.right, r.bottom) : null;
    if (!rect || placement.id === undefined || placement.id === null) continue;
    var x = Number(r.xMid);
    var y = Number(r.yMid);
    if (isFinite(x) && isFinite(y) && _containsPoint(rect, x, y)) {
      rect.xMid = x;
      rect.yMid = y;
    }
    map["id" + placement.id] = rect;
  }
  return map;
}

// What Align needs to split a double or triple bubble, read in a rolled-back
// history (the document, its selection and work path stay as they were):
// the selected texts (id, stack index, box) and the outline of the bubble
// around them, as a work path. The user's selection is that bubble; without
// one, each text gets the wand probes of the auto-centre. The panel cuts the
// outlines into chambers (app_src/oneClick/alignPlan.js).
function alignCapture(hint) {
  if (!documents.length) return jamJSON.stringify({ error: "doc" });
  // planAlignment discards rectangular paths. In that case Align reads
  // the marquee directly, without creating a work path or an undo state.
  try {
    var info = {};
    var selection = _getCurrentSelectionBounds(info);
    if (info.solid) return jamJSON.stringify({ texts: [], bubbles: [] });
    // For a single text still on its paste centre, keepPastedTexts will
    // use that centre regardless of the wand outline. Never skip a marquee.
    if (!selection && hint && String(hint.documentId) === String(app.activeDocument.id)) {
      var entries = _targetLayerEntries();
      if (entries.length === 1 && entries[0].text && entries[0].id === hint.layerId) {
        var box = _currentLayerBox();
        if (box && Math.abs(box.xMid - hint.x) <= hint.tolerance && Math.abs(box.yMid - hint.y) <= hint.tolerance) {
          return jamJSON.stringify({ documentId: hint.documentId, texts: [{ id: hint.layerId, box: box }], bubbles: [] });
        }
      }
    }
  } catch (selectionError) {}
  var read = _withTemporaryHistory("TypeR Read Bubble", _alignCaptureRun, { discardRedo: true });
  if (!read || read.error) return jamJSON.stringify({ error: (read && read.error) || "capture" });
  return jamJSON.stringify(read);
}

// Position in the layer stack: a text pasted later sits higher
function _layerStackIndex(id) {
  try {
    var key = stringIDToTypeID("itemIndex");
    var reference = new ActionReference();
    reference.putProperty(charID.Property, key);
    reference.putIdentifier(charID.Layer, id);
    return executeActionGet(reference).getInteger(key);
  } catch (indexError) {
    return 0;
  }
}

function _alignReadOutline(probed, bounds) {
  if (!bounds) bounds = _liveSelectionBounds();
  if (!bounds) return null;
  _makeWorkPathFromSelection(2.0);
  var path = _smartReadWorkPath();
  if (!path) return null;
  return { selectionBounds: { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom }, rawPath: path, textIds: [], probed: !!probed };
}

function _alignCaptureRun() {
  var docSize = _getDocumentPixelSize();
  var selection = _liveSelectionBounds();
  var entries = _targetLayerEntries();
  var ids = [];
  var texts = [];
  var i, j;
  for (i = 0; i < entries.length; i++) {
    ids.push(entries[i].id);
    if (!entries[i].text) continue;
    if (entries.length > 1) _selectLayerById(entries[i].id);
    var box = _currentLayerBox();
    if (box) texts.push({ id: entries[i].id, index: _layerStackIndex(entries[i].id), box: box, sizePixels: selection ? null : _currentDisplayedTextPixels() });
  }
  var bubbles = [];
  if (selection) {
    var outline = _alignReadOutline(false, selection);
    if (outline) {
      for (i = 0; i < texts.length; i++) outline.textIds.push(texts[i].id);
      bubbles.push(outline);
    }
  } else {
    _withoutLettering(function () {
      for (i = 0; i < texts.length; i++) {
        var found = _probeBubble(texts[i].box, texts[i].sizePixels, [], docSize).best;
        var live = found ? _liveSelectionBounds() : null;
        if (!live) continue;
        var known = null;
        for (j = 0; j < bubbles.length && !known; j++) {
          var b = bubbles[j].selectionBounds;
          if (b.left === live.left && b.top === live.top && b.right === live.right && b.bottom === live.bottom) known = bubbles[j];
        }
        if (!known) {
          known = _alignReadOutline(true, live);
          if (!known) continue;
          bubbles.push(known);
        }
        known.textIds.push(texts[i].id);
      }
    });
  }
  if (ids.length > 1) _selectLayersById(ids);
  return {
    documentId: app.activeDocument.id,
    width: docSize.width,
    height: docSize.height,
    resolution: _getDocumentResolution(),
    texts: texts,
    bubbles: bubbles,
  };
}

// Answers "" or an error code the panel translates: "doc",
// "doubleBubbleLayers", "doubleBubbleEmpty", "doubleBubbleNotFound", or
// "scriptError: ..." for anything Photoshop refused. A failed split leaves
// the document as it was.
function alignTextLayersToDoubleBubble(data) {
  var state = _hostState.alignTextLayersToDoubleBubble;
  state.resize = !!(data && data.resizeTextBox);
  state.padding = (data && data.padding) || 0;
  state.result = "";
  state.entries = null;
  if (!documents.length) return "doc";
  var entries = null;
  try {
    entries = _targetLayerEntries();
  } catch (entriesError) {
    entries = null;
  }
  if (!_doubleBubbleEntriesValid(entries)) return "doubleBubbleLayers";
  state.entries = entries;
  var doc = app.activeDocument;
  var previousHistory = null;
  try {
    previousHistory = doc.activeHistoryState;
  } catch (historyError) {}
  try {
    doc.suspendHistory("TyperTools Align Double", "_alignTextLayersToDoubleBubble()");
  } catch (e) {
    state.result = "scriptError: " + (e && e.message ? e.message : e);
  }
  if (state.result && previousHistory) {
    try {
      doc.activeHistoryState = previousHistory;
    } catch (rollbackError) {}
  }
  state.entries = null;
  return state.result;
}

function changeActiveLayerTextSize(val) {
  var state = _hostState.changeActiveLayerTextSize;
  state.value = val;
  state.result = "";
  app.activeDocument.suspendHistory("TyperTools Resize", "_changeActiveLayerTextSize()");
  return state.result;
}

function getCurrentSelection() {
  if (!documents.length) {
    return jamJSON.stringify({ error: "doc" });
  }
  var selection = _checkSelection({ adjustAmount: 0 });
  if (selection.error) {
    return jamJSON.stringify({ error: selection.error });
  }
  return jamJSON.stringify(selection);
}

function _buildBoundsShapeRows(bounds, sampleCount) {
  var rows = [];
  for (var i = 0; i < sampleCount; i++) {
    var y = sampleCount <= 1 ? 0.5 : i / (sampleCount - 1);
    rows.push({
      y: y,
      left: 0,
      right: 1,
      width: 1,
    });
  }
  return {
    bounds: bounds,
    rows: rows,
    fallback: true,
  };
}

function _normalizeShapeSampleCount(value, fallback) {
  var sampleCount = value ? parseInt(value, 10) : fallback;
  if (isNaN(sampleCount)) sampleCount = fallback;
  if (sampleCount < 5) sampleCount = 5;
  if (sampleCount > 31) sampleCount = 31;
  return sampleCount;
}

function _sampleCurrentSelectionShape(bounds, sampleCount) {
  var doc = app.activeDocument;
  var tempChannel = _createTempSelectionChannel(doc);
  if (!tempChannel) {
    return _buildBoundsShapeRows(bounds, sampleCount);
  }

  var rows = [];
  var oldUnits = app.preferences.rulerUnits;
  var canIntersect = true;
  try {
    app.preferences.rulerUnits = Units.PIXELS;
    for (var i = 0; i < sampleCount; i++) {
      var yRatio = sampleCount <= 1 ? 0.5 : i / (sampleCount - 1);
      var yMid = bounds.top + bounds.height * yRatio;
      var sliceHeight = Math.max(1, Math.ceil(bounds.height / sampleCount));
      var top = Math.max(bounds.top, Math.round(yMid - sliceHeight / 2));
      var bottom = Math.min(bounds.bottom, Math.round(yMid + sliceHeight / 2));
      if (bottom <= top) bottom = top + 1;

      try {
        doc.selection.select([
          [bounds.left, top],
          [bounds.right, top],
          [bounds.right, bottom],
          [bounds.left, bottom],
        ], SelectionType.REPLACE, 0, false);
        doc.selection.load(tempChannel, SelectionType.INTERSECT);
      } catch (sliceError) {
        canIntersect = false;
        break;
      }

      var span = _getCurrentSelectionBounds();
      if (span && span.width > 0) {
        rows.push({
          y: yRatio,
          left: Math.max(0, Math.min(1, (span.left - bounds.left) / bounds.width)),
          right: Math.max(0, Math.min(1, (span.right - bounds.left) / bounds.width)),
          width: Math.max(0, Math.min(1, span.width / bounds.width)),
        });
      } else {
        rows.push({
          y: yRatio,
          left: 0.5,
          right: 0.5,
          width: 0,
        });
      }
    }
  } catch (error) {
    canIntersect = false;
  } finally {
    try {
      doc.selection.load(tempChannel);
    } catch (restoreError) {}
    try {
      tempChannel.remove();
    } catch (removeError) {}
    app.preferences.rulerUnits = oldUnits;
  }

  if (!canIntersect || !rows.length) {
    return _buildBoundsShapeRows(bounds, sampleCount);
  }

  return {
    bounds: bounds,
    rows: rows,
    fallback: false,
  };
}

function _findWorkPath(doc) {
  try {
    for (var i = 0; i < doc.pathItems.length; i++) {
      if (doc.pathItems[i].kind === PathKind.WORKPATH) return doc.pathItems[i];
    }
  } catch (findError) {}
  return null;
}

// Length of the control polygon of a curve from a to b
function _controlPolygonLength(a, c1, c2, b) {
  var points = [a, c1, c2, b];
  var total = 0;
  for (var i = 1; i < points.length; i++) {
    var dx = points[i][0] - points[i - 1][0];
    var dy = points[i][1] - points[i - 1][1];
    total += Math.sqrt(dx * dx + dy * dy);
  }
  return total;
}

function _readPathPolygons(pathItem) {
  var polygons = [];
  var subPaths = pathItem.subPathItems;
  for (var s = 0; s < subPaths.length; s++) {
    var points = subPaths[s].pathPoints;
    var count = points.length;
    if (count < 3) continue;
    // On noisy outlines (wand caught screentone) the point count explodes:
    // skip curve flattening there, the anchors alone are dense enough
    var flattenSteps = count > 500 ? 1 : 6;
    // Every DOM read is a call into Photoshop: each point is read once
    var anchors = [];
    var lefts = [];
    var rights = [];
    for (var r = 0; r < count; r++) {
      anchors.push(points[r].anchor);
      if (flattenSteps > 1) {
        lefts.push(points[r].leftDirection);
        rights.push(points[r].rightDirection);
      } else {
        lefts.push(anchors[r]);
        rights.push(anchors[r]);
      }
    }
    // Which of a point's two handles leads to the next point: Photoshop 2026
    // gives it as leftDirection, its scripting reference as rightDirection.
    // The right pairing keeps both handles along their own segment, so its
    // control polygons are the shortest; the wrong one draws loops.
    var leftLeads = 0;
    var rightLeads = 0;
    for (var h = 0; h < count; h++) {
      var after = (h + 1) % count;
      leftLeads += _controlPolygonLength(anchors[h], lefts[h], rights[after], anchors[after]);
      rightLeads += _controlPolygonLength(anchors[h], rights[h], lefts[after], anchors[after]);
    }
    var outgoing = leftLeads <= rightLeads ? lefts : rights;
    var incoming = leftLeads <= rightLeads ? rights : lefts;
    var poly = [];
    for (var i = 0; i < count; i++) {
      var following = (i + 1) % count;
      var a = anchors[i];
      var c1 = outgoing[i];
      var c2 = incoming[following];
      var b = anchors[following];
      var straight = c1[0] === a[0] && c1[1] === a[1] && c2[0] === b[0] && c2[1] === b[1];
      var steps = straight ? 1 : flattenSteps;
      for (var t = 0; t < steps; t++) {
        var u = t / steps;
        var v = 1 - u;
        poly.push([
          v * v * v * a[0] + 3 * v * v * u * c1[0] + 3 * v * u * u * c2[0] + u * u * u * b[0],
          v * v * v * a[1] + 3 * v * v * u * c1[1] + 3 * v * u * u * c2[1] + u * u * u * b[1],
        ]);
      }
    }
    if (poly.length >= 3) polygons.push(poly);
  }
  return polygons;
}

function _polygonScanlineSpan(polygons, y) {
  var minX = null;
  var maxX = null;
  for (var p = 0; p < polygons.length; p++) {
    var poly = polygons[p];
    for (var i = 0; i < poly.length; i++) {
      var a = poly[i];
      var b = poly[(i + 1) % poly.length];
      // Half-open rule so scanlines crossing a vertex count it exactly once
      // One comparison: ExtendScript reads "a && b || c && d" left to right
      if ((a[1] <= y) !== (b[1] <= y)) {
        var x = a[0] + ((y - a[1]) / (b[1] - a[1])) * (b[0] - a[0]);
        if (minX === null || x < minX) minX = x;
        if (maxX === null || x > maxX) maxX = x;
      }
    }
  }
  return minX === null ? null : { left: minX, right: maxX };
}

function _buildPathShapeRows(polygons, sampleCount) {
  var minX = Infinity;
  var minY = Infinity;
  var maxX = -Infinity;
  var maxY = -Infinity;
  for (var p = 0; p < polygons.length; p++) {
    for (var i = 0; i < polygons[p].length; i++) {
      var point = polygons[p][i];
      if (point[0] < minX) minX = point[0];
      if (point[0] > maxX) maxX = point[0];
      if (point[1] < minY) minY = point[1];
      if (point[1] > maxY) maxY = point[1];
    }
  }
  var width = maxX - minX;
  var height = maxY - minY;
  if (!(width > 0) || !(height > 0)) return null;
  var sliceHeight = height / sampleCount;
  var rows = [];
  var covered = 0;
  for (var r = 0; r < sampleCount; r++) {
    var yRatio = sampleCount <= 1 ? 0.5 : r / (sampleCount - 1);
    var yMid = minY + height * yRatio;
    var left = null;
    var right = null;
    // The legacy sampler measured the widest extent inside each band: probe
    // three scanlines per band to keep the same behavior
    var offsets = [-sliceHeight / 2, 0, sliceHeight / 2];
    for (var k = 0; k < offsets.length; k++) {
      var y = yMid + offsets[k];
      if (y <= minY) y = minY + height * 0.002;
      if (y >= maxY) y = maxY - height * 0.002;
      var span = _polygonScanlineSpan(polygons, y);
      if (span) {
        if (left === null || span.left < left) left = span.left;
        if (right === null || span.right > right) right = span.right;
      }
    }
    if (left !== null && right > left) {
      covered++;
      rows.push({
        y: yRatio,
        left: Math.max(0, Math.min(1, (left - minX) / width)),
        right: Math.max(0, Math.min(1, (right - minX) / width)),
        width: Math.max(0, Math.min(1, (right - left) / width)),
      });
    } else {
      rows.push({ y: yRatio, left: 0.5, right: 0.5, width: 0 });
    }
  }
  if (!covered) return null;
  return rows;
}

// DOM errors pop modal alerts ("The command X is not available") unless
// dialogs are turned off for the run: scans must never surface a dialog
function _withDialogsSuppressed(fn) {
  var oldDialogs = null;
  try {
    oldDialogs = app.displayDialogs;
    app.displayDialogs = DialogModes.NO;
  } catch (dialogError) {
    oldDialogs = null;
  }
  var result = null;
  try {
    result = fn();
  } finally {
    if (oldDialogs !== null) {
      try {
        app.displayDialogs = oldDialogs;
      } catch (restoreError) {}
    }
  }
  return result;
}

function _makeWorkPathFromSelection(tolerance) {
  // Canonical source reference is property 'fsel' of class 'csel'; some
  // hosts accept it on 'Chnl' instead, so try both before giving up
  var sourceClasses = [charID.SelectionClass, charID.Channel];
  var lastError = null;
  for (var i = 0; i < sourceClasses.length; i++) {
    try {
      var desc = new ActionDescriptor();
      var pathRef = new ActionReference();
      pathRef.putClass(charID.Path);
      desc.putReference(charID.Null, pathRef);
      var fromRef = new ActionReference();
      fromRef.putProperty(sourceClasses[i], charID.FrameSelect);
      desc.putReference(charID.From, fromRef);
      desc.putUnitDouble(charID.Tolerance, charID.PixelUnit, tolerance);
      executeAction(charID.Make, desc, DialogModes.NO);
      return;
    } catch (makeError) {
      lastError = makeError;
    }
  }
  throw lastError;
}

function _deleteWorkPath() {
  var desc = new ActionDescriptor();
  var pathRef = new ActionReference();
  pathRef.putProperty(charID.Path, charID.WorkPath);
  desc.putReference(charID.Null, pathRef);
  executeAction(charID.Delete, desc, DialogModes.NO);
}

// Fast selection shape scan: one make-work-path call replaces the legacy
// 21x (rect select + channel intersect + bounds read) loop that kept
// Photoshop's UI thread busy long enough to flash the wait cursor.
// Rows are normalized against the path's own bounding box, so whatever
// unit path anchors are reported in cancels out.
// The active selection is snapshotted to a temp channel first: the path
// conversion consumes it, and both the caller (restoreSelection) and the
// legacy fallback need it back. Everything risky runs through ActionManager
// with DialogModes.NO - a host that refuses the path conversion fails
// silently into the legacy sampler instead of popping alerts, and after 3
// failures the fast path backs off for a while.
//
// The back-off is timed, not permanent: the legacy sampler costs ~60 Photoshop
// operations per scan against ~4 here, so a session that tripped the counter on
// three transient failures (a locked layer, a busy document, a scan racing an
// undo) used to stay 15x slower until Photoshop restarted - the single biggest
// cause of "TypeR gets slower the longer it runs". Retrying every few minutes
// costs one cheap probe and restores the fast path as soon as the host is happy
// again.
function _sampleSelectionShapeViaPath(bounds, sampleCount, restoreSelection) {
  if ((_hostState.pathScanFails || 0) >= 3) {
    var now = new Date().getTime();
    if (now - (_hostState.pathScanBackoffAt || 0) < _PATH_SCAN_RETRY_MS) return null;
    // Cooldown elapsed: allow one probe. A failure re-arms the back-off.
    _hostState.pathScanFails = 2;
  }
  var doc = app.activeDocument;
  // Never clobber a work path the user is keeping around
  if (_findWorkPath(doc)) return null;
  var tempChannel = _createTempSelectionChannel(doc);
  if (!tempChannel) return null;
  var polygons = null;
  var failure = "";
  try {
    _makeWorkPathFromSelection(2.0);
  } catch (makeError) {
    failure = "make:" + String(makeError.message || makeError);
  }
  if (!failure) {
    var workPath = _findWorkPath(doc);
    if (workPath) {
      try {
        polygons = _readPathPolygons(workPath);
      } catch (readError) {
        failure = "read:" + String(readError.message || readError);
      }
      try {
        _deleteWorkPath();
      } catch (deleteError) {
        try {
          workPath.remove();
        } catch (domRemoveError) {}
      }
    } else {
      failure = "noWorkPath";
    }
  }
  var rows = null;
  if (!failure && polygons && polygons.length) {
    rows = _buildPathShapeRows(polygons, sampleCount);
    if (!rows) failure = "emptyRows";
  } else if (!failure) {
    failure = "noPolygons";
  }
  // The conversion consumed the selection: bring it back whenever the caller
  // wants it or the legacy fallback is about to need it
  if (restoreSelection || !rows) {
    try {
      doc.selection.load(tempChannel);
    } catch (loadError) {}
  }
  try {
    tempChannel.remove();
  } catch (removeError) {}
  if (!rows) {
    _hostState.pathScanFails = (_hostState.pathScanFails || 0) + 1;
    if (_hostState.pathScanFails >= 3) {
      _hostState.pathScanBackoffAt = new Date().getTime();
    }
    _hostState.lastPathScanError = failure;
    return null;
  }
  _hostState.pathScanFails = 0;
  _hostState.lastPathScanError = "";
  return {
    scan: "path",
    bounds: bounds,
    rows: rows,
    fallback: false,
  };
}

function getCurrentSelectionShape(data) {
  if (!documents.length) {
    return jamJSON.stringify({ error: "doc" });
  }
  var bounds = _getCurrentSelectionBounds();
  if (!bounds) {
    return jamJSON.stringify({ error: "noSelection" });
  }
  var sampleCount = _normalizeShapeSampleCount(data && data.samples, 17);
  var shape = _withTemporaryHistory("TypeR Shape Scan", function () {
    return _withDialogsSuppressed(function () {
      return (
        _sampleSelectionShapeViaPath(bounds, sampleCount, true) ||
        _sampleCurrentSelectionShape(bounds, sampleCount)
      );
    });
  });
  if (shape && shape.error) return jamJSON.stringify(shape);
  shape = shape || _buildBoundsShapeRows(bounds, sampleCount);
  // scan/scanError lead the object so they survive the debug log preview cap
  var out = { scan: shape.scan || "legacy" };
  if (out.scan === "legacy" && _hostState.lastPathScanError) {
    out.scanError = _hostState.lastPathScanError;
  }
  out.bounds = shape.bounds;
  out.rows = shape.rows;
  out.fallback = shape.fallback;
  return jamJSON.stringify(out);
}

// Core wand scan around the active text layer, shared by the interactive
// bubble-aware mode and the batch learning pass. Destroys any selection:
// callers must ensure none exists, or accept losing it.
function _scanActiveLayerBubble(tolerance, sampleCount) {
  return _withDialogsSuppressed(function () {
    var scanResult = null;
    try {
      var textBounds = _getCurrentTextLayerBounds();
      _createMagicWandSelection(tolerance);
      var bounds = _getCurrentSelectionBounds();
      if (!bounds || bounds.width * bounds.height < 200) {
        _deselect();
        return { error: "noBubble" };
      }
      // A wand escaping the bubble (open outline, plain page background) grabs
      // a huge area: reject implausible bubbles instead of shaping to the page
      if (textBounds && textBounds.width > 0 && textBounds.height > 0) {
        var areaRatio = (bounds.width * bounds.height) / (textBounds.width * textBounds.height);
        if (areaRatio > 60) {
          _deselect();
          return { error: "noBubble" };
        }
      }
      // Close the text holes and smooth the outline before sampling
      var smoothAmount = Math.max(4, Math.round(_getTextLayerSize() / 2));
      _modifySelectionBounds(smoothAmount);
      var expanded = _getCurrentSelectionBounds();
      var contractAmount = _clampAdjustAmount(expanded, -smoothAmount);
      if (contractAmount !== 0) _modifySelectionBounds(contractAmount);
      bounds = _getCurrentSelectionBounds() || bounds;
      // The wand selection is ours and gets deselected right below, so the
      // fast path only restores it when the legacy fallback needs to run
      scanResult =
        _sampleSelectionShapeViaPath(bounds, sampleCount, false) ||
        _sampleCurrentSelectionShape(bounds, sampleCount);
    } catch (bubbleError) {
      scanResult = null;
    }
    try {
      _deselect();
    } catch (deselectError) {}
    return scanResult;
  });
}

function getActiveLayerBubbleShape(data) {
  if (!documents.length) {
    return jamJSON.stringify({ error: "doc" });
  }
  if (!_layerIsTextLayer()) {
    return jamJSON.stringify({ error: "layer" });
  }
  if (_getCurrentSelectionBounds()) {
    return jamJSON.stringify({ error: "hasSelection" });
  }
  // With several layers targeted the wand origin is ambiguous, and the user
  // is probably lining up a batch: leave the selection alone
  if (_getTargetLayerCount() > 1) {
    return jamJSON.stringify({ error: "multi" });
  }

  var tolerance = data && data.tolerance ? parseInt(data.tolerance, 10) : 20;
  if (isNaN(tolerance)) tolerance = 20;
  var sampleCount = _normalizeShapeSampleCount(data && data.samples, 21);

  var result = _withTemporaryHistory("TypeR Bubble Scan", function () {
    return _scanActiveLayerBubble(tolerance, sampleCount);
  });
  if (!result) {
    return jamJSON.stringify({ error: "shape" });
  }
  if (result.error) {
    return jamJSON.stringify({ error: result.error });
  }
  // scan/scanError lead the object so they survive the debug log preview cap
  var out = { scan: result.scan || "legacy" };
  if (out.scan === "legacy" && _hostState.lastPathScanError) {
    out.scanError = _hostState.lastPathScanError;
  }
  out.bounds = result.bounds;
  out.rows = result.rows;
  out.fallback = result.fallback;
  return jamJSON.stringify(out);
}

function _getSelectedTextLayersObj(knownActive) {
  if (!documents.length) {
    return { error: "doc", layers: [] };
  }
  var layers = [];
  var targetLayers = stringIDToTypeID("targetLayers");
  var layerIdProp = stringIDToTypeID("layerID");
  var layerKindProp = stringIDToTypeID("layerKind");
  var indexes = [];
  var reference = new ActionReference();
  reference.putProperty(charID.Property, targetLayers);
  reference.putEnumerated(charID.Document, charID.Ordinal, charID.Target);
  var doc = executeActionGet(reference);
  var singleSelected = !doc.hasKey(targetLayers);
  if (!singleSelected) {
    var list = doc.getList(targetLayers);
    if (list.count <= 1) {
      singleSelected = true;
    } else {
      var offset = _documentHasBackgroundLayer() ? 0 : 1;
      for (var i = 0; i < list.count; i++) {
        indexes.push(list.getReference(i).getIndex() + offset);
      }
    }
  }
  if (singleSelected) {
    if (knownActive && knownActive.isText !== undefined) {
      if (!knownActive.isText) return { layers: [] };
      if (knownActive.layerId !== null && knownActive.layerId !== undefined) {
        return { layers: [{ id: knownActive.layerId }] };
      }
    }
    indexes.push(-1);
  }
  for (var j = 0; j < indexes.length; j++) {
    try {
      // Check lightweight integer layerKind instead of reading the full textKey descriptor
      var kindRef = new ActionReference();
      kindRef.putProperty(charID.Property, layerKindProp);
      if (indexes[j] === -1) {
        kindRef.putEnumerated(charID.Layer, charID.Ordinal, charID.Target);
      } else {
        kindRef.putIndex(charID.Layer, indexes[j]);
      }
      var kindDesc = executeActionGet(kindRef);
      if (kindDesc.hasKey(layerKindProp)) {
        if (kindDesc.getInteger(layerKindProp) !== 3) continue;
      } else {
        var textRef = new ActionReference();
        textRef.putProperty(charID.Property, charID.Text);
        if (indexes[j] === -1) {
          textRef.putEnumerated(charID.Layer, charID.Ordinal, charID.Target);
        } else {
          textRef.putIndex(charID.Layer, indexes[j]);
        }
        if (!executeActionGet(textRef).hasKey(charID.Text)) continue;
      }

      var idRef = new ActionReference();
      idRef.putProperty(charID.Property, layerIdProp);
      if (indexes[j] === -1) {
        idRef.putEnumerated(charID.Layer, charID.Ordinal, charID.Target);
      } else {
        idRef.putIndex(charID.Layer, indexes[j]);
      }
      layers.push({
        id: executeActionGet(idRef).getInteger(layerIdProp),
      });
    } catch (layerError) {}
  }
  return { layers: layers };
}

function getSelectedTextLayers() {
  var result = _getSelectedTextLayersObj();
  if (result.error) return jamJSON.stringify({ error: result.error });
  return jamJSON.stringify({ layers: result.layers });
}

function _getActiveLayerTextIfChangedObj(data, outMeta) {
  if (!documents.length) {
    return { error: "layer", signature: "" };
  }
  if (!_layerIsTextLayer()) {
    if (outMeta) outMeta.isText = false;
    return { error: "layer", signature: "" };
  }
  if (outMeta) outMeta.isText = true;
  var layerId = null;
  var historyIndex = null;
  try {
    layerId = _getActiveLayerId();
  } catch (layerError) {}
  if (outMeta) outMeta.layerId = layerId;
  try {
    historyIndex = _getActiveHistoryIndex();
  } catch (historyError) {}
  var signature = String(layerId) + ":" + String(historyIndex);
  if (layerId !== null && historyIndex !== null && data && data.signature === signature) {
    return { unchanged: true, signature: signature };
  }
  var snapshot = null;
  try {
    snapshot = _getActiveLayerTextObj(layerId, true);
  } catch (snapshotError) {}
  if (!snapshot) return { error: "layer", signature: signature };
  snapshot.signature = signature;
  return snapshot;
}

function getActiveLayerTextIfChanged(data) {
  return jamJSON.stringify(_getActiveLayerTextIfChangedObj(data));
}

// Geometry-only acknowledgement for Photoshop 'move' events. This intentionally
// avoids jamText.getLayerText(), stroke reads, selection reads and bubble scans:
// arrow nudges should never put Photoshop's main thread behind heavy TypeR work.
function getActiveTextLayerGeometry() {
  if (!documents.length) {
    return jamJSON.stringify({ error: "layer", signature: "" });
  }
  var layerId = null;
  var historyIndex = null;
  var bounds = null;
  try {
    layerId = _getActiveLayerId();
  } catch (layerError) {}
  try {
    historyIndex = _getActiveHistoryIndex();
  } catch (historyError) {}
  try {
    bounds = _getCurrentTextLayerBounds();
  } catch (boundsError) {}
  if (layerId === null || !bounds) {
    return jamJSON.stringify({ error: "layer", signature: "" });
  }
  return jamJSON.stringify({
    layerId: layerId,
    bounds: bounds,
    signature: String(layerId) + ":" + String(historyIndex),
  });
}

function _getTypeRSelectionSnapshotObj(knownActive) {
  var selection = null;
  var selectedLayers = { layers: [] };
  if (documents.length) {
    try {
      selection = _getCurrentSelectionBounds() || null;
    } catch (selectionError) {}
    try {
      selectedLayers = _getSelectedTextLayersObj(knownActive) || selectedLayers;
    } catch (layersError) {}
  }
  return {
    selection: selection,
    layers: selectedLayers.layers || []
  };
}

// Shared lightweight snapshot for the panel's selection-driven widgets. A
// single CEP bridge hop is much cheaper than queueing one call for the marquee
// and another for the selected text-layer IDs after every Photoshop event.
function getTypeRSelectionSnapshot() {
  return jamJSON.stringify(_getTypeRSelectionSnapshotObj());
}

function getTypeRPanelSnapshot(data) {
  var activeLayer = null;
  var activeMeta = {};
  var selectionSnapshot = { selection: null, layers: [] };
  try {
    activeLayer = _getActiveLayerTextIfChangedObj(data || {}, activeMeta);
  } catch (activeLayerError) {}
  try {
    selectionSnapshot = _getTypeRSelectionSnapshotObj(activeMeta);
  } catch (selectionSnapshotError) {}
  return jamJSON.stringify({
    activeLayer: activeLayer,
    selection: selectionSnapshot.selection,
    layers: selectionSnapshot.layers || []
  });
}

function _getTargetLayerCount() {
  var targetLayers = stringIDToTypeID("targetLayers");
  var reference = new ActionReference();
  reference.putProperty(charID.Property, targetLayers);
  reference.putEnumerated(charID.Document, charID.Ordinal, charID.Target);
  var doc = executeActionGet(reference);
  if (!doc.hasKey(targetLayers)) return 1;
  return doc.getList(targetLayers).count;
}

function selectLayerById(id) {
  try {
    var layerId = parseInt(id, 10);
    if (isNaN(layerId)) return "error";
    var descriptor = new ActionDescriptor();
    var reference = new ActionReference();
    reference.putIdentifier(charID.Layer, layerId);
    descriptor.putReference(charID.Null, reference);
    descriptor.putBoolean(stringIDToTypeID("makeVisible"), false);
    executeAction(charID.Select, descriptor, DialogModes.NO);
    return "";
  } catch (selectError) {
    return "error";
  }
}

function startSelectionMonitoring() {
  var monitor = _hostState.selectionMonitor;
  if (monitor.callback) {
    app.removeNotifier("Slct", monitor.callback);
    monitor.callback = null;
  }
}

function stopSelectionMonitoring() {
  var monitor = _hostState.selectionMonitor;
  if (monitor.callback) {
    app.removeNotifier("Slct", monitor.callback);
    monitor.callback = null;
  }
  monitor.lastBoundsKey = null;
  monitor.lastBounds = null;
  monitor.multiWarnBounds = null;
}

function deselectDocumentSelection() {
  try {
    if (!documents.length) return "doc";
    try {
      _deselect();
    } catch (deselectError) {}
    var monitor = _hostState.selectionMonitor;
    monitor.lastBounds = null;
    monitor.lastBoundsKey = null;
    monitor.multiWarnBounds = null;
    return "";
  } catch (e) {
    return "error";
  }
}

function _getActiveHistoryIndex() {
  var reference = new ActionReference();
  reference.putEnumerated(stringIDToTypeID("historyState"), charID.Ordinal, charID.Target);
  var descriptor = executeActionGet(reference);
  return descriptor.getInteger(stringIDToTypeID("itemIndex")) - 1;
}

// Jumps back to just before the most recent "TyperTools Change" history
// state. A plain single-step undo lands on selection/wand noise (bubble
// detection creates several history states between two applies), so the
// undo must search the history by name instead.
function undoLastTyperChange() {
  try {
    if (!documents.length) return "doc";
    var doc = app.activeDocument;
    var states = doc.historyStates;
    if (!states.length) return "none";
    var activeIndex;
    try {
      activeIndex = _getActiveHistoryIndex();
    } catch (indexError) {
      activeIndex = states.length - 1;
    }
    if (activeIndex < 0) activeIndex = 0;
    if (activeIndex > states.length - 1) activeIndex = states.length - 1;
    for (var search = activeIndex; search > 0; search--) {
      if (states[search].name === "TyperTools Change") {
        doc.activeHistoryState = states[search - 1];
        return "";
      }
    }
    return "none";
  } catch (e) {
    return "error";
  }
}

function getTypeRDocumentKey() {
  return documents.length ? _hostState.documentSession + ":" + String(app.activeDocument.id) : "";
}

function getSelectionChanged() {
  var monitor = _hostState.selectionMonitor;
  var documentKey = getTypeRDocumentKey();
  if (monitor.documentKey !== documentKey) {
    monitor.documentKey = documentKey;
    monitor.lastBoundsKey = null;
    monitor.lastBounds = null;
    monitor.multiWarnBounds = null;
    return jamJSON.stringify({ documentChanged: true, documentKey: documentKey });
  }
  var modeReset = _ensureNewSelectionMode();
  var result = jamJSON.parse(_getSelectionChanged(modeReset));
  result.documentKey = documentKey;
  if (modeReset) result.selectionModeReset = true;
  var selections = result.multiSelection || [];
  for (var i = 0; i < selections.length; i++) selections[i].documentKey = documentKey;
  return jamJSON.stringify(result);
}

// Multi-bubble stores one selection per click. A selection tool left on "Add
// to selection" (or Subtract, Intersect) joins every click to the ones before:
// each bubble was stored as the rectangle around all of them, and the texts
// landed between the bubbles. Sets the current tool back to "New selection"
// and answers whether it had to. selectionEnum is the option's key (0 new,
// 1 add, 2 subtract, 3 intersect): the Magic Wand, the Object Selection tool,
// the marquees and the lassos have it, the other tools do not.
function _ensureNewSelectionMode() {
  try {
    var applicationClass = charIDToTypeID("capp");
    var optionsKey = stringIDToTypeID("currentToolOptions");
    var modeKey = stringIDToTypeID("selectionEnum");
    var optionsReference = new ActionReference();
    optionsReference.putProperty(charIDToTypeID("Prpr"), optionsKey);
    optionsReference.putEnumerated(applicationClass, charID.Ordinal, charID.Target);
    var current = executeActionGet(optionsReference).getObjectValue(optionsKey);
    if (!current.hasKey(modeKey) || current.getInteger(modeKey) === 0) return false;
    var toolReference = new ActionReference();
    toolReference.putProperty(charIDToTypeID("Prpr"), stringIDToTypeID("tool"));
    toolReference.putEnumerated(applicationClass, charID.Ordinal, charID.Target);
    var toolClass = executeActionGet(toolReference).getEnumerationType(stringIDToTypeID("tool"));
    var tool = new ActionReference();
    tool.putClass(toolClass);
    var options = new ActionDescriptor();
    options.putInteger(modeKey, 0);
    var desc = new ActionDescriptor();
    desc.putReference(charID.Null, tool);
    desc.putObject(charID.To, optionsKey, options);
    executeAction(charIDToTypeID("setd"), desc, DialogModes.NO);
    return true;
  } catch (selectionModeError) {
    return false;
  }
}

function _getSelectionChanged(modeReset) {
  try {
    var monitor = _hostState.selectionMonitor;
    var keyboardState = ScriptUI.environment && ScriptUI.environment.keyboardState;
    var shiftPressed = !!(keyboardState && keyboardState.shiftKey);

    var info = {};
    var rawSelection = _getCurrentSelectionBounds(info);
    if (!rawSelection) {
      monitor.multiWarnBounds = null;
      return jamJSON.stringify({ noChange: true, shiftKey: shiftPressed });
    }

    var selectionArray = Object.prototype.toString.call(rawSelection) === "[object Array]" ? rawSelection : [rawSelection];
    var groups = [];

    for (var i = 0; i < selectionArray.length; i++) {
      if (selectionArray[i].width < 2 && selectionArray[i].height < 2) continue;
      groups.push([selectionArray[i]]);
    }

    var changed = true;
    var margin = 30;
    while (changed) {
      changed = false;
      for (var groupIndex = 0; groupIndex < groups.length; groupIndex++) {
        for (var compareIndex = groupIndex + 1; compareIndex < groups.length; compareIndex++) {
          var overlap = false;
          for (var groupSelectionIndex = 0; groupSelectionIndex < groups[groupIndex].length; groupSelectionIndex++) {
            for (var compareSelectionIndex = 0; compareSelectionIndex < groups[compareIndex].length; compareSelectionIndex++) {
              var firstBounds = groups[groupIndex][groupSelectionIndex];
              var secondBounds = groups[compareIndex][compareSelectionIndex];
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

    var merged = [];
    for (var mergedIndex = 0; mergedIndex < groups.length; mergedIndex++) {
      var group = groups[mergedIndex];
      var minLeft = 99999;
      var minTop = 99999;
      var maxRight = -99999;
      var maxBottom = -99999;
      for (var boundIndex = 0; boundIndex < group.length; boundIndex++) {
        if (group[boundIndex].left < minLeft) minLeft = group[boundIndex].left;
        if (group[boundIndex].top < minTop) minTop = group[boundIndex].top;
        if (group[boundIndex].right > maxRight) maxRight = group[boundIndex].right;
        if (group[boundIndex].bottom > maxBottom) maxBottom = group[boundIndex].bottom;
      }

      var width = maxRight - minLeft;
      var height = maxBottom - minTop;
      if (width > 2 && height > 2) {
        merged.push({
          top: minTop,
          left: minLeft,
          right: maxRight,
          bottom: maxBottom,
          width: width,
          height: height,
          xMid: (minLeft + maxRight) / 2,
          yMid: (minTop + maxBottom) / 2,
        });
      }
    }

    if (merged.length === 0) {
      return jamJSON.stringify({ noChange: true, shiftKey: shiftPressed });
    }

    var isSame = false;
    if (monitor.lastBounds && merged.length === 1) {
      var diffTop = Math.abs(merged[0].top - monitor.lastBounds.top);
      var diffLeft = Math.abs(merged[0].left - monitor.lastBounds.left);
      var diffRight = Math.abs(merged[0].right - monitor.lastBounds.right);
      var diffBottom = Math.abs(merged[0].bottom - monitor.lastBounds.bottom);
      if (diffTop <= 5 && diffLeft <= 5 && diffRight <= 5 && diffBottom <= 5) {
        isSame = true;
      }
    }

    if (isSame && !shiftPressed) {
      return jamJSON.stringify({ noChange: true, shiftKey: shiftPressed });
    }

    // The union of a flagged Shift-add stays suppressed until the user makes
    // a fresh selection: capturing it once Shift is released would silently
    // create one bubble spanning several selections right after the panel
    // warned that this is not supported.
    if (monitor.multiWarnBounds && merged.length === 1 &&
      Math.abs(merged[0].top - monitor.multiWarnBounds.top) <= 5 &&
      Math.abs(merged[0].left - monitor.multiWarnBounds.left) <= 5 &&
      Math.abs(merged[0].right - monitor.multiWarnBounds.right) <= 5 &&
      Math.abs(merged[0].bottom - monitor.multiWarnBounds.bottom) <= 5) {
      return jamJSON.stringify({ noChange: true, shiftKey: shiftPressed });
    }

    // Shift-adding a second outline never shrinks the selection: Photoshop
    // reports a single union rectangle that still contains the previously
    // seen bounds. Warn the panel instead of capturing that union as one
    // giant bubble, and remember it so it is not captured later either.
    // The same union comes from a tool that was on "Add to selection"
    // (modeReset: the tool was just set back to "New selection").
    if ((shiftPressed || modeReset) && !isSame && monitor.lastBounds && merged.length === 1 &&
      merged[0].top <= monitor.lastBounds.top + 5 &&
      merged[0].left <= monitor.lastBounds.left + 5 &&
      merged[0].right >= monitor.lastBounds.right - 5 &&
      merged[0].bottom >= monitor.lastBounds.bottom - 5) {
      monitor.multiWarnBounds = merged[0];
      return jamJSON.stringify({ multipleSelections: true, shiftKey: shiftPressed });
    }
    monitor.multiWarnBounds = null;

    // Stored multi-bubble selections only retain bounds, so clean a newly
    // captured selection while its real outline is still available.
    var payloadBounds = merged;
    if (merged.length === 1 && !info.solid) {
      var openedBounds = _withTemporaryHistory("TypeR Selection Capture", function () {
        return _getAdaptiveOpenedSelectionBounds(merged[0]);
      });
      payloadBounds = [openedBounds && !openedBounds.error ? openedBounds : merged[0]];
    }

    monitor.lastBounds = merged[0];
    monitor.lastBoundsKey = _selectionBoundsKey(merged[0]);

    var multiResults = [];
    for (var payloadIndex = 0; payloadIndex < payloadBounds.length; payloadIndex++) {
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

    return jamJSON.stringify({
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
    return jamJSON.stringify({ error: true, message: "getSelectionChanged inner error: " + e.message + " on line " + e.line, shiftKey: false });
  }
}

function _createTextLayersInStoredSelections() {
  var state = _hostState.createTextLayersInStoredSelections;
  if (!documents.length) {
    state.result = "doc";
    return;
  }
  var textSizeOverride = null;
  if (state.data.preserveActiveTextSize) {
    if (!_layerIsTextLayer()) {
      state.result = "sizeSource";
      return;
    }
    textSizeOverride = _getTextLayerSize();
  }
  
  var texts = state.data.texts || [];
  var styles = state.data.styles || [];
  
  if (texts.length === 0 || state.selections.length === 0) {
    state.result = "noSelection";
    return;
  }
  
  var maxCount = Math.min(texts.length, state.selections.length);
  var autoCenter = _autoCenterEnabled(state.data);
  var createdIds = [];
  
  for (var i = 0; i < maxCount; i++) {
    try {
      var text = texts[i] || texts[texts.length - 1] || "";
      var textRuns = state.data.richTextRuns
        ? (state.data.richTextRuns[i] || state.data.richTextRuns[state.data.richTextRuns.length - 1])
        : null;
      var baseStyle = styles[i] || styles[styles.length - 1] || null;
      var style = _ensureStyle(baseStyle);
      var selection = state.selections[i];

      if (!selection || typeof selection.width !== "number" || typeof selection.height !== "number") {
        state.result = "invalidSelection";
        return;
      }

      if (!text) continue;

      var dimensions = _calculateSelectionDimensions(selection, state.padding, _styleIsVertical(style));
      if (!dimensions || isNaN(dimensions.width) || isNaN(dimensions.height) || dimensions.width <= 0 || dimensions.height <= 0) {
        state.result = "invalidSelection";
        return;
      }

      // Create the text layer.
      var data = { text: text, style: style, direction: state.data.direction, richTextRuns: textRuns, textSizeOverride: textSizeOverride };
      dimensions = _punctuationOnlyBoxDimensions(dimensions, data);
      var created = _createAndSetLayerText(data, dimensions.width, dimensions.height);

      var bounds;
      var pointModes = state.data.pointModes || [];
      var pointText = pointModes[i] === undefined ? state.point : !!pointModes[i];
      // A text Photoshop kept as a box gets its frame fitted like any box text
      if (!pointText || !_changeToPointText()) {
        bounds = _getCurrentTextLayerBounds();
        _resizeTextBoxToContent(
          dimensions.width,
          bounds,
          created ? created.size : undefined,
          created ? created.vertical : undefined,
          created ? created.resolution : undefined
        );
        bounds = _getCurrentTextLayerBounds();
      } else {
        bounds = _getCurrentTextLayerBounds();
      }

      // Position the layer inside the stored selection.
      _positionLayerWithinSelection(selection, bounds);
      if (autoCenter) createdIds.push(_safeActiveLayerId());
    } catch (e) {
      state.result = "scriptError: " + (e && e.message ? e.message : e);
      return;
    }
  }

  if (autoCenter) {
    _autoCenterCreated(createdIds, {
      autoCenter: state.data.autoCenter,
      resizeTextBox: state.data.resizeTextBox,
      padding: state.padding,
    });
  }
  
  // Clear stored selections after use.
  state.selections = [];
  state.result = "";
}

function createTextLayersInStoredSelections(data, point) {
  var state = _hostState.createTextLayersInStoredSelections;
  state.data = data;
  state.point = point;
  state.padding = data.padding || 0;
  state.result = "";
  
  // Selections are passed directly from React.
  if (data && data.selections) {
    state.selections = data.selections;
  } else {
    state.selections = [];
  }
  
  if (!documents.length) return "doc";
  var documentKey = getTypeRDocumentKey();
  var count = state.selections.length;
  if (!count || !data.texts || data.texts.length !== count) return "noSelection";
  for (var index = 0; index < count; index++) {
    var selection = state.selections[index];
    if (!selection || !selection.documentKey || selection.documentKey !== documentKey) return "wrongDocument";
    if (!data.texts[index]) return "noText";
    var dimensions = _calculateSelectionDimensions(selection, state.padding);
    if (!dimensions || !isFinite(dimensions.width) || !isFinite(dimensions.height) || dimensions.width <= 0 || dimensions.height <= 0) return "invalidSelection";
  }
  var doc = app.activeDocument;
  var previousHistory = doc.activeHistoryState;
  try {
    doc.suspendHistory("TyperTools Multiple Paste", "_createTextLayersInStoredSelections()");
  } catch (error) {
    state.result = "scriptError: " + error.message;
  }
  if (state.result) {
    try { doc.activeHistoryState = previousHistory; }
    catch (rollbackError) { return "rollbackFailed"; }
  }
  return state.result;
}

function openFile(path, autoClose) {
  try {
    var file = File(path);
    if (!file.exists) throw new Error("File not found");
    var previousId = _hostState.lastOpenedDocId;
    var newDoc = app.open(file);
    if (autoClose && previousId !== null && previousId !== newDoc.id) {
      for (var i = 0; i < app.documents.length; i++) {
        var doc = app.documents[i];
        if (doc.id === previousId) {
          try { doc.close(SaveOptions.SAVECHANGES); }
          catch (saveError) { app.activeDocument = doc; throw saveError; }
          break;
        }
      }
    }
    app.activeDocument = newDoc;
    _hostState.lastOpenedDocId = newDoc.id;
    return jamJSON.stringify({ ok: true, path: path, documentKey: getTypeRDocumentKey() });
  } catch (error) {
    return jamJSON.stringify({ ok: false, path: path, error: String(error.message || error) });
  }
}

// Context menu commands. Documents opened only to read or export are
// closed again. Edited pages stay open, with one undo step per page.
function _quickCopy(doc, data) {
  var folder = new Folder(data.folder);
  if (!folder.exists) throw new Error("folder");
  var base = doc.name.replace(/\.[^.]+$/, "").replace(/[\\\/:*?"<>|]/g, "_") || "TypeR";
  var ext = data.format;
  var options;
  if (ext === "jpg") {
    options = new JPEGSaveOptions();
    options.quality = data.quality;
  } else if (ext === "psd") {
    options = new PhotoshopSaveOptions();
    options.layers = true;
  } else if (ext === "png") options = new PNGSaveOptions();
  else throw new Error("format");
  var file = new File(folder.fsName + "/" + base + "." + ext);
  for (var n = 2; file.exists; n++) file = new File(folder.fsName + "/" + base + " (" + n + ")." + ext);
  doc.saveAs(file, options, true, Extension.LOWERCASE);
  return { count: 1 };
}

function _quickRun(data) {
  var doc = app.activeDocument;
  var tools = {
    docId: doc.id, id: _getActiveLayerId, read: function () { return jamText.getLayerText(); },
    write: function (params) { jamText.setLayerText(params, true); },
    isText: _layerIsTextLayer, point: _textLayerIsPointText, convert: _changeToPointText, toBox: _changeToBoxText,
    duplicate: _duplicateActiveLayer, remove: _deleteActiveLayer, move: _moveLayer, box: _currentLayerBox,
    rename: function (name) { doc.activeLayer.name = name; },
    select: _selectLayerById, selectAll: _selectLayersById, targets: _targetLayerEntries,
    neighbours: _textNeighbours, resolution: _getDocumentResolution, page: _getDocumentPixelSize,
    marks: _isPunctuationOnlyText, size: _displayedTextSize, withoutText: _withoutLettering,
    probe: _probeBubble, outline: _alignReadOutline, plan: _textResizePlan, resize: _resizeTextRebuild, centre: _recentreOnBox,
    selection: _liveSelectionBounds,
    clean: function (v) { _smartPaintCleanup({ currentSelection: true, fillRGB: { red: v, green: v, blue: v } }); }
  };
  var run = function () { return typeRQuickTools.run(tools, data); };
  if (data.kind === "scan") return _withTemporaryHistory("TypeR Read Bubbles", run, { discardRedo: true });
  if (data.kind === "copy") return _quickCopy(doc, data);
  if (data.kind === "read") {
    if (!_layerIsTextLayer()) throw new Error("layer");
    var source = jamText.getLayerText().layerText.textKey;
    var lines = jamJSON.parse(getRenderedTextLines()).text;
    return { docId: doc.id, layerId: _getActiveLayerId(), source: source, lines: lines || source };
  }
  var previous = doc.activeHistoryState;
  var result, failure;
  var prior = _hostState.suspendedRun;
  _hostState.suspendedRun = function () {
    try { result = run(); } catch (error) { failure = error; }
  };
  try {
    doc.suspendHistory("TypeR " + data.label, "_hostState.suspendedRun()");
    if (failure) throw failure;
    if (!result) throw new Error("action");
    return result;
  } catch (error) {
    doc.activeHistoryState = previous;
    throw error;
  } finally { _hostState.suspendedRun = prior; }
}

function quickTool(data) {
  var previous = null, doc = null, opened = false, keep = false, reply;
  try { previous = app.activeDocument; } catch (noDoc) {}
  var dialogs = app.displayDialogs;
  try {
    app.displayDialogs = DialogModes.NO;
    if (data.path) {
      var file = new File(data.path);
      if (!file.exists) throw new Error("file");
      for (var index = 0; index < app.documents.length; index++) {
        try {
          if (app.documents[index].fullName.fsName === file.fsName) {
            doc = app.documents[index];
            break;
          }
        } catch (unsaved) {}
      }
      if (!doc) {
        var before = _openDocumentIds();
        doc = app.open(file);
        opened = !_wasAlreadyOpen(doc, before);
      }
    } else if (data.id) {
      for (var i = 0; i < app.documents.length; i++) if (app.documents[i].id === data.id) doc = app.documents[i];
    } else doc = previous;
    if (!doc) throw new Error("doc");
    app.activeDocument = doc;
    var result = _quickRun(data);
    keep = data.kind === "sizes" && result && result.count;
    reply = jamJSON.stringify(result || { error: "action" });
  } catch (error) {
    reply = jamJSON.stringify({ error: String(error.message || error) });
  } finally {
    if (opened && !keep) {
      try { doc.close(SaveOptions.DONOTSAVECHANGES); } catch (closeError) {}
    }
    app.displayDialogs = dialogs;
    // Even comparing a closed Photoshop document can abort ExtendScript.
    if (previous) {
      try { app.activeDocument = previous; } catch (restoreError) {}
    }
  }
  return reply;
}

/* ================== Open in TypeR Studio ================== */

// The open documents: [{ id, name, path, saved, active }]. An unsaved
// document has no path.

function getStudioDocuments() {
  var list = [];
  var active = null;
  try { active = app.activeDocument; } catch (noDocument) {}
  for (var i = 0; i < app.documents.length; i++) {
    var doc = app.documents[i];
    var path = "";
    // Unsaved documents throw on fullName access
    try { path = doc.fullName.fsName; } catch (unsavedDocument) {}
    var saved = false;
    try { saved = doc.saved; } catch (savedError) {}
    list.push({ id: doc.id, name: doc.name, path: path, saved: saved, active: active !== null && doc.id === active.id });
  }
  return jamJSON.stringify(list);
}

// Saves documents before TypeR Studio opens them: { id } in place, { id,
// folder, name } as a new PSD in that folder (a free name: "name (2).psd" if
// taken), which the document is from then on. [{ id, path } or { id, error }]
function saveStudioDocuments(items) {
  var results = [];
  var previous = null;
  try { previous = app.activeDocument; } catch (noDocument) {}
  var dialogs = app.displayDialogs;
  app.displayDialogs = DialogModes.NO;
  try {
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var doc = null;
      for (var d = 0; d < app.documents.length; d++) {
        if (app.documents[d].id === item.id) { doc = app.documents[d]; break; }
      }
      if (!doc) { results.push({ id: item.id, error: "closed" }); continue; }
      try {
        app.activeDocument = doc;
        if (item.folder) {
          var base = String(item.name || "Untitled").replace(/[\\\/:*?"<>|]/g, "_");
          var file = new File(item.folder + "/" + base + ".psd");
          for (var copy = 2; file.exists; copy++) file = new File(item.folder + "/" + base + " (" + copy + ").psd");
          var options = new PhotoshopSaveOptions();
          options.layers = true;
          options.embedColorProfile = true;
          options.alphaChannels = true;
          doc.saveAs(file, options, false, Extension.LOWERCASE);
        } else {
          doc.save();
        }
        results.push({ id: item.id, path: doc.fullName.fsName });
      } catch (saveError) {
        results.push({ id: item.id, error: String(saveError.message || saveError) });
      }
    }
  } finally {
    app.displayDialogs = dialogs;
    if (previous) {
      try { app.activeDocument = previous; } catch (previousError) {}
    }
  }
  return jamJSON.stringify(results);
}

/**
 * Collect font data from every text layer of the active document.
 * Returns an array of {layerName, antiAlias, typeUnit, paragraphStyle, stroke, runs}.
 */
function _collectDocumentFontData(doc) {
  // Flat ActionManager iteration over layer indexes: no DOM tree walk and no
  // activeLayer switching (both are very slow on layer-heavy documents).
  // Groups (kind 7) and section bounders (kind 13) fail the kind === 3 check,
  // so recursion is unnecessary — the index space already covers nested layers.
  var results = [];
  var propId = charIDToTypeID("Prpr");
  var layerId = charIDToTypeID("Lyr ");
  var docId = charIDToTypeID("Dcmn");
  var ordinalId = charIDToTypeID("Ordn");
  var targetId = charIDToTypeID("Trgt");
  var nameId = charIDToTypeID("Nm  ");
  var layerKindId = stringIDToTypeID("layerKind");
  var layerCountId = stringIDToTypeID("numberOfLayers");
  var hasBackgroundId = stringIDToTypeID("hasBackgroundLayer");

  var getDocProperty = function (id) {
    var ref = new ActionReference();
    ref.putProperty(propId, id);
    ref.putEnumerated(docId, ordinalId, targetId);
    return executeActionGet(ref);
  };
  var getLayerProperty = function (id, index) {
    var ref = new ActionReference();
    ref.putProperty(propId, id);
    ref.putIndex(layerId, index);
    return executeActionGet(ref);
  };

  var layerCount = 0;
  try {
    layerCount = getDocProperty(layerCountId).getInteger(layerCountId);
  } catch (countError) {
    return results;
  }
  var hasBackground = false;
  try {
    hasBackground = getDocProperty(hasBackgroundId).getBoolean(hasBackgroundId);
  } catch (backgroundError) {}
  // numberOfLayers leaves the background out: index 0 is the background when
  // there is one, the other layers are 1..numberOfLayers either way
  var firstIndex = hasBackground ? 0 : 1;
  var lastIndex = layerCount;

  var saveMeaningfulIds = jamEngine.meaningfulIds;
  var saveParseFriendly = jamEngine.parseFriendly;
  jamEngine.meaningfulIds = true;
  jamEngine.parseFriendly = true;
  try {
    for (var i = firstIndex; i <= lastIndex; i++) {
      try {
        if (getLayerProperty(layerKindId, i).getInteger(layerKindId) !== 3) continue;
        var resultObj = jamEngine.jsonGet([
          { "property": { "<property>": "textKey" } },
          { "layer": { "<index>": i } },
        ]);
        if (!("textKey" in resultObj)) continue;
        var textParams = jamText.fromLayerTextObject(resultObj["textKey"]);
        if (!textParams || !textParams.layerText) continue;
        var layerText = textParams.layerText;
        var ranges = layerText.textStyleRange || [];
        var runs = [];
        for (var r = 0; r < ranges.length; r++) {
          if (ranges[r] && ranges[r].textStyle) runs.push(ranges[r].textStyle);
        }
        if (!runs.length) continue;
        var paragraphStyle = null;
        if (layerText.paragraphStyleRange && layerText.paragraphStyleRange[0]) {
          paragraphStyle = layerText.paragraphStyleRange[0].paragraphStyle || null;
        }
        var stroke = null;
        try {
          stroke = _getLayerStroke(i);
        } catch (strokeError) {}
        var layerName = "";
        try {
          layerName = getLayerProperty(nameId, i).getString(nameId);
        } catch (nameError) {}
        results.push({
          layerName: layerName,
          antiAlias: layerText.antiAlias || "antiAliasSmooth",
          typeUnit: textParams.typeUnit || "pixelsUnit",
          paragraphStyle: paragraphStyle,
          stroke: stroke,
          runs: runs,
        });
      } catch (layerError) {}
    }
  } finally {
    jamEngine.meaningfulIds = saveMeaningfulIds;
    jamEngine.parseFriendly = saveParseFriendly;
  }
  return results;
}

/**
 * FontScanR: open a .psd file, extract font/style data from all its text
 * layers, then close it (unless it was already open in Photoshop).
 * Called once per file so the panel can show per-file progress.
 */
function scanPsdFonts(path) {
  if (!path) return jamJSON.stringify({ error: "badPath" });
  var file = new File(path);
  if (!file.exists) return jamJSON.stringify({ error: "notFound", file: path });
  var doc = null;
  var wasOpen = false;
  for (var i = 0; i < app.documents.length; i++) {
    try {
      // Unsaved documents throw on fullName access
      if (app.documents[i].fullName && app.documents[i].fullName.fsName === file.fsName) {
        doc = app.documents[i];
        wasOpen = true;
        break;
      }
    } catch (fullNameError) {}
  }
  var previousDoc = null;
  try {
    previousDoc = app.activeDocument;
  } catch (noDocError) {}
  // Suppress missing-font / text-update prompts: they block the scan and every
  // dialog Photoshop prepares slows the open down
  var saveDialogs = app.displayDialogs;
  app.displayDialogs = DialogModes.NO;
  try {
    if (doc) {
      app.activeDocument = doc;
    } else {
      var openBefore = _openDocumentIds();
      doc = app.open(file);
      if (_wasAlreadyOpen(doc, openBefore)) wasOpen = true;
    }
    var layers = _collectDocumentFontData(doc);
    if (!wasOpen) {
      doc.close(SaveOptions.DONOTSAVECHANGES);
    }
    if (previousDoc && (!wasOpen || previousDoc !== doc)) {
      try {
        app.activeDocument = previousDoc;
      } catch (restoreError) {}
    }
    return jamJSON.stringify({ file: file.fsName, layers: layers });
  } catch (scanError) {
    if (doc && !wasOpen) {
      try {
        doc.close(SaveOptions.DONOTSAVECHANGES);
      } catch (closeError) {}
    }
    return jamJSON.stringify({ error: "scanFailed", file: path, message: scanError && scanError.message ? scanError.message : String(scanError) });
  } finally {
    app.displayDialogs = saveDialogs;
  }
}

/* ========================================================= */
/* ======================= smart paste ===================== */
/* ========================================================= */
// The CEP half of the smart paste. The engine (app_src/oneClick) runs in the
// panel; these calls only talk to Photoshop:
//   smartPasteCapture  - the selection's outline (work path, rolled back),
//                        its bounds, its channel histograms
//   smartPasteMeasure  - text lines rendered at 64 px (rolled back)
//   smartPasteCommit   - cleanup fills and text layers, one history state
//   getHistorySnapshot - history state ids, for the undo sync
// uxp-src/host/smartPaste.js is the UXP counterpart (it runs the engine).

var _SMART_CLEAN_LAYER = "TypeR Clean";
var _SMART_HISTORY_NAME = "TyperTools Smart Paste";

// The unit of a coordinate ("pixelsUnit" or "distanceUnit", points)
function _smartUnitOf(desc, key, units) {
  var type = desc.getUnitDoubleType(key);
  return type === units.distance || type === units.points ? "distanceUnit" : "pixelsUnit";
}

function _smartUnit(desc, key, units, unit) {
  return { _unit: unit || _smartUnitOf(desc, key, units), _value: desc.getUnitDoubleValue(key) };
}

// A path point's anchor and handles share their unit: it is read once, on
// the anchor (every type read is a crossing into Photoshop)
function _smartPathPoint(desc, units, unit) {
  return {
    horizontal: _smartUnit(desc, charID.Horizontal, units, unit),
    vertical: _smartUnit(desc, charID.Vertical, units, unit)
  };
}

// Above this many points, a work path is read without its handles
var _SMART_ANCHORS_ONLY_ABOVE = 512;

// The work path as the actionJSON UXP returns: pathContents > pathComponents
// > subpathListKey > points { anchor, forward, backward }. Every point costs
// several Action Manager calls, each a crossing into Photoshop: when
// anchorsOnlyAbove is given, a path denser than that (a spiky or noisy wand
// outline, already nearly a polyline at the 2 px tolerance) is read without
// its handles, a third of the calls.
function _smartReadPath(reference, maxPoints, anchorsOnlyAbove) {
  var descriptor = executeActionGet(reference);
  var contentsKey = stringIDToTypeID("pathContents");
  if (!descriptor.hasKey(contentsKey)) return null;
  var contents = descriptor.getObjectValue(contentsKey);
  var componentList = contents.getList(stringIDToTypeID("pathComponents"));
  // An atlas has thousands of handles. Resolve invariant Action Manager
  // ids once per path, rather than crossing into Photoshop for every axis.
  var units = { distance: charIDToTypeID("#Rlt"), points: charIDToTypeID("#Pnt") };
  var subpathsKey = stringIDToTypeID("subpathListKey");
  var pointsKey = stringIDToTypeID("points");
  var anchorKey = stringIDToTypeID("anchor");
  var forwardKey = stringIDToTypeID("forward");
  var backwardKey = stringIDToTypeID("backward");
  var closedKey = stringIDToTypeID("closedSubpath");
  var components = [];
  var total = 0;
  var c, s;
  var anchorsOnly = false;
  if (anchorsOnlyAbove > 0) {
    // The counts come before the points: the handles are decided on once
    var counted = 0;
    for (c = 0; c < componentList.count && !anchorsOnly; c++) {
      var countedList = componentList.getObjectValue(c).getList(subpathsKey);
      for (s = 0; s < countedList.count; s++) {
        counted += countedList.getObjectValue(s).getList(pointsKey).count;
        if (counted > anchorsOnlyAbove) { anchorsOnly = true; break; }
      }
    }
  }
  for (c = 0; c < componentList.count; c++) {
    var component = componentList.getObjectValue(c);
    var subList = component.getList(subpathsKey);
    var subpaths = [];
    for (s = 0; s < subList.count; s++) {
      var sub = subList.getObjectValue(s);
      var pointList = sub.getList(pointsKey);
      var points = [];
      total += pointList.count;
      if (total > maxPoints) throw new Error("pathBudget");
      for (var p = 0; p < pointList.count; p++) {
        var pointDesc = pointList.getObjectValue(p);
        var anchorDesc = pointDesc.getObjectValue(anchorKey);
        var unit = _smartUnitOf(anchorDesc, charID.Horizontal, units);
        var point = { anchor: _smartPathPoint(anchorDesc, units, unit) };
        if (!anchorsOnly) {
          if (pointDesc.hasKey(forwardKey)) point.forward = _smartPathPoint(pointDesc.getObjectValue(forwardKey), units, unit);
          if (pointDesc.hasKey(backwardKey)) point.backward = _smartPathPoint(pointDesc.getObjectValue(backwardKey), units, unit);
        }
        points.push(point);
      }
      subpaths.push({ closedSubpath: sub.hasKey(closedKey) && sub.getBoolean(closedKey), points: points });
    }
    components.push({ subpathListKey: subpaths });
  }
  return { pathContents: { pathComponents: components } };
}

function _smartReadWorkPath() {
  var reference = new ActionReference();
  // 'WrPt' (not charID.WorkPath, 'WrkP') is the work path a get accepts
  reference.putProperty(charID.Path, charIDToTypeID("WrPt"));
  return _smartReadPath(reference, 4096, _SMART_ANCHORS_ONLY_ABOVE);
}

// Reduce a vector atlas here, before crossing the CEP bridge. Sending all
// Bezier points costs far more than the few bounds the layout engine needs.
function _smartAtlasMetrics(path, count) {
  if (!(count >= 1 && count <= 24 && count === Math.floor(count))) return null;
  var page = _getDocumentPixelSize();
  var resolution = _getDocumentResolution();
  var cx = page.width / 2;
  var cy = page.height / 2;
  var rows = [];
  var i, c, s, p, k;
  for (i = 0; i < count; i++) rows.push({ left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity });
  var components = path && path.pathContents && path.pathContents.pathComponents;
  if (!components) return null;
  var keys = ["anchor", "forward", "backward"];
  for (c = 0; c < components.length; c++) {
    var subs = components[c].subpathListKey || [];
    for (s = 0; s < subs.length; s++) {
      var points = subs[s].points || [];
      var left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
      for (p = 0; p < points.length; p++) {
        for (k = 0; k < keys.length; k++) {
          var point = points[p][keys[k]];
          if (!point || !point.horizontal || !point.vertical) continue;
          // (one test a statement: see smartPasteCapture)
          if (point.horizontal._unit !== "pixelsUnit" && point.horizontal._unit !== "distanceUnit") return null;
          if (point.vertical._unit !== "pixelsUnit" && point.vertical._unit !== "distanceUnit") return null;
          var x = point.horizontal._unit === "distanceUnit" ? (point.horizontal._value * resolution) / 72 : point.horizontal._value;
          var y = point.vertical._unit === "distanceUnit" ? (point.vertical._value * resolution) / 72 : point.vertical._value;
          if (!isFinite(x) || !isFinite(y)) return null;
          left = Math.min(left, x); right = Math.max(right, x);
          top = Math.min(top, y); bottom = Math.max(bottom, y);
        }
      }
      if (!isFinite(left)) continue;
      var row = Math.floor(((top + bottom) / 2 - cy + 128) / 256);
      if (row < 0 || row >= count || top < cy + row * 256 - 128 || bottom > cy + row * 256 + 128) return null;
      rows[row].left = Math.min(rows[row].left, left);
      rows[row].right = Math.max(rows[row].right, right);
      rows[row].top = Math.min(rows[row].top, top);
      rows[row].bottom = Math.max(rows[row].bottom, bottom);
    }
  }
  for (i = 0; i < rows.length; i++) {
    var bounds = rows[i];
    if (!(bounds.right > bounds.left && bounds.bottom > bounds.top)) return null;
    rows[i] = { left: (bounds.left - cx - 1) / 64, right: (bounds.right - cx + 1) / 64,
      top: (bounds.top - (cy + i * 256) - 1) / 64, bottom: (bounds.bottom - (cy + i * 256) + 1) / 64 };
  }
  return rows;
}

// Document component channels already describe the visible composite, even
// when the active layer is empty or translucent. Avoid stamping the whole
// page just to read the same histograms.
function _smartReadChannelHistograms() {
  var out = [];
  var channels = app.activeDocument.componentChannels;
  for (var i = 0; i < channels.length && i < 3; i++) out.push(channels[i].histogram);
  return out;
}

function _smartSelectionHistograms() {
  try {
    return _smartReadChannelHistograms();
  } catch (readError) {}
  // Preserve the older-host fallback if a composite is not readable yet.
  try {
    var stamp = new ActionDescriptor();
    stamp.putBoolean(charIDToTypeID("Dplc"), true);
    executeAction(charIDToTypeID("MrgV"), stamp, DialogModes.NO);
    return _smartReadChannelHistograms();
  } catch (histogramError) {
    return [];
  }
}

function smartPasteCapture(data) {
  if (!app.documents.length) return jamJSON.stringify({ error: "doc" });
  if (data && data.trigger && data.trigger.documentKey && data.trigger.documentKey !== getTypeRDocumentKey()) return jamJSON.stringify({ error: "doc" });
  var selection = _getCurrentSelectionBounds();
  if (!selection || selection.width < 8 || selection.height < 8) return jamJSON.stringify({ error: "noSelection" });
  var doc = app.activeDocument;
  var size = _getDocumentPixelSize();
  var result = {
    documentId: doc.id,
    width: size.width,
    height: size.height,
    resolution: _getDocumentResolution(),
    selectionBounds: { left: selection.left, top: selection.top, right: selection.right, bottom: selection.bottom },
    histograms: [],
    rawPath: null,
    activeTextSize: null,
    activeTextUnit: null
  };
  if (data && data.keepSize) {
    try {
      if (_layerIsTextLayer()) {
        result.activeTextSize = _getTextLayerSize();
        result.activeTextUnit = _getTextLayerUnit();
      }
    } catch (sizeError) {}
  }
  var needsPath = !data || !data.trigger || data.trigger.source !== "rectangle";
  // A click whose selection leaks into the page: its page-wide outline is not
  // read. The panel asks again with the polygon of a disc around the click
  // (data.local), and gets the outline of the selection inside it.
  var local = data && data.local && data.local.length >= 3 ? data.local : null;
  var trigger = data && data.trigger;
  // One test a statement. ExtendScript gives && and || the same precedence
  // and reads them left to right, and the build prints "a || (b && c)"
  // without its parentheses: "true || false && false" is false there
  // (scripts/testHostPrecedence.js).
  var clicked = false;
  if (trigger && trigger.source === "wand") clicked = typeof trigger.x === "number";
  if (trigger && trigger.source === "manual" && trigger.lastSource === "wand") clicked = !!trigger.lastClick;
  if (!local && needsPath && clicked && _smartPageLeak(selection, size.width, size.height)) {
    result.leak = true;
    return jamJSON.stringify(result);
  }
  var read = _withTemporaryHistory("TypeR Read Bubble", function () {
    if (local) _smartIntersectPolygon(local);
    // Histograms first: making the work path consumes the selection
    var histograms = _smartSelectionHistograms();
    var path = null;
    if (needsPath) {
      _makeWorkPathFromSelection(2.0);
      path = _smartReadWorkPath();
    }
    return { path: path, histograms: histograms };
  }, { discardRedo: true });
  if (!read || read.error) return jamJSON.stringify({ error: "shape" });
  if (needsPath && !read.path) return jamJSON.stringify({ error: "shape" });
  result.rawPath = read.path;
  result.histograms = read.histograms || [];
  return jamJSON.stringify(result);
}

function _smartCreateMeasureGroup() {
  var reference = new ActionReference();
  reference.putClass(stringIDToTypeID("layerSection"));
  var descriptor = new ActionDescriptor();
  descriptor.putReference(charID.Null, reference);
  var using = new ActionDescriptor();
  using.putUnitDouble(stringIDToTypeID("opacity"), stringIDToTypeID("percentUnit"), 0);
  descriptor.putObject(stringIDToTypeID("using"), stringIDToTypeID("layerSection"), using);
  executeAction(charID.Make, descriptor, DialogModes.NO);
  var group = app.activeDocument.activeLayer;
  // Opacity is honoured during make on PS 2019 (visible:false is ignored),
  // so temporary text is invisible without a second hide command.
  if (group.opacity !== 0) group.visible = false;
  return group;
}

// Stream atlas row bounds directly from the ActionDescriptor without allocating
// tens of thousands of intermediate JS anchor/forward/backward point objects.
function _smartReadAtlasMetrics(reference, count, maxPoints, page, resolution) {
  if (!(count >= 1 && count <= 24 && count === Math.floor(count))) return null;
  var descriptor = executeActionGet(reference);
  var contentsKey = stringIDToTypeID("pathContents");
  if (!descriptor.hasKey(contentsKey)) return null;
  var contents = descriptor.getObjectValue(contentsKey);
  var componentList = contents.getList(stringIDToTypeID("pathComponents"));
  var units = { distance: charIDToTypeID("#Rlt"), points: charIDToTypeID("#Pnt") };
  var subpathsKey = stringIDToTypeID("subpathListKey");
  var pointsKey = stringIDToTypeID("points");
  var anchorKey = stringIDToTypeID("anchor");
  var forwardKey = stringIDToTypeID("forward");
  var backwardKey = stringIDToTypeID("backward");
  var horizKey = charID.Horizontal;
  var vertKey = charID.Vertical;
  var docSize = page || _getDocumentPixelSize();
  var res = resolution > 0 ? resolution : _getDocumentResolution();
  var cx = docSize.width / 2;
  var cy = docSize.height / 2;
  var distScale = res / 72;
  var rows = [];
  var i, c, s, p;
  for (i = 0; i < count; i++) rows.push({ left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity });
  var total = 0;
  var pathScale = null;
  for (c = 0; c < componentList.count; c++) {
    var subList = componentList.getObjectValue(c).getList(subpathsKey);
    for (s = 0; s < subList.count; s++) {
      var pointList = subList.getObjectValue(s).getList(pointsKey);
      total += pointList.count;
      if (total > maxPoints) throw new Error("pathBudget");
      var left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
      for (p = 0; p < pointList.count; p++) {
        var pointDesc = pointList.getObjectValue(p);
        var anchorDesc = pointDesc.getObjectValue(anchorKey);
        if (pathScale === null) {
          var unit = _smartUnitOf(anchorDesc, horizKey, units);
          if (unit !== "pixelsUnit" && unit !== "distanceUnit") return null;
          pathScale = unit === "distanceUnit" ? distScale : 1;
        }
        var ax = anchorDesc.getUnitDoubleValue(horizKey) * pathScale;
        var ay = anchorDesc.getUnitDoubleValue(vertKey) * pathScale;
        if (!isFinite(ax) || !isFinite(ay)) return null;
        if (ax < left) left = ax;
        if (ax > right) right = ax;
        if (ay < top) top = ay;
        if (ay > bottom) bottom = ay;
        if (pointDesc.hasKey(forwardKey)) {
          var fDesc = pointDesc.getObjectValue(forwardKey);
          var fx = fDesc.getUnitDoubleValue(horizKey) * pathScale;
          var fy = fDesc.getUnitDoubleValue(vertKey) * pathScale;
          if (!isFinite(fx) || !isFinite(fy)) return null;
          if (fx < left) left = fx;
          if (fx > right) right = fx;
          if (fy < top) top = fy;
          if (fy > bottom) bottom = fy;
        }
        if (pointDesc.hasKey(backwardKey)) {
          var bDesc = pointDesc.getObjectValue(backwardKey);
          var bx = bDesc.getUnitDoubleValue(horizKey) * pathScale;
          var by = bDesc.getUnitDoubleValue(vertKey) * pathScale;
          if (!isFinite(bx) || !isFinite(by)) return null;
          if (bx < left) left = bx;
          if (bx > right) right = bx;
          if (by < top) top = by;
          if (by > bottom) bottom = by;
        }
      }
      if (!isFinite(left)) continue;
      var row = Math.floor(((top + bottom) / 2 - cy + 128) / 256);
      if (row < 0 || row >= count || top < cy + row * 256 - 128 || bottom > cy + row * 256 + 128) return null;
      if (left < rows[row].left) rows[row].left = left;
      if (right > rows[row].right) rows[row].right = right;
      if (top < rows[row].top) rows[row].top = top;
      if (bottom > rows[row].bottom) rows[row].bottom = bottom;
    }
  }
  for (i = 0; i < rows.length; i++) {
    var bounds = rows[i];
    if (!(bounds.right > bounds.left && bounds.bottom > bounds.top)) return null;
    rows[i] = {
      left: (bounds.left - cx - 1) / 64,
      right: (bounds.right - cx + 1) / 64,
      top: (bounds.top - (cy + i * 256) - 1) / 64,
      bottom: (bounds.bottom - (cy + i * 256) + 1) / 64
    };
  }
  return rows;
}

function smartPasteMeasure(data) {
  if (!app.documents.length) return jamJSON.stringify({ error: "doc" });
  var requests = (data && data.requests) || [];
  if (!requests.length) return jamJSON.stringify([]);
  var page = _getDocumentPixelSize();
  var resolution = _getDocumentResolution();
  var measured = _withTemporaryHistory("TypeR text measurement", function () {
    var replies = [];
    var staging = false;
    var group = _smartCreateMeasureGroup();
    try {
      // Make every test layer inside an already invisible group.
      for (var i = 0; i < requests.length; i++) {
        var request = requests[i];
        var params = request.params;
        // The panel compares what an atlas and a single line cost here
        var started = new Date().getTime();
        var using = jamText.toLayerTextObject(params);
        if (!staging) {
          executeAction(charID.Make, jamEngine.jsonToActionDescriptor({
            target: ["<reference>", [["textLayer", ["<class>", null]]]],
            using: using
          }), DialogModes.NO);
          staging = true;
        } else {
          // We own the staging layer: avoid setLayerText's full textKey
          // read/JSON conversion before every candidate's update.
          executeAction(charID.Set, jamEngine.jsonToActionDescriptor({
            target: ["<reference>", [["layer", ["<enumerated>", ["ordinal", "targetEnum"]]]]],
            to: using
          }), DialogModes.NO);
        }
        if (request.kind === "atlas") {
          try {
            executeAction(charID.Make, jamEngine.jsonToActionDescriptor({
              target: ["<reference>", [["contentLayer", ["<class>", null]]]],
              using: ["<reference>", [["textLayer", ["<enumerated>", ["ordinal", "targetEnum"]]]]]
            }), DialogModes.NO);
            var reference = new ActionReference();
            reference.putEnumerated(charID.Path, charID.Path, stringIDToTypeID("vectorMask"));
            var metrics = typeof _smartReadAtlasMetrics === "function"
              ? _smartReadAtlasMetrics(reference, request.count, 65536, page, resolution)
              : _smartAtlasMetrics(_smartReadPath(reference, 65536), request.count);
            replies.push({ metrics: metrics, ms: new Date().getTime() - started });
          } catch (atlasError) {
            // The engine retries unsupported fonts/conversions individually.
            replies.push(null);
          }
          var measuredLayer = app.activeDocument.activeLayer;
          if (measuredLayer.parent !== group) throw new Error("measureLayer");
          // The final group removal below also deletes its last atlas.
          // Only switch back to the group when another request follows.
          if (i + 1 < requests.length) {
            measuredLayer.remove();
            app.activeDocument.activeLayer = group;
          }
          staging = false;
        } else {
          var box = _currentLayerBox();
          replies.push(box ? { bounds: { left: box.left, top: box.top, right: box.right, bottom: box.bottom }, ms: new Date().getTime() - started } : null);
        }
      }
      return { replies: replies };
    } finally {
      // Remove our objects before history refresh, including the selected
      // vector path; rollback still restores the user's selection/history.
      group.remove();
    }
  }, { discardRedo: true });
  if (!measured || measured.error || !measured.replies) return jamJSON.stringify({ error: "measure" });
  return jamJSON.stringify(measured.replies);
}

// The selection spans the page: the wand leaked out of the bubble (the rule
// of isPageLeak, app_src/oneClick/openBubble.js)
function _smartPageLeak(bounds, width, height) {
  if (!bounds || !(width > 0) || !(height > 0)) return false;
  var sw = bounds.right - bounds.left;
  var sh = bounds.bottom - bounds.top;
  if (sw >= width * 0.94 && sh >= Math.min(width * 0.7, height * 0.6)) return true;
  return sh >= height * 0.96 && sw >= width * 0.6;
}

function _smartPolygonShape(polygon) {
  var shape = new ActionDescriptor();
  var points = new ActionList();
  for (var i = 0; i < polygon.length; i++) {
    var point = new ActionDescriptor();
    point.putUnitDouble(charID.Horizontal, charID.PixelUnit, polygon[i][0]);
    point.putUnitDouble(charID.Vertical, charID.PixelUnit, polygon[i][1]);
    points.putObject(charIDToTypeID("Pnt "), point);
  }
  shape.putList(charIDToTypeID("Pts "), points);
  return shape;
}

function _smartIntersectPolygon(polygon) {
  var desc = new ActionDescriptor();
  var reference = new ActionReference();
  reference.putProperty(charID.Channel, charID.FrameSelect);
  desc.putReference(charID.Null, reference);
  desc.putObject(charID.To, charIDToTypeID("Plgn"), _smartPolygonShape(polygon));
  executeAction(stringIDToTypeID("intersectWith"), desc, DialogModes.NO);
}

function _smartSelectPolygon(polygon) {
  var desc = new ActionDescriptor();
  var reference = new ActionReference();
  reference.putProperty(charID.Channel, charID.FrameSelect);
  desc.putReference(charID.Null, reference);
  desc.putObject(charID.To, charIDToTypeID("Plgn"), _smartPolygonShape(polygon));
  executeAction(charIDToTypeID("setd"), desc, DialogModes.NO);
}

// The document's "TypeR Clean" layer, created above the topmost pixel layer
// (under every text layer) the first time. Returns its layer ID.
function _smartCleanLayer() {
  var existing = _findCleanLayerInfo();
  if (existing && existing.id !== null) {
    _selectLayerById(existing.id);
    return existing.id;
  }
  var doc = app.activeDocument;
  var layers = doc.layers;
  var anchor = null;
  for (var i = 0; i < layers.length; i++) {
    var layer = layers[i];
    if (layer.typename !== "ArtLayer") continue;
    if (layer.name === _SMART_CLEAN_LAYER && layer.kind === LayerKind.NORMAL) {
      doc.activeLayer = layer;
      return _getActiveLayerId();
    }
    if (!anchor && layer.kind !== LayerKind.TEXT) anchor = layer;
  }
  if (anchor) doc.activeLayer = anchor;
  var created = doc.artLayers.add();
  created.name = _SMART_CLEAN_LAYER;
  return _getActiveLayerId();
}

function _smartPaintCleanup(plan, cachedCleanId) {
  var cleanId = cachedCleanId || null;
  if (cleanId !== null) {
    _selectLayerById(cleanId);
  } else {
    cleanId = _smartCleanLayer();
  }
  if (!plan.currentSelection) _smartSelectPolygon(plan.cleanupPolygon);
  if (plan.cleanupInset > 0) _modifySelectionBounds(-plan.cleanupInset);
  var rgb = plan.fillRGB || { red: 255, green: 255, blue: 255 };
  var colorDesc = new ActionDescriptor();
  colorDesc.putDouble(charIDToTypeID("Rd  "), rgb.red);
  colorDesc.putDouble(charIDToTypeID("Grn "), rgb.green);
  colorDesc.putDouble(charIDToTypeID("Bl  "), rgb.blue);
  var fillDesc = new ActionDescriptor();
  fillDesc.putEnumerated(charIDToTypeID("Usng"), charIDToTypeID("FlCn"), charIDToTypeID("Clr "));
  fillDesc.putObject(charIDToTypeID("Clr "), charIDToTypeID("RGBC"), colorDesc);
  fillDesc.putUnitDouble(charIDToTypeID("Opct"), charIDToTypeID("#Prc"), 100);
  fillDesc.putEnumerated(charIDToTypeID("Md  "), charIDToTypeID("BlnM"), charIDToTypeID("Nrml"));
  executeAction(charIDToTypeID("Fl  "), fillDesc, DialogModes.NO);
  _deselect();
  return cleanId;
}

function _smartMakeText(params) {
  try {
    jamEngine.jsonPlay("make", {
      target: ["<reference>", [["textLayer", ["<class>", null]]]],
      using: jamText.toLayerTextObject(params)
    }, undefined, true);
  } catch (makeError) {
    // Older hosts reject directionType/textComposerEngine in a make: strip
    // them, retry, then set the direction on the new layer
    var ranges = params.layerText.paragraphStyleRange || [];
    var direction = null;
    for (var i = 0; i < ranges.length; i++) {
      if (!ranges[i].paragraphStyle) continue;
      if (ranges[i].paragraphStyle.directionType) {
        direction = ranges[i].paragraphStyle.directionType === "dirRightToLeft" ? "rtl" : "ltr";
      }
      delete ranges[i].paragraphStyle.directionType;
      delete ranges[i].paragraphStyle.textComposerEngine;
    }
    jamEngine.jsonPlay("make", {
      target: ["<reference>", [["textLayer", ["<class>", null]]]],
      using: jamText.toLayerTextObject(params)
    }, undefined, true);
    _applyTextDirection(direction);
  }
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

// The move that puts the centre of the ink box on the target, or null when it
// is already there (Photoshop's bounds are whole pixels: half a pixel off is
// the closest they tell)
function _smartSettleOffset(ink, target) {
  if (!ink || !target) return null;
  var dx = target.x - (ink.left + ink.right) / 2;
  var dy = target.y - (ink.top + ink.bottom) / 2;
  if (!isFinite(dx) || !isFinite(dy)) return null;
  if (Math.abs(dx) <= 0.5 && Math.abs(dy) <= 0.5) return null;
  return { dx: dx, dy: dy };
}

// Photoshop's ink can sit a pixel off the measured one: the centre of its box
// goes on the bubble's centre, where the engine laid the text out and where
// Align puts it (text.target)
function _smartSettleInk(session, knownInk) {
  var offset = _smartSettleOffset(knownInk || _currentLayerBox(), session.text.target);
  if (offset) _moveLayer(offset.dx, offset.dy);
}

function _smartPlaceText(session, pointText, skipCleanCheck) {
  var params = session.text.params;
  _smartMakeText(params);
  _raiseNewTextLayer(skipCleanCheck);
  var ranges = params.layerText.textStyleRange;
  if (ranges && ranges[0]) _applyMiddleEast(ranges[0].textStyle);
  // A point text set to point again (what Align does) moves its ink by a few
  // pixels the first time only: done here, before the ink is settled, Align
  // finds the text where it puts it
  var ink = null;
  if (!pointText) {
    ink = _smartConvertToParagraph({
      sizePx: session.text.size,
      vertical: params.layerText.orientation === "vertical",
      skipRestoreMove: true
    });
  } else {
    _changeToPointText();
  }
  _smartSettleInk(session, ink);
  if (session.text.stroke) _setLayerStroke(session.text.stroke);
  return _getActiveLayerId();
}

function _smartPasteCommitRun() {
  var state = _hostState.smartCommit;
  var sessions = state.data.sessions || [];
  var cachedCleanId = null;
  try {
    for (var i = 0; i < sessions.length; i++) {
      var plan = sessions[i].plan;
      var cleaned = false;
      if (plan.autoClean && plan.cleanupPolygon) {
        // Back on the user's layer afterwards when it sits above the clean
        // layer: it decides the text's folder. Below it, the clean layer stays
        // active, so the text is made above the fill whatever the stack.
        var activeId = _safeActiveLayerId();
        cachedCleanId = _smartPaintCleanup(plan, cachedCleanId);
        cleaned = true;
        if (activeId !== null && activeId !== cachedCleanId && _layerStackIndex(activeId) > _layerStackIndex(cachedCleanId)) {
          _selectLayerById(activeId);
        }
      }
      if (!cleaned) {
        try { _deselect(); } catch (deselectError) {}
      }
      // Each text has its own type; a request without one has the setting
      var id = _smartPlaceText(sessions[i], sessions[i].pointText === undefined ? !!state.data.pointText : !!sessions[i].pointText, cleaned);
      state.layerIds.push(id);
    }
  } catch (runError) {
    state.error = String(runError && runError.message ? runError.message : runError);
  }
}

// A history state's id (falls back on index and name on hosts without ids)
function _smartHistoryKey(descriptor) {
  var idKey = stringIDToTypeID("ID");
  if (descriptor.hasKey(idKey)) return descriptor.getInteger(idKey);
  var nameKey = charIDToTypeID("Nm  ");
  var name = descriptor.hasKey(nameKey) ? descriptor.getString(nameKey) : "";
  return "i" + descriptor.getInteger(stringIDToTypeID("itemIndex")) + ":" + name;
}

function _smartCurrentHistoryKey() {
  var reference = new ActionReference();
  reference.putEnumerated(stringIDToTypeID("historyState"), charID.Ordinal, charID.Target);
  return _smartHistoryKey(executeActionGet(reference));
}

function smartPasteCommit(data) {
  if (!app.documents.length) return jamJSON.stringify({ error: "doc" });
  var doc = app.activeDocument;
  if (!data || String(doc.id) !== String(data.documentId)) return jamJSON.stringify({ error: "doc" });
  var before = null;
  try { before = _smartCurrentHistoryKey(); } catch (beforeError) {}
  var count = doc.historyStates.length;
  _hostState.smartCommit = { data: data, layerIds: [], error: null };
  try {
    doc.suspendHistory(_SMART_HISTORY_NAME, "_smartPasteCommitRun()");
  } catch (suspendError) {
    _hostState.smartCommit.error = String(suspendError);
  }
  var state = _hostState.smartCommit;
  _hostState.smartCommit = null;
  if (state.error) {
    // Undo whatever the failed run left, then let the panel fall back
    try {
      var states = doc.historyStates;
      // A full history does not grow, it drops its oldest state: the current
      // state tells whether the run left one
      var added = states.length > count;
      if (!added && before !== null) {
        added = String(_smartCurrentHistoryKey()) !== String(before);
      }
      if (added && states[states.length - 1].name === _SMART_HISTORY_NAME) {
        doc.activeHistoryState = states[states.length - 2];
      }
    } catch (rollbackError) {}
    return jamJSON.stringify({ error: "commit", message: state.error });
  }
  var after = null;
  var countAfter = null;
  try { after = _smartCurrentHistoryKey(); } catch (afterError) {}
  try { countAfter = doc.historyStates.length; } catch (countError) {}
  return jamJSON.stringify({ layerIds: state.layerIds, history: { documentId: doc.id, before: before, after: after, count: countAfter } });
}

function _smartHistoryKeyAt(index, historyStateKey, idKey, nameKey, itemIndexKey) {
  var reference = new ActionReference();
  reference.putIndex(historyStateKey, index);
  var desc = executeActionGet(reference);
  if (desc.hasKey(idKey)) return desc.getInteger(idKey);
  var name = desc.hasKey(nameKey) ? desc.getString(nameKey) : "";
  return "i" + desc.getInteger(itemIndexKey) + ":" + name;
}

function _arrayContainsValue(arr, value) {
  for (var i = arr.length - 1; i >= 0; i--) {
    if (arr[i] === value) return true;
  }
  return false;
}

function _arrayLastIndexOf(arr, value) {
  for (var i = arr.length - 1; i >= 0; i--) {
    if (arr[i] === value) return i;
  }
  return -1;
}

function _readHistoryDelta(count, current, prev, historyStateKey, idKey, nameKey, itemIndexKey) {
  if (!prev || !prev.states || count <= 0) return null;
  var prevStates = prev.states;
  if (prev.current === current && prev.count === count) return prevStates;
  if (count === prevStates.length) {
    var lastId = _smartHistoryKeyAt(count, historyStateKey, idKey, nameKey, itemIndexKey);
    if (lastId === prevStates[count - 1] && _arrayContainsValue(prevStates, current)) {
      return prevStates;
    }
  }
  var maxProbe = count < 6 ? count : 6;
  var tail = [];
  for (var offset = 0; offset < maxProbe; offset++) {
    var oneBased = count - offset;
    var idx = oneBased - 1;
    var key = _smartHistoryKeyAt(oneBased, historyStateKey, idKey, nameKey, itemIndexKey);
    if (typeof key === "number") {
      if (idx < prevStates.length && prevStates[idx] === key) {
        tail.reverse();
        var merged = prevStates.slice(0, idx + 1).concat(tail);
        if (merged.length === count && _arrayContainsValue(merged, current)) return merged;
        return null;
      }
      var prevIdx = _arrayLastIndexOf(prevStates, key);
      if (prevIdx >= 0) {
        var shift = prevIdx - idx;
        if (shift > 0 && count === prevStates.length && shift < prevStates.length) {
          var firstKey = _smartHistoryKeyAt(1, historyStateKey, idKey, nameKey, itemIndexKey);
          if (firstKey === prevStates[shift]) {
            tail.reverse();
            var shifted = prevStates.slice(shift, prevIdx + 1).concat(tail);
            if (shifted.length === count && _arrayContainsValue(shifted, current)) return shifted;
          }
        }
        return null;
      }
    }
    tail.push(key);
  }
  return null;
}

// data.known = { documentId, current, count }: the panel's last reading. The
// same current state and count mean the same list (a new action after an
// undo changes the current state), so the states are not read again. When the
// history moved by a few states or on undo/redo, a delta read avoids scanning
// all 50-500 history states on every paste.
function getHistorySnapshot(data) {
  if (!app.documents.length) return jamJSON.stringify(null);
  try {
    var doc = app.activeDocument;
    var docId = doc.id;
    var count = doc.historyStates.length;
    var current = _smartCurrentHistoryKey();
    var known = data && data.known;
    if (known && String(known.documentId) === String(docId) && known.count === count && known.current === current) {
      return jamJSON.stringify({ documentId: docId, current: current, count: count, unchanged: true });
    }
    var historyStateKey = stringIDToTypeID("historyState");
    var idKey = stringIDToTypeID("ID");
    var nameKey = charIDToTypeID("Nm  ");
    var itemIndexKey = stringIDToTypeID("itemIndex");
    var prev = _hostState.lastHistorySnapshot && String(_hostState.lastHistorySnapshot.documentId) === String(docId)
      ? _hostState.lastHistorySnapshot
      : null;
    var states = _readHistoryDelta(count, current, prev, historyStateKey, idKey, nameKey, itemIndexKey);
    if (!states) {
      states = [];
      for (var i = 1; i <= count; i++) {
        states.push(_smartHistoryKeyAt(i, historyStateKey, idKey, nameKey, itemIndexKey));
      }
    }
    _hostState.lastHistorySnapshot = { documentId: docId, current: current, count: count, states: states };
    return jamJSON.stringify({ documentId: docId, current: current, count: count, states: states });
  } catch (snapshotError) {
    return jamJSON.stringify(null);
  }
}

// Go back to a history state (a paste the user wants redone in two chambers)
function restoreHistoryState(data) {
  if (!app.documents.length) return jamJSON.stringify({ error: "doc" });
  var doc = app.activeDocument;
  if (!data || String(doc.id) !== String(data.documentId)) return jamJSON.stringify({ error: "doc" });
  try {
    var count = doc.historyStates.length;
    var historyStateKey = stringIDToTypeID("historyState");
    var wanted = String(data.state);
    for (var i = count; i >= 1; i--) {
      var reference = new ActionReference();
      reference.putIndex(historyStateKey, i);
      if (String(_smartHistoryKey(executeActionGet(reference))) === wanted) {
        doc.activeHistoryState = doc.historyStates[i - 1];
        return jamJSON.stringify({ ok: true });
      }
    }
  } catch (restoreError) {
    return jamJSON.stringify({ error: "history" });
  }
  return jamJSON.stringify({ error: "history" });
}

// Select again what a stored multi-bubble selection remembers: the Magic
// Wand click (with its options) or the rectangle
function replaySelectionTrigger(trigger) {
  if (!app.documents.length) return jamJSON.stringify({ error: "doc" });
  if (!trigger) return jamJSON.stringify({ error: "trigger" });
  if (trigger.documentKey && trigger.documentKey !== getTypeRDocumentKey()) return jamJSON.stringify({ error: "doc" });
  try {
    var desc = new ActionDescriptor();
    var reference = new ActionReference();
    reference.putProperty(charID.Channel, charID.FrameSelect);
    desc.putReference(charID.Null, reference);
    if (trigger.source === "wand") {
      var scale = trigger.unit === "distanceUnit" ? _getDocumentResolution() / 72 : 1;
      var point = new ActionDescriptor();
      point.putUnitDouble(charID.Horizontal, charID.PixelUnit, trigger.x * scale);
      point.putUnitDouble(charID.Vertical, charID.PixelUnit, trigger.y * scale);
      desc.putObject(charID.To, charIDToTypeID("Pnt "), point);
      var options = trigger.options || {};
      desc.putInteger(charIDToTypeID("Tlrn"), typeof options.tolerance === "number" ? options.tolerance : 32);
      desc.putBoolean(charIDToTypeID("AntA"), options.antiAlias !== false);
      if (options.contiguous === false) desc.putBoolean(charIDToTypeID("Cntg"), false);
      if (options.merged === true) desc.putBoolean(stringIDToTypeID("merged"), true);
    } else if (trigger.source === "rectangle" && typeof trigger.left === "number") {
      var rect = new ActionDescriptor();
      rect.putUnitDouble(charIDToTypeID("Top "), charID.PixelUnit, trigger.top);
      rect.putUnitDouble(charIDToTypeID("Left"), charID.PixelUnit, trigger.left);
      rect.putUnitDouble(charIDToTypeID("Btom"), charID.PixelUnit, trigger.bottom);
      rect.putUnitDouble(charIDToTypeID("Rght"), charID.PixelUnit, trigger.right);
      desc.putObject(charID.To, charIDToTypeID("Rctn"), rect);
    } else {
      return jamJSON.stringify({ error: "trigger" });
    }
    executeAction(charIDToTypeID("setd"), desc, DialogModes.NO);
    return jamJSON.stringify({ ok: true });
  } catch (replayError) {
    return jamJSON.stringify({ error: "replay" });
  }
}

// Paste on click needs the Magic Wand's "Sample All Layers": without it a click
// reads the active layer, often the text just pasted, instead of the page.
// Turns it on and answers whether it was off. WndS is the option's key.
function ensureWandSampleAll() {
  try {
    var cappId = charIDToTypeID("capp");
    var toolProp = stringIDToTypeID("tool");
    var toolRef = new ActionReference();
    toolRef.putProperty(charID.Property, toolProp);
    toolRef.putEnumerated(cappId, charID.Ordinal, charID.Target);
    var toolDesc = executeActionGet(toolRef);
    if (typeIDToStringID(toolDesc.getEnumerationType(toolProp)) !== "magicWandTool") return jamJSON.stringify({ wasOff: false });
    var sampleAll = charIDToTypeID("WndS");
    var optsProp = stringIDToTypeID("currentToolOptions");
    var optsRef = new ActionReference();
    optsRef.putProperty(charID.Property, optsProp);
    optsRef.putEnumerated(cappId, charID.Ordinal, charID.Target);
    var current = executeActionGet(optsRef).getObjectValue(optsProp);
    if (!current.hasKey(sampleAll) || current.getBoolean(sampleAll)) return jamJSON.stringify({ wasOff: false });
    var tool = new ActionReference();
    tool.putClass(stringIDToTypeID("magicWandTool"));
    var options = new ActionDescriptor();
    options.putBoolean(sampleAll, true);
    var desc = new ActionDescriptor();
    desc.putReference(charID.Null, tool);
    desc.putObject(charID.To, optsProp, options);
    executeAction(charIDToTypeID("setd"), desc, DialogModes.NO);
    return jamJSON.stringify({ wasOff: true });
  } catch (sampleAllError) {
    return jamJSON.stringify({ error: "sampleAll" });
  }
}

// Photoshop's "Auto-Collapse Iconic Panels" (Preferences > Workspace) closes a
// panel opened from an icon dock at the next click outside it: TypeR "closed
// by itself" at every click on the document. Turns the option off and answers
// whether it was on. autoCollapseDrawers is its key in workspacePreferences;
// the other options of that preference page keep their values.
function disableAutoCollapsePanels() {
  try {
    var applicationClass = charIDToTypeID("capp");
    var preferencesKey = stringIDToTypeID("workspacePreferences");
    var collapseKey = stringIDToTypeID("autoCollapseDrawers");
    var reference = new ActionReference();
    reference.putProperty(charIDToTypeID("Prpr"), preferencesKey);
    reference.putEnumerated(applicationClass, charID.Ordinal, charID.Target);
    var current = executeActionGet(reference).getObjectValue(preferencesKey);
    if (!current.hasKey(collapseKey) || !current.getBoolean(collapseKey)) return jamJSON.stringify({ wasOn: false });
    var target = new ActionReference();
    target.putProperty(charIDToTypeID("Prpr"), preferencesKey);
    target.putEnumerated(applicationClass, charID.Ordinal, charID.Target);
    var preferences = new ActionDescriptor();
    preferences.putBoolean(collapseKey, false);
    var desc = new ActionDescriptor();
    desc.putReference(charID.Null, target);
    desc.putObject(charID.To, preferencesKey, preferences);
    executeAction(charIDToTypeID("setd"), desc, DialogModes.NO);
    return jamJSON.stringify({ wasOn: true });
  } catch (collapseError) {
    return jamJSON.stringify({ error: "autoCollapse" });
  }
}

// Paste on click when Photoshop sends a selection event without its
// descriptor (some CEP hosts): the current tool and the selection bounds
function smartPasteSelectionProbe() {
  if (!app.documents.length) return jamJSON.stringify({ error: "doc" });
  var tool = "";
  try {
    tool = String(app.currentTool || "");
  } catch (toolError) {
    try {
      var reference = new ActionReference();
      reference.putProperty(charIDToTypeID("Prpr"), stringIDToTypeID("tool"));
      reference.putEnumerated(charIDToTypeID("capp"), charID.Ordinal, charID.Target);
      var descriptor = executeActionGet(reference);
      tool = typeIDToStringID(descriptor.getEnumerationType(stringIDToTypeID("tool")));
    } catch (amError) {
      tool = "";
    }
  }
  var selection = null;
  try { selection = _getCurrentSelectionBounds(); } catch (selectionError) {}
  return jamJSON.stringify({
    documentId: app.activeDocument.id,
    tool: tool,
    bounds: selection ? { left: selection.left, top: selection.top, right: selection.right, bottom: selection.bottom } : null
  });
}
