import { fetchBody } from "./network";
import { htmlNodeToMarkdown } from "./markdownFormatting";
import { createLatestTaskQueue } from "./latestTaskQueue";
import { findLocaleFallback, mergeLocaleBundle } from "./localeBundle";
import config from "./config";
import { readJsonStorage, writeJsonStorage, reportStorageIssue } from "./storageIO";
import "./lib/CSInterface";
import { resolveStylePointText } from "./textLayerPayload";
import { planAlignment } from "./oneClick/alignPlan";
import { alignHint, keepPastedTexts } from "./oneClick/pasteTargets";
import { noteTourEvent } from "./tourEvents";
import { queryPanel, panelElementById } from "./panelParts";
import { buildWatcherCommand } from "./foregroundWatcherCommand";
import { findNewerReleases, pickUpdateDownloadUrl } from "./updateLogic";
import { installUpdateInPlace, uint8ToBase64 } from "./updateInstaller";
import { UPDATE_TEST_CONFIG_FILE, parseUpdateTestConfig } from "./updateTestMode";
import {
  PS_EVENT_SELECT,
  PS_EVENT_SET,
  PS_EVENT_MOVE,
  isPhotoshopSelectEvent,
  isPhotoshopMoveEvent,
} from "./photoshopEvents";
import {
  deleteProfileAssets,
  getActiveProfileId,
  getActiveProfileStoragePath,
} from "./profileStorage";

const csInterface = new window.CSInterface();
const path = csInterface.getSystemPath(window.SystemPath.EXTENSION);
const storagePath = getActiveProfileStoragePath();
// Set by the UXP plugin's panel (uxp-src/web): updates come as a .ccx
// package and a few CEP Node features go through the plugin host instead
const uxpHost = window.typerUXP || null;
const UPDATE_PACKAGE_EXTENSION = uxpHost ? ".ccx" : ".zip";

let locale = {};
// English strings, whatever the interface language
let baseLocale = {};

const openUrl = window.cep.util.openURLInDefaultBrowser;

const getUpdateTestConfig = () => {
  const result = window.cep.fs.readFile(`${path}/${UPDATE_TEST_CONFIG_FILE}`);
  if (!result || result.err) return null;
  return parseUpdateTestConfig(result.data);
};

const clearUpdateTestConfig = () => {
  const result = window.cep.fs.deleteFile(`${path}/${UPDATE_TEST_CONFIG_FILE}`);
  if (typeof result === "number") return result === 0 || result === 2;
  return !result || !result.err;
};

const checkUpdate = async (currentVersion) => {
  try {
    const testConfig = getUpdateTestConfig();
    const releasesUrl = testConfig
      ? testConfig.releasesUrl
      : "https://api.github.com/repos/ScanR/TypeR/releases";
    const comparisonVersion = testConfig ? testConfig.currentVersion : currentVersion;
    const releases = await fetchBody(
      releasesUrl,
      { headers: { Accept: "application/vnd.github.v3.html+json" } }
    );
    if (!Array.isArray(releases)) throw new Error("invalidResponse");
    const newerReleases = findNewerReleases(releases, comparisonVersion, UPDATE_PACKAGE_EXTENSION, uxpHost && uxpHost.platform);
    if (newerReleases.length > 0) {
      return {
        version: newerReleases[0].tag_name,
        downloadUrl: pickUpdateDownloadUrl(newerReleases[0], UPDATE_PACKAGE_EXTENSION, uxpHost && uxpHost.platform),
        testMode: !!testConfig,
        currentVersion: comparisonVersion,
        releases: newerReleases.map(release => ({
          version: release.tag_name,
          body: release.body_html || release.body,
          published_at: release.published_at
        }))
      };
    }
  } catch (e) {
    console.error("Update check failed", e);
    throw e;
  }
  return null;
};

// One in-flight/completed download per URL, so the zip fetched in the
// background when the update is detected is reused by the Install click
let cachedUpdateZip = { url: null, promise: null };
const fetchUpdateZip = (downloadUrl) => {
  if (cachedUpdateZip.url === downloadUrl && cachedUpdateZip.promise) {
    return cachedUpdateZip.promise;
  }
  const promise = fetchBody(downloadUrl, { headers: { Accept: "application/octet-stream" } }, 'arrayBuffer', 120000)
    .then((arrayBuffer) => new Uint8Array(arrayBuffer));
  cachedUpdateZip = { url: downloadUrl, promise };
  promise.catch(() => {
    if (cachedUpdateZip.promise === promise) {
      cachedUpdateZip = { url: null, promise: null };
    }
  });
  return promise;
};
const prefetchUpdateZip = (downloadUrl) => {
  if (downloadUrl) fetchUpdateZip(downloadUrl).catch(() => {});
};

const getExtendScriptString = (value) => JSON.stringify(String(value || ""));

// evalScript can return non-JSON strings like "EvalScript error." — a bare
// JSON.parse throw would skip the callback and leave pending flags stuck
const safeJsonParse = (raw, fallback = {}) => {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) || fallback;
  } catch (e) {
    return fallback;
  }
};

// Adaptive idle backoff: after a few minutes with no sign of activity
// (Photoshop events, panel interaction, host actions, pressed hotkeys) every
// poller drops to a slow keep-alive rate, so a Photoshop left open in the
// background is not hammered with evalScript calls for hours — each one runs
// on Photoshop's main thread and the constant churn degrades long sessions.
// Any activity restores the fast rates instantly.
const PANEL_IDLE_AFTER = 2 * 60 * 1000;
let lastPanelActivityAt = Date.now();
const notePanelActivity = () => {
  lastPanelActivityAt = Date.now();
};
const isPanelIdle = () => Date.now() - lastPanelActivityAt > PANEL_IDLE_AFTER;

// Every evalScript runs on Photoshop's main thread, and that same thread feeds
// mouse/keyboard events to the panel's CEF window. Background polling firing in
// the middle of a click is what makes buttons (style selection, quick size,
// folder toggles) feel unresponsive. Any direct interaction opens a short
// window during which low-priority pollers stay quiet and let the UI breathe.
const PANEL_INTERACTION_WINDOW = 350;
let lastPanelInteractionAt = 0;
const notePanelInteraction = () => {
  lastPanelInteractionAt = Date.now();
  lastPanelActivityAt = lastPanelInteractionAt;
};
const isPanelInteracting = () => Date.now() - lastPanelInteractionAt < PANEL_INTERACTION_WINDOW;

if (window.addEventListener) {
  window.addEventListener(window.PointerEvent ? "pointerdown" : "mousedown", notePanelInteraction, true);
  window.addEventListener(window.PointerEvent ? "pointerup" : "mouseup", notePanelInteraction, true);
  window.addEventListener("keydown", notePanelActivity, true);
  window.addEventListener("wheel", notePanelInteraction, { capture: true, passive: true });
  window.addEventListener("focus", notePanelActivity);
}

// Tracks in-flight Photoshop actions so low-priority polling (hotkeys, inline
// TextShapeR) can back off instead of contending in the ExtendScript queue
let hostActionsPending = 0;
let selectionActionsPending = 0;
let lastSelectionActionAt = 0;
const isHostActionPending = () => hostActionsPending > 0;
// Photoshop reports the selections TypeR's own actions make (wand probes of
// the auto-centre, the double bubble alignment...) to a CEP panel, a little
// after the action: paste on click ignores selections for a moment after
// an action that changes them (touchesSelection)
const msSinceHostAction = () => (selectionActionsPending > 0 ? 0 : Date.now() - lastSelectionActionAt);
const trackHostAction = (callback, timeout = 15000, touchesSelection = false) => {
  notePanelActivity();
  hostActionsPending++;
  if (touchesSelection) {
    selectionActionsPending++;
    lastSelectionActionAt = Date.now();
  }
  let settled = false;
  const release = () => {
    if (settled) return false;
    settled = true;
    hostActionsPending--;
    if (touchesSelection) {
      selectionActionsPending--;
      lastSelectionActionAt = Date.now();
    }
    return true;
  };
  // Safety net: never let a lost CEP callback disable polling forever
  const failsafe = setTimeout(release, timeout);
  return (...args) => {
    if (release()) clearTimeout(failsafe);
    return callback(...args);
  };
};

