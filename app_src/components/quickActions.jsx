import React from "react";
import { createPortal } from "react-dom";
import { FiBookOpen, FiCopy, FiEdit3, FiFile, FiLayers, FiScissors, FiSquare } from "react-icons/fi";
import { ContextMenu, menuAnchor } from "./contextMenu";
import { csInterface, locale, safeJsonParse, trackHostAction } from "../utils";
import { listStudioDocuments } from "../openInStudio";

const groups = {
  paste: [["words", "quickWords", FiScissors], ["letters", "quickLetters", FiScissors]],
  align: [["selection", "quickSelection", FiLayers], ["page", "quickPage", FiFile], ["chapter", "quickChapter", FiBookOpen]],
  repo: [["batch", "quickBatch", FiCopy]],
  textShapeR: [["breaks", "quickBreaks", FiEdit3]],
  autoClean: [["white", "quickWhite", FiSquare], ["black", "quickBlack", FiSquare]],
};

export const quickHint = (group) => groups[group] ? "\n" + locale.quickClick + " · " + groups[group].map(([, key]) => locale[key]).join(" / ") : "";

const call = (data) => new Promise((resolve, reject) => {
  const script = "quickTool(" + JSON.stringify(data).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029") + ")";
  csInterface.evalScript(script, trackHostAction((raw) => {
    const result = safeJsonParse(raw, null);
    if (!result || result.error) reject(new Error(result?.error || "action"));
    else resolve(result);
  }, 600000, true));
});

const problem = (error) => ({
  layer: locale.errorNoTextLayer, doc: locale.studioNoDocument, selection: locale.errorNoSelection, split: locale.quickSplitError,
  changed: locale.quickChanged, breaks: locale.quickBreakHint,
})[error.message] || locale.quickFailure;

const normalize = (text) => text.replace(/\r\n?/g, "\n");
const letters = (text) => text.replace(/\s/g, "");

// A single transient view works even in the 250 x 300 panel, where there
// is no room for TextShapeR's suggestion strip.
const QuickDialog = ({ dialog, close, submit }) => {
  const { title, read, pages, docs, busy } = dialog;
  const [text, setText] = React.useState(read ? normalize(letters(read.lines) === letters(read.source) ? read.lines : read.source) : "");
  const [chapter, setChapter] = React.useState(!!pages?.length);
  const [formats, setFormats] = React.useState(["psd"]);
  const [quality, setQuality] = React.useState(10);
  const field = React.useRef(null);
  const valid = read ? text.trim() && letters(text) === letters(read.source) : formats.length > 0;
  React.useEffect(() => {
    if (busy) return undefined;
    const onKey = (event) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
    };
    document.addEventListener("keydown", onKey, true);
    field.current?.focus();
    return () => document.removeEventListener("keydown", onKey, true);
  }, [busy, close]);
  return createPortal(
    <div className="settings-confirm-overlay" role="dialog" aria-modal="true" aria-label={title} onClick={busy ? undefined : close}>
      <div className="settings-confirm-dialog hostBgdLight quick-dialog" onClick={(event) => event.stopPropagation()}>
        <div className="settings-confirm-title">{title}</div>
        {busy ? <div role="status">{busy}</div> : (
          <React.Fragment>
            {read && (
              <React.Fragment>
                <div className="settings-confirm-text">{locale.quickBreakHint}</div>
                <textarea ref={field} aria-label={title} className="topcoat-textarea" wrap="off" spellCheck={false}
                  value={text} onChange={(e) => setText(e.target.value)} aria-invalid={!valid} />
              </React.Fragment>
            )}
            {docs && (
              <div className="open-in-studio-options">
                <select ref={field} aria-label={title} value={chapter ? "chapter" : "open"} onChange={(e) => setChapter(e.target.value === "chapter")}>
                  {pages.length > 0 && <option value="chapter">{locale.quickPages} ({pages.length})</option>}
                  {docs.length > 0 && <option value="open">{locale.studioAllDocuments.replace("{count}", docs.length)}</option>}
                </select>
                <div className="quick-formats">
                  {["psd", "jpg", "png"].map((format) => (
                    <label key={format} className="topcoat-checkbox">
                      <input type="checkbox" checked={formats.includes(format)}
                        onChange={(e) => setFormats(e.target.checked ? formats.concat(format) : formats.filter((f) => f !== format))} />
                      <span className="topcoat-checkbox__checkmark" aria-hidden="true" />
                      {format.toUpperCase()}
                    </label>
                  ))}
                </div>
                {formats.includes("jpg") && <label>{locale.quickQuality} · {quality}
                  <input type="range" min="0" max="12" value={quality} onChange={(e) => setQuality(Number(e.target.value))} /></label>}
              </div>
            )}
            {dialog.message && <div className="settings-confirm-text">{dialog.message}</div>}
            <div className="settings-confirm-actions">
              <button type="button" className="topcoat-button--large" onClick={close}>{locale.cancel}</button>
              <button type="button" className="topcoat-button--large--cta" disabled={!valid}
                onClick={() => submit({ text, formats, quality, chapter })}>{docs ? locale.save : locale.helpPasteApplyTitle}</button>
            </div>
          </React.Fragment>
        )}
      </div>
    </div>, document.body
  );
};

