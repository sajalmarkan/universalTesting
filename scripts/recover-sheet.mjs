// Makes the Excel bug sheet of a run again, for a run whose sheet is empty (0 bytes) or missing because the server
// stopped while the test was running.
//
//   node scripts/recover-sheet.mjs "reports/2026-12-11_16-21-47-ec2536"
//
// When the run folder holds report.json (runs made after this script was added save it while they run), the sheet is
// made from it and is complete. Older runs have only the Word report: the sheet is then made from what the Word report
// holds (summary, requirements, scenario steps, bugs, data checks and their screenshots). The action history and the
// AI's notes are not in the Word report, so those two parts of the "Scan summary" sheet stay empty.
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import JSZip from "jszip";
import { writeIssueSheet } from "../src/excel.js";

const dir = path.resolve(process.argv[2] || "");
const names = await fs.readdir(dir).catch(() => null);
if (!process.argv[2] || !names) { console.error("Give the folder of the run, for example: node scripts/recover-sheet.mjs \"reports/2026-12-11_16-21-47-ec2536\""); process.exit(1); }
const wordName = names.find(n => /\.docx$/i.test(n) && !n.startsWith("~$"));
const sheetName = names.find(n => /\.xlsx$/i.test(n) && !n.startsWith("~$")) || (wordName ? wordName.replace(/^Bug-Report/, "Bug-Sheet").replace(/\.docx$/i, ".xlsx") : "issues.xlsx");

if (names.includes("report.json")) {
  const report = JSON.parse(await fs.readFile(path.join(dir, "report.json"), "utf8"));
  const out = await writeIssueSheet(report, dir, sheetName);
  console.log(`Made from report.json: ${out.file} (${out.count} bug(s)).`);
  process.exit(0);
}
if (!wordName) { console.error("This folder has no report.json and no Word report, so there is nothing to make the sheet from."); process.exit(1); }

// ---- read the Word report ----
const zip = await JSZip.loadAsync(await fs.readFile(path.join(dir, wordName)));
const xml = await zip.file("word/document.xml").async("string");
const rels = await zip.file("word/_rels/document.xml.rels").async("string");
const unescape = s => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, "&");

// Each picture in the Word file is matched to its PNG file in the run folder by its content.
const sha = data => crypto.createHash("sha1").update(data).digest("hex");
const fileOfHash = new Map();
for (const n of names.filter(n => /\.png$/i.test(n))) fileOfHash.set(sha(await fs.readFile(path.join(dir, n))), n);
const fileOfRel = new Map();
for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
  const id = (m[0].match(/\bId="([^"]+)"/) || [])[1];
  const target = (m[0].match(/\bTarget="([^"]+)"/) || [])[1];
  if (!id || !/media\//.test(target || "")) continue;
  const entry = zip.file(`word/${target.replace(/^\/?(word\/)?/, "")}`);
  if (entry) fileOfRel.set(id, fileOfHash.get(sha(await entry.async("nodebuffer"))) || "");
}

const textOf = part => [...part.matchAll(/<w:t(?: [^>]*)?>([\s\S]*?)<\/w:t>/g)].map(m => unescape(m[1])).join("");
const paragraphsOf = part => [...part.matchAll(/<w:p(?: [^>]*)?>[\s\S]*?<\/w:p>/g)].map(m => m[0]);
function readParagraph(p) {
  const image = (p.match(/<a:blip\b[^>]*r:embed="([^"]+)"/) || [])[1];
  return {
    kind: "p",
    style: (p.match(/<w:pStyle w:val="([^"]+)"/) || [])[1] || "",
    text: textOf(p).trim(),
    label: /<w:color w:val="1F3864"\/>/.test(p) && /<w:b\/>/.test(p),
    image: image ? { file: fileOfRel.get(image) || "" } : null
  };
}
const body = xml.slice(xml.indexOf("<w:body>"));
const items = [];
for (const m of body.matchAll(/<w:tbl>[\s\S]*?<\/w:tbl>|<w:p(?: [^>]*)?>[\s\S]*?<\/w:p>/g)) {
  if (m[0].startsWith("<w:tbl>")) {
    const rows = [...m[0].matchAll(/<w:tr(?: [^>]*)?>[\s\S]*?<\/w:tr>/g)].map(r =>
      [...r[0].matchAll(/<w:tc>[\s\S]*?<\/w:tc>/g)].map(c => paragraphsOf(c[0]).map(textOf).join("\n").trim()));
    items.push({ kind: "tbl", rows });
  } else {
    items.push(readParagraph(m[0]));
  }
}

