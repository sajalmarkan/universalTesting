// Everybody signs in. When the sign-in has ended (or the account was switched off), any request sends the tester to the sign-in page.
// The sign-in page this person came through: the super admin's (/admin/login) or the users' (/login).
// The super admin's testing page is /admin/testing; a user's is /. Both can be open in the same browser: each uses
// its own sign-in, and the admin's page says "admin" with every request so the tool knows which one is asking.
const ADMIN_AREA = location.pathname.startsWith("/admin");
const ACCOUNT_URL = ADMIN_AREA ? "/admin/account" : "/account.html";
function signInPage() { return ADMIN_AREA ? "/admin/login" : "/login"; }
const plainFetch = window.fetch.bind(window);
window.fetch = async (input, init = {}) => {
  if (ADMIN_AREA && typeof input === "string" && input.startsWith("/")) init = { ...init, headers: { ...(init.headers || {}), "X-QA-Area": "admin" } };
  const response = await plainFetch(input, init);
  if (response.status === 401) location.replace(signInPage());
  return response;
};

const form = document.querySelector("#scan-form");
const startButton = document.querySelector("#start");
const statusNode = document.querySelector("#status");
const resultNode = document.querySelector("#result");
const codeForm = document.querySelector("#code-form");
const codeInput = document.querySelector("#code");
const codeReason = document.querySelector("#code-reason");
const codeSubmit = document.querySelector("#code-submit");

let currentScanId = null;
let promptKey = "";

// The tool answers in JSON. When something else comes back (an error page, a request that was too large, a tool that was
// just restarted) every place that reads an answer gets a plain-words message with the status, not "Unexpected token '<'".
const readJsonNative = Response.prototype.json;
Response.prototype.json = async function () {
  const copy = this.clone();
  try { return await readJsonNative.call(this); } catch {
    const text = String(await copy.text().catch(() => "")).trim();
    const page = /^<(!doctype|html)/i.test(text);
    const status = this.status;
    return { error: status === 413 ? "The request is too large for the tool. Use a smaller document, or fewer steps."
      : status === 404 ? "The tool has no function at this address. If it was just updated, refresh this page (Ctrl+F5)."
      : !page && text ? text.slice(0, 300)
      : `The tool answered with an error page (status ${status || "none"}) instead of data. Refresh this page (Ctrl+F5). If it keeps happening, the reason is in the terminal where the tool runs.` };
  }
};

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const MAX_RUN_STEPS = 200; // the most steps one run takes (and requirements one run reports on)

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));
}

function showCodePrompt(prompt) {
  // The same box asks for a code, or (kind "robot-check") for the tester to solve a robot check in the test browser window.
  const robot = prompt.kind === "robot-check";
  const key = `${currentScanId}:${prompt.attempt}:${robot ? "robot" : "code"}`;
  codeInput.hidden = robot;
  codeInput.required = !robot;
  codeSubmit.textContent = robot ? "I solved it, continue" : "Send code";
  document.querySelector("#code-label").textContent = robot ? "A robot check needs you" : "The site is asking for a code";
  if (promptKey !== key) {
    // A new prompt (first request, or the previous code was rejected).
    promptKey = key;
    codeInput.value = "";
    codeSubmit.disabled = false;
    codeForm.hidden = false;
    (robot ? codeSubmit : codeInput).focus();
    callForCode(prompt);
  }
  const until = `${new Date(prompt.expiresAt).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour12: true })} IST`;
  codeReason.innerHTML = linkify(`${prompt.reason} The scan waits until ${until}.`);
}

function hideCodePrompt() {
  codeForm.hidden = true;
  codeInput.value = "";
  stopCalling();
}

// ---- the site asks for a code: get the tester's attention even when this tab is not in front ----
let titleBlink = null, codeNotice = null;
function callForCode(prompt) {
  stopCalling();
  const away = document.hidden || !document.hasFocus();
  // a short two-tone sound (browsers allow it after the Start click)
  try {
    const audio = new (window.AudioContext || window.webkitAudioContext)();
    [[880, 0], [1175, 0.18]].forEach(([hz, at]) => {
      const osc = audio.createOscillator(), gain = audio.createGain();
      osc.frequency.value = hz;
      gain.gain.setValueAtTime(0.0001, audio.currentTime + at);
      gain.gain.exponentialRampToValueAtTime(0.18, audio.currentTime + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + at + 0.16);
      osc.connect(gain).connect(audio.destination);
      osc.start(audio.currentTime + at);
      osc.stop(audio.currentTime + at + 0.18);
    });
    setTimeout(() => audio.close().catch(() => {}), 800);
  } catch {}
  // the tab title flashes until the code is sent
  let on = false;
  titleBlink = setInterval(() => { on = !on; document.title = on ? "🔑 Code needed · " + PAGE_TITLE : PAGE_TITLE; }, 1000);
  // a desktop notice when the tester is in another window; a click brings them straight to the box
  if (away) {
    try {
      if ("Notification" in window && Notification.permission === "granted") {
        codeNotice = new Notification(prompt.kind === "robot-check" ? "A robot check needs you" : "The site is asking for a code", { body: prompt.reason || "Open the QA Agent page.", requireInteraction: true, tag: "qa-code" });
        codeNotice.onclick = () => { window.focus(); codeInput.focus(); codeNotice?.close(); };
      }
    } catch {}
  }
}
function stopCalling() {
  if (titleBlink) { clearInterval(titleBlink); titleBlink = null; document.title = "Running… · " + PAGE_TITLE; }
  try { codeNotice?.close(); } catch {}
  codeNotice = null;
}
// Pasting a whole code sends it at once.
codeInput.addEventListener("paste", () => setTimeout(() => {
  const value = codeInput.value.replace(/[\s-]/g, "");
  if (/^\d{4,8}$/.test(value) && !codeSubmit.disabled) { codeInput.value = value; codeForm.requestSubmit(); }
}, 0));

function checkSummary(checks) {
  if (!Array.isArray(checks) || !checks.length) return "<p><b>Data checks:</b> none recorded.</p>";
  const count = result => checks.filter(c => c.result === result).length;
  const bad = checks.filter(c => c.result === "mismatch").slice(0, 5).map(c =>
    `<li>${escapeHtml(c.check)}: shown <b>${escapeHtml(c.derivedValue)}</b>, source has <b>${escapeHtml(c.sourceValue)}</b></li>`).join("");
  return `<p><b>Data checks:</b> ${count("match")} matched · ${count("mismatch")} mismatched · ${checks.length - count("match") - count("mismatch")} unverified</p>${bad ? `<ul>${bad}</ul>` : ""}`;
}

