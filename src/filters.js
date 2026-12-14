// Filter check, done by the code itself and not left to the AI:
// for every widget filter on the page, open it, choose a value, apply it, and check the widget's data changed;
// then click a number in the filtered widget that leads somewhere and check the list it opens shows the same number.
import { snapshot, closeOverlays } from "./sweep.js";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const tidy = (text, max = 120) => String(text || "").replace(/\s+/g, " ").trim().slice(0, max);
const MAX_WIDGETS = Math.max(1, Number(process.env.FILTER_MAX_WIDGETS || 15) || 15);
const DIALOG = '[role="dialog"],[role="alertdialog"],[aria-modal="true"],dialog[open],[class*="drawer" i][class*="open" i]';
const FIELD = 'select,[role="combobox"],[aria-haspopup="listbox"],.ant-select-selector,[class*="select__control"],[class*="MuiSelect-select"]';
const OPTION = '[role="option"],[role="listbox"] li,[role="menuitemradio"],[role="menuitemcheckbox"],[class*="select__option"],.ant-select-item-option,[class*="MuiMenuItem"]';
const NOT_A_VALUE = /^(all|any|none|select|choose|please|--+|-)\b/i;
const APPLY = /^(apply( filters?)?|search|filter|submit|done|ok|show( results)?|update|go|save|view)$/i;

/** Numbers written on a piece of text, without percentages: "29,780 90%" -> [29780]. */
function numbersIn(text) {
  return [...String(text || "").matchAll(/(?<![\d.])(\d{1,3}(?:,\d{2,3})+|\d+)(?:\.\d+)?(?!\s*%)(?![\d,])/g)].map(m => Number(m[1].replace(/,/g, "")));
}

/** How many records a list page says it holds: "Showing 1-10 of 1,234", "Total: 56", "56 leads", or the rows when there is no paging. */
async function countOnScreen(page) {
  return await page.evaluate(() => {
    const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
    const dialogs = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"],dialog[open]')].filter(vis);
    const root = dialogs[dialogs.length - 1] || document.body;
    const text = (root.innerText || "").replace(/\s+/g, " ");
    const n = s => Number(String(s).replace(/,/g, ""));
    const patterns = [
      [/\bof\s+([\d,]+)\s*(?:results?|records?|entries|items?|leads?|rows?|applications?|students?)?\b/i, "paging text"],
      [/\btotal(?:\s+\w+){0,2}\s*[:\-]?\s*([\d,]+)/i, "total counter"],
      [/\b([\d,]+)\s+(?:results?|records?|entries|leads?|applications?|students?|items?)\b/i, "count text"]
    ];
    for (const [re, how] of patterns) { const m = text.match(re); if (m) return { count: n(m[1]), how, said: m[0].slice(0, 80) }; }
    const rows = [...root.querySelectorAll('tbody tr,[role="row"]')].filter(vis).filter(r => !r.querySelector("th") && (r.innerText || "").trim());
    if (rows.length && !/next|previous|page \d/i.test(text)) return { count: rows.length, how: "rows listed", said: `${rows.length} rows` };
    return null;
  }).catch(() => null);
}

/** The filter buttons of the widgets on this page, each with the widget's heading. Marks them with data-qa-fopen. */
async function findOpeners(page) {
  return await page.evaluate(() => {
    const vis = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
    for (const old of document.querySelectorAll("[data-qa-fopen],[data-qa-card]")) { old.removeAttribute("data-qa-fopen"); old.removeAttribute("data-qa-card"); }
    const out = [];
    const buttons = [...document.querySelectorAll('button,[role="button"],a[href]')].filter(vis).filter(b => !b.closest('nav,aside,header,[role="navigation"],[role="dialog"]'));
    for (const b of buttons) {
      const said = [b.innerText, b.getAttribute("aria-label"), b.getAttribute("title"), b.getAttribute("data-tooltip"), String(b.querySelector("svg")?.getAttribute("class") || ""), String(b.querySelector("svg")?.getAttribute("data-testid") || "")].join(" ");
      const iconOnly = !(b.innerText || "").trim();
      if (!/filter|funnel|tune|sliders|lines-?3|bars-?filter|sort/i.test(said) && !iconOnly) continue;
      if (/download|export|refresh|reload|close|delete|remove|edit|more|menu|setting/i.test(said)) continue;
      // The widget around it: the nearest box that has a heading.
      let card = b.parentElement;
      while (card && card !== document.body) {
        const r = card.getBoundingClientRect();
        const heading = card.querySelector('h1,h2,h3,h4,h5,h6,[class*="title" i],[class*="header" i] > *');
        if (r.height >= 120 && r.width >= 200 && heading && (heading.innerText || "").trim()) break;
        card = card.parentElement;
      }
      if (!card || card === document.body) continue;
      const heading = (card.querySelector('h1,h2,h3,h4,h5,h6,[class*="title" i]')?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 80);
      const i = out.length;
      b.setAttribute("data-qa-fopen", String(i));
      card.setAttribute("data-qa-card", String(i));
      out.push({ i, heading });
    }
    return out;
  }).catch(() => []);
}

