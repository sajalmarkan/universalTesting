import { chromium } from "playwright";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { planNextActions, analyzeRun, planScope, splitScenarioText, looksCompound, reviewScreenUi, aiConfig, mayUseLocalFiles, currentUserId } from "./ai-planner.js";
import { userFolder } from "./storage.js";
import { requirementCoverage, requirementOf } from "./requirements.js";
import { auditPageUi, auditSecurity, auditPerformance, screenSignature } from "./audit.js";
import { checkFilters } from "./filters.js";
import { assertSafeAction, isRiskyLabel, validateTarget, sameSite } from "./safety.js";
import { writeReport } from "./report.js";
import { signIn, parseTotp } from "./auth.js";
import { writeIssueSheet, collectIssues } from "./excel.js";
import { writeBugReport } from "./word.js";
import { sweepSite } from "./sweep.js";
import { runScenario, scenarioAnalysis } from "./scenario.js";
import { findUploadFile } from "./upload.js";

// The tool runs on one shared computer: only the super admin's runs may take files from that computer's folders.
const NO_LOCAL_FILES = "Uploading a file from the tool's computer is allowed for the super admin only, so no file was chosen.";
import { stamp, clock, fileStamp, nameStamp } from "./time.js";
import { registerAccount, newYopmailAddress, newPassword, showsLoginWall, isYopmail, openYopmail, peekYopmailCode, readYopmail } from "./register.js";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const now = () => stamp();

// Runs in every page of the test browser: remembers what the page itself copies (a "Copy link" button),
// so the test can open that link. It never reads the computer's clipboard.
const COPY_WATCH = () => {
  try {
    const clip = navigator.clipboard;
    if (clip && clip.writeText) {
      const original = clip.writeText.bind(clip);
      clip.writeText = text => { window.__qaCopied = String(text); return original(text).catch(() => {}); };
    }
  } catch {}
  document.addEventListener("copy", event => {
    try {
      const set = event.clipboardData && event.clipboardData.getData("text/plain");
      const field = document.activeElement;
      const picked = field && "value" in field && field.selectionEnd > field.selectionStart ? field.value.slice(field.selectionStart, field.selectionEnd) : String(getSelection() || "");
      if (set || picked) window.__qaCopied = set || picked;
    } catch {}
  }, true);
  // A page that sets the copied text itself in its copy handler.
  try {
    const setData = DataTransfer.prototype.setData;
    DataTransfer.prototype.setData = function (type, value) { if (/text/i.test(type)) window.__qaCopied = String(value); return setData.call(this, type, value); };
  } catch {}
};
const num = (name, fallback, min, max) => Math.max(min, Math.min(max, Number(process.env[name] || fallback) || fallback));
const CLICK_TIMEOUT_MS = num('CLICK_TIMEOUT_MS', 10000, 1000, 60000);       // how long to wait for a control to become clickable
const AFTER_CLICK_WAIT_MS = num('AFTER_CLICK_WAIT_MS', 2500, 0, 30000);     // pause after every action so the page can react
const PAGE_SETTLE_TIMEOUT_MS = num('PAGE_SETTLE_TIMEOUT_MS', 15000, 1000, 60000);
const log = (...parts) => console.log(`[scan ${clock()}]`, ...parts);
const logError = (...parts) => console.error(`[scan ${clock()}] ERROR`, ...parts);
const MAX_STEPS = num("MAX_STEPS", 80, 1, 400);
const CONTROL_LIMIT = num("CONTROL_LIMIT", 600, 50, 5000); // buttons, links and fields read from one page
const PAGE_TEXT_LIMIT = num("PAGE_TEXT_LIMIT", 14000, 2000, 40000); // characters of page text shown to the AI per step

async function inventoryPage(page) {
  return await page.evaluate(({ limit, CONTROL_LIMIT }) => {
    // A dialog that blocks the page (a box over a dimmed page: "Leave without saving?", a form in a pop-up). While it is open
    // a person can only use what is in it, so only its controls are listed, and the AI is told about it first.
    const shown = el => { const r = el.getBoundingClientRect(); const st = getComputedStyle(el); return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none"; };
    const coversPage = el => { const r = el.getBoundingClientRect(); const st = getComputedStyle(el); return ["fixed", "absolute"].includes(st.position) && r.width >= innerWidth * 0.9 && r.height >= innerHeight * 0.9; };
    const blocks = el => {
      if (el.getAttribute("aria-modal") === "true" || el.getAttribute("role") === "alertdialog") return true;
      try { if (el.matches("dialog[open]:modal")) return true; } catch {}
      for (let p = el; p && p !== document.body; p = p.parentElement) { // a full-page backdrop behind it or around it
        if (p !== el && coversPage(p)) return true;
        const before = p.previousElementSibling;
        if (before && before !== el && coversPage(before)) return true;
      }
      return false;
    };
    const blocking = [...document.querySelectorAll('[role="dialog"],[role="alertdialog"],[aria-modal="true"],dialog[open]')].filter(el => shown(el) && blocks(el)).pop() || null;
    const visible = el => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      if (!(r.width > 0 && r.height > 0) || s.visibility === "hidden" || s.display === "none") return false;
      if (blocking) {
        if (!blocking.contains(el)) return false; // the page behind the box cannot be used
        const inert = el.closest("[inert]");
        if (inert && blocking.contains(inert)) return false;
      } else if (el.closest("[inert], [aria-hidden='true']")) {
        // Items of a collapsed menu or behind an open dialog exist in the page but cannot be used yet.
        return false;
      }
      // Hidden by a closed accordion / collapsed section (parent squeezed to nothing and clipping its content).
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        const ps = getComputedStyle(p);
        if (ps.overflow === "visible" && ps.overflowY === "visible") continue;
        const pr = p.getBoundingClientRect();
        if (pr.height < 2 || pr.width < 2 || r.bottom <= pr.top || r.top >= pr.bottom || r.right <= pr.left || r.left >= pr.right) {
          if (ps.overflowY === "hidden" || ps.overflow === "hidden" || pr.height < 2 || pr.width < 2) return false;
        }
      }
      return true;
    };
    for (const old of document.querySelectorAll("[data-qa-agent-id]")) old.removeAttribute("data-qa-agent-id");
    const standard = Array.from(document.querySelectorAll(
      'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="combobox"],[aria-haspopup="listbox"],[tabindex]:not([tabindex="-1"])'
    )).filter(visible);
    // Results that can be clicked without being a link or button: a dashboard card, a number, a table row, a bar of a chart
    // (the page shows the hand cursor over them). Clicking one usually opens the list behind that number.
    const areas = [];
    const known = new Set(standard);
    for (const el of Array.from(document.querySelectorAll("body *")).slice(0, 6000)) {
      if (areas.length >= 40) break;
      if (known.has(el) || !el.parentElement || getComputedStyle(el).cursor !== "pointer" || getComputedStyle(el.parentElement).cursor === "pointer") continue;
      if (el.closest('a[href],button,[role="button"],[role="link"],label,select,nav,[role="navigation"]') || el.querySelector("a[href],button,input,select,textarea")) continue;
      const said = (el.innerText || "").replace(/\s+/g, " ").trim();
      if (!said || said.length > 160 || !visible(el)) continue;
      areas.push(el);
    }
    const clickableArea = new Set(areas);
    const controls = [...standard.slice(0, CONTROL_LIMIT - areas.length), ...areas].map((el, i) => {
      const id = `qa-${i}`;
      el.setAttribute("data-qa-agent-id", id);
      const listField = el.tagName === "SELECT" || el.getAttribute("role") === "combobox" || el.getAttribute("aria-haspopup") === "listbox"; // value is chosen from a list
      const isField = listField || ["input", "textarea", "select"].includes(el.tagName.toLowerCase());
      const kindOf = (el.getAttribute("type") || "").toLowerCase();
      const secret = el.type === "password" || /password|token|secret|credit.?card|cvv|otp|one-time-code/i.test(
        `${el.name || ""} ${el.id || ""} ${el.getAttribute("autocomplete") || ""}`);
      // The visible name of a form field: its <label>, aria-labelledby, or the label of the wrapper it sits in.
      const wrapper = isField ? el.closest('[class*="InputWrapper" i],[class*="form-group" i],[class*="form-item" i],[class*="field" i],fieldset,label') : null;
      const fieldName = !isField ? "" : (el.labels?.[0]?.innerText
        || (el.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean).map(id => document.getElementById(id)?.innerText || "").join(" ")
        || wrapper?.querySelector('label,legend,[class*="label" i]')?.innerText || "");
      const errorNode = !isField ? null : (document.getElementById((el.getAttribute("aria-errormessage") || el.getAttribute("aria-describedby") || "").split(/\s+/)[0] || "\u0000")
        || wrapper?.querySelector('[class*="error" i],[role="alert"]'));
      const label = el.getAttribute("aria-label") || fieldName ||
        el.innerText || (isField ? "" : el.value) || el.getAttribute("placeholder") ||
        el.getAttribute("title") || el.name || "";
      return {
        id,
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute("type") || "",
        role: el.getAttribute("role") || "",
        label: String(label).replace(/\s+/g, " ").trim().slice(0, 120),
        placeholder: (el.getAttribute("placeholder") || "").slice(0, 80),
        // Form fields: what is in them now and whether the form is complaining about them.
        value: isField && !secret && !["checkbox", "radio", "file"].includes(kindOf) ? String(el.value ?? el.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 120) : undefined,
        dropdown: listField ? true : undefined, // set it with "select", never by typing
        clickableResult: clickableArea.has(el) ? true : undefined, // a card, number or row that opens something when clicked
        checked: ["checkbox", "radio"].includes(kindOf) ? el.checked : undefined,
        required: isField && (el.required || el.getAttribute("aria-required") === "true" || /\*\s*$/.test(fieldName.trim())) ? true : undefined,
        invalid: isField && el.getAttribute("aria-invalid") === "true" ? true : undefined,
        error: isField && errorNode && el.getAttribute("aria-invalid") === "true" ? String(errorNode.innerText || "").replace(/\s+/g, " ").trim().slice(0, 120) : undefined,
        options: el.tagName.toLowerCase() === "select" ? Array.from(el.options).slice(0, 20).map(o => o.label.trim()).filter(Boolean) : undefined,
        href: el.tagName.toLowerCase() === "a" ? el.href : "",
        disabled: Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true",
        nav: Boolean(el.closest('nav,aside,header,[role="navigation"],[role="banner"]')), // part of the site-wide menu or top bar
        // "collapsed" = clicking it opens a submenu / section whose items are not listed yet
        state: el.getAttribute("aria-expanded") === "false" || (el.getAttribute("aria-expanded") === null && el.nextElementSibling?.hasAttribute?.("inert")) ? "collapsed"
          : el.getAttribute("aria-expanded") === "true" ? "expanded" : "",
        sensitive: el.type === "password" || /password|token|secret|credit.?card|cvv|otp|one-time-code/i.test(
          `${el.name || ""} ${el.id || ""} ${el.getAttribute("autocomplete") || ""}`
        )
      };
    });
    // Keep line breaks so table rows stay recognisable as rows.
    const text = (document.body?.innerText || "").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").slice(0, limit);
    const dialog = !blocking ? undefined : {
      title: String(blocking.querySelector('h1,h2,h3,h4,[class*="title" i]')?.innerText || blocking.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 100),
      text: String(blocking.innerText || "").replace(/\s+/g, " ").trim().slice(0, 400),
      buttons: controls.filter(c => ["button", "a"].includes(c.tag) || c.role === "button").map(c => c.label || "(icon button)").slice(0, 12)
    };
    return { title: document.title, url: location.href, ...(dialog ? { dialog } : {}), text, controls };
  }, { limit: PAGE_TEXT_LIMIT, CONTROL_LIMIT });
}