// Loads the updated host script into the running ExtendScript engine, which a
// panel reload alone leaves as it was
const reloadHostScript = () => new Promise((resolve) => {
  csInterface.evalScript(
    "try{$.evalFile(new File(" + getExtendScriptString(path + "/app/host.jsx") + "));\"ok\"}catch(e){\"error\"}",
    (result) => resolve(result === "ok")
  );
});

const downloadAndInstallUpdate = async (downloadUrl, onProgress, onComplete, onError, options = {}) => {
  try {
    onProgress && onProgress(locale.updateDownloading);
    const zipBytes = await fetchUpdateZip(downloadUrl);
    onProgress && onProgress(locale.updateInstalling);
    if (uxpHost) {
      // The plugin host checks the package and installs it. Through Creative
      // Cloud's plugin installer, Photoshop replaces this panel with the new
      // version and this call never returns: it returns when a restart is needed
      const testConfig = getUpdateTestConfig();
      // The next version starts on its own: it must not update itself again
      if (testConfig) clearUpdateTestConfig();
      await uxpHost.flushStorage();
      await uxpHost.request("installUpdatePackage", uint8ToBase64(zipBytes), options.expectedVersion, {
        forceManual: !!(testConfig && testConfig.forceManualPluginInstall),
      });
    } else {
      const { manifestChanged } = await installUpdateInPlace(zipBytes, path, null, options.expectedVersion);
      // Photoshop reads the manifest at its start; everything else can reload now
      if (!manifestChanged && (await flushStorageForReload()) && (await reloadHostScript())) {
        onComplete && onComplete({ reloading: true });
        window.location.reload();
        return;
      }
    }
    onComplete && onComplete({ reloading: false });
  } catch (error) {
    console.error('Update failed:', error);
    // A package that failed its checks must not be served again by "Retry"
    if (cachedUpdateZip.url === downloadUrl) cachedUpdateZip = { url: null, promise: null };
    onError && onError((error && error.message) || String(error || ""));
  }
};

let storageCache = null;
let storageReadError = null;
let pendingStorageData = null;
let pendingStorageTimer = null;
let pendingStorageIdleDelay = 0;
let pendingStorageSince = 0;
const MAX_STORAGE_DELAY = 5000;

const loadStorageCache = () => {
  if (storageCache !== null) {
    return { error: storageReadError, data: storageCache };
  }
  const result = readJsonStorage(storagePath);
  storageReadError = result.error || null;
  storageCache = result.data;
  return { error: storageReadError, data: storageCache };
};

const readStorage = (key) => {
  const storage = loadStorageCache();
  if (storage.error) {
    return key ? void 0 : { error: storage.error, data: {} };
  }
  return key ? storage.data[key] : { data: storage.data };
};

const commitStorageData = (data, rewrite) => {
  const storage = loadStorageCache();
  const nextData = storage.error || rewrite ? data : Object.assign({}, storage.data, data);
  storageCache = nextData;
  storageReadError = null;
  // writeJsonStorage reports its own failure with the exact reason
  return writeJsonStorage(storagePath, nextData);
};

const flushStorageWrite = (force = false) => {
  if (pendingStorageTimer) {
    clearTimeout(pendingStorageTimer);
    pendingStorageTimer = null;
  }
  if (!pendingStorageData) return true;
  if (!force && pendingStorageIdleDelay > 0 && Date.now() - pendingStorageSince < MAX_STORAGE_DELAY) {
    const idleFor = Date.now() - lastPanelActivityAt;
    if (idleFor < pendingStorageIdleDelay) {
      pendingStorageTimer = setTimeout(
        flushStorageWrite,
        Math.min(pendingStorageIdleDelay - idleFor, MAX_STORAGE_DELAY - (Date.now() - pendingStorageSince))
      );
      return true;
    }
  }
  const data = pendingStorageData;
  pendingStorageData = null;
  pendingStorageIdleDelay = 0;
  pendingStorageSince = 0;
  const success = commitStorageData(data, false);
  if (!success) {
    pendingStorageData = Object.assign({}, data, pendingStorageData || {});
    pendingStorageSince = Date.now();
    if (!force) pendingStorageTimer = setTimeout(flushStorageWrite, MAX_STORAGE_DELAY);
  }
  return success;
};

// The storage notice's retry: save what is waiting, or the whole current
// state when the failed save already left the queue. A failed first read
// keeps the cache empty, so it never replaces the file with defaults.
const retryStorageSave = () => {
  if (pendingStorageData) return flushStorageWrite(true);
  const storage = loadStorageCache();
  if (storage.error) return false;
  return commitStorageData(storage.data, true);
};

const writeToStorage = (data, rewrite, options = {}) => {
  if (rewrite) {
    flushStorageWrite(true);
    return commitStorageData(data, true);
  }
  const debounce = options.debounce || 0;
  if (debounce > 0) {
    if (!pendingStorageSince) pendingStorageSince = Date.now();
    pendingStorageData = Object.assign({}, pendingStorageData || {}, data);
    pendingStorageIdleDelay = Math.max(
      pendingStorageIdleDelay,
      options.idle || 0
    );
    storageCache = Object.assign({}, loadStorageCache().data, pendingStorageData);
    storageReadError = null;
    if (pendingStorageTimer) clearTimeout(pendingStorageTimer);
    pendingStorageTimer = setTimeout(flushStorageWrite, Math.min(debounce, Math.max(0, MAX_STORAGE_DELAY - (Date.now() - pendingStorageSince))));
    return true;
  }
  flushStorageWrite(true);
  const success = commitStorageData(data, false);
  if (!success) {
    pendingStorageData = Object.assign({}, pendingStorageData || {}, data);
    if (!pendingStorageSince) pendingStorageSince = Date.now();
  }
  return success;
};

if (window.addEventListener) {
  window.addEventListener("beforeunload", () => flushStorageWrite(true));
}

// A UXP mirror write is synchronous only in the panel. Wait for its disk
// acknowledgement before changing profiles or replacing the WebView.
const flushStorageForReload = async () => {
  try {
    if (!flushStorageWrite(true)) return false;
    if (uxpHost) await uxpHost.flushStorage();
    return true;
  } catch (error) {
    reportStorageIssue(storagePath, "write");
    return false;
  }
};

const reloadApp = async () => {
  if (!(await flushStorageForReload())) {
    nativeAlert(locale.storageWarning, locale.errorTitle, true);
    return false;
  }
  window.location.reload();
  return true;
};

const backupStorage = () => {
  if (!flushStorageWrite(true)) return false;
  const storage = loadStorageCache();
  return !storage.error && writeJsonStorage(storagePath + ".before-import", storage.data);
};

