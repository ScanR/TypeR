import "./main.scss";

import React from "react";
import { readStorage, writeToStorage, resizeTextArea } from "../../utils";
import { useContext } from "../../context";
import Modal from "../modal/modal";
import TextBlock from "../textBlock/textBlock";
import TabBar from "../tabBar/tabBar";
import PreviewBlock from "../previewBlock/previewBlock";
import StylesBlock from "../stylesBlock/stylesBlock";
import AppFooter from "../footer/footer";
import PasteOnClick from "../../pasteOnClick";
import { PanelPart, usePartHosts } from "../../panelParts";

const minMiddleHeight = 100;
const minBottomHeight = 70;
const minPreviewHeight = 80;
const maxPreviewHeight = 300;

// Pointer positions are viewport coordinates, the flex items use layout pixels.
const dragDistance = (app, delta) => delta * (app.clientHeight / window.innerHeight || 1);

// The performance tip occupies a full flex row. Legacy CEP emulates the
// row gap with a bottom margin on each item.
const performanceTipHeight = (top) => {
  const tip = top.querySelector(".preview-top_textshaper-performance-tip");
  if (!tip) return 0;
  const row = window.getComputedStyle(tip.parentElement);
  const margin = parseFloat(window.getComputedStyle(tip).marginBottom) || 0;
  const gap = tip.offsetTop ? parseFloat(row.rowGap) || 0 : parseFloat(row.marginBottom) || 0;
  return tip.offsetHeight + margin + gap;
};

// Clamp the requested (or stored) text block height to the window. The stored
// height must be clamped too, otherwise a height saved in a taller window can
// push the middle block to zero after a restart.
export const resolveBottomHeight = (requested, stored, maxBottomHeight) => {
  let value = Number(requested || stored) || minBottomHeight;
  if (value < minBottomHeight) value = minBottomHeight;
  if (value > maxBottomHeight) value = maxBottomHeight;
  return value;
};

