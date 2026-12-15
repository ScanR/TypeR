// TypeR Studio can show a part of the panel in a window of its own: the
// script, the styles, TextShapeR or the Insert / Center buttons, each beside
// the app's other panels. It is still this panel, with its one state: the part
// is drawn into the element Studio gives it (a React portal, in another
// document of the same origin) instead of its place here, and comes back here
// when Studio takes the element back. Photoshop never asks: nothing changes.
//
// Studio reaches it through window.__typerParts:
//   attach(part, element)  the part shows in `element` from now on
//   release(part)          the part comes back to the panel
// "typer-parts-ready" is sent on the panel's window once it can be asked.

import React from "react";
import ReactDOM from "react-dom";

export const PANEL_PARTS = ["actions", "shaper", "text", "styles"];

let hosts = {};
// Studio's way to open a part in a panel of its own: { label, detach(part, rect) }
let detacher = null;
const listeners = new Set();
const observers = {};

const notify = () => listeners.forEach((listener) => listener(hosts));

// The panel lays itself out again when its window is resized (main.jsx, the
// script's rows, TextShapeR's previews): a part's window being resized counts
const watchSize = (part, element) => {
  if (observers[part]) observers[part].disconnect();
  delete observers[part];
  const View = element && element.ownerDocument && element.ownerDocument.defaultView;
  if (!View || typeof View.ResizeObserver !== "function") return;
  const observer = new View.ResizeObserver(() => window.dispatchEvent(new Event("resize")));
  observer.observe(element);
  observers[part] = observer;
};

const attach = (part, element) => {
  if (!PANEL_PARTS.includes(part) || !element || hosts[part] === element) return;
  hosts = Object.assign({}, hosts, { [part]: element });
  watchSize(part, element);
  notify();
};

const release = (part) => {
  if (!hosts[part]) return;
  const next = Object.assign({}, hosts);
  delete next[part];
  hosts = next;
  watchSize(part, null);
  notify();
};

const hostElements = () => PANEL_PARTS.map((part) => hosts[part]).filter(Boolean);

// The panel's own element, wherever its part is shown
export const queryPanel = (selector) => {
  const here = document.querySelector(selector);
  if (here) return here;
  for (const host of hostElements()) {
    const found = host.querySelector(selector);
    if (found) return found;
  }
  return null;
};

export const panelElementById = (id) => {
  const here = document.getElementById(id);
  if (here) return here;
  for (const host of hostElements()) {
    const found = host.ownerDocument.getElementById(id);
    if (found && host.contains(found)) return found;
  }
  return null;
};

// The panel's document, and those its parts are shown in
export const panelDocuments = () => {
  const docs = [document];
  hostElements().forEach((host) => {
    if (host.ownerDocument && !docs.includes(host.ownerDocument)) docs.push(host.ownerDocument);
  });
  return docs;
};

export const usePartHosts = () => {
  const [current, setCurrent] = React.useState(hosts);
  React.useEffect(() => {
    listeners.add(setCurrent);
    setCurrent(hosts);
    return () => listeners.delete(setCurrent);
  }, []);
  return current;
};

const useDetacher = () => {
  const [current, setCurrent] = React.useState(detacher);
  React.useEffect(() => {
    const listener = () => setCurrent(detacher);
    listeners.add(listener);
    listener();
    return () => listeners.delete(listener);
  }, []);
  return current;
};

// Where each part stands in the panel, for its window to open just there
const PART_BLOCKS = {
  actions: [".preview-top"],
  shaper: [".preview-bottom"],
  text: [".tab-bar", ".script-find", ".middle-block.text-block"],
  styles: [".styles-block"],
};
const partRect = (part, from) => {
  const doc = from.ownerDocument;
  const boxes = PART_BLOCKS[part]
    .map((selector) => doc.querySelector(".app-body > " + selector) || doc.querySelector(selector))
    .filter(Boolean)
    .map((element) => element.getBoundingClientRect())
    .filter((box) => box.width && box.height);
  if (!boxes.length) return null;
  const left = Math.min(...boxes.map((box) => box.left));
  const top = Math.min(...boxes.map((box) => box.top));
  return { x: left, y: top, w: Math.max(...boxes.map((box) => box.right)) - left, h: Math.max(...boxes.map((box) => box.bottom)) - top };
};

// A small button, seen when the pointer is over its part, that opens the part in a panel of
// its own. Only where something can (TypeR Studio), and not in the part's own window.
export const DetachButton = ({ part }) => {
  const host = usePartHosts()[part];
  const current = useDetacher();
  if (!current || host) return null;
  return (
    <button
      type="button"
      className={"typer-detach typer-detach--" + part}
      title={current.label}
      aria-label={current.label}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        current.detach(part, partRect(part, event.currentTarget));
      }}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <rect x="5.5" y="2.5" width="8" height="8" />
        <path d="M2.5 5.5v8h8" />
      </svg>
    </button>
  );
};

// Its children where they stand in the panel, or in the part's own window
export const PanelPart = ({ part, inner, head, children }) => {
  const host = usePartHosts()[part];
  if (!host) return children === undefined ? null : children;
  return ReactDOM.createPortal(
    <div className={"app-body typer-part typer-part--" + part}>
      {head}
      {inner ? <div className={inner}>{children}</div> : children}
    </div>,
    host
  );
};

if (typeof window !== "undefined") {
  window.__typerParts = {
    parts: PANEL_PARTS.slice(),
    attach,
    release,
    attached: () => Object.keys(hosts),
    setDetacher(next) {
      detacher = next && typeof next.detach === "function" ? next : null;
      notify();
    },
  };
  try {
    window.dispatchEvent(new Event("typer-parts-ready"));
  } catch (error) {
    // Photoshop's oldest panels have no Event constructor, and no Studio either
  }
}
