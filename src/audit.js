// Checks that need no AI: things that are wrong on the screen (UI) and passive security checks.
// Nothing here changes the site or tries to break in; it only reads what the browser already has.

/**
 * UI problems visible on the page as it is now. With { phone: true } only the layout checks run, and the titles
 * say the problem is seen at phone width (the caller has already made the window phone-sized).
 */
export async function auditPageUi(page, { phone = false } = {}) {
  const found = await page.evaluate(({ phone }) => {
    const W = window.innerWidth, H = window.innerHeight;
    const style = el => getComputedStyle(el);
    const visible = el => {
      const r = el.getBoundingClientRect();
      const s = style(el);
      if (el.checkVisibility && !el.checkVisibility({ contentVisibilityAuto: true, opacityProperty: true, visibilityProperty: true })) return false; // e.g. inside a closed <details>
      return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.05 && !el.closest("[inert],[aria-hidden='true'],#__qa_marks");
    };
    const clip = (t, n = 70) => String(t || "").replace(/\s+/g, " ").trim().slice(0, n);
    const out = [];
    const prefix = phone ? "On a mobile phone screen: " : "";
    const keyOf = k => (phone ? "phone-" : "") + k;
    if (!phone) for (const old of document.querySelectorAll("[data-qa-flag]")) old.removeAttribute("data-qa-flag");
    const flag = (list, key) => { for (const el of list.slice(0, 6)) el.setAttribute("data-qa-flag", keyOf(key)); return `[data-qa-flag="${keyOf(key)}"]`; };
    const name = el => clip(el.innerText || el.value || el.getAttribute("placeholder") || el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("alt") || ({ INPUT: "(an empty field)", TEXTAREA: "(an empty text box)", SELECT: "(a drop-down list)", BUTTON: "(a button with no name)", A: "(a link with no name)", IMG: "(a picture)" }[el.tagName] || "(an unnamed item)"), 40);
    const sigOf = list => list.slice(0, 3).map(name).join("|");
    const inView = r => r.bottom > 0 && r.top < H && r.right > 0 && r.left < W;
    const rgba = c => {
      const m = String(c || "").match(/^rgba?\(([^)]+)\)$/);
      if (!m) return null;
      const p = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
      return p.length >= 3 ? [p[0], p[1], p[2], p.length > 3 ? p[3] : 1] : null;
    };
    const opaqueBg = el => { const s = style(el); const c = rgba(s.backgroundColor); return s.backgroundImage !== "none" || (c && c[3] > 0.5); };

    // Elements that show text themselves (have a non-empty text node of their own).
    const texts = [];
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
    for (let el = walker.currentNode; el && texts.length < 1500; el = walker.nextNode()) {
      if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|svg|OPTION)$/i.test(el.tagName)) continue;
      if (![...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) continue;
      if (visible(el)) texts.push(el);
    }
    const textBox = el => {
      const range = document.createRange();
      let box = null;
      for (const n of el.childNodes) {
        if (n.nodeType !== 3 || !n.textContent.trim()) continue;
        range.selectNodeContents(n);
        const r = range.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        box = box ? { left: Math.min(box.left, r.left), top: Math.min(box.top, r.top), right: Math.max(box.right, r.right), bottom: Math.max(box.bottom, r.bottom) } : { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      }
      return box;
    };
    const controls = [...document.querySelectorAll('button,a[href],input:not([type=hidden]),select,textarea,[role=button],[role=tab],[role=checkbox],[role=switch],[role=combobox],[contenteditable=true]')].filter(visible).slice(0, 600);
    const scrollsX = el => { for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) { const s = style(p); if (/(auto|scroll)/.test(s.overflowX) && p.scrollWidth > p.clientWidth + 2) return true; } return false; };

    if (!phone) {
      const broken = [...document.images].filter(i => visible(i) && i.complete && i.naturalWidth === 0 && i.getAttribute("src"));
      if (broken.length) out.push({ key: "broken-images", title: `${broken.length === 1 ? "A picture does" : `${broken.length} pictures do`} not show (broken image${broken.length === 1 ? "" : "s"})`, severity: "Medium", area: "UI",
        details: `The page tries to show ${broken.length === 1 ? "a picture" : "pictures"}, but ${broken.length === 1 ? "it does" : "they do"} not load, so the user sees an empty box or a broken-picture icon. Picture file${broken.length === 1 ? "" : "s"}: ${broken.slice(0, 6).map(i => clip(i.getAttribute("src"), 90)).join(", ")}`, expected: "Every picture on the page shows.", marks: [], markSelector: flag(broken, "broken-images"), sig: broken.slice(0, 3).map(i => i.getAttribute("src")).join("|") });

      const text = document.body?.innerText || "";
      const junk = [...new Set((text.match(/\b(undefined|NaN|\[object Object\]|Invalid Date)\b|\bnull\b(?=\s*($|[,|:\n]))/g) || []))];
      if (junk.length) {
        const lines = text.split("\n").filter(l => /\b(undefined|NaN|\[object Object\]|Invalid Date|null)\b/.test(l)).slice(0, 5).map(l => clip(l, 100));
        out.push({ key: "junk-values", title: `The page shows "${junk[0]}" instead of real information`, severity: "Medium", area: "UI",
          details: `Words like "${junk.join("\", \"")}" are left over from the program code: the real value is missing, and the user sees a meaningless word instead. Seen in: ${lines.map(l => `"${l}"`).join("; ")}`, expected: "The real value is shown, or a clear text such as \"-\" or \"Not set\" when there is none.", marks: lines.slice(0, 3), sig: lines.slice(0, 2).join("|") });
      }
    }

    // A page that hides its sideways overflow cannot be scrolled: what sticks out is simply cut off (checked below).
    const canScrollX = ![document.documentElement, document.body].some(e => e && /(hidden|clip)/.test(style(e).overflowX));
    const pageWide = canScrollX && document.documentElement.scrollWidth > W + 8;
    if (pageWide) out.push({ key: keyOf("h-scroll"), title: prefix + "The page is wider than the screen", severity: phone ? "Medium" : "Low", area: "UI",
      details: `The page does not fit on the screen: part of it is hidden on the right, and the user has to scroll sideways to see it (the page is ${document.documentElement.scrollWidth} px wide, the screen ${W} px).`, expected: "The whole page fits the width of the screen, with no sideways scrolling.", marks: [] });

    // Content cut off by the edge of the window where the page cannot scroll to it (a side panel running off screen).
    if (!pageWide) {
      const offEdge = [...texts, ...controls].filter(el => {
        const r = controls.includes(el) ? el.getBoundingClientRect() : textBox(el); // for text: where the words are, not the whole row
        if (!r) return false;
        r.width ??= r.right - r.left; r.height ??= r.bottom - r.top;
        if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > H) return false;
        const cutRight = r.left < W - 8 && r.right > W + 3;
        const cutLeft = r.right > 8 && r.left < -3;
        return (cutRight || cutLeft) && !scrollsX(el);
      });
      const leftOf = el => (controls.includes(el) ? el.getBoundingClientRect() : textBox(el)).left;
      // Keep the innermost: a label cut off says more than the whole panel around it.
      const cutOff = offEdge.filter(el => !offEdge.some(o => o !== el && el.contains(o))).slice(0, 12);
      if (cutOff.length) out.push({ key: keyOf("off-edge"), title: prefix + `Part of the screen is cut off at the ${cutOff.some(el => leftOf(el) < -3) ? "left" : "right"} edge`, severity: "High", area: "UI",
        details: `Some text and fields go past the edge of the screen, and the user cannot scroll to see the rest. So the user cannot fully read or use them: ${cutOff.slice(0, 6).map(el => `"${name(el)}"`).join(", ")}.`,
        expected: "Everything fits on the screen, or the user can scroll to see the rest.", marks: [], markSelector: flag(cutOff, "off-edge"), sig: sigOf(cutOff) });
    }

    // Text cut off by its own box or by a box around it that hides overflow (no "…").
    const cut = [];
    for (const el of texts) {
      if (cut.length >= 8) break;
      const box = textBox(el);
      if (!box || box.bottom < 0 || box.top > H) continue;
      let ellipsis = false;
      for (let p = el; p && p !== document.body; p = p.parentElement) {
        const s = style(p);
        if (s.textOverflow === "ellipsis" || (s.webkitLineClamp && s.webkitLineClamp !== "none")) { ellipsis = true; break; }
        const hidesX = /(hidden|clip)/.test(s.overflowX), hidesY = /(hidden|clip)/.test(s.overflowY);
        if (!hidesX && !hidesY) continue;
        if (/(auto|scroll)/.test(s.overflowX + s.overflowY) && !(hidesX && hidesY)) break; // a scrolling box: hidden text can be scrolled to
        const r = p.getBoundingClientRect();
        if (r.width <= 3 || r.height <= 3) { ellipsis = true; break; } // visually-hidden text for screen readers
        const byX = hidesX && ((box.right > r.right + 3 && box.left < r.right - 3) || (box.left < r.left - 3 && box.right > r.left + 3));
        const byY = hidesY && ((box.bottom > r.bottom + 3 && box.top < r.bottom - 3) || (box.top < r.top - 3 && box.bottom > r.top + 3));
        if (byX || byY) { cut.push(el); break; }
      }
      if (ellipsis) continue;
    }
    if (cut.length) out.push({ key: keyOf("cut-text"), title: prefix + `Text is cut off in ${cut.length === 1 ? "1 place" : `${cut.length} places`}`, severity: "Medium", area: "UI",
      details: `This text does not fit in its space and the end of it is hidden. There is no "…" to tell the user that something is missing: ${cut.slice(0, 6).map(el => `"${clip(el.textContent, 50)}"`).join(", ")}`, expected: "The full text can be read: it fits, goes on to a second line, or ends with \"…\" and shows the full text when pointed at.", marks: [], markSelector: flag(cut, "cut-text"), sig: sigOf(cut) });

    // Buttons and fields that another element sits on top of: they cannot be seen or clicked.
    const covered = [];
    for (const el of controls) {
      if (covered.length >= 8) break;
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8 || r.left < 0 || r.top < 0 || r.right > W || r.bottom > H) continue;
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (!hit || hit === el || el.contains(hit) || hit.contains(el) || hit.closest("#__qa_marks")) continue;
      const label = hit.closest("label");
      if (label && (label.control === el || label.contains(el) || el.labels?.length)) continue; // a label drawn over its own field
      const hr = hit.getBoundingClientRect();
      if (el.matches("input,select,textarea") && el.parentElement?.contains(hit) && !hit.matches("button,a,input,select,textarea,[role=button]")
        && hr.width * hr.height < r.width * r.height * 0.6) continue; // an icon or floating label inside the field's own wrapper
      if (hit.closest("dialog,[role=dialog],[role=alertdialog],[aria-modal=true],[role=menu],[role=listbox],[role=tooltip]") && !hit.closest("dialog,[role=dialog],[role=alertdialog],[aria-modal=true],[role=menu],[role=listbox],[role=tooltip]").contains(el)) continue; // an open dialog or menu covers the page on purpose
      if (hr.width * hr.height > W * H * 0.4) continue; // a backdrop or overlay over the whole page
      let fixed = false;
      for (let p = hit; p && p !== document.body; p = p.parentElement) if (/^(fixed|sticky)$/.test(style(p).position)) { fixed = true; break; }
      if (fixed) continue; // a sticky bar the page scrolls under
      if (Number(style(hit).opacity) < 0.1) continue;
      covered.push(el);
      el.__qaCover = name(hit);
    }
    if (covered.length) out.push({ key: keyOf("covered"), title: prefix + `${covered.length === 1 ? "A button or field is" : `${covered.length} buttons or fields are`} hidden under something else`, severity: "High", area: "UI",
      details: `Something on the screen lies on top of ${covered.length === 1 ? "this button or field" : "these buttons or fields"}, so the user cannot see ${covered.length === 1 ? "it" : "them"} properly or click ${covered.length === 1 ? "it" : "them"}: ${covered.slice(0, 6).map(el => `"${name(el)}" (under "${el.__qaCover}")`).join(", ")}.`,
      expected: "Every button and field is fully visible and can be clicked.", marks: [], markSelector: flag(covered, "covered"), sig: sigOf(covered) });

    // Text drawn on top of other text.
    const boxes = texts.map(el => ({ el, b: textBox(el) })).filter(x => x.b && inView(x.b)).slice(0, 700);
    const overlaps = [];
    for (let i = 0; i < boxes.length && overlaps.length < 6; i++) {
      for (let j = i + 1; j < boxes.length && overlaps.length < 6; j++) {
        const a = boxes[i], b = boxes[j];
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        const w = Math.min(a.b.right, b.b.right) - Math.max(a.b.left, b.b.left);
        const h = Math.min(a.b.bottom, b.b.bottom) - Math.max(a.b.top, b.b.top);
        if (w < 4 || h < 4) continue;
        const small = Math.min((a.b.right - a.b.left) * (a.b.bottom - a.b.top), (b.b.right - b.b.left) * (b.b.bottom - b.b.top));
        if (w * h < small * 0.25) continue;
        // Both must really show at that spot: nothing with a background between them.
        const x = Math.max(a.b.left, b.b.left) + w / 2, y = Math.max(a.b.top, b.b.top) + h / 2;
        const stack = document.elementsFromPoint(x, y);
        const ia = stack.findIndex(e => a.el.contains(e) || e === a.el), ib = stack.findIndex(e => b.el.contains(e) || e === b.el);
        if (ia < 0 || ib < 0) continue;
        const [top, low] = ia < ib ? [ia, ib] : [ib, ia];
        const lower = stack[low];
        if (stack.slice(top, low).some(e => !e.contains(lower) && opaqueBg(e))) continue;
        overlaps.push([a.el, b.el]);
      }
    }
    if (overlaps.length) {
      const els = overlaps.flat();
      out.push({ key: keyOf("text-overlap"), title: prefix + `Text is printed on top of other text${overlaps.length > 1 ? ` (${overlaps.length} places)` : ""}`, severity: "Medium", area: "UI",
        details: `Two pieces of text are on top of each other, so both are hard to read: ${overlaps.map(([a, b]) => `"${name(a)}" over "${name(b)}"`).join("; ")}.`,
        expected: "Each text has its own space and can be read.", marks: [], markSelector: flag(els, "text-overlap"), sig: sigOf(els) });
    }

    // A field or button that sticks out of the card or box around it.
    const sticking = [];
    for (const el of controls) {
      if (sticking.length >= 6) break;
      const r = el.getBoundingClientRect();
      if (!inView(r) || scrollsX(el)) continue;
      let boxEl = null;
      for (let p = el.parentElement, n = 0; p && p !== document.body && n < 5; p = p.parentElement, n++) {
        const s = style(p);
        if (parseFloat(s.borderLeftWidth) > 0 && parseFloat(s.borderRightWidth) > 0 && s.borderLeftStyle !== "none") { boxEl = p; break; }
      }
      if (!boxEl) continue;
      const b = boxEl.getBoundingClientRect();
      if (r.right > b.right + 4 || r.left < b.left - 4) { sticking.push(el); el.__qaBox = name(boxEl); }
    }
    if (sticking.length) out.push({ key: keyOf("sticks-out"), title: prefix + `${sticking.length === 1 ? "A field or button sticks" : `${sticking.length} fields or buttons stick`} out of ${sticking.length === 1 ? "its" : "their"} box`, severity: "Medium", area: "UI",
      details: `${sticking.slice(0, 6).map(el => `"${name(el)}"`).join(", ")} ${sticking.length === 1 ? "is" : "are"} wider than the box (card) around ${sticking.length === 1 ? "it" : "them"} and go${sticking.length === 1 ? "es" : ""} over its border, which looks broken.`,
      expected: "Fields and buttons stay inside their box.", marks: [], markSelector: flag(sticking, "sticks-out"), sig: sigOf(sticking) });

    if (!phone) {
      // Fields side by side that should line up but have different heights.
      const fields = controls.filter(el => el.matches("input:not([type=checkbox]):not([type=radio]):not([type=range]),select,textarea:not([rows]),[role=combobox]"));
      const misaligned = [];
      for (let i = 0; i < fields.length && misaligned.length < 4; i++) for (let j = i + 1; j < fields.length && misaligned.length < 4; j++) {
        const a = fields[i].getBoundingClientRect(), b = fields[j].getBoundingClientRect();
        if (!inView(a) || !inView(b) || a.height > 80 || b.height > 80) continue;
        const sameRow = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > Math.min(a.height, b.height) * 0.5;
        const near = Math.max(a.left, b.left) - Math.min(a.right, b.right) < 40;
        if (sameRow && near && Math.abs(a.height - b.height) > 4) misaligned.push(fields[i], fields[j]);
      }
      if (misaligned.length) out.push({ key: "misaligned", title: "Fields in the same row are not the same height", severity: "Low", area: "UI",
        details: `These fields are next to each other in one row, but one is taller than the other, so they do not line up and the form looks untidy: ${[...new Set(misaligned)].slice(0, 6).map(el => `"${name(el)}" (${Math.round(el.getBoundingClientRect().height)}px)`).join(", ")}.`,
        expected: "Fields in one row are the same height and line up.", marks: [], markSelector: flag(misaligned, "misaligned"), sig: sigOf(misaligned) });

      // Text that is too faint against its background (WCAG AA: 4.5:1, or 3:1 for large text).
      const lum = ([r, g, b]) => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
      const blend = (top, under) => { const a = top[3]; return [0, 1, 2].map(i => top[i] * a + under[i] * (1 - a)).concat(1); };
      const faint = [];
      for (const el of texts) {
        if (faint.length >= 8) break;
        if (el.closest("[disabled],[aria-disabled=true],:disabled")) continue;
        const r = el.getBoundingClientRect();
        if (!inView(r) || clip(el.textContent).length < 2) continue;
        const s = style(el);
        const fg = rgba(s.color);
        if (!fg) continue;
        // Background: the colours behind the text, up to the first solid one. Unknown (image, gradient) = skip.
        const layers = [];
        let unknown = false;
        for (let p = el; p; p = p.parentElement) {
          const ps = style(p);
          if (ps.backgroundImage !== "none") { unknown = true; break; }
          const c = rgba(ps.backgroundColor);
          if (c === null && ps.backgroundColor && !/transparent/.test(ps.backgroundColor)) { unknown = true; break; }
          if (c && c[3] > 0) { layers.push(c); if (c[3] >= 0.99) break; }
        }
        if (unknown) continue;
        const under = document.elementsFromPoint(r.left + Math.min(r.width / 2, 20), r.top + r.height / 2);
        if (under.some(e => /^(IMG|VIDEO|CANVAS|PICTURE|svg)$/i.test(e.tagName) && !e.contains(el) && !el.contains(e))) continue; // text over a picture
        let bg = [255, 255, 255, 1];
        for (const c of layers.reverse()) bg = blend(c, bg);
        let op = 1;
        for (let p = el; p; p = p.parentElement) op *= Number(style(p).opacity);
        const color = blend([fg[0], fg[1], fg[2], fg[3] * op], bg);
        const L1 = lum(color), L2 = lum(bg);
        const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
        const size = parseFloat(s.fontSize), bold = Number(s.fontWeight) >= 700;
        const need = size >= 24 || (size >= 18.6 && bold) ? 3 : 4.5;
        if (ratio < need) { faint.push(el); el.__qaRatio = ratio; }
      }
      if (faint.length) {
        const worst = Math.min(...faint.map(el => el.__qaRatio));
        out.push({ key: "low-contrast", title: `${faint.length === 1 ? "Some text is" : `${faint.length} texts are`} too light to read easily`, severity: worst < 2.5 ? "Medium" : "Low", area: "Accessibility",
          details: `The text colour is too close to the background colour, so it is hard to read, especially on a bright screen or for people with weak eyesight: ${faint.slice(0, 6).map(el => `"${name(el)}" (contrast ${el.__qaRatio.toFixed(1)} to 1)`).join(", ")}. The usual rule (WCAG) is at least 4.5 to 1 for normal text and 3 to 1 for big text.`,
          expected: "Text is dark enough (or light enough on a dark background) to read easily.", marks: [], markSelector: flag(faint, "low-contrast"), sig: sigOf(faint) });
      }

      const tiny = texts.filter(el => parseFloat(style(el).fontSize) < 11 && clip(el.textContent).length > 2 && inView(el.getBoundingClientRect())).slice(0, 8);
      if (tiny.length) out.push({ key: "tiny-text", title: `${tiny.length === 1 ? "Some text is" : `${tiny.length} texts are`} very small`, severity: "Low", area: "Accessibility",
        details: `This text is so small that it is hard to read, especially on a phone or for older users: ${tiny.slice(0, 6).map(el => `"${name(el)}" (${parseFloat(style(el).fontSize)}px)`).join(", ")}.`,
        expected: "Text the user must read is at least 12 px (normal reading size).", marks: [], markSelector: flag(tiny, "tiny-text"), sig: sigOf(tiny) });

      const nameless = controls.filter(el => el.matches('button,[role="button"],a[href]')
        && !clip(el.innerText) && !el.getAttribute("aria-label") && !el.getAttribute("aria-labelledby") && !el.getAttribute("title") && !el.querySelector("img[alt]:not([alt='']),[title]"));
      if (nameless.length) out.push({ key: "no-name", title: `${nameless.length === 1 ? "A button shows" : `${nameless.length} buttons show`} only an icon, with no name or tip`, severity: "Low", area: "Accessibility",
        details: "These buttons show only a small picture (icon), with no text and no tip when pointed at. The user cannot tell what they do without clicking them. Blind users, who have the screen read out to them, only hear \"button\".", expected: "Every icon button shows a tip with its name when pointed at, and has a name for screen readers.", marks: [], markSelector: flag(nameless, "no-name") });

      const unlabelled = controls.filter(el => el.matches("input:not([type=checkbox]):not([type=radio]),select,textarea")
        && !el.labels?.length && !el.getAttribute("aria-label") && !el.getAttribute("aria-labelledby") && !el.getAttribute("placeholder") && !el.getAttribute("title"));
      if (unlabelled.length) out.push({ key: "no-label", title: `${unlabelled.length === 1 ? "A form field has" : `${unlabelled.length} form fields have`} no name`, severity: "Low", area: "Accessibility",
        details: "These fields have no name next to them and no hint inside them, so the user cannot tell what to type in them.", expected: "Every field has a name (label) or a hint saying what to type.", marks: [], markSelector: flag(unlabelled, "no-label") });
    }
    return out;
  }, { phone }).catch(() => []);
  return found;
}

