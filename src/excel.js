import ExcelJS from "exceljs";
import path from "node:path";
import fs from "node:fs/promises";
import { REQUIREMENT_LABEL } from "./requirements.js";

const short = (text, max) => {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

function pathOf(url) {
  try { const u = new URL(url); return u.pathname + (u.search ? "?…" : ""); } catch { return url; }
}

/** Steps a person follows to reach the state where the problem was seen. */
function reproductionSteps(report, issue, finalStep) {
  const steps = [`Open ${report.target} in a browser.`];
  const signedIn = report.auth?.attempted && issue.phase === "explore" && report.auth.loggedIn;
  if (issue.phase === "sign-in") {
    steps.push("Enter the test account email / username in the sign-in form and submit it (enter the password and 2FA code if asked).");
  } else if (signedIn) {
    steps.push("Sign in with the test account (email, password, and the 2FA code if asked).");
  }
  for (const step of issue.steps || []) steps.push(step);
  if (finalStep) steps.push(finalStep);
  return steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
}

/** Best available picture for a page: one taken when the AI reported a problem there, else the page itself. */
function shotFor(report, url) {
  const key = u => { try { const x = new URL(u, report.target); return x.pathname.replace(/\/+$/, "") || "/"; } catch { return String(u || ""); } };
  const noted = [...(report.observations || [])].reverse();
  const pages = report.pagesVisited || [];
  const samePath = list => list.find(e => e.screenshot && key(e.page || e.url) === key(url));
  const hit = url ? samePath(noted) || samePath(pages) : null;
  if (hit) return hit.screenshot;
  return noted.find(o => o.screenshot)?.screenshot || [...pages].reverse().find(p => p.screenshot)?.screenshot || "";
}

/** Every screenshot file taken in this scan, so a file name coming back from the AI can be checked. */
function knownShots(report) {
  return new Set([
    ...(report.observations || []), ...(report.coverage || []), ...(report.pagesVisited || []), ...(report.issues || [])
  ].map(e => e.screenshot).filter(Boolean));
}

/** The screen showing the bug and, when the AI named one, the screen showing what is correct. */
function findingShots(report, finding) {
  const known = knownShots(report);
  const valid = name => { const file = path.basename(String(name || "")); return known.has(file) ? file : ""; };
  const actual = valid(finding.actualScreenshot);
  const expected = valid(finding.expectedScreenshot);
  return {
    screenshot: actual || shotFor(report, finding.page),
    screenshotNote: actual ? "Actual: the screen on which the tester saw the bug. The values the tester read, or the button clicked, are marked with a red box." : "Actual: the page the finding is about (the tester did not single out one screen).",
    expectedScreenshot: expected && expected !== actual ? expected : "",
    expectedNote: "Expected: the screen showing the correct value (marked with a red box where the tester read it)."
  };
}

/** A request address with its record ids and parameter values taken out, so the same call for different records compares equal. */
function shapeOf(url) {
  try {
    const u = new URL(url);
    const idLike = s => /^\d+$/.test(s) || /^[0-9a-f]{8}-[0-9a-f-]{20,}$/i.test(s) || (s.length >= 8 && /\d/.test(s) && /^[A-Za-z0-9_-]+$/.test(s));
    return u.origin + u.pathname.split("/").map(s => (idLike(s) ? "{id}" : s)).join("/");
  } catch { return String(url || ""); }
}

/**
 * The browser records every failed request separately. The same failure repeated for other records or other
 * parameters (five widgets of one lead all answering 429) is one bug, so those entries are merged into one row
 * that lists the requests it covers.
 */
function groupIssues(issues) {
  const groups = new Map();
  const out = [];
  for (const issue of issues) {
    let key = "";
    if (issue.kind === "http-error") key = ["http", issue.status, issue.method, shapeOf(issue.url)].join("|");
    else if (issue.kind === "network-failure") key = ["net", issue.method, shapeOf(issue.url), String(issue.message || "").split(" ")[0]].join("|");
    else if (issue.kind === "console-error" || issue.kind === "javascript-exception") key = [issue.kind, String(issue.message || "").replace(/https?:\/\/\S+/g, "{url}").replace(/[A-Za-z0-9_-]*\d[A-Za-z0-9_-]{5,}/g, "{id}").replace(/\d+/g, "0")].join("|");
    const first = key && groups.get(key);
    if (!first) {
      const copy = { ...issue, variants: issue.url ? [issue.url] : [], shape: issue.url ? shapeOf(issue.url) : "" };
      if (key) groups.set(key, copy);
      out.push(copy);
      continue;
    }
    first.count += issue.count || 1;
    if (issue.url && !first.variants.includes(issue.url)) first.variants.push(issue.url);
    if (!first.screenshot && issue.screenshot) first.screenshot = issue.screenshot;
  }
  return out;
}

/** What an HTTP status means, in everyday words. */
function plainStatus(status, asset) {
  if (asset) return { title: "A file of the page is missing", meaning: "A picture, font or style file of the page could not be loaded, so part of the page may look wrong." };
  const known = {
    400: ["The server refused a request", "The page sent the server something it did not accept, so this action or data did not work."],
    401: ["The server says the user is not logged in", "The server answered that the user is not logged in, so this data or action was refused."],
    403: ["The server says the user is not allowed", "The server refused, saying the user has no permission for this, so this data or action is not available."],
    404: ["Something the page needs was not found", "The page asked the server for something that does not exist, so this part of the page may be empty or broken."],
    429: ["The server says there are too many requests", "The server refused because it got too many requests in a short time, so some data did not load."]
  }[status];
  if (known) return { title: known[0], meaning: known[1] };
  if (status >= 500) return { title: "The server failed", meaning: "The server had an error while handling this, so the data did not load or the action did not work." };
  return { title: "A request was refused", meaning: "A request from the page did not succeed, so some data or an action may not work." };
}

/**
 * Which part of the application a bug belongs to, so it goes to the right developer:
 * the frontend (what runs in the browser: the screens, buttons and layout) or the backend (the server and its data).
 * "(likely)" is added when the evidence points one way without proving it.
 */
const SIDE = { f: "Frontend", b: "Backend", fl: "Frontend (likely)", bl: "Backend (likely)", u: "Not clear" };
const side = (which, why) => ({ side: SIDE[which], sideWhy: why });
const isAsset = issue => ["image", "font", "media", "stylesheet"].includes(issue.resourceType);

function sideOfStatus(status, asset) {
  if (status >= 500) return side("b", `The server itself failed (error ${status}). The page only showed the result.`);
  if (status === 429) return side("b", "The server refused because of its own limit on the number of requests.");
  if (asset) return side("fl", "The page asks for a picture, font or style file that is not there. Usually the address written in the page is wrong; if the address is right, the file is missing on the server.");
  if (status === 401 || status === 403) return side("bl", "The server refused the user. The server's sign-in or permission rules decide this. It is a frontend bug only if the page offers something this user should never see.");
  if (status === 404) return side("u", "The page asked the server for something that does not exist. Either the page asks for the wrong address (frontend) or the server is missing it (backend). The developer can tell from the request in the browser's Network tab.");
  return side("u", "The server did not accept what the page sent. Either the page sends wrong data (frontend) or the server refuses correct data (backend). The developer can tell from the request in the browser's Network tab.");
}

function sideOfIssue(issue) {
  if (issue.kind === "http-error") return sideOfStatus(issue.status, isAsset(issue));
  if (issue.kind === "network-failure") {
    const said = String(issue.message || "");
    if (/ERR_(CONNECTION|TIMED_OUT|NAME_NOT_RESOLVED|EMPTY_RESPONSE|SSL|CERT|ADDRESS_UNREACHABLE)/i.test(said)) return side("b", "The server did not answer at all (it is down, too slow, or its address or certificate is wrong).");
    if (/ERR_ABORTED|ERR_BLOCKED/i.test(said)) return side("fl", "The browser stopped this request itself before the server answered, which usually comes from the page.");
    return side("u", "The request never completed. It is not clear whether the page or the server caused it.");
  }
  if (issue.kind === "console-error" || issue.kind === "javascript-exception") {
    const said = String(issue.message || "");
    const status = Number((said.match(/status of (\d{3})/) || [])[1]);
    if (status) return sideOfStatus(status, false);
    if (/CORS|Access-Control-Allow/i.test(said)) return side("bl", "The browser blocked a request because the server does not allow this site to call it. This is fixed in the server's settings.");
    return side("f", "The error happened in the program that runs in the browser (the page's own code).");
  }
  // Found by a check of the page.
  const key = String(issue.key || "").replace(/^phone-/, "");
  const area = issue.area || "UI";
  if (/^dialog\|/.test(String(issue.message || ""))) return side("u", "Both sides are involved: the server should not store or send back text that can run as code, and the page should show such text as plain text.");
  if (key === "broken-link") return /\b5\d\d\b/.test(String(issue.details || ""))
    ? side("b", "The page the link opens fails on the server.")
    : side("fl", "The link written on the page goes to an address that does not work. Usually the link needs correcting; if the address is right, the missing page is a backend problem.");
  if (area === "UI" || area === "Accessibility") return side("f", "It is about how the screen looks or is built, which is made by the frontend.");
  if (area === "Security") return key === "token-storage"
    ? side("f", "The page's own code decides where the login key is kept in the browser.")
    : side("b", "This is a setting of the server (how it sends pages and cookies), not of the screens.");
  if (area === "Performance") return key === "slow-requests" ? side("b", "The server takes a long time to answer these requests.")
    : key === "heavy-page" ? side("f", "The page's own files (pictures, scripts) are too big.")
    : side("u", "A slow page can come from heavy page files (frontend) or from a slow server (backend). The developer can tell from the browser's Network tab.");
  return side("u", "Either the page does not ask the server correctly (frontend) or the server answers wrongly (backend). The developer can tell from the request in the browser's Network tab.");
}

/** For a finding of the AI tester or a failed test step: the AI's own answer, else what the browser recorded while the step ran. */
function sideOfFinding(report, finding) {
  const why = String(finding.sideWhy || "").replace(/\s+/g, " ").trim().slice(0, 400);
  const said = String(finding.side || "").toLowerCase();
  if (/^front/.test(said)) return side(finding.confidence === "low" ? "fl" : "f", why || "The AI tester judged that the problem is in the page.");
  if (/^back/.test(said)) return side(finding.confidence === "low" ? "bl" : "b", why || "The AI tester judged that the problem is on the server.");
  if (finding.from && finding.to) {
    const during = (report.issues || []).filter(i => [i.at, i.lastAt].some(t => t >= finding.from && t <= finding.to + 1500));
    const call = i => `${i.method || "GET"} ${pathOf(i.url)}`;
    const server = during.find(i => i.kind === "http-error" && (i.status >= 500 || i.status === 429)) || during.find(i => i.kind === "network-failure" && /ERR_(CONNECTION|TIMED_OUT|EMPTY_RESPONSE)/i.test(String(i.message)));
    if (server) return side("b", `While this step ran, the server failed: ${call(server)} ${server.status ? `answered with error ${server.status}` : "did not answer"}.`);
    const refused = during.find(i => i.kind === "http-error" && !isAsset(i));
    if (refused) return side("u", `While this step ran, the server refused a request: ${call(refused)} answered with error ${refused.status}. Either the page sent wrong data (frontend) or the server refused correct data (backend).`);
    const crash = during.find(i => i.kind === "javascript-exception");
    if (crash) return side("f", `While this step ran, the page's own program crashed: ${short(crash.message, 140)}`);
    return side("fl", "No request to the server failed while this step ran, so the server answered normally. The problem is most likely in the page. (If the server answered normally but with wrong data, it is a backend bug: the developer can check.)");
  }
  if (["ui", "accessibility"].includes(String(finding.category || "").toLowerCase())) return side("f", "It is about how the screen looks or is built, which is made by the frontend.");
  return side("u", why || "The test saw the wrong result on the screen but could not see whether the page or the server caused it. The developer can tell from the request in the browser's Network tab.");
}

function fromBrowserIssue(report, issue) {
  const variants = issue.variants || [];
  const many = variants.length > 1;
  const listed = many ? ` The same failure happened for ${variants.length} different requests of this kind:\n${variants.slice(0, 12).map(u => `- ${u}`).join("\n")}${variants.length > 12 ? `\n- and ${variants.length - 12} more` : ""}` : "";
  const tooMany = issue.status === 429 ? " Status 429 means \"too many requests\": the server refused because its request limit was reached. An automated test clicks faster than a person, so first repeat this by hand at normal speed; if it still happens, the limit is too low for normal use." : "";
  const seen = issue.count > 1 ? ` Seen ${issue.count} times in this scan.` : "";
  const where = issue.phase === "sign-in" ? "while signing in" : issue.phase === "page-load" ? "while the site was first loading" : "while the application was being tested";
  const base = {
    ...sideOfIssue(issue),
    page: issue.pageUrl, place: issue.place || null, status: "Observed by the browser", occurrences: issue.count, time: issue.time,
    ...(issue.phase === "sign-in" ? { module: "Sign-in", pageName: "Sign-in page" } : issue.kind === "audit" && issue.area === "Security" && !/^dialog\|/.test(issue.message) ? { module: "Whole site", pageName: "All pages (security settings)" } : {}),
    screenshot: issue.screenshot || shotFor(report, issue.pageUrl),
    screenshotNote: issue.screenshot ? "Screen at the moment the browser recorded the problem." : "Page on which the problem was recorded.",
    description: issue.kind === "http-error"
      ? `A request made by the page failed ${where}. The server answered with status ${issue.status} for ${issue.method} ${issue.url}. ${issue.status >= 500 ? "A 5xx status means the server itself failed to handle the request." : "Anything on the page that depends on this request may be missing, empty or out of date."}${tooMany}${seen}${listed}`
      : issue.kind === "network-failure"
        ? `A request made by the page never completed ${where} (${issue.message}). Content that depends on it will not load.${seen}`
        : `The page reported ${issue.kind === "javascript-exception" ? "an unhandled JavaScript error" : "an error in the browser console"} ${where}: ${issue.message}. Errors like this can leave parts of the page not working.${seen}`
  };
  if (issue.kind === "audit") {
    return {
      ...base,
      title: issue.title,
      type: `${issue.area || "UI"} (${issue.checkName || "automatic check"})`,
      severity: issue.severity || "Low",
      status: issue.checkName === "AI visual check" ? "Seen by the AI on the screenshot of this screen" : "Found by an automatic check",
      steps: reproductionSteps(report, issue, issue.howToSee || "Look at the page: the problem is visible on screen (marked in the screenshot where possible)."),
      expected: issue.expected || "",
      actual: issue.details || issue.title,
      evidence: "See the screenshot.",
      description: issue.details || issue.title,
      screenshotNote: "Actual: the page when the check ran."
    };
  }
  if (issue.kind === "http-error") {
    const asset = isAsset(issue);
    const said = plainStatus(issue.status, asset);
    const place = many ? short(issue.shape.replace(/^https?:\/\/[^/]+/, ""), 60) : short(pathOf(issue.url), 70);
    return {
      ...base,
      title: `${said.title} (error ${issue.status}): ${place}${many ? ` (${variants.length} times)` : ""}`,
      description: `${said.meaning} ${base.description}`,
      type: "HTTP error",
      severity: issue.status >= 500 ? "High" : asset || issue.status === 404 ? "Low" : "Medium",
      steps: reproductionSteps(report, issue, `Open DevTools (F12) > Network and look for the ${issue.method} request to ${issue.url}.`),
      expected: asset ? "The file loads." : "The data loads and the page works normally.",
      actual: `${said.meaning} Technical detail: ` + (many ? `The server answered ${issue.status} for ${variants.length} ${issue.method} requests to ${issue.shape}.${seen}${listed}` : `The server answered ${issue.status} for ${issue.method} ${issue.url}.${seen}`),
      evidence: `Browser network log: ${issue.method} ${issue.url} returned ${issue.status}. See the screenshot.`
    };
  }
  if (issue.kind === "network-failure") {
    return {
      ...base,
      title: `The page could not reach the server: ${short(pathOf(issue.url), 70)}`,
      type: "Network failure",
      severity: "Medium",
      steps: reproductionSteps(report, issue, `Open DevTools (F12) > Network and look for the ${issue.method} request to ${issue.url}.`),
      expected: "The page gets its data from the server.",
      actual: `The page asked the server for something but never got an answer, so the part of the page that needs it may stay empty or not work. Technical detail: ${issue.message}.${seen}`,
      evidence: `Browser network log: ${issue.method} ${issue.url} did not complete. See the screenshot.`
    };
  }
  const exception = issue.kind === "javascript-exception";
  return {
    ...base,
    title: `${exception ? "The page's program crashed" : "The page reported a program error"}: ${short(issue.message, 80)}`,
    type: exception ? "JavaScript exception" : "Console error",
    severity: exception ? "High" : "Medium",
    steps: reproductionSteps(report, issue, "Open DevTools (F12) > Console and read the error."),
    expected: "The page runs without program errors.",
    actual: `${exception ? "Part of the page's program stopped with an error." : "The page's program wrote an error message."} This can make buttons or parts of the page stop working. Error text: ${issue.message}${seen}`,
    evidence: "Browser console at the time of the test. See the screenshot."
  };
}

function fromFinding(report, finding) {
  const own = Array.isArray(finding.steps) ? finding.steps.map(s => String(s).replace(/^\s*\d+[.)]\s*/, "")).filter(Boolean) : [];
  const explore = { phase: "explore", steps: own };
  const cap = s => { const v = String(s || "medium").toLowerCase(); return v.charAt(0).toUpperCase() + v.slice(1); };
  return {
    title: short(finding.title || "AI finding", 120),
    type: finding.category ? `${cap(finding.category)} (AI tester)` : "AI finding",
    severity: cap(finding.severity),
    ...sideOfFinding(report, finding),
    status: finding.confirmed ? "AI finding, supported by evidence" : "AI hypothesis, needs verification",
    page: finding.page || report.target,
    steps: own.length ? reproductionSteps(report, explore, "") : reproductionSteps(report, explore, "Steps were not determined: see the action history on the Scan summary sheet."),
    expected: finding.expected || "",
    actual: finding.actual || finding.evidence || "",
    evidence: finding.evidence || "",
    recommendation: finding.recommendation || "",
    occurrences: 1,
    time: report.finishedAt,
    description: finding.description || [finding.actual, finding.evidence].filter(Boolean).join(" "),
    ...findingShots(report, finding)
  };
}

