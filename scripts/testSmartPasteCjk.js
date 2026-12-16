// Smart paste of Chinese and Japanese text (app_src/oneClick): where a line
// breaks without a space, and a vertical text fitted in columns, with a
// simulated Photoshop text measurement. No Photoshop involved.
const assert = require("assert");
const load = require("./helpers/loadAppModule")();

const cjk = load("app_src/oneClick/cjk.js");
const { prepareSmartPaste, isVerticalStyle, columnAnchor } = load("app_src/oneClick/smartPaste.js");
const { metricFromBounds, lineParams, clearMetricCache } = load("app_src/oneClick/measureSpec.js");
const { compileGraph, probesForGraph, textGraphInternals } = load("app_src/oneClick/textGraph.js");
const { turnedPlan } = load("app_src/oneClick/layout.js");
const { columnsInternals, columnTraits, wordStarts } = load("app_src/oneClick/columns.js");

/* ------------------------------ line breaks ------------------------------ */

// A text with a | at each place a line may break
const cut = (text) => {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (cjk.breaksAt(text, i)) out += "|";
    out += text.charAt(i);
  }
  return out;
};
[
  ["天地玄黄", "天|地|玄|黄"],
  ["天地，玄黄。", "天|地，|玄|黄。"],
  ["他说：“你好！”（真的）", "他|说：|“你|好！”|（真|的）"],
  ["「漫画」ー、ばっちり", "「漫|画」ー、|ばっ|ち|り"],
  ["啊……他——走了", "啊|……|他|——|走|了"],
  ["第12话 Hello世界ABC。", "第|12|话 Hello|世|界|ABC。"],
  ["100％的人$5", "100％|的|人|$5"],
  ["𠀋𠀋", "𠀋|𠀋"],
  ["他说。「你好」", "他|说。|「你|好」"],
  ["がき", "が|き"],
  ["葛\u{E0100}城", "葛\u{E0100}|城"],
  // A Latin word or a number in a Chinese sentence
  ["买了12本书，OK吗？", "买|了|12|本|书，|OK|吗？"],
  ["OK「好的」", "OK|「好|的」"],
  // Full-width marks in a Latin text stay with their words; no ideograph, no break
  ["Yay～♪", "Yay～♪"],
  ["Oui！？Non", "Oui！？Non"],
  ["A・B「quote」", "A・B「quote」"],
  ["Hello world, again", "Hello world, again"],
  ["Oui！「Non」Wait…「what」", "Oui！「Non」Wait…「what」"],
  // Full-width digits and letters are a number, a word: never cut
  ["１２３你好ＡＢＣ", "１２３|你|好|ＡＢＣ"],
  // No line starts on a hyphen or a slash, none breaks inside straight quotes
  ["中国-日本", "中|国-|日|本"],
  ["你好/OK", "你|好/OK"],
  ["\"你好\"", "\"你|好\""],
  // Curly quotes go by the words they hold; a full-width stop is the sentence's own
  ["OK“你好”OK", "OK|“你|好”|OK"],
  ["好“Hello”好", "好|“Hello”|好"],
  ["选A，B，C三个", "选|A，|B，|C|三|个"],
  ["（OK）123好", "（OK）|123|好"],
  // The ideographic space is a space
  ["你好　世界", "你|好　世|界"],
].forEach(([text, wanted]) => assert.strictEqual(cut(text), wanted, text));
assert.strictEqual(cjk.hasWideLetter("Hello ～"), false);
assert.strictEqual(cjk.hasWideLetter("Hello 世界"), true);
assert.deepStrictEqual(cjk.charactersOf("a𠀋b"), ["a", "𠀋", "b"]);

/* --------------------------- the lines of a graph --------------------------- */