const deleteStorageFile = () => {
  flushStorageWrite(true);
  const result = window.cep.fs.deleteFile(storagePath);
  window.cep.fs.deleteFile(storagePath + ".bak");
  deleteProfileAssets(getActiveProfileId());
  storageCache = {};
  storageReadError = null;
  if (typeof result === "number") {
    return (
      result === window.cep.fs.NO_ERROR ||
      result === window.cep.fs.ERR_NOT_FOUND
    );
  }
  if (typeof result === "object" && result) {
    return !result.err || result.err === window.cep.fs.ERR_NOT_FOUND;
  }
  return false;
};

const parseLocaleFile = (str) => {
  const result = {};
  if (!str) return result;
  const lines = str.replace(/\r/g, "").split("\n");
  let key = null;
  let val = "";
  for (let line of lines) {
    if (line.startsWith("#")) continue;
    if (key) {
      val += line;
      if (val.endsWith("\\")) {
        val = val.slice(0, -1) + "\n";
        continue;
      }
      result[key] = val;
      key = null;
      val = "";
      continue;
    }
    const i = line.indexOf("=");
    if (i === -1) continue;
    key = line.slice(0, i).trim();
    val = line.slice(i + 1);
    if (val.endsWith("\\")) {
      val = val.slice(0, -1) + "\n";
      continue;
    }
    result[key] = val;
    key = null;
    val = "";
  }
  return result;
};

const initLocale = () => {
  const automatic = csInterface.initResourceBundle();
  locale = {};
  const loadLocaleFile = (file) => {
    const result = window.cep.fs.readFile(file);
    if (!result.err) {
      const data = parseLocaleFile(result.data);
      locale = Object.assign(locale, data);
    }
  };
  // Always merge default strings to ensure fallbacks for new keys
  loadLocaleFile(`${path}/locale/messages.properties`);
  baseLocale = Object.assign({}, locale);
  locale = mergeLocaleBundle(locale, automatic);
  // "Auto" in a Photoshop whose language has no folder of its own country
  const uiLocale = csInterface.hostEnvironment && csInterface.hostEnvironment.appUILocale;
  const fallback = findLocaleFallback(uiLocale, Object.keys(config.languages).filter((id) => id !== "auto" && id !== "en_US"));
  if (fallback) loadLocaleFile(`${path}/locale/${fallback}/messages.properties`);
  const lang = readStorage("language");
  if (lang && lang !== "auto") {
    const file = lang === "en_US" ? `${path}/locale/messages.properties` : `${path}/locale/${lang}/messages.properties`;
    loadLocaleFile(file);
  }
};

initLocale();

const nativeAlert = (text, title, isError) => {
  const data = JSON.stringify({ text, title, isError });
  csInterface.evalScript("nativeAlert(" + data + ")");
};

const nativeConfirm = (text, title, callback) => {
  const data = JSON.stringify({ text, title });
  csInterface.evalScript("nativeConfirm(" + data + ")", (result) => callback(result === "1"));
};

let userFonts = null;
let userFontsRequestPending = false;
let userFontsCallbacks = [];

const getUserFonts = () => {
  return Array.isArray(userFonts) ? userFonts.concat([]) : [];
};

const refreshUserFonts = (callback, rescanHost) => {
  if (typeof callback === "function") userFontsCallbacks.push(callback);
  if (userFontsRequestPending) return;

  userFontsRequestPending = true;
  // rescanHost runs app.refreshFonts() in Photoshop first, so fonts installed
  // during the session show up without a restart. Reserved for explicit
  // install actions: the rescan briefly blocks the host.
  csInterface.evalScript(rescanHost ? "reloadUserFonts()" : "getUserFonts()", (data) => {
    const dataObj = safeJsonParse(data);
    const fonts = dataObj.fonts || [];
    userFonts = fonts;
    userFontsRequestPending = false;

    const callbacks = userFontsCallbacks;
    userFontsCallbacks = [];
    callbacks.forEach((fontCallback) => fontCallback(fonts.concat([])));
  });
};

const getActiveLayerText = (callback) => {
  csInterface.evalScript("getActiveLayerText()", (data) => {
    const dataObj = safeJsonParse(data);
    if (!data || !dataObj.textProps) nativeAlert(locale.errorNoTextLayer, locale.errorTitle, true);
    else callback(dataObj);
  });
};

const getSelectedTextLayers = (callback = () => {}) => {
  csInterface.evalScript("getSelectedTextLayers()", (data) => {
    const dataObj = safeJsonParse(data);
    callback(Array.isArray(dataObj.layers) ? dataObj.layers : []);
  });
};

const getTypeRSelectionSnapshot = (callback = () => {}) => {
  csInterface.evalScript("getTypeRSelectionSnapshot()", (data) => {
    const dataObj = safeJsonParse(data);
    callback({
      selection: dataObj.selection || null,
      layers: Array.isArray(dataObj.layers) ? dataObj.layers : [],
    });
  });
};

const MARKDOWN_MARKERS = [
  { token: "***", bold: true, italic: true },
  { token: "___", bold: true, italic: true },
  { token: "**", bold: true, italic: false },
  { token: "__", bold: true, italic: false },
  { token: "*", bold: false, italic: true },
  { token: "_", bold: false, italic: true },
];

const isEscapedMarkdown = (text, index) => {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
};

const findUnescapedToken = (text, token, start) => {
  let index = text.indexOf(token, start);
  while (index !== -1 && isEscapedMarkdown(text, index)) {
    index = text.indexOf(token, index + 1);
  }
  return index;
};

const MARKDOWN_MARKER_BY_TOKEN = {
  "***": MARKDOWN_MARKERS[0],
  "___": MARKDOWN_MARKERS[1],
  "**": MARKDOWN_MARKERS[2],
  "__": MARKDOWN_MARKERS[3],
  "*": MARKDOWN_MARKERS[4],
  "_": MARKDOWN_MARKERS[5],
};
const MARKDOWN_TOKEN_RE = /\*{1,3}|_{1,3}/g;

const findNextMarker = (text, start) => {
  MARKDOWN_TOKEN_RE.lastIndex = start;
  let match;
  while ((match = MARKDOWN_TOKEN_RE.exec(text)) !== null) {
    const index = match.index;
    if (isEscapedMarkdown(text, index)) {
      MARKDOWN_TOKEN_RE.lastIndex = index + 1;
      continue;
    }
    return { index, marker: MARKDOWN_MARKER_BY_TOKEN[match[0]] };
  }
  return null;
};

const unescapeMarkdownText = (text) => {
  if (text.indexOf("\\") === -1) return text;
  return text.replace(/\\\\/g, "\\").replace(/\\\*/g, "*").replace(/\\_/g, "_");
};

