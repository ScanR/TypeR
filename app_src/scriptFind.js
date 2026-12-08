// Find in the script (Ctrl+F, Cmd+F on macOS): what the find bar matches in
// the lines of the script (components/textBlock/textBlock.jsx).
// Case and accents are ignored, and so are the forms of a character a script
// writes either way: "oeuvre" finds "Œuvre", "l'homme" finds "l’homme", a
// space finds the no-break space a French script puts before "!" or "?".

const IS_MAC = typeof navigator !== "undefined" && /mac/i.test(navigator.platform || "");

// The marks of Latin and Greek letters are dropped (é, ç, ê, ά). Elsewhere
// a mark makes a letter of its own (й, ё) or is not a combining one (が):
// those letters are found as they are written, case apart.
const MARKED_BASE = /^[a-zÀ-ɏͰ-ϿḀ-ỿ]/i;
const COMBINING_MARKS = /[̀-ͯ]/g;

// After case folding. A no-break space, "…", ligatures such as "ﬁ" and
// full-width letters are already plain once decomposed (NFKD).
const SPECIAL = {
  "œ": "oe", "æ": "ae", "ß": "ss", "ø": "o", "đ": "d", "ð": "d",
  "ł": "l", "ħ": "h", "ı": "i", "ŧ": "t", "ς": "σ",
  // Apostrophes and quotes
  "‘": "'", "’": "'", "‚": "'", "‛": "'", "ʼ": "'", "′": "'",
  "“": "\"", "”": "\"", "„": "\"", "‟": "\"", "″": "\"",
  // Hyphens and dashes
  "‐": "-", "‑": "-", "‒": "-", "–": "-", "—": "-", "―": "-", "−": "-",
  // Nothing to see: a soft hyphen, zero-width spaces and joiners
  "­": "", "​": "", "‌": "", "‍": "", "⁠": "", "﻿": "",
};

const foldCache = new Map();

const mapSpecial = (text) => {
  let out = "";
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    out += SPECIAL[char] !== undefined ? SPECIAL[char] : char;
  }
  return out;
};

// What one character (one code point) is compared as
export const foldChar = (char) => {
  const code = char.charCodeAt(0);
  if (code < 0x80) return code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : char;
  // A mark written on its own, after its letter
  if (code >= 0x300 && code <= 0x36f) return "";
  let folded = foldCache.get(char);
  if (folded !== undefined) return folded;
  folded = char.toLowerCase();
  if (SPECIAL[folded] === undefined && typeof folded.normalize === "function") {
    folded = folded.normalize("NFKD");
    if (MARKED_BASE.test(folded)) folded = folded.replace(COMBINING_MARKS, "");
    folded = folded.normalize("NFC").toLowerCase();
  }
  folded = mapSpecial(folded);
  foldCache.set(char, folded);
  return folded;
};

// The text as it is compared. When a character does not fold into exactly as
// many code units, starts and ends give, for each unit of the folded text,
// the part of the text it comes from; a character that folds into nothing (a
// mark after its letter) goes with the one before it.
export const foldText = (input) => {
  const text = typeof input === "string" ? input : "";
  const pieces = [];
  const sizes = [];
  let same = true;
  for (let index = 0; index < text.length;) {
    const code = text.charCodeAt(index);
    let size = 1;
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) size = 2;
    }
    const piece = foldChar(size === 1 ? text[index] : text.substr(index, 2));
    if (piece.length !== size) same = false;
    pieces.push(piece);
    sizes.push(size);
    index += size;
  }
  const folded = pieces.join("");
  if (same) return { text: folded, starts: null, ends: null };
  const starts = new Array(folded.length);
  const ends = new Array(folded.length);
  let unit = 0;
  let pieceFrom = 0;
  let offset = 0;
  for (let index = 0; index < pieces.length; index++) {
    const piece = pieces[index];
    if (piece.length) {
      for (let k = pieceFrom; k < unit; k++) ends[k] = offset;
      pieceFrom = unit;
      for (let k = 0; k < piece.length; k++) starts[unit++] = offset;
    }
    offset += sizes[index];
  }
  for (let k = pieceFrom; k < unit; k++) ends[k] = text.length;
  return { text: folded, starts, ends };
};

// One entry per line of the script, folded once: lines that did not change
// since the last call keep theirs, so typing in the script with the find bar
// open folds the edited line only
let lineCache = new Map();
export const indexScriptLines = (lines) => {
  const next = new Map();
  const entries = (lines || []).map((line) => {
    const text = (line && line.rawText) || "";
    let entry = next.get(text) || lineCache.get(text);
    if (!entry) entry = foldText(text);
    next.set(text, entry);
    return entry;
  });
  lineCache = next;
  return entries;
};

export const EMPTY_FIND = Object.freeze({ query: "", list: Object.freeze([]), byLine: Object.freeze({}) });

// Every match of the query, in the order of the script: list holds
// { line, start, end } (a raw line index and a range of its raw text), byLine
// the matches of each line with their place in the list (order)
export const findScriptMatches = (entries, query) => {
  const needle = foldText(query || "").text;
  if (!needle || !entries || !entries.length) return EMPTY_FIND;
  const list = [];
  const byLine = {};
  for (let line = 0; line < entries.length; line++) {
    const entry = entries[line];
    if (!entry || entry.text.length < needle.length) continue;
    let from = 0;
    let ranges = null;
    for (;;) {
      const at = entry.text.indexOf(needle, from);
      if (at === -1) break;
      const last = at + needle.length - 1;
      const start = entry.starts ? entry.starts[at] : at;
      const end = entry.ends ? entry.ends[last] : last + 1;
      if (!ranges) ranges = byLine[line] = [];
      ranges.push({ start, end, order: list.length });
      list.push({ line, start, end });
      from = at + needle.length;
    }
  }
  return { query, list, byLine };
};

