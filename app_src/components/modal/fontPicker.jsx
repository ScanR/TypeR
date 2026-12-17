import React from "react";
import ReactDOM from "react-dom";
import { FiChevronDown, FiSearch } from "react-icons/fi";

import { locale } from "../../utils";
import { useContext } from "../../context";
import FontSample, { sampleLineHeight } from "../fontSample";
import { filterFontOptions, getInstalledFontFaceRule } from "../../fontPreview";

import "./fontPicker.scss";

const OVERSCAN = 6;
const MAX_LIST_HEIGHT = 300;
const SEARCH_HEIGHT = 36;
const VIEWPORT_MARGIN = 8;

// One stylesheet shared by every picker. A face is only declared once a row
// showing it is rendered, so opening the family list of a typesetter's
// thousands of fonts loads just the visible ones.
let faceSheet = null;
const faceAliases = new Map();

const ensureFontFace = (font) => {
  if (!font || !font.postScriptName) return "";
  const cached = faceAliases.get(font.postScriptName);
  if (cached !== undefined) return cached;
  const alias = `TypeRPicker_${faceAliases.size}`;
  const rule = getInstalledFontFaceRule(font, alias);
  let result = "";
  try {
    // Studio replaces local() with its bundled or imported font URL by
    // observing style text. CSSOM insertRule doesn't produce a DOM mutation.
    if (rule && window.__typerWeb) {
      const element = document.createElement("style");
      element.textContent = rule;
      document.head.appendChild(element);
      result = alias;
    } else if (rule) {
      if (!faceSheet) {
        const element = document.createElement("style");
        element.setAttribute("data-typer-font-picker", "");
        document.head.appendChild(element);
        faceSheet = element.sheet;
      }
      faceSheet.insertRule(rule, faceSheet.cssRules.length);
      result = alias;
    }
  } catch (e) {
    result = "";
  }
  faceAliases.set(font.postScriptName, result);
  return result;
};

const getPreviewFamily = (font) => {
  const alias = ensureFontFace(font);
  return alias ? `"${alias}", "Tahoma", sans-serif` : undefined;
};

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

