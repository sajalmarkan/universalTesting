// Requirement and test-case documents: their text is read here (Word, Excel, CSV, text, Markdown, and PDFs that
// hold real text), so the AI can turn them into test steps; after the run each requirement gets its result.
import zlib from "node:zlib";
import crypto from "node:crypto";
import path from "node:path";
import JSZip from "jszip";
import ExcelJS from "exceljs";

export const DOC_TYPES = [".docx", ".xlsx", ".csv", ".txt", ".md", ".pdf"];
const MAX_TEXT = 60000;

const decodeXml = s => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&amp;/g, "&");
const tidy = text => text.replace(/\r/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

async function docxText(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const xml = await zip.file("word/document.xml")?.async("string");
  if (!xml) throw new Error("This Word file has no document text.");
  return decodeXml(xml
    .replace(/<w:tc[ >][\s\S]*?<\/w:tc>/g, cellXml => cellXml.replace(/<\/w:p>(?![\s\S]*<\/w:p>)/, "").replace(/<\/w:p>/g, " ")) // a table cell stays on one line
    .replace(/<w:tab\/>/g, "\t").replace(/<w:br[^>]*\/>/g, "\n")
    .replace(/<\/w:tc>/g, " | ").replace(/<\/w:tr>/g, "\n").replace(/<\/w:p>/g, "\n")
    .replace(/<[^>]+>/g, ""));
}

async function xlsxText(buffer) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(buffer);
  const parts = [];
  book.eachSheet(sheet => {
    parts.push(`Sheet: ${sheet.name}`);
    sheet.eachRow(row => {
      const cells = [];
      row.eachCell({ includeEmpty: false }, cell => cells.push(String(cell.text ?? "").replace(/\s+/g, " ").trim()));
      if (cells.some(Boolean)) parts.push(cells.join(" | "));
    });
  });
  return parts.join("\n");
}

