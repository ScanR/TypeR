// Browser features the panel's WebView lacks or restricts.
import { request } from "./bridge";

// localStorage throws "Storage is not supported" in the UXP WebView. The
// panel only keeps view preferences there (font viewer layout, perf debug,
// last settings tab) and the progress of the What's new tour: they are kept
// in one of TypeR's storage files instead.
export function installLocalStorage(readMirror, writeMirror) {
  let works = false;
  try {
    const probe = "__typer_probe__";
    window.localStorage.setItem(probe, "1");
    window.localStorage.removeItem(probe);
    works = true;
  } catch (error) {}
  if (works) return;

  const FILE = "storage-webview";
  let values = {};
  try {
    values = JSON.parse(readMirror(FILE) || "{}") || {};
  } catch (error) {
    values = {};
  }
  let saveTimer = null;
  const save = () => {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      writeMirror(FILE, JSON.stringify(values));
    }, 300);
  };
  const storage = {
    get length() {
      return Object.keys(values).length;
    },
    key: (index) => Object.keys(values)[index] || null,
    getItem: (key) => (Object.prototype.hasOwnProperty.call(values, String(key)) ? values[String(key)] : null),
    setItem: (key, value) => {
      values[String(key)] = String(value);
      save();
    },
    removeItem: (key) => {
      delete values[String(key)];
      save();
    },
    clear: () => {
      values = {};
      save();
    },
  };
  try {
    Object.defineProperty(window, "localStorage", { configurable: true, get: () => storage });
  } catch (error) {
    console.error("TypeR: localStorage replacement failed", error);
  }
}

// <input type="file">: the CEP panel read the native path of the picked files
// (File.path, from CEP's Node integration). The WebView gives neither a usable
// picker nor paths, so file inputs open the host's dialog and receive
// File-like objects carrying the native path.
export function installFileInputs() {
  if (typeof HTMLInputElement === "undefined") return;
  const nativeClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function click() {
    if (this.type !== "file") return nativeClick.call(this);
    const input = this;
    const types = String(input.accept || "")
      .split(",")
      .map((type) => type.trim().replace(/^\./, ""))
      .filter((type) => type && type.indexOf("/") === -1);
    request("showOpenDialog", { multiple: !!input.multiple, directory: !!input.webkitdirectory, types }).then((paths) => {
      if (!paths || !paths.length) return;
      const picked = paths.map((path) => {
        const name = String(path).split(/[\\/]/).pop();
        return { name, path, size: 0, type: "", lastModified: Date.now() };
      });
      const list = Object.assign(picked.slice(), { item: (index) => picked[index] || null });
      Object.defineProperty(input, "files", { configurable: true, get: () => list });
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      delete input.files;
    }, (error) => console.error("TypeR: file dialog", error));
  };
}

// Forward errors to the host: the WebView console is not part of
// Photoshop's UXP log
export function installErrorReporting(report) {
  window.addEventListener("error", (event) => {
    const message = (event && event.message) || event;
    // Not a failure: the browser only postponed some resize notifications
    if (/^ResizeObserver loop/.test(String(message))) return;
    report("panel error: " + message);
  });
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event && event.reason;
    report("panel rejection: " + ((reason && (reason.stack || reason.message)) || reason));
  });
}

// fetch: the WebView applies CORS, which GitHub's release downloads (a
// redirect to a storage host without CORS headers) do not pass. CEP's
// Chromium had no such restriction. A request the WebView refuses is made
// again by the plugin host, outside the browser sandbox.
export function installFetchFallback() {
  const nativeFetch = window.fetch.bind(window);
  const base64ToBytes = (text) => {
    const binary = atob(text || "");
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  };
  window.fetch = async (input, init = {}) => {
    if (typeof window !== "undefined" && window.__typerNetworkDisabled === true) {
      throw new Error("networkDisabled");
    }
    try {
      return await nativeFetch(input, init);
    } catch (error) {
      const url = typeof input === "string" ? input : input && input.url;
      if (!/^https?:/i.test(String(url || "")) || (init.signal && init.signal.aborted)) throw error;
      const headers = {};
      if (init.headers) new Headers(init.headers).forEach((value, key) => { headers[key] = value; });
      const body = typeof init.body === "string" ? init.body : undefined;
      const response = await request("fetchUrl", String(url), { method: init.method || "GET", headers, body });
      return new Response(response.status === 204 ? null : base64ToBytes(response.base64), {
        status: response.status,
        statusText: response.statusText || "",
        headers: response.headers || [],
      });
    }
  };
}

// Single-line fields with a fixed height smaller than their line-height:
// Chromium centres the value vertically, WebKit lays the line out from the
// top and the value sits low (topcoat's 27px line-height in 22px fields).
// The line-height is brought down to the field's content height, which
// centres it the same way.
export function installInputCentering() {
  const SKIPPED = /^(checkbox|radio|range|color|file|hidden|button|submit|reset|image)$/;
  const collect = (node, list) => {
    if (node.nodeType !== 1) return;
    if (node.tagName === "INPUT") {
      if (!SKIPPED.test(node.type) && !node.style.lineHeight) list.push(node);
    } else {
      const inputs = node.getElementsByTagName("input");
      for (let i = 0; i < inputs.length; i++) {
        const input = inputs[i];
        if (!SKIPPED.test(input.type) && !input.style.lineHeight) list.push(input);
      }
    }
  };
  let pending = [];
  let scheduled = false;
  // Batch all layout reads before style writes so inserting many inputs (e.g.
  // expanding a style folder) causes 1 layout pass instead of N interleaved thrashes.
  const flush = () => {
    scheduled = false;
    const nodes = pending;
    pending = [];
    const inputs = [];
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].isConnected) collect(nodes[i], inputs);
    }
    if (!inputs.length) return;
    const writes = [];
    for (let i = 0; i < inputs.length; i++) {
      const input = inputs[i];
      const style = getComputedStyle(input);
      const lineHeight = parseFloat(style.lineHeight);
      const contentHeight = input.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      if (lineHeight > 0 && contentHeight > 0 && lineHeight > contentHeight + 0.5) {
        writes.push([input, contentHeight + "px"]);
      }
    }
    for (let i = 0; i < writes.length; i++) {
      writes[i][0].style.lineHeight = writes[i][1];
    }
  };
  new MutationObserver((records) => {
    records.forEach((record) => record.addedNodes.forEach((node) => pending.push(node)));
    if (pending.length && !scheduled) {
      scheduled = true;
      requestAnimationFrame(flush);
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
}
