import { stamp } from "./time.js";
import { validateTarget } from "./safety.js";

// Links to other websites (or other sub-addresses of this one) are not opened by the sweep, but checked:
// does the address answer with a working page? Only reads the page, like a person opening the link.
const MAX_LINK_CHECKS = 80;
async function checkLink(page, url, cache) {
  if (cache.has(url)) return cache.get(url);
  if (cache.size >= MAX_LINK_CHECKS) return { skipped: true };
  let result;
  try {
    await validateTarget(url);
    const res = await page.request.get(url, { timeout: 15000, maxRedirects: 8, failOnStatusCode: false });
    result = { status: res.status() };
  } catch (err) { result = { error: String(err.message || err).split("\n")[0].slice(0, 140) }; }
  cache.set(url, result);
  return result;
}
// 401/403/429/999 mostly mean the other site refuses automatic checks, not that the link is broken.
const brokenLink = r => (r.status && (r.status === 404 || r.status === 410 || r.status >= 500)) || (r.error && /ENOTFOUND|ECONNREFUSED|EAI_AGAIN|CERT|SSL|ERR_NAME|getaddrinfo/i.test(r.error));
const linkMeaning = r => r.error ? "the website could not be reached (the address does not exist or the server is down)"
  : r.status === 404 || r.status === 410 ? `that page does not exist (error ${r.status}, "page not found")` : `the server of that page failed (error ${r.status})`;

// Full sweep: visit every page that can be reached and click every safe control on it once,
// recording what each click did. No AI is involved here, so it works even when the AI is slow or out of quota.

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const num = (name, fallback, min, max) => Math.max(min, Math.min(max, Number(process.env[name] || fallback) || fallback));

const MAX_PAGES = num("SWEEP_MAX_PAGES", 500, 1, 5000);
const MAX_CLICKS = num("SWEEP_MAX_CLICKS", 5000, 1, 50000);
const MAX_PER_PAGE = num("SWEEP_MAX_PER_PAGE", 400, 1, 5000);
const MAX_MINUTES = num("SWEEP_MAX_MINUTES", 240, 1, 1440);

// Never clicked, whatever the settings.
const NEVER = /\b(log\s?out|sign\s?out|delete|remove|destroy|purchase|buy now|pay now|checkout|transfer|refund|terminate|deactivate account|reset password)\b/i;
// Buttons that act at once and change data. Clicked only when state-changing actions are allowed for the scan.
const CHANGES_DATA = /\b(check[\s-]?in|check[\s-]?out|clock[\s-]?(in|out)|punch|save|submit|send|resend|confirm|approve|reject|assign|unassign|archive|restore|convert|duplicate|clone|sync|publish(?!\s*(?:&|and|\/)\s*(?:embed|share))|invite|activate|deactivate|enable|disable|mark (as|all)|apply|import now|upload|run now|start|stop|pause|resume|pay|book now)\b/i;

const pageKey = url => { try { const u = new URL(url); return u.origin + (u.pathname.replace(/\/+$/, "") || "/"); } catch { return String(url); } };
const pathOf = url => { try { const u = new URL(url); return u.pathname + u.search; } catch { return String(url); } };
const tidy = (text, max = 80) => String(text || "").replace(/\s+/g, " ").trim().slice(0, max);

/** What the page looks like right now, to tell what a click changed. */
export async function snapshot(page) {
  return await page.evaluate(() => {
    const vis = el => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
    };
    const dialogs = [...document.querySelectorAll('[role="dialog"],[role="alertdialog"],[aria-modal="true"],dialog[open]')].filter(vis);
    const menus = [...document.querySelectorAll('[role="menu"],[role="listbox"]')].filter(vis);
    const text = document.body?.innerText || "";
    let h = 0;
    for (let i = 0; i < Math.min(text.length, 30000); i++) h = (h * 31 + text.charCodeAt(i)) | 0;
    const top = dialogs[dialogs.length - 1];
    const title = top ? (top.querySelector('h1,h2,h3,h4,[class*="title" i]')?.innerText || top.getAttribute("aria-label") || "") : "";
    const expanded = document.querySelectorAll('[aria-expanded="true"]').length;
    const selected = [...document.querySelectorAll('[aria-selected="true"],[aria-current],[aria-pressed="true"],[data-active="true"]')].map(e => (e.innerText || "").slice(0, 20)).join("|");
    return {
      url: location.href,
      hash: `${h}:${text.length}:${expanded}:${selected}`,
      dialogs: dialogs.length,
      dialogTitle: String(title).replace(/\s+/g, " ").trim().slice(0, 80),
      menus: menus.length,
      loginForm: Boolean([...document.querySelectorAll('input[type="password"]')].find(vis))
    };
  }).catch(() => null);
}