// PDFs: the text shown by the page drawing commands, from plain or Flate-compressed streams. Scanned pages (pictures)
// and fonts with private encodings cannot be read this way ("" is returned): pdfFromPages() below reads those.
function pdfText(buffer) {
  const raw = buffer.toString("latin1");
  const lines = [];
  // Literal strings: PDF escapes, kept as byte strings (one char per byte) until they are decoded with the font's map.
  const unescape = s => s.replace(/\\(\r?\n|[nrtbf()\\]|[0-7]{1,3})/g, (_, c) => ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "(": "(", ")": ")", "\\": "\\" }[c] ?? (/^[0-7]/.test(c) ? String.fromCharCode(parseInt(c, 8) & 255) : "")));
  const hexBytes = h => { const clean = h.replace(/[^0-9a-f]/gi, ""); let out = ""; for (let i = 0; i < clean.length; i += 2) out += String.fromCharCode(parseInt(clean.slice(i, i + 2).padEnd(2, "0"), 16)); return out; };

  // Every stream, decompressed (content streams, ToUnicode maps, object streams).
  const streams = [];
  const marker = /(?<!end)stream\r?\n/g; // not the "stream" inside "endstream"
  let m;
  while ((m = marker.exec(raw))) {
    const start = m.index + m[0].length;
    const end = raw.indexOf("endstream", start);
    if (end < 0) break;
    const dictStart = raw.lastIndexOf("<<", m.index);
    const dict = raw.slice(dictStart, m.index);
    const objMatch = raw.slice(Math.max(0, dictStart - 40), dictStart).match(/(\d+)\s+(\d+)\s+obj\s*$/);
    let data = buffer.subarray(start, end);
    if (/FlateDecode/.test(dict)) {
      try { data = zlib.inflateSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH }); } catch { marker.lastIndex = end + 9; continue; }
    } else if (/\/Filter/.test(dict)) { marker.lastIndex = end + 9; continue; } // images and other encodings
    streams.push({ obj: objMatch ? Number(objMatch[1]) : -1, dict, text: data.toString("latin1") });
    marker.lastIndex = end + 9;
  }
  // Objects stored inside object streams (PDF 1.5+): their dictionaries can hold the font -> ToUnicode links.
  let objectText = raw;
  for (const st of streams.filter(x => /\/Type\s*\/ObjStm/.test(x.dict))) objectText += "\n" + st.text;

  // ToUnicode maps: glyph codes -> text, per map object.
  const maps = new Map();
  for (const st of streams.filter(x => /beginbfchar|beginbfrange/.test(x.text))) {
    const map = new Map();
    let width = 1;
    const toText = hex => { let t = ""; for (let i = 0; i + 4 <= hex.length; i += 4) t += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16)); return t || String.fromCharCode(parseInt(hex, 16)); };
    for (const block of st.text.match(/beginbfchar([\s\S]*?)endbfchar/g) || []) {
      for (const [, src, dst] of block.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) { width = Math.max(width, src.length / 2); map.set(parseInt(src, 16), toText(dst)); }
    }
    for (const block of st.text.match(/beginbfrange([\s\S]*?)endbfrange/g) || []) {
      for (const [, a, b, rest] of block.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]+>|\[[^\]]*\])/g)) {
        width = Math.max(width, a.length / 2);
        const from = parseInt(a, 16), to = parseInt(b, 16);
        if (rest.startsWith("[")) [...rest.matchAll(/<([0-9a-fA-F]+)>/g)].forEach((x, i) => map.set(from + i, toText(x[1])));
        else { const base = parseInt(rest.slice(1, -1), 16); for (let c = from; c <= to && c - from < 65536; c++) map.set(c, String.fromCharCode(base + (c - from))); }
      }
    }
    if (map.size) maps.set(st.obj, { map, width });
  }
  // Font resource names (/F1) -> font object -> its ToUnicode map.
  const fontMap = new Map();
  const objectBody = num => (objectText.match(new RegExp(`(?:^|\\s)${num}\\s+0\\s+obj([\\s\\S]*?)endobj`)) || [])[1] || "";
  for (const [, inner] of objectText.matchAll(/\/Font\s*<<([^>]*)>>/g)) {
    for (const [, name, num] of inner.matchAll(/\/([^\s/]+)\s+(\d+)\s+0\s+R/g)) {
      const ref = (objectBody(num).match(/\/ToUnicode\s+(\d+)\s+0\s+R/) || [])[1];
      if (ref && maps.has(Number(ref))) fontMap.set(name, maps.get(Number(ref)));
    }
  }
  const decode = (bytes, font) => {
    if (!font) return bytes;
    let out = "";
    for (let i = 0; i + font.width <= bytes.length; i += font.width) {
      let code = 0;
      for (let k = 0; k < font.width; k++) code = code * 256 + bytes.charCodeAt(i + k);
      out += font.map.get(code) ?? "";
    }
    return out;
  };

  for (const st of streams) {
    const content = st.text;
    if (!/T[jJ]/.test(content) || /beginbfchar|beginbfrange/.test(content)) continue;
    for (const block of content.match(/BT[\s\S]*?ET/g) || []) {
      let line = "", font = null;
      const strings = /\/([^\s/]+)\s+[\d.]+\s+Tf|\[((?:\\.|[^\]\\])*)\]\s*TJ|\(((?:\\.|[^)\\])*)\)\s*(?:Tj|'|")|<([0-9a-fA-F\s]*)>\s*(?:Tj|'|")|(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+T[dD]|T\*/g;
      for (const tok of block.matchAll(strings)) {
        if (tok[1] !== undefined) font = fontMap.get(tok[1]) || null;
        else if (tok[2] !== undefined) line += [...tok[2].matchAll(/\(((?:\\.|[^)\\])*)\)|<([0-9a-fA-F\s]*)>|(-?\d+(?:\.\d+)?)/g)].map(p => p[1] !== undefined ? decode(unescape(p[1]), font) : p[2] !== undefined ? decode(hexBytes(p[2]), font) : Number(p[3]) < -200 ? "\u0000" : "").join("").replace(/\s*\u0000+\s*/g, " ");
        else if (tok[3] !== undefined) line += decode(unescape(tok[3]), font);
        else if (tok[4] !== undefined) line += decode(hexBytes(tok[4]), font);
        else if (tok[0] === "T*" || (tok[6] !== undefined && Number(tok[6]) !== 0)) { lines.push(line); line = ""; }
        else if (tok[5] !== undefined && Number(tok[5]) > 0 && line && !line.endsWith(" ")) line += " ";
      }
      lines.push(line);
    }
  }
  const text = lines.join("\n");
  return readable(text) ? text : "";
}
// Real text, not the noise a font with a private encoding gives.
const readable = text => text.trim().length >= 80 && (text.match(/[A-Za-z]/g) || []).length / Math.max(1, text.replace(/\s/g, "").length) >= 0.5;
const PDF_HELP = "Save it as a Word file (.docx), or copy its text into the \"Describe what to test\" box.";

// A PDF whose text could not be taken from its drawing commands: PDF.js reads it, and when the pages hold no text at
// all (pictures, or letters drawn as shapes) the AI reads pictures of the pages. What was read is remembered while
// the tool runs, so the same file gives the same text (and the same kept plan) the next time.
const pictureTexts = new Map(); // fingerprint of the file -> { text, pages, total, read }
async function pdfFromPages(buffer) {
  const key = crypto.createHash("sha256").update(buffer).digest("hex");
  if (pictureTexts.has(key)) return pictureTexts.get(key);
  const { pdfPages } = await import("./pdfpages.js");
  const { pages, total } = await pdfPages(buffer);
  const held = pages.map(p => p.text).join("\n\n");
  if (readable(held)) return { text: held, pages: 0, total, read: pages.length };
  const { aiConfig, NO_KEY, readPagePictures } = await import("./ai-planner.js");
  if (!aiConfig().configured) throw new Error(`This PDF holds no text, only pictures of its pages, and the pages could not be read because ${NO_KEY}. ${PDF_HELP}`);
  let texts;
  try { texts = await readPagePictures({ images: pages.map(p => p.image) }); }
  catch (err) { throw new Error(`This PDF holds no text, only pictures of its pages, and the pages could not be read by the AI (${err.message}). Try again, or: ${PDF_HELP}`); }
  const text = texts.map(t => t.trim()).filter(Boolean).join("\n\n");
  if (text.length < 80) throw new Error(`The text of this PDF could not be read: no text was found on its pages. ${PDF_HELP}`);
  const result = { text, pages: pages.length, total, read: pages.length };
  if (pictureTexts.size >= 20) pictureTexts.delete(pictureTexts.keys().next().value);
  pictureTexts.set(key, result);
  return result;
}

