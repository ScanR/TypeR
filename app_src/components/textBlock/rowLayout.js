// The glyphs live in the textarea/overlay, the highlights in separate rows, so
// every row must be exactly as tall as its line of text. Rows are virtualized
// and can't report the height of a line they don't render: this measures each
// line in one hidden mirror that wraps like the text layer instead.
const ROW_HEIGHT = 17;

// Under a display scale, older Chromiums round each line of text to whole device
// pixels (125%: 16.8px, not 17px), and offsetHeight rounds that back to 17: the
// rows then outgrow the text, by two lines after some 80 rows. The computed height
// keeps the fraction.
const computedHeight = (node) => parseFloat(node.ownerDocument.defaultView.getComputedStyle(node).height) || ROW_HEIGHT;

// A block truncates its own height to 1/64px, which a text of many lines doesn't
// do line by line: under a UI scale, WebKit's rows would fall short of the text by
// half a line after some 800 rows. A tall block gives the height of a line itself.
const PITCH_LINES = 64;
const measurePitch = (mirror) => {
  const probe = mirror.ownerDocument.createElement("div");
  probe.textContent = "\n".repeat(PITCH_LINES - 1) + "x";
  mirror.appendChild(probe);
  const pitch = computedHeight(probe) / PITCH_LINES;
  mirror.removeChild(probe);
  return pitch;
};

// A line taller than its wrapping explains keeps the height it really has
const rowHeight = (node, pitch) => {
  const height = computedHeight(node);
  const wrapped = Math.max(1, Math.round(height / pitch)) * pitch;
  return Math.abs(height - wrapped) < 0.1 ? wrapped : height;
};

// The computed height has a few digits only and layout truncates to 1/64px: this
// keeps a row from falling just under its line. It stays out of the offsets, as
// the spacers aren't truncated line by line.
export const rowStyleHeight = (height) => height + 0.005;

// clientWidth is an integer in CSS pixels: it can stay unchanged after a zoom,
// a monitor/DPI change, or a fractional resize that changes a line's wrapping.
// Old CEP also leaves getBoundingClientRect unscaled under CSS zoom, so include
// the application's root zoom explicitly, not just the rendered width.
export const rowLayoutKey = (mirror) => {
  const view = mirror.ownerDocument.defaultView;
  const style = view.getComputedStyle(mirror);
  const root = mirror.ownerDocument.documentElement;
  return [
    mirror.clientWidth, style.width, mirror.getBoundingClientRect().width,
    view.devicePixelRatio, root && view.getComputedStyle(root).zoom,
    style.fontFamily, style.fontSize, style.fontWeight, style.fontStyle,
    style.lineHeight, style.letterSpacing, style.wordSpacing, style.tabSize,
    style.paddingLeft, style.paddingRight, style.whiteSpace, style.wordBreak,
    style.overflowWrap, style.direction,
  ].join("|");
};

export const measureRows = (mirror, rawTexts, previous) => {
  const width = mirror.clientWidth;
  const key = rowLayoutKey(mirror);
  const count = rawTexts.length;
  while (mirror.children.length > count) mirror.removeChild(mirror.lastChild);
  while (mirror.children.length < count) mirror.appendChild(mirror.ownerDocument.createElement("div"));

  const nodes = mirror.children;
  const sameMetrics = !!previous && previous.key === key;
  const pitch = sameMetrics ? previous.pitch : measurePitch(mirror);
  const nodeTexts = previous && previous.nodeTexts ? previous.nodeTexts.slice(0, count) : new Array(count);
  // The cache belongs to the mirror. Share it across edits at the same
  // metrics, keeping each rendered layout's heights and offsets immutable.
  const heightByText = sameMetrics && previous.heightByText ? previous.heightByText : new Map();
  const heights = new Array(count);
  let unchanged = sameMetrics && count === previous.heights.length;
  const toMeasure = [];
  const toMeasureTexts = new Map();

  for (let i = 0; i < count; i++) {
    const text = rawTexts[i];
    if (sameMetrics && previous.rawTexts[i] === text) {
      heights[i] = previous.heights[i];
      continue;
    }
    if (heightByText.has(text)) {
      heights[i] = heightByText.get(text);
      if (unchanged && heights[i] !== previous.heights[i]) unchanged = false;
      continue;
    }
    if (toMeasureTexts.has(text)) {
      // Same unmeasured line text appears multiple times: measure once
      toMeasureTexts.get(text).push(i);
      continue;
    }
    if (nodeTexts[i] !== text) {
      nodes[i].textContent = text;
      nodeTexts[i] = text;
    }
    toMeasure.push(i);
    toMeasureTexts.set(text, [i]);
  }

  for (let m = 0; m < toMeasure.length; m++) {
    const i = toMeasure[m];
    const text = rawTexts[i];
    const h = rowHeight(nodes[i], pitch);
    heightByText.set(text, h);
    const indices = toMeasureTexts.get(text);
    for (let k = 0; k < indices.length; k++) {
      const index = indices[k];
      heights[index] = h;
      if (unchanged && h !== previous.heights[index]) unchanged = false;
    }
  }

  // Bound cache size across long editing sessions
  if (heightByText.size > Math.max(4096, count * 2)) {
    const trimmed = new Map();
    for (let i = 0; i < count; i++) trimmed.set(rawTexts[i], heights[i]);
    heightByText.clear();
    trimmed.forEach((h, t) => heightByText.set(t, h));
  }

  // Most edits leave the line wrapping alone. Keep the geometry that is
  // already on screen, even though the mirror and its text have changed.
  if (unchanged) return { ...previous, rawTexts, nodeTexts, heightByText };
  const offsets = new Array(count + 1);
  offsets[0] = 0;
  for (let i = 0; i < count; i++) offsets[i + 1] = offsets[i] + heights[i];
  return { rawTexts, nodeTexts, heightByText, width, key, pitch, heights, offsets, total: offsets[count] };
};

export const sameRowHeights = (a, b) => {
  if (!a || !b || a.heights.length !== b.heights.length) return false;
  return a.heights === b.heights || a.heights.every((height, i) => height === b.heights[i]);
};