/** Close whatever the click opened (dialog, drawer, dropdown). Returns false when it would not close. */
export async function closeOverlays(page, base) {
  const closed = async () => {
    const s = await snapshot(page);
    return s && s.dialogs <= base.dialogs && s.menus <= base.menus;
  };
  for (let i = 0; i < 2; i++) {
    await page.keyboard.press("Escape").catch(() => {});
    await sleep(350);
    if (await closed()) return true;
  }
  // The safe way out of the box, chosen by what its buttons say; see safeDismissButton. A box that asks "Leave without
  // saving?" is closed with "Keep editing": the sweep never presses "Discard and leave", "Yes" or "Confirm".
  for (let i = 0; i < 2; i++) {
    const found = await markSafeDismissButton(page);
    if (!found) break;
    await page.locator('[data-qa-dismiss="1"]').first().click({ timeout: 2500 }).catch(() => {});
    await page.evaluate(() => document.querySelector('[data-qa-dismiss="1"]')?.removeAttribute("data-qa-dismiss")).catch(() => {});
    await sleep(450);
    if (await closed()) return true;
  }
  return false;
}

/**
 * Marks (data-qa-dismiss) the button that closes the top dialog WITHOUT changing anything, or returns false when there is none.
 * Ranked: a button named Close / Cancel / No / Not now / Keep editing / Stay / Go back…, then a close icon (aria-label or title
 * with "close", or a nameless icon button in the dialog's top corner). Buttons that discard, leave, delete, confirm or
 * save are never chosen.
 */
export async function markSafeDismissButton(page) {
  return await page.evaluate(() => {
    const vis = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
    const dialogs = [...document.querySelectorAll('[role="dialog"],[role="alertdialog"],[aria-modal="true"],dialog[open]')].filter(vis);
    for (const old of document.querySelectorAll("[data-qa-dismiss]")) old.removeAttribute("data-qa-dismiss");
    const dlg = dialogs[dialogs.length - 1];
    if (!dlg) return false;
    const name = b => (b.getAttribute("aria-label") || b.getAttribute("title") || b.innerText || b.value || "").replace(/\s+/g, " ").trim();
    const SAFE = /^(close|cancel|no|no,? (keep|stay|go back|cancel).*|not now|dismiss|back|go back|keep( editing| it| working)?|keep (the )?(changes|draft)|stay( here| on (this )?page)?|continue( editing)?|keep working|return( to .*)?|never ?mind|maybe later|later|skip|got it|ok|okay|×|✕|x)$/i;
    const UNSAFE = /\b(discard|leave|delete|remove|confirm|save|submit|send|publish|exit|log ?out|sign ?out|yes|proceed|overwrite|replace|reset)\b/i;
    const buttons = [...dlg.querySelectorAll('button,[role="button"],a[href],input[type="button"]')].filter(vis);
    const rect = dlg.getBoundingClientRect();
    const scored = buttons.map(b => {
      const n = name(b), r = b.getBoundingClientRect();
      let score = 0;
      if (SAFE.test(n)) score = 100;
      else if (/close|dismiss/i.test(`${b.getAttribute("aria-label") || ""} ${b.getAttribute("title") || ""} ${b.className || ""}`) && !UNSAFE.test(n)) score = 80;
      else if (!n && (b.querySelector("svg,i,img") || b.className) && r.right >= rect.right - 80 && r.top <= rect.top + 80) score = 60; // an icon-only X in the corner
      else if (/^(keep|stay|cancel|close|continue editing|go back)\b/i.test(n) && !UNSAFE.test(n)) score = 40;
      return { b, score, n };
    }).filter(x => x.score > 0).sort((a, c) => c.score - a.score);
    if (!scored.length) return false;
    scored[0].b.setAttribute("data-qa-dismiss", "1");
    return true;
  }).catch(() => false);
}

/**
 * @returns {{ coverage: object[], pages: object[], stats: object, stopped: string }}
 */
