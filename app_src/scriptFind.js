// Find in the script: what the find bar matches in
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

const LOWER_ASCII = Array.from({ length: 128 }, (unused, code) => (
  code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : String.fromCharCode(code)
));

const foldCache = new Map();
// BMP non-ASCII code unit -> folded string, or null when it folds to itself unchanged
const foldCodeCache = new Map();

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
  if (code < 0x80) return LOWER_ASCII[code];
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

const foldBmp = (code, text, index) => {
  if (code >= 0x300 && code <= 0x36f) return "";
  let cached = foldCodeCache.get(code);
  if (cached !== undefined) return cached;
  const char = text[index];
  const folded = foldChar(char);
  cached = folded === char ? null : folded;
  foldCodeCache.set(code, cached);
  return cached;
};

// The text as it is compared. When a character does not fold into exactly as
// many code units, starts and ends give, for each unit of the folded text,
// the part of the text it comes from; a character that folds into nothing (a
// mark after its letter) goes with the one before it.
export const foldText = (input) => {
  const text = typeof input === "string" ? input : "";
  const len = text.length;
  // Fast path: pure ASCII needs no per-character folding or index map
  let index = 0;
  let hasUpper = false;
  for (; index < len; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0x80) break;
    if (code >= 65 && code <= 90) hasUpper = true;
  }
  if (index === len) {
    return { text: hasUpper ? text.toLowerCase() : text, starts: null, ends: null };
  }

  let folded = index === 0 ? "" : (hasUpper ? text.slice(0, index).toLowerCase() : text.slice(0, index));
  let copyStart = index;
  let starts = null;
  let ends = null;
  let unit = index;
  let pieceFrom = 0;
  let lastSize = index > 0 ? 1 : 0;
  let hasSurrogate = false;

  const initMaps = (at) => {
    starts = [];
    ends = [];
    if (!hasSurrogate) {
      for (let k = 0; k < at; k++) {
        starts.push(k);
        ends.push(k + 1);
      }
    } else {
      for (let k = 0; k < at;) {
        const c = text.charCodeAt(k);
        const s = (
          c >= 0xd800 && c <= 0xdbff && k + 1 < at &&
          text.charCodeAt(k + 1) >= 0xdc00 && text.charCodeAt(k + 1) <= 0xdfff
        ) ? 2 : 1;
        for (let j = 0; j < s; j++) {
          starts.push(k);
          ends.push(k + s);
        }
        k += s;
      }
    }
    unit = at;
    pieceFrom = at - lastSize;
  };

  for (; index < len;) {
    const code = text.charCodeAt(index);
    let size = 1;
    let piece;
    if (code < 0x80) {
      piece = code >= 65 && code <= 90 ? LOWER_ASCII[code] : null;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < len) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        size = 2;
        hasSurrogate = true;
        const pair = text.substr(index, 2);
        const foldedPair = foldChar(pair);
        piece = foldedPair === pair ? null : foldedPair;
      } else {
        piece = foldBmp(code, text, index);
      }
    } else {
      piece = foldBmp(code, text, index);
    }

    if (piece !== null) {
      if (index > copyStart) folded += text.slice(copyStart, index);
      folded += piece;
      copyStart = index + size;
    }

    const pieceLen = piece === null ? size : piece.length;
    if (starts === null) {
      if (pieceLen === size) {
        lastSize = size;
        index += size;
        continue;
      }
      initMaps(index);
    }
    if (pieceLen > 0) {
      for (let k = pieceFrom; k < unit; k++) ends[k] = index;
      pieceFrom = unit;
      for (let k = 0; k < pieceLen; k++) {
        starts.push(index);
        ends.push(0);
        unit++;
      }
    }

    index += size;
  }

  if (copyStart < len) folded += text.slice(copyStart);
  if (starts === null) return { text: folded, starts: null, ends: null };
  for (let k = pieceFrom; k < unit; k++) ends[k] = len;
  return { text: folded, starts, ends };
};

