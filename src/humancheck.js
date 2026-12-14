// A robot check (CAPTCHA: "I'm not a robot", pictures, typed characters) is a step only a person can do. The tool never tries to
// get around one. When a form has one, a box appears in the test browser window and the tester solves the check there, at the
// same time as the tool fills in the rest of the form; the tool waits for it only when it is about to press the submit button.
// The tester can also press the button on the QA Agent page. Invisible checks (reCAPTCHA v3 and the like) need no person and are ignored.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const ROBOT_TIMEOUT_MS = Math.max(30000, Number(process.env.ROBOT_CHECK_TIMEOUT_MS || 300000));

/** { present, solved, kinds } for the check on the page now (only checks a person must act on count). */
export async function detectRobotCheck(page) {
  return await page.evaluate(() => {
    const shown = el => {
      for (let e = el, i = 0; e && i < 5; e = e.parentElement, i++) {
        const s = getComputedStyle(e);
        if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0) return false;
      }
      const r = el.getBoundingClientRect();
      return r.width > 20 && r.height > 20 && r.bottom > 0 && r.right > 0;
    };
    const kinds = new Set();
    for (const f of document.querySelectorAll("iframe")) {
      const src = f.src || f.getAttribute("src") || "";
      let kind = "";
      if (/google\.com\/recaptcha|recaptcha\.net/i.test(src)) kind = /size=invisible/.test(src) ? "" : /bframe|anchor/.test(src) ? "recaptcha" : "";
      else if (/hcaptcha\.com/i.test(src)) kind = "hcaptcha";
      else if (/challenges\.cloudflare\.com/i.test(src)) kind = "turnstile";
      else if (/arkoselabs|funcaptcha/i.test(src)) kind = "arkose";
      else if (/geetest/i.test(src)) kind = "geetest";
      if (kind && shown(f)) kinds.add(kind);
    }
    const picture = [...document.querySelectorAll('img[src*="captcha" i],img[alt*="captcha" i],img[id*="captcha" i],img[class*="captcha" i],canvas[id*="captcha" i],canvas[class*="captcha" i]')].find(shown);
    const field = [...document.querySelectorAll('input[name*="captcha" i],input[id*="captcha" i],input[placeholder*="captcha" i],input[aria-label*="captcha" i]')].filter(i => i.type !== "hidden").find(shown);
    if (picture || field) kinds.add("image");
    const tokens = [...document.querySelectorAll('textarea[name="g-recaptcha-response"],input[name="g-recaptcha-response"],textarea[name="h-captcha-response"],input[name="h-captcha-response"],input[name="cf-turnstile-response"]')];
    const widgetKinds = [...kinds].filter(k => k !== "image");
    const widgetSolved = !widgetKinds.length || (tokens.length > 0 && tokens.every(t => String(t.value || "").length > 20));
    const imageSolved = !kinds.has("image") || Boolean(field && String(field.value || "").trim().length >= 3);
    // The answer given: a check's answer works once. After a rejected submit the same answer must not be used again.
    const signature = [...tokens.map(t => String(t.value || "")), field ? String(field.value || "").trim() : ""].filter(v => v.length >= 3).join("|");
    // A widget that is on the page but has not drawn itself yet (or is being redrawn after the form reloaded).
    const coming = kinds.size === 0 && Boolean(document.querySelector('.g-recaptcha:not([data-size="invisible"]),.h-captcha:not([data-size="invisible"]),.cf-turnstile,[data-sitekey]:not([data-size="invisible"]),iframe[src*="hcaptcha.com"],iframe[src*="challenges.cloudflare.com"]'));
    return { present: kinds.size > 0, solved: widgetSolved && imageSolved, kinds: [...kinds], signature, coming };
  }).catch(() => ({ present: false, solved: false, kinds: [], signature: "", coming: false, failed: true }));
}

// ---- the box shown in the test browser ----
// In a closed shadow root and styled through element.style only, so a site's styles and Content-Security-Policy cannot affect it.
const waiters = new Map(); // page -> function called when the tester presses Done in the box
async function bindBox(page) {
  if (page.__qaRobotBound) return;
  page.__qaRobotBound = true;
  await page.exposeBinding("__qaAgentRobotDone", () => waiters.get(page)?.()).catch(() => {});
}
async function showBox(page, where, again = false) {
  await page.evaluate(({ where, again }) => {
    if (document.getElementById("__qa_agent_robot_box")) return;
    const host = document.createElement("div");
    host.id = "__qa_agent_robot_box";
    Object.assign(host.style, { position: "fixed", left: "20px", bottom: "20px", zIndex: "2147483647" });
    const root = host.attachShadow({ mode: "closed" });
    const el = (tag, style, text) => { const n = document.createElement(tag); Object.assign(n.style, style); if (text) n.textContent = text; return n; };
    const card = el("div", { width: "330px", maxWidth: "calc(100vw - 40px)", boxSizing: "border-box", padding: "16px 18px", borderRadius: "14px", background: "#141a22", color: "#e9eef4", font: "14px/1.45 system-ui,'Segoe UI',sans-serif", boxShadow: "0 12px 40px rgba(0,0,0,.45)", border: "2px solid #fbbf24" });
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-label", "QA Agent: robot check");
    const title = el("div", { fontWeight: "700", fontSize: "15px", marginBottom: "4px" }, "QA Agent · Robot check");
    const text = el("div", { color: "#9eaab9", fontSize: "13px", marginBottom: "10px" }, again ? `The ${where} did not accept the last robot check (or it ran out). Solve it again on this page, then press Done.` : `The ${where} has a robot check. Solve it on this page (tick the box, pick the pictures or type the characters). The tool keeps filling in the form meanwhile. Press Done when you have solved it.`);
    const button = el("button", { padding: "10px 18px", borderRadius: "9px", border: "0", background: "#fbbf24", color: "#201500", font: "700 14px system-ui,sans-serif", cursor: "pointer" }, "Done");
    const note = el("div", { color: "#9eaab9", fontSize: "12px", marginTop: "8px", minHeight: "16px" });
    button.addEventListener("click", () => { button.disabled = true; note.textContent = "Thank you. Continuing…"; window.__qaAgentRobotDone?.(); });
    card.append(title, text, button, note);
    root.append(card);
    document.documentElement.append(host);
  }, { where, again }).catch(() => {});
}
const hideBox = page => page.evaluate(() => document.getElementById("__qa_agent_robot_box")?.remove()).catch(() => {});

