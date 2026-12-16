// Find in the script (Ctrl+F): what the find bar matches, how it counts and
// moves between matches, and which keys open it (app_src/scriptFind.js).
const assert = require("assert");
const load = require("./helpers/loadAppModule")();

const find = load("app_src/scriptFind.js");
const {
  foldText, indexScriptLines, findScriptMatches, matchIndexFrom, stepMatchIndex, formatMatchCount,
  textPlace, isFindShortcut, findFieldAction, isInScript, isScriptFindKey, pasteLineAt, scrollTopToReveal,
  requestScriptFind, onScriptFindRequest, EMPTY_FIND,
} = find;

const linesOf = (text) => text.split("\n").map((rawText, rawIndex) => ({ rawText, rawIndex, ignore: /^(Page \d+|\/\/)/.test(rawText) }));
const search = (text, query) => {
  const lines = linesOf(text);
  return findScriptMatches(indexScriptLines(lines), query);
};
// The raw text each match covers
const found = (text, query) => {
  const raw = text.split("\n");
  return search(text, query).list.map((match) => raw[match.line].slice(match.start, match.end));
};

// Case and accents are ignored, in the query as in the script
assert.strictEqual(foldText("Éléphant ÇA Où").text, "elephant ca ou");
assert.deepStrictEqual(found("Un éléphant\nUN ELEPHANT\nelephant", "ÉLÉPHANT"), ["éléphant", "ELEPHANT", "elephant"]);
assert.deepStrictEqual(found("Ça va ? Ça VA.", "ca va"), ["Ça va", "Ça VA"]);
assert.deepStrictEqual(found("Noël, naïve, où, maïs", "noel"), ["Noël"]);
assert.deepStrictEqual(found("Việt Nam", "viet"), ["Việt"], "Vietnamese marks are dropped too");
assert.deepStrictEqual(found("Ἀθῆναι", "αθηναι"), ["Ἀθῆναι"], "Greek accents and breathings");

// The forms a script writes either way
assert.deepStrictEqual(found("L’homme et l'homme", "l'homme"), ["L’homme", "l'homme"], "curly apostrophe");
assert.deepStrictEqual(found("« Quoi ! » Quoi ! Quoi !", "quoi !"), ["Quoi !", "Quoi !", "Quoi !"], "no-break spaces");
assert.deepStrictEqual(found("Une Œuvre, une oeuvre", "oeuvre"), ["Œuvre", "oeuvre"], "œ ligature");
assert.deepStrictEqual(found("Une Œuvre", "œu"), ["Œu"], "the ligature in the query too");
assert.deepStrictEqual(found("Attends… Attends...", "attends..."), ["Attends…", "Attends..."], "ellipsis");
assert.deepStrictEqual(found("Ｈｅｌｌｏ hello", "hello"), ["Ｈｅｌｌｏ", "hello"], "full-width letters");
assert.deepStrictEqual(found("Straße STRASSE", "strasse"), ["Straße", "STRASSE"]);
assert.deepStrictEqual(found("Peut‑être — non – oui", "peut-etre"), ["Peut‑être"], "non-breaking hyphen");
assert.deepStrictEqual(found("inter­national", "international"), ["inter­national"], "a soft hyphen is skipped");

// A mark written after its letter stays with the letter's match
const decomposed = "Café cafe";
assert.deepStrictEqual(found(decomposed, "café"), ["Café", "cafe"]);
assert.deepStrictEqual(found("été", "ete"), ["été"]);

// Letters a mark makes letters of their own are found as written, case apart
assert.deepStrictEqual(found("Йод и иод", "йод"), ["Йод"], "й is not и");
assert.deepStrictEqual(found("ЁЖ ёж", "ёж"), ["ЁЖ", "ёж"]);
assert.deepStrictEqual(found("がか が", "が"), ["が", "が"], "kana keep their voicing mark");
assert.deepStrictEqual(found("한국어 한글", "한"), ["한", "한"], "Hangul syllables stay whole");
assert.deepStrictEqual(found("하늘 한", "하"), ["하"], "a syllable does not match the start of another");