const pretty = text => String(text || "").replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim().replace(/\b[a-z]/g, c => c.toUpperCase());

/** Module and page name for a bug, from the site menu item and heading recorded on that page, else from its address. */
function placeOf(report, url, place) {
  let parsed = null;
  try { parsed = new URL(url, report.target); } catch {}
  const pathKey = u => { try { const x = new URL(u, report.target); return x.origin + (x.pathname.replace(/\/+$/, "") || "/"); } catch { return ""; } };
  const pages = report.pagesVisited || [];
  const known = place || (parsed && (pages.find(p => p.url === parsed.href.split("#")[0]) || pages.find(p => pathKey(p.url) === pathKey(parsed.href)))) || {};
  const segments = parsed ? parsed.pathname.split("/").filter(Boolean).filter(s => !/\d/.test(s) || s.length < 4) : [];
  const titlePart = String(known.title || "").split(/\s[|\-–—:]\s/)[0].trim();
  const module = known.nav || (segments[0] ? pretty(segments[0]) : "") || known.heading || titlePart || "Home";
  const pageName = known.heading || (segments.length ? pretty(segments[segments.length - 1]) : "") || (known.nav ? module : titlePart) || module;
  return { module: short(module, 40), pageName: short(pageName, 60) };
}

export function collectIssues(report) {
  const rows = [];
  if (report.auth?.attempted && report.auth.loggedIn === false) {
    rows.push({
      title: "Sign-in with the supplied test account did not complete",
      module: "Sign-in", pageName: "Sign-in page",
      type: "Sign-in",
      ...side("u", "The sign-in did not complete. It is not clear whether the sign-in screen or the server refused it; check any failed request listed for the Sign-in module."),
      severity: "High",
      status: "Observed by the browser",
      page: report.pagesVisited?.[0]?.url || report.target,
      steps: reproductionSteps(report, { phase: "sign-in", steps: [] }, "Check whether the account lands on the signed-in area."),
      expected: "The account is signed in and the application opens.",
      actual: report.auth.note || "The sign-in form was still showing after the credentials were submitted.",
      evidence: "Action history on the Scan summary sheet.",
      recommendation: "Sign in by hand with the same account. If that works, the scanner's sign-in helper needs adjusting for this site, not the site.",
      occurrences: 1,
      time: report.startedAt,
      description: `The test account could not be signed in, so the application behind the login could not be tested. ${report.auth.note || ""}`,
      screenshot: shotFor(report, ""),
      screenshotNote: "Screen after the sign-in attempt."
    });
  }
  if (report.registration && report.registration.status !== "registered") {
    rows.push({
      title: "A new test account could not be registered",
      module: "Registration", pageName: "Registration page",
      type: "Registration",
      ...side("u", "The registration did not complete. It is not clear whether the registration screen or the server stopped it."),
      severity: "High",
      status: "Observed during the test",
      page: report.pagesVisited?.[0]?.url || report.target,
      steps: reproductionSteps(report, { phase: "sign-in", steps: [] }, `Try to register a new account with ${report.registration.email}.`).replace(/2\. Enter the test account[^\n]*\n/, "").replace(/^3\. /m, "2. "),
      expected: "A new account can be registered and used to enter the application.",
      actual: report.registration.note || "The registration did not complete.",
      evidence: "Registration entries in the action history on the Scan summary sheet.",
      recommendation: "Register by hand with the same email. If that works, the site needs a step the test cannot do by itself (robot check, phone code, approval by an administrator).",
      occurrences: 1,
      time: report.startedAt,
      description: `The test tried to create a new account with ${report.registration.email} because the application could not be entered without one. ${report.registration.note || ""}`,
      screenshot: shotFor(report, ""),
      screenshotNote: "Screen after the registration attempt."
    });
  }
  const verdict = report.analysis?.instruction;
  if (verdict && verdict.status !== "passed") {
    const failed = verdict.status === "failed";
    rows.push({
      title: failed ? "Requested check failed" : "Requested check could not be verified",
      type: "Tester instruction",
      ...side("u", "The check you asked for did not hold. The test saw the result on the screen but not which side caused it."),
      severity: failed ? "High" : "Medium",
      status: failed ? "AI verdict: failed" : "AI verdict: inconclusive",
      page: report.pagesVisited?.[report.pagesVisited.length - 1]?.url || report.target,
      steps: reproductionSteps(report, { phase: "explore", steps: report.trail || [] }, `Check: ${short(report.instructions, 400)}`),
      expected: short(report.instructions, 600),
      actual: verdict.details,
      evidence: (report.observations || []).map(o => `${pathOf(o.page)}: ${o.note}`).join("\n").slice(0, 2000),
      recommendation: failed ? "" : "Re-run with more steps (MAX_STEPS) or more specific instructions.",
      occurrences: 1,
      time: report.finishedAt,
      description: `The tester asked for: "${short(report.instructions, 400)}". ${failed ? "The test found that this does not hold." : "The test could not confirm this."} ${verdict.details}`,
      screenshot: shotFor(report, ""),
      screenshotNote: "Last screen reached in the test."
    });
  }
  for (const issue of groupIssues(report.issues || [])) {
    const row = fromBrowserIssue(report, issue);
    rows.push(row);
  }
  for (const finding of report.analysis?.findings || []) rows.push(fromFinding(report, finding));
  // Filed module by module, page by page, most severe first within a page. Modules follow the order in which the test visited them.
  const rank = { Critical: 0, High: 1, Medium: 2, Low: 3 };
  for (const row of rows) Object.assign(row, { ...placeOf(report, row.page, row.place), ...(row.module ? { module: row.module, pageName: row.pageName || row.module } : {}) });
  const order = new Map();
  for (const p of report.pagesVisited || []) { const m = placeOf(report, p.url, p).module; if (!order.has(m)) order.set(m, order.size); }
  const fixed = { "Sign-in": -2, Registration: -1, "Whole site": 9999 };
  const at = m => fixed[m] ?? order.get(m) ?? 5000;
  rows.sort((a, b) => at(a.module) - at(b.module) || a.module.localeCompare(b.module) || a.pageName.localeCompare(b.pageName) || String(a.page).localeCompare(String(b.page)) || (rank[a.severity] ?? 2) - (rank[b.severity] ?? 2));
  return rows.map(({ place, ...row }, i) => ({ id: `BUG-${String(i + 1).padStart(3, "0")}`, ...row }));
}