/** The widget box with this heading (found again after the page re-drew it). */
async function cardText(page, heading) {
  return await page.evaluate(heading => {
    const norm = t => String(t || "").replace(/\s+/g, " ").trim();
    const title = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6,[class*="title" i]')].find(h => norm(h.innerText) === heading && !h.closest('[role="dialog"],[aria-modal="true"]'));
    let card = title?.parentElement;
    while (card && card !== document.body) {
      const r = card.getBoundingClientRect();
      if (r.height >= 120 && r.width >= 200) break;
      card = card.parentElement;
    }
    if (!card || card === document.body) return null;
    for (const old of document.querySelectorAll("[data-qa-now]")) old.removeAttribute("data-qa-now");
    card.setAttribute("data-qa-now", "1");
    return norm(card.innerText).slice(0, 4000);
  }, heading).catch(() => null);
}

/** In the open filter dialog: set the first field that has choices to a value different from the current one. */
async function setOneField(page, skip = 0) {
  const dialog = page.locator(DIALOG).last();
  const fields = dialog.locator(FIELD);
  const total = Math.min(await fields.count().catch(() => 0), 8);
  for (let f = 0; f < total; f++) {
    const field = fields.nth(f);
    if (!await field.isVisible().catch(() => false)) continue;
    const name = tidy(await field.evaluate(el => {
      const box = el.closest('label,[class*="form-group" i],[class*="field" i],[class*="item" i]') || el.parentElement;
      return el.getAttribute("aria-label") || el.labels?.[0]?.innerText || box?.querySelector("label,[class*='label' i]")?.innerText || el.getAttribute("placeholder") || el.getAttribute("name") || "";
    }).catch(() => ""), 50) || `field ${f + 1}`;
    if (await field.evaluate(el => el.tagName === "SELECT").catch(() => false)) {
      const options = await field.evaluate(el => [...el.options].map((o, index) => ({ index, label: o.label.trim(), value: o.value, off: o.disabled, on: o.selected })));
      const real = options.filter(o => !o.off && !o.on && o.label && o.value !== "" && !/^(all|any|none|select|choose|please|--+|-)\b/i.test(o.label));
      const pick = real[skip] || real[0];
      if (!pick) continue;
      await field.selectOption({ index: pick.index }, { timeout: 4000 }).catch(() => {});
      return { field: name, value: pick.label };
    }
    await field.click({ timeout: 4000 }).catch(() => {});
    await sleep(600);
    const options = [];
    for (const item of await page.locator(OPTION).all()) {
      if (options.length >= 40) break;
      if (!await item.isVisible().catch(() => false)) continue;
      const text = tidy(await item.innerText().catch(() => ""), 60);
      const chosen = (await item.getAttribute("aria-selected").catch(() => null)) === "true";
      if (text && !chosen && !NOT_A_VALUE.test(text) && !/^(no (options|results|data)|loading)/i.test(text)) options.push({ item, text });
    }
    const pick = options[skip] || options[0];
    if (!pick) { await page.keyboard.press("Escape").catch(() => {}); await sleep(300); continue; }
    await pick.item.click({ timeout: 4000 }).catch(() => {});
    await sleep(400);
    // A list that allows several choices stays open: close it, but not the filter dialog.
    if (await page.locator(OPTION).first().isVisible().catch(() => false)) { await field.click({ timeout: 2000 }).catch(() => {}); await sleep(300); }
    return { field: name, value: pick.text };
  }
  return null;
}

/** Press the dialog's Apply button; when there is none the choice applies by itself and the dialog is closed. */
async function applyDialog(page, base) {
  const dialog = page.locator(DIALOG).last();
  const buttons = dialog.locator('button,[role="button"]');
  const n = Math.min(await buttons.count().catch(() => 0), 30);
  for (let i = n - 1; i >= 0; i--) {
    const b = buttons.nth(i);
    const said = tidy(await b.innerText().catch(() => ""), 40);
    if (APPLY.test(said) && await b.isVisible().catch(() => false) && await b.isEnabled().catch(() => false)) {
      await b.click({ timeout: 4000 }).catch(() => {});
      await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
      await sleep(900);
      if ((await snapshot(page))?.dialogs > base.dialogs) await closeOverlays(page, base);
      return said;
    }
  }
  await closeOverlays(page, base);
  await page.waitForLoadState("networkidle", { timeout: 6000 }).catch(() => {});
  await sleep(700);
  return "";
}