// Characters outside the Basic Multilingual Plane keep their two code units
assert.deepStrictEqual(found("😀 Été 😀 été", "été"), ["Été", "été"]);
assert.deepStrictEqual(found("😀😀", "😀"), ["😀", "😀"]);
assert.deepStrictEqual(found("😀œ œa\u0301b \u200bhello\u200b", "😀oe"), ["😀œ"]);
assert.deepStrictEqual(found("😀œ œa\u0301b \u200bhello\u200b", "oeab"), ["œa\u0301b"]);
assert.deepStrictEqual(found("😀œ œa\u0301b \u200bhello\u200b", "hello"), ["hello\u200b"]);
assert.deepStrictEqual(found("A😀\u0301 x", "a😀"), ["A😀\u0301"]);

// Counting: every match, several per line, never overlapping, page markers and notes included
{
  const text = "Page 1\nla la la\n// note: la\nNothing\nLA";
  const result = search(text, "la");
  assert.strictEqual(result.list.length, 5);
  assert.deepStrictEqual(result.list.map((match) => match.line), [1, 1, 1, 2, 4]);
  assert.deepStrictEqual(result.byLine[1].map((range) => [range.start, range.end, range.order]), [[0, 2, 0], [3, 5, 1], [6, 8, 2]]);
  assert.deepStrictEqual(Object.keys(result.byLine), ["1", "2", "4"]);
  assert.strictEqual(search("aaaa", "aa").list.length, 2, "matches do not overlap");
  assert.strictEqual(search("abc", "").list.length, 0);
  assert.strictEqual(search("abc", ""), EMPTY_FIND, "an empty query finds nothing");
  assert.strictEqual(search("abc", "​"), EMPTY_FIND, "nor one that folds into nothing");
  assert.strictEqual(search("abc", "abcd").list.length, 0);
}

// Each line is folded once: unchanged lines keep their entry, so an edit folds one line
{
  const first = indexScriptLines(linesOf("Été\nHiver\nAutomne"));
  const second = indexScriptLines(linesOf("Été\nHiver!\nAutomne"));
  assert.strictEqual(second[0], first[0]);
  assert.strictEqual(second[2], first[2]);
  assert.notStrictEqual(second[1], first[1]);
  assert.strictEqual(second[1].text, "hiver!");
  // Same-length folds need no map back to the text
  assert.strictEqual(first[0].starts, null);
  assert.ok(foldText("Œ").starts, "a ligature does");

  // Unchanged lines keep their match arrays across a one-line edit so rows skip re-rendering
  const baseLines = linesOf("Attends 1\nRien ici\nAttends 2\nAttends 3");
  const baseEntries = indexScriptLines(baseLines);
  const res1 = findScriptMatches(baseEntries, "attends");
  const equiv = findScriptMatches(baseEntries, "ATTENDS");
  assert.strictEqual(equiv.byLine, res1.byLine, "equivalent folded query reuses byLine");
  assert.strictEqual(equiv.list, res1.list, "equivalent folded query reuses list");

  const editedSame = baseLines.slice();
  editedSame[1] = { rawText: "Toujours rien", rawIndex: 1, ignore: false };
  const res2 = findScriptMatches(indexScriptLines(editedSame), "attends");
  assert.strictEqual(res2.byLine[0], res1.byLine[0], "line before edit keeps match array");
  assert.strictEqual(res2.byLine[2], res1.byLine[2], "line after edit keeps match array when count unchanged");
  assert.strictEqual(res2.byLine[3], res1.byLine[3]);

  const editedDelta = baseLines.slice();
  editedDelta[1] = { rawText: "Attends ajouté", rawIndex: 1, ignore: false };
  const res3 = findScriptMatches(indexScriptLines(editedDelta), "attends");
  assert.strictEqual(res3.list.length, 4);
  assert.strictEqual(res3.byLine[0], res2.byLine[0], "line before added match keeps match array");
  assert.strictEqual(res3.byLine[1][0].order, 1);
  assert.strictEqual(res3.byLine[2][0].order, 2);
  assert.strictEqual(res3.byLine[3][0].order, 3);
}

// The current match: the first at or after a place of the script, around its end
{
  const { list } = search("x\nfoo foo\nx\nfoo", "foo");
  assert.strictEqual(matchIndexFrom(list, null), 0);
  assert.strictEqual(matchIndexFrom(list, { line: 0, start: 0 }), 0);
  assert.strictEqual(matchIndexFrom(list, { line: 1, start: 0 }), 0);
  assert.strictEqual(matchIndexFrom(list, { line: 1, start: 1 }), 1, "the caret inside a match: the next one");
  assert.strictEqual(matchIndexFrom(list, { line: 1, start: 4 }), 1);
  assert.strictEqual(matchIndexFrom(list, { line: 2, start: 0 }), 2);
  assert.strictEqual(matchIndexFrom(list, { line: 3, start: 1 }), 0, "after the last: around to the first");
  assert.strictEqual(matchIndexFrom([], { line: 0, start: 0 }), -1);
}

