import React from "react";

// Work at a fixed size so moving a slider never reloads or remeasures a face.
const EM = 100;
const canvases = new WeakMap();
const measurements = new WeakMap();
export const sampleLineHeight = (size) => Math.ceil(size * 1.45);

const inkBounds = (ctx, text) => {
  const metrics = ctx.measureText(text);
  if (Number.isFinite(metrics.actualBoundingBoxAscent)) {
    return { ascent: metrics.actualBoundingBoxAscent, descent: metrics.actualBoundingBoxDescent };
  }

  // Older CEP only reports advance width. Read the ink of the reference
  // letters on a transparent canvas instead.
  ctx.clearRect(0, 0, 512, 300);
  ctx.fillText(text, 0, 200);
  const pixels = ctx.getImageData(0, 0, 512, 300).data;
  let first = 3;
  let last = pixels.length - 1;
  while (first < pixels.length && !pixels[first]) first += 4;
  while (last >= first && !pixels[last]) last -= 4;
  if (first > last) return null;
  return { ascent: 200 - Math.floor(first / 2048), descent: Math.floor(last / 2048) + 1 - 200 };
};

export const sampleMetrics = (ctx, font) => {
  ctx.font = font;
  const caps = inkBounds(ctx, "HIO");
  const height = caps && caps.ascent + caps.descent;
  if (!(height > 0)) return null;
  // Match cap height, leaving room above and below for accents and tails.
  const extent = inkBounds(ctx, "ÁHgyp") || caps;
  const scale = Math.max(0.5, Math.min(2, 72 / height, 135 / (extent.ascent + extent.descent)));
  const box = ctx.measureText("HIO");
  const baseline = (box.fontBoundingBoxAscent - box.fontBoundingBoxDescent) / 2;
  const shift = Number.isFinite(baseline) ? ((extent.ascent - extent.descent) / 2 - baseline) * scale / EM : 0;
  return { scale, shift };
};

// Only mounted rows and visible Font FindeR cards pass a family. A late
// font load must not resize another variant that has since taken its place.
const FontSample = ({ family, size, normalize, className, children }) => {
  const sample = React.useRef(null);
  const [measured, setMeasured] = React.useState(null);
  React.useEffect(() => {
    const doc = sample.current?.ownerDocument;
    if (!normalize || !family || !doc?.fonts?.load) return;
    let active = true;
    const font = EM + "px " + family;
    // A React effect can run before Studio's MutationObserver has replaced
    // local() with the actual web font URL. Let it process the new rules.
    Promise.resolve().then(() => active && doc.fonts.load(font, "HIOÁgyp")).then((faces) => {
      if (!active) return;
      // Cache by the loaded face, not the alias. A style edit can reuse
      // an alias for a different font, and detached Studio panels own a document.
      const face = faces[0];
      let metrics = face && measurements.get(face);
      if (!metrics) {
        let context = canvases.get(doc);
        if (!context) {
          const canvas = doc.createElement("canvas");
          canvas.width = 512;
          canvas.height = 300;
          context = canvas.getContext("2d");
          canvases.set(doc, context);
        }
        metrics = sampleMetrics(context, font);
        if (face && metrics) measurements.set(face, metrics);
      }
      if (metrics) setMeasured({ family, ...metrics });
    }).catch(() => {}); // Missing or unavailable font: keep the requested size.
    return () => { active = false; };
  }, [family, normalize]);

  const metrics = normalize && measured?.family === family ? measured : null;
  const line = sampleLineHeight(size);
  return (
    <span
      ref={sample}
      className={className}
      style={{
        fontFamily: family,
        fontSize: size * (metrics ? metrics.scale : 1),
        lineHeight: line + "px",
        height: line,
      }}
    >
      <span style={metrics?.shift ? { position: "relative", top: size * metrics.shift } : undefined}>{children}</span>
    </span>
  );
};

export default FontSample;
