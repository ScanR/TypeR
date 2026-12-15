// Reported: Ctrl+Z in the panel erased the translation pasted in the script.
// A formatted paste (from a document: bold and italic become markdown) and
// the bold and italic buttons set the field's value from code, which its undo
// history knows nothing about: Ctrl+Z then went back to an older state of the
// field. They are now typed through the browser's editing command, one undo
// step each. The field below keeps an undo history the way a browser does.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const load = require("./helpers/loadAppModule")();
const { changedRange, replaceUndoable } = load("app_src/textAreaEdit.js");
const { formatMarkdownSelection } = load("app_src/markdownFormatting.js");

const makeField = (value, { commands = true } = {}) => {
  const field = { value, selectionStart: 0, selectionEnd: 0, changes: [], history: [] };
  field.setSelectionRange = (start, end) => { field.selectionStart = start; field.selectionEnd = end; };
  const edit = (text) => {
    field.history.push(field.value);
    field.value = field.value.slice(0, field.selectionStart) + text + field.value.slice(field.selectionEnd);
    field.selectionStart = field.selectionEnd = field.selectionStart + text.length;
    field.changes.push(field.value);
    return true;
  };
  const doc = { activeElement: field };
  if (commands) {
    doc.execCommand = (name, ui, text) => {
      if (name === "insertText") return edit(text);
      if (name === "delete") return edit("");
      if (name === "undo") { if (!field.history.length) return false; field.value = field.history.pop(); field.changes.push(field.value); return true; }
      return false;
    };
  }
  return { field, doc };
};

// A formatted paste over a script the user typed: one undo step
{
  const { field, doc } = makeField("");
  field.setSelectionRange(0, 0);
  doc.execCommand("insertText", false, "Old script");
  assert.strictEqual(replaceUndoable(field, 0, field.value.length, "New **translation**\nline 2", doc), true);
  assert.strictEqual(field.value, "New **translation**\nline 2");
  assert.strictEqual(field.changes[field.changes.length - 1], field.value, "the field reports the paste as a change");
  doc.execCommand("undo");
  assert.strictEqual(field.value, "Old script", "Ctrl+Z undoes the paste only");
  doc.execCommand("undo");
  assert.strictEqual(field.value, "");
}
// Pasted at the caret, in the middle of the text
{
  const { field, doc } = makeField("one  three");
  assert.strictEqual(replaceUndoable(field, 4, 4, "two", doc), true);
  assert.strictEqual(field.value, "one two three");
  assert.strictEqual(field.selectionStart, 7);
}
// Bold and italic: only what changes is typed, one undo step
{
  const text = "Hello big world\nline 2";
  const { field, doc } = makeField(text);
  const result = formatMarkdownSelection(text, 6, 9, "bold");
  const edit = changedRange(text, result.text);
  assert.deepStrictEqual(edit, { start: 6, end: 9, text: "**big**" });
  assert.strictEqual(replaceUndoable(field, edit.start, edit.end, edit.text, doc), true);
  assert.strictEqual(field.value, result.text);
  // Taken off again: a deletion on each side, typed as one replacement
  const back = formatMarkdownSelection(result.text, result.selectionStart, result.selectionEnd, "bold");
  const undoEdit = changedRange(result.text, back.text);
  assert.strictEqual(replaceUndoable(field, undoEdit.start, undoEdit.end, undoEdit.text, doc), true);
  assert.strictEqual(field.value, back.text);
  assert.strictEqual(back.text, text);
  doc.execCommand("undo");
  assert.strictEqual(field.value, result.text);
}
assert.deepStrictEqual(changedRange("abc", "abc"), { start: 3, end: 3, text: "" });
assert.deepStrictEqual(changedRange("aaa", "aa"), { start: 2, end: 3, text: "" });
assert.deepStrictEqual(changedRange("aa", "aaa"), { start: 2, end: 2, text: "a" });
assert.deepStrictEqual(changedRange("", "abc"), { start: 0, end: 0, text: "abc" });
assert.deepStrictEqual(changedRange("abc", ""), { start: 0, end: 3, text: "" });
{
  const { field, doc } = makeField("abcdef");
  assert.strictEqual(replaceUndoable(field, 2, 4, "", doc), true, "a deletion");
  assert.strictEqual(field.value, "abef");
  assert.strictEqual(replaceUndoable(field, 1, 1, "", doc), true, "nothing to do");
  assert.strictEqual(field.value, "abef");
}