/** Draws a red box around the given texts and controls so a screenshot points at what matters. Removed again after the picture. */
async function markOnPage(page, texts, ids, { selectors = [], label = "" } = {}) {
  await page.evaluate(({ texts, ids, selectors, label }) => {
    document.getElementById("__qa_marks")?.remove();
    const visible = el => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
    };
    const norm = t => String(t || "").replace(/\s+/g, " ").trim().toLowerCase();
    const targets = [];
    for (const id of ids) {
      const el = document.querySelector(`[data-qa-agent-id="${id}"]`);
      if (el && visible(el)) targets.push(el);
    }
    for (const selector of selectors) {
      try { for (const el of document.querySelectorAll(selector)) if (targets.length < 8 && visible(el)) targets.push(el); } catch {}
    }
    for (const text of texts) {
      const want = norm(text);
      let best = null;
      // 1. A single piece of text that contains it (the tightest box).
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (!norm(node.nodeValue).includes(want)) continue;
        const el = node.parentElement;
        if (el && !["SCRIPT", "STYLE", "NOSCRIPT"].includes(el.tagName) && visible(el)) { best = el; break; }
      }
      // 2. Otherwise the smallest element whose text contains it (a table row, a card).
      if (!best) {
        let size = Infinity;
        for (const el of document.body.querySelectorAll("*")) {
          if (["SCRIPT", "STYLE", "NOSCRIPT"].includes(el.tagName)) continue;
          const content = norm(el.textContent);
          if (content.length < size && content.includes(want) && visible(el)) { best = el; size = content.length; }
        }
      }
      if (best) targets.push(best);
    }
    if (!targets.length && !label) return;
    // Boxes that hide their overflow cannot be scrolled by a user: put them back, so the picture shows what a user sees
    // (otherwise a panel cut off at the window edge would be scrolled into view and look fine).
    const locked = [];
    for (let p = targets[0]; p; p = p.parentElement) {
      const st = getComputedStyle(p);
      if (/(hidden|clip)/.test(st.overflowX + st.overflowY)) locked.push([p, p.scrollLeft, p.scrollTop, /(hidden|clip)/.test(st.overflowX), /(hidden|clip)/.test(st.overflowY)]);
    }
    targets[0]?.scrollIntoView({ block: "center", inline: "nearest" });
    for (const [p, left, top, x, y] of locked) { if (x) p.scrollLeft = left; if (y) p.scrollTop = top; }
    const layer = document.createElement("div");
    layer.id = "__qa_marks";
    layer.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647";
    for (const el of targets) {
      const r = el.getBoundingClientRect();
      if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
      const box = document.createElement("div");
      box.style.cssText = `position:fixed;left:${Math.max(2, r.left - 5)}px;top:${Math.max(2, r.top - 5)}px;width:${Math.min(innerWidth - 4, r.width + 10)}px;height:${Math.min(innerHeight - 4, r.height + 10)}px;border:3px solid #e11d48;border-radius:6px;background:rgba(255,235,59,.16);box-shadow:0 0 0 3px rgba(225,29,72,.22);box-sizing:border-box`;
      layer.appendChild(box);
    }
    if (label) {
      // Says what the bug is: on the first box, or as a strip across the top when the bug is not one visible thing (a failed request, a missing header).
      const first = layer.firstElementChild?.getBoundingClientRect();
      const tag = document.createElement("div");
      const fine = /^(MATCH|Filter applied)/.test(label); // a passed check is not a bug: green, no "BUG:"
      tag.textContent = fine ? label : "BUG: " + label;
      const base = "position:fixed;max-width:min(720px,calc(100vw - 16px));padding:5px 10px;background:#e11d48;color:#fff;font:700 13px/1.35 system-ui,Segoe UI,Arial,sans-serif;border-radius:6px;box-shadow:0 2px 8px rgba(0,0,0,.35);white-space:normal;overflow-wrap:anywhere;box-sizing:border-box;" + (fine ? "background:#15803d;" : "");
      tag.style.cssText = base + (first
        ? `left:${Math.max(4, Math.min(first.left, innerWidth - 300))}px;top:${first.top > 40 ? first.top - 34 : Math.min(innerHeight - 40, first.bottom + 6)}px`
        : "left:8px;top:8px");
      layer.appendChild(tag);
    }
    document.body.appendChild(layer);
  }, { texts, ids, selectors, label: String(label || "").replace(/\s+/g, " ").trim().slice(0, 160) });
  await page.waitForTimeout(150);
}

const sameText = (a, b) => String(a).replace(/\s+/g, " ").trim().toLowerCase() === String(b).replace(/\s+/g, " ").trim().toLowerCase();
const OPTION_ITEMS = '[role="option"], [role="listbox"] li, [role="menuitemradio"], [class*="select__option"], [class*="-option"]:not([class*="options"])';

/** True for a field whose value comes from a list: a <select>, or a custom dropdown (combobox, listbox opener). */
async function isDropdown(locator) {
  return await locator.evaluate(el => {
    if (el.tagName === "SELECT") return true;
    const role = el.getAttribute("role") || "";
    const popup = el.getAttribute("aria-haspopup") || "";
    return role === "combobox" || popup === "listbox" || (el.tagName === "INPUT" && el.readOnly && Boolean(popup || el.getAttribute("aria-expanded") !== null));
  }).catch(() => false);
}

/**
 * Sets a dropdown by choosing from its own list, the way a person does: never by typing free text.
 * Takes the option that matches "wanted"; when none matches, the first real option. Returns the text of the chosen option.
 */