const textStyle = (size) => ({ fontPostScriptName: "PingFangSC-Regular", size, autoLeading: true });
const styleOf = (size, orientation, alignment) => ({
  id: "s",
  textProps: { layerText: { orientation, textStyleRange: [{ from: 0, to: 100, textStyle: textStyle(size) }], paragraphStyleRange: [{ from: 0, to: 100, paragraphStyle: { alignment: alignment || "center", autoLeadingPercentage: 1.2 } }] } },
});
const graphOf = (text, options) => compileGraph({ text, style: styleOf(30, "horizontal") }, Object.assign({ dpi: 72 }, options));
const linesOf = (graph) => graph.variants[0].edges.map((edge) => edge.text);

{
  const lines = linesOf(graphOf("你好，世界。"));
  // Every run of pieces is a line, none starts on a stop
  assert.deepStrictEqual(lines, ["你", "你好，", "你好，世", "你好，世界。", "好，", "好，世", "好，世界。", "世", "世界。", "界。"]);
  // A Latin text has the same lines as before
  assert.deepStrictEqual(linesOf(graphOf("one two-three")), ["one", "one two-", "one two-three", "two-", "two-three", "three"]);
  // A long text without spaces stays within the solver's reach, with lines
  // capped in length rather than refused
  const long = graphOf("这是一段很长很长的对白，用来测试当文字特别多的时候排版引擎会不会超时或者直接放弃，所以我们需要写得足够长才行，再多写一点点，差不多就是这样吧。".repeat(3));
  assert.ok(long.variants[0].edges.length <= 2400, "long text: " + long.variants[0].edges.length + " lines");
  assert.ok(long.variants[0].edges.some((edge) => edge.to === long.variants[0].nodes - 1), "the last line exists");
  // The break between two ideographs is marked as having nothing in it
  assert.strictEqual(Object.keys(graphOf("你好 世界").variants[0].tight).length, 2);
  // Orientation and anchor are part of what a measurement is cached under
  const flat = graphOf("你好");
  const top = graphOf("你好", { vertical: true, anchor: "start" });
  const centre = graphOf("你好", { vertical: true, anchor: "centre" });
  const keys = [flat, top, centre].map((graph) => graph.variants[0].edges[0].key);
  assert.strictEqual(new Set(keys).size, 3);
  assert.strictEqual(top.data.style.textProps.layerText.orientation, "vertical");
  assert.ok(textGraphInternals.lineEdges);
  // The pause that ends a text stays with the words before it, as a piece
  // the layout measures (it used to count for a space)
  assert.deepStrictEqual(linesOf(graphOf("你好……")), ["你", "你好……", "好……"]);
  // A line ends before an ideographic space and the next starts after it
  assert.deepStrictEqual(linesOf(graphOf("你好　世界")), ["你", "你好", "你好　世", "你好　世界", "好", "好　世", "好　世界", "世", "世界", "界"]);
  assert.strictEqual(Object.keys(graphOf("你好　世界").variants[0].wideGaps).length, 1);
  // Full-width marks in a Latin text: the lines of a Latin text
  assert.deepStrictEqual(linesOf(graphOf("Oui！「Non」 ok")), ["Oui！「Non」", "Oui！「Non」 ok", "ok"]);
  // The square is told by an ideograph that fills it, and only for a style
  // that sets some: "一" is a stroke, a Latin name has a style of its own
  const probed = probesForGraph(graphOf("一切都好，Tokyo也好"));
  assert.deepStrictEqual(probed.wides.map((wide) => wide.one.text), ["切"]);
  assert.strictEqual(probesForGraph(graphOf("one two")).wides.length, 0);
  // A Latin word in a very long text without spaces keeps a line of its own,
  // whatever the cap on the length of the lines
  const worded = graphOf("这是一段很长很长的对白，用来测试当文字特别多的时候排版引擎会不会超时。".repeat(8) + "extraordinarily" + "所以我们需要写得足够长才行。".repeat(4));
  assert.ok(worded.variants[0].edges.some((edge) => edge.text === "extraordinarily"), "the long word is a line");
  assert.ok(worded.variants[0].edges.length <= 2400);
}

/* ------------------------------ measurement ------------------------------ */

