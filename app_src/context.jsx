import { validateImportData, repairFolderHierarchy, mergeImportedStyles } from "./librarySerialization";
import { parsePageMarker } from "./pageMarker";
import React from "react";
import PropTypes from "prop-types";
import { locale, readStorage, writeToStorage, scrollToLine, scrollToStyle, getUpdateTestConfig, clearUpdateTestConfig, checkUpdate, prefetchUpdateZip, downloadAndInstallUpdate, nativeAlert } from "./utils";
import { shouldRunUpdateCheck } from "./updateLogic";
import { getNode, readUxpMigrationState, syncLegacyPanelName } from "./uxpMigration";
import config from "./config";
import { getNextLineNumberState } from "./lineNumbering";
import { CUSTOM_IMAGE_THEME_ID, normalizeCustomThemes, normalizeEditorTheme, setCustomEditorThemes } from "./themePresets";
import { normalizeBackgroundImage } from "./backgroundImage";
import { toggleStyleStroke } from "./styleStroke";
import { normalizeStyleBackgroundColor } from "./styleBackground";
import { applyThemeState } from "./lib/themeManager";
import { getDefaultShortcuts, migrateShortcutDefaults } from "./shortcutCommands";
import { getStoredSelectionLineIndex } from "./multiBubbleHistory";
import { collectDescendantIds, getAutomaticTagStyles } from "./folderUtils";
import { perfMeasure } from "./perfDebug";
import { useKeyboardAccessPrompt } from "./keyboardAccess";
import { useUxpPlatformPackage } from "./uxpPlatformPackage";
import { useStudioScript, useStudioPage } from "./studioScript";
import { useAutoCollapseGuard } from "./autoCollapse";
import { TAB_FIELDS, createTab, migrateTabStorage, moveTab } from "./tabStorage";
import { applyAutoTabNames, buildPrefixLookup, getNextDefaultTabName } from "./tabNames";
import { getInterfaceDirection, getInterfaceLanguage } from "./interfaceLanguage";
import { loadTextShapeREngine } from "./textShapeREngineLoader";
import { normalizeSmartPasteHyphenation } from "./oneClick/hyphenationLanguages";
import {
  cycleStyleSizePreset,
  normalizeStyleSizePresets,
  normalizeStyleSizePresetWidthConfig,
  setStyleSizePreset,
  updateActiveStyleSizePreset,
} from "./styleSizePresets";
import {
  STYLE_SIZE_TIP_THRESHOLD,
  normalizeStyleSizeTipCount,
  recordStyleSizeChange,
} from "./styleSizeTip";
import { normalizeSeenFeatureTips, showFeatureTip } from "./featureTips";
import { normalizeRefontRules } from "./oneClick/refont";
import { defaultUiLayout, normalizeUiLayout } from "./uiLayout";
const storage = readStorage();
// A successful application is the clearest signal that someone is relying on
// TextShapeR. Five applied suggestions are enough to introduce the learning
// control without interrupting a first-time user.
const TEXT_SHAPER_LEARN_TIP_THRESHOLD = 5;
// Centring right after a paste: off, each text in its bubble, or the same
// with double bubbles shared between their texts. Stored and imported values
// are untrusted, so unknown modes fall back to off.
const AUTO_CENTER_MODES = ["off", "single", "multi"];
const normalizeAutoCenterMode = (value) => (AUTO_CENTER_MODES.indexOf(value) !== -1 ? value : "off");
// Smart paste: the style size is a ceiling the fit may shrink down to this
// fraction of it. Stored and imported values are untrusted, so anything that
// is not a finite number falls back to the default.
const SMART_PASTE_MIN_SCALE_DEFAULT = 0.75;
const normalizeSmartPasteMinScale = (value) => {
  const num = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(num)) return SMART_PASTE_MIN_SCALE_DEFAULT;
  return Math.round(Math.min(1, Math.max(0.5, num)) * 100) / 100;
};
// Transient toast shown above the footer (smart paste fallbacks, toggles)
const NOTICE_KINDS = ["info", "warning"];
let lastNoticeId = 0;
const hasTextShapeRLearning = (value) => Number(value?.samples) > 0;
// Quiet time after the last tuning change before the line-break model refit
const TEXT_SHAPER_LINE_MODEL_IDLE_MS = 1500;

const storeFields = [
  "notFirstTime",
  "whatsNewSeen",
  "text",
  "styles",
  "folders",
  "textScale",
  "textSizeIncrement",
  "currentLineIndex",
  "currentStyleId",
  "usedLineStyles",
  "pastePointText",
  "ignoreLinePrefixes",
  "ignoreTags",
  "defaultStyleId",
  "autoClosePSD",
  "checkUpdates",
  "autoUpdate",
  "currentFolderTagPriority",
  "resizeTextBoxOnCenter",
  "images",
  "shortcut",
  "language",
  "direction",
  "readingOrder",
  "lastOpenedImagePath",
  "multiBubbleMode",
  "autoCenterMode",
  "smartPaste",
  "pasteOnClick",
  "smartPasteAutoClean",
  "smartPasteDistribute",
  "smartPasteMinScale",
  "smartPasteHyphenation",
  "refontRules",
  "showTips",
  "seenFeatureTips",
  "showQuickStyleSize",
  "sizeButtonModifiers",
  "inlineTextShapeR",
  "textShapeRPerformanceTipShown",
  "textShapeRUsageCount",
  "textShapeRLearnUsed",
  "textShapeRLearnTipShown",
  "textShapeRBubbleAware",
  "dehyphenateTextShapeR",
  "preserveTextShapeRSpaces",
  "autoScrollText",
  "textShapeRTuning",
  "internalPadding",
  "interpretMarkdown",
  "styleSizeStep",
  "styleSizeTipCount",
  "styleSizeTipLastChangeAt",
  "styleSizeTipShown",
  "resetLineCounterOnPage",
  "tabs",
  "currentTabId",
  "uiLayout",
  "editorTheme",
  "customThemes",
  "backgroundImage",
];

// Fields that belong to each tab (text script + PSD sync)
const tabFields = TAB_FIELDS;
// These values live inside `tabs`. Keeping another top-level copy nearly
// doubled text-heavy storage files and their JSON serialization cost. They
// remain readable for migration, but new writes persist only the tab schema.
const persistedFields = storeFields.filter((field) => !tabFields.includes(field));

// The textarea always reads "\r" as a line break while the rows split on "\n"
// only: a stray one would put them a row apart for the rest of the script.
const normalizeLineBreaks = (value) => {
  const text = String(value);
  return text.indexOf("\r") < 0 ? text : text.replace(/\r\n?/g, "\n");
};

// The style library is immutable between edits. Build its tab-name lookup
// once, without repeatedly concatenating a growing array on every keystroke.
const tabPrefixLookups = new WeakMap();
const getTabNameOptions = (state) => {
  const styles = state.styles || [];
  let stylePrefixLookup = tabPrefixLookups.get(styles);
  if (!stylePrefixLookup) {
    const prefixes = [];
    for (const style of styles) {
      if (style.prefixesDisabled) continue;
      for (const prefix of style.prefixes || []) prefixes.push(prefix);
    }
    stylePrefixLookup = buildPrefixLookup(prefixes);
    tabPrefixLookups.set(styles, stylePrefixLookup);
  }
  return { label: locale.tabDefaultName || "Tab", ignorePrefixes: state.ignoreLinePrefixes || [], stylePrefixLookup };
};

const loadTabIntoState = (state, tab) => {
  state.currentTabId = tab.id;
  state.text = normalizeLineBreaks(tab.text || "");
  state.images = tab.images || [];
  state.currentLineIndex = tab.currentLineIndex || 0;
  state.lastOpenedImagePath = tab.lastOpenedImagePath || null;
  state.usedLineStyles = tab.usedLineStyles || {};
  // Stored selections are bound to the previously opened PSD
  state.storedSelections = [];
};

const shouldShowTextShapeRLearnTip = (state) => (
  Number(state.textShapeRUsageCount) >= TEXT_SHAPER_LEARN_TIP_THRESHOLD &&
  state.inlineTextShapeR &&
  state.showTips !== false &&
  state.uiLayout?.visible?.preview !== false &&
  state.uiLayout?.visible?.previewWidget !== false &&
  state.textShapeRLearnUsed !== true &&
  state.textShapeRLearnTipShown !== true &&
  !hasTextShapeRLearning(state.textShapeRTuning)
);

const showTextShapeRLearnTipIfEligible = (state) => {
  if (!shouldShowTextShapeRLearnTip(state)) return;
  state.textShapeRLearnTipShown = true;
  state.textShapeRLearnTipVisible = true;
};

const showStyleSizeTipIfEligible = (state) => {
  if (
    normalizeStyleSizeTipCount(state.styleSizeTipCount) < STYLE_SIZE_TIP_THRESHOLD ||
    state.showTips === false ||
    state.styleSizeTipShown === true
  ) return;
  state.styleSizeTipShown = true;
  state.styleSizeTipVisible = true;
};

const defaultShortcut = getDefaultShortcuts();
const shortcutMigration = migrateShortcutDefaults(storage.data?.shortcut, defaultShortcut);

const normalizeFolders = (folders) => {
  folders = repairFolderHierarchy(folders);
  const normalized = (folders || []).map((folder) => {
    const parentId = folder?.parentId === undefined || folder?.parentId === null || folder?.parentId === "" ? null : folder.parentId;
    return {
      ...folder,
      parentId,
      order: typeof folder?.order === "number" ? folder.order : 0,
    };
  });
  const ids = new Set(normalized.map((folder) => folder.id));
  normalized.forEach((folder) => {
    if (folder.parentId === folder.id || (folder.parentId && !ids.has(folder.parentId))) {
      folder.parentId = null;
    }
  });
  const siblingsMap = new Map();
  normalized.forEach((folder) => {
    const key = folder.parentId || "__root__";
    if (!siblingsMap.has(key)) siblingsMap.set(key, []);
    siblingsMap.get(key).push(folder);
  });
  siblingsMap.forEach((siblings) => {
    siblings
      .sort((a, b) => {
        const orderA = typeof a.order === "number" ? a.order : 0;
        const orderB = typeof b.order === "number" ? b.order : 0;
        return orderA - orderB;
      })
      .forEach((folder, index) => {
        folder.order = index;
      });
  });
  return normalized;
};

const buildPrefixIndex = (prefixes) => {
  const index = new Map();
  (prefixes || []).forEach((data) => {
    if (!data?.prefix) return;
    const key = data.prefix[0];
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(data);
  });
  // Prefer the longest mark. Older CEP engines may reorder ties in Array.sort.
  index.forEach((list) => list.sort((a, b) => b.prefix.length - a.prefix.length || a.order - b.order));
  return index;
};