// Escapes text and turns any http(s) address in it into a link that opens in a new tab.
function linkify(text) {
  return String(text ?? "").split(/(https?:\/\/[^\s<>"']+)/g).map((part, i) => {
    if (i % 2 === 0) return escapeHtml(part);
    const trailing = (part.match(/[.,;:!?)\]]+$/) || [""])[0]; // sentence punctuation is not part of the address
    const url = trailing ? part.slice(0, -trailing.length) : part;
    return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a>${escapeHtml(trailing)}`;
  }).join("");
}

// kind: "" (plain), "running" (spinner and a clock), "error" or "done".
let runStarted = 0;
let clock = null;
// "4 min 12 s", "1 h 3 min", "9 s".
// 12,345 tokens → "12.3k"; a million and more → "1.2M".
const tokenText = n => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
function durationText(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? h + " h " + m + " min" : m ? m + " min " + (s % 60) + " s" : s + " s";
}
// A run of written steps says which step it is on: from the time the finished steps took, the time the rest will take.
// { first, firstAt, n, total }: "first" is the step that was running when this page first looked.
let runProgress = null;
function noteProgress(message) {
  const m = String(message || "").match(/Scenario step (\d+) of (\d+)/);
  if (!m) return;
  const n = Number(m[1]), total = Number(m[2]);
  if (!runProgress || runProgress.total !== total || n < runProgress.first) runProgress = { first: n, firstAt: Date.now(), n, total, at: Date.now() };
  else if (n !== runProgress.n) Object.assign(runProgress, { n, at: Date.now() });
}
function timeLeftText() {
  const p = runProgress;
  if (!p) return "";
  const where = `step ${p.n} of ${p.total}`;
  const done = p.n - p.first; // steps finished since this page started counting
  if (done < 2) return ` · ${where} · working out the time left…`;
  const perStep = (p.at - p.firstAt) / done;
  const left = perStep * (p.total - p.n + 1) - (Date.now() - p.at);
  return ` · ${where} · ${left < 20000 ? "almost finished" : "about " + durationText(Math.ceil(left / 30000) * 30000).replace(/ 0 s$/, "") + " left"}`;
}
function elapsedText() {
  return "Running for " + durationText(Date.now() - runStarted) + timeLeftText();
}
function setStatus(text, kind = "") {
  statusNode.dataset.idle = "0";
  statusNode.className = "status" + (kind ? " " + kind : "");
  clearInterval(clock);
  if (kind !== "running") { statusNode.innerHTML = linkify(text); return; }
  statusNode.innerHTML = '<span class="spinner" aria-hidden="true"></span>' + linkify(text) + '<span class="elapsed" aria-hidden="true"></span>';
  const tick = () => { const node = statusNode.querySelector(".elapsed"); if (node) node.textContent = elapsedText(); };
  tick();
  clock = setInterval(tick, 1000);
}

const STEP_WORD = { passed: "PASS", failed: "FAIL", blocked: "BLOCKED", "not-run": "NOT RUN" };
function scenarioTable(s) {
  const rows = (s.steps || []).map(x => "<tr><td>" + escapeHtml(x.n) + "</td><td>" + (x.user === "B" ? "<i>Second user:</i> " : "") + escapeHtml(x.action) + "</td><td>" + escapeHtml(x.expected || "-")
    + '</td><td><span class="tag ' + escapeHtml(x.status) + '">' + escapeHtml(STEP_WORD[x.status] || x.status) + "</span></td><td>" + escapeHtml(x.actual) + "</td></tr>").join("");
  return "<p><b>Scenario:</b> " + escapeHtml(s.name) + '</p><div class="scroll"><table class="results"><thead><tr><th>#</th><th>What to do</th><th>Expected</th><th>Result</th><th>Actual</th></tr></thead><tbody>' + rows + "</tbody></table></div>";
}

// From a requirement document: each requirement's result, decided by the steps tagged with its id.
const REQ_WORD = { met: ["MET", "passed"], "not-met": ["NOT MET", "failed"], "not-verified": ["NOT VERIFIED", "blocked"], "not-tested": ["NOT TESTED", "not-run"], "not-testable": ["NOT TESTABLE", "not-run"] };
function requirementsTable(s) {
  const reqs = s.requirements || [];
  if (!reqs.length) return "";
  const count = k => reqs.filter(r => r.status === k).length;
  const rows = reqs.map(r => { const [word, tone] = REQ_WORD[r.status] || [r.status, ""];
    return `<tr><td class="nowrap"><b>${escapeHtml(r.id)}</b></td><td>${escapeHtml(r.text)}</td><td><span class="tag ${tone}">${escapeHtml(word)}</span></td><td>${escapeHtml(r.why)}</td></tr>`; }).join("");
  return `<h3>Requirements${s.source ? `: ${escapeHtml(s.source)}` : ""}</h3>
    <p>${count("met")} met · ${count("not-met")} not met · ${count("not-verified") + count("not-tested")} not verified · ${count("not-testable")} not testable in the browser</p>
    <div class="scroll"><table class="results"><thead><tr><th>ID</th><th>Requirement</th><th>Result</th><th>Why</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

// After a run: how much of each AI key's limit was left at its last answer ("5.8k Groq tokens left of 6k").
function limitTiles(usage) {
  return Object.values(usage?.limits || {}).map(l => {
    const i = (l.items || []).find(x => /token/.test(x.what)) || (l.items || [])[0];
    if (!i) return "";
    const what = /token/.test(i.what) ? "tokens" : "questions";
    const low = i.limit && i.remaining / i.limit < 0.1;
    return tile(tokenText(i.remaining), `${l.label} ${what} left${i.limit ? " of " + tokenText(i.limit) : ""}`, low ? "warn" : "");
  }).filter(Boolean);
}
function tile(value, label, tone = "") {
  return '<div class="tile ' + tone + '"><b>' + escapeHtml(value) + "</b><span>" + escapeHtml(label) + "</span></div>";
}

// ---- the bugs of a run, readable on the page: filter by severity, search, copy one into a bug tracker ----
let shownBugs = [];
let shownSettings = null;
let bugSeverity = "";
let bugSide = "";
// Frontend, Backend or Not clear: the group a bug's "side" belongs to ("Frontend (likely)" counts as Frontend).
const sideGroup = b => /^Frontend/.test(b.side || "") ? "Frontend" : /^Backend/.test(b.side || "") ? "Backend" : "Not clear";
function bugList(r) {
  shownBugs = Array.isArray(r.bugs) ? r.bugs : [];
  bugSeverity = "";
  bugSide = "";
  if (!shownBugs.length) return "";
  const sided = shownBugs.some(b => b.side);
  const countSide = g => shownBugs.filter(b => sideGroup(b) === g).length;
  const count = level => shownBugs.filter(b => b.severity === level).length;
  const item = (b, i) => {
    const place = [b.id, b.module, b.pageName !== b.module ? b.pageName : ""].filter(Boolean).join(" · ");
    const part = (title, text) => text ? "<h4>" + title + "</h4><p>" + escapeHtml(text) + "</p>" : "";
    return '<details class="bug" data-i="' + i + '"><summary><span class="tag sev-' + escapeHtml(String(b.severity || "medium").toLowerCase()) + '">' + escapeHtml(b.severity || "Medium") + "</span><b>" + escapeHtml(b.title) + "</b><small>" + (b.side ? '<span class="tag side-' + sideGroup(b).toLowerCase().replace(" ", "-") + '">' + escapeHtml(b.side) + "</span> " : "") + escapeHtml(place) + "</small></summary>"
      + '<div class="details-body">' + (b.side ? "<h4>Frontend or backend</h4><p><b>" + escapeHtml(b.side) + ".</b> " + escapeHtml(b.sideWhy || "") + "</p>" : "") + (b.page ? "<h4>" + (b.code !== undefined ? "File" : "Page") + "</h4><p>" + linkify(b.page) + "</p>" : "")
      + (b.code ? "<h4>Code</h4><pre>" + escapeHtml(b.code) + "</pre>" : "")
      + part("Steps to reproduce", b.steps) + part("Expected", b.expected) + part(b.code !== undefined ? "Why it is a problem" : "Actual", b.actual) + part(b.code !== undefined ? "How to fix" : "Recommendation", b.recommendation)
      + (b.screenshot ? '<a href="' + escapeHtml(b.screenshot) + '" target="_blank" rel="noopener"><img loading="lazy" src="' + escapeHtml(b.screenshot) + '" alt="Screenshot for ' + escapeHtml(b.id) + '"></a>' : "")
      + '<button type="button" class="ghost" data-copy="' + i + '">Copy this bug</button></div></details>';
  };
  return '<h3>' + (r.kind === "code-review" ? "Findings" : "Bugs in this run") + '</h3><div class="bug-tools"><input id="bugSearch" type="search" placeholder="Search" aria-label="Search the list">'
    + '<div class="chips" role="group" aria-label="Show bugs by severity"><button type="button" class="pill on" data-sev="">All ' + shownBugs.length + "</button>"
    + ["Critical", "High", "Medium", "Low"].filter(count).map(level => '<button type="button" class="pill" data-sev="' + level + '">' + level + " " + count(level) + "</button>").join("")
    + "</div>" + (sided ? '<div class="chips" role="group" aria-label="Show bugs by frontend or backend"><button type="button" class="pill on" data-side="">Frontend and backend</button>' + ["Frontend", "Backend", "Not clear"].filter(countSide).map(g => '<button type="button" class="pill" data-side="' + g + '">' + g + " " + countSide(g) + "</button>").join("") + "</div>" : "")
    + '</div><div id="bugItems">' + shownBugs.map(item).join("") + '</div><p class="muted" id="bugEmpty" hidden>No bug matches.</p>';
}
function filterBugs() {
  const words = (document.querySelector("#bugSearch")?.value || "").toLowerCase().trim();
  let shown = 0;
  for (const node of document.querySelectorAll("#bugItems .bug")) {
    const b = shownBugs[Number(node.dataset.i)];
    const hit = (!bugSeverity || b.severity === bugSeverity) && (!bugSide || sideGroup(b) === bugSide) && (!words || [b.id, b.title, b.module, b.pageName, b.page, b.actual, b.type, b.side].join(" ").toLowerCase().includes(words));
    node.hidden = !hit;
    if (hit) shown++;
  }
  const empty = document.querySelector("#bugEmpty");
  if (empty) empty.hidden = shown > 0;
}
// Plain text that pastes well into Jira, Azure DevOps, a chat or an email.
function bugText(b) {
  if (b.code !== undefined) {
    return [b.id + ": " + b.title, "Severity: " + (b.severity || "-") + (b.module ? " | Type: " + b.module : ""), "File: " + b.page,
      b.code ? "\nCode:\n" + b.code : "", b.actual ? "\nWhy it is a problem:\n" + b.actual : "", b.recommendation ? "\nHow to fix:\n" + b.recommendation : ""].filter(Boolean).join("\n");
  }
  return [b.id + ": " + b.title, "Severity: " + (b.severity || "-") + (b.module ? " | Module: " + b.module : "") + (b.type ? " | Type: " + b.type : ""), b.side ? "Frontend or backend: " + b.side + (b.sideWhy ? " (" + b.sideWhy + ")" : "") : "", b.page ? "Page: " + b.page : "",
    b.steps ? "\nSteps to reproduce:\n" + b.steps : "", b.expected ? "\nExpected result:\n" + b.expected : "", b.actual ? "\nActual result:\n" + b.actual : "",
    b.recommendation ? "\nRecommendation:\n" + b.recommendation : ""].filter(Boolean).join("\n");
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  const box = document.createElement("textarea");
  box.value = text;
  document.body.append(box);
  box.select();
  let done = false;
  try { done = document.execCommand("copy"); } catch {}
  box.remove();
  return done;
}
resultNode.addEventListener("input", event => { if (event.target.id === "bugSearch") filterBugs(); });
resultNode.addEventListener("click", async event => {
  const pill = event.target.closest(".pill[data-sev]");
  if (pill) {
    bugSeverity = pill.dataset.sev;
    for (const other of pill.parentElement.children) other.classList.toggle("on", other === pill);
    filterBugs();
    return;
  }
  const sidePill = event.target.closest(".pill[data-side]");
  if (sidePill) {
    bugSide = sidePill.dataset.side;
    for (const other of sidePill.parentElement.children) other.classList.toggle("on", other === sidePill);
    filterBugs();
    return;
  }
  const copy = event.target.closest("[data-copy]");
  if (copy) {
    const done = await copyText(bugText(shownBugs[Number(copy.dataset.copy)]));
    copy.textContent = done ? "Copied" : "Could not copy";
    setTimeout(() => { copy.textContent = "Copy this bug"; }, 1600);
    return;
  }
  if (event.target.id === "reuseSettings" && shownSettings) applySettings(shownSettings);
});

// ---- result of a code review ----
// A requirement document's results in a code review or a frontend + backend test: one column per kind of check.
const REQ_KIND = [["browser", "Browser test"], ["code", "Code"], ["backend", "Backend code"], ["frontend", "Frontend code"]];
const REQ_CODE_WORD = { implemented: ["IMPLEMENTED", "passed"], partly: ["PARTLY", "blocked"], contradicted: ["GOES AGAINST IT", "failed"], "not-found": ["NOT FOUND", "not-run"], "not-checked": ["NOT CHECKED", "not-run"] };
function requirementsMatrix(req) {
  const items = req?.items || [];
  if (!items.length) return "";
  const kinds = REQ_KIND.filter(([k]) => items.some(i => i.results?.[k]));
  const cellOf = res => {
    if (!res) return '<span class="muted">-</span>';
    const [word, tone] = REQ_CODE_WORD[res.status] || REQ_WORD[res.status] || [String(res.status || "-").toUpperCase(), ""];
    const where = res.file ? `${res.file}${res.line ? ":" + res.line : ""}` : res.steps?.length ? `Step${res.steps.length === 1 ? "" : "s"} ${res.steps.join(", ")}` : "";
    return `<span class="tag ${tone}">${escapeHtml(word)}</span>${where ? `<small class="muted" style="display:block">${escapeHtml(where)}</small>` : ""}${res.note ? `<small style="display:block">${escapeHtml(res.note)}</small>` : ""}`;
  };
  return `<h3>Requirements${req.source ? `: ${escapeHtml(req.source)}` : ""}</h3>
    <div class="scroll"><table class="results"><thead><tr><th>ID</th><th>Requirement</th>${kinds.map(([, n]) => `<th>${escapeHtml(n)}</th>`).join("")}</tr></thead>
    <tbody>${items.map(i => `<tr><td class="nowrap"><b>${escapeHtml(i.id)}</b></td><td>${escapeHtml(i.text)}</td>${kinds.map(([k]) => `<td>${cellOf(i.results?.[k])}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}
function renderReview(r, past = "") {
  const c = r.counts || {};
  const serious = (c.Critical || 0) + (c.High || 0);
  const total = r.findings?.length || 0;
  const tiles = [tile(total, total === 1 ? "finding" : "findings", total ? "bad" : "good"), tile(serious, "critical or high", serious ? "bad" : "good"), tile(r.filesReviewed ?? 0, "files reviewed"), tile(r.linesReviewed ?? 0, r.scope === "all" ? "lines read" : "changed lines")];
  const t = r.run?.tests;
  if (t && t.passed !== null) tiles.push(tile(`${t.passed}/${t.passed + t.failed}`, "project tests passed", t.failed ? "bad" : "good"));
  const aiBugs = (r.aiTests?.results || []).filter(x => x.status === "bug").length;
  if (r.aiTests?.results?.length) tiles.push(tile(aiBugs, aiBugs === 1 ? "bug found by AI tests" : "bugs found by AI tests", aiBugs ? "bad" : "good"));
  const STEP = { passed: ["Passed", "st-ok"], failed: ["Failed", "st-bad"], timeout: ["Timed out", "st-bad"], stopped: ["Stopped", "st-other"] };
  const AI = { passed: ["Passed", "st-ok"], bug: ["Found a bug", "st-bad"], discarded: ["Test discarded", "st-other"], skipped: ["Not testable", "st-other"], error: ["Could not run", "st-other"], stopped: ["Stopped", "st-other"] };
  const tag = (map, s) => `<span class="tag ${(map[s] || ["", "st-other"])[1]}">${escapeHtml((map[s] || [s])[0])}</span>`;
  const runTable = r.run?.steps?.length ? `<h3>Checks run</h3><div class="scroll"><table class="results"><thead><tr><th>Check</th><th>Result</th><th>Summary</th></tr></thead><tbody>${r.run.steps.map(s => `<tr><td>${escapeHtml(s.name)}<small class="muted" style="display:block">${escapeHtml(s.command)} · ${Math.round(s.ms / 1000)} s</small></td><td>${tag(STEP, s.status)}</td><td>${escapeHtml(s.summary)}${s.output && s.status !== "passed" ? `<details class="steps-out"><summary>End of the output</summary><pre>${escapeHtml(s.output)}</pre></details>` : ""}</td></tr>`).join("")}</tbody></table></div>` : "";
  const aiTable = r.aiTests?.results?.length ? `<h3>Unit tests written by the AI (${escapeHtml(r.aiTests.framework)})</h3><div class="scroll"><table class="results"><thead><tr><th>Changed file</th><th>Result</th><th>Note</th></tr></thead><tbody>${r.aiTests.results.map(x => `<tr><td>${escapeHtml(x.source)}${x.saved ? `<a style="display:block" href="${escapeHtml(x.saved)}" download>Download the test</a>` : ""}</td><td>${tag(AI, x.status)}</td><td>${escapeHtml(x.note || "")}</td></tr>`).join("")}</tbody></table></div>` : "";
  const downloads = [r.artifacts?.excel && `<a class="download" href="${escapeHtml(r.artifacts.excel)}" download>Download Excel findings</a>`, r.artifacts?.word && `<a class="download second-choice" href="${escapeHtml(r.artifacts.word)}" download>Download Word report</a>`].filter(Boolean);
  const bugs = (r.findings || []).map(f => ({ id: f.id, title: f.title, severity: f.severity, module: f.type, pageName: f.source, page: f.line ? `${f.file} : line ${f.lines.join(", ")}` : f.file, code: f.code || "", actual: f.why, recommendation: f.fix, screenshot: f.screenshot || null }));
  for (const m of r.artifacts?.more || []) downloads.push(`<a class="download second-choice" href="${escapeHtml(m.href)}" download>${escapeHtml(m.label)}</a>`);
  const sideText = s => s ? `${escapeHtml(s.branch)}${s.uncommitted ? " (the folder as it is)" : ""} compared with ${escapeHtml(s.base || "-")}${s.commit ? ` · commit ${escapeHtml(s.commit.hash)} by ${escapeHtml(s.commit.author)}` : ""}<small class="muted" style="display:block">${escapeHtml(s.folder)}</small>` : "-";
  const togetherFacts = r.kind === "together" ? `
      <dt>Backend</dt><dd>${sideText(r.sides?.backend)}</dd>
      <dt>Frontend</dt><dd>${sideText(r.sides?.frontend)}</dd>
      <dt>API match</dt><dd>${r.contract ? `${r.contract.calls} API call(s) in the frontend, ${r.contract.routes} backend route(s), ${r.contract.unmatched} call(s) without a matching route${r.contract.removed ? `, ${r.contract.removed} removed route(s) still called` : ""}` : "Did not run"}</dd>
      <dt>Browser test</dt><dd>${r.website ? `${r.website.pagesVisited} page(s), ${r.website.actions} action(s), ${r.website.issueCount} bug(s)${r.website.runnerError ? ` · ${escapeHtml(r.website.runnerError)}` : ""}` : "Did not run (see the notes and the checks)"}</dd>` : "";
  const reqs = r.requirements?.items || [];
  if (reqs.length) {
    const okItem = i => i.results?.browser ? i.results.browser.status === "met" : ["code", "backend", "frontend"].some(k => i.results?.[k]?.status === "implemented");
    const counted = reqs.filter(i => i.results?.browser?.status !== "not-testable");
    tiles.unshift(tile(`${counted.filter(okItem).length} of ${counted.length}`, "requirements met", counted.every(okItem) ? "good" : "bad"));
  }
  if (r.durationMs) tiles.push(tile(durationText(r.durationMs), "time taken"));
  if (r.aiUsage?.questions) tiles.push(tile(tokenText(r.aiUsage.input + r.aiUsage.output), `AI tokens · ${r.aiUsage.questions} questions`));
  tiles.push(...limitTiles(r.aiUsage));
  const summary = total
    ? `${total} finding${total === 1 ? "" : "s"} in ${escapeHtml(r.what)}: ${["Critical", "High", "Medium", "Low"].filter(s => c[s]).map(s => c[s] + " " + s).join(", ")}.`
    : `No problems were found in ${escapeHtml(r.what)} by the checks that ran.`;
  resultNode.className = "";
  resultNode.innerHTML = `
    ${past ? `<p class="notice">Showing the earlier review from ${escapeHtml(past)}.</p>` : ""}
    <div class="tiles">${tiles.join("")}</div>
    <p>${summary}</p>
    <div class="downloads">${downloads.join("")}</div>
    ${r.artifacts?.directory ? `<p class="muted">Also saved on this computer in: ${escapeHtml(r.artifacts.directory)}</p>` : ""}
    <dl class="facts">
      ${r.kind === "together" ? togetherFacts : `<dt>Project</dt><dd>${escapeHtml(r.folder)}</dd>`}
      ${r.branch && r.kind !== "together" ? `<dt>Branch</dt><dd>${escapeHtml(r.branch)}${r.base ? ` compared with ${escapeHtml(r.base)}` : ""}</dd>` : ""}
      ${r.commit ? `<dt>Commit</dt><dd>${escapeHtml(`${r.commit.hash} by ${r.commit.author} on ${r.commit.date}: ${r.commit.subject}`)}</dd>` : ""}
      <dt>AI review</dt><dd>${r.ai ? (r.ai.used ? `On (${escapeHtml(r.ai.provider)}): ${r.ai.reviewed} of ${r.ai.total} file(s)` : "On, but it did not run") : "Off: only the checks on this computer ran"}</dd>
      <dt>Code run</dt><dd>${r.run ? "Yes, in a temporary copy that was deleted afterwards" + (r.run.coverage ? ` · line coverage ${escapeHtml(r.run.coverage.lines)}%` : "") : "No: the code was only read"}</dd>
      ${(r.notes || []).map(n => `<dt>Note</dt><dd>${escapeHtml(n)}</dd>`).join("")}
    </dl>
    ${requirementsMatrix(r.requirements)}
    ${runTable}
    ${aiTable}
    ${bugList({ bugs, kind: "code-review" })}`;
  shownSettings = null;
  resultNode.closest("section").scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderResult(r, past = "") {
  if (!past) window.qaLastResult = r; // the help chat is told how the last run went
  if (r?.kind === "code-review" || r?.kind === "together") return renderReview(r, past);
  const auth = r.auth || {};
  let signIn = "Not attempted (no credentials supplied)";
  if (auth.attempted) signIn = auth.loggedIn ? "Appears successful" : `Not confirmed. ${auth.note || ""}`;
  // The same bugs in two forms: an Excel sheet to sort and filter, and a Word bug report to read or send.
  const fileName = href => escapeHtml(decodeURIComponent(href.split("/").pop()));
  const downloads = [r.artifacts.excel
    ? `<a class="download" href="${escapeHtml(r.artifacts.excel)}" download title="${fileName(r.artifacts.excel)}">Download Excel bug sheet</a>`
    : `<p class="notice">The Excel report could not be written; check the server terminal.</p>`];
  if (r.artifacts.word) downloads.push(`<a class="download second-choice" href="${escapeHtml(r.artifacts.word)}" download title="${fileName(r.artifacts.word)}">Download Word bug report</a>`);
  const bugs = Number(r.issueCount ?? 0);
  const tiles = [tile(bugs, bugs === 1 ? "bug found" : "bugs found", bugs ? "bad" : "good")];
  if (r.scenario) {
    const steps = r.scenario.steps || [];
    const reqs = (r.scenario.requirements || []).filter(x => x.status !== "not-testable");
    if (reqs.length) tiles.push(tile(reqs.filter(x => x.status === "met").length + " of " + reqs.length, "requirements met", reqs.every(x => x.status === "met") ? "good" : "bad"));
    tiles.push(tile(steps.filter(x => x.status === "passed").length + " of " + steps.length, "steps passed", steps.every(x => x.status === "passed") ? "good" : "bad"));
  } else {
    tiles.push(tile(r.pagesVisited ?? 0, "pages visited"), tile(r.actions ?? 0, "actions taken"));
    const checks = r.analysis?.dataChecks || [];
    if (checks.length) tiles.push(tile(checks.filter(c => c.result === "mismatch").length, "data mismatches", checks.some(c => c.result === "mismatch") ? "bad" : "good"));
  }
  if (r.durationMs) tiles.push(tile(durationText(r.durationMs), "time taken"));
  if (r.aiUsage?.questions) tiles.push(tile(tokenText(r.aiUsage.input + r.aiUsage.output), `AI tokens · ${r.aiUsage.questions} questions`));
  tiles.push(...limitTiles(r.aiUsage));
  resultNode.className = "";
  resultNode.innerHTML = `
    ${past ? `<p class="notice">Showing the earlier run from ${escapeHtml(past)}.</p>` : ""}
    <div class="tiles">${tiles.join("")}</div>
    <p>${linkify(r.analysis?.summary || "Scan completed.")}</p>
    <div class="downloads">${downloads.join("")}${r.settings ? '<button type="button" class="ghost" id="reuseSettings">Use these settings again</button>' : ""}</div>
    ${r.scenario?.requirements?.length ? requirementsTable(r.scenario) : ""}
    ${bugList(r)}
    ${r.artifacts.directory ? `<p class="muted">Also saved on this computer in: ${escapeHtml(r.artifacts.directory)}</p>` : ""}
    ${r.registration ? `<p class="notice"><b>Registration:</b> ${r.registration.status === "registered" ? "new account created" : "did not complete"} · <b>Email:</b> ${escapeHtml(r.registration.email)}${r.registration.password ? ` · <b>Password:</b> <code>${escapeHtml(r.registration.password)}</code> (shown only here: copy it now)` : ""}${r.registration.inbox ? `<br>Inbox: ${linkify(r.registration.inbox)}` : ""}${r.registration.profile ? `<br>Data entered: ${escapeHtml([r.registration.profile.fullName, r.registration.profile.company, r.registration.profile.phone].filter(Boolean).join(" · "))}` : ""}${r.registration.note ? `<br>${escapeHtml(r.registration.note)}` : ""}</p>` : ""}
    ${r.scenario ? scenarioTable(r.scenario) : ""}
    <dl class="facts">
      <dt>Website</dt><dd>${escapeHtml(r.target)}</dd>
      ${r.startedAt ? `<dt>Time</dt><dd>Started ${escapeHtml(r.startedAt)}${r.finishedAt ? ` · finished ${escapeHtml(r.finishedAt)}` : ""}${r.durationMs ? ` · took ${durationText(r.durationMs)}` : ""}</dd>` : ""}
      <dt>Sign-in</dt><dd>${escapeHtml(signIn)} · 2FA: ${escapeHtml(String(auth.twoFactor || "not_required").replace("_", " "))}</dd>
      ${r.sweep?.stats ? `<dt>Full sweep</dt><dd>${escapeHtml(r.sweep.stats.pages)} pages · ${escapeHtml(r.sweep.stats.clicks)} buttons clicked · ${escapeHtml(r.sweep.stats.noChange)} did nothing · ${escapeHtml(r.sweep.stats.failed)} could not be clicked · ${escapeHtml(r.sweep.stats.skipped)} skipped${r.sweep.stopped ? `<br>Stopped early: ${escapeHtml(r.sweep.stopped)}` : ""}</dd>` : ""}
      ${r.analysis?.createdRecords?.length ? `<dt>Test records created</dt><dd>${r.analysis.createdRecords.map(escapeHtml).join("; ")}</dd>` : ""}
      ${r.analysis?.instruction ? `<dt>Your instructions</dt><dd>${escapeHtml(r.analysis.instruction.status.toUpperCase())}. ${escapeHtml(r.analysis.instruction.details)}</dd>` : ""}
    </dl>
    ${r.scenario ? "" : checkSummary(r.analysis?.dataChecks)}`;
  shownSettings = r.settings || null;
  resultNode.closest("section").scrollIntoView({ behavior: "smooth", block: "start" });
}

// ---- while a run is going: what it is doing, newest line first ----
const stopButton = document.querySelector("#stop");
const PAGE_TITLE = document.title;
let activityKey = "";
function renderActivity(log) {
  const lines = Array.isArray(log) ? log : [];
  const key = lines.length + "|" + (lines[lines.length - 1]?.text || "");
  if (key === activityKey) return; // nothing new: leave the list alone so it does not jump while being read
  activityKey = key;
  resultNode.className = "";
  resultNode.innerHTML = '<p class="muted">Running. The newest activity is at the top; the result replaces this list when the run is finished.</p><ol class="activity">'
    + [...lines].reverse().map(line => "<li><time>" + escapeHtml(String(line.time || "").split(", ").pop().replace(/ [A-Z]{2,5}$/, "")) + "</time><span>" + linkify(line.text) + "</span></li>").join("") + "</ol>";
}

// Long runs are left alone in a background tab: say in the tab title, and in a desktop notice when allowed, that it is over.
function announce(title, body) {
  document.title = title + " · " + PAGE_TITLE;
  try { if (document.hidden && "Notification" in window && Notification.permission === "granted") new Notification(title, { body }); } catch {}
}

async function pollStatus(id) {
  const deadline = Date.now() + 6 * 60 * 60 * 1000;
  activityKey = "";
  runProgress = null;
  document.title = "Running… · " + PAGE_TITLE;
  while (Date.now() < deadline) {
    const response = await fetch(`/api/scans/${encodeURIComponent(id)}`);
    if (!response.ok) throw new Error("Lost track of the run. Was the server restarted?");
    const scan = await response.json();
    if (scan.startedMs) runStarted = scan.startedMs;
    if (scan.status === "completed") {
      hideCodePrompt();
      renderResult(scan.result);
      const bugs = Number(scan.result.issueCount ?? 0);
      announce(scan.result.runnerError ? "Run stopped early" : "Run finished", bugs + (bugs === 1 ? " bug" : " bugs") + " in the report.");
      const stopped = scan.result.runnerError;
      const took = durationText(scan.result.durationMs ?? Date.now() - runStarted);
      if (!stopped) setStatus(`Finished in ${took}. The result is above.`, "done");
      else setStatus(/\b(quota|rate limit|credit balance|insufficient credits|API key|429)\b/i.test(stopped)
          ? `The AI could not run, so nothing was clicked after sign-in. ${stopped}`
          : `Stopped early after ${took}: ${stopped}`, "error");
      return;
    }
    if (scan.status === "failed") {
      hideCodePrompt();
      resultNode.textContent = "No result: the run failed. The reason is shown at the bottom of the page.";
      setStatus(`The run failed: ${scan.error || "check the server terminal for details."}`, "error");
      announce("Run failed", scan.error || "");
      return;
    }
    renderActivity(scan.log);
    noteProgress(scan.message);
    stopButton.hidden = false;
    stopButton.disabled = Boolean(scan.stopping);
    stopButton.textContent = scan.stopping ? "Stopping…" : "Stop and get the report";
    if (scan.stopping) {
      hideCodePrompt();
      setStatus("Stopping after the action in hand, then writing the report…", "running");
    } else if (scan.status === "awaiting_2fa" && scan.prompt) {
      showCodePrompt(scan.prompt);
      setStatus(scan.prompt.kind === "robot-check" ? "Paused for the robot check: solve it in the test browser window, then press the button above (or Done in the box there)." : "Paused for the code: type it above, or straight in the test browser window (its QA Agent box or the site's own box).", "running");
    } else {
      hideCodePrompt();
      setStatus(scan.message || "Running…", "running");
    }
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  setStatus("This page stopped waiting after 6 hours. Check the reports folder and the server terminal.", "error");
}

stopButton.addEventListener("click", async () => {
  if (!currentScanId) return;
  stopButton.disabled = true;
  try {
    const response = await fetch(`/api/scans/${encodeURIComponent(currentScanId)}/stop`, { method: "POST" });
    if (!response.ok) throw new Error((await response.json()).error || "Could not stop the run.");
    setStatus("Stopping after the action in hand, then writing the report…", "running");
  } catch (error) {
    stopButton.disabled = false;
    setStatus(error.message, "error");
  }
});

// Follows a run until it ends. Used for a run started here and for one found still running after a refresh.
async function follow(id) {
  currentScanId = id;
  startButton.disabled = true;
  try {
    await pollStatus(id);
  } catch (error) {
    setStatus(error.message, "error");
    document.title = PAGE_TITLE;
  } finally {
    startButton.disabled = false;
    stopButton.hidden = true;
    loadHistory();
  }
}

async function loadHistory() {
  const node = document.querySelector("#history");
  try {
    const data = await (await fetch("/api/history")).json();
    if (data.runs?.length) {
      const state = run => run.status === "failed" ? '<span class="tag failed">Failed</span>' : run.error ? '<span class="tag blocked">Stopped early</span>' : '<span class="tag passed">Finished</span>';
      const what = run => run.kind === "together" ? "Frontend + backend" + (run.what ? ": " + run.what : "") : run.kind === "code-review" ? "Code review" + (run.what ? ": " + run.what : "") : run.scenario ? "Scenario: " + run.scenario : run.status === "failed" ? "" : "Explore";
      const when = run => String(run.finishedAt || run.startedAt || "").replace(/ \d{4},/, ",").replace(/:\d\d (AM|PM).*$/, " $1");
      const bugs = run => run.status === "failed" || typeof run.issueCount !== "number" ? "" : '<span class="bugs' + (run.issueCount ? "" : " none") + '">' + (run.issueCount === 0 ? "No bugs" : run.issueCount + (run.issueCount === 1 ? " bug" : " bugs")) + "</span>";
      node.className = "";
      node.innerHTML = '<ul class="runlist">' + data.runs.map(run =>
        '<li class="run"><span class="run-target" title="' + escapeHtml(run.target || "") + '">' + escapeHtml(run.target || "-") + '</span><span title="' + escapeHtml(run.error || "") + '">' + state(run) + "</span>"
        + '<span class="run-meta">' + escapeHtml([when(run), run.owner, what(run)].filter(Boolean).join(" · ")) + "</span>"
        + '<span class="run-foot">' + (bugs(run) || '<span class="bugs none"></span>')
        + [run.status !== "failed" && '<button type="button" class="linkbtn" data-view="' + escapeHtml(run.id) + '" data-when="' + escapeHtml(run.finishedAt || run.startedAt || "") + '">View</button>', run.excel && '<a href="' + escapeHtml(run.excel) + '" download>Excel</a>', run.word && '<a href="' + escapeHtml(run.word) + '" download>Word</a>'].filter(Boolean).join("")
        + "</span></li>").join("") + "</ul>";
    }
    return data.currentId || null;
  } catch { return null; }
}

codeForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (!currentScanId) return;
  codeSubmit.disabled = true;
  try {
    const response = await fetch(`/api/scans/${encodeURIComponent(currentScanId)}/2fa`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: codeInput.hidden ? "done" : codeInput.value.trim() }) // a robot check has no code: "done" says it was solved
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not submit the code.");
    hideCodePrompt();
    setStatus("Code sent. Continuing…", "running");
  } catch (error) {
    codeReason.textContent = error.message;
    codeSubmit.disabled = false;
  }
});

form.addEventListener("submit", async event => {
  event.preventDefault();
  startButton.disabled = true;
  promptKey = "";
  hideCodePrompt();
  runStarted = Date.now();
  let started = false;
  const value = id => document.querySelector(id).value;
  const account = currentAccount();
  const signIn = account === "signin";
  const body = {
    url: value("#url").trim(),
    instructions: value("#instructions").trim(),
    username: signIn ? value("#username") : "",
    password: signIn ? value("#password") : account === "register" ? value("#registerPassword") : "",
    twoFactorCode: signIn ? value("#twoFactorCode").trim() : "",
    codeFrom: codeFromValue("codeFrom"),
    totpSecret: signIn ? value("#totpSecret").trim() : "",
    environment: value("#environment"),
    allowMutations: document.querySelector("#allowMutations").checked,
    headless: !document.querySelector("#showBrowser").checked,
    fullSweep: document.querySelector("#fullSweep").checked,
    autoRegister: account === "register",
    registerCodeFrom: codeFromValue("regCodeFrom"),
    registerEmail: account === "register" && ownEmail() ? value("#registerEmail").trim() : ""
  };
  try {
    const need = (id, message) => { if (!value(id).trim()) { document.querySelector(id).focus(); throw new Error(message); } };
    if (account === "register" && ownEmail()) need("#registerEmail", 'Fill in the email for the new account, or choose "Demo email".');
    if (currentMode() !== "scenario") {
      body.testTypes = chosenTypes();
      if (!body.testTypes.length) { document.querySelector("#testTypes input").focus(); throw new Error("Choose at least one type of testing."); }
    }
    if (currentMode() === "page") {
      const by = document.querySelector("#pageByUrl").checked ? "url" : "name";
      need(by === "url" ? "#pageUrl" : "#pageName", by === "url" ? "Fill in the URL of the page to explore." : "Fill in the name of the page to explore.");
      body.onlyPage = { by, value: value(by === "url" ? "#pageUrl" : "#pageName").trim() };
    }
    if (signIn) {
      need("#username", 'Fill in the username, or choose "Register" or "No account needed".');
      need("#password", "Fill in the password.");
    }
    if (account === "register" && body.environment === "production") throw new Error("A new account is never registered on a production site. Choose Sign in, or another type of site.");
    const draft = currentMode() === "scenario" ? readScenario() : { steps: [] };
    if (currentMode() === "scenario" && !draft.steps.length) {
      stepsNode.querySelector("textarea")?.focus();
      throw new Error('Write at least one step, or choose "Explore the site".');
    }
    if (draft.steps.some(s => !s.action)) throw new Error('A step has an expected result but nothing in "What to do". Fill it in or remove the step.');
    if (draft.steps.length) {
      body.scenario = draft;
      if (draft.steps.some(s => s.user === "B")) {
        body.secondUser = { username: document.querySelector("#username2").value, password: document.querySelector("#password2").value, totpSecret: document.querySelector("#totpSecret2").value.trim(), codeFrom: codeFromValue("codeFrom2") };
        if (!body.secondUser.username || !body.secondUser.password) {
          document.querySelector(body.secondUser.username ? "#password2" : "#username2").focus();
          throw new Error("A step is set to the second user: fill in the second user's username and password.");
        }
      }
    }
    setStatus("Starting…", "running");
    const response = await fetch("/api/scans", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const data = await response.json();
    if (!response.ok) throw new Error([data.error, ...(data.details || [])].filter(Boolean).join(" ") || "Could not start.");
    // Keep the login details for the next run; only the one-time 2FA code is cleared because it expires.
    document.querySelector("#twoFactorCode").value = "";
    started = true;
    rememberSite(body);
    setStatus("Started.", "running");
    resultNode.closest("section").scrollIntoView({ behavior: "smooth", block: "start" });
    await follow(data.id);
  } catch (error) {
    setStatus(started ? error.message : "Not started: " + error.message, "error");
  } finally {
    startButton.disabled = false;
  }
});
// Asked on the first start (a click is needed for the browser to show the question); the answer is remembered by the browser.
for (const f of [form, document.querySelector("#together-form")]) f.addEventListener("submit", () => { try { if ("Notification" in window && Notification.permission === "default") Notification.requestPermission(); } catch {} });
document.addEventListener("keydown", event => {
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !startButton.disabled) { event.preventDefault(); [...document.querySelectorAll("#scan-form, #review-form, #together-form")].find(f => !f.hidden)?.requestSubmit(); }
});

// ---- scenario builder: steps with expected results, saved by name in this browser ----
const stepsNode = document.querySelector("#steps");
const scenarioName = document.querySelector("#scenarioName");
const stopOnFail = document.querySelector("#stopOnFail");
const savedSelect = document.querySelector("#savedScenarios");
const scenarioNote = document.querySelector("#scenarioNote");
let stepSeq = 0;

function el(tag, props = {}, children = []) {
  const node = Object.assign(document.createElement(tag), props);
  for (const child of children) node.append(child);
  return node;
}

// One step: a numbered point on a timeline, "Do" and "Expect" side by side, who does it and how long to wait as two small pills,
// and small tools to move, copy or remove it (or drag it by its handle).
const ICON_STEP = {
  up: '<path d="M12 19V5M6 11l6-6 6 6"/>', down: '<path d="M12 5v14M6 13l6 6 6-6"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/>', remove: '<path d="M6 6l12 12M18 6L6 18"/>',
  grip: '<circle cx="9" cy="6" r="1.3"/><circle cx="15" cy="6" r="1.3"/><circle cx="9" cy="12" r="1.3"/><circle cx="15" cy="12" r="1.3"/><circle cx="9" cy="18" r="1.3"/><circle cx="15" cy="18" r="1.3"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>', clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'
};
const svgIcon = (name, size = 17) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="${name === "grip" ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_STEP[name]}</svg>`;
const growBox = box => { box.style.height = "auto"; box.style.height = Math.max(46, box.scrollHeight + 2) + "px"; };
let draggedStep = null;

function addStepRow(step = {}, after = null) {
  const id = ++stepSeq;
  const action = el("textarea", { id: "step-do-" + id, rows: 1, maxLength: 4000, value: step.action || "", placeholder: "What the tester does, for example: open Leads and filter by stage New" });
  action.dataset.field = "action";
  const expected = el("textarea", { id: "step-exp-" + id, rows: 1, maxLength: 800, value: step.expected || "", placeholder: "What should be seen, for example: only New leads are listed" });
  expected.dataset.field = "expected";
  const user = el("select", { id: "step-user-" + id, title: "Who carries out this step" }, [el("option", { value: "A", textContent: "Main user" }), el("option", { value: "B", textContent: "Second user" })]);
  user.value = step.user === "B" ? "B" : "A";
  user.dataset.field = "user";
  const wait = el("input", { id: "step-wait-" + id, type: "number", min: 0, max: 900, step: 5, value: step.waitSeconds || 0, title: "How long the expected result may take to appear (a job running, an email arriving)" });
  wait.dataset.field = "wait";
  const tool = (name, label, extra = {}) => { const b = el("button", { type: "button", className: "icon-mini" + (name === "remove" ? " danger" : ""), title: label, ...extra }); b.setAttribute("aria-label", label); b.innerHTML = svgIcon(name); return b; };
  const up = tool("up", "Move this step up"); up.dataset.move = "up";
  const down = tool("down", "Move this step down"); down.dataset.move = "down";
  const copy = tool("copy", "Copy this step below it");
  const remove = tool("remove", "Remove this step");
  const grip = tool("grip", "Drag to move this step"); grip.classList.add("step-grip");
  const doLabel = el("label", { htmlFor: action.id, className: "step-lab" }, [document.createTextNode("Do ")]);
  const chip = el("span", { className: "req-chip", hidden: true, title: "The requirement this step proves" });
  doLabel.append(chip);
  const expLabel = el("label", { htmlFor: expected.id, className: "step-lab" }, [document.createTextNode("Expect")]);
  const userPill = el("label", { className: "meta-pill", htmlFor: user.id }); userPill.innerHTML = svgIcon("user", 14); userPill.append(user);
  const waitPill = el("label", { className: "meta-pill", htmlFor: wait.id }); waitPill.innerHTML = svgIcon("clock", 14); waitPill.append("Wait up to", wait, "s");
  const row = el("li", { className: "step" }, [
    el("div", { className: "step-rail" }, [el("span", { className: "step-num", ariaHidden: "true" }), el("b", { className: "visually-hidden" })]),
    el("div", { className: "step-body" }, [
      el("div", { className: "step-grid" }, [el("div", {}, [doLabel, action]), el("div", {}, [expLabel, expected])]),
      el("div", { className: "step-meta" }, [userPill, waitPill, el("div", { className: "step-tools" }, [grip, up, down, copy, remove])])
    ])
  ]);
  const changed = () => { syncScenario(); saveForm(); };
  up.addEventListener("click", () => { if (row.previousElementSibling) stepsNode.insertBefore(row, row.previousElementSibling); up.focus(); changed(); });
  down.addEventListener("click", () => { if (row.nextElementSibling) stepsNode.insertBefore(row.nextElementSibling, row); down.focus(); changed(); });
  copy.addEventListener("click", () => { const twin = addStepRow({ action: action.value, expected: expected.value, user: user.value, waitSeconds: Number(wait.value) || 0 }, row); twin.querySelector("textarea").focus(); changed(); });
  remove.addEventListener("click", () => {
    const next = row.nextElementSibling || row.previousElementSibling;
    row.remove();
    (next?.querySelector("textarea") || document.querySelector("#addStep")).focus();
    changed();
  });
  for (const box of [action, expected]) box.addEventListener("input", () => { growBox(box); if (box === action) paintStepChip(row); });
  // Drag by the handle: the step follows the pointer; a line shows where it will land.
  grip.addEventListener("pointerdown", () => { row.draggable = true; });
  row.addEventListener("dragstart", event => { draggedStep = row; row.classList.add("dragging"); event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", "step"); });
  row.addEventListener("dragend", () => { row.draggable = false; row.classList.remove("dragging"); draggedStep = null; for (const r of stepsNode.children) r.classList.remove("drop-before", "drop-after"); changed(); });
  row.addEventListener("dragover", event => {
    if (!draggedStep || draggedStep === row) return;
    event.preventDefault();
    const box = row.getBoundingClientRect();
    const before = event.clientY < box.top + box.height / 2;
    for (const r of stepsNode.children) r.classList.remove("drop-before", "drop-after");
    row.classList.add(before ? "drop-before" : "drop-after");
  });
  row.addEventListener("drop", event => {
    if (!draggedStep || draggedStep === row) return;
    event.preventDefault();
    if (row.classList.contains("drop-before")) stepsNode.insertBefore(draggedStep, row); else row.after(draggedStep);
  });
  if (after) after.after(row); else stepsNode.append(row);
  growBox(action); growBox(expected);
  requestAnimationFrame(() => { growBox(action); growBox(expected); });
  paintStepChip(row);
  syncScenario();
  return row;
}
// "[FR-01] Open …": the requirement the step proves, shown as a badge on the step.
function paintStepChip(row) {
  const chip = row.querySelector(".req-chip");
  const tag = (row.querySelector('[data-field="action"]').value.match(/^\s*\[([^\]]{1,24})\]/) || [])[1];
  chip.hidden = !tag;
  chip.textContent = tag || "";
}

// Steps as typed. Rows that are completely empty are left out.
function readScenario() {
  const steps = [...stepsNode.children].map(row => {
    const get = field => row.querySelector('[data-field="' + field + '"]').value;
    return { action: get("action").trim(), expected: get("expected").trim(), user: get("user"), waitSeconds: Math.min(900, Math.max(0, Math.round(Number(get("wait")) || 0))) };
  }).filter(s => s.action || s.expected);
  // Only a description was written: it is run as one step, which the tool splits into steps when the run starts.
  const described = (document.querySelector("#describeText")?.value || "").trim();
  if (!steps.length && described) steps.push({ action: described, expected: "", user: "A", waitSeconds: 0 });
  // Steps made from a requirement document carry its requirement list, so the result can say which requirements are met.
  const doc = window.qaRequirements;
  return { name: scenarioName.value.trim(), stopOnFail: stopOnFail.checked, steps, ...(doc?.requirements?.length ? { requirements: doc.requirements, source: doc.source || "" } : {}) };
}

function loadScenario(s) {
  window.qaRequirements = s?.requirements?.length ? { requirements: s.requirements, source: s.source || "" } : null;
  if (window.qaRequirements && !readStore("qa-doc", null)) writeStore("qa-doc", { source: s.source || "", title: s.name || "", requirements: s.requirements, steps: (s.steps || []).map(({ action, expected, waitSeconds }) => ({ action, expected, waitSeconds })) });
  paintRequirements();
  scenarioName.value = s?.name || "";
  stopOnFail.checked = s?.stopOnFail !== false;
  stepsNode.replaceChildren();
  for (const step of s?.steps || []) addStepRow(step);
  syncScenario();
}

// "When the site asks for a sign-in code": read from the inbox (yopmail accounts only: their inbox is public), or typed by the tester.
// The same choice wherever the tool signs in: the website test, the frontend + backend browser test, the second user.
const CODE_FROM = [
  { user: "#username", name: "codeFrom", hint: "#codeFromInboxHint", key: "qa-code-from" },
  { user: "#username2", name: "codeFrom2", hint: "#codeFrom2InboxHint", key: "qa-code-from-2" },
  { user: "#registerEmail", name: "regCodeFrom", hint: "#regCodeFromInboxHint", key: "qa-reg-code-from" } // registering a new account
].map(c => ({ ...c, choice: (() => { try { return localStorage.getItem(c.key) === "manual" ? "manual" : "inbox"; } catch { return "inbox"; } })() }));
const codeRadios = c => [document.querySelector(`input[name="${c.name}"][value="inbox"]`), document.querySelector(`input[name="${c.name}"][value="manual"]`)];
// Can the tool read the code for this account? Only from a yopmail.com inbox (public). A new demo account always has one.
function inboxInfo(c) {
  if (c.name === "regCodeFrom" && !ownEmail()) return { yop: true, text: "The tool reads the code from the demo yopmail inbox it makes for this run, and enters it." };
  const user = document.querySelector(c.user).value.trim();
  const yop = /@yopmail\.(com|fr|net)$/i.test(user);
  return {
    yop,
    text: yop ? `The tool reads the code from the ${user.split("@")[0]} yopmail inbox and enters it.`
      : c.name === "regCodeFrom" ? "Only for yopmail.com addresses: other inboxes are private, so the code is typed by you."
      : "Only for yopmail.com test accounts: other inboxes are private, so the code is typed by you."
  };
}
function syncCodeFrom() {
  for (const c of CODE_FROM) {
    const [inbox, manual] = codeRadios(c);
    if (!inbox) continue;
    const { yop, text } = inboxInfo(c);
    inbox.disabled = !yop;
    (yop && c.choice === "inbox" ? inbox : manual).checked = true;
    document.querySelector(c.hint).textContent = text;
  }
}
// "inbox" or "manual", as sent with the run.
function codeFromValue(name) {
  const c = CODE_FROM.find(x => x.name === name);
  const [inbox] = codeRadios(c);
  return inbox?.checked && !inbox.disabled ? "inbox" : "manual";
}
// Stored on "click", which comes before the "input" and "change" events, so the choice is kept before the form redraws.
for (const c of CODE_FROM) for (const radio of codeRadios(c)) radio?.addEventListener("click", () => {
  if (radio.disabled || !radio.checked) return;
  c.choice = radio.value;
  try { localStorage.setItem(c.key, c.choice); } catch {}
});

function syncScenario() {
  const rows = [...stepsNode.children];
  rows.forEach((row, i) => {
    row.querySelector("b").textContent = "Step " + (i + 1);
    const num = row.querySelector(".step-num");
    if (num) num.textContent = String(i + 1);
    row.classList.toggle("empty", !row.querySelector('[data-field="action"]').value.trim());
    row.querySelector('[data-move="up"]').disabled = i === 0;
    row.querySelector('[data-move="down"]').disabled = i === rows.length - 1;
  });
  const writtenSteps = rows.filter(r => r.querySelector('[data-field="action"]').value.trim()).length;
  const count = document.querySelector("#stepsCount");
  if (count) count.textContent = writtenSteps ? plural(writtenSteps, "step") : "";
  const clearAll = document.querySelector("#clearScenario");
  if (clearAll) { clearAll.hidden = !writtenSteps && rows.length <= 1; if (clearAll.hidden) document.querySelector("#clearConfirm").hidden = true; }
  const { steps } = readScenario();
  const scenarioMode = currentMode() === "scenario";
  const pageMode = currentMode() === "page";
  const byUrl = document.querySelector("#pageByUrl").checked;
  document.querySelector("#explorePanel").hidden = scenarioMode;
  document.querySelector("#websiteWhatGroup").hidden = scenarioMode; // the steps already say what to check
  document.querySelector("#scenarioPanel").hidden = !scenarioMode;
  document.querySelector("#pagePanel").hidden = !pageMode;
  document.querySelector("#pageNameBox").hidden = byUrl;
  document.querySelector("#pageUrlBox").hidden = !byUrl;
  document.querySelector("#sweepHint").textContent = pageMode
    ? "Click every button on this page before the data checks. Untick for a shorter run."
    : "Open every page and click every button before the data checks. A large site can take an hour or more. Untick for a shorter run.";
  const account = currentAccount();
  document.querySelector("#signinPanel").hidden = account !== "signin";
  syncCodeFrom();
  document.querySelector("#registerPanel").hidden = account !== "register";
  const typedEmail = account === "register" && ownEmail();
  document.querySelector("#registerEmailBox").hidden = !typedEmail;
  document.querySelector("#registerEmail").disabled = !typedEmail; // a hidden box must not hold up the form with its email check
  document.querySelector("#accountNote").hidden = account === "none";
  document.querySelector("#secondUser").hidden = !steps.some(s => s.user === "B");
  if ((document.body.dataset.kind || "website") === "website") startButton.textContent = pageMode ? "Explore this page" : !scenarioMode ? "Start scan" : steps.length ? "Run scenario (" + steps.length + (steps.length === 1 ? " step)" : " steps)") : "Run scenario";
  const urlField = document.querySelector("#url");
  const siteDone = Boolean(urlField.value.trim()) && urlField.checkValidity();
  // A tick on each step that is filled in, on the card and in the step list at the side.
  const filled = id => Boolean(document.querySelector(id).value.trim());
  const done = {
    site: siteDone,
    test: scenarioMode ? steps.length > 0 : chosenTypes().length > 0 && (!pageMode || filled(byUrl ? "#pageUrl" : "#pageName")),
    shared: account === "signin" ? filled("#username") && filled("#password") : account === "register" ? !ownEmail() || filled("#registerEmail") : true
  };
  Object.keys(done).forEach((key, i) => {
    const badge = document.querySelector("#num-" + key);
    badge.classList.toggle("ok", done[key]);
    badge.textContent = done[key] ? "✓" : String(i + 1);
  });
  paintTypesSummary();
  paintReady();
  clearTimeout(window.__qaDocPaint);
  window.__qaDocPaint = setTimeout(() => { repaintDocChoice(); paintStepsPeek(); }, 200);
}


// ---- light or dark theme: follows the computer until the tester chooses, then the choice is remembered ----
const themeButton = document.querySelector("#themeToggle");
function paintTheme() {
  const dark = (document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")) === "dark";
  const label = dark ? "Switch to light theme" : "Switch to dark theme";
  themeButton.setAttribute("aria-label", label);
  themeButton.title = label;
  themeButton.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (dark
    ? '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'
    : '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>') + "</svg>";
  return dark;
}
try { const saved = localStorage.getItem("qa-theme"); if (saved === "dark" || saved === "light") document.documentElement.dataset.theme = saved; } catch {}
paintTheme();
themeButton.addEventListener("click", () => {
  const next = paintTheme() ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("qa-theme", next); } catch {}
  paintTheme();
});
// The kinds of testing ticked under "What to test".
function chosenTypes() {
  return [...document.querySelectorAll("#testTypes input:checked")].map(box => box.value);
}
function setTypes(list) {
  for (const box of document.querySelectorAll("#testTypes input")) box.checked = list.includes(box.value);
}
document.querySelector("#explorePanel").addEventListener("click", event => {
  const quick = event.target.closest("[data-types]");
  if (!quick) return;
  setTypes(quick.dataset.types.split(","));
  syncScenario();
  saveForm();
});
// Registration: true when the tester gives their own address, false for a new demo (yopmail) address.
function ownEmail() {
  return document.querySelector("#regOwn").checked;
}
function currentAccount() {
  return document.querySelector('input[name="account"]:checked')?.value || "signin";
}

// The two ways of testing. Steps written for a scenario are kept while "Explore the site" is chosen, but not run.
function currentMode() {
  return document.querySelector('input[name="mode"]:checked')?.value || "explore";
}
function setMode(mode) {
  document.querySelector(mode === "scenario" ? "#modeScenario" : mode === "page" ? "#modePage" : "#modeExplore").checked = true;
  if (mode === "scenario" && !stepsNode.children.length) addStepRow(); // an empty first step to type into
  syncScenario();
}
for (const radio of document.querySelectorAll('input[name="mode"]')) radio.addEventListener("change", () => setMode(currentMode()));

// Ready-made scenarios to change, so a first scenario does not start from an empty box.
const EXAMPLES = [
  { name: "Example: is a filter also there for a second user?", stopOnFail: false, steps: [
    { action: "Open the Leads page and open its filters", expected: "A Stage filter is shown", user: "A", waitSeconds: 0 },
    { action: "Filter the list by stage New", expected: "Only leads with stage New are listed", user: "A", waitSeconds: 0 },
    { action: "Open the Leads page and open its filters", expected: "The Stage filter is shown for this user too", user: "B", waitSeconds: 0 }
  ] },
  { name: "Example: create a workflow, then run it", stopOnFail: true, steps: [
    { action: "Open Automation, create a workflow named QA Test Workflow and save it", expected: "QA Test Workflow is in the list of workflows", user: "A", waitSeconds: 0 },
    { action: "Run the workflow QA Test Workflow", expected: "A message says the run has started", user: "A", waitSeconds: 0 },
    { action: "Open the run history of QA Test Workflow", expected: "The latest run shows Completed", user: "A", waitSeconds: 120 }
  ] }
];

// Saved scenarios hold only the name and the steps, never a login or password.
function savedScenarios() {
  try { return JSON.parse(localStorage.getItem("qa-scenarios") || "{}") || {}; } catch { return {}; }
}
function refreshSaved(selected = "") {
  const names = Object.keys(savedScenarios()).sort((a, b) => a.localeCompare(b));
  savedSelect.replaceChildren(
    el("option", { value: "", textContent: "Load a saved scenario or an example…" }),
    ...(names.length ? [el("optgroup", { label: "Saved in this browser" }, names.map(n => el("option", { value: "saved:" + n, textContent: n })))] : []),
    el("optgroup", { label: "Examples to start from" }, EXAMPLES.map((x, i) => el("option", { value: "example:" + i, textContent: x.name })))
  );
  savedSelect.value = names.includes(selected) ? "saved:" + selected : "";
}
document.querySelector("#addStep").addEventListener("click", () => addStepRow().querySelector("textarea").focus());

// ---- "Turn into steps": the tester's own words become steps with expected results, to check before starting ----
const describeText = document.querySelector("#describeText");
const describeButton = document.querySelector("#describeSplit");
const describeNote = document.querySelector("#describeNote");
describeButton.addEventListener("click", async () => {
  const current = [...stepsNode.children].map(row => ({ action: row.querySelector('[data-field="action"]').value.trim(), expected: row.querySelector('[data-field="expected"]').value.trim() })).filter(s => s.action || s.expected);
  // An empty box with one long step below: that step is split instead.
  const text = describeText.value.trim() || (current.length === 1 ? current[0].action : "");
  const expected = describeText.value.trim() ? "" : current[0]?.expected || "";
  if (!text) { describeNote.textContent = "Write what to test first."; describeText.focus(); return; }
  // Steps are already written: the tester chooses to replace them or to continue with them (asked once, below the button).
  const choiceBox = document.querySelector("#describeChoice");
  const how = describeButton.dataset.how || "";
  delete describeButton.dataset.how;
  if (describeText.value.trim() && current.length && !how) {
    choiceBox.hidden = false;
    choiceBox.innerHTML = `<b>You already have ${plural(current.length, "step")}.</b><span>Do you want to replace the earlier steps with the new ones, or continue with them and add the new ones after them?</span>
      <div class="doc-choice-btns"><button type="button" class="doc-view" data-how="replace">Replace the earlier steps</button><button type="button" class="ghost" data-how="add">Continue with them, add the new steps</button></div>`;
    choiceBox.querySelector("button").focus();
    return;
  }
  choiceBox.hidden = true;
  describeButton.disabled = true;
  describeButton.textContent = "Making the steps…";
  describeNote.textContent = "";
  try {
    const response = await fetch("/api/scenario/split", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, expected }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not make the steps.");
    if (how === "add") { const mine = window.qaRequirements; putSteps(data.steps, "add", { requirements: mine?.requirements, source: mine?.source || "" }); }
    else loadScenario({ name: scenarioName.value.trim(), stopOnFail: stopOnFail.checked, steps: data.steps.map(s => ({ ...s, user: "A" })) });
    saveForm();
    describeNote.textContent = `${data.steps.length} steps ${how === "add" ? "added after your earlier steps" : "made below"}.${data.note ? " " + data.note : ""} Check them, change anything, then start.`;
    stepsNode.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    describeNote.textContent = error.message;
  } finally {
    describeButton.disabled = false;
    describeButton.textContent = "Turn into steps";
  }
});
document.querySelector("#describeChoice").addEventListener("click", event => {
  const pick = event.target.closest("[data-how]");
  if (!pick) return;
  describeButton.dataset.how = pick.dataset.how;
  describeButton.click();
});
// "Delete all steps" (next to the heading): asks first, then deletes; "Undo" puts them back until the page is left.
{
  const ask = document.querySelector("#clearConfirm"), note = document.querySelector("#clearNote");
  document.querySelector("#clearScenario").addEventListener("click", () => {
    const n = writtenSteps().length;
    document.querySelector("#clearAsk").innerHTML = `Delete <b>${n ? `all ${plural(n, "step")}` : "the empty rows"}</b>? Saved scenarios and the uploaded document are not touched.`;
    note.hidden = true;
    ask.hidden = false;
    document.querySelector("#clearNo").focus();
  });
  document.querySelector("#clearNo").addEventListener("click", () => { ask.hidden = true; document.querySelector("#clearScenario").focus(); });
  document.querySelector("#clearYes").addEventListener("click", () => {
    const kept = { name: scenarioName.value, stopOnFail: stopOnFail.checked, steps: writtenSteps(), ...(window.qaRequirements?.requirements?.length ? { requirements: window.qaRequirements.requirements, source: window.qaRequirements.source || "" } : {}) };
    loadScenario(null); savedSelect.value = ""; scenarioNote.textContent = ""; syncScenario(); saveForm();
    ask.hidden = true;
    if (!kept.steps.length) return;
    note.innerHTML = `${plural(kept.steps.length, "step")} deleted. <button type="button" class="linkbtn">Undo</button>`;
    note.hidden = false;
    note.querySelector("button").addEventListener("click", () => { loadScenario(kept); syncScenario(); saveForm(); note.hidden = true; });
  });
  // Writing a new step ends the chance to undo: the old steps would replace it.
  stepsNode.addEventListener("input", () => { note.hidden = true; });
}
document.querySelector("#saveScenario").addEventListener("click", () => {
  const draft = readScenario();
  if (!draft.name) { scenarioNote.textContent = "Give the scenario a name to save it."; scenarioName.focus(); return; }
  if (!draft.steps.length) { scenarioNote.textContent = "Add at least one step before saving."; return; }
  const all = savedScenarios();
  all[draft.name] = draft;
  try { localStorage.setItem("qa-scenarios", JSON.stringify(all)); } catch { scenarioNote.textContent = "Could not save in this browser."; return; }
  refreshSaved(draft.name);
  scenarioNote.textContent = 'Saved "' + draft.name + '" in this browser.';
});
document.querySelector("#deleteScenario").addEventListener("click", () => {
  if (!savedSelect.value.startsWith("saved:")) { scenarioNote.textContent = "Choose one of your saved scenarios to delete."; return; }
  const name = savedSelect.value.slice(6);
  const all = savedScenarios();
  delete all[name];
  try { localStorage.setItem("qa-scenarios", JSON.stringify(all)); } catch {}
  refreshSaved();
  scenarioNote.textContent = 'Deleted "' + name + '". The steps on screen are kept.';
});
savedSelect.addEventListener("change", () => {
  const choice = savedSelect.value;
  if (choice.startsWith("example:")) {
    const example = EXAMPLES[Number(choice.slice(8))];
    loadScenario({ ...example, name: "" });
    scenarioNote.textContent = "Example loaded. Change the words to match your site.";
    saveForm();
    return;
  }
  const found = savedScenarios()[choice.slice(6)];
  if (found) { loadScenario(found); scenarioNote.textContent = 'Loaded "' + found.name + '".'; saveForm(); }
});
stepsNode.addEventListener("input", syncScenario);
stepsNode.addEventListener("change", syncScenario);
refreshSaved();

// ---- small pictures on the choice cards ----
const ICONS = {
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.2 3 14.8 0 18M12 3c-3 3.2-3 14.8 0 18"/>',
  page: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M9 12h6M9 16h6"/>',
  list: '<path d="M10 6h10M10 12h10M10 18h10"/><path d="M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2"/>',
  name: '<path d="M3 18l4.5-12L12 18M4.6 14h5.8"/><circle cx="17" cy="15" r="3"/><path d="M20 12v6"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  signin: '<path d="M14 4h5v16h-5M4 12h11M11 8l4 4-4 4"/>',
  register: '<circle cx="10" cy="8" r="3.5"/><path d="M3.5 20a6.5 6.5 0 0 1 13 0M19 8v6M16 11h6"/>',
  open: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 7.5-2"/>',
  branch: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="8" r="2"/><path d="M6 7v10M18 10c0 4-6 3-11 7"/>',
  pencil: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
  folder: '<path d="M3 6h6l2 2h10v11H3z"/>',
  cloud: '<path d="M7 18a4.5 4.5 0 0 1-.6-9 6 6 0 0 1 11.4 1.6A3.8 3.8 0 0 1 17.5 18z"/><path d="M12 15v-5M9.5 12.5 12 10l2.5 2.5"/>',
  inbox: '<path d="M4 13l2.5-8h11L20 13v6H4z"/><path d="M4 13h4.5a3.5 3.5 0 0 0 7 0H20"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3.5 7l8.5 6.5L20.5 7"/>'
};
for (const card of document.querySelectorAll(".mode[data-icon]")) {
  const holder = document.createElement("span");
  holder.className = "ico";
  holder.setAttribute("aria-hidden", "true");
  holder.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + ICONS[card.dataset.icon] + "</svg>";
  card.querySelector("input").after(holder);
}

// ---- eye button: show or hide what is typed in a password-style field ----
const EYE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.6 5.1A10.9 10.9 0 0 1 12 5c6.4 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.1M6.5 6.6C3.6 8.5 2 12 2 12s3.6 7 10 7a10.6 10.6 0 0 0 5.4-1.5"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><path d="M3 3l18 18"/></svg>';
for (const button of document.querySelectorAll(".reveal")) {
  const input = document.getElementById(button.dataset.target);
  const what = button.getAttribute("aria-label").replace(/^Show /, "");
  const set = shown => {
    input.type = shown ? "text" : "password";
    button.innerHTML = shown ? EYE_OFF : EYE;
    button.setAttribute("aria-pressed", String(shown));
    button.setAttribute("aria-label", `${shown ? "Hide" : "Show"} ${what}`);
    button.title = `${shown ? "Hide" : "Show"} ${what}`;
  };
  set(false);
  button.addEventListener("click", () => { set(input.type === "password"); input.focus(); });
  // Hide it again when a scan starts, so it is not left readable on screen.
  form.addEventListener("submit", () => set(false));
}

// ---- keep the form filled in across refreshes (never the password, 2FA code or authenticator key) ----
const REMEMBERED = ["url", "environment", "instructions", "username", "fullSweep", "registerEmail", "username2", "pageName", "pageUrl"];
function saveForm() {
  const data = {};
  for (const id of REMEMBERED) {
    const el = document.getElementById(id);
    data[id] = el.type === "checkbox" ? el.checked : el.value;
  }
  data.scenario = readScenario();
  data.mode = currentMode();
  data.account = currentAccount();
  data.pageBy = document.querySelector("#pageByUrl").checked ? "url" : "name";
  data.testTypes = chosenTypes();
  data.regEmail = ownEmail() ? "own" : "demo";
  try { sessionStorage.setItem("qa-form", JSON.stringify(data)); } catch {}
}
function restoreForm() {
  let data = {};
  try { data = JSON.parse(sessionStorage.getItem("qa-form") || "{}"); } catch {}
  for (const id of REMEMBERED) {
    const el = document.getElementById(id);
    if (!(id in data)) continue;
    if (el.type === "checkbox") el.checked = Boolean(data[id]); else el.value = data[id];
  }
  if (data.scenario) loadScenario(data.scenario);
  if (data.pageBy === "url") document.querySelector("#pageByUrl").checked = true;
  if (Array.isArray(data.testTypes)) setTypes(data.testTypes);
  if (data.regEmail === "own") document.querySelector("#regOwn").checked = true;
  const account = document.querySelector('input[name="account"][value="' + (["signin", "register", "none"].includes(data.account) ? data.account : "signin") + '"]');
  account.checked = true;
  setMode(data.mode || (data.scenario?.steps?.length ? "scenario" : "explore"));
}
restoreForm();
statusNode.dataset.idle = "1";

// Says at the top whether the AI is set up, so a missing key is seen before a long run and not after it.
// Asks the tool whether local sites are switched on (and if the AI key is set); used again when the tester comes back to this tab.
function refreshHealth() {
  window.qaHealthAt = Date.now();
  return fetch("/api/health").then(r => r.json()).then(health => {
    const changed = JSON.stringify(health) !== JSON.stringify(window.qaHealth);
    window.qaHealth = health;
    if (changed) paintReady();
    return health;
  }).catch(() => null);
}
addEventListener("focus", () => refreshHealth());
document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshHealth(); });
function paintChip(health) {
  const chip = document.querySelector("#aiChip");
  chip.hidden = false;
  chip.classList.toggle("warn", !health.aiConfigured);
  // Two short lines: what it is, then which AI and model. A long name is cut with "…"; the full text is in the tooltip.
  const service = String(health.aiProvider || "").replace(/\s*\(.*\)\s*$/, "");
  const now = health.aiConfigured ? [service, health.aiModel].filter(Boolean).join(" · ") : "Add a key in My account";
  chip.innerHTML = "<span class=\"ai-now\"><small>" + (health.aiConfigured ? "AI for my tests" : "No AI key yet") + "</small><b>" + escapeHtml(now) + "</b></span>";
  chip.title = health.aiConfigured ? "Your tests run on " + (health.aiProvider || "") + ", model " + health.aiModel + ". Click to change." : "A test cannot start without an AI key. Click to add one.";
}

// ---- which of my saved keys runs my tests, and whether another takes over when it does not work ----
// The same two choices as on "My account", here where the test is started. They are remembered for the next runs.
function paintAiPick(ai, providers) {
  const box = document.querySelector("#aiPick"), select = document.querySelector("#aiPickKey"), other = document.querySelector("#aiPickOther"), note = document.querySelector("#aiPickNote");
  const keys = ai.keys.filter(k => !k.unreadable);
  const labelOf = id => providers.find(p => p.id === id)?.label || id;
  box.hidden = false;
  select.innerHTML = keys.length
    ? keys.map(k => '<option value="' + escapeHtml(k.provider) + '"' + (k.provider === ai.provider ? " selected" : "") + ">" + escapeHtml(labelOf(k.provider) + " · " + (k.model || providers.find(p => p.id === k.provider)?.defaultModel || "") + " (key ends in " + k.ending + ")") + "</option>").join("")
    : "<option>No key saved yet</option>";
  select.disabled = keys.length < 2;
  other.checked = ai.otherKeys && keys.length > 1;
  other.disabled = keys.length < 2;
  const spares = keys.filter(k => k.provider !== (select.value || ai.provider)).map(k => labelOf(k.provider));
  note.innerHTML = !keys.length ? 'A test cannot start without a key. <a href="' + ACCOUNT_URL + '">Add your key in My account</a>.'
    : keys.length === 1 ? 'You have one key, so there is nothing to switch to. <a href="' + ACCOUNT_URL + '">Add a second key in My account</a> to have a spare.'
    : other.checked ? "If " + escapeHtml(labelOf(select.value)) + " cannot answer (limit reached, key refused, service down), the test goes on with: " + escapeHtml(spares.join(", ")) + "."
    : "Only " + escapeHtml(labelOf(select.value)) + " is used. If it cannot answer, the test stops there.";
}
async function saveAiPick(change) {
  const note = document.querySelector("#aiPickNote");
  try {
    const response = await fetch("/api/me/provider", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not be saved.");
    paintAiPick(data.ai, data.providers);
    const health = await refreshHealth();
    if (health) paintChip(health);
  } catch (err) {
    note.textContent = "Not saved: " + err.message;
  }
}
document.querySelector("#aiPickKey").addEventListener("change", event => saveAiPick({ provider: event.target.value }));
document.querySelector("#aiPickOther").addEventListener("change", event => saveAiPick({ otherKeys: event.target.checked }));

// The account menu and the AI key chooser close on a click outside them and on Escape.
{
  for (const menu of document.querySelectorAll("#userMenu, #aiMenu, #kindMenu")) {
    document.addEventListener("click", event => { if (menu.open && !menu.contains(event.target)) menu.open = false; });
    document.addEventListener("keydown", event => { if (event.key === "Escape" && menu.open) { menu.open = false; menu.querySelector("summary").focus(); } });
  }
}

// "Show the test browser": the person's last choice on this browser; before they ever chose, what .env says (HEADLESS).
{
  const box = document.querySelector("#showBrowser");
  box.addEventListener("change", () => { try { localStorage.setItem("qa-show-browser", box.checked ? "yes" : "no"); } catch {} paintReady(); });
}
function paintShowBrowser(health) {
  let saved = null;
  try { saved = localStorage.getItem("qa-show-browser"); } catch {}
  document.querySelector("#showBrowser").checked = saved ? saved === "yes" : !health.headless;
  paintReady();
}

refreshHealth().then(health => {
  if (!health) return;
  paintShowBrowser(health);
  paintChip(health);
  fetch("/api/me").then(r => r.ok ? r.json() : null).then(me => { if (me) paintAiPick(me.ai, me.providers); }).catch(() => {});
  // Who is signed in, and what only the super admin may use (it works on the tool's own computer).
  const me = health.user;
  if (!me) return;
  document.querySelector("#userMenu").hidden = false;
  document.querySelector("#userInitial").textContent = (me.name || me.email).trim().charAt(0).toUpperCase();
  document.querySelector("#userName").textContent = me.name || me.email;
  document.querySelector("#menuName").textContent = (me.name || me.email) + (me.isAdmin ? " (super admin)" : "");
  document.querySelector("#menuEmail").textContent = me.email;
  document.querySelector("#adminLink").hidden = !me.isAdmin;
  for (const id of ["#aiManage", "#accountLink"]) document.querySelector(id).href = ACCOUNT_URL;
  // Another person signed in on this browser: what the one before left here (the form, saved sites and scenarios,
  // the help chat) is theirs, so it is removed before anything is shown.
  try {
    const mark = ADMIN_AREA ? "qa-user-admin" : "qa-user"; // the admin's and a user's sign-in share this browser: each is remembered apart
    const before = localStorage.getItem(mark);
    if (before !== String(me.id)) {
      localStorage.setItem(mark, String(me.id));
      if (before !== null) { // the first time on this browser nothing is removed: what is here is this person's own
        for (const key of Object.keys(localStorage)) if (key.startsWith("qa-") && !["qa-theme", "qa-area", "qa-user", "qa-user-admin", "qa-layout"].includes(key)) localStorage.removeItem(key);
        for (const key of Object.keys(sessionStorage)) if (key.startsWith("qa-")) sessionStorage.removeItem(key);
        location.reload();
        return;
      }
    }
  } catch {}
  const logout = document.querySelector("#logoutButton");
  logout.hidden = false;
  logout.addEventListener("click", async () => { await fetch("/api/auth/logout", { method: "POST" }).catch(() => {}); location.replace(signInPage()); });
}).catch(() => {});

// Data entry is never allowed on a production site: untick and lock the box there.
const environmentSelect = document.querySelector("#environment");
const dataEntryBox = document.querySelector("#allowMutations");
function syncDataEntry() {
  const production = environmentSelect.value === "production";
  if (production) dataEntryBox.checked = false;
  dataEntryBox.disabled = production;
  document.querySelector("#mutationsHint").textContent = production
    ? "Switched off for a production site: the tool only looks and clicks, and saves nothing."
    : 'Fills in forms, saves them and checks the data was saved. This creates real records named "QA Test …". Untick to only look and click.';
}
environmentSelect.addEventListener("change", () => { if (environmentSelect.value !== "production") dataEntryBox.checked = true; syncDataEntry(); });
syncDataEntry();
form.addEventListener("input", () => { syncScenario(); saveForm(); });
// A run that is still going (the page was refreshed or reopened) is picked up again; earlier runs are listed.
loadHistory().then(id => { if (id && !startButton.disabled) { setStatus("A run is in progress.", "running"); follow(id); } });
form.addEventListener("change", () => { syncScenario(); saveForm(); });

// ---- live reload: refresh this page when the server restarts or a page file changes ----
(() => {
  let bootId = null;
  let pending = false;
  const scanRunning = () => startButton.disabled;
  const reload = () => { saveForm(); location.reload(); };
  const stream = new EventSource("/api/dev/reload");
  // A different boot id means the server restarted: any scan it was running is gone, so refresh now.
  stream.addEventListener("boot", event => {
    if (bootId && bootId !== event.data) reload();
    bootId = event.data;
  });
  // A page file changed: refresh, but not in the middle of a scan this tab is following.
  stream.addEventListener("reload", () => {
    if (scanRunning()) pending = true; else reload();
  });
  setInterval(() => { if (pending && !scanRunning()) reload(); }, 1000);
})();

// ---- previous runs: open one again on the page ----
document.querySelector("#history").addEventListener("click", async event => {
  const button = event.target.closest("[data-view]");
  if (!button) return;
  try {
    const response = await fetch("/api/history/" + encodeURIComponent(button.dataset.view));
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not open that run.");
    renderResult(data, button.dataset.when || "an earlier time");
  } catch (error) {
    setStatus(error.message, "error");
  }
});

// ---- load the set-up of a run into the form (passwords are never stored, so they are typed again) ----
function applySettings(s) {
  const set = (id, value) => { const el = document.querySelector(id); if (el.type === "checkbox") el.checked = Boolean(value); else el.value = value ?? ""; };
  set("#url", s.url);
  if (["staging", "local", "production"].includes(s.environment)) set("#environment", s.environment);
  set("#instructions", s.instructions);
  set("#fullSweep", s.fullSweep !== false);
  set("#allowMutations", s.allowMutations);
  if (Array.isArray(s.testTypes) && s.testTypes.length) setTypes(s.testTypes);
  syncDataEntry();
  if (s.onlyPage) {
    document.querySelector(s.onlyPage.by === "url" ? "#pageByUrl" : "#pageByName").checked = true;
    set(s.onlyPage.by === "url" ? "#pageUrl" : "#pageName", s.onlyPage.value);
  }
  if (s.scenario?.steps?.length) loadScenario(s.scenario);
  const account = document.querySelector('input[name="account"][value="' + (["signin", "register", "none"].includes(s.account) ? s.account : "signin") + '"]');
  account.checked = true;
  setMode(s.scenario?.steps?.length ? "scenario" : s.onlyPage ? "page" : "explore");
  syncScenario();
  saveForm();
  setStatus(s.account === "signin" ? "Settings loaded from that run. Type the password, then start." : "Settings loaded from that run. Press start when ready.");
  document.querySelector("#sec-site").scrollIntoView({ behavior: "smooth", block: "start" });
}

// ---- sites tested before, one click to fill in (address, type of site and username; never a password) ----
const recentNode = document.querySelector("#recentSites");
function readSites() {
  try { const list = JSON.parse(localStorage.getItem("qa-sites") || "[]"); return Array.isArray(list) ? list.filter(s => s && typeof s.url === "string") : []; } catch { return []; }
}
function paintSites() {
  const sites = readSites();
  recentNode.hidden = !sites.length;
  recentNode.replaceChildren();
  if (!sites.length) return;
  const lead = document.createElement("span");
  lead.textContent = "Tested before:";
  recentNode.append(lead);
  const nameOf = site => { try { const u = new URL(site.url); return u.host + (u.pathname.length > 1 ? u.pathname : ""); } catch { return site.url; } };
  const seen = {};
  sites.forEach(site => { const n = nameOf(site); seen[n] = (seen[n] || 0) + 1; });
  sites.forEach((site, i) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "pill";
    button.dataset.site = String(i);
    let name = nameOf(site);
    // the same address saved twice (another account or http/https): say which one this chip fills in
    if (seen[name] > 1) name += " · " + (site.username || (/^http:/i.test(site.url) ? "http" : "no account"));
    button.textContent = name;
    button.title = site.url + (site.username ? " · " + site.username : "");
    recentNode.append(button);
  });
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "linkbtn";
  clear.dataset.clearSites = "1";
  clear.textContent = "Clear list";
  recentNode.append(clear);
}
function rememberSite(body) {
  const sites = readSites().filter(s => s.url !== body.url);
  sites.unshift({ url: body.url, environment: body.environment, username: body.username || "" });
  try { localStorage.setItem("qa-sites", JSON.stringify(sites.slice(0, 6))); } catch {}
  paintSites();
}
recentNode.addEventListener("click", event => {
  if (event.target.closest("[data-clear-sites]")) { try { localStorage.removeItem("qa-sites"); } catch {} paintSites(); return; }
  const button = event.target.closest("[data-site]");
  if (!button) return;
  const site = readSites()[Number(button.dataset.site)];
  if (!site) return;
  document.querySelector("#url").value = site.url;
  if (["staging", "local", "production"].includes(site.environment)) document.querySelector("#environment").value = site.environment;
  if (site.username) {
    document.querySelector("#username").value = site.username;
    document.querySelector("#accountSignin").checked = true;
  }
  syncDataEntry();
  syncScenario();
  saveForm();
  document.querySelector(site.username ? "#password" : "#url").focus();
});
paintSites();

// ---- "Test a website" or "Review my code" ----
const reviewForm = document.querySelector("#review-form");
const KIND_TEXT = {
  website: ["Test a website", "Tests a website in a real browser. You get the bugs as Excel and Word, with screenshots. Only for sites you may test."],
  review: ["Review and test code", "Security review, lint, build and unit tests for a branch, before or after it is pushed. Your folder is never changed."]
};
function setKind(kind) {
  if (!KIND_TEXT[kind]) kind = "website";
  const review = kind === "review", together = kind === "together";
  document.body.dataset.kind = kind; // first: what runs below (the Start button text) reads it
  document.body.classList.toggle("reviewing", review || together);
  form.hidden = kind !== "website";
  reviewForm.hidden = !review;
  togetherForm.hidden = !together;
  for (const [id, on] of [["#kindWebsite", kind === "website"], ["#kindReview", review], ["#kindTogether", together]]) {
    const tab = document.querySelector(id);
    tab.classList.toggle("on", on);
    tab.setAttribute("aria-selected", String(on));
    if (on) document.querySelector("#kindNow").innerHTML = tab.innerHTML; // the closed drop-down shows the chosen one
  }
  document.querySelector("#kindMenu").open = false;
  document.querySelector("#introTitle").textContent = KIND_TEXT[kind][0];
  document.querySelector("#introText").textContent = KIND_TEXT[kind][1];
  startButton.setAttribute("form", review ? "review-form" : together ? "together-form" : "scan-form");
  if (review) syncReview(); else if (together) startButton.textContent = "Test both together"; else syncScenario();
  // A folder filled in earlier is read as soon as its tab opens, so the branch lists are ready.
  if (review && rFolder.value.trim() && !repo && !rInfo.textContent) checkFolder();
  if (together) for (const p of ["tb", "tf"]) if (document.querySelector(`#${p}Folder`).value.trim() && !sides[p].info && !document.querySelector(`#${p}Info`).textContent) sides[p].check();
  try { sessionStorage.setItem("qa-kind", kind); } catch {}
  placeShared(kind);
  paintReady();
}
// The blocks every tab uses (the account, what to check, data entry, the code checks, the requirement document) exist once:
// they move into the tab that is open, so what was filled in on one tab is already there on the others.
const SHARED = { doc: "#sharedDoc", account: "#sharedAccount", what: "#sharedWhat", safety: "#sharedSafety", checks: "#sharedChecks" };
function placeShared(kind) {
  for (const [slot, id] of Object.entries(SHARED)) {
    const block = document.querySelector(id);
    const target = document.querySelector(`.shared-slot[data-slot="${slot}"][data-kind="${kind}"]`);
    if (block && target && block.parentElement !== target) target.append(block);
  }
  // Data entry is locked only for a production website; the frontend + backend test always runs on this computer.
  if (kind === "together") {
    document.querySelector("#allowMutations").disabled = false;
    document.querySelector("#mutationsHint").textContent = "Fills in forms and saves them, then checks the data was saved. Use it only with a test database: records are named \"QA Test …\".";
  } else if (typeof syncDataEntry === "function") syncDataEntry();
  paintDoc();
}
const togetherForm = document.querySelector("#together-form");
KIND_TEXT.together = ["Test frontend + backend together", "Checks both branches, matches the frontend's API calls to the backend's routes, then runs both and tests the app in a browser. Your folders are never changed."];
document.querySelector("#kindWebsite").addEventListener("click", () => setKind("website"));
document.querySelector("#kindReview").addEventListener("click", () => setKind("review"));
document.querySelector("#kindTogether").addEventListener("click", () => setKind("together"));

// ---- folders used before, the branches picked in each folder, and the code tabs' options (never a password) ----
function readStore(key, fallback) { try { const v = JSON.parse(localStorage.getItem(key) || "null"); return v ?? fallback; } catch { return fallback; } } // a function: used before this line runs (restoring the form)
function writeStore(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} }
const readFolders = () => { const l = readStore("qa-folders", []); return Array.isArray(l) ? l.filter(f => typeof f === "string" && f) : []; };
function rememberFolder(folder) {
  writeStore("qa-folders", [folder, ...readFolders().filter(f => f.toLowerCase() !== folder.toLowerCase())].slice(0, 8));
  paintFolderChips();
}
const FOLDER_BOXES = [["#rRecent", "#rFolder"], ["#tbRecent", "#tbFolder"], ["#tfRecent", "#tfFolder"]];
function paintFolderChips() {
  const all = readFolders();
  for (const [boxId, inputId] of FOLDER_BOXES) {
    const box = document.querySelector(boxId), now = document.querySelector(inputId).value.trim().replace(/[\\/]+$/, "").toLowerCase();
    const list = all.filter(f => f.toLowerCase() !== now);
    box.replaceChildren();
    box.hidden = !list.length;
    if (!list.length) continue;
    const lead = document.createElement("span");
    lead.textContent = "Used before:";
    box.append(lead);
    for (const f of list) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "pill";
      b.dataset.folder = f;
      b.textContent = f.split(/[\\/]/).filter(Boolean).pop() || f;
      b.title = f;
      box.append(b);
    }
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "linkbtn";
    clear.dataset.clearFolders = "1";
    clear.textContent = "Clear list";
    box.append(clear);
  }
}
for (const [boxId, inputId] of FOLDER_BOXES) {
  document.querySelector(boxId).addEventListener("click", event => {
    if (event.target.closest("[data-clear-folders]")) { writeStore("qa-folders", []); paintFolderChips(); return; }
    const chip = event.target.closest("[data-folder]");
    if (!chip) return;
    const input = document.querySelector(inputId);
    input.value = chip.dataset.folder;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
// The folder is checked by itself: on paste, Enter, leaving the box, choosing it in Browse… or a "Used before" button.
// (Not read again when the path is the one already read: Enter or "Refresh branches" does that.)
function watchFolder(input, check) {
  const ifNew = () => { if (input.value.trim() !== input.dataset.read) check(); };
  input.addEventListener("change", ifNew);
  input.addEventListener("paste", () => setTimeout(ifNew, 0));
  input.addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); check(); } });
}
// Branches picked last time in a folder are picked again (if they still exist).
const branchKey = folder => folder.toLowerCase();
const savedBranches = (folder, side) => (readStore("qa-branches", {})[branchKey(folder)] || {})[side] || {};
function saveBranches(folder, side, value) {
  const all = readStore("qa-branches", {});
  all[branchKey(folder)] = { ...(all[branchKey(folder)] || {}), [side]: value };
  writeStore("qa-branches", all);
}
const pickFirst = (choices, valid) => choices.find(c => c !== undefined && c !== null && valid(c));
const infoWithRefresh = (node, text, side) => { node.innerHTML = escapeHtml(text) + ` <button type="button" class="linkbtn inline" data-refresh="${side}" title="Read the branches again, for example after someone pushed">Refresh branches</button>`; };
const CODE_OPTIONS = ["rFetch", "rPackages", "rAi", "rRun", "rAiTests", "tcFetch", "tbScript", "tbPort", "tfScript", "tfPort", "tfApiVar"];
function saveCodeOptions() {
  const data = { rscope: document.querySelector('input[name="rscope"]:checked')?.value };
  for (const id of CODE_OPTIONS) { const el = document.getElementById(id); data[id] = el.type === "checkbox" ? el.checked : el.value; }
  writeStore("qa-code-options", data);
}
function restoreCodeOptions() {
  const data = readStore("qa-code-options", {});
  for (const id of CODE_OPTIONS) {
    if (!(id in data)) continue;
    const el = document.getElementById(id);
    if (el.type === "checkbox") el.checked = Boolean(data[id]); else el.value = String(data[id] ?? "");
  }
  const scope = document.querySelector(`input[name="rscope"][value="${["branch", "published", "uncommitted", "all"].includes(data.rscope) ? data.rscope : "branch"}"]`);
  scope.checked = true;
}

const rFolder = document.querySelector("#rFolder");
const rBase = document.querySelector("#rBase");
const rInfo = document.querySelector("#rInfo");
let repo = null;
const rBranch = document.querySelector("#rBranch");
const rRun = document.querySelector("#rRun");
const rAiTests = document.querySelector("#rAiTests");
const rEnvFile = document.querySelector("#rEnvFile");
const reviewScope = () => document.querySelector('input[name="rscope"]:checked')?.value || "branch";
function syncReview() {
  const scope = reviewScope();
  document.querySelector("#rBaseBox").hidden = scope !== "branch" && scope !== "published";
  document.querySelector("#rBranchBox").hidden = scope !== "published";
  const compared = scope === "branch" || scope === "published";
  document.querySelector("#rBaseHint").hidden = !compared;
  document.querySelector("#rFetchRow").hidden = scope !== "published";
  document.querySelector("#rBaseHint").textContent = scope === "published"
    ? "Compare with the branch it was made from (for example origin/dev): only what the pushed branch changed is checked."
    : "Compare with the branch yours was made from (for example dev): only your changes are checked.";
  rAiTests.disabled = !rRun.checked;
  if (!rRun.checked) rAiTests.checked = false;
  rEnvFile.disabled = !rRun.checked;
  document.querySelector("#rEnvBrowse").disabled = !rRun.checked;
  const verb = rRun.checked ? "Review and test" : "Review";
  startButton.textContent = `${verb} ${scope === "branch" ? "my branch" : scope === "published" ? "the pushed branch" : scope === "uncommitted" ? "my changes" : "the project"}`;
  const badge = document.querySelector("#num-project");
  badge.classList.toggle("ok", Boolean(repo));
  badge.textContent = repo ? "✓" : "1";
  paintReady();
}
let checkTurn = 0;
async function checkFolder() {
  const folder = rFolder.value.trim();
  const turn = ++checkTurn;
  rFolder.dataset.read = folder;
  repo = null;
  if (!folder) { rInfo.textContent = ""; paintFolderChips(); syncReview(); return; }
  try { localStorage.setItem("qa-review-folder", folder); } catch {}
  rInfo.textContent = "Checking the folder…";
  try {
    const response = await fetch("/api/repo-info?folder=" + encodeURIComponent(folder));
    const data = await response.json();
    if (turn !== checkTurn) return; // the folder was changed again meanwhile
    if (!response.ok) throw new Error(data.error || "Could not read the folder.");
    repo = data;
    const saved = savedBranches(data.folder, "r");
    rBranch._meta = rBase._meta = { info: data.branchInfo || {}, me: data.me || "" };
    const keep = rBase.value;
    rBase.replaceChildren();
    for (const b of data.branches.filter(b => b !== data.current)) rBase.append(new Option(b, b));
    if (!rBase.options.length) rBase.append(new Option("No other branch found", ""));
    rBase.value = pickFirst([saved.base, keep], b => data.branches.includes(b) && b !== data.current) || data.suggestedBase || rBase.options[0].value;
    // Pushed branches: the server's copies (origin/…) first, then the local ones.
    const keepBranch = rBranch.value;
    const remote = data.branches.filter(b => /^origin\//.test(b));
    rBranch.replaceChildren();
    for (const b of [...remote, ...data.branches.filter(b => !/^origin\//.test(b))]) rBranch.append(new Option(b, b));
    if (!rBranch.options.length) rBranch.append(new Option("No branch found", ""));
    const usual = /^(origin\/)?(main|master|dev|develop|development|staging|release|HEAD)$/;
    rBranch.value = pickFirst([saved.branch, keepBranch], b => data.branches.includes(b)) || remote.find(b => !usual.test(b)) || data.branches.find(b => !usual.test(b)) || rBranch.options[0].value;
    for (const id of ["#rScopeBranch", "#rScopePublished", "#rScopeUncommitted"]) document.querySelector(id).disabled = !data.isGit;
    if (!data.isGit) document.querySelector("#rScopeAll").checked = true;
    if (data.isGit) infoWithRefresh(rInfo, `Git repository. You are on branch "${data.current}"${data.uncommitted ? `, with ${data.uncommitted} file(s) changed and not committed` : ""}.`, "r");
    else rInfo.textContent = "This folder is not a git repository: only \"Whole project\" can be reviewed.";
    rememberFolder(data.folder);
  } catch (error) {
    if (turn !== checkTurn) return;
    rInfo.textContent = error.message;
  }
  paintFolderChips();
  syncReview();
}
reviewForm.addEventListener("click", event => { if (event.target.closest('[data-refresh="r"]')) checkFolder(); });
for (const select of [rBranch, rBase]) select.addEventListener("change", () => { if (repo) saveBranches(repo.folder, "r", { branch: rBranch.value, base: rBase.value }); });

// "Browse…": the server opens this computer's own selection window and sends back the full path.
async function browse(kind, button) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = "Choose in the window…";
  if (kind === "folder") rInfo.textContent = "A folder selection window is open. If you do not see it, look behind the browser.";
  try {
    const response = await fetch("/api/pick", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind, start: kind === "folder" ? rFolder.value.trim().replace(/[\\/][^\\/]*$/, "") : (rEnvFile.value.trim().replace(/[\\/][^\\/]*$/, "") || rFolder.value.trim()) }) });
    const data = await response.json();
    if (data.path) {
      if (kind === "folder") { rFolder.value = data.path; await checkFolder(); }
      else { rEnvFile.value = data.path; try { localStorage.setItem("qa-review-envfile", data.path); } catch {} }
    } else if (kind === "folder") {
      rInfo.textContent = data.error || (repo ? rInfo.textContent : "No folder chosen.");
      if (!data.error && repo) await checkFolder();
    } else if (data.error) setStatus(data.error, "error");
  } catch {
    if (kind === "folder") rInfo.textContent = "The selection window could not be opened. Paste the path instead.";
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}
document.querySelector("#rBrowse").addEventListener("click", event => browse("folder", event.currentTarget));
document.querySelector("#rEnvBrowse").addEventListener("click", event => browse("file", event.currentTarget));
watchFolder(rFolder, checkFolder);
reviewForm.addEventListener("change", event => {
  if (event.target.name === "rscope" || event.target === rRun) syncReview();
  saveCodeOptions();
  if (event.target === rEnvFile) { try { localStorage.setItem("qa-review-envfile", rEnvFile.value.trim()); } catch {} }
});

reviewForm.addEventListener("submit", async event => {
  event.preventDefault();
  startButton.disabled = true;
  runStarted = Date.now();
  let started = false;
  try {
    if (!rFolder.value.trim()) { rFolder.focus(); throw new Error("Fill in the project folder."); }
    if (!repo || repo.folder.toLowerCase() !== rFolder.value.trim().replace(/[\/]+$/, "").toLowerCase()) await checkFolder();
    if (!repo) throw new Error(rInfo.textContent || "The folder could not be read.");
    const scope = reviewScope();
    if ((scope === "branch" || scope === "published") && !rBase.value) { rBase.focus(); throw new Error("Choose the branch to compare with (the branch it was made from)."); }
    if (scope === "published" && !rBranch.value) { rBranch.focus(); throw new Error("Choose the pushed branch to review."); }
    if (scope === "published" && rBranch.value.replace(/^origin\//, "") === rBase.value.replace(/^origin\//, "")) { rBase.focus(); throw new Error("The branch to review and the branch to compare with are the same. Pick the branch it was made from."); }
    const body = {
      folder: repo.folder, scope, base: scope === "branch" || scope === "published" ? rBase.value : "",
      branch: scope === "published" ? rBranch.value : "", fetch: document.querySelector("#rFetch").checked,
      useAi: document.querySelector("#rAi").checked, checkPackages: document.querySelector("#rPackages").checked,
      runChecks: rRun.checked, aiTests: rRun.checked && rAiTests.checked, testEnvFile: rRun.checked ? rEnvFile.value.trim() : "",
      ...(() => { const doc = readStore("qa-doc", null); return doc?.requirements?.length ? { requirements: doc.requirements.map(({ id, text }) => ({ id, text })), requirementsSource: doc.source || "" } : {}; })()
    };
    setStatus("Starting the review…", "running");
    const response = await fetch("/api/reviews", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw new Error([data.error, ...(data.details || [])].filter(Boolean).join(" ") || "Could not start.");
    started = true;
    resultNode.closest("section").scrollIntoView({ behavior: "smooth", block: "start" });
    await follow(data.id);
  } catch (error) {
    setStatus(started ? error.message : "Not started: " + error.message, "error");
  } finally {
    startButton.disabled = false;
  }
});

// ---- Branch picker: search inside the list, filter by person, sort; each branch shows who last worked on it and when ----
// (git does not record who created a branch: the author of the branch's latest commit is shown.)
const ago = ms => {
  if (!ms) return "";
  const s = (Date.now() - ms) / 1000;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 60) return `${Math.round(s / 86400)} days ago`;
  return new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
};
let closeOpenPicker = null;
function addBranchPicker(select) {
  const wrap = document.createElement("div");
  wrap.className = "bpick";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "bpick-btn";
  btn.id = select.id + "Pick";
  btn.setAttribute("aria-haspopup", "listbox");
  btn.setAttribute("aria-expanded", "false");
  const panel = document.createElement("div");
  panel.className = "bpick-panel";
  panel.hidden = true;
  panel.innerHTML = '<input type="search" class="bpick-search" placeholder="Search by branch, person or commit message" autocomplete="off" spellcheck="false" aria-label="Search branches">'
    + '<div class="bpick-row"><label>By <select class="bpick-author" aria-label="Show branches by"></select></label>'
    + '<label>Sort <select class="bpick-sort" aria-label="Sort branches"><option value="recent">Latest activity first</option><option value="name">Name A–Z</option><option value="author">Person</option></select></label></div>'
    + '<ul class="bpick-list" role="listbox"></ul><p class="bpick-count muted" role="status"></p>';
  select.before(wrap);
  wrap.append(btn, panel, select);
  select.hidden = true;
  select.tabIndex = -1;
  const label = document.querySelector(`label[for="${select.id}"]`);
  if (label) label.htmlFor = btn.id;
  const search = panel.querySelector(".bpick-search"), author = panel.querySelector(".bpick-author"), sort = panel.querySelector(".bpick-sort");
  const list = panel.querySelector(".bpick-list"), count = panel.querySelector(".bpick-count");
  list.id = select.id + "List";
  btn.setAttribute("aria-controls", list.id);
  let active = 0, shown = [];
  const meta = () => select._meta || { info: {}, me: "" };
  const paintButton = () => {
    const o = select.selectedOptions[0];
    const m = meta().info[o?.value];
    btn.innerHTML = `<span class="bpick-name">${escapeHtml(o?.text || "Choose the folder first")}</span>${m ? `<small>${escapeHtml(m.author)} · ${escapeHtml(ago(m.date))}</small>` : ""}`;
  };
  const fillAuthors = () => {
    const { info, me } = meta();
    const tally = new Map();
    for (const o of select.options) { const a = info[o.value]?.author; if (a) tally.set(a, (tally.get(a) || 0) + 1); }
    const keep = author.value;
    author.replaceChildren(new Option("Anyone", ""));
    if (me && tally.has(me)) author.append(new Option(`Me (${me}, ${tally.get(me)})`, me));
    for (const [a, n] of [...tally].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))) if (a !== me) author.append(new Option(`${a} (${n})`, a));
    author.value = [...author.options].some(o => o.value === keep) ? keep : "";
  };
  const mark = () => {
    for (const li of list.children) li.classList.toggle("active", Number(li.dataset.i) === active);
    const cur = list.querySelector(`li[data-i="${active}"]`);
    if (cur) { cur.scrollIntoView({ block: "nearest" }); search.setAttribute("aria-activedescendant", cur.id); }
  };
  const render = () => {
    const { info } = meta();
    const words = search.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const who = author.value;
    const hits = [...select.options].filter(o => {
      const m = info[o.value] || {};
      if (!o.value) return !who && !words.length; // "the folder as it is" only in the plain list
      if (who && m.author !== who) return false;
      const hay = `${o.text} ${m.author || ""} ${m.subject || ""}`.toLowerCase();
      return words.every(w => hay.includes(w));
    });
    const by = sort.value;
    const rest = hits.filter(o => o.value).sort((a, b) => {
      const ma = info[a.value] || {}, mb = info[b.value] || {};
      if (by === "name") return a.text.localeCompare(b.text);
      if (by === "author") return (ma.author || "~").localeCompare(mb.author || "~") || (mb.date || 0) - (ma.date || 0);
      return (mb.date || 0) - (ma.date || 0) || a.text.localeCompare(b.text);
    });
    shown = [...hits.filter(o => !o.value), ...rest];
    const max = 300;
    list.innerHTML = shown.slice(0, max).map((o, i) => {
      const m = info[o.value];
      return `<li role="option" id="${select.id}-o${i}" data-i="${i}" aria-selected="${o.selected}"${o.selected ? ' class="on"' : ""}><b>${escapeHtml(o.text)}</b>${m ? `<small>${escapeHtml(m.author)} · ${escapeHtml(ago(m.date))}${m.subject ? ` · ${escapeHtml(m.subject)}` : ""}</small>` : ""}</li>`;
    }).join("");
    const total = select.options.length;
    count.textContent = shown.length ? `${shown.length} of ${total} branch${total === 1 ? "" : "es"}${shown.length > max ? `, first ${max} shown: search to narrow down` : ""}` : "No branch matches. If it was pushed just now, press Refresh branches under the folder.";
    active = Math.max(0, shown.findIndex(o => o.selected));
    if (words.length || who) active = 0;
    mark();
  };
  const close = () => {
    panel.hidden = true;
    btn.setAttribute("aria-expanded", "false");
    if (closeOpenPicker === close) closeOpenPicker = null;
  };
  const open = () => {
    if (closeOpenPicker) closeOpenPicker();
    fillAuthors();
    render();
    panel.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    closeOpenPicker = close;
    // open towards the left when there is no room on the right
    panel.classList.toggle("to-left", wrap.getBoundingClientRect().left + Math.min(560, innerWidth - 24) > innerWidth - 12);
    search.focus();
  };
  const choose = i => {
    const o = shown[i];
    if (!o) return;
    select.value = o.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    search.value = ""; // next time the list opens complete (the person filter and the sort are kept)
    close();
    btn.focus();
  };
  btn.addEventListener("click", () => (panel.hidden ? open() : close()));
  btn.addEventListener("keydown", e => { if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); open(); } });
  search.addEventListener("input", render);
  author.addEventListener("change", render);
  sort.addEventListener("change", render);
  panel.addEventListener("keydown", e => {
    if (e.key === "Escape") { e.preventDefault(); close(); btn.focus(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); active = Math.min(shown.length - 1, active + 1); mark(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); active = Math.max(0, active - 1); mark(); }
    else if (e.key === "Enter" && e.target === search) { e.preventDefault(); choose(active); }
  });
  list.addEventListener("click", e => { const li = e.target.closest("li[data-i]"); if (li) choose(Number(li.dataset.i)); });
  document.addEventListener("pointerdown", e => { if (!panel.hidden && !wrap.contains(e.target)) close(); });
  new MutationObserver(() => { paintButton(); if (!panel.hidden) { fillAuthors(); render(); } }).observe(select, { childList: true });
  select.addEventListener("change", paintButton);
  // the value is also set by code (after the folder is read): repaint the button then too
  const native = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
  Object.defineProperty(select, "value", { get() { return native.get.call(this); }, set(v) { native.set.call(this, v); paintButton(); } });
  paintButton();
}
for (const id of ["#rBranch", "#rBase", "#tbBranch", "#tbBase", "#tfBranch", "#tfBase"]) addBranchPicker(document.querySelector(id));