// Next and previous, around the ends
assert.strictEqual(stepMatchIndex(0, 3, 1), 1);
assert.strictEqual(stepMatchIndex(2, 3, 1), 0);
assert.strictEqual(stepMatchIndex(0, 3, -1), 2);
assert.strictEqual(stepMatchIndex(1, 3, -1), 0);
assert.strictEqual(stepMatchIndex(0, 1, 1), 0);
assert.strictEqual(stepMatchIndex(-1, 3, 1), 0);
assert.strictEqual(stepMatchIndex(-1, 3, -1), 2);
assert.strictEqual(stepMatchIndex(0, 0, 1), -1);
assert.strictEqual(formatMatchCount(2, 12), "3/12");
assert.strictEqual(formatMatchCount(-1, 0), "0/0");

// Where the caret stands in the script
assert.deepStrictEqual(textPlace("ab\ncd\nef", 0), { line: 0, start: 0 });
assert.deepStrictEqual(textPlace("ab\ncd\nef", 2), { line: 0, start: 2 });
assert.deepStrictEqual(textPlace("ab\ncd\nef", 3), { line: 1, start: 0 });
assert.deepStrictEqual(textPlace("ab\ncd\nef", 7), { line: 2, start: 1 });
assert.deepStrictEqual(textPlace("ab\ncd\nef", 99), { line: 2, start: 2 });

// The line a match makes the current one: a page marker or a note gives the next line
{
  const lines = linesOf("Page 1\n// note\nHello\nPage 2");
  assert.strictEqual(pasteLineAt(lines, 2), 2);
  assert.strictEqual(pasteLineAt(lines, 0), 2);
  assert.strictEqual(pasteLineAt(lines, 3), -1);
  assert.strictEqual(pasteLineAt([], 0), -1);
}

// The sheet scrolls only when the match's row is not wholly in view
assert.strictEqual(scrollTopToReveal(120, 17, 100, 300), null);
assert.strictEqual(scrollTopToReveal(390, 17, 100, 300), 249, "below: in the middle");
assert.strictEqual(scrollTopToReveal(50, 17, 100, 300), 0, "above, near the top: the top");
assert.strictEqual(scrollTopToReveal(1000, 400, 0, 300), 1000, "taller than the sheet: its top");

// The keys
const key = (props) => Object.assign({ key: "f", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }, props);
assert.strictEqual(isFindShortcut(key({ ctrlKey: true }), false), true, "Ctrl+F on Windows");
assert.strictEqual(isFindShortcut(key({ metaKey: true }), true), true, "Cmd+F on macOS");
assert.strictEqual(isFindShortcut(key({ ctrlKey: true }), true, false), false, "Ctrl+F moves the caret in Studio on Mac");
assert.strictEqual(isFindShortcut(key({ ctrlKey: true }), true, true), true, "Ctrl+F in Photoshop on Mac");
assert.strictEqual(isFindShortcut(key({ metaKey: true }), true, true), true, "Cmd+F when forwarded by Photoshop");
assert.strictEqual(isFindShortcut(key({ ctrlKey: true, metaKey: true }), true, true), false);
assert.strictEqual(isFindShortcut(key({ ctrlKey: true, isComposing: true }), true, true), false);
assert.deepStrictEqual(find.findShortcutKeys(true, true), ["CTRL", "F"]);
assert.deepStrictEqual(find.findShortcutKeys(true, false), ["WIN", "F"]);
assert.deepStrictEqual(find.findGoToKeys(true), ["WIN", "ENTER"]);
assert.strictEqual(isFindShortcut(key({ metaKey: true }), false), false);
assert.strictEqual(isFindShortcut(key({ ctrlKey: true, key: "F" }), false), true, "Caps Lock");
assert.strictEqual(isFindShortcut(key({ ctrlKey: true, shiftKey: true }), false), false);
assert.strictEqual(isFindShortcut(key({ ctrlKey: true, altKey: true }), false), false);
assert.strictEqual(isFindShortcut(key({ ctrlKey: true, key: "g" }), false), false);
assert.strictEqual(isFindShortcut(key({ ctrlKey: true, key: "а", code: "KeyF" }), false), true, "a Cyrillic layout: the F key's place");
assert.strictEqual(isFindShortcut(key({ ctrlKey: true, key: "u", code: "KeyF" }), false), false, "Dvorak: the letter typed counts");
assert.strictEqual(isFindShortcut({ ctrlKey: true, keyCode: 70 }, false), true, "Photoshop CC 2015-2017 (no event.key)");
assert.strictEqual(isFindShortcut(null), false);