const ResizeableCont = React.memo(function ResizeableCont() {
  const context = useContext((state) => ({
    uiLayout: state.uiLayout,
    textShapeRPerformanceTipVisible: state.textShapeRPerformanceTipVisible,
  }));
  const uiLayout = context.state.uiLayout;
  const { order, visible, sizes } = uiLayout;
  const appBlock = React.useRef();
  const topBlock = React.useRef();
  const bottomBlock = React.useRef();
  const topDraggingRef = React.useRef(false);
  const draggingRef = React.useRef(false);
  const topResizeStartYRef = React.useRef(0);
  const topResizeStartHRef = React.useRef(0);
  const topHeightRef = React.useRef(sizes.previewHeight);
  const resizeStartYRef = React.useRef(0);
  const resizeStartHRef = React.useRef(0);
  const bottomHeightRef = React.useRef(0);
  const appHeightRef = React.useRef(0);

  // A part shown in a window of its own (TypeR Studio, panelParts.js) leaves
  // its place here; one asked for there shows even if hidden here
  const hosts = usePartHosts();
  const textShown = visible.text && !hosts.text;
  const stylesShown = visible.styles && !hosts.styles;
  const previewMounted = visible.preview || !!hosts.actions || !!hosts.shaper;
  // The resizable block is TextShapeR's: without it, the buttons take their own height
  const previewSized = visible.preview && !hosts.shaper;
  const previewButtonsOnly = visible.preview && !!hosts.shaper && !hosts.actions;

  const topHeight = previewSized ? sizes.previewHeight : 0;
  // When the styles block sits above the text block, dragging the divider
  // down must grow it instead of shrinking it
  const stylesBelowText = order.indexOf("styles") > order.indexOf("text");

  const startTopResize = (e) => {
    if (!topBlock.current || document.documentElement.clientHeight <= 450) return;
    e.preventDefault();
    topResizeStartHRef.current = topBlock.current.offsetHeight - performanceTipHeight(topBlock.current);
    topResizeStartYRef.current = e.pageY;
    topDraggingRef.current = true;
    appBlock.current?.classList.add("is-resizing");
  };

  const startBottomResize = (e) => {
    if (!bottomBlock.current) return;
    resizeStartHRef.current = bottomBlock.current.offsetHeight;
    resizeStartYRef.current = e.pageY;
    draggingRef.current = true;
    appBlock.current?.classList.add("is-resizing");
  };

  const stopTopResize = () => {
    if (!topDraggingRef.current) return;
    topDraggingRef.current = false;
    appBlock.current?.classList.remove("is-resizing");
    context.dispatch({
      type: "setUiLayout",
      layout: {
        ...uiLayout,
        sizes: {
          ...sizes,
          previewHeight: topHeightRef.current,
        },
      },
    });
  };

  const stopBottomResize = () => {
    if (draggingRef.current) {
      writeToStorage({ bottomHeight: bottomHeightRef.current });
      draggingRef.current = false;
      appBlock.current?.classList.remove("is-resizing");
    }
  };

  const applyTopHeight = () => {
    // Keep the entire saved preview available below the temporary tip.
    const top = topBlock.current;
    top.style.minHeight = (topHeightRef.current + performanceTipHeight(top)) + "px";
  };

  const setTopSize = (height) => {
    if (!topBlock.current || !previewSized) return;
    const requestedHeight = height ?? sizes.previewHeight;
    const bottomHeight = stylesShown && textShown && bottomBlock.current
      ? bottomBlock.current.offsetHeight
      : 0;
    const availableHeight = appHeightRef.current - bottomHeight - minMiddleHeight;
    const upperBound = Math.max(minPreviewHeight, Math.min(maxPreviewHeight, availableHeight));
    topHeightRef.current = Math.min(upperBound, Math.max(minPreviewHeight, requestedHeight));
    applyTopHeight();
    resizeTextArea(!!height);
  };

  const moveTopResize = (e) => {
    if (!topDraggingRef.current) return;
    e.preventDefault();
    const dy = dragDistance(appBlock.current, e.pageY - topResizeStartYRef.current);
    setTopSize(topResizeStartHRef.current + dy);
  };

  const moveBottomResize = (e) => {
    if (draggingRef.current) {
      e.preventDefault();
      const dy = dragDistance(appBlock.current, e.pageY - resizeStartYRef.current);
      const newHeight = resizeStartHRef.current + (stylesBelowText ? -dy : dy);
      setBottomSize(newHeight);
    }
  };

  const setBottomSize = (height) => {
    if (!bottomBlock.current) return;
    if (!textShown) {
      // Styles block takes the remaining space when the text block is hidden
      bottomBlock.current.style.height = "";
      return;
    }
    const previewHeight = topBlock.current?.offsetHeight || 0;
    const maxBottomHeight = Math.max(0, appHeightRef.current - previewHeight - minMiddleHeight);
    bottomHeightRef.current = resolveBottomHeight(height, readStorage("bottomHeight"), maxBottomHeight);
    bottomBlock.current.style.height = bottomHeightRef.current + "px";
    resizeTextArea(!!height);
  };

  const setAppSize = () => {
    // The fixed panel already fits the viewport at any root zoom. Reading
    // its own height avoids applying that zoom twice on older CEP engines.
    const app = appBlock.current;
    // The native UXP fallback has no fixed positioning.
    if (window.__typerInPanel) app.style.height = document.documentElement.clientHeight + "px";
    appHeightRef.current = app.clientHeight || document.documentElement.clientHeight;
    setTopSize();
    setBottomSize();
  };

  React.useLayoutEffect(() => {
    window.addEventListener("resize", setAppSize);
    setAppSize();

    // Tips can appear or close without a window resize.
    let observer;
    if (topBlock.current && typeof ResizeObserver === "function") {
      const actions = previewSized && topBlock.current.querySelector(".preview-top");
      observer = new ResizeObserver((entries) => {
        if (draggingRef.current || topDraggingRef.current) return;
        if (actions && entries.some(entry => entry.target === actions)) applyTopHeight();
        setBottomSize();
      });
      observer.observe(topBlock.current);
      if (actions) observer.observe(actions);
    }
    return () => {
      if (observer) observer.disconnect();
      window.removeEventListener("resize", setAppSize);
    };
  }, [previewMounted, previewSized, textShown, stylesShown, sizes.previewHeight,
    context.state.textShapeRPerformanceTipVisible, hosts.actions]);

  // Recompute block sizes after the root zoom takes effect
  React.useLayoutEffect(() => {
    const scale = (sizes.uiScale || 100) / 100;
    document.documentElement.style.zoom = scale === 1 ? "" : String(scale);
    window.dispatchEvent(new Event("resize"));
  }, [sizes.uiScale]);

  const divider = textShown ? (
    <div className="middle-divider" onMouseDown={startBottomResize}>
      <div></div>
    </div>
  ) : null;

  const blocks = {
    preview: previewMounted ? (
      <React.Fragment key="preview">
        <div
          className="top-block preview-block"
          ref={topBlock}
          style={previewSized ? { minHeight: topHeight } : previewButtonsOnly ? undefined : { display: "none" }}
        >
          <PreviewBlock />
        </div>
        {previewSized && (
          <div className="top-divider" onMouseDown={startTopResize}>
            <div></div>
          </div>
        )}
      </React.Fragment>
    ) : null,
    text: textShown ? (
      <React.Fragment key="text">
        {visible.tabBar !== false && <TabBar />}
        <TextBlock />
      </React.Fragment>
    ) : null,
    styles: stylesShown ? (
      <React.Fragment key="styles">
        {stylesBelowText && divider}
        <div className={"bottom-block styles-block" + (textShown ? "" : " m-grow")} ref={bottomBlock}>
          <StylesBlock />
        </div>
        {!stylesBelowText && divider}
      </React.Fragment>
    ) : null,
  };

  return (
    <div
      className="app-body app-viewport"
      ref={appBlock}
      onMouseMove={(e) => {
        moveTopResize(e);
        moveBottomResize(e);
      }}
      onMouseLeave={() => {
        stopTopResize();
        stopBottomResize();
      }}
      onMouseUp={() => {
        stopTopResize();
        stopBottomResize();
      }}
    >
      <Modal />
      <PasteOnClick />
      <div className="app-panels">{order.map((id) => blocks[id])}</div>
      {hosts.text && (
        <PanelPart part="text">
          {visible.tabBar !== false && <TabBar />}
          <TextBlock />
        </PanelPart>
      )}
      {hosts.styles && (
        <PanelPart part="styles">
          <div className="bottom-block styles-block m-grow">
            <StylesBlock />
          </div>
        </PanelPart>
      )}
      <div className="footer-block hostBrdTopContrast">
        <AppFooter />
      </div>
    </div>
  );
});

export default ResizeableCont;