const findPrefixMatch = (index, text) => {
  if (!text) return null;
  const prefixes = index.get(text[0]);
  if (!prefixes) return null;
  return prefixes.find((data) => text.startsWith(data.prefix)) || null;
};

// Key by the exact parsed rows so a bulk update or a recorded paste cannot
// accidentally reuse an earlier script's prefixes or used styles.
const lineParsers = new WeakMap();

const parseScriptLine = (parser, rawText, rawIndex, previousStyle) => {
  const { stylePrefixIndex, ignoreLinePrefixes, ignoreTagsRegex, usedLineStyles, stylesById } = parser;
  let ignorePrefix = "";
  for (let p = 0; p < ignoreLinePrefixes.length; p++) {
    if (rawText.startsWith(ignoreLinePrefixes[p])) {
      ignorePrefix = ignoreLinePrefixes[p];
      break;
    }
  }
  const hasStylePrefix = findPrefixMatch(stylePrefixIndex, rawText);

  let stylePrefix = "";
  let style = null;

  if (rawText.startsWith("//")) {
    stylePrefix = rawText.startsWith("//:") ? "//:" : "//";
    style = previousStyle;
  } else if (hasStylePrefix) {
    stylePrefix = hasStylePrefix.prefix;
    style = hasStylePrefix.style;
  }
  const usedEntry = usedLineStyles[rawIndex];
  const usedStyle = usedEntry && usedEntry.rawText === rawText ? (stylesById.get(usedEntry.styleId) || null) : null;

  let text = rawText;
  if (ignorePrefix) text = text.replace(ignorePrefix, "");
  if (stylePrefix) text = text.replace(stylePrefix, "");
  if (ignoreTagsRegex) {
    ignoreTagsRegex.lastIndex = 0;
    text = text.replace(ignoreTagsRegex, "");
  }
  text = text.trim();
  const isPage = parsePageMarker(rawText);
  const ignore = !!ignorePrefix || !text || isPage;
  return { rawText, rawIndex, ignorePrefix, stylePrefix, style, usedStyle, ignore, isPage, index: 0, text };
};

// The caret is only a hint. Verify both sides of the edit, including the
// original line boundaries, before skipping a full parse (paste, undo, IME).
const editScriptLine = (state, text, caret) => {
  const parser = lineParsers.get(state.lines);
  if (!parser || parser.styleId !== state.currentStyleId || parser.usedLineStyles !== state.usedLineStyles) return null;
  if (!Number.isInteger(caret)) return null;
  if (!text || caret < 0 || caret > text.length) return null;
  const start = caret ? text.lastIndexOf("\n", caret - 1) + 1 : 0;
  const newline = text.indexOf("\n", caret);
  const end = newline < 0 ? text.length : newline;
  let offset = 0;
  let index = 0;
  while (offset < start && index < state.lines.length) offset += state.lines[index++].rawText.length + 1;
  const line = state.lines[index];
  if (!line || offset !== start || line.ignore) return null;
  const oldEnd = start + line.rawText.length;
  if (state.text.length - oldEnd !== text.length - end ||
      state.text.slice(0, start) !== text.slice(0, start) ||
      state.text.slice(oldEnd) !== text.slice(end)) return null;

  const rawText = text.slice(start, end);
  if (rawText.startsWith("//") !== line.rawText.startsWith("//")) return null;
  const edited = parseScriptLine(parser, rawText, index, line.style);
  if (edited.ignore || edited.style !== line.style || edited.usedStyle !== line.usedStyle) return null;
  edited.index = line.index;
  if (line.last) edited.last = true;
  const lines = state.lines.slice();
  lines[index] = edited;
  lineParsers.set(lines, parser);
  return lines;
};

const initialState = {
  notFirstTime: false,
  // Version of the last "What's new" tour seen (config.whatsNewVersion)
  whatsNewSeen: null,
  initiated: false,
  text: "",
  lines: [],
  styles: [],
  folders: [],
  openFolders: [],
  textScale: null,
  textSizeIncrement: 1,
  currentLine: null,
  currentLineIndex: 0,
  currentStyle: null,
  currentStyleId: null,
  // The style a script tag put on the current line, and the one to go back to
  // on the next line without a tag
  tagStyleId: null,
  tagReturnStyleId: null,
  usedLineStyles: {},
  pastePointText: false,
  ignoreLinePrefixes: ["##"],
  ignoreTags: [],
  defaultStyleId: null,
  autoClosePSD: false,
  checkUpdates: config.checkUpdates,
  autoUpdate: storage.data?.autoUpdate === true,
  currentFolderTagPriority: storage.data?.currentFolderTagPriority !== false,
  resizeTextBoxOnCenter: false,
  showTips: storage.data?.showTips !== false,
  showQuickStyleSize: storage.data?.showQuickStyleSize !== false,
  sizeButtonModifiers: storage.data?.sizeButtonModifiers === true,
  inlineTextShapeR: storage.data?.inlineTextShapeR !== false,
  textShapeRPerformanceTipShown: storage.data?.textShapeRPerformanceTipShown === true,
  textShapeRPerformanceTipVisible: false,
  textShapeRBubbleAware: storage.data?.textShapeRBubbleAware === true,
  preserveTextShapeRSpaces: storage.data?.preserveTextShapeRSpaces === true,
  autoScrollText: storage.data?.autoScrollText !== false,
  dehyphenateTextShapeR: storage.data?.dehyphenateTextShapeR === true,
  textShapeRTuning: storage.data?.textShapeRTuning || null,
  modalType: null,
  modalData: {},
  images: [],
  language: "auto",
  direction: "ltr",
  lastOpenedImagePath: null,
  storedSelections: [],
  multiBubbleMode: false,
  internalPadding: 10,
  interpretMarkdown: storage.data?.interpretMarkdown !== false,
  styleSizeStep: 1,
  resetLineCounterOnPage: storage.data?.resetLineCounterOnPage !== false,
  ...storage.data,
  textShapeRUsageCount: Math.min(
    TEXT_SHAPER_LEARN_TIP_THRESHOLD,
    Math.max(0, Math.floor(Number(storage.data?.textShapeRUsageCount) || 0))
  ),
  textShapeRLearnUsed: storage.data?.textShapeRLearnUsed === true || hasTextShapeRLearning(storage.data?.textShapeRTuning),
  textShapeRLearnTipShown: storage.data?.textShapeRLearnTipShown === true,
  textShapeRLearnTipVisible: false,
  styleSizeTipCount: normalizeStyleSizeTipCount(storage.data?.styleSizeTipCount),
  styleSizeTipLastChangeAt: Math.max(0, Number(storage.data?.styleSizeTipLastChangeAt) || 0),
  styleSizeTipShown: storage.data?.styleSizeTipShown === true,
  styleSizeTipVisible: false,
  seenFeatureTips: normalizeSeenFeatureTips(storage.data?.seenFeatureTips),
  activeFeatureTip: null,
  // Per-session action counts behind tips that wait for a repeated action
  featureTipCounts: {},
  shortcut: shortcutMigration.shortcuts,
  // Live keyboard state (is the keep-size modifier held right now); never
  // persisted, and placed after the storage spread so it always starts false
  keepSizeHeld: false,
  // Stroke mode: for the pages that need it, so it starts off in each session
  uiLayout: normalizeUiLayout(storage.data?.uiLayout),
  autoCenterMode: normalizeAutoCenterMode(storage.data?.autoCenterMode),
  // Smart paste settings sit after the storage spread so stored values are
  // always normalized. Smart paste and line distribution are on by default.
  smartPaste: storage.data?.smartPaste !== false,
  // Exclusive with multi-bubble: a stored pair where both are on keeps multi-bubble
  pasteOnClick: storage.data?.pasteOnClick === true && storage.data?.multiBubbleMode !== true,
  smartPasteAutoClean: storage.data?.smartPasteAutoClean === true,
  smartPasteDistribute: storage.data?.smartPasteDistribute !== false,
  smartPasteMinScale: normalizeSmartPasteMinScale(storage.data?.smartPasteMinScale),
  smartPasteHyphenation: normalizeSmartPasteHyphenation(storage.data?.smartPasteHyphenation),
  // How the page reads, for the parts of a double or triple bubble: manga
  // (right to left) unless the user picked comics and manhwa (left to right)
  readingOrder: storage.data?.readingOrder === "ltr" ? "ltr" : "rtl",
  refontRules: normalizeRefontRules(storage.data?.refontRules),
  // Never persisted: a toast only belongs to the current session
  notice: null,
  // The theme registry is filled by the theme manager at import time, so the
  // stored id can already point at a custom theme here
  customThemes: normalizeCustomThemes(storage.data?.customThemes),
  backgroundImage: normalizeBackgroundImage(storage.data?.backgroundImage),
  editorTheme: normalizeEditorTheme(storage.data?.editorTheme),
  stylePrefixRefreshVersion: 0,
};

// Persist the pre-tab -> tab migration immediately. Waiting for a later user
// action leaves the only copy of the migrated text in memory and also lets
// stale tabs win after an older TypeR version has rewritten top-level fields.
const tabStorage = migrateTabStorage(
  storage.data,
  (locale.tabDefaultName || "Tab") + " 1"
);
initialState.tabs = applyAutoTabNames(tabStorage.tabs, getTabNameOptions(initialState));
initialState.currentTabId = tabStorage.currentTabId;
const activeTab = initialState.tabs.find((tab) => tab.id === initialState.currentTabId) || initialState.tabs[0];
loadTabIntoState(initialState, activeTab);
// Captured coordinates belong to a live Photoshop session and must be recaptured.
initialState.storedSelections = [];

if (shortcutMigration.migrated) {
  writeToStorage({ shortcut: initialState.shortcut });
}

// Settings removed in 3.0. The multi-tab switch turned off now means a hidden
// tab bar, which keeps the same panel.
const removedFields = ["multiTabEnabled", "middleEast", "autoScrollStyle", "pageLineColor"];
if (storage.data && removedFields.some((field) => field in storage.data)) {
  if (storage.data.multiTabEnabled === false) {
    initialState.uiLayout = { ...initialState.uiLayout, visible: { ...initialState.uiLayout.visible, tabBar: false } };
  }
  const cleanedData = { uiLayout: initialState.uiLayout };
  removedFields.forEach((field) => {
    cleanedData[field] = undefined;
  });
  writeToStorage(cleanedData);
}

if (tabStorage.migrated) {
  const migratedData = {
    tabs: initialState.tabs,
    currentTabId: initialState.currentTabId,
  };
  // Remove the legacy duplicates only after their values are safely inside
  // the active tab in the very same storage write.
  tabFields.forEach((field) => {
    migratedData[field] = undefined;
  });
  writeToStorage(migratedData);
}