// ---- Frontend + backend together ----
const sides = {};
for (const p of ["tb", "tf"]) {
  const el = id => document.querySelector("#" + p + id);
  const side = { info: null, turn: 0 };
  side.check = async () => {
    const folder = el("Folder").value.trim();
    const turn = ++side.turn;
    el("Folder").dataset.read = folder;
    side.info = null;
    el("Num").classList.remove("ok");
    el("Num").textContent = p === "tb" ? "1" : "2";
    if (!folder) { el("Info").textContent = ""; paintFolderChips(); return; }
    try { localStorage.setItem(`qa-${p}-folder`, folder); } catch {}
    el("Info").textContent = "Checking the folder…";
    try {
      const response = await fetch("/api/repo-info?folder=" + encodeURIComponent(folder));
      const data = await response.json();
      if (turn !== side.turn) return; // the folder was changed again meanwhile
      if (!response.ok) throw new Error(data.error || "Could not read the folder.");
      if (!data.isGit) throw new Error("This folder is not a git repository.");
      side.info = data;
      const saved = savedBranches(data.folder, p);
      el("Branch")._meta = el("Base")._meta = { info: data.branchInfo || {}, me: data.me || "" };
      const keepBranch = el("Branch").value, keepBase = el("Base").value;
      const remote = data.branches.filter(b => /^origin\//.test(b)), local = data.branches.filter(b => !/^origin\//.test(b));
      el("Branch").replaceChildren(new Option(`This folder as it is (${data.current}${data.uncommitted ? ", with uncommitted work" : ""})`, ""));
      for (const b of [...remote, ...local]) el("Branch").append(new Option(b, b));
      const usual = /^(origin\/)?(main|master|dev|develop|development|staging|release|HEAD)$/;
      el("Branch").value = pickFirst([saved.branch, keepBranch || undefined], b => b === "" || data.branches.includes(b)) ?? (remote.find(b => !usual.test(b)) || "");
      el("Base").replaceChildren();
      for (const b of [...remote, ...local]) el("Base").append(new Option(b, b));
      el("Base").value = pickFirst([saved.base, keepBase], b => data.branches.includes(b)) || (["origin/dev", "origin/develop", "dev", "develop", "origin/main", "main", "origin/master", "master"].find(b => data.branches.includes(b)) || el("Base").options[0]?.value || "");
      infoWithRefresh(el("Info"), `Git repository, on branch "${data.current}"${data.uncommitted ? ` with ${data.uncommitted} file(s) not committed` : ""}.`, p);
      el("Num").classList.add("ok");
      el("Num").textContent = "✓";
      rememberFolder(data.folder);
    } catch (error) {
      if (turn !== side.turn) return;
      el("Info").textContent = error.message;
    }
    paintFolderChips();
    paintReady();
  };
  for (const id of ["Branch", "Base"]) el(id).addEventListener("change", () => { if (side.info) saveBranches(side.info.folder, p, { branch: el("Branch").value, base: el("Base").value }); });
  side.values = () => ({
    folder: side.info?.folder || el("Folder").value.trim(), branch: el("Branch").value, base: el("Base").value,
    fetch: document.querySelector("#tcFetch").checked, script: el("Script").value.trim(), envFile: el("Env").value.trim(),
    ...(/^\d{4,5}$/.test(el("Port").value.trim()) ? { port: Number(el("Port").value.trim()) } : {}),
    ...(p === "tf" ? { apiVar: el("ApiVar").value.trim() } : {})
  });
  watchFolder(el("Folder"), side.check);
  el("Env").addEventListener("change", () => { try { localStorage.setItem(`qa-${p}-env`, el("Env").value.trim()); } catch {} });
  try { el("Folder").value = localStorage.getItem(`qa-${p}-folder`) || ""; el("Env").value = localStorage.getItem(`qa-${p}-env`) || ""; } catch {}
  sides[p] = side;
}
togetherForm.addEventListener("click", async event => {
  const button = event.target.closest("button[data-refresh], button[data-browse], button[data-browse-file]");
  if (!button) return;
  const p = button.dataset.refresh || button.dataset.browse || button.dataset.browseFile;
  if (button.dataset.refresh) return sides[p]?.check();
  const input = document.querySelector(`#${p}${button.dataset.browseFile ? "Env" : "Folder"}`);
  const label = button.textContent;
  button.disabled = true;
  button.textContent = "Choose in the window…";
  try {
    const kind = button.dataset.browseFile ? "file" : "folder";
    const start = kind === "folder" ? input.value.trim().replace(/[\\/][^\\/]*$/, "") : (input.value.trim().replace(/[\\/][^\\/]*$/, "") || document.querySelector(`#${p}Folder`).value.trim());
    const data = await (await fetch("/api/pick", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind, start }) })).json();
    if (data.path) { input.value = data.path; input.dispatchEvent(new Event("change", { bubbles: true })); }
    else if (data.error) document.querySelector(`#${p}Info`).textContent = data.error;
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
});
togetherForm.addEventListener("submit", async event => {
  event.preventDefault();
  startButton.disabled = true;
  runStarted = Date.now();
  let started = false;
  try {
    for (const [p, name] of [["tb", "backend"], ["tf", "frontend"]]) {
      const folder = document.querySelector(`#${p}Folder`);
      if (!folder.value.trim()) { folder.focus(); throw new Error(`Fill in the ${name} project folder.`); }
      if (!sides[p].info || sides[p].info.folder.toLowerCase() !== folder.value.trim().replace(/[\\/]+$/, "").toLowerCase()) await sides[p].check();
      if (!sides[p].info) throw new Error(`${name[0].toUpperCase() + name.slice(1)}: ${document.querySelector(`#${p}Info`).textContent}`);
      if (!document.querySelector(`#${p}Base`).value) throw new Error(`Choose what the ${name} branch is compared with.`);
    }
    const body = {
      backend: sides.tb.values(), frontend: sides.tf.values(),
      website: (() => {
        const account = currentAccount(), v = id => document.querySelector(id).value;
        return {
          username: account === "signin" ? v("#username").trim() : "", password: account === "signin" ? v("#password") : account === "register" ? v("#registerPassword") : "",
          totpSecret: account === "signin" ? v("#totpSecret").trim() : "", codeFrom: codeFromValue("codeFrom"),
          autoRegister: account === "register", registerEmail: account === "register" && ownEmail() ? v("#registerEmail").trim() : "", registerCodeFrom: codeFromValue("regCodeFrom"),
          instructions: v("#instructions").trim(), allowMutations: document.querySelector("#allowMutations").checked, headless: !document.querySelector("#showBrowser").checked
        };
      })(),
      checks: { runChecks: rRun.checked, checkPackages: document.querySelector("#rPackages").checked, aiTests: rAiTests.checked && rRun.checked, useAi: document.querySelector("#rAi").checked },
      ...(() => { const doc = readStore("qa-doc", null); return doc?.requirements?.length ? { doc: { source: doc.source || "", title: doc.title || "", requirements: doc.requirements, steps: (doc.steps || []).map(({ action, expected, waitSeconds }) => ({ action, expected: expected || "", waitSeconds: waitSeconds || 0 })) } } : {}; })()
    };
    setStatus("Starting…", "running");
    const response = await fetch("/api/together", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw new Error([data.error, ...(data.details || [])].filter(Boolean).join(" ") || "Could not start.");
    started = true;
    resultNode.closest("section").scrollIntoView({ behavior: "smooth", block: "start" });
    await follow(data.id);
  } catch (error) {
    setStatus(started ? error.message : "Not started: " + error.message, "error");
  } finally {
    startButton.disabled = false;
  }
});
// The shared checks: AI unit tests need the code to run (wherever the checks are shown).
rRun.addEventListener("change", () => { rAiTests.disabled = !rRun.checked; if (!rRun.checked) rAiTests.checked = false; });
// The shared account and fields also live in this form: their panels and memory follow them here.
togetherForm.addEventListener("change", () => { syncScenario(); saveForm(); saveCodeOptions(); });
togetherForm.addEventListener("input", event => { syncCodeFrom(); syncScenario(); saveForm(); if (event.target.type !== "password") saveCodeOptions(); });
reviewForm.addEventListener("change", () => saveForm());

fetch("/api/health").then(r => r.json()).then(h => {
  document.querySelector("#rAiHint").textContent = `Logic and access-control flaws. Sends the changed code (secrets hidden) to ${h.aiProvider || "the AI"}.`;
  document.querySelector("#rAiTestsHint").textContent = `Reports only failures that are bugs in the code. Sends the changed files to ${h.aiProvider || "the AI"}.`;
}).catch(() => {});
try { rFolder.value = localStorage.getItem("qa-review-folder") || ""; rEnvFile.value = localStorage.getItem("qa-review-envfile") || ""; } catch {}
restoreCodeOptions();
syncCodeFrom(); // the restored test accounts decide whether the inbox can be read
rRun.dispatchEvent(new Event("change"));
paintFolderChips();
let startKind = "website";
try { startKind = ["review", "together"].includes(sessionStorage.getItem("qa-kind")) ? sessionStorage.getItem("qa-kind") : "website"; } catch {}
setKind(startKind);

// ---- "Before you start": what each part of the form holds, what is still missing; the bottom bar says the same ----
// (Reads the forms only when called: it is first called while the page is still being set up.)
function readyItems(kind) {
  const $ = id => document.querySelector(id);
  const val = id => $(id).value.trim();
  const base = f => f.split(/[\\/]/).filter(Boolean).pop() || f;
  const folderNote = (input, info) => val(input) ? ($(info).textContent.startsWith("Checking") ? "Reading the folder…" : "Folder not readable") : "Choose the folder";
  if (kind === "review") {
    const scope = $('input[name="rscope"]:checked')?.value || "branch";
    const compared = scope === "branch" || scope === "published";
    const what = { branch: "My branch", published: "Pushed branch", uncommitted: "Uncommitted changes", all: "Whole project" }[scope];
    const whatOk = Boolean(repo) && (!compared || Boolean($("#rBase").value)) && (scope !== "published" || Boolean($("#rBranch").value));
    const picked = [["#rPackages", "packages"], ["#rAi", "AI review"], ["#rRun", "lint, build, tests"], ["#rAiTests", "AI tests"]].filter(([id]) => $(id).checked && !$(id).disabled).map(([, n]) => n);
    return [
      { label: "Project", ok: Boolean(repo), detail: repo ? base(repo.folder) + (repo.isGit ? " · on " + repo.current : "") : folderNote("#rFolder", "#rInfo"), need: "the project folder", go: "#rFolder" },
      { label: "What to review", ok: whatOk, detail: !repo ? what + " · after the folder" : scope === "branch" ? `${what}, compared with ${$("#rBase").value || "?"}` : scope === "published" ? `${$("#rBranch").value || "?"}, compared with ${$("#rBase").value || "?"}` : what, need: repo ? "the branches" : "", go: "#sec-rscope" },
      { label: "Checks", ok: true, detail: "Secrets and risky code" + (picked.length ? ", " + picked.join(", ") : "") + ((d => d?.requirements?.length ? `, ${d.requirements.length} requirements` : "")(readStore("qa-doc", null))), go: "#sec-rchecks" }
    ];
  }
  if (kind === "together") {
    const side = (p, name) => {
      const info = sides[p]?.info;
      return { label: name, ok: Boolean(info), detail: info ? `${base(info.folder)} · ${$(`#${p}Branch`).value || "as it is"}` : folderNote(`#${p}Folder`, `#${p}Info`), need: `the ${name.toLowerCase()} folder`, go: `#${p}Folder` };
    };
    const picked = [["#rRun", "review and tests"], ["#rPackages", "packages"], ["#rAiTests", "AI tests"], ["#rAi", "AI review"]].filter(([id]) => $(id).checked && !$(id).disabled).map(([, n]) => n);
    return [
      side("tb", "Backend"), side("tf", "Frontend"),
      { ...accountReadyItem(), label: "Browser test" },
      { label: "Checks", ok: true, detail: "API match" + (picked.length ? ", " + picked.join(", ") : "") + ((d => d?.requirements?.length ? `, ${d.requirements.length} requirements` : "")(readStore("qa-doc", null))), go: "#tcFetch" }
    ];
  }
  const url = $("#url");
  let host = "";
  try { host = new URL(url.value.trim()).host; } catch {}
  // Local addresses are refused by the server unless ALLOW_PRIVATE_TARGETS=true: say so before Start is pressed.
  const hostname = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  const localHost = /^(localhost|.*\.localhost|.*\.local|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|0\.0\.0\.0|::1)$/.test(hostname);
  // The setting is asked again (at most every 3 s) so a reading from before .env was saved is never trusted.
  if (localHost && Date.now() - (window.qaHealthAt || 0) > 3000) refreshHealth();
  const localBlocked = localHost && (!window.qaHealth || window.qaHealth.localSites !== true);
  const siteOk = Boolean(url.value.trim()) && url.checkValidity() && Boolean(host) && !localBlocked;
  const mode = currentMode(), account = currentAccount(), steps = readScenario().steps, types = chosenTypes();
  const byUrl = $("#pageByUrl").checked, pageVal = val(byUrl ? "#pageUrl" : "#pageName");
  const test = mode === "scenario"
    ? { ok: steps.length > 0, detail: steps.length ? `${steps.length} test step${steps.length === 1 ? "" : "s"}` : "Add at least one step", need: "at least one test step" }
    : mode === "page"
      ? { ok: Boolean(pageVal) && types.length > 0, detail: pageVal ? "One page: " + pageVal : "Page missing", need: "the page" }
      : { ok: types.length > 0, detail: types.length ? `Whole site · ${types.length === 5 ? "all 5 types" : types.length + " of 5 types"}` : "Choose a type of testing", need: "a type of testing" };
  const acc = accountReadyItem();
  return [
    localBlocked
      ? !window.qaHealth
        ? { label: "Website", ok: false, detail: "Checking whether local sites are switched on…", need: "a moment: checking the local-sites setting", go: "#url" }
        : { label: "Website", ok: false, detail: "Local sites are off: set ALLOW_PRIVATE_TARGETS=true in .env", say: "This is a local address, and local sites are switched off for safety. To test your own local app, set ALLOW_PRIVATE_TARGETS=true in the .env file and save it: the tool restarts by itself.", go: "#url" }
      : { label: "Website", ok: siteOk, detail: host || (url.value.trim() ? "Not a full address (https://…)" : "Address missing"), need: "the website address", go: "#url" },
    { label: "What to test", ...test, go: "#sec-test" },
    { label: "Account", ...acc },
    { label: "Safety", ok: true, detail: ($("#allowMutations").checked ? "Saves test data, never deletes" : "Only looks and clicks") + ($("#showBrowser").checked ? " · browser shown" : " · browser hidden"), go: "#sharedSafety" }
  ];
}
function paintReady() {
  const list = document.querySelector("#readyList"), sum = document.querySelector("#readySum");
  if (!list) return;
  let items;
  try { items = readyItems(document.body.dataset.kind || "website"); } catch { return; } // a form not set up yet
  list.innerHTML = items.map((it, i) => `<li class="${it.ok ? "done" : "todo"}"><button type="button" data-go="${escapeHtml(it.go)}"><span class="dot" aria-hidden="true">${it.ok ? "✓" : i + 1}</span><span>${escapeHtml(it.label)}<span class="visually-hidden">: ${it.ok ? "done" : "to fill in"}.</span></span><small>${escapeHtml(it.detail)}</small></button></li>`).join("");
  const missing = items.filter(it => !it.ok);
  sum.className = "tag " + (missing.length ? "blocked" : "passed");
  sum.textContent = missing.length ? `${missing.length} to fill in` : "Ready";
  if (statusNode.dataset.idle === "1" && !startButton.disabled) {
    const special = missing.find(it => it.say);
    setStatus(special ? special.say : missing.length ? "Still to fill in: " + missing.map(it => it.need).filter(Boolean).join(", ") + "." : "Ready to start.");
    statusNode.dataset.idle = "1";
    statusNode.classList.toggle("idle-hint", !special); // on wide screens the checklist right above already says this
  }
  paintWizard(items);
}
document.querySelector("#readyList").addEventListener("click", event => {
  const go = event.target.closest("[data-go]")?.dataset.go;
  const target = go && document.querySelector(go);
  if (!target) return;
  const field = /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName);
  target.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: field ? "center" : "start" });
  if (field) target.focus({ preventScroll: true });
});
// After a run has ended (or did not start), editing the form shows the checklist state again in the bottom bar.
for (const f of [form, reviewForm, togetherForm]) for (const type of ["input", "change"]) f.addEventListener(type, () => {
  if (!startButton.disabled && !statusNode.classList.contains("running")) statusNode.dataset.idle = "1";
  paintReady();
});
paintReady();

