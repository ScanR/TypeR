// Run this file through Photoshop's File > Scripts > Browse after npm run build,
// or via "do javascript file" to collect the return value. The panel and
// bridge are excluded. Only the temporary document is edited and closed.
#include "../app/host.jsx"

(function () {
  var doc = app.documents.add(UnitValue(1200, "px"), UnitValue(1800, "px"), 72,
    "TypeR action timings", NewDocumentMode.RGB, DocumentFill.WHITE);
  var results = {};
  function measure(name, prepare, action) {
    var times = [];
    for (var i = 0; i <= 7; i++) {
      if (prepare) prepare(i);
      var start = new Date().getTime();
      var error = action(i);
      var elapsed = new Date().getTime() - start;
      if (error) throw new Error(name + ": " + error);
      if (i) times.push(elapsed);
    }
    times.sort(function (a, b) { return a - b; });
    results[name] = times[3];
  }
  function rectangle(i) {
    var x = 300 + 50 * (i % 2);
    doc.selection.select([[x, 400], [x + 550, 400], [x + 550, 670], [x, 670]]);
  }
  function oval() {
    var points = [];
    for (var i = 0; i < 90; i++) {
      var angle = i * Math.PI / 45;
      points.push([Math.round(600 + 260 * Math.cos(angle)), Math.round(700 + 150 * Math.sin(angle))]);
    }
    doc.selection.select(points, SelectionType.REPLACE, 0, true);
  }
  function fill(gray) {
    var color = new SolidColor();
    color.rgb.red = color.rgb.green = color.rgb.blue = gray;
    doc.selection.fill(color);
  }
  try {
    doc.selection.selectAll();
    fill(0);
    oval();
    fill(255);
    doc.selection.deselect();
    for (var j = 0; j < 80; j++) doc.artLayers.add();
    var style = _ensureStyle(null);
    var face = style.textProps.layerText.textStyleRange[0].textStyle;
    face.fontPostScriptName = "ArialMT";
    face.fontName = "Arial";
    face.size = face.impliedFontSize = 24;
    var payload = { text: "Where are we?\nActually, where?", style: style, direction: "ltr" };
    function paste() { return createTextLayerInSelection(payload, true); }
    function applyStyle(i) {
      face.size = face.impliedFontSize = 22 + i % 2;
      return setActiveLayerText({ style: style, direction: "ltr" });
    }
    measure("pasteParagraph", rectangle, function () { return createTextLayerInSelection(payload, false); });
    measure("styleParagraph", null, applyStyle);
    measure("pastePoint", rectangle, paste);
    measure("stylePoint", null, applyStyle);
    measure("replacePoint", null, function (i) {
      payload.text = "New text " + i + "\nHello";
      return setActiveLayerText(payload);
    });
    measure("alignRectangle", rectangle, function () {
      var capture = jamJSON.parse(alignCapture());
      if (capture.error) return capture.error;
      return alignTextLayerToSelection({});
    });
    measure("pasteOval", oval, paste);
    doc.selection.deselect();
    // Same geometry as an immediately preceding smart paste. Supply the
    // placement the panel would return in both versions.
    var hint = { documentId: doc.id, layerId: _getActiveLayerId(), x: 600, y: 700, tolerance: 1 };
    var placements = [{ id: hint.layerId, rect: { left: 340, top: 550, right: 860, bottom: 850 } }];
    measure("alignAtPasteCenter", null, function () {
      var capture = jamJSON.parse(alignCapture(hint));
      if (!capture.texts || capture.texts.length !== 1) return "capture";
      return alignTextLayerToSelection({ documentId: doc.id, placements: placements });
    });
    var box = _currentLayerBox();
    if (Math.abs(box.xMid - 600) > 1 || Math.abs(box.yMid - 700) > 1) throw new Error("Off centre");
    if (doc.channels.length !== 3 || !_textLayerIsPointText()) throw new Error("Unexpected channel or layer type");
    var runs = [];
    var text = "";
    for (var k = 0; k < 20; k++) {
      var part = k % 5 === 4 ? "ab\n" : "ab ";
      text += part;
      runs.push({ text: part, bold: k % 2 === 0, italic: k % 3 === 0 });
    }
    // Start both versions with the same formatted text already on the layer.
    oval();
    createTextLayerInSelection({ style: style, direction: "ltr", text: text, richTextRuns: runs }, true);
    measure("replaceRichPoint", null, function (i) {
      face.size = face.impliedFontSize = 23 + i % 2;
      return setActiveLayerText({ style: style, direction: "ltr", text: text, richTextRuns: runs });
    });
    var actual = jamText.getLayerText().layerText;
    if (actual.textStyleRange.length < 20 || actual.textKey !== _normalizeTextKey(text)) throw new Error("Lost text or styles");
    return jamJSON.stringify(results);
  } finally {
    doc.close(SaveOptions.DONOTSAVECHANGES);
  }
}());