const field = (props) => Object.assign({ key: "Enter", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }, props);
assert.strictEqual(findFieldAction(field({}), false), "next");
assert.strictEqual(findFieldAction(field({ shiftKey: true }), false), "previous");
assert.strictEqual(findFieldAction(field({ ctrlKey: true }), false), "goTo");
assert.strictEqual(findFieldAction(field({ metaKey: true }), true), "goTo");
assert.strictEqual(findFieldAction(field({ ctrlKey: true, shiftKey: true }), false), null);
assert.strictEqual(findFieldAction(field({ altKey: true }), false), null);
assert.strictEqual(findFieldAction(field({ key: "Escape" }), false), "close");
assert.strictEqual(findFieldAction(field({ key: "F3" }), false), "next");
assert.strictEqual(findFieldAction(field({ key: "F3", shiftKey: true }), false), "previous");
assert.strictEqual(findFieldAction(field({ key: "a" }), false), null);
assert.strictEqual(findFieldAction(field({ isComposing: true }), false), null, "Enter that ends a Japanese or Chinese composition");
assert.strictEqual(findFieldAction({ keyCode: 13 }, false), "next", "no event.key");

// Where Ctrl+F looks in the script rather than for a tool (TypeR Studio)
{
  const node = (classes, parentNode = null, tagName = "DIV") => ({
    nodeType: 1, tagName, parentNode, classList: { contains: (name) => classes.includes(name) },
  });
  const body = node([], null, "BODY");
  const doc = { body, documentElement: node([], null, "HTML") };
  const appBody = node(["app-body"], body);
  const sheet = node(["middle-block", "text-block"], appBody);
  const textArea = node(["text-area"], sheet, "TEXTAREA");
  const findInput = node(["script-find-input"], node(["script-find"], appBody), "INPUT");
  const tab = node(["tab-bar-tab"], node(["tab-bar-list"], node(["tab-bar"], appBody)));
  const style = node(["style-item"], node(["styles-block"], appBody));
  const partBody = node(["app-body", "typer-part", "typer-part--text"], body);
  assert.ok(isInScript(textArea));
  assert.ok(isInScript(findInput));
  assert.ok(isInScript(tab));
  assert.ok(isInScript(partBody));
  assert.ok(!isInScript(style));
  assert.ok(!isInScript(body));
  assert.ok(!isInScript(null));

  const press = (target, props) => Object.assign({ key: "f", ctrlKey: true, target, defaultPrevented: false }, props);
  for (const host of [{ typerUXP: {} }, { __adobe_cep__: {} }]) {
    global.window = host;
    assert.ok(isScriptFindKey(press(textArea), doc, false, true));
    assert.ok(!isScriptFindKey(press(style), doc, true, true));
    global.window.__typerWeb = {};
    assert.ok(!isScriptFindKey(press(textArea), doc, false, true));
    delete global.window;
  }
  assert.ok(isScriptFindKey(press(textArea), doc, false, false), "in the script's field");
  assert.ok(isScriptFindKey(press(findInput), doc, false, false), "in the find bar");
  assert.ok(!isScriptFindKey(press(style), doc, true, false), "in the styles: Studio's search");
  assert.ok(isScriptFindKey(press(body), doc, true, false), "nothing focused, just after a click in the script");
  assert.ok(!isScriptFindKey(press(body), doc, false, false), "nothing focused, after a click elsewhere");
  assert.ok(!isScriptFindKey(press(textArea, { defaultPrevented: true }), doc, false, false), "already handled");
  assert.ok(!isScriptFindKey(press(textArea, { key: "b" }), doc, false, false));
}

// The search button asks the script for its find bar
{
  let asked = 0;
  assert.strictEqual(requestScriptFind(), false, "nobody listens");
  const stop = onScriptFindRequest(() => asked++);
  assert.strictEqual(requestScriptFind(), true);
  stop();
  requestScriptFind();
  assert.strictEqual(asked, 1);
}

