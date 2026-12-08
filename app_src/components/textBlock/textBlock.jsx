import { parsePageMarker } from "../../pageMarker";
import "./textBlock.scss";

import React from "react";
import PropTypes from "prop-types";
import { FiArrowRightCircle, FiBold, FiItalic, FiTarget } from "react-icons/fi";

import config from "../../config";
import { nativeAlert, locale, setActiveLayerText, resizeTextArea, scrollToLine, openFile, convertHtmlToMarkdown, parseMarkdownRuns } from "../../utils";
import { useContext } from "../../context";
import { notePerfRender } from "../../perfDebug";
import { formatMarkdownSelection, markdownKeepsPlainText } from "../../markdownFormatting";
import { changedRange, replaceUndoable } from "../../textAreaEdit";
import { createPageImageLookup, getImageForPage } from "../../pageImageMapping";
import { practiceTabIds, whatsNewSession } from "../../whatsNewSession";
import { measureRows, rowLayoutKey, rowStyleHeight, sameRowHeights } from "./rowLayout";

const escapeRegExp = (string) => string.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const textSelectionMirrorProperties = [
  "boxSizing", "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontVariant",
  "lineHeight", "letterSpacing", "wordSpacing", "textIndent", "textAlign", "textTransform",
  "direction", "tabSize", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
  "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
  "whiteSpace", "wordBreak", "overflowWrap",
];

const getTextAreaSelectionRects = (textArea) => {
  if (!textArea || typeof document === "undefined" || typeof window === "undefined") return [];
  const start = textArea.selectionStart;
  const end = textArea.selectionEnd;
  if (start === end) return [];

  // The script can be shown in a window of its own (panelParts.js)
  const doc = textArea.ownerDocument || document;
  const computed = (doc.defaultView || window).getComputedStyle(textArea);
  const mirrorParent = textArea.offsetParent || textArea.parentElement;
  if (!mirrorParent) return [];
  const mirror = doc.createElement("div");
  mirror.setAttribute("aria-hidden", "true");
  mirror.style.position = "absolute";
  mirror.style.visibility = "hidden";
  mirror.style.pointerEvents = "none";
  mirror.style.overflow = "hidden";
  mirror.style.left = `${textArea.offsetLeft}px`;
  mirror.style.top = `${textArea.offsetTop}px`;
  mirror.style.width = `${textArea.offsetWidth}px`;
  mirror.style.minHeight = `${textArea.offsetHeight}px`;
  textSelectionMirrorProperties.forEach((property) => {
    mirror.style[property] = computed[property];
  });

  mirror.appendChild(doc.createTextNode(textArea.value.slice(0, start)));
  const selected = doc.createElement("span");
  selected.textContent = textArea.value.slice(start, end);
  mirror.appendChild(selected);
  mirror.appendChild(doc.createTextNode(textArea.value.slice(end) || "\u200b"));
  mirrorParent.appendChild(mirror);

  let rects = [];
  try {
    // Photoshop's panel DOM (no WebView) has a Range without these: the
    // selected span's own box is the fallback
    const range = typeof doc.createRange === "function" ? doc.createRange() : null;
    if (range && typeof range.selectNodeContents === "function" && typeof range.getClientRects === "function") {
      range.selectNodeContents(selected);
      rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0);
    }
    if (!rects.length) {
      const rect = selected.getBoundingClientRect();
      if (rect.height > 0) rects = [rect];
    }
  } finally {
    mirror.remove();
  }
  return rects;
};