const baseReducer = (state, action) => {
  if (action.type === "import" || action.type === "importStyleLibrary" || action.type === "importStyleFolder") {
    try {
      // importStyleFolder (FontScanR) sends a new folder and styles without ids:
      // the reducer assigns them, so only their shape is validated here.
      const data = action.type === "import"
        ? action.data
        : action.type === "importStyleFolder"
          ? { folders: [{ ...action.folder, id: action.folder?.id || "importStyleFolder" }], exportedStyles: action.styles || [] }
          : { folders: action.folders || [], styles: action.styles || [] };
      validateImportData(data);
    } catch (error) { nativeAlert(locale.errorImportStyles, locale.errorTitle, true); return state; }
  }
  let thenScroll = false;
  let thenSelectStyle = false;
  let forceStylePrefixRefresh = false;
  let changedUsedLineIndices = null;
  const newState = Object.assign({}, state);
  switch (action.type) {
    case "showFirstRunWalkthrough": {
      newState.notFirstTime = true;
      // A new user starts with the basics, not with what changed since 2.5
      newState.whatsNewSeen = config.whatsNewVersion;
      if (!state.modalType) {
        newState.modalType = "walkthrough";
        newState.modalData = {};
      }
      break;
    }

    case "completeWalkthrough": {
      newState.notFirstTime = true;
      // The full walkthrough covers What's new. Closed before its end (a
      // known user replaying it from Help), it does not.
      if (action.finished) newState.whatsNewSeen = config.whatsNewVersion;
      newState.modalType = null;
      newState.modalData = {};
      break;
    }

    // Shown once to users updating from an older version
    case "showWhatsNew": {
      if (!state.modalType) {
        newState.modalType = "whatsNew";
        newState.modalData = {};
      }
      break;
    }

    case "completeWhatsNew": {
      newState.whatsNewSeen = config.whatsNewVersion;
      newState.modalType = null;
      newState.modalData = {};
      break;
    }

    case "import": {
      for (const field in action.data) {
        if (!Object.prototype.hasOwnProperty.call(action.data, field)) continue;
        if (!storeFields.includes(field)) continue;
        if (field === "styles" && state.styles) {
          newState[field] = mergeImportedStyles(state.styles, action.data.styles, action.keepExistingStyles === true);
        } else if (field === "folders" && action.keepExistingStyles === true && Array.isArray(state.folders) && Array.isArray(action.data.folders)) {
          // The styles kept from the current library keep their folders
          const importedIds = action.data.folders.map((folder) => folder.id);
          newState.folders = action.data.folders.concat(state.folders.filter((folder) => !importedIds.includes(folder.id)));
        } else {
          newState[field] = action.data[field];
        }
      }
      // Load imported tab fields before the reducer mirrors the active state
      // back into tabs, otherwise the current script overwrites the backup.
      if (action.data.tabs) {
        const importedTabs = migrateTabStorage(action.data, (locale.tabDefaultName || "Tab") + " 1");
        newState.tabs = importedTabs.tabs;
        loadTabIntoState(newState, importedTabs.tabs.find(tab => tab.id === importedTabs.currentTabId));
      } else if (tabFields.some(field => Object.prototype.hasOwnProperty.call(action.data, field))) {
        newState.storedSelections = [];
      }
      if (action.data.uiLayout) {
        newState.uiLayout = normalizeUiLayout(action.data.uiLayout);
      }
      if ("autoCenterMode" in action.data) {
        newState.autoCenterMode = normalizeAutoCenterMode(action.data.autoCenterMode);
      }
      if ("smartPaste" in action.data) newState.smartPaste = action.data.smartPaste !== false;
      if ("pasteOnClick" in action.data) newState.pasteOnClick = action.data.pasteOnClick === true;
      if (newState.multiBubbleMode && newState.pasteOnClick) newState.pasteOnClick = false;
      if ("smartPasteAutoClean" in action.data) {
        newState.smartPasteAutoClean = action.data.smartPasteAutoClean === true;
      }
      if ("smartPasteDistribute" in action.data) {
        newState.smartPasteDistribute = action.data.smartPasteDistribute !== false;
      }
      if ("smartPasteMinScale" in action.data) {
        newState.smartPasteMinScale = normalizeSmartPasteMinScale(action.data.smartPasteMinScale);
      }
      if ("smartPasteHyphenation" in action.data) {
        newState.smartPasteHyphenation = normalizeSmartPasteHyphenation(action.data.smartPasteHyphenation);
      }
      if ("readingOrder" in action.data) {
        newState.readingOrder = action.data.readingOrder === "ltr" ? "ltr" : "rtl";
      }
      if ("refontRules" in action.data) {
        newState.refontRules = normalizeRefontRules(action.data.refontRules);
      }
      break;
    }

    case "setText": {
      newState.text = normalizeLineBreaks(action.text ?? "");
      break;
    }

    // The What's new tour starts a new run on a practice tab left by an
    // earlier one: its lines are no longer marked as pasted
    case "clearPastedLines": {
      newState.usedLineStyles = {};
      newState.currentLineIndex = 0;
      thenScroll = true;
      break;
    }

    case "setCurrentLineIndex": {
      newState.currentLineIndex = action.index;
      thenSelectStyle = true;
      // A line reached without a click on it (TypeR Studio's page in front) is shown
      if (action.scroll) thenScroll = true;
      break;
    }

    case "prevLine": {
      if (!state.text) break;
      let newIndex = state.currentLineIndex;
      for (let i = newIndex - 1; i >= 0; i--) {
        if (!state.lines[i].ignore) {
          newState.currentLineIndex = state.lines[i].rawIndex;
          break;
        }
      }
      thenScroll = true;
      thenSelectStyle = true;
      break;
    }

    case "nextLine": {
      if (!state.text) break;
      if (action.add && typeof state.currentLineIndex === "number" && state.currentStyleId) {
        const currentLine = state.lines[state.currentLineIndex];
        if (currentLine && !currentLine.ignore) {
          newState.usedLineStyles = {
            ...(state.usedLineStyles || {}),
            [state.currentLineIndex]: {
              rawText: currentLine.rawText,
              styleId: state.currentStyleId,
            },
          };
          changedUsedLineIndices = [state.currentLineIndex];
        }
      }
      // A paste at a linked page boundary keeps the line but still reveals it.
      thenScroll = true;
      if (action.add && newState.currentLine.last) break;
      let newIndex = state.currentLineIndex;
      for (let i = newIndex + 1; i < state.lines.length; i++) {
        if (!state.lines[i].ignore) {
          newState.currentLineIndex = state.lines[i].rawIndex;
          break;
        }
      }
      thenSelectStyle = true;
      break;
    }

    case "commitLineBatch": {
      const usedLineStyles = { ...(state.usedLineStyles || {}) };
      const touched = [];
      for (const entry of action.entries || []) {
        const batchLine = state.lines[entry.lineIndex];
        if (!batchLine || batchLine.ignore || !entry.styleId) continue;
        usedLineStyles[entry.lineIndex] = {
          rawText: batchLine.rawText,
          styleId: entry.styleId,
        };
        touched.push(entry.lineIndex);
      }
      newState.usedLineStyles = usedLineStyles;
      changedUsedLineIndices = touched;
      if (
        typeof action.nextLineIndex === "number" &&
        state.lines[action.nextLineIndex] &&
        !state.lines[action.nextLineIndex].ignore
      ) {
        newState.currentLineIndex = action.nextLineIndex;
      }
      thenScroll = true;
      thenSelectStyle = true;
      break;
    }

    case "nextPage": {
      if (!state.text) break;
      // Find the next "Page X" marker.
      let foundNextPage = false;
      for (let i = state.currentLineIndex + 1; i < state.lines.length; i++) {
        const line = state.lines[i];
        if (parsePageMarker(line.rawText)) {
          // Select the first usable line after that page marker.
          for (let j = i + 1; j < state.lines.length; j++) {
            if (!state.lines[j].ignore) {
              newState.currentLineIndex = state.lines[j].rawIndex;
              foundNextPage = true;
              break;
            }
          }
          break;
        }
      }
      if (foundNextPage) {
        thenScroll = true;
        thenSelectStyle = true;
      }
      break;
    }

    case "previousPage": {
      if (!state.text) break;
      const pageMarkers = [];
      for (let i = 0; i < state.currentLineIndex; i++) {
        if (parsePageMarker(state.lines[i].rawText)) pageMarkers.push(i);
      }
      // The nearest marker is the current page; move to the one before it.
      const targetMarker = pageMarkers.length > 1 ? pageMarkers[pageMarkers.length - 2] : -1;
      if (targetMarker < 0) break;
      for (let i = targetMarker + 1; i < state.lines.length; i++) {
        if (parsePageMarker(state.lines[i].rawText)) break;
        if (!state.lines[i].ignore) {
          newState.currentLineIndex = state.lines[i].rawIndex;
          thenScroll = true;
          thenSelectStyle = true;
          break;
        }
      }
      break;
    }

    case "setCurrentStyleId": {
      newState.currentStyleId = action.id;
      break;
    }

    case "refreshStylePrefixes": {
      if (action.version !== state.stylePrefixRefreshVersion) return state;
      forceStylePrefixRefresh = true;
      break;
    }

    case "previousStyle":
    case "nextStyle": {
      if (!state.styles.length) break;
      const currentIndex = state.styles.findIndex((style) => style.id === state.currentStyleId);
      const baseIndex = currentIndex < 0 ? 0 : currentIndex;
      const direction = action.type === "previousStyle" ? -1 : 1;
      const nextIndex = (baseIndex + direction + state.styles.length) % state.styles.length;
      newState.currentStyleId = state.styles[nextIndex].id;
      break;
    }

    case "setStyleSizePreset": {
      let changed = false;
      const styles = state.styles.map((style) => {
        if (style.id !== action.id) return style;
        const nextStyle = setStyleSizePreset(style, action.size);
        if (nextStyle !== style) changed = true;
        return nextStyle;
      });
      newState.styles = changed ? styles : state.styles;
      break;
    }

    case "updateActiveStyleSizePreset": {
      let changed = false;
      const styles = state.styles.map((style) => {
        if (style.id !== action.id) return style;
        const nextStyle = updateActiveStyleSizePreset(style, action.size);
        if (nextStyle !== style) changed = true;
        return nextStyle;
      });
      newState.styles = changed ? styles : state.styles;
      if (changed && !state.styleSizeTipShown) {
        const tracking = recordStyleSizeChange({
          count: state.styleSizeTipCount,
          lastChangeAt: state.styleSizeTipLastChangeAt,
        }, action.now);
        newState.styleSizeTipCount = tracking.count;
        newState.styleSizeTipLastChangeAt = tracking.lastChangeAt;
        showStyleSizeTipIfEligible(newState);
      }
      break;
    }

    case "nextStyleSizePreset": {
      if (!state.currentStyleId) break;
      let changed = false;
      const styles = state.styles.map((style) => {
        if (style.id !== state.currentStyleId) return style;
        const nextStyle = cycleStyleSizePreset(style);
        if (nextStyle !== style) changed = true;
        return nextStyle;
      });
      newState.styles = changed ? styles : state.styles;
      break;
    }

    case "setTextScale": {
      let scale = parseInt(action.scale) || null;
      if (scale) {
        if (scale < 1) scale = 1;
        if (scale > 999) scale = 999;
      }
      newState.textScale = scale;
      break;
    }

    case "setTextSizeIncrement": {
      let increment = action.increment;
      if (increment === "" || increment === null || increment === undefined) {
        newState.textSizeIncrement = "";
      } else {
        increment = parseInt(increment) || 1;
        if (increment < 1) increment = 1;
        if (increment > 99) increment = 99;
        newState.textSizeIncrement = increment;
      }
      break;
    }

    case "saveFolder": {
      const editId = action.id || action.data.id;
      const { styleIds, ...folderPayload } = action.data;
      if (styleIds) {
        const styleIdSet = new Set(styleIds);
        const styles = state.styles.map((style) => {
          if (style.folder === editId && !styleIdSet.has(style.id)) {
            return { ...style, folder: null };
          }
          if (styleIdSet.has(style.id) && style.folder !== editId) {
            return { ...style, folder: editId };
          }
          return style;
        });
        newState.styles = styles;
      }
      let folders = state.folders.map((folder) => ({ ...folder }));
      const data = { ...folderPayload, id: editId };
      const parentId = data.parentId === undefined || data.parentId === null || data.parentId === "" ? null : data.parentId;
      data.parentId = parentId;
      if (data.parentId && !folders.find((folder) => folder.id === data.parentId)) {
        data.parentId = null;
      }
      let folder = folders.find((f) => f.id === editId);
      const siblings = folders.filter((f) => (f.parentId || null) === (data.parentId || null) && f.id !== editId);
      if (folder) {
        Object.assign(folder, data);
        folder.order = typeof data.order === "number" ? data.order : siblings.length;
      } else {
        folder = {
          ...data,
          order: typeof data.order === "number" ? data.order : siblings.length,
        };
        folders.push(folder);
      }
      folders = normalizeFolders(folders);
      newState.folders = folders;
      if (!state.folders.find((f) => f.id === editId)) {
        const toOpen = data.parentId ? [data.parentId, editId] : [editId];
        newState.openFolders = Array.from(new Set(state.openFolders.concat(toOpen)));
      } else if (state.folders.find((f) => f.id === editId)?.parentId !== data.parentId && data.parentId) {
        newState.openFolders = Array.from(new Set(state.openFolders.concat([data.parentId])));
      }
      break;
    }

    case "importStyleFolder": {
      const folderData = action.folder || {};
      const folderId = folderData.id || Math.random().toString(36).substring(2, 8);
      const siblingCount = state.folders.filter((folder) => !(folder.parentId || null)).length;
      const folder = {
        ...folderData,
        id: folderId,
        parentId: null,
        order: typeof folderData.order === "number" ? folderData.order : siblingCount,
      };
      const importedStyles = (action.styles || []).map((style) => ({
        ...style,
        id: style.id || Math.random().toString(36).substring(2, 8),
        folder: folderId,
        prefixes: style.prefixes || [],
        edited: style.edited || Date.now(),
      }));
      newState.folders = normalizeFolders(state.folders.concat(folder));
      newState.styles = state.styles.concat(importedStyles);
      newState.openFolders = Array.from(new Set(state.openFolders.concat(folderId)));
      break;
    }

    case "importStyleLibrary": {
      const importedFolders = action.folders || [];
      const importedStyles = action.styles || [];
      const folderIds = new Set(importedFolders.map((folder) => folder.id));
      // Imported top-level folders go after the existing ones
      const siblingCount = state.folders.filter((folder) => !(folder.parentId || null)).length;
      newState.folders = normalizeFolders(state.folders.concat(importedFolders.map((folder) => (
        folder.parentId ? folder : { ...folder, order: siblingCount + (folder.order || 0) }
      ))));
      newState.styles = state.styles.concat(
        importedStyles.map((style) => ({
          ...style,
          folder: folderIds.has(style.folder) ? style.folder : null,
          prefixes: style.prefixes || [],
          edited: style.edited || Date.now(),
        }))
      );
      newState.openFolders = Array.from(new Set(state.openFolders.concat(importedFolders.map((folder) => folder.id))));
      break;
    }

    case "deleteFolder": {
      if (!action.id) break;
      const idsToRemove = [action.id].concat(collectDescendantIds(state.folders, action.id));
      const folders = state.folders.filter((folder) => !idsToRemove.includes(folder.id)).map((folder) => ({ ...folder }));
      let styles = state.styles.concat([]);
      if (action.permanent) {
        styles = styles.filter((style) => !idsToRemove.includes(style.folder));
      } else {
        styles = styles.map((style) => {
          if (idsToRemove.includes(style.folder)) {
            return { ...style, folder: null };
          }
          return style;
        });
      }
      newState.styles = styles;
      newState.folders = normalizeFolders(folders);
      newState.openFolders = state.openFolders.filter((id) => id === "unsorted" || !idsToRemove.includes(id));
      break;
    }
    case "duplicateFolder": {
      const sourceId = action.id || action.data?.id;
      if (!sourceId) break;
      const originalFolder = state.folders.find((folder) => folder.id === sourceId);
      if (!originalFolder) break;
      const folders = state.folders.map((folder) => ({ ...folder }));
      const styles = state.styles.map((style) => ({ ...style }));
      const openFolders = state.openFolders.concat([]);
      const createdFolderIds = [];
      const duplicateStylesForFolder = (sourceFolderId, targetFolderId) => {
        const stylesToClone = state.styles.filter((style) => style.folder === sourceFolderId);
        stylesToClone.forEach((style) => {
          const newStyleId = Math.random().toString(36).substr(2, 8);
          styles.push({ ...style, id: newStyleId, name: style.name + " copy", folder: targetFolderId });
        });
      };
      const duplicateFolderRecursive = (folder, parentId) => {
        const siblingCount = folders.filter((f) => (f.parentId || null) === (parentId || null)).length;
        const newFolderId = Math.random().toString(36).substr(2, 8);
        const newFolder = {
          ...folder,
          id: newFolderId,
          name: folder.name + " copy",
          parentId: parentId || null,
          order: siblingCount,
        };
        delete newFolder.children;
        folders.push(newFolder);
        createdFolderIds.push(newFolderId);
        duplicateStylesForFolder(folder.id, newFolderId);
        const children = state.folders.filter((child) => (child.parentId || null) === folder.id);
        children.forEach((child) => duplicateFolderRecursive(child, newFolderId));
      };
      duplicateFolderRecursive(originalFolder, originalFolder.parentId);
      newState.folders = normalizeFolders(folders);
      newState.styles = styles;
      newState.openFolders = Array.from(new Set(openFolders.concat(createdFolderIds)));
      break;
    }

    case "toggleFolder": {
      let open = state.openFolders.concat([]);
      const id = action.id || "unsorted";
      if (open.includes(id)) open = open.filter((f) => f !== id);
      else open.push(id);
      newState.openFolders = open;
      break;
    }

    case "reorderFolders": {
      const parentId = action.parentId === undefined || action.parentId === null || action.parentId === "" ? null : action.parentId;
      const orderIds = action.order || [];
      const orderMap = new Map(orderIds.map((id, index) => [id, index]));
      const folders = state.folders.map((folder) => {
        if ((folder.parentId || null) !== parentId) return { ...folder };
        if (!orderMap.has(folder.id)) return { ...folder };
        return { ...folder, order: orderMap.get(folder.id) };
      });
      newState.folders = normalizeFolders(folders);
      break;
    }

    case "moveStyleToFolder": {
      const styleId = action.id;
      if (!styleId) break;
      const folderId = action.folderId === undefined || action.folderId === "" || action.folderId === "__unsorted__" ? null : action.folderId;
      if (folderId && !state.folders.find((folder) => folder.id === folderId)) break;
      const movedStyle = state.styles.find((style) => style.id === styleId);
      if (!movedStyle) break;

      const styles = state.styles
        .filter((style) => style.id !== styleId)
        .map((style) => ({ ...style }))
        .concat({ ...movedStyle, folder: folderId });
      const orderIds = action.order || [];
      if (!orderIds.length) {
        newState.styles = styles;
        break;
      }
      const orderMap = new Map(orderIds.map((id, index) => [id, index]));
      const targetStyles = styles
        .filter((style) => (style.folder || null) === folderId)
        .sort((a, b) => {
          const aOrder = orderMap.has(a.id) ? orderMap.get(a.id) : Number.MAX_SAFE_INTEGER;
          const bOrder = orderMap.has(b.id) ? orderMap.get(b.id) : Number.MAX_SAFE_INTEGER;
          return aOrder - bOrder;
        });

      newState.styles = styles.filter((style) => (style.folder || null) !== folderId).concat(targetStyles);
      break;
    }

    case "saveStyle": {
      const stylePayload = { ...action.data };
      if (typeof stylePayload.prefixes === "string") {
        const arr = stylePayload.prefixes.split(/(?:\r?\n|;)/);
        stylePayload.prefixes = arr.map((p) => p.trim()).filter(Boolean);
      } else if (!Array.isArray(stylePayload.prefixes)) {
        stylePayload.prefixes = [];
      }
      stylePayload.sizePresets = normalizeStyleSizePresets(stylePayload);
      Object.assign(stylePayload, normalizeStyleSizePresetWidthConfig(stylePayload));
      if ("backgroundColor" in stylePayload) {
        stylePayload.backgroundColor = normalizeStyleBackgroundColor(stylePayload.backgroundColor);
      }
      const editId = action.id || stylePayload.id;
      const styleExists = state.styles.some((s) => s.id === editId);
      newState.styles = styleExists
        ? state.styles.map((style) => (style.id === editId ? { ...style, ...stylePayload } : style))
        : state.styles.concat(stylePayload);
      break;
    }

    case "toggleStylePrefixes": {
      newState.styles = state.styles.map((style) => {
        if (style.id !== action.id) return style;
        return { ...style, prefixesDisabled: !style.prefixesDisabled };
      });
      break;
    }

    case "toggleStyleStroke": {
      newState.styles = state.styles.map((style) => (style.id === action.id ? toggleStyleStroke(style) : style));
      break;
    }

    case "deleteStyle": {
      newState.styles = state.styles.filter((s) => s.id !== action.id);
      break;
    }

    case "duplicateStyle": {
      const styleToDup = action.data || state.styles.find((s) => s.id === state.currentStyleId);
      if (styleToDup) {
        const newStyleId = Math.random().toString(36).substr(2, 8);
        const targetFolder = action.folderId === undefined ? styleToDup.folder : action.folderId;
        const newStyle = { ...styleToDup, id: newStyleId, name: styleToDup.name + " copy", folder: targetFolder || null };
        newState.styles = state.styles.concat(newStyle);
        newState.currentStyleId = newStyleId;
      }
      break;
    }

    case "setIgnoreLinePrefixes": {
      if (!action.data) {
        newState.ignoreLinePrefixes = [];
      } else if (Array.isArray(action.data)) {
        newState.ignoreLinePrefixes = action.data;
      } else if (typeof action.data === "string") {
        const arr = action.data.split(/(?:\r?\n|;)/);
        newState.ignoreLinePrefixes = arr.map((p) => p.trim()).filter(Boolean);
      }
      break;
    }

    case "setIgnoreTags": {
      if (!action.data) {
        newState.ignoreTags = [];
      } else if (Array.isArray(action.data)) {
        newState.ignoreTags = action.data;
      } else if (typeof action.data === "string") {
        const arr = action.data.split(/(?:\r?\n|;)/);
        newState.ignoreTags = arr.map((p) => p.trim()).filter(Boolean);
      }
      break;
    }

    case "setDefaultStyleId": {
      newState.defaultStyleId = action.id || null;
      break;
    }

  case "setPastePointText": {
    newState.pastePointText = !!action.isPoint;
    break;
  }

  case "setAutoClosePSD": {
    newState.autoClosePSD = !!action.value;
    break;
  }

  case "setCheckUpdates": {
    newState.checkUpdates = !!action.value;
    break;
  }

  case "setAutoUpdate": {
    newState.autoUpdate = !!action.value;
    break;
  }

  case "setCurrentFolderTagPriority": {
    newState.currentFolderTagPriority = !!action.value;
    break;
  }

  case "setResizeTextBoxOnCenter": {
    newState.resizeTextBoxOnCenter = !!action.value;
    break;
  }

  case "setLanguage": {
    newState.language = action.lang || "auto";
    break;
  }

  case "setDirection": {
    newState.direction = action.direction || "ltr";
    break;
  }

  case "setReadingOrder": {
    newState.readingOrder = action.value === "ltr" ? "ltr" : "rtl";
    break;
  }

    case "setKeepSizeHeld": {
      newState.keepSizeHeld = !!action.value;
      break;
    }

    case "setMultiBubbleMode": {
      newState.multiBubbleMode = !!action.value;
      if (!action.value) {
        newState.storedSelections = [];
      } else {
        // Paste on click and multi-bubble are exclusive: turning one on turns the other off
        newState.pasteOnClick = false;
      }
      break;
    }

    case "setAutoCenterMode": {
      newState.autoCenterMode = normalizeAutoCenterMode(action.value);
      break;
    }

    case "setSmartPaste": {
      newState.smartPaste = !!action.value;
      break;
    }

    case "setPasteOnClick": {
      newState.pasteOnClick = !!action.value;
      if (newState.pasteOnClick && state.multiBubbleMode) {
        newState.multiBubbleMode = false;
        newState.storedSelections = [];
      }
      break;
    }

    case "setSmartPasteAutoClean": {
      newState.smartPasteAutoClean = !!action.value;
      break;
    }

    case "setSmartPasteDistribute": {
      newState.smartPasteDistribute = !!action.value;
      break;
    }

    case "setSmartPasteMinScale": {
      newState.smartPasteMinScale = normalizeSmartPasteMinScale(action.value);
      break;
    }

    case "setSmartPasteHyphenation": {
      newState.smartPasteHyphenation = normalizeSmartPasteHyphenation(action.value);
      break;
    }

    case "setRefontRules": {
      newState.refontRules = normalizeRefontRules(action.rules);
      break;
    }

    case "showNotice": {
      const text = typeof action.text === "string" ? action.text.trim() : "";
      if (!text) break;
      // Unique even for two notices in the same millisecond, so a stale
      // auto-dismiss timer can never clear the next message
      lastNoticeId = Math.max(Date.now(), lastNoticeId + 1);
      newState.notice = {
        id: lastNoticeId,
        text,
        kind: NOTICE_KINDS.indexOf(action.kind) !== -1 ? action.kind : "info",
      };
      break;
    }

    case "clearNotice": {
      if (!state.notice) break;
      if (action.id === undefined || action.id === null || action.id === state.notice.id) {
        newState.notice = null;
      }
      break;
    }

    case "setStyleSizeStep": {
      let step = parseFloat(action.step);
      if (!Number.isFinite(step) || step <= 0) step = 1;
      newState.styleSizeStep = step;
      break;
    }

    case "setShowTips": {
      newState.showTips = !!action.value;
      if (!newState.showTips) {
        newState.textShapeRPerformanceTipVisible = false;
        newState.textShapeRLearnTipVisible = false;
        newState.styleSizeTipVisible = false;
        newState.activeFeatureTip = null;
      } else if (
        newState.inlineTextShapeR &&
        newState.uiLayout?.visible?.preview !== false &&
        !newState.textShapeRPerformanceTipShown
      ) {
        newState.textShapeRPerformanceTipShown = true;
        newState.textShapeRPerformanceTipVisible = true;
      }
      if (newState.showTips) {
        showTextShapeRLearnTipIfEligible(newState);
        showStyleSizeTipIfEligible(newState);
      }
      break;
    }

    case "hideStyleSizeTip": {
      newState.styleSizeTipVisible = false;
      break;
    }

    case "showFeatureTip": {
      const tipPatch = showFeatureTip(newState, action.id);
      if (!tipPatch || !Object.keys(tipPatch).length) return state;
      Object.assign(newState, tipPatch);
      break;
    }

    case "hideFeatureTip": {
      if (!action.id || newState.activeFeatureTip === action.id) newState.activeFeatureTip = null;
      break;
    }

    case "resetFeatureTips": {
      newState.seenFeatureTips = {};
      newState.activeFeatureTip = null;
      break;
    }

    case "setShowQuickStyleSize": {
      newState.showQuickStyleSize = !!action.value;
      break;
    }

    case "setSizeButtonModifiers": {
      newState.sizeButtonModifiers = !!action.value;
      break;
    }

    case "setInlineTextShapeR": {
      newState.inlineTextShapeR = !!action.value;
      if (newState.inlineTextShapeR) {
        if (
          state.showTips !== false &&
          state.uiLayout?.visible?.preview !== false &&
          !state.textShapeRPerformanceTipShown
        ) {
          newState.textShapeRPerformanceTipShown = true;
          newState.textShapeRPerformanceTipVisible = true;
        }
        showTextShapeRLearnTipIfEligible(newState);
      } else {
        newState.textShapeRPerformanceTipVisible = false;
        newState.textShapeRLearnTipVisible = false;
      }
      break;
    }

    case "showTextShapeRPerformanceTip": {
      if (newState.inlineTextShapeR && newState.showTips !== false && !newState.textShapeRPerformanceTipShown) {
        newState.textShapeRPerformanceTipShown = true;
        newState.textShapeRPerformanceTipVisible = true;
      }
      break;
    }

    case "hideTextShapeRPerformanceTip": {
      newState.textShapeRPerformanceTipVisible = false;
      break;
    }

    case "recordTextShapeRUse": {
      const currentCount = Math.max(0, Math.floor(Number(newState.textShapeRUsageCount) || 0));
      newState.textShapeRUsageCount = Math.min(TEXT_SHAPER_LEARN_TIP_THRESHOLD, currentCount + 1);
      // Not stored: the What's new tour checks its exercise with it
      newState.textShapeRAppliedThisSession = (state.textShapeRAppliedThisSession || 0) + 1;
      showTextShapeRLearnTipIfEligible(newState);
      break;
    }

    case "showTextShapeRLearnTip": {
      showTextShapeRLearnTipIfEligible(newState);
      break;
    }

    case "hideTextShapeRLearnTip": {
      newState.textShapeRLearnTipVisible = false;
      break;
    }

    case "setTextShapeRBubbleAware": {
      newState.textShapeRBubbleAware = !!action.value;
      break;
    }

    case "setTextShapeRTuning": {
      newState.textShapeRTuning = action.value || null;
      if (action.learned === true) newState.textShapeRLearnUsed = true;
      // Not stored: the What's new tour checks its exercise with it
      if (action.learned === true) newState.textShapeRLearnedThisSession = (state.textShapeRLearnedThisSession || 0) + 1;
      if (action.learned === true || hasTextShapeRLearning(action.value)) {
        newState.textShapeRLearnTipVisible = false;
      }
      break;
    }

    // The What's new tour gives back the learning it borrowed for its exercise
    case "restoreTextShapeRTuning": {
      newState.textShapeRTuning = action.value || null;
      newState.textShapeRLearnUsed = action.learnUsed === true;
      break;
    }

    case "setTextShapeRLineModel": {
      // Idle refit result: it only applies to the tuning it was fitted on. A
      // newer lesson in the meantime gets its own refit
      if (action.base && state.textShapeRTuning === action.base) {
        newState.textShapeRTuning = { ...action.base, ddp: action.ddp || null, ddpKey: action.ddpKey || null };
      }
      break;
    }

    case "setAutoScrollText": {
      newState.autoScrollText = action.value !== false;
      break;
    }

    case "setPreserveTextShapeRSpaces": {
      newState.preserveTextShapeRSpaces = action.value === true;
      break;
    }

    case "setDehyphenateTextShapeR": {
      newState.dehyphenateTextShapeR = action.value === true;
      break;
    }

    case "setLastOpenedImagePath": {
      // Captured bubbles belong to one page: switching page invalidates them.
      if (action.path && action.path !== state.lastOpenedImagePath) {
        newState.storedSelections = [];
      }
      newState.lastOpenedImagePath = action.path || null;
      break;
    }

    case "setModal": {
      newState.modalType = action.modal || null;
      newState.modalData = action.data || {};
      break;
    }

    case "setImages": {
      newState.images = action.images;
      break;
    }

    case "updateShortcut": {
      newState.shortcut = { ...defaultShortcut, ...state.shortcut, ...action.shortcut };
      break;
    }

    case "resetShortcut": {
      newState.shortcut = { ...defaultShortcut };
      break;
    }

    case "addSelectionBatch": {
      const entries = action.entries || [];
      if (!entries.length) break;
      const capturedAt = Date.now();
      const storedSelections = state.storedSelections.concat([]);
      const usedLineStyles = { ...(state.usedLineStyles || {}) };
      for (const entry of entries) {
        if (!entry || !entry.selection) continue;
        const styleId = entry.styleId || state.currentStyleId;
        const selectionWithStyle = {
          ...entry.selection,
          styleId,
          capturedAt,
        };
        if (typeof entry.lineIndex === "number") {
          selectionWithStyle.lineIndex = entry.lineIndex;
          const entryLine = state.lines[entry.lineIndex];
          if (entryLine && !entryLine.ignore && styleId) {
            usedLineStyles[entry.lineIndex] = {
              rawText: entryLine.rawText,
              styleId,
            };
          }
        }
        storedSelections.push(selectionWithStyle);
      }
      newState.storedSelections = storedSelections;
      newState.usedLineStyles = usedLineStyles;
      if (
        typeof action.nextLineIndex === "number" &&
        state.lines[action.nextLineIndex] &&
        !state.lines[action.nextLineIndex].ignore
      ) {
        newState.currentLineIndex = action.nextLineIndex;
        thenScroll = true;
        thenSelectStyle = true;
      }
      break;
    }

    case "clearSelections": {
      if (!action.preserveLine) {
        const restoredLineIndex = getStoredSelectionLineIndex(
          state.storedSelections[0],
          state.currentLineIndex,
          state.lines
        );
        if (restoredLineIndex !== state.currentLineIndex) {
          newState.currentLineIndex = restoredLineIndex;
          thenScroll = true;
          thenSelectStyle = true;
        }
      }
      // A partial smart batch only removes successful selections. Keep
      // failures and selections captured while the batch was running.
      newState.storedSelections = Array.isArray(action.completed)
        ? state.storedSelections.filter(selection => !action.completed.includes(selection))
        : [];
      break;
    }

    case "removeSelection": {
      if (action.index >= 0 && action.index < state.storedSelections.length) {
        const restoredLineIndex = getStoredSelectionLineIndex(
          state.storedSelections[action.index],
          state.currentLineIndex,
          state.lines
        );
        if (restoredLineIndex !== state.currentLineIndex) {
          newState.currentLineIndex = restoredLineIndex;
          thenScroll = true;
          thenSelectStyle = true;
        }
        newState.storedSelections = state.storedSelections.filter((_, i) => i !== action.index);
      }
      break;
    }

    case "setInternalPadding": {
      let padding = action.value === "" || action.value === null || action.value === undefined ? 0 : parseInt(action.value);
      if (isNaN(padding)) padding = 0;
      if (padding < 0) padding = 0;
      if (padding > 100) padding = 100;
      newState.internalPadding = padding;
      break;
    }

    case "setInterpretMarkdown": {
      newState.interpretMarkdown = action.value !== false;
      break;
    }

    case "setResetLineCounterOnPage": {
      newState.resetLineCounterOnPage = action.value !== false;
      break;
    }

    case "addTab": {
      const name = action.name || getNextDefaultTabName(state.tabs, locale.tabDefaultName || "Tab");
      // A caller that needs the new tab id right away passes its own
      const tab = {
        ...(action.id ? createTab(name, action.data, () => action.id) : createTab(name, action.data)),
        autoName: !action.name,
      };
      newState.tabs = state.tabs.concat(tab);
      // A new tab must be reachable, even with the tab bar hidden
      if (state.uiLayout?.visible?.tabBar === false) {
        newState.uiLayout = { ...state.uiLayout, visible: { ...state.uiLayout.visible, tabBar: true } };
      }
      loadTabIntoState(newState, tab);
      break;
    }

    case "switchTab": {
      if (action.id === state.currentTabId) break;
      const tab = state.tabs.find((t) => t.id === action.id);
      if (!tab) break;
      loadTabIntoState(newState, tab);
      break;
    }

    case "renameTab": {
      const name = (action.name || "").trim();
      if (!name) break;
      // Opening the rename field and leaving it unchanged is not a choice of name
      newState.tabs = state.tabs.map((tab) => (tab.id === action.id && tab.name !== name ? { ...tab, name, autoName: false } : tab));
      break;
    }

    case "moveTab": {
      newState.tabs = moveTab(state.tabs, action.id, action.slot);
      break;
    }

    case "setUiLayout": {
      newState.uiLayout = normalizeUiLayout(action.layout);
      break;
    }

    case "setEditorTheme": {
      newState.editorTheme = normalizeEditorTheme(action.theme);
      break;
    }

    case "setCustomThemes": {
      // The registry has to be updated before the theme id is validated,
      // otherwise a brand new theme would be rejected as unknown
      const customThemes = setCustomEditorThemes(action.themes);
      newState.customThemes = customThemes;
      if (action.theme !== undefined) {
        newState.editorTheme = normalizeEditorTheme(action.theme);
      } else if (!customThemes.some((theme) => theme.id === state.editorTheme)) {
        newState.editorTheme = normalizeEditorTheme(state.editorTheme);
      }
      break;
    }

    case "setBackgroundImage": {
      newState.backgroundImage = normalizeBackgroundImage(action.image);
      if (!newState.backgroundImage && state.editorTheme === CUSTOM_IMAGE_THEME_ID) {
        newState.editorTheme = "system";
      }
      break;
    }

    case "deleteTab": {
      const index = state.tabs.findIndex((tab) => tab.id === action.id);
      if (index < 0) break;
      const tabs = state.tabs.filter((tab) => tab.id !== action.id);
      // The last tab closed leaves an empty one: there is always a script to write in
      if (!tabs.length) tabs.push({ ...createTab(getNextDefaultTabName([], locale.tabDefaultName || "Tab")), autoName: true });
      newState.tabs = tabs;
      if (state.currentTabId === action.id) {
        loadTabIntoState(newState, tabs[Math.min(index, tabs.length - 1)]);
      }
      break;
    }

    // Close Other Tabs keeps `keepId`; Close All Tabs leaves one empty tab
    case "closeTabs": {
      const kept = state.tabs.filter((tab) => tab.id === action.keepId);
      const tabs = kept.length ? kept : [{ ...createTab(getNextDefaultTabName([], locale.tabDefaultName || "Tab")), autoName: true }];
      newState.tabs = tabs;
      if (tabs[0].id !== state.currentTabId) loadTabIntoState(newState, tabs[0]);
      break;
    }
  }

  // Detect which fields changed to skip unnecessary recomputation
  const stylesChanged = newState.styles !== state.styles;
  const foldersChanged = newState.folders !== state.folders;
  const textChanged = newState.text !== state.text;
  const ignoreLinePrefixesChanged = newState.ignoreLinePrefixes !== state.ignoreLinePrefixes;
  const ignoreTagsChanged = newState.ignoreTags !== state.ignoreTags;
  const currentFolderTagPriorityChanged = newState.currentFolderTagPriority !== state.currentFolderTagPriority;
  const imagesChanged = newState.images !== state.images;
  const lineIndexChanged = newState.currentLineIndex !== state.currentLineIndex;
  const styleIdChanged = newState.currentStyleId !== state.currentStyleId;
  const usedLineStylesChanged = newState.usedLineStyles !== state.usedLineStyles;
  const resetLineCounterOnPageChanged = newState.resetLineCounterOnPage !== state.resetLineCounterOnPage;

  const needsStyleProcessing = !state.initiated || stylesChanged || foldersChanged;

  // Selecting a style only affects line parsing through current-folder tag
  // isolation: skip the full text re-parse when that folder is unchanged
  // so clicking a style stays instant even with long scripts
  let stylePrefixContextChanged = styleIdChanged;
  if (styleIdChanged && !stylesChanged && state.initiated) {
    if (newState.currentFolderTagPriority === false) {
      stylePrefixContextChanged = false;
    } else {
      const prevFolder = state.currentStyle ? state.currentStyle.folder || null : null;
      const nextActive =
        newState.styles.find((style) => style.id === newState.currentStyleId) ||
        state.currentStyle ||
        null;
      const nextFolder = nextActive ? nextActive.folder || null : null;
      stylePrefixContextChanged = prevFolder !== nextFolder;
    }
  }

  // A direct style navigation must paint its active state before a potentially
  // long script re-parse. The provider schedules the folder-prefix refresh
  // after the browser has had a chance to render, and supersedes stale clicks.
  const deferStylePrefixRefresh =
    stylePrefixContextChanged &&
    (action.type === "setCurrentStyleId" ||
      action.type === "previousStyle" ||
      action.type === "nextStyle");
  if (deferStylePrefixRefresh) {
    newState.stylePrefixRefreshVersion = (state.stylePrefixRefreshVersion || 0) + 1;
    stylePrefixContextChanged = false;
  }

  const fullLineProcessing = needsStyleProcessing || textChanged ||
    ignoreLinePrefixesChanged || ignoreTagsChanged || currentFolderTagPriorityChanged ||
    imagesChanged || stylePrefixContextChanged ||
    resetLineCounterOnPageChanged || forceStylePrefixRefresh;
  const incrementalUsedStyleUpdate = !fullLineProcessing && usedLineStylesChanged &&
    Array.isArray(changedUsedLineIndices) && Array.isArray(state.lines) && state.lines.length > 0;
  const needsLineProcessing = fullLineProcessing || usedLineStylesChanged;

  // Phase 1: Style/folder validation and sorting (only when styles or folders changed)
  if (needsStyleProcessing) {
    if (foldersChanged || !state.initiated) {
      newState.folders = normalizeFolders(newState.folders);
    }

    // Keep untouched style objects identity-stable so memoized style and
    // line components can skip re-rendering after a single-style edit
    const validFolderIds = new Set(newState.folders.map((folder) => folder.id));
    newState.styles = (newState.styles || []).map((style) => {
      const folderId = style.folder || null;
      if (folderId === null || validFolderIds.has(folderId)) return style;
      return { ...style, folder: null };
    });

    if (newState.openFolders) {
      if (newState.openFolders.some((id) => id !== "unsorted" && !validFolderIds.has(id))) {
        newState.openFolders = newState.openFolders.filter((id) => id === "unsorted" || validFolderIds.has(id));
      }
    }

    if (newState.defaultStyleId) {
      const hasDefault = newState.styles.find((s) => s.id === newState.defaultStyleId);
      if (!hasDefault) newState.defaultStyleId = null;
    }

    const stylesByFolder = new Map();
    for (const style of newState.styles) {
      const key = style.folder || "__unsorted__";
      if (!stylesByFolder.has(key)) stylesByFolder.set(key, []);
      stylesByFolder.get(key).push(style);
    }
    const foldersByParent = new Map();
    for (const folder of newState.folders) {
      const key = folder.parentId || "__root__";
      if (!foldersByParent.has(key)) foldersByParent.set(key, []);
      foldersByParent.get(key).push(folder);
    }
    foldersByParent.forEach((folders) => {
      folders.sort((a, b) => {
        const orderA = typeof a.order === "number" ? a.order : 0;
        const orderB = typeof b.order === "number" ? b.order : 0;
        return orderA - orderB;
      });
    });
    let sortedStyles = (stylesByFolder.get("__unsorted__") || []).concat([]);
    const appendFolderStyles = (parentId = null) => {
      const children = foldersByParent.get(parentId || "__root__") || [];
      for (const folder of children) {
        const folderStyles = stylesByFolder.get(folder.id) || [];
        sortedStyles = sortedStyles.concat(folderStyles);
        appendFolderStyles(folder.id);
      }
    };
    appendFolderStyles(null);
    newState.styles = sortedStyles;
  }

  // Phase 2: Prefix building + line parsing (only when relevant fields changed).
  const editedLines = textChanged && action.type === "setText" && editScriptLine(state, newState.text, action.caret);
  // When a paste only recorded usedLineStyles on 1–3 lines,
  // update those lines + any following "//" continuation lines without
  // re-splitting and re-parsing the entire script.
  if (incrementalUsedStyleUpdate) {
    const usedLineStyles = newState.usedLineStyles || {};
    const prevLines = state.lines;
    const findStyleById = (styleId) => {
      if (!styleId) return null;
      const styles = newState.styles;
      for (let i = 0; i < styles.length; i++) {
        if (styles[i].id === styleId) return styles[i];
      }
      return null;
    };
    let nextLines = null;
    for (let t = 0; t < changedUsedLineIndices.length; t++) {
      const idx = changedUsedLineIndices[t];
      const base = (nextLines || prevLines)[idx];
      if (!base) continue;
      const entry = usedLineStyles[idx];
      const nextUsed = entry && entry.rawText === base.rawText ? findStyleById(entry.styleId) : null;
      if (base.usedStyle !== nextUsed) {
        if (!nextLines) nextLines = prevLines.slice();
        nextLines[idx] = { ...base, usedStyle: nextUsed };
      }
      // Propagate previousStyle to any immediately following "//" continuation lines
      let prevStyle = (nextLines || prevLines)[idx].usedStyle || (nextLines || prevLines)[idx].style;
      for (let k = idx + 1; k < prevLines.length; k++) {
        const cur = (nextLines || prevLines)[k];
        if (cur.ignore) continue;
        if (cur.rawText.startsWith("//")) {
          if (cur.style !== prevStyle) {
            if (!nextLines) nextLines = prevLines.slice();
            nextLines[k] = { ...cur, style: prevStyle };
          }
          if (cur.usedStyle || prevStyle) prevStyle = cur.usedStyle || prevStyle;
          continue;
        }
        break;
      }
    }
    if (nextLines) newState.lines = nextLines;
  } else if (editedLines) {
    newState.lines = editedLines;
  } else if (needsLineProcessing) {
    const stylePrefixes = [];
    const automaticTagStyles = getAutomaticTagStyles(
      newState.styles,
      newState.currentStyleId,
      newState.currentFolderTagPriority !== false
    );
    for (const style of automaticTagStyles) {
      if (style.prefixesDisabled) continue;
      for (const prefix of style.prefixes || []) {
        if (!prefix) continue;
        stylePrefixes.push({ prefix, style, order: stylePrefixes.length });
      }
    }
    const stylePrefixIndex = buildPrefixIndex(stylePrefixes);

    // Pre-compile a single regex for all ignoreTags instead of split/join per tag per line
    const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const ignoreTags = (newState.ignoreTags || []).filter(Boolean);
    const ignoreTagsRegex = ignoreTags.length
      ? new RegExp(ignoreTags.map(escapeRe).join("|"), "g")
      : null;

    let linesCounter = 0;
    const rawLines = newState.text ? newState.text.split("\n") : [];
    let lastTextLine = null;
    let previousStyle = null;
    let hasPageMarker = false;
    const hasImages = newState.images.length > 0;
    const ignoreLinePrefixes = newState.ignoreLinePrefixes || [];
    const usedLineStyles = newState.usedLineStyles || {};
    const stylesById = new Map();
    for (let i = 0; i < newState.styles.length; i++) {
      stylesById.set(newState.styles[i].id, newState.styles[i]);
    }
    const parser = {
      stylePrefixIndex, ignoreLinePrefixes, ignoreTagsRegex, usedLineStyles, stylesById,
      styleId: newState.currentStyleId, hasPageMarker: false,
    };
    const nextLines = new Array(rawLines.length);
    for (let rawIndex = 0; rawIndex < rawLines.length; rawIndex++) {
      const rawText = rawLines[rawIndex];
      const line = parseScriptLine(parser, rawText, rawIndex, previousStyle);
      const { ignore, isPage } = line;
      if (isPage) hasPageMarker = true;
      if (isPage && hasImages && lastTextLine) lastTextLine.last = true;
      const lineNumberState = getNextLineNumberState({
        linesCounter,
        isPage,
        ignore,
        resetLineCounterOnPage: newState.resetLineCounterOnPage,
      });
      linesCounter = lineNumberState.linesCounter;
      line.index = lineNumberState.index;
      if (!line.ignore) lastTextLine = line;
      // An untagged line breaks the previous tag's chain. Its // lines
      // use the normal default or manual selection until it is pasted.
      if (!line.ignore) previousStyle = line.usedStyle || line.style;
      nextLines[rawIndex] = line;
    }
    // Reuse previous line objects in place when nothing changed so memoized
    // line components skip re-rendering without allocating a second array.
    const prevLines = state.lines || [];
    for (let i = 0; i < nextLines.length; i++) {
      const line = nextLines[i];
      const prev = prevLines[i];
      if (
        prev &&
        prev.rawIndex === line.rawIndex &&
        prev.rawText === line.rawText &&
        prev.ignorePrefix === line.ignorePrefix &&
        prev.stylePrefix === line.stylePrefix &&
        prev.style === line.style &&
        prev.usedStyle === line.usedStyle &&
        prev.ignore === line.ignore &&
        prev.isPage === line.isPage &&
        prev.index === line.index &&
        prev.text === line.text &&
        prev.last === line.last
      ) {
        nextLines[i] = prev;
      }
    }
    newState.lines = nextLines;
    parser.hasPageMarker = hasPageMarker;
    lineParsers.set(nextLines, parser);
  }

  // A script with page markers but no linked pages: point to the page sync
  if (action.type === "setText" && textChanged && !state.seenFeatureTips?.pageSync &&
      !newState.images.length && lineParsers.get(newState.lines)?.hasPageMarker) {
    Object.assign(newState, showFeatureTip(newState, "pageSync"));
  }

  // Phase 3: Update currentLine (when lines or line index changed)
  let needsStyleLookup = needsLineProcessing || lineIndexChanged || styleIdChanged;
  if (needsLineProcessing || lineIndexChanged) {
    newState.currentLine = newState.lines[newState.currentLineIndex] || null;
    if (!newState.currentLine || newState.currentLine.ignore) {
      // The nearest usable line, the following ones first: editing the current
      // line must not send the user back to the top of the script
      const lines = newState.lines;
      const from = Math.max(0, Math.min(newState.currentLineIndex || 0, lines.length - 1));
      let newIndex = -1;
      for (let i = from; i < lines.length && newIndex < 0; i++) {
        if (!lines[i].ignore) newIndex = lines[i].rawIndex;
      }
      for (let i = from - 1; i >= 0 && newIndex < 0; i--) {
        if (!lines[i].ignore) newIndex = lines[i].rawIndex;
      }
      if (newIndex < 0) newIndex = 0;
      newState.currentLine = newState.lines[newIndex] || null;
      newState.currentLineIndex = newIndex;
    }
    // The tag of the line in use, written or changed where it is (in the script,
    // without leaving the line): its style is chosen at once, as reaching the
    // line would. A style picked by hand stays while the tag stays the same.
    const tagStyleOf = (line) => (line && line.style ? line.style.id : null);
    const tagEdited = !thenSelectStyle && !lineIndexChanged && !styleIdChanged &&
      !!state.currentLine && !!newState.currentLine &&
      state.currentLine.rawIndex === newState.currentLine.rawIndex &&
      tagStyleOf(state.currentLine) !== tagStyleOf(newState.currentLine);
    if (thenSelectStyle || tagEdited) {
      // Only explicit prefix styles (and // continuations) drive the style
      // picker on line change; recorded usedStyle must not override the
      // user's manual selection when advancing in multi-bubble mode (#205)
      // A tagged line takes its style for that line only: the next line without
      // a tag goes back to the style in use before the tag (main → SFX → main),
      // unless the user picked another style meanwhile or set a default style.
      const tagged = state.tagStyleId && newState.currentStyleId === state.tagStyleId;
      if (newState.currentLine?.style) {
        if (!tagged) newState.tagReturnStyleId = newState.currentStyleId;
        newState.currentStyleId = newState.currentLine.style.id;
        newState.tagStyleId = newState.currentLine.style.id;
      } else {
        if (newState.defaultStyleId) {
          newState.currentStyleId = newState.defaultStyleId;
        } else if (tagged && state.tagReturnStyleId) {
          newState.currentStyleId = state.tagReturnStyleId;
        }
        newState.tagStyleId = null;
        newState.tagReturnStyleId = null;
      }
      needsStyleLookup = true;
    }
  }

  // Phase 4: Update currentStyle (when style ID or lines changed)
  if (needsStyleLookup) {
    newState.currentStyle = newState.styles.find((s) => s.id === newState.currentStyleId);
    if (!newState.currentStyle) {
      const newId = newState.styles.length ? newState.styles[0].id : null;
      newState.currentStyle = newId ? newState.styles[0] : null;
      newState.currentStyleId = newId;
    }
  }

  // Phase 5: Open folder management
  if (!newState.initiated) {
    if (newState.currentStyle?.folder) {
      newState.openFolders = [newState.currentStyle.folder];
    } else {
      newState.openFolders = ["unsorted"];
    }
  }
  if (newState.currentStyle && newState.currentStyleId !== state.currentStyleId) {
    const folder = newState.currentStyle.folder || "unsorted";
    if (!newState.openFolders.includes(folder)) newState.openFolders = newState.openFolders.concat(folder);
    if (action.type !== "setCurrentStyleId") {
      scrollToStyle(newState.currentStyleId);
    }
  }
  if (thenScroll && newState.autoScrollText !== false) {
    scrollToLine(newState.currentLineIndex);
  }

  // Phase 5.5: Mirror the per-tab fields into the active tab so tabs stay
  // consistent and persisted on every change
  if (newState.tabs && newState.tabs.length) {
    let tabIndex = newState.tabs.findIndex((tab) => tab.id === newState.currentTabId);
    if (tabIndex < 0) {
      // Recover from an invalid tab id (e.g. settings imported from an older version)
      tabIndex = 0;
      newState.currentTabId = newState.tabs[0].id;
    }
    if (tabIndex >= 0) {
      const activeTab = newState.tabs[tabIndex];
      if (tabFields.some((field) => activeTab[field] !== newState[field])) {
        const tabs = newState.tabs.concat([]);
        const updatedTab = { ...activeTab };
        tabFields.forEach((field) => {
          updatedTab[field] = newState[field];
        });
        tabs[tabIndex] = updatedTab;
        newState.tabs = tabs;
      }
    }
  }

  // Phase 5.6: Tabs the user never renamed follow their script and pages.
  // Skip scanning every line of every tab when only cursor/usedStyle changed.
  const tabNameInputsChanged = !state.initiated || textChanged || imagesChanged || stylesChanged ||
    ignoreLinePrefixesChanged ||
    (newState.tabs && state.tabs && newState.tabs.length !== state.tabs.length) ||
    action.type === "addTab" || action.type === "closeTab" || action.type === "closeOtherTabs" ||
    action.type === "closeAllTabs" || action.type === "renameTab" || action.type === "resetTabName" ||
    action.type === "reorderTabs" || action.type === "switchTab" || action.type === "importState";
  if (newState.tabs && newState.tabs !== state.tabs && tabNameInputsChanged) {
    newState.tabs = applyAutoTabNames(newState.tabs, getTabNameOptions(newState));
  }

  // Phase 6: Storage - only write if a stored field actually changed
  newState.initiated = true;
  let hasStorageChange = false;
  for (let i = 0; i < persistedFields.length; i++) {
    if (newState[persistedFields[i]] !== state[persistedFields[i]]) {
      hasStorageChange = true;
      break;
    }
  }
  if (hasStorageChange) {
    const dataToStore = { storedSelections: undefined };
    let shouldDebounceStorage = false;
    for (let i = 0; i < persistedFields.length; i++) {
      const field = persistedFields[i];
      if (newState.hasOwnProperty(field)) {
        dataToStore[field] = newState[field];
      }
      if (
        newState[field] !== state[field] &&
        (field === "text" || field === "currentLineIndex" || field === "currentStyleId" || field === "textScale" ||
          field === "styles" || field === "usedLineStyles" || field === "storedSelections" || field === "tabs" ||
          field === "textShapeRUsageCount" || field === "seenFeatureTips" || field === "autoCenterMode" ||
          field === "multiBubbleMode" || field === "pasteOnClick" || field === "smartPasteAutoClean" ||
          field === "inlineTextShapeR" || field === "textShapeRBubbleAware")
      ) {
        shouldDebounceStorage = true;
      }
    }
    // Explicit undefined values remove legacy duplicates from the cached
    // storage object because JSON.stringify omits them on the next commit.
    tabFields.forEach((field) => {
      dataToStore[field] = undefined;
    });
    writeToStorage(dataToStore, false, {
      debounce: shouldDebounceStorage ? 300 : 0,
      idle: shouldDebounceStorage ? 750 : 0,
    });
  }

  return newState;
};

