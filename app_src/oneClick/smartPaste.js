// Smart paste orchestration, shared by both hosts. It runs in the UXP host
// and in the CEP panel; the host adapter only talks to Photoshop:
//   adapter.capture(trigger) -> input (see bubblePlan.js) + { activeTextSize,
//     activeTextUnit, vertical (new text is vertical there: TypeR Studio's
//     Type tool) }
//   adapter.measure(requests) -> replies (see measureSpec.js)
//   adapter.resolveRunStyle(textStyle, run) -> textStyle (optional)
//   adapter.useAtlas -> boolean
//   adapter.leanMeasure -> boolean (see layout.js: no exhaustive measurement)
// The result is a list of paste sessions the host commits in one history
// state (see commitSmartPaste in each host).
//
// request = {
//   trigger: { source: "wand" | "rectangle" | "lasso" | "manual", x, y },
//   lines: [{ text, richTextRuns, style, styleLocked }],   // N, N+1, N+2
//   roleStyles: { shout: style | null, narration: style | null },
//   settings: { autoClean, distribute, minScale, hyphenation (a code of
//               HYPHENATION_LANGUAGES, or "off"),
//               direction, readingOrder, padding, keepSize, pointText, forceSplit },
//   forceSplit: split the bubble at its likeliest neck even when it does not
//   look double (the user clicked it again after a one-line paste)
// }

import { buildPlan, subpathsFromDescriptor } from "./bubblePlan";
import { isPageLeak } from "./openBubble";
import { chambersFor } from "./connected";
import { planBubbleText, planChamberText, NoPlacementError } from "./layout";
import { breakPointsFor } from "./hyphenation";
import { typeResolution } from "./textGraph";
import { clearGeometryCaches } from "./geometry";
import { solverInternals } from "./solver";
import { resolveStylePointText } from "../textLayerPayload";

const clone = (value) => JSON.parse(JSON.stringify(value));

export class SmartPasteError extends Error {
  constructor(code, message, details) {
    super(message || code);
    this.name = "SmartPasteError";
    this.code = code;
    // The bubble's text colour, when it was read: the classic paste keeps it
    if (details && details.textColor) this.textColor = details.textColor;
  }
}

// Size presets by page width (TypeR's autoSizeByPageWidth), as the hosts do
export const resolveStyleSizeForPage = (style, pageWidth) => {
  if (!style || style.autoSizeByPageWidth !== true || !(pageWidth > 0)) return style;
  const presets = style.sizePresets;
  if (!presets || presets.length < 2) return style;
  let defaultIndex = parseInt(style.sizePresetDefaultIndex, 10);
  if (isNaN(defaultIndex) || defaultIndex < 0 || defaultIndex >= presets.length) defaultIndex = 0;
  let selectedSize = parseFloat(presets[defaultIndex]);
  let selectedThreshold = -1;
  const minWidths = style.sizePresetMinWidths || [];
  for (let i = 0; i < presets.length; i++) {
    if (i === defaultIndex) continue;
    const threshold = parseFloat(minWidths[i]);
    const presetSize = parseFloat(presets[i]);
    if (!isNaN(threshold) && threshold > 0 && !isNaN(presetSize) && presetSize > 0 && pageWidth >= threshold && threshold > selectedThreshold) {
      selectedThreshold = threshold;
      selectedSize = presetSize;
    }
  }
  if (isNaN(selectedSize) || selectedSize <= 0) return style;
  const ranges = style.textProps && style.textProps.layerText && style.textProps.layerText.textStyleRange;
  if (!ranges || !ranges[0] || !ranges[0].textStyle) return style;
  scaleTextStyleRanges(ranges, selectedSize);
  return style;
};