/** The text of an uploaded document. */
export async function readDocument({ name, data }) {
  const ext = path.extname(String(name || "")).toLowerCase();
  if (!DOC_TYPES.includes(ext)) throw new Error(`"${ext || name}" files cannot be read. Use ${DOC_TYPES.join(", ")}.`);
  const buffer = Buffer.from(String(data || ""), "base64");
  if (!buffer.length) throw new Error("The file is empty.");
  let text, pictures = 0, pagesLeft = 0;
  try {
    text = ext === ".docx" ? await docxText(buffer) : ext === ".xlsx" ? await xlsxText(buffer) : ext === ".pdf" ? pdfText(buffer) : buffer.toString("utf8");
    if (ext === ".pdf" && !text) {
      const fromPages = await pdfFromPages(buffer);
      text = fromPages.text;
      pictures = fromPages.pages;
      pagesLeft = fromPages.total - fromPages.read;
    }
  } catch (err) {
    if (/could not be read|has no document text|locked with a password/.test(err.message)) throw err;
    throw new Error(`The file could not be opened as ${ext}: ${err.message}`);
  }
  text = tidy(text);
  if (text.length < 20) throw new Error("No text was found in the document.");
  return { text: text.slice(0, MAX_TEXT), truncated: text.length > MAX_TEXT || pagesLeft > 0, chars: text.length, pictures, pagesLeft };
}

/** "[FR-01] Create …" -> "FR-01" (steps carry their requirement as a tag at the start). */
export const requirementOf = action => (String(action || "").match(/^\s*\[([A-Za-z0-9][A-Za-z0-9._\-/ ]{0,24})\]/) || [])[1]?.trim() || "";

/** Each requirement's result from the results of its steps. */
export function requirementCoverage(requirements, results) {
  return (requirements || []).map(r => {
    const steps = (results || []).filter(s => requirementOf(s.action) === r.id);
    let status;
    if (r.untestable) status = "not-testable";
    else if (!steps.length) status = "not-tested";
    else if (steps.some(s => s.status === "failed")) status = "not-met";
    else if (steps.every(s => s.status === "passed")) status = "met";
    else status = "not-verified";
    const why = r.untestable ? r.untestable
      : status === "not-tested" ? "No step was written for this requirement."
      : status === "not-met" ? steps.filter(s => s.status === "failed").map(s => `Step ${s.n}: ${s.actual}`).join(" ")
      : status === "not-verified" ? steps.filter(s => s.status !== "passed").map(s => `Step ${s.n} ${s.status === "not-run" ? "was not run" : "could not be carried out"}: ${s.actual}`).join(" ")
      : `${steps.length === 1 ? "Step" : "Steps"} ${steps.map(s => s.n).join(", ")} passed.`;
    return { id: r.id, text: r.text, status, steps: steps.map(s => s.n), why: String(why).slice(0, 1500) };
  });
}
// A requirement's results from more than one kind of check (code review; frontend + backend): one column per kind.
export const REQ_KINDS = [["browser", "Browser test"], ["code", "Code"], ["backend", "Backend code"], ["frontend", "Frontend code"]];
export const CODE_REQ_LABEL = { implemented: "IMPLEMENTED", partly: "PARTLY", contradicted: "GOES AGAINST IT", "not-found": "NOT FOUND", "not-checked": "NOT CHECKED" };
export const reqResultLabel = res => !res ? "-" : (CODE_REQ_LABEL[res.status] || REQUIREMENT_LABEL[res.status] || String(res.status || "-").toUpperCase());
export const reqResultDetail = res => !res ? "" : [res.file ? `${res.file}${res.line ? `:${res.line}` : ""}` : "", res.steps?.length ? `Step${res.steps.length === 1 ? "" : "s"} ${res.steps.join(", ")}` : "", res.note || ""].filter(Boolean).join(" · ");
export const reqResultTone = res => !res ? "" : ["implemented", "met"].includes(res.status) ? "good" : ["contradicted", "not-met"].includes(res.status) ? "bad" : res.status === "partly" || res.status === "not-verified" ? "warn" : "";
export const REQUIREMENT_LABEL = { met: "MET", "not-met": "NOT MET", "not-verified": "NOT VERIFIED", "not-tested": "NOT TESTED", "not-testable": "NOT TESTABLE" };