// Where the field cannot take the edit, the caller sets the text as before
{
  const { field, doc } = makeField("abc", { commands: false });
  assert.strictEqual(replaceUndoable(field, 0, 3, "x", doc), false, "no editing command (the panel without a WebView)");
  assert.strictEqual(field.value, "abc");
  const focusedElsewhere = makeField("abc");
  focusedElsewhere.doc.activeElement = {};
  assert.strictEqual(replaceUndoable(focusedElsewhere.field, 0, 3, "x", focusedElsewhere.doc), false, "the field has not the focus");
  const refused = makeField("abc");
  refused.doc.execCommand = () => false;
  assert.strictEqual(replaceUndoable(refused.field, 0, 3, "x", refused.doc), false, "a command the browser refuses");
  const silent = makeField("abc");
  silent.doc.execCommand = () => true;
  assert.strictEqual(replaceUndoable(silent.field, 0, 3, "x", silent.doc), false, "a command that changed nothing");
  const throwing = makeField("abc");
  throwing.doc.execCommand = () => { throw new Error("not supported"); };
  assert.strictEqual(replaceUndoable(throwing.field, 0, 3, "x", throwing.doc), false);
  assert.strictEqual(replaceUndoable(null, 0, 0, "x", makeField("").doc), false);
}

// Reported: a script copied from a document viewer was cut in the script
// field. An HTML copy that lacks a part of the plain text is not used: the
// field pastes the plain text itself, whole.
{
  const { markdownKeepsPlainText } = load("app_src/markdownFormatting.js");
  const plain = "## Página 1\n()Ei, é o Uyun!\nCom um amigo.\nNossa, com essa cara ele devia ser muito mais famoso.";
  assert.strictEqual(markdownKeepsPlainText("## Página 1\n()Ei, é o **Uyun**!\nCom um amigo.\nNossa, com essa cara ele devia ser muito mais famoso.", plain), true, "formatting adds marks only");
  assert.strictEqual(markdownKeepsPlainText("## Página 1\n\n()Ei, é o Uyun!\n\nCom um amigo.\n\nNossa, com essa cara ele devia ser muito mais famoso.", plain), true, "paragraph spacing differs");
  assert.strictEqual(markdownKeepsPlainText("## Página 1\n()Ei, é o Uyun!\nCom um amigo.\nNossa, com essa cara e", plain), false, "a cut HTML copy");
  assert.strictEqual(markdownKeepsPlainText("", plain), false);
  assert.strictEqual(markdownKeepsPlainText("**x**", ""), true, "no plain text to compare with");
  assert(/if \(!markdownKeepsPlainText\(markdown, plainText\)\) return;\s*event\.preventDefault\(\);/.test(fs.readFileSync(path.join(__dirname, "..", "app_src/components/textBlock/textBlock.jsx"), "utf8")),
    "decided before the native paste is prevented");
}

// The script field goes through it for the formatted paste and the buttons
const textBlock = fs.readFileSync(path.join(__dirname, "..", "app_src/components/textBlock/textBlock.jsx"), "utf8");
assert(/if \(replaceUndoable\(textArea, start, end, markdown\)\) return;\s*const nextText = /.test(textBlock), "the formatted paste");
assert(/if \(!replaceUndoable\(textArea, edit\.start, edit\.end, edit\.text\)\) context\.dispatch\(\{ type: "setText", text: result\.text \}\);/.test(textBlock), "bold and italic");

console.log("Script field undo tests passed");