{
  const page = { width: 1000, height: 2000 };
  // A column 60 px wide around the axis, from 10 px above the point to 200 below
  const metric = metricFromBounds({ left: 470, right: 530, top: 990, bottom: 1200 }, page, true);
  assert.ok(Math.abs(metric.left - (-10 - 1) / 64) < 1e-9 && Math.abs(metric.right - (200 + 1) / 64) < 1e-9);
  assert.ok(Math.abs(metric.top - (-30 - 1) / 64) < 1e-9 && Math.abs(metric.bottom - (30 + 1) / 64) < 1e-9);
  const graph = graphOf("你好", { vertical: true, anchor: "start" });
  const params = lineParams(graph.variants[0].edges[0], graph.data.style.textProps, graph.baseSize, graph.dpi, { vertical: true, anchor: "start" });
  assert.strictEqual(params.layerText.textShape[0].orientation, "vertical");
  assert.strictEqual(params.layerText.orientation, "vertical");
  assert.strictEqual(params.layerText.paragraphStyleRange[0].paragraphStyle.alignment, "left");
  const plain = lineParams(graphOf("你好").variants[0].edges[0], styleOf(30, "horizontal").textProps, 30, 72);
  assert.strictEqual(plain.layerText.textShape[0].orientation, "horizontal");
  assert.strictEqual(plain.layerText.paragraphStyleRange[0].paragraphStyle.alignment, "center");
}

/* ------------------------------ the turned plan ------------------------------ */

{
  const page = { width: 1000, height: 2000 };
  const plan = { selection: { left: 100, top: 300, right: 300, bottom: 900, width: 200, height: 600, xMid: 200, yMid: 600 }, cleanPolygon: [[100, 300], [300, 300], [300, 900], [100, 900]], click: { x: 150, y: 400 }, necks: [[[100, 500], [300, 500]]] };
  const turned = turnedPlan(plan, page);
  assert.deepStrictEqual(turned.cleanPolygon, [[300, 900], [300, 700], [900, 700], [900, 900]]);
  assert.deepStrictEqual([turned.selection.width, turned.selection.height, turned.selection.xMid, turned.selection.yMid], [600, 200, 600, 800]);
  assert.deepStrictEqual([turned.selection.left, turned.selection.top, turned.selection.right, turned.selection.bottom], [300, 700, 900, 900]);
  assert.deepStrictEqual([turned.click.x, turned.click.y], [400, 850]);
  assert.deepStrictEqual(turned.necks, [[[500, 900], [500, 700]]]);
}

/* ------------------------------ whole pastes ------------------------------ */

