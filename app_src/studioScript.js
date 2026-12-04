// A script sent by TypeR Studio (Open in Photoshop, "Import the script"):
// Studio writes one file, TypeR/Studio/script.json in the user's application
// data folder, then opens the pages in Photoshop. The panel takes it as soon
// as it sees it (a document opened, the panel started, shown or focused):
// the tab that already holds the same text becomes current, or a new tab
// does. The file is removed before the script is used, so it is taken once.

import React from "react";
import { csInterface } from "./utils";
import { parsePageMarker } from "./pageMarker";
import { createPageImageLookup, getImageForPage } from "./pageImageMapping";

const FROM = "TypeR Studio";
// Pages opened in a Photoshop that had no TypeR panel open: the script still
// waits for the panel that day, never for a later session
const MAX_AGE = 6 * 60 * 60 * 1000;
const NAME_LIMIT = 200;
// The file is read on every focus of the panel: a check that cheap may run
// often, but never twice at once
const CHECK_GAP = 400;

const normalizeLineBreaks = (text) => String(text).replace(/\r\n?/g, "\n");

// The file's script, { name, text }, or null when it can't be used: not from
// Studio, empty, from too long ago
const parseStudioScript = (raw, now = Date.now()) => {
  let value;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    return null;
  }
  if (!value || typeof value !== "object" || value.from !== FROM || value.version !== 1) return null;
  if (typeof value.text !== "string" || !value.text.trim()) return null;
  const sent = Number(value.sent);
  // A minute ahead allows for a clock that moved
  if (!Number.isFinite(sent) || now - sent > MAX_AGE || sent - now > 60 * 1000) return null;
  const name = typeof value.name === "string" ? value.name.replace(/\s+/g, " ").trim().slice(0, NAME_LIMIT) : "";
  return { name, text: normalizeLineBreaks(value.text) };
};

// The tab that already holds this text, or null. Line breaks and the blank
// lines around it don't count, as when the tour looks for its practice tab.
const findScriptTab = (tabs, text) => {
  const wanted = normalizeLineBreaks(text).trim();
  return (tabs || []).find((tab) => tab && typeof tab.text === "string" && normalizeLineBreaks(tab.text).trim() === wanted) || null;
};

// What to do with a script: { type: "switchTab", id } or the new tab to add
const scriptTabAction = (tabs, script, createId = () => "studio-" + Math.random().toString(36).substr(2, 8)) => {
  const existing = findScriptTab(tabs, script.text);
  if (existing) return { type: "switchTab", id: existing.id };
  const action = { type: "addTab", id: createId(), data: { text: script.text, currentLineIndex: 0 } };
  // Without a name, the tab names itself from its script (tabNames.js)
  if (script.name) action.name = script.name;
  return action;
};

const joinPath = (folder, ...names) => {
  const separator = folder.indexOf("\\") >= 0 ? "\\" : "/";
  return [folder.replace(/[\\/]+$/, "")].concat(names).join(separator);
};

// The folder TypeR and TypeR Studio share, <application data>/TypeR/Studio,
// or null where there is none (TypeR Studio itself runs this panel)
const studioFolder = () => {
  if (typeof window === "undefined" || window.__typerWeb) return null;
  if (window.typerUXP) {
    // UXP keeps its files in <application data>/TypeR/UXP
    const root = window.typerUXP.storageRoot;
    if (typeof root !== "string" || !/[\\/]UXP[\\/]*$/i.test(root)) return null;
    return joinPath(root.replace(/[\\/]+$/, "").replace(/[\\/][^\\/]+$/, ""), "Studio");
  }
  try {
    const userData = csInterface.getSystemPath(window.SystemPath.USER_DATA);
    return userData ? joinPath(userData, "TypeR", "Studio") : null;
  } catch (error) {
    return null;
  }
};

// Where Studio leaves the script, or null
const studioScriptPath = () => {
  const folder = studioFolder();
  return folder ? joinPath(folder, "script.json") : null;
};

// The script waiting, taken off the disk, or null. CEP answers at once, UXP
// with a promise: both are awaited.
const takeStudioScript = async () => {
  const file = studioScriptPath();
  const fs = window.cep && window.cep.fs;
  if (!file || !fs) return null;
  const read = await fs.readFile(file);
  if (!read || read.err || typeof read.data !== "string") return null;
  // Removed first: another check, or the other TypeR, must not take it too.
  // A file that can't be removed is left, and its script not used.
  const removed = await fs.deleteFile(file);
  if (removed && removed.err && removed.err !== (fs.ERR_NOT_FOUND || 3)) return null;
  return parseStudioScript(read.data);
};