// Font family / font style dropdown whose rows are drawn in their own font,
// with an optional search field. options: [{ value, label, font, meta }].
const FontPicker = React.memo(function FontPicker(props) {
  const { options, value, onChange, searchable, className, minPopoverWidth, title } = props;
  const { state } = useContext((state) => ({ previews: state.uiLayout.fontPreviews }));
  const { picker: size, normalize } = state.previews;
  const rowHeight = sampleLineHeight(size) + 6;
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [highlight, setHighlight] = React.useState(0);
  const [scrollTop, setScrollTop] = React.useState(0);
  const [layout, setLayout] = React.useState(null);
  const triggerRef = React.useRef();
  const listRef = React.useRef();
  const inputRef = React.useRef();
  const initialScrollRef = React.useRef(0);

  const selected = options.find((option) => option.value === value);
  const filtered = React.useMemo(
    () => (searchable ? filterFontOptions(options, query) : options),
    [options, query, searchable]
  );

  const close = (restoreFocus) => {
    setOpen(false);
    if (restoreFocus && triggerRef.current) triggerRef.current.focus();
  };

  // Puts the list under (or over) the button, in the room the window has now
  const placePopover = () => {
    const trigger = triggerRef.current;
    if (!trigger) return null;
    const box = trigger.getBoundingClientRect();
    const panel = document.querySelector(".app-viewport");
    const viewportWidth = panel ? panel.clientWidth : window.innerWidth;
    const viewportHeight = panel ? panel.clientHeight : window.innerHeight;
    const ratio = panel ? viewportWidth / panel.getBoundingClientRect().width || 1 : 1;
    // The button can be out of sight once the on-screen keyboard is up: the list stays in sight
    const rect = {
      left: box.left * ratio,
      width: box.width * ratio,
      top: clamp(box.top * ratio, 0, viewportHeight),
      bottom: clamp(box.bottom * ratio, 0, viewportHeight),
    };
    const width = Math.min(Math.max(rect.width, minPopoverWidth || 0), viewportWidth - VIEWPORT_MARGIN * 2);
    const left = clamp(rect.left, VIEWPORT_MARGIN, viewportWidth - width - VIEWPORT_MARGIN);
    const chrome = (searchable ? SEARCH_HEIGHT : 0) + 2;
    const wanted = Math.min(MAX_LIST_HEIGHT, Math.max(options.length, 1) * rowHeight);
    const below = viewportHeight - rect.bottom - VIEWPORT_MARGIN - 4 - chrome;
    const above = rect.top - VIEWPORT_MARGIN - 4 - chrome;
    const placeBelow = below >= Math.min(wanted, rowHeight * 6) || below >= above;
    const listHeight = Math.max(0, Math.min(wanted, placeBelow ? below : above));
    const placed = {
      left,
      width,
      listHeight,
      top: placeBelow ? rect.bottom + 4 : undefined,
      bottom: placeBelow ? undefined : viewportHeight - rect.top + 4,
    };
    setLayout(placed);
    return placed;
  };
  const placeRef = React.useRef(placePopover);
  placeRef.current = placePopover;

  const openPicker = (initialQuery) => {
    const placed = placePopover();
    if (!placed) return;
    const { listHeight } = placed;
    const startQuery = initialQuery || "";
    const startOptions = searchable && startQuery ? filterFontOptions(options, startQuery) : options;
    const selectedIndex = startQuery ? 0 : Math.max(0, startOptions.findIndex((option) => option.value === value));
    const startScroll = clamp(
      selectedIndex * rowHeight - listHeight / 2 + rowHeight / 2,
      0,
      Math.max(0, startOptions.length * rowHeight - listHeight)
    );
    initialScrollRef.current = startScroll;
    setQuery(startQuery);
    setHighlight(selectedIndex);
    setScrollTop(startScroll);
    setOpen(true);
  };

  React.useLayoutEffect(() => {
    if (!open) return;
    if (listRef.current) listRef.current.scrollTop = initialScrollRef.current;
    // On a touch screen, focusing the search field would bring up the keyboard over half the
    // list: the field waits for a tap there
    const touchOnly = window.matchMedia && window.matchMedia("(hover: none) and (pointer: coarse)").matches;
    const focusTarget = searchable && !touchOnly ? inputRef.current : listRef.current;
    if (focusTarget) focusTarget.focus();
  }, [open]);

  // The window changes size when the on-screen keyboard comes or goes (TypeR Web's sheet
  // follows it): the list moves with the button instead of closing
  React.useEffect(() => {
    if (!open) return undefined;
    const handleResize = () => placeRef.current();
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [open]);

  const scrollToIndex = (index) => {
    const list = listRef.current;
    if (!list || !layout) return;
    const top = index * rowHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (top + rowHeight > list.scrollTop + layout.listHeight) list.scrollTop = top + rowHeight - layout.listHeight;
  };

  const changeQuery = (nextQuery) => {
    setQuery(nextQuery);
    setHighlight(0);
    setScrollTop(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  };

  const choose = (option) => {
    close(true);
    if (option && option.value !== value) onChange(option.value);
  };

  const moveHighlight = (delta) => {
    if (!filtered.length) return;
    const next = clamp(highlight + delta, 0, filtered.length - 1);
    setHighlight(next);
    scrollToIndex(next);
  };

  const handlePopoverKeyDown = (e) => {
    const page = layout ? Math.max(1, Math.floor(layout.listHeight / rowHeight) - 1) : 8;
    if (e.key === "ArrowDown") moveHighlight(1);
    else if (e.key === "ArrowUp") moveHighlight(-1);
    else if (e.key === "PageDown") moveHighlight(page);
    else if (e.key === "PageUp") moveHighlight(-page);
    else if (e.key === "Enter") choose(filtered[highlight]);
    else if (e.key === "Escape") close(true);
    else if (e.key === "Tab") {
      close(false);
      return;
    } else return;
    e.preventDefault();
    // Escape must not also close the style editor (document-level handler)
    e.stopPropagation();
  };

  const handleTriggerKeyDown = (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      openPicker();
    } else if (searchable && e.key.length === 1 && e.key !== " " && !e.metaKey && !e.ctrlKey && !e.altKey) {
      // Typing on the closed picker starts a search, like a native select
      e.preventDefault();
      openPicker(e.key);
    }
  };

  const renderRows = () => {
    if (!layout) return null;
    const first = Math.max(0, Math.floor(scrollTop / rowHeight) - OVERSCAN);
    const last = Math.min(filtered.length, Math.ceil((scrollTop + layout.listHeight) / rowHeight) + OVERSCAN);
    const rows = [];
    for (let index = first; index < last; index++) {
      const option = filtered[index];
      const isSelected = option.value === value;
      rows.push(
        <div
          key={option.value}
          role="option"
          aria-selected={isSelected}
          className={
            "font-picker-option" +
            (index === highlight ? " m-highlight" : "") +
            (isSelected ? " m-selected" : "")
          }
          style={{ top: index * rowHeight, height: rowHeight }}
          title={option.label}
          onMouseMove={() => index !== highlight && setHighlight(index)}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => choose(option)}
        >
          <FontSample className="font-picker-option-label" family={getPreviewFamily(option.font)} size={size} normalize={normalize}>
            {option.label}
          </FontSample>
          {option.meta && <span className="font-picker-option-meta">{option.meta}</span>}
        </div>
      );
    }
    return rows;
  };

  const popover = open && layout && ReactDOM.createPortal(
    <React.Fragment>
      <div className="font-picker-overlay" onMouseDown={() => close(false)} />
      <div
        className="font-picker-popover"
        style={{ left: layout.left, width: layout.width, top: layout.top, bottom: layout.bottom }}
        onKeyDown={handlePopoverKeyDown}
      >
        {searchable && (
          <div className="font-picker-search">
            <FiSearch size={13} />
            <input
              ref={inputRef}
              type="text"
              className="topcoat-text-input"
              value={query}
              placeholder={locale.editStyleFontSearch || "Search fonts"}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => changeQuery(e.target.value)}
            />
          </div>
        )}
        <div
          ref={listRef}
          role="listbox"
          tabIndex={-1}
          className="font-picker-list"
          style={{ height: Math.min(layout.listHeight, Math.max(filtered.length, 1) * rowHeight) }}
          onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        >
          {filtered.length ? (
            <div className="font-picker-list-inner" style={{ height: filtered.length * rowHeight }}>
              {renderRows()}
            </div>
          ) : (
            <div className="font-picker-empty">{locale.editStyleFontNoResults || "No font found"}</div>
          )}
        </div>
      </div>
    </React.Fragment>,
    document.body
  );

  return (
    <React.Fragment>
      <button
        ref={triggerRef}
        type="button"
        title={title || (selected ? selected.label : "")}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={"topcoat-textarea font-picker-trigger" + (open ? " m-open" : "") + (className ? " " + className : "")}
        onClick={() => (open ? close(false) : openPicker())}
        onKeyDown={handleTriggerKeyDown}
      >
        <FontSample className="font-picker-trigger-label" family={selected && getPreviewFamily(selected.font)} size={size} normalize={normalize}>
          {selected ? selected.label : value}
        </FontSample>
        <FiChevronDown size={13} className="font-picker-trigger-icon" />
      </button>
      {popover}
    </React.Fragment>
  );
});

export default FontPicker;