// ---- "Make steps from the document": a requirement or test-case document becomes requirements and test steps ----
// One requirement document for every test (stored in this browser): the website test and the frontend + backend browser
// test follow its steps; the code review checks the code against its requirements.
function paintDoc() {
  const box = document.querySelector("#reqBox");
  if (!box) return;
  const doc = readStore("qa-doc", null);
  const kind = document.body.dataset.kind || "website";
  box.hidden = !doc?.requirements?.length;
  document.querySelector("#reqClear").hidden = !doc;
  paintDocPeek(doc);
  if (!doc?.requirements?.length) { if (!document.querySelector("#reqResult.loading, #reqResult.error")) paintDocResult("none"); return; }
  const reqs = doc.requirements, untestable = reqs.filter(r => r.untestable).length;
  document.querySelector("#reqSummary").textContent = `${plural(reqs.length, "requirement")} from ${doc.source || "the document"}${doc.steps?.length ? ` · ${plural(doc.steps.length, "step")}` : ""}${untestable ? ` (${untestable} not testable in the browser)` : ""}`;
  document.querySelector("#reqList").innerHTML = reqs.map(r => `<li><b>${escapeHtml(r.id)}</b><span>${escapeHtml(r.text)}</span>${r.untestable ? `<small>Not testable in the browser: ${escapeHtml(r.untestable)}</small>` : ""}</li>`).join("");
  if (!document.querySelector("#reqResult.loading")) paintDocResult("done");
}
// The result card under the document box: reading, ready (with the numbers and a way to the steps), or what went wrong.
// The tester stays on the step they are on; "View the steps" takes them to the steps when they want to see them.
function paintDocResult(state, info = {}) {
  const card = document.querySelector("#reqResult");
  if (!card) return;
  const doc = readStore("qa-doc", null);
  const kind = document.body.dataset.kind || "website";
  card.className = `doc-result ${state}`;
  card.hidden = state === "none" || (state === "done" && !doc?.requirements?.length);
  clearInterval(window.__qaDocClock);
  if (card.hidden) { card.innerHTML = ""; return; }
  const icon = path => `<span class="doc-result-ico" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${path}</svg></span>`;
  if (state === "loading") {
    card.innerHTML = `<span class="doc-result-ico spin" aria-hidden="true"></span><div class="doc-result-main"><b>Reading ${escapeHtml(info.name || "the document")}…</b><span>${info.count > 1 ? "All of them are read first, then the AI writes the steps for them together, part by part." : "The AI reads it part by part and writes a step for every row of its tables."} ${info.count > 1 ? "Several documents" : "A long guide"} can take a few minutes. You can keep filling in the form.</span>
      <div class="doc-progress" id="reqBar" aria-hidden="true"><i></i></div>
      <span class="doc-timer"><b id="reqTimer">0 s</b> so far · <span id="reqEta">${escapeHtml(info.estimate || "usually under a minute")}</span></span>
      <span class="doc-part" id="reqPart" hidden></span></div>
      <div class="doc-result-actions"><button type="button" class="ghost" id="reqStop">Stop reading</button></div>`;
    const began = info.began || Date.now();
    document.querySelector("#reqStop").addEventListener("click", () => window.__qaDocStop?.());
    // The real progress comes from the tool every few seconds: which part of how many the AI is on. The time left is
    // worked out from the parts that are done, so it is right for a fast service and for the slow AI on this computer.
    let at = null, asked = 0;
    const tick = async () => {
      const node = document.querySelector("#reqTimer");
      if (!node) return;
      const passed = Date.now() - began;
      node.textContent = durationText(passed);
      if (++asked % 3 === 1) at = await fetch("/api/requirements/progress").then(r => r.ok ? r.json() : null).catch(() => null) || at;
      const eta = document.querySelector("#reqEta"), part = document.querySelector("#reqPart"), bar = document.querySelector("#reqBar");
      if (!eta || !at) return;
      if (at.parts) {
        const done = at.part - 1;
        part.hidden = false;
        part.textContent = `Part ${at.part} of ${at.parts}${at.title ? `: ${at.title.replace(/^#+\s*/, "")}` : ""}${at.steps ? ` · ${plural(at.steps, "step")} written so far` : ""}`;
        bar.classList.add("known");
        bar.firstElementChild.style.width = `${Math.max(4, Math.round((done + 0.5) / at.parts * 100))}%`;
        eta.textContent = done > 0 ? `about ${durationText(Math.max(15000, Math.round((at.partBegan - at.began) / done * (at.parts - done) - (Date.now() - at.partBegan)) ))} left`
          : at.slow ? "the AI on this computer is slow: expect a few minutes for each part" : at.parts > 1 ? `${at.parts} parts to read` : eta.textContent;
      } else if (at.slow) eta.textContent = "the AI on this computer is slow: expect several minutes";
      if (at.slow && !document.querySelector("#reqSlow")) part.insertAdjacentHTML("afterend", `<span class="doc-part" id="reqSlow">It is read by ${escapeHtml(at.ai || "Ollama")}. An AI service with a key (My account) reads the same document in about a minute.</span>`);
    };
    tick();
    window.__qaDocClock = setInterval(tick, 1000);
    return;
  }
  if (state === "error") {
    card.innerHTML = `${icon('<path d="M12 8v5M12 17h.01"/><circle cx="12" cy="12" r="9"/>')}<div class="doc-result-main"><b>The document could not be used</b><span>${escapeHtml(info.message || "")}</span></div>`;
    return;
  }
  const reqs = doc.requirements, steps = doc.steps || [], untestable = reqs.filter(r => r.untestable).length;
  const inSteps = kind === "website" && docInSteps(doc);
  if (!("extra" in info)) info.extra = window.__qaDocExtra || ""; // a repaint keeps what was said about the reading
  // Steps are already written there: the tester chooses to remove them or to keep them and add the new ones.
  const written = kind === "website" && steps.length && !inSteps ? writtenSteps().length : 0;
  const said = kind === "review" ? "The review checks the code against each requirement."
    : kind === "together" ? "The browser test follows the steps, and both sides' code is checked against the requirements."
    : inSteps ? `The steps are in "Run my test steps". Look through them, then start.`
    : written ? `Its steps are not in "Run my test steps" yet: choose below what happens to the steps you already have.` : `Its steps are not in "Run my test steps" yet.`;
  card.dataset.written = String(kind === "website" && steps.length && !inSteps ? written : "");
  const over = written + steps.length > MAX_RUN_STEPS;
  const choice = written ? `<div class="doc-choice">
        <b>"Run my test steps" already has ${plural(written, "step")}.</b>
        <span>Do you want to replace the earlier steps with the new ${plural(steps.length, "step")}, or continue with them and add the new ones after them${over ? ` (a run takes at most ${MAX_RUN_STEPS} steps, so only the first ${Math.max(0, MAX_RUN_STEPS - written)} new ones fit)` : ""}.</span>
        <div class="doc-choice-btns">
          <button type="button" class="doc-view" data-use="replace">Replace the earlier steps</button>
          <button type="button" class="ghost" data-use="add"${written >= MAX_RUN_STEPS ? " disabled" : ""}>Continue with them, add the new steps</button>
        </div>
      </div>` : "";
  const preview = steps.slice(0, 3).map((s, i) => `<li><span>${i + 1}</span>${escapeHtml(String(s.action).replace(/^\s*\[[^\]]+\]\s*/, "").slice(0, 110))}</li>`).join("");
  card.innerHTML = `${icon('<path d="M5 12.5l4.5 4.5L19 7.5"/>')}
    <div class="doc-result-main">
      <b>${steps.length && kind !== "review" ? `${plural(steps.length, "step")} ready` : `${plural(reqs.length, "requirement")} found`}</b>
      <span>from ${escapeHtml(doc.source || "the document")}. ${said}</span>
      <div class="doc-stats"><span><b>${reqs.length}</b> requirement${reqs.length === 1 ? "" : "s"}</span>${steps.length ? `<span><b>${steps.length}</b> step${steps.length === 1 ? "" : "s"}</span>` : ""}${untestable ? `<span class="warn"><b>${untestable}</b> not testable in a browser</span>` : ""}</div>
      ${preview && kind !== "review" ? `<ol class="doc-preview">${preview}${steps.length > 3 ? `<li class="more">and ${steps.length - 3} more</li>` : ""}</ol>` : ""}
      ${info.extra ? `<span class="doc-result-extra">${escapeHtml(info.extra)}</span>` : ""}
    </div>
    <div class="doc-result-actions">
      ${kind === "website" && steps.length && !written ? `<button type="button" class="doc-view" id="reqView">${inSteps ? "View the steps" : "Use and view the steps"} <span aria-hidden="true">→</span></button>` : ""}
      <button type="button" class="linkbtn" id="reqShowReqs">See the requirements</button>
    </div>${choice}`;
  card.classList.toggle("has-choice", Boolean(choice));
  const use = how => {
    const now = readStore("qa-doc", null);
    if (!now?.steps?.length) return;
    if (!docInSteps(now)) {
      // Steps were written since the card was drawn: show the choice instead of removing them unasked.
      if (!how && writtenSteps().length) { paintDocResult("done"); return; }
      const said = useDocSteps(now, how || "replace");
      document.querySelector("#reqNote").textContent = said;
    }
    stepsNode.scrollIntoView({ behavior: "smooth", block: "start" }); // in step-by-step mode this opens the step that holds them
  };
  card.querySelector("#reqView")?.addEventListener("click", () => use(""));
  for (const button of card.querySelectorAll("[data-use]")) button.addEventListener("click", () => use(button.dataset.use));
  card.querySelector("#reqShowReqs")?.addEventListener("click", () => { const box = document.querySelector("#reqBox"); box.open = true; box.scrollIntoView({ behavior: "smooth", block: "nearest" }); });
}
// Extras (the last step): which document the test is checked against. The document itself is chosen in "What to test".
function paintDocPeek(doc) {
  const peek = document.querySelector("#docPeek");
  if (!peek) return;
  peek.hidden = !doc?.requirements?.length;
  if (peek.hidden) return;
  document.querySelector("#docPeekTitle").textContent = `Tested against ${doc.source || "your document"}`;
  document.querySelector("#docPeekInfo").textContent = `${plural(doc.requirements.length, "requirement")}${doc.steps?.length ? ` · ${plural(doc.steps.length, "step")}` : ""}. Each requirement gets its own result in the report.`;
}
document.querySelector("#docPeekChange")?.addEventListener("click", () => {
  if (currentMode() !== "scenario") { document.querySelector("#modeScenario").checked = true; setMode("scenario"); }
  document.querySelector("#sharedDoc").scrollIntoView({ behavior: "smooth", block: "center" }); // in step-by-step mode this opens "What to test"
});
function paintRequirements() { paintDoc(); } // (older name, used when steps are loaded: a function, so it exists before this line runs)
// The choice in the result card counts the steps written now: drawn again when that number changes.
function repaintDocChoice() {
  const card = document.querySelector("#reqResult");
  if (!card || card.hidden || !card.classList.contains("done") || (document.body.dataset.kind || "website") !== "website") return;
  const doc = readStore("qa-doc", null);
  if (!doc?.steps?.length || docInSteps(doc)) return;
  if (card.dataset.written !== String(writtenSteps().length)) paintDocResult("done");
}
// Extras (the last step before starting): the steps that will run, to read through. "Edit the steps" opens them.
function paintStepsPeek() {
  const box = document.querySelector("#stepsPeek");
  if (!box) return;
  const steps = currentMode() === "scenario" ? writtenSteps() : [];
  box.hidden = !steps.length;
  if (!steps.length) return;
  document.querySelector("#stepsPeekTitle").textContent = `Your test steps (${steps.length})`;
  document.querySelector("#stepsPeekList").innerHTML = steps.map(s => {
    const tag = (s.action.match(/^\s*\[([^\]]{1,24})\]/) || [])[1];
    return `<li>${tag ? `<span class="req-chip">${escapeHtml(tag)}</span>` : ""}${escapeHtml(s.action.replace(/^\s*\[[^\]]{1,24}\]\s*/, ""))}${s.expected ? `<small>Expect: ${escapeHtml(s.expected)}</small>` : ""}</li>`;
  }).join("");
}
document.querySelector("#stepsPeekEdit").addEventListener("click", () => {
  stepsNode.scrollIntoView({ behavior: "smooth", block: "start" }); // in step-by-step mode this opens "What to test"
  stepsNode.querySelector("textarea")?.focus({ preventScroll: true });
});
stepsNode.addEventListener("input", () => { clearTimeout(window.__qaPeekPaint); window.__qaPeekPaint = setTimeout(paintStepsPeek, 300); });
// The steps written in "Run my test steps" now (empty rows left out).
function writtenSteps() {
  return [...stepsNode.children].map(row => {
    const get = field => row.querySelector('[data-field="' + field + '"]').value;
    return { action: get("action").trim(), expected: get("expected").trim(), user: get("user"), waitSeconds: Math.min(900, Math.max(0, Math.round(Number(get("wait")) || 0))) };
  }).filter(s => s.action);
}
// Are this document's steps the ones in "Run my test steps"? Not while a newly read document waits for the tester's choice.
function docInSteps(doc) { return Boolean(doc?.steps?.length) && !doc.pending && window.qaRequirements?.source === doc.source; }
// Puts steps into "Run my test steps": instead of the ones there ("replace"), or after them ("add": the requirement
// list those steps carry is kept). Used by the documents and by the help chat. Returns how many were left out.
function putSteps(steps, how, { name = "", requirements, source = "" } = {}) {
  const old = how === "add" ? writtenSteps() : [];
  const fit = steps.slice(0, Math.max(0, MAX_RUN_STEPS - old.length));
  loadScenario({
    name: (how === "add" && scenarioName.value.trim()) || name || scenarioName.value.trim(),
    stopOnFail: how === "add" ? stopOnFail.checked : false,
    steps: [...old, ...fit.map(s => ({ ...s, user: s.user || "A" }))],
    ...(requirements?.length ? { requirements: requirements.slice(0, MAX_RUN_STEPS), source: source.slice(0, 200) } : {})
  });
  if (currentMode() !== "scenario") { document.querySelector("#modeScenario").checked = true; setMode("scenario"); }
  syncScenario();
  saveForm();
  return steps.length - fit.length;
}
// The document's steps into "Run my test steps", with its requirements attached. "add" keeps the steps already there
// and the requirements they prove: a new requirement whose id is taken gets a free one, and its steps follow.
// Returns a sentence saying what was done.
function useDocSteps(doc, how = "replace") {
  const { pending, ...plain } = doc;
  let merged = plain;
  if (how === "add") {
    const mine = window.qaRequirements?.requirements || [];
    const taken = new Set(mine.map(r => r.id)), rename = new Map();
    const added = doc.requirements.map(r => {
      let id = r.id;
      if (taken.has(id) && /^R\d+$/i.test(id)) { let n = 1; while (taken.has("R" + n)) n++; id = "R" + n; }
      else if (taken.has(id)) { let n = 2; while (taken.has(`${r.id.slice(0, 20)}-${n}`)) n++; id = `${r.id.slice(0, 20)}-${n}`; }
      taken.add(id);
      rename.set(r.id, id);
      return { ...r, id };
    });
    const old = writtenSteps();
    const steps = doc.steps.map(s => ({ ...s, action: s.action.replace(/^(\s*\[)([^\]]{1,24})(\])/, (all, a, id, b) => a + (rename.get(id.trim()) || id) + b) }));
    const before = window.qaRequirements?.source || "";
    merged = {
      source: (before && before !== doc.source ? `${before} + ${doc.source}` : doc.source).slice(0, 200), title: doc.title || "",
      requirements: [...mine, ...added].slice(0, MAX_RUN_STEPS),
      steps: [...old.map(({ action, expected, waitSeconds }) => ({ action, expected, waitSeconds })), ...steps].slice(0, MAX_RUN_STEPS)
    };
    writeStore("qa-doc", merged); // every tab now tests against the old and the new documents together
    const left = putSteps(steps, "add", { requirements: merged.requirements, source: merged.source });
    paintDoc();
    return `Continued with your ${plural(old.length, "earlier step")} and added ${plural(steps.length - left, "step")} from ${doc.source} after them.${left ? ` ${plural(left, "step")} did not fit: a run takes at most ${MAX_RUN_STEPS}.` : ""}`;
  }
  const removed = writtenSteps().length;
  writeStore("qa-doc", merged);
  putSteps(doc.steps, "replace", { name: doc.title || doc.source.replace(/\.[^.]+$/, ""), requirements: doc.requirements, source: doc.source });
  paintDoc();
  return `${removed ? `Replaced the ${plural(removed, "earlier step")}. ` : ""}The ${plural(doc.steps.length, "step")} from ${doc.source} are in "Run my test steps".`;
}
const DOC_MAX_FILES = 10, DOC_MAX_BYTES = 20 * 1024 * 1024;
// One name for the documents read together: "A.pdf", "A.pdf + B.docx", or "A.pdf + 4 more".
function docSourceName(names) {
  const all = names.join(" + ");
  return (names.length <= 3 && all.length <= 120 ? all : `${names[0].slice(0, 80)} + ${names.length - 1} more`).slice(0, 200);
}
document.querySelector("#reqMake").addEventListener("click", async () => {
  const input = document.querySelector("#reqFile"), note = document.querySelector("#reqNote"), button = document.querySelector("#reqMake");
  const files = [...(input.files || [])];
  if (!files.length) { note.textContent = "Choose the documents first."; input.focus(); return; }
  if (files.length > DOC_MAX_FILES) { note.textContent = `At most ${DOC_MAX_FILES} documents can be read together: ${files.length} were chosen.`; return; }
  if (files.reduce((n, f) => n + f.size, 0) > DOC_MAX_BYTES) { note.textContent = files.length > 1 ? "Together the files are larger than 20 MB." : "The file is larger than 20 MB."; return; }
  const many = files.length > 1;
  button.disabled = true;
  button.textContent = many ? "Reading the documents…" : "Reading the document…";
  note.textContent = "";
  // How long it usually takes: a kept plan comes back at once; a PDF may hold only pictures of its pages, which the AI
  // reads one by one; a large document is planned part by part.
  const began = Date.now();
  const bytes = files.reduce((n, f) => n + f.size, 0), hasPdf = files.some(f => /\.pdf$/i.test(f.name));
  const estimate = hasPdf ? "usually 30 seconds to 2 minutes for a PDF (longer when its pages are scanned)"
    : bytes > 300 * 1024 || many ? "usually 1 to 3 minutes for this much text" : "usually 20 to 60 seconds";
  paintDocResult("loading", { name: many ? `${files.length} documents` : files[0].name, count: files.length, began, estimate });
  try {
    // Every file is read first; the steps are made from all of them together.
    const sent = [];
    for (const file of files) {
      sent.push({ name: file.name, data: await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
        reader.onerror = () => reject(new Error(`${file.name} could not be read.`));
        reader.readAsDataURL(file);
      }) });
    }
    // The same documents give the same steps (the plan is kept). Pressing the button again for the files that were
    // just read asks the AI for a new plan.
    const fileKey = files.map(file => `${file.name}|${file.size}|${file.lastModified}`).join("\n");
    const fresh = window.__qaPlannedFile === fileKey;
    const stopper = new AbortController();
    window.__qaDocStop = () => stopper.abort();
    const response = await fetch("/api/requirements", { signal: stopper.signal, method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ files: sent, purpose: "browser", fresh, allowMutations: document.querySelector("#allowMutations").checked }) });
    const plan = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(plan.error || (many ? "The documents could not be used." : "The document could not be used."));
    window.__qaPlannedFile = fileKey;
    const doc = { source: docSourceName(files.map(file => file.name)), title: plan.title || "", requirements: plan.requirements, steps: plan.steps || [] };
    const kind = document.body.dataset.kind || "website";
    // On the website tab the steps go straight into "Run my test steps" when nothing is written there (or the same
    // steps already are), without leaving the step the tester is on. When other steps are written there, they are
    // not touched: the result card asks whether to remove them or to keep them and add the new ones.
    const written = writtenSteps();
    const same = written.length === doc.steps.length && doc.steps.every((s, i) => s.action === written[i].action);
    let said = "";
    if (!doc.steps.length || same) writeStore("qa-doc", doc);
    else if (kind === "website" && !written.length) {
      window.__qaStay = true;
      try { said = useDocSteps(doc, "replace"); } finally { window.__qaStay = false; }
    } else writeStore("qa-doc", { ...doc, pending: true });
    if (same && doc.steps.length) { window.qaRequirements = { requirements: doc.requirements, source: doc.source }; saveForm(); }
    note.textContent = said;
    window.__qaDocExtra = (plan.cached ? "" : `Read and turned into steps in ${durationText(Date.now() - began)}. `) + (many ? `${files.length} documents were read and planned together. They are used on every tab.` : "The same document is used on every tab.")
      + (plan.cached ? ` These are the same steps as last time for ${many ? "these documents" : "this document"}${plan.plannedAt ? ` (planned ${plan.plannedAt})` : ""}. Press "Plan again" to have the AI plan ${many ? "them" : "it"} afresh.` : "")
      + (plan.truncated ? (many ? ` Too long to read in full: ${(plan.cut || []).join(", ")} (each document up to 60,000 characters, 150,000 together).` : " The document is long: only its first 60,000 characters (or 40 PDF pages) were read.") : "")
      + (plan.pictured?.length ? (many ? ` No text is stored in ${plan.pictured.join(", ")}, so the AI read pictures of the pages: check the steps against the document.` : " This PDF stores no text, so the AI read pictures of its pages: check the steps against the document.") : "") + (plan.note ? " " + plan.note : "");
    document.querySelector("#reqResult").className = "doc-result";
    paintDoc();
    paintDocResult("done");
    paintReady();
  } catch (error) {
    if (error.name === "AbortError" && window.__qaDocQuiet) { /* stopped by "Remove" or by a newly chosen file: they say what happened */ }
    else if (error.name === "AbortError") { paintDocResult(readStore("qa-doc", null)?.requirements?.length ? "done" : "none"); note.textContent = `Reading was stopped after ${durationText(Date.now() - began)}. No steps were made.`; }
    else paintDocResult("error", { message: `${error.message} (stopped after ${durationText(Date.now() - began)})` });
  } finally {
    window.__qaDocStop = null;
    window.__qaDocQuiet = false;
    button.disabled = false;
    button.textContent = "Plan again";
    if (!input.files?.length) { button.hidden = true; button.textContent = "Read it again"; } // removed while it was read
    if (window.__qaDocNext) { window.__qaDocNext = false; setTimeout(() => button.click(), 0); } // a file chosen while reading
  }
});
// Stops a reading that is going on, without a message of its own. True when one was going on.
function stopDocQuietly() {
  if (!window.__qaDocStop) return false;
  window.__qaDocQuiet = true;
  window.__qaDocStop();
  return true;
}
document.querySelector("#reqClear").addEventListener("click", () => {
  window.__qaDocNext = false;
  const wasReading = stopDocQuietly();
  writeStore("qa-doc", null);
  window.__qaDocExtra = "";
  window.qaRequirements = null; // the steps stay, without the requirement list
  document.querySelector("#reqNote").textContent = wasReading ? "Reading was stopped and the document was removed: no test uses it now." : "The document was removed: no test uses it now.";
  paintDocResult("none");
  document.querySelector(".doc-picker.has-file")?.classList.remove("has-file");
  for (const list of document.querySelectorAll(".drop-files")) { list.hidden = true; list.innerHTML = ""; }
  for (const how of document.querySelectorAll(".drop-how")) how.innerHTML = "Drop files here, or <u>choose files</u>";
  document.querySelector("#reqFile").value = "";
  paintDoc();
  paintReady();
});
paintDoc();