const parseMarkdownRuns = (input) => {
  const text = typeof input === "string" ? input : "";
  if (!text) {
    return { text: "", runs: [], hasFormatting: false, overlaySegments: [] };
  }
  // Fast path: plain text without any markdown or escape characters
  if (text.indexOf("*") === -1 && text.indexOf("_") === -1 && text.indexOf("\\") === -1) {
    return {
      text,
      runs: [{ text, bold: false, italic: false }],
      hasFormatting: false,
      overlaySegments: [{ text, bold: false, italic: false, hidden: false, marker: undefined }],
    };
  }
  const runs = [];
  const overlaySegments = [];

  const pushRun = (segment, style) => {
    if (!segment) return;
    const cleaned = unescapeMarkdownText(segment);
    if (!cleaned) return;
    const last = runs[runs.length - 1];
    if (last && last.bold === style.bold && last.italic === style.italic) {
      last.text += cleaned;
    } else {
      runs.push({ text: cleaned, bold: style.bold, italic: style.italic });
    }
  };

  const pushOverlaySegment = (segment, style, hidden, marker) => {
    if (!segment) return;
    const last = overlaySegments[overlaySegments.length - 1];
    if (
      last &&
      last.hidden === hidden &&
      last.marker === marker &&
      last.bold === style.bold &&
      last.italic === style.italic
    ) {
      last.text += segment;
    } else {
      overlaySegments.push({ text: segment, bold: style.bold, italic: style.italic, hidden, marker });
    }
  };

  const pushOverlayText = (segment, style) => {
    if (!segment) return;
    if (segment.indexOf("\\") === -1) {
      pushOverlaySegment(segment, style, false);
      return;
    }
    let buffer = "";
    for (let i = 0; i < segment.length; i++) {
      const char = segment[i];
      const next = segment[i + 1];
      const isEscaped = char === "\\" && (next === "\\" || next === "*" || next === "_");
      if (isEscaped) {
        if (buffer) {
          pushOverlaySegment(buffer, style, false);
          buffer = "";
        }
        // Keep the backslash width for caret alignment but hide it
        pushOverlaySegment("\\", style, true);
        // Render the escaped character visibly
        pushOverlaySegment(next === "\\" ? "\\" : next, style, false);
        i += 1;
        continue;
      }
      buffer += char;
    }
    if (buffer) {
      pushOverlaySegment(buffer, style, false);
    }
  };

  const walk = (segment, style) => {
    let cursor = 0;
    while (cursor < segment.length) {
      const match = findNextMarker(segment, cursor);
      if (!match) {
        const tail = segment.slice(cursor);
        pushRun(tail, style);
        pushOverlayText(tail, style);
        break;
      }
      if (match.index > cursor) {
        const before = segment.slice(cursor, match.index);
        pushRun(before, style);
        pushOverlayText(before, style);
      }
      const afterOpen = match.index + match.marker.token.length;
      const closeIndex = findUnescapedToken(segment, match.marker.token, afterOpen);
      if (closeIndex === -1) {
        const unmatched = segment.slice(match.index, afterOpen);
        pushRun(unmatched, style);
        pushOverlayText(unmatched, style);
        cursor = afterOpen;
        continue;
      }
      // Opening marker: keep width for alignment
      pushOverlaySegment(match.marker.token, style, true, "open");
      const inner = segment.slice(afterOpen, closeIndex);
      const nextStyle = {
        bold: style.bold || match.marker.bold,
        italic: style.italic || match.marker.italic,
      };
      walk(inner, nextStyle);
      // Closing marker: keep width for alignment
      pushOverlaySegment(match.marker.token, style, true, "close");
      cursor = closeIndex + match.marker.token.length;
    }
  };

  walk(text, { bold: false, italic: false });

  const plainText = runs.map((run) => run.text).join("");
  const hasFormatting = runs.some((run) => run.bold || run.italic);
  return { text: plainText, runs, hasFormatting, overlaySegments };
};

const isMarkdownEnabled = () => readStorage("interpretMarkdown") !== false;

const buildRichTextPayload = (text, allowMarkdown = isMarkdownEnabled()) => {
  if (typeof text !== "string" || !allowMarkdown) {
    return { text, richTextRuns: null };
  }
  const parsed = parseMarkdownRuns(text);
  return {
    text: parsed.text,
    richTextRuns: parsed.hasFormatting ? parsed.runs : null,
  };
};

// The clipboard's HTML as Markdown (see markdownFormatting.js)
const convertHtmlToMarkdown = (html) => {
  if (!html) return "";
  const doc = new DOMParser().parseFromString(html, "text/html");
  return htmlNodeToMarkdown(doc && doc.body);
};

const setActiveLayerText = (text, style, direction, callback = () => {}, options = {}) => {
  // Support legacy calls where direction is omitted and callback is 3rd parameter
  if (typeof direction === "function") {
    callback = direction;
    direction = undefined;
  }
  if (!text && !style) {
    nativeAlert(locale.errorNoTextNoStyle, locale.errorTitle, true);
    callback(false);
    return false;
  }
  const parsed = buildRichTextPayload(text);
  const contentOnly = !style;
  const data = JSON.stringify(contentOnly
    ? {
        text: parsed.text,
        style: null,
        contentOnly: true,
        direction,
        richTextRuns: parsed.richTextRuns,
      }
    : {
        text: parsed.text,
        style,
        direction,
        richTextRuns: parsed.richTextRuns,
        preserveActiveTextSize: options.preserveActiveTextSize === true,
      });
  csInterface.evalScript("setActiveLayerText(" + data + ")", trackHostAction((error) => {
    if (error) nativeAlert(locale.errorNoTextLayer, locale.errorTitle, true);
    // A style applied to the layer, its text kept (style list, shortcut)
    else if (!text && style) noteTourEvent("applyStyle");
    callback(!error);
  }));
};

const setSelectedTextLayers = (items, direction, callback = () => {}, restoreLayerIds = [], options = {}) => {
  if (!Array.isArray(items) || items.length < 2) {
    nativeAlert(locale.errorSelectMultipleTextLayers, locale.errorTitle, true);
    callback(false);
    return false;
  }

  const normalizedItems = items.map((item) => {
    const parsed = buildRichTextPayload(item.text);
    return {
      layerId: item.layerId,
      text: parsed.text,
      style: item.style || { textProps: getDefaultStyle(), stroke: getDefaultStroke() },
      direction,
      richTextRuns: parsed.richTextRuns,
      preserveActiveTextSize: options.preserveActiveTextSize === true,
    };
  });
  const data = JSON.stringify({
    items: normalizedItems,
    restoreLayerIds: Array.isArray(restoreLayerIds) ? restoreLayerIds : [],
  });
  csInterface.evalScript("setSelectedTextLayers(" + data + ")", trackHostAction((error) => {
    if (error) nativeAlert(locale.errorNoTextLayer, locale.errorTitle, true);
    callback(!error);
  }));
};

// Fast text-only apply for TextShapeR: passes the layer style snapshot the
// panel already holds so the host can skip its full layer re-read and every
// style/stroke re-apply — only the line breaking changes
const setLayerTextFast = (text, layerSnapshotStyle, direction, callback = () => {}) => {
  if (!text || !layerSnapshotStyle) {
    setActiveLayerText(text, layerSnapshotStyle, direction, callback);
    return;
  }
  const parsed = buildRichTextPayload(text);
  const data = JSON.stringify({
    text: parsed.text,
    style: layerSnapshotStyle,
    direction,
    richTextRuns: parsed.richTextRuns,
  });
  csInterface.evalScript("setTextShapeRLayerText(" + data + ")", trackHostAction((error) => {
    if (error) nativeAlert(locale.errorNoTextLayer, locale.errorTitle, true);
    callback(!error);
  }));
};

const photoshopEventCallbacks = new Set();
let photoshopEventsRegistered = false;
let photoshopEventsReceived = false;

const registerPhotoshopEvents = () => {
  if (photoshopEventsRegistered || !window.CSEvent) return;
  photoshopEventsRegistered = true;
  const extensionId = csInterface.getExtensionID();
  csInterface.addEventListener("com.adobe.PhotoshopJSONCallback" + extensionId, (event) => {
    photoshopEventsReceived = true;
    // A real Photoshop event means the user is working: leave idle backoff
    notePanelActivity();
    photoshopEventCallbacks.forEach((callback) => {
      try {
        callback(event);
      } catch (error) {
        // Listener errors must not break the CEP event bridge
      }
    });
  });
  const registerEvent = new window.CSEvent("com.adobe.PhotoshopRegisterEvent", "APPLICATION");
  registerEvent.extensionId = extensionId;
  // 'move' is registered as well so TextShapeR can acknowledge geometry-only
  // history states without discovering them later through the heavy poller.
  registerEvent.data = `${PS_EVENT_SELECT}, ${PS_EVENT_SET}, ${PS_EVENT_MOVE}`;
  csInterface.dispatchEvent(registerEvent);
};

