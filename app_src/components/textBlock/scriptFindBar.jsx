import React from "react";
import PropTypes from "prop-types";
import { FiChevronDown, FiChevronUp, FiTarget, FiX } from "react-icons/fi";

import { locale } from "../../utils";
import { findFieldAction, findHint, findShortcutKeys, formatMatchCount, isFindShortcut } from "../../scriptFind";

// Long scripts look again a moment after the last key typed rather than at
// each one: the field itself always follows the keys at once
const QUERY_DELAY_LINES = 1500;
const QUERY_DELAY_MS = 90;

// Ctrl, Cmd on macOS
const COMMAND = findShortcutKeys()[0];

// Mouse down on a button keeps the focus in the field: typing goes on there
const keepFocus = (event) => event.preventDefault();

// Find in the script (textBlock.jsx holds what it finds): the field, how many
// matches and which one, the previous and next ones, the match's line made
// the current one, and closing
const ScriptFindBar = React.memo(function ScriptFindBar({ query, count, index, lineCount, focusToken, onQuery, onAction }) {
  const inputRef = React.useRef(null);
  const [draft, setDraft] = React.useState(query);
  const timerRef = React.useRef(null);
  const draftRef = React.useRef(draft);
  draftRef.current = draft;

  const flush = React.useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    onQuery(draftRef.current);
  }, [onQuery]);

  React.useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  // Each Ctrl+F: the field takes the focus, with its text selected to be typed over
  React.useLayoutEffect(() => {
    setDraft(query);
    draftRef.current = query;
    const input = inputRef.current;
    if (!input) return;
    try {
      input.focus();
      input.select();
    } catch (error) {
      // A field Photoshop's panel draws itself may not take a selection
    }
  }, [focusToken]);

  const handleChange = (event) => {
    const value = event.target.value;
    setDraft(value);
    draftRef.current = value;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    if (lineCount < QUERY_DELAY_LINES) onQuery(value);
    else timerRef.current = setTimeout(flush, QUERY_DELAY_MS);
  };

  const handleKeyDown = (event) => {
    // Ctrl+F again: the field's text is selected
    if (isFindShortcut(event)) {
      event.preventDefault();
      event.stopPropagation();
      if (inputRef.current) inputRef.current.select();
      return;
    }
    const action = findFieldAction(event);
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    // Typed, not looked for yet: Enter looks for it
    if (timerRef.current) {
      flush();
      if (action === "next" || action === "previous") return;
    }
    onAction(action);
  };

  const hasQuery = !!draft;
  const noMatch = hasQuery && !count && draft === query;
  const label = locale.scriptFind || "Find in the script";
  return (
    <div className="script-find hostBgdDark" role="search">
      <input
        ref={inputRef}
        type="text"
        className={"topcoat-text-input script-find-input" + (noMatch ? " m-no-match" : "")}
        value={draft}
        placeholder={locale.scriptFindPlaceholder || "Find"}
        aria-label={label}
        title={findHint(label, findShortcutKeys())}
        spellCheck={false}
        autoComplete="off"
        onChange={handleChange}
        onKeyDown={handleKeyDown}
      />
      <span className={"script-find-count" + (noMatch ? " m-no-match" : "")} aria-live="polite">
        {hasQuery ? formatMatchCount(index, count) : ""}
      </span>
      <button
        type="button"
        className="script-find-button"
        title={findHint(locale.scriptFindPrevious || "Previous match", ["SHIFT", "ENTER"])}
        aria-label={locale.scriptFindPrevious || "Previous match"}
        disabled={!count}
        onMouseDown={keepFocus}
        onClick={() => onAction("previous")}
      >
        <FiChevronUp size={14} />
      </button>
      <button
        type="button"
        className="script-find-button"
        title={findHint(locale.scriptFindNext || "Next match", ["ENTER"])}
        aria-label={locale.scriptFindNext || "Next match"}
        disabled={!count}
        onMouseDown={keepFocus}
        onClick={() => onAction("next")}
      >
        <FiChevronDown size={14} />
      </button>
      <button
        type="button"
        className="script-find-button"
        title={findHint(locale.scriptFindGoTo || "Make the found line the current line", [COMMAND, "ENTER"])}
        aria-label={locale.scriptFindGoTo || "Make the found line the current line"}
        disabled={!count}
        onMouseDown={keepFocus}
        onClick={() => onAction("goTo")}
      >
        <FiTarget size={13} />
      </button>
      <button
        type="button"
        className="script-find-button"
        title={findHint(locale.close || "Close", ["ESCAPE"])}
        aria-label={locale.close || "Close"}
        onMouseDown={keepFocus}
        onClick={() => onAction("close")}
      >
        <FiX size={14} />
      </button>
    </div>
  );
});
ScriptFindBar.propTypes = {
  query: PropTypes.string.isRequired,
  count: PropTypes.number.isRequired,
  index: PropTypes.number.isRequired,
  lineCount: PropTypes.number.isRequired,
  focusToken: PropTypes.number.isRequired,
  onQuery: PropTypes.func.isRequired,
  onAction: PropTypes.func.isRequired,
};

export default ScriptFindBar;