// Extracted memoized line component to avoid re-rendering every line on each render
const LineItem = React.memo(function LineItem({ line, direction, isCurrent, dispatch, renderHighlightedText, lineNum, height }) {
  const pageMarker = line.isPage !== undefined ? line.isPage : parsePageMarker(line.rawText);
  const className = "text-line" +
    (line.ignore ? " m-empty" : "") +
    (isCurrent ? " m-current" : "") +
    (pageMarker ? " m-page" : "");

  const handleSelect = React.useCallback(() => {
    dispatch({ type: "setCurrentLineIndex", index: line.rawIndex });
  }, [dispatch, line.rawIndex]);

  // The arrow of the current line moves on to the next one, as a paste does. The arrow of
  // another line only puts its text in the active layer: the current line stays where it is.
  const handleInsert = React.useCallback(() => {
    setActiveLayerText(line.text, null, direction, (ok) => {
      if (ok && isCurrent) {
        dispatch({ type: "nextLine", add: true });
      }
    });
  }, [dispatch, line.text, direction, isCurrent]);

  return (
    <div className={className} data-line-index={line.rawIndex} style={height ? { height: rowStyleHeight(height) } : undefined}>
      <div className="text-line-num" title={String(lineNum || "")}>{lineNum}</div>
      <div className="text-line-select" title={line.ignore ? "" : locale.selectLine}>
        {line.ignore ? " " : <FiTarget size={14} onClick={handleSelect} />}
      </div>
      <div className="text-line-text" dir={direction}>
        {line.ignorePrefix ? (
          <React.Fragment>
            <span className="text-line-ignore-prefix">{line.ignorePrefix}</span>
            {renderHighlightedText(line.rawText.slice(line.ignorePrefix.length))}
          </React.Fragment>
        ) : line.stylePrefix ? (
          <React.Fragment>
            <span className="text-line-style-prefix" style={{ background: line.style?.prefixColor || config.defaultPrefixColor }}>
              {line.stylePrefix}
            </span>
            {renderHighlightedText(line.rawText.slice(line.stylePrefix.length))}
          </React.Fragment>
        ) : (
          renderHighlightedText(line.rawText)
        )}
      </div>
      <div className="text-line-insert" title={line.ignore ? "" : locale.insertText}>
        {line.ignore ? " " : <FiArrowRightCircle size={14} onClick={handleInsert} />}
      </div>
    </div>
  );
});
LineItem.propTypes = {
  line: PropTypes.object.isRequired,
  direction: PropTypes.string.isRequired,
  isCurrent: PropTypes.bool.isRequired,
  dispatch: PropTypes.func.isRequired,
  renderHighlightedText: PropTypes.func.isRequired,
  lineNum: PropTypes.oneOfType([PropTypes.string, PropTypes.number]).isRequired,
  height: PropTypes.number,
};

// TypeR in Photoshop's own panel DOM, without a WebView (uxp-src/host/inPanel.js):
// the textarea is a native field there, opaque and drawn above the page, so it
// cannot lie transparent over the highlighted lines. It is shown only while
// editing, over the visible part of the sheet, from a click on the text.
const IN_PANEL = typeof document !== "undefined" && document.documentElement.classList.contains("typer-inpanel");

// Where a raw line of the script starts in its text
const rawLineOffset = (text, rawIndex) => {
  let offset = 0;
  for (let index = 0; index < rawIndex; index++) {
    const next = text.indexOf("\n", offset);
    if (next === -1) return text.length;
    offset = next + 1;
  }
  return offset;
};