/** Clickable numbers inside the widget (a count, a row, a card), marked with data-qa-drill. */
async function findResults(page) {
  return await page.evaluate(() => {
    const vis = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
    const card = document.querySelector("[data-qa-now]");
    if (!card) return [];
    for (const old of document.querySelectorAll("[data-qa-drill]")) old.removeAttribute("data-qa-drill");
    const out = [];
    for (const el of card.querySelectorAll("*")) {
      if (out.length >= 6) break;
      const text = (el.innerText || "").replace(/\s+/g, " ").trim();
      if (!text || text.length > 90 || !/\d/.test(text) || !vis(el)) continue;
      if (/view (more|less)|export|download|filter|^page\b|next|previous/i.test(text)) continue;
      const clickable = el.matches('a[href],button,[role="link"],[role="button"],[role="row"],tr[onclick]') || getComputedStyle(el).cursor === "pointer";
      if (!clickable) continue;
      if (el.parentElement && getComputedStyle(el.parentElement).cursor === "pointer" && !el.matches("a[href],button")) continue; // the outer clickable box is used
      if ([...out].some(o => o.el.contains(el) || el.contains(o.el))) continue;
      out.push({ el, text });
    }
    return out.map((o, i) => { o.el.setAttribute("data-qa-drill", String(i)); return { i, text: o.text.slice(0, 90) }; });
  }).catch(() => []);
}

/**
 * Runs the filter check on the page that is open now.
 * ctx: { log, onStatus, shouldStop, observations, reportIssue, capture, flushShots, history, trail }
 * @returns {{ widgets: number, applied: number, noEffect: number, followed: number, mismatches: number }}
 */