export const useQuickActions = (context) => {
  const [menu, setMenu] = React.useState(null);
  const [dialog, setDialog] = React.useState(null);
  const dismiss = React.useCallback(() => setMenu(null), []);
  const close = React.useCallback(() => setDialog(null), []);
  const notice = (text, warning = false) => context.dispatch({ type: "showNotice", text, kind: warning ? "warning" : "info" });
  const open = (group) => groups[group] ? (e) => setMenu({ ...menuAnchor(e), group }) : undefined;
  const chapterPages = () => (context.getState().images || []).map(({ path }) => {
    if (!path) throw new Error("file");
    return { path };
  });
  const hasChapter = () => window.__typerWeb?.hasChapter ? window.__typerWeb.hasChapter() : context.getState().images?.length;
  const progress = (title, done, total) => setDialog({ title, busy: done + " / " + total });
  const finish = (count) => {
    close();
    notice(count ? locale.quickDone.replace("{count}", count) : locale.quickUnchanged);
  };
  const failed = (error) => { close(); notice(problem(error), true); };

  const harmonize = async (label, pages, selection) => {
    const { harmonizePlan } = await import(/* webpackChunkName: "harmonize" */ "../harmonize");
    const scans = [];
    for (const page of pages) {
      progress(label, scans.length, pages.length);
      const scan = await call({ ...page, kind: "scan", label });
      if (selection && !scan.items.some((item) => item.selected)) throw new Error("layer");
      scans.push(scan);
    }
    const plan = harmonizePlan(scans, selection);
    const total = plan.reduce((n, items) => n + items.length, 0);
    if (!total) return finish(0);
    let count = 0;
    for (let i = 0; i < pages.length; i++) {
      if (!plan[i].length) continue;
      progress(label, count, total);
      const result = await call({ ...pages[i], kind: "sizes", label, items: plan[i] });
      count += result.count;
    }
    finish(count);
  };

  const choose = async (id, label) => {
    dismiss();
    try {
      if (window.__typerWeb?.quickAction) {
        const result = await window.__typerWeb.quickAction(id);
        if (result?.error) throw new Error(result.error);
        return;
      }
      if (id === "batch") {
        const pages = chapterPages();
        const docs = await listStudioDocuments();
        if (!docs.length && !pages.length) throw new Error("doc");
        setDialog({ title: label, docs, pages });
      } else if (id === "breaks") {
        const read = await call({ kind: "read" });
        setDialog({ title: label, read });
      } else if (id === "chapter") {
        const pages = chapterPages();
        setDialog({ title: label, pages, message: locale.quickKeepOpen.replace("{count}", pages.length) });
      } else if (id === "selection" || id === "page") {
        const doc = (await listStudioDocuments()).find((item) => item.active);
        if (!doc) throw new Error("doc");
        await harmonize(label, [{ id: doc.id }], id === "selection");
      } else {
        const clean = id === "white" || id === "black";
        const result = await call({ kind: clean ? "clean" : id, label, black: id === "black" });
        if (!clean) finish(result.count);
      }
    } catch (error) { failed(error); }
  };

  const submit = async ({ text, formats, quality, chapter }) => {
    const { read, title, pages, docs } = dialog;
    try {
      if (read) {
        if (text !== normalize(read.source)) {
          await call({ ...read, kind: "breaks", text, label: title });
        }
        close();
      } else if (!docs) {
        await harmonize(title, pages, false);
      } else {
        const picked = await window.cep.fs.showOpenDialogEx(false, true, title, null, []);
        const folder = !picked?.err && picked?.data?.[0];
        if (!folder) return;
        const sources = chapter ? pages : docs.map(({ id, name }) => ({ id, name }));
        const total = sources.length * formats.length;
        let done = 0;
        for (const page of sources) {
          for (const format of formats) {
            progress(title, done, total);
            await call({ ...page, kind: "copy", format, quality, folder, label: title });
            done++;
          }
        }
        finish(done);
      }
    } catch (error) { failed(error); }
  };

  const popup = menu ? (
    <ContextMenu anchor={menu} close={dismiss}>
      {groups[menu.group].map(([id, key, Icon]) => (
        <button key={id} type="button" role="menuitem" disabled={id === "chapter" && !hasChapter()}
          onClick={() => choose(id, locale[key])}>
          <Icon size={15} style={id === "black" || id === "white" ? { fill: id } : undefined} />
          <span>{locale[key]}</span>
        </button>
      ))}
    </ContextMenu>
  ) : dialog ? <QuickDialog dialog={dialog} close={close} submit={submit} /> : null;
  return { open, popup };
};