/**
 * Non-blocking: when the page has a robot check that is not solved yet, show the box and tell the tester (status line), so the
 * check can be solved WHILE the tool goes on with the rest of the form. The box closes by itself once the check is solved.
 */
export async function watchRobotCheck(page, hooks = {}, where = "form") {
  if (page.__qaRobotWatching || page.isClosed()) return;
  const state = await detectRobotCheck(page);
  if (!state.present || state.solved) return;
  page.__qaRobotWatching = true;
  await bindBox(page);
  waiters.set(page, () => { page.__qaRobotAck = true; });
  await page.bringToFront().catch(() => {});
  await showBox(page, where);
  hooks.onStatus?.(`The ${where} has a robot check. Solve it in the test browser window while the tool fills in the form (the box there has a Done button).`);
  (async () => {
    const until = Date.now() + ROBOT_TIMEOUT_MS;
    while (Date.now() < until && !page.isClosed() && !page.__qaRobotAck) {
      await sleep(1000);
      const s = await detectRobotCheck(page);
      if (!s.present || s.solved) break;
    }
    if (!page.isClosed()) await hideBox(page);
    page.__qaRobotWatching = false;
  })().catch(() => { page.__qaRobotWatching = false; });
}

/**
 * Blocking: called just before the submit button is pressed. Returns "none" (no check, or already solved), "solved" (the tester
 * solved it or pressed Done), or "timeout" (not solved in time, or the run was stopped).
 */
export async function solveRobotCheck(page, hooks = {}, { where = "form", timeoutMs = ROBOT_TIMEOUT_MS } = {}) {
  if (page.isClosed()) return "closed";
  if (page.__qaRobotAck) { page.__qaRobotAck = false; await hideBox(page); return "solved"; }
  let first = await detectRobotCheck(page);
  // A widget that is on the page but not drawn yet (the form was just reloaded): give it a moment before deciding there is none.
  for (let i = 0; i < 10 && !first.present && first.coming; i++) { await sleep(500); first = await detectRobotCheck(page); }
  if (!first.present) return "none";
  // An answer that was already used for a submit does not count again: the tester must give a new one (or press Done).
  const used = page.__qaRobotUsed || "";
  const stale = first.solved && first.signature && first.signature === used;
  if (first.solved && !stale) { page.__qaRobotUsed = first.signature; return "none"; }
  await bindBox(page);
  const doneInBrowser = new Promise(resolve => waiters.set(page, () => resolve()));
  const show = () => showBox(page, where, stale || Boolean(used));
  page.on("load", show);
  await page.bringToFront().catch(() => {});
  await show();
  hooks.onStatus?.(stale || used
    ? `The ${where} did not accept the last robot check (or it ran out). It must be solved again: solve it in the test browser window, then press Done there (or press the button on this page).`
    : `The ${where} has a robot check that only a person can solve. Solve it in the test browser window, then press Done there (or press the button on this page).`);
  let settled = false;
  const reason = stale || used
    ? `The ${where} did not accept the last robot check (or it expired). Solve it again in the test browser window, then press Done in the box there, or press the button here.`
    : `The ${where} has a robot check (CAPTCHA). Solve it in the test browser window, then press Done in the box there, or press the button here. The tool never solves it for you.`;
  const asked = Promise.resolve(hooks.requestTwoFactorCode?.({ attempt: (page.__qaRobotAsks = (page.__qaRobotAsks || 0) + 1), reason, kind: "robot-check" })).then(v => ({ from: "page", ok: Boolean(v) }));
  let signature = first.signature;
  const polled = (async () => {
    const until = Date.now() + timeoutMs;
    let gone = 0;
    while (!settled && Date.now() < until) {
      await sleep(1000);
      if (page.isClosed()) return { from: "closed", ok: false };
      const s = await detectRobotCheck(page);
      if (page.isClosed()) return { from: "closed", ok: false };
      if (s.failed) continue; // the page was busy (navigating): look again
      if (!s.present && !s.coming) { if (++gone >= 3) return { from: "gone", ok: true }; continue; } // gone for 3 seconds in a row: the form was sent or the page moved on
      gone = 0;
      signature = s.signature;
      if (s.present && s.solved && s.signature && s.signature !== used) return { from: "solved", ok: true }; // a NEW answer
    }
    return { from: "timeout", ok: false };
  })();
  const inBrowser = doneInBrowser.then(() => ({ from: "browser", ok: true }));
  const winner = await Promise.race([asked, polled, inBrowser]);
  settled = true;
  waiters.delete(page);
  page.off("load", show);
  if (page.isClosed()) return "closed";
  await hideBox(page);
  if (winner.from !== "page") hooks.cancelTwoFactorPrompt?.();
  if (winner.from === "closed") return "closed";
  if (!winner.ok) return "timeout";
  page.__qaRobotUsed = signature || (await detectRobotCheck(page)).signature || used; // this answer is spent once the form is sent
  await sleep(600); // the page reacts to the solved check
  return "solved";
}