const blank = v => (v === "-" ? "" : v ?? "");
const factsOf = table => new Map((table?.rows || []).map(r => [r[0], blank(r[1])]));
const report = {
  target: "", startedAt: "", finishedAt: "", auth: { attempted: false, loggedIn: null, note: "", twoFactor: "not_required" },
  pagesVisited: [], trail: [], observations: [], history: [], consoleErrors: [], httpErrors: [], issues: [], screenshots: [],
  instructions: "", scenario: null, registration: null, coverage: [], sweep: null, dataEntry: false,
  analysis: { summary: "", findings: [], dataChecks: [], instruction: null }
};
const bugs = [];
const STEP_STATUS = { PASS: "passed", FAIL: "failed", BLOCKED: "blocked", "NOT RUN": "not-run" };
let section = "";
let step = null;   // scenario step being read
let bug = null;    // bug being read
let field = "";    // the label the next lines belong to
let lastShot = ""; // "shot" or "shot2": which picture the next caption belongs to
const put = (target, key, line) => { target[key] = target[key] ? `${target[key]}\n${line}` : line; };

for (let i = 0; i < items.length; i++) {
  const it = items[i];
  if (it.kind === "p" && it.style === "Heading1") {
    section = it.text.replace(/^\d+\.\s*/, "");
    step = null; bug = null; field = "";
    if (/^Scenario: /.test(section)) report.scenario = { stopOnFail: true, total: 0, steps: [], ...(report.scenario || {}), name: section.slice(10) };
    if (/^Requirements/.test(section)) report.scenario = { ...(report.scenario || { name: "", stopOnFail: true, total: 0, steps: [] }), source: section.replace(/^Requirements:?\s*/, ""), requirements: [] };
    continue;
  }
  if (/^Test summary/.test(section)) {
    if (it.kind === "tbl") {
      const f = factsOf(it);
      report.target = f.get("Application under test") || "";
      report.startedAt = f.get("Test started") || "";
      report.finishedAt = f.get("Test finished") || "";
      const signIn = f.get("Sign-in") || "";
      report.auth = { attempted: !/^Not attempted/.test(signIn), loggedIn: /^Succeeded/.test(signIn) ? true : /^Not attempted/.test(signIn) ? null : false, note: signIn.replace(/^Not confirmed\.\s*/, ""), twoFactor: "not_required" };
      const scope = f.get("Test scope / instructions") || "";
      const total = Number((scope.match(/, (\d+) steps carried out in order$/) || [])[1]);
      if (total) report.scenario = { ...(report.scenario || { name: "", stopOnFail: true, steps: [] }), total };
      else if (!/^Free exploration/.test(scope)) report.instructions = scope;
      report.pagesVisited = (f.get("Pages tested") || "").split("\n").map(line => { const m = line.match(/^(?:(.*?): )?(https?:\/\/\S+)$/); return m ? { url: m[2], title: m[1] || "" } : null; }).filter(Boolean);
      report.dataEntry = /^On/.test(f.get("Data entry") || "");
      report.recoveredRecords = (f.get("Test records created") || "").split("\n").filter(s => s && s !== "None");
      if (f.get("Test stopped early")) report.runnerError = f.get("Test stopped early");
    } else if (it.label && it.text === "Overall summary") field = "summary";
    else if (field === "summary" && it.text) put(report.analysis, "summary", it.text);
    continue;
  }
  if (/^Requirements/.test(section)) {
    if (it.kind === "tbl") report.scenario.requirements = it.rows.slice(1).map(r => ({ id: r[0], text: r[1], status: r[2], steps: blank(r[3]) ? r[3].split(/,\s*/) : [], why: blank(r[4]) }));
    continue;
  }
  if (/^Scenario: /.test(section)) {
    if (it.kind === "p" && it.style === "Heading2") {
      const m = it.text.match(/^Step (\S+): (.*)$/);
      step = { n: Number(m?.[1]) || m?.[1] || "", status: STEP_STATUS[m?.[2]] || m?.[2] || "", user: "A", action: "", expected: "", actual: "", did: [], screenshot: "", page: "", time: "" };
      report.scenario.steps.push(step);
      field = "";
    } else if (it.kind === "tbl" && step && !step.action) {
      const f = factsOf(it);
      Object.assign(step, { action: f.get("What to do") || "", expected: f.get("Expected result") === "(none given)" ? "" : f.get("Expected result") || "", actual: f.get("Actual result") || "", user: f.get("User") === "Second user" ? "B" : "A", page: f.get("Page") || "", time: f.get("Time") || "" });
    } else if (it.kind === "tbl" && !step) {
      // The overview table lists every step; the ones without their own section had not been run.
      report.scenario.listed = it.rows.slice(1).length;
    } else if (step && it.label && it.text === "What the tool did") field = "did";
    else if (step && it.image) { step.screenshot = it.image.file; field = "caption"; }
    else if (step && field === "did" && it.text) step.did.push(it.text.replace(/^\d+\.\s*/, ""));
    continue;
  }
  if (/^Bug list/.test(section)) {
    if (it.kind === "tbl") for (const r of it.rows.slice(1)) bugs.push({ id: r[0], module: blank(r[1]), pageName: blank(r[2]), title: r[3], severity: r[4], side: r[5] });
    continue;
  }
  if (/^Bug details/.test(section)) {
    if (it.kind === "p" && it.style === "Heading2") {
      const id = (it.text.match(/^(BUG-\d+):/) || [])[1];
      bug = bugs.find(b => b.id === id) || null;
      if (!bug) { bug = { id, title: it.text.replace(/^BUG-\d+:\s*/, "") }; bugs.push(bug); }
      field = "";
    } else if (!bug) continue;
    else if (it.kind === "tbl") {
      const f = factsOf(it);
      Object.assign(bug, { module: f.get("Module") || bug.module, pageName: f.get("Page name") || bug.pageName, severity: f.get("Severity") || bug.severity, side: f.get("Frontend or backend") || bug.side, sideWhy: f.get("Why frontend / backend") || "", type: f.get("Type") || "", status: f.get("Status") || "", page: f.get("Page") || "", time: f.get("Detected at") || "", occurrences: Number(f.get("Occurrences")) || 1 });
    } else if (it.label) {
      field = { Description: "description", "Steps to reproduce": "steps", "Expected result": "expected", "Actual result": "actual", Evidence: "evidence", "Suggested fix": "recommendation" }[it.text] || "";
      if (/^Actual \(screenshot|^Screenshot showing the bug/.test(it.text)) lastShot = "shot";
      if (/^Expected \(screenshot/.test(it.text)) lastShot = "shot2";
    } else if (it.image) {
      if (lastShot === "shot2") bug.expectedScreenshot = it.image.file; else bug.screenshot = it.image.file;
      field = lastShot === "shot2" ? "expectedNote" : "screenshotNote";
    } else if (field && it.text) {
      put(bug, field, blank(it.text));
      if (field === "screenshotNote" || field === "expectedNote") field = "";
    }
    continue;
  }
  if (/^Data verification/.test(section)) {
    if (it.kind === "tbl") report.analysis.dataChecks = it.rows.slice(1).map(r => {
      const part = v => { const m = String(v || "").match(/^([\s\S]*?)\n?\(([^()]*)\)$/); return m ? [m[1], m[2] === "?" ? "" : m[2]] : [v || "", ""]; };
      const [derivedValue, derivedPage] = part(r[2]);
      const [sourceValue, sourcePage] = part(r[3]);
      return { check: r[0], result: String(r[1] || "").toLowerCase(), derivedValue, derivedPage, sourceValue, sourcePage };
    });
    continue;
  }
}

if (report.recoveredRecords?.length) report.analysis.createdRecords = report.recoveredRecords;
delete report.recoveredRecords;
const done = report.scenario?.steps.length || 0;
const cut = report.scenario && done < report.scenario.total;
const note = `MADE AGAIN FROM THE WORD REPORT (${wordName}): the Excel sheet of this run was lost when the server stopped while the test was running.${cut ? ` The test had reached step ${done} of ${report.scenario.total}; the remaining ${report.scenario.total - done} step(s) were never run.` : ""} The action history and the AI's notes are not in the Word report, so they are not listed here. Everything else is the same as in the Word report.`;
report.analysis.summary = `${note}\n\n${report.analysis.summary || ""}`.trim();
if (!report.runnerError && /^IN PROGRESS/.test(report.analysis.summary.split("\n\n")[1] || "")) report.runnerError = `The server stopped while the test was running${cut ? ` (at step ${done} of ${report.scenario.total})` : ""}. This sheet holds what had been found up to then.`;
if (report.scenario) delete report.scenario.listed;
// Said in the sheet itself, so nobody reads "nothing" where the truth is "not known".
report.observations = [{ page: "", note: "Not available: the AI's notes are not in the Word report this sheet was made from." }];
report.history = [{ time: "Not available", type: "", label: "The action history is not in the Word report this sheet was made from", result: "The steps the tool took are listed per step on the Scenario sheet" }];
if (process.env.RECOVER_DEBUG) console.log(JSON.stringify({ pages: report.pagesVisited.slice(0, 3), scenario: { ...report.scenario, steps: undefined, requirements: undefined } }, null, 1));

const missing = [...report.scenario?.steps || [], ...bugs].filter(e => e.screenshot === "").length;
const out = await writeIssueSheet(report, dir, sheetName, bugs);
console.log(`Made from the Word report: ${out.file}`);
console.log(`  ${bugs.length} bug(s), ${done} scenario step(s)${report.scenario ? ` of ${report.scenario.total}` : ""}, ${report.scenario?.requirements?.length || 0} requirement(s), ${report.analysis.dataChecks.length} data check(s).`);
console.log(`  Pictures in the Word report: ${fileOfRel.size}, matched to a PNG file: ${[...fileOfRel.values()].filter(Boolean).length}. Entries without a picture: ${missing}.`);
