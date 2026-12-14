import fs from "node:fs/promises";
import path from "node:path";
import { currentUserId } from "./ai-planner.js";
import { userFolder } from "./storage.js";

const esc = value => String(value ?? "").replace(/[&<>"']/g, ch => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[ch]));

export async function writeReport(report, runId) {
  const dir = path.join(userFolder(currentUserId()), runId); // the folder of the user who runs the test
  await fs.mkdir(dir, { recursive: true });
  const jsonPath = path.join(dir, "report.json");
  const htmlPath = path.join(dir, "report.html");
  await fs.writeFile(jsonPath, JSON.stringify(report, null, 2), "utf8");

  const findings = (report.analysis?.findings || []).map(f => `
    <article class="finding">
      <h3>${esc(f.title)} <small>${esc(f.severity)} · ${esc(f.confidence)} confidence</small></h3>
      <p>${esc(f.evidence)}</p><p><b>Recommendation:</b> ${esc(f.recommendation)}</p>
      <p><b>Status:</b> ${f.confirmed ? "Evidence-supported" : "Hypothesis / needs verification"}</p>
    </article>`).join("");
  const actions = (report.history || []).map(a => `
    <tr><td>${esc(a.time)}</td><td>${esc(a.type)}</td><td>${esc(a.label || "")}</td><td>${esc(a.result || "")}</td></tr>`).join("");
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
  <title>Website QA report</title><style>
  body{font:16px system-ui,sans-serif;max-width:1000px;margin:32px auto;padding:0 18px;color:#17202a}
  .meta,article{border:1px solid #ddd;border-radius:10px;padding:16px;margin:12px 0}
  .muted{color:#555}table{width:100%;border-collapse:collapse}td,th{border-bottom:1px solid #ddd;padding:8px;text-align:left;vertical-align:top}
  code{overflow-wrap:anywhere}small{font-weight:normal;color:#555}
  </style></head><body><h1>Universal Website QA report</h1>
  <div class="meta"><p><b>Target:</b> <code>${esc(report.target)}</code></p><p><b>Started:</b> ${esc(report.startedAt)}</p>
  <p><b>Finished:</b> ${esc(report.finishedAt)}</p><p><b>Pages visited:</b> ${esc(report.pagesVisited?.length || 0)}</p>
  <p><b>Actions recorded:</b> ${esc(report.history?.length || 0)}</p>
  <p><b>Sign-in:</b> ${esc(!report.auth?.attempted ? "Not attempted (no credentials supplied)" : report.auth.loggedIn ? "Appears successful" : `Not confirmed. ${report.auth.note || ""}`)}
  · <b>2FA:</b> ${esc(String(report.auth?.twoFactor || "not_required").replace("_", " "))}</p></div>
  ${report.instructions ? `<h2>Your instructions</h2><div class="meta"><p>${esc(report.instructions)}</p>
  <p><b>Result:</b> ${esc(report.analysis?.instruction ? `${report.analysis.instruction.status.toUpperCase()}. ${report.analysis.instruction.details}` : "Not evaluated (the scan stopped before analysis).")}</p></div>` : ""}
  ${(report.observations || []).length ? `<h2>What the AI noted</h2><ul>${report.observations.map(o => `<li><code>${esc(o.page)}</code>: ${esc(o.note)}</li>`).join("")}</ul>` : ""}
  ${(report.analysis?.dataChecks || []).length ? `<h2>Data checks</h2><table><thead><tr><th>What was verified</th><th>Result</th><th>Value shown</th><th>Value found at source</th></tr></thead><tbody>${
    report.analysis.dataChecks.map(c => `<tr><td>${esc(c.check)}</td><td><b>${esc(String(c.result || "").toUpperCase())}</b></td><td>${esc(c.derivedValue)}<br><small>${esc(c.derivedPage)}</small></td><td>${esc(c.sourceValue)}<br><small>${esc(c.sourcePage)}</small></td></tr>`).join("")
  }</tbody></table>` : ""}
  <h2>AI analysis</h2><p>${esc(report.analysis?.summary || "No analysis available.")}</p>${findings || "<p>No findings returned.</p>"}
  <h2>Browser errors</h2><ul>${(report.consoleErrors || []).map(e => `<li>${esc(e)}</li>`).join("")}</ul>
  <h2>Failed HTTP responses</h2><ul>${(report.httpErrors || []).map(e => `<li>${esc(e)}</li>`).join("")}</ul>
  <h2>Action history</h2><table><thead><tr><th>Time</th><th>Action</th><th>Control</th><th>Result</th></tr></thead><tbody>${actions}</tbody></table>
  <p class="muted">AI findings are not automatically confirmed defects. Review evidence and reproduce before filing bugs.</p></body></html>`;
  await fs.writeFile(htmlPath, html, "utf8");
  return { directory: dir, jsonPath, htmlPath };
}
