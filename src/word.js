import fs from "node:fs/promises";
import path from "node:path";
import {
  BorderStyle, Document, HeadingLevel, ImageRun, Packer, Paragraph,
  ShadingType, Table, TableCell, TableRow, TextRun, WidthType
} from "docx";
import { collectIssues } from "./excel.js";
import { REQUIREMENT_LABEL } from "./requirements.js";

const PAGE_WIDTH = 9360; // usable width of a page with 1 inch margins, in twentieths of a point
const SEVERITY_FILL = { Critical: "F4B6B6", High: "FAD4C0", Medium: "FFF2CC", Low: "E2EFDA" };
const RESULT_FILL = { MATCH: "E2EFDA", MISMATCH: "F4B6B6", UNVERIFIED: "FFF2CC" };
const thin = { style: BorderStyle.SINGLE, size: 4, color: "B9C3D0" };
const borders = { top: thin, bottom: thin, left: thin, right: thin };
const margins = { top: 60, bottom: 60, left: 100, right: 100 };

const text = (value, opts = {}) => new TextRun({ text: String(value ?? ""), font: "Calibri", size: 21, ...opts });

/** A paragraph per line, so multi-line values keep their line breaks. */
function lines(value, opts = {}) {
  const parts = String(value ?? "").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  return (parts.length ? parts : ["-"]).map(line => new Paragraph({ spacing: { after: 60 }, children: [text(line, opts)] }));
}

const label = value => new Paragraph({ spacing: { before: 160, after: 60 }, children: [text(value, { bold: true, color: "1F3864", size: 22 })] });

const heading = (value, level, pageBreakBefore = false) =>
  new Paragraph({ heading: level, pageBreakBefore, spacing: { before: 240, after: 120 }, children: [new TextRun({ text: value, font: "Calibri" })] });

function cell(content, width, { fill, bold, color } = {}) {
  return new TableCell({
    width: { size: width, type: WidthType.DXA },
    borders,
    margins,
    shading: fill ? { type: ShadingType.CLEAR, color: "auto", fill } : undefined,
    children: lines(content, { bold, color })
  });
}

const table = (widths, rows) => new Table({ width: { size: PAGE_WIDTH, type: WidthType.DXA }, columnWidths: widths, rows });

const headerRow = (titles, widths) => new TableRow({
  tableHeader: true,
  children: titles.map((t, i) => cell(t, widths[i], { fill: "1F3864", bold: true, color: "FFFFFF" }))
});

/** Two-column "field | value" table. */
function facts(pairs) {
  return table([2300, PAGE_WIDTH - 2300], pairs.map(([name, value, fill]) => new TableRow({
    children: [cell(name, 2300, { fill: "EEF2F7", bold: true }), cell(value, PAGE_WIDTH - 2300, { fill })]
  })));
}

