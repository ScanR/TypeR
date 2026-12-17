import { buildFolderExport } from "../../librarySerialization";
import "./stylesBlock.scss";

import React from "react";
import FontSample from "../fontSample";
import { DetachButton } from "../../panelParts";
import deepClone from "../../deepClone";
import PropTypes from "prop-types";
import { FiArrowRightCircle, FiPlus, FiFolderPlus, FiChevronDown, FiChevronUp, FiCopy, FiClipboard, FiTrash2, FiPlusSquare, FiEye, FiEyeOff, FiMinus, FiInfo, FiX, FiDownload } from "react-icons/fi";
import { MdEdit, MdLock } from "react-icons/md";
import { CiExport } from "react-icons/ci";

import config from "../../config";
import { locale, nativeAlert, nativeConfirm, setActiveLayerText, rgbToHex, getStyleObject, getUserFonts, refreshUserFonts } from "../../utils";
import { useContext } from "../../context";
import ExportFolderDialog from "../modal/exportFolderDialog";
import { buildFolderTree } from "../../folderUtils";
import { collectFontRefs, exportZipWithFonts } from "../../fontFileExport";
import { createFontPreviewRegistry, getFontPreviewFamily } from "../../fontPreview";
import { notePerfRender } from "../../perfDebug";
import { getStyleTextSize, normalizeStyleSizePresets, parseStyleSize, sanitizeStyleSizeInput, stepStyleSize } from "../../styleSizePresets";
import { isStyleStrokeOn } from "../../styleStroke";
import { getStyleItemColors } from "../../styleBackground";
import { setStyleImportReporter } from "../../styleImportReporter";

// Loaded on first use, like the import code: neither is needed at startup
const MissingFontsDialog = React.lazy(() => import(/* webpackChunkName: "missing-fonts" */ "../modal/missingFontsDialog"));
const loadStyleImport = () => import(/* webpackChunkName: "style-import" */ "../../styleImport");

const FontPreviewContext = React.createContext({ aliases: {}, css: "", revision: 0 });
const emptyIdSet = new Set();

