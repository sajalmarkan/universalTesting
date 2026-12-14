// Excel sheet and Word report for a code review: one row / section per security finding, with file, line and code.
import path from "node:path";
import fs from "node:fs/promises";
import ExcelJS from "exceljs";
import { BorderStyle, Document, HeadingLevel, Packer, Paragraph, ShadingType, Table, TableCell, TableRow, TextRun, WidthType } from "docx";
import { REQ_KINDS, reqResultLabel, reqResultDetail, reqResultTone } from "./requirements.js";
import { saveWorkbook } from "./excel.js";

// The requirement document's results: which kinds of check ran (browser test, code, backend code, frontend code).
const reqKinds = review => REQ_KINDS.filter(([k]) => (review.requirements?.items || []).some(i => i.results?.[k]));
const TONE_FILL = { good: "E2EFDA", bad: "F4B6B6", warn: "FFF2CC" };

const FILL = { Critical: "F4B6B6", High: "FAD4C0", Medium: "FFF2CC", Low: "E2EFDA" };
const where = f => f.line ? `${f.file}:${f.lines.join(", ")}` : f.file;
const STATUS = { passed: "Passed", failed: "Failed", timeout: "Timed out", stopped: "Stopped" };
const AI_STATUS = { passed: "Passed", bug: "Found a bug", discarded: "Test discarded", skipped: "Not testable", error: "Could not run", stopped: "Stopped" };
const commitText = c => `${c.hash} by ${c.author} on ${c.date}: ${c.subject}`;
function runText(review) {
  if (!review.run) return "No: the code was only read";
  const t = review.run.tests;
  return review.run.steps.map(s => `${s.name}: ${STATUS[s.status] || s.status}`).join(", ")
    + (t && t.passed !== null ? ` | Tests: ${t.passed} passed, ${t.failed} failed` : "")
    + (review.run.coverage ? ` | Line coverage ${review.run.coverage.lines}%` : "");
}
function aiTestsText(review) {
  if (!review.aiTests) return "Off";
  const r = review.aiTests.results;
  if (!r.length) return "On, but no test was written (see the notes)";
  const n = s => r.filter(x => x.status === s).length;
  return `${r.length} file(s) with ${review.aiTests.framework}: ${n("passed")} passed, ${n("bug")} found a bug, ${n("discarded") + n("skipped") + n("error")} not usable. Tests saved in the generated-tests folder.`;
}
function styleTable(sheet) {
  sheet.getRow(1).eachCell(cell => { cell.font = { bold: true, color: { argb: "FFFFFFFF" } }; cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F3864" } }; });
  sheet.eachRow((row, n) => { if (n > 1) row.alignment = { vertical: "top", wrapText: true }; });
}

export async function writeReviewSheet(review, dir, fileName) {
  const book = new ExcelJS.Workbook();
  book.creator = "Universal Website QA Agent";
  book.created = new Date();
  const sheet = book.addWorksheet("Findings", { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.columns = [
    { header: "ID", key: "id", width: 10 },
    { header: "Severity", key: "severity", width: 11 },
    { header: "Type (OWASP)", key: "type", width: 30 },
    { header: "Title", key: "title", width: 46 },
    { header: "File", key: "file", width: 44 },
    { header: "Line(s)", key: "lines", width: 14 },
    { header: "Code", key: "code", width: 70 },
    { header: "Why it is a problem", key: "why", width: 60 },
    { header: "How to fix", key: "fix", width: 55 },
    { header: "Found by", key: "source", width: 18 },
    { header: "Status", key: "status", width: 14 }
  ];
  for (const f of review.findings) sheet.addRow({ ...f, lines: f.line ? f.lines.join(", ") : "-", status: "Open" });
  if (!review.findings.length) sheet.addRow({ id: "-", title: "No problems were found by the checks that ran." });
  sheet.getRow(1).eachCell(cell => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F3864" } };
  });
  sheet.eachRow((row, n) => {
    if (n === 1) return;
    row.alignment = { vertical: "top", wrapText: true };
    row.getCell("code").font = { name: "Consolas", size: 9 };
    const sev = row.getCell("severity");
    if (FILL[sev.value]) sev.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF" + FILL[sev.value] } };
  });
  sheet.autoFilter = { from: "A1", to: { row: 1, column: sheet.columns.length } };

  const summary = book.addWorksheet("Summary");
  summary.columns = [{ width: 26 }, { width: 100 }];
  const rows = [
    ["Project folder", review.folder],
    ["What was reviewed", review.what],
    ["Branch", review.branch || "-"],
    ...(review.commit ? [["Commit reviewed", commitText(review.commit)]] : []),
    ["Compared with", review.base ? `${review.base} (common commit ${review.mergeBase.slice(0, 10)})` : "-"],
    ["Code run", runText(review)],
    ["AI unit tests", aiTestsText(review)],
    ["Files reviewed", review.filesReviewed],
    ["Lines reviewed", review.linesReviewed],
    ["Findings", `${review.findings.length}: ${Object.entries(review.counts).map(([k, v]) => `${v} ${k}`).join(", ")}`],
    ["AI review", review.ai ? (review.ai.used ? `On (${review.ai.provider}): ${review.ai.reviewed} of ${review.ai.total} file(s)` : "On, but did not run") : "Off: only the local checks ran, no code left this computer"],
    ["Started", review.startedAt || ""],
    ["Finished", review.finishedAt || ""],
    ...review.notes.map(n => ["Note", n])
  ];
  for (const r of rows) summary.addRow(r);
  summary.getColumn(1).font = { bold: true };
  summary.eachRow(row => { row.alignment = { vertical: "top", wrapText: true }; });
  const files = book.addWorksheet("Files reviewed");
  files.columns = [{ header: "File", key: "path", width: 70 }, { header: "Change", key: "status", width: 20 }, { header: "Changed lines", key: "changedLines", width: 16 }];
  for (const f of review.files) files.addRow({ ...f, changedLines: f.changedLines ?? "whole file" });
  files.getRow(1).font = { bold: true };
  if (review.run) {
    const steps = book.addWorksheet("Checks run", { views: [{ state: "frozen", ySplit: 1 }] });
    steps.columns = [{ header: "Check", key: "name", width: 18 }, { header: "Command", key: "command", width: 40 }, { header: "Result", key: "status", width: 12 }, { header: "Summary", key: "summary", width: 50 }, { header: "Time (s)", key: "secs", width: 10 }, { header: "End of the output", key: "output", width: 100 }];
    for (const s of review.run.steps) steps.addRow({ ...s, status: STATUS[s.status] || s.status, secs: Math.round(s.ms / 1000) });
    styleTable(steps);
    steps.eachRow((row, n) => { if (n > 1) { row.getCell("output").font = { name: "Consolas", size: 9 }; const c = row.getCell("status"); c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: c.value === "Passed" ? "FFE2EFDA" : "FFF4B6B6" } }; } });
  }
  if (review.aiTests?.results?.length) {
    const t = book.addWorksheet("AI unit tests", { views: [{ state: "frozen", ySplit: 1 }] });
    t.columns = [{ header: "Source file", key: "source", width: 46 }, { header: "Test file written", key: "test", width: 50 }, { header: "Result", key: "status", width: 18 }, { header: "Passed", key: "passed", width: 9 }, { header: "Failed", key: "failed", width: 9 }, { header: "Note", key: "note", width: 70 }];
    for (const r of review.aiTests.results) t.addRow({ ...r, status: AI_STATUS[r.status] || r.status });
    styleTable(t);
  }
  if (review.requirements?.items?.length) {
    const kinds = reqKinds(review);
    const rq = book.addWorksheet("Requirements", { views: [{ state: "frozen", ySplit: 1 }] });
    rq.columns = [{ header: "Requirement", key: "id", width: 13 }, { header: "What it says", key: "text", width: 55 },
      ...kinds.flatMap(([k, label]) => [{ header: label, key: k, width: 17 }, { header: `${label}: details`, key: `${k}Detail`, width: 60 }])];
    for (const item of review.requirements.items) {
      const row = rq.addRow({ id: item.id, text: item.text, ...Object.fromEntries(kinds.flatMap(([k]) => [[k, reqResultLabel(item.results?.[k])], [`${k}Detail`, reqResultDetail(item.results?.[k])]])) });
      for (const [k] of kinds) {
        const fill = TONE_FILL[reqResultTone(item.results?.[k])];
        if (fill) row.getCell(k).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF" + fill } };
        row.getCell(k).font = { bold: true };
      }
    }
    styleTable(rq);
  }
  const file = path.join(dir, fileName);
  await saveWorkbook(book, file);
  return file;
}

const thin = { style: BorderStyle.SINGLE, size: 4, color: "B9C3D0" };
const borders = { top: thin, bottom: thin, left: thin, right: thin };
const run = (t, o = {}) => new TextRun({ text: String(t ?? ""), font: o.mono ? "Consolas" : "Calibri", size: o.mono ? 17 : 21, ...o });
const para = (t, o = {}) => String(t ?? "-").split(/\r?\n/).map(line => new Paragraph({ spacing: { after: o.mono ? 0 : 60 }, children: [run(line || " ", o)] }));
const cell = (t, w, o = {}) => new TableCell({ width: { size: w, type: WidthType.DXA }, borders, margins: { top: 60, bottom: 60, left: 100, right: 100 }, shading: o.fill ? { type: ShadingType.CLEAR, color: "auto", fill: o.fill } : undefined, children: para(t, o) });
const facts = pairs => new Table({ width: { size: 9360, type: WidthType.DXA }, columnWidths: [2300, 7060], rows: pairs.map(([k, v, fill]) => new TableRow({ children: [cell(k, 2300, { fill: "EEF2F7", bold: true }), cell(v, 7060, { fill })] })) });
const heading = (t, level) => new Paragraph({ heading: level, spacing: { before: 240, after: 120 }, children: [new TextRun({ text: t, font: "Calibri" })] });

export async function writeReviewDoc(review, dir, fileName) {
  const body = [
    heading(review.run ? "Code review and test report" : "Code security review", HeadingLevel.TITLE),
    facts([
      ["Project", review.folder],
      ["What was reviewed", review.what],
      ["Branch", review.branch || "-"],
      ...(review.commit ? [["Commit reviewed", commitText(review.commit)]] : []),
      ["Compared with", review.base || "-"],
      ["Code run", runText(review)],
      ["AI unit tests", aiTestsText(review)],
      ["Files / lines reviewed", `${review.filesReviewed} files, ${review.linesReviewed} lines`],
      ["Findings", `${review.findings.length}: ${Object.entries(review.counts).map(([k, v]) => `${v} ${k}`).join(", ")}`],
      ["AI review", review.ai ? (review.ai.used ? `On (${review.ai.provider})` : "On, but did not run") : "Off: only local checks, no code left the computer"],
      ["Date", review.finishedAt || ""]
    ]),
    ...review.notes.map(n => new Paragraph({ spacing: { before: 80 }, children: [run(`Note: ${n}`, { italics: true, color: "5D6877" })] }))
  ];
  if (review.run?.steps?.length) {
    const w = [1800, 3000, 1200, 3360];
    body.push(heading("Checks run", HeadingLevel.HEADING_1), new Table({
      width: { size: 9360, type: WidthType.DXA }, columnWidths: w,
      rows: [new TableRow({ tableHeader: true, children: ["Check", "Command", "Result", "Summary"].map((t, i) => cell(t, w[i], { fill: "1F3864", bold: true, color: "FFFFFF" })) }),
        ...review.run.steps.map(s => new TableRow({ children: [cell(s.name, w[0]), cell(s.command, w[1], { mono: true }), cell(STATUS[s.status] || s.status, w[2], { fill: s.status === "passed" ? "E2EFDA" : "F4B6B6", bold: true }), cell(s.summary, w[3])] }))]
    }));
  }
  if (review.aiTests?.results?.length) {
    const w = [3300, 1600, 4460];
    body.push(heading("Unit tests written by the AI", HeadingLevel.HEADING_1), new Table({
      width: { size: 9360, type: WidthType.DXA }, columnWidths: w,
      rows: [new TableRow({ tableHeader: true, children: ["Source file", "Result", "Note"].map((t, i) => cell(t, w[i], { fill: "1F3864", bold: true, color: "FFFFFF" })) }),
        ...review.aiTests.results.map(r => new TableRow({ children: [cell(r.source, w[0]), cell(AI_STATUS[r.status] || r.status, w[1], { bold: true }), cell(r.note, w[2])] }))]
    }));
  }
  if (review.requirements?.items?.length) {
    const kinds = reqKinds(review);
    const items = review.requirements.items;
    const label = review.requirements.source ? `Requirements: ${review.requirements.source}` : "Requirements";
    body.push(heading(label, HeadingLevel.HEADING_1));
    for (const [k, name] of kinds) {
      const n = s => items.filter(i => reqResultTone(i.results?.[k]) === s).length;
      body.push(new Paragraph({ spacing: { after: 60 }, children: [run(`${name}: ${n("good")} of ${items.length} met or implemented, ${n("bad")} not met or going against the requirement, ${n("warn")} partly or not verified.`)] }));
    }
    const idW = 1100, textW = kinds.length > 1 ? 2860 : 4260;
    const kindW = Math.floor((9360 - idW - textW) / Math.max(1, kinds.length));
    const w = [idW, textW, ...kinds.map(() => kindW)];
    body.push(new Table({
      width: { size: 9360, type: WidthType.DXA }, columnWidths: w,
      rows: [new TableRow({ tableHeader: true, children: ["ID", "Requirement", ...kinds.map(([, n]) => n)].map((t, i) => cell(t, w[i], { fill: "1F3864", bold: true, color: "FFFFFF" })) }),
        ...items.map(i => new TableRow({ children: [cell(i.id, w[0], { bold: true }), cell(i.text, w[1]), ...kinds.map(([k], j) => cell(`${reqResultLabel(i.results?.[k])}${reqResultDetail(i.results?.[k]) ? `\n${reqResultDetail(i.results?.[k])}` : ""}`, w[2 + j], { fill: TONE_FILL[reqResultTone(i.results?.[k])] }))] }))]
    }));
  }
  if (review.findings.length) {
    const w = [1000, 1100, 3900, 3360];
    body.push(heading("Summary", HeadingLevel.HEADING_1), new Table({
      width: { size: 9360, type: WidthType.DXA }, columnWidths: w,
      rows: [new TableRow({ tableHeader: true, children: ["ID", "Severity", "Title", "Where"].map((t, i) => cell(t, w[i], { fill: "1F3864", bold: true, color: "FFFFFF" })) }),
        ...review.findings.map(f => new TableRow({ children: [cell(f.id, w[0]), cell(f.severity, w[1], { fill: FILL[f.severity], bold: true }), cell(f.title, w[2]), cell(where(f), w[3])] }))]
    }));
    body.push(heading("Findings", HeadingLevel.HEADING_1));
    for (const f of review.findings) {
      body.push(heading(`${f.id}: ${f.title}`, HeadingLevel.HEADING_2));
      body.push(facts([["Severity", f.severity, FILL[f.severity]], ["Type", f.type], ["Where", where(f)], ["Found by", f.source]]));
      body.push(new Paragraph({ spacing: { before: 120, after: 40 }, children: [run("Code", { bold: true, color: "1F3864" })] }), ...para(f.code, { mono: true }));
      body.push(new Paragraph({ spacing: { before: 120, after: 40 }, children: [run("Why it is a problem", { bold: true, color: "1F3864" })] }), ...para(f.why));
      body.push(new Paragraph({ spacing: { before: 120, after: 40 }, children: [run("How to fix", { bold: true, color: "1F3864" })] }), ...para(f.fix));
    }
  } else {
    body.push(new Paragraph({ spacing: { before: 200 }, children: [run("No problems were found by the checks that ran.", { bold: true })] }));
  }
  const doc = new Document({ sections: [{ properties: { page: { margin: { top: 1440, bottom: 1440, left: 1440, right: 1440 } } }, children: body }] });
  const file = path.join(dir, fileName);
  await fs.writeFile(file, await Packer.toBuffer(doc));
  return file;
}