// Thousands of lines: looking again at each key typed stays cheap
{
  const words = ["Attends", "Qu’est-ce que tu fais ?", "Je ne sais pas…", "Évidemment !", "Œil pour œil"];
  const lines = linesOf(Array.from({ length: 6000 }, (unused, index) => `${words[index % words.length]} ${index}`).join("\n"));
  const started = Date.now();
  const entries = indexScriptLines(lines);
  let total = 0;
  ["a", "at", "att", "atte", "atten", "attend", "attends", "evid", "oeil", "qu'est"].forEach((query) => {
    total += findScriptMatches(entries, query).list.length;
  });
  const elapsed = Date.now() - started;
  assert.ok(total > 0);
  assert.strictEqual(findScriptMatches(entries, "oeil").list.length, 2400, "Œil and œil on 1200 lines");
  assert.strictEqual(findScriptMatches(entries, "qu'est").list.length, 1200);
  assert.ok(elapsed < 1500, `indexing and ten searches over 6000 lines took ${elapsed} ms`);
}

console.log("script find tests passed");

// What is drawn: the marks under the matched words, and the bar
{
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const locale = { scriptFind: "Find in the script", scriptFindPlaceholder: "Find", scriptFindPrevious: "Previous match", scriptFindNext: "Next match", scriptFindGoTo: "Make the found line active", close: "Close" };
  const loadUi = require("./helpers/loadAppModule")({
    // The server renderer runs no layout effect: the bar's focus is the browser's business
    react: Object.assign({}, React, { useLayoutEffect: React.useEffect }),
    "./textBlock.scss": {},
    "../../utils": { locale, resizeTextArea() {}, scrollToLine: () => () => {} },
    "../../context": { useContext: () => ({ state: {}, dispatch() {} }) },
    "../../perfDebug": { notePerfRender() {} },
    "../../whatsNewSession": { isBlockingModal: () => false, practiceTabIds: () => [], whatsNewSession: { active: false } },
  });
  const { renderFindMarks } = loadUi("app_src/components/textBlock/textBlock.jsx");
  const text = "La « la » LA";
  const { byLine } = search(text, "la");
  const marks = renderToStaticMarkup(React.createElement("span", null, renderFindMarks(text, byLine[0], 1)));
  assert.strictEqual(marks,
    '<span><span class="text-line-find">La</span> « <span class="text-line-find m-active">la</span> » <span class="text-line-find">LA</span></span>',
    "every character of the line is there, in order, the current match marked apart");
  const ligature = "Œuvre";
  assert.strictEqual(
    renderToStaticMarkup(React.createElement("span", null, renderFindMarks(ligature, search(ligature, "oeu").byLine[0], 0))),
    '<span><span class="text-line-find m-active">Œu</span>vre</span>'
  );

  const ScriptFindBar = loadUi("app_src/components/textBlock/scriptFindBar.jsx").default;
  const bar = (props) => renderToStaticMarkup(React.createElement(ScriptFindBar, Object.assign({
    query: "la", count: 12, index: 2, lineCount: 40, focusToken: 1, onQuery() {}, onAction() {},
  }, props)));
  const html = bar({});
  assert.ok(html.includes('value="la"'));
  assert.ok(html.includes(">3/12<"), "the count: the current match and how many");
  assert.ok(/title="Next match \(Enter\)"/.test(html));
  assert.ok(/title="Previous match \(Shift \+ Enter\)"/.test(html));
  assert.ok(/title="Close \(Esc\)"/.test(html));
  assert.ok(/title="Make the found line active \((Ctrl|Cmd) \+ Enter\)"/.test(html));
  assert.ok(!html.includes("disabled"));
  assert.ok(!html.includes("m-no-match"));
  const none = bar({ query: "zz", count: 0, index: -1 });
  assert.ok(none.includes(">0/0<"));
  assert.ok(none.includes("m-no-match"), "nothing found: the field says so");
  assert.strictEqual((none.match(/disabled=""/g) || []).length, 3, "no previous, next or line to make current");
  const empty = bar({ query: "", count: 0, index: -1 });
  assert.ok(!empty.includes("m-no-match") && !empty.includes("0/0"), "an empty field shows no count");
}

console.log("script find rendering tests passed");
