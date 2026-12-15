// What Chinese and Japanese text needs that Latin text doesn't: a line may
// break between two characters, with no space between the words, but never
// before a closing mark nor after an opening one (kinsoku). The same rules as
// TypeR Studio's own text (web/cjk.js there). Korean is written with spaces
// and breaks at them, as any text here.
// Plain ES5 and no "u" regular expressions: it runs in the Legacy panel
// (Chrome 41) and in the UXP host.

const within = (ranges, code) => {
  for (let i = 0; i < ranges.length; i += 2) if (code >= ranges[i] && code <= ranges[i + 1]) return true;
  return false;
};

// Ideographs, kana, bopomofo, and the punctuation and full-width forms set
// with them
const WIDE = [0x2e80, 0x2fdf, 0x3000, 0x312f, 0x3190, 0x4dbf, 0x4e00, 0x9fff, 0xf900, 0xfaff, 0xfe30, 0xfe6f, 0xff01, 0xff9f, 0xffe0, 0xffe6, 0x1b000, 0x1b16f, 0x20000, 0x3ffff];
// The letters among them. A line breaks next to one of these, or between two
// marks of such a text; not next to a full-width mark alone: the "～" of
// "Yay～♪" in a Latin text stays with its word
const LETTER = [0x2e80, 0x2fdf, 0x3005, 0x3007, 0x3021, 0x3029, 0x3038, 0x303b, 0x3041, 0x3096, 0x309d, 0x309f, 0x30a1, 0x30fa, 0x30fd, 0x30ff, 0x3105, 0x312f, 0x31a0, 0x31bf, 0x31f0, 0x31ff, 0x3400, 0x4dbf, 0x4e00, 0x9fff, 0xf900, 0xfaff, 0xff66, 0xff9d, 0x1b000, 0x1b16f, 0x20000, 0x3ffff];
// What the character before carries: an accent, a voicing mark, a variation
// selector
const CARRIED = [0x300, 0x36f, 0x483, 0x489, 0x591, 0x5c7, 0x610, 0x61a, 0x64b, 0x65f, 0x670, 0x670, 0x6d6, 0x6ed, 0xe31, 0xe31, 0xe34, 0xe3a, 0xe47, 0xe4e, 0x1ab0, 0x1aff, 0x1dc0, 0x1dff, 0x20d0, 0x20ff, 0x3099, 0x309a, 0xfe00, 0xfe0f, 0xfe20, 0xfe2f, 0xe0100, 0xe01ef];
// Full-width digits and Latin letters: the letters of a number or a word, not
// marks. A line breaks between one of them and an ideograph, never between two.
const WIDE_WORD = [0xff10, 0xff19, 0xff21, 0xff3a, 0xff41, 0xff5a];
// Half-width kana: letters a line breaks next to, set on half a square
const HALF_WIDTH = [0xff61, 0xff9f];

const setOf = (characters) => {
  const set = {};
  for (let i = 0; i < characters.length; i++) set[characters.charAt(i)] = true;
  return set;
};
// What never starts a line and what never ends one: Photoshop's strict set
// (Kinsoku Shori: JIS Strict), with the Chinese marks it leaves out
const NO_START = setOf("、。，．・：；？！ー―’”）〕］｝〉》」』】〗〙〛ヽヾゝゞ々〻ぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶ゛゜ﾞﾟ?!)]},.:;℃℉¢％‰°′″〜～·‧%-/\"'");
const NO_END = setOf("‘“（〔［｛〈《「『【〖〘〚([{￥＄£＠§〒＃$#\"'");
// Written twice in a row they make one mark: never split over two lines
const PAIRED = setOf("—―…‥");
// The marks Chinese shares with Latin text: quotes, dashes, ellipses
const SHARED_MARKS = setOf("“”‘’—―…‥·");

// The stops and closing marks a line may end on whatever follows, and the
// opening marks one may start on whatever comes before, when the words they
// close or open are Chinese or Japanese: a Latin word or a number set in the
// middle of the sentence ("书，OK吗？"). The same marks in a Latin text
// ("Oui！？Non") stay with their words.
const ENDS_ANY = setOf("、。，．：；？！）〕］｝〉》」』】〗〙〛”’");
const STARTS_ANY = setOf("（〔［｛〈《「『【〖〘〚“‘");