/** Width and height of a PNG, read from its header. */
function pngSize(buffer) {
  if (buffer.length < 24 || buffer.toString("ascii", 1, 4) !== "PNG") return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

async function picture(dir, file, caption) {
  if (!file) return [];
  try {
    const data = await fs.readFile(path.join(dir, path.basename(file)));
    const size = pngSize(data);
    if (!size) return [];
    const width = 620;
    const height = Math.min(820, Math.round(size.height * (width / size.width)));
    return [
      new Paragraph({ spacing: { before: 80, after: 40 }, children: [new ImageRun({ type: "png", data, transformation: { width, height } })] }),
      new Paragraph({ spacing: { after: 120 }, children: [text(caption, { italics: true, color: "5D6877", size: 18 })] })
    ];
  } catch {
    return [];
  }
}

const stepList = steps => String(steps || "").split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  .map(step => new Paragraph({ spacing: { after: 60 }, indent: { left: 280 }, children: [text(step)] }));

/** One Word file holding every issue of the scan, written the way a tester files bugs. */
export async function writeBugReport(report, dir, fileName = "bug-report.docx") {
  const bugs = collectIssues(report);
  const checks = report.analysis?.dataChecks || [];
  const auth = report.auth || {};
  const count = sev => bugs.filter(b => b.severity === sev).length;
  const countResult = r => checks.filter(c => c.result === r).length;
  const body = [];
  let section = 0;

  body.push(new Paragraph({ spacing: { after: 80 }, children: [new TextRun({ text: "Bug Report", font: "Calibri", bold: true, size: 52, color: "1F3864" })] }));
  body.push(new Paragraph({ spacing: { after: 200 }, children: [text(report.target, { color: "5D6877", size: 24 })] }));

  body.push(heading(`${++section}. Test summary`, HeadingLevel.HEADING_1));
  body.push(facts([
    ["Application under test", report.target],
    ["Test started", report.startedAt],
    ["Test finished", report.finishedAt],
    ["Tested by", "Universal Website QA Agent (automated, AI-driven)"],
    ["Sign-in", !auth.attempted ? "Not attempted (no credentials supplied)" : auth.loggedIn ? "Succeeded" : `Not confirmed. ${auth.note || ""}`],
    ["Test scope / instructions", report.scenario ? `Scenario "${report.scenario.name}", ${report.scenario.total} steps carried out in order` : report.instructions || "Free exploration with automatic data verification"],
    ["Result of the requested test", report.analysis?.instruction ? `${report.analysis.instruction.status.toUpperCase()}: ${report.analysis.instruction.details}` : "Not applicable"],
    ["Pages tested", (report.pagesVisited || []).map(p => `${p.title ? `${p.title}: ` : ""}${p.url}`).join("\n") || "None"],
    ["Steps performed", String((report.trail || []).length)],
    ["Registration", report.registration ? `${report.registration.status === "registered" ? "New account created" : "Registration did not complete"}: ${report.registration.email}${report.registration.inbox ? ` (inbox: ${report.registration.inbox})` : ""}. ${report.registration.note || ""}` : "Not needed"],
    ["Data entry", report.dataEntry ? "On: forms were filled with test data and saved" : "Off: nothing was typed into forms or saved"],
    ["Test records created", (report.analysis?.createdRecords || []).join("\n") || "None"],
    ["Bugs found", `${bugs.length} (Critical ${count("Critical")}, High ${count("High")}, Medium ${count("Medium")}, Low ${count("Low")})`],
    ["Data checks", checks.length ? `${countResult("match")} matched, ${countResult("mismatch")} mismatched, ${checks.length - countResult("match") - countResult("mismatch")} unverified` : "None recorded"],
    ...(report.runnerError ? [["Test stopped early", report.runnerError, "FAD4C0"]] : [])
  ]));
  body.push(label("Overall summary"));
  body.push(...lines(report.analysis?.summary || "No summary available."));

  if (report.scenario?.requirements?.length) {
    const reqs = report.scenario.requirements;
    const count = s => reqs.filter(r => r.status === s).length;
    body.push(heading(`${++section}. Requirements${report.scenario.source ? `: ${report.scenario.source}` : ""}`, HeadingLevel.HEADING_1));
    body.push(...lines(`${reqs.length} requirement(s): ${count("met")} met, ${count("not-met")} not met, ${count("not-verified")} not verified, ${count("not-tested")} not tested, ${count("not-testable")} not testable through the browser.`));
    const FILL = { MET: "E2EFDA", "NOT MET": "F4B6B6", "NOT VERIFIED": "FAD4C0", "NOT TESTED": "EEF2F7", "NOT TESTABLE": "EEF2F7" };
    const w = [1100, 3500, 1400, 900, 2460];
    body.push(table(w, [
      headerRow(["Requirement", "What it says", "Result", "Steps", "Why"], w),
      ...reqs.map(r => { const label = REQUIREMENT_LABEL[r.status] || r.status; return new TableRow({ children: [cell(r.id, w[0]), cell(r.text, w[1]), cell(label, w[2], { fill: FILL[label], bold: true }), cell(r.steps.length ? r.steps.join(", ") : "-", w[3]), cell(r.why, w[4])] }); })
    ]));
  }

  if (report.scenario) {
    const STEP_LABEL = { passed: "PASS", failed: "FAIL", blocked: "BLOCKED", "not-run": "NOT RUN" };
    const STEP_FILL = { PASS: "E2EFDA", FAIL: "F4B6B6", BLOCKED: "FAD4C0", "NOT RUN": "EEF2F7" };
    const steps = report.scenario.steps || [];
    body.push(heading(`${++section}. Scenario: ${report.scenario.name}`, HeadingLevel.HEADING_1));
    const w = [700, 3300, 2600, 1100, 1660];
    body.push(table(w, [
      headerRow(["Step", "What to do", "Expected result", "Result", "User"], w),
      ...steps.map(s => { const r = STEP_LABEL[s.status] || s.status; return new TableRow({ children: [cell(String(s.n), w[0]), cell(s.action, w[1]), cell(s.expected || "(none given)", w[2]), cell(r, w[3], { fill: STEP_FILL[r], bold: true }), cell(s.user === "B" ? "Second user" : "Main user", w[4])] }); })
    ]));
    for (const s of steps.filter(s => s.status !== "not-run")) {
      const r = STEP_LABEL[s.status] || s.status;
      body.push(heading(`Step ${s.n}: ${r}`, HeadingLevel.HEADING_2));
      body.push(facts([["What to do", s.action], ["Expected result", s.expected || "(none given)"], ["Actual result", s.actual, STEP_FILL[r]], ["User", s.user === "B" ? "Second user" : "Main user"], ["Page", s.page || ""], ["Time", s.time || ""]]));
      if (s.did?.length) { body.push(label("What the tool did")); body.push(...stepList(s.did.map((d, i) => `${i + 1}. ${d}`).join("\n"))); }
      body.push(...await picture(dir, s.screenshot, "Screen at the end of this step. The values that decided the result are marked with a red box."));
    }
  }

  body.push(heading(`${++section}. Bug list`, HeadingLevel.HEADING_1));
  if (bugs.length) {
    body.push(...lines("Bugs are listed module by module, then page by page, most severe first within a page."));
    const w = [900, 1400, 1400, 3160, 1100, 1400];
    body.push(table(w, [
      headerRow(["ID", "Module", "Page", "Title", "Severity", "Frontend or backend"], w),
      ...bugs.map(b => new TableRow({ children: [cell(b.id, w[0]), cell(b.module, w[1]), cell(b.pageName, w[2]), cell(b.title, w[3]), cell(b.severity, w[4], { fill: SEVERITY_FILL[b.severity] }), cell(b.side || "Not clear", w[5])] }))
    ]));
  } else {
    body.push(...lines(report.runnerError ? "No bugs are listed because the test stopped before it could check the application." : "No bugs were found in this test run."));
  }

  if (bugs.length) body.push(heading(`${++section}. Bug details`, HeadingLevel.HEADING_1, true));
  for (const [i, bug] of bugs.entries()) {
    body.push(heading(`${bug.id}: ${bug.title}`, HeadingLevel.HEADING_2, i > 0));
    body.push(facts([
      ["Module", bug.module],
      ["Page name", bug.pageName],
      ["Severity", bug.severity, SEVERITY_FILL[bug.severity]],
      ["Frontend or backend", bug.side || "Not clear", /^Frontend/.test(bug.side) ? "DDEBF7" : /^Backend/.test(bug.side) ? "E4DFEC" : undefined],
      ["Why frontend / backend", bug.sideWhy || ""],
      ["Type", bug.type],
      ["Status", bug.status || "New"],
      ["Page", bug.page || report.target],
      ["Detected at", bug.time || ""],
      ["Occurrences", String(bug.occurrences || 1)]
    ]));
    body.push(label("Description"));
    body.push(...lines(bug.description || bug.actual));
    body.push(label("Steps to reproduce"));
    body.push(...stepList(bug.steps));
    body.push(label("Expected result"));
    body.push(...lines(bug.expected));
    body.push(label("Actual result"));
    body.push(...lines(bug.actual));
    if (bug.evidence) { body.push(label("Evidence")); body.push(...lines(bug.evidence)); }
    if (bug.recommendation) { body.push(label("Suggested fix")); body.push(...lines(bug.recommendation)); }
    body.push(label(bug.expectedScreenshot ? "Actual (screenshot showing the bug)" : "Screenshot showing the bug"));
    const shot = await picture(dir, bug.screenshot, bug.screenshotNote || "Screen at the time the problem was seen.");
    body.push(...(shot.length ? shot : lines("No screenshot was captured for this bug.", { italics: true, color: "5D6877" })));
    if (bug.expectedScreenshot) {
      const good = await picture(dir, bug.expectedScreenshot, bug.expectedNote || "Screen showing what is correct.");
      if (good.length) { body.push(label("Expected (screenshot showing what is correct)")); body.push(...good); }
    }
  }

  body.push(heading(`${++section}. Data verification`, HeadingLevel.HEADING_1, true));
  if (checks.length) {
    const w = [3100, 1260, 2500, 2500];
    body.push(table(w, [
      headerRow(["What was verified", "Result", "Value shown", "Value in source data"], w),
      ...checks.map(c => {
        const result = String(c.result || "unverified").toUpperCase();
        return new TableRow({ children: [
          cell(c.check || "", w[0]), cell(result, w[1], { fill: RESULT_FILL[result] }),
          cell(`${c.derivedValue ?? ""}\n(${c.derivedPage || "?"})`, w[2]), cell(`${c.sourceValue ?? ""}\n(${c.sourcePage || "?"})`, w[3])
        ] });
      })
    ]));
  } else {
    body.push(...lines("No data comparison was recorded in this test run."));
  }

  if (report.sweep?.pages?.length) {
    body.push(heading(`${++section}. Test coverage`, HeadingLevel.HEADING_1, true));
    const s = report.sweep.stats || {};
    body.push(...lines(`Every page that could be reached was opened and every safe button and link on it was clicked once: ${s.pages} pages, ${s.clicks} clicks. ${s.noChange} clicks had no visible effect, ${s.failed} controls could not be clicked, ${s.skipped} were skipped (disabled, destructive, or would change data).${report.sweep.stopped ? ` The sweep stopped early: ${report.sweep.stopped}` : ""} The full list of controls and what each one did is on the Coverage sheet of the Excel file ${report.files?.excel || ""}.`));
    const w = [4560, 1200, 1200, 1200, 1200];
    body.push(table(w, [
      headerRow(["Page", "Clicked", "Did nothing", "Not clickable", "Skipped"], w),
      ...report.sweep.pages.map(p => new TableRow({ children: [
        cell(`${p.title ? `${p.title}\n` : ""}${p.url}`, w[0]), cell(String(p.clicked), w[1]),
        cell(String(p.noChange), w[2], { fill: p.noChange ? "FFF2CC" : undefined }), cell(String(p.failed), w[3], { fill: p.failed ? "FAD4C0" : undefined }), cell(String(p.skipped), w[4])
      ] }))
    ]));
  }

  const pages = (report.pagesVisited || []).filter(p => p.screenshot);
  if (pages.length) {
    body.push(heading(`${++section}. Pages tested`, HeadingLevel.HEADING_1, true));
    for (const p of pages) {
      body.push(label(p.title || p.url));
      body.push(...lines(p.url, { color: "174EA6" }));
      body.push(...await picture(dir, p.screenshot, "Page as it looked when first opened in the test."));
    }
  }

  const doc = new Document({
    creator: "Universal Website QA Agent",
    title: "Bug Report",
    styles: { default: { document: { run: { font: "Calibri", size: 21 } } } },
    sections: [{ properties: { page: { margin: { top: 1440, bottom: 1440, left: 1440, right: 1440 } } }, children: body }]
  });
  const file = path.join(dir, fileName);
  await fs.writeFile(file, await Packer.toBuffer(doc));
  return { file, count: bugs.length };
}