const addPhotoshopEventListener = (callback) => {
  registerPhotoshopEvents();
  photoshopEventCallbacks.add(callback);
  return () => {
    photoshopEventCallbacks.delete(callback);
  };
};

const hasReceivedPhotoshopEvents = () => photoshopEventsReceived;

const getSelectionBoundsHash = (selection) => {
  if (!selection) return null;
  return `${selection.xMid}_${selection.yMid}_${selection.width}_${selection.height}`;
};

const startSelectionMonitoring = () => {
  csInterface.evalScript("startSelectionMonitoring()");
};

const stopSelectionMonitoring = () => {
  csInterface.evalScript("stopSelectionMonitoring()");
};

// After an explicit deselect, in-flight selection polls may still report the
// old marquee: drop their results until the deselect has really completed so
// cleared selections are never re-added behind the user's back. ExtendScript
// runs calls in queue order, so once the deselect callback fires every later
// poll reflects the post-deselect document.
let selectionResultsSuppressedUntil = 0;

const deselectDocument = (callback = () => {}) => {
  selectionResultsSuppressedUntil = Date.now() + 5000;
  csInterface.evalScript("deselectDocumentSelection()", trackHostAction(() => {
    selectionResultsSuppressedUntil = Date.now();
    callback();
  }, 15000, true));
};

const undoLastTextChange = (callback = () => {}) => {
  csInterface.evalScript("undoLastTyperChange()", trackHostAction((error) => {
    callback(!error);
  }));
};

// Text of the active layer with its rendered line breaks: box text wraps
// automatically and those wraps are invisible in textKey, so the host reads
// them off a throwaway point-text copy of the layer. Photoshop reports that
// copy, and the bubble scans of the readings below, like selections of the
// user's: paste on click leaves them alone (touchesSelection).
const getActiveLayerRenderedText = (callback = () => {}) => {
  csInterface.evalScript("getRenderedTextLines()", trackHostAction((result) => {
    const data = safeJsonParse(result);
    callback(typeof data.text === "string" && data.text ? data.text : null);
  }, 15000, true));
};

// Rendered text of every visible text layer in the document, for the "learn
// my style from the whole page" batch feedback. scanBubbles re-detects the
// bubble outline around each layer (slower but context-precise).
const getAllLayersRenderedTexts = (scanBubbles, callback = () => {}) => {
  csInterface.evalScript(`getAllRenderedTextLines(${JSON.stringify({ scanBubbles: !!scanBubbles })})`, trackHostAction((result) => {
    const data = safeJsonParse(result);
    const entries = Array.isArray(data.entries) ? data.entries : [];
    callback(entries.filter((entry) => entry && typeof entry.text === "string" && entry.text));
  }, 2 * 60 * 1000, true));
};

// A training scan can take longer than a normal layer action on a large PSD.
const scanTextShapeRTraining = (path, callback = () => {}) => {
  csInterface.evalScript(`scanTextShapeRTraining(${JSON.stringify(path || "")})`, trackHostAction((result) => {
    const data = safeJsonParse(result, { error: "scanFailed" });
    callback(data && (data.error || Array.isArray(data.entries)) ? data : { error: "scanFailed" });
  }, 10 * 60 * 1000, true));
};

// onModeReset: the host found the selection tool on "Add to selection" (or
// Subtract, Intersect) and set it back to "New selection"
const getSelectionChanged = (callback = () => {}, onModeReset = () => {}) => {
  csInterface.evalScript("getSelectionChanged()", (result) => {
    const data = safeJsonParse(result);
    if (data.selectionModeReset) onModeReset();
    if (data.documentChanged) { callback(data); }
    else if (Date.now() < selectionResultsSuppressedUntil || data.noChange || data.error) {
      callback(null);
    } else if (data.multipleSelections) {
      // The host saw one selection grow around the previous one (Shift-add, or
      // a tool that was on "Add to selection"): no bounds are usable, the
      // panel should only warn the user
      callback({ multipleSelections: true, selectionModeReset: !!data.selectionModeReset });
    } else if (typeof data.width !== "number") {
      callback(null);
    } else {
      callback(data);
    }
  });
};

// Auto-centre after the paste ("off", "single" or "multi"); the frame is only
// refitted to the bubble when the auto-centre runs
const autoCenterFields = (options = {}) => {
  const autoCenter = options.autoCenter === "single" || options.autoCenter === "multi" ? options.autoCenter : "off";
  return { autoCenter, resizeTextBox: autoCenter !== "off" && !!options.resizeTextBox };
};

const createTextLayerInSelection = (text, style, pointText, padding, direction, callback = () => {}, options = {}) => {
  // Support legacy calls where padding/direction are omitted and callback may be 4th or 5th parameter
  if (typeof padding === "function") {
    callback = padding;
    padding = 0;
    direction = undefined;
  } else if (typeof direction === "function") {
    callback = direction;
    direction = undefined;
  }
  if (!text) {
    nativeAlert(locale.errorNoText, locale.errorTitle, true);
    callback(false);
    return false;
  }
  if (!style) {
    style = { textProps: getDefaultStyle(), stroke: getDefaultStroke() };
  }
  const resolvedPointText = resolveStylePointText(style, pointText);
  const parsed = buildRichTextPayload(text);
  const data = JSON.stringify({
    text: parsed.text,
    style,
    padding: padding || 0,
    direction,
    richTextRuns: parsed.richTextRuns,
    preserveActiveTextSize: options.preserveActiveTextSize === true,
    ...autoCenterFields(options),
  });
  csInterface.evalScript("createTextLayerInSelection(" + data + ", " + resolvedPointText + ")", trackHostAction((error) => {
    if (error === "smallSelection") nativeAlert(locale.errorSmallSelection, locale.errorTitle, true);
    else if (error === "sizeSource") nativeAlert(locale.errorKeepTextSizeNoLayer || locale.errorNoTextLayer, locale.errorTitle, true);
    else if (error) nativeAlert(locale.errorNoSelection, locale.errorTitle, true);
    callback(!error);
  }, 15000, true));
};

const createTextLayersInStoredSelections = (texts, styles, selections, pointText, padding, direction, callback = () => {}, options = {}) => {
  // Support legacy calls where padding/direction are omitted and callback may be 5th or 6th parameter
  if (typeof padding === "function") {
    callback = padding;
    padding = 0;
    direction = undefined;
  } else if (typeof direction === "function") {
    callback = direction;
    direction = undefined;
  }
  if (!Array.isArray(texts) || texts.length === 0) {
    nativeAlert(locale.errorNoText, locale.errorTitle, true);
    callback(false);
    return false;
  }
  if (!Array.isArray(styles) || styles.length === 0) {
    styles = [{ textProps: getDefaultStyle(), stroke: getDefaultStroke() }];
  }
  if (!Array.isArray(selections) || selections.length === 0) {
    nativeAlert(locale.errorNoSelection, locale.errorTitle, true);
    callback(false);
    return false;
  }
  const parsedTexts = texts.map((line) => buildRichTextPayload(line));
  const data = JSON.stringify({
    texts: parsedTexts.map((entry) => entry.text),
    richTextRuns: parsedTexts.map((entry) => entry.richTextRuns),
    styles,
    pointModes: styles.map((style) => resolveStylePointText(style, pointText)),
    selections,
    padding: padding || 0,
    direction,
    preserveActiveTextSize: options.preserveActiveTextSize === true,
    ...autoCenterFields(options),
  });
  csInterface.evalScript("createTextLayersInStoredSelections(" + data + ", " + !!pointText + ")", trackHostAction((error) => {
    if (error === "smallSelection") nativeAlert(locale.errorSmallSelection, locale.errorTitle, true);
    else if (error === "noSelection") nativeAlert(locale.errorNoSelection, locale.errorTitle, true);
    else if (error === "sizeSource") nativeAlert(locale.errorKeepTextSizeNoLayer || locale.errorNoTextLayer, locale.errorTitle, true);
    else if (error === "invalidSelection") nativeAlert(locale.errorNoSelection, locale.errorTitle, true);
    else if (error === "wrongDocument") nativeAlert(locale.errorSelectionDocument, locale.errorTitle, true);
    else if (error === "noText") nativeAlert(locale.errorNoText, locale.errorTitle, true);
    else if (error === "rollbackFailed") nativeAlert(locale.errorBatchRollback, locale.errorTitle, true);
    else if (error && error.indexOf("scriptError:") === 0) nativeAlert(error.replace("scriptError: ", ""), locale.errorTitle, true);
    else if (error) nativeAlert((locale.errorTitle || "Error") + ": " + error, locale.errorTitle, true);
    callback(!error);
  }, 15000, true));
};

