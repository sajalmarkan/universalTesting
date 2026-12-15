// Scenario mode: the tester writes numbered steps with an expected result for each, and the steps are
// carried out strictly in that order. Every step ends as passed, failed, blocked or not run.
import { planScenarioStep, planExploreArea, planBranches } from "./ai-planner.js";
import { requirementOf } from "./requirements.js";
import { stamp } from "./time.js";

const ROUNDS = Math.min(30, Math.max(3, Number(process.env.SCENARIO_STEP_ROUNDS || 12))); // AI turns allowed for one step
const WAIT_CHUNK_S = 15;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// After a click: wait until the page has no request running for half a second (at least 0.4 s, at most this long),
// instead of always waiting the full time.
const AFTER_ACTION_MAX_MS = Math.min(30000, Math.max(500, Number(process.env.AFTER_CLICK_WAIT_MS || 2500)));
function watchNetwork(page) {
  let inFlight = 0, lastChange = Date.now();
  const up = () => { inFlight++; lastChange = Date.now(); };
  const down = () => { inFlight = Math.max(0, inFlight - 1); lastChange = Date.now(); };
  page.on("request", up); page.on("requestfinished", down); page.on("requestfailed", down);
  return {
    async quiet(maxMs) {
      const start = Date.now();
      await sleep(400);
      while (Date.now() - start < maxMs && !(inFlight === 0 && Date.now() - lastChange >= 500)) await sleep(100);
    },
    stop() { page.off("request", up); page.off("requestfinished", down); page.off("requestfailed", down); }
  };
}
const clean = text => String(text || "").replace(/\u001b\[\d+m/g, "").replace(/\s+/g, " ").trim();
// Text compared the way a person reads it: case, spacing and curly quotes do not matter.
const plain = text => String(text || "").toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s+/g, " ").trim();
const shows = (seen, text) => Boolean(plain(text)) && seen.includes(plain(text));
// What the page shows now: its visible text and the values in its fields. "" when it cannot be read.
async function pageText(page, fields = true) {
  if (!page || page.isClosed()) return "";
  return plain(await page.evaluate(fields => [document.body?.innerText || "",
    ...[...document.querySelectorAll("input:not([type=password]):not([type=hidden]), textarea")].map(el => el.value),
    ...[...document.querySelectorAll("select")].map(el => el.selectedOptions?.[0]?.textContent || "")].slice(0, fields ? undefined : 1).join("\n"), fields).catch(() => ""));
}
// The texts the tester put in double quotes in the expected result: "Order saved", "Status: Active".
const quotedTexts = expected => [...String(expected || "").matchAll(/["\u201c]([^"\u201c\u201d]{2,120})["\u201d]/g)].map(m => m[1].trim()).filter(Boolean).slice(0, 5);

// Words that are normally never clicked. In a scenario the tester may name one of these in the step itself
// ("choose the action Send email"), and only then is a control with that word allowed for that step.
// Delete, pay, sign out and the like stay blocked whatever the step says.
const MAY_BE_NAMED = ["send", "publish", "invite", "remove"];
// A step that asks for an action (not only to look or check something).
const DOES_SOMETHING = /\b(click|tap|press|open|go to|go back|navigate|select|choose|pick|type|fill|add|create|save|submit|apply|clear|search|sort|switch to|upload|edit|update|expand)\b/i;
function permitFor(step) {
  const named = MAY_BE_NAMED.filter(word => new RegExp(`\\b${word}`, "i").test(step.action));
  return named.length ? new RegExp(`\\b(${named.join("|")})`, "i") : null;
}

export async function runScenario(ctx) {
  const { scenario, results, pageFor, inventoryPage, executeAction, capture, allowMutations, history, trail, observations, hooks, log, logError, testDataTag, settle, setPendingStep, adoptPage } = ctx;
  const remembered = [];
  // The tab each user is working in. A click that opens a new tab (target=_blank, window.open) moves the test there,
  // for the rest of that step and for the next steps, until that tab is closed.
  const working = {};
  let halted = "";
  for (const [index, step] of scenario.steps.entries()) {
    const n = index + 1;
    const who = step.user === "B" ? "second user" : "main user";
    const base = { n, user: step.user, action: step.action, expected: step.expected || "", waitSeconds: step.waitSeconds || 0 };
    if (!halted && hooks.stopRequested?.()) halted = "Not run: you stopped the test before this step.";
    if (halted) {
      results.push({ ...base, status: "not-run", actual: halted, did: [], screenshot: "", page: "", time: stamp() });
      continue;
    }
    ctx.setStepText?.(`${step.action}\n${step.expected || ""}`); // names the file when this step uploads one
    hooks.onStatus?.(`Scenario step ${n} of ${scenario.steps.length}: ${clean(step.action).slice(0, 90)}`);
    log(`Scenario step ${n}/${scenario.steps.length} (${who}): ${clean(step.action).slice(0, 200)}`);
    const trailStart = trail.length;
    const started = Date.now();
    const attempts = [];
    let outcome = null;
    let page = null;
    try {
      const kept = working[step.user || "A"];
      page = kept && !kept.isClosed() ? kept : await pageFor(step.user);
    } catch (err) {
      outcome = { status: "blocked", actual: clean(err.message).slice(0, 400), highlight: [] };
    }
    if (!outcome && (step.explore || /^\s*(?:\[[^\]]{1,24}\]\s*)?explore this whole area/i.test(step.action))) {
      try {
        hooks.onStatus?.(`Step ${n}: reading this area's menu to plan a complete test of every section…`);
        const inventory = await inventoryPage(page);
        const plan = await planExploreArea({ request: step.action, inventory: { ...inventory, controls: inventory.controls.slice(0, 250) }, allowMutations, testDataTag, onStatus: hooks.onStatus });
        const tag = requirementOf(step.action);
        scenario.steps.splice(index + 1, 0, ...plan.steps.map(x => ({ ...x, action: tag ? `[${tag}] ${x.action}` : x.action, user: step.user || "A" })));
        const list = plan.sections.length ? plan.sections.join(", ") : "this area";
        outcome = { status: "passed", actual: `Planned ${plan.steps.length} steps covering ${list}. They follow as steps ${n + 1} to ${n + plan.steps.length}.`, highlight: plan.sections.slice(0, 5) };
        log(`Scenario step ${n}: exploring ${list}: ${plan.steps.length} steps planned:${plan.steps.map((x, k) => `\n  ${n + 1 + k}. ${x.action}`).join("")}`);
        hooks.onStatus?.(`Step ${n}: ${plan.steps.length} steps planned for ${list}.`);
      } catch (err) {
        outcome = { status: "blocked", actual: `The area could not be planned: ${clean(err.message).slice(0, 300)}`, highlight: [] };
      }
    }
    const permit = allowMutations ? permitFor(step) : null;
    const pushedBack = new Set(); // each "too early" objection is made once; if the AI insists, its verdict stands
    let openedTab = false;
    let waited = 0;
    let rounds = 0;
    const quoted = quotedTexts(step.expected);
    // A step that only checks (it asks to click, fill or open nothing) and names the exact texts to see: when they are
    // all on the page, it passed. No AI question is needed for that.
    if (quoted.length && !DOES_SOMETHING.test(step.action) && page) {
      const seen = await pageText(page);
      if (seen && quoted.every(t => shows(seen, t))) {
        outcome = { status: "passed", actual: `The page shows ${quoted.map(t => `"${t}"`).join(", ")}, as expected. Checked on the page itself, without asking the AI.`, highlight: quoted };
        log(`Scenario step ${n}: the expected text is on the page; passed without asking the AI.`);
      }
    }
    while (!outcome) {
      if (hooks.stopRequested?.()) { outcome = { status: "blocked", actual: "You stopped the test while this step was being carried out.", highlight: [] }; break; }
      if (rounds >= ROUNDS) {
        const last = [...attempts].reverse().find(a => a.failed);
        outcome = { status: "blocked", actual: `The step was not finished after ${ROUNDS} attempts.${last ? ` Last problem: ${last.failed}: ${last.reason}` : ""}`, highlight: [] };
        break;
      }
      rounds++;
      const inventory = await inventoryPage(page);
      const shownBefore = quoted.length ? await pageText(page, false) : ""; // the visible text before this round's actions
      const canWait = waited < base.waitSeconds;
      const plan = await planScenarioStep({
        scenario, index, earlier: results, remembered, attempts, allowMutations, testDataTag, user: step.user,
        wait: { canWait, allowedSeconds: base.waitSeconds, waitedSeconds: waited },
        inventory: { ...inventory, controls: inventory.controls.slice(0, 200) },
        onStatus: hooks.onStatus
      });
      if (plan.remember && !remembered.includes(plan.remember)) remembered.push(plan.remember);
      // Strictly the tester's order: a step that says to do something is not "passed" before it was done.
      if (plan.status === "passed") {
        const doneHere = attempts.some(a => a.did);
        const problem = DOES_SOMETHING.test(step.action) && !doneHere
          ? `The step says "${clean(step.action).slice(0, 120)}", but nothing has been done in this step yet. Carry out that action first (find the control it names; open the menu that holds it if needed), then judge.`
          : /new tab|new window/i.test(`${step.expected} ${step.action}`) && !openedTab
            ? "The step expects a new tab to open, but no new tab has opened in this step. Click the control the step names; if it really opens on the same tab, say so and judge from that page."
            : "";
        if (problem && !pushedBack.has(problem)) {
          pushedBack.add(problem);
          attempts.push({ failed: "verdict given too early", reason: problem });
          log(`Scenario step ${n}: the AI said "passed" before doing the step; it was asked to carry it out first.`);
          continue;
        }
      }
      // Proof: a "passed" must quote text that is really on the page. Asked once to quote it; insisting without proof
      // gives "not verified" instead of a pass nobody can see.
      if (plan.status === "passed" && page && !page.isClosed()) {
        const seen = await pageText(page);
        const proof = (plan.highlight || []).filter(t => shows(seen, t));
        if (seen && !proof.length) {
          const why = plan.highlight?.length
            ? `None of the texts you gave as proof (${plan.highlight.map(t => `"${t}"`).join(", ")}) is on the page now. Put in "highlight" the exact text the page shows that proves the expected result, or give another verdict.`
            : 'You said "passed" without proof. Put in "highlight" the exact text the page shows that proves the expected result.';
          if (!pushedBack.has("proof")) {
            pushedBack.add("proof");
            attempts.push({ failed: "verdict without proof on the page", reason: why });
            log(`Scenario step ${n}: the AI said "passed", but its proof is not on the page; it was asked to show it.`);
            continue;
          }
          outcome = { status: "blocked", actual: `Not verified: the AI said this step passed, but the text it gave as proof is not on the page. What it said: ${clean(plan.actual).slice(0, 900)}`, highlight: [] };
          log(`Scenario step ${n}: not verified (the proof the AI gave is not on the page).`);
          break;
        }
        if (proof.length) plan.highlight = proof; // only marks that are really there
      }
      // A "failed" before anything was tried in this step is a guess, not a result: asked once to carry the step out.
      if (plan.status === "failed" && DOES_SOMETHING.test(step.action) && !attempts.some(x => x.did || x.failed)) {
        const problem = `You said "failed", but nothing has been tried in this step yet. Carry out "${clean(step.action).slice(0, 120)}" first (the control may have a slightly different name, or sit in a menu), then judge from what the page shows.`;
        if (!pushedBack.has(problem)) {
          pushedBack.add(problem);
          attempts.push({ failed: "verdict given too early", reason: problem });
          log(`Scenario step ${n}: the AI said "failed" before trying the step; it was asked to carry it out first.`);
          continue;
        }
      }
      if (["passed", "failed", "blocked"].includes(plan.status)) { outcome = plan; break; }
      if (plan.status === "wait") {
        if (!canWait) {
          outcome = { status: "failed", highlight: plan.highlight, actual: `${base.waitSeconds ? `The expected result did not appear within ${base.waitSeconds} seconds. ` : "The expected result was not there and the step has no waiting time. "}${plan.actual}` };
          break;
        }
        const chunk = Math.min(WAIT_CHUNK_S, base.waitSeconds - waited);
        hooks.onStatus?.(`Scenario step ${n}: waiting for the result (${waited + chunk} of up to ${base.waitSeconds} seconds)…`);
        await sleep(chunk * 1000);
        waited += chunk;
        rounds--; // waiting is not an attempt
        attempts.push({ waited: `${waited} seconds so far`, saw: plan.actual });
      } else if (!plan.actions.length) {
        attempts.push({ failed: "no actions", reason: "The answer was \"continue\" but gave no actions. Give actions, or give the verdict." });
        continue;
      }
      let allRan = true;
      for (const action of plan.actions) {
        const what = clean(action.label || action.value || action.url || action.id).slice(0, 120);
        const opened = [];
        const onNewTab = p => opened.push(p);
        page.context().on("page", onNewTab);
        const network = watchNetwork(page); // counted from before the click, so its requests are seen
        try {
          setPendingStep?.(action.type === "click" ? `Click "${what}".` : "");
          try {
            await executeAction(page, action, { allowMutations, history, trail, permit }).finally(() => setPendingStep?.(""));
            attempts.push({ did: trail[trail.length - 1] || `${action.type} ${what}` });
            if (["fill", "select"].includes(action.type)) await settle(true);
            else await network.quiet(AFTER_ACTION_MAX_MS);
            // The click opened the computer's file window: say which file was chosen (or why none was).
            const uploaded = ctx.takeUploadNote?.();
            if (uploaded) attempts.push({ did: uploaded });
          } finally {
            page.context().off("page", onNewTab);
            network.stop();
          }
          const fresh = opened.filter(p => !p.isClosed()).pop();
          if (fresh) {
            await fresh.waitForLoadState("domcontentloaded", { timeout: 20000 }).catch(() => {});
            await fresh.waitForLoadState("networkidle", { timeout: 6000 }).catch(() => {});
            adoptPage?.(fresh);
            await fresh.bringToFront().catch(() => {});
            const where = fresh.url().split("#")[0];
            page = fresh;
            openedTab = true;
            working[step.user || "A"] = fresh;
            attempts.push({ did: `"${what}" opened a new tab (${where}). The test now works in that new tab: the controls listed are those of the new tab.` });
            history.push({ time: stamp(), type: "new_tab", label: `Step ${n}: ${what}`, result: `Opened a new tab: ${where}. The test continued there.` });
            log(`Scenario step ${n}: "${what}" opened a new tab (${where}); continuing in that tab.`);
            hooks.onStatus?.(`Step ${n}: "${what}" opened a new tab; the test continues there (${where}).`);
            break; // the rest of the planned actions were for the old tab: look at the new one first
          }
        } catch (err) {
          const reason = clean(err.message).slice(0, 300);
          attempts.push({ failed: `${action.type} "${what}"`, reason });
          history.push({ time: stamp(), type: "action_blocked_or_failed", label: `${action.type}: ${what}`, result: reason });
          logError(`Scenario step ${n}: ${action.type} "${what}" did not run: ${reason}`);
          allRan = false;
          break; // the page is not what the AI expected: let it look again
        }
      }
      // The step's own expected texts: when all are there after the actions and at least one is new, it passed.
      // Only the visible text counts here (a value just typed into a field is no proof), and only after a click or a
      // page change: typing alone saves nothing.
      const committed = plan.actions.some(a => ["click", "navigate", "search"].includes(a.type));
      if (allRan && !outcome && committed && quoted.length && shownBefore && !page.isClosed()) {
        const now = await pageText(page, false);
        if (now && quoted.every(t => shows(now, t)) && quoted.some(t => !shownBefore.includes(plain(t)))) {
          outcome = { status: "passed", actual: `After ${clean(attempts.filter(a => a.did).map(a => a.did).slice(-3).join("; ")).slice(0, 300) || "the actions"}, the page shows ${quoted.map(t => `"${t}"`).join(", ")}, as expected.`, highlight: quoted };
          log(`Scenario step ${n}: the expected text appeared after the actions; passed without another AI turn.`);
        }
      }
      // The AI said which texts appear only when the step worked: if they are there now (and were not before), it passed.
      if (allRan && !outcome && plan.passWhenShown?.length && !page.isClosed()) {
        const before = String(inventory.text || "").toLowerCase();
        const fresh = plan.passWhenShown.filter(t => !before.includes(t.toLowerCase()));
        if (fresh.length === plan.passWhenShown.length) {
          const now = (await page.locator("body").innerText({ timeout: 3000 }).catch(() => "")).toLowerCase();
          if (plan.passWhenShown.every(t => now.includes(t.toLowerCase()))) {
            outcome = { status: "passed", actual: plan.actual || `The page now shows ${plan.passWhenShown.map(t => `"${t}"`).join(", ")}.`, highlight: plan.passWhenShown };
            log(`Scenario step ${n}: the expected text appeared, so the step passed without another AI turn.`);
          }
        }
      }
    }
    const screenshot = page ? await capture({ texts: outcome.highlight || [] }, page).catch(() => "") : "";
    const url = page ? page.url().split("#")[0] : "";
    // The choices visible at the end of the step (and which one is taken), so the other paths can be tested afterwards.
    // Also the buttons and fields of that screen, so untested buttons (Cancel, Close, Change) and field rules
    // (required, maximum length) become test cases of their own.
    const { choices = [], buttons = [], fields = [] } = page && !page.isClosed() ? await screenFacts(page) : {};
    const result = { ...base, status: outcome.status, actual: outcome.actual || "", did: trail.slice(trailStart), screenshot, page: url, started, ended: Date.now(), time: stamp(),
      ...(choices.length ? { choices } : {}), ...(buttons.length ? { buttons } : {}), ...(fields.length ? { fields } : {}), ...(step.branch ? { branch: step.branch } : {}) };
    results.push(result);
    // Recorded as a note too, so the screenshot counts as evidence of this scan.
    observations.push({ page: url, note: `Scenario step ${n} ${result.status.toUpperCase()}: ${result.actual}`, screenshot, auto: true });
    history.push({ time: result.time, type: "scenario_step", label: `Step ${n}: ${clean(step.action).slice(0, 120)}`, result: `${result.status.toUpperCase()}. ${result.actual}`.slice(0, 600) });
    (result.status === "passed" ? log : logError)(`Scenario step ${n}: ${result.status.toUpperCase()}. ${result.actual}`);
    // UI checks and the AI screen review for the screen this step reached.
    if (page && !page.isClosed() && ctx.auditPage) await ctx.auditPage(page).catch(err => logError(`UI check after step ${n} skipped: ${clean(err.message).slice(0, 160)}`));
    await ctx.onStep?.();
    if (result.status !== "passed" && scenario.stopOnFail) halted = `Not run: the scenario stops at the first step that does not pass (step ${n} ${result.status}).`;

    // The steps as written follow ONE path (one option at each choice). After the last one, the other paths are planned
    // (the "Agent" form type when the steps chose "Company", the other layout, the other button) and run as extra steps.
    if (n === scenario.steps.length && !halted && !scenario.branchesPlanned && process.env.BRANCH_TESTS !== "false" && !hooks.stopRequested?.()) {
      scenario.branchesPlanned = true;
      try {
        hooks.onStatus?.("The written steps are done. Planning the other paths (the options the steps did not choose)…");
        const plan = await planBranches({ scenario, results, allowMutations, testDataTag, onStatus: hooks.onStatus });
        const limit = Math.max(0, Number(process.env.BRANCH_MAX_STEPS || 250));
        const extra = [];
        for (const b of plan) for (const s of b.steps) if (extra.length < limit) extra.push({ action: `[Other path: ${b.name}] ${s.action}`, expected: s.expected, user: "A", branch: b.name });
        if (extra.length) {
          scenario.steps.push(...extra);
          log(`Other paths to test (${plan.length}): ${plan.map(b => `${b.name}${b.why ? ` (${b.why})` : ""}`).join("; ")}. ${extra.length} extra steps added:${extra.map((x, k) => `\n  ${n + 1 + k}. ${x.action}`).join("")}`);
          history.push({ time: stamp(), type: "branches_planned", label: "Other paths", result: plan.map(b => b.name).join(", ") });
        } else log("Other paths: none found that lead to a different flow.");
      } catch (err) { logError(`The other paths could not be planned: ${clean(err.message).slice(0, 200)}`); }
    }
  }
  return results;
}

/**
 * What a screen offers, to plan the cases the written steps did not cover:
 * - choices: drop-down lists, option groups, tabs, and option CARDS side by side (with the one that is taken);
 * - buttons: the buttons of the open box (or the page);
 * - fields: the fields with their rules (required, maximum length).
 */
async function screenFacts(page) {
  return await page.evaluate(() => {
    const seen = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
    const text = el => String(el?.innerText || el?.textContent || el?.getAttribute?.("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 40);
    const title = el => String(el?.innerText || el?.getAttribute?.("aria-label") || "").split("\n").map(t => t.trim()).filter(Boolean)[0]?.slice(0, 40) || "";
    const nameOf = el => text(el.labels?.[0]) || el.getAttribute("aria-label") || text(document.getElementById(el.getAttribute("aria-labelledby") || "")) || el.getAttribute("placeholder") || el.name || "";
    // The open box (dialog) when there is one: its choices, buttons and fields are what the user deals with.
    const dialogs = [...document.querySelectorAll("dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]")].filter(seen);
    const root = dialogs[dialogs.length - 1] || document.body;
    const choices = [];
    for (const s of root.querySelectorAll("select")) {
      if (!seen(s) || s.options.length < 2) continue;
      choices.push(`${nameOf(s) || "List"}: ${[...s.options].map(o => o.text.trim()).filter(Boolean).slice(0, 12).join(" | ")} (chosen: ${s.selectedOptions[0]?.text.trim() || "none"})`);
    }
    const groups = new Map();
    for (const r of root.querySelectorAll("input[type=radio]")) {
      const box = r.closest("label") || r.parentElement;
      if (!seen(box)) continue;
      const g = groups.get(r.name) || { name: text(r.closest("fieldset")?.querySelector("legend")) || r.name, items: [], on: "" };
      const label = title(r.labels?.[0] || box);
      g.items.push(label); if (r.checked) g.on = label;
      groups.set(r.name, g);
    }
    for (const g of groups.values()) if (g.items.length > 1) choices.push(`${g.name || "Options"}: ${g.items.join(" | ")} (chosen: ${g.on || "none"})`);
    const done = new Set();
    for (const holder of root.querySelectorAll("[role=radiogroup],[role=tablist],[role=listbox]")) {
      if (!seen(holder)) continue;
      const items = [...holder.querySelectorAll("[role=radio],[role=tab],[role=option]")].filter(seen);
      if (items.length < 2) continue;
      items.forEach(i => done.add(i));
      const on = items.find(i => ["aria-checked", "aria-selected"].some(a => i.getAttribute(a) === "true"));
      choices.push(`${holder.getAttribute("aria-label") || text(document.getElementById(holder.getAttribute("aria-labelledby") || "")) || (holder.getAttribute("role") === "tablist" ? "Tabs" : "Options")}: ${items.map(title).join(" | ")} (chosen: ${on ? title(on) : "none"})`);
    }
    // Option cards side by side (like "Company" / "Agent" or "Single Page" / "Multi Step" / "One per Step"):
    // 2 to 8 clickable siblings of the same kind, each with its own title. The chosen one is marked as selected,
    // holds a checked input, or simply looks different from the others (border or background).
    const clickable = el => el.matches("button,label,a,[role=button],[role=radio],[role=option],[tabindex]") || getComputedStyle(el).cursor === "pointer";
    const parents = new Set([...root.querySelectorAll("button,label,[role=button],[role=radio],[tabindex],div,li")].filter(el => seen(el) && clickable(el) && !done.has(el)).map(el => el.parentElement).filter(Boolean));
    for (const p of parents) {
      const items = [...p.children].filter(c => seen(c) && clickable(c) && title(c) && !c.matches("input,select,textarea"));
      if (items.length < 2 || items.length > 8) continue;
      if (new Set(items.map(c => c.tagName)).size > 1) continue;
      if (items.some(c => c.matches("input[type=radio]") || c.querySelector("input[type=radio]"))) continue; // already listed as a radio group
      if (items.some(c => c.querySelector("input:not([type=radio]):not([type=checkbox]),select,textarea"))) continue;
      const r0 = items[0].getBoundingClientRect();
      if (items.some(c => { const r = c.getBoundingClientRect(); return Math.abs(r.height - r0.height) > r0.height * 0.4; })) continue; // not alike
      if (items.every(c => c.matches("a[href]")) || items.every(c => /^(cancel|close|back|continue|next|save|ok|done)$/i.test(title(c)))) continue; // links or the box's own buttons
      const marked = c => ["aria-checked", "aria-selected", "aria-pressed", "aria-current"].some(a => c.getAttribute(a) === "true") || /^(active|on|checked|selected)$/.test(c.dataset.state || "")
        || /(^|[\s_-])(selected|active|checked|is-selected|current)($|[\s_-])/i.test(String(c.className || "")) || Boolean(c.querySelector("input:checked,[aria-checked=true],[data-state=checked]"));
      let on = items.find(marked);
      if (!on) {
        const look = c => { const s = getComputedStyle(c); return `${s.borderTopColor}|${s.backgroundColor}|${s.outlineColor}|${s.boxShadow}`; };
        const counts = new Map(); items.forEach(c => counts.set(look(c), (counts.get(look(c)) || 0) + 1));
        const odd = items.filter(c => counts.get(look(c)) === 1);
        if (items.length >= 3 && odd.length === 1) on = odd[0];
      }
      // The group's name: the label or heading just above it.
      let label = "";
      for (let n = p, k = 0; n && k < 3 && !label; n = n.parentElement, k++) {
        const prev = n.previousElementSibling;
        const said = prev ? String(prev.innerText || "").replace(/\s+/g, " ").trim() : "";
        // A label, heading or line of text, never a button (the box's "×" is not the name of the options).
        if (prev && seen(prev) && !prev.matches("button,a,input,select,textarea,[role=button]") && /[a-z]{2}/i.test(said) && said.length <= 70) label = said;
      }
      choices.push(`${label || "Options"}: ${items.map(title).join(" | ")} (chosen: ${on ? title(on) : "none or not shown"})`);
    }
    const buttons = [...new Set([...root.querySelectorAll("button,[role=button],a[href]")].filter(seen)
      .map(b => { const t = text(b); return t && /[a-z0-9]{2}/i.test(t) ? t : /close|dismiss|×|✕|✖|x-?icon|lucide-x\b/i.test(`${t} ${b.getAttribute("aria-label") || ""} ${b.getAttribute("title") || ""} ${b.outerHTML.slice(0, 300)}`) ? "Close (X)" : b.getAttribute("title") || "(icon button)"; }))].slice(0, 30);
    const fields = [...root.querySelectorAll("input:not([type=hidden]):not([type=radio]):not([type=checkbox]),textarea,select")].filter(seen).slice(0, 20).map(f => {
      // The maximum: the field's own limit, or its own counter ("0/80") right next to it.
      const counter = [f.nextElementSibling, f.previousElementSibling, f.parentElement?.childElementCount <= 3 ? f.parentElement : null]
        .map(e => String(e?.innerText || "").trim()).map(t => (t.match(/^(?:\d+\s*\/\s*(\d+))$|\b\d+\s*\/\s*(\d+)\s*$/) || [])).map(m => Number(m[1] || m[2] || 0)).find(n => n > 0);
      const max = f.maxLength > 0 ? f.maxLength : counter || 0;
      const star = /\*/.test(text(f.labels?.[0]) || text(f.closest("label,div")?.querySelector("label")));
      return `${nameOf(f) || f.type}${f.required || f.getAttribute("aria-required") === "true" || star ? " (required)" : ""}${max ? ` (max ${max} characters)` : ""}`;
    });
    return { choices: [...new Set(choices)].slice(0, 12), buttons, fields };
  }).catch(() => ({ choices: [], buttons: [], fields: [] }));
}

/** Summary and bug entries for the reports, made from the step results (no extra AI request). */
export function scenarioAnalysis(scenario, results) {
  const count = status => results.filter(r => r.status === status).length;
  const name = scenario.name || "Test scenario";
  const asWritten = upTo => scenario.steps.slice(0, upTo).map(s => `${s.user === "B" ? "As the second user: " : ""}${clean(s.action)}`);
  const findings = results.filter(r => r.status === "failed" || r.status === "blocked").map(r => ({
    category: "functional",
    title: `${name}: step ${r.n} ${r.status === "failed" ? "failed" : "could not be carried out"}: ${clean(r.action).slice(0, 80)}`,
    description: `${r.status === "failed" ? "The step was carried out but the result is not the expected one." : "The step could not be carried out, so its expected result could not be checked. This is a bug if a user is meant to be able to do it; otherwise reword the step."} ${r.actual}`,
    severity: r.status === "failed" ? "high" : "medium",
    confidence: r.status === "failed" ? "high" : "medium",
    page: r.page,
    steps: asWritten(r.n),
    expected: r.expected || "The step can be carried out without an error.",
    actual: r.actual,
    evidence: r.did.length ? `What the tool did in this step: ${r.did.join(" ")}` : "",
    recommendation: "",
    confirmed: r.status === "failed",
    from: r.started || 0, to: r.ended || 0, // which failed requests belong to this step: decides frontend or backend
    actualScreenshot: r.screenshot,
    expectedScreenshot: ""
  }));
  const verdict = count("failed") ? "FAILED" : count("blocked") || count("not-run") ? "INCOMPLETE" : "PASSED";
  // The other paths (options the written steps did not choose), one line each.
  const paths = [...new Set(results.filter(r => r.branch).map(r => r.branch))].map(b => {
    const own = results.filter(r => r.branch === b);
    const bad = own.filter(r => r.status !== "passed").length;
    return `${b}: ${bad ? `${bad} of ${own.length} steps did not pass` : `all ${own.length} steps passed`}`;
  });
  return {
    summary: `Scenario "${name}": ${verdict}. ${count("passed")} of ${scenario.steps.length} steps passed, ${count("failed")} failed, ${count("blocked")} could not be carried out, ${count("not-run")} not run.${paths.length ? ` Other paths tested (options the written steps did not choose): ${paths.join("; ")}.` : ""}`,
    findings, dataChecks: [], instruction: null, createdRecords: []
  };
}