// ---- document boxes as drop zones: drop a file, or click to choose one, and it is read at once ----
for (const picker of document.querySelectorAll(".doc-picker")) {
  const input = picker.querySelector(".doc-input");
  const make = picker.querySelector('button[id$="Make"]');
  const how = picker.querySelector(".drop-how");
  if (!input || !make) continue;
  input.addEventListener("change", () => {
    const files = [...(input.files || [])];
    if (!files.length) return;
    picker.classList.add("has-file");
    const size = bytes => bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + " MB" : Math.max(1, Math.round(bytes / 1024)) + " KB";
    how.innerHTML = `${plural(files.length, "file")} chosen · ${size(files.reduce((n, f) => n + f.size, 0))} · <u>choose others</u>`;
    const list = picker.querySelector(".drop-files");
    if (list) {
      list.hidden = false;
      list.innerHTML = files.map(f => {
        const ext = (f.name.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() || "file";
        return `<span class="file-chip"><i class="ext ${escapeHtml(ext)}">${escapeHtml(ext.slice(0, 4))}</i><span class="file-name">${escapeHtml(f.name)}</span><small>${size(f.size)}</small></span>`;
      }).join("");
    }
    make.hidden = false; // "Read it again", for after the document was changed
    if (make.id === "reqMake" && stopDocQuietly()) { window.__qaDocNext = true; return; } // read as soon as the old reading has stopped
    make.click();
  });
  for (const type of ["dragenter", "dragover"]) picker.addEventListener(type, event => { event.preventDefault(); picker.classList.add("over"); });
  for (const type of ["dragleave", "drop"]) picker.addEventListener(type, () => picker.classList.remove("over"));
  picker.addEventListener("drop", event => {
    event.preventDefault();
    if (!event.dataTransfer?.files?.length) return;
    input.files = event.dataTransfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

// ---- "Test types and depth": folded away, with a one-line summary; what each type checks is in its tooltip ----
for (const label of document.querySelectorAll("#testTypes .type")) label.title = label.querySelector("span span")?.textContent || "";
function paintTypesSummary() {
  const node = document.querySelector("#typesSummary");
  if (!node) return;
  const names = [...document.querySelectorAll("#testTypes input:checked")].map(i => i.closest(".type").querySelector("b").textContent);
  node.textContent = `${names.length === 5 ? "all 5 types" : names.length ? names.join(", ") : "no type chosen"} · ${document.querySelector("#fullSweep").checked ? "full sweep" : "quick run"}`;
  // A choice that needs attention is not hidden away.
  if (!names.length) document.querySelector("#typesBox").open = true;
}
for (const type of ["change", "click"]) document.querySelector("#typesBox").addEventListener(type, () => setTimeout(paintTypesSummary, 0));
paintTypesSummary();

// The account part of "Before you start", for the website test and the frontend + backend browser test (the same fields).
function accountReadyItem() {
  const $ = id => document.querySelector(id);
  const val = id => $(id).value.trim();
  const account = currentAccount();
  const user = val("#username"), pass = $("#password").value;
  const acc = account === "signin"
    ? { ok: Boolean(user && pass), detail: !user && !pass ? "Username and password missing" : !user ? "Username missing" : !pass ? "Password missing" : "Signs in as " + user + ($("#codeFromInbox").checked && !$("#codeFromInbox").disabled ? " · code read from inbox" : " · you enter any code"), need: !user && !pass ? "the username and password" : !user ? "the username" : "the password", go: !user ? "#username" : "#password" }
    : account === "register"
      ? { ok: !ownEmail() || Boolean(val("#registerEmail")), detail: ownEmail() ? (val("#registerEmail") ? "Registers " + val("#registerEmail") : "Email missing") : "Registers with a demo email", need: "the email for the new account", go: ownEmail() ? "#registerEmail" : "#sharedAccount" }
      : { ok: true, detail: "No sign-in", go: "#sharedAccount" };
  if (account === "register" && acc.ok) acc.detail += codeFromValue("regCodeFrom") === "inbox" ? " · code read from inbox" : " · you enter the code";
  return acc;
}

// ---- step by step: each tab shows one part at a time, with Back and Next ----
// "Show all on one page" brings back the long form. Anything that jumps to a field (the checklist, an error,
// a required field left empty) opens the step that holds it first.
function wizardState() {
  if (!window.__qaWizard) {
    let all = false;
    try { all = localStorage.getItem("qa-layout") === "all"; } catch {}
    window.__qaWizard = { step: {}, all };
  }
  return window.__qaWizard;
}
function wizardForms() { return [...document.querySelectorAll("#scan-form, #review-form, #together-form")]; }
function wizardSteps(form) { return [...form.querySelectorAll(":scope > section.card")].filter(sec => !sec.hidden); }
function wizardTitle(sec) { if (sec.dataset.step) return sec.dataset.step; const h = sec.querySelector("h2"); return h ? (h.firstChild?.textContent || h.textContent).trim() : "Step"; }
function wizardGo(form, index, scroll = true) {
  const steps = wizardSteps(form);
  wizardState().step[form.id] = Math.max(0, Math.min(index, steps.length - 1));
  paintWizard();
  if (scroll) {
    const nav = form.querySelector(":scope > .wizard");
    const top = nav.getBoundingClientRect().top + window.scrollY - 84;
    if (window.scrollY > top) window.scrollTo({ top, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }
}
function revealStepOf(el) {
  if (!el || !el.closest || wizardState().all || window.__qaStay) return; // __qaStay: fill things in without leaving the step the tester is on
  const sec = el.closest("form > section.card");
  if (!sec || !sec.classList.contains("wz-off")) return;
  const form = sec.parentElement;
  wizardState().step[form.id] = wizardSteps(form).indexOf(sec);
  paintWizard();
}
function paintWizard(items) {
  const state = wizardState();
  document.body.classList.toggle("steps-mode", !state.all);
  if (!items) { try { items = readyItems(document.body.dataset.kind || "website"); } catch { items = []; } }
  for (const form of wizardForms()) {
    const steps = wizardSteps(form);
    if (!steps.length) continue;
    let nav = form.querySelector(":scope > .wizard");
    if (!nav) {
      nav = document.createElement("nav");
      nav.className = "wizard";
      nav.setAttribute("aria-label", "Steps");
      nav.innerHTML = '<ol class="wsteps"></ol><button type="button" class="linkbtn wtoggle"></button>';
      form.prepend(nav);
      nav.addEventListener("click", event => {
        const pick = event.target.closest("[data-step]");
        if (pick) {
          const i = Number(pick.dataset.step);
          if (wizardState().all) wizardSteps(form)[i]?.scrollIntoView({ behavior: "smooth", block: "start" });
          else wizardGo(form, i);
          return;
        }
        if (event.target.closest(".wtoggle")) {
          wizardState().all = !wizardState().all;
          try { localStorage.setItem("qa-layout", wizardState().all ? "all" : "steps"); } catch {}
          paintWizard();
        }
      });
    }
    const current = Math.min(state.step[form.id] || 0, steps.length - 1);
    const doneOf = sec => {
      const mine = items.filter(it => { const t = it.go && document.querySelector(it.go); return t && sec.contains(t); });
      return mine.length ? mine.every(it => it.ok) : null;
    };
    // Buttons are updated in place, never redrawn: leaving a field repaints this bar, and a redrawn button
    // under the mouse would swallow the click that made the field lose focus.
    const list = nav.querySelector(".wsteps");
    const titles = steps.map(wizardTitle);
    if (list.dataset.titles !== titles.join("|")) {
      list.dataset.titles = titles.join("|");
      list.innerHTML = titles.map((t, i) => `<li><button type="button" class="wstep" data-step="${i}"><span class="wnum" aria-hidden="true"></span><span class="wname">${escapeHtml(t)}</span><span class="visually-hidden wsay"></span></button></li>`).join("");
    }
    list.querySelectorAll(".wstep").forEach((button, i) => {
      const done = doneOf(steps[i]), missed = done === false && i < current;
      button.classList.toggle("done", Boolean(done));
      button.classList.toggle("todo", missed);
      if (!state.all && i === current) button.setAttribute("aria-current", "step"); else button.removeAttribute("aria-current");
      button.querySelector(".wnum").textContent = done ? "✓" : String(i + 1);
      button.querySelector(".wsay").textContent = done ? " (done)" : missed ? " (still to fill in)" : "";
    });
    nav.querySelector(".wtoggle").textContent = state.all ? "Show step by step" : "Show all on one page";
    steps.forEach((sec, i) => {
      sec.classList.toggle("wz-off", !state.all && i !== current);
      let foot = sec.querySelector(":scope > .wizard-foot");
      if (!foot) {
        foot = document.createElement("div");
        foot.className = "wizard-foot";
        foot.innerHTML = '<button type="button" class="ghost wback">← Back</button><button type="button" class="wnext"></button>';
        sec.append(foot);
        foot.addEventListener("click", event => {
          const list = wizardSteps(form), at = list.indexOf(sec);
          if (event.target.closest(".wback")) wizardGo(form, at - 1);
          else if (event.target.closest(".wnext")) {
            if (at < list.length - 1) wizardGo(form, at + 1);
            else startButton.click();
          }
        });
      }
      const last = i === steps.length - 1;
      foot.querySelector(".wback").hidden = i === 0;
      const next = foot.querySelector(".wnext");
      next.textContent = last ? startButton.textContent : `Next: ${wizardTitle(steps[i + 1])} →`;
      next.classList.toggle("go", last);
      next.disabled = last && startButton.disabled;
    });
  }
}
{
  const scroll = Element.prototype.scrollIntoView, focus = HTMLElement.prototype.focus;
  Element.prototype.scrollIntoView = function (...args) { revealStepOf(this); return scroll.apply(this, args); };
  HTMLElement.prototype.focus = function (...args) { revealStepOf(this); return focus.apply(this, args); };
  // a required field left empty in a hidden step: open that step so the browser can point at it
  document.addEventListener("invalid", event => revealStepOf(event.target), true);
}
paintWizard();

// ---- "Ask the AI": a help conversation for a tester who is not sure what to fill in or what to test ----
// It is told what is filled in so far (never a password, code or key). Steps it writes can be put into
// "Run my test steps": instead of the ones there, or after them. The conversation is kept until the tab is closed.
(() => {
  const panel = document.querySelector("#helpPanel"), opener = document.querySelector("#helpOpen");
  const log = document.querySelector("#helpLog"), chips = document.querySelector("#helpChips");
  const box = document.querySelector("#helpText"), send = document.querySelector("#helpSend");
  const FIRST = ["I do not know what to test", "What do I fill in here?", "Write test steps for my site", "Which way of testing should I choose?"];
  const HELLO = "Hi! I can help you decide what to test and what to fill in on this page. Tell me about your site in a sentence or two, or pick one of the questions below.";
  let chat = [], next = FIRST, busy = false;
  let pics = []; // pictures waiting to be sent with the next message (JPEG data addresses)
  const MAX_PICS = 3;
  const pending = document.querySelector("#helpPics");
  // A screenshot is made smaller (at most 1600 px wide or high) and sent as JPEG, so it stays quick to send.
  const shrink = file => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("The picture could not be read."));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("This file is not a picture the browser can show."));
      img.onload = () => {
        const scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
        const canvas = Object.assign(document.createElement("canvas"), { width: Math.max(1, Math.round(img.naturalWidth * scale)), height: Math.max(1, Math.round(img.naturalHeight * scale)) });
        const g = canvas.getContext("2d");
        g.fillStyle = "#fff"; g.fillRect(0, 0, canvas.width, canvas.height); // a see-through background becomes white
        g.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", 0.82));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
  function paintPics() {
    pending.innerHTML = pics.map((src, i) => `<span class="help-pic"><img src="${src}" alt="Picture ${i + 1} to send"><button type="button" data-drop="${i}" aria-label="Remove picture ${i + 1}" title="Remove">×</button></span>`).join("");
  }
  async function addPics(files) {
    for (const file of [...files].filter(f => /^image\//.test(f.type))) {
      if (pics.length >= MAX_PICS) { note(`At most ${MAX_PICS} pictures go with one message.`); break; }
      try { pics.push(await shrink(file)); } catch (error) { note(error.message); }
    }
    paintPics();
    box.focus();
  }
  try { const kept = JSON.parse(sessionStorage.getItem("qa-help") || "null"); if (Array.isArray(kept?.chat)) { chat = kept.chat; next = Array.isArray(kept.next) ? kept.next : []; } } catch {}
  // Pictures are not kept (they are large): after a refresh the message says that pictures were sent.
  const keep = () => { try { sessionStorage.setItem("qa-help", JSON.stringify({ chat: chat.slice(-40).map(({ pics, ...m }) => m), next })); } catch {} };

  // What the helper is told about the form. Never a password, a code or a key; the address without what follows "?".
  function formNow() {
    const kind = document.body.dataset.kind || "website";
    const doc = readStore("qa-doc", null);
    const steps = writtenSteps();
    let url = document.querySelector("#url").value.trim();
    try { const u = new URL(url); url = u.origin + u.pathname; } catch { url = url.split(/[?#]/)[0]; }
    let missing = [];
    try { missing = readyItems(kind).filter(it => !it.ok).map(it => `${it.label || ""}: ${it.detail || it.need || ""}`.slice(0, 200)).slice(0, 12); } catch {}
    return {
      tab: kind === "review" ? "Review & test code" : kind === "together" ? "Frontend + backend" : "Test a website",
      url: url.slice(0, 2048), environment: document.querySelector("#environment").value,
      way: { explore: "Explore the site", page: "Explore one page", scenario: "Run my test steps" }[currentMode()] || "",
      account: { signin: "Sign in with a test account", register: "Register a new account", none: "No account needed" }[currentAccount()] || "",
      dataEntry: document.querySelector("#allowMutations").checked, aiConfigured: Boolean(window.qaHealth?.aiConfigured),
      steps: steps.slice(0, 40).map(s => s.action.slice(0, 300)), stepCount: steps.length,
      document: String(doc?.source || "").slice(0, 300), requirementCount: doc?.requirements?.length || 0, stillMissing: missing,
      lastRun: lastRun()
    };
  }

  // How the last run went (or the one going on): what the page says, and the steps that did not pass with what was seen.
  function lastRun() {
    const r = window.qaLastResult;
    const bad = (r?.scenario?.steps || []).filter(x => x.status && x.status !== "passed").slice(0, 8)
      .map(x => ({ step: Number(x.n) || 0, action: String(x.action || "").slice(0, 300), result: String(x.status || "").slice(0, 20), seen: String(x.actual || "").slice(0, 500) }));
    const activity = [...document.querySelectorAll("#result li")].slice(0, 6).map(li => li.textContent.trim().slice(0, 220)).filter(Boolean);
    return { status: statusNode.textContent.trim().slice(0, 400), stoppedBecause: String(r?.runnerError || "").slice(0, 400), stepsNotPassed: bad, onScreen: bad.length ? [] : activity };
  }
  // The first questions offered: about the run that just had a problem, when there is one.
  function firstChips() {
    const bad = lastRun().stepsNotPassed[0];
    return bad ? [`Why did step ${bad.step} not pass?`, "How do I fix it?", ...FIRST.slice(0, 2)] : FIRST;
  }

  function paint() {
    if (!chat.length) next = firstChips();
    const rich = text => escapeHtml(text).replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>"); // the AI sometimes marks words as bold
    const bubble = (m, i) => {
      if (m.role === "user") return `<div class="help-msg user">${escapeHtml(m.text)}${(m.pics || []).map(src => `<img src="${src}" alt="Picture you sent">`).join("")}${m.picCount && !m.pics ? `<span class="pic-gone">(${plural(m.picCount, "picture")} sent)</span>` : ""}</div>`;
      const steps = m.steps?.length ? `<ol class="help-steps">${m.steps.map(s => `<li>${escapeHtml(s.action)}${s.expected ? `<small>Expect: ${escapeHtml(s.expected)}</small>` : ""}</li>`).join("")}</ol><div class="help-use" data-msg="${i}">${m.used ? `<span>${escapeHtml(m.used)}</span>` : `<button type="button" data-act="use">Use these ${plural(m.steps.length, "step")}</button>`}</div>` : "";
      return `<div class="help-msg ai">${rich(m.text)}${steps}</div>`;
    };
    log.innerHTML = `<div class="help-msg ai">${escapeHtml(HELLO)}</div>` + chat.map(bubble).join("") + (busy ? `<div class="help-msg ai wait">Thinking…</div>` : "");
    chips.innerHTML = busy ? "" : next.map(text => `<button type="button" class="pill">${escapeHtml(text)}</button>`).join("");
    send.disabled = busy;
    send.textContent = busy ? "Wait…" : "Send";
    log.scrollTop = log.scrollHeight;
  }
  function note(text, kind = "error") {
    const node = el("div", { className: "help-msg " + kind, textContent: text });
    log.append(node);
    log.scrollTop = log.scrollHeight;
  }

  async function ask(text) {
    text = String(text || "").trim();
    const sent = pics;
    if (!text && sent.length) text = "What is wrong in this picture, and how do I fix it?";
    if (!text || busy) return;
    chat.push({ role: "user", text: text.slice(0, 2000), ...(sent.length ? { pics: sent, picCount: sent.length } : {}) });
    busy = true;
    box.value = "";
    pics = [];
    paintPics();
    paint();
    try {
      // What the helper said before goes back with the steps it gave, so it can change them when asked.
      const messages = chat.slice(-30).map(m => ({ role: m.role, text: (m.text + (m.steps?.length ? "\nSteps given:\n" + m.steps.map((s, i) => `${i + 1}. ${s.action} (expect: ${s.expected})`).join("\n") : "") + (m.picCount ? `\n[The tester sent ${plural(m.picCount, "picture")} with this message.]` : "")).slice(0, 4000) }));
      while (messages[0]?.role !== "user") messages.shift();
      const response = await fetch("/api/assist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messages, form: formNow(), images: sent.map(src => src.replace(/^data:[^,]*,/, "")) }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "The AI could not answer.");
      chat.push({ role: "ai", text: data.reply, steps: data.steps || [] });
      next = data.suggestions || [];
      busy = false;
      keep();
      paint();
    } catch (error) {
      // The question goes back into the box, so it can be sent again.
      chat.pop();
      busy = false;
      paint();
      box.value = text;
      pics = sent;
      paintPics();
      note(error.message + " Your message is still in the box: press Send to try again.");
    }
    if (!panel.hidden) box.focus();
  }

  function open(show) {
    panel.hidden = !show;
    opener.setAttribute("aria-expanded", String(show));
    if (show) { paint(); box.focus(); } else opener.focus();
  }
  opener.addEventListener("click", () => open(panel.hidden));
  document.querySelector("#helpClose").addEventListener("click", () => open(false));
  document.querySelector("#helpNew").addEventListener("click", () => { if (busy) return; chat = []; next = firstChips(); keep(); paint(); box.focus(); });
  panel.addEventListener("keydown", event => {
    if (event.key === "Escape") { event.stopPropagation(); open(false); }
    if (event.key === "Enter") event.stopPropagation(); // Ctrl + Enter starts a run elsewhere on the page, not here
  });
  document.querySelector("#helpForm").addEventListener("submit", event => { event.preventDefault(); ask(box.value); });
  document.querySelector("#helpNew").addEventListener("click", () => { pics = []; paintPics(); });
  box.addEventListener("keydown", event => { if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); ask(box.value); } });
  // A picture: chosen with the button, pasted (Ctrl + V) or dropped on the chat.
  const picker = document.querySelector("#helpFile");
  document.querySelector("#helpAttach").addEventListener("click", () => picker.click());
  picker.addEventListener("change", () => { addPics(picker.files); picker.value = ""; });
  pending.addEventListener("click", event => { const drop = event.target.closest("[data-drop]"); if (drop) { pics.splice(Number(drop.dataset.drop), 1); paintPics(); box.focus(); } });
  panel.addEventListener("paste", event => {
    const files = [...(event.clipboardData?.files || [])].filter(f => /^image\//.test(f.type));
    if (files.length) { event.preventDefault(); addPics(files); }
  });
  for (const type of ["dragenter", "dragover"]) panel.addEventListener(type, event => { if ([...(event.dataTransfer?.types || [])].includes("Files")) { event.preventDefault(); panel.classList.add("over"); } });
  for (const type of ["dragleave", "drop"]) panel.addEventListener(type, () => panel.classList.remove("over"));
  panel.addEventListener("drop", event => { if (event.dataTransfer?.files?.length) { event.preventDefault(); addPics(event.dataTransfer.files); } });
  chips.addEventListener("click", event => { const pick = event.target.closest(".pill"); if (pick) ask(pick.textContent); });

  // "Use these steps": straight in when nothing is written; otherwise the tester chooses to remove or keep the old steps.
  log.addEventListener("click", event => {
    const button = event.target.closest("[data-act]");
    const holder = button?.closest("[data-msg]");
    const message = holder && chat[Number(holder.dataset.msg)];
    if (!message?.steps?.length) return;
    const old = writtenSteps().length;
    let how = button.dataset.act;
    if (how === "use" && old) {
      holder.innerHTML = `<span>You already have ${plural(old, "step")}. Replace the earlier steps, or continue with them?</span><button type="button" data-act="replace">Replace them</button><button type="button" class="ghost" data-act="add">Continue, add these</button>`;
      holder.querySelector("button").focus();
      return;
    }
    if (how === "use") how = "replace";
    if ((document.body.dataset.kind || "website") !== "website") document.querySelector("#kindWebsite").click();
    const mine = how === "add" ? window.qaRequirements : null; // steps that are kept keep their requirement list
    const left = putSteps(message.steps, how, { requirements: mine?.requirements, source: mine?.source || "" });
    const put = message.steps.length - left;
    message.used = how === "add" ? `Continued with them: added ${plural(put, "step")} after your ${plural(old, "step")}.${left ? ` ${left} did not fit (a run takes at most ${MAX_RUN_STEPS}).` : ""}`
      : `${old ? `Replaced the ${plural(old, "earlier step")}. ` : ""}These ${plural(put, "step")} are in "Run my test steps". Check the names of pages and buttons, then start.`;
    keep();
    paint();
    if (matchMedia("(max-width: 900px)").matches) open(false); // on a small screen the chat covers the steps
    stepsNode.scrollIntoView({ behavior: "smooth", block: "start" });
  });
})();

// ---- field checks of "Test a website": the reason is shown under the field, when it is left and when Start is pressed ----
// The checklist on the right still says what is missing; this says what is wrong with what was typed. The server checks again.
if (window.QAV) {
  const { field, all, required, max } = QAV;
  const $ = id => document.querySelector(id);
  const webAddress = what => value => {
    const v = value.trim();
    if (!v) return "";
    if (/\s/.test(v)) return "An address has no spaces.";
    if (!/^https?:\/\//i.test(v)) return "Start " + what + " with https:// (for example https://staging.yourapp.com).";
    let parsed;
    try { parsed = new URL(v); } catch { return "This is not a full address. It looks like https://staging.yourapp.com."; }
    if (!parsed.hostname || (!parsed.hostname.includes(".") && parsed.hostname !== "localhost" && !parsed.hostname.includes(":"))) return "The address has no site name. It looks like https://staging.yourapp.com.";
    return v.length > 2048 ? "The address can have at most 2048 characters." : "";
  };
  const signingIn = () => currentAccount() === "signin";
  const whenFilled = rule => (value, input) => value.trim() ? rule(value, input) : "";
  const emailShape = value => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value.trim()) ? "" : "This is not a valid email address. It looks like name@example.com.";
  const codeShape = value => /^[A-Za-z0-9 -]*$/.test(value) ? "" : "A code has only letters, digits, spaces and dashes.";
  const authKey = value => {
    const v = value.trim();
    if (/^otpauth:\/\//i.test(v)) return "";
    return /^[A-Za-z2-7 =-]{16,}$/.test(v) ? "" : "This does not look like an authenticator key. It is a row of letters and the digits 2 to 7 (at least 16), or a link that starts with otpauth://.";
  };
  field($("#url"), all(required("Fill in the website address."), webAddress("the address")));
  field($("#pageUrl"), (value, input) => $("#pageByUrl").checked ? webAddress("the page address")(value, input) : "");
  field($("#pageName"), max(80, "The page name"));
  field($("#scenarioName"), max(120, "The name"));
  field($("#username"), (value, input) => !signingIn() ? "" : all(required("Fill in the username or email of the test account."), max(300, "The username"))(value, input));
  field($("#password"), value => !signingIn() ? "" : !value ? "Fill in the password of the test account." : value.length > 500 ? "The password can have at most 500 characters." : "");
  field($("#twoFactorCode"), codeShape);
  field($("#totpSecret"), whenFilled(authKey));
  field($("#totpSecret2"), whenFilled(authKey));
  field($("#username2"), max(300, "The username"));
  field($("#registerEmail"), (value, input) => currentAccount() !== "register" ? "" : value.trim() ? emailShape(value) : ownEmail() ? "Fill in the email for the new account." : "");
  field($("#registerPassword"), value => value.length > 500 ? "The password can have at most 500 characters." : "");
  field($("#instructions"), max(4000, "This text"));
  // Start: a wrong field that is on screen stops the start and gets the cursor.
  $("#start").addEventListener("click", event => {
    if ((document.body.dataset.kind || "website") !== "website") return;
    if (!QAV.ok($("#scan-form"))) event.preventDefault();
  }, true);
}