// Looks for a script when Photoshop opens a document (CEP:
// documentAfterActivate; UXP: the host's "open" listener, sent under the same
// name), when the panel starts, and when it's shown or focused.
const useStudioScript = (dispatch, getState) => {
  React.useEffect(() => {
    if (!studioScriptPath()) return undefined;
    let running = false;
    let last = 0;
    let stopped = false;
    let again = null;
    const check = async () => {
      if (stopped) return;
      const now = Date.now();
      // Asked again meanwhile: once more right after
      if (running || now - last < CHECK_GAP) {
        if (!again) again = setTimeout(() => { again = null; check(); }, CHECK_GAP);
        return;
      }
      running = true;
      last = now;
      try {
        const script = await takeStudioScript();
        if (script && !stopped) dispatch(scriptTabAction(getState().tabs, script));
      } catch (error) {
        console.warn("TypeR: script from TypeR Studio", error);
      } finally {
        running = false;
      }
    };
    const onVisible = () => {
      if (!document.hidden) check();
    };
    csInterface.addEventListener("documentAfterActivate", check);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", onVisible);
    check();
    return () => {
      stopped = true;
      clearTimeout(again);
      csInterface.removeEventListener("documentAfterActivate", check);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
};


/* ---- TypeR Studio's page in front leads the script ---- */

// In TypeR Studio the page in front also changes without the script: its
// pager, Page Down, a tab, a page reached on the surface of Flow. The panel
// then goes to that page's lines: the line it was at when the page was last
// left, or the page's first line. In Photoshop the script alone leads.
// (Here rather than in a file of its own: a new module renames every file of
// the build, which TypeR Studio's users would all download again.)

// The page each line is on, as the text block opens them: the first page
// until a heading names another one
const imagesOfLines = (lines, images) => {
  const lookup = createPageImageLookup(images);
  let image = images[0] || null;
  return lines.map((line) => {
    if (line.ignore) {
      const page = parsePageMarker(line.rawText);
      const pageImage = page ? getImageForPage(images, page, lookup) : null;
      if (pageImage) image = pageImage;
    }
    return image;
  });
};

const fileName = (path) => String(path || "").split(/[\\/]/).pop().toLowerCase();

// The line to go to when the page at `path` comes in front, and the line the
// page left is to be remembered at: { index, left }. index is null when
// there is nowhere to go: the page isn't one of the script's, has no line, or
// is already the current line's. `kept` maps a page's path to its line.
const lineForPage = ({ lines, images, currentLineIndex, path, kept }) => {
  const none = { index: null, left: null };
  if (!Array.isArray(lines) || !Array.isArray(images) || !images.length || !path) return none;
  const target = images.find((image) => image.path === path) || images.find((image) => fileName(image.path || image.name) === fileName(path));
  if (!target) return none;
  const owners = imagesOfLines(lines, images);
  const at = lines.findIndex((line) => line.rawIndex === currentLineIndex);
  const current = at >= 0 ? owners[at] : null;
  if (current === target) return none;
  const own = lines.filter((line, index) => owners[index] === target && !line.ignore);
  if (!own.length) return none;
  const wanted = kept ? kept[target.path] : undefined;
  const line = own.find((one) => one.rawIndex === wanted) || own[0];
  return { index: line.rawIndex, left: current && at >= 0 && !lines[at].ignore ? { path: current.path, index: currentLineIndex } : null };
};

// TypeR Studio calls window.__typerWeb.showPage(path) when a page comes in
// front. The lines are remembered for each script tab, while the panel runs.
const useStudioPage = (dispatch, getState) => {
  React.useEffect(() => {
    const web = typeof window !== "undefined" ? window.__typerWeb : null;
    if (!web) return undefined;
    const keptByTab = {};
    const showPage = (path) => {
      const state = getState();
      if (!state || !state.text) return false;
      const tab = String(state.currentTabId || "");
      const kept = keptByTab[tab] || (keptByTab[tab] = {});
      const { index, left } = lineForPage({ lines: state.lines, images: state.images, currentLineIndex: state.currentLineIndex, path, kept });
      if (index === null) return false;
      if (left) kept[left.path] = left.index;
      dispatch({ type: "setCurrentLineIndex", index, scroll: true });
      return true;
    };
    web.showPage = showPage;
    return () => {
      if (web.showPage === showPage) delete web.showPage;
    };
  }, []);
};


export {
  joinPath,
  studioFolder,
  parseStudioScript,
  findScriptTab,
  scriptTabAction,
  studioScriptPath,
  takeStudioScript,
  useStudioScript,
  imagesOfLines,
  lineForPage,
  useStudioPage,
};
