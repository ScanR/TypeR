import React from "react";
import { createPortal } from "react-dom";

// Detached Studio panels own their document. Measure after translations wrap,
// including the panel's zoom, before the first paint.
export const menuAnchor = (event) => {
  event.preventDefault();
  event.stopPropagation();
  const target = event.currentTarget;
  return { doc: target.ownerDocument, x: event.clientX, y: event.clientY, target };
};

export const ContextMenu = ({ anchor, close, children }) => {
  const ref = React.useRef(null);
  React.useLayoutEffect(() => {
    const node = ref.current;
    const doc = anchor.doc;
    const view = doc.defaultView;
    const scale = Number(doc.documentElement.style.zoom) || 1;
    const width = view.innerWidth / scale;
    const height = view.innerHeight / scale;
    node.style.maxWidth = Math.max(1, width - 8) + "px";
    node.style.maxHeight = Math.max(1, height - 8) + "px";
    node.style.left = Math.max(4, Math.min(anchor.x / scale, width - node.offsetWidth - 4)) + "px";
    node.style.top = Math.max(4, Math.min(anchor.y / scale, height - node.offsetHeight - 4)) + "px";
    const outside = (e) => { if (!node.contains(e.target)) close(); };
    const key = (e) => {
      if (e.key === "Escape" || e.key === "Tab") {
        close();
        if (anchor.target.isConnected) anchor.target.focus();
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const items = Array.from(node.querySelectorAll("button:not(:disabled)"));
        const index = items.indexOf(doc.activeElement);
        const next = e.key === "ArrowDown" ? index + 1 : Math.max(0, index) - 1;
        if (items.length) items[(next + items.length) % items.length].focus();
      } else return;
      e.stopPropagation();
      e.preventDefault();
    };
    doc.addEventListener("mousedown", outside, true);
    doc.addEventListener("keydown", key, true);
    view.addEventListener("blur", close);
    view.addEventListener("resize", close);
    return () => {
      doc.removeEventListener("mousedown", outside, true);
      doc.removeEventListener("keydown", key, true);
      view.removeEventListener("blur", close);
      view.removeEventListener("resize", close);
    };
  }, [anchor, close]);
  return createPortal(
    <div ref={ref} className="style-context-menu hostBgdLight hostBrdContrast" role="menu"
      style={{ width: 218, overflowY: "auto", overflowWrap: "anywhere" }}
      onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}>
      {children}
    </div>, anchor.doc.body
  );
};