/** A short fingerprint of what is on screen (headings, labels, open dialogs), so a panel or dialog that opens counts as a new screen. */
export async function screenSignature(page) {
  return await page.evaluate(() => {
    const seen = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
    const parts = [...document.querySelectorAll("h1,h2,h3,h4,[role=heading],legend,label,dialog[open],[role=dialog],[aria-selected=true]")]
      .filter(seen).map(e => e.tagName + ":" + String(e.textContent || "").replace(/\s+/g, " ").trim().slice(0, 30)).filter(t => !/:$/.test(t));
    // The visible text too (numbers left out, so a clock or counter does not make a new screen): a box that now shows
    // other content is a new screen even when its headings and labels stayed the same.
    const words = String(document.body?.innerText || "").replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
    let hash = 0;
    for (let i = 0; i < words.length; i++) hash = (hash * 31 + words.charCodeAt(i)) | 0;
    return [...new Set(parts)].sort().join("|").slice(0, 3000) + "|text:" + hash;
  }).catch(() => "");
}

/** Passive security checks: response headers, cookie flags, where the login token is kept. Run once per scan. */
export async function auditSecurity(page, context) {
  const out = [];
  const url = page.url();
  if (url.startsWith("http://") && !/^http:\/\/(localhost|127\.|\[::1\])/.test(url)) {
    out.push({ key: "no-https", title: "The site is not secure (no HTTPS)", severity: "High", area: "Security",
      details: `${new URL(url).origin} does not use HTTPS, so passwords and data travel unprotected and can be read or changed by someone on the same network (for example public Wi-Fi). Browsers show it as \"Not secure\".`, expected: "The whole site is served over HTTPS." });
  }

  const headers = await page.evaluate(async () => {
    try {
      const res = await fetch(location.href, { method: "GET", credentials: "include", cache: "no-store" });
      return Object.fromEntries([...res.headers.entries()]);
    } catch { return null; }
  }).catch(() => null);
  if (headers) {
    const csp = headers["content-security-policy"] || "";
    const missing = [];
    if (!csp) missing.push("Content-Security-Policy (limits what scripts may run, the main defence against injected scripts)");
    if (!headers["x-frame-options"] && !/frame-ancestors/i.test(csp)) missing.push("X-Frame-Options or CSP frame-ancestors (stops the site being framed by another site for clickjacking)");
    if (url.startsWith("https://") && !headers["strict-transport-security"]) missing.push("Strict-Transport-Security (forces HTTPS on return visits)");
    if (!/nosniff/i.test(headers["x-content-type-options"] || "")) missing.push("X-Content-Type-Options: nosniff");
    if (!headers["referrer-policy"]) missing.push("Referrer-Policy");
    if (missing.length) out.push({ key: "headers", title: `${missing.length} standard security setting${missing.length === 1 ? " is" : "s are"} missing (security headers)`,
      severity: missing.some(m => /Content-Security|X-Frame|Strict-Transport/.test(m)) ? "Medium" : "Low", area: "Security",
      details: `What this means: the server does not turn on some standard protections that browsers offer, which makes some attacks easier. For the developer: the response for ${url.split("?")[0]} does not send: ${missing.join("; ")}.`, expected: "The page response includes the standard security headers.",
      howToSee: "Open DevTools (F12) > Network, reload, click the first request (the page itself) and read its Response Headers." });
    const leak = ["server", "x-powered-by", "x-aspnet-version"].filter(h => headers[h] && /\d/.test(headers[h])).map(h => `${h}: ${headers[h]}`);
    if (leak.length) out.push({ key: "version-leak", title: "The server tells everyone which software version it runs", severity: "Low", area: "Security",
      details: `The server announces its software and version (${leak.join(", ")}). This tells an attacker which known weaknesses to try.`, expected: "Version numbers are not sent in response headers.",
      howToSee: "Open DevTools (F12) > Network, reload, click the first request and read its Response Headers." });
  }

  const cookies = await context.cookies(url).catch(() => []);
  const sessionLike = cookies.filter(c => /sess|token|auth|jwt|sid|login|access|refresh/i.test(c.name));
  const weak = sessionLike.filter(c => !c.httpOnly || (url.startsWith("https://") && !c.secure) || !c.sameSite || c.sameSite === "None");
  if (weak.length) out.push({ key: "cookies", title: `The login cookie${weak.length === 1 ? " is" : "s are"} not fully protected`, severity: "Medium", area: "Security",
    details: "What this means: the small file the browser keeps to remember the login is missing standard protections, so it is easier to steal the login. For the developer: " + weak.slice(0, 8).map(c => `${c.name}: ${[!c.httpOnly && "no HttpOnly (page scripts can read it)", url.startsWith("https://") && !c.secure && "no Secure (can be sent over HTTP)", (!c.sameSite || c.sameSite === "None") && "no SameSite (sent with requests from other sites)"].filter(Boolean).join(", ")}`).join("; "),
    expected: "Session cookies are HttpOnly, Secure and SameSite=Lax or Strict.", howToSee: "Open DevTools (F12) > Application > Cookies and read the HttpOnly, Secure and SameSite columns." });

  // Only the NAMES of storage keys are read, never the values.
  const stored = await page.evaluate(() => {
    const jwt = /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/;
    const hit = store => Object.keys(store).filter(k => { const v = String(store.getItem(k) || ""); return jwt.test(v) || (/token|auth|jwt|secret|password/i.test(k) && v.length > 20) || /"(access_?token|refresh_?token|password)"\s*:/i.test(v); });
    return { local: hit(localStorage), session: hit(sessionStorage) };
  }).catch(() => ({ local: [], session: [] }));
  if (stored.local.length) out.push({ key: "token-storage", title: "The login key is stored where page scripts can read it", severity: "Medium", area: "Security",
    details: `What this means: the key that keeps the user logged in is saved in the browser's local storage. If an attacker ever gets a script onto the page, it can copy this key and log in as the user. For the developer: localStorage holds what looks like a login token under: ${stored.local.slice(0, 6).join(", ")}. Anything in localStorage can be read by any script running on the page, so one injected script (XSS) can steal the session; it also stays after the browser is closed.`,
    expected: "The session is kept in an HttpOnly cookie, or the token is short-lived and held in memory only.", howToSee: "Open DevTools (F12) > Application > Local Storage and look at the listed keys." });

  return out;
}