const TextBlock = React.memo(function TextBlock() {
  notePerfRender("TextBlock");
  const context = useContext((state) => ({
    direction: state.direction,
    interpretMarkdown: state.interpretMarkdown,
    text: state.text,
    currentLineIndex: state.currentLineIndex,
    ignoreTags: state.ignoreTags,
    lines: state.lines,
    images: state.images,
    autoClosePSD: state.autoClosePSD,
    autoScrollText: state.autoScrollText,
    currentTabId: state.currentTabId,
  }));
  const direction = context.state.direction || "ltr";
  const markdownEnabled = context.state.interpretMarkdown !== false;
  const [focused, setFocused] = React.useState(false);
  const [selection, setSelection] = React.useState({ start: 0, end: 0 });
  const [formatToolbarPosition, setFormatToolbarPosition] = React.useState(null);
  const lastOpenedPath = React.useRef(null);
  const textAreaRef = React.useRef(null);
  const formatToolbarRef = React.useRef(null);
  const linesRef = React.useRef(null);
  const rowMirrorRef = React.useRef(null);
  const rowMeasureRef = React.useRef(null);
  const overlayRef = React.useRef(null);
  const [rowMetricsKey, setRowMetricsKey] = React.useState("");
  const [fontRevision, setFontRevision] = React.useState(0);
  const [rowLayout, setRowLayout] = React.useState(null);
  const [viewport, setViewport] = React.useState({ top: 0, height: 600 });
  const scrollFrameRef = React.useRef(null);
  const pageImageLookup = React.useMemo(
    () => createPageImageLookup(context.state.images),
    [context.state.images]
  );

  // Fix: only resize when text changes, not on every render
  React.useEffect(resizeTextArea, [context.state.text]);

  // The textarea must always match the rendered lines' height: if it goes
  // stale (panel re-shown, UI zoom, markdown/ignore-tags toggles, rewrap),
  // the .text-lines layer keeps the clicks and the textarea becomes
  // uneditable. Observe the lines block so every height change re-syncs.
  React.useEffect(() => {
    if (typeof ResizeObserver === "undefined" || !linesRef.current) return undefined;
    const observer = new ResizeObserver(() => resizeTextArea(true));
    observer.observe(linesRef.current);
    return () => observer.disconnect();
  }, []);

  React.useEffect(() => {
    if (context.state.autoScrollText === false) return undefined;
    return scrollToLine(context.state.currentLineIndex, 1000);
  }, [context.state.currentLineIndex, context.state.autoScrollText]);

  const ignoreTags = React.useMemo(
    () => (context.state.ignoreTags || []).filter((tag) => tag),
    [context.state.ignoreTags]
  );
  const ignoreTagsPattern = React.useMemo(() => {
    if (!ignoreTags.length) return null;
    const pattern = ignoreTags.map((tag) => escapeRegExp(tag)).join("|");
    return pattern || null;
  }, [ignoreTags]);

  // Memoize the RegExp so it's not recreated on every renderHighlightedText call
  const ignoreTagsRegex = React.useMemo(() => {
    if (!ignoreTagsPattern) return null;
    return new RegExp(`(${ignoreTagsPattern})`, "g");
  }, [ignoreTagsPattern]);

  const renderMarkdownText = React.useCallback(
    (text, keyPrefix = "md") => {
      if (!markdownEnabled) return text;
      const parsed = parseMarkdownRuns(text);
      if (!parsed.hasFormatting) {
        return parsed.text;
      }
      return parsed.runs.map((run, index) => {
        const runStyle = {};
        if (run.bold) runStyle.fontWeight = "bold";
        if (run.italic) runStyle.fontStyle = "italic";
        return (
          <span key={`${keyPrefix}-${index}`} style={runStyle}>
            {run.text}
          </span>
        );
      });
    },
    [markdownEnabled]
  );

  const renderMarkdownOverlay = React.useCallback(
    (text) => {
      if (!markdownEnabled) return text;
      const parsed = parseMarkdownRuns(text || "");
      const segments = parsed.overlaySegments || [];
      if (!segments.length) return text;
      return segments.map((segment, index) => {
        const style = {};
        if (segment.bold) style.fontWeight = "bold";
        if (segment.italic) style.fontStyle = "italic";
        if (segment.hidden) style.visibility = "hidden";
        return (
          <span key={`overlay-${index}`} style={style}>
            {segment.text || " "}
          </span>
        );
      });
    },
    [markdownEnabled]
  );

  const renderHighlightedText = React.useCallback(
    (text) => {
      if (text === undefined || text === null || text === "") {
        return <span>{" "}</span>;
      }
      if (!ignoreTagsRegex) {
        return <span>{renderMarkdownText(text)}</span>;
      }
      const parts = text.split(ignoreTagsRegex);
      const nodes = parts.map((part, index) => {
        if (!part) return null;
        if (index % 2 === 1) {
          return (
            <span key={`ignore-${index}`} className="text-line-ignore-tag">
              {part}
            </span>
          );
        }
        return (
          <React.Fragment key={`text-${index}`}>
            {renderMarkdownText(part, `md-${index}`)}
          </React.Fragment>
        );
      });
      const hasContent = nodes.some((node) => node !== null);
      if (!hasContent) {
        return <span>{" "}</span>;
      }
      return nodes;
    },
    [ignoreTagsRegex, renderMarkdownText]
  );

  React.useEffect(() => {
    if (!context.state.images || !context.state.images.length) return undefined;
    let active = true;
    let image = context.state.images[0] || null;
    for (const line of context.state.lines) {
      if (line.ignore) {
        const page = line.isPage !== undefined ? line.isPage : parsePageMarker(line.rawText);
        const pageImage = page
          ? getImageForPage(context.state.images, page, pageImageLookup)
          : null;
        if (pageImage) image = pageImage;
      }
      if (line.rawIndex === context.state.currentLineIndex) {
        break;
      }
    }
    if (image && image.path !== lastOpenedPath.current) {
      // Auto close saves the page it leaves: never the practice page of a tour
      const onPracticePage = whatsNewSession.active && practiceTabIds().indexOf(context.state.currentTabId) !== -1;
      openFile(image.path, context.state.autoClosePSD && !onPracticePage, (result) => {
        if (!active || result.superseded) return;
        if (!result.ok) {
          nativeAlert(locale.errorOpenPage.replace("{path}", image.path), locale.errorTitle, true);
          return;
        }
        lastOpenedPath.current = image.path;
        context.dispatch({ type: "clearSelections", preserveLine: true });
        context.dispatch({ type: "setLastOpenedImagePath", path: image.path });
      });
    }
    return () => { active = false; };
  }, [context.state.currentLineIndex, context.state.autoClosePSD, context.state.images, context.state.lines, pageImageLookup]);

  // Precompute line numbers (handles the cumulative page counter)
  const linesWithNums = React.useMemo(() => {
    return context.state.lines.map((line) => {
      let lineNum;
      if (line.ignore) {
        const page = line.isPage !== undefined ? line.isPage : parsePageMarker(line.rawText);
        const currentImage = page
          ? getImageForPage(context.state.images, page, pageImageLookup)
          : null;
        if (currentImage) {
          lineNum = currentImage.name;
        } else {
          lineNum = " ";
        }
      } else {
        lineNum = line.index;
      }
      return { line, lineNum };
    });
  }, [context.state.lines, context.state.images, pageImageLookup]);

  // Panel resizes rewrap the text without any state change, and the scrollbar
  // appearing narrows it too: follow the mirror's metrics, including zoom. Deferred
  // out of the notification, as the new row heights can resize what is observed.
  React.useEffect(() => {
    const mirror = rowMirrorRef.current;
    if (!mirror) return undefined;
    let timer = null;
    const syncMetrics = () => {
      timer = null;
      setRowMetricsKey(mirror.clientWidth ? rowLayoutKey(mirror) : "");
    };
    const requestSync = () => {
      if (!timer) timer = setTimeout(syncMetrics, 0);
    };
    const fonts = mirror.ownerDocument.fonts;
    const onFontsLoaded = () => {
      rowMeasureRef.current = null;
      setFontRevision((revision) => revision + 1);
    };
    // Moving the panel to another monitor needn't resize its CSS viewport.
    // Re-arm the query after each change so subsequent monitor moves work too.
    let densityQuery = null;
    const onDensityChanged = () => {
      if (densityQuery) densityQuery.removeListener(onDensityChanged);
      densityQuery = window.matchMedia ? window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`) : null;
      if (densityQuery) densityQuery.addListener(onDensityChanged);
      requestSync();
    };
    syncMetrics();
    onDensityChanged();
    window.addEventListener("resize", requestSync);
    if (fonts && fonts.addEventListener) fonts.addEventListener("loadingdone", onFontsLoaded);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(requestSync);
    if (observer) {
      observer.observe(mirror);
      if (overlayRef.current) observer.observe(overlayRef.current);
    }
    return () => {
      window.removeEventListener("resize", requestSync);
      if (fonts && fonts.removeEventListener) fonts.removeEventListener("loadingdone", onFontsLoaded);
      if (densityQuery) densityQuery.removeListener(onDensityChanged);
      if (observer) observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, []);

  // Keep only the rows near the viewport mounted, sized from the mirror. The
  // spacers then preserve the highlight layer's geometry for the others.
  // Key on state.text rather than state.lines so pastes updating only
  // usedLineStyles never force a layout pass.
  const latestLinesRef = React.useRef(context.state.lines);
  latestLinesRef.current = context.state.lines;
  React.useLayoutEffect(() => {
    const mirror = rowMirrorRef.current;
    // A hidden panel measures 0: keep the layout until it is shown again
    if (!mirror || !mirror.clientWidth) return;
    const measured = measureRows(mirror, latestLinesRef.current.map((line) => line.rawText), rowMeasureRef.current);
    rowMeasureRef.current = measured;
    setRowLayout((current) => (sameRowHeights(current, measured) ? current : measured));
  }, [context.state.text, rowMetricsKey, fontRevision]);

  React.useEffect(() => {
    const scrollContainer = linesRef.current?.parentElement;
    if (!scrollContainer || linesWithNums.length < 200) return undefined;
    const updateViewport = () => {
      scrollFrameRef.current = null;
      setViewport((current) => {
        const next = { top: scrollContainer.scrollTop, height: scrollContainer.clientHeight };
        return current.top === next.top && current.height === next.height ? current : next;
      });
    };
    const onScroll = () => {
      if (!scrollFrameRef.current) scrollFrameRef.current = requestAnimationFrame(updateViewport);
    };
    updateViewport();
    scrollContainer.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", updateViewport);
    // The panel splitters resize the block without resizing the window
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onScroll);
    if (observer) observer.observe(scrollContainer);
    return () => {
      scrollContainer.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", updateViewport);
      if (observer) observer.disconnect();
      if (scrollFrameRef.current) cancelAnimationFrame(scrollFrameRef.current);
      scrollFrameRef.current = null;
    };
  }, [linesWithNums.length]);

  const virtualWindow = React.useMemo(() => {
    // Right after an edit the layout may still describe the previous line
    // count: the measuring effect corrects it before anything is painted.
    const count = rowLayout ? Math.min(linesWithNums.length, rowLayout.heights.length) : 0;
    if (!count || linesWithNums.length < 200) {
      return { start: 0, end: linesWithNums.length, top: 0, bottom: 0 };
    }
    const overscan = 450;
    const minY = Math.max(0, viewport.top - overscan);
    const maxY = viewport.top + viewport.height + overscan;
    let low = 0;
    let high = count;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (rowLayout.offsets[middle + 1] < minY) low = middle + 1;
      else high = middle;
    }
    const start = Math.min(low, count - 1);
    low = start;
    high = count;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (rowLayout.offsets[middle] <= maxY) low = middle + 1;
      else high = middle;
    }
    const end = Math.max(start + 1, low);
    return {
      start,
      end,
      top: rowLayout.offsets[start],
      bottom: Math.max(0, rowLayout.total - rowLayout.offsets[end]),
    };
  }, [linesWithNums.length, rowLayout, viewport]);
  React.useLayoutEffect(() => {
    if (linesRef.current) linesRef.current.__typerRowLayout = rowLayout;
  }, [rowLayout]);

  const handlePaste = React.useCallback(
    (event) => {
      const clipboard = event.clipboardData;
      if (!clipboard) return;
      if (!markdownEnabled) return;
      const html = clipboard.getData("text/html");
      if (!html) return;
      const markdown = convertHtmlToMarkdown(html);
      if (!markdown) return;
      const plainText = clipboard.getData("text/plain") || "";
      if (markdown === plainText) return;
      // An HTML copy that lacks a part of the text: the plain paste has it all
      if (!markdownKeepsPlainText(markdown, plainText)) return;

      event.preventDefault();
      const currentText = context.state.text || "";
      const textArea = textAreaRef.current;
      const start = textArea ? textArea.selectionStart : currentText.length;
      const end = textArea ? textArea.selectionEnd : currentText.length;
      // Typed into the field, so that Ctrl+Z undoes this paste and nothing else
      if (replaceUndoable(textArea, start, end, markdown)) return;
      const nextText = currentText.slice(0, start) + markdown + currentText.slice(end);
      context.dispatch({ type: "setText", text: nextText });
      requestAnimationFrame(() => {
        if (!textArea) return;
        const cursor = start + markdown.length;
        textArea.selectionStart = cursor;
        textArea.selectionEnd = cursor;
      });
    },
    [context.state.text, context.dispatch, markdownEnabled]
  );

  const handleTextChange = React.useCallback(
    (e) => context.dispatch({ type: "setText", text: e.target.value }),
    [context.dispatch]
  );

  const updateSelection = React.useCallback(() => {
    const textArea = textAreaRef.current;
    if (!textArea) return;
    const start = textArea.selectionStart;
    const end = textArea.selectionEnd;
    setSelection((current) => {
      if (current.start === start && current.end === end) return current;
      // Caret movement with no selection doesn't show the formatting toolbar
      if (start === end && current.start === current.end) return current;
      return { start, end };
    });
  }, []);

  const applySelectionFormat = React.useCallback(
    (format) => {
      const textArea = textAreaRef.current;
      if (!markdownEnabled || !textArea || textArea.selectionStart === textArea.selectionEnd) return;
      const result = formatMarkdownSelection(
        context.state.text || "",
        textArea.selectionStart,
        textArea.selectionEnd,
        format
      );
      const edit = changedRange(context.state.text || "", result.text);
      if (!replaceUndoable(textArea, edit.start, edit.end, edit.text)) context.dispatch({ type: "setText", text: result.text });
      setSelection({ start: result.selectionStart, end: result.selectionEnd });
      requestAnimationFrame(() => {
        if (!textAreaRef.current) return;
        textAreaRef.current.focus();
        textAreaRef.current.setSelectionRange(result.selectionStart, result.selectionEnd);
      });
    },
    [context.dispatch, context.state.text, markdownEnabled]
  );

  const handleFormatMouseDown = React.useCallback((event) => event.preventDefault(), []);
  const handleTextKeyDown = React.useCallback(
    (event) => {
      if (!markdownEnabled || !(event.ctrlKey || event.metaKey) || event.altKey) return;
      const key = String(event.key || "").toLowerCase();
      if (key !== "b" && key !== "i") return;
      if (!textAreaRef.current || textAreaRef.current.selectionStart === textAreaRef.current.selectionEnd) return;
      event.preventDefault();
      applySelectionFormat(key === "b" ? "bold" : "italic");
    },
    [applySelectionFormat, markdownEnabled]
  );

  // Parsing the whole script for the overlay is costly; skip it while focused
  // (when the overlay is hidden with m-hidden) and only redo it when unfocused.
  const overlayContent = React.useMemo(
    () => (focused ? null : renderMarkdownOverlay(context.state.text || "")),
    [renderMarkdownOverlay, context.state.text, focused]
  );
  const handleFocus = React.useCallback(() => setFocused(true), []);
  // In the panel's DOM: the raw line clicked, while the textarea is shown (IN_PANEL)
  const [inPanelEditing, setInPanelEditing] = React.useState(null);
  const handleBlur = React.useCallback(() => {
    setFocused(false);
    setSelection({ start: 0, end: 0 });
    if (IN_PANEL) setInPanelEditing(null);
  }, []);
  // A click anywhere on the sheet but its controls: UXP hit-tests the sheet
  // itself rather than the layers drawn over it, so it is listened to there
  React.useEffect(() => {
    const sheet = IN_PANEL && textAreaRef.current ? textAreaRef.current.parentElement : null;
    if (!sheet || inPanelEditing) return undefined;
    const onMouseDown = (event) => {
      let rawIndex = -1;
      for (let node = event.target; node && node !== sheet.parentNode; node = node.parentNode) {
        const classes = node.classList;
        if (classes && (classes.contains("text-line-select") || classes.contains("text-line-insert") || classes.contains("text-format-toolbar") || classes.contains("text-area"))) return;
        if (node.getAttribute && node.getAttribute("data-line-index") !== null && rawIndex === -1) rawIndex = Number(node.getAttribute("data-line-index"));
      }
      setInPanelEditing({ rawIndex });
    };
    sheet.addEventListener("mousedown", onMouseDown);
    return () => sheet.removeEventListener("mousedown", onMouseDown);
  }, [inPanelEditing]);
  React.useLayoutEffect(() => {
    const textArea = textAreaRef.current;
    if (!IN_PANEL || !inPanelEditing || !textArea) return;
    const sheet = textArea.parentElement;
    // A native field: its box is set in pixels (it ignores left/right with auto width)
    textArea.style.top = (sheet ? sheet.scrollTop : 0) + "px";
    textArea.style.height = (sheet ? sheet.clientHeight : 300) + "px";
    textArea.style.width = Math.max(80, (sheet ? sheet.clientWidth : 300) - 70) + "px";
    textArea.focus();
    if (inPanelEditing.rawIndex >= 0) {
      const offset = rawLineOffset(textArea.value, inPanelEditing.rawIndex);
      try { textArea.setSelectionRange(offset, offset); } catch (error) { /* not supported */ }
    }
  }, [inPanelEditing]);
  const hasSelection = markdownEnabled && focused && selection.end > selection.start;

  const updateFormatToolbarPosition = React.useCallback(() => {
    const textArea = textAreaRef.current;
    if (!textArea || textArea.selectionStart === textArea.selectionEnd) {
      setFormatToolbarPosition(null);
      return;
    }
    const blockRect = textArea.parentElement.getBoundingClientRect();
    const selectionRect = getTextAreaSelectionRects(textArea).find((rect) => (
      rect.bottom >= blockRect.top && rect.top <= blockRect.bottom
    ));
    if (!selectionRect) {
      setFormatToolbarPosition(null);
      return;
    }

    const toolbarWidth = formatToolbarRef.current?.offsetWidth || 58;
    const toolbarHeight = formatToolbarRef.current?.offsetHeight || 28;
    const selectionCenter = selectionRect.left + selectionRect.width / 2;
    const left = Math.max(
      toolbarWidth / 2 + 4,
      Math.min(window.innerWidth - toolbarWidth / 2 - 4, selectionCenter)
    );
    const aboveTop = selectionRect.top - 6;
    const below = aboveTop - toolbarHeight < 4;
    setFormatToolbarPosition({
      left,
      top: below ? selectionRect.bottom + 6 : aboveTop,
      below,
    });
  }, []);

  React.useLayoutEffect(() => {
    if (!hasSelection) {
      setFormatToolbarPosition(null);
      return undefined;
    }
    const textArea = textAreaRef.current;
    const scrollContainer = textArea?.parentElement;
    let frame = null;
    const update = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(updateFormatToolbarPosition);
    };
    updateFormatToolbarPosition();
    update();
    scrollContainer?.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      scrollContainer?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [context.state.text, hasSelection, selection.end, selection.start, updateFormatToolbarPosition]);

  return (
    <React.Fragment>
      <div className="text-lines" ref={linesRef}>
        {virtualWindow.top > 0 && <div className="text-lines-spacer" style={{ height: virtualWindow.top }} />}
        {linesWithNums.slice(virtualWindow.start, virtualWindow.end).map(({ line, lineNum }) => (
          <LineItem
            key={line.rawIndex}
            line={line}
            direction={direction}
            isCurrent={context.state.currentLineIndex === line.rawIndex}
            dispatch={context.dispatch}
            renderHighlightedText={renderHighlightedText}
            lineNum={lineNum}
            height={rowLayout && rowLayout.heights[line.rawIndex]}
          />
        ))}
        {virtualWindow.bottom > 0 && <div className="text-lines-spacer" style={{ height: virtualWindow.bottom }} />}
      </div>
      <div ref={overlayRef} className={"text-area-overlay" + (focused ? " m-hidden" : "")} dir={direction}>
        {overlayContent}
      </div>
      <div ref={rowMirrorRef} className="text-area-overlay text-row-mirror" dir={direction} aria-hidden="true" />
      <textarea
        ref={textAreaRef}
        className={"text-area" + (focused ? " m-focused" : "") + (inPanelEditing ? " m-inpanel-editing" : "")}
        dir={direction}
        value={context.state.text}
        onChange={handleTextChange}
        onPaste={handlePaste}
        onSelect={updateSelection}
        onKeyUp={updateSelection}
        onMouseUp={updateSelection}
        onKeyDown={handleTextKeyDown}
        onFocus={handleFocus}
        onBlur={handleBlur}
      />
      {hasSelection && formatToolbarPosition && (
        <div
          ref={formatToolbarRef}
          className={"text-format-toolbar" + (formatToolbarPosition.below ? " m-below" : "")}
          role="toolbar"
          style={{ left: formatToolbarPosition.left, top: formatToolbarPosition.top }}
        >
          <button
            type="button"
            onMouseDown={handleFormatMouseDown}
            onClick={() => applySelectionFormat("bold")}
            title={`${locale.textFormatBold || "Bold"} (Ctrl+B)`}
            aria-label={locale.textFormatBold || "Bold"}
          >
            <FiBold size={13} />
          </button>
          <button
            type="button"
            onMouseDown={handleFormatMouseDown}
            onClick={() => applySelectionFormat("italic")}
            title={`${locale.textFormatItalic || "Italic"} (Ctrl+I)`}
            aria-label={locale.textFormatItalic || "Italic"}
          >
            <FiItalic size={13} />
          </button>
        </div>
      )}
      {!context.state.lines.length && !focused && (
        <div className="text-message" dir={direction}>
          <div>{locale.pasteTextHint}</div>
        </div>
      )}
    </React.Fragment>
  );
});

export default TextBlock;