async function chooseFromDropdown(page, locator, wanted) {
  const want = String(wanted || "").trim();
  if (await locator.evaluate(el => el.tagName === "SELECT")) {
    const options = await locator.evaluate(el => [...el.options].map((o, index) => ({ index, label: o.label.trim(), value: o.value, off: o.disabled })));
    const real = options.filter(o => !o.off && o.label && o.value !== "" && !/^(-+|select|choose|please)\b/i.test(o.label));
    if (!real.length) throw new Error("This dropdown has no options to choose from.");
    const lower = want.toLowerCase();
    const pick = real.find(o => sameText(o.label, want) || sameText(o.value, want))
      || (lower && real.find(o => o.label.toLowerCase().includes(lower) || lower.includes(o.label.toLowerCase())))
      || real[0];
    await locator.selectOption({ index: pick.index }, { timeout: 4000 });
    return pick.label;
  }
  // A custom dropdown: open it, then click an option in the list that appears.
  const shownOptions = async () => {
    const owned = await locator.evaluate(el => el.getAttribute("aria-controls") || el.getAttribute("aria-owns") || "").catch(() => "");
    const scope = owned && await page.locator(`[id="${owned}"]`).count() ? page.locator(`[id="${owned}"]`) : page;
    const found = [];
    for (const item of await scope.locator(OPTION_ITEMS).all()) {
      if (found.length >= 60) break;
      if (!await item.isVisible().catch(() => false)) continue;
      if (await item.getAttribute("aria-disabled") === "true") continue;
      const text = (await item.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
      if (text && !/^(no (options|results|data)|loading)/i.test(text)) found.push({ item, text });
    }
    return found;
  };
  let options = await shownOptions();
  // A dropdown you can type in: typing only narrows the list, the value is still clicked from the list.
  const typable = await locator.evaluate(el => ["INPUT", "TEXTAREA"].includes(el.tagName) && !el.readOnly).catch(() => false);
  if (!options.length && typable && want) {
    await locator.fill(want, { timeout: 4000 }).catch(() => {});
    await page.waitForTimeout(700);
    options = await shownOptions();
    if (!options.length) await locator.fill("", { timeout: 4000 }).catch(() => {});
  }
  if (!options.length) {
    await locator.click({ timeout: 4000 });
    await page.waitForTimeout(500);
    options = await shownOptions();
  }
  if (!options.length) throw new Error("The dropdown opened no list of options. Click it, then choose an option from the next inventory.");
  const lower = want.toLowerCase();
  const pick = options.find(o => sameText(o.text, want)) || (lower && options.find(o => o.text.toLowerCase().includes(lower))) || options[0];
  await pick.item.click({ timeout: 4000 });
  await page.waitForTimeout(200);
  return pick.text;
}

async function executeAction(page, action, { allowMutations, history, trail, quick = false, permit = null, secret = false }) {
  // "permit" lets the registration flow press buttons such as "Send code" that are otherwise blocked.
  const permitted = text => Boolean(permit && permit.test(String(text || "")));
  assertSafeAction(permitted(action.label) ? { ...action, label: "" } : action, { allowMutations });
  const stamp = now();
  if (action.type === "finish") {
    history.push({ time: stamp, type: "finish", label: action.label || "", result: "AI ended exploration." });
    return false;
  }
  if (action.type === "scroll") {
    await page.evaluate(() => window.scrollBy(0, Math.max(300, window.innerHeight * 0.75)));
    history.push({ time: stamp, type: "scroll", label: "Scroll page", result: "Scrolled." });
    trail.push('Scroll down the page.');
    return true;
  }
  if (action.type === "navigate") {
    const url = new URL(action.url);
    const current = new URL(page.url());
    // The same site, including its other sub-addresses (a public form link on forms.example.com while testing app.example.com).
    if (url.origin !== current.origin && !sameSite(url.href, current.href)) throw new Error("Navigation to another website is blocked: only this site and its own sub-addresses (for example a share link of this site) can be opened.");
    if (url.origin !== current.origin) await validateTarget(url.href);
    await page.goto(url.toString(), { waitUntil: "domcontentloaded", timeout: Number(process.env.NAVIGATION_TIMEOUT_MS || 20000) });
    history.push({ time: stamp, type: "navigate", label: url.pathname, result: "Navigated." });
    trail.push(`Go to ${url.toString()}`);
    return true;
  }

  if (!/^qa-\d+$/.test(action.id || "")) throw new Error("Invalid control ID.");
  const locator = page.locator(`[data-qa-agent-id="${action.id}"]`).first();
  if (!await locator.count() || !await locator.isVisible().catch(() => false)) throw new Error("Control no longer exists or is not visible.");
  if (await locator.evaluate(el => Boolean(el.closest("[inert]")))) {
    throw new Error("This control is inside a collapsed menu or behind an open dialog. Click its parent menu item to expand it (or close the dialog) first, then choose from the new inventory.");
  }
  await locator.evaluate(el => { for (const old of document.querySelectorAll("[data-qa-last]")) old.removeAttribute("data-qa-last"); el.setAttribute("data-qa-last", "1"); }).catch(() => {});
  const tag = await locator.evaluate(el => el.tagName.toLowerCase());
  const type = await locator.getAttribute("type") || "";
  const label = (action.label || await locator.innerText().catch(() => "") || await locator.getAttribute("aria-label") || "").slice(0, 160);
  if (isRiskyLabel(label) && !permitted(label)) throw new Error(`Blocked risky control: ${label}`);
  const name = label.replace(/\s+/g, " ").trim();

  if (action.type === "click") {
    const href = await locator.getAttribute("href");
    const isSubmit = tag === "button" && ((await locator.getAttribute("type")) || "").toLowerCase() === "submit";
    if ((isSubmit || tag === "input" && type === "submit") && !allowMutations) throw new Error("Form submission blocked: enable mutation approval only in a safe staging environment.");
    if (href) {
      const destination = new URL(href, page.url());
      if (destination.origin !== new URL(page.url()).origin) {
        if (!/^https?:$/.test(destination.protocol) || !sameSite(destination.href, page.url())) throw new Error("This link goes to another website, which is not opened by the test.");
        await validateTarget(destination.href);
      }
    }
    await locator.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    // A control with no text (an icon button) still has to be findable from the written steps:
    // use its tooltip or icon name, else its position among the unnamed buttons and the row or card it sits in.
    const unnamed = name ? "" : await locator.evaluate(el => {
      const clip = (t, n) => String(t || "").replace(/\s+/g, " ").trim().slice(0, n);
      const tip = ["title", "data-tooltip", "data-tip", "data-original-title", "data-tooltip-content"].map(a => el.getAttribute(a)).find(Boolean) || el.querySelector("svg title")?.textContent;
      if (clip(tip, 60)) return `icon button "${clip(tip, 60)}"`;
      const icon = (String(el.querySelector("svg,i,img")?.getAttribute("class") || "").match(/(?:lucide|tabler-icon|icon|fa|bi|mdi)-([a-z][a-z0-9-]+)/i) || [])[1];
      const blank = [...document.querySelectorAll('button,[role="button"],a[href]')].filter(b => !clip(b.innerText, 5) && !b.getAttribute("aria-label") && b.getBoundingClientRect().width > 0);
      const holder = el.closest('tr,li,[class*="card" i],[role="row"],section,header');
      const near = clip(holder?.innerText, 50);
      return `${icon ? `"${icon.replace(/-/g, " ")}" icon button` : "icon button"} (no name; number ${blank.indexOf(el) + 1} of the ${blank.length} unnamed buttons on the page${near ? `, in the block starting "${near}"` : ""})`;
    }).catch(() => "");
    try {
      await locator.click({ timeout: quick ? Math.min(CLICK_TIMEOUT_MS, 4000) : CLICK_TIMEOUT_MS });
    } catch (err) {
      // Something (animation, sticky header, floating chat button) kept the normal click from landing: click the element directly.
      if (!/Timeout/i.test(err.message) || !await locator.isVisible().catch(() => false)) throw err;
      await locator.evaluate(el => el.click());
    }
    await page.waitForLoadState("domcontentloaded", { timeout: PAGE_SETTLE_TIMEOUT_MS }).catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: quick ? 2500 : Math.min(PAGE_SETTLE_TIMEOUT_MS, 8000) }).catch(() => {});
    trail.push(name ? `Click "${name}"${tag === "a" ? " (link)" : tag === "button" ? " (button)" : ""}.` : `Click the ${unnamed || `${tag} without a name`}.`);
    history.push({ time: stamp, type: "click", label, result: "Clicked; inspect the next page for expected behavior." });
    // A "Copy link" button puts the link on the clipboard, where the AI cannot see it. The page's own copy is
    // recorded by COPY_WATCH (the computer's clipboard is never read), and a copied web address is passed on.
    const copied = await page.evaluate(() => { const t = window.__qaCopied; window.__qaCopied = undefined; return t || ""; }).catch(() => "");
    const link = (String(copied).match(/https?:\/\/[^\s"'<>]+/) || [])[0];
    if (link) {
      history.push({ time: stamp, type: "copied_link", label, result: `The click copied this link: ${link.slice(0, 400)} . Open it with "navigate" to test what it shows.` });
      trail.push(`The link copied is ${link.slice(0, 300)}`);
    }
  } else if (action.type === "search") {
    // Read-only: typing into a search or filter box and pressing Enter. Allowed without mutation approval.
    const searchLike = await locator.evaluate(el => {
      if (!["input", "textarea"].includes(el.tagName.toLowerCase())) return false;
      const kind = (el.getAttribute("type") || "text").toLowerCase();
      if (!["text", "search"].includes(kind)) return false;
      const form = el.closest("form");
      if (form && form.querySelector('input[type="password"]')) return false;
      const hint = [el.getAttribute("placeholder"), el.getAttribute("aria-label"), el.name, el.id, el.getAttribute("role"), el.className].join(" ");
      return kind === "search" || /search|filter|find|look.?up|combobox/i.test(hint);
    });
    if (!searchLike) throw new Error("Search is only allowed in search or filter boxes.");
    const value = String(action.value || "").slice(0, 200);
    await locator.fill(value, { timeout: CLICK_TIMEOUT_MS });
    await locator.press("Enter").catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: Math.min(PAGE_SETTLE_TIMEOUT_MS, 8000) }).catch(() => {});
    trail.push(`Type "${value}" into the "${name || "search"}" box and press Enter.`);
    history.push({ time: stamp, type: "search", label, result: `Searched for "${value}".` });
  } else if (action.type === "fill") {
    if (!allowMutations) throw new Error("Form filling is disabled unless explicitly approved for staging.");
    // Only the registration flow may fill a password field, and only with its own placeholder value.
    if (!secret && (type === "password" || /password|token|secret|credit.?card|cvv/i.test(label))) throw new Error("AI is not permitted to fill sensitive fields.");
    if (/credit.?card|card number|cvv/i.test(label)) throw new Error("Payment fields are never filled.");
    const value = String(action.value || "").slice(0, 500);
    const shown = String(action.display || value).slice(0, 200); // what reports may show (never a password or code)
    // A file field: the file named by the step (its value) is found on this computer and put in the field.
    if (type === "file") {
      const found = mayUseLocalFiles() ? await findUploadFile(value) : { reason: NO_LOCAL_FILES };
      if (!found.path) throw new Error(`No file was put in the upload field. ${found.reason}`);
      await locator.setInputFiles(found.path);
      trail.push(`Choose the file "${found.name}" in the "${name || "upload"}" field.`);
      history.push({ time: stamp, type: "upload", label, result: `Chose the file ${found.path}.` });
      return true;
    }
    // A dropdown field gets its value from its own list, never from typed text.
    if (!secret && await isDropdown(locator)) {
      const chosen = await chooseFromDropdown(page, locator, value);
      trail.push(`Choose "${chosen}" in the "${name || "dropdown"}" list.`);
      history.push({ time: stamp, type: "select", label, result: `Chose "${chosen}" from the dropdown list.` });
      return true;
    }
    try {
      await locator.fill(value, { timeout: CLICK_TIMEOUT_MS });
    } catch (err) {
      // Masked, date and other custom inputs reject a direct fill: click into the field and type like a person.
      if (/blocked|not permitted/i.test(err.message)) throw err;
      await locator.click({ timeout: 4000 });
      await page.keyboard.press("Control+A").catch(() => {});
      await page.keyboard.type(value, { delay: 20 });
    }
    trail.push(`Type "${shown}" into the "${name || "text"}" field.`);
    history.push({ time: stamp, type: "fill", label, result: "Filled with synthetic test data." });
  } else if (action.type === "select") {
    const inForm = await locator.evaluate(el => Boolean(el.closest('form,dialog,[role="dialog"],[class*="modal" i],[class*="drawer" i]'))).catch(() => true);
    if (!allowMutations && inForm) throw new Error("Choosing a value in a form is disabled while data entry is switched off. Dropdowns that only filter the page can be used.");
    const wanted = String(action.value || "").slice(0, 100);
    const chosen = await chooseFromDropdown(page, locator, wanted);
    trail.push(`Choose "${chosen}" in the "${name || "dropdown"}" list.`);
    history.push({ time: stamp, type: "select", label, result: `Chose "${chosen}" from the dropdown list.` });
  }
  return true;
}