export async function sweepSite(page, ctx) {
  const { capture, inventoryPage, executeAction, recordPage, allowMutations, history, trail, issues, onStatus, log, logError, setPendingStep, onProgress, scope = {}, auditPage, reportIssue } = ctx;
  const linkChecks = new Map();
  const onePage = Boolean(scope.limited); // the tester asked for one page only: no other pages, no menu
  const origin = new URL(page.url()).origin;
  const startUrl = page.url();
  const deadline = Date.now() + MAX_MINUTES * 60 * 1000;
  const coverage = [];
  const tested = new Set();
  const queued = new Set([pageKey(startUrl)]);
  const queue = [startUrl];
  const pages = [];
  let clicks = 0;
  let stopped = "";

  const add = (pageUrl, control, kind, status, result, screenshot = "") => {
    coverage.push({ screenshot: screenshot || undefined, page: pathOf(pageUrl), control: control || "(icon button, no label)", kind, status, result, time: stamp() });
  };
  const enqueue = url => {
    const key = pageKey(url);
    if (onePage || queued.has(key) || !key.startsWith(origin)) return false;
    if (/log\s?out|sign\s?out/i.test(url)) return false;
    queued.add(key);
    queue.push(url);
    return true;
  };
  const open = async url => {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: Number(process.env.NAVIGATION_TIMEOUT_MS || 20000) });
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    await sleep(600);
    trail.length = 0;
    trail.push(`Go to ${url}`);
  };

  while (queue.length && !stopped) {
    if (ctx.shouldStop?.()) { stopped = "Stopped by you."; break; }
    if (pages.length >= MAX_PAGES) { stopped = `Page limit reached (${MAX_PAGES} pages). ${queue.length} more page(s) were found but not tested.`; break; }
    const pageUrl = queue.shift();
    try {
      // The first page is already open after sign-in; loading it again could lose state for no gain.
      if (pages.length || pageKey(page.url()) !== pageKey(pageUrl)) await open(pageUrl);
      else { trail.length = 0; trail.push(`Go to ${pageUrl}`); }
    } catch (err) {
      add(pageUrl, "(page)", "page", "failed", `Page did not load: ${tidy(err.message, 160)}`);
      logError(`Sweep: ${pathOf(pageUrl)} did not load: ${tidy(err.message, 160)}`);
      continue;
    }
    let state = await snapshot(page);
    if (state?.loginForm && pages.length) { stopped = "The site went back to the sign-in page, so the session was lost."; break; }
    const realUrl = page.url();
    if (pageKey(realUrl) !== pageKey(pageUrl) && pages.some(p => pageKey(p.url) === pageKey(realUrl))) {
      add(pageUrl, "(page)", "page", "worked", `Redirects to ${pathOf(realUrl)}, which is already tested.`);
      continue;
    }
    const entry = { url: realUrl, clicked: 0, skipped: 0, failed: 0, noChange: 0 };
    pages.push(entry);
    log(`Sweep: page ${pages.length} ${pathOf(realUrl)} (${queue.length} more found so far)`);
    let onPage = 0;
    let unlabelled = 0;
    let dialogTries = 0;

    for (;;) {
      if (ctx.shouldStop?.()) { stopped = "Stopped by you."; break; }
      if (Date.now() > deadline) { stopped = `Time limit reached (${MAX_MINUTES} minutes).`; break; }
      if (clicks >= MAX_CLICKS) { stopped = `Click limit reached (${MAX_CLICKS} clicks).`; break; }
      onStatus?.(`Full sweep: page ${pages.length} (${queue.length} more found), ${clicks} button${clicks === 1 ? "" : "s"} clicked so far…`);
      const inventory = await inventoryPage(page).catch(() => null);
      if (!inventory) break;
      // A dialog is still open (left over, or opened by something else): close it the safe way before going on.
      if (inventory.dialog) {
        dialogTries++;
        if (dialogTries > 3) {
          add(realUrl, "(dialog)", "page", "failed", `A dialog ("${inventory.dialog.title || "no title"}") blocks this page and could not be closed safely, so the other buttons on it were not tested.`);
          entry.failed++;
          logError(`Sweep: a dialog blocks ${pathOf(realUrl)} and could not be closed safely.`);
          break;
        }
        log(`Sweep: a dialog is open on ${pathOf(realUrl)} ("${inventory.dialog.title || inventory.dialog.buttons.join(" / ")}"): closing it first.`);
        if (!await closeOverlays(page, { dialogs: 0, menus: 0 })) {
          try { await open(realUrl); } catch (err) { logError(`Sweep: could not reload ${pathOf(realUrl)}: ${tidy(err.message, 120)}`); break; }
        }
        continue;
      }
      if (!onPage && !entry.title) { entry.title = inventory.title; await recordPage(inventory); await auditPage?.(); }
      await onProgress?.(coverage, pages)?.catch?.(() => {});

      // Pick the next control that has not been dealt with yet.
      let pick = null;
      let blanks = 0;
      for (const c of inventory.controls) {
        const clickable = ["button", "summary", "a"].includes(c.tag) || ["button", "tab", "link", "menuitem", "switch"].includes(c.role);
        if (!clickable || c.sensitive) continue;
        if ((onePage || scope.skipNavigation) && c.nav) continue; // the menu and top bar are not part of this test
        const label = tidy(c.label);
        const name = label ? label.replace(/\d+/g, "#") : `(no label ${++blanks})`;
        if (!label && blanks > 40) continue;
        const sig = `${c.nav ? "*" : pageKey(realUrl)}|${c.tag}|${c.role}|${name}`;
        if (tested.has(sig)) continue;
        pick = { c, label, sig };
        break;
      }
      if (!pick) break;
      tested.add(pick.sig);
      const { c, label } = pick;
      const kind = c.role || (c.tag === "a" ? "link" : c.tag);
      if (!label) unlabelled++;

      // Decide without clicking.
      if (c.disabled) { add(realUrl, label, kind, "skipped", "Disabled, cannot be clicked."); entry.skipped++; continue; }
      if (NEVER.test(label)) { add(realUrl, label, kind, "skipped", "Not clicked: destructive or would end the session."); entry.skipped++; continue; }
      if (CHANGES_DATA.test(label) || c.role === "switch") {
        add(realUrl, label, kind, "skipped", allowMutations
          ? "Not clicked in the sweep because it changes data at once; left to the AI data-entry test, which only acts on records it created itself."
          : 'Not clicked: it would change data. Tick "Enter test data in forms and save it" to have the AI test data entry.');
        entry.skipped++;
        continue;
      }
      if (c.tag === "a" && c.href) {
        let dest = null;
        try { dest = new URL(c.href); } catch {}
        if (!dest || !/^https?:$/.test(dest.protocol)) { add(realUrl, label, kind, "skipped", "Not a web link (mail, phone or script)."); entry.skipped++; continue; }
        if (dest.origin !== origin) {
          const r = await checkLink(page, dest.href, linkChecks);
          if (r.skipped) { add(realUrl, label, kind, "skipped", `Link to ${dest.origin}: not checked (limit of ${MAX_LINK_CHECKS} outside links reached).`); entry.skipped++; continue; }
          if (brokenLink(r)) {
            add(realUrl, label, kind, "failed", `Broken link: ${dest.href} - ${linkMeaning(r)}.`);
            entry.failed++;
            reportIssue?.("audit", `broken-link|${dest.href}`, {
              key: "broken-link", title: `A link does not work: "${label || dest.href}"`, severity: "Medium", area: "Functional",
              details: `The link "${label || "(no name)"}" on this page goes to ${dest.href}, but ${linkMeaning(r)}. A user who clicks it lands on an error page.`,
              expected: "The link opens a working page.", marks: label ? [label] : [], howToSee: `Click the link "${label || dest.href}" and look at the page that opens.`
            });
          } else {
            add(realUrl, label, kind, r.status && r.status < 400 ? "worked" : "skipped",
              r.status && r.status < 400 ? `Link to ${dest.href} checked: the page opens (status ${r.status}). Not followed further.` : `Link to ${dest.href}: that website did not allow an automatic check (${r.status ? `status ${r.status}` : r.error}). Check it by hand.`);
            if (!(r.status && r.status < 400)) entry.skipped++;
          }
          continue;
        }
        if (pageKey(dest.href) !== pageKey(realUrl)) {
          const fresh = enqueue(dest.href);
          add(realUrl, label, kind, "worked", `Link to ${pathOf(dest.href)}${onePage ? " (not followed: the test is limited to this page)" : fresh ? " (page added to the test list)" : " (page already on the test list)"}.`);
          continue;
        }
      }
      if (onPage >= MAX_PER_PAGE) {
        add(realUrl, label, kind, "skipped", `Not clicked: the limit of ${MAX_PER_PAGE} clicks for one page was reached.`);
        entry.skipped++;
        continue;
      }

      // Click it and see what changed.
      const before = await snapshot(page);
      const issuesBefore = issues.length;
      const popups = [];
      const onPopup = p => { popups.push(p); };
      page.on("popup", onPopup);
      let error = null;
      setPendingStep?.(`Click "${label || "icon button"}".`);
      try {
        await executeAction(page, { type: "click", id: c.id, label }, { allowMutations, history, trail, quick: true });
      } catch (err) {
        error = tidy(err.message.replace(/\u001b\[\d+m/g, ""), 200);
      } finally {
        setPendingStep?.("");
      }
      clicks++;
      onPage++;
      await sleep(500);
      page.off("popup", onPopup);
      let popupNote = "";
      for (const p of popups) {
        popupNote = ` Opened a new tab (${tidy(p.url(), 100)}), which was closed.`;
        await p.close().catch(() => {});
      }
      const after = await snapshot(page);
      // A panel, dialog or new view opened by the click is a new screen: check how it looks before it is closed again.
      if (!error && after && pageKey(after.url) === pageKey(before?.url || realUrl)) await auditPage?.();
      const newIssues = issues.length - issuesBefore;
      const errorNote = newIssues > 0 ? ` ${newIssues} error${newIssues === 1 ? "" : "s"} recorded by the browser (see the Issues sheet).` : "";

      if (error) {
        const blocked = /blocked|not permitted|disabled unless/i.test(error);
        add(realUrl, label, kind, blocked ? "skipped" : "failed", `${blocked ? "Not clicked" : "Could not be clicked"}: ${error}`, blocked ? "" : await capture?.({ ids: [c.id] }));
        blocked ? entry.skipped++ : entry.failed++;
        if (!blocked) logError(`Sweep: could not click "${label}" on ${pathOf(realUrl)}: ${error}`);
        continue;
      }
      entry.clicked++;
      let result;
      let status = "worked";
      let restore = false;
      if (!after) {
        result = "The page was busy navigating after the click.";
        restore = true;
      } else if (pageKey(after.url) !== pageKey(before?.url || realUrl)) {
        const fresh = enqueue(after.url);
        result = `Opened page ${pathOf(after.url)}${fresh ? " (added to the test list)" : ""}.`;
        restore = true;
        if (after.loginForm) { stopped = `Clicking "${label}" led to the sign-in page, so the session ended.`; }
      } else if (after.dialogs > (before?.dialogs || 0)) {
        result = `Opened a dialog${after.dialogTitle ? `: "${after.dialogTitle}"` : ""}.`;
        const closed = await closeOverlays(page, before || { dialogs: 0, menus: 0 });
        result += closed ? " Closed it again." : " It did not close with Escape or a Close button.";
        restore = !closed;
      } else if (after.menus > (before?.menus || 0)) {
        result = "Opened a menu or dropdown list.";
        restore = !await closeOverlays(page, before || { dialogs: 0, menus: 0 });
      } else if (after.url !== before?.url) {
        result = `View changed (address is now ${pathOf(after.url)}).`;
      } else if (after.hash !== before?.hash) {
        result = "Page content changed.";
      } else if (popups.length) {
        result = "";
      } else if (c.nav) {
        result = "No visible change: this menu item probably points to the page that is already open.";
      } else if (newIssues > 0) {
        result = "Clicked; nothing visible changed on the page.";
      } else {
        result = "Clicked, but nothing visible changed.";
        status = "no-change";
        entry.noChange++;
      }
      add(realUrl, label, kind, newIssues > 0 ? "error" : status, `${result}${popupNote}${errorNote}`.trim(), status === "no-change" || newIssues > 0 ? await capture?.({ ids: [c.id] }) : "");
      log(`Sweep: [${pathOf(realUrl)}] "${label || "icon button"}" -> ${result || popupNote.trim()}`);
      if (stopped) break;
      if (restore) {
        try { await open(realUrl); } catch (err) { logError(`Sweep: could not return to ${pathOf(realUrl)}: ${tidy(err.message, 120)}`); break; }
        const back = await snapshot(page);
        if (back?.loginForm) { stopped = "The site went back to the sign-in page, so the session was lost."; break; }
      }
    }
    if (unlabelled) entry.unlabelled = unlabelled;
  }

  if (stopped) logError(`Sweep stopped: ${stopped}`);
  const count = s => coverage.filter(c => c.status === s).length;
  const stats = {
    pages: pages.length, clicks,
    worked: count("worked"), noChange: count("no-change"), skipped: count("skipped"), failed: count("failed"), withErrors: count("error"),
    pagesNotTested: queue.length
  };
  log(`Sweep finished: ${stats.pages} page(s), ${clicks} click(s), ${stats.noChange} did nothing, ${stats.failed} failed, ${stats.skipped} skipped.`);
  // Leave the browser where it started for the AI phase.
  if (!stopped || !/sign-in/.test(stopped)) await open(startUrl).catch(() => {});
  return { coverage, pages, stats, stopped };
}