// Zero-cost wrapper while the profiler is off: it only times the reducer when
// the perf logger has been enabled from the settings
const reducer = (state, action) =>
  perfMeasure("dispatch", (action && action.type) || "init", () => baseReducer(state, action));

const Context = React.createContext();
const selectWholeState = (state) => state;
const shallowEqual = (left, right) => {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (let i = 0; i < leftKeys.length; i++) {
    const key = leftKeys[i];
    if (!Object.prototype.hasOwnProperty.call(right, key) || !Object.is(left[key], right[key])) return false;
  }
  return true;
};

// React.memo cannot shield a component from a Context update. Keep the
// provider value stable and let each consumer subscribe only to the state
// fields it reads; unrelated dispatches then cost no React render at all.
const useContext = (selector = selectWholeState) => {
  const store = React.useContext(Context);
  if (!store) throw new Error("TypeR context is unavailable");
  const selectorRef = React.useRef(selector);
  selectorRef.current = selector;
  const selectedRef = React.useRef(null);
  const initializedRef = React.useRef(false);
  const renderedSelection = selector(store.getState());
  if (!initializedRef.current || !shallowEqual(selectedRef.current, renderedSelection)) {
    selectedRef.current = renderedSelection;
    initializedRef.current = true;
  }
  const [, forceRender] = React.useReducer((count) => count + 1, 0);

  React.useLayoutEffect(() => {
    const checkForUpdates = () => {
      const nextSelection = selectorRef.current(store.getState());
      if (shallowEqual(selectedRef.current, nextSelection)) return;
      selectedRef.current = nextSelection;
      forceRender();
    };
    const unsubscribe = store.subscribe(checkForUpdates);
    checkForUpdates();
    return unsubscribe;
  }, [store]);

  return { state: selectedRef.current, dispatch: store.dispatch, getState: store.getState };
};
const ContextProvider = React.memo(function ContextProvider(props) {
  const [state, dispatch] = React.useReducer(reducer, initialState);
  const stateRef = React.useRef(state);
  const listenersRef = React.useRef(new Set());
  stateRef.current = state;
  const contextValue = React.useMemo(() => ({
    dispatch,
    getState: () => stateRef.current,
    subscribe: (listener) => {
      listenersRef.current.add(listener);
      return () => listenersRef.current.delete(listener);
    },
  }), [dispatch]);
  // Studio can link a TXT file to each script tab. Photoshop has no web bridge.
  React.useLayoutEffect(() => window.__typerWeb?.connectScriptStore?.(contextValue), [contextValue]);
  React.useLayoutEffect(() => {
    listenersRef.current.forEach((listener) => listener());
  }, [state]);
  React.useEffect(() => dispatch({}), []);
  // TextShapeR's line-break model is too slow to fit on a Learn click, so a
  // click leaves it stale. Refit it once the panel has been idle for a moment,
  // in short time slices; any newer tuning cancels the pending refit, so a
  // burst of clicks costs a single fit.
  React.useEffect(() => {
    const base = state.textShapeRTuning;
    if (!base || !Array.isArray(base.exemplars) || !base.exemplars.length) return undefined;
    let active = true;
    let cancelRefit = null;
    const timer = setTimeout(() => {
      loadTextShapeREngine().then((engine) => {
        if (!active || !engine.isTextShapeRLineModelStale(base)) return;
        cancelRefit = engine.scheduleTextShapeRLineModelRefit(base, (model) => {
          if (active) dispatch({ type: "setTextShapeRLineModel", base, ddp: model.ddp, ddpKey: model.ddpKey });
        });
      });
    }, TEXT_SHAPER_LINE_MODEL_IDLE_MS);
    return () => {
      active = false;
      clearTimeout(timer);
      if (cancelRefit) cancelRefit();
    };
  }, [state.textShapeRTuning]);
  React.useEffect(() => {
    if (!state.inlineTextShapeR) return undefined;
    let active = true;
    loadTextShapeREngine().then((engine) => {
      if (!active) return;
      engine.setDehyphenationEnabled(state.dehyphenateTextShapeR === true);
      engine.setPreserveTextShapeRSpaces(state.preserveTextShapeRSpaces === true);
      engine.setTextShapeRInterfaceLanguage(getInterfaceLanguage(state));
      engine.setTextShapeRTuning(state.textShapeRTuning);
    });
    return () => {
      active = false;
    };
  }, [state.inlineTextShapeR, state.preserveTextShapeRSpaces, state.dehyphenateTextShapeR, state.textShapeRTuning, state.language]);
  React.useEffect(() => {
    const version = state.stylePrefixRefreshVersion || 0;
    if (!version) return undefined;
    const timer = setTimeout(() => {
      dispatch({ type: "refreshStylePrefixes", version });
    }, 75);
    return () => clearTimeout(timer);
  }, [state.stylePrefixRefreshVersion]);
  // The text fields follow the text direction (textBlock); the panel itself
  // follows its interface language
  React.useEffect(() => {
    const direction = getInterfaceDirection(state);
    document.documentElement.setAttribute("dir", direction);
    if (document.body) {
      document.body.setAttribute("dir", direction);
    }
  }, [state.language]);
  React.useEffect(() => {
    applyThemeState({
      editorTheme: state.editorTheme,
      customThemes: state.customThemes,
      backgroundImage: state.backgroundImage,
    });
  }, [state.editorTheme, state.customThemes, state.backgroundImage]);
  const updateCheckRan = React.useRef(false);
  React.useEffect(() => {
    if (!state.checkUpdates || updateCheckRan.current) return;
    updateCheckRan.current = true;
    const now = Date.now();
    const updateTestConfig = getUpdateTestConfig();
    // The GitHub API allows 60 unauthenticated requests/hour per IP; one check
    // per day is plenty. The manual button and explicit local test mode bypass
    // this so a test can always run on the next panel startup.
    if (!updateTestConfig && !shouldRunUpdateCheck(readStorage("lastUpdateCheckAt"), now)) return;
    checkUpdate(config.appVersion).then((data) => {
      if (!updateTestConfig) writeToStorage({ lastUpdateCheckAt: now });
      if (!data) return;
      // Already installed on disk, only waiting for a Photoshop restart —
      // do not nag or reinstall in the meantime
      if (!data.testMode && readStorage("lastInstalledUpdateVersion") === data.version) return;
      if ((state.autoUpdate || updateTestConfig?.autoInstall) && data.downloadUrl) {
        downloadAndInstallUpdate(
          data.downloadUrl,
          null,
          ({ reloading }) => {
            if (data.testMode) {
              clearUpdateTestConfig();
            } else if (!reloading) {
              writeToStorage({ lastInstalledUpdateVersion: data.version });
            }
            if (reloading) return;
            nativeAlert(
              (locale.updateAutoInstalled || "TypeR {version} has been installed. Restart Photoshop to apply it.").replace("{version}", data.version),
              locale.successTitle,
              false
            );
          },
          () => {
            // Silent install failed: fall back to the interactive modal
            dispatch({ type: "setModal", modal: "update", data });
          },
          { expectedVersion: data.version }
        );
        return;
      }
      if (readStorage("skippedUpdateVersion") === data.version) return;
      // Fetch the zip in the background so the Install click is instant
      prefetchUpdateZip(data.downloadUrl);
      dispatch({ type: "setModal", modal: "update", data });
    }).catch(error => console.warn("Automatic update check failed:", error));
  }, [state.checkUpdates, state.autoUpdate]);
  useUxpPlatformPackage();
  // A script sent by TypeR Studio with the pages it opens here
  useStudioScript(dispatch, () => stateRef.current);
  // In TypeR Studio, the script follows the page in front
  useStudioPage(dispatch, () => stateRef.current);
  // Photoshop's "Auto-Collapse Iconic Panels" closes a panel in an icon dock at every click on the document
  useAutoCollapseGuard(dispatch);
  useKeyboardAccessPrompt(state.modalType);
  // Legacy panel: called "TypeR (CEP)", or "TypeR (old)" while TypeR UXP is installed (uxpMigration.js)
  React.useEffect(() => {
    try {
      if (readUxpMigrationState(getUpdateTestConfig()).eligibility !== "uxp") {
        syncLegacyPanelName(getNode(), new window.CSInterface().getSystemPath(window.SystemPath.EXTENSION));
      }
    } catch (error) {
      console.warn("TypeR: Legacy panel name", error);
    }
  }, []);
  return <Context.Provider value={contextValue}>{props.children}</Context.Provider>;
});
ContextProvider.propTypes = {
  children: PropTypes.any.isRequired,
};

export {
  useContext,
  ContextProvider,
  defaultUiLayout,
  normalizeUiLayout,
  normalizeSmartPasteMinScale,
};