/** Speed of the page as the browser measured it: slow first load, slow data requests, a very heavy page. Reads timings only. */
export async function auditPerformance(page) {
  const slowLoad = Number(process.env.SLOW_PAGE_MS || 4000);
  const slowCall = Number(process.env.SLOW_REQUEST_MS || 3000);
  return await page.evaluate(({ slowLoad, slowCall }) => {
    const out = [];
    const secs = ms => (ms / 1000).toFixed(1) + " s";
    const nav = performance.getEntriesByType("navigation")[0];
    const load = nav ? (nav.loadEventEnd || nav.domContentLoadedEventEnd || 0) : 0;
    if (load > slowLoad) out.push({ key: "slow-load", title: `The page is slow to open (${secs(load)})`, severity: load > slowLoad * 2 ? "High" : "Medium", area: "Performance",
      details: `The browser needed ${secs(load)} from opening the address until the page had finished loading. The limit used by this test is ${secs(slowLoad)}.`,
      expected: `The page finishes loading within ${secs(slowLoad)}.`, howToSee: "Open DevTools (F12) > Network, reload the page and read the Load time at the bottom." });
    const calls = performance.getEntriesByType("resource").filter(r => ["fetch", "xmlhttprequest"].includes(r.initiatorType) && r.duration > slowCall)
      .sort((a, b) => b.duration - a.duration).slice(0, 5);
    if (calls.length) out.push({ key: "slow-requests", title: `The page waits a long time for data (${calls.length === 1 ? "1 request" : `${calls.length} requests`} over ${secs(slowCall)})`, severity: "Medium", area: "Performance",
      details: "Parts of the page take a long time to fill in, because the server is slow to send the data. Slow requests:\n" + calls.map(c => `- ${secs(c.duration)}: ${c.name.split("?")[0].slice(0, 160)}`).join("\n"),
      expected: `Data requests answer within ${secs(slowCall)}.`, howToSee: "Open DevTools (F12) > Network, reload the page and sort by Time." });
    const bytes = performance.getEntriesByType("resource").reduce((sum, r) => sum + (r.transferSize || 0), 0) + (nav?.transferSize || 0);
    if (bytes > 5 * 1024 * 1024) out.push({ key: "heavy-page", title: `The page is very heavy to download (${(bytes / 1048576).toFixed(1)} MB)`, severity: "Low", area: "Performance",
      details: `Opening this page downloaded ${(bytes / 1048576).toFixed(1)} MB of files. Heavy pages are slow on mobile data and weak connections.`,
      expected: "The page downloads less than 5 MB.", howToSee: "Open DevTools (F12) > Network, reload the page and read the transferred size at the bottom." });
    return out;
  }, { slowLoad, slowCall }).catch(() => []);
}
