// Edits TypeR makes in the script field (the formatted paste, bold, italic).
// A value set from code is unknown to the field's own undo history: the next
// Ctrl+Z went back over it to an older state of the field and erased the
// pasted script. Typed through the browser's editing command, the edit is a
// step of that history like any other, and the field reports it as a change.

// The part of the text that changes between two versions of it
export const changedRange = (before, after) => {
  const limit = Math.min(before.length, after.length);
  let start = 0;
  while (start < limit && before.charCodeAt(start) === after.charCodeAt(start)) start++;
  let tail = 0;
  while (tail < limit - start && before.charCodeAt(before.length - 1 - tail) === after.charCodeAt(after.length - 1 - tail)) tail++;
  return { start, end: before.length - tail, text: after.slice(start, after.length - tail) };
};

// True when the field took the edit itself (and has reported its new value);
// false where it cannot (no editing command, a field without the focus): the
// caller then sets the text as before.
export const replaceUndoable = (textArea, start, end, text, doc = typeof document !== "undefined" ? document : null) => {
  if (!textArea || !doc || typeof doc.execCommand !== "function") return false;
  if (doc.activeElement !== textArea) return false;
  const before = String(textArea.value);
  try {
    textArea.setSelectionRange(start, end);
    // Nothing to insert: the command that deletes the selection
    const done = text ? doc.execCommand("insertText", false, text) : (start === end || doc.execCommand("delete", false, null));
    if (!done) return false;
  } catch (error) {
    return false;
  }
  return String(textArea.value) === before.slice(0, start) + text + before.slice(end);
};