/** A PNG file from the scan folder with its pixel size, or null. */
async function readPng(dir, file) {
  try {
    const data = await fs.readFile(path.join(dir, path.basename(file)));
    if (data.length < 24 || data.toString("ascii", 1, 4) !== "PNG") return null;
    return { data, width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  } catch {
    return null;
  }
}

const FILL = { Critical: "FFF4B6B6", High: "FFFAD4C0", Medium: "FFFFF2CC", Low: "FFE2EFDA" };

/**
 * Saves a workbook without ever leaving an empty or half-written file behind. The workbook is written to a temporary
 * file next to the real one and takes its place only when it is complete. Writing straight to the real file empties it
 * first, so a server that stopped at that moment left a 0-byte sheet, even though a good earlier copy had been there.
 */
export async function saveWorkbook(book, file) {
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(temp, Buffer.from(await book.xlsx.writeBuffer()));
    await fs.rename(temp, file);
  } catch (err) {
    await fs.rm(temp, { force: true }).catch(() => {});
    if (["EBUSY", "EPERM", "EACCES"].includes(err.code)) throw new Error(`${path.basename(file)} could not be replaced. Close it if it is open in Excel. (${err.code})`);
    throw err;
  }
}

/** "rows" is given only when a sheet is made again from bugs that were already worked out (scripts/recover-sheet.mjs). */
export async function writeIssueSheet(report, dir, fileName = "issues.xlsx", rows = collectIssues(report)) {
  const book = new ExcelJS.Workbook();
  book.creator = "Universal Website QA Agent";
  book.created = new Date();

  const sheet = book.addWorksheet("Issues", { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.columns = [
    { header: "ID", key: "id", width: 10 },
    { header: "Module", key: "module", width: 20 },
    { header: "Page", key: "pageName", width: 24 },
    { header: "Title", key: "title", width: 46 },
    { header: "Description", key: "description", width: 56 },
    { header: "Severity", key: "severity", width: 11 },
    { header: "Frontend or backend", key: "side", width: 18 },
    { header: "Why frontend / backend", key: "sideWhy", width: 44 },
    { header: "Type", key: "type", width: 20 },
    { header: "Status", key: "status", width: 26 },
    { header: "Page URL", key: "page", width: 44 },
    { header: "Steps to reproduce", key: "steps", width: 70 },
    { header: "Expected result", key: "expected", width: 36 },
    { header: "Actual result", key: "actual", width: 54 },
    { header: "Evidence", key: "evidence", width: 40 },
    { header: "Recommendation", key: "recommendation", width: 40 },
    { header: "Occurrences", key: "occurrences", width: 12 },
    { header: "Detected at", key: "time", width: 24 },
    { header: "Actual screenshot (shows the bug)", key: "shot", width: 48 },
    { header: "Expected screenshot (shows what is correct)", key: "shot2", width: 48 }
  ];
  for (const row of rows) sheet.addRow(row);
  if (!rows.length) sheet.addRow({ id: "-", title: "No issues were detected in this scan." });

  sheet.getRow(1).eachCell(cell => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F3864" } };
    cell.alignment = { vertical: "middle" };
  });
  sheet.eachRow((row, n) => {
    if (n === 1) return;
    row.alignment = { vertical: "top", wrapText: true };
    const cell = row.getCell("severity");
    if (FILL[cell.value]) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: FILL[cell.value] } };
    const where = row.getCell("side");
    const tint = /^Frontend/.test(where.value) ? "FFDDEBF7" : /^Backend/.test(where.value) ? "FFE4DFEC" : where.value ? "FFEEF2F7" : "";
    if (tint) { where.fill = { type: "pattern", pattern: "solid", fgColor: { argb: tint } }; where.font = { bold: true }; }
  });
  sheet.autoFilter = { from: "A1", to: { row: 1, column: sheet.columns.length } };

  // Screenshots: small ones in the bug's own row (actual, and expected when there is one),
  // and full-size ones on the "Screenshots" sheet under "ACTUAL" and "EXPECTED" headings.
  const shots = book.addWorksheet("Screenshots");
  shots.columns = [{ width: 14 }, { width: 120 }];
  const columnIndex = key => sheet.columns.findIndex(c => c.key === key); // zero-based
  let line = 1; // next free row on the Screenshots sheet
  let embedded = 0;
  const small = 320;
  const big = 840;
  for (const [i, bug] of rows.entries()) {
    const row = sheet.getRow(i + 2);
    const actual = bug.screenshot ? await readPng(dir, bug.screenshot) : null;
    const expected = bug.expectedScreenshot ? await readPng(dir, bug.expectedScreenshot) : null;
    row.getCell("shot").value = actual ? "" : "No screenshot captured";
    row.getCell("shot2").value = expected ? "" : "Not applicable: the bug is fully visible in the actual screenshot";
    if (!actual && !expected) continue;
    embedded++;
    const first = line;
    const title = shots.getRow(line);
    title.getCell(1).value = bug.id;
    title.getCell(2).value = `${bug.title}  (${bug.severity})`;
    title.font = { bold: true, size: 13 };
    line += 1;
    for (const [image, key, heading, caption, result] of [
      [actual, "shot", "ACTUAL", bug.screenshotNote || "Screen showing the bug.", bug.actual],
      [expected, "shot2", "EXPECTED", bug.expectedNote || "Screen showing what is correct.", bug.expected]
    ]) {
      if (!image) continue;
      const id = book.addImage({ buffer: image.data, extension: "png" });
      const smallHeight = Math.round(small * image.height / image.width);
      sheet.addImage(id, { tl: { col: columnIndex(key) + 0.05, row: i + 1 + 0.05 }, ext: { width: small, height: smallHeight }, editAs: "oneCell" });
      row.height = Math.max(row.height || 0, Math.round(smallHeight * 0.75) + 12);
      const head = shots.getRow(line);
      head.getCell(1).value = heading;
      head.getCell(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
      head.getCell(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: heading === "ACTUAL" ? "FFC0392B" : "FF1E8449" } };
      head.getCell(2).value = `${heading === "ACTUAL" ? "Actual result" : "Expected result"}: ${short(result, 400)}`;
      head.getCell(2).font = { bold: true };
      head.getCell(2).alignment = { wrapText: true, vertical: "top" };
      head.height = 32;
      shots.getRow(line + 1).getCell(2).value = caption;
      shots.getRow(line + 1).getCell(2).font = { italic: true, color: { argb: "FF5D6877" } };
      const bigHeight = Math.round(big * image.height / image.width);
      shots.addImage(id, { tl: { col: 1, row: line + 1.2 }, ext: { width: big, height: bigHeight }, editAs: "oneCell" });
      line += Math.ceil(bigHeight / 20) + 4;
    }
    const link = row.getCell("id");
    link.value = { text: bug.id, hyperlink: `#'Screenshots'!A${first}`, tooltip: "Open the full-size screenshots" };
    link.font = { color: { argb: "FF174EA6" }, underline: true };
    line += 1;
  }
  if (!embedded) shots.getRow(1).getCell(2).value = rows.length ? "No screenshots were captured for these issues." : "No issues, so no screenshots.";

  // From a requirement document: one row per requirement, with its result and the steps that decided it.
  if (report.scenario?.requirements?.length) {
    const rq = book.addWorksheet("Requirements", { views: [{ state: "frozen", ySplit: 1 }] });
    rq.columns = [
      { header: "Requirement", key: "id", width: 14 },
      { header: "What it says", key: "text", width: 60 },
      { header: "Result", key: "status", width: 16 },
      { header: "Steps", key: "steps", width: 14 },
      { header: "Why", key: "why", width: 80 }
    ];
    const FILL = { MET: "FFE2EFDA", "NOT MET": "FFF4B6B6", "NOT VERIFIED": "FFFAD4C0", "NOT TESTED": "FFEEF2F7", "NOT TESTABLE": "FFEEF2F7" };
    for (const r of report.scenario.requirements) {
      const label = REQUIREMENT_LABEL[r.status] || r.status;
      const row = rq.addRow({ id: r.id, text: r.text, status: label, steps: r.steps.length ? r.steps.join(", ") : "-", why: r.why });
      row.alignment = { vertical: "top", wrapText: true };
      row.getCell("status").fill = { type: "pattern", pattern: "solid", fgColor: { argb: FILL[label] || "FFFFFFFF" } };
      row.getCell("status").font = { bold: true };
    }
    rq.getRow(1).eachCell(cell => {
      cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F3864" } };
    });
  }

  // Scenario mode: one row per step the tester wrote, with its result and a picture of the screen.
  if (report.scenario) {
    const sc = book.addWorksheet("Scenario", { views: [{ state: "frozen", ySplit: 1 }] });
    sc.columns = [
      { header: "Step", key: "n", width: 7 },
      { header: "User", key: "user", width: 13 },
      { header: "What to do", key: "action", width: 50 },
      { header: "Expected result", key: "expected", width: 40 },
      { header: "Result", key: "status", width: 14 },
      { header: "Actual result", key: "actual", width: 54 },
      { header: "What the tool did", key: "did", width: 60 },
      { header: "Page", key: "page", width: 40 },
      { header: "Time", key: "time", width: 24 },
      { header: "Screenshot", key: "shot", width: 48 }
    ];
    const STEP_LABEL = { passed: "PASS", failed: "FAIL", blocked: "BLOCKED", "not-run": "NOT RUN" };
    const STEP_FILL = { PASS: "FFE2EFDA", FAIL: "FFF4B6B6", BLOCKED: "FFFAD4C0", "NOT RUN": "FFEEF2F7" };
    const done = report.scenario.steps || [];
    for (const s of done) sc.addRow({ n: s.n, user: s.user === "B" ? "Second user" : "Main user", action: s.action, expected: s.expected || "(none given)", status: STEP_LABEL[s.status] || s.status, actual: s.actual, did: (s.did || []).map((d, i) => `${i + 1}. ${d}`).join("\n"), page: s.page, time: s.time });
    if (done.length < report.scenario.total) sc.addRow({ n: "-", action: `${report.scenario.total - done.length} more step(s) had not been reached when this file was written.` });
    sc.getRow(1).eachCell(cell => {
      cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F3864" } };
    });
    for (const [i, s] of done.entries()) {
      const row = sc.getRow(i + 2);
      row.alignment = { vertical: "top", wrapText: true };
      const cell = row.getCell("status");
      cell.font = { bold: true };
      if (STEP_FILL[cell.value]) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: STEP_FILL[cell.value] } };
      const image = s.screenshot ? await readPng(dir, s.screenshot) : null;
      if (!image) continue;
      const h = Math.round(small * image.height / image.width);
      sc.addImage(book.addImage({ buffer: image.data, extension: "png" }), { tl: { col: 9.05, row: i + 1.05 }, ext: { width: small, height: h }, editAs: "oneCell" });
      row.height = Math.round(h * 0.75) + 12;
    }
  }

  // Every data comparison the AI made, including the ones that matched.
  const checks = report.analysis?.dataChecks || [];
  const data = book.addWorksheet("Data checks", { views: [{ state: "frozen", ySplit: 1 }] });
  data.columns = [
    { header: "#", key: "n", width: 6 },
    { header: "What was verified", key: "check", width: 50 },
    { header: "Result", key: "result", width: 13 },
    { header: "Shown on (derived)", key: "derivedPage", width: 34 },
    { header: "Value shown", key: "derivedValue", width: 30 },
    { header: "Checked against (source)", key: "sourcePage", width: 34 },
    { header: "Value found", key: "sourceValue", width: 30 }
  ];
  const RESULT_FILL = { MATCH: "FFE2EFDA", MISMATCH: "FFF4B6B6", UNVERIFIED: "FFFFF2CC" };
  checks.forEach((c, i) => data.addRow({
    n: i + 1, check: c.check || "", result: String(c.result || "unverified").toUpperCase(),
    derivedPage: c.derivedPage || "", derivedValue: String(c.derivedValue ?? ""),
    sourcePage: c.sourcePage || "", sourceValue: String(c.sourceValue ?? "")
  }));
  if (!checks.length) data.addRow({ n: "-", check: report.runnerError ? "No data was verified: the scan stopped before the AI could test." : "The AI did not record any data comparison in this scan." });
  data.getRow(1).eachCell(cell => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F3864" } };
  });
  data.eachRow((row, n) => {
    if (n === 1) return;
    row.alignment = { vertical: "top", wrapText: true };
    const cell = row.getCell("result");
    if (RESULT_FILL[cell.value]) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: RESULT_FILL[cell.value] } };
  });

  const cover = book.addWorksheet("Coverage", { views: [{ state: "frozen", ySplit: 1 }] });
  cover.columns = [
    { header: "#", key: "n", width: 6 },
    { header: "Page", key: "page", width: 44 },
    { header: "Button / link", key: "control", width: 40 },
    { header: "Kind", key: "kind", width: 12 },
    { header: "Outcome", key: "status", width: 18 },
    { header: "What happened", key: "result", width: 90 }
  ];
  const COVER_LABEL = { worked: "WORKED", "no-change": "NOTHING HAPPENED", skipped: "SKIPPED", failed: "COULD NOT CLICK", error: "CAUSED ERROR" };
  const COVER_FILL = { WORKED: "FFE2EFDA", "NOTHING HAPPENED": "FFFFF2CC", SKIPPED: "FFEEF2F7", "COULD NOT CLICK": "FFFAD4C0", "CAUSED ERROR": "FFF4B6B6" };
  (report.coverage || []).forEach((c, i) => cover.addRow({ n: i + 1, page: c.page, control: c.control, kind: c.kind, status: COVER_LABEL[c.status] || c.status, result: c.result }));
  if (!(report.coverage || []).length) cover.addRow({ n: "-", page: report.sweep ? (report.sweep.stopped || "The sweep found no controls to click.") : "The full sweep was switched off for this scan." });
  cover.getRow(1).eachCell(cell => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F3864" } };
  });
  cover.eachRow((row, n) => {
    if (n === 1) return;
    row.alignment = { vertical: "top", wrapText: true };
    const cell = row.getCell("status");
    if (COVER_FILL[cell.value]) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COVER_FILL[cell.value] } };
  });
  cover.autoFilter = { from: "A1", to: { row: 1, column: cover.columns.length } };

  const summary = book.addWorksheet("Scan summary");
  summary.columns = [{ width: 26 }, { width: 100 }];
  const auth = report.auth || {};
  const facts = [
    ["Target", report.target],
    ["Started", report.startedAt],
    ["Finished", report.finishedAt],
    ["Sign-in", !auth.attempted ? "Not attempted (no credentials supplied)" : auth.loggedIn ? "Succeeded" : `Not confirmed. ${auth.note || ""}`],
    ["2FA", String(auth.twoFactor || "not_required").replace("_", " ")],
    ["Pages visited", (report.pagesVisited || []).map(p => p.url).join("\n") || "None"],
    ["Your instructions", report.scenario ? `Scenario "${report.scenario.name}" (${report.scenario.total} steps): see the Scenario sheet` : report.instructions || "None (free exploration)"],
    ["Instruction result", report.analysis?.instruction ? `${report.analysis.instruction.status.toUpperCase()}: ${report.analysis.instruction.details}` : "Not applicable"],
    ["What the AI noted", (report.observations || []).map(o => `${pathOf(o.page)}: ${o.note}`).join("\n") || "Nothing"],
    ["Data checks", checks.length ? `${checks.filter(c => c.result === "match").length} matched, ${checks.filter(c => c.result === "mismatch").length} mismatched, ${checks.filter(c => !["match", "mismatch"].includes(c.result)).length} unverified` : "None recorded"],
    ["Full sweep", report.sweep?.stats ? `${report.sweep.stats.pages} pages opened, ${report.sweep.stats.clicks} buttons clicked: ${report.sweep.stats.worked} worked, ${report.sweep.stats.noChange} did nothing, ${report.sweep.stats.failed} could not be clicked, ${report.sweep.stats.withErrors} caused errors, ${report.sweep.stats.skipped} skipped${report.sweep.stopped ? `. Stopped early: ${report.sweep.stopped}` : ""}` : "Not run"],
    ["Registration", report.registration ? `${report.registration.status === "registered" ? "New account created" : "Registration did not complete"}: ${report.registration.email}${report.registration.inbox ? ` (inbox: ${report.registration.inbox})` : ""}. ${report.registration.note || ""}` : "Not needed"],
    ["Data entry", report.dataEntry ? "On: the AI filled and saved forms with test data" : "Off: nothing was typed into forms or saved"],
    ["Test records created", (report.analysis?.createdRecords || []).join("\n") || (report.dataEntry ? "None recorded" : "None (data entry was off)")],
    ["Issues found", rows.length],
    ["Frontend or backend", rows.length ? `${rows.filter(r => /^Frontend/.test(r.side)).length} frontend, ${rows.filter(r => /^Backend/.test(r.side)).length} backend, ${rows.filter(r => !/^(Frontend|Backend)/.test(r.side || "")).length} not clear` : "No issues"],
    ["Scan stopped early", report.runnerError || "No"],
    ["AI summary", report.analysis?.summary || ""]
  ];
  for (const fact of facts) summary.addRow(fact);
  summary.addRow([]);
  summary.addRow(["Action history"]);
  for (const a of report.history || []) summary.addRow([`${a.time}  ${a.type}`, `${a.label || ""} | ${a.result || ""}`]);
  summary.eachRow(row => {
    row.getCell(1).font = { bold: true };
    row.alignment = { vertical: "top", wrapText: true };
  });

  const file = path.join(dir, fileName);
  await saveWorkbook(book, file);
  return { file, count: rows.length, checks: checks.length };
}