// A text in a double or triple bubble goes to its own chamber: the host reads
// the bubble outlines (alignCapture), the smart paste's neck finder cuts them
// (oneClick/alignPlan.js) and Align centres each text on its chamber. Any
// failure there leaves the classic Align, centred on the whole bubble.
const alignTextLayerToSelection = (resizeTextBox = false, padding = 0, callback = () => {}, readingOrder = "rtl") => {
  const align = (capture) => {
    let placements = [];
    try {
      placements = capture && !capture.error ? planAlignment(capture, readingOrder) : [];
      // A text the smart paste just centred stays on that centre
      placements = capture && !capture.error ? keepPastedTexts(capture, placements, !!resizeTextBox) : placements;
    } catch (planError) {
      placements = [];
    }
    const data = JSON.stringify({
      resizeTextBox: !!resizeTextBox,
      padding: padding || 0,
      documentId: capture && capture.documentId,
      placements,
    });
    csInterface.evalScript("alignTextLayerToSelection(" + data + ")", trackHostAction((error) => {
      if (error === "smallSelection") nativeAlert(locale.errorSmallSelection, locale.errorTitle, true);
      else if (error === "noSelection") nativeAlert(locale.errorNoSelection, locale.errorTitle, true);
      else if (error) nativeAlert(locale.errorNoTextLayer, locale.errorTitle, true);
      else noteTourEvent("align");
      callback(!error);
    }, 15000, true));
  };
  const hint = alignHint(resizeTextBox);
  csInterface.evalScript("alignCapture(" + (hint ? JSON.stringify(hint) : "") + ")", trackHostAction((raw) => align(safeJsonParse(raw, null)), 30000, true));
};

// Each selected text layer is centred in its own part of a shared bubble.
// The host answers error codes, translated here.
const DOUBLE_BUBBLE_ERRORS = {
  doubleBubbleLayers: "errorDoubleBubbleLayers",
  doubleBubbleEmpty: "errorDoubleBubbleEmpty",
  doubleBubbleNotFound: "errorDoubleBubbleNotFound",
};

const alignTextLayersToDoubleBubble = (resizeTextBox = false, padding = 0, callback = () => {}) => {
  const data = JSON.stringify({ resizeTextBox: !!resizeTextBox, padding: padding || 0 });
  csInterface.evalScript("alignTextLayersToDoubleBubble(" + data + ")", trackHostAction((error) => {
    if (DOUBLE_BUBBLE_ERRORS[error]) nativeAlert(locale[DOUBLE_BUBBLE_ERRORS[error]], locale.errorTitle, true);
    else if (error && error.indexOf("scriptError:") === 0) nativeAlert(error.replace("scriptError: ", ""), locale.errorTitle, true);
    else if (error) nativeAlert(locale.errorNoTextLayer, locale.errorTitle, true);
    callback(!error);
  }, 15000, true));
};

const changeActiveLayerTextSize = (val, callback = () => {}) => {
  csInterface.evalScript("changeActiveLayerTextSize(" + val + ")", trackHostAction((error) => {
    if (error) nativeAlert(locale.errorNoTextLayer, locale.errorTitle, true);
    callback(!error);
  }));
};

const toggleCleaningLayers = (callback = () => {}) => {
  csInterface.evalScript("toggleCleaningLayers()", trackHostAction(callback));
};

// On macOS host.jsx checks the frontmost app itself (via lsappinfo), but
// ExtendScript has no such option on Windows. There we run a hidden
// persistent PowerShell watcher that prints the foreground process name
// every 250ms, and gate the hotkey poll on it. Requires Node (see manifest
// --enable-nodejs); if anything is unavailable we fail open to the old
// behavior so hotkeys never break.
//
// The same watcher also reports the mouse side buttons (XBUTTON1/XBUTTON2).
// They are the one input the panel cannot see for itself: ScriptUI's
// keyboardState has no mouse state at all, and a DOM listener only fires
// while the cursor sits over the panel -- useless when the user is working
// on the canvas, which is exactly when the shortcut is wanted. GetAsyncKeyState
// reads them globally, so binding them needs no setup from the user.
const foregroundWatcher = {
  name: "",
  time: 0,
  started: false,
  restartTimer: null,
  child: null,
  stopped: false,
  // A machine that refused the script file (execution policy): encoded command
  fileRefused: false,
};

// The watcher is a real OS process, and CEP does not clean it up for us: the
// panel reloads on several settings changes and is torn down when the user
// closes it, so without this every reload left another hidden powershell.exe
// polling GetForegroundWindow four times a second for the rest of the
// Photoshop session. A few of those is enough to make a long session drag.
const stopForegroundWatcher = () => {
  foregroundWatcher.stopped = true;
  if (foregroundWatcher.restartTimer) {
    clearTimeout(foregroundWatcher.restartTimer);
    foregroundWatcher.restartTimer = null;
  }
  const child = foregroundWatcher.child;
  foregroundWatcher.child = null;
  foregroundWatcher.started = false;
  if (!child) return;
  try {
    child.kill();
  } catch (e) {
    // A watcher that refuses to die must not block the panel from unloading
  }
};

if (window.addEventListener) {
  window.addEventListener("beforeunload", stopForegroundWatcher);
  window.addEventListener("unload", stopForegroundWatcher);
}

const toBase64Utf16le = (str) => {
  let bin = "";
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    bin += String.fromCharCode(c & 0xff) + String.fromCharCode(c >> 8);
  }
  return window.btoa(bin);
};

// Mouse side-button presses arrive as discrete events rather than as polled
// state, so consumers subscribe instead of sampling.
const mouseShortcutListeners = [];
const onMouseShortcut = (listener) => {
  mouseShortcutListeners.push(listener);
  return () => {
    const index = mouseShortcutListeners.indexOf(listener);
    if (index !== -1) mouseShortcutListeners.splice(index, 1);
  };
};

// Emitted in the same order the settings recorder stores modifiers, so a
// binding captured in the UI reads identically to what the watcher reports
const WATCHER_MODIFIERS = [["W", "WIN"], ["C", "CTRL"], ["A", "ALT"], ["S", "SHIFT"]];