// One entry per line of the script, folded once: lines that did not change
// since the last call keep theirs, so typing in the script with the find bar
// open folds the edited line only
let lineCache = new Map();
let prevLines = null;
let prevEntries = null;
export const indexScriptLines = (lines) => {
  const list = lines || [];
  const len = list.length;
  const entries = new Array(len);
  const pLines = prevLines;
  const pEntries = prevEntries;
  const pLen = pLines ? pLines.length : 0;
  for (let i = 0; i < len; i++) {
    const line = list[i];
    if (i < pLen && pLines[i] === line) {
      entries[i] = pEntries[i];
      continue;
    }
    const text = (line && line.rawText) || "";
    if (i < pLen && pLines[i] && pLines[i].rawText === text) {
      entries[i] = pEntries[i];
      continue;
    }
    let entry = lineCache.get(text);
    if (!entry) {
      entry = foldText(text);
      lineCache.set(text, entry);
    }
    entries[i] = entry;
  }
  // Prune stale lines once the cache grows well past the current script
  if (lineCache.size > Math.max(len * 2, 1024)) {
    const next = new Map();
    for (let i = 0; i < len; i++) {
      const text = (list[i] && list[i].rawText) || "";
      next.set(text, entries[i]);
    }
    lineCache = next;
  }
  prevLines = len ? list.slice() : null;
  prevEntries = entries;
  return entries;
};

export const EMPTY_FIND = Object.freeze({ query: "", list: Object.freeze([]), byLine: Object.freeze({}) });

// Keep the last search and a small narrowing history for the current index so
// typing more letters scans only lines that already matched, and editing one
// line of the script keeps the other lines' match arrays unchanged.
const SEARCH_HISTORY_LIMIT = 8;
let lastSearch = null;
let searchHistory = [];

const rememberSearchHistory = (needle, matchedLines) => {
  for (let i = 0; i < searchHistory.length; i++) {
    if (searchHistory[i].needle === needle) {
      searchHistory[i].matchedLines = matchedLines;
      return;
    }
  }
  if (searchHistory.length >= SEARCH_HISTORY_LIMIT) searchHistory.shift();
  searchHistory.push({ needle, matchedLines });
};

const scanCandidates = (entries, candidateLines, needle, list, byLine, matchedLines) => {
  const needleLen = needle.length;
  const count = candidateLines ? candidateLines.length : entries.length;
  for (let i = 0; i < count; i++) {
    const line = candidateLines ? candidateLines[i] : i;
    const entry = entries[line];
    if (!entry) continue;
    const text = entry.text;
    if (text.length < needleLen) continue;
    let at = text.indexOf(needle);
    if (at === -1) continue;
    matchedLines.push(line);
    const starts = entry.starts;
    const ends = entry.ends;
    const ranges = [];
    byLine[line] = ranges;
    if (starts) {
      do {
        const start = starts[at];
        const end = ends[at + needleLen - 1];
        ranges.push({ start, end, order: list.length });
        list.push({ line, start, end });
        at = text.indexOf(needle, at + needleLen);
      } while (at !== -1);
    } else {
      do {
        const end = at + needleLen;
        ranges.push({ start: at, end, order: list.length });
        list.push({ line, start: at, end });
        at = text.indexOf(needle, end);
      } while (at !== -1);
    }
  }
};