// The preset is the size of the style's first run: every run, its leading
// and its baseline shift follow it in proportion, as the hosts do
const SCALED_FIELDS = ["size", "impliedFontSize", "leading", "impliedLeading", "baselineShift", "impliedBaselineShift"];
export const scaleTextStyleRanges = (ranges, size) => {
  const base = parseFloat(ranges[0].textStyle.size);
  const scale = base > 0 ? size / base : 1;
  for (let i = 0; i < ranges.length; i++) {
    const textStyle = ranges[i] && ranges[i].textStyle;
    if (!textStyle) continue;
    SCALED_FIELDS.forEach((field) => {
      if (typeof textStyle[field] === "number") textStyle[field] *= scale;
    });
  }
  // The first run gets the preset itself, not a product off by a rounding
  ranges[0].textStyle.size = size;
  if (ranges[0].textStyle.impliedFontSize != null) ranges[0].textStyle.impliedFontSize = size;
};

// A line made only of punctuation, as the hosts do
export const isPunctuationOnlyText = (text) => typeof text === "string" && /^[!?.,;:'"()\[\]~\-\u00A1\u00AB\u00BB\u00BF\u060C\u061B\u061F\u2013\u2014\u2018\u2019\u201C\u201D\u2026\u203C\u203D\u2047\u2048\u2049\u3001\u3002\u301C\uFF01\uFF1F\uFF5E]+$/.test(text.replace(/[\s\u00A0\u202F]+/g, ""));

export const scaleStyleForPunctuationOnlyText = (style, text) => {
  if (!style) return style;
  const scale = parseFloat(style.punctuationOnlyScale);
  if (!(scale > 1) || !isPunctuationOnlyText(text)) return style;
  const scaled = clone(style);
  const ranges = scaled.textProps && scaled.textProps.layerText && scaled.textProps.layerText.textStyleRange;
  if (!ranges) return scaled;
  ranges.forEach((range) => {
    const textStyle = range && range.textStyle;
    if (!textStyle) return;
    ["size", "impliedFontSize", "leading", "impliedLeading"].forEach((field) => {
      if (typeof textStyle[field] === "number") textStyle[field] *= scale;
    });
  });
  return scaled;
};

// The kept size is in the active layer's unit, which may not be the style's
const sizeInStyleUnit = (size, unit, textProps, resolution) => {
  if (!unit) return size;
  return (size * typeResolution({ typeUnit: unit }, resolution)) / typeResolution(textProps, resolution);
};

const overrideSize = (style, size) => {
  const ranges = style.textProps.layerText.textStyleRange;
  for (let i = 0; i < ranges.length; i++) {
    if (!ranges[i] || !ranges[i].textStyle) continue;
    ranges[i].textStyle.size = size;
    if (ranges[i].textStyle.impliedFontSize != null) ranges[i].textStyle.impliedFontSize = size;
  }
};

// The style of a line in a bubble of this kind: a script prefix wins, then
// the style marked for the kind in the current folder, then the line's style.
// Narration is detected on Magic Wand selections only: a rectangle or a lasso
// is the user's own frame, not a box found on the page.
export const styleForKind = (line, kind, roleStyles, source) => {
  const detected = kind === "shout" || (kind === "narration" && source === "wand");
  if (!line.styleLocked && roleStyles && detected && roleStyles[kind]) {
    return { style: roleStyles[kind], role: kind };
  }
  return { style: line.style, role: null };
};

// A style taken from a vertical text is vertical (Photoshop keeps a text's
// orientation with its layer), and sets its columns from the top unless it is
// centred: Chinese and Japanese pages align their columns on the top
export const isVerticalStyle = (style) => !!(style && style.textProps && style.textProps.layerText && style.textProps.layerText.orientation === "vertical");
export const columnAnchor = (style) => {
  const ranges = style && style.textProps && style.textProps.layerText && style.textProps.layerText.paragraphStyleRange;
  const paragraph = ranges && ranges[0] && ranges[0].paragraphStyle;
  return paragraph && paragraph.alignment === "center" ? "centre" : "start";
};

const validStyle = (style) => !!(style && style.textProps && style.textProps.layerText &&
  style.textProps.layerText.textStyleRange && style.textProps.layerText.textStyleRange[0] &&
  style.textProps.layerText.paragraphStyleRange && style.textProps.layerText.paragraphStyleRange[0]);

// What the commit needs of a plan (plain data, also crosses evalScript)
const sessionPlan = (plan) => ({
  documentId: plan.documentId,
  source: plan.source,
  kind: plan.kind,
  click: plan.click,
  connected: plan.connected,
  neck: plan.neck,
  necks: plan.necks || (plan.neck ? [plan.neck] : null),
  cleanPolygon: plan.cleanPolygon,
  cleanupPolygon: plan.cleanupPolygon,
  cleanupInset: plan.cleanupInset,
  autoClean: plan.autoClean,
  cleanupSkipped: plan.cleanupSkipped,
  fillRGB: plan.fillRGB,
  selection: plan.selection,
});

// A line without the spaces around it (what a formatting marker or a refont
// marker leaves behind): no candidate line starts or ends on a space, so the
// layout would find no placement at all
const trimmedLine = (line) => {
  const text = line.text;
  const lead = text.length - text.replace(/^\s+/, "").length;
  const tail = text.length - text.replace(/\s+$/, "").length;
  if (!lead && !tail) return line;
  const out = { ...line, text: text.slice(lead, text.length - tail) };
  if (Array.isArray(line.richTextRuns)) {
    let at = 0;
    const end = text.length - tail;
    const runs = [];
    for (let i = 0; i < line.richTextRuns.length; i++) {
      const run = line.richTextRuns[i];
      const runText = String((run && run.text) || "");
      const from = Math.max(lead, at);
      const to = Math.min(end, at + runText.length);
      if (to > from) runs.push({ ...run, text: runText.slice(from - at, to - at) });
      at += runText.length;
    }
    // Runs that do not spell the text cannot be trimmed: plain text then
    out.richTextRuns = at === text.length && runs.length ? runs : null;
  }
  return out;
};

export const prepareSmartPaste = async (request, adapter) => {
  const settings = request.settings || {};
  const lines = (request.lines || []).filter((line) => line && typeof line.text === "string" && line.text.trim()).map(trimmedLine);
  if (!lines.length) throw new SmartPasteError("noText");
  clearGeometryCaches();
  solverInternals.clearCaches();
  try {
    return await prepareSmartPasteInner(request, adapter, settings, lines);
  } finally {
    clearGeometryCaches();
    solverInternals.clearCaches();
  }
};

const prepareSmartPasteInner = async (request, adapter, settings, lines) => {
  const input = await adapter.capture(request.trigger || { source: "manual" });
  if (!input) throw new SmartPasteError("noSelection");
  input.readingOrder = settings.readingOrder === "ltr" ? "ltr" : "rtl";
  const page = { width: input.width, height: input.height, resolution: input.resolution };
  let plan;
  let subpaths = null;
  if (input.openPlan) {
    // An open bubble the UXP host already isolated (openBubble.js)
    plan = input.openPlan;
  } else {
    // A leaking wand selection needs the open-bubble recovery (UXP only)
    if (input.source !== "rectangle" && isPageLeak(input.selectionBounds, input.width, input.height)) {
      throw new SmartPasteError("openBubble", "The selection leaks into the page");
    }
    try {
      subpaths = input.source === "rectangle" ? null : subpathsFromDescriptor(input.rawPath, input.resolution);
      plan = buildPlan(input, { autoClean: !!settings.autoClean, forceSplit: !!settings.forceSplit, subpaths });
    } catch (error) {
      throw new SmartPasteError("shape", error && error.message);
    }
  }
  const handDrawn = !input.openPlan && (input.source === "rectangle" || input.source === "lasso");
  const wanted = settings.distribute === false ? 1 : Math.min(3, lines.length);
  const chambers = wanted > 1 && plan.source === "wand" && plan.connected && subpaths ? chambersFor(input, plan, subpaths, wanted, { autoClean: !!settings.autoClean, forceSplit: !!settings.forceSplit }) : [plan];
  const breakPoints = breakPointsFor(settings.hyphenation || "off");
  const sessions = [];
  for (let i = 0; i < chambers.length; i++) {
    const chamber = chambers[i];
    const line = lines[i];
    const picked = styleForKind(line, chamber.kind, request.roleStyles, chamber.source);
    if (!validStyle(picked.style)) throw new SmartPasteError("style", "The style has no text settings");
    const pageStyle = resolveStyleSizeForPage(clone(picked.style), page.width);
    const keepsActiveSize = settings.keepSize && input.activeTextSize > 0;
    const style = keepsActiveSize ? pageStyle : scaleStyleForPunctuationOnlyText(pageStyle, line.text);
    if (keepsActiveSize) overrideSize(style, sizeInStyleUnit(input.activeTextSize, input.activeTextUnit, style.textProps, page.resolution));
    // Enlarged punctuation may shrink back as far as the style's own size can
    const enlargedBy = style === pageStyle ? 1 : parseFloat(style.punctuationOnlyScale);
    const payload = {
      text: line.text,
      richTextRuns: line.richTextRuns || null,
      style,
      direction: settings.direction,
      padding: settings.padding || 0,
      vertical: isVerticalStyle(style) || (style.textProps.layerText.orientation !== "horizontal" && input.vertical === true),
      // A style that is not vertical itself (new text is, where it is pasted)
      // is centred for horizontal lines: its columns are set from the top
      anchor: isVerticalStyle(style) ? columnAnchor(style) : "start",
    };
    const context = {
      page,
      measure: adapter.measure,
      useAtlas: !!adapter.useAtlas,
      leanMeasure: !!adapter.leanMeasure,
      resolveRunStyle: adapter.resolveRunStyle,
      breakPoints,
      hyphenationLanguage: settings.hyphenation || "off",
      // Only a bubble the Magic Wand found may shrink the text: a selection
      // drawn by hand is the room the user wants it set in, at its size
      sizePolicy: { minScale: (handDrawn ? 1 : settings.minScale > 0 ? settings.minScale : 0.75) / enlargedBy, fixed: !!settings.keepSize },
    };
    let text;
    try {
      text = await (chamber.connected ? planChamberText : planBubbleText)(chamber, payload, context);
    } catch (error) {
      if (i > 0 && error instanceof NoPlacementError) break;
      if (error instanceof NoPlacementError) throw new SmartPasteError("noPlacement", error.message, { textColor: chamber.textColor });
      throw error;
    }
    sessions.push({
      plan: sessionPlan(chamber),
      // The style this line is pasted with decides, like the classic paste:
      // "Point text" or "Paragraph text", else the setting
      pointText: resolveStylePointText(picked.style, !!settings.pointText),
      text: {
        params: text.params,
        renderedText: text.renderedText,
        stroke: text.stroke,
        pad: text.pad,
        size: text.size,
        tier: text.tier,
        hyphenated: text.hyphenated,
        vertical: payload.vertical,
        axis: text.candidate.axis,
        top: text.candidate.top,
        bottom: text.candidate.bottom,
        // Where the centre of the ink box goes, Align's centre: the commit
        // moves Photoshop's ink there (it can sit a pixel off the measured one)
        target: { x: chamber.selection.xMid, y: chamber.selection.yMid },
      },
      styleId: picked.style.id || null,
      role: picked.role,
      layerName: line.text.replace(/[\r\n]+/g, " ").substring(0, 100),
    });
  }
  return {
    documentId: input.documentId,
    resolution: input.resolution,
    source: input.source,
    selectionBounds: input.selectionBounds,
    pointText: !!settings.pointText,
    sessions,
    consumed: sessions.length,
    cleanupSkipped: plan.cleanupSkipped || null,
    // The text sits around the click, in a selection that leaks into the page
    open: !!plan.open,
  };
};
