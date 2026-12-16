import { scriptTabAction } from "./studioScript";

// Only the document body is needed. Ignore pictures and embedded objects.
const WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const childrenOf = (node) => Array.from(node.childNodes).filter((child) => child.namespaceURI === WORD);
const enabled = (look, name) => {
  const prop = look && childrenOf(look).find((child) => child.localName === name);
  return prop && !/^(0|off|false)$/.test(prop.getAttributeNS(WORD, "val") || "");
};

export const wordScript = (xml, markdown) => Array.from(xml.getElementsByTagNameNS(WORD, "p")).map((paragraph) => {
  const runs = [];
  Array.from(paragraph.getElementsByTagNameNS(WORD, "r")).forEach((run) => {
    const parts = childrenOf(run);
    const look = parts.find((node) => node.localName === "rPr");
    const text = parts.map((node) => {
      if (node.localName === "t") return node.textContent;
      if (node.localName === "tab") return "\t";
      if (node.localName === "br" || node.localName === "cr") return "\n";
      return node.localName === "noBreakHyphen" ? "-" : "";
    }).join("");
    if (!text) return;
    const mark = markdown ? (enabled(look, "b") ? "**" : "") + (enabled(look, "i") ? "*" : "") : "";
    const last = runs[runs.length - 1];
    if (last && last.mark === mark) last.text += text;
    else runs.push({ text, mark });
  });
  return runs.map(({ text, mark }) => text.split("\n").map((line) => {
    const words = line.trim();
    if (!mark || !words) return line;
    const start = line.indexOf(words);
    return line.slice(0, start) + mark + words + mark + line.slice(start + words.length);
  }).join("\n")).join("");
}).join("\n");

export const readDocx = async (data, markdown) => {
  const { strFromU8, unzipSync } = await import(/* webpackChunkName: "script-archive" */ "fflate");
  const binary = window.atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  const body = "word/document.xml";
  const entries = unzipSync(bytes, { filter: (entry) => entry.name === body && entry.originalSize <= 32 * 1024 * 1024 });
  if (!entries[body]) throw new Error("docx");
  const xml = new DOMParser().parseFromString(strFromU8(entries[body]), "application/xml");
  if (xml.getElementsByTagName("parsererror").length) throw new Error("xml");
  return wordScript(xml, markdown);
};

export const importScript = async (context, label, failure) => {
  try {
    const result = await window.cep.fs.showOpenDialogEx(false, false, label, null, ["txt", "docx"]);
    if (!result || result.err || !result.data?.length) return;
    const path = result.data[0];
    const word = /\.docx$/i.test(path);
    const file = await window.cep.fs.readFile(path, word ? window.cep.encoding.Base64 : undefined);
    if (!file || file.err) throw new Error("read");
    const raw = word ? await readDocx(file.data, context.getState().interpretMarkdown !== false) : file.data;
    const text = String(raw || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    if (!text.trim()) throw new Error("empty");
    const name = path.split(/[\\/]/).pop().replace(/\.(docx|txt)$/i, "");
    context.dispatch(scriptTabAction(context.getState().tabs, { name, text }));
  } catch (error) {
    context.dispatch({ type: "showNotice", text: failure, kind: "warning" });
  }
};