const px = (value) => ({ _unit: "pixelsUnit", _value: value });
const point = (xy) => ({ horizontal: px(xy[0]), vertical: px(xy[1]) });
const pathOf = (nodes) => ({ pathContents: { pathComponents: [{ subpathListKey: [{ closedSubpath: true, points: nodes.map((n) => ({ anchor: point(n[0]), forward: point(n[1]), backward: point(n[2]) })) }] }] } });
const ellipseNodes = (cx, cy, rx, ry) => {
  const k = 0.5522847498;
  return [[[cx + rx, cy], [cx + rx, cy + ry * k], [cx + rx, cy - ry * k]], [[cx, cy + ry], [cx - rx * k, cy + ry], [cx + rx * k, cy + ry]], [[cx - rx, cy], [cx - rx, cy - ry * k], [cx - rx, cy + ry * k]], [[cx, cy - ry], [cx + rx * k, cy - ry], [cx - rx * k, cy - ry]]];
};
const WIDE = /[　-鿿＀-￯]/;
// Simulated native measurement. Horizontal: an ideograph advances 1 em and
// has 0.92 em of ink, a Latin letter 0.55 em. Vertical: every character 1 em
// down the column, the column 0.92 em wide around the point.
const PAGE = { width: 1600, height: 2400, resolution: 72 };
let measuredLines = 0;
const measure = async (requests) => requests.map((request) => {
  measuredLines++;
  const lt = request.params.layerText;
  const vertical = lt.textShape[0].orientation === "vertical";
  const fromStart = lt.paragraphStyleRange[0].paragraphStyle.alignment === "left";
  const sizePx = (lt.textStyleRange[0].textStyle.size * PAGE.resolution) / 72;
  const row = lt.textKey.split("\r")[0];
  const advance = (ch) => (WIDE.test(ch) || vertical ? 1 : ch === " " ? 0.3 : 0.55);
  const length = Array.from(row).reduce((sum, ch) => sum + advance(ch), 0) * sizePx;
  const bearing = 0.04 * sizePx;
  const cx = PAGE.width / 2;
  const cy = PAGE.height / 2;
  if (vertical) {
    const top = fromStart ? cy : cy - length / 2;
    return { bounds: { left: cx - 0.46 * sizePx, right: cx + 0.46 * sizePx, top: top + bearing, bottom: top + length - bearing } };
  }
  return { bounds: { left: cx - length / 2 + bearing, right: cx + length / 2 - bearing, top: cy - 0.8 * sizePx, bottom: cy + 0.1 * sizePx } };
});
const paste = async (text, bubble, style, extra) => {
  clearMetricCache();
  measuredLines = 0;
  const [cx, cy, rx, ry] = bubble;
  const input = Object.assign({ documentId: 1, width: PAGE.width, height: PAGE.height, resolution: PAGE.resolution, source: "wand", selectionBounds: { left: cx - rx, top: cy - ry, right: cx + rx, bottom: cy + ry }, histograms: [], rawPath: pathOf(ellipseNodes(cx, cy, rx, ry)), click: { x: cx, y: cy } }, extra);
  const out = await prepareSmartPaste({ trigger: { source: "wand", x: cx, y: cy }, lines: [{ text, style }], settings: { minScale: 0.6 } }, { capture: async () => input, measure, useAtlas: false, leanMeasure: true });
  const session = out.sessions[0].text;
  const lt = session.params.layerText;
  return { session, lt, lines: lt.textKey.split("\r"), alignment: lt.paragraphStyleRange[0].paragraphStyle.alignment, orientation: lt.textShape[0].orientation, measured: measuredLines };
};
const ZH = "你怎么会在这里？我还以为你已经回去了……";
const NO_START = "、。，．：；？！…」』）";

