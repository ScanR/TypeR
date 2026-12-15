import "./tabBar.scss";

import React from "react";
import { DetachButton } from "../../panelParts";
import { FiPlus, FiX, FiAlertTriangle, FiXCircle, FiSearch } from "react-icons/fi";

import { locale } from "../../utils";
import { useContext } from "../../context";
import { findHint, findShortcutKeys, requestScriptFind } from "../../scriptFind";

const tabDragMime = "application/x-typer-tab";

// The gap under the cursor, in the order of the tabs: the strip runs from
// right to left in Arabic
const getTabDropSlot = (list, clientX) => {
  const rtl = document.documentElement.getAttribute("dir") === "rtl";
  const tabNodes = list.querySelectorAll(".tab-bar-tab");
  for (let i = 0; i < tabNodes.length; i++) {
    const rect = tabNodes[i].getBoundingClientRect();
    const middle = rect.left + rect.width / 2;
    if (rtl ? clientX > middle : clientX < middle) return i;
  }
  return tabNodes.length;
};

const TabBar = React.memo(function TabBar() {
  const context = useContext((state) => ({
    tabs: state.tabs,
    currentTabId: state.currentTabId,
  }));
  const tabs = context.state.tabs || [];
  const currentTabId = context.state.currentTabId;
  const [editingId, setEditingId] = React.useState(null);
  const [editingName, setEditingName] = React.useState("");
  const inputRef = React.useRef(null);
  // The input can blur while it unmounts after Enter/Escape; this ref makes
  // sure a cancelled rename is not saved and a committed one is sent once.
  const renameClosedRef = React.useRef(false);

  React.useEffect(() => {
    if (editingId && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editingId]);

  const startRename = (tab) => {
    renameClosedRef.current = false;
    setEditingId(tab.id);
    setEditingName(tab.name);
  };

  const commitRename = () => {
    if (renameClosedRef.current) return;
    renameClosedRef.current = true;
    if (editingId) {
      context.dispatch({ type: "renameTab", id: editingId, name: editingName });
    }
    setEditingId(null);
  };

  const handleRenameKeyDown = (e) => {
    if (e.key === "Enter") commitRename();
    else if (e.key === "Escape") {
      renameClosedRef.current = true;
      setEditingId(null);
    }
  };

  const selectTab = (tab) => {
    if (tab.id !== currentTabId) {
      context.dispatch({ type: "switchTab", id: tab.id });
    }
  };

  // What a confirmation is waiting for: { action, title, text, button }
  const [closing, setClosing] = React.useState(null);

  const hasContent = (tab) => Boolean((tab.text || "").trim() || (tab.images || []).length);

  // A tab with a script asks first; empty ones just go
  const closeTab = (e, tab) => {
    if (e) e.stopPropagation();
    const action = { type: "deleteTab", id: tab.id };
    if (!hasContent(tab)) {
      context.dispatch(action);
      return;
    }
    setClosing({
      action,
      title: (locale.tabCloseConfirmTitle || 'Close "{name}"?').replace("{name}", tab.name),
      text: locale.tabCloseConfirm || "Its text and PSD sync will be lost.",
      button: locale.tabClose || "Close tab",
    });
  };

  // Close Other Tabs (keep: a tab) or Close All Tabs (keep: null), asked once for all
  const closeTabs = (keep) => {
    const action = { type: "closeTabs", keepId: keep ? keep.id : null };
    if (!tabs.some((tab) => tab !== keep && hasContent(tab))) {
      context.dispatch(action);
      return;
    }
    setClosing({
      action,
      title: keep ? locale.tabCloseOthersConfirmTitle || "Close the other tabs?" : locale.tabCloseAllConfirmTitle || "Close all tabs?",
      text: locale.tabCloseAllConfirm || "Their text and PSD sync will be lost.",
      button: keep ? locale.tabCloseOthers || "Close Other Tabs" : locale.tabCloseAll || "Close All Tabs",
    });
  };

  const confirmClose = () => {
    if (closing) context.dispatch(closing.action);
    setClosing(null);
  };

  // Right-click: on a tab, or on the strip around them; { tab, x, y, doc }
  const [menu, setMenu] = React.useState(null);
  const closeMenu = React.useCallback(() => setMenu(null), []);
  const openMenu = (e, tab) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ tab, x: e.clientX, y: e.clientY, doc: e.currentTarget.ownerDocument });
  };
  React.useEffect(() => {
    if (!menu) return undefined;
    const closeOnEscape = (e) => {
      if (e.key === "Escape") closeMenu();
    };
    // The script can be shown in a window of its own (panelParts.js)
    const doc = menu.doc || document;
    const view = doc.defaultView || window;
    doc.addEventListener("mousedown", closeMenu);
    doc.addEventListener("keydown", closeOnEscape);
    view.addEventListener("blur", closeMenu);
    view.addEventListener("resize", closeMenu);
    return () => {
      doc.removeEventListener("mousedown", closeMenu);
      doc.removeEventListener("keydown", closeOnEscape);
      view.removeEventListener("blur", closeMenu);
      view.removeEventListener("resize", closeMenu);
    };
  }, [menu, closeMenu]);
  const menuAction = (run) => () => {
    setMenu(null);
    run();
  };

  const [draggingId, setDraggingId] = React.useState(null);
  const [dropSlot, setDropSlot] = React.useState(null);

  const startTabDrag = (e, tab) => {
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData(tabDragMime, tab.id);
    setDraggingId(tab.id);
  };

  const endTabDrag = () => {
    setDraggingId(null);
    setDropSlot(null);
  };

  const dragOverTabs = (e) => {
    if (!draggingId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const slot = getTabDropSlot(e.currentTarget, e.clientX);
    const from = tabs.findIndex((tab) => tab.id === draggingId);
    // The two gaps around the dragged tab would leave it in place
    setDropSlot(slot === from || slot === from + 1 ? null : slot);
  };

  const dragLeaveTabs = (e) => {
    // WebKit leaves relatedTarget empty, so only the position tells a real
    // exit from a move onto the next tab
    const rect = e.currentTarget.getBoundingClientRect();
    if (e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom) return;
    setDropSlot(null);
  };

  const dropTab = (e) => {
    if (!draggingId) return;
    e.preventDefault();
    context.dispatch({ type: "moveTab", id: draggingId, slot: getTabDropSlot(e.currentTarget, e.clientX) });
    endTabDrag();
  };

  const addTab = () => {
    context.dispatch({ type: "addTab" });
    context.dispatch({ type: "showFeatureTip", id: "renameTab" });
  };


  return (
    <div className="tab-bar hostBgdDark">
      <div className="tab-bar-list" onDragOver={dragOverTabs} onDragLeave={dragLeaveTabs} onDrop={dropTab} onContextMenu={(e) => openMenu(e, null)}>
        {tabs.map((tab, index) => (
          <div
            key={tab.id}
            className={
              "tab-bar-tab" +
              (tab.id === currentTabId ? " m-active hostBgdLight" : "") +
              (tab.id === draggingId ? " m-dragging" : "") +
              (dropSlot === index ? " m-drop-before" : "") +
              (dropSlot === tabs.length && index === tabs.length - 1 ? " m-drop-after" : "")
            }
            data-tour-tab={tab.id}
            draggable={tabs.length > 1 && editingId !== tab.id}
            onDragStart={(e) => startTabDrag(e, tab)}
            onDragEnd={endTabDrag}
            onClick={() => selectTab(tab)}
            onDoubleClick={() => startRename(tab)}
            onContextMenu={(e) => openMenu(e, tab)}
            // Long names are truncated in narrow tabs: the tooltip shows the full name above the hint.
            title={[tab.name, locale.tabRenameHint || "Double-click to rename, drag to reorder", locale.tabMenuHint || "Right-click to close the other tabs or all of them"].filter(Boolean).join("\n")}
          >
            {(tab.images || []).length ? (
              <span className="tab-bar-sync-dot" title={locale.tabSynced || "PSDs are synced to this tab"} />
            ) : null}
            {editingId === tab.id ? (
              <input
                ref={inputRef}
                className="tab-bar-rename-input"
                value={editingName}
                onChange={(e) => setEditingName(e.target.value)}
                onBlur={commitRename}
                onKeyDown={handleRenameKeyDown}
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
              />
            ) : (
              <span className="tab-bar-name">{tab.name}</span>
            )}
            {(tabs.length > 1 || hasContent(tab)) && (
              <span className="tab-bar-close" title={locale.tabClose || "Close tab"} onClick={(e) => closeTab(e, tab)}>
                <FiX size={11} />
              </span>
            )}
          </div>
        ))}
        <button type="button" className="tab-bar-add" title={locale.tabAdd || "New tab"} onClick={addTab}>
          <FiPlus size={12} />
        </button>
        <button
          type="button"
          className="tab-bar-find"
          title={findHint(locale.scriptFind || "Find in the script", findShortcutKeys())}
          aria-label={locale.scriptFind || "Find in the script"}
          onClick={requestScriptFind}
        >
          <FiSearch size={12} />
        </button>
        <DetachButton part="text" />
      </div>
      {menu && (
        <div
          className="style-context-menu hostBgdLight hostBrdContrast"
          role="menu"
          style={{
            left: Math.max(4, Math.min(menu.x, ((menu.doc && menu.doc.defaultView) || window).innerWidth - 196)),
            top: Math.max(4, Math.min(menu.y, ((menu.doc && menu.doc.defaultView) || window).innerHeight - (menu.tab ? 112 : 46))),
          }}
          onMouseDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          {menu.tab && (
            <React.Fragment>
              <button type="button" role="menuitem" onClick={menuAction(() => closeTab(null, menu.tab))}>
                <FiX size={15} />
                <span>{locale.tabClose || "Close tab"}</span>
              </button>
              <button type="button" role="menuitem" disabled={tabs.length < 2} onClick={menuAction(() => closeTabs(menu.tab))}>
                <FiXCircle size={15} />
                <span>{locale.tabCloseOthers || "Close Other Tabs"}</span>
              </button>
            </React.Fragment>
          )}
          <button type="button" role="menuitem" className="m-danger" onClick={menuAction(() => closeTabs(null))}>
            <FiXCircle size={15} />
            <span>{locale.tabCloseAll || "Close All Tabs"}</span>
          </button>
        </div>
      )}
      {closing && (
        <div className="settings-confirm-overlay" onClick={() => setClosing(null)}>
          <div className="settings-confirm-dialog hostBgdLight" onClick={(e) => e.stopPropagation()}>
            <div className="settings-confirm-icon">
              <FiAlertTriangle size={26} />
            </div>
            <div className="settings-confirm-title">
              {closing.title}
            </div>
            <div className="settings-confirm-text">
              {closing.text}
            </div>
            <div className="settings-confirm-actions">
              <button type="button" className="topcoat-button--large" onClick={() => setClosing(null)}>
                {locale.cancel || "Cancel"}
              </button>
              <button type="button" className="topcoat-button--large--cta settings-confirm-danger" onClick={confirmClose}>
                {closing.button}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

export default TabBar;