export async function checkFilters(page, ctx) {
  const { log, onStatus, shouldStop, observations, reportIssue, capture, flushShots, history } = ctx;
  const startUrl = page.url().split("#")[0];
  const back = async () => {
    await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
    await sleep(800);
  };
  const note = async (text, marks = {}) => {
    const shot = capture ? await capture(marks).catch(() => "") : "";
    observations.push({ page: page.url().split("#")[0], note: text, screenshot: shot, filterCheck: true });
    history.push({ time: new Date().toISOString(), type: "filter_check", label: tidy(text, 80), result: text.slice(0, 300) });
    log(`Filter check: ${text}`);
  };
  const stats = { widgets: 0, applied: 0, noEffect: 0, followed: 0, mismatches: 0 };
  const openers = (await findOpeners(page)).slice(0, MAX_WIDGETS);
  if (!openers.length) { log("Filter check: no widget filters found on this page."); return stats; }
  log(`Filter check: ${openers.length} filter button(s) found on ${startUrl}.`);

  for (const opener of openers) {
    if (shouldStop?.()) break;
    // Start every widget from a clean page, so one widget's filter does not affect the next.
    if (opener.i > 0) { await back(); await findOpeners(page); }
    const base = await snapshot(page);
    const button = page.locator(`[data-qa-fopen="${opener.i}"]`).first();
    if (!await button.isVisible().catch(() => false)) continue;
    await button.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    const before = await cardText(page, opener.heading);
    await button.click({ timeout: 5000 }).catch(() => {});
    await sleep(800);
    const opened = await snapshot(page);
    if (!opened || opened.dialogs <= base.dialogs || !/filter/i.test(`${opened.dialogTitle} ${await page.locator(DIALOG).last().innerText().catch(() => "")}`.slice(0, 400))) {
      if (opened && (opened.dialogs > base.dialogs || opened.menus > base.menus)) await closeOverlays(page, base);
      continue; // not a filter
    }
    stats.widgets++;
    const title = opened.dialogTitle || `${opener.heading} filters`;
    onStatus?.(`Filter check: ${title}…`);

    // Choose a value and apply. When the data does not move, try a second value before calling it a bug.
    let chosen = null, after = before, applyWord = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) {
        await button.click({ timeout: 5000 }).catch(() => {});
        await sleep(800);
        if ((await snapshot(page))?.dialogs <= base.dialogs) break;
      }
      chosen = await setOneField(page, attempt);
      if (!chosen) break;
      applyWord = await applyDialog(page, base);
      after = await cardText(page, opener.heading);
      if (after !== before) break;
    }
    if (!chosen) {
      await closeOverlays(page, base);
      await note(`"${title}": the filter opened but has no list the test could choose from (date pickers and free-text fields are not set automatically). Check this filter by hand.`);
      continue;
    }
    const said = `${chosen.field} = ${chosen.value}`;
    const totalsBefore = numbersIn(before).slice(0, 6).join(", ");
    const totalsAfter = numbersIn(after).slice(0, 6).join(", ");
    if (!after || after === before) {
      stats.noEffect++;
      reportIssue?.("audit", `filter-no-effect|${title}`, {
        title: `Filter "${title}" did not change the data (${said})`, area: "Functional", severity: "Medium",
        details: `On ${startUrl} the filter of the "${opener.heading}" widget was opened, "${said}" was chosen${applyWord ? ` and "${applyWord}" was clicked` : ""}, and a second value was also tried. The widget still shows exactly the same data (numbers: ${totalsBefore || "none"}). Either the filter is not applied, or every value gives the same result: check by hand.`,
        expected: "After a filter value is applied, the widget shows only the matching data and its numbers change.",
        howToSee: `Open the filter of "${opener.heading}", choose ${chosen.value}, apply, and compare the numbers.`,
        markSelector: "[data-qa-now]"
      });
      await flushShots?.();
      continue;
    }
    stats.applied++;
    await note(`FILTER APPLIED "${title}": ${said}. Widget "${opener.heading}" numbers before: ${totalsBefore || "none"}; after: ${totalsAfter || "none"}.`, { selectors: ["[data-qa-now]"], label: `Filter applied: ${said}` });

    // Follow a number in the filtered widget, when it leads somewhere.
    await cardText(page, opener.heading);
    const results = await findResults(page);
    for (const result of results.slice(0, 3)) {
      if (shouldStop?.()) break;
      const expected = numbersIn(result.text);
      if (!expected.length) continue;
      const clickedNumber = Math.max(...expected);
      const target = page.locator(`[data-qa-drill="${result.i}"]`).first();
      if (!await target.isVisible().catch(() => false)) continue;
      const here = await snapshot(page);
      const popup = page.context().waitForEvent("page", { timeout: 3500 }).catch(() => null);
      await target.click({ timeout: 5000 }).catch(() => {});
      await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
      await sleep(1200);
      const tab = await popup;
      const view = tab || page;
      if (tab) await tab.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
      const now = await snapshot(view);
      const moved = tab || (now && (now.url.split("#")[0] !== here.url.split("#")[0] || now.dialogs > here.dialogs));
      if (!moved) continue; // this number does not lead anywhere: try the next one
      stats.followed++;
      const found = await countOnScreen(view);
      const where = tab ? `a new tab (${now?.url || ""})` : now.url.split("#")[0] !== here.url.split("#")[0] ? now.url : `a dialog "${now.dialogTitle}"`;
      const carried = new RegExp(chosen.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(`${decodeURIComponent(now?.url || "")} ${await view.locator("body").innerText().catch(() => "")}`.slice(0, 20000));
      if (!found) {
        await note(`FOLLOWED "${result.text}" in "${opener.heading}" with ${said}: it opened ${where}, but the test could not read a record count there (no "of N", total or row count). Compare by hand: expected ${clickedNumber}.`);
      } else if (found.count === clickedNumber) {
        await note(`MATCH: ${said}, "${opener.heading}" shows ${clickedNumber} for "${result.text}"; the list it opens (${where}) shows ${found.count} (${found.said}).${carried ? "" : ` The filter value "${chosen.value}" is not visible on the opened page.`}`, { texts: [found.said], label: `MATCH ${clickedNumber} = ${found.count}` });
      } else {
        stats.mismatches++;
        reportIssue?.("audit", `drill-mismatch|${title}|${result.text}`, {
          title: `"${opener.heading}" shows ${clickedNumber} but the list it opens shows ${found.count} (${said})`, area: "Functional", severity: "High",
          details: `With the filter ${said} applied on ${startUrl}, the widget "${opener.heading}" shows "${result.text}". Clicking it opened ${where}, which shows ${found.count} records (${found.how}: "${found.said}").${carried ? "" : ` The filter value "${chosen.value}" is not visible on the opened page, so the filter was probably not carried over.`}`,
          expected: `The opened list shows the same ${clickedNumber} records, with the same filter applied.`,
          howToSee: `Apply ${said} in the filter of "${opener.heading}", click "${result.text}", and read the count on the page that opens.`,
          marks: [found.said]
        });
        await flushShots?.();
        observations.push({ page: now?.url || startUrl, note: `MISMATCH: ${said}, "${opener.heading}" shows ${clickedNumber} for "${result.text}", the opened list shows ${found.count}.`, filterCheck: true });
      }
      if (tab) await tab.close().catch(() => {});
      break; // one number per widget: going back resets the filter
    }
  }
  if (page.url().split("#")[0] !== startUrl) await back();
  log(`Filter check finished: ${stats.widgets} filter(s) opened, ${stats.applied} applied and changed the data, ${stats.noEffect} changed nothing, ${stats.followed} result(s) followed, ${stats.mismatches} mismatch(es).`);
  return stats;
}