// Every match of the query, in the order of the script: list holds
// { line, start, end } (a raw line index and a range of its raw text), byLine
// the matches of each line with their place in the list (order)
export const findScriptMatches = (entries, query) => {
  const needle = foldText(query || "").text;
  if (!needle || !entries || !entries.length) return EMPTY_FIND;
  const needleLen = needle.length;
  const sameEntries = !!lastSearch && lastSearch.entries === entries;

  if (sameEntries) {
    if (lastSearch.needle === needle) {
      return { query, list: lastSearch.list, byLine: lastSearch.byLine };
    }
    // Any line containing `needle` must also contain any substring of it
    let candidateLines = null;
    for (let i = 0; i < searchHistory.length; i++) {
      const item = searchHistory[i];
      if (item.needle.length <= needleLen && needle.indexOf(item.needle) !== -1) {
        if (!candidateLines || item.matchedLines.length < candidateLines.length) {
          candidateLines = item.matchedLines;
        }
      }
    }
    if (candidateLines) {
      const list = [];
      const byLine = {};
      const matchedLines = [];
      scanCandidates(entries, candidateLines, needle, list, byLine, matchedLines);
      lastSearch = { entries, needle, list, byLine, matchedLines };
      rememberSearchHistory(needle, matchedLines);
      return { query, list, byLine };
    }
  }

  const list = [];
  const byLine = {};
  const matchedLines = [];

  if (lastSearch && !sameEntries && lastSearch.needle === needle) {
    const prevEntries = lastSearch.entries;
    const prevByLine = lastSearch.byLine;
    const prevList = lastSearch.list;
    const prevLen = prevEntries.length;
    for (let line = 0; line < entries.length; line++) {
      const entry = entries[line];
      if (line < prevLen && entry === prevEntries[line]) {
        const prevRanges = prevByLine[line];
        if (!prevRanges) continue;
        matchedLines.push(line);
        const baseOrder = prevRanges[0].order;
        if (baseOrder === list.length) {
          byLine[line] = prevRanges;
          for (let k = 0; k < prevRanges.length; k++) list.push(prevList[baseOrder + k]);
        } else {
          const ranges = new Array(prevRanges.length);
          for (let k = 0; k < prevRanges.length; k++) {
            const range = prevRanges[k];
            ranges[k] = { start: range.start, end: range.end, order: list.length };
            list.push(prevList[baseOrder + k]);
          }
          byLine[line] = ranges;
        }
        continue;
      }
      if (!entry) continue;
      const text = entry.text;
      if (text.length < needleLen) continue;
      let at = text.indexOf(needle);
      if (at === -1) continue;
      matchedLines.push(line);
      const starts = entry.starts;
      const ends = entry.ends;
      const ranges = [];
      byLine[line] = ranges;
      if (starts) {
        do {
          const start = starts[at];
          const end = ends[at + needleLen - 1];
          ranges.push({ start, end, order: list.length });
          list.push({ line, start, end });
          at = text.indexOf(needle, at + needleLen);
        } while (at !== -1);
      } else {
        do {
          const end = at + needleLen;
          ranges.push({ start: at, end, order: list.length });
          list.push({ line, start: at, end });
          at = text.indexOf(needle, end);
        } while (at !== -1);
      }
    }
  } else {
    scanCandidates(entries, null, needle, list, byLine, matchedLines);
  }

  lastSearch = { entries, needle, list, byLine, matchedLines };
  if (sameEntries) rememberSearchHistory(needle, matchedLines);
  else searchHistory = [{ needle, matchedLines }];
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

// Photoshop can take Cmd+F for its own search before the panel sees it.
// Offer Ctrl+F in both Photoshop panels. In Studio on Mac it moves the caret.
const inPhotoshop = () => typeof window !== "undefined" && !window.__typerWeb && !!(window.typerUXP || window.__adobe_cep__);

export const isFindShortcut = (event, mac = IS_MAC, photoshop = inPhotoshop()) => {
  if (!event || event.altKey || event.shiftKey || event.isComposing || event.keyCode === 229) return false;
  const commandF = mac && event.metaKey && !event.ctrlKey;
  const controlF = (!mac || photoshop) && event.ctrlKey && !event.metaKey;
  if (!commandF && !controlF) return false;
  // Use the physical key for layouts without Latin letters.
  const key = typeof event.key === "string" ? event.key : "";
  if (key.length === 1 && /[a-z]/i.test(key)) return key.toLowerCase() === "f";
  return event.code === "KeyF" || event.keyCode === 70;
};

export const findShortcutKeys = (mac = IS_MAC, photoshop = inPhotoshop()) => (mac && !photoshop ? ["WIN", "F"] : ["CTRL", "F"]);
export const findGoToKeys = (mac = IS_MAC) => [mac ? "WIN" : "CTRL", "ENTER"];

// A tooltip with its shortcut, written as the panel writes the others
// (shortcutCommands.js, which reaches Photoshop and is not needed here)
const KEY_LABELS = { CTRL: "Ctrl", WIN: IS_MAC ? "Cmd" : "Win", SHIFT: "Shift", ENTER: "Enter", ESCAPE: "Esc" };
export const findHint = (label, keys) => `${label} (${keys.map((key) => KEY_LABELS[key] || key).join(" + ")})`;

// The script's own field, the find bar, the script's tabs, or the script's
// panel of its own (TypeR Studio): where Ctrl+F looks in the script rather
// than for a tool
export const isInScript = (node) => {
  for (let current = node; current && current.nodeType === 1; current = current.parentNode) {
    const classes = current.classList;
    if (
      classes && (
        classes.contains("text-block") ||
        classes.contains("script-find") ||
        classes.contains("tab-bar") ||
        classes.contains("typer-part--text")
      )
    ) return true;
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