// The ideographic space is a space: a line ends before it and starts after it
// (textGraph.js), never on it
const isGap = (ch) => ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\u3000";
const isHigh = (unit) => unit >= 0xd800 && unit <= 0xdbff;
const isLow = (unit) => unit >= 0xdc00 && unit <= 0xdfff;

// The character that starts at index, and the one that ends there
const startingAt = (text, index) => {
  const unit = text.charCodeAt(index);
  if (isHigh(unit) && index + 1 < text.length && isLow(text.charCodeAt(index + 1))) return text.substr(index, 2);
  return text.charAt(index);
};
const endingAt = (text, index) => {
  const unit = text.charCodeAt(index - 1);
  if (isLow(unit) && index >= 2 && isHigh(text.charCodeAt(index - 2))) return text.substr(index - 2, 2);
  return text.charAt(index - 1);
};
const codeOf = (ch) => {
  if (ch.length === 2) return (ch.charCodeAt(0) - 0xd800) * 0x400 + (ch.charCodeAt(1) - 0xdc00) + 0x10000;
  return ch.charCodeAt(0);
};

export const isWide = (ch) => !!ch && within(WIDE, codeOf(ch));
// An ideograph, a kana or a bopomofo letter: set on the font's square, one
// like another
export const isWideLetter = (ch) => !!ch && within(LETTER, codeOf(ch));
const isMark = (ch) => (isWide(ch) && !isWideLetter(ch) && !within(WIDE_WORD, codeOf(ch))) || SHARED_MARKS[ch] === true;
// A letter set on the font's whole square: an ideograph or a full-width kana
export const isSquareLetter = (ch) => isWideLetter(ch) && !within(HALF_WIDTH, codeOf(ch));
// Whether the character before carries this one (an accent, a voicing mark)
export const isCarried = (ch) => !!ch && within(CARRIED, codeOf(ch));

// Whether a line can end between these two characters with nothing added
export const breaksBetween = (before, after) => {
  if (!before || !after || isGap(before) || isGap(after) || within(CARRIED, codeOf(after))) return false;
  if (!isWideLetter(before) && !isWideLetter(after) && !(isMark(before) && isMark(after) && (isWide(before) || isWide(after)))) return false;
  if (NO_START[after] === true || NO_END[before] === true) return false;
  if (before === after && PAIRED[after] === true) return false;
  return true;
};

// The letter the marks before index close, and the one the marks from index on
// open: the nearest character that is no mark, "" at a space or at an end
const letterBefore = (text, index) => {
  for (let at = index; at > 0;) {
    const ch = endingAt(text, at);
    if (!isMark(ch)) return isGap(ch) ? "" : ch;
    at -= ch.length;
  }
  return "";
};
const letterFrom = (text, index) => {
  for (let at = index; at < text.length;) {
    const ch = startingAt(text, at);
    if (!isMark(ch)) return isGap(ch) ? "" : ch;
    at += ch.length;
  }
  return "";
};

// Whether a line of this text can end just before index. Only a text with an
// ideograph or a kana in it breaks without a space (unspaced: hasWideLetter of
// the text, worked out here when not given): full-width marks alone, in a
// Latin text, break nothing.
export const breaksAt = (text, index, unspaced) => {
  if (index <= 0 || index >= text.length) return false;
  if (unspaced === false || (unspaced === undefined && !hasWideLetter(text))) return false;
  // Not inside a character written with two code units
  if (isLow(text.charCodeAt(index)) && isHigh(text.charCodeAt(index - 1))) return false;
  const before = endingAt(text, index);
  const after = startingAt(text, index);
  if (breaksBetween(before, after)) return true;
  if (isGap(before) || isGap(after) || within(CARRIED, codeOf(after)) || NO_START[after] === true || NO_END[before] === true) return false;
  // A full-width mark is the sentence's own; a curly quote may be a Latin
  // word's, and goes by the letters it holds
  if (ENDS_ANY[before] === true && (isWide(before) || isWideLetter(letterBefore(text, index)))) return true;
  return STARTS_ANY[after] === true && (isWide(after) || isWideLetter(letterFrom(text, index)));
};

// Whether a text has any character a line can break next to without a space
export const hasWideLetter = (text) => {
  for (let i = 0; i < text.length; i++) {
    const ch = startingAt(text, i);
    if (isWideLetter(ch)) return true;
    if (ch.length === 2) i++;
  }
  return false;
};

// Every character of a text, one string each
export const charactersOf = (text) => {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const ch = startingAt(text, i);
    out.push(ch);
    if (ch.length === 2) i++;
  }
  return out;
};