export const TEST_TYPES = ["functional", "ui", "accessibility", "security", "performance"];

export async function runScan(input, hooks = {}) {
  // hooks.localApp: the frontend this tool itself started on this computer (frontend + backend testing). Only that exact
  // local address is allowed; the website form cannot set this, so other local addresses stay blocked.
  const local = hooks.localApp && /^http:\/\/(localhost|127\.0\.0\.1):\d{2,5}\/?$/.test(hooks.localApp) && new URL(input.url).origin === new URL(hooks.localApp).origin;
  const target = local ? new URL(input.url).toString() : await validateTarget(input.url);
  // A scenario (numbered steps written by the tester) replaces free testing: no sweep, no exploring.
  const scenario = input.scenario?.steps?.length ? input.scenario : null;
  // Long steps are sent to the AI for splitting right away, so that answer comes while the browser opens and signs in.
  const earlySplits = scenario ? scenario.steps.map(s => (s.user !== "B" && looksCompound(s)
    ? splitScenarioText({ text: s.action, expected: s.expected }).then(r => ({ r }), e => ({ e }))
    : null)) : [];
  earlySplits.forEach(j => j?.catch?.(() => {}));
  // Kinds of testing chosen by the tester. A scenario (written steps) is always functional and is not filtered.
  const testTypes = new Set(Array.isArray(input.testTypes) && input.testTypes.length ? input.testTypes : TEST_TYPES);
  const wantsType = type => Boolean(scenario) || testTypes.has(type);
  const typeOfArea = area => ({ Functional: "functional", Security: "security", Accessibility: "accessibility", Performance: "performance" })[area] || "ui";
  const scenarioResults = []; // one entry per step, filled while the scenario runs
  const instructions = scenario ? "" : String(input.instructions || "").trim();
  const allowMutations = Boolean(input.allowMutations);
  const fullSweep = input.fullSweep !== false;
  let sweep = null; // result of the click-everything pass
  let registration = null; // outcome of creating a new account, when that was needed
  let scope = { limited: false, skipNavigation: false, pageName: "", url: "" }; // set from the tester's instructions
  let reportIssue = null;  // records a problem found on the current page (set once the page is being watched)
  const totp = parseTotp(input.totpSecret);
  const navTimeout = Number(process.env.NAVIGATION_TIMEOUT_MS || 20000);
  let auth = { attempted: false, submitted: false, twoFactor: "not_required", loggedIn: null, note: "" };
  const runId = `${fileStamp()}-${crypto.randomBytes(3).toString("hex")}`;
  const outDir = path.join(userFolder(currentUserId()), runId); // every user's results are kept in their own folder
  hooks.onRunDir?.(runId); // the server notes whose run this folder belongs to
  await fs.mkdir(outDir, { recursive: true });
  const startedAt = now();
  // Report file names say what they are, which site, and when: Bug-Report_testing-app.example.com_28-Nov-2026_12-29-AM.docx
  const site = new URL(target).hostname.replace(/^www\./, "").replace(/[^a-zA-Z0-9.-]/g, "-");
  const when = nameStamp();
  const files = { excel: `Bug-Sheet_${site}_${when}.xlsx`, word: `Bug-Report_${site}_${when}.docx` };
  let lastSave = 0;
  const history = [];
  const pagesVisited = [];
  const consoleErrors = [];
  const httpErrors = [];
  const screenshots = [];
  const issues = [];
  const issueIndex = new Map();
  const observations = []; // facts the AI noted while testing; its only memory between steps
  const trail = [];        // successful actions in plain words, used as reproduction steps
  let phase = "page-load"; // page-load -> sign-in -> explore
  let issueShots = 0;
  let evidenceShots = 0;
  const pendingShots = [];
  let shotChain = Promise.resolve(); // pictures are taken one at a time, so the red box of one never lands in another
  let pendingStep = ""; // the action being carried out right now, so a problem it causes lists it as a step
  let stepText = ""; // the written step being carried out: it names the file when the site opens the file window
  let uploadNote = ""; // what happened at the file window, told to the AI with its next look at the page
  let currentPlace = null; // menu item and heading of the page being tested, so each problem can be filed under its module
  log(`Scan ${runId} started for ${target}`);
  if (instructions) log(`Tester instructions: ${instructions.replace(/\s+/g, " ").slice(0, 300)}`);
  // Shown or hidden: what the tester chose for this run, otherwise HEADLESS in .env.
  const headless = typeof input.headless === "boolean" ? input.headless : process.env.HEADLESS === "true";
  log(headless ? "The test browser runs hidden (headless)." : "The test browser window is shown on the computer the tool runs on.");
  const browser = await chromium.launch({ headless });
  let context;
  let report;
  let tracing = false;

  // Every problem the browser observes is recorded with the steps taken so far, so it can be reproduced.
  const watch = (page, fallbackUrl) => {
    const addIssue = (kind, message, extra = {}) => {
      if (!wantsType(kind === "audit" ? typeOfArea(extra.area) : "functional")) return; // a kind of testing the tester did not choose
      const key = `${kind}|${message}`;
      const known = issueIndex.get(key);
      if (known) { known.count++; known.lastAt = Date.now(); return; }
      const issue = {
        kind, message, phase, count: 1, time: now(), at: Date.now(),
        pageUrl: (() => { try { return page.url(); } catch { return fallbackUrl; } })(),
        steps: pendingStep ? [...trail, pendingStep] : [...trail], place: currentPlace, ...extra
      };
      issueIndex.set(key, issue);
      issues.push(issue);
      // Picture of the screen when the problem appeared. Not during sign-in: a 2FA code could be on screen.
      if (phase !== "sign-in" && issueShots < 60) {
        const name = `issue-${++issueShots}.png`;
        const said = kind === "audit" ? extra.title : `${({ "http-error": "Request failed", "network-failure": "Request failed", "console-error": "Console error", "javascript-exception": "JavaScript error" })[kind] || "Problem"}: ${message}`;
        // One picture at a time, so the red box of one bug never lands in the picture of another.
        const job = shotChain.then(async () => {
          // Box what is wrong, take the picture, take the box away again. An automatic page check says what to box;
          // anything else (a failed request, an error in the console) gets the control that was just used.
          const selectors = kind === "audit" ? (extra.markSelector ? [extra.markSelector] : []) : ["[data-qa-last]"];
          await markOnPage(page, kind === "audit" ? extra.marks || [] : [], [], { selectors, label: said }).catch(() => {});
          await page.screenshot({ path: path.join(outDir, name), fullPage: false, animations: "disabled", timeout: 8000 }).then(() => { issue.screenshot = name; }).catch(() => {});
          await page.evaluate(() => document.getElementById("__qa_marks")?.remove()).catch(() => {});
        });
        shotChain = job.catch(() => {});
        pendingShots.push(shotChain);
      }
      logError(`${kind === "audit" ? `${extra.area || "check"}: ${extra.title}` : `${kind}: ${message}`}  (page: ${issue.pageUrl})`);
    };
    page.on("console", msg => {
      if (msg.type() !== "error") return;
      const text = msg.text().slice(0, 500);
      consoleErrors.push(text);
      // "Failed to load resource" duplicates the HTTP entry recorded below.
      if (!/^Failed to load resource/i.test(text)) addIssue("console-error", text);
    });
    page.on("pageerror", err => {
      const text = String(err.message || err).slice(0, 500);
      consoleErrors.push(`Page error: ${text}`);
      addIssue("javascript-exception", text);
    });
    page.on("response", res => {
      if (res.status() < 400) return;
      httpErrors.push(`${res.status()} ${res.url()}`.slice(0, 500));
      const req = res.request();
      addIssue("http-error", `${res.status()} ${req.method()} ${res.url()}`.slice(0, 500), {
        status: res.status(), method: req.method(), url: res.url().slice(0, 400), resourceType: req.resourceType()
      });
    });
    page.on("requestfailed", req => {
      const reason = req.failure()?.errorText || "failed";
      if (/ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/i.test(reason)) return; // cancelled by navigation, not a defect
      addIssue("network-failure", `${reason} ${req.method()} ${req.url()}`.slice(0, 500), {
        method: req.method(), url: req.url().slice(0, 400), resourceType: req.resourceType()
      });
    });
    page.on("download", d => d.cancel().catch(() => {}));
    // The site opened the computer's file window (an Upload / Import / Browse button). The file the step names is found
    // on this computer and handed to the page, so no window stays open waiting for a person.
    page.on("filechooser", async chooser => {
      try {
        const found = !mayUseLocalFiles() ? { reason: NO_LOCAL_FILES } : allowMutations ? await findUploadFile(stepText || instructions || "") : { reason: "Data entry is switched off for this run, so no file is uploaded." };
        if (!found.path) {
          await chooser.setFiles([]).catch(() => {});
          uploadNote = `The site opened the file window, but no file was chosen. ${found.reason}`;
          log(uploadNote);
          history.push({ time: now(), type: "upload", label: "File window", result: uploadNote });
          return;
        }
        await chooser.setFiles(found.path);
        uploadNote = `The file window opened and the file "${found.name}" (${found.path}) was chosen.`;
        trail.push(`Choose the file "${found.name}" in the file window.`);
        history.push({ time: now(), type: "upload", label: found.name, result: uploadNote });
        log(uploadNote);
      } catch (err) {
        uploadNote = `The file could not be given to the page: ${String(err.message).slice(0, 200)}`;
        logError(uploadNote);
      }
    });
    reportIssue = addIssue;
    // A pop-up box from the page (alert / confirm). After a test value was typed into a field it means the value was run as code.
    page.on("dialog", dialog => {
      // The browser's own "Leave site? Changes may not be saved" box (a page with "unsaved changes"). Only the tool itself
      // leaves a page (reloading it, opening the next page), so it must be allowed to: cancelling it made every such
      // reload fail with ERR_ABORTED and ended the sweep of that page.
      if (dialog.type() === "beforeunload") { dialog.accept().catch(() => {}); return; }
      const said = String(dialog.message() || "").slice(0, 200);
      addIssue("audit", `dialog|${said}`, {
        title: "The page opened a JavaScript pop-up box", area: "Security", severity: /^(1|xss)$/i.test(said.trim()) ? "Critical" : "Medium",
        details: `A browser ${dialog.type()} box appeared saying "${said}". If this happened right after test text such as <script>alert(1)</script> was typed into a field, the page ran that text as code (cross-site scripting).`,
        expected: "Text typed into a field is shown as text and never run as code; the page does not use browser pop-up boxes.",
        howToSee: "Repeat the last step and watch for the pop-up box."
      });
      dialog.dismiss().catch(() => {});
    });
  };

  const buildReport = extra => ({
    runId, target, instructions, startedAt, finishedAt: now(), auth, pagesVisited, trail,
    observations, history, consoleErrors, httpErrors, issues, screenshots,
    files, dataEntry: allowMutations, scope: scope.limited ? scope : null,
    scenario: scenario ? { name: scenario.name || "Test scenario", stopOnFail: scenario.stopOnFail !== false, total: scenario.steps.length, steps: scenarioResults,
      ...(scenario.requirements?.length ? { source: scenario.source || "", requirements: requirementCoverage(scenario.requirements, scenarioResults) } : {}) } : null,
    // The password of a newly registered account is never written to a report.
    registration: registration ? { email: registration.email, inbox: registration.inbox, status: registration.status, note: registration.note } : null,
    coverage: sweep?.coverage || [], sweep: sweep ? { stats: sweep.stats, stopped: sweep.stopped, pages: sweep.pages } : null, ...extra
  });

  // "When the site asks for a sign-in code: fetch it from the inbox". For a yopmail account its public inbox is opened
  // before signing in (any code already there is noted as old), so a code the site emails is read by itself.
  // With "I will enter it myself", or another email, nothing is opened and the tester is asked.
  const inboxHooks = async (page, { username, password, codeFrom, totp: hasTotp, presetCode }) => {
    if (codeFrom === "manual" || !isYopmail(username) || !password || hasTotp || String(presetCode || "").trim()) return { signInHooks: hooks, inboxTab: null };
    hooks.onStatus?.(`Opening the yopmail inbox of ${username}, to read a sign-in code if the site sends one…`);
    const ctx = page.context();
    const inboxTab = await openYopmail(ctx, username);
    if (!inboxTab) return { signInHooks: hooks, inboxTab: null };
    const before = await peekYopmailCode(inboxTab);
    await page.bringToFront().catch(() => {});
    const siteHost = new URL(target).hostname;
    return {
      inboxTab,
      signInHooks: {
        ...hooks,
        inboxCodesBefore: () => (before ? [before] : []),
        readInboxCode: async ({ ignoreCodes, shouldStop }) => {
          const found = await readYopmail(ctx, username, { siteHost, tab: inboxTab, ignoreCodes, shouldStop, codeOnly: true, timeoutMs: 4 * 60 * 1000 });
          await page.bringToFront().catch(() => {});
          return found?.code || null;
        }
      }
    };
  };

  try {
    context = await browser.newContext({ ignoreHTTPSErrors: false, acceptDownloads: false });
    context.setDefaultTimeout(5000);
    await context.addInitScript(COPY_WATCH);
    const page = await context.newPage();
    const mainPage = page;
    watch(page, target);

    // The first page gets more patience than the later ones: a test server that was asleep, or a slow connection,
    // often answers only on the second try. Up to three tries, each with at least 45 seconds.
    const openTimeout = Math.max(navTimeout, 45000);
    for (let attempt = 1; ; attempt++) {
      try { await page.goto(target, { waitUntil: "domcontentloaded", timeout: openTimeout }); break; }
      catch (err) {
        const slow = /Timeout|ERR_TIMED_OUT|ERR_CONNECTION|ERR_NETWORK|ERR_EMPTY_RESPONSE|ERR_HTTP2|ERR_QUIC|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|ERR_ADDRESS_UNREACHABLE|ERR_SSL|chrome-error|interrupted by another navigation/i.test(err.message);
        if (!slow) throw err;
        if (attempt >= 3) throw new Error(`The website did not open: ${target} could not be reached (tried ${attempt} times, up to ${openTimeout / 1000} seconds each). Open it in your own browser to check that it is up, then start again.`);
        hooks.onStatus?.(`The website is slow to answer; trying again (try ${attempt + 1} of 3)…`);
      }
    }
    await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
    hooks.onStatus?.("Website opened.");
    phase = "sign-in";
    const { signInHooks, inboxTab } = await inboxHooks(page, { username: input.username, password: input.password, codeFrom: input.codeFrom, totp, presetCode: input.twoFactorCode });
    try {
      auth = await signIn(page, {
        username: input.username,
        password: input.password,
        twoFactorCode: input.twoFactorCode,
        totp,
        history,
        hooks: signInHooks
      });
    } finally {
      await inboxTab?.close().catch(() => {});
    }
    if (auth.attempted) {
      if (auth.loggedIn) log("Sign-in succeeded.");
      else logError(`Sign-in did not complete: ${auth.note || "unknown reason"}`);
    }
    // Scenario steps need the tester signed in: running them on the sign-in page only reports every step as blocked.
    if (scenario && auth.attempted && auth.loggedIn === false && input.autoRegister !== true) {
      throw new Error(`Sign-in did not work, so the steps were not run. ${auth.note || ""} Check the username and password in the Account section (try them by hand on the site), then start again.`.replace(/\s+/g, " ").trim());
    }
    // Register a new account only when the tester chose "Register": with their own email, or with a new demo (yopmail) address.
    const registerEmail = String(input.registerEmail || "").trim();
    const mayRegister = input.autoRegister === true && input.environment !== "production" && auth.loggedIn !== true;
    if (mayRegister) {
      const generated = !input.password;
      registration = await registerAccount(page, {
        context,
        email: registerEmail || newYopmailAddress(target),
        password: input.password || newPassword(),
        generatedPassword: generated, codeFrom: input.registerCodeFrom,
        inventoryPage, executeAction, history, hooks, log, logError,
        testDataTag: `QA Test ${fileStamp().slice(5, 16).replace(/[-_]/g, "")}`
      });
      if (registration.status === "registered") {
        await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
        if (await showsLoginWall(page)) {
          auth = await signIn(page, { username: registration.email, password: registration.password, twoFactorCode: "", totp: null, history, hooks });
          if (!auth.loggedIn) logError(`Signing in with the new account did not complete: ${auth.note || "unknown reason"}`);
        } else {
          auth = { attempted: true, submitted: true, twoFactor: "not_required", loggedIn: true, note: "Signed in through registration." };
        }
      }
    }
    phase = "explore";
    // Tracing starts only after sign-in so the password and 2FA code never land in trace.zip.
    // The Playwright trace gets very large on a long scan (hundreds of MB), so it is recorded only when asked for.
    if (process.env.TRACE === "true") {
      await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
      tracing = true;
    }

    // Saves the Excel and Word reports with what has been found so far, so a scan that is cut off
    // (server restart, closed browser, power cut) still leaves its results behind.
    const saveProgress = async (note, force = false) => {
      if (!force && Date.now() - lastSave < 60000) return;
      lastSave = Date.now();
      const partial = buildReport({ analysis: { summary: `IN PROGRESS: ${note} This file is updated while the scan runs and replaced by the final report when it ends.`, findings: [], dataChecks: [], instruction: null } });
      await Promise.allSettled(pendingShots);
      // report.json holds everything both files are made from, so the sheet of a run that was cut off can be made again.
      await writeReport(partial, runId).catch(err => logError(`Could not save the progress data (report.json): ${err.message}`));
      await writeIssueSheet(partial, outDir, files.excel).catch(err => logError(`Could not save the Excel bug sheet (progress copy): ${err.message}`));
      await writeBugReport(partial, outDir, files.word).catch(err => logError(`Could not save the Word bug report (progress copy): ${err.message}`));
    };
    log(`Reports will be saved as ${path.join(outDir, files.excel)} and ${files.word}`);

    // Takes a picture of the screen as it is now and returns its file name ("" when it fails or the limit is reached).
    // "marks" says what to put a red box around: texts shown on the page and/or control ids from the inventory.
    const capture = (marks = {}, page = mainPage) => {
      // Waits its turn with the bug pictures, so two red boxes never end up in one picture.
      const job = shotChain.then(() => captureNow(marks, page));
      shotChain = job.catch(() => {});
      return job;
    };
    const captureNow = async (marks = {}, page = mainPage) => {
      if (evidenceShots >= 250) return "";
      const name = `evidence-${++evidenceShots}.png`;
      const texts = (marks.texts || []).map(t => String(t || "").replace(/\s+/g, " ").trim()).filter(t => t.length >= 3 || /[a-z]{2}/i.test(t)).slice(0, 6);
      const ids = (marks.ids || []).filter(id => /^qa-\d+$/.test(String(id))).slice(0, 6);
      const selectors = (marks.selectors || []).slice(0, 4);
      if (texts.length || ids.length || selectors.length || marks.label) await markOnPage(page, texts, ids, { selectors, label: marks.label || "" }).catch(() => {});
      const done = await page.screenshot({ path: path.join(outDir, name), fullPage: false, animations: "disabled", timeout: 8000 }).then(() => name).catch(() => "");
      await page.evaluate(() => document.getElementById("__qa_marks")?.remove()).catch(() => {});
      return done;
    };
    const visited = new Set();
    // Remembers a page the first time it is seen and takes its screenshot.
    const recordPage = async inventory => {
      const canonical = inventory.url.split("#")[0];
      const key = canonical.split("?")[0];
      // Which module is this? The highlighted item of the site menu and the page heading say it better than the address.
      const where = await page.evaluate(() => {
        const seen = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const words = el => String(el?.innerText || "").replace(/\s+/g, " ").trim();
        const active = [...document.querySelectorAll('nav [aria-current]:not([aria-current="false"]), aside [aria-current]:not([aria-current="false"]), [role="navigation"] [aria-current]:not([aria-current="false"]), nav a.active, aside a.active, nav [class*="active" i], aside [class*="active" i], [class*="sidebar" i] [class*="active" i], [class*="sidebar" i] [class*="selected" i]')]
          .filter(seen).map(words).filter(t => t && t.length <= 40);
        const heading = [...document.querySelectorAll('main h1, h1, main h2, [class*="page-title" i], [class*="pageTitle" i]')].filter(seen).map(words).find(t => t && t.length <= 60) || "";
        return { nav: active[0] || "", heading };
      }).catch(() => ({ nav: "", heading: "" }));
      currentPlace = { nav: where.nav, heading: where.heading, title: inventory.title };
      if (!visited.has(key)) {
        visited.add(key);
        const entry = { url: canonical, title: inventory.title, nav: where.nav, heading: where.heading };
        pagesVisited.push(entry);
        const shot = path.join(outDir, `page-${pagesVisited.length}.png`);
        await page.screenshot({ path: shot, fullPage: false, animations: "disabled" })
          .then(() => { entry.screenshot = path.basename(shot); screenshots.push(path.basename(shot)); }).catch(() => {});
      }
      return canonical;
    };
    // Automatic UI checks: once for every new screen (a page, or a panel or dialog opened on it), up to a few per page.
    // Each new screen is also shown to the AI, which looks at it the way a tester would; each page is checked at phone width once.
    const audited = new Set();
    const screensPerPage = new Map();
    const phoneChecked = new Set();
    const MAX_SCREENS = Math.max(1, Number(process.env.UI_SCREENS_PER_PAGE || 20));
    const MAX_AI_REVIEWS = Math.max(0, Number(process.env.AI_UI_REVIEW_MAX ?? 12));
    let aiReviews = 0;
    const earlierScreens = []; // a short text of each screen looked at, so the AI can spot items missing on a later tab
    const pathKey = url => { try { const u = new URL(url); return u.origin + (u.pathname.replace(/\/+$/, "") || "/"); } catch { return String(url); } };
    const auditPage = async (target = page) => {
      if (phase === "sign-in") return; // a 2FA code or password could be on screen
      if (target !== page) return; // another tab: its problems are recorded by its own watcher, not checked here
      const key = pathKey(page.url());
      if (scope.limited && key !== pathKey(scope.url)) return; // outside what the tester asked for
      const screen = `${key}#${await screenSignature(page)}`;
      if (audited.has(screen)) return;
      const seen = screensPerPage.get(key) || 0;
      if (seen >= MAX_SCREENS) return;
      audited.add(screen);
      screensPerPage.set(key, seen + 1);
      const file = item => reportIssue?.("audit", `${item.key}|${key}|${item.sig || ""}`, item); // its picture is marked with item.marks / item.markSelector
      const checks = [...(wantsType("ui") || wantsType("accessibility") ? await auditPageUi(page) : []), ...(seen === 0 && wantsType("performance") ? await auditPerformance(page) : [])];
      for (const item of checks) file(item);
      await Promise.allSettled(pendingShots); // the pictures are of this screen: take them before the test moves on
      if (!wantsType("ui")) return;

      if (aiReviews < MAX_AI_REVIEWS && process.env.AI_UI_REVIEW !== "false" && aiConfig().configured && !hooks.stopRequested?.()) {
        aiReviews++;
        try {
          hooks.onStatus?.("Looking at the screen for visible UI bugs…");
          const size = page.viewportSize() || { width: 1280, height: 720 };
          const shot = await page.screenshot({ type: "jpeg", quality: 70, fullPage: false, animations: "disabled", timeout: 8000 });
          const visibleText = await page.evaluate(() => (document.body?.innerText || "").replace(/\n{2,}/g, "\n").slice(0, 3500)).catch(() => "");
          // The screen's name, with the tab or menu item that is open (for example "Form builder (open: Logic)").
          const screenName = await page.evaluate(() => {
            const on = [...document.querySelectorAll("[aria-selected=true],[aria-current=page],[aria-current=true]")].map(e => e.innerText.trim()).filter(Boolean).slice(0, 3);
            return (document.title || location.pathname) + (on.length ? ` (open: ${on.join(", ")})` : "");
          }).catch(() => key);
          const bugs = await reviewScreenUi({
            image: shot.toString("base64"), url: page.url().split("#")[0], title: screenName, width: size.width, height: size.height,
            visibleText, already: checks.map(c => `${c.title}: ${c.details}`.slice(0, 220)), earlier: earlierScreens.slice(-5), onStatus: hooks.onStatus
          });
          earlierScreens.push({ name: screenName, text: visibleText.slice(0, 900) });
          for (const b of bugs) file({
            key: "ai-ui", sig: b.title.toLowerCase(), title: b.title, severity: b.severity, area: "UI", checkName: "AI visual check",
            details: [b.where && `Where: ${b.where}.`, b.actual, b.why && `Why it matters: ${b.why}`].filter(Boolean).join(" "), expected: b.expected, marks: b.highlight
          });
          if (bugs.length) log(`AI visual check: ${bugs.length} UI bug(s) seen on ${key}`);
          await Promise.allSettled(pendingShots);
        } catch (err) { logError(`AI visual check skipped on ${key}: ${String(err.message || err).slice(0, 160)}`); }
      }

      if (process.env.PHONE_CHECK !== "false" && !phoneChecked.has(key) && !hooks.stopRequested?.()) {
        phoneChecked.add(key);
        const size = page.viewportSize() || { width: 1280, height: 720 };
        try {
          await page.setViewportSize({ width: 390, height: 844 });
          await page.waitForTimeout(600);
          for (const item of await auditPageUi(page, { phone: true })) file(item);
          await Promise.allSettled(pendingShots);
        } catch {} finally {
          await page.setViewportSize(size).catch(() => {});
          await page.waitForTimeout(300);
        }
      }
    };

    // ---- Where must the test stay? Taken from the tester's own words. ----
    if (scenario) {
      // The second user gets a browser session of their own, opened the first time a step needs it.
      let second = null;
      const pageFor = who => {
        if (who !== "B") return Promise.resolve(page);
        second ||= (async () => {
          hooks.onStatus?.("Signing in as the second user…");
          log("Signing in as the second user.");
          const other = await browser.newContext({ ignoreHTTPSErrors: false, acceptDownloads: false });
          other.setDefaultTimeout(5000);
          await other.addInitScript(COPY_WATCH);
          const p2 = await other.newPage();
          watch(p2, target);
          phase = "sign-in";
          try {
            await p2.goto(target, { waitUntil: "domcontentloaded", timeout: navTimeout });
            await p2.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
            const totp2 = parseTotp(input.secondUser?.totpSecret);
            const { signInHooks: hooks2, inboxTab: inbox2 } = await inboxHooks(p2, { username: input.secondUser?.username, password: input.secondUser?.password, codeFrom: input.secondUser?.codeFrom, totp: totp2 });
            const result = await signIn(p2, { username: input.secondUser?.username, password: input.secondUser?.password, twoFactorCode: "", totp: totp2, history, hooks: hooks2 })
              .finally(() => inbox2?.close().catch(() => {}));
            if (!result.loggedIn) throw new Error(`The second user could not be signed in. ${result.note || ""}`);
          } finally { phase = "explore"; }
          return p2;
        })();
        return second;
      };
      const tag = `QA Test ${fileStamp().slice(5, 16).replace(/[-_]/g, "")}`;
      // A step written as a whole story ("go to X, then Y, explore every filter…") is split into clear steps
      // with expected results before anything runs, so the tester can write in their own words.
      if (scenario.steps.some(s => s.user !== "B" && looksCompound(s))) {
        const split = [];
        for (const [i, step] of scenario.steps.entries()) {
          if (step.user === "B" || !looksCompound(step)) { split.push(step); continue; }
          hooks.onStatus?.(`Turning step ${i + 1} into clear test steps…`);
          try {
            const job = await (earlySplits[i] || splitScenarioText({ text: step.action, expected: step.expected, onStatus: hooks.onStatus }).then(r => ({ r }), e => ({ e })));
            if (job.e) throw job.e;
            const { steps, note } = job.r;
            const tag = requirementOf(step.action); // a step from a requirement document keeps its "[id]" on every part
            split.push(...steps.map(s => ({ ...s, action: tag && !requirementOf(s.action) ? `[${tag}] ${s.action}` : s.action, user: step.user || "A", waitSeconds: Math.max(s.waitSeconds, 0) })));
            log(`Step ${i + 1} was written as several actions, so it was split into ${steps.length} steps:${steps.map((s, k) => `\n  ${k + 1}. ${s.action}  → expected: ${s.expected}`).join("")}${note ? `\n  (${note})` : ""}`);
            hooks.onStatus?.(`Step ${i + 1} was split into ${steps.length} steps: ${steps.map((s, k) => `${k + 1}) ${s.action}`).join(" ")}`);
          } catch (err) {
            split.push(step);
            logError(`Step ${i + 1} could not be split into smaller steps (${err.message}); it is run as written.`);
          }
        }
        scenario.steps = split;
      }
      log(`Scenario "${scenario.name || "Test scenario"}": ${scenario.steps.length} step(s), carried out in order.${allowMutations ? "" : " Data entry is OFF: steps that type or save will be blocked."}`);
      await runScenario({
        scenario, results: scenarioResults, pageFor, inventoryPage, executeAction, capture, allowMutations, history, trail, observations, hooks, log, logError,
        testDataTag: tag, setPendingStep: text => { pendingStep = text; },
        setStepText: text => { stepText = text; uploadNote = ""; }, takeUploadNote: () => { const said = uploadNote; uploadNote = ""; return said; },
        // Each screen a step reaches gets the same UI checks and AI screen review as a free exploration.
        auditPage: wantsType("ui") || wantsType("accessibility") ? auditPage : null,
        adoptPage: p => watch(p, target), // a tab opened by a click is watched for errors like the first one
        settle: typed => sleep(typed ? 300 : AFTER_CLICK_WAIT_MS),
        onStep: () => saveProgress("the scenario is still running.", true)
      });
    }

    // "Explore one page": the tester named the page, by its address or by its name in the menu.
    const onlyPage = !scenario && input.onlyPage?.value ? input.onlyPage : null;
    if (onlyPage?.by === "url") {
      const wanted = new URL(onlyPage.value, target).href;
      hooks.onStatus?.("Opening the page you asked for…");
      await page.goto(wanted, { waitUntil: "domcontentloaded", timeout: navTimeout });
      await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
      if (await showsLoginWall(page).catch(() => false)) throw new Error(`The page ${wanted} shows the sign-in form instead of the page. Check the sign-in details and the page URL.`);
      scope = { limited: true, skipNavigation: true, pageName: (await page.title().catch(() => "")) || wanted, url: page.url().split("#")[0] };
      if (pathKey(scope.url) !== pathKey(wanted)) log(`The site redirected ${wanted} to ${scope.url}; that page is tested.`);
    } else if (onlyPage) {
      hooks.onStatus?.(`Looking for the page "${onlyPage.value}"…`);
      let found = false;
      for (let round = 0; round < 5 && !found; round++) {
        const inventory = await inventoryPage(page);
        const answer = await planScope({ instructions: `Test only the page named "${onlyPage.value}". Do not test any other page.`, inventory: { ...inventory, text: inventory.text.slice(0, 3000), controls: inventory.controls.slice(0, 200) }, onStatus: hooks.onStatus });
        if (answer.onThisPage) { found = true; break; }
        if (!answer.action) break;
        await executeAction(page, { type: answer.action.type === "navigate" ? "navigate" : "click", id: answer.action.id, url: answer.action.url, label: answer.action.label }, { allowMutations: false, history, trail });
        await sleep(AFTER_CLICK_WAIT_MS);
      }
      if (!found) throw new Error(`The page "${onlyPage.value}" could not be found from the site menu. Check the name, or give the page by its URL instead.`);
      scope = { limited: true, skipNavigation: true, pageName: onlyPage.value, url: page.url().split("#")[0] };
    }
    if (onlyPage && instructions) { scope.sourceAllowed = true; log("Instructions were given with the page: the test may open another page to read the data it has to compare, then comes back."); }
    if (onlyPage) log(`Scope: only the page "${scope.pageName}" (${scope.url}). Navigation and other pages are left alone.`);

    if (instructions && !onlyPage) {
      hooks.onStatus?.("Reading your instructions…");
      const wantsOnePage = /\bonly\b|\bjust\b|not (the )?navigation|don'?t test (the )?(navigation|menu|sidebar)|this page/i.test(instructions);
      try {
        for (let round = 0; round < 5; round++) {
          const inventory = await inventoryPage(page);
          const answer = await planScope({ instructions, inventory: { ...inventory, text: inventory.text.slice(0, 3000), controls: inventory.controls.slice(0, 200) }, onStatus: hooks.onStatus });
          scope = { limited: answer.limited, skipNavigation: answer.skipNavigation, pageName: answer.pageName, url: page.url().split("#")[0] };
          if (!answer.limited || answer.onThisPage || !answer.action) break;
          log(`Going to the page you asked for: ${answer.note || answer.pageName}`);
          await executeAction(page, { type: answer.action.type === "navigate" ? "navigate" : "click", id: answer.action.id, url: answer.action.url, label: answer.action.label }, { allowMutations: false, history, trail });
          await sleep(AFTER_CLICK_WAIT_MS);
          scope.url = page.url().split("#")[0];
        }
      } catch (err) {
        // The AI could not be asked: fall back to the plain wording of the instructions and stay on the page that is open.
        logError(`Could not work out the test scope with the AI (${err.message}). ${wantsOnePage ? "Staying on the page that is open, as the instructions say 'only'." : "Testing the whole site."}`);
        scope = { limited: wantsOnePage, skipNavigation: wantsOnePage, pageName: "", url: page.url().split("#")[0] };
      }
      if (scope.limited) log(`Scope: only the page "${scope.pageName || "current page"}" (${scope.url}). Navigation and other pages are left alone.`);
    }

    // Passive security checks (headers, cookie flags, token storage), once per scan.
    if (!scenario && wantsType("security")) {
      hooks.onStatus?.("Running the automatic security checks…");
      for (const item of await auditSecurity(page, context).catch(() => [])) reportIssue?.("audit", `${item.key}|site`, item);
    }

    if (fullSweep && !scenario) {
      hooks.onStatus?.("Full sweep: opening every page and clicking every button…");
      log("Full sweep started: every page, every safe button.");
      try {
        sweep = await sweepSite(page, {
          inventoryPage, executeAction, recordPage, allowMutations, history, trail, issues,
          onStatus: hooks.onStatus, shouldStop: () => hooks.stopRequested?.(), log, logError, setPendingStep: text => { pendingStep = text; }, capture, scope, auditPage,
          reportIssue: (...args) => reportIssue?.(...args),
          onProgress: (coverage, pages) => { sweep = { coverage, pages, stats: null, stopped: "" }; return saveProgress("the full sweep is still running."); }
        });
        await saveProgress("the full sweep is finished; the AI is now checking the data.", true);
      } catch (err) {
        logError(`Full sweep stopped: ${err.message}`);
        sweep = { coverage: [], pages: [], stats: null, stopped: `The sweep stopped with an error: ${err.message}` };
      }
    }
    // Filters: set a value in every widget filter, check the data changes, and follow a number to the list behind it.
    if (!scenario && wantsType("functional") && process.env.FILTER_CHECK !== "false" && !hooks.stopRequested?.()) {
      const isDash = p => /dashboard|report|overview|analytics|insight|home/i.test(`${p.url} ${p.title}`);
      const targets = scope.limited ? [scope.url] : [...new Set([page.url().split("#")[0], ...pagesVisited.filter(isDash).map(p => p.url)])].slice(0, 3);
      for (const url of targets) {
        if (hooks.stopRequested?.()) break;
        if (pathKey(page.url()) !== pathKey(url)) await page.goto(url, { waitUntil: "domcontentloaded", timeout: navTimeout }).catch(() => {});
        await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
        hooks.onStatus?.(`Filter check on ${url}…`);
        try {
          await checkFilters(page, { log, onStatus: hooks.onStatus, shouldStop: () => hooks.stopRequested?.(), observations, reportIssue, capture, flushShots: () => Promise.allSettled(pendingShots), history, trail });
        } catch (err) {
          logError(`Filter check stopped on ${url}: ${err.message}`);
        }
      }
      await saveProgress("the filter check is finished; the AI is now checking the data.", true);
    }
    const siteMap = scope.limited ? [] : pagesVisited.map(p => ({ title: p.title, url: p.url })).slice(0, 60);
    if (scope.limited && pathKey(page.url()) !== pathKey(scope.url)) await page.goto(scope.url, { waitUntil: "domcontentloaded", timeout: navTimeout }).catch(() => {});

    // Every record the test creates carries this tag, so test data is easy to recognise and clean up afterwards.
    const testDataTag = `QA Test ${fileStamp().slice(5, 16).replace(/[-_]/g, "")}`;
    if (allowMutations && !scenario) log(`Data entry is ON. Test records will be named starting with "${testDataTag}".`);
    let steps = 0;
    let formTouched = false; // something was typed since the last picture of the form
    let failedRounds = 0; // rounds in a row where nothing the AI asked for could be done
    while (!scenario && steps < MAX_STEPS) {
      if (hooks.stopRequested?.()) break;
      hooks.onStatus?.(`${instructions ? "Following your instructions" : "Exploring the site"} (step ${steps + 1} of up to ${MAX_STEPS})…`);
      const inventory = await inventoryPage(page);
      const canonical = await recordPage(inventory);
      const plan = await planNextActions({
        inventory: { ...inventory, controls: inventory.controls.slice(0, 200) }, // the AI gets a shorter list to stay fast
        siteMap,
        scope,
        history: history.slice(-12),
        observations,
        testTypes: [...testTypes],
        instructions,
        allowMutations,
        stepsLeft: MAX_STEPS - steps,
        testDataTag,
        onStatus: hooks.onStatus
      });
      history.push({ time: now(), type: "ai_plan", label: plan.summary, result: `${plan.actions.length} proposed action(s)` });
      log(`AI: ${plan.summary}`);
      if (plan.observation) {
        const noted = { page: canonical, note: plan.observation };
        observations.push(noted);
        // Every note gets a picture of the screen the AI was reading, so a bug can show the exact screen it was seen on.
        noted.screenshot = await capture({ texts: plan.highlight });
        history.push({ time: now(), type: "ai_observation", label: canonical, result: plan.observation });
        log(`AI noted: ${plan.observation}`);
      }
      if (!plan.actions.length) break;
      let didAction = false;
      let finished = false;
      await auditPage();
      for (const action of plan.actions) {
        if (steps >= MAX_STEPS) break;
        try {
          const what = String(action.label || action.value || action.url || "").replace(/\s+/g, " ").trim().slice(0, 120);
          pendingStep = action.type === "click" ? `Click "${what}".`
            : action.type === "search" ? `Search for "${String(action.value || "").slice(0, 120)}".`
            : action.type === "navigate" ? `Go to ${action.url}` : "";
          // The tester limited the test to one page: the AI may not wander off through the menu or the address bar.
          if (scope.limited) {
            if (scope.sourceAllowed) { /* comparing needs the source page: reading it is allowed */ }
            else if (action.type === "click" && inventory.controls.find(c => c.id === action.id)?.nav) throw new Error("Outside the requested scope: this is a site navigation control and the tester asked to test only this page. Choose a control in the page itself.");
            if (!scope.sourceAllowed && action.type === "navigate" && pathKey(action.url) !== pathKey(scope.url)) throw new Error(`Outside the requested scope: only ${scope.url} is to be tested. Navigate only to that address (other parameters are allowed).`);
          }
          // A form that was just filled in: keep a picture of it before the click that saves it. It is the "expected" side of a data-entry bug.
          if (action.type === "click" && formTouched) {
            const shot = await capture();
            if (shot) observations.push({ page: page.url().split("#")[0], note: `Form as it was filled in, just before clicking "${what}".`, screenshot: shot, auto: true });
            formTouched = false;
          }
          const keepGoing = await executeAction(page, action, { allowMutations, history, trail }).finally(() => { pendingStep = ""; });
          if (["fill", "select"].includes(action.type)) formTouched = true;
          steps++;
          if (!keepGoing) { finished = true; break; }
          didAction = true;
          log(`Step ${steps}: ${trail[trail.length - 1] || action.type}`);
          await sleep(["fill", "select"].includes(action.type) ? 300 : AFTER_CLICK_WAIT_MS); // typing needs no pause, clicks do
        } catch (err) {
          const reason = err.message.replace(/\u001b\[\d+m/g, "").replace(/\s+/g, " ").slice(0, 300);
          history.push({ time: now(), type: "action_blocked_or_failed", label: `${action.type}: ${action.label || action.id || ""}`, result: reason });
          logError(`Step ${steps + 1} (${action.type} "${action.label || action.id || ""}") did not run: ${reason}`);
          steps++;
          break; // the page is not what the AI expected: let it look again before doing anything else
        }
      }
      if (finished) break;
      failedRounds = didAction ? 0 : failedRounds + 1;
      if (failedRounds >= 4) { logError("Stopping: 4 attempts in a row could not be carried out."); break; }
    }

    await Promise.allSettled(pendingShots);
    // Stopped by the tester: skip the AI analysis and write the report from what was found so far.
    if (hooks.stopRequested?.() && !scenario) throw new Error("You stopped the test before it finished. The report holds what was found up to that point.");
    report = buildReport({ trace: "trace.zip", analysis: { summary: "Analysis pending.", findings: [] } });
    hooks.onStatus?.("Analysing the results…");
    report.analysis = scenario ? scenarioAnalysis(scenario, scenarioResults) : await analyzeRun({ report, instructions, testTypes: [...testTypes], onStatus: hooks.onStatus });
    if (!scenario && Array.isArray(report.analysis?.findings)) {
      const kindOf = f => ({ ui: "ui", usability: "ui", security: "security", accessibility: "accessibility", performance: "performance" })[String(f.category || "").toLowerCase()] || "functional";
      report.analysis.findings = report.analysis.findings.filter(f => wantsType(kindOf(f)));
    }
    if (report.analysis.instruction) {
      const v = report.analysis.instruction;
      (v.status === "failed" ? logError : log)(`Your instructions: ${v.status.toUpperCase()}. ${v.details}`);
    }
  } catch (err) {
    if (/Target page, context or browser has been closed|Browser has been closed|browser has disconnected/i.test(err.message)) {
      err.message = "The test browser window was closed while the test was running, so the test stopped there. To end a run early, press \"Stop and get the report\" on the QA Agent page instead: the steps done so far are then reported properly.";
    }
    logError(`Scan stopped early: ${err.message}`);
    // Steps that never got their turn are listed as NOT RUN, so the report shows the whole scenario.
    if (scenario) for (const [i, s] of scenario.steps.entries()) {
      if (!scenarioResults.some(r => r.n === i + 1)) scenarioResults.push({ n: i + 1, user: s.user, action: s.action, expected: s.expected || "", waitSeconds: s.waitSeconds || 0, status: "not-run", actual: `Not run: ${err.message}`, did: [], screenshot: "", page: "", time: now() });
    }
    const partial = scenario ? scenarioAnalysis(scenario, scenarioResults) : { findings: [] };
    report = buildReport({ analysis: { summary: `Scan stopped: ${err.message}${scenario ? ` ${partial.summary}` : ""}`, findings: partial.findings, dataChecks: [], instruction: null }, runnerError: err.message });
  } finally {
    if (context && tracing) {
      await context.tracing.stop({ path: path.join(outDir, "trace.zip") }).catch(() => {});
    }
    await browser.close().catch(() => {});
  }
  const artifacts = await writeReport(report, runId);
  let excel = null;
  let issueCount = 0;
  try {
    const sheet = await writeIssueSheet(report, outDir, files.excel);
    excel = `/reports/${runId}/${path.basename(sheet.file)}`;
    issueCount = sheet.count;
    log(`Excel bug sheet (${issueCount} bug(s), with screenshots) written to ${sheet.file}`);
  } catch (err) {
    logError(`Could not write the Excel issue sheet: ${err.message}`);
  }
  let word = null;
  try {
    const doc = await writeBugReport(report, outDir, files.word);
    word = `/reports/${runId}/${path.basename(doc.file)}`;
    log(`Word bug report (${doc.count} bug(s), with screenshots) written to ${doc.file}`);
  } catch (err) {
    logError(`Could not write the Word bug report: ${err.message}`);
  }
  log(`Scan ${runId} finished. Reports are in ${outDir}`);
  return {
    runId,
    target,
    startedAt,
    finishedAt: report.finishedAt,
    auth: report.auth,
    runnerError: report.runnerError || null,
    pagesVisited: report.pagesVisited.length,
    actions: report.history.length,
    analysis: report.analysis,
    // Includes the generated password so the page can show it once; the server strips it before saving anything to disk.
    registration: registration ? {
      email: registration.email, inbox: registration.inbox, status: registration.status, note: registration.note, profile: registration.profile,
      password: registration.status === "registered" && registration.generatedPassword ? registration.password : undefined
    } : null,
    sweep: report.sweep ? { stats: report.sweep.stats, stopped: report.sweep.stopped } : null,
    scenario: report.scenario ? { name: report.scenario.name, total: report.scenario.total, steps: report.scenario.steps.map(s => ({ n: s.n, user: s.user, action: s.action, expected: s.expected, status: s.status, actual: s.actual })), requirements: report.scenario.requirements, source: report.scenario.source } : null,
    issueCount,
    // The same bugs as in the Excel sheet, for the list on the page.
    bugs: (() => {
      try {
        const cut = (text, max) => String(text || "").slice(0, max);
        return collectIssues(report).slice(0, 300).map(b => ({
          id: b.id, module: b.module, pageName: b.pageName, title: cut(b.title, 200), severity: b.severity, side: b.side || "", sideWhy: cut(b.sideWhy, 500), type: b.type, page: cut(b.page, 500),
          steps: cut(b.steps, 3000), expected: cut(b.expected, 1000), actual: cut(b.actual, 2000), recommendation: cut(b.recommendation, 1000),
          screenshot: b.screenshot ? `/reports/${runId}/${path.basename(String(b.screenshot))}` : null
        }));
      } catch { return []; }
    })(),
    artifacts: {
      html: `/reports/${runId}/report.html`,
      json: `/reports/${runId}/report.json`,
      excel,
      word,
      trace: tracing ? `/reports/${runId}/trace.zip` : null,
      directory: artifacts.directory
    }
  };
}