const emitMouseShortcut = (button, mods, processName) => {
  // A side button pressed in a browser or file explorer must not drive the
  // panel: these are global reads, so the foreground check is what scopes them
  if (!/photoshop/i.test(processName || "")) return;
  const keys = [];
  WATCHER_MODIFIERS.forEach(([flag, name]) => {
    if (String(mods || "").indexOf(flag) !== -1) keys.push(name);
  });
  keys.push(button === "6" ? "MOUSE5" : "MOUSE4");
  notePanelActivity();
  mouseShortcutListeners.forEach((listener) => {
    try {
      listener(keys);
    } catch (error) {
      // A listener error must not tear down the watcher bridge
    }
  });
};

const handleWatcherLine = (rawLine) => {
  const line = rawLine.trim();
  if (!line) return;
  if (line.indexOf("MB|") === 0) {
    const parts = line.split("|");
    emitMouseShortcut(parts[1], parts[2], parts.slice(3).join("|"));
    return;
  }
  foregroundWatcher.name = line.indexOf("FG|") === 0 ? line.slice(3).trim() : line;
  foregroundWatcher.time = Date.now();
};

const startForegroundWatcher = () => {
  if (foregroundWatcher.started || foregroundWatcher.stopped) return;
  // UXP: the plugin's keyboard reader reports the side buttons in the same
  // line format, and only while Photoshop is in front
  if (uxpHost && uxpHost.onWatcherLine) {
    foregroundWatcher.started = true;
    uxpHost.onWatcherLine(handleWatcherLine);
    return;
  }
  if (!navigator.platform || navigator.platform.indexOf("Win") !== 0) return;
  const nodeRequire = (window.cep_node && window.cep_node.require) || (typeof window.require === "function" ? window.require : null);
  if (!nodeRequire) return;
  let spawn;
  let node = null;
  try {
    spawn = nodeRequire("child_process").spawn;
  } catch (e) {
    return;
  }
  try {
    node = { fs: nodeRequire("fs"), path: nodeRequire("path") };
  } catch (e) {
    // No file access: the watcher starts from the encoded command
  }
  // The loop ticks at 50ms for the mouse buttons, but the expensive part
  // (Get-Process) now only runs when the foreground window actually changes,
  // so this polls the side buttons 5x more often than the old script polled
  // the process name while doing strictly less work per second.
  const psScript = [
    "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class FW { [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid); [DllImport(\"user32.dll\")] public static extern short GetAsyncKeyState(int vk); }';",
    // GetAsyncKeyState's low bit means "pressed since the previous call", so
    // prime it once: otherwise a click made before the panel opened replays here
    "[void][FW]::GetAsyncKeyState(5); [void][FW]::GetAsyncKeyState(6); [void][FW]::GetAsyncKeyState(0xA6); [void][FW]::GetAsyncKeyState(0xA7);",
    "$lastH = [IntPtr]::Zero; $n = ''; $tick = 0;",
    "while ($true) {",
    "$h = [FW]::GetForegroundWindow();",
    // Re-resolve on focus change, and keep retrying while the name is empty so
    // a transient Get-Process failure cannot wedge the gate shut
    "if ($h -ne $lastH -or $n -eq '') { $lastH = $h; $procId = [uint32]0; [void][FW]::GetWindowThreadProcessId($h, [ref]$procId); $n = ''; try { $n = (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch {} }",
    // 5 = XBUTTON1 (button4), 6 = XBUTTON2 (button5). The low bit is an edge,
    // so a click shorter than one tick is still caught and holding never repeats.
    // Some mice send their side buttons as the browser's Back and Forward keys
    // (0xA6, 0xA7) instead: they count as buttons 4 and 5 too, once per press
    "foreach ($b in 5, 6) {",
    "$hit = (([FW]::GetAsyncKeyState($b) -band 1) -ne 0); if ((([FW]::GetAsyncKeyState($b + 0xA1) -band 1) -ne 0)) { $hit = $true };",
    "if ($hit) {",
    "$m = '';",
    "if (([FW]::GetAsyncKeyState(0x5B) -band 0x8000) -ne 0 -or ([FW]::GetAsyncKeyState(0x5C) -band 0x8000) -ne 0) { $m += 'W' }",
    "if (([FW]::GetAsyncKeyState(0x11) -band 0x8000) -ne 0) { $m += 'C' }",
    "if (([FW]::GetAsyncKeyState(0x12) -band 0x8000) -ne 0) { $m += 'A' }",
    "if (([FW]::GetAsyncKeyState(0x10) -band 0x8000) -ne 0) { $m += 'S' }",
    "[Console]::Out.WriteLine('MB|' + $b + '|' + $m + '|' + $n) } }",
    "$tick++;",
    "if ($tick -ge 5) { $tick = 0; [Console]::Out.WriteLine('FG|' + $n) }",
    "[Console]::Out.Flush();",
    "Start-Sleep -Milliseconds 50 }",
  ].join(" ");
  foregroundWatcher.started = true;
  try {
    const launch = buildWatcherCommand({ node, folder: path, script: psScript, encode: toBase64Utf16le, allowFile: !foregroundWatcher.fileRefused });
    const child = spawn(launch.command, launch.args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    foregroundWatcher.child = child;
    let answered = false;
    // Button presses are one-shot events, so a chunk split mid-line can no
    // longer be dropped the way a repeated status line could be: buffer the
    // tail until its newline arrives.
    let pending = "";
    child.stdout.on("data", (data) => {
      pending += data.toString();
      if (pending.length > 8192) pending = pending.slice(-8192);
      const lines = pending.split(/\r?\n/);
      pending = lines.pop();
      if (lines.length) answered = true;
      lines.forEach(handleWatcherLine);
    });
    const scheduleRestart = () => {
      // The script file ended without a line: refused, so the next start
      // does without it
      if (launch.usesFile && !answered) foregroundWatcher.fileRefused = true;
      if (foregroundWatcher.stopped) return;
      foregroundWatcher.child = null;
      foregroundWatcher.started = false;
      foregroundWatcher.time = 0;
      if (foregroundWatcher.restartTimer) return;
      foregroundWatcher.restartTimer = setTimeout(() => {
        foregroundWatcher.restartTimer = null;
        startForegroundWatcher();
      }, 5000);
    };
    child.on("error", scheduleRestart);
    child.on("exit", scheduleRestart);
  } catch (e) {
    foregroundWatcher.started = false;
  }
};

const isHostAppInForeground = () => {
  // Stale or missing data (watcher unavailable, killed, or non-Windows
  // where macOS is handled host-side): fail open
  if (!foregroundWatcher.time || Date.now() - foregroundWatcher.time > 2000) return true;
  return /photoshop/i.test(foregroundWatcher.name);
};

const getHotkeyPressed = (callback) => {
  startForegroundWatcher();
  if (!isHostAppInForeground()) {
    callback("a");
    return;
  }
  csInterface.evalScript("getHotkeyPressed()", callback);
};

let resizeTextAreaFrame = null;
const resizeTextArea = (defer = false) => {
  if (defer && window.requestAnimationFrame) {
    if (resizeTextAreaFrame) return;
    resizeTextAreaFrame = window.requestAnimationFrame(() => {
      resizeTextAreaFrame = null;
      resizeTextArea();
    });
    return;
  }
  const textArea = queryPanel(".text-area");
  const textLines = queryPanel(".text-lines");
  // Without a WebView, the textarea covers the visible sheet only while editing (textBlock.jsx)
  if (textArea && textLines && !textArea.classList.contains("m-inpanel-editing")) {
    // A hidden panel measures 0: applying it would collapse the textarea and
    // make it unclickable until the next sync, so keep the previous height
    const height = textLines.offsetHeight;
    if (!height) return;
    textArea.style.height = height + "px";
  }
};

// Scrolls the script sheet so that the line sits a few rows under its top.
// The sheet (.text-block, the parent of .text-lines) is scrolled by itself:
// scrollIntoView() also scrolls every ancestor and, in the new TypeR's
// WebView, left the sheet where it was after a paste (3.0.1). The row's top
// comes from the row when it is mounted, from the row layout otherwise (rows
// far from the view are not rendered), and the scroll is set again on the
// next frame, after a textarea resize or a caret reveal that follows it.
const SCROLL_CONTEXT_LINES = 5;
const scriptRowTop = (textLines, index) => {
  const row = textLines.querySelector(`.text-line[data-line-index="${index}"]`);
  if (row) return row.offsetTop;
  const layout = textLines.__typerRowLayout;
  if (layout && layout.offsets && layout.offsets[index] != null) {
    return layout.offsets[index] + (parseFloat(getComputedStyle(textLines).paddingTop) || 0);
  }
  return null;
};
const scrollToLine = (lineIndex, delay = 100) => {
  let cancelled = false;
  const current = Math.max(0, Number(lineIndex) || 0);
  const target = Math.max(0, current - SCROLL_CONTEXT_LINES);
  const scroll = () => {
    if (cancelled) return false;
    const textLines = queryPanel(".text-lines");
    const sheet = textLines && textLines.parentElement;
    if (!sheet) return false;
    let top = scriptRowTop(textLines, target);
    if (top == null) return false;
    // Wrapped context rows must not push the current line below the sheet.
    const currentTop = scriptRowTop(textLines, current);
    if (currentTop != null && sheet.clientHeight > 0) {
      top = Math.max(top, currentTop - Math.floor(sheet.clientHeight / 2));
    }
    sheet.scrollTop = Math.max(0, Math.round(top));
    return true;
  };
  const timer = setTimeout(() => {
    if (!scroll()) return;
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(scroll);
  }, delay);
  return () => { cancelled = true; clearTimeout(timer); };
};

const scrollToStyle = (styleId, delay = 100) => {
  setTimeout(() => {
    const style = panelElementById(styleId);
    if (style) style.scrollIntoView();
  }, delay);
};

const rgbToHex = (rgb = {}) => {
  const componentToHex = (c = 0) => ("0" + Math.round(c).toString(16)).substr(-2).toUpperCase();
  const r = rgb.red != null ? rgb.red : rgb.r;
  const g = rgb.green != null ? rgb.green : rgb.g;
  const b = rgb.blue != null ? rgb.blue : rgb.b;
  return "#" + componentToHex(r) + componentToHex(g) + componentToHex(b);
};

const getStyleObject = (textStyle) => {
  const styleObj = {};
  if (textStyle.fontName) styleObj.fontFamily = textStyle.fontName;
  if (textStyle.fontPostScriptName) styleObj.fontFileFamily = textStyle.fontPostScriptName;
  if (textStyle.syntheticBold) styleObj.fontWeight = "bold";
  if (textStyle.syntheticItalic) styleObj.fontStyle = "italic";
  if (textStyle.fontCaps === "allCaps") styleObj.textTransform = "uppercase";
  if (textStyle.fontCaps === "smallCaps") styleObj.textTransform = "lowercase";
  if (textStyle.underline && textStyle.underline !== "underlineOff") styleObj.textDecoration = "underline";
  if (textStyle.strikethrough && textStyle.strikethrough !== "strikethroughOff") {
    if (styleObj.textDecoration) styleObj.textDecoration += " line-through";
    else styleObj.textDecoration = "line-through";
  }
  return styleObj;
};

const getDefaultStyle = () => {
  return {
    layerText: {
      textGridding: "none",
      orientation: "horizontal",
      antiAlias: "antiAliasSmooth",
      textStyleRange: [
        {
          from: 0,
          to: 100,
          textStyle: {
            fontPostScriptName: "Tahoma",
            fontName: "Tahoma",
            fontStyleName: "Regular",
            fontScript: 0,
            fontTechnology: 1,
            fontAvailable: true,
            size: 14,
            impliedFontSize: 14,
            horizontalScale: 100,
            verticalScale: 100,
            autoLeading: true,
            tracking: 0,
            baselineShift: 0,
            impliedBaselineShift: 0,
            autoKern: "metricsKern",
            fontCaps: "normal",
            digitSet: "defaultDigits",
            diacXOffset: 0,
            markYDistFromBaseline: 100,
            otbaseline: "normal",
            ligature: true,
            altligature: false,
            connectionForms: false,
            contextualLigatures: true,
            baselineDirection: "withStream",
            color: { red: 0, green: 0, blue: 0 },
          },
        },
      ],
      paragraphStyleRange: [
        {
          from: 0,
          to: 100,
          paragraphStyle: {
            burasagari: "burasagariNone",
            singleWordJustification: "justifyAll",
            justificationMethodType: "justifMethodAutomatic",
            textEveryLineComposer: false,
            alignment: "center",
            hangingRoman: true,
            hyphenate: true,
          },
        },
      ],
    },
    typeUnit: "pixelsUnit",
  };
};

const getDefaultStroke = () => {
  return {
    enabled: false,
    size: 0,
    opacity: 100,
    position: "outer",
    color: { r: 255, g: 255, b: 255 },
  };
};

const queueFileOpen = createLatestTaskQueue((request, done) => {
  csInterface.evalScript(
    "openFile(" + getExtendScriptString(request.path) + ", " + !!request.autoClose + ")",
    trackHostAction((raw) => done(safeJsonParse(raw, { ok: false })))
  );
});
const openFile = (path, autoClose = false, callback = () => {}) => queueFileOpen({ path, autoClose }, callback);

const scanPsdFonts = (path, callback) => {
  csInterface.evalScript(
    "scanPsdFonts(" + getExtendScriptString(path) + ")",
    trackHostAction((data) => {
      callback(safeJsonParse(data, { error: "parseFailed", file: path }));
    })
  );
};

export { flushStorageForReload, reloadApp, trackHostAction, msSinceHostAction, safeJsonParse, buildRichTextPayload, alignTextLayersToDoubleBubble, backupStorage, csInterface, locale, baseLocale, openUrl, readStorage, writeToStorage, flushStorageWrite, retryStorageSave, deleteStorageFile, nativeAlert, nativeConfirm, getUserFonts, refreshUserFonts, getActiveLayerText, getSelectedTextLayers, getTypeRSelectionSnapshot, setActiveLayerText, setSelectedTextLayers, setLayerTextFast, getSelectionBoundsHash, addPhotoshopEventListener, hasReceivedPhotoshopEvents, isPhotoshopSelectEvent, isPhotoshopMoveEvent, isHostActionPending, notePanelActivity, isPanelIdle, notePanelInteraction, isPanelInteracting, startSelectionMonitoring, stopSelectionMonitoring, getSelectionChanged, deselectDocument, undoLastTextChange, getActiveLayerRenderedText, getAllLayersRenderedTexts, scanTextShapeRTraining, createTextLayerInSelection, createTextLayersInStoredSelections, alignTextLayerToSelection, changeActiveLayerTextSize, toggleCleaningLayers, getHotkeyPressed, onMouseShortcut, startForegroundWatcher, resizeTextArea, scrollToLine, scrollToStyle, rgbToHex, getStyleObject, getDefaultStyle, getDefaultStroke, openFile, scanPsdFonts, getUpdateTestConfig, clearUpdateTestConfig, checkUpdate, prefetchUpdateZip, downloadAndInstallUpdate, convertHtmlToMarkdown, parseMarkdownRuns };