// The first match at or after a place of the script ({ line, start }), or the
// first of all when none comes after it; -1 without any match
export const matchIndexFrom = (list, place) => {
  if (!list || !list.length) return -1;
  if (!place) return 0;
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    const match = list[middle];
    if (match.line < place.line || (match.line === place.line && match.start < place.start)) low = middle + 1;
    else high = middle;
  }
  return low < list.length ? low : 0;
};

// The next (delta 1) or previous (-1) match, around the ends of the script
export const stepMatchIndex = (index, count, delta) => {
  if (!count) return -1;
  if (index < 0 || index >= count) return delta < 0 ? count - 1 : 0;
  return (((index + delta) % count) + count) % count;
};

// "3/12", "0/0" when nothing matches
export const formatMatchCount = (index, count) => (count ? `${index + 1}/${count}` : "0/0");

// Where an offset of the script's text stands: its raw line and its column
export const textPlace = (text, offset) => {
  const value = typeof text === "string" ? text : "";
  const end = Math.max(0, Math.min(value.length, Number(offset) || 0));
  let line = 0;
  let lineStart = 0;
  for (let index = value.indexOf("\n"); index !== -1 && index < end; index = value.indexOf("\n", index + 1)) {
    line++;
    lineStart = index + 1;
  }
  return { line, start: end - lineStart };
};

// The key that opens the find bar: Ctrl+F, Cmd+F on macOS (Ctrl+F moves the
// caret there). The letter's place on the keyboard counts when the layout
// types no Latin letter (Cyrillic, Greek…).
export const isFindShortcut = (event, mac = IS_MAC) => {
  if (!event || event.altKey || event.shiftKey) return false;
  if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return false;
  const key = typeof event.key === "string" ? event.key : "";
  if (key.length === 1 && /[a-z]/i.test(key)) return key.toLowerCase() === "f";
  return event.code === "KeyF" || event.keyCode === 70;
};

export const findShortcutKeys = (mac = IS_MAC) => (mac ? ["WIN", "F"] : ["CTRL", "F"]);

// A tooltip with its shortcut, written as the panel writes the others
// (shortcutCommands.js, which reaches Photoshop and is not needed here)
const KEY_LABELS = { CTRL: "Ctrl", WIN: IS_MAC ? "Cmd" : "Win", SHIFT: "Shift", ENTER: "Enter", ESCAPE: "Esc" };
export const findHint = (label, keys) => `${label} (${keys.map((key) => KEY_LABELS[key] || key).join(" + ")})`;

// The script's own field, the find bar, the script's tabs, or the script's
// panel of its own (TypeR Studio): where Ctrl+F looks in the script rather
// than for a tool
const SCRIPT_CLASSES = ["text-block", "script-find", "tab-bar", "typer-part--text"];
export const isInScript = (node) => {
  for (let current = node; current && current.nodeType === 1; current = current.parentNode) {
    const classes = current.classList;
    if (classes && SCRIPT_CLASSES.some((name) => classes.contains(name))) return true;
  }
  return false;
};

// Whether a key opens the script's find bar: Ctrl+F there, or with nothing
// focused right after a click there (a line's buttons take no focus)
export const isScriptFindKey = (event, doc, pointerInScript, mac = IS_MAC) => {
  if (!event || event.defaultPrevented || !isFindShortcut(event, mac)) return false;
  const target = event.target;
  if (isInScript(target)) return true;
  return !!pointerInScript && (!target || (!!doc && (target === doc.body || target === doc.documentElement)));
};

// The line a match makes the current one: its own, or for a page marker or a
// note (no line to paste) the first line after it; -1 if there is none
export const pasteLineAt = (lines, rawIndex) => {
  const list = lines || [];
  for (let index = Math.max(0, rawIndex); index < list.length; index++) {
    if (list[index] && !list[index].ignore) return index;
  }
  return -1;
};

// The sheet's scroll that shows a row: null when it is already wholly in
// view, else the row in the middle of the sheet (its top, if taller)
export const scrollTopToReveal = (top, height, scrollTop, viewHeight) => {
  if (top >= scrollTop && top + height <= scrollTop + viewHeight) return null;
  return Math.max(0, Math.round(top - Math.max(0, (viewHeight - height) / 2)));
};

// What the find bar's field does with a key: "next", "previous", "goTo"
// (the match's line becomes the current one), "close", or null
export const findFieldAction = (event, mac = IS_MAC) => {
  if (!event || event.isComposing || event.keyCode === 229) return null;
  const key = event.key || (event.keyCode === 13 ? "Enter" : event.keyCode === 27 ? "Escape" : event.keyCode === 114 ? "F3" : "");
  const command = mac ? event.metaKey : event.ctrlKey;
  if (key === "Escape" && !command && !event.altKey) return "close";
  if (key === "Enter" && !event.altKey) {
    if (command) return event.shiftKey ? null : "goTo";
    return event.shiftKey ? "previous" : "next";
  }
  if (key === "F3" && !command && !event.altKey) return event.shiftKey ? "previous" : "next";
  return null;
};

// The find bar opened from elsewhere: the search button of the script's tabs
const requestListeners = new Set();
export const requestScriptFind = () => {
  requestListeners.forEach((listener) => listener());
  return requestListeners.size > 0;
};
export const onScriptFindRequest = (listener) => {
  requestListeners.add(listener);
  return () => requestListeners.delete(listener);
};