const StylesBlock = React.memo(function StylesBlock() {
  notePerfRender("StylesBlock");
  const context = useContext((state) => ({
    styles: state.styles,
    previews: state.uiLayout.fontPreviews,
    folders: state.folders,
    currentStyle: state.currentStyle,
    showTips: state.showTips,
    openFolders: state.openFolders,
    currentStyleId: state.currentStyleId,
    direction: state.direction,
    showQuickStyleSize: state.showQuickStyleSize,
    styleSizeStep: state.styleSizeStep,
    styleSizeTipVisible: state.styleSizeTipVisible,
  }));
  const fontTextStyles = React.useMemo(
    () => (context.state.styles || []).map((style) => style.textProps?.layerText?.textStyleRange?.[0]?.textStyle || {}),
    [context.state.styles]
  );
  const [installedFonts, setInstalledFonts] = React.useState(getUserFonts);
  const [copiedStyle, setCopiedStyle] = React.useState(null);
  const [styleContextMenu, setStyleContextMenu] = React.useState(null);

  const closeStyleContextMenu = React.useCallback(() => {
    setStyleContextMenu(null);
  }, []);

  const openStyleContextMenu = React.useCallback((e, style) => {
    e.preventDefault();
    e.stopPropagation();
    context.dispatch({ type: "setCurrentStyleId", id: style.id });
    setStyleContextMenu({ type: "style", style, folderId: style.folder || null, x: e.clientX, y: e.clientY, doc: e.currentTarget.ownerDocument });
  }, [context.dispatch]);

  const openFolderContextMenu = React.useCallback((e, folderId) => {
    // The export dialog is a portal: its events bubble here through the React tree
    if (!e.currentTarget.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    setStyleContextMenu({ type: "folder", folderId: folderId || null, x: e.clientX, y: e.clientY, doc: e.currentTarget.ownerDocument });
  }, []);

  React.useEffect(() => {
    if (!styleContextMenu) return undefined;
    const closeOnEscape = (e) => {
      if (e.key === "Escape") closeStyleContextMenu();
    };
    // The styles can be shown in a window of their own (panelParts.js)
    const doc = styleContextMenu.doc || document;
    const view = doc.defaultView || window;
    doc.addEventListener("mousedown", closeStyleContextMenu);
    doc.addEventListener("keydown", closeOnEscape);
    view.addEventListener("blur", closeStyleContextMenu);
    view.addEventListener("resize", closeStyleContextMenu);
    return () => {
      doc.removeEventListener("mousedown", closeStyleContextMenu);
      doc.removeEventListener("keydown", closeOnEscape);
      view.removeEventListener("blur", closeStyleContextMenu);
      view.removeEventListener("resize", closeStyleContextMenu);
    };
  }, [styleContextMenu, closeStyleContextMenu]);

  const copyContextStyle = React.useCallback(() => {
    if (!styleContextMenu?.style) return;
    setCopiedStyle(deepClone(styleContextMenu.style));
    closeStyleContextMenu();
  }, [styleContextMenu, closeStyleContextMenu]);

  const pasteContextStyle = React.useCallback(() => {
    if (!copiedStyle || !styleContextMenu) return;
    context.dispatch({
      type: "duplicateStyle",
      data: deepClone(copiedStyle),
      folderId: styleContextMenu.folderId,
    });
    closeStyleContextMenu();
  }, [copiedStyle, styleContextMenu, context.dispatch, closeStyleContextMenu]);

  const duplicateContextStyle = React.useCallback(() => {
    if (!styleContextMenu?.style) return;
    context.dispatch({ type: "duplicateStyle", data: styleContextMenu.style });
    closeStyleContextMenu();
  }, [styleContextMenu, context.dispatch, closeStyleContextMenu]);

  const deleteContextStyle = React.useCallback(() => {
    const styleId = styleContextMenu?.style?.id;
    if (!styleId) return;
    closeStyleContextMenu();
    nativeConfirm(locale.confirmDeleteStyle, locale.confirmTitle, (ok) => {
      if (ok) context.dispatch({ type: "deleteStyle", id: styleId });
    });
  }, [styleContextMenu, context.dispatch, closeStyleContextMenu]);

  // The folder under the cursor receives a new style. A new folder stays at the
  // root like the footer button, which small panels hide: their list can be full,
  // and the header of each folder already has its subfolder button.
  const addContextStyle = React.useCallback(() => {
    context.dispatch({ type: "setModal", modal: "editStyle", data: { create: true, folder: styleContextMenu?.folderId || "" } });
    closeStyleContextMenu();
  }, [styleContextMenu, context.dispatch, closeStyleContextMenu]);

  const addContextFolder = React.useCallback(() => {
    context.dispatch({ type: "setModal", modal: "editFolder", data: { create: true } });
    closeStyleContextMenu();
  }, [context.dispatch, closeStyleContextMenu]);

  // The same import as Settings > Data, styles only: .json, .zip with fonts, .tpl
  const importContextStyle = React.useCallback(() => {
    closeStyleContextMenu();
    loadStyleImport()
      .then(({ importStyleFiles, reportStyleImport }) =>
        importStyleFiles(context.dispatch).then((result) => reportStyleImport(result)))
      .catch(() => nativeAlert(locale.importStyleError || locale.errorImportStyles, locale.errorTitle, true));
  }, [context.dispatch, closeStyleContextMenu]);

  const [missingFontsImport, setMissingFontsImport] = React.useState(null);
  React.useEffect(() => setStyleImportReporter({
    showMissingFonts: setMissingFontsImport,
    onFonts: (fonts) => setInstalledFonts(fonts),
  }), []);

  // Fonts are fetched once at panel startup: enumerating app.fonts blocks
  // Photoshop, and refreshing on focus used to swallow clicks on style items
  React.useEffect(() => {
    refreshUserFonts((fonts) => {
      setInstalledFonts(fonts);
    });
  }, []);

  const registryRef = React.useRef(null);
  const fontPreviewRegistry = React.useMemo(() => {
    const next = createFontPreviewRegistry(installedFonts, fontTextStyles, 0);
    // Reuse the previous registry when the CSS is identical: a new object
    // would re-inject the <style> block and force a full style recalculation
    // on every style edit (e.g. each quick-size click)
    if (registryRef.current && registryRef.current.css === next.css) return registryRef.current;
    registryRef.current = next;
    return next;
  }, [installedFonts, fontTextStyles]);

  const previewContext = React.useMemo(() => ({
    ...fontPreviewRegistry,
    previews: context.state.previews,
  }), [fontPreviewRegistry, context.state.previews]);

  const stylesByFolder = React.useMemo(() => {
    const map = new Map();
    (context.state.styles || []).forEach((style) => {
      const key = style.folder || "__unsorted__";
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(style);
    });
    return map;
  }, [context.state.styles]);
  const unsortedStyles = stylesByFolder.get("__unsorted__") || [];
  const folderTree = React.useMemo(() => buildFolderTree(context.state.folders), [context.state.folders]);
  const foldersById = React.useMemo(
    () => new Map((context.state.folders || []).map((folder) => [folder.id, folder])),
    [context.state.folders]
  );
  const currentStyleFolderId = context.state.currentStyle?.folder || null;
  const currentStylePath = React.useMemo(
    () => {
      const ids = new Set();
      let folderId = currentStyleFolderId;
      while (folderId && !ids.has(folderId)) {
        ids.add(folderId);
        folderId = foldersById.get(folderId)?.parentId || null;
      }
      return ids;
    },
    [currentStyleFolderId, foldersById]
  );
  const unsortedFolder = React.useMemo(() => ({ name: locale.noFolderTitle }), []);
  const hasContent = context.state.folders.length || context.state.styles.length;
  return (
    <FontPreviewContext.Provider value={previewContext}>
      <style type="text/css">{fontPreviewRegistry.css}</style>
      {context.state.showTips !== false && context.state.styleSizeTipVisible && (
        <div className="export-font-tip style-size-tip hostBrdBotContrast" role="status">
          <FiInfo size={14} className="export-font-tip-icon" />
          <span className="export-font-tip-text">
            {locale.styleSizeStepTip || "Tip: You can change the font size increment in Settings > Styles > Quick sizes, for example to 0.5 for finer adjustments."}
          </span>
          <button
            type="button"
            className="export-font-tip-close"
            title={locale.close}
            onClick={() => context.dispatch({ type: "hideStyleSizeTip" })}
          >
            <FiX size={14} />
          </button>
        </div>
      )}
      <div className="folders-list" onContextMenu={(e) => openFolderContextMenu(e, null)}>
        {hasContent ? (
          <React.Fragment>
            {unsortedStyles.length > 0 && (
              <FolderItem
                data={unsortedFolder}
                depth={0}
                stylesByFolder={stylesByFolder}
                dispatch={context.dispatch}
                openFolders={context.state.openFolders}
                branchActiveStyleId={
                  currentStyleFolderId === null ? context.state.currentStyleId : null
                }
                currentStylePath={emptyIdSet}
                direction={context.state.direction}
                showQuickStyleSize={context.state.showQuickStyleSize}
                styleSizeStep={context.state.styleSizeStep}
                onOpenStyleContextMenu={openStyleContextMenu}
                onOpenFolderContextMenu={openFolderContextMenu}
              />
            )}
            <FolderTree
              folders={folderTree}
              parentId={null}
              depth={0}
              stylesByFolder={stylesByFolder}
              dispatch={context.dispatch}
              openFolders={context.state.openFolders}
              currentStyleId={context.state.currentStyleId}
              currentStylePath={currentStylePath}
              direction={context.state.direction}
              showQuickStyleSize={context.state.showQuickStyleSize}
              styleSizeStep={context.state.styleSizeStep}
              onOpenStyleContextMenu={openStyleContextMenu}
              onOpenFolderContextMenu={openFolderContextMenu}
            />
          </React.Fragment>
        ) : (
          <div className="styles-empty">
            <span>{locale.addStylesHint}</span>
          </div>
        )}
      </div>
      {styleContextMenu && (
        <div
          className="style-context-menu hostBgdLight hostBrdContrast"
          role="menu"
          style={{
            left: Math.max(4, Math.min(styleContextMenu.x, ((styleContextMenu.doc && styleContextMenu.doc.defaultView) || window).innerWidth - 196)),
            top: Math.max(4, Math.min(styleContextMenu.y, ((styleContextMenu.doc && styleContextMenu.doc.defaultView) || window).innerHeight - (styleContextMenu.type === "style" ? 246 : 146))),
          }}
          onMouseDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          {styleContextMenu.type === "style" && (
            <button type="button" role="menuitem" onClick={copyContextStyle}>
              <FiCopy size={15} />
              <span>{locale.copyStyle}</span>
            </button>
          )}
          <button type="button" role="menuitem" onClick={pasteContextStyle} disabled={!copiedStyle}>
            <FiClipboard size={15} />
            <span>{locale.pasteStyle}</span>
          </button>
          {styleContextMenu.type === "style" && (
            <React.Fragment>
              <button type="button" role="menuitem" data-tour="duplicate-style" onClick={duplicateContextStyle}>
                <FiPlusSquare size={15} />
                <span>{locale.duplicateStyle}</span>
              </button>
            </React.Fragment>
          )}
          <div className="style-context-menu-separator hostBrdTopContrast" />
          <button type="button" role="menuitem" onClick={addContextStyle}>
            <FiPlus size={15} />
            <span>{locale.addStyle}</span>
          </button>
          <button type="button" role="menuitem" onClick={addContextFolder}>
            <FiFolderPlus size={15} />
            <span>{locale.addFolder}</span>
          </button>
          <button type="button" role="menuitem" onClick={importContextStyle}>
            <FiDownload size={15} />
            <span>{locale.importStyle || "Import a style"}</span>
          </button>
          {styleContextMenu.type === "style" && (
            <React.Fragment>
              <div className="style-context-menu-separator hostBrdTopContrast" />
              <button type="button" role="menuitem" className="m-danger" onClick={deleteContextStyle}>
                <FiTrash2 size={15} />
                <span>{locale.delete}</span>
              </button>
            </React.Fragment>
          )}
        </div>
      )}
      {missingFontsImport && (
        <React.Suspense fallback={null}>
          <MissingFontsDialog
            fonts={missingFontsImport.fonts}
            message={missingFontsImport.message}
            onClose={() => setMissingFontsImport(null)}
          />
        </React.Suspense>
      )}
      <div className="style-add hostBrdTopContrast style-btn-list">
        <button className="topcoat-button--large" onClick={() => context.dispatch({ type: "setModal", modal: "editFolder", data: { create: true } })}>
          <FiFolderPlus size={18} /> {locale.addFolder}
        </button>
        <button className="topcoat-button--large" data-tour="add-style" onClick={() => context.dispatch({ type: "setModal", modal: "editStyle", data: { create: true } })}>
          <FiPlus size={18} /> {locale.addStyle}
        </button>
        <DetachButton part="styles" />
      </div>
    </FontPreviewContext.Provider>
  );
});

const styleDragMime = "application/x-typer-style-id";
let currentDraggingStyleId = null;
const folderDragMime = "application/x-typer-folder-id";
let currentDraggingFolder = null;

const hasStyleDragData = (event) => {
  if (currentDraggingStyleId) return true;
  return Array.from(event.dataTransfer?.types || []).includes(styleDragMime);
};

const getDraggedStyleId = (event) => {
  return currentDraggingStyleId || event.dataTransfer.getData(styleDragMime) || event.dataTransfer.getData("text/plain");
};

const getStyleDropLocation = (event) => {
  const rect = event.currentTarget.getBoundingClientRect();
  const list = event.currentTarget.parentElement;
  const listRect = list?.getBoundingClientRect();
  const isGrid = !!listRect && rect.width < listRect.width * 0.75;

  if (!isGrid) {
    const position = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
    return { position, edge: position === "before" ? "top" : "bottom" };
  }

  // In a right-to-left interface the row runs from the right: the left half
  // of a style is the side of the styles that come after it
  const rtl = window.getComputedStyle(list).direction === "rtl";
  const onLeft = event.clientX < rect.left + rect.width / 2;
  const position = onLeft !== rtl ? "before" : "after";
  const sibling = position === "before"
    ? event.currentTarget.previousElementSibling
    : event.currentTarget.nextElementSibling;
  const siblingRect = sibling?.classList.contains("style-item")
    ? sibling.getBoundingClientRect()
    : null;
  const isSameRow = !!siblingRect && Math.abs(siblingRect.top - rect.top) < 2;

  return {
    position,
    edge: isSameRow
      ? (onLeft ? "left" : "right")
      : (position === "before" ? "top" : "bottom"),
  };
};

const FolderTree = React.memo(function FolderTree(props) {
  // One array for every sibling: a new one per item would re-render them all
  const siblingFolderIds = React.useMemo(() => (props.folders || []).map((item) => item.id), [props.folders]);
  if (!props.folders || !props.folders.length) return null;
  return (
    <div
      className={"folders-sortable" + (props.depth > 0 ? " m-nested" : "")}
    >
      {props.folders.map((folder) => (
        <FolderItem
          key={folder.id}
          data={folder}
          depth={props.depth}
          stylesByFolder={props.stylesByFolder}
          dispatch={props.dispatch}
          openFolders={props.openFolders}
          branchActiveStyleId={props.currentStylePath.has(folder.id) ? props.currentStyleId : null}
          currentStylePath={
            props.currentStylePath.has(folder.id) ? props.currentStylePath : emptyIdSet
          }
          direction={props.direction}
          showQuickStyleSize={props.showQuickStyleSize}
          styleSizeStep={props.styleSizeStep}
          siblingFolderIds={siblingFolderIds}
          parentId={props.parentId}
          onOpenStyleContextMenu={props.onOpenStyleContextMenu}
          onOpenFolderContextMenu={props.onOpenFolderContextMenu}
        />
      ))}
    </div>
  );
});
FolderTree.propTypes = {
  folders: PropTypes.array,
  parentId: PropTypes.oneOfType([PropTypes.string, PropTypes.oneOf([null])]),
  depth: PropTypes.number.isRequired,
  stylesByFolder: PropTypes.object.isRequired,
  dispatch: PropTypes.func.isRequired,
  openFolders: PropTypes.array.isRequired,
  currentStyleId: PropTypes.string,
  currentStylePath: PropTypes.object.isRequired,
  direction: PropTypes.string,
  showQuickStyleSize: PropTypes.bool,
  styleSizeStep: PropTypes.oneOfType([PropTypes.number, PropTypes.string]),
  onOpenStyleContextMenu: PropTypes.func.isRequired,
  onOpenFolderContextMenu: PropTypes.func.isRequired,
};

const FolderItem = React.memo(function FolderItem(props) {
  const [dropActive, setDropActive] = React.useState(false);
  const [styleDropTarget, setStyleDropTarget] = React.useState(null);
  const [folderDropEdge, setFolderDropEdge] = React.useState(null);
  const [exportDialogOpen, setExportDialogOpen] = React.useState(false);
  const openFolder = React.useCallback((e) => {
    e.stopPropagation();
    props.dispatch({ type: "setModal", modal: "editFolder", data: props.data });
  }, [props.dispatch, props.data]);

  const handleDragOver = React.useCallback((e) => {
    if (currentDraggingFolder && props.data.id) {
      if (currentDraggingFolder.id === props.data.id || currentDraggingFolder.parentId !== props.parentId) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "move";
      const rect = e.currentTarget.getBoundingClientRect();
      setFolderDropEdge(e.clientY < rect.top + rect.height / 2 ? "before" : "after");
      return;
    }
    if (!hasStyleDragData(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    setDropActive(true);
    setStyleDropTarget(null);
  }, [props.data.id, props.parentId]);

  const handleDragLeave = React.useCallback((e) => {
    if (e.currentTarget.contains(e.relatedTarget)) return;
    setDropActive(false);
    setFolderDropEdge(null);
  }, []);

  const handleStyleDrop = React.useCallback((e) => {
    if (currentDraggingFolder && props.data.id) {
      if (currentDraggingFolder.id === props.data.id || currentDraggingFolder.parentId !== props.parentId) return;
      e.preventDefault();
      e.stopPropagation();
      const order = (props.siblingFolderIds || []).filter((id) => id !== currentDraggingFolder.id);
      const targetIndex = order.indexOf(props.data.id);
      const insertAt = folderDropEdge === "after" ? targetIndex + 1 : targetIndex;
      order.splice(Math.max(0, insertAt), 0, currentDraggingFolder.id);
      setFolderDropEdge(null);
      props.dispatch({ type: "reorderFolders", parentId: props.parentId, order });
      return;
    }
    if (!hasStyleDragData(e)) return;
    e.preventDefault();
    e.stopPropagation();
    setDropActive(false);
    setStyleDropTarget(null);
    const styleId = getDraggedStyleId(e);
    // The dragged item may be unmounted by this move, before its dragend
    currentDraggingStyleId = null;
    if (!styleId) return;
    props.dispatch({ type: "moveStyleToFolder", id: styleId, folderId: props.data.id || null });
  }, [props.dispatch, props.data.id, props.parentId, props.siblingFolderIds, folderDropEdge]);

  const startFolderDrag = React.useCallback((e) => {
    if (!props.data.id) return;
    currentDraggingFolder = { id: props.data.id, parentId: props.parentId || null };
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData(folderDragMime, props.data.id);
    e.stopPropagation();
  }, [props.data.id, props.parentId]);

  const endFolderDrag = React.useCallback(() => {
    currentDraggingFolder = null;
    setFolderDropEdge(null);
  }, []);

  const styles = props.stylesByFolder.get(props.data.id || "__unsorted__") || [];
  const stylesRef = React.useRef(styles);
  stylesRef.current = styles;
  const childFolders = props.data.children || [];

  const getStyleOrder = React.useCallback(
    (draggedStyleId, targetStyleId, position) => {
      const order = stylesRef.current.map((style) => style.id).filter((id) => id !== draggedStyleId);
      const targetIndex = order.indexOf(targetStyleId);
      if (targetIndex === -1) return order.concat(draggedStyleId);
      order.splice(position === "before" ? targetIndex : targetIndex + 1, 0, draggedStyleId);
      return order;
    },
    []
  );

  const handleStyleItemDragOver = React.useCallback((e, targetStyleId) => {
    if (!hasStyleDragData(e)) return;
    const draggedStyleId = getDraggedStyleId(e);
    if (!draggedStyleId) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    setDropActive(true);
    if (draggedStyleId === targetStyleId) {
      setStyleDropTarget(null);
      return;
    }
    const location = getStyleDropLocation(e);
    setStyleDropTarget({ id: targetStyleId, ...location });
  }, []);

  const handleStyleItemDrop = React.useCallback(
    (e, targetStyleId) => {
      if (!hasStyleDragData(e)) return;
      const draggedStyleId = getDraggedStyleId(e);
      // The dragged item may be unmounted by this move, before its dragend
      currentDraggingStyleId = null;
      if (!draggedStyleId) return;
      e.preventDefault();
      e.stopPropagation();
      if (draggedStyleId === targetStyleId) {
        setDropActive(false);
        setStyleDropTarget(null);
        return;
      }
      const { position } = getStyleDropLocation(e);
      setDropActive(false);
      setStyleDropTarget(null);
      props.dispatch({
        type: "moveStyleToFolder",
        id: draggedStyleId,
        folderId: props.data.id || null,
        order: getStyleOrder(draggedStyleId, targetStyleId, position),
      });
    },
    [props.dispatch, getStyleOrder, props.data.id]
  );

  const clearStyleDropTarget = React.useCallback((e) => {
    if (e.relatedTarget && e.currentTarget.contains(e.relatedTarget)) return;
    setStyleDropTarget(null);
  }, []);

  // File dialogs and writes return promises in the UXP plugin
  const exportFolder = React.useCallback(async (withFonts) => {
    setExportDialogOpen(false);
    const ext = withFonts ? "zip" : "json";
    const pathSelect = await window.cep.fs.showSaveDialogEx(false, false, [ext], props.data.name + "." + ext);
    if (!pathSelect?.data) return false;
    const { data: exportedFolder, styles: exportedStyles } = buildFolderExport(props.data, props.stylesByFolder);
    if (withFonts) {
      const result = await exportZipWithFonts({
        zipPath: pathSelect.data,
        jsonFileName: props.data.name + ".json",
        jsonString: JSON.stringify(exportedFolder),
        fontRefs: collectFontRefs(exportedStyles),
      });
      if (!result.ok) {
        nativeAlert(locale.exportFontFilesError || "Could not create the .zip archive.", locale.errorTitle, true);
        return false;
      }
      if (result.missing.length) {
        nativeAlert(
          (locale.exportFontFilesMissing || "These fonts could not be found on this computer and were not added to the archive:") +
            "\n" + result.missing.join("\n"),
          locale.errorTitle,
          true
        );
      }
      return;
    }
    const written = await window.cep.fs.writeFile(pathSelect.data, JSON.stringify(exportedFolder));
    if (!written || written.err) nativeAlert(locale.saveError, locale.errorTitle, true);
  }, [props.data, props.stylesByFolder]);

  const openExportDialog = React.useCallback((e) => {
    e.stopPropagation();
    setExportDialogOpen(true);
  }, []);

  const closeExportDialog = React.useCallback(() => setExportDialogOpen(false), []);

  const duplicateFolder = React.useCallback((e) => {
    e.stopPropagation();
    props.dispatch({ type: "duplicateFolder", id: props.data.id });
  }, [props.dispatch, props.data.id]);

  const addSubfolder = React.useCallback((e) => {
    e.stopPropagation();
    props.dispatch({ type: "setModal", modal: "editFolder", data: { create: true, parentId: props.data.id } });
  }, [props.dispatch, props.data.id]);

  const toggleFolder = React.useCallback(() => {
    props.dispatch({ type: "toggleFolder", id: props.data.id });
  }, [props.dispatch, props.data.id]);

  const isOpen = props.data.id
    ? props.openFolders.includes(props.data.id)
    : props.openFolders.includes("unsorted");
  const hasActive = props.branchActiveStyleId
    ? styles.some((style) => style.id === props.branchActiveStyleId)
    : false;
  return (
    <div
      className={
        "folder-item hostBrdContrast" +
        (isOpen ? " m-open" : "") +
        (props.depth ? " m-nested" : "") +
        (dropActive ? " m-drop-active" : "") +
        (folderDropEdge ? " m-folder-drop-" + folderDropEdge : "")
      }
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleStyleDrop}
      onContextMenu={(e) => props.onOpenFolderContextMenu(e, props.data.id || null)}
    >
      <div
        className="folder-header"
        style={{ paddingLeft: props.depth ? props.depth * 12 + 4 : 4 }}
        onClick={toggleFolder}
        draggable={!!props.data.id}
        onDragStart={startFolderDrag}
        onDragEnd={endFolderDrag}
      >
        <div className="folder-marker">{isOpen ? <FiChevronUp size={18} /> : <FiChevronDown size={18} />}</div>
        <div className="folder-title">
          {hasActive ? <strong>{props.data.name}</strong> : <span>{props.data.name}</span>}
          <em className="folder-styles-count">({styles.length})</em>
        </div>
        <div className="folder-actions">
          {props.data.id ? (
            <>
              <button className="topcoat-icon-button--large--quiet" title={locale.addSubfolder || "Add subfolder"} onClick={addSubfolder}>
                <FiFolderPlus size={14} />
              </button>
              <button className="topcoat-icon-button--large--quiet" title={locale.exportFolder} onClick={openExportDialog}>
                <CiExport size={14} />
              </button>
              <button className="topcoat-icon-button--large--quiet" title={locale.editFolder} onClick={openFolder}>
                <MdEdit size={14} />
              </button>
              <button className="topcoat-icon-button--large--quiet" title={locale.duplicateFolder} onClick={duplicateFolder}>
                <FiCopy size={14} />
              </button>
            </>
          ) : (
            <MdLock size={18} className="folder-locked" />
          )}
        </div>
      </div>
      {exportDialogOpen && (
        <ExportFolderDialog folderName={props.data.name} onChoose={exportFolder} onCancel={closeExportDialog} />
      )}
      {isOpen && (
        <div className="folder-content">
          {!!childFolders.length && props.data.id && (
            <div className="folder-subfolders hostBrdTopContrast">
              <FolderTree
                folders={childFolders}
                parentId={props.data.id}
                depth={props.depth + 1}
                stylesByFolder={props.stylesByFolder}
                dispatch={props.dispatch}
                openFolders={props.openFolders}
                currentStyleId={props.branchActiveStyleId}
                currentStylePath={props.currentStylePath}
                direction={props.direction}
                showQuickStyleSize={props.showQuickStyleSize}
                styleSizeStep={props.styleSizeStep}
                onOpenStyleContextMenu={props.onOpenStyleContextMenu}
                onOpenFolderContextMenu={props.onOpenFolderContextMenu}
              />
            </div>
          )}
          <div className={"folder-styles hostBrdTopContrast" + (childFolders.length && props.data.id ? " m-with-subfolders" : "")}>
            <div className={"styles-list" + (!styles.length ? " m-empty" : "")}>
              {styles.map((style) => (
                <StyleItem
                  key={style.id}
                  active={props.branchActiveStyleId === style.id}
                  dropEdge={styleDropTarget?.id === style.id ? styleDropTarget.edge : null}
                  onDragOverStyle={handleStyleItemDragOver}
                  onDropStyle={handleStyleItemDrop}
                  onDragLeaveStyle={clearStyleDropTarget}
                  style={style}
                  dispatch={props.dispatch}
                  direction={props.direction}
                  showQuickStyleSize={props.showQuickStyleSize}
                  styleSizeStep={props.styleSizeStep}
                  onOpenContextMenu={props.onOpenStyleContextMenu}
                />
              ))}
              {!styles.length && (
                <div className="folder-styles-empty">
                  <span>{locale.noStylesInFolder}</span>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
FolderItem.propTypes = {
  data: PropTypes.object.isRequired,
  depth: PropTypes.number.isRequired,
  stylesByFolder: PropTypes.object.isRequired,
  dispatch: PropTypes.func.isRequired,
  openFolders: PropTypes.array.isRequired,
  branchActiveStyleId: PropTypes.string,
  currentStylePath: PropTypes.object.isRequired,
  direction: PropTypes.string,
  showQuickStyleSize: PropTypes.bool,
  styleSizeStep: PropTypes.oneOfType([PropTypes.number, PropTypes.string]),
  siblingFolderIds: PropTypes.array,
  parentId: PropTypes.oneOfType([PropTypes.string, PropTypes.oneOf([null])]),
  onOpenStyleContextMenu: PropTypes.func.isRequired,
  onOpenFolderContextMenu: PropTypes.func.isRequired,
};

// StyleItem deliberately avoids useContext: subscribing to the global context
// would re-render every style item on every dispatch (each keystroke, each
// line change). Everything it needs arrives through identity-stable props so
// React.memo can actually skip it.
const StyleItem = React.memo(function StyleItem(props) {
  const layerText = props.style.textProps?.layerText || {};
  const textStyle = layerText.textStyleRange?.[0]?.textStyle || {};
  const styleObject = getStyleObject(textStyle);
  const bgColors = getStyleItemColors(props.style.backgroundColor);
  const hasStroke = isStyleStrokeOn(props.style);
  const itemStyle = bgColors || hasStroke
    ? {
        ...(bgColors || {}),
        ...(hasStroke ? { boxShadow: "inset 0 0 0 2px " + rgbToHex(props.style.stroke.color) } : {}),
      }
    : undefined;
  const fontPreviewRegistry = React.useContext(FontPreviewContext);
  const prefixes = props.style.prefixes || [];
  const dispatch = props.dispatch;

  const unit = props.style.textProps?.typeUnit ? props.style.textProps.typeUnit.substr(0, 3) : "px";
  const showQuickStyleSize = props.showQuickStyleSize !== false;
  const sizePresets = normalizeStyleSizePresets(props.style);
  const activeSize = getStyleTextSize(props.style);
  const [quickSizeOverride, setQuickSizeOverride] = React.useState(null);
  const [quickOpen, setQuickOpen] = React.useState(false);
  const quickCloseTimeout = React.useRef(null);
  const quickWrapRef = React.useRef(null);
  const displaySize = quickSizeOverride !== null ? quickSizeOverride : (activeSize || "");
  const sizeStep = Number(props.styleSizeStep) > 0 ? Number(props.styleSizeStep) : 1;

  React.useEffect(() => () => {
    if (quickCloseTimeout.current) clearTimeout(quickCloseTimeout.current);
  }, []);

  // StyleItem now handles its own select/open dispatch instead of receiving closures as props
  const selectStyle = React.useCallback(() => {
    dispatch({ type: "setCurrentStyleId", id: props.style.id });
    dispatch({ type: "showFeatureTip", id: "numpadStyles" });
  }, [dispatch, props.style.id]);

  const openStyle = React.useCallback((e) => {
    e.stopPropagation();
    dispatch({ type: "setModal", modal: "editStyle", data: props.style });
  }, [dispatch, props.style]);

  const insertStyle = React.useCallback((e) => {
    e.stopPropagation();
    const direction = props.direction;
    if (e.ctrlKey) {
      // The host keeps the size, as for a paste with "Keep selected layer size": it knows the
      // size the layer shows and its unit. Copied here as a number, the size was read in the
      // style's unit (points taken for pixels made the text four times smaller on a 300 ppi
      // page) and was the one a layer scaled with Free Transform had before.
      const styleWithActiveSize = deepClone(props.style);
      styleWithActiveSize.autoSizeByPageWidth = false;
      delete styleWithActiveSize.punctuationOnlyScale;
      setActiveLayerText("", styleWithActiveSize, direction, undefined, { preserveActiveTextSize: true });
    } else {
      setActiveLayerText("", props.style, direction);
      dispatch({ type: "showFeatureTip", id: "applyStyleKeepSize" });
    }
  }, [dispatch, props.direction, props.style]);

  const togglePrefixes = React.useCallback((e) => {
    e.stopPropagation();
    dispatch({ type: "toggleStylePrefixes", id: props.style.id });
  }, [dispatch, props.style.id]);

  const selectSizePreset = (size) => (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!props.active) dispatch({ type: "setCurrentStyleId", id: props.style.id });
    dispatch({ type: "setStyleSizePreset", id: props.style.id, size });
  };

  const openQuickSize = () => {
    if (quickCloseTimeout.current) clearTimeout(quickCloseTimeout.current);
    setQuickOpen(true);
  };
  const scheduleCloseQuickSize = () => {
    if (quickCloseTimeout.current) clearTimeout(quickCloseTimeout.current);
    quickCloseTimeout.current = setTimeout(() => {
      setQuickOpen(false);
      // The field only blurs when it had the focus: +/- alone never clear it
      setQuickSizeOverride(null);
    }, 150);
    const active = quickWrapRef.current && quickWrapRef.current.ownerDocument.activeElement;
    if (active && quickWrapRef.current.contains(active)) {
      active.blur();
    }
  };
  const stopQuickEvent = (e) => e.stopPropagation();
  const applyQuickSize = (value) => {
    const size = parseStyleSize(value);
    if (size === null) return;
    dispatch({ type: "updateActiveStyleSizePreset", id: props.style.id, size });
  };
  const changeQuickSize = (e) => {
    stopQuickEvent(e);
    const value = sanitizeStyleSizeInput(e.target.value);
    setQuickSizeOverride(value);
    if (value !== "") applyQuickSize(value);
  };
  const nudgeQuickSize = (delta) => (e) => {
    stopQuickEvent(e);
    const nextValue = stepStyleSize(quickSizeOverride || activeSize, delta, sizeStep);
    setQuickSizeOverride(nextValue);
    applyQuickSize(nextValue);
  };
  const keyDownQuickSize = (e) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    nudgeQuickSize(e.key === "ArrowUp" ? 1 : -1)(e);
  };
  const startDrag = React.useCallback((e) => {
    currentDraggingStyleId = props.style.id;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData(styleDragMime, props.style.id);
    e.dataTransfer.setData("text/plain", props.style.id);
    const doc = e.currentTarget.ownerDocument || document;
    const preview = doc.createElement("div");
    preview.className = "style-drag-preview";
    if (bgColors) {
      preview.style.background = bgColors.backgroundColor;
      preview.style.color = bgColors.color;
    }
    const color = doc.createElement("span");
    color.className = "style-drag-preview-color";
    color.style.background = rgbToHex(textStyle.color);
    const name = doc.createElement("span");
    name.textContent = props.style.name;
    preview.appendChild(color);
    preview.appendChild(name);
    doc.body.appendChild(preview);
    e.dataTransfer.setDragImage(preview, 12, 14);
    window.setTimeout(() => {
      if (preview.parentNode) preview.parentNode.removeChild(preview);
    }, 0);
  }, [props.style.id, props.style.name, textStyle.color, bgColors]);

  const endDrag = React.useCallback(() => {
    currentDraggingStyleId = null;
  }, []);

  const dragOverStyle = React.useCallback(
    (e) => {
      props.onDragOverStyle(e, props.style.id);
    },
    [props.onDragOverStyle, props.style.id]
  );

  const dropStyle = React.useCallback(
    (e) => {
      props.onDropStyle(e, props.style.id);
    },
    [props.onDropStyle, props.style.id]
  );

  return (
    <div
      id={props.style.id}
      style={itemStyle}
      className={
        "style-item" +
        (bgColors ? " m-has-bg" : " hostBgdLight") +
        (props.active ? " m-current" : "") +
        (props.style.prefixesDisabled ? " m-disabled" : "") +
        (props.dropEdge ? " m-drop-" + props.dropEdge : "")
      }
      draggable
      onDragStart={startDrag}
      onDragEnd={endDrag}
      onDragOver={dragOverStyle}
      onDragLeave={props.onDragLeaveStyle}
      onDrop={dropStyle}
      onClick={selectStyle}
      onContextMenu={(e) => props.onOpenContextMenu(e, props.style)}
    >
      {props.dropEdge && <span className={"style-drop-indicator m-" + props.dropEdge} aria-hidden="true" />}
      <div className="style-marker">
        <div className="style-color" style={{ background: rgbToHex(textStyle.color) }} title={locale.styleTextColor + ": " + rgbToHex(textStyle.color)}></div>
        {!!prefixes.length && (
          <div className="style-prefix-color" title={locale.stylePrefixColor + ": " + (props.style.prefixColor || config.defaultPrefixColor)}>
            <div style={{ background: props.style.prefixColor || config.defaultPrefixColor }}></div>
          </div>
        )}
        {!!prefixes.length && (
          <div className="style-prefix-toggle" onClick={togglePrefixes} title={props.style.prefixesDisabled ? locale.enableStylePrefixes : locale.disableStylePrefixes}>
            {props.style.prefixesDisabled ? <FiEyeOff size={10} /> : <FiEye size={10} />}
          </div>
        )}
      </div>
      <div className="style-name" style={styleObject}>
        <FontSample
          family={getFontPreviewFamily(textStyle, fontPreviewRegistry)}
          size={fontPreviewRegistry.previews.styles}
          normalize={fontPreviewRegistry.previews.normalize}
        >
          {props.style.name}
        </FontSample>
      </div>
      <div className="style-actions">
        {showQuickStyleSize && sizePresets.length > 0 && (
          <div className="style-size-presets" aria-label={locale.editStyleSizePresetsLabel || "Text size presets"}>
            {sizePresets.map((size) => (
              <button
                type="button"
                key={size}
                className={"style-size-preset" + (size === activeSize ? " m-active" : "")}
                title={`${locale.editStyleActivateSizePreset || "Use this size preset"}: ${size}${unit}`}
                onClick={selectSizePreset(size)}
                onMouseDown={(e) => e.stopPropagation()}
              >
                {size}<span>{unit}</span>
              </button>
            ))}
          </div>
        )}
        {showQuickStyleSize ? (
          <div
            className={"style-quick-size-wrap" + (quickOpen ? " m-open" : "")}
            ref={quickWrapRef}
            onMouseEnter={openQuickSize}
            onMouseLeave={scheduleCloseQuickSize}
            onFocus={openQuickSize}
            onBlur={scheduleCloseQuickSize}
            onMouseDown={stopQuickEvent}
            onClick={stopQuickEvent}
          >
            <button className={"topcoat-icon-button--large--quiet" + (props.active ? " m-cta" : "")} data-tour="edit-style" title={locale.editStyle} onClick={openStyle}>
              <MdEdit size={16} />
            </button>
            <div className="style-quick-size hostBrdContrast" title={locale.editStyleFontSize || "Font size"}>
              <button type="button" className="style-quick-size-btn" title={locale.shortcut_decrease || "Decrease text size"} onClick={nudgeQuickSize(-1)}>
                <FiMinus size={12} />
              </button>
              <input
                type="text"
                inputMode="decimal"
                value={displaySize}
                onChange={changeQuickSize}
                onKeyDown={keyDownQuickSize}
                onBlur={() => setQuickSizeOverride(null)}
                className="style-quick-size-input"
              />
              <button type="button" className="style-quick-size-btn" title={locale.shortcut_increase || "Increase text size"} onClick={nudgeQuickSize(1)}>
                <FiPlus size={12} />
              </button>
            </div>
          </div>
        ) : (
          <button className={"topcoat-icon-button--large--quiet" + (props.active ? " m-cta" : "")} data-tour="edit-style" title={locale.editStyle} onClick={openStyle}>
            <MdEdit size={16} />
          </button>
        )}
        <button className={"topcoat-icon-button--large--quiet" + (props.active ? " m-cta" : "")} data-tour="apply-style" title={locale.insertStyle} onClick={insertStyle}>
          <FiArrowRightCircle size={16} />
        </button>
      </div>
    </div>
  );
});
StyleItem.propTypes = {
  style: PropTypes.object.isRequired,
  active: PropTypes.bool,
  dropEdge: PropTypes.oneOf(["top", "right", "bottom", "left"]),
  onDragOverStyle: PropTypes.func.isRequired,
  onDropStyle: PropTypes.func.isRequired,
  onDragLeaveStyle: PropTypes.func.isRequired,
  dispatch: PropTypes.func.isRequired,
  direction: PropTypes.string,
  showQuickStyleSize: PropTypes.bool,
  styleSizeStep: PropTypes.oneOfType([PropTypes.number, PropTypes.string]),
  onOpenContextMenu: PropTypes.func.isRequired,
};

export default StylesBlock;