(async () => {
  assert.strictEqual(isVerticalStyle(styleOf(30, "vertical")), true);
  assert.strictEqual(isVerticalStyle(styleOf(30, "horizontal")), false);
  assert.strictEqual(columnAnchor(styleOf(30, "vertical", "left")), "start");
  assert.strictEqual(columnAnchor(styleOf(30, "vertical", "center")), "centre");

  // Horizontal: a sentence without spaces is several centred lines
  const flat = await paste(ZH, [800, 1200, 150, 110], styleOf(30, "horizontal"));
  assert.strictEqual(flat.orientation, "horizontal");
  assert.strictEqual(flat.alignment, "center");
  assert.ok(flat.lines.length >= 2, "broken into lines: " + flat.lines.join("|"));
  assert.strictEqual(flat.lines.join(""), ZH);
  flat.lines.forEach((line) => assert.ok(NO_START.indexOf(line.charAt(0)) < 0, "no line starts on a stop: " + line));
  assert.ok(Math.abs(flat.lt.textClickPoint.horizontal - 50) < 0.5, "centred on the bubble");
  // Lines of ideographs are estimated from the font's square: a handful of
  // measurements, not one per character
  assert.ok(flat.measured <= 12, flat.measured + " lines measured");

  // Vertical, set from the top: columns of one length, the last one shorter
  const top = await paste(ZH, [800, 1200, 110, 150], styleOf(30, "vertical", "left"));
  assert.strictEqual(top.orientation, "vertical");
  assert.strictEqual(top.lt.orientation, "vertical");
  assert.strictEqual(top.alignment, "left");
  assert.strictEqual(top.session.vertical, true);
  assert.strictEqual(top.lines.join(""), ZH);
  assert.ok(top.lines.length >= 2 && top.lines.length <= 5, top.lines.join("|"));
  top.lines.forEach((line) => assert.ok(NO_START.indexOf(line.charAt(0)) < 0, "no column starts on a stop: " + line));
  const lengths = top.lines.map((line) => Array.from(line).length);
  const longest = Math.max(...lengths);
  lengths.slice(0, -1).forEach((length) => assert.ok(longest - length <= 2, "columns of one length: " + lengths.join(",")));
  // The first column is on the right of the bubble's centre, the text starts
  // above it
  assert.ok(top.lt.textClickPoint.horizontal > 50 && top.lt.textClickPoint.vertical < 50, JSON.stringify(top.lt.textClickPoint));

  // Vertical and centred: the solver's own lines, turned
  const centred = await paste(ZH, [800, 1200, 110, 150], styleOf(30, "vertical", "center"));
  assert.strictEqual(centred.orientation, "vertical");
  assert.strictEqual(centred.alignment, "center");
  assert.ok(Math.abs(centred.lt.textClickPoint.vertical - 50) < 1.5, "columns around the bubble's middle");

  // A horizontal style where new text is vertical (TypeR Studio's Type tool)
  const tool = await paste(ZH, [800, 1200, 110, 150], styleOf(30, "horizontal"), { vertical: true });
  assert.strictEqual(tool.orientation, "horizontal");
  assert.strictEqual(tool.alignment, "center");

  const inherited = styleOf(30, "horizontal");
  delete inherited.textProps.layerText.orientation;
  const fallback = await paste(ZH, [800, 1200, 110, 150], inherited, { vertical: true });
  assert.strictEqual(fallback.orientation, "vertical");
  // Centred for horizontal lines: its columns are set from the top
  assert.strictEqual(fallback.alignment, "left");

  // A wide bubble takes more, shorter columns than a tall one
  const wide = await paste(ZH, [800, 1200, 220, 90], styleOf(30, "vertical", "left"));
  assert.ok(wide.lines.length > top.lines.length, wide.lines.join("|"));

  // A text too long for the size shrinks, and a very long one is still placed
  const small = await paste("这句话太长了，放不进这么小的气泡里，只能缩小字号。", [800, 1200, 90, 130], styleOf(34, "vertical", "left"));
  assert.strictEqual(small.session.tier, "range");
  assert.ok(small.session.size < 34 && small.session.size >= 34 * 0.6);
  const long = await paste("这是一段很长很长的对白，用来测试当文字特别多的时候排版引擎会不会超时或者直接放弃，所以我们需要写得足够长才行，再多写一点点，差不多就是这样吧。", [800, 1200, 260, 200], styleOf(26, "vertical", "left"));
  assert.ok(long.lines.length >= 5);

  // Latin text is laid out as it always was
  const latin = await paste("The quick brown fox jumps over the lazy dog again", [800, 1200, 150, 110], styleOf(30, "horizontal"));
  assert.strictEqual(latin.orientation, "horizontal");
  assert.strictEqual(latin.lt.orientation, "horizontal");
  assert.ok(latin.lines.every((line) => !/^\s|\s$/.test(line)));

  // The column search alone: a break at a pause is welcome, one inside a word is not
  assert.deepStrictEqual(columnTraits("你好，", null, 3), { pause: true, split: false });
  const starts = wordStarts("排版引擎");
  if (starts) {
    assert.strictEqual(columnTraits("排", starts, 1).split, true);
    assert.strictEqual(columnTraits("排版", starts, 2).split, false);
  }
  assert.ok(columnsInternals.search && columnsInternals.solve && columnsInternals.rank && columnsInternals.rescore);

  console.log("OK smart paste, Chinese and Japanese: line breaks, columns, turned layout");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
